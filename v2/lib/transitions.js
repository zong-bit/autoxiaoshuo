// 转场子 agent（transitions）的**结构实现**：组织"换场清单" → 交给带独立会话的 transitions agent → 落 transitions.json。
//
// 产物：`transitions.json` —— 每处**相邻段换场**一条设计（手法 / 衔接设计 / 转场指导 / 是否需转场图 / 转场图提示词）。
// 转场图：由总控再调 `call_media(kind:"image", type:"transition", name:"A→B")` 产出（见 media.js），
//   图落 `data/<job>/transitions/<A→B>.png`，并把 `image` 回写到本文件对应条目 —— 于是它能被某段 `refs.json` 引用。
//
// 与"潜空间接续链"的区别（如实讲清，别混）：
//   · 转场图 = 一张**静帧参考图**，画的是两场之间的过渡空间/过程画面（图，给画面参考）；
//   · 潜空间接续链 = 上一段成片的**运动上下文**（模板 970→59→72），是"时间/运动"的连续性，不是一张图。
//   两者互补，互不替代。
//
// 铁律：程序只判结构（换场清单、按 index 回填两侧段/场景、统一 name）；"该不该要转场图、怎么衔接"由 agent 判断。
//
// **失效口径（2026-10-08 定稿）**：转场设计的每条都是"第 X 段 → 第 Y 段"，**段号一变、边界就变**——
//   所以段结构变更（split/merge/add/delete）之后，本文件**必然失效**：程序会写一个 `stale:true` 标记（见
//   `markTransitionsStale`，由 segmentRestructure.js 在重排段之后调用）；下游（enrich）读到标记或发现
//   段号/场景对不上，就**一律不采用**并如实报"需重做转场"，由总控重新 `call_agent(transitions)`。
//   重做时本文件被整份重写（见 runTransitions 的 data），标记自然清除。
//   为什么非要这样：实测 job-0b8161——02:35 生成转场表、03:42 把第 4 段 split 成两段（旧段 5 起全部 +1），
//   转场表没动 → 段 5 拿到"本段入场：从巷弄走进市场口、开场是市场口全景"这条**过时事实**，而它的原文范围
//   （句 34–37）只到"她贴着墙根往外挪" → qc:video 每轮判"本段进度越过原文"，总控只会回炉 enrich，
//   enrich 拿着同一份过时事实再写一遍 → **7 轮死循环、每轮烧一次视频**（用户报障"草稿一直原地打转"）。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR } from "./paths.js";
import { readState, writeState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent, nowIso } from "./log.js";
import { agentSkillNotes } from "./skills.js";
import { buildSubAgentMaterials } from "./materials.js";

const TRANSITIONS_ID = "transitions";
const TRANSITIONS_PROMPT = path.join(PROMPTS_DIR, "agents", "transitions.txt");
export const TRANSITIONS_FILE = "transitions.json";
const BRIDGE_NEEDS = ["需要", "不需要"];

// 从 segments.json 建"换场清单"（程序只做结构）：相邻两段＝一处换场（行首序号 index 从 1 起）。
async function buildBoundaries(jobId) {
  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) return { ok: false, error: `读不到 segments.json：${segRes.error}` };
  const segments = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  if (segments.length < 2) return { ok: false, error: `只有 ${segments.length} 段，没有相邻换场可分（至少 2 段）` };
  const boundaries = [];
  for (let i = 0; i < segments.length - 1; i += 1) {
    const a = segments[i];
    const b = segments[i + 1];
    boundaries.push({
      index: i + 1,
      fromSegment: Number(a.index),
      toSegment: Number(b.index),
      fromScene: String(a.scene || ""),
      toScene: String(b.scene || ""),
      sameScene: String(a.scene || "") === String(b.scene || ""),
      fromSummary: String(a.summary || ""),
      toSummary: String(b.summary || ""),
    });
  }
  return { ok: true, boundaries };
}

