// Agent 持久会话（v2 唯一一份实现）：每个 agent 一个独立会话文件，
// `data/<jobId>/sessions/<id>.jsonl`，**append-only、跨轮累积、可续**，一行一条
// { role, at, text, meta? }，role ∈ {system,user,assistant,summary,fact}。
//
// 唯一入口 askAgent(jobId, id, { newFacts, system })：
//   · system **只在会话首条写一次**；之后只追加**新增事实**（调用方不再每轮重发整屏材料）。
//   · **会话去重**（2026-10-08 补，修 job-89980c 熔断）：材料是**每轮全量装配**的，而会话是累积的——
//     逐字相同、且此刻仍在本轮要发的历史里的事实**不再重复附带**（agent 在上文已逐字看到）；被摘要覆盖掉的照常附带。
//     否则材料每轮翻一倍，历史越滚越大，最终顶到上下文上限、发不出去 → 总控连续无进展熔断。
//   · **当轮输入总预算**（唯一判定在此；口径/降级实现见 agentBudget.js）：
//       本轮总量 = system + 会话历史（含最新摘要，按实际发出的 messages 计） + 本轮 newFacts 拼接。
//     判定顺序：① 总量 ≥ compressAt → 先让**该 agent 自己**写摘要压缩历史（不静默截断）；
//               ② 压缩后仍 ≥ contextLimit → 对**当轮 facts**做预算处理（内联全文 →「结构摘要 + 落盘路径」，
//                  只对带 path 的事实、只做结构搬运，省略一律明写 + 留痕）；
//               ③ 处理完仍 ≥ contextLimit → **如实停下并升级**（写清需要/上限/各部分占用），**不把超限请求发出去**。
//   · 上下文额度/压缩起点**按角色**从设置读（settings.js 的 resolveAgentLimits 是唯一解析处）：
//     导演（id="conductor"）用 conductor，子 agent 用 default，可按 agent id 覆盖。
//     【单位口径，如实】按**字符**近似（1 汉字 ≈ 1 token 的保守估计），**不是**精确 tokenizer 计数。
//   · 调用失败**如实返回**（ok:false, error），不伪造结果。
import fs from "node:fs/promises";
import path from "node:path";
import { sessionFile, stateFile } from "./paths.js";
import { nowIso, logEvent } from "./log.js";
import { callLlm, secondarySettings, probeLlmEndpoint, agentMatch, llmActiveCountFor, tryReserveLane } from "./llm.js";
// 本机 GPU 互斥：本机推理端（Strata）与 Blender/ComfyUI 不能同时吃本机 GPU（用户 2026-11-12）。
import { isLocalUrl, localGpuState, tryAcquireLocalGpu } from "./localGpu.js";
// 备用端点分流决策（纯函数，规则与单测见 lib/llmRouting.js / test/verify_llm_routing.mjs）。
import { shouldRouteSecondary, localGpuBusy, shouldUseExtra, KEEP_MAIN_AGENTS, isSameMachine } from "./llmRouting.js";
// 第一阶段闸门（用户 2026-11-14）：仍会记日志（材料就绪 / 本机 GPU 开工），
//   但 2026-11-16 起**不再**作为"之后不许用 +2"的开关：备用端按它自己那台的同机互斥，本机端按本机 GPU 是否空闲。
import { loadLlmSettings, loadAgentSettings, resolveAgentLimits, CONDUCTOR_AGENT_ID, loadSettings, llmNodesCompatView } from "./settings.js";
// 本机 ComfyUI 此刻是否真的在渲（采样缓存，不联网）：判断本机推理能不能用这块卡。
import { computeUtilization } from "./computeStats.js";
import { extractJson } from "./extractJson.js";
import { normalizeFactItems, factItemsChars, joinFactTexts, trimFactsToBudget, overBudgetMessage } from "./agentBudget.js";
import { jobSignal } from "./jobCancel.js";
import { listTasks } from "./background.js";
// 实时输出（纯内存尾部缓冲）：每次 LLM 请求开一个 turn，增量经 onStream 推进去（见 lib/liveOutput.js）。
import { beginTurn, pushDelta, endTurn } from "./liveOutput.js";

export const SESSION_ROLES = ["system", "user", "assistant", "summary", "fact"];

// **主端点"已决定走主端点、但还没被 callLlm 记进 lane"的请求数**（用户 2026-11-08 实障：
//   一轮同时发 2 个调用时，两条都在"lane.active 还是 0"的瞬间做判定 → 都判定"主端点空闲" →
//   两条都留主端点，3080 一直空着）。这里在**判定时同步 +1、请求结束 -1**，
//   同毫秒并发因此能看到彼此，"分一路出去"才是真的按负载。
const MAIN_DISPATCH = new Map();
// 【推理端失败通知】（用户 2026-11-11）：3080 备用端偶发内存错误/重启时，要把"请求失败"记成
//   一条 infra 问题（issues.ndjson），总控下一轮（或 5 分钟心跳）就能看到，不会只躺在日志里。
//   同端点 5 分钟内只记一条，避免失败风暴把台账刷满。
const INFRA_FAIL_AT = new Map();
function noteInfraFailure(jobId, endpoint, detail, extra = {}) {
  const ep = String(endpoint || "").trim();
  if (!ep) return;
  const key = `${jobId}|${ep}`;
  const last = INFRA_FAIL_AT.get(key) || 0;
  if (Date.now() - last < 5 * 60 * 1000) return;
  INFRA_FAIL_AT.set(key, Date.now());
  import("./issues.js").then(({ logIssue }) => logIssue(jobId, {
    kind: "infra",
    what: `推理端请求失败（${ep}）：${String(detail || "").slice(0, 160)}`,
    evidence: String(extra.evidence || "").slice(0, 800),
    fingerprint: `llm-endpoint-fail:${ep}`,
    phase: "llm",
  })).catch(() => {});
}
function mainKeyOf(jobId) { return `job:${jobId}`; }
function bumpMain(jobId, delta) {
  const key = mainKeyOf(jobId);
  MAIN_DISPATCH.set(key, Math.max(0, (MAIN_DISPATCH.get(key) || 0) + delta));
}
function pendingMain(jobId) { return MAIN_DISPATCH.get(mainKeyOf(jobId)) || 0; }

// 【备用端分流为什么没发生】记录（用户 2026-11-16）：只记**原因**，不改路由结果。
//   同一个 job 里原因没变就不重复记（否则 137 次主端点请求会刷 137 条一模一样的 route-skip）；
//   原因一变（例：从"主端点 0 路"变成"3080 自己那台在出片"）立刻再记一条。
//   顺手带上轮询状态（rrFlip / rrCount）：让人从日志一眼看出"这一次为什么走主/备"。
const ROUTE_SKIP_SEEN = new Map(); // `${jobId}|${scope}` → 上一次已记下的跳过原因（scope 区分备用端 / 额外端）
// 备用端（3080）↔ 本机端（Strata）在"两端都能接"时的机械交替计数（用户 2026-11-17）。
//   以前永远先给备用端，本机端只能捡空档（实测本机只有 21%、备用 83%）。纯计数，不按 agent 特化。
let AWAY_TURN = 0;
// **粘性路由**（用户 2026-11-18）：同一个 agent 连续几单留在同一端点，前缀缓存才命中。
//   以前每单都在"备用 / 本机"之间轮换 → 同一会话前缀全变 → 本机命中率只有 8%（主端点 99.2%）。
//   规则：某 agent 一旦落到某个 +2 端点，10 分钟内后续单优先继续用它；它忙了才换另一端。
const AWAY_STICKY_MS = 10 * 60 * 1000;
const AWAY_PREF = new Map(); // `${jobId}|${agent}` → { route, at }
function stickyRoute(jobId, agent) {
  const k = `${jobId}|${agent}`;
  const v = AWAY_PREF.get(k);
  if (v && Date.now() - v.at < AWAY_STICKY_MS) return v.route;
  if (v) AWAY_PREF.delete(k);
  return "";
}
function setSticky(jobId, agent, route) {
  AWAY_PREF.set(`${jobId}|${agent}`, { route, at: Date.now() });
}
async function logRouteSkipOnce(jobId, agent, round, reason, primaryLlm, rr = null, { scope = "", label = "备用端点没分流" } = {}) {
  const key = `${jobId}|${scope}`;
  const text = String(reason || "").trim();
  if (!text || ROUTE_SKIP_SEEN.get(key) === text) return;
  ROUTE_SKIP_SEEN.set(key, text);
  await logEvent(jobId, {
    type: "llm", agent, round, phase: "route-skip", ok: false,
    // route:true ＝"这只是路由说明，不是调用失败"（面板不据此判返工，见 pipelineStatus.isBadEvent）。
    route: true,
    endpoint: String(primaryLlm?.baseUrl || ""), model: String(primaryLlm?.model || ""),
    rrFlip: Boolean(rr?.flipped), rrCount: Math.max(0, Number(rr?.count) || 0),
    note: `${label}：${text}`,
  }).catch(() => {});
}

// 正在跑的出片任务 → 它**实际用的节点**（media.js 选中节点后补写了任务 meta 的 nodeId/nodeName/baseUrl）。
//   拿不到节点信息（旧任务 / 别的进程提交 / 还没选到节点）→ baseUrl 留空，由 llmRouting 按「不同机」处理。
async function runningRenderTargets(jobId) {
  const tasks = await listTasks(jobId, { kind: "cycle:render", status: "running" }).catch(() => []);
  return tasks.map((t) => ({
    taskId: String(t?.id || ""),
    segment: Number(t?.meta?.segment) || 0,
    tier: String(t?.meta?.tier || ""),
    nodeId: String(t?.meta?.nodeId || ""),
    nodeName: String(t?.meta?.nodeName || ""),
    baseUrl: String(t?.meta?.baseUrl || ""),
  }));
}

// 正在跑的 Blender 白模建模任务（`previs:model`）——本机 GPU 的第二类占用（cycle:render 之外）。
//   建模由子进程执行，但任务记录在 tasks/ 里，能查；用于本机推理端让路判断（见 llmRouting.localGpuBusy）。
async function runningModelTasks(jobId) {
  return listTasks(jobId, { kind: "previs:model", status: "running" }).catch(() => []);
}

// 一条会话的唯一合法形状；认不出（role 不在闭集 / text 空）返回 null。
export function normalizeEntry(raw) {
  if (!raw || typeof raw !== "object") return null;
  const role = String(raw.role || "").trim();
  if (!SESSION_ROLES.includes(role)) return null;
  const text = String(raw.text ?? "");
  if (!text) return null;
  const entry = { role, at: String(raw.at || "").trim() || nowIso(), text };
  if (raw.meta && typeof raw.meta === "object") entry.meta = raw.meta;
  return entry;
}

// 会话文本 → { entries, badLines }。坏行**如实列出**（第几行、什么错），不吞、也不堵住整条会话。
function parseSessionText(text) {
  const entries = [];
  const badLines = [];
  String(text).split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (!line) return;
    try {
      const entry = normalizeEntry(JSON.parse(line));
      if (entry) entries.push(entry);
      else badLines.push({ line: index + 1, error: "字段不合法（role 不在闭集 / text 为空）" });
    } catch (error) {
      badLines.push({ line: index + 1, error: `JSON 解析失败：${String(error?.message || error)}` });
    }
  });
  return { entries, badLines };
}

