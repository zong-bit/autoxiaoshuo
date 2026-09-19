// 期5（A1 骨架 / A5 剧本 / A8 薄分段）纯逻辑冒烟：不碰 LLM/落盘。
// 运行：node scripts/smoke_skeleton.mjs
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { continuousGroups, beatKindOfSegment, skeletonSceneOrder, skeletonSceneVisits, memoryModesOf, renderSkeletonNumbered, patchSkeletonChapters, mergeSkeletonChapters, skeletonDefectsRemaining, buildSkeletonUser } from "../lib/agents/skeleton.js";
import { normalizeSceneBoundaries, normalizeSceneBoundariesDetailed, findMemorySandwiches, trimMemoryRange, buildMemoryResumeUser, toResumeUnit } from "../lib/agents/sceneBoundary.js";
import { extractJson, normalizeHistory, attachStructuredOutputs } from "../lib/llm.js";
import { normalizeReview, verifyDefectEvidence, quotedSpans, madeProgress, defectsToFeedback } from "../lib/handoffReview.js";
import { renderScriptScene, scriptBlockForRanges, scriptSceneForSegment } from "../lib/agents/script.js";
import { renderScriptText, renderScriptNumbered, patchScriptScenes, defectsRemainingAfterPatches, locateScriptScene, mergeScriptScenes, TIME_OF_DAY, __testables } from "../lib/agents/script.js";
import { buildSegmentUser } from "../lib/agents/segment.js";
import { MAX_PLACES_PER_SEGMENT, mergeCapacitySegments, mergeContinuousSegments, normalizeShots, placeCapacity, MIN_PLACE_SECONDS, capacityCountBasisText } from "../lib/job/segmentation.js";
import { CINEMATOGRAPHY_RULES } from "../lib/prompts.js";
import { annotateSceneVisits, buildSceneChains, closingSceneOf, continuesFromPrevious, hasTransitionRef, matchSceneImage, needsPositionAnchor, openingSceneOf, positionGateNeeded, positionImageRequired, positionProductAlreadyVerified, sceneVisitNameOf, segmentContinuityKind, spacesOfSegment } from "../lib/job/chains.js";
import { alignSceneNames, resolveBoundImage, sceneBindingOf, sceneFallbackNotice, verifyBindings } from "../lib/job/imageBindings.js";
import { handoffMethods } from "../lib/job/handoff.js";
import { reviewTurnText } from "../lib/handoffReview.js";
import {
  segmentationMethodsMethods as segM,
  alignSegmentsToRanges,
  applySegmentPatches,
  normalizeSegmentTimeline,
  splitFillByRanges,
  uncoveredSpans,
} from "../lib/job/segmentationMethods.js";
import { normalizeRegistry } from "../lib/registries/schema.js";
import { stageGateConfig } from "../lib/job/stageGates.js";
import { ENRICH_FULL, ENRICH_REFINE, ENRICH_SKIP, enrichModeOf, programmaticCloseout } from "../lib/job/enrichSegments.js";
import { normalizeImageIds } from "../lib/imagePrompts.js";
import { chooseCharacterRefs, characterRefOverflowNotice, refreshSegmentImageRefs, resolveSegmentImageRefs, startFrameRefFirst } from "../lib/job/assets.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { failed += 1; console.error(`FAIL  ${name}`); }
}

// 「程序一个字都没改」这类断言一律用 assert.strictEqual 逐字锁原文：手写 === 容易漏比一个字段
// （漏了就漏掉一整条回归），而且失败时 strictEqual 会把实际值一起打出来，能直接看出被改成了什么。
function checkSame(name, actualText, expectedText) {
  try {
    assert.strictEqual(actualText, expectedText);
    console.log(`  ok  ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL  ${name}\n      ${error.message}`);
  }
}

// —— skeletonSceneOrder：按序去重 ——
const skel = {
  chapters: [
    { location: "客厅", summary: "a" },
    { location: "客厅", summary: "b" },
    { location: "街道", summary: "c" },
    { location: "", summary: "d" },
    { location: "天台", summary: "e" },
  ],
};
check("场景清单按序去重", skeletonSceneOrder(skel).join("→") === "客厅→街道→天台");
check("空骨架返回空数组", skeletonSceneOrder({ chapters: [] }).length === 0);
check("null 骨架不崩", skeletonSceneOrder(null).length === 0);

// —— 连续运镜组（A1 的 flow/kind 字段派生）：骨架拍 → "哪几个地点其实是一次不间断运镜" ——
// 实测背景（任务 8a68fab3）：原文是一条"①巷子→②拉起看西区全貌→③再往上到中环→④钻进低云穿出去见天空城"
// 的连续拉升，骨架给了 4 拍（每拍一个地点），A8 按地点边界切成 4 段×15 秒——而内容 15 秒一段就够。
// 判定上移到骨架（结构化字段）后，下游只读字段执行，不在提示词里做自由判断。
const runSkel = {
  chapters: [
    { location: "下环西区巷子", flow: "cut", kind: "environment" },
    { location: "下环西区屋顶与厂区", flow: "continuous", kind: "environment" },
    { location: "中环写字楼区与海湾码头", flow: "continuous", kind: "environment" },
    { location: "云层与天空城市平台", flow: "continuous", kind: "environment" },
  ],
};
const runGroups = continuousGroups(runSkel);
check("连续运镜组：后三拍 continuous 并进起幅那一组（4 个地点一组）",
  runGroups.groups.length === 1
  && runGroups.groups[0].locations.join("→") === "下环西区巷子→下环西区屋顶与厂区→中环写字楼区与海湾码头→云层与天空城市平台"
  && runGroups.groups[0].beatIndexes.join(",") === "0,1,2,3"
  && runGroups.groups[0].kind === "environment");
check("连续运镜组：普通 cut 的两拍各自成组（不是一律并组）", (() => {
  const g = continuousGroups({ chapters: [
    { location: "客厅", flow: "cut", kind: "narrative" },
    { location: "街道", flow: "cut", kind: "narrative" },
  ] }).groups;
  return g.length === 2 && g[0].locations.join() === "客厅" && g[1].locations.join() === "街道";
})());
check("连续运镜组：组内任一拍是 narrative → 整组按 narrative（保守：宁可多做位置图）",
  continuousGroups({ chapters: [
    { location: "客厅", flow: "cut", kind: "narrative" },
    { location: "街道", flow: "continuous", kind: "environment" },
  ] }).groups[0].kind === "narrative");
check("连续运镜组：字段缺失（老任务数据）→ 每拍各自成组、kind 保守取 narrative", (() => {
  const g = continuousGroups({ chapters: [{ location: "客厅" }, { location: "街道" }] }).groups;
  return g.length === 2 && g.every((x) => x.kind === "narrative" && x.locations.length === 1);
})());
check("连续运镜组：第一拍标了 continuous 也另起一组（没有上一拍可并）",
  continuousGroups({ chapters: [{ location: "客厅", flow: "continuous", kind: "narrative" }] }).groups.length === 1);
check("连续运镜组：空/非法输入不崩",
  continuousGroups(null).groups.length === 0 && continuousGroups({ chapters: [{ location: "" }] }).groups.length === 0);
check("段→拍 kind：按地点名认（含「深处」这类无信息后缀），认不到返回空串＝未知",
  beatKindOfSegment({ registries: { narrativeSkeleton: runSkel } }, { scene: "下环西区巷子" }) === "environment"
  && beatKindOfSegment({ registries: { narrativeSkeleton: runSkel } }, { scene: "下环西区巷子深处" }) === "environment"
  && beatKindOfSegment({ registries: { narrativeSkeleton: runSkel } }, { scene: "骨架清单外的自造名" }) === ""
  && beatKindOfSegment(null, { scene: "下环西区巷子" }) === ""
  && beatKindOfSegment({ registries: { narrativeSkeleton: runSkel } }, {}) === "");

// —— 连续运镜组**程序兜底合并**：A8 没照 user 的话做，程序也要把它合回一段（硬保证） ——
const runSegs = [
  { id: "seg_1", title: "凌晨雨巷", scene: "下环西区巷子", newScene: true, startUnit: 1, endUnit: 4, storyText: "雨落在巷子里。", durationSeconds: 15, startTime: "00:00", endTime: "00:15", characters: [], imageIds: [], imageUsage: {}, shots: [{ index: 1 }] },
  { id: "seg_2", title: "拉起西区", scene: "下环西区屋顶与厂区", newScene: true, startUnit: 5, endUnit: 8, storyText: "镜头拉起。", durationSeconds: 15, startTime: "00:15", endTime: "00:30", characters: [], imageIds: [], imageUsage: {}, shots: [{ index: 1 }] },
  { id: "seg_3", title: "中环街景", scene: "中环写字楼区与海湾码头", newScene: true, startUnit: 9, endUnit: 11, storyText: "再往上。", durationSeconds: 15, startTime: "00:30", endTime: "00:45", characters: [], imageIds: [], imageUsage: {}, shots: [{ index: 1 }] },
  { id: "seg_4", title: "云上天空城", scene: "云层与天空城市平台", newScene: true, startUnit: 12, endUnit: 13, storyText: "穿出云层。", durationSeconds: 15, startTime: "00:45", endTime: "01:00", characters: [], imageIds: [], imageUsage: {}, shots: [{ index: 1 }] },
];
const runMerged = mergeContinuousSegments(runSegs, runSkel);
check("连续运镜合并：4 段合成 1 段（一次合并能连续吃进多段），scene 取起幅地点，units 覆盖 1-13",
  runMerged.segments.length === 1 && runMerged.merged === 3
  && runMerged.segments[0].scene === "下环西区巷子"
  && runMerged.segments[0].startUnit === 1 && runMerged.segments[0].endUnit === 13
  && runMerged.messages.length === 3);
check("连续运镜合并：合并后标记重新细化并清掉旧镜头/站位（与 mergeTinySegments 同口径）",
  runMerged.segments[0].needsReenrich === true
  && runMerged.segments[0].shots.length === 0
  && runMerged.segments[0].characterPositions.length === 0
  && runMerged.segments[0].newScene === true);
check("连续运镜合并：storyText 逐字拼接（段区间无缝，与 extractUnits 口径一致）",
  runMerged.segments[0].storyText === "雨落在巷子里。镜头拉起。再往上。穿出云层。");
check("连续运镜合并：老骨架（没有 flow 字段）→ 一段都不并（默认保守＝与改动前一致）",
  mergeContinuousSegments(runSegs, { chapters: runSkel.chapters.map((c) => ({ location: c.location })) }).merged === 0);
check("连续运镜合并：单拍组不触发合并、空输入不崩",
  mergeContinuousSegments([runSegs[0], { ...runSegs[1], scene: "客厅" }], runSkel).merged === 0
  && mergeContinuousSegments([], runSkel).segments.length === 0
  && mergeContinuousSegments(runSegs, null).merged === 0
  && mergeContinuousSegments(runSegs, null).segments.length === 4);

// —— 容量兜底合并（用户 2026-09-18 定稿的第二道程序保证）：不读语义字段，只按容量合碎段 ——
// 实测背景（任务 87b4f7aa）：一条"巷子→下环西区→中环→雾港→天空城"的城市概览被 A8 按
// "一个地点一段"切成 5 段 × 15 秒（共 75 秒），而容量算下来 15 秒一段装 4 处、2 段（共 30 秒）就够。
const capSkel = {
  chapters: [
    { location: "下环西区巷子", flow: "cut", kind: "environment" },
    { location: "下环西区", flow: "cut", kind: "environment" },
    { location: "中环", flow: "cut", kind: "environment" },
    { location: "雾港", flow: "cut", kind: "environment" },
    { location: "云层之上", flow: "cut", kind: "environment" },
    { location: "天空城", flow: "continuous", kind: "environment" },
  ],
};
const capScenes = ["下环西区巷子", "下环西区", "中环", "雾港", "云层之上"];
const capSegs = capScenes.map((scene, i) => ({
  id: `seg_${i + 1}`,
  title: `第${i + 1}处`,
  scene,
  newScene: true,
  startUnit: i * 4 + 1,
  endUnit: i * 4 + 4,
  storyText: `第${i + 1}处的环境描写。`,
  durationSeconds: 15,
  startTime: "00:00",
  endTime: "00:15",
  characters: [],
  imageIds: [],
  imageUsage: {},
  shots: [{ index: 1 }],
}));
const capMerged = mergeCapacitySegments(capSegs, capSkel, { unitDuration: 15 });
check("容量兜底合并：5 段纯环境碎段（地点链连续）→ 2 段，总时长 2×15＝30 秒",
  capMerged.segments.length === 2
  && capMerged.merged === 3
  && capMerged.segments.reduce((sum, s) => sum + Number(s.durationSeconds || 0), 0) === 30);
check("容量兜底合并：段数＝ceil(地点处数 ÷ 每段容量)，15 秒一段装 4 处（每处至少 4 秒）",
  placeCapacity(15) === 4 && MIN_PLACE_SECONDS === 4
  && capMerged.segments.length === Math.ceil(5 / placeCapacity(15)));
check("容量兜底合并：合并段保留起幅地点、区间取并集、storyText 逐字拼接、标记重新细化",
  capMerged.segments[0].scene === "下环西区巷子"
  && capMerged.segments[0].startUnit === 1 && capMerged.segments[0].endUnit === 16
  && capMerged.segments[0].storyText === capSegs.slice(0, 4).map((s) => s.storyText).join("")
  && capMerged.segments[0].needsReenrich === true && capMerged.segments[0].shots.length === 0);
check("容量兜底合并：超容量就停（第 5 处会让一段装 5 处 > 4 处 → 另起一段）",
  capMerged.segments[1].scene === "云层之上" && capMerged.messages.length === 3);
// —— 场景处数硬上限（用户 2026-09-19 定稿）：一段最多 4 个场景＝3 个切换，时长再长也不放宽 ——
// 旧口径 placeCapacity(30)＝8，长段会允许"很多场景/很多切换"；收紧为 min(上限 4, ceil(时长/4))。
check("容量口径：placeCapacity 取 min(硬上限 4, ceil(时长 ÷ 4))——15 秒→4、30 秒→4（不再 8）、8 秒→2、4 秒→1；计数基准仍是「含起幅」的总场景数",
  placeCapacity(15) === 4 && placeCapacity(30) === 4 && placeCapacity(45) === 4
  && placeCapacity(8) === 2 && placeCapacity(4) === 1 && MAX_PLACES_PER_SEGMENT === 4);
check("容量兜底合并：30 秒一段（旧口径装 8 处）也拒绝「5 个场景一段」——5 段保持两段、不合出一段",
  (() => {
    const out = mergeCapacitySegments(capSegs, capSkel, { unitDuration: 30 });
    return out.segments.length === 2 && out.merged === 3
      && out.segments[0].endUnit === 16 && out.segments[1].scene === "云层之上";
  })());
check("容量兜底合并：幂等（合并结果再跑一次不再合并、段数不变）",
  mergeCapacitySegments(capMerged.segments, capSkel, { unitDuration: 15 }).merged === 0
  && mergeCapacitySegments(capMerged.segments, capSkel, { unitDuration: 15 }).segments.length === 2);
check("容量兜底合并：有人的剧情段不参与（narrative 段自己成段，不被吞进环境段）", (() => {
  const skel = { chapters: capSkel.chapters.map((c, i) => (i === 2 ? { ...c, kind: "narrative" } : c)) };
  const out = mergeCapacitySegments(capSegs, skel, { unitDuration: 15 });
  return out.merged === 2 && out.segments.length === 3 && out.segments[1].scene === "中环";
})());
check("容量兜底合并：时间跳跃不合（真硬边界）", (() => {
  const segs = capSegs.map((s, i) => (i === 2 ? { ...s, timeSkip: { kind: "fade", durationText: "三天后", note: "淡出" } } : s));
  return mergeCapacitySegments(segs, capSkel, { unitDuration: 15 }).merged === 2;
})());
check("容量兜底合并：地点链不连续不合（跳过一站/倒回/原地不动都不算）", (() => {
  const skipped = mergeCapacitySegments([capSegs[0], capSegs[2], capSegs[3]], capSkel, { unitDuration: 15 });
  const samePlace = mergeCapacitySegments(
    [{ ...capSegs[0] }, { ...capSegs[0], id: "seg_1b", startUnit: 5, endUnit: 8 }],
    capSkel,
    { unitDuration: 15 },
  );
  return skipped.merged === 1 && skipped.segments[0].scene === "下环西区巷子" && skipped.segments[0].endUnit === 4
    && samePlace.merged === 0 && samePlace.segments.length === 2;
})());
check("容量兜底合并：老骨架（没有 flow/kind 字段）→ 一段都不并（与改动前一致）",
  mergeCapacitySegments(capSegs, { chapters: capSkel.chapters.map((c) => ({ location: c.location })) }, { unitDuration: 15 }).merged === 0
  && mergeCapacitySegments(capSegs, null, { unitDuration: 15 }).merged === 0
  && mergeCapacitySegments([], capSkel, { unitDuration: 15 }).segments.length === 0);

// —— A8 的 user：容量约束必须由程序算好注入（"切几段"的判据是容量，不是地点个数） ——
const capUser = buildSegmentUser({ units: ["一句"], duration: 15, sceneOrder: ["客厅", "街道"] });
check("A8 user：注入【容量约束】且数字是程序算的（15 秒最多 4 处、30 秒也最多 4 处，不再 8 处）",
  capUser.includes("【容量约束") && capUser.includes("15 秒一段最多装 4 处") && capUser.includes("30 秒一段也最多装 4 处"));
check("A8 user：明写「含起幅在内，总共 4 个场景＝3 个切换」并与 H3 三镜头/三事件逻辑对齐、不是缺陷上限",
  capUser.includes("含起幅") && capUser.includes("总共 4 个场景＝3 个切换")
  && capUser.includes("总场景数（含起幅）≤ 4") && capUser.includes("3 个镜头／3 个事件")
  && capUser.includes("不是缺陷上限"));
check("A8 user：明写「合得下就不许按地点切段」、判据是语义不是地点个数",
  capUser.includes("就不许按地点切段") && capUser.includes("同一次不间断的空间展示"));
check("A8 user：场景区间是「用词与归属」的权威、不是段边界（不再写「不得跨场景边界」）", (() => {
  const ranged = buildSegmentUser({ units: ["一句"], duration: 15, sceneRanges: [{ scene: "义体铺", startUnit: 1, endUnit: 1 }] });
  return ranged.includes("不是段边界") && !ranged.includes("不得跨场景边界");
})());

// —— skeletonSceneVisits：相邻同地点合并、跨访问不合并 ——
// 用户实测踩坑：闪回后回到原地点（义体铺→回忆·出租屋→义体铺），去重清单只剩一个义体铺，
// 场记无法表达第二段，把它的整段错划给回忆场景；这里保证"两次访问"都在。
const revisit = {
  chapters: [
    { location: "义体铺", title: "醒来" },
    { location: "回忆·出租屋", title: "闪回" },
    { location: "义体铺", title: "磨刀人" },
    { location: "义体铺", title: "突围" },
    { location: "雾港", title: "逃窜" },
  ],
};
const visits = skeletonSceneVisits(revisit);
check("访问段：同名地点跨访问不合并", visits.map((v) => v.scene).join("→") === "义体铺→回忆·出租屋→义体铺→雾港");
check("访问段：相邻同地点合并成一段", visits[2].beats.length === 2);
check("访问段：保留该段节拍标题", visits[2].beats.join("、") === "磨刀人、突围");
check("访问段：空骨架返回空数组", skeletonSceneVisits(null).length === 0);

// —— normalizeSceneBoundaries：按位置对应（同名地点两次都要留住）——
const revisitRanges = normalizeSceneBoundaries(
  [
    { scene: "义体铺", startUnit: 1 },
    { scene: "回忆·出租屋", startUnit: 15 },
    { scene: "义体铺", startUnit: 17 },
    { scene: "雾港", startUnit: 84 },
  ],
  visits,
  318,
);
check(
  "定界：同名地点两次访问各自成区间",
  JSON.stringify(revisitRanges) ===
    JSON.stringify([
      { scene: "义体铺", startUnit: 1, endUnit: 14 },
      { scene: "回忆·出租屋", startUnit: 15, endUnit: 16 },
      { scene: "义体铺", startUnit: 17, endUnit: 83 },
      { scene: "雾港", startUnit: 84, endUnit: 318 },
    ]),
);
check("定界：条数与清单不符则作废（回退按字数切批）", normalizeSceneBoundaries([{ scene: "义体铺", startUnit: 1 }], visits, 318) === null);
check("定界：起始句全相同则作废", normalizeSceneBoundaries(visits.map((v) => ({ scene: v.scene, startUnit: 1 })), visits, 318) === null);
// 形状宽容：模型给纯数字数组 / 包一层外壳 / 换个键名，都要能认，不能白跑一轮
const wantStarts = [1, 15, 16, 84];
check("定界：纯数字数组直接可用", (() => {
  const r = normalizeSceneBoundaries([1, 15, 16, 84], visits, 318);
  return JSON.stringify(r?.map((x) => x.startUnit)) === JSON.stringify(wantStarts);
})());
check("定界：包了一层外壳也能认", (() => {
  const r = normalizeSceneBoundaries({ boundaries: [1, 15, 16, 84] }, visits, 318);
  return JSON.stringify(r?.map((x) => x.startUnit)) === JSON.stringify(wantStarts);
})());
check("定界：键名换成 start/firstSentence 也能认", (() => {
  const r = normalizeSceneBoundaries([{ scene: "义体铺", start: 1 }, { firstSentence: 15 }, { startUnit: 16 }, { startSentence: 84 }], visits, 318);
  return JSON.stringify(r?.map((x) => x.startUnit)) === JSON.stringify(wantStarts);
})());
check("定界：失败原因可读（进日志用）", (() => {
  const d = normalizeSceneBoundariesDetailed("不是数组", visits, 318);
  return d.ranges === null && /不是数组/.test(d.reason);
})());
check("定界：区间名一律取清单、不采信模型回显", normalizeSceneBoundaries([1, 15, 16, 84], visits, 318)[2].scene === "义体铺");
check("定界：起始句乱序被强制递增拉回", (() => {
  const r = normalizeSceneBoundaries(
    [
      { scene: "义体铺", startUnit: 1 },
      { scene: "回忆·出租屋", startUnit: 15 },
      { scene: "义体铺", startUnit: 17 },
      { scene: "雾港", startUnit: 5 },
    ],
    visits,
    318,
  );
  return r !== null && r.every((x, i) => i === 0 || x.startUnit === r[i - 1].endUnit + 1);
})());

