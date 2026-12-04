// 单步 CLI（用户 2026-10-22 定）：「跑一步、看一眼」。
// 用法：
//   node lib/step.js <jobId> --list
//   node lib/step.js <jobId> <工序> [--segment N] [--scene 场景名] [--tier draft|final] [--task "补充要求"]
// 例：
//   node lib/step.js job-13bce9 script
//   node lib/step.js job-13bce9 acting --segment 2
//   node lib/step.js job-13bce9 media:video --segment 1 --tier draft
// 说明：**只跑这一个工序**，跑完打印产物与结果就停；不会自动往下、不会自动重试。
import { listSteps, runStep } from "./stepRunner.js";

function argOf(name, fallback = "") {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? String(process.argv[i + 1] ?? fallback) : fallback;
}

const jobId = String(process.argv[2] || "").trim();
if (!jobId) {
  console.error("用法：node lib/step.js <jobId> --list | <工序> [--segment N] [--scene 场景] [--tier draft|final]");
  process.exit(2);
}

if (process.argv.includes("--list")) {
  const steps = await listSteps(jobId);
  console.log(`\n任务 ${jobId} 的工序（● 可跑 / ○ 缺前置）\n`);
  for (const s of steps) {
    const mark = s.ready ? "●" : "○";
    const extra = s.needsSegment ? "（按段：加 --segment N）" : s.needsScene ? "（按场：加 --scene 场景名）" : "";
    console.log(`${mark} ${s.id.padEnd(14)} ${s.label}${extra}`);
    if (!s.ready) console.log(`   缺：${s.missing.join("；")}`);
  }
  console.log("");
  process.exit(0);
}

const stepId = String(process.argv[3] || "").trim();
if (!stepId) {
  console.error("缺工序名（先跑 --list 看有哪些）");
  process.exit(2);
}

const out = await runStep(jobId, stepId, {
  segment: argOf("segment") ? Number(argOf("segment")) : undefined,
  scene: argOf("scene"),
  tier: argOf("tier") || undefined,
  task: argOf("task") || undefined,
});
if (!out.ok && out.missing) {
  console.error(`\n○ 不能跑「${out.step}」：${out.error}`);
  process.exit(1);
}

console.log(`\n${out.ok ? "✅" : "❌"} 工序：${out.label}（${out.step}）`);
console.log(`调用：${JSON.stringify(out.call)}`);
if (out.result?.note) console.log(`说明：${out.result.note}`);
if (out.result?.error) console.log(`错误：${out.result.error}`);
if (Array.isArray(out.result?.issues) && out.result.issues.length) {
  console.log("结构问题：");
  for (const i of out.result.issues.slice(0, 20)) console.log(`  - ${i.at || ""} ${i.field || ""} ${i.error || ""}`);
}
if (Array.isArray(out.result?.missing) && out.result.missing.length) {
  console.log(`缺料（${out.result.missing.length}）：`);
  for (const m of out.result.missing.slice(0, 20)) console.log(`  - ${typeof m === "string" ? m : JSON.stringify(m)}`);
}
console.log(`\n本次变动的产物（${out.changed.length}）：`);
for (const c of out.changed.slice(0, 40)) {
  console.log(`  ${c.removed ? "✗ 删除" : "＋"} ${c.path}${c.removed ? "" : `（${c.bytes} 字节）`}`);
}
if (out.next?.length) {
  console.log("\n下一步可跑（**没有自动执行**）：");
  for (const n of out.next.slice(0, 10)) console.log(`  · ${n.id}  ${n.label}${n.needsSegment ? "（要 --segment N）" : ""}`);
}
console.log("");
process.exit(out.ok ? 0 : 1);
