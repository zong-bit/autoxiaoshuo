// 调度计划（lib/scheduler.js 的 computePlan）验证：只测纯函数，不读文件、不发请求。
//
// 用法：node test/verify_scheduler.mjs
import "./_fixture.mjs";
import { computePlan, STAGE_DEPS, STAGES } from "../lib/scheduler.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// 造一段"全部产物都有"的段；用例里按需覆盖个别字段。
const done = (index, scene = `第${index}场`) => ({
  index,
  scene,
  hasActing: true,
  hasShotlist: true,
  hasShots: true,
  hasModel: true,
  hasPrompt: true,
  hasDraft: true,
  hasFinal: true,
  gateApproved: true,
  blocked: [],
});
const ALL = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
// 用户给的真实规模：原文 219 句、段表已覆盖到第 83 句、12 个场次范围。
const story11 = { totalUnits: 219, lastEndUnit: 83, rangesCount: 12 };
const fullyCovered = { totalUnits: 219, lastEndUnit: 219, rangesCount: 12 };
const kinds = (plan) => plan.actions.map((a) => a.kind).join(",");
const tagged = (plan) => plan.actions.map((a) => `${a.kind}#${a.segment}`).join(",");

hr("① 原文 219 句、已覆盖 83 → nextSegment=12，且 actions 里有 segment");
{
  const segs = ALL.map((i) => done(i));
  // 段 1：有提示词、闸门通过、没草稿 → 派 draft
  segs[0] = { ...segs[0], hasDraft: false, hasFinal: false };
  // 段 2：有草稿、闸门通过、没正片 → 派 final
  segs[1] = { ...segs[1], hasFinal: false };
  // 段 3：缺镜头 + 白模 → 派 prepare
  segs[2] = { ...segs[2], hasShots: false, hasModel: false, hasPrompt: false, hasDraft: false, hasFinal: false };
  // 段 4：还没 acting / 镜头表 → 派 acting + shotlist
  segs[3] = { ...segs[3], hasActing: false, hasShotlist: false, hasShots: false, hasModel: false, hasPrompt: false, hasDraft: false, hasFinal: false };

  const plan = computePlan({ segments: segs, story: story11, limits: { maxNewSegmentsPerRound: 1, maxParallelPrepare: 2 } });
  check("① nextSegment=12", plan.nextSegment === 12, String(plan.nextSegment));
  check("① actions 里有 segment（切第 12 段）",
    plan.actions.some((a) => a.kind === "segment" && a.segment === 12), tagged(plan));
  check("① 优先级：segment 最前 → draft/final → prepare → shotlist → acting",
    kinds(plan) === "segment,draft,final,prepare,shotlist,acting", kinds(plan));
  check("① summary 如实（11 段 / 覆盖 83 / 总 219 / 可派数一致）",
    plan.summary.segmentsTotal === 11 && plan.summary.coveredUnits === 83
    && plan.summary.totalUnits === 219 && plan.summary.dispatchable === plan.actions.length,
    JSON.stringify(plan.summary));
  check("① contentOnly 口径：切段/内容活=true，prepare/draft/final=false",
    plan.actions.find((a) => a.kind === "segment")?.contentOnly === true
    && plan.actions.find((a) => a.kind === "shotlist")?.contentOnly === true
    && plan.actions.find((a) => a.kind === "prepare")?.contentOnly === false
    && plan.actions.find((a) => a.kind === "draft")?.contentOnly === false
    && plan.actions.find((a) => a.kind === "final")?.contentOnly === false,
    plan.actions.map((a) => `${a.kind}:${a.contentOnly}`).join(" "));
  check("① 每条 action 都带 scene 与中文原因",
    plan.actions.every((a) => typeof a.scene === "string" && Boolean(a.reason)),
    plan.actions.map((a) => a.reason).join(" || "));
}

