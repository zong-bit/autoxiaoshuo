// 调度器：**单任务唯一 tick 入口**（计算计划 + 材料登记 + 派活 + 出片泵），外加纯函数 computePlan。
//
// 为什么要合并（用户 2026-11-20）：「该谁干活」以前散在 materialsPump / dispatch / prepQueue 三处，
//   出问题时没人说得清为什么停；现在一个循环按盘上事实重算，计划/派活/台账都在这里。
//   computePlan 仍是**纯函数**（不读文件、不发请求、不 console.log），schedulerTick 才碰盘。
//
// 这里只回答三件事：
//     ① 按优先级排好的可派活（actions）；
//     ② 卡住的环节及原因（blocked）；
//     ③ 接下来该切第几段（nextSegment）。
//
// 边界（用户硬要求）：**纯函数**——不读文件、不发请求、不 console.log；同样的 facts 一定得到同样的计划。
//
// ───────── 依赖口径（STAGE_DEPS 里逐条写明）─────────
//   segment → 当 story.lastEndUnit < story.rangesEndUnit（最后一场末句）且 story.rangesCount > 0，可切下一段
//             （每轮最多 limits.maxNewSegmentsPerRound 段）。**不依赖任何段的成功**。
//   acting  → 段已存在且 !hasActing。
//   shotlist→ 段已存在且 !hasShotlist（只依赖内容，不依赖白模）。
//   prepare → 段有 acting + shotlist，且（hasModel 或允许排队建模）；最多 limits.maxParallelPrepare 条。
//             已同时有镜头与白模时不再派（否则会无限重复派同一个活）。
//             needsPromptFix（成片质检要求改提示词）时也派这一段 → 进准备链重写提示词。
//   prompt  → 有 shotlist + hasShots + hasModel 且 !hasPrompt。
//   draft   → hasPrompt 且 readyApproved（准备包通过）且 !hasDraft。
//   final   → hasDraft 且 gateApproved（video 卡通过）且 !hasFinal。
//
// 优先级：先 segment（让活不断），再 prompt/draft/final（推进出片），再 prepare/shotlist/acting。
// 阻塞规则：某段某环节在 facts.segments[].blocked 里且 count ≥ 3 → 不产出该环节的 action，
//   而是放进 blocked（带原因）；**不影响其它段**，也不影响 segment 继续切新段。

import fs from "node:fs/promises";
import { readState } from "./state.js";
import { stateFile, segmentRel, SEG, safeName, parseSegIndex, isSegIndex } from "./paths.js";
import { promptSourceSig } from "./previsShots.js";
import { contentReadyOf } from "./cycle.js";
import { recordProgress } from "./taskLedger.js";
import { stopRequested } from "./pause.js";
import { logEvent } from "./log.js";

export const STAGES = ["segment", "acting", "shotlist", "prepare", "prompt", "draft", "final"];