// 会话文件上限（用户 2026-10-26 实障）：总控会话涨到 2.3 MB、qc:segment 1.3 MB 后，
//   每轮在"读会话 + 压缩总结"上耗掉几分钟甚至卡死（日志停在 pending-verdicts / qc/start，连 llm/request 都发不出）。
//   这里做**结构裁剪**：超过上限就备份原文件、只保留最近 KEEP_ENTRIES 条继续用（事实都在 state/facts 里，不丢产物）。
const MAX_SESSION_BYTES = 600 * 1024;
const KEEP_ENTRIES = 80;

async function trimOversized(file) {
  const st = await fs.stat(file).catch(() => null);
  if (!st || st.size <= MAX_SESSION_BYTES) return false;
  const raw = await fs.readFile(file, "utf8");
  const lines = raw.split("\n").filter((l) => l.trim());
  if (lines.length <= KEEP_ENTRIES) return false;
  const keep = lines.slice(-KEEP_ENTRIES);
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  await fs.copyFile(file, `${file}.bak-${stamp}`).catch(() => {});
  await fs.writeFile(file, `${keep.join("\n")}\n`, "utf8");
  await fs.writeFile(`${file}.trimmed.json`, `${JSON.stringify({
    at: new Date().toISOString(), bytesBefore: st.size, entriesBefore: lines.length, kept: keep.length,
    backup: `${file}.bak-${stamp}`,
    note: "会话过大：已备份原文件并只保留最近若干条（避免每轮压缩卡死）",
  }, null, 2)}\n`, "utf8").catch(() => {});
  return true;
}

async function readSessionFile(file) {
  let text = "";
  try {
    await trimOversized(file).catch(() => false);
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { entries: [], badLines: [], missing: true };
    return { entries: [], badLines: [{ line: 0, error: `会话文件读失败：${String(error?.message || error)}` }], missing: false };
  }
  return { ...parseSessionText(text), missing: false };
}

export async function readSession(jobId, agent) {
  const read = await readSessionFile(sessionFile(jobId, agent));
  return { entries: read.entries, badLines: read.badLines, missing: read.missing };
}

