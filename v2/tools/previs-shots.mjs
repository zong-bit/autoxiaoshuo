// 为「一段戏」并行排 N 套「机位＋运镜」方案 → 互相讨论（评审）→ 导演（人）拍板 → 合成 3D 预演视频。
//
// 为什么单独一个入口（照 tools/previs-run.mjs 的取舍）：这一步**慢**（要并行真调几次模型、还可能起 Blender 渲视频），
//   不该塞进批量回归；调试点/验收时单独跑。它**会真的写任务产物**（scene3d/<场景>/shots-<段号>.json），
//   拍板 + --render 时还会调 tools/previs-video.mjs 渲 mp4。
//
// 用法：
//   node tools/previs-shots.mjs <jobId> "<场景名>" <段号> [--proposals 3] [--pick <序号>] [--reason "…"] [--render] [--style "<一句话取向>"]
//     · --proposals N  并行产几套（默认 3，2–5）
//     · --pick N       导演拍板用第 N 套（不给就只出方案+评审、**不渲**）
//     · --reason "…"   拍板理由：--pick 与评审推荐不一致时**必填**（程序不许悄悄绕过评审）
//     · --render       把拍板那套交给 tools/previs-video.mjs 渲预演视频（要配合 --pick）
//     · --style "…"    **可选、一次性**：把这句取向只替换**第 1 套**方案的取向（做一次性"换一种取向"试验用，
//                      例：本次"多给特写"）。不给 --style 时行为与现状**完全一样**；提示词默认口径**未改**。
import { loadSettings } from "../lib/settings.js";
import { runPrevisShots } from "../lib/previsShots.js";
import { safeName } from "../lib/paths.js";

function usage() {
  console.error('用法：node tools/previs-shots.mjs <jobId> "<场景名>" <段号> [--proposals 3] [--pick <序号>] [--reason "…"] [--render] [--style "<一句话取向>"] [--replan] [--force] [--no-stills-review]');
}

const argv = process.argv.slice(2);
const jobId = argv[0];
const scene = argv[1];
const segmentRaw = argv[2];
if (!jobId || !scene || !segmentRaw || scene.startsWith("--") || segmentRaw.startsWith("--")) { usage(); process.exit(2); }
const segment = Number(segmentRaw);

let countArg = "";
let pickArg = "";
let reasonArg = "";
let styleArg = "";
let render = false;
// `--replan`：**强制整场重排**（不复用旧计划、不走增量补段）。用途：要重新看 N 套方案时。
let replan = false;
// `--no-stills-review`：关掉"把每镜实际画面回给分镜师、让它自己调机位"这一步（默认开）。
let stillsReview = true;
// `--force`：**强制重写这一段这一块**（计划还是新的也重排）。用于"计划已经判过了、但要按新规则再看一遍"。
let forceScoped = false;
for (let i = 3; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--proposals") countArg = argv[i += 1] || "";
  else if (a === "--pick") pickArg = argv[i += 1] || "";
  else if (a === "--reason") reasonArg = argv[i += 1] || "";
  else if (a === "--style") styleArg = argv[i += 1] || "";
  else if (a === "--render") render = true;
  else if (a === "--replan") replan = true;
  else if (a === "--no-stills-review") stillsReview = false;
  else if (a === "--force") forceScoped = true;
  else { console.error(`[预演分镜] 不认识的参数：${a}`); usage(); process.exit(2); }
}

const settings = await loadSettings();
const key = safeName(scene, "scene");
console.log(`[预演分镜] 任务=${jobId} 场景=${scene} 段=${segment}${render ? " --render" : ""}${styleArg ? ` --style「${styleArg}」` : ""}`);

const out = await runPrevisShots(
  { scene, segment, proposals: countArg ? Number(countArg) : 3, pick: pickArg, reason: reasonArg, render, style: styleArg, replan, stillsReview, scoped: forceScoped },
  { jobId, settings, signal: null, round: 0 },
);

if (!out.ok) {
  console.error(`[预演分镜] 失败：${out.error}`);
  // 已经产出的方案/评审也照实摆出来（不静默吞掉），便于人看是哪一步断的。
  for (const line of printProposals(out.proposals || [])) console.log(line);
  process.exit(1);
}

const target = Number.isFinite(Number(out.estSeconds)) && Number(out.estSeconds) > 0
  ? `${out.estSeconds} 秒 ≈ ${Math.round(out.estSeconds * 24)} 帧 → 网格锚 ${out.targetFrames} 帧`
  : "整场（多段）";
console.log(`[预演分镜] 可用机位：${out.cameras.join("/")}；目标：${target}`);

// ① 每套方案一行摘要（几镜、总帧数、每镜 camera/move）。
console.log("[预演分镜] ① 方案：");
for (const line of printProposals(out.proposals)) console.log(line);
for (const f of out.failed || []) console.log(`[预演分镜]   ⚠ 第 ${f.index} 套没产出：${f.error}`);

// ② 评审（推荐 + 理由 + 可否合并；逐套优缺点也摆出来）。
console.log("[预演分镜] ② 评审：");
printReview(out.review);