// （换场清单 + 场景表摘要的搬运已收拢到唯一一份 lib/materials.js 的 transitions 材料清单。）

// 程序按 index 把"这处换场是哪两场、在第几段、叫什么名字"回填（agent 不写名字/段号，避免抄错）。
function backfill(entries, boundaries) {
  const issues = [];
  const byIndex = new Map(boundaries.map((b) => [b.index, b]));
  const seen = new Set();
  const out = [];
  for (let i = 0; i < entries.length; i += 1) {
    const raw = entries[i] && typeof entries[i] === "object" ? entries[i] : {};
    const index = Number(raw.index);
    const b = byIndex.get(index);
    if (!b) { issues.push({ at: `transitions[${i}]`, field: "index", error: `index=${raw.index} 不在换场清单（1~${boundaries.length}）` }); continue; }
    if (seen.has(index)) { issues.push({ at: `transitions[${i}]`, field: "index", error: `index=${index} 重复（一处换场只能一条）` }); continue; }
    seen.add(index);
    const bridgeNeed = String(raw.bridgeNeed || "").trim();
    if (!BRIDGE_NEEDS.includes(bridgeNeed)) issues.push({ at: `transitions[${i}]`, field: "bridgeNeed", error: `必须是「需要」或「不需要」（实际「${bridgeNeed}」）` });
    const imagePrompt = String(raw.imagePrompt || "").trim();
    if (bridgeNeed === "需要" && !imagePrompt) issues.push({ at: `transitions[${i}]`, field: "imagePrompt", error: "bridgeNeed=需要 时必须给出转场图提示词" });
    // **连续空间判定**（用户 2026-11-27）：这两段是不是同一连续空间/可走通的延伸（走廊→死胡同＝连续）。
    //   缺省沿用 sameScene（同场景名＝连续，不同＝断开）；agent 明确写 `continuous` 时以它为准。
    const contRaw = raw?.continuous;
    const continuous = contRaw === undefined || contRaw === null || String(contRaw).trim() === ""
      ? b.sameScene
      : (contRaw === true || String(contRaw).trim() === "连续");
    if (contRaw !== undefined && contRaw !== null && String(contRaw).trim() !== ""
      && !(contRaw === true || contRaw === false || ["连续", "断开"].includes(String(contRaw).trim()))) {
      issues.push({ at: `transitions[${i}]`, field: "continuous", error: `必须是 true/false 或「连续/断开」（实际「${contRaw}」）` });
    }
    const name = `${b.fromScene}→${b.toScene}`;
    out.push({
      index,
      id: `transition-${index}`,
      name,
      fromSegment: b.fromSegment, toSegment: b.toSegment,
      fromScene: b.fromScene, toScene: b.toScene,
      sameScene: b.sameScene,
      continuous,
      technique: String(raw.technique || "").trim(),
      description: String(raw.description || "").trim(),
      reason: String(raw.reason || "").trim(),
      bridgeNeed,
      bridgeNeedReason: String(raw.bridgeNeedReason || "").trim(),
      directing: String(raw.directing || "").trim(),
      imagePrompt,
      image: { id: "", file: "" },
    });
  }
  for (const b of boundaries) if (!seen.has(b.index)) issues.push({ at: "transitions", field: "index", error: `漏了第 ${b.index} 处换场（${b.fromScene}→${b.toScene}）` });
  out.sort((a, b) => a.index - b.index);
  // **名字唯一化（2026-11-26 改，总控实障）**：名字是按两侧场景拼的，所以同一大场景内的换场**必然重名**——
  //   而按名字找条目（出图、质检、表内定位）都只取第一条命中，第一条常常是「不需要出图、提示词为空」的那条，
  //   于是按名字出图提交后瞬间失败且无说明（实测 job-83a08e：索引 22–28 共 7 条同名，需要图的是 27）。
  //   只给**需要出图**的条目加编号后缀；不需要出图的条目名字一字不动（它们不出图、也不该被引用，避免冲掉已有引用）。
  const dupNames = new Map();
  for (const t of out) dupNames.set(t.name, (dupNames.get(t.name) || 0) + 1);
  for (const t of out) {
    if ((dupNames.get(t.name) || 0) > 1 && t.bridgeNeed === "需要") t.name = `${t.name}（第${t.index}处）`;
  }
  return { list: out, issues };
}

