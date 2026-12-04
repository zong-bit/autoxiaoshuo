// 把「镜头表」渲成**多镜预演视频**（本地 Blender 硬切）——3D 预演管线的最后一段。
//
// 它干的事（**只做结构，不判内容**）：
//   读①「人物 × 机位注册表」positions.json（拿该场景的机位表——相机名就是机位 id）；
//   读② scene3d/<key>/_spec.json（白模规格）→ 用 whitemodel.py **自己生成一份白模 .blend**；
//   读③「镜头表」shots.json（--shots 给；没给就按机位表生成一份**默认镜头表**：每机位一镜 2 秒）；
//   → 起 Blender（headless）跑 tools/blender/previsvideo.py：marker 硬切各镜、各镜按 move 做镜内运镜、人物动作循环，
//     用 Blender 自带 ffmpeg 编成 mp4；
//   → **结构校验**（mp4 真的落盘且非空，不看内容）→ 搬到 scene3d/<key>/video/<name>.mp4
//     → 落 scene3d/<key>/video.json 清单。
//
// 为什么 blend 要在这里自己生成：lib/previs/blenderLocal.js 的 runBlenderLocal **只渲图、不写 .blend**
//   （它的 whitemodel.py 调用没给第三个参数）。而做多镜视频要一个"打开就有各机位相机"的白模文件，
//   所以这里照 whitemodel.py 的第三个参数口径自己生成一份（blend 文件名**不写死**，随场景名走）。
//
// 用法：
//   node tools/previs-video.mjs <jobId> "<场景名>" [--shots <镜头表.json>] [--size 608x352] [--fps 24]
//     · --keep-blocking-distance  **可选开关**：加了它就**完全按 agent 给的走位位移**出（旧行为，不改倍率，用于对照/回退）；
//       不加（默认）＝ 走路段按步频配速**双向匹配**（改该段动作的**回放倍率**，位移保持不变），尽量不滑步。
// 产物：scene3d/<场景>/video/<name>.mp4 + scene3d/<场景>/video.json
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import { execFile } from "node:child_process";
import { V2_ROOT, safeName, stateFile } from "../lib/paths.js";
import { getSceneRegistry } from "../lib/positions.js";
import { loadSettings } from "../lib/settings.js";
import { resolveBlenderPath } from "../lib/previs/blenderLocal.js";
import { logEvent } from "../lib/log.js";
// 问题台账（用户 2026-11-09）：渲染时"要的动作在白模里找不到、退化成别的动作"必须**自动**记下来，
//   不再只藏在 video.json 的 warnings 里（实测：Lie_Supine 缺失 → 退化为 Crouch_Idle_Loop，没人发现）。
import { logIssue } from "../lib/issues.js";

// 超时：生成白模（要渲一遍各机位图）与渲视频都留足——这两步都慢，但不该无限等。
const BLEND_TIMEOUT_MS = 30 * 60 * 1000;
const VIDEO_TIMEOUT_MS = 30 * 60 * 1000;
// 缺省画幅/帧率（用户 2026-10-19 定：**所有预演视频统一 480 宽**——H3 参考视频也按 480 宽 / 8fps 载入，
// 这个档位的时间开销已验收；不要再回到 608×352 或 720p）。
const DEFAULT_SIZE = [480, 278];
const DEFAULT_FPS = 24;

function runCmd(cmd, args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, windowsHide: true }, (error, out, err) => {
      if (error) reject(Object.assign(error, { out, err }));
      else resolve({ out: String(out || ""), err: String(err || "") });
    });
  });
}

// 视频"是不是整段空白"：按时间均匀抽 frames 帧，缩成 64×36；任一帧不是纯白就算有内容。
//   为什么阈值 98%：纯白背景 + 一点点抗锯齿边缘也能到 95%+，真正有场景的画面不会全帧 98% 纯白。
//   **纯白按 RGB 三通道都 ≥235 判**（不是灰度）：白模角色是彩色的，灰度会把亮黄/亮蓝也算成白。
async function detectBlankVideo(absPath, { samples = 5 } = {}) {
  let duration = 0;
  try {
    const r = await runCmd("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", absPath]);
    duration = Number(String(r.out).trim()) || 0;
  } catch { duration = 0; }
  if (!duration) return { blank: false, sampled: 0, ratioPct: 0 };
  const times = Array.from({ length: samples }, (_, i) => Math.min(Math.max(0, duration - 0.05), (duration * (i + 0.5)) / samples));
  let ratioSum = 0;
  let counted = 0;
  for (const t of times) {
    const tmp = path.join(V2_ROOT, "tmp", `blankchk-${process.pid}-${Math.round(t * 1000)}.raw`);
    try {
      // **按 RGB 判"纯白"**（不是按灰度）：白模里的角色有颜色（黄/蓝），灰度会把亮黄也算成"白"，
      //   于是"白墙 + 近景角色"被误判成空白画面（用户 2026-12-02 实障 job-fc7b90 第 13 段第 2 镜）。
      //   纯白＝三个通道都 ≥235；有颜色的像素不算。
      await runCmd("ffmpeg", ["-y", "-v", "error", "-ss", String(t), "-i", absPath, "-frames:v", "1", "-vf", "scale=64:36,format=rgb24", "-f", "rawvideo", tmp]);
      const buf = await fs.readFile(tmp);
      if (!buf.length) continue;
      let white = 0;
      for (let k = 0; k + 2 < buf.length; k += 3) if (buf[k] >= 235 && buf[k + 1] >= 235 && buf[k + 2] >= 235) white += 1;
      ratioSum += white / (buf.length / 3);
      counted += 1;
    } catch { /* 单帧失败不判死 */ } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }
  if (!counted) return { blank: false, sampled: 0, ratioPct: 0 };
  const ratio = ratioSum / counted;
  return { blank: ratio >= 0.98, sampled: counted, ratioPct: Math.round(ratio * 100) };
}

