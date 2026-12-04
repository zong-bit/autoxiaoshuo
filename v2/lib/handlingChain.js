// 「质检判不通过 → 之后有没有重出」的**处理链**（唯一一份实现，服务端）——
//
// 用户 2026-10-06 提问：「之前的任务我看到有质控说不通过，但是有没有重新出我也不知道」。
// 现状：质检三态（pass/fixed/escalated）与"重出"（总控发 call_media）**没有因果关联记录**。这里补上。
//
// 口径（只做结构：记录 + 时间先后比对，**不解读内容、不假装完成**）：
//   · 一次**质检结论**（status ≠ pass）记一条 qc 记录：它针对的产物（target）、结论、升级条目。
//   · 一次 **call_media**（出图/出片，成功或失败）记一条 media 记录。
//   · 对每条"需修正/升级"的质检结论，找它**之后**是否发生了对应 target 的重出：
//       找到 → 「已重出（时间）」；没找到 → 「尚未重出」（**绝不留空、绝不假装已完成**）。
// 落盘：data/<job>/handling.json（随 state 快照曝光；summarizeJob → GET /api/jobs 带回）。
import { readState, writeState } from "./state.js";
import { nowIso } from "./log.js";
import { parseSegIndex, isSegIndex } from "./paths.js";

export const HANDLING_FILE = "handling.json";

// ───────── 时间先后（**唯一实现**，2026-10-07 修）─────────
// 踩过的坑：以前直接 `String(a) > String(b)` 比大小，而处理链里的时间戳**混用两种格式**——
//   老记录是 `2026-10-07T04:32:25.275Z`（UTC），新记录是 `2026-10-07T16:50:54.987+08:00`（北京时间）。
//   同一时刻 `08:50Z` 与 `16:50+08:00` 在**字符串**上却是 `08 < 16` → 裁决被判成"在质检之前"、挂不上去，
//   表现成"总控明明裁决了，客户端还显示尚未重出"（用户 2026-10-07 报障：「这不还是这样么」）。
//   现在一律**按解析出来的时刻**比；解析不出来才退回字符串比（老数据坏行也不至于抛）。
function timeOf(value) {
  const t = Date.parse(String(value || ""));
  return Number.isFinite(t) ? t : NaN;
}
function isAfter(a, b) {
  const ta = timeOf(a);
  const tb = timeOf(b);
  if (Number.isFinite(ta) && Number.isFinite(tb)) return ta > tb;
  return String(a) > String(b);
}
// 写入口径（**唯一实现**）：没给时间就用统一格式 `nowIso()`（+08:00），不再混用 `new Date().toISOString()`（Z）。
function atOf(value) {
  const s = String(value || "").trim();
  return s || nowIso();
}

// 同进程内按 job 串行化 append（并发读改写会互相覆盖：质检与出片常在总控同一轮并发）。
const LOCKS = new Map();
async function withLock(jobId, fn) {
  const key = String(jobId);
  const prev = LOCKS.get(key) || Promise.resolve();
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  LOCKS.set(key, prev.then(() => gate));
  await prev;
  try {
    return await fn();
  } finally {
    release();
    if (LOCKS.get(key) === gate) LOCKS.delete(key);
  }
}

async function readEntries(jobId) {
  const res = await readState(jobId, HANDLING_FILE);
  return res.ok && Array.isArray(res.data?.entries) ? res.data.entries : [];
}

async function append(jobId, entry) {
  return withLock(jobId, async () => {
    const entries = await readEntries(jobId);
    entries.push(entry);
    await writeState(jobId, HANDLING_FILE, { entries });
    return { ok: true, count: entries.length };
  });
}

