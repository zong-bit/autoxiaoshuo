// 按镜渲预演 + 按段拼（用户 2026-10-24 定）：一镜一条 mp4、同一场的镜头共用一份白模 .blend，
//   段＝该段几镜拼起来；重抽一个镜头只重渲那一条，不再整段/整场重来。
//
// 口径（程序只做结构）：
//   · 镜头切分点＝镜头表里每镜的 frames；每镜时长 = frames / fps（段内局部时间）。
//   · 走位表是段内时间（t 从 0 到段时长）；渲某一镜时，把走位裁到该镜的时间窗，端点用前后关键帧**插值**——
//     这样按镜渲和整段渲在镜边界上的人物位置一致（不会每镜都从段首重新开始）。
//   · 「这一镜该出现谁」由**每镜 cast**（`shots-<段>.json` 的 `shot.cast`）唯一决定：
//       cast ＝ 本镜时间窗 [t0,t1) 内有走位/动作的角色（首帧在镜内＝这一镜中途入场；首帧在镜前＝延续）；
//       首帧 t ≥ t1＝这一镜之后才第一次出现 → 不在场；没有 keys 的角色也不在场。
//       程序按 cast 算"这一镜要藏谁"交给 Blender（whitemodel 按 cast 建人、previsvideo 按 cast 兜底显隐）。
//   · 拼段用系统 ffmpeg（`-c copy`，不再编码）；找不到 ffmpeg 就如实失败，由调用方回退整段渲染。
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { V2_ROOT, safeName, stateFile } from "./paths.js";
import { logEvent } from "./log.js";
import { loadSettings } from "./settings.js";
// 取消任务要**立刻停**（用户 2026-10-26）：单步/后台里的 Blender、ffmpeg 子进程也要被杀掉。
import { runChild } from "./jobCancel.js";
// 本机 GPU 闸门（用户 2026-11-12）：按镜渲染也起 Blender，必须与其它 Blender 子进程串行。
import { withBlenderSlot } from "./localGpu.js";
// 段内动作库（Kimodo）：走位表里每个位移段如果已经生成了动作，就优先用它（不再用姿势库的走路动作）。
import { readSegmentMotion } from "./motionStage.js";

const FPS = 24;
const CLIP_TIMEOUT_MS = 30 * 60 * 1000;
const CONCAT_TIMEOUT_MS = 10 * 60 * 1000;

// **渲染并发**（用户 2026-10-26）：逐镜渲是一镜一个 Blender 进程、互相不依赖，可以并行；
//   但 EEVEE 渲视频吃 GPU/CPU，开太多只是互相抢 → 上限用 settings.previs.renderConcurrency（默认 2）。
//   闸门是**进程级全局**的：同一任务里多个场景/段同时渲时也按这一个上限排队。
const DEFAULT_RENDER_CONCURRENCY = 2;
let renderActive = 0;
const renderWaiters = [];

// 每次现读设置（loadSettings 自己有缓存，改了设置能立刻生效）。
export async function renderConcurrency() {
  const st = await loadSettings().catch(() => null);
  const n = Number(st?.previs?.renderConcurrency);
  return Number.isInteger(n) && n >= 1 ? Math.min(8, n) : DEFAULT_RENDER_CONCURRENCY;
}

async function withRenderSlot(fn) {
  const limit = await renderConcurrency();
  if (renderActive >= limit) await new Promise((resolve) => renderWaiters.push(resolve));
  renderActive += 1;
  try {
    return await fn();
  } finally {
    renderActive -= 1;
    const next = renderWaiters.shift();
    if (next) next();
  }
}

// 渲一镜 / 拼一段都走 runChild：取消任务时杀子进程树（Blender 是 node 的孙进程，必须 /T）。
//   env：按**这一次调用**单独传（逐镜并发时每镜的 cast 不同，不能改 process.env 这种全局状态）。
function run(jobId, cmd, args, timeoutMs, cwd = V2_ROOT, env = null) {
  return runChild(jobId, cmd, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, cwd, ...(env ? { env } : {}) });
}

// 角度插值走最短弧（0/360 之间不会绕一大圈）。
function lerpAngle(a, b, r) {
  const d = ((Number(b) - Number(a) + 540) % 360) - 180;
  return (Number(a) + d * r + 360) % 360;
}