// 逐镜抽样：每一镜取中段一帧，缩灰度算纯白比例；两帧都 ≥98% 纯白才判"这一镜空白"。
//   返回 { blankShot: 索引|null, ratioPct }（索引 0 基）。
async function detectBlankShots(absPath, shotList, { fps = 24 } = {}) {
  let list = [];
  let acc = 1;
  for (const s of shotList) {
    const frames = Number(s?.frames) || 0;
    if (frames <= 0) { list.push(null); continue; }
    const start = Number(s?.start) || acc;
    list.push({ start, frames });
    acc = start + frames;
  }
  for (let i = 0; i < list.length; i += 1) {
    const s = list[i];
    if (!s) continue;
    const mid = s.start + s.frames * 0.5;
    const t = Math.max(0, (mid - 1) / Math.max(1, fps));
    const tmp = path.join(V2_ROOT, "tmp", `shotsblank-${process.pid}-${Math.round(t * 1000)}.raw`);
    try {
      await runCmd("ffmpeg", ["-y", "-v", "error", "-ss", String(t), "-i", absPath, "-frames:v", "1", "-vf", "scale=64:36,format=rgb24", "-f", "rawvideo", tmp]);
      const buf = await fs.readFile(tmp);
      if (!buf.length) continue;
      let white = 0;
      for (let k = 0; k + 2 < buf.length; k += 3) if (buf[k] >= 235 && buf[k + 1] >= 235 && buf[k + 2] >= 235) white += 1;
      const ratio = white / (buf.length / 3);
      if (ratio >= 0.98) return { blankShot: i, ratioPct: Math.round(ratio * 100) };
    } catch { /* 抽不到这一帧就不判 */ } finally {
      await fs.rm(tmp, { force: true }).catch(() => {});
    }
  }
  return { blankShot: null, ratioPct: 0 };
}
// 下游 previsvideo.py **真正实现了**的运镜（唯一一份清单的 Node 镜像，与 python 侧 SUPPORTED_MOVES 一致）。
//   为什么放这里：镜头表里出现清单外的 move 时，Blender 会**原样保留取值、按固定镜头出**——
//   本脚本据此**如实告警**，既不假装做了、也不静默把它改成 none。
const SUPPORTED_MOVES = [
  "none", "pushin", "pullout", "panleft", "panright",
  "trackleft", "trackright", "rise", "lower", "tiltup", "tiltdown",
];

function usage() {
  console.error('用法：node tools/previs-video.mjs <jobId> "<场景名>" [--shots <镜头表.json>] [--blocking <走位表.json>] [--size 480x278] [--fps 24] [--reuse-blend] [--hide-actors "甲,乙"] [--hide-boxes "体量1,体量2"] [--keep-blocking-distance] [--no-characters]');
}

const argv = process.argv.slice(2);
const jobId = argv[0];
const scene = argv[1];
if (!jobId || !scene || scene.startsWith("--")) { usage(); process.exit(2); }
let shotsArg = "";
let blockingArg = "";
let sizeArg = "";
let fpsArg = "";
let keepBlockingDistance = false;
let noCharacters = false;
// 按镜渲（用户 2026-10-24 定）：一镜一条 mp4、按段拼。同一场的每条镜头都复用同一份白模 .blend，
//   避免每镜都重跑一次 whitemodel（一场 10 镜会白跑 10 次建模）。
let reuseBlend = false;
// `--no-manifest`：只出 mp4、不覆盖 scene3d/<场景>/video.json（人物位置关系图这类"借渲一帧"的调用用）。
let noManifest = false;
// `--stills`：**只按镜各渲一张关键帧**（PNG），不渲整段视频、不写 video.json。
//   用途＝分镜师"看实际拍到什么"（用户 2026-11-07：把机位实际能看到的画面回给模型，让它自己判断要不要抬高/平移/换焦段）。
let stillsMode = false;
// 「这一镜不该出现的人/物」：按镜渲时由程序算好（后段才出场的人、后段才出现的物件）——隐藏后渲这一镜。
let hiddenActorsArg = "";
let hiddenBoxesArg = "";
// 穿墙/剖面机位（可多台，逗号分隔）：这些相机**故意**放在墙外/墙里，Blender 不许把它们"挪出墙"。
let xrayCamerasArg = "";
for (let i = 2; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--shots") shotsArg = argv[i += 1] || "";
  else if (a === "--blocking") blockingArg = argv[i += 1] || "";
  else if (a === "--size") sizeArg = argv[i += 1] || "";
  else if (a === "--fps") fpsArg = argv[i += 1] || "";
  else if (a === "--reuse-blend") reuseBlend = true;
  else if (a === "--no-manifest") noManifest = true;
  else if (a === "--stills") stillsMode = true;
  else if (a === "--hide-actors") hiddenActorsArg = argv[i += 1] || "";
  else if (a === "--hide-boxes") hiddenBoxesArg = argv[i += 1] || "";
  else if (a === "--xray-camera") xrayCamerasArg = argv[i += 1] || "";
  else if (a === "--keep-blocking-distance") keepBlockingDistance = true;   // 旧行为（不改位移），对照/回退用
  // 2026-10-19：参考视频里带人物替身时，H3 会把"参考视频里的人"和"提示词里的人"各生成一次 → 重影/两个人。
  //   加这个开关＝白模里不放任何角色（只留场景/机位），专供当 H3 参考视频用；人物走位仍由提示词写。
  else if (a === "--no-characters") noCharacters = true;
  else { console.error(`[预演视频] 不认识的参数：${a}`); usage(); process.exit(2); }
}

