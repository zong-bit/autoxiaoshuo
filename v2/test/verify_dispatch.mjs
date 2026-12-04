// 统一派活（lib/dispatch.js：buildDispatchFacts + runDispatch）验证：
//   facts 与盘上事实一致；计划快照落盘；注入执行器后只派 segment/prepare；阻塞不连坐；覆盖到底不切段；日志按签名去重。
// 数据目录由 _fixture 隔离：只写临时任务目录，真实 v2/data 一个字节都不碰。
//
// 用法：node test/verify_dispatch.mjs
import fs from "node:fs/promises";
import path from "node:path";
import "./_fixture.mjs";
import { assertIsolated, makeFixtureJob } from "./_fixture.mjs";
import { stateFile, segmentRel, SEG, safeName } from "../lib/paths.js";
import { readState, writeState } from "../lib/state.js";
import { buildDispatchFacts, runDispatch } from "../lib/dispatch.js";
import { recordProgress } from "../lib/taskLedger.js";

assertIsolated();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

async function writeText(job, rel, text = "x") {
  await fs.mkdir(path.dirname(stateFile(job, rel)), { recursive: true });
  await fs.writeFile(stateFile(job, rel), text, "utf8");
}

// —— 夹具原文：两个场次头 + 20 句正文（splitSentences 后共 22 个单元）——
const firstScene = Array.from({ length: 10 }, (_, i) => `第一场第${i + 1}句。`).join("");
const secondScene = Array.from({ length: 10 }, (_, i) => `第二场第${i + 1}句。`).join("");
const story = [
  "1-1 十七号楼门口 <晨> <内>",
  firstScene,
  "1-2 走廊 <日> <内>",
  secondScene,
].join("\n");
const scene1 = "1-1 十七号楼门口 <晨> <内>";
const scene2 = "1-2 走廊 <日> <内>";

// ───────── 任务 A：2 段、覆盖到第 10 句（原文还有没切完的句子）─────────
const job = makeFixtureJob("_verify_dispatch");
await writeText(job, "story.txt", `${story}\n`);
await writeState(job, "segments.json", {
  segments: [
    { index: 1, scene: scene1, title: "开场", startUnit: 1, endUnit: 5 },
    { index: 2, scene: scene2, title: "走廊", startUnit: 6, endUnit: 10 },
  ],
});
// 段 1：有演出手册 + 镜头表 + 白模，**没有镜头**（→ prepare 可派）；闸门 video/seg-1 已通过。
const key1 = safeName(scene1, "scene");
await writeText(job, segmentRel(1, "acting.md"), "第一段表演");
await writeText(job, segmentRel(1, "shotlist.json"), "{}");
await writeText(job, `scene3d/${key1}/_spec.json`, "{}");
await writeText(job, `scene3d/${key1}/${key1}-白模.blend`, "blend");
// 段 2：有演出手册 + 镜头表 + 提示词，但**没有镜头/白模**，且 prepare 连续失败 3 次（→ 阻塞）。
await writeText(job, segmentRel(2, "acting.md"), "第二段表演");
await writeText(job, segmentRel(2, "shotlist.json"), "{}");
await writeText(job, segmentRel(2, SEG.prompt), "第二段提示词");
await writeState(job, "gates.json", {
  gates: [
    { gateId: "gate-video-seg-1", step: "video", scope: "seg-1", status: "approved", artifacts: [] },
    { gateId: "gate-video-seg-2", step: "video", scope: "seg-2", status: "pending", artifacts: [] },
  ],
});
for (let i = 1; i <= 3; i += 1) {
  await recordProgress(job, {
    segment: 2, scene: scene2, stage: "prepare", state: "failed", reason: `白模连续失败：第 ${i} 次`,
  });
}

