// 只读助理（用户 2026-12-03；2026-12-04 升级为「能读进度、能指挥总控」）：
//   · 权限边界：**只读本任务目录 + 只能给总控发一条人工指令**（send_directive）。
//     不能改产物、不能改设置、不能跑工序、不能删任务；没有 run_command。
//   · 能自己读：read_file / list_dir / read_state / list_state / read_skill（全部只读，根收窄到当前任务目录）。
//   · 能看到思考与工具调用：askAgent 的 reasoning / toolCalls / usage 原样回给客户端（不再只回一段文本）。
//   · 对话历史独立落 data/_assistant/history.jsonl（含思考/工具/统计），不污染总控的 conversation.jsonl。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, DATA_DIR, jobDir } from "./paths.js";
import { askAgent } from "./agentSession.js";
import { loadSettings } from "./settings.js";
import { listJobs, summarizeJob } from "./jobList.js";
import { readState, listState } from "./state.js";
import { readFileTool, listDirTool, readSkillTool } from "./agentTools.js";
import { nowIso } from "./log.js";

const ASSISTANT_ID = "assistant";
const ASSISTANT_JOB = "_assistant";
const HISTORY_DIR = path.join(DATA_DIR, ASSISTANT_JOB);
const HISTORY_FILE = path.join(HISTORY_DIR, "history.jsonl");
// 工具轮数上限：够查几份产物，又不至于让一次问答无限打转。
const ASSISTANT_TOOL_ROUNDS = 6;

async function appendHistory(entry) {
  await fs.mkdir(HISTORY_DIR, { recursive: true });
  await fs.appendFile(HISTORY_FILE, `${JSON.stringify(entry)}\n`, "utf8");
}

async function readHistoryRows() {
  try {
    const text = await fs.readFile(HISTORY_FILE, "utf8");
    return text.split("\n").filter(Boolean).map((line) => {
      try { return JSON.parse(line); } catch { return null; }
    }).filter(Boolean);
  } catch {
    return [];
  }
}