// 起一次 Blender（headless）。出错时把 stdout/stderr 也带出来（Blender 失败时正是靠它定位）。
function runBlender(bin, args, timeoutMs) {
  return new Promise((resolve, reject) => {
    execFile(bin, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, windowsHide: true },
      (error, out, err) => (error ? reject(Object.assign(error, { out, err })) : resolve({ out, err })));
  });
}

// 解析 Blender 末行的结果行（Blender 自己会打一堆日志，只认带 marker 的最后一行）。
function parseMarker(stdout, marker) {
  const line = String(stdout || "").split("\n").reverse().find((l) => l.includes(marker));
  if (!line) return null;
  try { return JSON.parse(line.slice(line.indexOf(marker) + marker.length).trim()); } catch { return null; }
}

function parseSize(s) {
  const m = String(s).match(/^(\d+)x(\d+)$/i);
  return m ? [Number(m[1]), Number(m[2])] : null;
}

// 镜头自检结论 → 人话告警（**照 cameraWarnings 的文案风格**，见 lib/previs/blenderLocal.js）：
//   只陈述事实与几何关系（第几镜、首/末帧、被谁挡/落在谁里面/整幅一色），**不判"这个镜头好不好"**——改不改由人或 agent 定。
//   为什么运镜也要检（用户 2026-10-16）："机位这个必须要准确，和可以拍到想要的运镜，如果被后面的物体挡住，这个肯定是不行的。"
function shotWarnings(shotChecks) {
  const out = [];
  const seenUnmodeled = new Set();
  for (const c of Array.isArray(shotChecks) ? shotChecks : []) {
    if (!c) continue;
    // 看向未建模区域：**不论这一镜其它检查过没过都要报**（用户 2026-10-21：机位看向没建模的地方，
    //   视频模型会照着空白瞎编）。首/末帧都测，所以按「镜-机位」去重，别一句话说两遍。
    //   **只报事实 + 可选改法**：补建 / 改机位 / 需要时挂辅助环境图——由总控按当轮事实决定；
    //   程序不再判室内外、也不拒渲、不强求补图（用户 2026-10-21 二次定稿）。
    if (c.unmodeled) {
      const idx = Number(c.shotIndex) || 0;
      const cam = String(c.camera || "?");
      const k = `${idx}-${cam}`;
      if (!seenUnmodeled.has(k)) {
        seenUnmodeled.add(k);
        const pct = Math.round((Number(c.unmodeledRatio) || 0) * 100);
        out.push(`第 ${idx} 镜（${cam}）有 ${pct}% 的横向视野打不到任何体量（Blender 射线实测，40m 内无命中）——**看向未建模区域**；视频模型会照着空白瞎编，可以补建那一侧、把机位转回已建空间，或（场景确实需要时）挂一张辅助环境图兜底`);
      }
    }
    if (c.ok) continue;
    const idx = Number(c.shotIndex) || 0;
    const cam = String(c.camera || "?");
    const at = c.at === "end" ? "末帧" : "首帧";
    if (c.insideBy) {
      out.push(`第 ${idx} 镜（${cam}）的${at}机位落在实体「${c.insideBy}」**内部**（Blender 射线实测）——这一镜渲出来会是黑的，得把机位挪到空间里`);
    }
    if (c.blockedBy && c.blockedBy !== c.insideBy) {
      const hit = Number.isFinite(Number(c.hitDistance)) ? `${Number(c.hitDistance).toFixed(1)}m` : "?";
      const tgt = Number.isFinite(Number(c.targetDistance)) ? `${Number(c.targetDistance).toFixed(1)}m` : "?";
      out.push(`第 ${idx} 镜（${cam}）的${at}视线**被「${c.blockedBy}」挡住**（Blender 射线实测：命中距离 ${hit} < 到目标 ${tgt}）——这一镜看不到你要拍的主体，得换机位或换角度`);
    }
    if (c.blank) {
      out.push(`第 ${idx} 镜（${cam}）的${at}渲出来是**空白/整幅一色**（Blender 读回渲染图实测）——多半是机位落在实体内、或被一个面糊满，得换机位/退远/换角度`);
    }
  }
  return out;
}

// 镜头表里的 move 有没有超出下游能力 → 人话告警（**如实**：清单外的取值不会被静默改成 none，而是被 Blender
//   原样保留、按固定镜头出；这里把这件事摆出来，别让人以为"要的运镜真做了"）。文案随 SUPPORTED_MOVES 走。
function moveWarnings(shotList) {
  const out = [];
  (Array.isArray(shotList) ? shotList : []).forEach((s, i) => {
    const m = String(s?.move || "none");
    if (SUPPORTED_MOVES.includes(m)) return;
    out.push(`第 ${i + 1} 镜（${s?.camera || "?"}）的运镜「${m}」**下游未实现**，已按**固定镜头**出（当前支持：${SUPPORTED_MOVES.join("/")}）`);
  });
  return out;
}

async function fail(jobId2, scene2, message, extra = {}) {
  await logEvent(jobId2, { type: "previs", provider: "blender-local", scene: scene2, phase: "video-fail", ok: false, error: message, ...extra });
  console.error(`[预演视频] 失败：${message}`);
  process.exit(1);
}

const key = safeName(scene, "scene");

