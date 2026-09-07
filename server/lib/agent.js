import path from "node:path";
import { chatJson } from "./llm.js";

// 总控 Agent（总导演）：任务级长上下文助手。
// 设计原则：
// 1. 惰性激活——默认零 token；只在用户主动对话或两个卡壳点（位置图连续失败、极速验证
//    反复不过）求助时调用，调用方必须先用 isAgentConfigured 短路。
// 2. 权限边界——总控的 directives 只作用于"作品内容"（H3 提示词/剧本原文/分段/布局/校验方向），
//    注入 globalNotes 槽位；系统提示词/系统组件问题只能写进 systemNotes 报告给人类，不自动生效。
// 3. 上下文管理——滚动摘要 + 关键决策快照 + 最近 N 轮对话原文，全部阈值可配置。
// 4. 求助失败永不阻塞/永不误停（返回 null 走现状）；总控明确无解（degrade/none）时由调用方停止任务+警报。

const DEFAULT_ACTIONS = new Set(["relax", "promptFix", "adjustLayout", "degrade", "none"]);
const CONSULTATION_LIMIT = 50;

// 字符数 → 人类可读：12000 → "12K 字"，3500 → "3.5K 字"，800 → "800 字"
function formatCount(value) {
  const v = Number(value) || 0;
  if (v < 1000) return `${Math.round(v)} 字`;
  const k = v / 1000;
  return `${k % 1 === 0 ? k.toFixed(0) : k.toFixed(1)}K 字`;
}

export function isAgentConfigured(settings) {
  const agent = settings?.agent || {};
  return Boolean(
    agent.enabled &&
      String(agent.baseUrl || "").trim() &&
      String(agent.model || "").trim(),
  );
}

// 返回 chatJson 可用的 settings 覆盖：走独立云端模型，与本地 vLLM 完全隔离。
// 关键：必须显式 visionEnabled=true 否则图片附件被 chatJson 丢弃；不设 vision.model
// → routeVision=false，图片直接走总控自己的 model/baseUrl（云端视觉模型）。
export function agentSettingsOverlay(settings) {
  const agent = settings?.agent || {};
  return {
    llm: {
      baseUrl: String(agent.baseUrl || "").trim(),
      model: String(agent.model || "").trim(),
      apiKey: agent.apiKey || "",
      temperature: Number(agent.temperature ?? 0.7),
      maxTokens: Number(agent.maxTokens ?? 2048),
      timeoutMs: Number(agent.timeoutMs ?? 120000),
      visionEnabled: true,
    },
  };
}

export function initAgentState(job, settings) {
  if (job.agentState && typeof job.agentState === "object") return job.agentState;
  const state = {
    version: 1,
    initializedAt: new Date().toISOString(),
    summary: "",
    summaryUpdatedAt: null,
    dialogue: [],
    directives: [],
    systemNotes: [],
    consultations: [],
    budget: { roundCount: 0, lastRollAt: null },
  };
  job.agentState = state;
  return state;
}

export function publicAgentState(job) {
  const state = job?.agentState || {};
  return {
    version: state.version || 1,
    initializedAt: state.initializedAt || null,
    summary: state.summary || "",
    summaryUpdatedAt: state.summaryUpdatedAt || null,
    dialogue: (state.dialogue || []).map((d) => ({
      role: d.role,
      content: d.content,
      images: d.images || [],
      directives: d.directives || [],
      at: d.at,
    })),
    directives: (state.directives || []).map((d) => ({ ...d })),
    systemNotes: (state.systemNotes || []).map((n) => ({ ...n })),
    consultations: (state.consultations || []).map((c) => ({ ...c })),
    contextStats: contextStats(job, job?.settings || {}),
  };
}