// —— 回忆段边界自检：定界把回忆段划宽时，靠结构定位 + 只许收窄 ——
// 事故（用户报障）：场记把「回忆·出租屋」划成第 15-39 句（原文只有 15-16 句是回忆，
// 第 17 句起已回到拆解台），于是第 2-4 段全被套上回忆场景名，
// 还凭空长出一条"出租屋 → 拆解铺"的换场（第 6 段冒出从出租屋转回拆解铺）。
check("回忆自检：识别夹心回忆段（同一地点前后夹着回忆）", (() => {
  const found = findMemorySandwiches(visits);
  return found.length === 1 && visits[found[0]].scene === "回忆·出租屋";
})());
check("回忆自检：不构成夹心就不触发（片尾回忆、前后不是同一地点）", (() => {
  const tail = [{ scene: "义体铺" }, { scene: "回忆·出租屋" }];
  const notSame = [{ scene: "义体铺" }, { scene: "回忆·出租屋" }, { scene: "雾港" }];
  return findMemorySandwiches(tail).length === 0 && findMemorySandwiches(notSame).length === 0;
})());
const wideRanges = [
  { scene: "义体铺", startUnit: 1, endUnit: 14 },
  { scene: "回忆·出租屋", startUnit: 15, endUnit: 39 },
  { scene: "义体铺", startUnit: 40, endUnit: 83 },
  { scene: "雾港", startUnit: 84, endUnit: 318 },
];
check("回忆自检：收窄回忆段、余下还给下一段（15-39 → 15-16，下一段从 17 起）", (() => {
  const t = trimMemoryRange(wideRanges, 1, 17);
  return t[1].startUnit === 15 && t[1].endUnit === 16 && t[2].startUnit === 17 && t[2].endUnit === 83;
})());
check("回忆自检：收窄后仍然无缝（后一段起点 = 前一段终点 + 1）", (() => {
  const t = trimMemoryRange(wideRanges, 1, 17);
  return t.every((r, i) => i === 0 || r.startUnit === t[i - 1].endUnit + 1);
})());
check("回忆自检：只许收窄，越界/非法答案一律拒绝（宁可沿用现有定界）", (() => {
  return (
    trimMemoryRange(wideRanges, 1, 15) === null && // 起点本身：会把回忆段清零
    trimMemoryRange(wideRanges, 1, 40) === null && // 超出回忆段：等于把下一段整段吞掉
    trimMemoryRange(wideRanges, 1, 3) === null && // 落到范围之外
    trimMemoryRange(wideRanges, 1, NaN) === null // 答不出来
  );
})());
check("回忆自检：整段都是回忆（回答结束句 + 1）＝不动，由调用方跳过", trimMemoryRange(wideRanges, 1, 40) === null);
check("回忆自检：答案容忍对象/包壳/带文字的字符串（裸数字解析器认不了，实测吃过 NaN）", (() => {
  return (
    toResumeUnit(17) === 17 &&
    toResumeUnit("17") === 17 &&
    toResumeUnit({ resumeUnit: 17 }) === 17 &&
    toResumeUnit({ firstPresentUnit: 17 }) === 17 &&
    toResumeUnit({ lastMemoryUnit: 16 }) === 17 && // 只给了"回忆最后一句"也能推
    toResumeUnit({ resumeUnit: "第17句" }) === 17 &&
    toResumeUnit([{ answer: "17" }]) === 17 &&
    Number.isNaN(toResumeUnit({ foo: "bar" })) &&
    Number.isNaN(toResumeUnit("落在 16-39 之间")) // 多个数字＝没按要求作答，不猜
  );
})());
check("回忆自检：自检 user 只贴回忆段前后各两句（不给它看全片）", (() => {
  const units = Array.from({ length: 100 }, (_, i) => `第${i + 1}句`);
  const u = buildMemoryResumeUser({ units, range: { scene: "回忆·出租屋", startUnit: 15, endUnit: 39 } });
  return u.includes("13. 第13句") && u.includes("41. 第41句") && !u.includes("12. 第12句") && u.includes("第 15-39 句");
})());

// —— extractJson：顶层数组被截断时不许退化返回单个元素 ——
// 事故：模型输出被截断的顶层数组，老逻辑退而返回数组里第 1 个合法对象，
// 调用方拿到"非数组"却当成解析成功 → 定界判为无产出 → 回退按字数切批。
const fullArray = "[{\"scene\":\"义体铺\",\"startUnit\":1},{\"scene\":\"雾港\",\"startUnit\":84}]";
check("extractJson：完整顶层数组原样返回", Array.isArray(extractJson(fullArray)) && extractJson(fullArray).length === 2);
check("extractJson：代码块包裹也能解析", Array.isArray(extractJson("```json\n" + fullArray + "\n```")));
const truncatedArray = "[{\"scene\":\"义体铺\",\"startUnit\":1},{\"scene\":\"雾港\",\"startUnit\":84},{\"scene\":\"桥洞\",\"startUnit\":1";
check("extractJson：截断的顶层数组必须抛错（不退化成单元素）", (() => {
  try {
    const r = extractJson(truncatedArray);
    return Array.isArray(r);
  } catch {
    return true;
  }
})());
check("extractJson：前言＋对象仍能解析", extractJson("好的，结果如下：\n{\"tone\":\"冷蓝\"}").tone === "冷蓝");
check("extractJson：完全没有 JSON 时抛错", (() => {
  try { extractJson("这里没有任何结构化内容"); return false; } catch { return true; }
})());

// —— narrativeSkeleton 归一化：chapters 读写一致 + 兼容 beats ——
const fromChapters = normalizeRegistry("narrativeSkeleton", {
  chapters: [{ title: "开场", location: "客厅", characters: ["甲"], props: ["玉佩"], mood: "压抑", summary: "甲进门" }],
});
check("chapters 主字段保留", fromChapters.chapters.length === 1 && fromChapters.chapters[0].location === "客厅");
const fromBeats = normalizeRegistry("narrativeSkeleton", {
  beats: [{ title: "旧字段", location: "街道", summary: "x" }],
});
check("兼容历史 beats 输入", fromBeats.chapters.length === 1 && fromBeats.chapters[0].location === "街道");
// 编辑回写：把归一化结果再喂回去不应丢数据
const roundTrip = normalizeRegistry("narrativeSkeleton", fromChapters);
check("chapters 往返不丢", roundTrip.chapters.length === 1 && roundTrip.chapters[0].characters[0] === "甲");
// flow/kind 是下游策略开关，归一化必须**只认白名单值**，非法/缺失取保守默认（cut/narrative）：
// 老任务数据没有这两个字段，重跑时不能被"字段缺失"改成合段或跳过位置图。
const flowNorm = normalizeRegistry("narrativeSkeleton", {
  chapters: [
    { location: "客厅", summary: "a", flow: "continuous", kind: "environment" },
    { location: "街道", summary: "b", flow: "CONTINUOUS", kind: "环境" },
    { location: "天台", summary: "c" },
  ],
}).chapters;
check("flow/kind 归一化：白名单值保留", flowNorm[0].flow === "continuous" && flowNorm[0].kind === "environment");
check("flow/kind 归一化：非法值取保守默认（cut/narrative）", flowNorm[1].flow === "cut" && flowNorm[1].kind === "narrative");
check("flow/kind 归一化：字段缺失取保守默认（cut/narrative）", flowNorm[2].flow === "cut" && flowNorm[2].kind === "narrative");

// —— renderScriptText：标准格式派生 ——
const text = renderScriptText([
  {
    location: "客厅", timeOfDay: "夜", intExt: "内",
    beats: [
      { kind: "action", text: "甲推门进来" },
      { kind: "dialogue", speaker: "乙", text: "你终于来了", mode: "speech", parenthetical: "（起身）" },
      { kind: "dialogue", speaker: "甲", text: "路上堵车", mode: "off", parenthetical: "" },
    ],
  },
]);
check("场次题头含内外景地点时间", text.includes("内 · 客厅 · 夜"));
check("动作行补 △ 前缀", text.includes("△ 甲推门进来"));
check("对白行含说话人与台词", text.includes("乙（起身）：你终于来了"));
check("画外音标注", text.includes("甲（画外音）：路上堵车"));

// —— scriptRegistry 归一化：非法 beat 过滤 + text 保留 ——
const script = normalizeRegistry("scriptRegistry", {
  scenes: [
    {
      location: "客厅",
      beats: [
        { kind: "action", text: "开场" },
        { kind: "dialogue", speaker: "", text: "无说话人应被丢" },
        { kind: "dialogue", speaker: "甲", text: "有说话人保留", mode: "inner" },
        { kind: "action", text: "" },
      ],
    },
    { location: "", beats: [{ kind: "action", text: "无地点整场丢弃" }] },
  ],
  text: "派生正文",
});
check("无地点场次整场丢弃", script.scenes.length === 1);
check("非法 beat 过滤（无说话人对白/空动作）", script.scenes[0].beats.length === 2);
check("对白 mode 保留 inner", script.scenes[0].beats[1].mode === "inner");
check("text 字段保留", script.text === "派生正文");

// —— A5 台词逐字校验（validateScript 内部逻辑经 __testables 暴露）——
const story = "甲推门进来，抖落雨水。乙说：“你终于来了。”甲低声回答：“路上堵车，抱歉。”";
const goodScript = {
  scenes: [{
    location: "客厅",
    timeOfDay: "夜",
    beats: [
      { kind: "dialogue", speaker: "乙", text: "你终于来了", mode: "speech" },
      { kind: "dialogue", speaker: "甲", text: "路上堵车，抱歉", mode: "speech" },
    ],
  }],
};
check("逐字台词通过校验", __testables.validateScript(goodScript, story).ok === true);
const badScript = {
  scenes: [{
    location: "客厅",
    beats: [
      { kind: "dialogue", speaker: "乙", text: "你可算到了啊我等你半天", mode: "speech" },
      { kind: "dialogue", speaker: "甲", text: "完全不存在的编造台词内容", mode: "speech" },
    ],
  }],
};
check("改写台词被逐字校验拒绝", __testables.validateScript(badScript, story).ok === false);

// —— buildSegmentUser：骨架场景清单注入 ——
const user = buildSegmentUser({
  units: ["第一句", "第二句"],
  duration: 12,
  sceneOrder: ["客厅", "街道"],
  globalNotes: "冷色调",
});
check("user 含场景顺序清单", user.includes("客厅 → 街道"));
check("user 含编号句子", user.includes("1. 第一句") && user.includes("2. 第二句"));
check("user 含目标时长", user.includes("12 秒"));
check("user 含全局说明", user.includes("冷色调"));
const userNoScene = buildSegmentUser({ units: ["x"], duration: 10, sceneOrder: [] });
check("无清单时给自行归并提示", userNoScene.includes("未提供"));

// —— 分段 ↔ 剧本场次 配对：必须按"第几次**访问**"，不能按段数累加 ——
// 实测坑：一个场次通常横跨多段（义体铺 10 段），按段数累加会去找第 10 个剧本场次 → 永远配不上。
const refSegments = [
  { scene: "义体铺" }, { scene: "义体铺" }, { scene: "义体铺" },
  { scene: "回忆·出租屋" },
  { scene: "义体铺" }, { scene: "义体铺" },
  { scene: "雾港" },
];
const refScenes = [
  { location: "义体铺", beats: [{ kind: "dialogue", speaker: "祂", text: "别喊。", mode: "off" }] },
  { location: "回忆·出租屋", beats: [{ kind: "action", text: "△ 记忆闪回" }] },
  { location: "义体铺", beats: [{ kind: "action", text: "△ 磨刀人出现" }] },
  { location: "雾港", beats: [{ kind: "action", text: "△ 雾雨扑来" }] },
];
check("配对：同一场次的多段都配到同一场", scriptSceneForSegment(refScenes, refSegments, 0)?.beats[0].text === "别喊。"
  && scriptSceneForSegment(refScenes, refSegments, 2)?.beats[0].text === "别喊。");
check("配对：闪回后重回同一地点配到第二场（不是第一场）", scriptSceneForSegment(refScenes, refSegments, 4)?.beats[0].text === "△ 磨刀人出现"
  && scriptSceneForSegment(refScenes, refSegments, 5)?.beats[0].text === "△ 磨刀人出现");
check("配对：中间不同地点各自配准", scriptSceneForSegment(refScenes, refSegments, 3)?.location === "回忆·出租屋"
  && scriptSceneForSegment(refScenes, refSegments, 6)?.location === "雾港");
check("配对：剧本里没有的地点返回 null（不硬猜）", scriptSceneForSegment(refScenes, [{ scene: "不存在的场景" }], 0) === null);
check("配对：空输入不崩", scriptSceneForSegment([], refSegments, 0) === null && scriptSceneForSegment(refScenes, [], 0) === null);
check("剧本参考块含场次题头与口型标记", (() => {
  const text = renderScriptScene(refScenes[0]);
  return text.includes("义体铺") && text.includes("（画外）") && text.includes("别喊。");
})());
check("剧本参考块：空场次返回空串", renderScriptScene(null) === "");
// 分段阶段的配对：还没有分段，只能按"本批场景区间"的顺序 + 地点访问次序配（同地点第二次要配第二场）
const blockRanges = [
  { scene: "义体铺", startUnit: 1, endUnit: 14 },
  { scene: "回忆·出租屋", startUnit: 15, endUnit: 16 },
  { scene: "义体铺", startUnit: 17, endUnit: 83 },
  { scene: "雾港", startUnit: 84, endUnit: 140 },
];
const block = scriptBlockForRanges(refScenes, blockRanges);
check("A8 剧本块：带上该区间的句子范围", block.includes("〔第 1-14 句 → 义体铺〕") && block.includes("〔第 84-140 句 → 雾港〕"));
check("A8 剧本块：同地点第二次配到第二场（不是第一场）", (() => {
  const first = block.slice(block.indexOf("〔第 1-14 句"), block.indexOf("〔第 15-16 句"));
  const second = block.slice(block.indexOf("〔第 17-83 句"), block.indexOf("〔第 84-140 句"));
  return first.includes("别喊。") && second.includes("磨刀人出现");
})());
check("A8 剧本块：无剧本时返回空串", scriptBlockForRanges([], blockRanges) === "" && scriptBlockForRanges(refScenes, []) === "");
// 剧本粒度与定界不一致（同一地点被剧本拆成多场）时必须折叠成一次访问，否则后半段内容整块丢掉
const splitScenes = [
  { location: "义体铺", beats: [{ kind: "action", text: "△ 第一场：醒来" }] },
  { location: "义体铺", beats: [{ kind: "action", text: "△ 第二场：呼救与磨刀人" }] },
  { location: "义体铺", beats: [{ kind: "action", text: "△ 第三场：扫描灯与突围" }] },
  { location: "下水道", beats: [{ kind: "action", text: "△ 第四场：重逢女孩" }] },
];
check("A8 剧本块：同一地点被剧本拆多场时要合并成一次访问", (() => {
  const text = scriptBlockForRanges(splitScenes, [
    { scene: "义体铺", startUnit: 1, endUnit: 83 },
    { scene: "下水道", startUnit: 84, endUnit: 140 },
  ]);
  return (
    text.includes("第一场：醒来") &&
    text.includes("第二场：呼救与磨刀人") &&
    text.includes("第三场：扫描灯与突围") &&
    text.includes("第四场：重逢女孩")
  );
})());

// —— 覆盖修复/补缺：场景名必须来自场次区间，不能抄邻居 ——
// 实测事故：模型没切出"下水道"（257-318 整段留空），补缺把场景名抄成上一段的「桥洞」，
// 质检于是报"下水道没有独立落点/顺序错乱/女孩不见了又出现"，返工 3 轮都改不动 → 停拍。
const segStory = Array.from({ length: 10 }, (_, i) => `第${i + 1}句内容。`).join("");
const segFake = { makeFillSegment: segM.makeFillSegment.bind(segM) };
const segRanges = [
  { scene: "桥洞", startUnit: 1, endUnit: 6 },
  { scene: "下水道", startUnit: 7, endUnit: 10 },
];
const bridged = segM.repairSegmentCoverage.call(
  segFake,
  [
    { id: "s1", scene: "桥洞", startUnit: 1, endUnit: 3, title: "x", characters: [], dialogueDetails: [] },
    { id: "s2", scene: "桥洞", startUnit: 4, endUnit: 6, title: "y", characters: [], dialogueDetails: [] },
  ],
  segStory,
  segRanges,
);
check("补缺：尾部空档按场次区间取到正确场景名（不是抄邻居）", bridged.at(-1)?.scene === "下水道");
check("补缺：换场段的 newScene 必须是 true", bridged.at(-1)?.newScene === true);
check(
  "补缺：覆盖完整（1—10 无缺口）",
  bridged.reduce((n, s) => n + (s.endUnit - s.startUnit + 1), 0) === 10,
);
check("补缺：没有区间信息时退回邻居名并标 newScene=false", (() => {
  const out = segM.repairSegmentCoverage.call(
    segFake,
    [{ id: "s1", scene: "桥洞", startUnit: 1, endUnit: 6, title: "x", characters: [], dialogueDetails: [] }],
    segStory,
    [],
  );
  const tail = out.at(-1);
  return tail?.scene === "桥洞" && tail?.newScene === false && tail?.title.startsWith("补缺");
})());
check("空档分片：跨两个区间要切成两块并各带场景名", (() => {
  const pieces = splitFillByRanges({ start: 4, end: 9, sceneRanges: segRanges });
  return pieces.length === 2 && pieces[0].scene === "桥洞" && pieces[1].scene === "下水道";
})());
check("空档分片：无区间时给一块空场景", (() => {
  const pieces = splitFillByRanges({ start: 3, end: 5, sceneRanges: [] });
  return pieces.length === 1 && pieces[0].scene === "" && pieces[0].start === 3 && pieces[0].end === 5;
})());
check("覆盖自检：尾部缺口能发现", (() => {
  const gaps = uncoveredSpans([{ startUnit: 1, endUnit: 6 }], 10);
  return gaps.length === 1 && gaps[0].start === 7 && gaps[0].end === 10;
})());
check("覆盖自检：中间缺口能发现", (() => {
  const gaps = uncoveredSpans([{ startUnit: 1, endUnit: 3 }, { startUnit: 8, endUnit: 10 }], 10);
  return gaps.length === 1 && gaps[0].start === 4 && gaps[0].end === 7;
})());
check("覆盖自检：全覆盖时无缺口", uncoveredSpans([{ startUnit: 1, endUnit: 10 }], 10).length === 0);
check("覆盖自检：重叠段不误报缺口", uncoveredSpans([{ startUnit: 1, endUnit: 6 }, { startUnit: 5, endUnit: 10 }], 10).length === 0);

// —— 时间轴/段时长归一：段时长只认设置值，模型自己排的秒数必须被清掉 ——
// 实测报障：卡上出现 8/12/18 秒的段。根因是 A8 提示词示例让模型写 title/startTime/durationSeconds，
// 模型就排了一套 0—8 / 8—20 / 20—38 的假时间轴，而真实段时长是设置里的 15 秒。
const timelineSegs = normalizeSegmentTimeline(
  [
    { title: "义体铺_0—8s", scene: "义体铺", durationSeconds: 8, startTime: "00:00", endTime: "00:08" },
    { title: "义体铺_8—20s", scene: "义体铺", durationSeconds: 12, startTime: "00:08", endTime: "00:20" },
    { title: "义体铺_20—38s", scene: "义体铺", durationSeconds: 18, startTime: "00:20", endTime: "00:38" },
    { title: "雾港_38—53s", scene: "雾港", durationSeconds: 15, startTime: "00:38", endTime: "00:53" },
  ],
  15,
);
check("时长归一：所有段一律取设置值", timelineSegs.every((s) => s.durationSeconds === 15));
check("时长归一：标题里的秒数范围被清掉", timelineSegs[0].title === "义体铺" && timelineSegs[3].title === "雾港");
check("时长归一：时间轴按真实时长重排", timelineSegs[0].startTime === "00:00" && timelineSegs[0].endTime === "00:15"
  && timelineSegs[3].startTime === "00:45" && timelineSegs[3].endTime === "01:00");
check("时长归一：场景总时长＝该场次段数×段时长", timelineSegs[0].sceneDurationSeconds === 45
  && timelineSegs[3].sceneDurationSeconds === 15);
check("时长归一：标题只剩秒数时给占位名", normalizeSegmentTimeline([{ title: "0—8s", scene: "x" }], 15)[0].title === "片段 1");

// —— 镜头时间码归一：模型排到段长之外必须等比压回，且不许重叠/倒挂 ——
// 实测报障：卡上出现 8/12/18 秒。段长 15 秒，模型却把镜头排到 00:18 / 00:24。
const shotTimes = (raw, d = 15) => normalizeShots(raw, "A机", "00:00", "", d).map((s) => `${s.startTime}-${s.endTime}`);
check("镜头归一：越界时间码等比压回段长（0-24 → 0-15）", shotTimes([
  { startTime: "00:00", endTime: "00:08" },
  { startTime: "00:08", endTime: "00:12" },
  { startTime: "00:12", endTime: "00:18" },
  { startTime: "00:18", endTime: "00:24" },
]).join(" ") === "00:00-00:05 00:05-00:08 00:08-00:11 00:11-00:15");
check("镜头归一：正常时间码不动", shotTimes([
  { startTime: "00:00", endTime: "00:08" },
  { startTime: "00:08", endTime: "00:15" },
]).join(" ") === "00:00-00:08 00:08-00:15");
check("镜头归一：末镜一定落在段长上", (() => {
  const out = normalizeShots([{ startTime: "00:00", endTime: "00:04" }, { startTime: "00:04", endTime: "00:10" }], "A机", "00:00", "", 15);
  return out.at(-1).endTime === "00:15";
})());
check("镜头归一：倒挂时间码不会产出负长度", (() => {
  const out = normalizeShots([{ startTime: "00:05", endTime: "00:03" }, { startTime: "00:20", endTime: "00:26" }], "A机", "00:00", "", 15);
  return out.every((s) => s.startTime < s.endTime) && out.at(-1).endTime === "00:15";
})());
check("镜头归一：镜头间不重叠且首镜从 0 开始", (() => {
  const out = normalizeShots([
    { startTime: "00:02", endTime: "00:09" },
    { startTime: "00:09", endTime: "00:14" },
  ], "A机", "00:00", "", 15);
  return out[0].startTime === "00:00" && out[0].endTime <= out[1].startTime;
})());

// —— 场景名直接按句号区间纠正（确定性字段修复，不走重切）——
// 实测事故：模型把「回忆·出租屋」写成「忆·出租屋」（漏一个"回"字），模糊对齐认不出 → 当成自造名
// → 打回重切整批 140 句。正确答案就在定界区间表里，直接用 startUnit 映射过去即可。
const rangeSegs = [
  { scene: "义体铺", startUnit: 1, endUnit: 14, newScene: true },
  { scene: "忆·出租屋", startUnit: 15, endUnit: 16, newScene: false },
  { scene: "下水道", startUnit: 20, endUnit: 40, newScene: false },
];
const rangeFix = alignSegmentsToRanges(rangeSegs, [
  { scene: "义体铺", startUnit: 1, endUnit: 14 },
  { scene: "回忆·出租屋", startUnit: 15, endUnit: 16 },
  { scene: "桥洞", startUnit: 17, endUnit: 60 },
]);
check("区间纠正：漏字的名字被改成区间里的正确名", rangeSegs[1].scene === "回忆·出租屋");
check("区间纠正：张冠李戴的场景名被纠正", rangeSegs[2].scene === "桥洞" && rangeFix.fixed === 2);
check("区间纠正：newScene 按纠正后的场次序列重算", rangeSegs[0].newScene === true
  && rangeSegs[1].newScene === true && rangeSegs[2].newScene === true);