// 追加一条：不合法 → { ok:false }；写失败 → { ok:false, error }（不静默当成功）。
export async function appendSession(jobId, agent, entry) {
  const normalized = normalizeEntry(entry);
  if (!normalized) return { ok: false, error: "会话条目不合法（role/text 缺失或 role 不在闭集）" };
  const file = sessionFile(jobId, agent);
  try {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(normalized)}\n`, "utf8");
    return { ok: true, entry: normalized, persisted: true };
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}

// 会话 → LLM messages（不含 system）。summary 只取**最新那一条**（它覆盖之前的全部条目，
// 是 agent 自己压的，不是程序截断的）。
export function deriveMessages(entries) {
  const convo = (Array.isArray(entries) ? entries : []).filter((entry) => entry.role !== "system");
  let start = 0;
  let summaryText = "";
  for (let i = convo.length - 1; i >= 0; i -= 1) {
    if (convo[i].role === "summary") {
      summaryText = convo[i].text;
      start = i + 1;
      break;
    }
  }
  const messages = [];
  if (summaryText) messages.push({ role: "user", content: `【历史摘要（由该 agent 自己压缩）】\n${summaryText}` });
  for (let i = start; i < convo.length; i += 1) {
    const entry = convo[i];
    if (entry.role === "summary") continue;
    messages.push({
      role: entry.role === "assistant" ? "assistant" : "user",
      content: entry.role === "fact" ? `【事实】${entry.text}` : entry.text,
    });
  }
  return messages;
}

export function conversationEntries(entries) {
  return (Array.isArray(entries) ? entries : []).filter((entry) => entry.role !== "system");
}

export function sessionChars(entries) {
  return (Array.isArray(entries) ? entries : []).reduce((sum, entry) => sum + String(entry?.text || "").length, 0);
}

// 本轮**实际要发出去的对话历史**的字符数（唯一口径）：按 deriveMessages 的真实 messages 计
//（只含最新摘要 + 摘要之后的尾部），而不是"会话文件里全部条目之和"——后者把已被摘要覆盖的旧条目也算进去了。
export function messagesChars(entries) {
  return deriveMessages(entries).reduce((sum, message) => sum + String(message?.content || "").length, 0);
}

const SUMMARY_INSTRUCTION =
  "【请你自己压缩】把上面的全部对话（含你之前写过的摘要）压缩成一段中文摘要："
  + "保留已下达的指令与已拍板的决定、已完成/未完成的动作与各自结论、待办与未决问题、"
  + "以及后面继续推进必须记住的事实。只写结论与事实，不要写思考过程。"
  + '只输出 JSON：{"summary":"摘要文本"}';

// 自压缩：**同一 system、同一会话历史**，把压缩指令**追加在最后一条** user 上，取回 {summary}。
// 【缓存口径】指令加在**结尾**，所以这次请求的前缀＝system + 会话历史——与**上一轮主请求逐字相同的前缀**，
//   前缀缓存（KV/热缓存）能整段命中；若把指令插在中间，前缀就变了，等于要求模型重新加载整个上下文。
const SUMMARY_RETRY_INSTRUCTION =
  "上一轮你没有按格式返回摘要（可能误发了工具调用）。这一次**不要调用任何工具**，"
  + '只输出一行 JSON：{"summary":"摘要文本"}';

async function selfSummarize({ system, entries, llmSettings, maxTokens, signal }) {
  let raw = "";
  let lastError = "";
  // 模型偶发把压缩请求回成 tool_calls（实测 4 次）→ 首次不成形状时**只重试一次**并明确禁止调用工具；
  // 再失败才由 rollingSummarize 走结构摘要兜底。
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    try {
      const instruction = attempt > 1 ? `${SUMMARY_INSTRUCTION}\n\n${SUMMARY_RETRY_INSTRUCTION}` : SUMMARY_INSTRUCTION;
      const messages = [...deriveMessages(entries), { role: "user", content: instruction }];
      const out = await callLlm({
        system,
        messages,
        settings: llmSettings,
        maxTokens: Math.max(1024, Number(maxTokens) || 0),
        signal,
        // 会话压缩＝机械活，不进思考白名单（省时间；见 llm.js reasoningEnabled）。
        agent: "summarize",
      });
      raw = String(out?.text || "");
      const parsed = extractJson(raw);
      const summary = String(parsed?.summary ?? "").trim();
      if (summary) return { ok: true, summary };
      // 【为什么不能只写"返回空摘要"】能走到这里＝模型**真的回了可解析的 JSON**（否则 extractJson 已经抛错，
      // 走的是下面的 catch）。所以这一句必须把"JSON 长什么样"带回日志，否则事后根本查不出是字段名不合还是真没输出。
      const keys = parsed && typeof parsed === "object" && !Array.isArray(parsed) ? Object.keys(parsed) : [];
      const shape = Array.isArray(parsed) ? `数组（${parsed.length} 项）`
        : parsed === null ? "null"
          : `对象，字段＝${keys.join("、") || "（无）"}`;
      lastError = `自压缩没有给出可用的 summary：${shape}${keys.includes("summary") ? "（summary 字段在，但值为空）" : ""}；原样开头＝${raw.slice(0, 200)}`;
    } catch (error) {
      const message = String(error?.message || error);
      lastError = raw ? `${message}；原样开头＝${raw.slice(0, 200)}` : message;
    }
  }
  return { ok: false, error: lastError };
}

// —— 滚动压缩（2026-10-20）——
// 为什么不能"整段历史一次让模型摘要"：历史本身已超上限时，这个压缩请求**根本发不出去**，
//   而压缩又是唯一出路 → 死锁（实测 enrich：历史 165,710 + system 19,717 > 128,000，连续失败）。
// 做法：按预算把历史切块（每块都保证能发出去），块 i 的输入＝前一段摘要 + 本块；逐块滚动。
//   任何一块模型摘要失败 → 该块退化为**结构摘要**（只记 角色/工具/产物路径/长度，不解读内容），
//   原文仍留在 sessions/<id>.jsonl 里，可追溯、可 read_session 取回。
const ROLLUP_MIN_BUDGET = 8000;
const DIGEST_MAX_CHARS = 8000;

function sliceEntriesForBudget(entries, budgetChars) {
  const budget = Math.max(2000, Math.floor(Number(budgetChars) || 0));
  const slices = [];
  let current = [];
  let used = 0;
  const flush = () => { if (current.length) { slices.push(current); current = []; used = 0; } };
  for (const entry of entries) {
    const text = String(entry?.text || "");
    if (!text) { current.push(entry); continue; }
    if (text.length > budget) {
      flush();
      const parts = Math.ceil(text.length / budget);
      for (let i = 0; i < parts; i += 1) {
        slices.push([{ ...entry, text: `【原文片段 ${i + 1}/${parts}】\n${text.slice(i * budget, (i + 1) * budget)}` }]);
      }
      continue;
    }
    if (used + text.length > budget) flush();
    current.push(entry);
    used += text.length;
  }
  flush();
  return slices;
}

function structuralDigest(entries, maxChars = DIGEST_MAX_CHARS) {
  const lines = [];
  let used = 0;
  let omitted = 0;
  for (const entry of entries) {
    const len = String(entry?.text || "").length;
    if (!len) continue;
    const at = String(entry?.meta?.at || entry?.at || "").slice(0, 19);
    const tool = String(entry?.meta?.tool || "").trim();
    const path = String(entry?.meta?.path || "").trim();
    const line = `- ${at ? `${at} ` : ""}${entry?.role || "?"}${tool ? `/${tool}` : ""}${path ? ` → ${path}` : ""}（${len} 字符）`;
    if (used + line.length > maxChars) { omitted += 1; continue; }
    lines.push(line);
    used += line.length + 1;
  }
  if (omitted) lines.push(`- （更早 ${omitted} 条未展开；原文仍在会话文件里，可用 read_session 取）`);
  return `【结构化压缩：模型摘要不可用，程序只记「角色/工具/产物路径/长度」，不解读内容】\n${lines.join("\n")}`;
}

async function rollingSummarize({ system, entries, llmSettings, maxTokens, signal, backendChars }) {
  const convo = conversationEntries(entries);
  if (!convo.length) return { ok: true, summary: "", covered: 0, parts: 0, structural: false, failures: [] };
  const budget = Math.max(ROLLUP_MIN_BUDGET, Math.min(40000, Math.floor((Number(backendChars) || 256000) * 0.35)));
  const slices = sliceEntriesForBudget(convo, budget);
  let summary = "";
  let structural = false;
  const failures = [];
  for (const slice of slices) {
    const partInput = [];
    if (summary) partInput.push({ role: "summary", text: summary, meta: {} });
    partInput.push(...slice);
    const result = await selfSummarize({ system, entries: partInput, llmSettings, maxTokens, signal });
    if (result.ok) { summary = result.summary; continue; }
    structural = true;
    failures.push(result.error);
    const digest = structuralDigest(slice);
    summary = summary ? `${summary}\n\n${digest}` : digest;
  }
  // 摘要本身也要能发出去：过长时保留最近的部分，并如实写明省略（结构化处理，不改写内容）。
  if (summary.length > 24000) {
    summary = `【摘要过长，只保留最近部分；更早摘要已省略】\n${summary.slice(-20000)}`;
  }
  return { ok: Boolean(summary), summary, covered: convo.length, parts: slices.length, structural, failures };
}

// —— 工具结果上限（2026-10-20 用户定：真正该限制的是**工具返回结果**）——
// 单条 8000 字符、单轮合计 16000 字符；超了只保留开头并给出"怎么用更小范围重读"，
// 避免一次 read_state / 大表把会话历史直接撑爆（这是子 agent 历史失控的根因）。
const TOOL_RESULT_ITEM_CAP = 8000;
const TOOL_RESULT_ROUND_CAP = 16000;

// 导出给测试（只测结构，不触发 LLM）。
export { sliceEntriesForBudget, structuralDigest, buildToolResultText };

function buildToolResultText(results, round) {
  const items = [];
  const truncated = [];
  let used = 0;
  for (const item of results) {
    let result = item.result;
    let text;
    try { text = JSON.stringify(result); } catch { text = String(result); }
    if (!text) text = "";
    if (text.length > TOOL_RESULT_ITEM_CAP) {
      truncated.push({ tool: item.tool, originalChars: text.length });
      result = {
        ok: result?.ok !== false,
        tool: result?.tool || item.tool,
        truncated: true,
        originalChars: text.length,
        preview: text.slice(0, 1200),
        note: `结果过长（原文 ${text.length} 字符 > 单条上限 ${TOOL_RESULT_ITEM_CAP}），只保留开头；`
          + "请用更小的范围重读（read_file 带 offset/limit、read_state 带 path、read_log/read_session 带 tail/limit）",
      };
    }
    const chunk = JSON.stringify({ tool: item.tool, ok: item.ok, result });
    if (used + chunk.length > TOOL_RESULT_ROUND_CAP) {
      items.push({
        tool: "(round-truncated)", ok: true,
        result: { ok: true, note: `本轮余下 ${results.length - items.length} 条工具结果因合计超过 ${TOOL_RESULT_ROUND_CAP} 字符未展开；请缩小范围重试` },
      });
      break;
    }
    items.push({ tool: item.tool, ok: item.ok, result });
    used += chunk.length;
  }
  return { text: `【工具结果（第 ${round} 轮；已由程序执行）】\n${JSON.stringify(items)}`, truncated };
}

// —— 唯一入口 ——
export async function askAgent(jobId, agent, {
  newFacts = [],
  // **只发本轮、不落盘的事实**（2026-12-05）：助理每轮都会带一份"任务最新摘要"，
  //   如果当普通 newFacts 落进会话，几轮以后历史里全是一份份旧摘要（实测 153KB/几轮），上下文暴涨。
  //   这类"每轮都会刷新的现状"只进当轮 messages，不写进会话；问答本身照常累积。
  ephemeralFacts = [],
  system = "",
  settings = null,
  signal = null,
  maxTokens = 0,
  // 流式默认开启（工作台要看到"这一轮正在写什么"）；传 false 可关掉（保留给需要纯非流式的调用方）。
  stream = true,
  onStream = null,
  round = 0,
  images = [],
  toolRunner = null,
  toolRoundsMax = 0,
  // 会话键（2026-11-03）：同一个 agent 并行处理**多个对象**（例：三场白模同时建模）时，
  //   默认共用一份会话 → 模型会读到别场的历史，把别场的坐标/字段名带进来（实测 job-c47d50：
  //   15 次布局回复里 3 个场景交错在一份文件里，字段名 items/boxes 来回漂）。
  //   给了 sessionKey 就按它分文件，日志里的 agent 身份仍用原 id（分组/技能映射不受影响）。
  sessionKey = "",
} = {}) {
  // 取消任务要**立刻停**（用户 2026-10-26）：没显式给 signal 的调用（后台单步/子 agent）一律挂本任务的取消信号。
  if (!signal) signal = jobSignal(jobId);
  const startedAt = Date.now();
  // 2026-12-03：统一成 llm.nodes 后，先用兼容视图翻译成旧路由认识的形状（primary 字段 + extra）；
  //   没有 nodes 的旧配置/单测原样返回，行为不变。
  const primaryLlm = llmNodesCompatView(settings?.llm || await loadLlmSettings());
  const agentSettings = settings?.agent || await loadAgentSettings();
  const id = String(agent || "").trim();
  if (!id) throw new Error("askAgent 缺少 agent id");
  // **按 agent 选端点**（2026-11-08）：备用端点（单槽、和 ComfyUI 互斥）只接名单里的 agent；
  //   忙的时候**不排队**——探测到占用就这一轮直接走主端点（用户口径：不要排队，直接发另一个端点）。
  const secCfg = primaryLlm?.secondary && primaryLlm.secondary.enabled === true ? primaryLlm.secondary : null;
  // **同一台机器上的 ComfyUI 地址**（按 host 匹配 compute.nodes）：那台 GPU 只有一块，
  //   ComfyUI 一开跑就不该再往里塞 LLM 请求（用户 2026-11-08：两个节点并发全速不现实）。
  let secComfyUrl = "";
  if (secCfg) {
    let nodes = Array.isArray(settings?.compute?.nodes) ? settings.compute.nodes : [];
    if (!nodes.length) {
      try { nodes = (await loadSettings()).compute?.nodes || []; } catch { nodes = []; }
    }
    let secHost = "";
    // 只比 **hostname**（端口不同：LLM 8090 / ComfyUI 8188 是同一台机器）。
    try { secHost = new URL(String(secCfg.baseUrl || "")).hostname; } catch { secHost = ""; }
    const hit = secHost && nodes.find((n) => {
      try { return new URL(String(n?.baseUrl || "")).hostname === secHost && n?.enabled !== false; } catch { return false; }
    });
    if (hit) secComfyUrl = String(hit.baseUrl || "");
  }
  // **备用端点的分流＝程序按负载机械判断，不需要点名**（用户 2026-11-08：
  //   「这个不应该要总控指定吧……机械程序判断就可以了」）。
  //   规则只有两条，全是结构事实：
  //   ① 总控与上下文压缩永远留主端点（它是串起整条线的脑子，且要前缀缓存）；
  //   ② 其余任何 agent：主端点**已经有请求在飞**（≥ dynamic.minMainActive，默认 1）且备用端点此刻空闲
  //      → 把这一路分过去。备用端点单槽、抢不到就留主端点（不排队）。
  //   **两端都空闲时轮询**（用户 2026-11-16）：主端点 0 路、备用端也空闲 → 主/备交替，别让备用端一直闲着。
  const KEEP_MAIN = KEEP_MAIN_AGENTS;
  let llmSettings = primaryLlm;
  let routedSecondary = false;
  let routeReason = "";
  // 这次分流的轮询状态（日志用：rrFlip / rrCount，见 lib/llmRouting.js）。
  let routeRr = null;
  // **同机互斥**（用户 2026-11-16 纠正）：出片与 LLM 抢的是**同一台机器**的 GPU——
  //   4080 在渲片不影响 3080 的 LLM；只有备用端点**自己那台**在出片时才让它让路。
  //   渲染任务实际用的节点由 media.js 选中节点后补写进任务 meta（见 background.setTaskMeta）。
  //   拿不到节点信息（旧任务 / 别的进程提交 / 还没选到节点）→ baseUrl 为空，按「不同机」处理（不阻止备用端）。
  const hasExtraCfg = Array.isArray(primaryLlm?.extra) && primaryLlm.extra.some((e) => e && e.enabled === true);
  const renderTargets = (secCfg || hasExtraCfg)
    ? await runningRenderTargets(jobId)
    : [];
  // **本机 GPU 忙不忙**（用户 2026-11-16）：三类占用任一成立即忙——① 本机出片（cycle:render）、
  //   ② Blender 白模建模（previs:model，子进程执行但任务记录在）、③ 本机 GPU 闸门被 ComfyUI/Blender 占着。
  //   远端节点在渲不算本机忙。本机推理端（Strata）按这个判断「空闲就用、有活就让路」。
  const modelTasks = hasExtraCfg ? await runningModelTasks(jobId) : [];
  const gpu = localGpuState();
  const localRenderTargets = renderTargets.filter((t) => String(t?.baseUrl || "").trim() && isLocalUrl(t.baseUrl));
  // **本机推理端改看"真占用"，不再看"有出片任务在跑"这种一整段都成立的粗口径**（用户 2026-11-17）：
  //   ① GPU 闸门被谁占着；② 本机 ComfyUI 此刻真的有 running>0 的任务（含进程重启前提交、仍在渲的孤儿任务）。
  //   **Blender 在排队不再算"忙"**（用户 2026-11-17 复查：本机 LLM 只有 21%、主端点 87%——Blender 一直有活排队，
  //   于是本机推理永远轮不到）。Blender 的等待由闸门 FIFO 保证：推理这一轮结束、release 立刻把卡交给排队的 Blender，
  //   不存在"推理把 Blender 饿死"。ComfyUI 例外——它一单要渲几分钟、中途不能打断，所以仍整单让路。
  let comfyLiveBusy = false;
  try {
    const u = computeUtilization(settings, jobId);
    comfyLiveBusy = (Array.isArray(u?.nodes) ? u.nodes : [])
      .some((n) => isLocalUrl(n?.baseUrl) && n?.current?.busy === true);
  } catch { /* 采样缓存不可用就当不忙：闸门本身仍会拦住并发 */ }
  const localBusy = Boolean(String(gpu.holder || "").trim()) || comfyLiveBusy || Boolean(gpu.reserved);
  // 日志用：说清本机到底在忙什么（只用于 route-skip 的一句话，不影响判定）。
  const localBusyWhy = gpu.holder === "blender"
    ? "Blender 正在渲白模"
    : gpu.holder === "comfy"
      ? "本机出片在跑"
      : gpu.holder === "llm"
        ? "本机推理上一轮还没结束"
        : gpu.reserved
          ? `本机出片已预约 GPU（${gpu.reserved.kind}）`
          : comfyLiveBusy
            ? "本机 ComfyUI 正在渲（running>0）"
            : "";
  // **第一阶段闸门不再卡任何端点**（用户 2026-11-16）：
  //     3080 是另一台机器（同机互斥按它自己那台判）；本机 Strata 改看本机 GPU 是否空闲（localBusy）。
  //     闸门本身仍会记日志（llmPhase.js），但不再作为"之后不许用 +2"的开关。
  const localComfyUrl = (Array.isArray(settings?.compute?.nodes) ? settings.compute.nodes : [])
    .map((n) => String(n?.baseUrl || ""))
    .find((u) => u && isLocalUrl(u)) || "";
  // 主端点负载＝**lane 里真正在飞的** + **已决定走主端点、还没发出的**（同毫秒并发看不到后者）。
  //   +2（备用 / 额外端）都只在"主端点已经有活"时才分过去，不做"唯一一路被塞进慢端"的事。
  const minMainActive = Math.max(1, Number(secCfg?.dynamic?.minMainActive) || 1);
  const mainActive = llmActiveCountFor(primaryLlm) + pendingMain(jobId);
  // **第一阶段闸门不再卡备用端**（用户 2026-11-16：「4 并发但 3080 仍空闲」）：
  //   3080 是另一台机器，与本机 GPU 出片无关；它自己那台在出片时由 shouldRouteSecondary 的同机互斥挡住。
  //   第一阶段闸门现在只用于日志/记录，不再作为"之后不许用 +2"的开关。
  if (secCfg && secCfg?.dynamic?.enabled !== false && !agentMatch(KEEP_MAIN, id)) {
    const secActive = llmActiveCountFor(secCfg);
    // 用户 2026-11-09 实障：14:16 之后 3080 的 LLM 一次都没被用过——当时**没有出片在跑**、
    //   主端点的 LLM 调用是串行的（同时只有 0~1 路），旧规则要求"主端点已压满"才分流，于是永远轮不到它。
    // **2026-11-11 修正**：备用端点只当"第 5 个槽位"用——主端点**已经有请求在飞**（≥ minMainActive）
    //   且备用空闲时才分过去；主端点 0 路时**留在主端点**（否则唯一一路也被塞进单槽备用端，
    //   主端点 4 路全闲、整体只有一路在跑——用户实障："又只有一路 LLM 在跑，还是备用节点"）。
    // **2026-11-16 修正**：出片互斥改成**同机**（见 llmRouting.js）——4080 在渲不再封死 3080。
    // **2026-11-16 追加**：两端都空闲（主端点 0 路）时按进程级计数器轮询主/备，备用端不再一直闲着。
    const decision = shouldRouteSecondary({
      secondaryEnabled: true,
      secondaryHost: String(secCfg.baseUrl || ""),
      renderTargets,
      mainActive,
      minMainActive,
      secActive,
      agent: id,
    });
    if (decision.route) {
      // **3080 与本机端轮流**（用户 2026-11-17 复查：本机 LLM 只有 21%、主/备用 87%/83%）：
      //   两端都能接时，以前永远先给备用端，本机端只能捡"备用端正好满"的空档。
      //   这里用进程级计数机械交替（第 1 单备用、第 2 单本机……），不按 agent 特化；
      //   本机 GPU 忙（Blender 真在渲 / ComfyUI 在渲）时不让，照旧走备用端。
      const sticky = stickyRoute(jobId, id);
      const extraUsable = hasExtraCfg && !localBusy;
      // 粘在本机 → 这一单继续给本机；粘在备用 → 照常给备用；没有偏好才机械交替（兜底）。
      const giveToExtra = extraUsable && (sticky === "extra"
        || (!sticky && ((AWAY_TURN = (AWAY_TURN + 1) % 2) === 0)));
      const secSettings = giveToExtra ? null : secondarySettings(primaryLlm);
      if (secSettings) {
        llmSettings = secSettings;
        routedSecondary = true;
        setSticky(jobId, id, "secondary");
        routeRr = decision.rr || null;
        routeReason = `${decision.reason}（这次是「${id}」）`;
        // 又能分过去了 → 下次"为什么没分"重新记一条，别被上一次的原因挡着（备用端 / 额外端各记各的）。
        ROUTE_SKIP_SEEN.delete(`${jobId}|`);
        ROUTE_SKIP_SEEN.delete(`${jobId}|extra`);
      } else if (giveToExtra) {
        // 这一单留给本机端：不分给备用端，下面 extra 分支会接过去。
        await logRouteSkipOnce(jobId, id, round, "这一单轮给本机推理端（主端点已在跑、本机 GPU 空闲）", primaryLlm, decision.rr);
      }
    } else {
      // 分流被跳过也留一句实话（phase=route-skip）：同一个原因只记一次，原因变了立刻再记。
      await logRouteSkipOnce(jobId, id, round, decision.reason, primaryLlm, decision.rr);
    }
  }
  // **额外推理端**（用户 2026-11-12）：本机 Strata 与 3080 一起用。
  //   **2026-11-16 改**：不再受第一阶段闸门限制——只要**本机 GPU 空闲**就用（用户：「只要本机 GPU 没在跑，就把本机推理也用上」）；
  //   本机有出片 / Blender 白模建模 / GPU 闸门被占 → 立刻让路（硬口径）。单槽（maxConcurrency）与探测 / 冷却沿用原有流程。
  let awayCfg = routedSecondary ? secCfg : null;
  let routePhase = "route-secondary";
  let extraSkipReason = "";
  if (!routedSecondary && Array.isArray(primaryLlm?.extra) && mainActive >= minMainActive) {
    for (const e of primaryLlm.extra) {
      if (!e || e.enabled !== true) continue;
      const baseUrl = String(e.baseUrl || "").trim();
      const model = String(e.model || "").trim();
      if (!baseUrl || !model) continue;
      const list = Array.isArray(e.agents) && e.agents.length ? e.agents : ["*"];
      if (!agentMatch(list, id) || agentMatch(KEEP_MAIN, id)) continue;
      const merged = { ...primaryLlm, ...e };
      delete merged.secondary;
      delete merged.extra;
      delete merged.nodes;
      merged.maxConcurrency = Math.max(1, Number(e.maxConcurrency) || 1);
      merged.timeoutMs = Math.max(1000, Number(e.timeoutMs) || Number(primaryLlm.timeoutMs) || 600000);
      merged.role = "extra";
      // **同机互斥（2026-12-03 统一口径）**：这个额外端那台机器自己有出片任务在跑 → 跳过。
      //   旧逻辑只检查了「本机」额外端，远端额外端会照样塞过去抢 GPU。
      const sameHostRender = (Array.isArray(renderTargets) ? renderTargets : [])
        .find((t) => String(t?.baseUrl || "").trim() && isSameMachine(t.baseUrl, baseUrl));
      if (sameHostRender) {
        extraSkipReason = `出片任务落在额外推理端「${String(e.name || baseUrl)}」那台机器上 → 不让 LLM 抢 GPU，这次走主端点`;
        continue;
      }
      // 本机端点：本机 GPU 忙（出片 / Blender 建模 / 闸门被占）→ 让路；远端额外端不受本机 GPU 影响。
      //   单槽占用（active ≥ maxConcurrency）也与原来一样直接跳过（不排队）。
      const local = isLocalUrl(baseUrl);
      if (!shouldUseExtra({
        extraEnabled: true,
        localBusy: local && localBusy,
        active: llmActiveCountFor(merged),
        maxConcurrency: merged.maxConcurrency,
      })) {
        if (local && localBusy) {
          extraSkipReason = `本机 GPU 忙（${localBusyWhy}）→ 本机推理端「${String(e.name || baseUrl)}」（${model}）让路，这次走主端点`;
        }
        continue;
      }
      llmSettings = merged;
      routedSecondary = true;
      awayCfg = merged;
      routePhase = "route-extra";
      setSticky(jobId, id, "extra");
      routeReason = `主端点已有 ${mainActive} 路在跑、本机 GPU 空闲 → 分给额外推理端「${String(e.name || baseUrl)}」（${model}）`;
      // 又能分过去了 → 额外端的"为什么没分"下次重新记一条。
      ROUTE_SKIP_SEEN.delete(`${jobId}|extra`);
      break;
    }
    // 本机额外端因为 GPU 忙被跳过 → 留一句实话（同一个原因只记一次，原因变了立刻再记）。
    if (!routedSecondary && extraSkipReason) {
      await logRouteSkipOnce(jobId, id, round, extraSkipReason, primaryLlm, null, { scope: "extra", label: "额外推理端没分流" });
    }
  }
  // **一次只跑一个、不排队**（用户 2026-11-08：那台没有热缓存余量，最好只跑单一连续任务）：
  //   它那条道上已经有请求在飞时，这次**不排队**——直接留在主端点（并把原因记下来）。
  //   这样那台上永远只有"一个 agent 的一段连续活"，不会出现两个会话交替重算前缀。
  if (routedSecondary && awayCfg && llmActiveCountFor(awayCfg) > 0) {
    await logEvent(jobId, {
      type: "llm", agent: id, round, phase: "route-skip", ok: false, route: true,
      endpoint: String(llmSettings.baseUrl || ""), model: String(llmSettings.model || ""),
      error: "备用端点正有一条请求在飞（保持单一连续任务）→ 不排队，这次走主端点",
    }).catch(() => {});
    llmSettings = primaryLlm;
    routedSecondary = false;
  }
  // **带图的调用不许发给纯文本端点**（2026-11-08 实测：3080Ti 那台 `/health` 写 `images:false`，
  //   而预演的建模/走位/质检**每一步都挂参考图**）。要等那台换成带视觉的模型，再把 supportsImages 打开。
  //   `dropImages:true` 是给"其实不需要那张图"的步骤（例如走位 blocking：它只按坐标/姿势排，
  //   参考图只是顺带传的）开的口子——去掉图再发，并如实记一条。
  let imagesForCall = images;
  if (routedSecondary && Array.isArray(images) && images.length && llmSettings.supportsImages !== true) {
    if (llmSettings.dropImages === true) {
      imagesForCall = [];
      await logEvent(jobId, {
        type: "llm", agent: id, round, phase: "route-drop-images", ok: true,
        endpoint: String(llmSettings.baseUrl || ""), model: String(llmSettings.model || ""),
        note: `备用端点不支持图片：这次去掉 ${images.length} 张图再发（llm.secondary.dropImages=true）`,
      }).catch(() => {});
    } else {
      await logEvent(jobId, {
        type: "llm", agent: id, round, phase: "route-skip", ok: false, route: true,
        endpoint: String(llmSettings.baseUrl || ""), model: String(llmSettings.model || ""),
        error: `这次要挂 ${images.length} 张图，备用端点没开 supportsImages（纯文本模型）→ 留在主端点`,
      }).catch(() => {});
      llmSettings = primaryLlm;
      routedSecondary = false;
    }
  }
  // **一次只跑一个 + 原子预占**（2026-11-08 实障）：判定空闲和占位一步做完。
  //   两条请求同一毫秒都判定"空闲"时，第二条拿不到名额 → **直接留在主端点**，不在队里干等（那会把整条线拖成单流）。
  let releaseSlot = null;
  if (routedSecondary) {
    releaseSlot = tryReserveLane(llmSettings, Number(llmSettings.maxConcurrency) || 1);
    if (!releaseSlot) {
      await logEvent(jobId, {
        type: "llm", agent: id, round, phase: "route-skip", ok: false, route: true,
        endpoint: String(llmSettings.baseUrl || ""), model: String(llmSettings.model || ""),
        error: "备用端点已被另一条请求占用（原子预占没抢到）→ 不排队，这次走主端点",
      }).catch(() => {});
      llmSettings = primaryLlm;
      routedSecondary = false;
    }
  }
  if (routedSecondary) {
    const probe = await probeLlmEndpoint(llmSettings, { comfyUrl: isLocalUrl(llmSettings.baseUrl) ? (localComfyUrl || secComfyUrl) : secComfyUrl });
    if (!probe.ok) {
      releaseSlot?.();
      releaseSlot = null;
      await logEvent(jobId, {
        type: "llm", agent: id, round, phase: "route-skip", ok: false, route: true,
        endpoint: String(llmSettings.baseUrl || ""), model: String(llmSettings.model || ""),
        error: String(probe.reason || "备用端点不可用").slice(0, 300),
      }).catch(() => {});
      llmSettings = primaryLlm;
      routedSecondary = false;
    } else {
      await logEvent(jobId, {
        type: "llm", agent: id, round, phase: routePhase,
        endpoint: String(llmSettings.baseUrl || ""), model: String(llmSettings.model || ""),
        // 轮询状态（只有备用端分流才带）：rrFlip=true 表示这一次是轮询主动给备用端。
        ...(routeRr ? { rrFlip: Boolean(routeRr.flipped), rrCount: Math.max(0, Number(routeRr.count) || 0) } : {}),
        note: routeReason,
      }).catch(() => {});
    }
  }
  // 定了走主端点 → **同步占一个"在途名额"**，让同毫秒并发的其它调用能看见（结束时释放）。
  let mainHeld = false;
  if (!routedSecondary) { bumpMain(jobId, 1); mainHeld = true; }
  const releaseMain = () => { if (mainHeld) { mainHeld = false; bumpMain(jobId, -1); } };
  // 会话落盘用的名字：默认＝agent id；并行多对象时由调用方给唯一 key。
  const sid = String(sessionKey || id).trim();

  // 本轮事实＝会落盘的 newFacts + 只发本轮的 ephemeralFacts；后者用文本集合标记，落盘时跳过。
  const persistentFacts = normalizeFactItems(newFacts);
  const ephemeralItems = normalizeFactItems(ephemeralFacts);
  const ephemeralTexts = new Set(ephemeralItems.map((item) => String(item.text)));
  const factItems = [...persistentFacts, ...ephemeralItems];
  const read = await readSession(jobId, sid);
  const entries = read.entries;
  const badLines = read.badLines;

  // system 只写一次（会话第一条）
  let storedSystem = entries.find((entry) => entry.role === "system")?.text || "";
  let writeError = "";
  if (!storedSystem && system) {
    const wrote = await appendSession(jobId, sid, { role: "system", text: system, meta: { agent: id } });
    if (wrote.ok) {
      entries.push(wrote.entry);
      storedSystem = system;
    } else {
      writeError = wrote.error;
    }
  }
  // **会话里存的那条 system 只是"首次写入的记录"，实际发给模型的一律是当前提示词文件**（2026-10-15 事故）：
  //   原来写的是 `storedSystem || system` ⇒ 会话建好之后**再改 prompts/agents/*.txt 永远不生效**——
  //   预演 agent 的剪枝规则（"图上没有的不许建/别把两侧的墙当默认背景/≤40"）连改三轮都没进过模型，
  //   白造出一版 61 个体量、满屏凭空的两堵墙，我却在提示词上找原因。会话文件仍只写一次（历史不动）。
  const effectiveSystem = String(system || "").trim() ? String(system) : storedSystem;

  // 按角色解析该 agent 的上下文额度 / 压缩起点（唯一解析处：settings.js 的 resolveAgentLimits）。
  // 单位＝字符近似（1 汉字 ≈ 1 token 的保守估计），不是精确 tokenizer 计数。
  const limits = resolveAgentLimits(agentSettings, id);
  const compressAt = limits.compressAtChars;
  // 软预算＝效率目标（超了**照发**，只记 notice）；硬顶＝后端真正能收的上限（超了才必须压缩/停）。
  const softLimit = limits.contextChars;
  const contextLimit = limits.backendChars;
  const systemChars = effectiveSystem.length;
  const factsCharsBefore = factItemsChars(factItems);

  // —— ① 当轮总量（system + 会话历史 + 本轮 facts）≥ 压缩起点 → **滚动压缩**（程序不截断内容）——
  const historyCharsBefore = messagesChars(entries);
  const turnCharsBefore = systemChars + historyCharsBefore + factsCharsBefore;
  const compressTriggered = turnCharsBefore >= compressAt;
  let summarized = false;
  let compressStructural = false;
  let summaryCovered = 0;
  let summarizeError = "";
  if (compressTriggered) {
    const result = await rollingSummarize({
      system: effectiveSystem,
      entries,
      llmSettings,
      maxTokens,
      signal,
      backendChars: contextLimit,
    });
    if (result.ok && result.summary) {
      const wrote = await appendSession(jobId, sid, {
        role: "summary",
        text: result.summary,
        meta: { coveredCount: result.covered, parts: result.parts, structural: result.structural },
      });
      if (wrote.ok) {
        entries.push(wrote.entry);
        summarized = true;
        compressStructural = result.structural;
        summaryCovered = result.covered;
        if (result.failures?.length) summarizeError = result.failures.join("；");
      } else {
        writeError = wrote.error;
      }
    } else {
      summarizeError = result.failures?.join("；") || "压缩没有产出可用的摘要";
    }
  }
  const charsBefore = historyCharsBefore;
  const charsAfterCompress = messagesChars(entries);
  // —— ①b 会话去重（**必须先于预算判定**，否则会出现"明明发得出去却判超限"）——
  // 材料是**每轮全量装配**的（tools.js callAgent → materials.buildSubAgentMaterials），而会话是 append-only **累积**的：
  // 同一批材料每轮再 append 一遍，历史必然翻倍膨胀。实测 job-89980c：`segment` 上一轮已 append 的 31,212 字符材料
  // ＋本轮同样的 31,245 ＋ system 11,255 ＝ 73,722 > 上限 65,536 → 发不出去 → 总控连续 6 轮无进展 → 熔断停机。
  // 口径（结构判定，不改内容）：**逐字相同、且此刻仍在本轮要发的历史里**的事实不重复附带——
  // agent 在上文已逐字看到同一份；**被摘要覆盖掉的照常附带**（不假装它看过）。
  const historyTexts = new Set(deriveMessages(entries).map((m) => String(m?.content ?? "")));
  const repeatedFacts = factItems.filter((item) => historyTexts.has(String(item.text)));
  const freshFacts = factItems.filter((item) => !historyTexts.has(String(item.text)));
  const repeatNotice = repeatedFacts.length
    ? `【本轮有 ${repeatedFacts.length} 条材料与上文**逐字相同**：不重复附带（直接引用上文会话里的同一份即可，别当成缺失）】\n`
      + repeatedFacts.map((item) => `- ${item.path || "（无路径）"}`).join("\n")
    : "";
  const freshFactsChars = factItemsChars(freshFacts) + repeatNotice.length;
  const turnCharsAfterCompress = systemChars + charsAfterCompress + freshFactsChars;

  // —— ② 压缩后仍 ≥ 上下文上限 → 对**当轮 facts**做预算处理 ——
  // 唯一实现见 agentBudget.js：只把「带 path 的大块结构化产物」从内联全文换成「结构摘要 + 落盘路径」，
  // 程序不判断内容好坏、不静默丢；每一项替换都写进 facts-trimmed 事件，且事实文本明写"可用 read_file 读取 <path>"。
  const trimEnabled = agentSettings?.trimFacts !== false;
  // 「能不能 read_file 取回全文」＝结构信号：注入了 toolRunner（工具循环，见 subAgentTools.js）就该 agent 能读文件；
  // 总控（id=conductor）的工具循环由总控循环自己跑（executeCall/agentTools.js），不走 askAgent 的 toolRunner，故按角色特判。
  // 不能读文件的 agent（roles/scenes/props/segment 等纯生成类）**不做**「摘要+路径」降级——否则等于让它去读一个它读不到的文件（说谎）。
  const canReadFiles = Boolean(toolRunner) || id === CONDUCTOR_AGENT_ID;
  let factsTrim = { items: freshFacts, trims: [], charsBefore: factItemsChars(freshFacts), charsAfter: factItemsChars(freshFacts), exhausted: false };
  let turnCharsFinal = turnCharsAfterCompress;
  if (turnCharsAfterCompress >= contextLimit) {
    const factsBudget = Math.max(0, contextLimit - systemChars - charsAfterCompress - repeatNotice.length);
    factsTrim = trimFactsToBudget({ items: freshFacts, budgetChars: factsBudget, enabled: trimEnabled && canReadFiles });
    turnCharsFinal = systemChars + charsAfterCompress + factsTrim.charsAfter + repeatNotice.length;
    if (factsTrim.trims.length) {
      await logEvent(jobId, {
        type: "facts-trimmed", agent: id, round,
        reason: "本轮输入超上下文上限：按预算把当轮事实里的大块结构化产物降级为「摘要 + 路径」（不静默丢弃）",
        contextRole: limits.role, contextChars: softLimit, backendChars: contextLimit, compressAtChars: compressAt,
        turnCharsAfterCompress, turnCharsAfterTrim: turnCharsFinal,
        factsCharsBefore: factsTrim.charsBefore, factsCharsAfter: factsTrim.charsAfter,
        trims: factsTrim.trims, remaining: factsTrim.charsAfter, stillOver: turnCharsFinal >= contextLimit,
        dedupedFacts: repeatedFacts.length, dedupedChars: factItemsChars(repeatedFacts),
      });
    }
  }

  // —— ②b 超软预算但没超后端硬顶 → **照发**（软预算只是效率目标），如实记一条 ——
  const overSoft = turnCharsFinal >= softLimit && turnCharsFinal < contextLimit;
  if (overSoft) {
    await logEvent(jobId, {
      type: "context-soft-over", agent: id, round,
      softChars: softLimit, backendChars: contextLimit, turnChars: turnCharsFinal,
      note: "超过该 agent 的软预算（效率目标）但未超后端硬顶：照常发送，不截断",
    });
  }

  // —— ③ 降级后仍 ≥ 上下文上限 → **如实停下并升级**（写清需要/上限/各部分占用；不硬发、不静默丢）——
  const overContext = turnCharsFinal >= contextLimit;
  if (overContext) {
    const budgetError = overBudgetMessage({
      agentId: id, systemChars, historyChars: charsAfterCompress,
      facts: factsTrim.items, totalChars: turnCharsFinal, contextChars: softLimit, backendChars: contextLimit,
    });
    await logEvent(jobId, {
      type: "session-turn", agent: id, round,
      requestedModel: String(llmSettings.model || ""), endpoint: "", apiFormat: "", model: "",
      entries: entries.length, chars: sessionChars(entries), addedFacts: 0, addedChars: 0, replyChars: 0,
      reasoningChars: 0, usage: null, images: [],
      summarized, summaryCovered, summarizeError, toolRounds: 0, toolCalls: [], toolLimitReached: false,
      contextRole: limits.role, contextChars: softLimit, backendChars: contextLimit, compressAtChars: compressAt,
      compressTriggered, charsBefore, charsAfterCompress,
      systemChars, factsCharsBefore, turnCharsBefore, turnCharsAfterCompress, turnCharsAfterTrim: turnCharsFinal,
      factsTrim: { count: factsTrim.trims.length, charsBefore: factsTrim.charsBefore, charsAfter: factsTrim.charsAfter, trims: factsTrim.trims },
      // 会话去重（见 ①b）：逐字相同的材料未重复附带（本轮实际 facts 只剩 freshFacts）
      dedupedFacts: repeatedFacts.length, dedupedChars: factItemsChars(repeatedFacts),
      overContext, budgetStop: true, writeError, badLines: badLines.length,
      startedAt, elapsedMs: Date.now() - startedAt, ok: false, error: budgetError,
    });
    releaseMain();
    return {
      ok: false, data: null, error: budgetError,
      session: {
        entries: entries.length, addedFacts: 0, addedChars: 0, summarized, summaryCovered, summarizeError,
        contextRole: limits.role, contextChars: softLimit, backendChars: contextLimit, compressAtChars: compressAt, compressTriggered,
        charsBefore, charsAfterCompress, systemChars, factsCharsBefore, turnCharsBefore, turnCharsAfterCompress,
        turnCharsAfterTrim: turnCharsFinal, overContext, budgetStop: true, writeError, badLines: badLines.length,
        dedupedFacts: repeatedFacts.length, dedupedChars: factItemsChars(repeatedFacts),
      },
      startedAt, elapsedMs: Date.now() - startedAt,
    };
  }

  const history = deriveMessages(entries);
  const keptFacts = factsTrim.items;
  // 去重提示随本轮 user 一起发（**不落盘**——它只是"这批材料上文已给过"的说明，不是新事实）。
  const userItems = repeatNotice ? [...keptFacts, { text: repeatNotice, path: "" }] : keptFacts;
  const user = userItems.length ? joinFactTexts(userItems) : "（本轮没有新增事实；请依据已有会话与材料继续。）";

  // 新增事实先落盘（user）——落的是**本轮实际发给 agent 的文本**（被降级的已换成「摘要+路径」，可 read_file 取全文）；
  // 失败也如实记，不静默。
  // 只把**会落盘**的事实写进会话；ephemeralFacts 只参与本轮上下文。
  const keptPersistent = keptFacts.filter((item) => !ephemeralTexts.has(String(item.text)));
  const addedChars = keptPersistent.reduce((sum, item) => sum + item.text.length, 0);
  for (const item of keptPersistent) {
    const wrote = await appendSession(jobId, sid, { role: "user", text: item.text });
    if (!wrote.ok) writeError = wrote.error;
    else entries.push(wrote.entry);
  }

  // —— LLM 调用（含**可选**工具循环）——
  // toolRunner 由调用方注入（唯一实现见 subAgentTools.js）：设了才走工具循环；调用方**不注入＝单次调用**（行为不变）。
  // 工具调用轮数上限 toolRoundsMax（默认 8，可配）：超限**如实停**（不静默），error 写清"达到上限仍未给最终结果"。
  let messages = [...history, { role: "user", content: user }];
  const maxIter = toolRunner && Number.isInteger(toolRoundsMax) && toolRoundsMax > 0 ? toolRoundsMax : 1;
  let data = null;
  let error = "";
  let replyChars = 0;
  let toolRounds = 0;
  // 首轮**实际随请求发出**的图片（来源/字节）——如实记进 session-turn（供核"这次质检到底带没带图"）。
  // **为什么不记最后一轮**（2026-10-13 事故 job-e6d0c1）：工具循环的后续轮不带图 → 记最后一轮永远是 []，
  //   于是日志看起来像"从没带过图"，误导排查（其实首轮带了）。
  let firstImages = [];
  const toolCallsLog = [];
  let toolLimitReached = false;
  // 工具循环里的"重复读拦截"（结构护栏，唯一实现）：同一文件被**重复 read_file**时不再回全文，
  //   只回一句"已读过、内容没变、别重读，直接给结论"。
  //   为什么必须有（2026-10-22 事故 job-38d55b）：qc:segment 连续 15 次读同一个 prompt.h3.txt，
  //   每轮都把 6KB 全文重新塞回上下文 → 触发压缩 → 压缩后它更记不住"已经读过" → 死循环到 24 轮上限，
  //   整段准备直接失败。压缩会把历史压掉，所以这份"已读清单"必须活在**代码里**，不能只靠上文。
  //   write_file 成功后清空（文件可能被自己改过，复查是正当的）。
  const readSeen = new Map();
  const normToolPath = (p) => String(p || "").replace(/\\/g, "/").replace(/^\.?\//, "").replace(/^data\/[^/]+\//, "");
  for (let iter = 0; iter < maxIter; iter += 1) {
    let out;
    // 请求一发出就落一条日志（2026-10-22）：llm 单次超时可能长达设置里的 timeoutMs（用户这边是 30 分钟），
    //   不发这条的话，日志上看起来就是"十几分钟没有任何动静"——分不清是在等模型还是卡死。
    const reqStartedAt = Date.now();
    await logEvent(jobId, {
      type: "llm", agent: id, round, iter, phase: "request",
      model: String(llmSettings.model || ""), timeoutMs: Number(llmSettings.timeoutMs || 300000),
      // 哪一端：事后核对"3080 到底有没有被用过"只看这一条（主/备 + 地址）。
      route: routedSecondary ? "secondary" : "main",
      endpoint: String(llmSettings.baseUrl || ""),
      chars: messages.reduce((n, m) => n + String(typeof m?.content === "string" ? m.content : "").length, 0),
    }).catch(() => {});
    // 本轮实际发起的 callLlm 次数（流式失败回退非流式会 +1）：失败日志带出去，便于判断是端点坏还是偶发。
    let attempts = 0;
    let retryBudget = 0;
    try {
      // 一次「发请求 → 收增量」＝一个 turn（工具循环里一轮可能发多次 LLM 请求，后一次覆盖前一次）。
      // 流式优先：增量同步推进 liveOutput，工作台面板才看得到"这一轮正在写什么"。
      // **失败回退**：流式请求抛错、且这次调用**一个增量都没收到**时，才用非流式重放同一请求一次；
      //   已经收到过增量就照原样抛错——半截输出不能当成功，也不能重新拼一段。
      const attemptOnce = async (routeSettings, retries, mode) => {
        attempts += 1;
        retryBudget = Math.max(retryBudget, Number(retries) || 0);
        const streaming = mode === "stream";
        let gotDelta = false;
        // **本机推理端＝向本机 GPU 闸门租这一轮**（用户 2026-11-17）：
        //   · 闸门空着就租；租到后这一轮推理就占着卡，请求一结束立刻还卡；
        //   · 已在渲 / ComfyUI 在出片（中途不能打断）→ 这一轮**回主端点**，不排队、不硬挤；
        //   · Blender 在排队不阻止租卡：这一轮跑完 FIFO 立刻把卡交给它。
        //   这样本机推理是「能接就接、接完就让」，而不是被一整段出片/建模任务永久封死（实测只有 21%）。
        let releaseLlmGpu = null;
        let effectiveRoute = routeSettings;
        if (isLocalUrl(routeSettings.baseUrl)) {
          const g = localGpuState();
          // 闸门空着就租这一轮。**Blender 在排队也照租**（用户 2026-11-17 复查）：
          //   实测 Blender 一直有活排队 → 以前"有排队就让"等于本机推理永久让路（本机 21% / 主端 87%）。
          //   现在租这一轮、跑完 release 时 FIFO 立刻把卡交给排队的 Blender，谁都不会被饿死。
          if (!String(g.holder || "").trim()) {
            releaseLlmGpu = tryAcquireLocalGpu("llm", { jobId });
          }
          // **本机推理前先把 ComfyUI / Kimodo 占的内存请走**（用户 2026-11-18）：
          //   实测 ComfyUI 队列空闲时仍驻着模型（/free 一调就回收 3.2 GB 系统内存）；
          //   本机推理（IQ3_XXS + 128k KV）本身就要 commit 50+ GB，两边叠着会逼系统换页 → prefill 掉到 278 tok/s。
          //   这里只在**真租到卡**时做，且 prepareLocalGpuForStrata 自己会看队列：有片在跑就跳过、不打断渲染。
          if (releaseLlmGpu) {
            try {
              const { prepareLocalGpuForStrata } = await import("./localInference.js");
              const prep = await prepareLocalGpuForStrata();
              // Kimodo 正在干活、60 秒也没收尾 → **不杀它**（用户 2026-11-18），这一轮本机推理让路。
              if (prep?.kimodoBusy === true) {
                releaseLlmGpu();
                releaseLlmGpu = null;
              }
            } catch { /* 腾内存失败不阻断推理：下一轮再试 */ }
          }
          if (!releaseLlmGpu) {
            effectiveRoute = primaryLlm;
            await logEvent(jobId, {
              type: "llm", agent: id, round, iter, phase: "route-fallback", ok: false, route: true,
              from: String(routeSettings.baseUrl || ""), to: String(primaryLlm.baseUrl || ""),
              note: `本机 GPU 正被${g.holder === "blender" ? " Blender 白模" : g.holder === "comfy" ? " 本机出片" : " 其它活"}占着`
                + `（${Number(g.blenderWaiting) > 0 ? "Blender 在排队" : "闸门已占用"}）→ 这一轮回主端点，本机推理不排队`,
            }).catch(() => {});
          }
        }
        // key 用会话键（sid）：同一 agent 并发处理多个对象（多场景建模）时各占一条实时记录，
        //   否则后一次 beginTurn 会把前一次覆盖掉（用户 2026-11-16 实障：6 路在跑只显示 2 个）。
        beginTurn({ jobId, agent: id, key: sid, round });
        try {
          const out = await callLlm({
            system: effectiveSystem,
            messages,
            settings: effectiveRoute,
            maxTokens,
            signal,
            stream: streaming,
            onStream: streaming ? (delta) => {
              gotDelta = true;
              pushDelta(jobId, sid, delta);
              onStream?.(delta);
            } : null,
            role: "main",
            // 思考开关按 **agent 白名单** 判（用户 2026-10-27 实测：96% 的完成 token 花在思考上）。
            agent: id,
            // 多模态传图（唯一实现见 llm.js）：**每一轮都重挂**（挂到本轮最后一条消息上）——
            // 为什么不再只挂第一轮（2026-10-13 事故 job-e6d0c1）：质检 agent 走 3 轮工具（读技能/读表）后，
            //   图被埋在**早前**那条消息里 → 它答话时**根本没看那张图**，把「一张奔驰车照片」判成"与角色锚点一致"
            //   （纯文本复述锚点）。每轮重挂 ⇒ 图始终在**最近一条消息**里，模型必须面对它。
            images: imagesForCall,
            retries,
          });
          // 对端不认 SSE（照旧回普通 JSON）时 parseSse 只会得到空串、不会抛错——同样按"零增量失败"处理，
          //   交给外层回退非流式；否则会把空串当成功结果写进会话。
          const empty = !String(out?.text || "").length && !String(out?.reasoning || "").length;
          if (streaming && !gotDelta && empty) {
            const error = new Error("流式响应没有收到任何增量（对端可能不支持 SSE）");
            endTurn(jobId, sid, { ok: false, error: String(error.message) });
            return { error, gotDelta };
          }
          endTurn(jobId, sid, { ok: true, error: "" });
          return { out };
        } catch (error) {
          // 取消任务＝立刻停：照样结掉这次 turn，reason 写"已取消"而不是普通失败。
          const canceled = Boolean(signal?.aborted) || error?.name === "AbortError";
          endTurn(jobId, sid, { ok: false, error: canceled ? "已取消（任务级停止信号）" : String(error?.message || error) });
          return { error, gotDelta };
        } finally {
          // **这一轮推理结束就还卡**（无论成败/取消）：Blender、本机出片可以立刻接手。
          releaseLlmGpu?.();
        }
      };
      const callOnce = async (routeSettings, retries) => {
        const first = await attemptOnce(routeSettings, retries, stream ? "stream" : "plain");
        if (first.out) return first.out;
        // 已收到半截增量 / 被取消 / 调用方显式关了流式 → 照原样抛错，不回退。
        if (!stream || first.gotDelta || signal?.aborted || first.error?.name === "AbortError") throw first.error;
        const second = await attemptOnce(routeSettings, retries, "plain");
        if (second.out) return second.out;
        throw second.error;
      };
      try {
        // 备用端点**不重试**（它是单槽、还可能被 ComfyUI 占着——重试就是在排队，用户明确不要排队）。
        out = await callOnce(llmSettings, routedSecondary ? 0 : 2);
        if (releaseSlot) { releaseSlot(); releaseSlot = null; }
        // 请求已经真正发出（lane 里记上了）→ 释放"判定期"的名额，避免重复计数。
        releaseMain();
      } catch (firstError) {
        if (releaseSlot) { releaseSlot(); releaseSlot = null; }
        if (!routedSecondary || signal?.aborted || firstError?.name === "AbortError") throw firstError;
        // 备用端点这一轮没跑成（被占/超时/连不上）→ **立刻改走主端点**，并把这次降级如实记一条。
        await logEvent(jobId, {
          type: "llm", agent: id, round, iter, phase: "route-fallback", ok: false, route: true,
          from: String(llmSettings.baseUrl || ""), to: String(primaryLlm.baseUrl || ""),
          error: String(firstError?.message || firstError).slice(0, 300),
        }).catch(() => {});
        // 备用端点（3080）这一轮没跑成 → 记一条 infra 通知给总控（用户 2026-11-11：它偶发重启，
        //   不能只躺在日志里；同端点 5 分钟只记一条）。
        noteInfraFailure(jobId, llmSettings?.baseUrl, firstError?.message || firstError, {
          evidence: `agent=${id} round=${round} iter=${iter}；备用端点失败后已自动切主端点`,
        });
        llmSettings = primaryLlm;
        routedSecondary = false;
        out = await callOnce(primaryLlm, 2);
        releaseMain();
      }
    } catch (caught) {
      // 取消任务＝立刻停（用户 2026-10-26）：被任务级信号打断时如实写"已取消"，不混成普通的请求失败。
      if (releaseSlot) { releaseSlot(); releaseSlot = null; }
      releaseMain();
      const canceled = Boolean(signal?.aborted) || caught?.name === "AbortError";
      error = canceled ? "已取消（任务级停止信号）" : String(caught?.message || caught);
      // 失败日志补 route / endpoint / attempts（用户 2026-11-18）：以前只有一句 error，
      //   看不出是在哪个端点、试了几次才失败。attempts＝本轮 callLlm 调用次数；retries＝每次调用允许的重试上限
      //   （llm.js 内部的重试不外露，这里如实给"已知的调用次数 + 配的重试预算"，不假装知道精确 HTTP 次数）。
      await logEvent(jobId, {
        type: "llm", agent: id, round, iter, phase: canceled ? "request-canceled" : "request-fail", ok: false,
        route: routedSecondary ? (String(llmSettings?.role || "") === "extra" ? "extra" : "secondary") : "main",
        endpoint: String(llmSettings?.baseUrl || ""), model: String(llmSettings?.model || ""),
        attempts, retries: retryBudget,
        elapsedMs: Date.now() - reqStartedAt, error: error.slice(0, 300),
      }).catch(() => {});
      if (!canceled) {
        noteInfraFailure(jobId, llmSettings?.baseUrl, error, {
          evidence: `agent=${id} round=${round} iter=${iter}；错误原文：${error.slice(0, 600)}`,
        });
      }
      break;
    }
    data = out;
    if (iter === 0) firstImages = Array.isArray(out?.images) ? out.images : [];
    replyChars += out.text.length;
    const wroteA = await appendSession(jobId, sid, { role: "assistant", text: out.text });
    if (!wroteA.ok) writeError = wroteA.error; else entries.push(wroteA.entry);
    messages.push({ role: "assistant", content: out.text });

    // 是不是一次工具调用？（结构判定：输出里带非空 tool_calls 数组）
    let toolList = null;
    let outParseError = "";
    if (toolRunner) {
      try {
        const parsedOut = extractJson(out.text);
        if (Array.isArray(parsedOut?.tool_calls) && parsedOut.tool_calls.length) toolList = parsedOut.tool_calls;
        // 裸数组形状的"工具调用"（实测 job-ea8278 的 dialogue：输出
        //   `[{"tool":"read_skill","args":{"name":"…"}},…]`——没有 tool_calls 信封）。
        //   判据只看结构：数组里每一项都是 {tool|name, args?}。不看内容，也不把普通产物数组当工具调用
        //   （提取类产物外层是 {<key>:[…]}，不是裸数组；dialogue/style/sound 的契约本来就要求对象）。
        else if (Array.isArray(parsedOut) && parsedOut.length
          && parsedOut.every((c) => c && typeof c === "object" && !Array.isArray(c) && (c.tool || c.name))) {
          toolList = parsedOut.map((c) => ({
            tool: String(c.tool || c.name || "").trim(),
            args: c.args && typeof c.args === "object" ? c.args : (c.parameters && typeof c.parameters === "object" ? c.parameters : {}),
          }));
        }
      } catch (caught) {
        // 不是合法 JSON：**不能一概当成"最终结果"**——见下面的结构护栏。
        outParseError = String(caught?.message || caught);
      }
      // XML 风格的 `<tool_call><function=名字>{…}</function></tool_call>`（模型常见写法，实测 2026-10-21）：
      //   结构上就是一次工具调用，能解析就照常执行，别当成"最终结果"把整轮产物丢掉。
      if (!toolList) {
        const xmlCalls = parseXmlToolCalls(out.text);
        if (xmlCalls.length) toolList = xmlCalls;
      }
    }
    if (!toolList) {
      // 【结构护栏·唯一实现】"看着像工具调用、却不是可用的工具调用" 一律**不许当成最终结果**。
      // 为什么非要有这条：静默当最终结果 → 该 agent 这一轮白跑 → 上层拿到一段非产物文本 → 判失败 →
      //   总控反复重发 / 反复查会话 → 空转烧轮（实证 job-c20777：enrich 输出
      //   `{"tool_calls":[{"tool":"list_state":{}},…]}`——把"无参数"写法并进工具名 → 非法 JSON →
      //   extractJson 抛错 → 被当最终结果 → 段 1/段 2 反复报"没有产出 H3 六段正文"、最终撑爆总控上下文停下）。
      // 判据**只看结构**（文本里出现 tool_calls 信封却取不到合法数组），不看内容；命中就**当场纠正并再来一轮**。
      if (!(toolRunner && looksLikeToolCallEnvelope(out.text))) break; // 真·最终结果：交给调用方按契约解析
      if (iter === maxIter - 1) {
        toolLimitReached = true;
        error = `工具调用轮数达到上限 ${maxIter} 轮，且最后一轮输出的仍是**不可用的工具调用**（${outParseError || "取不到非空的 tool_calls 数组"}）——如实停下，不静默`;
        break;
      }
      const hint = "【你上一轮输出的不是可用的工具调用】\n"
        + `程序判定：${outParseError ? `JSON 解析失败（${outParseError}）` : "取不到非空的 tool_calls 数组"}。\n`
        + "要调工具时**只输出**这一种形状（**无参数也要写空对象**）：\n"
        + "{\"tool_calls\":[{\"tool\":\"read_skill\",\"args\":{\"name\":\"08-shot-design.md\"}},{\"tool\":\"list_state\",\"args\":{}}]}\n"
        + "【禁止】把参数并进工具名（如 {\"tool\":\"list_state\":{}} 是非法 JSON）；**不得**在工具调用里夹带别的文字或解释。\n"
        + "若已经能给出最终结果，请**只输出结果 JSON**（不要再带 tool_calls、不要再调工具）。";
      const wroteHint = await appendSession(jobId, sid, { role: "user", text: hint });
      if (!wroteHint.ok) writeError = wroteHint.error; else entries.push(wroteHint.entry);
      messages.push({ role: "user", content: hint });
      toolRounds += 1;
      toolCallsLog.push({ tool: "(不可用的工具调用)", args: { raw: String(out.text).slice(0, 200) }, ok: false, error: "形状不是可用的 tool_calls（已当场纠正并重来一轮）" });
      continue;
    }
    if (iter === maxIter - 1) {
      toolLimitReached = true;
      error = `工具调用轮数达到上限 ${maxIter} 轮，仍未给出最终结果（如实停下，不静默）`;
      break;
    }
    // —— 压缩起点到了就**先压缩、再继续**（用户 2026-10-20 定：超了不许继续调工具）——
    // 放在执行工具之前：先把上下文压回可发送范围，再执行本轮工具，避免"越调越大"。
    if (systemChars + messagesChars(entries) >= compressAt) {
      const rolled = await rollingSummarize({
        system: effectiveSystem, entries, llmSettings, maxTokens, signal, backendChars: contextLimit,
      });
      if (rolled.ok && rolled.summary) {
        const wrote = await appendSession(jobId, sid, {
          role: "summary",
          text: rolled.summary,
          meta: { coveredCount: rolled.covered, parts: rolled.parts, structural: rolled.structural, midLoop: true },
        });
        if (wrote.ok) {
          entries.push(wrote.entry);
          summarized = true;
          compressStructural = compressStructural || rolled.structural;
          summaryCovered += rolled.covered;
          messages = deriveMessages(entries);
          messages.push({ role: "user", content: "【上下文已压缩；继续完成当前任务】" });
        } else {
          writeError = wrote.error;
        }
      } else {
        summarizeError = rolled.failures?.join("；") || summarizeError || "压缩没有产出可用的摘要";
      }
    }
    // 同一轮里除工具调用外还写了文本？留住它，下面回显给模型（避免它去读会话记录找回自己的结论）。
    const leftoverText = toolList ? textBesidesToolCalls(out.text) : "";
    const results = [];
    for (const call of toolList) {
      let result;
      const toolName = String(call?.tool || "").trim();
      const toolArgs = call?.args && typeof call.args === "object" ? call.args : {};
      try {
        if (toolName === "read_file" || toolName === "read_skill") {
          // read_skill 也纳入（同一事故第二形态：qc 反复读两份技能正文，每轮 4KB 全文）。
          const rawArg = toolName === "read_file"
            ? toolArgs.path
            : (toolArgs.name ?? toolArgs.path ?? toolArgs.file ?? toolArgs.skill);
          const key = (toolName === "read_skill" ? "skill:" : "") + normToolPath(rawArg);
          const prev = key ? readSeen.get(key) : null;
          if (prev) {
            result = {
              ok: true, tool: toolName, path: prev.path, bytes: prev.bytes, repeated: true,
              text: `【重复读取，已拦下】这个${toolName === "read_skill" ? "技能" : "文件"}你在本会话第 ${prev.round} 轮已经读过，内容**没有变化**（${prev.bytes} 字节，正文已给过你）。`
                + `**不要重复读**：直接基于已读内容/上文给最终结果，不要再调工具读它。`,
            };
            toolCallsLog.push({ tool: toolName, args: call?.args || {}, ok: true, error: `重复读取已拦下（第 ${prev.round} 轮读过，内容未变）` });
          } else {
            result = await toolRunner(call);
            if (result?.ok && key) readSeen.set(key, { round: toolRounds + 1, bytes: Number(result?.bytes) || 0, path: String(result?.path || rawArg || "") });
          }
        } else {
          result = await toolRunner(call);
          if (toolName === "write_file" && result?.ok) readSeen.clear();
        }
      } catch (caught) {
        result = { ok: false, tool: toolName, error: String(caught?.message || caught) };
      }
      results.push({ tool: toolName, ok: Boolean(result?.ok), result });
      toolCallsLog.push({ tool: toolName, args: call?.args || {}, ok: Boolean(result?.ok), error: result?.ok ? "" : String(result?.error || "").slice(0, 200) });
    }
    toolRounds += 1;
    const built = buildToolResultText(results, toolRounds);
    if (built.truncated.length) toolCallsLog.push({ tool: "(工具结果超限截断)", args: {}, ok: true, error: `已截断：${built.truncated.map((t) => `${t.tool}(${t.originalChars})`).join("、")}` });
    const resultText = built.text + (leftoverText
      ? `\n\n【提醒】你上一轮**在同一轮里**还写了一段结论文本（程序已保留，没丢）：\n「${leftoverText.slice(0, 600)}${leftoverText.length > 600 ? "…" : ""}」\n`
        + "如果那就是最终结果：请**只输出结果 JSON**（不要再带 tool_calls，也**不要**去读会话记录找回它）。"
      : "");
    const wroteU = await appendSession(jobId, sid, { role: "user", text: resultText });
    if (!wroteU.ok) writeError = wroteU.error; else entries.push(wroteU.entry);
    messages.push({ role: "user", content: resultText });
  }

  const turn = {
    type: "session-turn",
    agent: id,
    round,
    // **实际请求的目标**（模型设置真的生效的证据）：请求用的是哪份设置里的地址/模型、实际打到的 endpoint
    requestedModel: String(llmSettings.model || ""),
    endpoint: String(data?.endpoint || ""),
    apiFormat: String(data?.apiFormat || ""),
    model: String(data?.model || ""),
    // 模型**为什么停**（anthropic: stop_reason / openai: finish_reason）——**必须记**：
    // 2026-10-08 事故里 5 次长输出都少了最后一个根 `}`，事后完全无法分辨"模型自己收尾"还是"被服务端切开"
    // （只因为这一项没落日志）；同批 completion_tokens 只有 5–7k、离 32k 上限很远。
    finishReason: String(data?.finishReason || ""),
    entries: entries.length + keptPersistent.length + (data ? 1 : 0),
    chars: sessionChars(entries) + addedChars + replyChars,
    addedFacts: keptPersistent.length,
    addedChars,
    replyChars,
    reasoningChars: data?.reasoning?.length || 0,
    usage: data?.usage || null,
    images: firstImages.length ? firstImages : (Array.isArray(data?.images) ? data.images : []), // 本轮**首轮**实际随请求发出的图片（来源/字节），无图＝[]
    summarized,
    summaryCovered,
    summarizeError,
    // 工具循环（唯一实现见 subAgentTools.js）：本轮实际走了几轮工具、调了哪些、是否因超限如实停。
    toolRounds,
    toolCalls: toolCallsLog,
    toolLimitReached,
    // 上下文/压缩口径（唯一解析处＝settings.js resolveAgentLimits）：单位字符近似（非精确 tokenizer）。
    contextRole: limits.role,
    contextChars: softLimit,
    backendChars: contextLimit,
    compressAtChars: compressAt,
    compressTriggered, // 本轮**当轮总量**（system + 会话历史 + facts）是否达到该 agent 的压缩起点
    compressStructural, // 压缩是否用了「结构摘要」兜底（模型摘要不可用时）
    charsBefore, // 会话历史（按实际发出的 messages 计）字符数
    charsAfterCompress, // 压缩后的会话历史字符数
    // 当轮总量口径（含 system + facts；overContext 的判定依据）：详见 agentBudget.js。
    systemChars,
    factsCharsBefore,
    turnCharsBefore,
    turnCharsAfterCompress,
    turnCharsAfterTrim: turnCharsFinal,
    factsTrim: { count: factsTrim.trims.length, charsBefore: factsTrim.charsBefore, charsAfter: factsTrim.charsAfter, trims: factsTrim.trims },
    // 会话去重（见 ①b）：逐字相同的材料不重复附带（历史里已逐字存在）。
    dedupedFacts: repeatedFacts.length,
    dedupedChars: factItemsChars(repeatedFacts),
    overContext, // 降级后仍 ≥ 上下文上限 → true（此时已如实停下，未发送）
    budgetStop: false,
    writeError,
    badLines: badLines.length,
    startedAt,
    elapsedMs: Date.now() - startedAt,
    ok: !error,
    error,
  };
  await logEvent(jobId, turn);

  return {
    ok: !error,
    data,
    error,
    session: {
      entries: turn.entries,
      addedFacts: keptPersistent.length,
      addedChars,
      summarized,
      summaryCovered,
      summarizeError,
      toolRounds,
      toolCalls: toolCallsLog,
      toolLimitReached,
      contextRole: limits.role,
      contextChars: softLimit,
      backendChars: contextLimit,
      compressAtChars: compressAt,
      compressTriggered,
      compressStructural,
      charsBefore,
      charsAfterCompress,
      systemChars,
      factsCharsBefore,
      turnCharsBefore,
      turnCharsAfterCompress,
      turnCharsAfterTrim: turnCharsFinal,
      factsTrim: { count: factsTrim.trims.length, charsBefore: factsTrim.charsBefore, charsAfter: factsTrim.charsAfter, trims: factsTrim.trims },
      dedupedFacts: repeatedFacts.length,
      dedupedChars: factItemsChars(repeatedFacts),
      overContext,
      budgetStop: false,
      writeError,
      badLines: badLines.length,
    },
    startedAt,
    elapsedMs: turn.elapsedMs,
  };
}

// —— 结构判据（不看内容）：这段文本"是不是想调工具" ——
// 判据：① 出现 tool_calls 信封（`"tool_calls"` 后跟 `:`）；② 出现 XML 风格的 `<tool_call>` / `<function=...>`。
//   ② 是实测踩到的（2026-10-21，enrich 重跑）：模型把工具调用写成
//     `<tool_call><function=read_skill>{"args":{"name":"…"}}</parameter></function></tool_call>`——
//     既不是合法 JSON 信封，也被旧判据当成"最终结果"，于是整段产物为空、报"没有产出 H3 六段正文"。
//   两种形状都算"想调工具"；能解析的走 parseXmlToolCalls，解析不了的由这里判"不可用的工具调用"、当场纠正重来。
function looksLikeToolCallEnvelope(text) {
  const t = String(text || "");
  return /"tool_calls"\s*:/.test(t) || /<tool_call\b/i.test(t) || /<function\s*=\s*[A-Za-z0-9_.:-]+\s*>/i.test(t);
}

// 同一轮里"工具调用之外"还写了什么（结论文本）。实测（job-ea8278 的 dialogue）：
//   模型把「结论 + 一次 read_file」写在同一轮 → 程序按工具调用处理、结论被丢掉 →
//   模型以为没交上，跑去读自己的 sessions/*.jsonl 找回输出，一直空转到轮数上限。
//   所以这里把那段文本抠出来**回显给模型**（程序不执行它、也不当结果），让它直接重交结果 JSON。
export function textBesidesToolCalls(text) {
  let rest = String(text || "").replace(/<tool_call\b[\s\S]*?<\/tool_call>/gi, " ");
  const start = rest.indexOf('{"tool_calls"');
  if (start >= 0) {
    let depth = 0;
    let end = -1;
    for (let i = start; i < rest.length; i += 1) {
      const ch = rest[i];
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) { end = i + 1; break; }
      }
    }
    if (end > 0) rest = rest.slice(0, start) + rest.slice(end);
  }
  return rest.replace(/\s+/g, " ").trim();
}

// XML 风格工具调用 → 与 JSON 信封同形状的 [{tool,args}]（**只做结构搬运，不改参数内容**）。
//   兼容几种实测写法：参数体是 `{"args":{…}}`（多包一层）或直接 `{…}`；参数体前后夹别的标签/文字都不影响。
export function parseXmlToolCalls(text) {
  const raw = String(text || "");
  const calls = [];
  if (!/<tool_call\b/i.test(raw)) return calls;
  const blockRe = /<tool_call\b[^>]*>([\s\S]*?)<\/tool_call>/gi;
  let block;
  while ((block = blockRe.exec(raw))) {
    const body = block[1] || "";
    const fn = body.match(/<function\s*=\s*([A-Za-z0-9_.:-]+)\s*>/i);
    if (!fn) continue;
    let args = {};
    // 先看有没有 `<parameter …>` 标签：有就**以它为准**（否则参数值里的 `{…}` 会被当成整份 args，
    //   实测把 `set:{"mode":"文戏"}` 解成了 `{mode:"文戏"}`，丢了一层键）。
    const hasParamTags = /<parameter\b/i.test(body);
    if (!hasParamTags) {
      const start = body.indexOf("{");
      const end = body.lastIndexOf("}");
      if (start >= 0 && end > start) {
        try {
          const obj = JSON.parse(body.slice(start, end + 1));
          args = obj && typeof obj === "object" && obj.args && typeof obj.args === "object" ? obj.args : obj;
        } catch {
          args = {};
        }
      }
    }
    // 另一种 XML 形态（2026-10-22 实障 job-0d54a2：dialogue agent 连撞 16 轮读不到 story.txt）：
    //   `<function=read_state><parameter=path>story.txt</parameter></function>`
    //   旧解析只认 JSON 块 → args 恒为 {} → read_state(path="") 去读任务目录 → EISDIR。
    //   这里把 `<parameter=名>值</parameter>` 与 `<parameter name="名">值</parameter>` 都收进来；
    //   值看起来是 JSON（{…}/[…]）就解析成结构，否则保留字符串（不猜内容）。
    if (!Object.keys(args).length) {
      const paramRe = /<parameter\s*(?:=\s*|name\s*=\s*["'])([A-Za-z0-9_]+)\s*["']?\s*>([\s\S]*?)<\/parameter>/gi;
      let pm;
      while ((pm = paramRe.exec(body))) {
        const key = String(pm[1] || "").trim();
        if (!key) continue;
        const value = String(pm[2] ?? "").trim();
        const looksJson = /^[{[]/.test(value);
        if (looksJson) {
          try { args[key] = JSON.parse(value); continue; } catch { /* 解析不了就按字符串 */ }
        }
        args[key] = value;
      }
    }
    calls.push({ tool: fn[1], args: args && typeof args === "object" && !Array.isArray(args) ? args : {} });
  }
  return calls;
}