// 生成可注入下游的指令文本块（只含 active 指令；段级按 segmentIndex 命中）。
export function directivesBlock(job, { segmentIndex = null, maxChars = 1200 } = {}) {
  const state = job?.agentState;
  if (!state) return "";
  const lines = [];
  for (const d of state.directives || []) {
    if (!d.active) continue;
    if (d.scope === "segment") {
      if (segmentIndex == null || d.segmentIndex !== segmentIndex) continue;
      lines.push(`- [第 ${d.segmentIndex + 1} 段] ${d.text}`);
    } else {
      lines.push(`- [全局] ${d.text}`);
    }
  }
  if (!lines.length) return "";
  let block = `\n\n【总导演指令】\n${lines.join("\n")}`;
  if (Number(maxChars) > 0 && block.length > Number(maxChars)) {
    block = `${block.slice(0, Number(maxChars))}…`;
  }
  return block;
}

// 注入点用：baseNotes（全局说明）+ 总导演指令块，未配置/无指令时原样返回。
export function effectiveNotes(job, baseNotes = "", { segmentIndex = null, maxChars = null } = {}) {
  const base = String(baseNotes || "");
  const block = directivesBlock(job, { segmentIndex, maxChars });
  if (!block) return base;
  return base ? base + block : block.trimStart();
}

export function recordDirectives(job, directives, { source = "chat" } = {}) {
  if (!Array.isArray(directives) || !directives.length) return;
  const state = initAgentState(job, job.settings || {});
  state.directives = [...(state.directives || []), ...directives];
}

function sliceText(value, max) {
  const text = String(value ?? "").trim();
  if (!max || text.length <= max) return text;
  return `${text.slice(0, max)}…`;
}

function normalizeDirectives(raw) {
  const out = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const text = String(item?.text || "").trim();
    if (!text) continue;
    const scope = String(item?.scope || "global").trim() === "segment" ? "segment" : "global";
    out.push({
      id: `d_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`,
      text: sliceText(text, 400),
      scope,
      segmentIndex: scope === "segment" ? Number(item?.segmentIndex) : null,
      active: true,
      source: "agent",
      at: new Date().toISOString(),
    });
  }
  return out;
}

function normalizeDecision(raw, fallback) {
  const action = String(raw?.action || "").trim();
  return {
    action: DEFAULT_ACTIONS.has(action) ? action : fallback,
    detail: sliceText(raw?.detail, 300),
  };
}

function normalizeSystemNotes(raw) {
  const text = String(raw || "").trim();
  if (!text) return null;
  return { id: `n_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text: sliceText(text, 800), read: false, at: new Date().toISOString() };
}

function recordSystemNotes(job, notes) {
  if (!notes) return;
  const state = initAgentState(job, job.settings || {});
  state.systemNotes = [...(state.systemNotes || []), notes];
}

function recordConsultation(job, entry) {
  const state = initAgentState(job, job.settings || {});
  const list = [...(state.consultations || []), { id: `c_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, ...entry }];
  state.consultations = list.slice(-CONSULTATION_LIMIT);
}

// 对话历史块：摘要永远在原文之前（稳定前缀在前，KV/前缀缓存友好）；
// 原文只保留最近 retention 轮（1 轮＝用户问一句＋总导演答一句，2 条消息）。
function buildHistoryBlock(job, settings) {
  const state = job?.agentState;
  const parts = [];
  if (state?.summary) parts.push(`【总导演摘要】${sliceText(state.summary, 3000)}`);
  const retention = Number(settings?.agent?.dialogueRetention ?? 6);
  const recent = (state?.dialogue || []).slice(-Math.max(2, retention) * 2);
  if (recent.length) {
    const lines = recent.map((d) => `${d.role === "user" ? "用户" : "总导演"}：${sliceText(d.content, 600)}`);
    parts.push(`【对话历史】\n${lines.join("\n")}`);
  }
  return parts.length ? `${parts.join("\n")}\n` : "";
}