check("区间纠正：同一场次内的后续段 newScene=false", (() => {
  const segs = [
    { scene: "义体铺", startUnit: 1, endUnit: 5 },
    { scene: "义体铺", startUnit: 6, endUnit: 10 },
  ];
  alignSegmentsToRanges(segs, [{ scene: "义体铺", startUnit: 1, endUnit: 10 }]);
  return segs[0].newScene === true && segs[1].newScene === false;
})());
check("区间纠正：没有区间时是空操作（不误改）", (() => {
  const segs = [{ scene: "自造名", startUnit: 3, endUnit: 6 }];
  const out = alignSegmentsToRanges(segs, []);
  return out.fixed === 0 && segs[0].scene === "自造名";
})());

// —— 验收门的定点修正值：只改那一个字段，别的一律不动（这类问题＝一次校对，不该重切）——
const patchTargets = [
  { scene: "忆·出租屋", title: "醒来", newScene: false, summary: "原摘要", shots: [{ camera: "A机" }] },
  { scene: "义体铺", title: "磨刀人", newScene: false, summary: "原摘要2" },
];
const patchCount = applySegmentPatches(patchTargets, [
  { index: 1, field: "scene", value: "回忆·出租屋" },
  { index: 1, field: "newScene", value: true },
  { index: 2, field: "title", value: "价目牌" },
  { index: 2, field: "shots", value: "不该被改" },
  { index: 99, field: "scene", value: "越界" },
  { index: 2, field: "scene", value: "义体铺" },
]);
check("定点修补：字段被就地改成验收员给的值", patchTargets[0].scene === "回忆·出租屋" && patchTargets[1].title === "价目牌");
check("定点修补：newScene 布尔值正确落地", patchTargets[0].newScene === true);
check("定点修补：只统计真正改动的条数（越界/白名单外/没变化都不算）", patchCount === 3);
check("定点修补：白名单外的字段不动（不破坏结构）", Array.isArray(patchTargets[0].shots) && patchTargets[0].shots[0].camera === "A机");
check("定点修补：空补丁不崩", applySegmentPatches(patchTargets, []) === 0 && applySegmentPatches(null, [{ index: 1, field: "scene", value: "x" }]) === 0);

// —— 分段验收门必须能把责任追到剧本 ——
// 此前 owners 只有 [A8, A1]、材料里只有骨架 → 验收员既看不到剧本、也没有"编剧"可追责，
// 于是"剧本漏了节拍"永远只能算在 A8 头上（A8 又不敢违背剧本自己补）→ 反复打回修不完。
const handoffJob = {
  registries: {
    narrativeSkeleton: { chapters: [{ location: "义体铺", characters: ["宗馨薇"], summary: "醒来" }] },
    scriptRegistry: { scenes: [{ location: "义体铺", intExt: "内", timeOfDay: "日", beats: [{ kind: "dialogue", speaker: "祂", text: "别喊。", mode: "off" }] }] },
  },
};
const segPayload = handoffMethods.segmentationHandoffPayload.call(
  { },
  handoffJob,
  [{ scene: "义体铺", startUnit: 1, endUnit: 5, title: "醒来", summary: "她醒来" }],
);
check("分段验收门：可追责角色里必须有编剧", segPayload.owners.includes("A5 编剧"));
check("分段验收门：材料里必须带剧本（否则看不出是剧本的问题）", segPayload.materials.includes("A5 剧本") && segPayload.materials.includes("别喊。"));
check("分段验收门：验收标准写明要区分『剧本漏了』还是『切分漏了』", segPayload.criteria.includes("A5 编剧") && segPayload.criteria.includes("追责到根"));
check("分段验收门：给出本环节的定点修补写法（字段名必须与落地器白名单一致）",
  segPayload.patchGuide.includes("newScene") && segPayload.patchGuide.includes('"field": "scene"'));
check("分段验收门：写明哪些情况不该给 patch（整段缺失/顺序错乱要重切）",
  segPayload.patchGuide.includes("不要给 patch"));

// —— A8 门判据：硬切≠段边界（2026-09-19 定稿） ——
// 实测 1d88fb34：骨架三拍纯环境（巷子→西区屋顶→中环）被 A8 合成一段（正确切法），
// 验收员却判"三个非连续运镜地点合并"是缺陷，一路打到内部会诊、裁决"以硬切作为分段边界、不得合并"。
// 那条裁决来自旧判据「不得把骨架中两个不同的地点合并成同一个场景名」——反向口径，必须删干净。
check("A8 门：不再要求按地点/硬切拆段（旧判据『不得把两个不同地点合并』已移除）",
  !segPayload.criteria.includes("不得把骨架中两个不同的地点合并")
  && !/必须各自独立成段|一处地点一段|每个地点都必须有明确落点/.test(segPayload.criteria)
  && segPayload.criteria.includes("硬切不是段边界"));
check("A8 门：明确『不得以未拆段判不通过』",
  segPayload.criteria.includes("不得以「多个地点未拆成多段」判不通过"));
check("A8 门：真正的换场/时间跳跃仍必须切段（另一侧守住，别把该分的也合了）",
  segPayload.criteria.includes("真正的换场")
  && segPayload.criteria.includes("时间跳跃")
  && segPayload.criteria.includes("必须切成独立分段"));
check("A8 门材料：写明『未标注〔连续运镜〕不等于必须切段』（会诊拿到的是同一份材料）",
  segPayload.materials.includes("不等于必须切段"));

// —— 容量计数基准（用户 2026-09-19 补正）：三处面向模型的文案必须写死「含起幅在内，总共 4 个场景＝3 个切换」 ——
// 用户原话：「这个是包括初始场景在内的一共 4 个场景……不能是简单的等于或者是当前语境下的简单 4 处场景就完事了」。
// 只写"最多 4 个场景"而不写计数基准，模型会读成"除起幅外还能再 4 个"（＝5 个场景／4 个切换）——这正是要防的歧义。
const capBasis = capacityCountBasisText();
const hasCountBasis = (t) => t.includes("含起幅") && t.includes("总共 4 个场景＝3 个切换");
check("容量计数基准①：A8 user【容量约束】含「含起幅」「总共 4 个场景＝3 个切换」与「总场景数（含起幅）≤ 4」",
  hasCountBasis(capUser) && capUser.includes("总场景数（含起幅）≤ 4"));
check("容量计数基准①：A8 门判据含「含起幅」「总共 4 个场景＝3 个切换」",
  hasCountBasis(segPayload.criteria));
check("容量计数基准①：镜头层规则（CINEMATOGRAPHY_RULES）含「含起幅」「总共 4 个场景＝3 个切换」",
  hasCountBasis(CINEMATOGRAPHY_RULES) && CINEMATOGRAPHY_RULES.includes("段内总场景数（含起幅）≤ 4"));
check("容量计数基准①：三处文案逐字同源（都内嵌同一份 capacityCountBasisText，不再各写一套数字）",
  capUser.includes(capBasis) && segPayload.criteria.includes(capBasis) && CINEMATOGRAPHY_RULES.includes(capBasis));
// ②反例 + 正例：判据不能只给"≤4"这个数字，必须同时排除"起幅之外再 4 个"的读法，并给出 4/5 场景的具体例子。
check("容量计数基准②：三处都写死反例「起幅之外还能再放 4 个」＝5 个场景／4 个切换＝超限要拆两段，并给正例（4 场景可一段、加第 5 个必须拆段）", (() => {
  const hasCounterExample = (t) =>
    t.includes("不是「起幅之外还能再放 4 个」")
    && t.includes("5 个场景／4 个切换")
    && t.includes("超限，必须拆成两段")
    && t.includes("＝4 个场景、3 个切换")
    && t.includes("再加第 5 个「天空城」＝5 个场景、4 个切换，**必须拆段**");
  return hasCounterExample(capUser) && hasCounterExample(segPayload.criteria) && hasCounterExample(CINEMATOGRAPHY_RULES);
})());
// ③计数基准不变：placeCapacity(30)＝4（不是旧口径的 8）——程序侧仍按「含起幅的段内场景总数」计数。
check("容量计数基准③：placeCapacity(30)＝4（计数基准仍是含起幅的段内场景总数，未被放宽）",
  placeCapacity(30) === 4 && MAX_PLACES_PER_SEGMENT === 4);
// ④真实 5 场景例子复跑（data/jobs/f5199382 的「下环西区巷子→下环西区→中环→雾港→天空城」）：
// 程序仍判「5 场景超限、拆两段」——前 4 个场景（含起幅）合成一段，第 5 个「天空城」另起一段。
check("容量计数基准④：真实 5 场景链仍判「5 场景超限、拆两段」（前 4 个含起幅合成一段、第 5 个另起）", (() => {
  const names = ["下环西区巷子", "下环西区", "中环", "雾港", "天空城"];
  const skel = { chapters: names.map((location) => ({ location, flow: "cut", kind: "environment" })) };
  const segs = names.map((scene, i) => ({
    id: `seg_${i + 1}`, title: scene, scene, newScene: true,
    startUnit: i + 1, endUnit: i + 1, storyText: `${scene}的画面。`, durationSeconds: 15,
  }));
  const out = mergeCapacitySegments(segs, skel, { unitDuration: 15 });
  return out.segments.length === 2 && out.segments[0].endUnit === 4 && out.segments[1].scene === "天空城";
})());

// —— A5 剧本自己的 LLM 验收门 ——
// 剧本是全片内容定稿层，却长期只有"台词逐字命中率"这一道程序校验：漏节拍、写错场次没人看，
// 一路传到分段才由 A8 背锅 → 永远发现不了是剧本的问题，也就永远触发不了打回重写剧本。
const scriptGate = stageGateConfig("script", {
  story: "宗馨薇醒来。祂说：别喊。",
  castText: "宗馨薇｜女｜声线冷",
  registries: {
    narrativeSkeleton: {
      chapters: [
        { location: "义体铺", characters: ["宗馨薇"], summary: "醒来" },
        { location: "桥洞", characters: ["宗馨薇"], summary: "逃离" },
        { location: "义体铺", characters: ["宗馨薇"], summary: "返回" },
      ],
    },
    scriptRegistry: {
      scenes: [
        { location: "义体铺", intExt: "内", timeOfDay: "日", beats: [{ kind: "dialogue", speaker: "祂", text: "别喊。", mode: "off" }] },
      ],
    },
  },
});
check("剧本验收门：必须存在（这是唯一能发现剧本内容问题的环节）", !!scriptGate && scriptGate.title === "A5 剧本交付");
check("剧本验收门：可追责角色含编剧与故事分析师（节拍/地点错要能判到骨架）",
  scriptGate.owners.includes("A5 编剧") && scriptGate.owners.includes("A1 故事分析师"));
check("剧本验收门：材料含场次顺序（同名地点各算一场，防合并成一场）",
  scriptGate.materials.includes("义体铺 → 桥洞 → 义体铺"));
check("剧本验收门：材料含原文与用户角色表（台词逐字、称呼以此为准）",
  scriptGate.materials.includes("别喊。") && scriptGate.materials.includes("宗馨薇｜女｜声线冷"));
check("剧本验收门：材料含骨架节拍（否则判不了『整拍丢失』）", scriptGate.materials.includes("桥洞"));
check("剧本验收门：验收标准写明追责到根（骨架问题判 A1、剧本问题判 A5）",
  scriptGate.criteria.includes("A1 故事分析师") && scriptGate.criteria.includes("A5 编剧"));
check("剧本验收门：被验收物是渲染后的剧本正文（口型/画外标记保留）",
  scriptGate.deliverable().includes("第1场") && scriptGate.deliverable().includes("（画外音）"));
check("未配置的阶段不挂门（行为与改动前一致）", stageGateConfig("nonexistent", {}) === null);

// —— 剧本的「定点修补」：只改一个字段，别的一律不动 ——
// 剧本缺陷绝大多数是"某个词写错/归属写错/口型标错"这类校对级问题；此前只能整篇重生成。
const numbered = renderScriptNumbered([
  { location: "义体铺", intExt: "内", timeOfDay: "日", beats: [
    { kind: "action", text: "她睁开眼。" },
    { kind: "dialogue", speaker: "祂", text: "别喊。", mode: "off" },
  ] },
  { location: "桥洞", intExt: "外", timeOfDay: "夜", beats: [{ kind: "action", text: "雨落下来。" }] },
]);
// 验收员要能指认到"第几场第几行"，否则只能说"某处台词不对"→ 只能整篇重做
check("验收版正文带场号", numbered.includes("第1场") && numbered.includes("第2场"));
check("验收版正文带行号", numbered.includes("1. △ 她睁开眼。") && numbered.includes("2. 祂（画外音）：别喊。"));

const baseScenes = [
  { location: "义体铺", intExt: "内", timeOfDay: "日", beats: [
    { kind: "action", text: "她睁开眼。" },
    { kind: "dialogue", speaker: "祂", text: "别喊。", mode: "off" },
  ] },
  { location: "桥洞", intExt: "外", timeOfDay: "夜", beats: [{ kind: "action", text: "雨落下来。" }] },
];
const patched = patchScriptScenes(baseScenes, [
  // 台词错一个字 → 只改那一条
  { index: 1, beat: 2, field: "text", value: "别出声。" },
  // 说话人张冠李戴 → 只改那一条
  { index: 1, beat: 2, field: "speaker", value: "宗馨薇" },
  // 语气提示 → 只改那一条
  { index: 1, beat: 2, field: "parenthetical", value: "（压着嗓子）" },
  // 场次地点名漏字 → 只改场次字段
  { index: 2, field: "location", value: "桥洞底下" },
  { index: 2, field: "timeOfDay", value: "深夜" },
]);
check("定点修补：台词只改那一条，其余行不受影响", patched.scenes[0].beats[1].text === "别出声。" && patched.scenes[0].beats[0].text === "她睁开眼。");
check("定点修补：说话人/语气提示就地修正", patched.scenes[0].beats[1].speaker === "宗馨薇" && patched.scenes[0].beats[1].parenthetical === "（压着嗓子）");
check("定点修补：场次字段（地点/时间）就地修正", patched.scenes[1].location === "桥洞底下" && patched.scenes[1].timeOfDay === "深夜");
check("定点修补：没被点到的场次原样保留", patched.scenes[1].beats[0].text === "雨落下来。");
check("定点修补：原始数组不被改动（返回新数组）", baseScenes[0].beats[1].text === "别喊。" && baseScenes[1].location === "桥洞");
check("定点修补：结果与补丁一一对应同序", patched.results.length === 5 && patched.results.every((r) => r.ok));
check("定点修补：值没变化不算改动（避免无谓落盘）", (() => {
  const same = patchScriptScenes(baseScenes, [{ index: 1, beat: 2, field: "text", value: "别喊。" }]);
  return same.results[0].ok === true && same.results[0].changed === false;
})());
check("定点修补：越界场号被拒（不写脏数据）", (() => {
  const r = patchScriptScenes(baseScenes, [{ index: 99, beat: 1, field: "text", value: "x" }]);
  return r.results[0].ok === false && r.scenes.length === 2;
})());
check("定点修补：越界行号被拒", patchScriptScenes(baseScenes, [{ index: 1, beat: 99, field: "text", value: "x" }]).results[0].ok === false);
check("定点修补：口型分类**不接受**补丁（内容解释，交编剧定稿，防验收员按引导词判反）", (() => {
  const r = patchScriptScenes(baseScenes, [{ index: 1, beat: 2, field: "mode", value: "speech" }]);
  return r.results[0].ok === false && r.scenes[0].beats[1].mode === "off";
})());

// —— 验收员"凭印象引原文"的假补丁必须被挡掉（实测把「不要你的命」报成「要你的命」）——
const storyForPatch = "那声音说：「但诈骗电话不要你的命。现在要你命的东西，快到了。」";
const patchStoryScenes = [
  { location: "义体铺", timeOfDay: "夜", intExt: "内", beats: [
    { kind: "dialogue", speaker: "沈观澜", text: "但诈骗电话不要你的命。现在要你命的东西，快到了。", mode: "off" },
  ] },
];
check("台词补丁：新值是原文原话 → 落地", (() => {
  const r = patchScriptScenes(patchStoryScenes, [{ index: 1, beat: 1, field: "text", value: "但诈骗电话不要你的命。" }], { story: storyForPatch });
  return r.results[0].ok === true && r.scenes[0].beats[0].text === "但诈骗电话不要你的命。";
})());
check("台词补丁：新值在原文里找不到（凭印象引原文）→ 拒绝，不改坏剧本", (() => {
  const r = patchScriptScenes(patchStoryScenes, [{ index: 1, beat: 1, field: "text", value: "但诈骗电话要你的命。" }], { story: storyForPatch });
  return r.results[0].ok === false
    && r.scenes[0].beats[0].text === "但诈骗电话不要你的命。现在要你命的东西，快到了。";
})());
check("台词补丁：标点/引号差异不算改写（归一后比对）", (() => {
  const r = patchScriptScenes(patchStoryScenes, [{ index: 1, beat: 1, field: "text", value: "「但诈骗电话不要你的命。现在要你命的东西，快到了。」" }], { story: storyForPatch });
  return r.results[0].ok === true;
})());
check("台词补丁：没有原文可核时不启用该检查（老行为不变）", (() => {
  const r = patchScriptScenes(patchStoryScenes, [{ index: 1, beat: 1, field: "text", value: "随便写点什么" }]);
  return r.results[0].ok === true;
})());
check("台词补丁：动作行不受逐字限制（动作本就是把心理描写外化，不必逐字）", (() => {
  const segs = [{ location: "义体铺", timeOfDay: "夜", intExt: "内", beats: [{ kind: "action", text: "她睁开眼。" }] }];
  const r = patchScriptScenes(segs, [{ index: 1, beat: 1, field: "text", value: "她反复摩挲打火机盖子，指节发白。" }], { story: storyForPatch });
  return r.results[0].ok === true;
})());

// —— scriptGate.patchGuide 必须把这两条硬约束告诉验收员（否则它照旧乱给补丁）——
check("剧本验收门：patchGuide 明确禁止用补丁改口型", /不要用 patch 改口型/.test(scriptGate.patchGuide));
check("剧本验收门：patchGuide 明确要求台词 value 必须逐字摘自原文", /必须是原文里能逐字找到的原话/.test(scriptGate.patchGuide));
// —— A5 定点返工：编剧只回被点到的场次，程序按场号合并、其余场次逐字节不动 ——
// 此前是"整篇重新生成 + 整篇覆盖"，提示词里那句"其余场次原样保留"只是一句请求，模型一漂就改坏别的场。
const mergeBase = [
  { location: "义体铺", timeOfDay: "夜", intExt: "内", beats: [{ kind: "action", text: "甲" }] },
  { location: "雾港街道", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "乙" }] },
  { location: "窄巷", timeOfDay: "深夜", intExt: "外", beats: [{ kind: "action", text: "丙" }] },
];
const mergeOut = mergeScriptScenes(mergeBase, [
  { index: 2, location: "雾港街道", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "乙改" }] },
]);
check("定点返工：只替换被点到的场次", mergeOut.merged.join(",") === "2" && mergeOut.scenes[1].beats[0].text === "乙改");
check("定点返工：没被点到的场次逐字节保留（这是程序保证，不是请求）",
  mergeOut.scenes[0].beats[0].text === "甲" && mergeOut.scenes[2].beats[0].text === "丙");
check("定点返工：场次总数不变（不会因为只回一场就把别的场丢掉）", mergeOut.scenes.length === 3);
check("定点返工：原数组不被改动（返回新数组）", mergeBase[1].beats[0].text === "乙");
check("定点返工：多条修正各自落到自己场号", (() => {
  const r = mergeScriptScenes(mergeBase, [
    { index: 1, location: "义体铺", timeOfDay: "夜", intExt: "内", beats: [{ kind: "action", text: "甲改" }] },
    { index: 3, location: "窄巷", timeOfDay: "深夜", intExt: "外", beats: [{ kind: "action", text: "丙改" }] },
  ]);
  return r.merged.join(",") === "1,3" && r.scenes[0].beats[0].text === "甲改"
    && r.scenes[1].beats[0].text === "乙" && r.scenes[2].beats[0].text === "丙改";
})());
check("定点返工：缺场号 → 不猜、不动任何场次（交回调用方整篇处理）", (() => {
  const r = mergeScriptScenes(mergeBase, [{ location: "窄巷", timeOfDay: "深夜", intExt: "外", beats: [{ kind: "action", text: "丙改" }] }]);
  return r.merged.length === 0 && r.unmatched.length === 1 && r.scenes[2].beats[0].text === "丙";
})());
check("定点返工：场号越界 → 记入 unmatched，不误改别的场次", (() => {
  const r = mergeScriptScenes(mergeBase, [{ index: 99, location: "X", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "X" }] }]);
  return r.merged.length === 0 && r.unmatched.join(",") === "99" && r.scenes.every((s) => s.location !== "X");
})());
check("定点返工：返回的场次不合法（缺 location）→ 不落地，原场次保留", (() => {
  const r = mergeScriptScenes(mergeBase, [{ index: 1, beats: [{ kind: "action", text: "坏" }] }]);
  return r.merged.length === 0 && r.unmatched.join(",") === "1" && r.scenes[0].location === "义体铺";
})());
check("定点返工：空输入不崩", (() => {
  const r = mergeScriptScenes(null, null);
  return r.scenes.length === 0 && r.merged.length === 0 && r.unmatched.length === 0;
})());
check("定点返工：**保留原场次 id**（归一化会把单场重发成 SP001，直接采用会和第一场撞号）", (() => {
  const base = normalizeRegistry("scriptRegistry", { scenes: mergeBase }).scenes;
  const r = mergeScriptScenes(base, [
    { index: 2, location: "雾港街道", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "乙改" }] },
  ]);
  return r.scenes[1].id === base[1].id && r.scenes[0].id === base[0].id && r.scenes[2].id === base[2].id;
})());

// —— 返修模式跳过整篇的"台词命中率"检查（小样本算命中率纯属噪声） ——
const partialScript = { scenes: [{ location: "义体铺", timeOfDay: "夜", intExt: "内", beats: [{ kind: "dialogue", speaker: "甲", text: "这句不在原文里", mode: "speech" }] }] };
check("校验：整篇生成时台词命中率过低仍会被拒", __testables.validateScript(partialScript, "原文里没有这句").ok === false);
check("校验：返修模式（partial）跳过命中率检查，不因小样本白烧重试",
  __testables.validateScript(partialScript, "原文里没有这句", { partial: true }).ok === true);
