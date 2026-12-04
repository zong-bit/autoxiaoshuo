// 只读助理（用户 2026-12-03）：随时能问「现在什么情况 / 这段为什么没过 / 这个产物是什么」，
//   **权限硬限制为只读**——不挂任何工具（toolRunner=null），只喂任务事实，回答不落任何产物；
//   对话历史独立落 data/_assistant/history.jsonl，不污染总控的 conversation.jsonl。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, DATA_DIR } from "./paths.js";
import { askAgent } from "./agentSession.js";
import { loadSettings } from "./settings.js";
import { listJobs, summarizeJob } from "./jobList.js";
import { nowIso } from "./log.js";

const ASSISTANT_ID = "assistant";
const ASSISTANT_JOB = "_assistant";
const HISTORY_DIR = path.join(DATA_DIR, ASSISTANT_JOB);
const HISTORY_FILE = path.join(HISTORY_DIR, "history.jsonl");

async function appendHistory(entry) {
  await fs.mkdir(HISTORY_DIR, { recursive: true });
  await fs.appendFile(HISTORY_FILE, `${JSON.stringify(entry)}\n`, "utf8");
}

export async function readAssistantHistory({ limit = 50 } = {}) {
  try {
    const text = await fs.readFile(HISTORY_FILE, "utf8");
    const rows = text.split("\n").filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
    return { ok: true, items: rows.slice(-Math.max(1, Math.min(500, Number(limit) || 50))) };
  } catch {
    return { ok: true, items: [] };
  }
}

// 任务事实（只读）：列表 + 指定任务的摘要。不读产物正文、不暴露密钥。
async function buildFacts(settings, jobId) {
  const facts = [];
  try {
    const listed = await listJobs(settings, () => false);
    const rows = (listed?.jobs || []).map((j) => `- ${j.id}｜${j.name || "（未命名）"}｜${j.running === true ? "运行中" : (j.status || "未运行")}`);
    facts.push(`【任务列表（只读）】\n${rows.length ? rows.join("\n") : "（还没有任务）"}`);
  } catch (e) {
    facts.push(`【任务列表】读取失败：${String(e?.message || e)}`);
  }
  const id = String(jobId || "").trim();
  if (id) {
    try {
      const sum = await summarizeJob(id, settings, () => false);
      facts.push(`【任务 ${id} 摘要（只读）】\n${JSON.stringify(sum, null, 2).slice(0, 12000)}`);
    } catch (e) {
      facts.push(`【任务 ${id} 摘要】读取失败：${String(e?.message || e)}`);
    }
  }
  return facts;
}

export async function askAssistant({ text = "", jobId = "", settings = null } = {}) {
  const question = String(text || "").trim();
  if (!question) return { ok: false, error: "问题不能为空" };
  const s = settings || await loadSettings();
  const system = await fs.readFile(path.join(PROMPTS_DIR, "agents", "assistant.txt"), "utf8").catch(() => "");
  const facts = await buildFacts(s, jobId);
  const out = await askAgent(ASSISTANT_JOB, ASSISTANT_ID, {
    newFacts: [...facts, `【用户问题】\n${question}`],
    system,
    settings: s,
    sessionKey: "assistant",
    stream: false,
    // **只读**：不挂工具，模型无法改文件/跑工序/改设置。
    toolRunner: null,
    round: 1,
  });
  if (!out.ok) return { ok: false, error: String(out.error || "助理调用失败") };
  const answer = String(out.data?.text || "");
  await appendHistory({ at: nowIso(), jobId: String(jobId || ""), question, answer }).catch(() => {});
  return { ok: true, answer, jobId: String(jobId || "") };
}