function buildContextBlock(job, materials = {}) {
  const seg = materials.segmentPublic || null;
  const segIndex = materials.segmentIndex != null ? materials.segmentIndex : seg?.segmentIndex ?? null;
  const lines = [];
  lines.push(`【任务】${job.id} · 段 ${segIndex != null ? segIndex + 1 : "?"}/${(job.segments || []).length} · 阶段：${materials.kind || "chat"}`);
  lines.push(`【剧本原文】${sliceText(materials.story || job.story, 1500)}`);
  lines.push(`【全局说明】${sliceText(materials.notes || job.notes, 800)}`);
  if (seg) {
    lines.push(`【当前分段】标题：${sliceText(seg.title, 80)}；内容：${sliceText(seg.storyText, 600)}`);
    const cps = Array.isArray(seg.characterPositions) ? seg.characterPositions : [];
    if (cps.length) {
      lines.push(`【站位】${sliceText(cps.map((c) => (typeof c === "string" ? c : `${c?.name || "?"}:${c?.position || ""}`)).join("；"), 400)}`);
    }
    if (seg.cameraPlan?.shots?.length) {
      lines.push(`【镜头】${sliceText(seg.cameraPlan.shots.map((s) => s.description || s.direction || "").filter(Boolean).join(" → "), 500)}`);
    }
    if (seg.tailFramePrediction) lines.push(`【尾帧预测】${sliceText(seg.tailFramePrediction, 300)}`);
    if (seg.fitCheck?.reason) lines.push(`【容量检查】${sliceText(seg.fitCheck.reason, 300)}`);
  }
  if (materials.promptBody) lines.push(`【H3 提示词】${sliceText(materials.promptBody, 1200)}`);
  if (materials.layoutBrief) lines.push(`【位置布局】${sliceText(materials.layoutBrief, 600)}`);
  if (materials.verifyIssues) lines.push(`【校验反馈】${sliceText(materials.verifyIssues, 600)}`);
  const active = (job.agentState?.directives || []).filter((d) => d.active);
  if (active.length) lines.push(`【已下发指令】${sliceText(active.map((d) => d.text).join("；"), 600)}`);
  if (materials.question) lines.push(`【问题】${sliceText(materials.question, 400)}`);
  return lines.filter(Boolean).join("\n");
}

// system prompt 必须是字节级静态的（唯一例外：settings 对象本身结构变化）。
// 前缀缓存（OpenAI/Anthropic/DeepSeek）按逐字节匹配，system 里任何动态值
// （配置项、时间戳、计数）一变化，整个会话缓存全部作废。
// 所有动态素材（任务状态、当前段、校验反馈、图片张数等）一律放 user 尾部，
// 参照 Claude Code「越不变越靠前，越常变越靠后」+ compaction trailing instruction 的做法。
function buildSystemPrompt() {
  return `你是这部 AI 短剧的总导演（总控 Agent）。你在当前任务的上下文里工作，只在两件事上被激活：
1) 用户主动向你提问或下达指令；
2) 流水线在两个卡壳点（位置图 H3 抽帧连续多版通不过视觉校验、某段极速验证反复重试都不过）向你求助拍板。
你能看到的素材：剧本全文、全局说明（导演笔记/机位/术语）、分段数据（镜头/站位/尾帧预测/容量检查）、H3 提示词、位置图布局与校验反馈、视觉校验 issues/feedback、本轮附带的图片（张数见 user 尾部）、历史对话摘要与决策记录。
输出必须是单个 JSON 对象，所有键名加双引号：
{
  "reply": "给用户或流水线的中文说明（2-4 句）",
  "directives": [ { "text": "给下游模型可直接照做的具体中文指令", "scope": "global 或 segment", "segmentIndex": 数字或 null } ],
  "decision": { "action": "relax 或 promptFix 或 adjustLayout 或 degrade 或 none", "detail": "判断依据" },
  "systemNotes": "可空字符串；仅当你发现系统提示词/系统规则/流程本身有问题时才填写（例如某条规则互相矛盾、某处约束无法满足），这是写给人类看的，不会自动生效"
}
规则：
- 普通提问时 decision.action 填 "none"；只有求助时才必须四选一（adjustLayout=改布局 / relax=放宽校验 / promptFix=修提示词方向 / degrade=降级放行），并给出理由。
- 指令只作用于镜头语言、人物站位、布局描述、校验阈值方向、H3 提示词、剧本原文或分段内容这类"作品内容"。
- 严禁改动系统提示词、工作流参数、校验规则等系统组件——发现问题请写进 systemNotes 报告给人类，由人类决定，绝不能写入 directives。
- 指令必须具体可执行（例如："删除第 3 段'推进聚焦面部'的运镜"、"把人物站位容差放宽到 18%"、"第 2 段沙发固定在画面左下 1/4 处"），不要泛泛而谈。
- 不要修改台词原文、不要重写剧本故事本身。
- 只有 directives 会注入后续生成环节；reply 和 systemNotes 不会自动生效。`;
}