check("校验：返修模式仍守住字段底线（timeOfDay 必须合法）",
  __testables.validateScript(
    { scenes: [{ location: "义体铺", timeOfDay: "日", intExt: "内", beats: [{ kind: "action", text: "△ x" }] }] },
    "",
    { partial: true },
  ).ok === false);

// —— 口型判定口径必须**两端逐字一致** ——
// 这正是"验收员拿原文的『她说』当证据判案"的根因：编剧端与验收端的口径不一样，
// 于是编剧按情境判 inner、验收员按引导词判 speech，两边永远吵不完。
const scriptPromptText = readFileSync(new URL("../prompts/agents/script.txt", import.meta.url), "utf8");
// A1 的口径也要与验收门比对（同一个坑：A1 被角色表口径反复打回直到停拍）
const skeletonPromptText = readFileSync(new URL("../prompts/agents/skeleton.txt", import.meta.url), "utf8");
check("口型口径：编剧端写明按「能不能出声」判、原文的他说只是转述",
  scriptPromptText.includes("能不能出声") && scriptPromptText.includes("他说/她说"));
check("口型口径：验收端同样写明不得拿「他说/她说」当依据",
  scriptGate.criteria.includes("不要拿「原文写的是他说/她说」当依据"));
check("口型口径：脑内/耳边的外来声音一律 off（两端都写死）",
  scriptPromptText.includes("已死之人的声音") && scriptGate.criteria.includes("已死之人的声音"));
check("口型口径：躲藏/屏息时不可能出声 → inner（两端都写死）",
  scriptPromptText.includes("躲藏") && scriptGate.criteria.includes("躲藏"));
check("口型口径：三种模式的定义两端都齐（speech/inner/off 各自判据）",
  ["speech", "inner", "off"].every((m) => scriptPromptText.includes(m) && scriptGate.criteria.includes(m)));

// —— 多轮历史归一化（真·多轮请求的基础设施）——
// 生产 Agent 此前每轮都是单轮请求（messages 里只有一条 user）：打回重做/多轮商议全靠"重新开庭"，
// 模型看不到自己上一轮说了什么 → 反复横跳、重复犯错。这里保证历史能安全地拼进 messages。
check("历史：合法 user/assistant 原样保留", (() => {
  const h = normalizeHistory([{ role: "user", content: "问" }, { role: "assistant", content: "答" }]);
  return h.length === 2 && h[0].role === "user" && h[1].role === "assistant";
})());
check("历史：非法 role 一律当 user（不让服务端因非法 role 报 400）",
  normalizeHistory([{ role: "system", content: "x" }, { role: "tool", content: "y" }]).every((m) => m.role === "user"));
check("历史：空内容被丢弃（空消息会破坏 messages 结构）", (() => {
  const h = normalizeHistory([{ role: "user", content: "  " }, { role: "assistant", content: "" }, { role: "user", content: "有内容" }]);
  return h.length === 1 && h[0].content === "有内容";
})());
check("历史：null/非数组/缺字段不崩", (() => {
  const h = normalizeHistory(null);
  return h.length === 0 && normalizeHistory([{}]).length === 0 && normalizeHistory([{ role: "user", content: 123 }])[0].content === "123";
})());
check("历史：默认空（不传 history 时行为与改动前逐字节一致）", normalizeHistory(undefined).length === 0);

// —— 验收员的「记忆」：每轮把自己的判定压成一条 assistant 历史，下一轮复核才有据可依 ——
// 没有它，验收员每轮重新开庭，会冒出新的/互相矛盾的要求 → 责任方永远修不完。
const reviewTurn = reviewTurnText({
  accepted: false,
  defects: [
    { item: "台词写错", evidence: "原文：……（这段很长）", owner: "A5 编剧", fix: "改第5场第12行", patch: [{ index: 5, beat: 12, field: "text", value: "x" }] },
  ],
  summary: "一句结论",
});
check("验收记忆：是合法 JSON 且带 accepted/summary", (() => {
  const o = JSON.parse(reviewTurn);
  return o.accepted === false && o.summary === "一句结论";
})());
check("验收记忆：保留缺陷要点/责任角色/要求（下一轮要知道哪些还欠着）", (() => {
  const d = JSON.parse(reviewTurn).defects[0];
  return d.item === "台词写错" && d.owner === "A5 编剧" && d.fix === "改第5场第12行";
})());
check("验收记忆：丢弃 evidence/patch（体量大，下一轮用不上）", (() => {
  const d = JSON.parse(reviewTurn).defects[0];
  return d.evidence === undefined && d.patch === undefined;
})());
check("验收记忆：通过时也记（accepted=true）", JSON.parse(reviewTurnText({ accepted: true })).accepted === true);
check("验收记忆：空输入不崩", (() => {
  const o = JSON.parse(reviewTurnText(null));
  return o.accepted === false && o.defects.length === 0 && o.summary === "";
})());
check("验收记忆：能被 normalizeHistory 当 assistant 消息收下", (() => {
  const h = normalizeHistory([{ role: "user", content: "【第 1 轮交付物已提交并核对】" }, { role: "assistant", content: reviewTurn }]);
  return h.length === 2 && h[0].role === "user" && h[1].role === "assistant";
})());
check("定点修补：白名单外的字段被拒（kind/id 不可改，防破坏结构）", (() => {
  const a = patchScriptScenes(baseScenes, [{ index: 1, beat: 2, field: "kind", value: "action" }]);
  const b = patchScriptScenes(baseScenes, [{ index: 1, field: "id", value: "X" }]);
  return a.results[0].ok === false && b.results[0].ok === false && a.scenes[0].beats[1].kind === "dialogue";
})());
check("定点修补：清空台词被拒（会让该行被丢弃、后续行号错位）", (() => {
  const r = patchScriptScenes(baseScenes, [{ index: 1, beat: 2, field: "text", value: "  " }]);
  return r.results[0].ok === false && r.scenes[0].beats.length === 2;
})());
check("定点修补：带补丁的缺陷＋纯内容缺陷可分辨（前者不必重写整篇）", (() => {
  const defects = [
    { item: "台词写错", patch: [{ index: 1, beat: 2, field: "text", value: "别出声。" }] },
    { item: "整场缺失", patch: [] },
  ];
  const res = patchScriptScenes(baseScenes, defects.flatMap((d) => d.patch));
  const remaining = defectsRemainingAfterPatches(defects, res.results);
  return remaining.length === 1 && remaining[0].item === "整场缺失";
})());

// —— 场次定位：编剧定点重写时"改哪一场"不能猜（同名地点可能多次出现）——
const locateScenes = [
  { location: "义体铺", beats: [{ kind: "action", text: "a" }] },
  { location: "回忆·出租屋", beats: [{ kind: "action", text: "b" }] },
  { location: "义体铺", beats: [{ kind: "action", text: "c" }] },
];
check("场次定位：带场号时精确落到第 N 场", locateScriptScene(locateScenes, { index: 3, location: "义体铺" }) === 2);
check("场次定位：地名唯一时可以按名字兜底", locateScriptScene(locateScenes, { location: "回忆·出租屋" }) === 1);
// 这就是原来的 bug：修第二场义体铺会把第一场覆盖掉
check("场次定位：同名地点出现两次且没给场号 → 拒绝（不猜，防改错场）",
  locateScriptScene(locateScenes, { location: "义体铺" }) === -1);
check("场次定位：场号越界 → 拒绝", locateScriptScene(locateScenes, { index: 99 }) === -1);
check("场次定位：空输入不崩", locateScriptScene(null, null) === -1 && locateScriptScene(locateScenes, {}) === -1);

// —— 时间点：必须是固定词表里的值（下游 A4 拿它定光照，含糊值=夜景被设计成白天）——
check("时间点词表：覆盖早中晚各时段（不是只有日/夜）",
  TIME_OF_DAY.includes("早上") && TIME_OF_DAY.includes("黄昏") && TIME_OF_DAY.includes("深夜"));
check("时间点词表：不得再出现含糊的「日」", !TIME_OF_DAY.includes("日"));
const mkScript = (timeOfDay) => ({ scenes: [{ location: "义体铺", timeOfDay, intExt: "内", beats: [{ kind: "action", text: "△ 她醒来。" }] }] });
check("剧本校验：词表内的时间点通过", __testables.validateScript(mkScript("夜"), "她醒来。").ok === true);
check("剧本校验：含糊的「日」被拒（否则模型会一直默认白天）",
  __testables.validateScript(mkScript("日"), "她醒来。").ok === false);
check("剧本校验：表外的「白天」「未知」被拒",
  __testables.validateScript(mkScript("白天"), "她醒来。").ok === false
  && __testables.validateScript(mkScript(""), "她醒来。").ok === false);
check("剧本校验：拒收时把可用词表告诉模型（否则重试还是填错）",
  /清晨/.test(__testables.validateScript(mkScript("日"), "她醒来。").error || ""));
check("定点修补：时间点补丁只认词表内的值",
  patchScriptScenes(baseScenes, [{ index: 1, field: "timeOfDay", value: "白天" }]).results[0].ok === false);
check("定点修补：时间点补丁落地合法值",
  patchScriptScenes(baseScenes, [{ index: 1, field: "timeOfDay", value: "黄昏" }]).scenes[0].timeOfDay === "黄昏");

check("剧本验收门：给出定点修补写法与示例（否则验收员只会要求整篇重写）",
  /beat/.test(scriptGate.patchGuide) && /"field": "text"/.test(scriptGate.patchGuide) && /mode/.test(scriptGate.patchGuide));
check("剧本验收门：写明哪些情况不该给 patch（整场缺失/整拍丢失要重写）",
  scriptGate.patchGuide.includes("不适用") && scriptGate.patchGuide.includes("节拍整拍丢失"));
check("剧本验收门：验收标准要求时间线自洽（不能上一场白天、紧接下一场就深夜）",
  scriptGate.criteria.includes("时间线自洽"));
check("剧本验收门：patchGuide 给出时间点的可改字段与词表（否则验收员改不了、只能整篇重写）",
  scriptGate.patchGuide.includes("timeOfDay") && scriptGate.patchGuide.includes("黄昏"));
check("剧本验收门：配有补丁落地器（否则 patchGuide 是空头支票）", typeof scriptGate.applyPatches === "function");
// 铁律：补丁只有"全部落地"才算修好，否则缺陷必须继续打回——不能变成验收员的逃逸通道
check("补丁判定：全部落地的缺陷移出打回清单", (() => {
  const defects = [{ item: "台词写错", owner: "A5 编剧", patch: [{ index: 1, beat: 2, field: "text", value: "别出声。" }] }];
  const res = patchScriptScenes(baseScenes, defects.flatMap((d) => d.patch));
  return defectsRemainingAfterPatches(defects, res.results).length === 0;
})());
check("补丁判定：落不了地的补丁不能把缺陷消掉", (() => {
  const defects = [{ item: "说了不存在的场", owner: "A5 编剧", patch: [{ index: 99, beat: 1, field: "text", value: "x" }] }];
  const res = patchScriptScenes(baseScenes, defects.flatMap((d) => d.patch));
  return defectsRemainingAfterPatches(defects, res.results).length === 1;
})());
check("补丁判定：一条缺陷多条补丁时，只落地一半仍须打回", (() => {
  const defects = [{
    item: "台词与说话人都错",
    patch: [
      { index: 1, beat: 2, field: "text", value: "别出声。" }, // 能落地
      { index: 1, field: "id", value: "X" }, // 受保护字段，落不了
    ],
  }];
  const res = patchScriptScenes(baseScenes, defects.flatMap((d) => d.patch));
  return defectsRemainingAfterPatches(defects, res.results).length === 1;
})());
check("补丁判定：多条缺陷的补丁按序切分不错位", (() => {
  const defects = [
    { item: "A", patch: [{ index: 1, beat: 2, field: "text", value: "别出声。" }] },
    { item: "B", patch: [{ index: 2, beat: 1, field: "text", value: "雨停了。" }] },
  ];
  const res = patchScriptScenes(baseScenes, defects.flatMap((d) => d.patch));
  return defectsRemainingAfterPatches(defects, res.results).length === 0
    && res.results.length === 2 && res.results[1].ok === true;
})());
check("补丁判定：空输入不崩", defectsRemainingAfterPatches(null, null).length === 0
  && defectsRemainingAfterPatches([{ item: "x", patch: [] }], []).length === 1);

// —— 延续 / 硬启动（用户 2026-09-17 定稿）——
// 用户口径：「除非新片段跟上一个片段完全没有关系、硬启动新场景，才可能出现不用尾帧的情况，
// 否则不管是环境切换到过场图，还是新图，事实上都应该延续使用尾帧，否则就是错误的，
// 会导致人物关系跳变。」权威字段是 A13 判的 prevSceneVisible（落库归一成 continueFrom）；
// **段内换场景**（回忆/想象闪回、出去又回来）不算重新定场，它照样接上一段尾帧。
const memSegs = [
  { scene: "义体铺", newScene: true, openingSpace: "义体铺", closingSpace: "义体铺", spacesInSegment: ["义体铺"] }, // 0
  { scene: "义体铺", openingSpace: "义体铺", closingSpace: "义体铺", spacesInSegment: ["义体铺"], prevSceneVisible: true, continueFrom: "previous" }, // 1
  // 2 ← 段内往返：开场在义体铺、闪回出租屋、又回义体铺（第 3 段那类）
  { scene: "回忆·出租屋", openingSpace: "义体铺", closingSpace: "义体铺", spacesInSegment: ["义体铺", "回忆·出租屋", "义体铺"], prevSceneVisible: true, continueFrom: "previous" },
  { scene: "义体铺", openingSpace: "义体铺", closingSpace: "义体铺", spacesInSegment: ["义体铺"], prevSceneVisible: true, continueFrom: "previous" }, // 3 ← 回程之后的延续
  // 4 ← 硬启动新场景：原文把中间过程省略掉了（"他们直接到了码头"）
  { scene: "雾港码头", openingSpace: "雾港码头", closingSpace: "雾港码头", spacesInSegment: ["雾港码头"], prevSceneVisible: false, continueFrom: "hardCut" },
  { scene: "雾港码头", openingSpace: "雾港码头", closingSpace: "雾港码头", spacesInSegment: ["雾港码头"], prevSceneVisible: true, continueFrom: "previous" }, // 5
];

check("场景边界：开场/结束场景缺字段时退回本段 scene",
  openingSceneOf({ scene: "义体铺" }) === "义体铺" && closingSceneOf({ scene: "义体铺" }) === "义体铺");
check("骨架：回忆节拍的 memoryMode 能读出来",
  memoryModesOf({ chapters: [{ location: "回忆·出租屋", memoryMode: "insert" }] }).get("回忆·出租屋") === "insert"
  && memoryModesOf({ chapters: [{ location: "回忆·出租屋", memoryMode: "narrative" }] }).get("回忆·出租屋") === "narrative");
check("骨架：非回忆节拍不进 memoryMode 表（不误伤）",
  memoryModesOf({ chapters: [{ location: "义体铺", memoryMode: "insert" }] }).size === 0);
check("骨架：非法 memoryMode 值被丢弃（不猜）",
  memoryModesOf({ chapters: [{ location: "回忆·出租屋", memoryMode: "maybe" }] }).size === 0);
check("场景边界：段内场景序列缺字段时退回本段 scene（老任务行为与改动前一致）",
  spacesOfSegment({ scene: "义体铺" }).join(",") === "义体铺"
  && spacesOfSegment({ scene: "义体铺", spacesInSegment: ["义体铺", "义体铺", "回忆·出租屋"] }).join(",") === "义体铺,回忆·出租屋");
check("延续判定：段内换了场景（回忆闪回、出去又回来）→ 仍是延续（接上一段尾帧，不重新定场）",
  continuesFromPrevious(memSegs, 2) === true);
check("延续判定：回程之后的下一段 → 延续（它就是第 4 段那类，之前被错标成新场景）",
  continuesFromPrevious(memSegs, 3) === true);
check("延续判定：与上一段完全无关的硬启动新场景 → 不延续（首帧交给它自己的位置关系图）",
  continuesFromPrevious(memSegs, 4) === false);
check("延续判定：老数据两个字段都没有 → 按延续处理（默认延续、硬启动是例外）",
  continuesFromPrevious(memSegs, 1) === true && continuesFromPrevious([{ scene: "甲" }, { scene: "乙" }], 1) === true);
check("延续判定：首段没有上一段 → 不延续（开场帧由开场链路负责）",
  continuesFromPrevious(memSegs, 0) === false && continuesFromPrevious(null, 0) === false
  && continuesFromPrevious(memSegs, 99) === false);
// 人物连续性护栏（实测本片第 10/12 段：追捕/逃跑时镜头早跑到街上，按"旧场景还看不看得见"会被误判）
check("延续护栏：追捕/逃跑这类连续动作（旧场景在镜头里看不见、但人物还在场、没时间跳跃）→ 仍按延续",
  continuesFromPrevious([
    { scene: "拆解铺台面", closingSpace: "拆解铺台面", spacesInSegment: ["拆解铺台面"], characters: ["宗馨薇"] },
    {
      scene: "门口街道",
      openingSpace: "门口街道",
      closingSpace: "门口街道",
      spacesInSegment: ["门口街道"],
      prevSceneVisible: false,
      characters: ["宗馨薇"],
    },
  ], 1) === true);
check("延续护栏：带时间跳跃的硬启动 → 照样是硬启动（护栏不越界）",
  continuesFromPrevious([
    { scene: "拆解铺台面", closingSpace: "拆解铺台面", spacesInSegment: ["拆解铺台面"], characters: ["宗馨薇"] },
    {
      scene: "下水道深处",
      openingSpace: "下水道深处",
      closingSpace: "下水道深处",
      spacesInSegment: ["下水道深处"],
      prevSceneVisible: false,
      timeSkip: { kind: "fast-forward" },
      characters: ["宗馨薇"],
    },
  ], 1) === false);
check("延续护栏：换了一批人的硬启动（没有共同出场人物）→ 照样是硬启动",
  continuesFromPrevious([
    { scene: "拆解铺台面", closingSpace: "拆解铺台面", spacesInSegment: ["拆解铺台面"], characters: ["宗馨薇"] },
    {
      scene: "城另一头",
      openingSpace: "城另一头",
      closingSpace: "城另一头",
      spacesInSegment: ["城另一头"],
      prevSceneVisible: false,
      characters: ["拾荒老人"],
    },
  ], 1) === false);
check("分类：段内往返＝段内换场、回程延续＝延续、硬启动＝新场景·重新定场、首段＝开场",
  segmentContinuityKind(memSegs, 0) === "opening"
  && segmentContinuityKind(memSegs, 2) === "inSegmentChange"
  && segmentContinuityKind(memSegs, 3) === "continue"
  && segmentContinuityKind(memSegs, 4) === "hardCut");
check("分类：换地点但人物接着演 — 单独一类（不是新场景，也不等于同场景延续）",
  segmentContinuityKind([
    { scene: "义体铺", closingSpace: "义体铺", spacesInSegment: ["义体铺"] },
    { scene: "巷口", openingSpace: "巷口", closingSpace: "巷口", spacesInSegment: ["巷口"], prevSceneVisible: true, continueFrom: "previous" },
  ], 1) === "sceneChange");

// 链划分：链首只出现在"硬启动新场景"（它自己重新摆位置关系图、不依赖上一段），
// 其余段一律顺序接上一段尾帧 → 链恒为连续区间（不再有"跳过回忆块接回前面"的跳转）
const contChains = buildSceneChains(memSegs, 0, false, true);
check("链划分：硬启动处断链，其余全部顺序延续（链是连续区间）",
  contChains.map((c) => c.indices.join(",")).join("|") === "0,1,2,3|4,5");
check("链划分：chain.start 仍是各链首段（供确认门按场景取）",
  contChains[0].start === 0 && contChains[1].start === 4);
check("链划分：关闭尾帧衔接（useLastFrame=false）时一律每段一条链",
  buildSceneChains(memSegs, 0, false, false).length === memSegs.length);
check("链划分：老数据（无场景边界字段）→ 一条链到底（全片默认延续，行为与改动前一致）",
  buildSceneChains([{ scene: "甲" }, { scene: "乙" }, { scene: "丙" }], 0, false, true)
    .map((c) => c.indices.join(",")).join("|") === "0,1,2");

// 位置图闸门：只有"硬启动新场景"才重新摆一张位置关系图（用户 2026-09-17 定稿）
check("位置图：延续段（含段内换场的回忆段）一律不摆位置图",
  needsPositionAnchor(memSegs, 1) === false && needsPositionAnchor(memSegs, 2) === false
  && needsPositionAnchor(memSegs, 3) === false);
check("位置图：硬启动新场景要重新摆一次（全片这类段应极少）",
  needsPositionAnchor(memSegs, 4) === true);

// —— 位置图按「第几次访问」存（用户 2026-09-13）：同一地点第二次访问是另一次定场 ——
const visitSegs = [
  { scene: "义体铺" }, // 0  第1次访问
  { scene: "义体铺" }, // 1  同一次
  { scene: "回忆·出租屋" }, // 2  第1次访问（不同的场景名，各算一次）
  { scene: "义体铺" }, // 3  第2次访问 ← 关键
  { scene: "义体铺" }, // 4  同一次
  { scene: "义体铺" }, // 5  同一次
  { scene: "雾港" }, // 6  第1次访问
  { scene: "义体铺" }, // 7  第3次访问
];
annotateSceneVisits(visitSegs);
check("访问编号：连续同场景算同一次访问（不按段出现次数累加）",
  visitSegs[0].sceneVisit === 1 && visitSegs[1].sceneVisit === 1 && visitSegs[4].sceneVisit === 2);
check("访问编号：离开再回来算新一次访问（第2次）", visitSegs[3].sceneVisit === 2 && visitSegs[5].sceneVisit === 2);
check("访问编号：第三次访问也认（不是只区分两次）", visitSegs[7].sceneVisit === 3);
check("访问标识：第1次访问仍用场景本名（旧任务已确认的位置图继续命中）",
  visitSegs[0].sceneVisitName === "义体铺" && visitSegs[2].sceneVisitName === "回忆·出租屋");
check("访问标识：第2次起带「·第N次」后缀（位置图 label 由此区分，前端按 label 找图不用改）",
  visitSegs[3].sceneVisitName === "义体铺·第2次" && visitSegs[7].sceneVisitName === "义体铺·第3次");
