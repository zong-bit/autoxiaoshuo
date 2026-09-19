// 停拍/返工的**集中判定**冒烟（全离线）：
//   ① investor 四类（剧情/角色设计/场景图/算力服务）判 investor；
//   ② 典型 internal（阶段 ok:false、过程校验未过、渲染反复失败）判 internal；
//   ③ internal 不得停拍（调 stopForInvestor 也会被守卫改成带风险放行）；
//   ④ internal 走到最后必须写 warning + 登记 knownRisks（红线：不许静默放行）；
//   ⑤ investor 文案必须写清"为什么只有投资人能定"（投资人要能一眼核对）；
//   ⑥ 原来的 16 个停拍出口已全部接上集中判定（源码级断言：无残留直调）。
// 运行：node scripts/smoke_escalation.mjs
import assert from "node:assert";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { JobManager } from "../lib/jobs.js";
import { classifyEscalation, resolveEscalation, investorWhy } from "../lib/job/escalation.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const LIB = path.join(HERE, "..", "lib");

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    process.exitCode = 1;
    console.error(`  FAIL ${name}: ${e.message}`);
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    process.exitCode = 1;
    console.error(`  FAIL ${name}: ${e.message}`);
  }
}

// 临时任务对象：不落盘、不碰任何真实任务（events/listeners 是 addEvent 的最小前提）
function tempJob(extra = {}) {
  return {
    id: "",
    events: [],
    listeners: new Set(),
    controller: new AbortController(),
    settings: {},
    cancelled: false,
    knownRisks: [],
    ...extra,
  };
}
function makeManager() {
  const manager = new JobManager();
  manager.schedulePersist = () => {};
  manager.persistJob = async () => {};
  return manager;
}
const manager = makeManager();
const probe = tempJob();

// ———— ① 四类 investor：只有投资人能给的外部输入 ————
const investorCases = [
  ["①剧情/原文（原文与视频表现力冲突、要定走向）", "原文第 3 场与视频表现力冲突，需要你定走向"],
  ["①重要角色设计（定妆/形象变更）", "重要角色设计需要你提供定妆照（形象变更）"],
  ["①重要场景图（需要他上传/确认）", "重要场景图需要你上传确认"],
  ["①算力/硬件/服务配置（模型服务不可用）", "模型服务不可用，需要你决定换模型/换机器"],
];
for (const [name, reason] of investorCases) {
  check(name, () => assert.strictEqual(classifyEscalation(probe, { reason }), "investor"));
}
// 显式 category（会诊模型的机器可读分类）优先，不受文案用词影响
check("①显式 category 优先：category=plot/compute 一律 investor（哪怕文案里写着'失败'）", () => {
  assert.strictEqual(classifyEscalation(probe, { reason: "第 3 段渲染失败", category: "plot" }), "investor");
  assert.strictEqual(classifyEscalation(probe, { reason: "第 3 段渲染失败", category: "compute" }), "investor");
  assert.strictEqual(resolveEscalation(probe, { reason: "原文冲突", category: "internal" }).verdict, "internal");
});

// ———— ② 典型 internal：团队自己能再改 ————
const internalCases = [
  ["②阶段 ok:false（Agent 输出不可用）", { stage: "script", reason: "A5 编剧失败：输出不可用" }],
  ["②过程校验未过", { stage: "check", reason: "第 3 段过程校验反复未通过（重试已用尽）" }],
  ["②渲染反复失败", { stage: "render", reason: "第 3 段渲染反复失败，总控判定无法解决" }],
  ["②内容不符（提了'原文'也不是请他定剧情）", { stage: "check", reason: "原文写仰卧，视频渲染成俯卧——过程校验未通过" }],
];
for (const [name, meta] of internalCases) {
  check(name, () => assert.strictEqual(classifyEscalation(probe, meta), "internal"));
}
check("②拿不准时默认 internal（宁可内部返工也不甩给投资人）", () =>
  assert.strictEqual(classifyEscalation(probe, { reason: "某个说不清的问题" }), "internal"));

// ———— ③ internal 不得停拍 ————
await checkAsync("③internal 走集中出口：不停拍、不写 agent_unsolved、不报警", async () => {
  const job = tempJob();
  await manager.escalateOrRework(job, {
    title: "第 3 段过程校验",
    stage: "check",
    reason: "第 3 段过程校验反复未通过（重试已用尽）",
  });
  assert.strictEqual(job.cancelled, false, "internal 不得把任务置为 cancelled");
  assert.strictEqual(job.agentStopped, undefined, "internal 不得写 agentStopped");
  assert.strictEqual(job.events.filter((e) => e.type === "agent_unsolved").length, 0);
});
await checkAsync("③守卫：即便调用 stopForInvestor，internal 也会被改成带风险放行", async () => {
  const job = tempJob();
  await manager.stopForInvestor(job, "第 3 段渲染反复失败，总控判定无法解决");
  assert.strictEqual(job.cancelled, false, "stopForInvestor 的守卫必须拦下 internal");
  assert.strictEqual(job.events.filter((e) => e.type === "agent_unsolved").length, 0);
});
await checkAsync("③会诊服务不可用（兜底 escalate）＝internal：不再因此把投资人叫来拍板", async () => {
  const job = tempJob();
  await manager.escalateOrRework(job, {
    title: "A8 分段交付",
    stage: "segmentation",
    reason: "「A8 分段交付」这一环反复整改仍达不到要求：内部会诊无法进行",
    category: "internal",
  });
  assert.strictEqual(job.cancelled, false);
  assert.strictEqual(job.knownRisks.length, 1);
});