export async function readAssistantHistory({ limit = 50 } = {}) {
  const rows = await readHistoryRows();
  return { ok: true, items: rows.slice(-Math.max(1, Math.min(500, Number(limit) || 50))) };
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

// 工具协议（拼进 system）：与子 agent 同一套 JSON tool_calls 协议，多一个 send_directive。
function assistantToolsDoc(jobId) {
  return [
    "【系统工具（只读 + 给总控发指令）】",
    "你有这些工具：read_file / list_dir / read_state / list_state / read_skill / send_directive。",
    `- 读类工具只能读**当前任务目录**${jobId ? `（data/${jobId}/）` : "（未选中任务时读不了，请让用户先选任务）"}。`,
    "- read_file {path}：读文本文件（如 story.txt / segments/2/prompt.h3.txt）。图片/视频等二进制读不了。",
    "- list_dir {path}：列目录。read_state {path}：读一份 JSON 产物。list_state（无参数）：列全部产物。",
    "- read_skill {name}：读一份拍法技能/规范正文（只读白名单）。",
    "- send_directive {text}：给**本任务总控**落一条人工指令（这是你唯一的写入口）：",
    "  · 任务没在跑 → 立即续跑并把这句带进本轮输入；正在跑 → 本轮结束后自动再起一轮。",
    "  · 只用于「让总控去做」的事（重做某段、改提示词、查某段为什么没过）；**不要**用它代替回答。",
    "  · 发出后要在回答里说明「已把什么指令发给总控」，不要假装是你自己改的。",
    "【怎么调用】要调工具时**只输出**：{\"tool_calls\":[{\"tool\":\"read_state\",\"args\":{\"path\":\"segments/2/refs.json\"}}]}（可一次多个，无参数也写 \"args\":{}）。",
    "程序会执行并把【工具结果】回给你；能回答时**只输出最终中文回答**，不要再带 tool_calls。",
  ].join("\n");
}

// 工具执行器：读类复用 agentTools（根收窄到当前任务），send_directive 由服务端注入（含续跑/唤醒）。
//   onTool：给流式通道用——开始/结束各发一条，客户端据此实时显示工具调用。
function assistantToolRunner({ jobId, onDirective, onTool }) {
  const id = String(jobId || "").trim();
  const scoped = id
    ? {
      jobId: id,
      fileRoot: jobDir(id),
      fileLabel: `本任务目录（data/${id}/）`,
      by: "assistant",
      agentScope: "assistant",
    }
    : null;
  const execute = async (tool, args) => {
    if (tool === "send_directive") {
      const text = String(args.text ?? args.directive ?? "").trim();
      if (!text) return { ok: false, tool, error: "指令内容不能为空" };
      if (!id) return { ok: false, tool, error: "没有选中任务：无法给总控发指令（请让用户先在客户端选中任务）" };
      if (typeof onDirective !== "function") return { ok: false, tool, error: "服务端没有接通指令通道（内部错误）" };
      const out = await onDirective(text);
      if (out?.ok === false) return { ok: false, tool, error: String(out?.error || "指令发送失败") };
      return {
        ok: true, tool, directive: String(out?.directive?.id || ""), running: out?.running === true,
        resumed: out?.resumed === true,
        note: String(out?.note || (out?.running ? "已送达总控：本轮/下一轮会据它调整" : "任务原本没在跑：已当场续跑并带上这句指令")),
      };
    }
    if (!scoped) {
      return { ok: false, tool, error: "没有选中任务：读类工具只能读当前任务目录（请先让用户选中任务）" };
    }
    if (tool === "read_file") return readFileTool(args, scoped);
    if (tool === "list_dir") return listDirTool(args, scoped);
    if (tool === "read_state") return readState(id, String(args.path ?? args.rel ?? ""));
    if (tool === "list_state") return listState(id);
    if (tool === "read_skill") return readSkillTool(args, scoped);
    return {
      ok: false, tool,
      error: `未知/不可用工具：${tool || "(空)"}（助理可用：read_file / list_dir / read_state / list_state / read_skill / send_directive）`,
    };
  };
  return async (call) => {
    const tool = String(call?.tool || "").trim();
    const args = call?.args && typeof call.args === "object" ? call.args : {};
    try { onTool?.({ phase: "start", tool, args }); } catch { /* 推送是旁路，不能带崩主流程 */ }
    let result;
    try {
      result = await execute(tool, args);
    } catch (error) {
      result = { ok: false, tool, error: String(error?.message || error) };
    }
    try {
      onTool?.({
        phase: "done", tool, args,
        ok: result?.ok !== false,
        error: result?.ok === false ? String(result?.error || "") : "",
        note: String(result?.note || ""),
      });
    } catch { /* 同上 */ }
    return result;
  };
}

// 统计（客户端展示用）：token / 缓存命中 / 轮数 / 输出速度 / 上下文占用。
// 口径如实：token 来自服务端 usage（没有就 0）；上下文按**字符近似**（与 agentSession 一致，非精确 tokenizer）。
function buildStats(out, startedAt, turns, ttftMs = 0) {
  const usage = out?.data?.usage || {};
  const session = out?.session || {};
  const prompt = Number(usage.prompt_tokens || 0);
  const completion = Number(usage.completion_tokens || 0);
  const cached = Number(usage.cached_tokens || 0);
  const elapsedMs = Math.max(0, Number(out?.elapsedMs || (Date.now() - startedAt)) || 0);
  const contextLimit = Number(session.contextChars || 0);
  const contextUsed = Number(session.turnCharsAfterTrim || 0);
  return {
    model: String(out?.data?.model || ""),
    finishReason: String(out?.data?.finishReason || ""),
    promptTokens: prompt,
    completionTokens: completion,
    cachedTokens: cached,
    totalTokens: prompt + completion,
    cacheHitRate: prompt > 0 ? cached / prompt : 0,
    outputTokensPerSec: elapsedMs > 0 ? completion / (elapsedMs / 1000) : 0,
    // TTFT＝从发出请求到**第一个字**（正文或思考）出现的毫秒数；没收到增量（对端不支持流式）就为 0。
    ttftMs: Math.max(0, Number(ttftMs) || 0),
    elapsedMs,
    turns,
    toolRounds: Number(session.toolRounds || 0),
    toolCallCount: Array.isArray(session.toolCalls) ? session.toolCalls.length : 0,
    reasoningChars: Number(out?.data?.reasoning?.length || 0),
    contextUsedChars: contextUsed,
    contextLimitChars: contextLimit,
    contextUsage: contextLimit > 0 ? contextUsed / contextLimit : 0,
  };
}

export async function askAssistant({ text = "", jobId = "", settings = null, onDirective = null, onStream = null, onTool = null, signal = null } = {}) {
  const startedAt = Date.now();
  const question = String(text || "").trim();
  if (!question) return { ok: false, error: "问题不能为空" };
  const s = settings || await loadSettings();
  const baseSystem = await fs.readFile(path.join(PROMPTS_DIR, "agents", "assistant.txt"), "utf8").catch(() => "");
  const system = `${baseSystem}\n\n${assistantToolsDoc(String(jobId || "").trim())}`;
  const facts = await buildFacts(s, jobId);
  const turns = (await readHistoryRows()).length + 1;
  // TTFT：第一个正文/思考增量到达的时刻（与是否转发给客户端无关，单独记）。
  let ttftMs = 0;
  const noteFirstToken = (delta) => {
    if (ttftMs > 0) return;
    if (!String(delta?.content || "") && !String(delta?.reasoning || "")) return;
    ttftMs = Math.max(1, Date.now() - startedAt);
  };
  const out = await askAgent(ASSISTANT_JOB, ASSISTANT_ID, {
    // 任务现状**只发本轮、不落盘**：每轮都会刷新（任务在跑，摘要一直变），落盘会几轮就把上下文撑爆。
    ephemeralFacts: facts,
    newFacts: [`【用户问题】\n${question}`],
    system,
    settings: s,
    // 客户端断开（关掉对话窗）→ 立刻停这一轮，不在后台空烧 token。
    signal,
    // 换会话键：system 只在会话首条写一次；改口径（说人话/工具协议）必须换键才会重新写入。
    // v4：旧的 v3 会话里堆了每轮 12k 的"任务现状"（已修成只发本轮），换新会话清掉历史包袱。
    sessionKey: "assistant-v4",
    // 流式优先：不少推理模型只在流式响应里给 reasoning（思考过程）；对端不支持 SSE 会自动回退非流式。
    stream: true,
    // 增量为正文/思考；既用来记 TTFT，也转发给客户端的进度通道。
    onStream: (delta) => {
      noteFirstToken(delta);
      if (typeof onStream === "function") onStream(delta);
    },
    // 只读工具 + send_directive（由服务端注入续跑/唤醒）；没有 write_file / run_command。
    toolRunner: assistantToolRunner({ jobId, onDirective, onTool }),
    toolRoundsMax: ASSISTANT_TOOL_ROUNDS,
    round: 1,
  });
  if (!out.ok) return { ok: false, error: String(out.error || "助理调用失败") };
  const answer = String(out.data?.text || "");
  const reasoning = String(out.data?.reasoning || "");
  const toolCalls = Array.isArray(out.session?.toolCalls) ? out.session.toolCalls : [];
  const stats = buildStats(out, startedAt, turns, ttftMs);
  await appendHistory({
    at: nowIso(), jobId: String(jobId || ""), question, answer,
    reasoning: reasoning.slice(0, 20000), toolCalls, stats,
  }).catch(() => {});
  return { ok: true, answer, reasoning, toolCalls, stats, jobId: String(jobId || "") };
}