// ① 机位表（相机名＝机位 id，镜头表里引用的就是这些 id）。
const reg = await getSceneRegistry(jobId, scene);
const cameras = (reg?.cameras || []).filter((c) => Array.isArray(c.pos) && c.pos.length === 3);
if (!cameras.length) {
  console.error(`[预演视频] 位置注册表里「${scene}」没有带坐标的机位（cameras）——先跑 tools/previs-run.mjs 定机位`);
  process.exit(1);
}
const camIds = cameras.map((c) => String(c.id));

// ② 镜头表：--shots 给了就校验它；没给就按机位表生成一份默认表（每机位一镜 2 秒）。
let fps = fpsArg ? Number(fpsArg) : DEFAULT_FPS;
if (!Number.isInteger(fps) || fps <= 0) { console.error(`[预演视频] --fps 必须是正整数：${fpsArg}`); process.exit(2); }
let size = sizeArg ? parseSize(sizeArg) : null;
if (sizeArg && !size) { console.error(`[预演视频] --size 形如 608x352：${sizeArg}`); process.exit(2); }

let name;
let shots;
let defaultShots = false;
if (shotsArg) {
  const shotsPath = path.resolve(shotsArg);
  let raw;
  try { raw = JSON.parse(await fs.readFile(shotsPath, "utf8")); }
  catch (error) { console.error(`[预演视频] 读不了镜头表 ${shotsPath}：${String(error?.message || error)}`); process.exit(1); }
  shots = Array.isArray(raw?.shots) ? raw.shots : [];
  if (!shots.length) { console.error(`[预演视频] 镜头表里没有 shots：${shotsPath}`); process.exit(1); }
  name = safeName(raw?.name || key, "previs");
  // 尺寸/帧率：命令行优先于镜头表里的值（表里没有才用默认）。
  fps = fpsArg ? Number(fpsArg) : (Number(raw?.fps) || DEFAULT_FPS);
  size = (sizeArg ? parseSize(sizeArg) : null)
    || ((raw?.width && raw?.height) ? [Number(raw.width), Number(raw.height)] : DEFAULT_SIZE);
  // **每镜可以自带机位定义**（cameraDef：按拍摄内容定的 pos/lookAt/lens，用户 2026-10-25 定）。
  //   只有"没给 cameraDef、机位 id 也不在表里"才算对不上——该报错就报错，不替人改名。
  const num3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(Number(n)));
  const hasDef = (s) => num3(s?.cameraDef?.pos) && num3(s?.cameraDef?.lookAt) && Number.isFinite(Number(s?.cameraDef?.lens));
  const bad = shots
    .filter((s) => !hasDef(s))
    .map((s) => String(s?.camera || "").trim())
    .filter((id) => !id || !camIds.includes(id));
  if (bad.length) {
    console.error(`[预演视频] 镜头表里有对不上的机位（既没给 cameraDef、表里也没有）：${[...new Set(bad)].map((b) => b || "(空)").join("、")}`);
    console.error(`[预演视频] 「${scene}」现有可用机位：${camIds.join("、")}`);
    process.exit(1);
  }
} else {
  // 默认镜头表：每个机位一镜、各 2 秒、全部固定镜头（逻辑最朴素，先能出片再看）。
  defaultShots = true;
  name = key;
  shots = camIds.map((id) => ({ camera: id, frames: 2 * fps, move: "none" }));
  size = size || DEFAULT_SIZE;
}

// 规范化每一镜的形状（只搬结构，不改内容）：**move 原样透传**（含清单外的取值——交给 Blender 如实处理并按固定镜头出，
//   这里**不**把它改写成 none，否则就等于替人假装"这个运镜做了"）。amount 只在非固定镜头时才带上（默认 0.12）。
shots = shots.map((s) => {
  const move = String(s?.move ?? "none").trim() || "none";
  const out = { camera: String(s?.camera || "").trim(), frames: Number(s?.frames) || 0, move };
  if (s?.cameraDef && typeof s.cameraDef === "object") out.cameraDef = s.cameraDef;
  // `autoFit:false` 要原样透传（单拍某人/切镜镜头）：漏掉它，previsvideo.py 就会照旧"把全员框进来"改机位。
  if (s?.autoFit === false) out.autoFit = false;
  if (move !== "none") out.amount = s?.amount == null ? 0.12 : Number(s.amount);
  return out;
});
const totalFrames = shots.reduce((n, s) => n + s.frames, 0);
if (!(totalFrames > 0)) { console.error("[预演视频] 总帧数必须 > 0（每镜 frames 要是正整数）"); process.exit(1); }

// 走位表（可选，`--blocking <file>`）：把人物在这一段里的**走位与动作**（粗略关键帧）交给 Blender。
//   · 接受两种形状：① 直接就是走位表 `{ actors:[...] }`；② 是那份「镜头表格＋走位表」的合并文件（读它的 `.blocking`）。
//   · **不给 --blocking 时 `blocking` 保持 null** ⇒ 下游 previsvideo.py 完全按现状渲（人物只有 slot 给的一个姿势循环）。
//   · 给了但形状不对（没有 actors 数组）→ **如实报错退出**（不静默当没有、不假装做了走位）。
let blocking = null;
// 段内动作库（Kimodo）：与走位表同一份 spec 里带过来（renderable 片段的 spec 由 previsClips 生成）。
let motionItems = null;
if (blockingArg) {
  const bPath = path.resolve(blockingArg);
  let raw;
  try { raw = JSON.parse(await fs.readFile(bPath, "utf8")); }
  catch (error) { console.error(`[预演视频] 读不了走位表 ${bPath}：${String(error?.message || error)}`); process.exit(1); }
  const b = (raw && typeof raw.blocking === "object" && raw.blocking) ? raw.blocking : raw;
  if (!Array.isArray(b?.actors)) { console.error(`[预演视频] 走位表里没有 actors 数组：${bPath}`); process.exit(1); }
  if (Array.isArray(raw?.motion) && raw.motion.length) motionItems = raw.motion;
  blocking = {
    fps: Number(b.fps) || fps,
    durationSeconds: Number(b.durationSeconds) || 0,
    actors: b.actors,
  };
}

