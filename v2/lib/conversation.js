// 对话（人 ↔ 总控）**消息级**会话（用户 2026-10-10 定）：唯一一份落盘 `conversation.jsonl`。
//
// 口径：
//   · 只有两方：**用户**与**总控**（其他子 agent 由总控去沟通，不在这里露面）。
//   · 用户说的话 → append(by:"user")，并**当场**作为总控输入（见 server.js 的 /directives：没在跑就立刻续跑）。
//   · 总控每轮的 `say` → append(by:"conductor")（见 conductor.js）。
//   · 程序只做结构（append/读），**不解读内容**。
import fs from "node:fs/promises";
import path from "node:path";
import { stateFile } from "./paths.js";

export const CONVERSATION_FILE = "conversation.jsonl";

function normalize(line) {
  try {
    const e = JSON.parse(line);
    if (!e || typeof e !== "object") return null;
    return { at: String(e.at || ""), by: String(e.by || ""), text: String(e.text || ""), round: Number(e.round) || 0 };
  } catch {
    return null;
  }
}

// 追加一条消息（JSONL，一行一条；坏行在读取时跳过）。
export async function appendMessage(jobId, { by, text, round = 0 } = {}) {
  const body = String(text || "").trim();
  if (!body) return { ok: false, error: "空消息" };
  const file = stateFile(jobId, CONVERSATION_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  const line = `${JSON.stringify({ at: new Date().toISOString(), by: String(by || "user"), text: body, round: Number(round) || 0 })}\n`;
  await fs.appendFile(file, line, "utf8");
  return { ok: true };
}

// 读会话（按时间顺序；只回最后 limit 条，避免长任务把整份读进内存）。
export async function readConversation(jobId, { limit = 500 } = {}) {
  const file = stateFile(jobId, CONVERSATION_FILE);
  let raw = "";
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return { ok: true, exists: false, count: 0, messages: [] };
  }
  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const messages = [];
  let badLines = 0;
  for (const l of lines) {
    const m = normalize(l);
    if (m) messages.push(m); else badLines += 1;
  }
  const total = messages.length;
  const tail = limit > 0 && total > limit ? messages.slice(total - limit) : messages;
  return { ok: true, exists: true, count: total, badLines, truncated: total > tail.length, messages: tail };
}