// 记录一次质检结论。target 形状（结构）：{ kind:"video"|"image", segment?, type?, types?:[], name?, names?:[] }
export async function recordQc(jobId, entry = {}) {
  if (!entry || entry.status === "pass") return { ok: true, skipped: true };
  return append(jobId, {
    kind: "qc",
    at: atOf(entry.at),
    agent: String(entry.agent || ""),
    segment: isSegIndex(entry.segment) ? parseSegIndex(entry.segment) : null,
    target: entry.target && typeof entry.target === "object" ? entry.target : null,
    targetLabel: String(entry.targetLabel || ""),
    status: String(entry.status || ""),
    summary: String(entry.summary || ""),
    escalations: Array.isArray(entry.escalations) ? entry.escalations : [],
  });
}

// 记录一次 call_media（出图/出片）。mediaKind ∈ image/video；ok=false 也记（"重出了但失败"同样是事实）。
export async function recordMedia(jobId, entry = {}) {
  const mediaKind = String(entry.mediaKind || "");
  if (mediaKind !== "image" && mediaKind !== "video") return { ok: true, skipped: true };
  return append(jobId, {
    kind: "media",
    at: atOf(entry.at),
    mediaKind,
    ok: entry.ok === true,
    segment: isSegIndex(entry.segment) ? parseSegIndex(entry.segment) : null,
    type: String(entry.type || ""),
    name: String(entry.name || ""),
    tier: String(entry.tier || ""),
    file: String(entry.file || ""),
    error: String(entry.error || "").slice(0, 200),
  });
}

const TYPE_LABELS = { character: "角色图", scene: "场景图", prop: "道具图", transition: "转场图" };

// 目标比对（**唯一实现**）：两个"目标"是不是同一个东西（质检 target / 重出 media / 总控裁决 about）。
// 逐字段比 kind/segment/type/name/tier；**缺字段＝不限**（老记录没写 tier 也能对上，向后兼容）。
// `types`（复数）在质检 target 与裁决 about 里都可能出现，**两边都要认**——
//   以前只认 target.types → 裁决 about={types:[...]} 永远匹配不上，导致"已裁决"的条目仍显示待处置。
function typeSet(x) {
  const out = Array.isArray(x?.types) ? x.types.filter(Boolean).map(String) : [];
  if (x?.type) out.push(String(x.type));
  return out;
}
function nameSet(x) {
  const out = Array.isArray(x?.names) ? x.names.filter(Boolean).map(String) : [];
  if (x?.name) out.push(String(x.name));
  return out;
}
function sameTarget(target, other) {
  if (!target || !other) return false;
  if (target.kind !== other.kind) return false;
  if (target.segment != null && other.segment !== target.segment) return false;
  if (target.tier && other.tier !== target.tier) return false;
  const tTypes = typeSet(target);
  const oTypes = typeSet(other);
  if (tTypes.length && oTypes.length && !tTypes.some((t) => oTypes.includes(t))) return false;
  if (target.type && other.type && other.type !== target.type) return false;
  const tNames = nameSet(target);
  const oNames = nameSet(other);
  if (tNames.length && oNames.length && !tNames.some((n) => oNames.includes(n))) return false;
  return true;
}
// media 记录（kind:"media"）→ 目标形状，好走同一个比对。
function mediaAsTarget(media) {
  return { kind: media?.mediaKind, segment: media?.segment, tier: media?.tier, type: media?.type, name: media?.name };
}
function mediaMatches(target, media) {
  return sameTarget(target, mediaAsTarget(media));
}

// 目标 → 人话短标（供客户端显示；不解读内容）。
export function targetLabel(target, segment) {
  if (!target) return segment != null ? `第 ${segment} 段` : "产物";
  if (target.kind === "video") {
    const tierName = target.tier === "draft" ? "草稿档" : (target.tier === "final" ? "正片" : "正片");
    return `第 ${target.segment ?? segment ?? "?"} 段${tierName}`;
  }
  const type = target.type || (Array.isArray(target.types) ? target.types.join("/") : "");
  const who = target.name || (Array.isArray(target.names) ? target.names.join("、") : "");
  return `${TYPE_LABELS[type] || type || "参考图"}${who ? `「${who}」` : ""}`;
}

