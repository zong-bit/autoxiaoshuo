// 3D 预演 → **出片提示词**（H3 六段式）的命令行入口（用户 2026-10-16：补"预演链路里缺的那一环"）。
//
// 为什么单独一个入口（照 tools/previs-shots.mjs 的取舍）：这一步**慢**（要真调四次 LLM），
//   不该塞进批量回归；调试点/验收时单独跑。它**会真的写任务产物**（`segments/<段号>/prompt.h3.txt`）。
//
// 用法：
//   node tools/previs-video-prompt.mjs <jobId> "<场景名>" <段号> [--shots <镜头表.json>]
//     · 镜头表默认取 `scene3d/<场景>/shots-<段号>.json`（tools/previs-shots.mjs 拍板后落的同一份文件——
//       里面既有 `shots`（镜头表）也有 `blocking`（走位表））。
//     · 用户 2026-10-17：三个分工环节（空间与镜头 / 表演 / 声线与台词）+ 一个组装环节，**都由 agent 写**；
//       程序只搬材料、把三份产物原样交给组装环节，**不拼正文**；除"文件落盘且非空"外只打印 warning、不阻断。
import { loadSettings } from "../lib/settings.js";
import { runPrevisVideoPrompt } from "../lib/previsVideo.js";

function usage() {
  console.error('用法：node tools/previs-video-prompt.mjs <jobId> "<场景名>" <段号> [--shots <镜头表.json>]');
}

const argv = process.argv.slice(2);
const jobId = argv[0];
const scene = argv[1];
const segmentRaw = argv[2];
if (!jobId || !scene || !segmentRaw || scene.startsWith("--") || segmentRaw.startsWith("--")) { usage(); process.exit(2); }
const segment = Number(segmentRaw);

let shotsArg = "";
for (let i = 3; i < argv.length; i += 1) {
  const a = argv[i];
  if (a === "--shots") shotsArg = argv[i += 1] || "";
  else { console.error(`[预演出片提示词] 不认识的参数：${a}`); usage(); process.exit(2); }
}

const settings = await loadSettings();
console.log(`[预演出片提示词] 任务=${jobId} 场景=${scene} 段=${segment}${shotsArg ? ` --shots ${shotsArg}` : ""}`);

const out = await runPrevisVideoPrompt({ scene, segment, shots: shotsArg }, { jobId, settings, signal: null, round: 0 });

if (!out.ok) {
  console.error(`[预演出片提示词] 失败：${out.error}`);
  process.exit(1);
}

console.log(`[预演出片提示词] 镜头表：${out.shots.length} 镜、共 ${out.totalFrames} 帧；参考图 ${out.refs.length} 张（${out.refs.map((r) => r.label).join("、")}）`);
for (const m of out.refMissing) console.log(`[预演出片提示词] ⚠ 引用的参考图文件不在（未喂进来）：${m}`);
console.log(`[预演出片提示词] 提示词已落盘 → ${out.promptRel}（${out.prompt.length} 字符）`);

// 三个分工环节的产物**原样**打印（便于人对账）。
const STAGE_LABEL = {
  scene: "① 空间与镜头（previs:video.scene）",
  performance: "② 表演（previs:video.performance）",
  voice: "③ 声线与台词（previs:video.voice）",
};
for (const stage of ["scene", "performance", "voice"]) {
  console.log(`\n===== ${STAGE_LABEL[stage]} 产物（原样）=====\n`);
  console.log(out.stages[stage] || "（空）");
}

// 校验：除"文件落盘且非空"外全是 warning（不阻断、不自动改）。
console.log("\n[预演出片提示词] 校验（只有「文件落盘且非空」是硬检查；其余全是 warning）：");
console.log(`[预演出片提示词]   ✅ 文件落盘且非空 —— ${out.promptRel}（${out.prompt.length} 字符）`);
console.log(`[预演出片提示词]   时间戳：${out.check.counts.stamps} 个 / 按镜头表应 ${out.check.counts.wantCount} 个（仅提示）`);
console.log(`[预演出片提示词]   subject_definitions：单独成行的主体 ${out.check.counts.subjectLines} 行 / 疑似合并行 ${out.check.counts.mergedSubjectLines} 行（仅提示）`);
if (out.check.missingSections.length) console.log(`[预演出片提示词]   六段格式缺段：${out.check.missingSections.join("、")}（仅提示，不阻断）`);
if (out.warnings.length) {
  for (const w of out.warnings) console.log(`[预演出片提示词]   ⚠ ${w}`);
} else {
  console.log("[预演出片提示词]   没有 warning。");
}

console.log("\n===== 组装后的提示词正文（原样）=====\n");
console.log(out.prompt);
process.exit(0);