check("访问标识：回忆场景自己也各算一次访问（两次闪回不共用一张位置图）", (() => {
  const segs = [{ scene: "义体铺" }, { scene: "回忆·出租屋" }, { scene: "义体铺" }, { scene: "回忆·出租屋" }];
  annotateSceneVisits(segs);
  return segs[1].sceneVisitName === "回忆·出租屋" && segs[3].sceneVisitName === "回忆·出租屋·第2次";
})());
check("访问标识：缺场景名的段不进编号（不打断前后的访问判定）", (() => {
  const segs = [{ scene: "义体铺" }, { scene: "" }, { scene: "义体铺" }, { scene: "雾港" }, { scene: "义体铺" }];
  annotateSceneVisits(segs);
  return segs[1].sceneVisit === 0 && segs[1].sceneVisitName === ""
    && segs[2].sceneVisit === 1 && segs[4].sceneVisit === 2;
})());
check("访问标识：重复标注是幂等的（断点恢复会再跑一次）", (() => {
  const segs = [{ scene: "义体铺" }, { scene: "雾港" }, { scene: "义体铺" }];
  annotateSceneVisits(segs);
  const first = segs.map((s) => s.sceneVisitName).join("|");
  annotateSceneVisits(segs);
  return segs.map((s) => s.sceneVisitName).join("|") === first && segs[2].sceneVisitName === "义体铺·第2次";
})());
check("访问标识：老任务快照没这个字段时退回场景本名（行为与改动前一致）",
  sceneVisitNameOf({ scene: "义体铺" }) === "义体铺" && sceneVisitNameOf({}) === "");
check("访问标识：回忆闪回之后的回程段属于新一次访问（位置图键是「义体铺·第2次」）", (() => {
  const segs = [
    { scene: "义体铺", newScene: true },
    { scene: "回忆·出租屋", newScene: true },
    { scene: "义体铺", newScene: true },
  ];
  annotateSceneVisits(segs);
  // 回程段仍是"同一条链内"（尾帧延续）——链内延续与"另一次访问"两件事互不冲突
  return segs[2].sceneVisitName === "义体铺·第2次" && continuesFromPrevious(segs, 2) === true;
})());

// —— 位置图闸门（用户 2026-09-17 定稿）：**只有"与上一段毫无关系的硬启动新场景"才重新摆一次
// 位置关系图**；同场景继续、换地点但接着演、段内换过场景（回忆/想象闪回）一律接上一段尾帧 ——
const gateSegs = [
  { scene: "义体铺" }, // 0
  { scene: "义体铺", prevSceneVisible: true, continueFrom: "previous" }, // 1  同场景继续
  { scene: "雾港街道", openingSpace: "雾港街道", closingSpace: "雾港街道", spacesInSegment: ["雾港街道"], prevSceneVisible: true, continueFrom: "previous" }, // 2  换地点但接着演 → 延续
  // 3  段内往返（开场在雾港街道、闪回出租屋、又回雾港街道）→ 段内换场，仍是延续
  { scene: "回忆·出租屋", openingSpace: "雾港街道", closingSpace: "雾港街道", spacesInSegment: ["雾港街道", "回忆·出租屋", "雾港街道"], prevSceneVisible: true, continueFrom: "previous" },
  // 4  硬启动新场景（原文把过程省略了）→ 要重新摆位置图
  { scene: "下水道深处", openingSpace: "下水道深处", closingSpace: "下水道深处", spacesInSegment: ["下水道深处"], prevSceneVisible: false, continueFrom: "hardCut" },
];
check("位置图闸门：硬启动新场景 + 本段有人物 → 要位置图",
  positionGateNeeded(gateSegs, 4, ["宗馨薇"]).needed === true
  && positionImageRequired({ hasPreviousTailFrame: false, hasCharacters: true }) === true);
check("位置图闸门：硬启动但已挂着转场过渡图 → 跳过，理由写明首帧由过渡图承载", (() => {
  const d = positionGateNeeded(gateSegs, 4, ["宗馨薇"], { hasTransitionImage: true });
  return d.needed === false
    && d.reason.includes("过渡图")
    && positionImageRequired({ hasTransitionImage: true, hasCharacters: true }) === false;
})());
check("位置图闸门：过渡图判据只认图库里真实存在的 transition 图（已删 id / 空清单都不算）", (() => {
  const images = [{ id: "t1", kind: "transition" }, { id: "s1", kind: "scene" }];
  return hasTransitionRef({ imageIds: ["t1", "s1"] }, images) === true
    && hasTransitionRef({ imageIds: ["s1"] }, images) === false
    && hasTransitionRef({ imageIds: ["gone"] }, images) === false
    && hasTransitionRef({ imageIds: [] }, images) === false
    && hasTransitionRef(null, images) === false
    && hasTransitionRef({ imageIds: ["t1"] }, null) === false;
})());
check("位置图闸门：换地点但人物接着演 → 跳过，理由写明接上一段尾帧", (() => {
  const d = positionGateNeeded(gateSegs, 2, ["宗馨薇"]);
  return d.needed === false && d.reason.includes("尾帧") && d.reason.includes("不摆位置图");
})());
check("位置图闸门：段内换场景（回忆闪回）→ 跳过，理由写明段内切场由文字描述交代", (() => {
  const d = positionGateNeeded(gateSegs, 3, ["宗馨薇"]);
  return d.needed === false && d.reason.includes("段内换了场景") && d.reason.includes("尾帧");
})());
check("位置图闸门：首段（没有可用的上一段尾帧）→ 判据成立，位置图由开场帧链路（位置图→首帧）建，不是免掉", (() => {
  const d = positionGateNeeded(gateSegs, 0, ["宗馨薇"]);
  return d.needed === false
    && d.reason.includes("首段")
    && d.reason.includes("没有可用的上一段尾帧")
    && d.reason.includes("位置图")
    && positionImageRequired({ hasPreviousTailFrame: false, hasCharacters: true }) === true;
})());
check("位置图闸门：首段但无人物 → 跳过（纯环境开场没有站位可言）", (() => {
  const d = positionGateNeeded(gateSegs, 0, []);
  return d.needed === false
    && d.reason.includes("无人物出场")
    && d.reason.includes("人物站位")
    && positionImageRequired({ hasPreviousTailFrame: false, hasCharacters: false }) === false;
})());
check("位置图闸门：硬启动段无人物出场 → 跳过，且理由写明无站位可言", (() => {
  const d = positionGateNeeded(gateSegs, 4, []);
  return d.needed === false && d.reason.includes("无人物出场") && d.reason.includes("无站位可言");
})());
check("位置图闸门：空人物名单（含空白名）同样按无人物跳过",
  positionGateNeeded(gateSegs, 4, ["", "  "]).needed === false);
check("位置图闸门：首段/空输入/越界不崩，且理由可读",
  positionGateNeeded(gateSegs, 0, ["宗馨薇"]).reason.includes("首段")
  && positionGateNeeded(null, 3, ["宗馨薇"]).needed === false
  && positionGateNeeded(gateSegs, 99, ["宗馨薇"]).needed === false);

// —— 位置图闸门：纯环境展示段（骨架拍标 environment）不做位置图，首帧按场景图生成 ——
// 与上面"本段无人物出场就不做位置图"**并存**：一个是上游结构化判定（谁在这一拍在场），
// 一个是按 A8 写出的人物列表判的——模型给空镜段随手写个人物就会漏判，所以两条都要留。
const envHardStartSegs = [
  { scene: "下环西区巷子" }, // 0
  // 1 硬启动新场景（骨架标 environment：纯环境展示）→ 不摆位置图
  { scene: "云层与天空城市平台", openingSpace: "云层与天空城市平台", closingSpace: "云层与天空城市平台", spacesInSegment: ["云层与天空城市平台"], prevSceneVisible: false, continueFrom: "hardCut" },
];
const envJob = { registries: { narrativeSkeleton: runSkel } };
check("位置图闸门：骨架标 environment 的段 → 跳过，理由写明是 environment 这一条（与无人物那条可区分）", (() => {
  const d = positionGateNeeded(envHardStartSegs, 1, ["某人"], { job: envJob });
  return d.needed === false && d.reason.includes("environment") && d.reason.includes("场景图");
})());
check("位置图闸门：不传 job（老调用点）→ environment 判据不生效，仍按剧情段要位置图",
  positionGateNeeded(envHardStartSegs, 1, ["某人"]).needed === true
  && positionGateNeeded(envHardStartSegs, 1, ["某人"], {}).needed === true);
check("位置图闸门：narrative 拍 + 硬启动 + 有人物 → 照旧要位置图（判据只对 environment 生效）",
  positionGateNeeded(envHardStartSegs, 1, ["某人"], {
    job: { registries: { narrativeSkeleton: { chapters: [
      { location: "下环西区巷子", flow: "cut", kind: "narrative" },
      { location: "云层与天空城市平台", flow: "cut", kind: "narrative" },
    ] } } },
  }).needed === true);
check("位置图闸门：无人物出场那一条仍在，理由与 environment 那条不同", (() => {
  const d = positionGateNeeded(envHardStartSegs, 1, [], { job: envJob });
  return d.needed === false && d.reason.includes("无人物出场") && !d.reason.includes("environment");
})());

// —— 驳回重做后**不得**被"产物指纹一致"当成已复验跳过复验 ——
// 用户实测：「我驳回重新生成位置关系图，那个弹窗居然不消失」。重做是"就位描述不变、只重抽一版"，
// 所以新图指纹与上一版必然相同——若只看指纹把它当同一产物，用户刚驳回、还没人复核过的那一版
// 就会带着"自动校验通过"直接回到门里（弹窗搬的还是被驳回那张图的那套结论）。
check("驳回重做的那一版：指纹一致也**不许**跳过复验",
  positionProductAlreadyVerified({ humanConfirmed: false, redoAt: "2026-09-15T00:00:00.000Z", sameFingerprint: true }) === false);
check("人工确认过的位置图：仍按既有口径直接复用（不再自动复验）",
  positionProductAlreadyVerified({ humanConfirmed: true, redoAt: "2026-09-15T00:00:00.000Z", sameFingerprint: false }) === true);
check("普通未确认位置图：指纹一致才跳过复验（回归护栏，行为与改动前一致）",
  positionProductAlreadyVerified({ humanConfirmed: false, redoAt: "", sameFingerprint: true }) === true
  && positionProductAlreadyVerified({ humanConfirmed: false, sameFingerprint: false }) === false);

// —— A1 骨架的验收门 + 定点编辑（此前它连门都没有，问题只能一路传导到 A8）——
const skelChapters = [
  { location: "义体铺", title: "醒来", characters: ["宗馨薇"], props: ["金属腿"], mood: "惊惶", summary: "她发现自己的腿是义体。", memoryMode: "" },
  { location: "回忆·出租屋", title: "老信", characters: ["宗馨薇"], props: ["老信"], mood: "恍惚", summary: "闪回一段旧信。", memoryMode: "insert" },
  { location: "雾港街道", title: "逃", characters: ["宗馨薇", "磨刀男人"], props: ["热熔棒"], mood: "紧张", summary: "她钻进雾里逃命。", memoryMode: "" },
];
check("骨架验收版正文：带拍号（验收员才指认得出第几拍）",
  /第1拍/.test(renderSkeletonNumbered(skelChapters)) && /第3拍/.test(renderSkeletonNumbered(skelChapters)));
check("骨架验收版正文：回忆拍的 memoryMode 要露出来（否则验收员看不出插入式/叙事式）",
  renderSkeletonNumbered(skelChapters).includes("memoryMode=insert"));
check("骨架验收版正文：空输入不崩", renderSkeletonNumbered(null) === "");

const skelPatch = patchSkeletonChapters(skelChapters, [
  { index: 1, field: "location", value: "黑市义体铺" },
  { index: 2, field: "mood", value: "温暖" },
]);
check("骨架定点修补：只改被点到的字段", skelPatch.chapters[0].location === "黑市义体铺" && skelPatch.chapters[1].mood === "温暖");
check("骨架定点修补：没被点到的拍逐字节不动", skelPatch.chapters[2].location === "雾港街道" && skelPatch.chapters[0].title === "醒来");
check("骨架定点修补：原数组不被改动", skelChapters[0].location === "义体铺");
check("骨架定点修补：拍号越界被拒", patchSkeletonChapters(skelChapters, [{ index: 99, field: "location", value: "x" }]).results[0].ok === false);
check("骨架定点修补：白名单外字段被拒（增删拍/人物必须走内容级）",
  patchSkeletonChapters(skelChapters, [{ index: 1, field: "characters", value: ["甲"] }]).results[0].ok === false);
check("骨架定点修补：清空 location 被拒（会让该拍被丢弃、拍号错位）",
  patchSkeletonChapters(skelChapters, [{ index: 1, field: "location", value: " " }]).results[0].ok === false);

const skelBase = normalizeRegistry("narrativeSkeleton", { chapters: skelChapters }).chapters;
const skelMerge = mergeSkeletonChapters(skelBase, [
  { index: 2, location: "回忆·出租屋", title: "老信（改）", characters: ["宗馨薇"], props: ["老信"], mood: "恍惚", summary: "改过的梗概", memoryMode: "narrative" },
]);
check("骨架定点返工：只替换被点到的拍", skelMerge.merged.join(",") === "2" && skelMerge.chapters[1].title === "老信（改）");
check("骨架定点返工：其余拍逐字节保留", skelMerge.chapters[0].title === "醒来" && skelMerge.chapters[2].location === "雾港街道");
check("骨架定点返工：**保留原 id**（不能被归一化重发成 BK001 撞号）",
  skelMerge.chapters[1].id === skelBase[1].id && skelMerge.chapters[0].id === skelBase[0].id);
check("骨架定点返工：缺拍号不猜（记入 unmatched，不动任何拍）", (() => {
  const r = mergeSkeletonChapters(skelBase, [{ location: "雾港街道", summary: "x" }]);
  return r.merged.length === 0 && r.unmatched.length === 1 && r.chapters[2].summary === "她钻进雾里逃命。";
})());
check("骨架定点返工：空输入不崩", mergeSkeletonChapters(null, null).chapters.length === 0);
// flow/kind 是下游策略开关：定点返工只改了 location 时，不能让归一化的保守默认把 continuous 标记冲掉
check("骨架定点返工：没带回来的 flow/kind 保留原值（改 location 不会把连续运镜标记冲成 cut）", (() => {
  const base = normalizeRegistry("narrativeSkeleton", { chapters: [
    { location: "巷子", title: "起幅", summary: "a", flow: "cut", kind: "environment" },
    { location: "屋顶", title: "拉起", summary: "b", flow: "continuous", kind: "environment" },
  ] }).chapters;
  const r = mergeSkeletonChapters(base, [{ index: 2, location: "西区屋顶", title: "拉起（改）", summary: "b2" }]);
  return r.chapters[1].flow === "continuous" && r.chapters[1].kind === "environment";
})());
check("骨架补丁判定：补丁全部落地才移出打回清单", (() => {
  const defects = [{ item: "地点写错", patch: [{ index: 1, field: "location", value: "黑市义体铺" }] }];
  const res = patchSkeletonChapters(skelChapters, defects.flatMap((d) => d.patch));
  return skeletonDefectsRemaining(defects, res.results).length === 0;
})());
check("骨架补丁判定：落不了地的补丁不能把缺陷消掉", (() => {
  const defects = [{ item: "改了不存在的拍", patch: [{ index: 99, field: "location", value: "x" }] }];
  const res = patchSkeletonChapters(skelChapters, defects.flatMap((d) => d.patch));
  return skeletonDefectsRemaining(defects, res.results).length === 1;
})());

// —— A1 与 A0 都必须真的挂了验收门（此前 A1 完全没有、A0 有门但没补丁通道）——
const skelGate = stageGateConfig("skeleton", { story: "冷却液渗进鼻腔。宗馨薇被呛醒。", notes: "", registries: { narrativeSkeleton: { chapters: skelChapters } } });
check("A1 验收门：必须存在（否则骨架漏地点只能到 A8 才炸）", !!skelGate && skelGate.title === "A1 叙事骨架交付");
check("A1 验收门：可追责角色是 A1 自己", skelGate.owners.includes("A1 故事分析师"));
check("A1 验收门：材料带原文（唯一事实源）", skelGate.materials.includes("冷却液渗进鼻腔"));
check("A1 验收门：被验收物带拍号", /第1拍/.test(skelGate.deliverable()));
check("A1 验收门：patchGuide 给出可改字段与拍号示例",
  skelGate.patchGuide.includes('"field": "location"') && skelGate.patchGuide.includes("第几拍"));
check("A1 验收门：写明增删拍/人物不给 patch", skelGate.patchGuide.includes("不适用"));
check("A1 验收门：配有补丁落地器", typeof skelGate.applyPatches === "function");
check("A1 验收门：验收标准覆盖回忆独立成拍与 memoryMode",
  skelGate.criteria.includes("memoryMode") && skelGate.criteria.includes("回忆"));

// —— 实测事故：A1 拿不到用户角色表 → 只能写群体代称「安保」，验收门按角色表要求写「安保甲/乙/丙」
// → 两边永远对不上，反复打回直到升级投资人停拍。以下四条锁死这个坑。 ——
const a1CastText = "安保甲（抬棍者）｜男｜约28\n安保乙（踩人者）｜男｜约35\n安保丙（警报器/望风者）｜男｜约25";
check("A1 输入：用户角色表必须真的喂进 user（不喂就是死循环）",
  buildSkeletonUser({ story: "三个安保围着一个瘦小影子。", castText: a1CastText }).includes("安保甲（抬棍者）"));
check("A1 输入：没有角色表时不出现空的角色表块（不污染提示词）",
  !buildSkeletonUser({ story: "x" }).includes("用户角色表"));
check("A1 输入：定点返工的 user 同样带角色表（返工最容易漏素材）", (() => {
  const u = buildSkeletonUser({
    story: "x",
    castText: a1CastText,
    existingChapters: skelBase,
    rejectFeedback: "第12拍三个安保未拆成具体个体",
  });
  return u.includes("安保甲（抬棍者）") && u.includes("现行叙事骨架") && u.includes("第12拍三个安保未拆成具体个体");
})());
check("A1 验收门：材料里必须带用户角色表（否则验收员没法判该用哪个称呼）",
  stageGateConfig("skeleton", { story: "x", castText: a1CastText, registries: {} }).materials.includes("安保甲（抬棍者）"));
check("A1 两端口径一致：角色表给了个体就必须用角色表称呼、不得合并成群体代称",
  skelGate.criteria.includes("以【用户角色表】为准") && skeletonPromptText.includes("以「用户角色表」为准"));
check("A1 两端口径一致：角色表没给时才用群体称呼、不要凭空拆人",
  skelGate.criteria.includes("不要凭空拆成几个人") && skeletonPromptText.includes("角色表没给、原文也只写群体"));
check("A1 两端口径一致：都写明不得要求补写原文没有的具体动作（只要求动作不自相矛盾）",
  skelGate.criteria.includes("不得要求补写原文没有的具体动作") && skeletonPromptText.includes("不自相矛盾"));

const styleGate = stageGateConfig("style", { story: "连日阴雨。", registries: { visualBible: { tone: "冷调" } } });
check("A0 验收门：配有补丁落地器（此前有门却只能整条重跑）", typeof styleGate.applyPatches === "function");
check("A0 验收门：patchGuide 给出顶层字段写法",
  styleGate.patchGuide.includes('"field": "lighting"') && styleGate.patchGuide.includes('"field": "atmosphereSuffix"'));

// —— A8 的"记忆"：打回重切时必须把本批上一版切出来的段交给它 ——
const segUserRework = buildSegmentUser({
  units: ["她抓起帆布披在肩上。", "「跑！」那声音说。"],
  duration: 10,
  sceneRanges: [{ scene: "义体铺", startUnit: 58, endUnit: 65 }],
  feedback: "第3段 scene 写错了",
  previousBatchSegments: [
    { startUnit: 58, endUnit: 61, scene: "义体铺", title: "披帆布", summary: "她抓起帆布盖住半张脸。" },
    { startUnit: 62, endUnit: 65, scene: "义体铺", title: "开跑", summary: "声音喊跑，她滚下台子冲出去。" },
  ],
});
check("A8 返工：user 里带上一版本批的分段（这才是它的记忆）",
  segUserRework.includes("本批上一版的分段") && segUserRework.includes("披帆布") && segUserRework.includes("开跑"));
check("A8 返工：明确要求没被点到的段落保持原样",
  segUserRework.includes("没被点到的段落保持原样"));
check("A8 返工：同时仍带验收缺陷清单", segUserRework.includes("第3段 scene 写错了"));
check("A8 首次切分（不传上一版）不会多出这段块",
  !buildSegmentUser({ units: ["a"], duration: 10, sceneRanges: [{ scene: "义体铺", startUnit: 1, endUnit: 1 }] }).includes("本批上一版的分段"));

// —— A8 的 user：把骨架派生的「连续运镜组」当**数据**给它（组内不得切段） ——
// 用户诉求：连续运镜的判定不能在 A8 的提示词里做（会被"骨架地点清单＝权威边界"架空），
// 所以判定结论由骨架给出、user 只负责把结论摆出来，程序侧还有 mergeContinuousSegments 兜底。
const runUser = buildSegmentUser({
  units: ["a"],
  duration: 15,
  sceneOrder: runSkel.chapters.map((c) => c.location),
  sceneHints: [],
  continuousGroups: runGroups.groups,
});
check("A8 user：带出连续运镜组（含组内全部地点与 kind）",
  runUser.includes("连续运镜组")
  && runUser.includes("下环西区巷子 → 下环西区屋顶与厂区 → 中环写字楼区与海湾码头 → 云层与天空城市平台")
  && runUser.includes("纯环境展示"));
check("A8 user：明确写出「组内不得切开、边界只落在组与组之间」",
  runUser.includes("组内不得切段") && runUser.includes("段边界只准落在组与组之间"));
check("A8 user：不传连续运镜组 → user 里不出现这一段（逐字退回改动前）",
  !buildSegmentUser({ units: ["a"], duration: 15, sceneOrder: ["客厅"] }).includes("连续运镜组"));
check("A8 user：只有单拍组时不生成空壳段落（不给模型噪声）",
  !buildSegmentUser({ units: ["a"], duration: 15, sceneOrder: ["客厅"], continuousGroups: [{ locations: ["客厅"], kind: "narrative", beatIndexes: [0] }] }).includes("连续运镜组"));
check("A8 user：定界区间（地名用词权威、不是段边界）与连续运镜组冲突时，写明组内区间可合成一段",
  buildSegmentUser({
    units: ["a"],
    duration: 15,
    sceneRanges: [{ scene: "下环西区巷子", startUnit: 1, endUnit: 4 }, { scene: "云层与天空城市平台", startUnit: 5, endUnit: 8 }],
    continuousGroups: runGroups.groups,
  }).includes("该组覆盖的多个区间必须合成"));