hr("② 某段 blocked（count=3）→ 该段不出该环节的 action，但其它段/切段不被连坐");
{
  // 三段都"acting + 镜头表齐、缺镜头、有白模" → 本来都会派 prepare。
  const segs = [1, 2, 3].map((i) => ({ ...done(i), hasShots: false, hasPrompt: false, hasDraft: false, hasFinal: false }));
  segs[1] = { ...segs[1], blocked: [{ stage: "prepare", reason: "白模连续失败", count: 3 }] };
  const plan = computePlan({ segments: segs, story: story11 });
  check("② 第 2 段没有 prepare action",
    !plan.actions.some((a) => a.kind === "prepare" && a.segment === 2), tagged(plan));
  check("② 第 1、3 段的 prepare 照旧派",
    plan.actions.filter((a) => a.kind === "prepare").map((a) => a.segment).join(",") === "1,3", tagged(plan));
  check("② blocked 里有第 2 段（带原因/次数）",
    plan.blocked.length === 1 && plan.blocked[0]?.segment === 2 && plan.blocked[0]?.stage === "prepare"
    && plan.blocked[0]?.count === 3 && plan.blocked[0]?.reason === "白模连续失败",
    JSON.stringify(plan.blocked));
  check("② 切段仍可派（不被连坐，nextSegment=4）",
    plan.actions.some((a) => a.kind === "segment") && plan.nextSegment === 4,
    `nextSegment=${plan.nextSegment} actions=${tagged(plan)}`);
  check("② summary.blocked=1", plan.summary.blocked === 1, JSON.stringify(plan.summary));

  // count=2 还没到阈值 → 照旧派，不报 blocked。
  const weak = computePlan({
    segments: [{ ...segs[0], blocked: [{ stage: "prepare", reason: "刚失败两次", count: 2 }] }],
    story: story11,
  });
  check("② count=2（未到 3）→ 照旧派 prepare，不报 blocked",
    weak.actions.some((a) => a.kind === "prepare") && weak.blocked.length === 0,
    `${tagged(weak)} blocked=${JSON.stringify(weak.blocked)}`);
}

hr("③ draft 条件：gateApproved=false 不出 draft");
{
  const segs = ALL.map((i) => done(i));
  segs[0] = { ...segs[0], hasPrompt: true, hasDraft: false, hasFinal: false, gateApproved: false };
  const no = computePlan({ segments: segs, story: fullyCovered });
  check("③ 闸门未放行 → 没有 draft", !no.actions.some((a) => a.kind === "draft"), kinds(no));
  check("③ 闸门未放行 → 也不出 final", !no.actions.some((a) => a.kind === "final"), kinds(no));
  const yes = computePlan({ segments: [{ ...segs[0], gateApproved: true }], story: fullyCovered });
  check("③ 闸门放行后 → 派 draft（第 1 段）",
    yes.actions.some((a) => a.kind === "draft" && a.segment === 1), tagged(yes));
}

hr("④ final 必须有 draft（先出草稿，再出正片）");
{
  const noDraft = { ...done(1), hasDraft: false, hasFinal: false, gateApproved: true };
  const withDraft = { ...done(2), hasDraft: true, hasFinal: false, gateApproved: true };
  const plan = computePlan({ segments: [noDraft, withDraft], story: fullyCovered });
  check("④ 没草稿的段不派 final",
    !plan.actions.some((a) => a.kind === "final" && a.segment === 1), tagged(plan));
  check("④ 没草稿的段先派 draft",
    plan.actions.some((a) => a.kind === "draft" && a.segment === 1), tagged(plan));
  check("④ 有草稿的段派 final（第 2 段）",
    plan.actions.some((a) => a.kind === "final" && a.segment === 2), tagged(plan));
}