// call_agent(role:"transitions") 的唯一实现（由 tools.js 分派）。
export async function runTransitions(args = {}, ctx) {
  const startedAt = Date.now();
  const built = await buildBoundaries(ctx.jobId);
  if (!built.ok) {
    await logEvent(ctx.jobId, { type: "transitions", ok: false, error: built.error });
    return { ok: false, tool: "call_agent", role: TRANSITIONS_ID, error: built.error, note: "程序不代跑、不造结果" };
  }
  // 材料装配走**唯一一份**（lib/materials.js 的「角色→材料清单」）：原文 + 换场清单 + 场景表摘要。
  const mat = await buildSubAgentMaterials(TRANSITIONS_ID, ctx, { boundaries: built.boundaries });
  const facts = [...mat.facts, "【本轮任务】只做上面这份换场清单：按你的输出契约给出 transitions 数组的 JSON（index 逐条对应）。"];
  const system = [await fs.readFile(TRANSITIONS_PROMPT, "utf8"), agentSkillNotes(TRANSITIONS_ID)].filter(Boolean).join("\n\n");
  const out = await askAgent(ctx.jobId, TRANSITIONS_ID, { newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round });
  if (!out.ok) {
    const error = `transitions 子 agent 调用失败：${out.error}`;
    await logEvent(ctx.jobId, { type: "transitions", ok: false, error, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role: TRANSITIONS_ID, error, note: "子 agent 未产出结果；程序不代跑、不造结果" };
  }
  let parsed;
  try {
    parsed = extractJson(out.data.text);
  } catch (error) {
    const message = `transitions 返回无法解析为 JSON：${error.message}`;
    await logEvent(ctx.jobId, { type: "transitions", ok: false, error: message });
    return { ok: false, tool: "call_agent", role: TRANSITIONS_ID, error: message, note: "程序不代跑、不造结果" };
  }
  const entries = Array.isArray(parsed?.transitions) ? parsed.transitions : null;
  if (!entries) {
    const message = "transitions 结果缺少数组字段 transitions";
    await logEvent(ctx.jobId, { type: "transitions", ok: false, error: message });
    return { ok: false, tool: "call_agent", role: TRANSITIONS_ID, error: message, note: "程序不代跑、不造结果" };
  }
  const { list, issues } = backfill(entries, built.boundaries);

  // 保留已出图的 image（重跑设计不清掉已产出的转场图）——读改写共用 state 的锁。
  const data = { count: list.length, boundaries: built.boundaries.length, transitions: list, issues };
  await writeState(ctx.jobId, TRANSITIONS_FILE, data);
  const need = list.filter((t) => t.bridgeNeed === "需要");
  const continuous = list.filter((t) => t.continuous === true);
  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, {
    type: "transitions", phase: "done", round: ctx.round || 0, file: TRANSITIONS_FILE,
    count: list.length, boundaryCount: built.boundaries.length,
    needBridge: need.map((t) => t.name), continuousCount: continuous.length,
    continuousGroups: continuityRuns(built.boundaries, list).map((g) => g.segments),
    issues, elapsedMs,
  });
  const summary = `${TRANSITIONS_FILE} 已写入：${list.length} 处换场设计（清单 ${built.boundaries.length} 处）`
    + `，其中需转场图 ${need.length} 处${need.length ? `（${need.map((t) => t.name).join("、")}）` : ""}`
    + `；连续空间换场 ${continuous.length} 处（同一条白膜时间轴）`
    + `${issues.length ? `；结构提示 ${issues.length} 条（不拦截）` : ""}`;
  return {
    ok: true, tool: "call_agent", role: TRANSITIONS_ID, output: TRANSITIONS_FILE,
    count: list.length, boundaryCount: built.boundaries.length, needBridge: need.map((t) => t.name),
    continuousCount: continuous.length,
    transitions: list.map((t) => ({ index: t.index, name: t.name, technique: t.technique, bridgeNeed: t.bridgeNeed, continuous: t.continuous, fromSegment: t.fromSegment, toSegment: t.toSegment })),
    issues, summary, startedAt, elapsedMs,
  };
}