// —— 验收机制的三块地基：只看 blocking / 证据核不实不许改 / 没前进就停 ——
// 背景：验收标准全是全称命题（"必须严格覆盖原文的全部情节"），在几千字交付物上几乎必然为假，
// 旧规则"有任何一条不达标就 accepted=false" → 门永远关上、任务永远跑不完（实测 A1 被停拍）。
const revRaw = {
  accepted: false,
  defects: [
    { item: "整场丢失", severity: "blocking", evidence: "原文：「三个安保围着一个瘦小影子」", owner: "A1 故事分析师", fix: "补回这一场" },
    { item: "梗概可以更精炼", severity: "minor", evidence: "", owner: "A1 故事分析师", fix: "压缩到 60 字" },
  ],
  summary: "一句结论",
};
const hay = "她睁开眼。三个安保围着一个瘦小影子。";
const rev = normalizeReview(revRaw, { haystack: hay });
check("验收分级：有 blocking 才不通过", rev.accepted === false && rev.blocking.length === 1);
check("验收分级：minor 不挡门（只有 blocking 才算不通过）", (() => {
  const r = normalizeReview({ accepted: false, defects: [{ item: "措辞", severity: "minor", owner: "A5 编剧" }] }, { haystack: hay });
  return r.accepted === true && r.blocking.length === 0;
})());
check("验收分级：模型嘴上说 accepted=false 也没用——没有 blocking 就放行", (() => {
  const r = normalizeReview({ accepted: false, defects: [] }, { haystack: hay });
  return r.accepted === true;
})());
check("验收分级：漏定严重度按 blocking 处理并记 severityAssumed", (() => {
  const r = normalizeReview({ defects: [{ item: "x", owner: "A1 故事分析师" }] }, { haystack: hay });
  return r.defects[0].severity === "blocking" && r.defects[0].severityAssumed === true;
})());

// 实测事故：验收员把原文「但诈骗电话不要你的命」引成「但诈骗电话要你的命」，还给出 patch 去改。
check("引用核验：能把「看起来是引用」的片段抽出来", quotedSpans("原文：「不要你的命」，他说").join("|") === "不要你的命");
check("引用核验：引用在材料里找得到 → 通过", verifyDefectEvidence({ evidence: "原文：「三个安保围着一个瘦小影子」" }, hay).ok === true);
check("引用核验：引用材料里根本没有 → 判为编造", verifyDefectEvidence({ evidence: "原文：「但诈骗电话要你的命」" }, hay).fabricate === true);
check("引用核验：没有引用片段（缺失项声明）不算编造", verifyDefectEvidence({ evidence: "缺少第7场整场" }, hay).ok === true);
// 实测：第一版因为标点/空格差异误把 2 条真缺陷降级成"编造"
check("引用核验：只是标点/空格不同，不算编造（别误降真缺陷）",
  verifyDefectEvidence({ evidence: "原文：「三个安保 围着一个瘦小影子。」" }, hay).ok === true &&
    verifyDefectEvidence({ evidence: "原文：「三个安保，围着一个瘦小影子」" }, hay).ok === true);
check("引用核验：差的是实词 → 仍判编造（不放松）",
  verifyDefectEvidence({ evidence: "原文：「三个安保围着两个瘦小影子」" }, hay).fabricate === true);
check("编造证据的缺陷：降级为 minor（不挡门）+ patch 作废（不许它改坏正确内容）", (() => {
  const r = normalizeReview(
    {
      defects: [
        {
          item: "台词写错",
          severity: "blocking",
          evidence: "原文：「但诈骗电话要你的命」",
          owner: "A5 编剧",
          fix: "改成要",
          patch: [{ index: 5, beat: 12, field: "text", value: "但诈骗电话要你的命" }],
        },
      ],
    },
    { haystack: hay },
  );
  const d = r.defects[0];
  return r.accepted === true && d.severity === "minor" && d.patch.length === 0 && Boolean(d.unverified);
})());
check("补丁字段仍被归一化（{index,beat,field,value}），applier 才认得", (() => {
  const r = normalizeReview(
    { defects: [{ item: "地点错", severity: "blocking", evidence: "材料：「三个安保围着一个瘦小影子」", owner: "A1 故事分析师", patch: [{ index: "2", field: "location", value: "桥洞" }] }] },
    { haystack: hay },
  );
  const p = r.defects[0].patch[0];
  return p.index === 2 && p.beat === null && p.field === "location" && p.value === "桥洞";
})());
check("停机准则：阻断数下降＝前进", madeProgress(3, 2) === true);
check("停机准则：阻断数没降＝停滞（不再返工）", madeProgress(3, 3) === false && madeProgress(3, 5) === false);
check("验收记忆：带上严重度（下一轮才知道哪些是阻断）", JSON.parse(reviewTurnText(rev)).defects[0].severity === "blocking");
check("返工反馈：必须写明「先核对再动手」（verify-first，防照着假缺陷乱改）",
  defectsToFeedback([{ item: "x", owner: "A5 编剧" }]).includes("先核对，再动手"));

// 约束解码：默认完全不碰请求体（行为与改动前一致）；开了才挂字段，且三种服务端字段名各自正确
check("约束解码：设置未开时不改请求体（默认零影响）", (() => {
  const body = {};
  return attachStructuredOutputs(body, { type: "object" }, "", "http://x/v1/chat/completions") === false && !body.guided_json && !body.response_format;
})());
check("约束解码：vllm/sglang 走 guided_json（且剥掉外层 name/schema 包装）", (() => {
  const body = {};
  const ok = attachStructuredOutputs(body, { name: "rev", schema: { type: "object" } }, "vllm", "http://x/v1/chat/completions");
  return ok && body.guided_json.type === "object" && body.guided_json.name === undefined;
})());
check("约束解码：vLLM v0.12+ 走 structured_outputs.json", (() => {
  const body = {};
  attachStructuredOutputs(body, { type: "object" }, "structured_outputs", "http://x/v1/chat/completions");
  return body.structured_outputs.json.type === "object";
})());
check("约束解码：openai 走 response_format.json_schema", (() => {
  const body = {};
  attachStructuredOutputs(body, { type: "object" }, "openai", "http://x/v1/chat/completions");
  return body.response_format.type === "json_schema" && body.response_format.json_schema.schema.type === "object";
})());
check("约束解码：schema 为空时不挂字段", attachStructuredOutputs({}, null, "vllm", "http://x") === false);

// 程序已经管住的字段要明确告诉验收员别再报（否则它把 validateScript 挡过的字段又当缺陷提一遍）
check("A1 验收门：声明「已程序校验、不要重复报」的项目", (() => {
  const g = stageGateConfig("skeleton", { story: "x", registries: {} });
  const notes = typeof g.verifiedNotes === "function" ? g.verifiedNotes({}) : g.verifiedNotes;
  return Array.isArray(notes) && notes.length > 0 && notes.join("").includes("location");
})());
check("A5 验收门：声明 timeOfDay 等已程序校验（词表由 validateScript 强制）", (() => {
  const g = stageGateConfig("script", { story: "x", registries: {} });
  const notes = (typeof g.verifiedNotes === "function" ? g.verifiedNotes({}) : g.verifiedNotes || []).join("\n");
  return notes.includes("timeOfDay") && notes.includes(TIME_OF_DAY[0]);
})());

// ══ A13 导演细化的两处易回归逻辑 ══════════════════════════════════════
// 为什么在这里加：①enrichModeOf 的三态判定决定"要不要跑 R1"——判错就会把用户自己写的分镜
// 覆盖掉，或者让 A8 导演剧本模式的段永远拿不到新列（两条都是静默的）；
// ②programmaticCloseout 的边界是"哪些就地修补、哪些只报不改"：用户 2026-09-15 定稿——只有
// 时间码连续性能就地改（唯一解），景别/鸟瞰/升降/焦段/开场朝向一律只报不改。这条边界一漂，
// 程序就开始静默替导演改戏（"从仰卧翻成侧躺"被抹成"从躺翻到躺"就是这么来的），画面语义当场改坏。
// 所以下面每条"只报不改"的断言都用 checkSame（assert.strictEqual）逐字锁原文，
// 不许退化成"跑完不报错"这种抓不住回归的空断言。

// —— 三态判定：完全没细化过走整轮；自己的骨架只补列（绝不跑 R1）；列齐了跳过 ——
// 注意：场景边界四字段（openingSpace/closingSpace/spacesInSegment/prevSceneVisible）是 A13 的必填产物，
// 缺了同样判"补列"（见下面那条断言），所以这里的夹具都带上它们，才能单独验证各自那条规则。
const sceneBoundsFixture = {
  openingSpace: "义体铺",
  closingSpace: "义体铺",
  spacesInSegment: ["义体铺"],
  prevSceneVisible: true,
};
const directorSegment = {
  scene: "义体铺",
  tailFramePrediction: "A机位，她仍躺着",
  ...sceneBoundsFixture,
  shots: [
    { index: 1, camera: "A机", cameraDesc: "中景，固定镜头", startTime: "00:00", endTime: "00:08", action: "她醒来", dialogue: "", performance: "", lens: "", spaceType: "", lighting: "" },
    { index: 2, camera: "B机", cameraDesc: "近景，推近", startTime: "00:08", endTime: "00:15", action: "她坐起", dialogue: "", performance: "", lens: "", spaceType: "", lighting: "" },
  ],
};
check("三态：A8 导演剧本模式（自带 shots+尾帧、缺新列）只补列、不跑 R1", enrichModeOf(directorSegment) === ENRICH_REFINE);
check("三态：缺场景边界四字段 → 补列（不能走整轮，整轮会重算镜头覆盖已有分镜）", (() => {
  const withoutBounds = { scene: "义体铺", tailFramePrediction: "A机位，她仍躺着", shots: directorSegment.shots };
  return enrichModeOf(withoutBounds) === ENRICH_REFINE
    && enrichModeOf({ ...withoutBounds, openingSpace: "义体铺", closingSpace: "义体铺", spacesInSegment: ["义体铺"] }) === ENRICH_REFINE
    && enrichModeOf({ ...directorSegment, spacesInSegment: [] }) === ENRICH_REFINE;
})());
check("三态：完全没细化过（没有 shots）走整轮 R1", enrichModeOf({ scene: "义体铺", shots: [] }) === ENRICH_FULL
  && enrichModeOf({ scene: "义体铺", shots: [{ index: 1, cameraDesc: "", action: "", performance: "", dialogue: "" }] }) === ENRICH_FULL);
check("三态：列齐了跳过（幂等，不白烧算力）", enrichModeOf({
  ...directorSegment,
  shots: directorSegment.shots.map((shot) => ({ ...shot, lens: "50mm 标准", performance: "下眼睑绷紧", lighting: "吊灯从头顶打下来", spaceType: "S2" })),
}) === ENRICH_SKIP);
check("三态：没有场景卡尺度时，spaceType 不算「缺」（否则每次调用都白跑一遍 R2）", enrichModeOf({
  ...directorSegment,
  shots: directorSegment.shots.map((shot) => ({ ...shot, lens: "50mm 标准", performance: "下眼睑绷紧", lighting: "吊灯从头顶打下来" })),
}) === ENRICH_SKIP);
check("三态：给了场景卡，spaceType 空着就要补（空间类型由 R2b 判一次）", enrichModeOf({
  ...directorSegment,
  shots: directorSegment.shots.map((shot) => ({ ...shot, lens: "50mm 标准", performance: "下眼睑绷紧", lighting: "吊灯从头顶打下来" })),
}, { sceneSpaces: [{ name: "义体铺", space: "面积 40 ㎡，层高 3 米" }] }) === ENRICH_REFINE);
check("三态：重刷标记（needsReenrich）仍然走整轮", enrichModeOf({ ...directorSegment, needsReenrich: true }) === ENRICH_FULL);
check("三态：自由运镜段没有 shots，也不按「缺列」要求它补", enrichModeOf({
  scene: "义体铺",
  tailFramePrediction: "状态延续：与开头一致",
  globalNotes: "自由运镜模式",
  ...sceneBoundsFixture,
}) === ENRICH_SKIP);

// —— A13/A8 参考图 id 闸门（实测任务 13b10f2c 第 21 段「数安保看北口次数」） ——
// 那一段的 imageIds 有 31 个：22 个对应得上库里的图，其中 8 个是同一组参考图被重复列了一到两遍
// （尾部 […位置图, 角色图A, 角色图B, 位置图, 角色图A, 角色图B]），另有 fe03345f… 库里根本没有
// （模型照抄真图 fe26b5ff… 改出来的）。闸门口的断言就照这个形状写。
const gateImages = [
  { id: "char-1", label: "宗馨薇" },
  { id: "pos-1", label: "位置关系·回忆·出租屋" },
  { id: "char-2", label: "拾荒老人" },
  { id: "bridge-1", label: "过渡·桥洞墙后→桥洞" },
  { id: "scene-1", label: "黑市拆解铺" },
];
const gateClean = ["char-1", "pos-1", "char-2", "bridge-1", "scene-1"];
check("参考图 id 闸门：同一组参考图被整块再列一遍 → 保序去重成一份（31 个 → 23 个那种形态）",
  normalizeImageIds(
    [...gateClean, "pos-1", "char-2", "bridge-1", "pos-1", "char-2", "bridge-1"],
    gateImages,
  ).join(",") === gateClean.join(","));
check("参考图 id 闸门：整个数组被拼两遍（首尾各一份完整清单）→ 只留一份",
  normalizeImageIds([...gateClean, ...gateClean], gateImages).join(",") === gateClean.join(","));
check("参考图 id 闸门：模型编造的 id（照抄真图改字母 / 段位缺一半 / 纯编）一律丢弃，真 id 照留",
  normalizeImageIds(
    ["char-1", "fe03345f-0971-4ae1-8af6-c9a269a5820c", "79cc41a5-95a3", "85c1b2e0-4f7a-4d39-b6ac-e5c1b2e0", "scene-1"],
    gateImages,
  ).join(",") === "char-1,scene-1");
check("参考图 id 闸门：本来就是干净的清单，张数与顺序一字不改（去重不许重排）",
  normalizeImageIds(["scene-1", "char-2", "pos-1"], gateImages).join(",") === "scene-1,char-2,pos-1"
  && normalizeImageIds(gateClean, gateImages).length === gateClean.length);
check("参考图 id 闸门：幂等——归一后的结果再归一还是同一份（A13 会因打回/续跑多轮重入）",
  normalizeImageIds(normalizeImageIds([...gateClean, ...gateClean, "char-2"], gateImages), gateImages)
    .join(",") === normalizeImageIds([...gateClean, ...gateClean, "char-2"], gateImages).join(","));
check("参考图 id 闸门：没有可核对的图片清单时只去重、不猜哪些是编的",
  normalizeImageIds(["a", "a", "b"]).join(",") === "a,b");
check("参考图 id 闸门：空值/非数组不崩、空白项被丢掉",
  normalizeImageIds(null, gateImages).length === 0
  && normalizeImageIds(["char-1", "", "  ", null], gateImages).join(",") === "char-1");

// —— 参考图清单：从「模型挑」改成「程序推导」（实测任务 13b10f2c，用户原话「越是后面的图引用的越不对」）——
// 那一版是让 A8/A13 R1 的模型从「可用参考图清单」里自己挑 id 回传，结果段 1—7 全干净、假 id 全部出现在
// 第 8 段之后且越往后越密（第 21 段张数涨到 31，其中 8 个重复、2 个是照真 UUID 改出来的假 id）。
// 现在清单由程序按「场景 → 角色（出场顺序）→ 道具 → 过渡图」推导（首帧不在此列，见编号①）。
// 道具名用真道具：价目牌/废铁架已被用户认定为**场景固定陈设**（不出单品图，见 smoke_missing_assets 的陈设断言）。
const refImages = [
  { id: "scene-1", kind: "scene", label: "黑市拆解铺" },
  { id: "scene-2", kind: "scene", label: "雾港窄巷" },
  { id: "char-1", kind: "character", label: "宗馨薇" },
  { id: "char-2", kind: "character", label: "磨刀人甲" },
  { id: "char-3", kind: "character", label: "神秘声音" },
  { id: "prop-1", kind: "prop", label: "液压剪" },
  { id: "prop-2", kind: "prop", label: "老信" },
  { id: "pos-1", kind: "position", label: "位置关系·黑市拆解铺" },
  { id: "bridge-1", kind: "transition", label: "过渡·雾港窄巷→黑市拆解铺" },
];
const refRegistries = {
  sceneRegistry: {
    scenes: [
      { name: "黑市拆解铺（第3段起）", baseImageId: "scene-1" },
      { name: "雾港窄巷", baseImageId: "scene-2" },
    ],
  },
  characterRegistry: {
    characters: [
      { name: "宗馨薇", referenceImageIds: ["char-1"] },
      { name: "磨刀人甲", referenceImageIds: ["char-2"] },
      // 无实体角色（只闻其声）：有图也不挂（它没有形象）
      { name: "神秘声音", voiceOnly: true, referenceImageIds: ["char-3"] },
    ],
  },
  propRegistry: {
    props: [
      { name: "液压剪", anchor: "recurring", referenceImageIds: ["prop-1"] },
      // oneOff：只出现在 1 段，没有单品图 → 库里就算有同名图也不许进清单
      { name: "老信", anchor: "oneOff", referenceImageIds: ["prop-2"] },
    ],
  },
};
const refSegment = {
  scene: "黑市拆解铺（第3段起）",
  characters: ["宗馨薇", "神秘声音"],
  storyText: "宗馨薇握紧液压剪，桌上的老信还没拆。",
  summary: "",
  tailFramePrediction: "",
  shots: [],
  dialogueLines: [],
  // 段上原有的那一版：真 id、假 id、整块重复混在一起；pos-1 是**已经由 P4 生成、挂进段清单**的位置图
  // （＝0.00 秒首帧，用户 2026-09-15 定稿「生成之后要添加上」）：本函数不新造它，但也**不许把它抹掉**
  //（生成出来后它就是这一段的既有事实，见编号①断言）
  imageIds: [
    "char-1",
    "fe03345f-0971-4ae1-8af6-c9a269a5820c",
    "char-1",
    "pos-1",
    "bridge-1",
    "bridge-1",
  ],
};
const refOptions = {
  segment: refSegment,
  segments: [refSegment],
  registries: refRegistries,
  props: [],
  images: refImages,
};
const refDerived = resolveSegmentImageRefs(refOptions);
// 四类来源各就各位，顺序＝场景 → 角色 → 道具 → 过渡图；末尾多出来的 pos-1 是**已经挂上的位置图**
//（P4 生成后挂进段清单的 0.00 秒首帧，用户 2026-09-15 定稿「生成之后要添加上」，见编号①断言）
const refClean = "scene-1,char-1,prop-1,pos-1,bridge-1";
check("参考图推导：场景/角色/道具/过渡图各自推导出来，顺序＝场景→角色→道具→过渡图，已挂上的位置图被保住",
  refDerived.imageIds.join(",") === refClean);
check("参考图推导·场景图：场景名带显示装饰（（第3段起））按 sceneNameKey 归一后仍认到场景基准图；没登记的场景不硬凑",
  refDerived.imageUsage["scene-1"] === "场景参考：黑市拆解铺（第3段起）"
  && resolveSegmentImageRefs({ ...refOptions, segment: { ...refSegment, scene: "没登记的荒滩" } })
    .imageIds[0] !== "scene-1");
check("参考图推导·角色图：按本段出场顺序排（谁先出场谁在前），无实体角色不挂图",
  resolveSegmentImageRefs({
    ...refOptions,
    segment: { ...refSegment, characters: ["磨刀人甲", "宗馨薇", "神秘声音"] },
  }).imageIds.join(",").startsWith("scene-1,char-2,char-1,")
  && !refDerived.imageIds.includes("char-3"));
check("参考图推导·道具图：recurring 道具进清单，oneOff 道具（库里同名图存在）不得进清单",
  refDerived.imageIds.includes("prop-1")
  && !refDerived.imageIds.includes("prop-2")
  && refDerived.imageUsage["prop-1"] === "道具参考：液压剪");
check("参考图推导·过渡图：只沿用链上已挂的 id（本函数不新造），重复项只占一个编号",
  refDerived.imageIds.includes("bridge-1")
  && refDerived.imageIds.filter((id) => id === "bridge-1").length === 1
  && !resolveSegmentImageRefs({ ...refOptions, segment: { ...refSegment, imageIds: [] } })
    .imageIds.includes("bridge-1"));
check("参考图推导：段上原本那一版（模型写的假 id + 整块重复）整份作废，不覆盖程序清单",
  !refDerived.imageIds.includes("fe03345f-0971-4ae1-8af6-c9a269a5820c")
  && refDerived.imageIds.filter((id) => id === "char-1").length === 1
  && refDerived.imageIds.join(",") === refClean);
check("参考图推导：注册表里指向已删图片的 id（库里不存在）不进清单——禁止 <Picture N> 与图片对不上",
  resolveSegmentImageRefs({
    ...refOptions,
    registries: {
      ...refRegistries,
      characterRegistry: {
        characters: [
          { name: "宗馨薇", referenceImageIds: ["char-1", "85c1b2e0-4f7a-4d39-b6ac-e5c1b2e0"] },
        ],
      },
    },
  }).imageIds.join(",") === refClean);
check("参考图推导：顺序稳定——同一输入推导两次逐字一致，且对推导结果再推导一次结果不变（重跑幂等）",
  JSON.stringify(resolveSegmentImageRefs(refOptions)) === JSON.stringify(refDerived)
  && JSON.stringify(
    resolveSegmentImageRefs({
      ...refOptions,
      segment: { ...refSegment, imageIds: refDerived.imageIds, imageUsage: refDerived.imageUsage },
    }),
  ) === JSON.stringify(refDerived));
check("参考图推导：用途字典与清单严格一一对应（无多余键、无缺失键）",
  Object.keys(refDerived.imageUsage).join(",") === refDerived.imageIds.join(","));
const refMerged = resolveSegmentImageRefs({
  ...refOptions,
  modelUsage: {
    "char-1": "宗馨薇的身份与服装参考",
    "fe03345f-0971-4ae1-8af6-c9a269a5820c": "编造 id 的用途",
    "prop-1": "",
  },
});
check("参考图推导：模型给的用途按 id 匹配保留，匹配不上的丢弃、留空的用程序默认",
  refMerged.imageUsage["char-1"] === "宗馨薇的身份与服装参考"
  && refMerged.imageUsage["prop-1"] === "道具参考：液压剪"
  && !("fe03345f-0971-4ae1-8af6-c9a269a5820c" in refMerged.imageUsage)
  && Object.keys(refMerged.imageUsage).join(",") === refMerged.imageIds.join(","));