// 显式依赖表（唯一口径）。字段含义：
//   priority    数字越小越先派
//   resource    占用的算力槽位（对应 facts.capacities 的 llm/comfy/blender 余量；""＝不占）
//   contentOnly 是否只改内容（不需要 GPU / 出片）
//   needs       派活的**必要条件**（人读口径，与 computePlan 里的判断逐条对应）
//   limit       该环节自己的并发/每轮上限（对应 facts.limits 的键）
//   desc        这个环节到底在做什么
export const STAGE_DEPS = {
  segment: {
    priority: 10,
    resource: "",
    contentOnly: true,
    needs: ["story.rangesCount > 0", "story.lastEndUnit < story.rangesEndUnit"],
    limit: "limits.maxNewSegmentsPerRound",
    desc: "切下一段。只看原文是否还有没覆盖的场景句（到最后一个场次的末句为止）且段表非空；不依赖任何段的成功。",
  },
  acting: {
    priority: 32,
    resource: "llm",
    contentOnly: true,
    needs: ["segment 已存在", "!hasActing"],
    limit: "",
    desc: "补演出手册（acting.md）：段已有边界、还没有 acting。",
  },
  shotlist: {
    priority: 31,
    resource: "llm",
    contentOnly: true,
    needs: ["segment 已存在", "!hasShotlist"],
    limit: "",
    desc: "补镜头表：只依赖内容，不依赖白模。",
  },
  prepare: {
    priority: 30,
    resource: "blender",
    contentOnly: false,
    needs: ["hasActing", "hasShotlist", "(!hasShots || !hasModel)", "(hasModel || 允许排队建模)"],
    limit: "limits.maxParallelPrepare",
    desc: "段准备（镜头/白模）：acting + 镜头表已齐，且还缺镜头或白模才派（都齐了再派会无限重复）；没有白模时按“允许排队建模”处理。",
  },
  prompt: {
    priority: 20,
    resource: "llm",
    contentOnly: true,
    needs: ["hasShotlist", "hasShots", "hasModel", "!hasPrompt"],
    limit: "",
    desc: "写出片提示词：镜头表 + 镜头 + 白模都已就绪。",
  },
  draft: {
    priority: 21,
    resource: "comfy",
    contentOnly: false,
    needs: ["hasPrompt", "readyApproved（准备包通过）", "!hasDraft"],
    limit: "",
    desc: "出草稿档预览：提示词已出、准备包已放行（video 卡要等草稿渲完才建，不能拿来卡草稿）。",
  },
  final: {
    priority: 22,
    resource: "comfy",
    contentOnly: false,
    needs: ["hasDraft", "gateApproved", "!hasFinal"],
    limit: "",
    desc: "出正片档：草稿已出、闸门已放行。",
  },
};

// 与 ledger 的 blockedStages 口径一致：同一环节连续失败 ≥ 3 次才算"卡住"。
const BLOCK_MIN_COUNT = 3;