const [width, height] = size;
const videoDirRel = `scene3d/${key}/video`;
const videoRel = `${videoDirRel}/${name}.mp4`;
const outMp4 = stateFile(jobId, videoRel);
// 逐镜渲的并发（用户 2026-10-26）：一镜一个进程同时跑时，这些**临时路径必须按本次运行名分开**，
//   否则两条会互相覆盖镜头表 / 清掉对方的 _raw 帧（渲出来的内容就串了）。
const runTag = safeName(name, "previs");
const shotsSpecRel = `${videoDirRel}/_shots-${runTag}.json`;
const shotsSpecOut = stateFile(jobId, shotsSpecRel);

console.log(`[预演视频] 任务=${jobId} 场景=${scene} 机位表=${camIds.join("/")}`);
if (defaultShots) console.log(`[预演视频] 没给 --shots → 用**默认镜头表**（每个机位一镜、各 ${2 * fps} 帧 / 2 秒、全部固定镜头）`);
console.log(`[预演视频] 镜头表：${shots.length} 镜、共 ${totalFrames} 帧、${width}×${height}@${fps}fps、名=${name}`);
if (blocking) {
  console.log(`[预演视频] 走位表：${blocking.actors.length} 个角色（${blocking.actors.map((a) => a?.occupant || "?").join("/")}）、${blocking.actors.reduce((n, a) => n + ((a?.keys || []).length), 0)} 个关键帧、${blocking.durationSeconds}s@${blocking.fps}fps`);
  console.log(keepBlockingDistance
    ? "[预演视频] 走位：**--keep-blocking-distance** ⇒ 完全按 agent 给的位移、动作按原速出（旧行为，不配速，对照/回退用）"
    : "[预演视频] 走位：按步频配速**双向匹配**——走路段按 d_given/(配速×时长) 改**动作回放倍率**（给多了给少了都不滑；倍率夹在 0.6–1.6，见 previsvideo.py 的 WALK_PACE / _match_walk_pace）");
} else {
  console.log("[预演视频] 没给 --blocking → 人物不动（只有 slot 给的那一个姿势在循环，与旧行为一致）");
}

// ③ 白模 .blend：程序自己生成（whitemodel.py 的第三个参数＝blend 输出路径）。
const blender = await resolveBlenderPath(await loadSettings());
if (!blender.ok) { console.error(`[预演视频] 找不到 Blender：${blender.error}`); process.exit(1); }
console.log(`[预演视频] Blender：${blender.path}（${blender.from}）`);

const specRel = `scene3d/${key}/_spec.json`;
try { await fs.access(stateFile(jobId, specRel)); }
catch { console.error(`[预演视频] 缺 ${specRel}——先跑 tools/previs-run.mjs "<场景名>" 出白模规格与机位图`); process.exit(1); }

// --no-characters：生成一份"没有角色替身"的派生规格（只用于这次白模/参考视频；不动 _spec.json）。
let specUseRel = specRel;
if (noCharacters) {
  const raw = JSON.parse(await fs.readFile(stateFile(jobId, specRel), "utf8"));
  let groups = 0;
  for (const k of Object.keys(raw)) {
    if (Array.isArray(raw[k]) && raw[k].some((x) => x && x.slot)) {
      raw[k] = raw[k].filter((x) => !(x && x.slot));
      groups += 1;
    }
  }
  specUseRel = `scene3d/${key}/_spec.nocast.json`;
  await fs.writeFile(stateFile(jobId, specUseRel), `${JSON.stringify(raw, null, 2)}\n`, "utf8");
  console.log(`[预演视频] --no-characters：已摘掉 ${groups} 组角色替身（参考视频里不会再出现人物，避免 H3 把人和参考视频各生成一次）`);
}

const blendRel = `scene3d/${key}/${key}-白模.blend`;
const blendAbs = stateFile(jobId, blendRel);
const blendGenDir = stateFile(jobId, `${videoDirRel}/_blendgen`);   // 白模渲染的临时图（我们只要 .blend，用完删）
const whitemodel = path.join(V2_ROOT, "tools", "blender", "whitemodel.py");

await logEvent(jobId, { type: "previs", provider: "blender-local", scene, phase: "video-start", blender: blender.path, shots: shots.length, frames: totalFrames, fps, size: [width, height], name });