// 唯一比对入口：把记录整理成可读处理链。
// ⚠️ tier（草稿档/正片档）2026-10-07 才进 target：此前 video 类 target 只有 {kind,segment}，
//   草稿档与正片档的质检记录**长得一模一样**，于是"草稿档判需修正"会被"正片重出"当成已满足。
//   现在按 tier 分开比对（老记录无 tier＝不限，仍能对上）。
export function buildChain(entries) {
  const list = Array.isArray(entries) ? entries : [];
  const qcs = list.filter((e) => e?.kind === "qc" && e?.status && e.status !== "pass");
  const medias = list.filter((e) => e?.kind === "media");
  const decisions = list.filter((e) => e?.kind === "decision");
  return qcs.map((qc, index) => {
    const after = medias.filter((m) => isAfter(m.at, qc.at) && mediaMatches(qc.target, m));
    const last = after.length ? after[after.length - 1] : null;
    const anyOk = after.some((m) => m.ok === true);
    // 总控显式裁决（唯一来源：record_decision）。**不解读内容**，只按"同一目标 + 时间在这条之后"取最后一条。
    const decided = decisions.filter((d) => isAfter(d.at, qc.at) && sameTarget(qc.target, d.about)).pop() || null;
    const detail = last
      ? (last.ok
        ? `已重出（${last.mediaKind === "video" ? `第 ${last.segment} 段${last.tier === "draft" ? "草稿档" : "正片"}出片` : (TYPE_LABELS[last.type] || "图") + (last.name ? `「${last.name}」` : "")}）`
        : `已尝试重出但失败（${last.error || "原因未记录"}）`)
      : "";
    return {
      // id 按追加顺序给（处理链只增不改）→ 稳定；总控据此调 record_decision。
      id: `qc-${index + 1}`,
      target: qc.target && typeof qc.target === "object" ? qc.target : null,
      segment: isSegIndex(qc.segment) ? parseSegIndex(qc.segment) : (qc.target?.segment ?? null),
      agent: String(qc.agent || ""),
      status: String(qc.status || ""),
      targetLabel: String(qc.targetLabel || targetLabel(qc.target, qc.segment)),
      summary: String(qc.summary || ""),
      verdictAt: String(qc.at || ""),
      escalations: (Array.isArray(qc.escalations) ? qc.escalations : []).map((e) => ({
        problem: String(e?.problem || ""), needs: String(e?.needs || ""), reason: String(e?.reason || ""),
      })),
      reout: {
        done: Boolean(last),
        ok: anyOk,
        count: after.length,
        at: last ? String(last.at || "") : "",
        detail,
      },
      decision: decided
        ? { decision: String(decided.decision || ""), reason: String(decided.reason || ""), at: String(decided.at || "") }
        : null,
      // 「还挂在总控那里」＝升级过、之后既没重出、也没裁决。只有 escalated 才算（fixed 是质检自己改好了，不用谁裁）。
      pending: String(qc.status || "") === "escalated" && !last && !decided,
    };
  });
}

// 读一个任务的处理链（没记录＝空数组，如实"没有"）。
export async function loadChain(jobId) {
  return buildChain(await readEntries(jobId));
}

