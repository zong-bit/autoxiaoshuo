// 当轮输入总预算 + 事实降级（**唯一一份实现**）——从 agentSession.js 拆出，只为守住单文件行数。
//
// 【口径，如实】单位一律**字符近似**（1 汉字 ≈ 1 token 的保守估计，**不是**精确 tokenizer 计数）。
// 阈值的**唯一解析处**仍是 settings.js → agentContext.js 的 resolveAgentLimits（本文件不解析设置）。
//
// 本模块只做**结构判定与搬运记账**，**不替 agent 判断内容好坏**：
//   · 总量 = system + 会话历史（含最新摘要） + 本轮新增事实（newFacts 拼接）。
//   · 事实降级只有一种自动手段：**内联全文 → 「结构摘要 + 落盘路径」**（仅对带 path 的事实）。
//     摘要只做结构统计（条数 / 字段名 / 类型），**不改写、不取舍内容**；省略一律**明写且留痕**，
//     并在事实文本里告诉 agent「完整内容请用 read_file 读取 <path>」。
//   · 降级后仍超上限 → 由调用方（askAgent）**如实停下并升级**（不硬发、不静默丢）。
//
// 事实项形状：字符串，或 { text, path }（path = 相对本任务目录的产物路径，如 "script.json"）。

export const FACT_SEPARATOR = "\n\n";

// 归一：字符串 / {text} / {text,path} / 其它对象（原样 JSON 化）；空的一律丢弃。
// 返回 [{ text, path }]。**保留调用方给的文本**（只 trim 首尾空白），保证小任务逐字节不变。
export function normalizeFactItems(raw) {
  const list = Array.isArray(raw) ? raw : [raw];
  return list
    .map((item) => {
      if (item && typeof item === "object" && !Array.isArray(item)) {
        const text = typeof item.text === "string" ? item.text : "";
        const path = typeof item.path === "string" ? item.path.trim() : "";
        return { text: text.trim(), path };
      }
      if (item == null) return { text: "", path: "" };
      if (typeof item === "string") return { text: item.trim(), path: "" };
      try {
        return { text: JSON.stringify(item), path: "" };
      } catch {
        return { text: String(item), path: "" };
      }
    })
    .filter((item) => item.text);
}

export function factItemsChars(items) {
  return (Array.isArray(items) ? items : []).reduce((sum, item) => sum + String(item?.text || "").length, 0);
}

// 本轮要拼进 user 消息的事实文本（唯一拼法；小任务与改动前逐字节一致）。
export function joinFactTexts(items) {
  return (Array.isArray(items) ? items : []).map((item) => String(item?.text || "")).join(FACT_SEPARATOR);
}