// —— 段内多地点：一个地点一张场景图，卡图不许"张冠李戴"抢别的场景的正主图（实测 098afd6f）——
// 现场（用户报障）：15 秒纯环境段跨 4 个地点（巷子 → 下环西区全景 → 中环与海湾 → 天空城），
// 段上清单只有 3 张——起幅地点「下环西区巷子」的卡被认成了另一张卡「下环西区」的屋顶全貌图，
// 两个地点共用同一张，于是第二个地点在按 id 去重时被**静默**吞掉（画面里没有它的环境参考）。
// 口径：卡图的图名若正好等于另一张场景卡的名字，说明它是那个地点的正主图，本地点不抢，
// 改按名字从图库里另找自己的那张（图名「巷子」的那张当时就在图库里没人用）。
const multiPlaceImages = [
  { id: "img-district", kind: "scene", label: "下环西区" },
  { id: "img-alley", kind: "scene", label: "巷子" },
  { id: "img-mid", kind: "scene", label: "中环" },
];
const multiPlaceRegistries = {
  sceneRegistry: {
    scenes: [
      { name: "下环西区巷子", baseImageId: "img-district" }, // 卡被张冠李戴：拿了「下环西区」的正主图
      { name: "下环西区", baseImageId: "img-district" },
      { name: "中环", baseImageId: "img-mid" },
    ],
  },
};
const multiPlaceArgs = {
  segment: {
    scene: "下环西区巷子",
    characters: [],
    spacesInSegment: ["下环西区巷子", "下环西区全景（屋顶/旧厂区）上空", "中环与海湾之间空中视角", "云层过渡"],
    storyText: "镜头从巷子拉起看到西区全貌，再升到中环。",
    shots: [],
  },
  segments: [],
  registries: multiPlaceRegistries,
  props: [],
  images: multiPlaceImages,
};
const multiPlace = resolveSegmentImageRefs(multiPlaceArgs);
check("段内多地点：每个地点各挂一张自己的场景图（起幅地点排第一），张冠李戴的卡图不抢别人的正主图",
  multiPlace.imageIds.join(",") === "img-alley,img-district,img-mid"
  && multiPlace.imageUsage["img-alley"] === "场景参考：下环西区巷子"
  && multiPlace.imageUsage["img-district"] === "场景参考：下环西区全景（屋顶/旧厂区）上空");
check("段内多地点：场景参考的用途由程序写定，不吃段上旧用途（同一张图的旧标注正是「改前」的错误对应）",
  resolveSegmentImageRefs({ ...multiPlaceArgs, modelUsage: { "img-district": "场景参考：下环西区巷子" } })
    .imageUsage["img-district"] === "场景参考：下环西区全景（屋顶/旧厂区）上空");
check("段内多地点：非地点名（「云层过渡」）认不到场景卡就不挂图、不白占一个场景图名额",
  multiPlace.imageIds.length === 3
  && !Object.values(multiPlace.imageUsage).some((text) => String(text).includes("云层过渡")));
check("段内多地点：实在找不到第二张图时沿用卡图，并把「两处地点共用一张定场图」记进 notices（不许静默）",
  (() => {
    const refs = resolveSegmentImageRefs({
      ...multiPlaceArgs,
      images: [multiPlaceImages[0], multiPlaceImages[2]],
    });
    return refs.imageIds.join(",") === "img-district,img-mid"
      && (refs.notices || []).length === 1
      && /共用同一张场景图/.test(refs.notices[0])
      && /下环西区巷子/.test(refs.notices[0])
      && /下环西区全景/.test(refs.notices[0]);
  })());

// —— 编号①：<Picture 1> 固定是 0.00 秒首帧（用户 2026-09-15 定稿）——
// 用户原话：「首帧的位置可以是序号的最后一个，或者首帧就固定为第一张也行，然后环境图、角色，依次往下」。
// 取第一张，理由写进了 assets.js：首帧就是 continuityHeader/positionHeader 文案里"0.00 秒参考"的同一个东西。
// 关键在**谁把它排进去**：首帧是"到最后生成视频那一刻才存在"的东西（接续段＝上一段尾帧、
// 不接续段＝P4 合成的首帧位置图），所以推导清单**不新造**它；但 P4 生成出来并挂进段清单之后
//（用户 2026-09-15 定稿「首段的位置图生成之后要"添加上"」），重算清单不许把它抹掉，
// 渲染期仍由 startFrameRefFirst 收口到第 1 位。
check("编号①：P4 生成后挂上的位置图（0.00 秒首帧）在基础清单里被保住且用途可查，渲染期仍被排到第 1 位",
  refDerived.imageIds.includes("pos-1")
  && /本段开场位置关系参考/.test(refDerived.imageUsage["pos-1"] || "")
  && startFrameRefFirst(
    [{ id: "scene-1" }, { id: "char-1" }, { id: "prop-1" }, { id: "pos-1" }],
    "pos-1",
  ).map((ref) => ref.id).join(",") === "pos-1,scene-1,char-1,prop-1"
  && startFrameRefFirst([{ id: "scene-1" }, { id: "pos-1" }], "pos-1")
    .map((ref) => ref.id).join(",") === "pos-1,scene-1"
  && startFrameRefFirst([{ id: "scene-1" }, { id: "pos-1" }], "")
    .map((ref) => ref.id).join(",") === "scene-1,pos-1");
// 编号⑥：渲染期第一道闸门是 normalizeImageIds（保序去重 + 丢掉库里不存在的 id）。它只认 id、不认 kind，
// 所以**必须能容纳刚挂上的位置图**——库里有这张图就不能当成"不存在"删掉，也不能重排（顺序即 <Picture N>）。
check("编号⑥：保序去重闸门不误删刚挂上的位置图（库里存在 → 原样留下、顺序不变），首帧排序照旧",
  (() => {
    const kept = normalizeImageIds(refDerived.imageIds, refImages);
    return kept.join(",") === refDerived.imageIds.join(",")
      && startFrameRefFirst(kept.map((id) => ({ id })), "pos-1")[0].id === "pos-1"
      && normalizeImageIds(["pos-1", "85c1b2e0-4f7a-4d39-b6ac-e5c1b2e0"], refImages).join(",") === "pos-1";
  })());

// —— 边界⑤：纯风景展示段不硬凑角色 ——
// 用户口径：本段没有角色时只挂场景图（+首帧/过渡图），不许把注册表里的角色按"这片子总有他"硬塞进来。
check("边界⑤：纯风景展示段（本段没有角色）只挂场景图＋过渡图，一张角色图都不挂",
  resolveSegmentImageRefs({
    ...refOptions,
    segment: {
      ...refSegment,
      characters: [],
      storyText: "雨打空巷，卷帘门半开，水洼映着招牌的霓虹。",
      imageIds: ["bridge-1"],
    },
  }).imageIds.join(",") === "scene-1,bridge-1");

// —— 边界⑦：上一段的人在场、本段没提 → 不挂他的角色图（出场判据以本段为准，在场由首帧/位置图承载）——
// 磨刀人甲在注册表里有参考图、也在**别的段**出场，但本段的 characters 与正文都没提他。
check("边界⑦：上一段出场、本段没提的角色不挂角色图（判据只认本段，不回头翻别的段）",
  !resolveSegmentImageRefs({
    ...refOptions,
    segments: [
      { ...refSegment, title: "上一段", characters: ["宗馨薇", "磨刀人甲"], storyText: "宗馨薇把液压剪递给磨刀人甲。" },
      refSegment,
    ],
  }).imageIds.includes("char-2"));

// —— 边界⑥：多角色超额按「有台词 ＞ 画面主体 ＞ 其他」裁剪 + 记警告（预算数字不变，只排序）——
// 裁剪发生在渲染期组装 refs 时（那才是真名额：job.options.maxRefImages，减去首帧/场景/道具占位）；
// 被挤掉的角色要能报出来（assembleSceneRefs 用它写 warning），并且"没图的角色"既不占名额也不算被挤掉。
const crowdedSegment = {
  ...refSegment,
  characters: ["路过的", "宗馨薇", "磨刀人甲"],
  storyText: "宗馨薇握紧液压剪，身后的磨刀人甲停下手。",
  dialogueDetails: [{ speaker: "宗馨薇", text: "别动。", mode: "speech" }],
  dialogueLines: ["别动。"],
};
const refCrowded1 = chooseCharacterRefs({ names: crowdedSegment.characters, segment: crowdedSegment, slots: 1 });
const refCrowded2 = chooseCharacterRefs({ names: crowdedSegment.characters, segment: crowdedSegment, slots: 2 });
const refCrowdedNoImage = chooseCharacterRefs({
  names: crowdedSegment.characters,
  segment: crowdedSegment,
  slots: 1,
  hasImage: (name) => name !== "磨刀人甲",
});
check("边界⑥：名额不足时按「有台词 ＞ 画面主体 ＞ 其他」裁剪——有台词的主角先活下来，被挤掉的能列出来",
  refCrowded1.kept.join(",") === "宗馨薇"
  && refCrowded1.dropped.join(",") === "路过的,磨刀人甲");
check("边界⑥：留下来的顺序仍是本段出场顺序（编号规律不因优先级而变）；画面主体优先于只在名单里的人",
  refCrowded2.kept.join(",") === "宗馨薇,磨刀人甲"
  && refCrowded2.dropped.join(",") === "路过的");
check("边界⑥：没有参考图的角色既不占名额、也不进「被挤掉」名单（否则警告会指向错的人）",
  refCrowdedNoImage.kept.join(",") === "宗馨薇"
  && refCrowdedNoImage.dropped.join(",") === "路过的");

// —— A13 阶段就预警多角色超额（用户定稿 2026-09-15）——
// 现状：超额裁剪只在渲染期组装 refs 时做（真名额＝job.options.maxRefImages 减掉首帧/位置图/场景/道具），
// 细化阶段一句话都不报，用户要等到渲染期才发现"这段要挂的角色图超了名额"，那时再改分段/角色表代价很高。
// 现在把真实预算透传进 A13，在推导出清单那一刻就按同一套优先级预警——但**只报不裁**：
// 真裁剪必须只在渲染期做一次，两处各裁一次会让段上清单与渲染期编号对不上（<Picture N> 直接错位）。
const overflowSegment = {
  scene: "黑市拆解铺（第3段起）",
  characters: ["宗馨薇", "磨刀人甲"],
  storyText: "宗馨薇握紧液压剪，身后的磨刀人甲停下手。",
  summary: "",
  tailFramePrediction: "",
  shots: [],
  dialogueLines: ["别动。"],
  dialogueDetails: [{ speaker: "宗馨薇", text: "别动。", mode: "speech" }],
  imageIds: [],
};
const overflowRefs = resolveSegmentImageRefs({
  segment: overflowSegment,
  segments: [overflowSegment],
  registries: refRegistries,
  props: [],
  images: refImages,
});
check("边界⑧：A13 预警——本段要挂的参考图超预算时记一条警告，写明挤掉谁、按什么优先级、为什么只报不裁",
  overflowRefs.imageIds.join(",") === "scene-1,char-1,char-2,prop-1"
  && (() => {
    const notice = characterRefOverflowNotice({
      segment: overflowSegment,
      registries: refRegistries,
      imageIds: overflowRefs.imageIds,
      budget: 3,
    });
    return notice.includes("参考图超额预警")
      && notice.includes("4 张 > 预算 3 张")
      && notice.includes("有台词 ＞ 画面主体 ＞ 其他")
      && notice.includes("会挤掉这几位角色的参考图：磨刀人甲")
      && !notice.includes("宗馨薇")
      && notice.includes("渲染期");
  })());
check("边界⑧：预算再紧一档就挤掉更多人（说话的人最后才被挤），有台词的人排在名单之外的前提是没人比他更重要",
  (() => {
    const notice = characterRefOverflowNotice({
      segment: overflowSegment,
      registries: refRegistries,
      imageIds: overflowRefs.imageIds,
      budget: 2,
    });
    return notice.includes("会挤掉这几位角色的参考图：宗馨薇、磨刀人甲");
  })());
check("边界⑧：没超额就不报警告（不给任务日志添噪声）",
  characterRefOverflowNotice({
    segment: overflowSegment,
    registries: refRegistries,
    imageIds: overflowRefs.imageIds,
    budget: 9,
  }) === ""
  && characterRefOverflowNotice({
    segment: { ...overflowSegment, characters: [], storyText: "雨打空巷。", dialogueDetails: [] },
    registries: refRegistries,
    imageIds: overflowRefs.imageIds,
    budget: 2,
  }) === "");