function num(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

// 算力余量：没给 / 非法 → 不限（Infinity）；给了数字 → 本轮最多派几条（≥0 的整数）。
function budgetOf(value) {
  if (value === undefined || value === null || value === "") return Infinity;
  const n = Number(value);
  if (!Number.isFinite(n)) return Infinity;
  return Math.max(0, Math.floor(n));
}

export function computePlan(facts = {}) {
  const segments = Array.isArray(facts?.segments) ? facts.segments : [];
  const story = facts?.story && typeof facts.story === "object" ? facts.story : {};
  const capacities = facts?.capacities && typeof facts.capacities === "object" ? facts.capacities : {};
  const running = facts?.running && typeof facts.running === "object" ? facts.running : {};
  const limits = facts?.limits && typeof facts.limits === "object" ? facts.limits : {};

  const maxNew = Math.max(0, Math.floor(num(limits.maxNewSegmentsPerRound, 1)));
  // 准备的并发**不在这里限**（用户 2026-11-18：「唯一的限制就只是看 llm 空闲程度」）：
  //   真正派活由 prepQueue 按 LLM 槽位控制；这里只保留一个足够大的保护值，防止事实异常时炸量。
  const maxPrepare = Math.max(0, Math.floor(num(limits.maxParallelPrepare, 99)));
  // 现状事实里没有"是否允许排队建模"这一项：默认允许（没有白模也能把 prepare 排上队），
  //   要禁止就把 facts.allowModelQueue 显式设成 false。
  const allowModelQueue = facts?.allowModelQueue !== false;

  const totalUnits = num(story.totalUnits);
  const lastEndUnit = num(story.lastEndUnit);
  const rangesCount = num(story.rangesCount);
  // **切段能到的最远处＝最后一场的末句**（rangesEndUnit；缺项时退回 totalUnits，兼容旧事实）。
  //   cycle 的懒分段只在场次区间里往后切，超过最后一场的尾句永远切不出新段 →
  //   用 totalUnits 判会永远"可切下一段"，每轮白烧一次模型调用、连续 3 次还把段封 30 分钟。
  const rangesEndUnit = num(story.rangesEndUnit) || totalUnits;
  // 原文还有没切完的句子 + 段表非空 → 可以继续切。**与任何段的成功与否无关**。
  const canSplit = rangesCount > 0 && rangesEndUnit > 0 && lastEndUnit < rangesEndUnit;
  const maxIndex = segments.reduce((max, seg) => Math.max(max, num(seg?.index)), 0);
  const nextSegment = canSplit ? maxIndex + 1 : 0;

  // ── 卡住的环节（同一段同一环节连续失败 ≥ 3）──
  const blockedList = [];
  const blockedKeys = new Set();
  for (const seg of segments) {
    const index = num(seg?.index);
    if (!index) continue;
    const list = Array.isArray(seg?.blocked) ? seg.blocked : [];
    for (const item of list) {
      const stage = String(item?.stage ?? "");
      const count = num(item?.count);
      if (!stage || count < BLOCK_MIN_COUNT) continue;
      const key = `${index}|${stage}`;
      if (blockedKeys.has(key)) continue; // 同一环节重复上报只算一条
      blockedKeys.add(key);
      blockedList.push({ segment: index, stage, reason: String(item?.reason ?? ""), count });
    }
  }
  blockedList.sort((a, b) => a.segment - b.segment || a.stage.localeCompare(b.stage));

  // ── 候选活（先全部收集，再统一排序/限流，保证优先级与算力分配一致）──
  const candidates = [];
  const add = (kind, seg, reason) => {
    const def = STAGE_DEPS[kind];
    candidates.push({
      kind,
      segment: num(seg?.index),
      scene: String(seg?.scene ?? ""),
      contentOnly: def.contentOnly,
      reason,
      priority: def.priority,
      resource: def.resource,
    });
  };

  if (canSplit) {
    for (let i = 0; i < maxNew; i += 1) {
      const index = maxIndex + 1 + i;
      add("segment", { index, scene: "" },
        `最后一场到第 ${rangesEndUnit} 句、已覆盖到第 ${lastEndUnit} 句（段表 ${rangesCount} 场）→ 可切第 ${index} 段`);
    }
  }

  for (const seg of segments) {
    const index = num(seg?.index);
    if (!index) continue;
    const hasActing = seg?.hasActing === true;
    const hasShotlist = seg?.hasShotlist === true;
    const hasShots = seg?.hasShots === true;
    const hasModel = seg?.hasModel === true;
    const hasPrompt = seg?.hasPrompt === true;
    const hasDraft = seg?.hasDraft === true;
    const hasFinal = seg?.hasFinal === true;
    const gateApproved = seg?.gateApproved === true;
    // 草稿的前置卡是**准备包（segment-ready）**；video 卡要等草稿渲出来才建（用它卡草稿＝死锁）。
    //   旧事实没有 readyApproved 时退回 gateApproved（保持单测/旧调用兼容）。
    const readyApproved = seg?.readyApproved === undefined ? gateApproved : seg?.readyApproved === true;
    const isBlocked = (stage) => blockedKeys.has(`${index}|${stage}`);

    // **成片质检要求改提示词**：这一段要重新进准备链（内容归模型），不要等总控想起来。
    if (seg?.needsPromptFix === true) {
      if (!isBlocked("prepare")) {
        add("prepare", seg, `第 ${index} 段草稿质检要求改提示词 → 重新准备这一段（重写提示词后按新提示词重出草稿）`);
      }
      continue;
    }

    if (!hasActing && !isBlocked("acting")) {
      add("acting", seg, `第 ${index} 段还没有演出手册（acting）`);
    }
    if (!hasShotlist && !isBlocked("shotlist")) {
      add("shotlist", seg, `第 ${index} 段还没有镜头表（只依赖内容，不等白模）`);
    }
    // 镜头表是按**旧时长**排的（段后来变长/变短）→ 出片会被结构核对挡回；重排这一段的镜头设计。
    if (hasShotlist && seg?.shotlistStale === true && !isBlocked("shotlist")) {
      add("shotlist", seg, `第 ${index} 段镜头表时长与段时长对不上 → 重排镜头设计`);
    }
    if (hasActing && hasShotlist && (!hasShots || !hasModel) && (hasModel || allowModelQueue) && !isBlocked("prepare")) {
      const missing = !hasShots && !hasModel ? "镜头与白模" : (!hasShots ? "镜头" : "白模");
      add("prepare", seg, `第 ${index} 段 acting + 镜头表已齐，缺${missing}${hasModel ? "" : "（没有白模，按允许排队建模处理）"}`);
    }
    if (hasShotlist && hasShots && hasModel && !hasPrompt && !isBlocked("prompt")) {
      add("prompt", seg, `第 ${index} 段镜头表 + 镜头 + 白模已齐，还没有出片提示词`);
    }
    if (hasPrompt && readyApproved && !hasDraft && !isBlocked("draft")) {
      add("draft", seg, `第 ${index} 段提示词已出、准备包已放行，还没有草稿档`);
    }
    if (hasDraft && gateApproved && !hasFinal && !isBlocked("final")) {
      add("final", seg, `第 ${index} 段草稿已出、闸门已放行，还没有正片档`);
    }
  }

  // 排序：优先级 → 段号 → 阶段表顺序（同优先级同段时稳定）。
  candidates.sort((a, b) => a.priority - b.priority
    || a.segment - b.segment
    || STAGES.indexOf(a.kind) - STAGES.indexOf(b.kind));

  // running 的事实粒度是"段集合 × 环节集合"（现有事实只能表达这个粒度）：
  //   某段某环节已经在跑 → 不再派同一个活（也不进 blocked：它没卡住，只是还没跑完）。
  const runningSegments = Array.isArray(running.segments) ? running.segments.map((v) => num(v)).filter(Boolean) : [];
  const runningStages = Array.isArray(running.stages) ? running.stages.map((v) => String(v)) : [];
  // 正在跑的 prepare 占用 maxParallelPrepare 名额。
  let prepareSlots = Math.max(0, maxPrepare - (runningStages.includes("prepare") ? runningSegments.length : 0));

  const budget = {
    llm: budgetOf(capacities.llmFree),
    comfy: budgetOf(capacities.comfyFree),
    blender: budgetOf(capacities.blenderFree),
  };

  const actions = [];
  for (const item of candidates) {
    if (runningStages.includes(item.kind) && runningSegments.includes(item.segment)) continue;
    if (item.kind === "prepare") {
      if (prepareSlots <= 0) continue;
      prepareSlots -= 1;
    }
    if (item.resource) {
      const left = budget[item.resource] ?? Infinity;
      if (left <= 0) continue;
      budget[item.resource] = left - 1;
    }
    actions.push({
      kind: item.kind,
      segment: item.segment,
      scene: item.scene,
      contentOnly: item.contentOnly,
      reason: item.reason,
    });
  }

  return {
    actions,
    blocked: blockedList,
    nextSegment,
    summary: {
      dispatchable: actions.length,
      blocked: blockedList.length,
      segmentsTotal: segments.length,
      coveredUnits: lastEndUnit,
      totalUnits,
    },
  };
}

// ═════════ 单任务调度循环（唯一 tick 入口；原 materialsPump 的职责并到这里）═════════
//   ① 暂停/取消判断；② 按材料登记算缺口；③ Blender 的独立资源 nudgeNextScenes；
//   ④ 执行调度计划（进准备队列）；⑤ 出片泵。和 computePlan 的关系：计划是纯函数，执行在这里。

const mtimeOf = async (jobId, rel) => (await fs.stat(stateFile(jobId, rel)).catch(() => null))?.mtimeMs || 0;

async function readSegments(jobId) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  return res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
}