// ① 白模 .blend：默认每次重生成；`--reuse-blend` 且 blend 不比规格旧 → 直接复用（按镜渲时一场只建一次）。
//   **并发护栏**（用户 2026-10-26）：逐镜并发渲时，同一场的多条进程会**同时**发现 .blend 不可用 →
//   同时跑 whitemodel.py 写同一个 .blend（内容互相覆盖）。这里用锁文件：谁抢到谁建，其余等它就绪再继续。
const blendUsable = async () => {
  const b = await fs.stat(blendAbs).catch(() => null);
  const sp = await fs.stat(stateFile(jobId, specUseRel)).catch(() => null);
  return Boolean(b?.isFile() && b.size > 0 && sp?.isFile() && b.mtimeMs >= sp.mtimeMs);
};
const blendLockAbs = `${blendAbs}.lock`;
const BLEND_LOCK_STALE_MS = 20 * 60 * 1000;
if (reuseBlend && (await blendUsable())) {
  console.log(`[预演视频] ① 复用白模 .blend（${blendRel}），跳过建模`);
} else {
  // 抢锁（抢不到＝别的进程在建；等它建好，或锁超龄当残留清掉）。
  let gotLock = false;
  const deadline = Date.now() + BLEND_TIMEOUT_MS;
  while (Date.now() < deadline) {
    try {
      const fh = await fs.open(blendLockAbs, "wx");
      await fh.close();
      gotLock = true;
      break;
    } catch (error) {
      if (error?.code !== "EEXIST") throw error;
      const lk = await fs.stat(blendLockAbs).catch(() => null);
      if (lk && Date.now() - lk.mtimeMs > BLEND_LOCK_STALE_MS) {
        await fs.rm(blendLockAbs, { force: true }).catch(() => {});
        continue;
      }
      if (await blendUsable()) break;                 // 别人已经建好了（同一场的并发镜头共用一份）
      await new Promise((r) => setTimeout(r, 1000));
    }
  }
  if (!gotLock) {
    if (await blendUsable()) {
      console.log("[预演视频] ① 白模 .blend 由并发的另一条渲好了，直接复用");
    } else {
      await fail(jobId, scene, `等白模 .blend 超时（${blendRel}）：没有别的进程在建、也没建好`);
    }
  } else {
    // fail() 里是 process.exit（finally 不会跑）→ 进程退出时同步把锁清掉，别给并发的其它镜头留残留锁。
    process.on("exit", () => { try { fsSync.rmSync(blendLockAbs, { force: true }); } catch { /* 没有就算了 */ } });
    try {
      console.log("[预演视频] ① 生成白模 .blend（whitemodel.py）…");
      let genStdout = "";
      try {
        const res = await runBlender(blender.path,
          ["--background", "--factory-startup", "--python", whitemodel, "--", stateFile(jobId, specUseRel), blendGenDir, blendAbs],
          BLEND_TIMEOUT_MS);
        genStdout = String(res.out || "");
      } catch (error) {
        await fail(jobId, scene, `生成白模失败：${String(error?.message || error)}`, { stderrTail: String(error?.err || "").slice(-800) });
      }
      const genLine = parseMarker(genStdout, "__WHITEMODEL__");
      if (!genLine?.ok || !genLine?.blend) {
        await fail(jobId, scene, `whitemodel.py 没写出 .blend（结果行：${genLine ? JSON.stringify(genLine).slice(0, 300) : "没有结果行"}）`);
      }
      console.log(`[预演视频] ① 完成：${blendRel}`);
    } finally {
      await fs.rm(blendLockAbs, { force: true }).catch(() => {});
    }
  }
}

// ④ 渲视频：把镜头表（＋走位表，若有）落一份到 state，交给 previsvideo.py。
//   blocking 只在给了 --blocking 时才写进这份 spec——不给就不写这个键 ⇒ Blender 侧 `spec.get("blocking")` 为 None，行为与现在一致。
//   keepBlockingDistance 只在**加了开关**时才写（默认不写 ⇒ Blender 侧按新配速逻辑走；不写也能保证旧产物形状不被动）。
const specOut = { name, width, height, fps, shots };
// 躺/趴的角色（用户 2026-10-23）：白模里 `actors[].lie=true`，previsvideo 要据此**保持躺姿**、不套站/坐动作。
//   为什么单独带一份名字：交给 previsvideo 的这份 spec 只有镜头表（没有 actors），它无从判断谁躺着。
try {
  const built = JSON.parse(await fs.readFile(stateFile(jobId, specUseRel), "utf8"));
  const lying = (built?.actors || []).filter((a) => a && a.lie).map((a) => String(a.name || "")).filter(Boolean);
  if (lying.length) specOut.lyingActors = lying;
} catch { /* 读不到就当没有躺姿角色（与旧行为一致） */ }
if (blocking) specOut.blocking = blocking;
if (motionItems) specOut.motion = motionItems;
if (keepBlockingDistance) specOut.keepBlockingDistance = true;
// 这一镜不该出现的人/物（按镜渲时程序算好）：名字逐字对应白模里的角色名 / 体量名。
const hiddenActors = hiddenActorsArg.split(",").map((x) => x.trim()).filter(Boolean);
const hiddenBoxes = hiddenBoxesArg.split(",").map((x) => x.trim()).filter(Boolean);
if (hiddenActors.length) specOut.hiddenActors = hiddenActors;
if (hiddenBoxes.length) specOut.hiddenBoxes = hiddenBoxes;
const xrayCameras = xrayCamerasArg.split(",").map((x) => x.trim()).filter(Boolean);
if (xrayCameras.length) specOut.xrayCameras = xrayCameras;
await fs.writeFile(shotsSpecOut, `${JSON.stringify(specOut, null, 2)}\n`, "utf8");
// `_raw` 按本次运行名分开（并发渲时不能清掉别的镜头的帧）；只清自己这一份，保证"渲完出现的新 mp4"属于这一轮。
const rawDirRel = `${videoDirRel}/_raw/${runTag}`;
const rawDir = stateFile(jobId, rawDirRel);
await fs.rm(rawDir, { recursive: true, force: true });
await fs.mkdir(rawDir, { recursive: true });
const previsvideo = path.join(V2_ROOT, "tools", "blender", "previsvideo.py");

console.log(stillsMode
  ? `[预演视频] ② 渲每镜关键帧（previsvideo.py --stills，${shots.length} 张）…`
  : `[预演视频] ② 渲视频（previsvideo.py，${totalFrames} 帧）…`);