async function callAgent({ job, settings, system, context, images = [], maxTokens }) {
  const cfg = settings?.agent || {};
  const imagesList = (images || [])
    .filter((p) => p && typeof p === "string")
    .slice(0, Number(cfg.maxImages ?? 4));
  return chatJson({
    system,
    user: context,
    settings: agentSettingsOverlay(settings),
    maxTokens: Number(maxTokens || (cfg.maxTokens ?? 2048)),
    images: imagesList,
    signal: job.controller?.signal,
  });
}

// 用户主动对话：必定写入对话记录与指令；失败向上抛错（用户能看到原因）。
export async function agentChat({ job, settings, userText, images = [], materials = {}, onEvent = () => {} }) {
  const state = initAgentState(job, settings);
  if (!isAgentConfigured(settings)) {
    throw new Error("总控 Agent 未配置：请在运行设置里开启并填写云端模型地址");
  }
  const question = sliceText(userText, 2000);
  // 预算触发压缩（最大上下文超限/超保留轮数）先于调用：把稳定的摘要前置、原文收窄，
  // 保证发给模型的前缀尽量稳定（system→摘要→原文→新问题），命中云端前缀缓存。
  await maybeRollSummary(job, settings, onEvent);
  const context = `${buildHistoryBlock(job, settings)}${buildContextBlock(job, materials)}\n【用户】${question}`;
  const payload = await callAgent({ job, settings, system: buildSystemPrompt(), context, images });
  const directives = normalizeDirectives(payload?.directives);
  const decision = normalizeDecision(payload?.decision, "none");
  const systemNotes = normalizeSystemNotes(payload?.systemNotes);
  const now = new Date().toISOString();
  state.dialogue.push({ role: "user", content: question, images: (images || []).filter(Boolean), directives: [], at: now });
  state.dialogue.push({ role: "assistant", content: sliceText(payload?.reply || "", 2000), images: [], directives, at: now });
  recordDirectives(job, directives, { source: "chat" });
  recordSystemNotes(job, systemNotes);
  if (decision.action !== "none") {
    recordConsultation(job, {
      kind: materials.kind || "chat",
      segmentIndex: materials.segmentIndex ?? null,
      trigger: sliceText(question, 300),
      verifyIssues: "",
      decision,
      directiveIds: directives.map((d) => d.id),
      at: now,
    });
  }
  state.budget.roundCount += 1;
  await maybeRollSummary(job, settings, onEvent);
  return { reply: payload?.reply || "", directives, decision, systemNotes, agentState: publicAgentState(job) };
}

// 卡壳点求助：成功返回 {reply, directives, decision}；任何失败（未配置/超时/网络/解析/取消）
// 一律返回 null——调用方必须走现有逻辑，绝不因求助失败阻塞或误停任务。
export async function agentConsult({ job, settings, kind, materials = {}, onEvent = () => {} }) {
  try {
    if (!isAgentConfigured(settings)) return null;
    const state = initAgentState(job, settings);
    const question =
      materials.question ||
      (kind === "positionDraft"
        ? "位置图连做多版均未通过视觉校验（问题如上），请拍板：改布局 / 放宽校验 / 修提示词方向 / 降级放行？"
        : "极速验证反复重试仍未通过（尾帧/过程校验），请拍板：改布局 / 放宽校验 / 修提示词方向 / 降级放行？");
    await maybeRollSummary(job, settings, onEvent);
    const context = `${buildHistoryBlock(job, settings)}${buildContextBlock(job, { ...materials, kind, question })}`;
    const images = [materials.framePath, materials.tailFramePath].filter(Boolean);
    const payload = await callAgent({ job, settings, system: buildSystemPrompt(), context, images });
    const decision = normalizeDecision(payload?.decision, "degrade");
    const directives = normalizeDirectives(payload?.directives);
    const systemNotes = normalizeSystemNotes(payload?.systemNotes);
    recordDirectives(job, directives, { source: "consult" });
    recordSystemNotes(job, systemNotes);
    const now = new Date().toISOString();
    recordConsultation(job, {
      kind,
      segmentIndex: materials.segmentIndex ?? null,
      trigger: sliceText(materials.verifyIssues || materials.tailIssues || materials.processFeedback || question, 300),
      verifyIssues: sliceText(materials.verifyIssues || materials.tailIssues || "", 600),
      decision,
      directiveIds: directives.map((d) => d.id),
      at: now,
    });
    state.budget.roundCount += 1;
    onEvent(`总控拍板：${decision.action} — ${sliceText(decision.detail, 200)}`);
    return { reply: payload?.reply || "", directives, decision };
  } catch (error) {
    if (job.controller?.signal?.aborted) return null;
    onEvent(`总控求助失败，沿用原策略：${error.message}`);
    return null;
  }
}