// 提示词是否真的旧了（与 cycle.segmentStaleness 同一口径）：比镜头表内容签名；老数据退回 mtime。
async function promptStaleByShots(jobId, n, scene, promptMs) {
  const key = scene ? safeName(scene, "scene") : "";
  if (!key) return false;
  const rel = `scene3d/${key}/shots-${n}.json`;
  const doc = await readState(jobId, rel).catch(() => ({ ok: false }));
  const rec = await readState(jobId, segmentRel(n, ".prompt-src.json")).catch(() => ({ ok: false }));
  if (doc.ok && rec.ok && String(rec.data?.sig || "").trim()) {
    return promptSourceSig(doc.data) !== String(rec.data.sig);
  }
  const shotsMs = await mtimeOf(jobId, rel);
  return Boolean(shotsMs && shotsMs > promptMs + 1000);
}

// 每段的材料清单与缺口（**只读结构**）。missing 只放"内容材料"（表演 / 提示词）。
export async function materialsStatus(jobId) {
  const segs = await readSegments(jobId);
  const rows = [];
  for (const s of segs) {
    const n = Number(s.index);
    const scene = String(s.scene || "");
    const key = scene ? safeName(scene, "scene") : "";
    const acting = await mtimeOf(jobId, segmentRel(n, "acting.md"));
    const prompt = await mtimeOf(jobId, segmentRel(n, SEG.prompt));
    const draft = await mtimeOf(jobId, segmentRel(n, SEG.videoDraft));
    const bounds = await mtimeOf(jobId, segmentRel(n, "_bounds.json"));
    const source = await mtimeOf(jobId, segmentRel(n, "source-stale.json"));
    const hasModel = Boolean(key)
      && Boolean(await fs.stat(stateFile(jobId, `scene3d/${key}/_spec.json`)).catch(() => null));
    const contentReady = Boolean(await contentReadyOf(jobId, n, s));
    const missing = [];
    if (!contentReady && !prompt) missing.push(acting ? "内容链" : "表演");
    if (prompt) {
      const up = Math.max(bounds, source);
      if (up > prompt + 1000) missing.push("提示词(上游更新)");
      else if (await promptStaleByShots(jobId, n, scene, prompt)) missing.push("提示词(镜头表更新)");
    } else if (hasModel && contentReady) {
      missing.push("提示词");
    }
    const waitingModel = !prompt && !hasModel && Boolean(acting);
    rows.push({ segment: n, scene, missing, hasDraft: Boolean(draft), hasModel, contentReady, waitingModel });
  }
  return rows;
}