// 结构摘要（**只统计结构**，不解读/不改写内容）：条数 + 每项字段名（含 index 范围）+ 顶层键。
function clip(text, n) {
  const s = String(text || "");
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
function jsonSummary(parsed) {
  if (Array.isArray(parsed)) {
    const sample = parsed.find((x) => x && typeof x === "object" && !Array.isArray(x));
    const keys = sample ? Object.keys(sample) : [];
    const idx = parsed.map((x) => x?.index).filter((n) => typeof n === "number");
    const range = idx.length
      ? `；index 范围 ${idx.reduce((a, b) => Math.min(a, b), idx[0])}~${idx.reduce((a, b) => Math.max(a, b), idx[0])}`
      : "";
    return clip(`数组 ${parsed.length} 条${range}；每项字段：${keys.join("、") || "（非对象项）"}`, 800);
  }
  if (parsed && typeof parsed === "object") {
    const parts = Object.entries(parsed).slice(0, 40).map(([key, value]) => {
      if (Array.isArray(value)) return `${key}：${value.length} 条`;
      if (value && typeof value === "object") return `${key}：对象(${Object.keys(value).slice(0, 8).join("、")})`;
      return `${key}：${value === null ? "null" : typeof value}`;
    });
    return clip(`对象；${parts.join("；")}`, 800);
  }
  return `标量（${typeof parsed}）`;
}
// 从事实文本里抽出结构化摘要；文本不是 JSON（或解析失败）→ 返回 ""（如实说明无法结构摘要）。
export function structuralSummary(text) {
  const s = String(text || "");
  const i = s.indexOf("{");
  const j = s.indexOf("[");
  const at = i < 0 ? j : (j < 0 ? i : Math.min(i, j));
  if (at < 0) return "";
  try {
    return jsonSummary(JSON.parse(s.slice(at)));
  } catch {
    return "";
  }
}

// 单个事实的「摘要 + 路径」替换文本（含**如实省略说明**，明写可用 read_file 取全文）。
export function trimNotice(item) {
  const path = String(item?.path || "").trim();
  const chars = String(item?.text || "").length;
  const summary = structuralSummary(item?.text);
  return [
    `【已省略（按本轮输入预算，单位字符近似）：以下原文未内联，完整内容请用 read_file 读取 ${path}（相对本任务目录）】`,
    `原文约 ${chars} 字符；结构摘要：${summary || "（非结构化文本，未内联全文——全文见上述路径）"}`,
    "（这是程序按预算做的**结构性降级**：没有改写内容、也没有替你取舍；需要细节请 read_file 读取上述路径。）",
  ].join("\n");
}

// 按预算降级事实（**只换「内联全文 → 摘要+路径」，不丢事实本身**）：
//   · 未超预算 → 原样返回（items 引用不变，小任务零变化）。
//   · 超预算   → 只对**带 path** 的事实做替换；按「省下的字符数」从大到小尽量少地替换，直到落回预算内。
//   · 关掉开关（enabled=false）或没有任何可替换项 → 原样返回并标 exhausted。
// 返回 { items, trims, charsBefore, charsAfter, exhausted }；trims 每项＝{ path, omitted, charsBefore, charsAfter, omittedChars }。
export function trimFactsToBudget({ items, budgetChars, enabled = true }) {
  const list = Array.isArray(items) ? items : [];
  const charsBefore = factItemsChars(list);
  const limit = Number.isFinite(budgetChars) ? Math.max(0, Math.floor(budgetChars)) : 0;
  if (charsBefore <= limit) return { items: list, trims: [], charsBefore, charsAfter: charsBefore, exhausted: false };
  if (!enabled) return { items: list, trims: [], charsBefore, charsAfter: charsBefore, exhausted: true };

  // 先算出每个「带 path」事实替换后能省多少；按省得多者优先，尽量少替换。
  const candidates = [];
  list.forEach((item, index) => {
    if (!item?.path) return;
    const replaced = trimNotice(item);
    const saving = String(item.text).length - replaced.length;
    if (saving > 0) candidates.push({ index, replaced, saving, charsBefore: String(item.text).length, charsAfter: replaced.length });
  });
  candidates.sort((a, b) => (b.saving - a.saving) || (a.index - b.index));

  let total = charsBefore;
  const replaceAt = new Map();
  const trims = [];
  for (const c of candidates) {
    if (total <= limit) break;
    replaceAt.set(c.index, c.replaced);
    total -= c.saving;
    trims.push({
      path: list[c.index].path,
      omitted: `${list[c.index].path} 全文 → 摘要+路径`,
      charsBefore: c.charsBefore,
      charsAfter: c.charsAfter,
      omittedChars: c.saving,
    });
  }
  const out = list.map((item, index) => (replaceAt.has(index) ? { text: replaceAt.get(index), path: item.path } : item));
  return { items: out, trims, charsBefore, charsAfter: total, exhausted: total > limit };
}

// 超限时的**如实升级文本**：需要 / 上限 / 各部分占用 / 事实明细 / 可选出路（不硬发、不静默丢）。
export function overBudgetMessage({ agentId = "", systemChars = 0, historyChars = 0, facts = [], totalChars = 0, contextChars = 0 }) {
  const parts = (Array.isArray(facts) ? facts : [])
    .map((item, index) => ({ index, path: item?.path || "", chars: String(item?.text || "").length }))
    .sort((a, b) => b.chars - a.chars)
    .slice(0, 8)
    .map((p) => `#${p.index + 1}${p.path ? ` ${p.path}` : "（无路径）"}＝${p.chars} 字符`);
  return [
    `「${agentId}」本轮输入超出上下文上限，如实停下并升级（**未发送该请求**）：`,
    `需要 ${totalChars} 字符 / 上限 ${contextChars} 字符（单位＝字符近似，1 汉字 ≈ 1 token 的保守估计）。`,
    `各部分占用：system ${systemChars} + 会话历史（含摘要）${historyChars} + 本轮新增事实 ${factItemsChars(facts)}。`,
    parts.length ? `事实明细（按字符数降序，最多列 8 条）：${parts.join("；")}。` : "",
    "可选出路：① 让总控把大材料**分片**（只给当前要做的段 + 待裁决项 + 未完成段清单，而非全量）；"
      + "② 把产物落盘后用 read_file 按需读取（已带路径的事实会自动改成「摘要+路径」）；"
      + "③ 调大该 agent 的上下文上限（设置→上下文）。",
  ].filter(Boolean).join("\n");
}