let std = "";
let stderr = "";
try {
  const args = ["--background", "--factory-startup", "--python", previsvideo, "--", blendAbs, rawDir, shotsSpecOut];
  if (stillsMode) args.push("stills");
  const res = await runBlender(blender.path, args, VIDEO_TIMEOUT_MS);
  std = String(res.out || "");
  stderr = String(res.err || "");
} catch (error) {
  // Blender 进程非零退出时结果行仍在 stdout 里——先从 stdout 里找，找得到就用它如实报错。
  std = String(error?.out || "");
  stderr = String(error?.err || "");
  const line = parseMarker(std, "__PREVISVIDEO__");
  if (!line) await fail(jobId, scene, `Blender 渲视频失败：${String(error?.message || error)}`, { stderrTail: stderr.slice(-800) });
}
const payload = parseMarker(std, "__PREVISVIDEO__");
if (!payload) await fail(jobId, scene, "Blender 跑完了但没返回结果行（看日志里的 stdout/stderr 尾巴）", { stdoutTail: std.slice(-2000), stderrTail: stderr.slice(-2000) });
if (!payload.ok) {
  // 没有了"看向未建模区域就拒渲"这道先决（用户 2026-10-21 二次定稿：程序只告警，不强求补图）——
  //   走到这里就是 Blender 真失败，原样交回原因。
  await fail(jobId, scene, `Blender 侧失败：${String(payload.error || "未知")}`);
}

// `--stills`：渲完就交回这几张图的路径（不找 mp4、不写 video.json）。
if (stillsMode) {
  const list = (Array.isArray(payload.stills) ? payload.stills : [])
    .map((x) => ({ shotIndex: Number(x.shotIndex) || 0, camera: String(x.camera || ""), file: String(x.file || "") }))
    .filter((x) => x.file && fsSync.existsSync(x.file));
  console.log(`[预演视频] ② 完成 → ${list.length} 张关键帧`);
  process.stdout.write(`__PREVISSTILLS__ ${JSON.stringify({ ok: true, stills: list })}\n`);
  process.exit(0);
}

// ⑤ 找 Blender 写出来的 mp4（它会给文件名补帧号，如 seg1-8s0001-0192.mp4），搬到 video/<name>.mp4。
let entries = [];
try { entries = await fs.readdir(rawDir); } catch { /* 下面统一按"没找到"处理 */ }
const mp4s = entries.filter((f) => f.toLowerCase().endsWith(".mp4"));
const picked = mp4s.find((f) => f.startsWith(`${name}`)) || (payload.out ? path.basename(payload.out) : "") || mp4s[0] || "";
if (!picked || !mp4s.includes(picked)) {
  await fail(jobId, scene, `Blender 说渲完了，但 ${rawDirRel} 里没有 mp4（实际文件：${entries.join("、") || "无"}）`);
}
const srcMp4 = path.join(rawDir, picked);

// ⑥ **结构校验**（不看内容）：mp4 必须真的落盘且非空。
await fs.mkdir(stateFile(jobId, videoDirRel), { recursive: true });
await fs.rm(outMp4, { force: true });
try { await fs.rename(srcMp4, outMp4); }
catch { await fs.copyFile(srcMp4, outMp4); await fs.rm(srcMp4, { force: true }); }
let bytes = 0;
try { bytes = (await fs.stat(outMp4)).size; } catch { bytes = 0; }
if (!bytes) await fail(jobId, scene, `产物没落盘或为空：${videoRel}`);

// ⑥-b **空白画面检测**（用户 2026-11-12）：并发 Blender 撞车时会出现"文件非空、画面整段纯白"的坏片，
//   以前只查非空 → 白片照样当预演视频喂给出片。这里抽 5 帧缩成灰度，**所有帧都 ≥98% 纯白**才判空白；
//   判空白就删产物、如实失败（不产出这条视频，也不让下游拿它当 <Video 1>）。
{
  const blankInfo = await detectBlankVideo(outMp4, { samples: 5 });
  if (blankInfo.blank) {
    await fs.rm(outMp4, { force: true }).catch(() => {});
    await fail(jobId, scene, `预演视频是整段空白画面（抽样 ${blankInfo.sampled} 帧，平均 ${blankInfo.ratioPct}% 纯白）——多半是并发渲染撞车或机位无效；这条视频不产出`);
  }
}
// ⑥-c **单镜空白检测**（用户 2026-11-12）：第 1 镜整镜纯白、后面几镜正常的情况，整段平均会"看起来没问题"。
//   按 shots 的帧区间逐镜抽 2 帧；某一镜两帧都 ≥98% 纯白 → 这一镜的机位无效（多半是机位落在墙外/被体量包住），
//   如实失败并**指出是第几镜**，让镜头方案重排，而不是把白画面当 <Video 1> 喂给出片。
{
  const shotList = Array.isArray(payload.shots) && payload.shots.length ? payload.shots : [];
  if (shotList.length) {
    const info = await detectBlankShots(outMp4, shotList, { fps: Number(payload?.fps) || DEFAULT_FPS });
    if (info.blankShot != null) {
      await fs.rm(outMp4, { force: true }).catch(() => {});
      await fail(jobId, scene, `预演视频第 ${info.blankShot + 1} 镜整镜是空白画面（${info.ratioPct}% 纯白）——机位无效；这条视频不产出，请调整该镜机位后重渲`);
    }
  }
}

// ⑦ 清掉临时文件（白模渲染图 + 原始 mp4 + 本次的镜头表副本），只留正式产物。
//   镜头表副本按运行名分开（并发渲必需），渲完就删，别在 video/ 里越积越多。
await fs.rm(rawDir, { recursive: true, force: true });
await fs.rm(blendGenDir, { recursive: true, force: true });
await fs.rm(shotsSpecOut, { force: true }).catch(() => {});