check("边界⑧：A13 只预警不裁剪——预警算完之后清单张数与内容一字不变，且 A13 里没有对推导清单的再裁剪",
  (() => {
    const before = JSON.stringify(overflowRefs.imageIds);
    characterRefOverflowNotice({
      segment: overflowSegment,
      registries: refRegistries,
      imageIds: overflowRefs.imageIds,
      budget: 1,
    });
    const enrichSrc = readFileSync(new URL("../lib/job/enrichSegments.js", import.meta.url), "utf8");
    const prepSrc = readFileSync(new URL("../lib/job/orchestrationPrep.js", import.meta.url), "utf8");
    return JSON.stringify(overflowRefs.imageIds) === before
      && overflowRefs.imageIds.length === 4
      && !/imageRefs\.imageIds\s*\.(slice|filter|splice)/.test(enrichSrc)
      // 接线要在位：A13 真的调了预警函数，并且预算来自任务选项（否则这条预警等于没接）
      && /characterRefOverflowNotice\(\{/.test(enrichSrc)
      && /maxRefImages/.test(enrichSrc)
      && /maxRefImages: job\.options\?\.maxRefImages/.test(prepSrc);
  })());

// —— 状态变体④：合并后的道具只引用那一条图，文字里写清本段处于哪个状态 ——
// 用户实测：「围巾应该是从一个状态变成另外一个断围巾的状态，但是这两张图压根就看不出来任何关系」。
// 合并成一条后只有一张基准图，本段演的是哪个状态必须写进用途文字，否则视频模型只能照基准图自由发挥。
check("状态变体④：本段提到「断围巾」时只引用合并后的那一条图，用途里写明本段状态",
  (() => {
    const derived = resolveSegmentImageRefs({
      ...refOptions,
      registries: {
        ...refRegistries,
        propRegistry: {
          props: [{
            name: "围巾",
            anchor: "recurring",
            referenceImageIds: ["prop-1"],
            states: [{ name: "断围巾", desc: "被扯断成两截，断口毛边" }],
          }],
        },
      },
      segment: { ...refSegment, characters: [], imageIds: [], storyText: "她捡起断围巾，拍了拍上面的土。" },
    });
    return derived.imageIds.join(",") === "scene-1,prop-1"
      && derived.imageUsage["prop-1"] === "道具参考：围巾（本段状态：断围巾）"
      && derived.imageIds.filter((id) => id === "prop-1").length === 1;
  })());

// —— A13 跑完必须**每一段**都有清单（用户 2026-09-16 报障）——
// A13 的 enrichModeOf 只对判 full 的段重推清单，判 skip 的段（A8「导演剧本模式」自带 shots 骨架的那批）
// 会一直带着 A8 清空的空清单走到渲染：实测本片 23 段里 22 段是空的，客户端上就是
// "第 4 段参考图一张都没有""第 9 段之后每段只有一张转场图、连本段场景图都没有"。
// 收口放在 A13 之后（orchestrationPrep 里接线），所以这里同时锁"行为"与"接线"。
check("清单全段落定：判 skip 的段（A8 清空的空清单）跑完 A13 收口后有清单；已正确的段一字不动",
  (() => {
    const stale = { ...refSegment, imageIds: [], imageUsage: {} };
    const settled = { ...refSegment, imageIds: ["scene-1", "char-1", "prop-1"], imageUsage: {} };
    const changed = refreshSegmentImageRefs({ ...refOptions, segments: [stale, settled] });
    const prepSrc = readFileSync(new URL("../lib/job/orchestrationPrep.js", import.meta.url), "utf8");
    return changed.join(",") === "1"
      && stale.imageIds.join(",") === "scene-1,char-1,prop-1"
      && settled.imageIds.join(",") === "scene-1,char-1,prop-1"
      && /refreshSegmentImageRefs\(\{/.test(prepSrc);
  })());

// —— A8 不挂参考图（用户原话：「A8 他的任务是分段，不是他妈的带图，他只需要做好他自己的事情就可以了，
// 其他部分后面的补全」）——A8 跑在注册表与位置图/首帧之前，此刻推导出来的清单必然残缺且会过期。
// 为什么读源码：A8 是 LLM 阶段方法，跑起来要模型与任务上下文；但"顺手把推导加回来"这件事只会以
// 真实任务里的脏数据形式暴露。这里直接锁住"它既不推导、也不写图"两条。
check("A8 只分段不带图：segmentationMethods 不再推导参考图，段上 imageIds/imageUsage 一律留空",
  (() => {
    const src = readFileSync(new URL("../lib/job/segmentationMethods.js", import.meta.url), "utf8");
    return !/import\s+[^\n]*resolveSegmentImageRefs/.test(src)
      && /built\.imageIds = \[\];/.test(src)
      && /built\.imageUsage = \{\};/.test(src);
  })());

// —— R3 收口 1：时间码连续性（本轮唯一允许就地修补的项——这种修正有唯一解，不存在创作判断） ——
const gapShots = [
  { index: 1, camera: "A机", cameraDesc: "全景，固定镜头", startTime: "00:02", endTime: "00:05", action: "她起身", dialogue: "", performance: "", lens: "35mm 标准", spaceType: "O1" },
  { index: 2, camera: "B机", cameraDesc: "中景，推近", startTime: "00:07", endTime: "00:09", action: "她开口", dialogue: "", performance: "", lens: "50mm 标准", spaceType: "O1" },
  { index: 3, camera: "C机", cameraDesc: "近景，摇镜", startTime: "00:09", endTime: "00:13", action: "她转身", dialogue: "", performance: "", lens: "85mm 中长焦", spaceType: "O1" },
];
// 先存一份"除时间码以外的全部字段"：就地修补只许动 startTime/endTime，动到别的字段就是越权。
const gapNoTime = gapShots.map(({ startTime, endTime, ...rest }) => JSON.stringify(rest)).join("|");
const gapMarks = programmaticCloseout({ shots: gapShots, duration: 15, spaceType: "O1" });
check("R3 时间码：首镜不是 00:00 → 就地改成 00:00", gapShots[0].startTime === "00:00");
check("R3 时间码：镜间断档被补上（第二镜起点接第一镜终点、第三镜接第二镜）",
  gapShots[1].startTime === gapShots[0].endTime && gapShots[2].startTime === gapShots[1].endTime);
check("R3 时间码：末镜终点被拉回段时长上", gapShots[2].endTime === "00:15");
check("R3 时间码：三处修补都要能进日志", gapMarks.filter((mark) => mark.includes("已修补")).length === 3);
checkSame("R3 时间码：修补只动时间码，镜头其余字段逐字不变",
  gapShots.map(({ startTime, endTime, ...rest }) => JSON.stringify(rest)).join("|"), gapNoTime);
const tightShots = [
  { index: 1, cameraDesc: "全景，固定镜头", startTime: "00:00", endTime: "00:07", action: "她起身", dialogue: "", performance: "", lens: "35mm 标准", spaceType: "O1" },
  { index: 2, cameraDesc: "中景，推近", startTime: "00:07", endTime: "00:15", action: "她开口", dialogue: "", performance: "", lens: "50mm 标准", spaceType: "O1" },
];
const tightSnapshot = JSON.stringify(tightShots);
const tightMarks = programmaticCloseout({ shots: tightShots, duration: 15, spaceType: "O1" });
checkSame("R3 时间码：本来就连续的一律不动（整个镜头数组一字不改）", JSON.stringify(tightShots), tightSnapshot);
check("R3 时间码：本来就连续的不报（不给日志添噪声）",
  !tightMarks.some((mark) => mark.includes("起点") || mark.includes("终点")));

// —— R3 收口 2：台词超 46 字只标记，绝不删改台词（删台词＝改剧情） ——
const longLine = "这是一句特别特别长的台词".repeat(4);
const capShots = [
  { index: 1, cameraDesc: "中景，固定镜头", startTime: "00:00", endTime: "00:10", action: "她说话", dialogue: longLine, performance: "", lens: "50mm 标准", spaceType: "O1" },
];
const capMarks = programmaticCloseout({ shots: capShots, duration: 10, spaceType: "O1" });
check("R3 台词上限：超过 46 字必须报出来（需要重新分段或删减）", capMarks.some((mark) => mark.includes("46 字硬上限")));
check("R3 台词上限：建议要具体到哪一镜超了多少字、怎么改",
  capMarks.some((mark) => mark.includes("第 1 镜") && mark.includes("字") && mark.includes("建议") && mark.includes("重新分段")));
checkSame("R3 台词上限：只标记、一个字都不许改", capShots[0].dialogue, longLine);

// —— R3 收口 3：同段重复机位/景别/运动方式只标记，不改写 ——
// 判据是动机不是多样性（用户 2026-09-15 意见一）：有动机的重复是允许的，所以程序只说"这几处重复了、
// 请核对有没有动机"，不能再写成"违反不得重复"这种硬禁令。
const dupShots = [
  { index: 1, camera: "A机", cameraDesc: "中景，固定镜头", startTime: "00:00", endTime: "00:05", action: "她说话", dialogue: "", performance: "", lens: "50mm 标准", spaceType: "O1" },
  { index: 2, camera: "A机", cameraDesc: "中景，固定镜头", startTime: "00:05", endTime: "00:10", action: "他说话", dialogue: "", performance: "", lens: "50mm 标准", spaceType: "O1" },
];
const dupSnapshot = JSON.stringify(dupShots);
const dupMarks = programmaticCloseout({ shots: dupShots, duration: 10, spaceType: "O1" });
check("R3 重复：同段重复的机位/景别/运动方式都被报出来、且指到具体镜号",
  dupMarks.some((mark) => mark.includes("重复") && mark.includes("机位") && mark.includes("景别")
    && mark.includes("运动方式") && mark.includes("第 1 镜") && mark.includes("第 2 镜")));
check("R3 重复：按「动机」判，不再写成硬禁令（有动机时重复是允许的）",
  dupMarks.some((mark) => mark.includes("动机") && mark.includes("允许")) && !dupMarks.some((mark) => mark.includes("违反")));
check("R3 重复：给出能照着改的建议（有动机就保留、无动机就并镜或少切一次）",
  dupMarks.some((mark) => mark.includes("建议") && mark.includes("并镜")));
checkSame("R3 重复：只标记，整个镜头数组一字不改", JSON.stringify(dupShots), dupSnapshot);
// 实测事故：「固定镜头」被两个模式同时命中 → 误报"一个镜头写了两种运镜"。
check("R3 运镜：写「固定镜头」只算一种运镜，不得双重命中误报自相矛盾",
  !dupMarks.some((mark) => mark.includes("只允许一种运镜")));

// —— R3 收口 4：§9 物理红线一律"只报不改" ——
// 用户 2026-09-15 意见二："硬改可能会出现更糟糕的情况"。规则本身在 R1 的 spec 里（该由模型按规则
// 写），程序越权改写只会把画面语义改坏，所以这里逐条锁"原文一字不改 + 标记里带得出具体建议"。
const s1Shots = [
  { index: 1, cameraDesc: "大远景，固定镜头", startTime: "00:00", endTime: "00:05", action: "她站在窗边", dialogue: "", performance: "", lens: "35mm 标准", spaceType: "S1" },
  { index: 2, cameraDesc: "中景，推近", startTime: "00:05", endTime: "00:10", action: "她坐下", dialogue: "", performance: "", lens: "50mm 标准", spaceType: "S1" },
];
const s1Snapshot = JSON.stringify(s1Shots);
const s1Marks = programmaticCloseout({ shots: s1Shots, duration: 10, spaceType: "S1", sceneSpaceText: "面积 18 ㎡，层高 2.6 米，单房间无挑高" });
checkSame("R3 红线①：S1 里的大远景只报不改（原文里的「大远景」一个字都不动）", JSON.stringify(s1Shots), s1Snapshot);
check("R3 红线①：标记要指明第几镜、原文写的什么、建议改成什么",
  s1Marks.some((mark) => mark.includes("第 1 镜") && mark.includes("大远景")
    && mark.includes("S1 室内封闭小空间") && mark.includes("建议改成 全景")));
check("R3 红线①：只报不改，不得再出现「已修补」（程序不许替模型降级景别）",
  !s1Marks.some((mark) => mark.includes("已修补")));
check("R3 红线①：本来就合规的镜头一个字节都不动", s1Shots[1].cameraDesc === "中景，推近");
check("R3 红线①：S2 的远景同样只报不改、建议仍然给到", (() => {
  const shots = [{ index: 1, cameraDesc: "远景，横移", startTime: "00:00", endTime: "00:10", action: "她走过", dialogue: "", performance: "", lens: "35mm 标准", spaceType: "S2" }];
  const marks = programmaticCloseout({ shots, duration: 10, spaceType: "S2", sceneSpaceText: "面积 40 ㎡，层高 3 米" });
  return shots[0].cameraDesc === "远景，横移"
    && marks.some((mark) => mark.includes("S2 室内中型空间") && mark.includes("建议改成 全景"));
})());
const birdShots = [
  { index: 1, cameraDesc: "正俯视鸟瞰俯视，全景，固定镜头", startTime: "00:00", endTime: "00:10", action: "她跪在礼堂中央", dialogue: "", performance: "", lens: "24-28mm 广角", spaceType: "S3" },
];
const birdSnapshot = JSON.stringify(birdShots);
const birdMarks = programmaticCloseout({ shots: birdShots, duration: 10, spaceType: "S3", sceneSpaceText: "面积 120 ㎡，层高 4 米" });
checkSame("R3 红线②：层高不足时的鸟瞰只报不改（同义堆叠原样保留，程序不再产出替换文本）", JSON.stringify(birdShots), birdSnapshot);
check("R3 红线②：标记要写明层高不足、并给出 §9.7 的替代方案",
  birdMarks.some((mark) => mark.includes("鸟瞰") && mark.includes("层高只有 4 米") && mark.includes("30°-60° 高角度俯拍")));
check("R3 红线②：只报不改，日志里不得出现「已修补」，也不得塞进程序造的「高角度俯拍」",
  !birdMarks.some((mark) => mark.includes("已修补")) && !birdShots[0].cameraDesc.includes("高角度俯拍"));
const craneShots = [
  { index: 1, cameraDesc: "全景，升降镜头", startTime: "00:00", endTime: "00:10", action: "她站起来", dialogue: "", performance: "", lens: "35mm 标准", spaceType: "S2" },
];
const craneSnapshot = JSON.stringify(craneShots);
const craneMarks = programmaticCloseout({ shots: craneShots, duration: 10, spaceType: "S2", sceneSpaceText: "面积 40 ㎡，层高 3 米" });
checkSame("R3 红线③④：S2 里的升降只报不改（不再被程序改成「摇镜」）", JSON.stringify(craneShots), craneSnapshot);
check("R3 红线③④：标记要指明第几镜、并给出替代运镜建议",
  craneMarks.some((mark) => mark.includes("第 1 镜") && mark.includes("升降") && mark.includes("建议改成摇镜")));
check("R3 红线③④：只报不改，日志里不得出现「已修补」", !craneMarks.some((mark) => mark.includes("已修补")));
const lensShots = [
  { index: 1, cameraDesc: "中景，固定镜头", startTime: "00:00", endTime: "00:05", action: "她坐下", dialogue: "", performance: "", lens: "14mm 超广角", spaceType: "S1" },
  { index: 2, cameraDesc: "近景，推近", startTime: "00:05", endTime: "00:10", action: "她抬头", dialogue: "", performance: "", lens: "200mm 长焦", spaceType: "S1" },
];
const lensSnapshot = JSON.stringify(lensShots);
const lensMarks = programmaticCloseout({ shots: lensShots, duration: 10, spaceType: "S1", sceneSpaceText: "面积 18 ㎡，层高 2.6 米" });
checkSame("R3 焦段：S1 里的超广角/长焦只报不改（原文焦段一字不动）", JSON.stringify(lensShots), lensSnapshot);
check("R3 焦段：超广角与长焦各自的建议都要写出来（指到第几镜、建议换成什么）",
  lensMarks.some((mark) => mark.includes("第 1 镜") && mark.includes("14mm") && mark.includes("建议改成 24-28mm 广角"))
  && lensMarks.some((mark) => mark.includes("第 2 镜") && mark.includes("200mm") && mark.includes("建议改成 85-100mm 中长焦")));
const xShots = [
  { index: 1, cameraDesc: "中全景，环绕", startTime: "00:00", endTime: "00:05", action: "她扶着车顶", dialogue: "", performance: "", lens: "24-28mm 广角", spaceType: "X" },
  { index: 2, cameraDesc: "中景，过肩", startTime: "00:05", endTime: "00:10", action: "她回头", dialogue: "", performance: "", lens: "35mm 标准", spaceType: "X" },
];
const xSnapshot = JSON.stringify(xShots);
const xMarks = programmaticCloseout({ shots: xShots, duration: 10, spaceType: "X", sceneSpaceText: "车内，纵深 2 米，层高 1.2 米" });
check("R3 红线⑧：X 场景用环绕被报出来（机位无处可动），并给出可替代的运镜",
  xMarks.some((mark) => mark.includes("未修复") && mark.includes("环绕") && mark.includes("第 1 镜") && mark.includes("推镜")));
check("R3 红线⑧：只报不改（把环绕改成推镜＝替导演做创作决定）", JSON.stringify(xShots) === xSnapshot && xShots[0].cameraDesc === "中全景，环绕");
check("R3 红线⑫：X 场景用过肩被报出来，并给出改法（主观视角/单人特写）",
  xMarks.some((mark) => mark.includes("未修复") && mark.includes("过肩") && mark.includes("主观视角") && mark.includes("单人特写")));
// 没有场景卡尺度时不许猜：既不能报"没有 spaceType"，更不能按最保守一类判违规。
const noScaleShots = [
  { index: 1, cameraDesc: "大远景，固定镜头", startTime: "00:00", endTime: "00:10", action: "她站在雾里", dialogue: "", performance: "", lens: "14-24mm 超广角" },
];
const noScaleSnapshot = JSON.stringify(noScaleShots);
const noScaleMarks = programmaticCloseout({ shots: noScaleShots, duration: 10, spaceType: "" });
checkSame("R3 空间类型：没有场景卡尺度时不动镜头（原文一字不改）", JSON.stringify(noScaleShots), noScaleSnapshot);
check("R3 空间类型：没有场景卡尺度时不报缺 spaceType、也不报「已修补」",
  !noScaleMarks.some((mark) => mark.includes("spaceType") || mark.includes("已修补")));
check("R3 空间类型：给了尺度却没判出 spaceType 才算缺陷（可核对）",
  programmaticCloseout({
    shots: [{ index: 1, cameraDesc: "全景，固定镜头", startTime: "00:00", endTime: "00:10", action: "x", dialogue: "", performance: "", lens: "35mm 标准" }],
    duration: 10,
    spaceType: "",
    sceneSpaceText: "面积 18 ㎡，层高 2.6 米",
  }).some((mark) => mark.includes("没有合法的 spaceType") && mark.includes("建议")));

// —— R3 收口 5：开场躺姿朝向（三列都只报，一个字不改） ——
// 用户 2026-09-15 意见二：把"仰卧"改成"躺"是替模型改语义，程序只负责把断言指出来。
const poseShots = [
  { index: 1, cameraDesc: "中景，固定镜头", startTime: "00:00", endTime: "00:05", action: "她仰卧着，胸口起伏", dialogue: "", performance: "侧躺，下眼睑绷紧两秒后松开", lens: "50mm 标准", spaceType: "O1" },
  { index: 2, cameraDesc: "近景，推近", startTime: "00:05", endTime: "00:10", action: "她撑起坐起", dialogue: "", performance: "眼睛睁开", lens: "85mm 中长焦", spaceType: "O1" },
];
const poseSnapshot = JSON.stringify(poseShots);
const poseMarks = programmaticCloseout({ shots: poseShots, duration: 10, spaceType: "O1" });
checkSame("R3 开场朝向：action/performance 里的朝向断言原文一字不改（不抹成「躺」）", JSON.stringify(poseShots), poseSnapshot);
check("R3 开场朝向：标记要指明是第 1 镜的哪一列、原词是什么",
  poseMarks.some((mark) => mark.includes("第 1 镜") && mark.includes("action") && mark.includes("「仰卧」"))
  && poseMarks.some((mark) => mark.includes("performance") && mark.includes("「侧躺」")));
check("R3 开场朝向：建议要能照着改（改成大类「躺」或删掉，朝向交给位置图/上一段尾帧）",
  poseMarks.some((mark) => mark.includes("建议") && mark.includes("「躺」") && mark.includes("位置图")));
check("R3 开场朝向：只报不改，日志里不得出现「已修补」", !poseMarks.some((mark) => mark.includes("已修补")));
// 三列都要过：朝向断言写在哪一列都是断言，cameraDesc 这一列同样只报不改。
const poseDescShots = [
  { index: 1, cameraDesc: "中景，固定镜头，她仰面躺着", startTime: "00:00", endTime: "00:05", action: "她睁眼", dialogue: "", performance: "", lens: "50mm 标准", spaceType: "O1" },
  { index: 2, cameraDesc: "近景，推近", startTime: "00:05", endTime: "00:10", action: "她坐起", dialogue: "", performance: "", lens: "85mm 中长焦", spaceType: "O1" },
];
const poseDescSnapshot = JSON.stringify(poseDescShots);
const poseDescMarks = programmaticCloseout({ shots: poseDescShots, duration: 10, spaceType: "O1" });
checkSame("R3 开场朝向：cameraDesc 里的朝向断言同样只报不改", JSON.stringify(poseDescShots), poseDescSnapshot);
check("R3 开场朝向：cameraDesc 那一列的标记要带列名、原词与建议",
  poseDescMarks.some((mark) => mark.includes("cameraDesc") && mark.includes("「仰面」") && mark.includes("建议")));
const noPerfShots = [
  { index: 1, cameraDesc: "中景，固定镜头", startTime: "00:00", endTime: "00:05", action: "她坐起", dialogue: "", lens: "50mm 标准", spaceType: "O1" },
  { index: 2, cameraDesc: "近景，推近", startTime: "00:05", endTime: "00:10", action: "她开口", dialogue: "", performance: "嘴角抽动", lens: "85mm 中长焦", spaceType: "O1" },
];
const noPerfSnapshot = JSON.stringify(noPerfShots);
const noPerfMarks = programmaticCloseout({ shots: noPerfShots, duration: 10, spaceType: "O1" });
// 实测事故：缺失的 performance 是 undefined，直接拿它比对 → 每段都误报一次开场朝向。
check("R3 开场朝向：performance 缺失时不得误报（也不许凭空写这个字段）",
  !noPerfMarks.some((mark) => mark.includes("躺姿朝向")) && noPerfShots[0].performance === undefined);
checkSame("R3 开场朝向：没有朝向断言时，缺列的镜头数组同样一字不改", JSON.stringify(noPerfShots), noPerfSnapshot);

// —— R3 收口 6：长台词切镜的非人物占比（只报不改） ——
const faceHeavyShots = [
  { index: 1, cameraDesc: "中景，固定镜头，她的脸", startTime: "00:00", endTime: "00:03", action: "她说话", dialogue: "第一句台词", performance: "嘴角抽动", lens: "50mm 标准", spaceType: "O1" },
  { index: 2, cameraDesc: "近景，推近，她的脸", startTime: "00:03", endTime: "00:06", action: "他答话", dialogue: "第二句台词", performance: "眉毛抬起", lens: "85mm 中长焦", spaceType: "O1" },
  { index: 3, cameraDesc: "特写，固定镜头，她的眼睛", startTime: "00:06", endTime: "00:09", action: "她继续说", dialogue: "第三句台词", performance: "瞳孔收缩", lens: "85mm 中长焦", spaceType: "O1" },
  { index: 4, cameraDesc: "中景，横移，她的脸", startTime: "00:09", endTime: "00:10", action: "她停住", dialogue: "", performance: "下颌绷紧", lens: "50mm 标准", spaceType: "O1" },
];
const faceHeavySnapshot = JSON.stringify(faceHeavyShots);
const faceHeavyMarks = programmaticCloseout({ shots: faceHeavyShots, duration: 10, spaceType: "O1" });
check("R3 长台词切镜：非人物镜头不足一半时被报出来",
  faceHeavyMarks.some((mark) => mark.includes("长台词") && mark.includes("非人物镜头")));
check("R3 长台词切镜：建议要指到具体哪几个切镜点、换成什么（不能只说「切镜要多样」）",
  faceHeavyMarks.some((mark) => mark.includes("第 2、3、4 镜") && mark.includes("物件特写") && mark.includes("画外继续")));
checkSame("R3 长台词切镜：只标记，整个镜头数组一字不改", JSON.stringify(faceHeavyShots), faceHeavySnapshot);
check("R3 长台词切镜：非人物镜头够一半时不报（防误报）", (() => {
  const shots = [
    { index: 1, cameraDesc: "中景，固定镜头，她的脸", startTime: "00:00", endTime: "00:03", action: "她说话", dialogue: "第一句台词", performance: "嘴角抽动", lens: "50mm 标准", spaceType: "O1" },
    { index: 2, cameraDesc: "特写，推近，桌上茶杯", startTime: "00:03", endTime: "00:06", action: "茶杯里的水晃动", dialogue: "第二句台词", performance: "", lens: "微距", spaceType: "O1" },
    { index: 3, cameraDesc: "远景，摇镜，窗外街景", startTime: "00:06", endTime: "00:09", action: "雨落下来", dialogue: "第三句台词", performance: "", lens: "35mm 标准", spaceType: "O1" },
    { index: 4, cameraDesc: "近景，推近，她的脸", startTime: "00:09", endTime: "00:10", action: "她低头", dialogue: "", performance: "眼神下垂", lens: "85mm 中长焦", spaceType: "O1" },
  ];
  return !programmaticCloseout({ shots, duration: 10, spaceType: "O1" }).some((mark) => mark.includes("非人物镜头"));
})());

// —— P0 参考图归属绑定表：下游一律先查绑定表，名字匹配降级为兜底 ——
// 实测事故（任务 098afd6f）：程序按图名猜图，「下环西区巷子」被配到「下环西区」的正主图
// （归一后都是包含关系，按"名字长度差最小"排序时它赢了），两个地点共用一张图、
// 段内第二个地点的环境参考再被按 id 去重静默吞掉。用户定稿："用哪张图"由 LLM 在最前面看图定。
const bindSceneImages = [
  { id: "img-xiaqu", label: "下环西区", kind: "scene" },
  { id: "img-xiangzi", label: "巷子", kind: "scene" },
];
check(
  "绑定表：没有绑定时名字匹配会挑错图（「下环西区巷子」配到「下环西区」的正主图）",
  matchSceneImage(bindSceneImages, "下环西区巷子")?.id === "img-xiaqu",
);
const xiangziBindings = normalizeRegistry("imageBindings", {
  bindings: [
    { imageId: "img-xiangzi", kind: "scene", target: "下环西区巷子", confidence: 0.9, reason: "巷口近景，与原文巷子起幅一致" },
  ],
}).bindings;
const xiangziBound = resolveBoundImage({
  bindings: xiangziBindings,
  kind: "scene",
  target: "下环西区巷子",
  images: bindSceneImages,
});
check(
  "绑定表①：命中绑定就优先于名字匹配（用绑定那张「巷子」，不再按长度差挑「下环西区」）",
  xiangziBound.image?.id === "img-xiangzi" && sceneBindingOf(xiangziBindings, "下环西区巷子")?.imageId === "img-xiangzi",
);
// 用户上传的图入库时 kind 落成 "other"，matchSceneImage 只认 kind==="scene" ——
// 也就是说"名字对不上 + 不是场景图"这两件事叠加时，名字匹配根本不可能找到这张图，只有绑定表能找到。
const tkcUploadImages = [{ id: "img-tkc", label: "云上的浮空城", kind: "other", source: "upload" }];
const tkcBindings = normalizeRegistry("imageBindings", {
  bindings: [{ imageId: "img-tkc", kind: "scene", target: "天空城", confidence: 0.95, reason: "图名与原文都指向天空城" }],
}).bindings;
check(
  "绑定表②：名字对不上的上传图，也能按绑定表取到（名字匹配对它返回 null）",
  resolveBoundImage({ bindings: tkcBindings, kind: "scene", target: "天空城", images: tkcUploadImages }).image?.id === "img-tkc" &&
    matchSceneImage(tkcUploadImages, "天空城") === null,
);
const noBinding = resolveBoundImage({ bindings: [], kind: "scene", target: "中环", images: bindSceneImages });
check("绑定表③：绑定表里没有这个地点时不命中（交由下游兜底）", noBinding.binding === null && noBinding.image === null);
check(
  "绑定表③：兜底必须留下事件文案（地点名 + 兜底用了哪张图 + 提示核对绑定表）",
  (() => {
    const notice = sceneFallbackNotice({ sceneName: "中环", matchedLabel: "中环", via: "图名匹配" });
    return notice.includes("中环") && notice.includes("图名匹配") && notice.includes("绑定表");
  })(),
);
const verifiedBindings = verifyBindings(
  [
    { imageId: "img-tkc", kind: "scene", target: "天空城" },
    // 自造地名（清单里没有）→ 丢
    { imageId: "img-tkc", kind: "scene", target: "云层之上" },
    // 图不在本次上传清单里 → 丢
    { imageId: "img-ghost", kind: "scene", target: "天空城" },
  ],
  { imageIds: ["img-tkc"], sceneNames: ["下环西区巷子", "天空城"], castNames: [] },
);
check(
  "绑定表：与清单对不上的绑定一律丢弃（宁缺勿错，绝不挑一个最像的）",
  verifiedBindings.kept.length === 1 && verifiedBindings.dropped.length === 2,
);
// 名字权威统一：模型认定上传图的图名才是权威地名时，骨架/场景卡里同一地点必须改名对齐
const alignJob = {
  images: [{ id: "img-wugang", label: "雾港", source: "upload", kind: "other" }],
  registries: {
    narrativeSkeleton: { chapters: [{ id: "BK001", location: "云层之上", summary: "起幅" }] },
    sceneRegistry: { scenes: [{ id: "SC001", name: "云层之上", baseImageId: "img-wugang" }] },
  },
  segments: [{ scene: "云层之上" }],
};
const alignResults = alignSceneNames(alignJob, [
  { imageId: "img-wugang", kind: "scene", target: "云层之上", canonicalName: "雾港" },
]);
check(
  "绑定表：canonicalName 会把骨架/场景卡/分段的同一地点改名对齐（名字只有一份权威，否则下游照样认不出）",
  alignResults[0]?.changed === 3 &&
    alignJob.registries.narrativeSkeleton.chapters[0].location === "雾港" &&
    alignJob.registries.sceneRegistry.scenes[0].name === "雾港" &&
    alignJob.segments[0].scene === "雾港",
);
// 角色/道具：resolveSegmentImageRefs 也先查绑定表；有版本要求时优先该版本，没有版本信息时取"无版本"那条
const boundRefImages = [
  { id: "img-old", kind: "character", label: "阿岩" },
  { id: "img-new", kind: "other", label: "阿岩定妆新版" },
  { id: "img-hurt", kind: "other", label: "阿岩受伤后" },
];
const boundRefRegistries = {
  characterRegistry: { characters: [{ id: "CH001", name: "阿岩", voiceOnly: false, referenceImageIds: ["img-old"] }] },
  imageBindings: {
    bindings: [
      { imageId: "img-new", kind: "character", target: "阿岩", variant: "", confidence: 0.9 },
      { imageId: "img-hurt", kind: "character", target: "阿岩", variant: "受伤后", confidence: 0.8 },
    ],
  },
};
const boundRefsNoVariant = resolveSegmentImageRefs({
  segment: { scene: "天空城", characters: ["阿岩"], imageIds: [] },
  segments: [],
  registries: boundRefRegistries,
  props: [],
  images: boundRefImages,
});
const boundRefsWithVariant = resolveSegmentImageRefs({
  segment: { scene: "天空城", characters: ["阿岩"], characterVariants: { 阿岩: "受伤后" }, imageIds: [] },
  segments: [],
  registries: boundRefRegistries,
  props: [],
  images: boundRefImages,
});
check(
  "绑定表：角色参考图先查绑定表（命中绑定那张，不再用注册表里的旧图）",
  boundRefsNoVariant.imageIds.includes("img-new") && !boundRefsNoVariant.imageIds.includes("img-old"),
);
check(
  "绑定表：本段有形象版本要求时取该版本；没有版本信息时取「无版本」那条",
  boundRefsWithVariant.imageIds.includes("img-hurt") && !boundRefsWithVariant.imageIds.includes("img-new"),
);
// 绑定表指着一张本任务图库里没有的图：必须报出来（不许静默少挂一张参考图），但推导照旧兜底
const ghostBindings = {
  characterRegistry: { characters: [{ id: "CH001", name: "阿岩", voiceOnly: false, referenceImageIds: ["img-old"] }] },
  imageBindings: { bindings: [{ imageId: "img-ghost", kind: "character", target: "阿岩" }] },
};
const ghostRefs = resolveSegmentImageRefs({
  segment: { scene: "天空城", characters: ["阿岩"], imageIds: [] },
  segments: [],
  registries: ghostBindings,
  props: [],
  images: boundRefImages,
});
check(
  "绑定表：绑定指向图库里没有的图 → 记一条 notice 并回退注册表（不静默、也不中断推导）",
  ghostRefs.notices.some((note) => note.includes("绑定表") && note.includes("img-ghost")) &&
    ghostRefs.imageIds.includes("img-old"),
);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