function keyAt(keys, t) {
  const ks = Array.isArray(keys) ? keys : [];
  if (!ks.length) return null;
  if (t <= ks[0].t) return { ...ks[0], t: 0 };
  const last = ks[ks.length - 1];
  if (t >= last.t) return { ...last, t: 0 };
  for (let i = 0; i < ks.length - 1; i += 1) {
    const a = ks[i];
    const b = ks[i + 1];
    if (t < a.t || t > b.t) continue;
    const r = (t - a.t) / Math.max(1e-6, b.t - a.t);
    return {
      t: 0,
      pos: [a.pos[0] + (b.pos[0] - a.pos[0]) * r, a.pos[1] + (b.pos[1] - a.pos[1]) * r, a.pos[2] + (b.pos[2] - a.pos[2]) * r],
      heading: lerpAngle(a.heading, b.heading, r),
      action: a.action,   // 动作保持起点那一镜的动作（动作切换点在关键帧上）
      why: "按镜切分：起点由前后关键帧插值",
    };
  }
  return { ...last, t: 0 };
}

// **渲完的画面自检**（用户 2026-11-06：「这个镜头实际能看到什么到底有没有验证过？」）：
//   以前所有检查都在"计划层"（坐标/距离/角度/在不在房间），**从没看过真正渲出来的像素**——
//   所以一段里 40% 的帧是一整块白，闸门照样放行。这里直接读 mp4 的像素：
//   每帧缩到 64×64 灰度算标准差，<4 就是"一面白/一片纯色"（没有人、没有陈设）。
//   返回 { frames, flatRatio, flatRuns }，由调用方决定要不要打回。
export async function measureFlatVideo(absPath, fps = 8) {
  const buf = await new Promise((resolve, reject) => {
    const p = spawn("ffmpeg", ["-v", "error", "-i", absPath, "-vf", `fps=${fps},scale=64:64,format=gray`, "-f", "rawvideo", "-"], { windowsHide: true });
    const chunks = [];
    p.stdout.on("data", (c) => chunks.push(c));
    p.on("error", reject);
    p.on("close", (code) => (code === 0 ? resolve(Buffer.concat(chunks)) : reject(new Error(`ffmpeg 读帧失败（code ${code}）：${absPath}`))));
  });
  const F = 64 * 64;
  const total = Math.floor(buf.length / F);
  const frames = [];
  for (let i = 0; i < total; i += 1) {
    let s = 0;
    let s2 = 0;
    for (let j = 0; j < F; j += 1) { const v = buf[i * F + j]; s += v; s2 += v * v; }
    const m = s / F;
    const sd = Math.sqrt(Math.max(0, s2 / F - m * m));
    frames.push({ t: i / fps, flat: sd < 4, mean: m, sd });
  }
  const flat = frames.filter((f) => f.flat);
  const runs = [];
  for (const f of flat) {
    const last = runs[runs.length - 1];
    if (last && f.t - last.end <= 1 / fps + 1e-6) last.end = f.t;
    else runs.push({ start: f.t, end: f.t });
  }
  return { frames, total, flatRatio: total ? flat.length / total : 0, flatRuns: runs };
}

// **一段的走位统一取法**（唯一入口）：调用方传进来的"块"有三种形状——
//   · 方案里的块：`{ blocking: [actor…] }`
//   · 派生镜头表 `shots-<n>.json`：`{ blocking: { fps, durationSeconds, actors: [actor…] } }`
//   · 早期/其它路径：`{ actors: [actor…] }`
//   以前各读各的（`block.blocking` 只认数组），传进来是对象时读成空 → 隐藏名单算成"本段全员"，
//   实测 job-c4dd80 第 1 段把主角隐藏、把后面才出场的两个拆件工留在画面里。
export function blockActors(block) {
  if (!block || typeof block !== "object") return [];
  if (Array.isArray(block.blocking)) return block.blocking;
  if (Array.isArray(block.blocking?.actors)) return block.blocking.actors;
  if (Array.isArray(block.actors)) return block.actors;
  return [];
}