// ③ 拍板结果。
if (out.picked == null) {
  console.log("[预演分镜] ③ 未拍板 —— 请用 `--pick N` 拍板用哪套（本步只出方案与评审，**不渲视频**）");
} else {
  const p = out.proposals.find((x) => x.index === out.picked);
  const shots = p && Array.isArray(p.blocks) ? p.blocks.flatMap((b) => (Array.isArray(b.shots) ? b.shots : [])) : [];
  console.log(`[预演分镜] ③ 拍板：方案 ${out.picked}（人指定）；${p ? `${p.blocks.length} 段、${shots.length} 镜、共 ${shots.reduce((n, s) => n + (Number(s.frames) || 0), 0)} 帧` : ""}`);
  console.log(`[预演分镜]    镜头表 → ${out.manifestRel}`);
}

// ④ 渲染结果（--render 才有）。
if (out.render) {
  if (out.render.unsupportedMoves && out.render.unsupportedMoves.length) {
    console.log(`[预演分镜]    ⚠ 拍板那套用了下游暂时拍不出来的运镜（${out.render.unsupportedMoves.join("/")}）——previsvideo.py 还没实现这几个，它们会按**固定镜头**出`);
  }
  console.log(`[预演分镜] ④ 视频 → ${out.render.videoRel}`);
  // 走位表在 Blender 侧的落地情况（applied / 缺哪些动作 / 有哪些角色 / notes）——**如实**摆出来。
  if (out.render.blocking) {
    const b = out.render.blocking;
    console.log(`[预演分镜]    走位落地：applied=${b.applied ?? 0}，actors=${(b.actors || []).join("/") || "（无）"}，missingActions=${JSON.stringify(b.missingActions || [])}`);
    for (const n of b.notes || []) console.log(`[预演分镜]    ⚠ ${n}`);
  }
  if (!out.render.warnings.length) console.log("[预演分镜] 运镜自检：每镜首/末帧视线都没被挡、也不在实体内（Blender 射线实测）");
  for (const w of out.render.warnings) console.log(`[预演分镜] ⚠ ${w}`);
}
process.exit(0);

// 每套方案一行总览 + 逐段镜头 + 逐段走位（走位在块里，不在方案顶层）。
function printProposals(proposals) {
  const lines = [];
  for (const p of proposals) {
    const blocks = Array.isArray(p.blocks) ? p.blocks : [];
    const allShots = blocks.flatMap((b) => (Array.isArray(b.shots) ? b.shots : []));
    const total = allShots.reduce((n, s) => n + (Number(s.frames) || 0), 0);
    lines.push(`[预演分镜]   方案 ${p.index}${p.orientation ? `（取向：${p.orientation}）` : ""}：${blocks.length} 段、${allShots.length} 镜、共 ${total} 帧`);
    for (const b of blocks) {
      const shots = Array.isArray(b.shots) ? b.shots : [];
      const frames = shots.reduce((n, s) => n + (Number(s.frames) || 0), 0);
      const seq = shots.map((s) => `${s.camera}/${s.move}(${s.frames})`).join(" + ");
      lines.push(`[预演分镜]    第 ${b.index} 段：${shots.length} 镜、${frames} 帧 ｜ ${seq}`);
      for (const x of b.bad || []) lines.push(`[预演分镜]     （剔除了 1 镜：${(x.problems || []).join("；")}）`);
      lines.push(...printBlocking(b.blocking, b.blockingBad));
    }
  }
  return lines;
}

// 走位表打印（逐角色逐关键帧）：t / pos / heading / action / why。没写就如实说一句。
function printBlocking(blocking, bad) {
  const lines = [];
  const actors = Array.isArray(blocking) ? blocking : [];
  if (!actors.length) {
    lines.push("[预演分镜]     （这一套没给走位表 blocking——预演里人物不会移动）");
  } else {
    for (const a of actors) {
      const keys = (a.keys || []).map((k) => `t=${k.t}s [${k.pos.join(",")}] h${k.heading} ${k.action}${k.why ? `（${k.why}）` : ""}`).join(" → ");
      lines.push(`[预演分镜]     走位·${a.occupant}：${keys}`);
      for (const x of a.bad || []) lines.push(`[预演分镜]       （剔了 1 帧：${x}）`);
    }
  }
  for (const b of bad || []) lines.push(`[预演分镜]       （剔了 1 个角色「${b.occupant}」：${b.problems.join("；")}）`);
  return lines;
}

function printReview(review) {
  if (!review) { console.log("[预演分镜]   （没有评审）"); return; }
  if (review.error) { console.log(`[预演分镜]   评审没拿到：${review.error}`); return; }
  for (const p of Array.isArray(review.proposals) ? review.proposals : []) {
    const pros = (p.pros || []).map((x) => `·${x}`).join(" ");
    const cons = (p.cons || []).map((x) => `·${x}`).join(" ");
    console.log(`[预演分镜]   方案 ${p.index}：优点 ${pros || "（无）"} ｜ 缺点 ${cons || "（无）"}`);
  }
  console.log(`[预演分镜]   推荐：方案 ${review.recommended} —— ${review.reason || "（未写理由）"}`);
  console.log(`[预演分镜]   可否合并：${review.mergeable || "（未写）"}`);
}