hr("⑤ 11 段全齐 → 不再切段");
{
  const plan = computePlan({ segments: ALL.map((i) => done(i)), story: fullyCovered });
  check("⑤ nextSegment=0（原文已切到底）", plan.nextSegment === 0, String(plan.nextSegment));
  check("⑤ 没有 segment action", !plan.actions.some((a) => a.kind === "segment"), kinds(plan));
  check("⑤ dispatchable=0（全部完成，没有可派的活）", plan.summary.dispatchable === 0, JSON.stringify(plan.summary));
  const none = computePlan({ segments: [], story: { totalUnits: 219, lastEndUnit: 0, rangesCount: 0 } });
  check("⑤ 段表为空（rangesCount=0）→ 不切段、nextSegment=0",
    none.nextSegment === 0 && none.actions.length === 0, JSON.stringify({ next: none.nextSegment, actions: none.actions.length }));
  check("⑤ 一段都没有但原文没切完 → nextSegment=1（从头切）",
    computePlan({ segments: [], story: story11 }).nextSegment === 1);
}

hr("⑥ 并行约束：running 跳过、maxParallelPrepare、每轮切段数、算力余量");
{
  const segs = [1, 2, 3, 4].map((i) => ({ ...done(i), hasShots: false, hasModel: false, hasPrompt: false, hasDraft: false, hasFinal: false }));
  const plan = computePlan({
    segments: segs,
    story: story11,
    running: { segments: [1], stages: ["prepare"] },
    limits: { maxNewSegmentsPerRound: 2, maxParallelPrepare: 2 },
  });
  check("⑥ 已在跑的段不再派同一环节（第 1 段无 prepare）",
    !plan.actions.some((a) => a.kind === "prepare" && a.segment === 1), tagged(plan));
  check("⑥ maxParallelPrepare=2 且 1 条在跑 → 本轮最多 1 条 prepare（第 2 段）",
    plan.actions.filter((a) => a.kind === "prepare").map((a) => a.segment).join(",") === "2", tagged(plan));
  check("⑥ maxNewSegmentsPerRound=2 → 2 条 segment（现有 4 段 → 切第 5、6 段）",
    plan.actions.filter((a) => a.kind === "segment").map((a) => a.segment).join(",") === "5,6", tagged(plan));

  // 算力余量：comfy/blender 都为 0 → 不出片/不准备；llmFree=1 → 只派 1 个内容活。
  const raw = [{ index: 1, scene: "开场", hasActing: false, hasShotlist: false, hasShots: false, hasModel: false, hasPrompt: false, hasDraft: false, hasFinal: false, gateApproved: false, blocked: [] }];
  const capped = computePlan({
    segments: raw,
    story: story11,
    capacities: { llmFree: 1, comfyFree: 0, blenderFree: 0 },
    limits: { maxNewSegmentsPerRound: 1, maxParallelPrepare: 2 },
  });
  check("⑥ 算力余量为 0 → 不派 prepare/draft/final",
    !capped.actions.some((a) => ["prepare", "draft", "final"].includes(a.kind)), tagged(capped));
  check("⑥ llmFree=1 → 内容活只派 1 条（按优先级是 shotlist，不是 acting）",
    capped.actions.filter((a) => ["acting", "shotlist", "prompt"].includes(a.kind)).length === 1
    && capped.actions.some((a) => a.kind === "shotlist"), tagged(capped));
  check("⑥ 切段不占算力槽位（segment 仍在）",
    capped.actions.some((a) => a.kind === "segment"), tagged(capped));
}

hr("⑦ 依赖表/阶段表口径");
{
  check("⑦ STAGES 顺序固定", STAGES.join(",") === "segment,acting,shotlist,prepare,prompt,draft,final", STAGES.join(","));
  check("⑦ 每个阶段都有显式依赖说明（needs + desc）",
    Object.keys(STAGE_DEPS).length === STAGES.length
    && STAGES.every((stage) => Array.isArray(STAGE_DEPS[stage]?.needs) && Boolean(STAGE_DEPS[stage]?.desc)),
    JSON.stringify(Object.keys(STAGE_DEPS)));
  check("⑦ 空 facts 不抛错、也不乱派（全 0）",
    computePlan().actions.length === 0 && computePlan().nextSegment === 0);
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 调度计划验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