// 把一段的走位裁到 [startSec, endSec]（段内局部时间）→ 该镜的走位（t 从 0 起）。
export function trimBlocking(block, startSec, endSec) {
  const actors = blockActors(block);
  const out = [];
  for (const a of actors) {
    const src = Array.isArray(a.keys) ? a.keys : [];
    if (!src.length) continue;
    const firstT = Number(src[0].t) || 0;
    const lastT = Number(src[src.length - 1].t) || 0;
    // 这个人在本镜的整个时间窗里都还没登场（首次关键帧晚于镜尾）→ 本镜不给他走位（由 hidden 隐藏）。
    if (firstT > endSec + 1e-3) continue;
    const inWin = src.filter((k) => Number(k.t) >= startSec && Number(k.t) <= endSec)
      .map((k) => ({ ...k, t: Number(k.t) - startSec }));
    const merged = [];
    // 只在"镜首之前已经有他的关键帧"时才插值起点；否则他的第一次出现就在窗内（不能提前到 0 秒）。
    if (firstT <= startSec + 1e-3) {
      const head = keyAt(src, startSec);
      if (head) merged.push(head);
    }
    for (const k of inWin) if (!merged.some((x) => Math.abs(x.t - k.t) < 1e-3)) merged.push(k);
    if (lastT > startSec + 1e-3) {
      const tail = keyAt(src, endSec);
      if (tail && !merged.some((x) => Math.abs(x.t - (endSec - startSec)) < 1e-3)) {
        merged.push({ ...tail, t: Math.max(0, endSec - startSec) });
      }
    }
    merged.sort((x, y) => x.t - y.t);
    if (merged.length) out.push({ occupant: a.occupant, keys: merged });
  }
  return out;
}

// 本段走位里有 keys 的角色名（去重）：cast 与隐藏名单都从这里取，避免各处各读一套。
export function blockingActorNames(block) {
  return [...new Set(blockActors(block).map((a) => String(a?.occupant || "").trim()).filter(Boolean))];
}

// **每镜 cast 的唯一口径**（写进 `shots-<段>.json` 的 `shot.cast`，渲染时也用它算隐藏名单）：
//   · 时间窗 [startSec, endSec) 是本镜在**段内**的秒数（＝前面各镜 frames 累加 / fps）；
//   · 角色"有位置/动作"＝ 它有至少一个 keys，且**首帧 t < endSec**：
//       - 首帧落在镜内 → 这一镜中途入场（他的第一帧就在 t>0，不会提前出现在镜首）；
//       - 首帧落在镜前 → 按插值/保持延续，这一镜开始时他本来就在场里；
//   · 首帧 t ≥ endSec ＝ 这一镜之后才第一次出现 → 不在场；没有 keys 的角色也不在场（没位置没动作）。
//   派生镜头表时写 cast、渲染时算隐藏名单，两边都调这一个函数（规则只有一份）。
export function castForWindow(actors, startSec, endSec) {
  const t1 = Number(endSec) || 0;
  const out = [];
  for (const a of Array.isArray(actors) ? actors : []) {
    const who = String(a?.occupant || "").trim();
    if (!who || out.includes(who)) continue;
    const keys = Array.isArray(a?.keys) ? a.keys : [];
    const ts = keys.map((k) => Number(k?.t)).filter((t) => Number.isFinite(t));
    if (!ts.length) continue;
    if (Math.min(...ts) >= t1 - 1e-3) continue;
    out.push(who);
  }
  return out;
}

// 某一时刻的在场角色（只渲首帧的路径用，例如人物位置关系图）：首帧 t ≤ 该时刻才算已在场。
export function castAtTime(actors, t) {
  const at = Number(t) || 0;
  const out = [];
  for (const a of Array.isArray(actors) ? actors : []) {
    const who = String(a?.occupant || "").trim();
    if (!who || out.includes(who)) continue;
    const keys = Array.isArray(a?.keys) ? a.keys : [];
    const ts = keys.map((k) => Number(k?.t)).filter((x) => Number.isFinite(x));
    if (!ts.length) continue;
    if (Math.min(...ts) > at + 1e-3) continue;
    out.push(who);
  }
  return out;
}

// 给一镜表挂上 cast（缺就按上面的规则从走位算）：派生镜头表与渲染前补 cast 都走这里。
//   只**增加** cast 字段，其余字段原样保留（不改机位/帧数/运镜）。
export function withShotCast(shots, block) {
  const actors = blockActors(block);
  const list = Array.isArray(shots) ? shots : [];
  let cursor = 0;
  return list.map((shot) => {
    const dur = Number(shot?.frames) / FPS;
    const start = cursor;
    const end = cursor + dur;
    cursor = end;
    return { ...shot, cast: castForWindow(actors, start, end) };
  });
}

