// 人工「介入」指令（**唯一一份**）：用户随时下达的一条指令 → 落盘 → **下一轮总控输入里真的带上**。
//
// 口径：
//   · 用户点「介入」写入一条指令（落 v2/data/<jobId>/directives.json）。
//   · 总控**每一轮**读未消费的指令，作为**新事实**注入它的输入，然后标记为已消费（记 consumedAt）。
//   · 任务没在跑时指令**先存着**，等「继续任务」起来后第一轮带上——不丢、不假装送达。
//   · 程序只做结构（落盘、读取、标记消费）；**指令内容照原文交 agent**，程序不替它理解。
import { readState, writeState } from "./state.js";

export const DIRECTIVES_FILE = "directives.json";

function normalize(data) {
  const items = Array.isArray(data?.items) ? data.items.filter((x) => x && typeof x === "object") : [];
  return items.map((x) => ({
    id: String(x.id || ""),
    text: String(x.text || ""),
    at: String(x.at || ""),
    by: String(x.by || ""),
    consumedAt: String(x.consumedAt || ""),
  }));
}

export async function listDirectives(jobId) {
  const res = await readState(jobId, DIRECTIVES_FILE);
  const items = res.ok ? normalize(res.data) : [];
  return { ok: true, exists: res.ok, items };
}

// 未消费（待总控处理）的指令。
export async function pendingDirectives(jobId) {
  const { items } = await listDirectives(jobId);
  return items.filter((d) => !d.consumedAt);
}

export async function addDirective(jobId, text, { by = "user" } = {}) {
  const body = String(text || "").trim();
  if (!body) return { ok: false, error: "指令内容不能为空" };
  const { items } = await listDirectives(jobId);
  const now = new Date().toISOString();
  const item = { id: `dir-${Date.now().toString(36)}-${items.length + 1}`, text: body, at: now, by: String(by || "user"), consumedAt: "" };
  await writeState(jobId, DIRECTIVES_FILE, { items: [...items, item] });
  return { ok: true, item, count: items.length + 1 };
}

// 标记已消费（总控把指令注入输入后调用）。按 id 标记；返回实际标记条数。
export async function consumeDirectives(jobId, ids) {
  const want = new Set((ids || []).map((x) => String(x)));
  if (!want.size) return { ok: true, consumed: 0 };
  const { items } = await listDirectives(jobId);
  const now = new Date().toISOString();
  let consumed = 0;
  const next = items.map((d) => {
    if (want.has(d.id) && !d.consumedAt) { consumed += 1; return { ...d, consumedAt: now }; }
    return d;
  });
  if (consumed) await writeState(jobId, DIRECTIVES_FILE, { items: next });
  return { ok: true, consumed };
}

// 事实文本（给总控的输入）：如实列出本轮要回答的用户对话消息（原文照列，不解读）。
// **对话口径**（用户 2026-10-10 定）：这不是"工单/指令"，是**人↔总控的对话**——
// 总控必须**先用人话直接回答**用户这句（回答他的问题、确认他的要求），再说明接下来做什么；
// 禁止只汇报进度、禁止答非所问、禁止把它当成"已知悉、下一轮处理"的留言。
export function directivesFactText(items) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return "";
  return "【频道：用户（这是**人**在对你说的话；**必须先用人话直接回答**，再干活；原文照列，不要曲解）】\n"
    + list.map((d) => `- [${d.at || "?"}] 用户说：「${d.text}」`).join("\n")
    + "\n（口径：这是**对话**，不是工单。你本轮 `say` 的**开头**必须用**人话直接回答**用户这句——"
    + "回答他的问题 / 确认他的要求 / 说明你为什么这么做；然后才说你接下来要做什么。"
    + "禁止只汇报进度、禁止答非所问、禁止当成「已知悉，下轮处理」的留言。"
    + "**没有这个频道时，不要对用户说话**——那种轮次你只是在处理 agent 结果。）";
}