const LAST_AUTO_REGISTER = new Map();

async function logAutoRegister(jobId, queued, summary, filled, skipped = []) {
  if (!queued.length && !summary.length && !skipped.length) return;
  const sig = JSON.stringify({ queued, summary, skipped });
  if (LAST_AUTO_REGISTER.get(jobId) === sig) return;
  LAST_AUTO_REGISTER.set(jobId, sig);
  const missingText = summary.map((x) => `第 ${x.segment} 段（${x.missing.join("、")}）`).join("；");
  const skipText = skipped.map((x) => `第 ${x.segment} 段（${x.reason || "未入队"}）`).join("、");
  let note;
  if (queued.length) {
    note = `自动登记缺料：${missingText || "见台账"} → 已排进后台准备：${queued.map((n) => `第 ${n} 段`).join("、")}`
      + `（受 LLM 槽位限制，备完立刻出片）${skipText ? `；未入队：${skipText}` : ""}`;
  } else if (skipped.length) {
    note = `本轮没有新排进准备队列：${skipText}${missingText ? `；仍缺：${missingText}` : ""}`;
  } else {
    note = `没有可派的内容材料（${missingText || "都已排进准备队列，等它跑完"}）`;
  }
  await logEvent(jobId, {
    type: "materials", phase: "auto-register", queued, missing: summary, filled, skipped, note,
  }).catch(() => {});
  for (const x of skipped) {
    await recordProgress(jobId, {
      segment: Number(x.segment) || 0, stage: "dispatch", state: "skipped",
      reason: `未入准备队列：${String(x.reason || "未入队")}`, by: "scheduler",
    }).catch(() => {});
  }
}

const TICK = new Map(); // jobId → { lastTickAt, lastProgressAt, ticking }