// 一段里所有镜头 cast 的并集（"一次渲一段"的路径用：整段兜底渲染 / 参考机位监看 / 关键帧）。
export function unionCast(shots, block) {
  const out = [];
  for (const s of withShotCast(shots, block)) for (const n of s.cast) if (!out.includes(n)) out.push(n);
  return out;
}

// 场景里登记过、但不在 cast 里的人（＝这一镜要藏掉的人）：occupants 与走位名单一起算，避免漏。
export function hiddenByCast(occupants, block, cast) {
  const want = new Set((Array.isArray(cast) ? cast : []).map((n) => String(n || "").trim()).filter(Boolean));
  const known = [...new Set([...(Array.isArray(occupants) ? occupants : []), ...blockingActorNames(block)])]
    .map((n) => String(n || "").trim()).filter(Boolean);
  return known.filter((n) => !want.has(n));
}

// 旧口径（兼容旧任务 / settings.previs.requireCast === false）：按时间窗算"这一镜不该出现的人"。
export function hiddenActorsForShot({ occupants = [], block, startSec, endSec }) {
  return hiddenByCast(occupants, block, castForWindow(blockActors(block), startSec, endSec));
}

export function shotClipRel(key, segIndex, shotIndex) {
  return `scene3d/${key}/video/_clips/seg${segIndex}-shot${String(shotIndex + 1).padStart(2, "0")}.mp4`;
}

// **片段渲染口径版本**（用户 2026-10-25 实障："页面是新渲染的，但内容还是旧的"）：
//   逐镜片段只按"比镜头计划新"复用，**不看渲染器改没改** → 改了 previsvideo.py 的摆位逻辑后，
//   旧片段照样被复用、拼出来的视频内容一点没变（字节数甚至因重新封装而变了，更像"已更新"）。
//   改了**摆位/朝向/动作/相机**这类渲染口径就把这个数 +1：旧片段全部作废、逐镜重渲一次。
//   v2：躺姿走位改成"身体中心 = 走位 pos"（此前按脚底，导致人整体前移 ~0.87m、上半身出台）。
//   v3（2026-11-04）：可动件固定末态（门不再每镜重播开合）+ 躺姿角色按动作名切"躺/站替身"（翻身下床能蹲起来）。
//   v4（2026-11-16）：每镜 cast（谁在这一镜里）成为显隐的唯一事实源——白模按 cast 建人、渲染按 cast 兜底显隐。
//     隐藏口径变了，旧片段一律作废（否则"后进场的人一开始就有"的旧片段会被当成新片段复用）。
export const CLIP_RENDER_VERSION = 4;