// 滚动摘要：对话超过保留轮数、或上下文总量超过最大窗口时（或手动强制），
// 把最早的几轮压进摘要，原文只留最近 KEEP_RAW_ROUNDS 轮。
// 压缩失败（云端挂）返回 {ok:false, reason}，保留全部轮次，不影响功能；手动压缩据此给前端提示。
// 触发与提示词顺序参照社区通用做法（MemGPT/Letta 的 token 预算、Claude Code 的 auto-compact、
// LangChain ConversationSummaryBufferMemory）：压缩指令放 system（在内容之前），摘要永远置于原文之前。
const KEEP_RAW_ROUNDS = 2; // 压缩后保留的原文轮数（1 轮＝一问一答）
async function maybeRollSummary(job, settings, onEvent = () => {}, { force = false } = {}) {
  const state = job.agentState;
  if (!state) return { ok: false, reason: "无对话" };
  const retention = Number(settings?.agent?.dialogueRetention ?? 6); // 轮
  const maxContextChars = Number(settings?.agent?.maxContextChars ?? 12000);
  const messages = state.dialogue?.length || 0;
  const rounds = Math.ceil(messages / 2);
  const stats = contextStats(job, settings);
  const overRetention = rounds > retention;
  const overBudget = stats.totalChars > maxContextChars && rounds > KEEP_RAW_ROUNDS;
  if (!force && !overRetention && !overBudget) {
    return { ok: false, reason: `未达压缩阈值（保留 ${retention} 轮 / 最大上下文 ${formatCount(maxContextChars)}）` };
  }
  if (force && rounds <= KEEP_RAW_ROUNDS) return { ok: false, reason: "已是最精简" };
  try {
    const old = state.summary || "";
    const keepMessages = KEEP_RAW_ROUNDS * 2;
    const toCompress = (state.dialogue || []).slice(0, Math.max(0, messages - keepMessages));
    const text = toCompress
      .map((d) => `${d.role === "user" ? "用户" : "总导演"}：${d.content}`)
      .join("\n");
    const maxChars = Number(settings?.agent?.summaryMaxChars ?? 4000);
    // 超长对话压缩输入保头＋保尾（尾部权重更高：最新决策/指令都在后面），
    // 只裁中段，避免旧的一刀切尾截断把最近的拍板记录静默丢掉。
    const COMPRESS_INPUT_LIMIT = 6000;
    const compressText =
      text.length <= COMPRESS_INPUT_LIMIT
        ? text
        : `${text.slice(0, 1500)}\n…（中段超长已省略，保留开头与最近对话）…\n${text.slice(-(COMPRESS_INPUT_LIMIT - 1500))}`;
    // 压缩调用同样遵守缓存顺序：system 纯静态（无任何动态值），旧摘要＋新对话放前，
    // 动态的压缩要求（字数上限）作为 trailing instruction 放 user 末尾。
    // 参照 Claude Code compaction（复用主会话前缀 + 尾部压缩指令）与 pi-deepseek-cache
    // （system+tools+shadowed messages+trailing instruction）的做法，前缀稳定可命中缓存。
    const result = await chatJson({
      system: `你是任务级上下文压缩器。把「旧摘要」与「新对话」压缩成一段中文摘要，必须保留：已拍板决策与理由、已下发指令、用户关注点、当前卡点、人物/场景关键约束。输出 JSON：{"summary":"摘要文本"}`,
      user: `【旧摘要】\n${old || "（无）"}\n\n【新对话】\n${compressText}\n\n【压缩要求】摘要不超过 ${maxChars} 字。`,
      settings: agentSettingsOverlay(settings),
      maxTokens: 1024,
      signal: job.controller?.signal,
    });
    const summary = String(result?.summary || "").trim();
    if (!summary) return { ok: false, reason: "模型返回空摘要" };
    state.summary = sliceText(summary, maxChars);
    state.summaryUpdatedAt = new Date().toISOString();
    state.dialogue = (state.dialogue || []).slice(-keepMessages);
    onEvent(
      overBudget
        ? `总控上下文超限（${formatCount(stats.totalChars)} > 最大 ${formatCount(maxContextChars)}），已自动压缩：原文保留最近 ${KEEP_RAW_ROUNDS} 轮`
        : `总控上下文已压缩：原文保留最近 ${KEEP_RAW_ROUNDS} 轮（摘要 ${formatCount(maxChars)} 上限）`,
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

// 实时上下文统计：原文轮数（1 轮＝一问一答） / 摘要字数 / 累计字数 / 压缩次数，供前端展示与按钮可用性判断。
// 图片也是上下文的一部分：每张附图按分辨率当量估算成"字"计入预算，避免文本逼近上限时
// 叠加图片实际超窗（视觉 token 不走 maxContextChars 统计）。
export const IMAGE_CHARS_PER_IMAGE = 2000; // 单张 960px 抽帧 ≈ 1000~2000 视觉 token ≈ 2000 字当量
export function contextStats(job, settings) {
  const state = job?.agentState;
  const dialogue = state?.dialogue || [];
  const summaryChars = (state?.summary || "").length;
  const dialogueChars = dialogue.reduce((sum, d) => sum + String(d?.content || "").length, 0);
  const imageChars = dialogue.reduce((sum, d) => sum + (Array.isArray(d.images) ? d.images.length : 0), 0) * IMAGE_CHARS_PER_IMAGE;
  const rounds = Math.ceil(dialogue.length / 2);
  const retention = Number(settings?.agent?.dialogueRetention ?? 6);
  const maxContextChars = Number(settings?.agent?.maxContextChars ?? 12000);
  const totalChars = summaryChars + dialogueChars + imageChars;
  return {
    dialogueRounds: rounds,
    dialogueTurns: rounds,
    summaryChars,
    dialogueChars,
    imageChars,
    totalChars,
    retention,
    keepRawRounds: KEEP_RAW_ROUNDS,
    maxContextChars,
    summaryMaxChars: Number(settings?.agent?.summaryMaxChars ?? 4000),
    roundCount: state?.budget?.roundCount || 0,
    compressible: rounds > KEEP_RAW_ROUNDS,
    overBudget: totalChars > maxContextChars,
    summaryUpdatedAt: state?.summaryUpdatedAt || null,
  };
}

// 手动压缩：立即把更早的对话压进滚动摘要（只保留最近 KEEP_RAW_ROUNDS 轮原文）。已是最精简时不调模型。
export async function compressAgentContext({ job, settings, onEvent = () => {} }) {
  const state = initAgentState(job, settings);
  const rounds = Math.ceil((state.dialogue?.length || 0) / 2);
  if (rounds <= KEEP_RAW_ROUNDS) {
    return { compressed: false, reason: `已是最精简（原文只剩 ${KEEP_RAW_ROUNDS} 轮以内）`, agentState: publicAgentState(job) };
  }
  const result = await maybeRollSummary(job, settings, onEvent, { force: true });
  if (!result.ok) {
    return { compressed: false, reason: result.reason || "压缩失败", agentState: publicAgentState(job) };
  }
  return { compressed: true, reason: "", agentState: publicAgentState(job) };
}