// ———— ④ internal 到底必须留痕：warning + knownRisks（禁止静默）————
await checkAsync("④internal 收尾＝knownRisks 登记（stage/reason/items/at 齐全）+ warning 说清原因", async () => {
  const job = tempJob();
  await manager.escalateOrRework(job, {
    title: "场景「黑市拆解铺」图",
    stage: "sceneImages",
    reason: "场景「黑市拆解铺」图连续 3 次与场景卡不符（缺：中央工作台）",
    items: ["场景「黑市拆解铺」：中央工作台"],
  });
  assert.strictEqual(job.knownRisks.length, 1, "必须登记 knownRisks");
  const risk = job.knownRisks[0];
  assert.strictEqual(risk.stage, "场景「黑市拆解铺」图");
  assert.ok(risk.reason.includes("与场景卡不符") && risk.items[0].includes("中央工作台") && risk.at);
  const warn = job.events.find((e) => e.type === "warning" && e.message.includes("内部返工到底"));
  assert.ok(warn, "必须写一条 warning（不许静默放行）");
  assert.ok(warn.message.includes("未达标") && warn.message.includes("knownRisks") && warn.message.includes("绝不静默放行"));
});
await checkAsync("④同一条风险重复报不刷屏（去重），但换一条仍会登记", async () => {
  const job = tempJob();
  const meta = { title: "第 1 段渲染", stage: "render", reason: "第 1 段渲染反复失败" };
  await manager.escalateOrRework(job, meta);
  await manager.escalateOrRework(job, meta);
  assert.strictEqual(job.knownRisks.length, 1, "同一句话连报两次只登记一条");
  await manager.escalateOrRework(job, { ...meta, reason: "第 1 段尾帧逻辑校验反复未通过" });
  assert.strictEqual(job.knownRisks.length, 2);
});

// ———— ⑤ investor 出口：停拍 + 文案写清"为什么只有投资人能定" ————
await checkAsync("⑤investor 才停拍，且事件文案含「为什么只有投资人能定」", async () => {
  const job = tempJob();
  await manager.escalateOrRework(job, {
    title: "开拍前会签（导演）",
    stage: "director",
    reason: "需要你定剧情走向：原文第 3 场与视频表现力冲突",
  });
  assert.strictEqual(job.cancelled, true, "investor 必须停拍");
  const evt = job.events.find((e) => e.type === "agent_unsolved");
  assert.ok(evt, "必须写 agent_unsolved（前端响报警音）");
  assert.strictEqual(evt.data.forInvestor, true);
  assert.ok(evt.message.includes("为什么只有你能定"), `文案缺"为什么只有投资人能定"：${evt.message}`);
  assert.ok(evt.data.escalationCategory === "plot", `类别应为 plot：${evt.data.escalationCategory}`);
});
check("⑤四类各有对应的理由文案（含「只有你能定」+类别说明）", () => {
  for (const [key, label] of Object.entries({ plot: "剧情", cast: "角色设计", sceneAsset: "场景图", compute: "算力" })) {
    const why = investorWhy(key);
    assert.ok(why.includes("只有你能定") && why.includes(label), `${key}: ${why}`);
  }
});

// ———— ⑥ 原来的 16 个停拍出口已全部接上集中判定 ————
const jobLib = (name) => fs.readFileSync(path.join(LIB, "job", name), "utf8");
const wiredFiles = ["chainLoop.js", "chainValidation.js", "orchestrationPrep.js", "sceneImages.js", "registryApi.js"];
check("⑥15 个直调点已全部改走 this.escalateOrRework（无残留 this.agentStopForUnsolved 直调）", () => {
  let wired = 0;
  for (const file of wiredFiles) {
    const text = jobLib(file);
    assert.strictEqual(
      (text.match(/this\.agentStopForUnsolved\(/g) || []).length,
      0,
      `${file} 仍有残留直调`,
    );
    wired += (text.match(/this\.escalateOrRework\(/g) || []).length;
  }
  assert.strictEqual(wired, 15, `接上集中判定的调用点应为 15 处，实际 ${wired}`);
});
check("⑥第 16 个出口（handoff 的 stopForInvestor / stageGate 的 escalate 分支）走同一个判定函数", () => {
  const handoff = jobLib("handoff.js");
  assert.ok(handoff.includes('from "./escalation.js"'), "handoff 必须引用集中判定");
  assert.ok(
    (handoff.match(/resolveEscalation\(job,/g) || []).length >= 3,
    "会签 escalate 分支 + stopForInvestor 守卫 + escalateOrRework 都要过判定",
  );
  const runner = jobLib("stageGateRunner.js");
  assert.ok(runner.includes("runHandoffGate"), "stageGateRunner 的 escalate 分支经 runHandoffGate 走同一判定");
});

console.log(`\n${fail ? "FAILED" : "ALL PASSED"} — ${pass} passed, ${fail} failed`);