// ⑧ 清单 video.json（一行记录这次渲了什么，供人核对/下游引用）。
const shotList = Array.isArray(payload.shots) && payload.shots.length
  ? payload.shots
  : (() => { let f = 1; return shots.map((s) => { const e = { camera: s.camera, start: f, frames: s.frames, move: s.move }; f += s.frames; return e; }); })();
// 镜头自检结论（Blender 侧对每镜首/末帧的机位跑的真实射线 + 结果兜底）→ 人话告警；
// 再加一条：镜头表里有没有**下游没实现**的运镜（那些会被按固定镜头出）→ 一并落进 video.json 并打到控制台。
const warnings = [...shotWarnings(payload.shotChecks, false), ...moveWarnings(shotList)];
// 走位表在 Blender 侧的**落地情况**（applied / 缺哪些动作 / 有哪些角色 / notes）：原样进 video.json，供 Node 侧如实转述。
//   missingActions（角色要的动作在白模里找不到，退化成别的）→ 也补进 warnings（**如实报**，别让人以为动作真按写的播了）。
const blockingLanded = payload.blocking && typeof payload.blocking === "object" ? payload.blocking : null;
// **角色根物体丢了 = 硬失败**（用户 2026-10-27 实障）：白模重建时可能把角色丢了（.blend 里找不到 `X·asset`），
//   走位 applied=0，渲出来是一间空房——以前只打一条 ⚠，照样出片/出参考视频，人物凭空消失。
if (blockingLanded && Array.isArray(blockingLanded.missingRoots) && blockingLanded.missingRoots.length) {
  await fail(jobId, scene, `白模里没有这些角色的根物体：${blockingLanded.missingRoots.join("、")}——白模重建时把角色丢了（不是"这一段没人"）。先重跑 3D 白模建模再渲`);
}
if (blockingLanded) {
  for (const m of blockingLanded.missingActions || []) {
    warnings.push(`角色「${m.actor}」要的动作「${m.action}」在白模里找不到 → 这一段**退化成别的动作**（见 video.json 的 blocking.notes）`);
  }
  // **自动记问题台账**（用户 2026-11-09）：同一角色同一动作只记一类（fingerprint 归并 + 复发计数）。
  //   典型：白模按蹲姿烘焙 → 要 `Lie_Supine`/`Sit_Legs_Straight` 的镜头全部退化成蹲姿，画面姿势不对。
  {
    const seen = new Set();
    for (const m of blockingLanded.missingActions || []) {
      const actor = String(m?.actor || "").trim();
      const action = String(m?.action || "").trim();
      if (!actor || !action || seen.has(`${actor}|${action}`)) continue;
      seen.add(`${actor}|${action}`);
      await logIssue(jobId, {
        kind: "contract",
        what: `预演渲染：角色「${actor}」要的动作「${action}」在白模里找不到 → 这一段已退化成别的动作（画面姿势不对）`,
        evidence: `文件 ${videoRel}；白模缺少「${action}」对应的那一具（躺/坐等程序姿态要先按站位 pose 烘进白模）`,
        by: "previs:render", scene, phase: "render-missing-action",
        fingerprint: `previs-pose-missing|${scene}|${actor}|${action}`,
      }).catch(() => {});
    }
  }
  // 走路配速（root motion）**改了 agent 给的位移** → 一并落进 warnings（人要知道它被程序改了，别以为走位原样落地）。
  for (const n of blockingLanded.distanceNotes || []) warnings.push(n);
}
const manifest = {
  scene, at: new Date().toISOString(), provider: "blender-local",
  file: videoRel, frames: Number(payload.frames) || totalFrames, fps: Number(payload.fps) || fps,
  size: Array.isArray(payload.size) ? payload.size : [width, height], shots: shotList,
  shotChecks: Array.isArray(payload.shotChecks) ? payload.shotChecks : [],
  blocking: blockingLanded,
  warnings,
};
if (!noManifest) {
  await fs.writeFile(stateFile(jobId, `scene3d/${key}/video.json`), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  await logEvent(jobId, { type: "previs", provider: "blender-local", scene, phase: "video-done", ok: true, file: videoRel, bytes, frames: manifest.frames, fps: manifest.fps, size: manifest.size, shots: shotList, blocking: blockingLanded, warnings });
  console.log(`[预演视频] ② 完成 → ${videoRel}（${(bytes / 1024 / 1024).toFixed(1)} MB）`);
  console.log(`[预演视频] 共 ${shotList.length} 镜、${manifest.frames} 帧 @${manifest.fps}fps ${manifest.size[0]}×${manifest.size[1]}；清单 → scene3d/${key}/video.json`);
} else {
  console.log(`[预演视频] ② 完成（--no-manifest：不覆盖 video.json）→ ${videoRel}`);
}
// 走位落地情况打到控制台（一眼能看到"谁动起来了、缺了哪个动作"）。
if (blockingLanded) {
  console.log(`[预演视频] 走位落地：applied=${blockingLanded.applied ?? 0}，actors=${(blockingLanded.actors || []).join("/") || "（无）"}，missingActions=${JSON.stringify(blockingLanded.missingActions || [])}`);
  for (const n of blockingLanded.notes || []) console.log(`[预演视频] ⚠ ${n}`);
}
// 运镜自检的告警**打到控制台**（一眼能看到"哪一镜被挡/整幅一色"）；没有就是"这一版的镜头都拍得到"。
for (const w of warnings) console.log(`[预演视频] ⚠ ${w}`);
if (!warnings.length) console.log("[预演视频] 运镜自检：每镜首/末帧视线都没被挡、也不在实体内（Blender 射线实测）");