hr("① buildDispatchFacts：字段与盘上事实一致");
{
  const facts = await buildDispatchFacts(job);
  const seg1 = facts.segments.find((s) => s.index === 1) || {};
  const seg2 = facts.segments.find((s) => s.index === 2) || {};
  check("① 段数/场景/段号正确", facts.segments.length === 2
    && seg1.scene === scene1 && seg2.scene === scene2, JSON.stringify(facts.segments.map((s) => s.index)));
  check("① hasActing=true（两段都有 acting.md）", seg1.hasActing === true && seg2.hasActing === true);
  check("① hasShotlist=true（两段都有 shotlist.json）", seg1.hasShotlist === true && seg2.hasShotlist === true);
  check("① hasPrompt：段 2 有、段 1 没有",
    seg1.hasPrompt === false && seg2.hasPrompt === true, JSON.stringify({ 1: seg1.hasPrompt, 2: seg2.hasPrompt }));
  check("① hasShots：两段都没有 shots-<n>.json", seg1.hasShots === false && seg2.hasShots === false);
  check("① hasModel：段 1 有（_spec + 白模），段 2 没有",
    seg1.hasModel === true && seg2.hasModel === false, JSON.stringify({ 1: seg1.hasModel, 2: seg2.hasModel }));
  check("① hasDraft/hasFinal：都没有", [seg1, seg2].every((s) => s.hasDraft === false && s.hasFinal === false));
  check("① gateApproved：段 1 已通过、段 2 未通过",
    seg1.gateApproved === true && seg2.gateApproved === false, JSON.stringify({ 1: seg1.gateApproved, 2: seg2.gateApproved }));
  check("① blocked：段 2 的 prepare 连续 3 次，段 1 没有",
    seg1.blocked.length === 0 && seg2.blocked.length === 1
    && seg2.blocked[0].stage === "prepare" && seg2.blocked[0].count === 3,
    JSON.stringify(seg2.blocked));
  check("① story：22 句 / 已覆盖到第 10 句 / 2 个场次区间",
    facts.story.totalUnits === 22 && facts.story.lastEndUnit === 10 && facts.story.rangesCount === 2,
    JSON.stringify(facts.story));
  check("① running 为空（没有正在准备的段）",
    Array.isArray(facts.running.segments) && facts.running.segments.length === 0
    && Array.isArray(facts.running.stages) && facts.running.stages.length === 0,
    JSON.stringify(facts.running));
  check("① capacities：llmFree ≥ 0，comfy/blender 给出数字",
    Number.isFinite(facts.capacities.llmFree) && facts.capacities.llmFree >= 0
    && Number.isFinite(facts.capacities.comfyFree) && Number.isFinite(facts.capacities.blenderFree),
    JSON.stringify(facts.capacities));
}

hr("② runDispatch(execute:false)：写 plan.json，含 nextSegment/actions/blocked/summary");
let dryPlan = null;
{
  dryPlan = await runDispatch(job, { execute: false });
  const snap = await readState(job, "plan.json");
  check("② plan.json 已落盘且是合法 JSON", snap.ok === true, snap.error || "");
  const doc = snap.ok ? snap.data : {};
  check("② 快照字段齐全（at/actions/blocked/nextSegment/summary）",
    Boolean(doc.at) && Array.isArray(doc.actions) && Array.isArray(doc.blocked)
    && Number.isInteger(doc.nextSegment) && Boolean(doc.summary),
    JSON.stringify(Object.keys(doc)));
  check("② nextSegment=3（现有 2 段 + 原文没切完）", dryPlan.nextSegment === 3, String(dryPlan.nextSegment));
  // 用户 2026-11-18 纠正：切段的**内容**由模型写（segment agent 懒切），但"什么时候切"由调度层派活，
  //   不再只等总控。原文没切完 → actions 里必须有 segment #3。
  check("② actions 里有 segment #3（原文没切完，派给模型懒切）",
    dryPlan.actions.some((a) => a.kind === "segment" && a.segment === 3), JSON.stringify(dryPlan.actions));
  check("② actions 里有 prepare（第 1 段）",
    dryPlan.actions.some((a) => a.kind === "prepare" && a.segment === 1), JSON.stringify(dryPlan.actions));
  check("② blocked=1（段 2 prepare）", dryPlan.blocked.length === 1 && dryPlan.blocked[0].segment === 2,
    JSON.stringify(dryPlan.blocked));
  check("② summary.dispatchable 与 actions 数一致",
    dryPlan.summary.dispatchable === dryPlan.actions.length, JSON.stringify(dryPlan.summary));
}