export function schedulerStatus(jobId) {
  const s = TICK.get(jobId) || {};
  return {
    lastTickAt: String(s.lastTickAt || ""),
    lastProgressAt: String(s.lastProgressAt || ""),
    ticking: Boolean(s.ticking),
  };
}

// **单任务唯一 tick**：按盘上事实重算 → 派活 → 出片。重复进入直接跳过（防重入）。
export async function schedulerTick(jobId, { dispatch = null } = {}) {
  const id = String(jobId || "").trim();
  if (!id) return { ok: false, error: "缺 jobId" };
  const s = TICK.get(jobId) || {};
  if (s.ticking) return { ok: true, skipped: "ticking" };
  s.ticking = true;
  TICK.set(jobId, s);
  try {
    // ① 暂停/取消：不再派新活（在跑的按步骤边界自己停）。
    const stop = await stopRequested(jobId).catch(() => ({ stop: false }));
    if (stop.stop) {
      const { stopQueue } = await import("./prepQueue.js");
      const dropped = stopQueue(jobId, stop.reason);
      s.lastTickAt = new Date().toISOString();
      return { ok: true, stopped: true, dropped, reason: stop.reason };
    }
    const rows = await materialsStatus(jobId).catch(() => []);
    const needs = rows.filter((r) => r.missing.length).sort((a, b) => a.segment - b.segment);
    const summary = needs.map((r) => ({ segment: r.segment, missing: r.missing }));
    // ② Blender 独立资源：下一场要不要建模（不阻塞派活）。
    try {
      const { nudgeNextScenes } = await import("./cycle.js");
      const focus = needs.length ? Math.min(...needs.map((r) => r.segment)) : 0;
      if (focus > 0) await nudgeNextScenes(jobId, focus);
    } catch { /* 下一轮再试 */ }
    // ③ 计划 + 派活（依赖完整就进准备队列；prepQueue 只按 LLM 槽位限并发）。
    const runDispatch = dispatch || (await import("./dispatch.js")).runDispatch;
    const result = await runDispatch(jobId).catch(async (error) => {
      await logEvent(jobId, {
        type: "materials", phase: "dispatch-fail", error: String(error?.message || error),
        note: "调度 tick 执行失败（下一轮再试），本轮不派新活",
      }).catch(() => {});
      return null;
    });
    if (!result) { s.lastTickAt = new Date().toISOString(); return { ok: false, error: "dispatch-failed" }; }
    const plan = result.plan || result;
    const executedPrepare = result?.executed?.prepare && typeof result.executed.prepare === "object"
      ? result.executed.prepare : null;
    const queued = [...new Set((Array.isArray(executedPrepare?.queued) ? executedPrepare.queued : [])
      .map((n) => parseSegIndex(n)).filter((n) => isSegIndex(n)))];
    const skipped = (Array.isArray(executedPrepare?.skipped) ? executedPrepare.skipped : [])
      .map((x) => ({ segment: Number(x?.segment) || 0, reason: String(x?.reason || "") }));
    const renderActions = (Array.isArray(plan.actions) ? plan.actions : [])
      .filter((a) => a.kind === "draft" || a.kind === "final");
    // ④ 出片泵（调度计划只列 draft/final，真正提交在这）。
    let filled = null;
    if (!needs.length || executedPrepare || renderActions.length) {
      const { pumpDrafts } = await import("./cycle.js").catch(() => ({}));
      filled = await pumpDrafts?.(jobId).catch(() => null);
    }
    const filledSegs = filled?.filled || [];
    await logAutoRegister(jobId, queued, summary, filledSegs, skipped);
    s.lastTickAt = new Date().toISOString();
    if (queued.length || filledSegs.length) s.lastProgressAt = s.lastTickAt;
    return {
      ok: true, queued, skipped, filled: filledSegs,
      missing: summary, plan: { actions: plan.actions, blocked: plan.blocked, nextSegment: plan.nextSegment },
    };
  } finally {
    s.ticking = false;
    TICK.set(jobId, s);
  }
}

// 兼容旧调用名（materialsPump 已并进调度器；测试/外部只需换 import）。
export const materialsPump = schedulerTick;