// **连续空间组**（唯一实现）：按相邻换场的 continuous 把段串成组。
//   · 只认**相邻**段：fromSegment→toSegment 必须是段表里紧挨着的两段；
//   · continuous=true → 同组；否则断开、开新组；
//   · 返回 [{ segments:[...], scenes:[...] }]，按段表顺序。
export function continuityRuns(boundaries = [], transitions = []) {
  const list = (Array.isArray(boundaries) ? boundaries : []).slice().sort((a, b) => Number(a.index) - Number(b.index));
  const byPair = new Map();
  for (const t of (Array.isArray(transitions) ? transitions : [])) {
    byPair.set(`${Number(t?.fromSegment)}→${Number(t?.toSegment)}`, t);
  }
  const runs = [];
  let cur = null;
  for (const b of list) {
    const tx = byPair.get(`${Number(b.fromSegment)}→${Number(b.toSegment)}`);
    const hasFlag = tx && tx.continuous !== undefined && tx.continuous !== null && String(tx.continuous).trim() !== "";
    const continuous = hasFlag
      ? (tx.continuous === true || String(tx.continuous).trim() === "连续")
      : b.sameScene === true;
    if (!cur) {
      cur = { segments: [Number(b.fromSegment)], scenes: [String(b.fromScene || "")] };
      runs.push(cur);
    }
    if (continuous) {
      if (!cur.segments.includes(Number(b.toSegment))) cur.segments.push(Number(b.toSegment));
      if (!cur.scenes.includes(String(b.toScene || ""))) cur.scenes.push(String(b.toScene || ""));
    } else {
      cur = { segments: [Number(b.toSegment)], scenes: [String(b.toScene || "")] };
      runs.push(cur);
    }
  }
  return runs;
}

// —— 段结构变更后**把转场设计标为失效**（唯一实现；由 segmentRestructure.js 在重排段之后调用）——
// 只写标记（`stale` / `staleAt` / `staleReason` / `staleBySignatures`），**不删内容、不改条目**：
//   内容留着是为了可回溯（人还能看出原来设计的是什么），而"能不能用"由下游按标记 + 段边界一致性判（见 enrich.js）。
// 没有 transitions.json（比如还没跑到转场环节）就是 no-op，如实返回 marked:false，不算失败。
export async function markTransitionsStale(jobId, { signature = "", reason = "" } = {}) {
  const res = await readState(jobId, TRANSITIONS_FILE);
  if (!res.ok) return { ok: true, marked: false, note: "没有 transitions.json（还没到转场环节），无需标记" };
  const data = res.data && typeof res.data === "object" ? res.data : {};
  const sig = String(signature || "").trim();
  const prev = Array.isArray(data.staleBySignatures) ? data.staleBySignatures.map(String) : [];
  const next = {
    ...data,
    stale: true,
    staleAt: nowIso(),
    staleReason: String(reason || "").trim() || "段结构变更：转场设计是按旧段号生成的，已与当前段边界不一致",
    staleBySignatures: sig && !prev.includes(sig) ? [...prev, sig] : prev,
  };
  await writeState(jobId, TRANSITIONS_FILE, next);
  await logEvent(jobId, {
    type: "transitions", phase: "stale", file: TRANSITIONS_FILE, signature: sig,
    reason: next.staleReason, count: Array.isArray(data.transitions) ? data.transitions.length : 0,
  });
  return { ok: true, marked: true, staleAt: next.staleAt, staleReason: next.staleReason };
}