// 按镜渲：缺哪条渲哪条（已渲、比 plan 新、且**是当前渲染口径**的直接复用），返回该段按顺序的 clip 相对路径。
export async function ensureShotClips({ jobId, scene, key, seg, block, shots, occupants = [], planAtMs = 0, planRel = "", size = [608, 352], hiddenBoxes = [] }) {
  const shotsList = Array.isArray(shots) ? shots : [];
  if (!shotsList.length) throw new Error("这一镜表是空的：没有镜头可渲");
  // **缺 cast 就报错，不默认全员**（用户 2026-11-16）：cast 是"这一镜该出现谁"的唯一事实源；
  //   旧任务（镜头表里没有 cast）可按 settings.previs.requireCast=false 回退到旧口径，但默认要求新表带 cast。
  const stCfg = await loadSettings().catch(() => null);
  const requireCast = stCfg?.previs?.requireCast !== false;
  const castOf = (i) => {
    const raw = shotsList[i]?.cast;
    const list = Array.isArray(raw) ? raw.map((n) => String(n || "").trim()).filter(Boolean) : null;
    if (list) return list;
    if (requireCast) {
      throw new Error(`${planRel || "镜头表"} 第 ${i + 1} 镜缺 cast 字段（本镜在场角色名单）——不能默认全员；`
        + `请重新生成这一段镜头表，或把 settings.previs.requireCast 设为 false 走旧口径`);
    }
    return null;
  };
  // 旧口径回退要如实说明（不静默）：整份表里只要有镜头缺 cast 就记一条。
  if (!requireCast && shotsList.some((s) => !Array.isArray(s?.cast))) {
    await logEvent(jobId, {
      type: "previs", scene, segment: seg.index, phase: "cast-fallback",
      note: `镜头表 ${planRel || "(未命名)"} 缺 cast（settings.previs.requireCast=false）→ 回退旧口径：按走位首帧算隐藏名单`,
    }).catch(() => {});
  }
  const clipDirRel = `scene3d/${key}/video/_clips`;
  await fs.mkdir(stateFile(jobId, clipDirRel), { recursive: true });
  const verRel = `${clipDirRel}/.render-version`;
  const verOld = Number(String(await fs.readFile(stateFile(jobId, verRel), "utf8").catch(() => "0")).trim()) || 0;
  const clipsFresh = verOld === CLIP_RENDER_VERSION;

  // **长渲染期间的快照校验**（用户 2026-10-25）：逐镜渲一次要几十秒，整段几分钟；期间镜头表若被重排，
  //   旧表渲出来的片段会带着**新的 mtime** 落盘 → 之后所有人都以为它是新的（"页面新渲染、内容还是旧的"）。
  //   planAtMs 是调用方读镜头表时记的 mtime；每渲完一条再 stat 一次，变了就整批作废、不写口径版本。
  const planMtimeNow = async () => (planRel ? Number((await fs.stat(stateFile(jobId, planRel)).catch(() => null))?.mtimeMs || 0) : 0);
  const planChanged = async () => {
    if (!planRel || !planAtMs) return false;
    const now = await planMtimeNow();
    return Boolean(now) && Math.round(now) !== Math.round(Number(planAtMs));
  };
  if (await planChanged()) {
    throw new Error(`镜头表在渲片段之前就变了（${planRel}）——这一批片段会按旧镜头表渲，已拒绝，请按当前镜头表重跑`);
  }

  // 先把每镜的段内起止秒算出来（与镜头表同一口径：frames / fps）。
  const windows = [];
  let cursor = 0;
  for (const s of shotsList) {
    const dur = Number(s.frames) / FPS;
    windows.push({ start: cursor, end: cursor + dur });
    cursor += dur;
  }

  // 段内动作库：**跨镜的段落按镜头切片**（用户 2026-11-29：翻身下床 2.8s，必然跨 2–3 个镜头）。
  //   以前只取"整段落在这一镜时间窗内"的 → 下床/起身这种跨镜动作永远用不上，白模只能瞬间换姿势。
  //   现在把重叠部分切给每一镜，并给出 `offset`（这一镜从动作的第几秒开始播）。
  //   `headSeconds`＝动作开头的"站姿起手"（Kimodo 只有文本、没有起始姿势约束）——
  //   这一段让给坐/躺的姿势库动作，别让角色先站起来再滚。
  const motionAll = await readSegmentMotion(jobId, key, seg.index).catch(() => []);
  const motionForWindow = (start, end) => (motionAll || [])
    .map((m) => {
      const head = Math.max(0, Number(m.headSeconds) || 0);
      return { m, head, a0: Number(m.t0) + head, a1: Number(m.t1) };
    })
    .filter((x) => x.a1 > start + 0.01 && x.a0 < end - 0.01)
    .map((x) => ({
      actor: x.m.actor, action: x.m.action, actionBlend: x.m.actionBlend,
      // meters＝动作实际覆盖的距离（Kimodo 侧按动作应有的速度拉长过）；渲染时走位要按它走。
      meters: Number(x.m.meters) || 0,
      t0: Number(Math.max(0, x.a0 - start).toFixed(2)),
      t1: Number(Math.min(Number(end) - start, x.a1 - start).toFixed(2)),
      // 这一镜从动作的第几秒开始播（跨镜切片 + 跳过站姿起手）。
      offset: Number((Math.max(0, start - x.a0) + x.head).toFixed(2)),
    }));

  // **逐镜定义指纹**（2026-10-30 根因）：复用以前只看"片段比镜头表新 + 渲染口径版本"——
  //   实测 job-88f313：镜头表被重排/缩短后，`_clips` 里仍是旧的（更长的）片段、mtime 反而比镜头表新，
  //   于是被当成"新的"复用 → 整场拼成 394 秒，而当时镜头表合计只有 ~208 秒（用户报障："预演 6 分钟"）。
  //   现在每段落一份"逐镜定义指纹"（机位/帧数/运镜/机位定义/隐藏的人与物）；定义一变该段旧片段全部作废重渲。
  const sigRows = shotsList.map((s, i) => {
    const cast = castOf(i);
    return JSON.stringify({
      // **渲染口径版本也进每条指纹**（2026-11-04）：只写一个 `.render-version` 文件的话，
      //   第一次渲完就把它更新成新版本 → 后面每一段都被当成"已经是新口径"而复用旧片段
      //   （实测：升版本后只有当前这一段重渲，其余 17 段还是旧内容）。
      v: CLIP_RENDER_VERSION,
      camera: s.camera, frames: Number(s.frames), move: s.move, amount: s.amount ?? null,
      cameraDef: s.cameraDef || null,
      autoFit: s.autoFit === false ? false : null,
      // 穿墙/剖面：隐藏名单变了（或这一镜从常规改成穿墙）也必须重渲。
      xray: s.xray || null,
      // cast 变了＝这一镜该出现的人变了 → 必须重渲（不能拿旧片段顶替）。
      cast,
      hidden: cast
        ? hiddenByCast(occupants, block, cast)
        : hiddenActorsForShot({ occupants, block, startSec: windows[i].start, endSec: windows[i].end }),
      hiddenBoxes,
      // **走位也要进指纹**（2026-11-03 实障 job-c47d50）：以前只比机位/帧数/运镜/隐藏——
      //   只改走位（人从台面上改到台子底下）时指纹不变，旧片段被当成"新的"复用，
      //   页面/视频看着是新的、内容还是旧的。走位一变，这一镜就重渲。
      blocking: trimBlocking(block, windows[i].start, windows[i].end),
      // 动作库变了也要重渲（否则旧片段带着旧动作被当成"新的"复用）。
      motion: motionForWindow(windows[i].start, windows[i].end),
    });
  });
  const sigRel = `${clipDirRel}/.sig-${seg.index}.json`;
  const sigOld = await fs.readFile(stateFile(jobId, sigRel), "utf8").then((t) => JSON.parse(t)).catch(() => null);
  const sameSig = Array.isArray(sigOld) && sigOld.length === sigRows.length && sigOld.every((v, i) => v === sigRows[i]);
  if (!sameSig) {
    // 多删掉旧表里多出来的（比如 100 镜缩到 16 镜），别在 _clips 里留下永远用不到的长片段。
    const oldLen = Array.isArray(sigOld) ? sigOld.length : 0;
    for (let i = 0; i < Math.max(shotsList.length, oldLen); i += 1) {
      await fs.rm(stateFile(jobId, shotClipRel(key, seg.index, i)), { force: true }).catch(() => {});
    }
    await fs.rm(stateFile(jobId, sigRel), { force: true }).catch(() => {});
  }

  // 先把能复用的挑掉，剩下的排进任务表（顺序＝段内镜序；渲染时按并发闸门跑）。
  const clips = new Array(shotsList.length).fill("");
  const todo = [];
  let reused = 0;
  let rendered = 0;
  for (let i = 0; i < shotsList.length; i += 1) {
    const rel = shotClipRel(key, seg.index, i);
    const abs = stateFile(jobId, rel);
    const st = await fs.stat(abs).catch(() => null);
    // **只看逐镜定义指纹，不再要求"片段比 plan.at 新"**（用户 2026-11-19）：
    //   以前计划每重写一次 plan.at 就变新 → 整场 20 多段的所有片段全被判旧、全部重渲，
    //   Blender 一渲就是几十分钟，期间 LLM 全空转、本机 ComfyUI 又被本机 GPU 互斥挡住
    //   （实障 job-5e46fb：10:20 还在渲已完成段的 clip-7-2）。
    //   sigRows 已经含机位/帧数/运镜/走位/隐藏角色/渲染口径版本——定义没变就该复用。
    if (sameSig && clipsFresh && st?.isFile() && st.size > 0) {
      clips[i] = rel;
      reused += 1;
      continue;
    }
    todo.push(i);
  }

  const producedAbs = [];   // 这一批新渲出来的片段（失败/计划中途变了 → 整批清掉，不留半成品）
  let failure = null;

  const renderOne = async (i) => {
    if (await planChanged()) {
      throw new Error(`镜头表在渲第 ${i + 1} 镜之前变了（${planRel}）——这一批片段会按旧镜头表渲，已拒绝，请按当前镜头表重跑`);
    }
    const rel = shotClipRel(key, seg.index, i);
    const abs = stateFile(jobId, rel);
    const { start, end } = windows[i];
    const shot = shotsList[i];
    const blocking = trimBlocking(block, start, end);
    // 这一镜该出现谁＝镜头表里的 shot.cast（唯一事实源）；缺 cast 时按 requireCast 报错或回退旧口径。
    const cast = castOf(i);
    const hidden = cast
      ? hiddenByCast(occupants, block, cast)
      : hiddenActorsForShot({ occupants, block, startSec: start, endSec: end });
    // **穿墙/剖面**（用户 2026-11-19）：这一镜临时隐藏挡在机位与主体之间的体量；机位也不再被"挪出墙"。
    const xrayHide = Array.isArray(shot?.xray?.hide) ? shot.xray.hide.filter(Boolean) : [];
    const hideBoxesForShot = [...new Set([...hiddenBoxes, ...xrayHide])];
    // 临时规格：只含这一镜 + 裁好的走位 + 该隐藏的人/物（写在任务 state 的临时目录里，用完即覆盖）。
    const tmpName = safeName(`clip-${seg.index}-${i + 1}`, "clip");
    const tmpRel = `scene3d/${key}/video/_clips/_spec-${tmpName}.json`;
    const spec = {
      name: tmpName, width: size[0], height: size[1], fps: FPS,
      shots: [{
        camera: shot.camera, frames: Number(shot.frames), move: shot.move,
        ...(shot.amount == null ? {} : { amount: shot.amount }),
        // **每镜自带的机位定义**（用户 2026-10-25 定）：有就在这镜里现建一台相机（按拍摄内容定的位置/朝向/焦距）。
        ...(shot.cameraDef ? { cameraDef: shot.cameraDef } : {}),
        // `autoFit:false`＝这一镜按给定机位/焦距出，**不要**为了"把全员框进来"改机位（切镜/单拍某人用）。
        ...(shot.autoFit === false ? { autoFit: false } : {}),
      }],
      blocking: { fps: FPS, durationSeconds: Number(block?.estSeconds) || (end), actors: blocking },
    };
    const motion = motionForWindow(start, end);
    if (motion.length) spec.motion = motion;
    await fs.writeFile(stateFile(jobId, tmpRel), `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    const script = path.join(V2_ROOT, "tools", "previs-video.mjs");
    const args = [script, jobId, scene, "--shots", stateFile(jobId, tmpRel), "--blocking", stateFile(jobId, tmpRel), "--reuse-blend"];
    if (hidden.length) args.push("--hide-actors", hidden.join(","));
    if (hideBoxesForShot.length) args.push("--hide-boxes", hideBoxesForShot.join(","));
    // 穿墙/剖面机位：告诉 Blender 不要把这台相机"挪出墙"（它本来就是故意放进去/放外面的）。
    if (shot?.xray) args.push("--xray-camera", String(shot.camera || ""));
    // cast 传给 Blender 走**环境变量**：tools/previs-video.mjs 只转发固定参数，不认自定义字段，
    //   而 whitemodel.py / previsvideo.py 都继承这条进程的环境（同一次渲染内有效，并发各镜互不影响）。
    const renderEnv = cast ? { ...process.env, PREVIS_CAST: cast.join(",") } : null;
    await withRenderSlot(() => withBlenderSlot(() => run(jobId, process.execPath, args, CLIP_TIMEOUT_MS, V2_ROOT, renderEnv), { jobId }));
    const produced = stateFile(jobId, `scene3d/${key}/video/${tmpName}.mp4`);
    const pst = await fs.stat(produced).catch(() => null);
    if (!pst?.isFile() || !pst.size) throw new Error(`第 ${seg.index} 段第 ${i + 1} 镜没渲出 mp4（${tmpName}.mp4）`);
    if (await planChanged()) {
      await fs.rm(produced, { force: true }).catch(() => {});
      throw new Error(`镜头表在渲第 ${i + 1} 镜期间变了（${planRel}）——这一条按旧镜头表渲的，已作废，请重跑`);
    }
    await fs.rename(produced, abs).catch(async () => {
      await fs.copyFile(produced, abs);
      await fs.rm(produced, { force: true });
    });
    producedAbs.push(abs);
    clips[i] = rel;
    rendered += 1;
    await logEvent(jobId, {
      type: "previs", scene, segment: seg.index, phase: "shot-clip", shot: i + 1,
      frames: Number(shot.frames), camera: shot.camera, cast, hiddenActors: hidden.length, hiddenBoxes: hiddenBoxes.length,
    }).catch(() => {});
  };

  // **逐镜并发**（用户 2026-10-26）：一镜一个 Blender 进程、互不依赖 → 同时开 N 条（N＝settings.previs.renderConcurrency）；
  //   真正卡并发的是 withRenderSlot（进程级闸门），这里只是把任务喂进去。
  if (todo.length) {
    const limit = Math.min(await renderConcurrency(), todo.length);
    let next = 0;
    const worker = async () => {
      while (!failure) {
        const i = todo[next];
        next += 1;
        if (i == null) return;
        try {
          await renderOne(i);
        } catch (error) {
          failure = failure || error;
        }
      }
    };
    await Promise.all(Array.from({ length: limit }, () => worker()));
  }
  if (failure) {
    // 一镜失败 / 计划中途变了 → 这一批不写渲染口径版本（下次本来就不能复用）→ 已渲好的也清掉，别留"新旧混着"的片段。
    for (const abs of producedAbs) await fs.rm(abs, { force: true }).catch(() => {});
    throw failure;
  }
  // 这一段的片段现在**确实**对应当前镜头表 → 记下逐镜定义指纹，下一轮按它判断能不能复用。
  await fs.writeFile(stateFile(jobId, sigRel), `${JSON.stringify(sigRows)}\n`, "utf8").catch(() => {});
  // 全部片段渲完（或本来就都是当前口径）→ 记下这一批的渲染口径版本，下一轮才能放心复用。
  if (!clipsFresh) {
    await fs.writeFile(stateFile(jobId, verRel), `${CLIP_RENDER_VERSION}\n`, "utf8").catch(() => {});
    await logEvent(jobId, {
      type: "previs", scene, segment: seg.index, phase: "clips-rerendered",
      from: verOld, to: CLIP_RENDER_VERSION, rendered,
      note: `片段渲染口径从 v${verOld} 升到 v${CLIP_RENDER_VERSION}：旧片段全部作废、逐镜重渲 ${rendered} 条`,
    }).catch(() => {});
  }
  return { clips, rendered, reused, windows };
}

// 按段拼：把该段的几条镜头 mp4 用 ffmpeg -c copy 顺序拼成一条（不重新编码）。
// **片段没变就不重拼**（用户 2026-10-27：「内容没变就别重写、别顶 mtime」）：
//   每次准备一段都会把整场 mp4 重拼一遍，重拼只会把 mtime 顶新 → 下游（提示词/质检指纹）误判"视频变新了"，
//   于是又重写提示词、又重跑质检，形成闭环空转。这里先比「片段列表（相对路径+mtime+size）+ 上次成品字节数」：
//   逐项没变就直接返回复用，连 ffmpeg 都不起。
export async function concatShotClips({ jobId, key, clips, outRel, name }) {
  const sigRel = `scene3d/${key}/video/_clips/.concat-${safeName(name, "seg")}.json`;
  const sigRelAbs = stateFile(jobId, sigRel);
  const parts = [];
  for (const rel of clips) {
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    parts.push(st ? `${rel}:${Math.round(st.mtimeMs)}:${st.size}` : `${rel}:-`);
  }
  const sig = parts.join("|");
  const prev = await fs.readFile(sigRelAbs, "utf8").then((t) => JSON.parse(t)).catch(() => null);
  const outSt = await fs.stat(stateFile(jobId, outRel)).catch(() => null);
  if (prev && prev.sig === sig && outSt?.isFile() && outSt.size === Number(prev.bytes || 0)) {
    return { bytes: outSt.size, reused: true };
  }

  const list = clips.map((rel) => stateFile(jobId, rel).replace(/\\/g, "/").replace(/'/g, "'\\''"));
  const listRel = `scene3d/${key}/video/_clips/_concat-${safeName(name, "seg")}.txt`;
  await fs.writeFile(stateFile(jobId, listRel), list.map((p) => `file '${p}'`).join("\n") + "\n", "utf8");
  const outAbs = stateFile(jobId, outRel);
  await fs.mkdir(path.dirname(outAbs), { recursive: true });
  await run(jobId, "ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", stateFile(jobId, listRel), "-c", "copy", outAbs], CONCAT_TIMEOUT_MS);
  await fs.rm(stateFile(jobId, listRel), { force: true }).catch(() => {});
  const st = await fs.stat(outAbs).catch(() => null);
  if (!st?.isFile() || !st.size) throw new Error(`拼接后没有成片：${outRel}`);
  await fs.writeFile(sigRelAbs, JSON.stringify({ sig, bytes: st.size, clips: clips.length, at: new Date().toISOString() }), "utf8").catch(() => {});
  return { bytes: st.size, reused: false };
}