hr("③ 注入 executors：segment/prepare 都进准备队列（切段由模型懒切，不是程序切内容）");
{
  const calls = { prepare: [] };
  const { plan, executed } = await runDispatch(job, {
    execute: true,
    executors: {
      prepare: async (id, segments, opts) => {
        calls.prepare.push({ id, segments, ...opts });
        return { ok: true, queued: segments, skipped: [] };
      },
    },
  });
  const prepActions = plan.actions
    .filter((a) => a.kind === "prepare" || a.kind === "segment")
    .map((a) => a.segment);
  check("③ 只调用一次准备队列（segment 与 prepare 合并派活）", !("advance" in executed) && calls.prepare.length === 1,
    JSON.stringify(calls.prepare));
  check("③ 准备队列收到的段号与计划一致（含待切的第 3 段）",
    JSON.stringify(calls.prepare[0]?.segments) === JSON.stringify(prepActions)
    && calls.prepare[0]?.segments.includes(3),
    JSON.stringify({ got: calls.prepare[0]?.segments, want: prepActions }));
  check("③ prepare.focus=最早缺料段（1）", calls.prepare[0]?.focus === Math.min(...prepActions),
    String(calls.prepare[0]?.focus));
  check("③ executed 如实带回 prepare 结果", executed.prepare?.ok === true, JSON.stringify(executed));
}

hr("④ 某段 blocked（count=3）→ 不派该段 prepare、进 blocked；其它段与切段不受连坐");
{
  check("④ 第 2 段没有 prepare action",
    !dryPlan.actions.some((a) => a.kind === "prepare" && a.segment === 2), JSON.stringify(dryPlan.actions));
  check("④ 第 2 段在 blocked 里（带原因/次数）",
    dryPlan.blocked.some((b) => b.segment === 2 && b.stage === "prepare" && b.count === 3
      && b.reason.includes("白模连续失败")), JSON.stringify(dryPlan.blocked));
  check("④ 段 2 阻塞不连坐：segment #3 仍在 actions 里（切段照常派给模型）",
    dryPlan.actions.some((a) => a.kind === "segment" && a.segment === 3), JSON.stringify(dryPlan.actions));
}

hr("⑤ 原文已覆盖到底 → 没有 segment action");
{
  const done = makeFixtureJob("_verify_dispatch_done");
  await writeText(done, "story.txt", `${story}\n`);
  await writeState(done, "segments.json", {
    segments: [{ index: 1, scene: scene1, title: "全片", startUnit: 1, endUnit: 22 }],
  });
  const facts = await buildDispatchFacts(done);
  const plan = await runDispatch(done, { execute: false });
  check("⑤ lastEndUnit=totalUnits=22", facts.story.lastEndUnit === 22 && facts.story.totalUnits === 22,
    JSON.stringify(facts.story));
  check("⑤ nextSegment=0", plan.nextSegment === 0, String(plan.nextSegment));
  check("⑤ 没有 segment action", !plan.actions.some((a) => a.kind === "segment"), JSON.stringify(plan.actions));
}

hr("⑥ 同一份计划重复调用不重复写日志（签名去重）");
{
  const jobLog = makeFixtureJob("_verify_dispatch_log");
  await writeText(jobLog, "story.txt", `${story}\n`);
  await writeState(jobLog, "segments.json", {
    segments: [{ index: 1, scene: scene1, startUnit: 1, endUnit: 5 }],
  });
  await runDispatch(jobLog, { execute: false });
  await runDispatch(jobLog, { execute: false });
  const text = await fs.readFile(stateFile(jobLog, "log.ndjson"), "utf8");
  const lines = text.split("\n").filter((line) => line.includes('"phase":"plan"'));
  check("⑥ 两次相同计划 → 只有 1 条 phase=plan 日志", lines.length === 1, `planLogs=${lines.length}`);
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 统一派活验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