// 记录总控的裁决（**唯一入口**）：按处理链给出的 id 定位那条"质检升级"，如实落盘。
// 为什么非要有这个记录：总控的裁决此前**只写在它自己那段话里**（日志文本），程序不知道、客户端无从显示——
//   用户看到的就只是 ⚠️「尚未重出」，**分不清"总控已裁决接受"和"根本没人管"**（2026-10-07 用户报障）。
// 口径：只认"待裁决"的条目；裁决必须带 reason（不写依据＝客户端只显示一个无理由的结论）。
// 拒绝一律如实（写明为什么 + 列出当前可选 id），不静默。
export async function decideById(jobId, { id = "", decision = "", reason = "" } = {}) {
  const want = String(id || "").trim();
  const verdict = String(decision || "").trim().toLowerCase();
  if (verdict !== "accept" && verdict !== "rerender") {
    return { ok: false, tool: "record_decision", error: `decision 只能是 accept（接受现状、不重出）或 rerender（要重出）；实际「${decision || "(空)"}」` };
  }
  if (!String(reason || "").trim()) {
    return { ok: false, tool: "record_decision", error: "裁决必须写 reason（依据）——不写依据，客户端只会显示一个无理由的结论" };
  }
  const chain = buildChain(await readEntries(jobId));
  const available = chain.filter((c) => c.pending).map((c) => c.id);
  const item = chain.find((c) => c.id === want);
  if (!item) return { ok: false, tool: "record_decision", error: `没有 id 为「${want || "(空)"}」的条目`, available };
  if (!item.pending) {
    const why = item.decision ? "已裁决过" : (item.reout?.done ? "之后已经重出过" : "不是 escalated（无需裁决）");
    return { ok: false, tool: "record_decision", error: `「${item.id}」（${item.targetLabel}）不是待裁决状态：${why}`, available };
  }
  const cleanReason = String(reason).trim().slice(0, 500);
  await append(jobId, { kind: "decision", at: nowIso(), about: item.target, decision: verdict, reason: cleanReason });
  return { ok: true, tool: "record_decision", id: item.id, targetLabel: item.targetLabel, decision: verdict, reason: cleanReason, note: verdict === "accept" ? "已记录：接受现状、不重出" : "已记录：要重出（程序不自动重出，需你发 call_media）" };
}

// 给总控看的【待裁决】事实（每轮刷新）：升级到它这里、既没重出、也没裁决的条目。
// 编号 id 由 buildChain 给（只增不改），总控据此裁决——**这是裁决唯一的落盘通道**。
export function pendingVerdictFactText(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return "";
  const lines = list.map((it) => {
    const needs = it.escalations.map((e) => e.needs).filter(Boolean).join("、") || "需你裁量";
    return `- ${it.id}｜${it.targetLabel}｜${it.agent} 判需修正（${it.verdictAt}）｜升级指向：${needs}｜${it.summary}`;
  });
  return `【待裁决（质检升级到你这里、你还没裁决的）共 ${list.length} 条】\n${lines.join("\n")}\n`
    + `【硬要求】上面**每一条都要裁决**，并调 {"tool":"record_decision","args":{"id":"<上面那个 id>","decision":"accept|rerender","reason":"依据"}} 记下来。`
    + `accept＝接受现状、不重出（reason 写清依据，如"模型细节还原限制不判失败"）；rerender＝要重出（**程序不自动重出**，你得自己发 call_media）。`
    + `**不调用的就一直挂在"待裁决"里**——用户会在客户端看到 ⚠️「尚未重出」，分不清是"你已裁决接受"还是"根本没人管"。`;
}


// 从总控的一批工具调用/结果里记录 call_media（**唯一映射**：args + result → media 记录）。
export async function recordMediaCall(jobId, args = {}, result = {}) {
  const kind = String(args?.kind || "").trim();
  if (kind !== "image" && kind !== "video") return { ok: true, skipped: true };
  if (result?.submittedOnly) return { ok: true, skipped: true }; // 只提交验证（未产出）不算重出
  if (result?.skipped) return { ok: true, skipped: true };       // worn/无提示词跳过＝没出图
  // 队列满＝**没提交**（不是内容失败）：不记进处理链，避免把"节点排队积压"当成"这段出片失败"去封期。
  if (result?.queueFull) return { ok: true, skipped: true };
  if (kind === "image") {
    const type = String(result?.type || args?.type || args?.target || "").split(/[:：]/)[0].trim();
    return recordMedia(jobId, { mediaKind: "image", ok: result?.ok === true, type, name: String(result?.name || args?.name || ""), file: String(result?.file || ""), error: String(result?.error || "") });
  }
  const segment = parseSegIndex(result?.segment ?? args?.segment ?? args?.index);
  return recordMedia(jobId, {
    mediaKind: "video", ok: result?.ok === true,
    segment: isSegIndex(segment) ? segment : null,
    tier: String(result?.tier || args?.tier || ""),
    file: String(result?.file || ""), error: String(result?.error || ""),
  });
}
