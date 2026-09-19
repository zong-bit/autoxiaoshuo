import path from "node:path";
import { applyRegistryPatches } from "./agentRegistryPatch.js";
import { chatJson } from "./llm.js";
import { recordLine, stripThinking } from "./job/teamDialogue.js";
import { syncRegistriesFromDisk } from "./registries/store.js";
import { listImages } from "./store.js";
import { CONTEXT_COMPRESS_TOKENS, CONTEXT_LIMIT_TOKENS, TOKENS_PER_CHAR, UPLOADS_DIR, charsToTokens, tokenBudgetToChars } from "./settings.js";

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

// 资产目录：总控看不到图，只能按名字/标签盲下指令。这里把角色图、场景底图、位置图
// 列成一张带短 ID 的清单放进上下文，总控需要看哪张就在 requestImages 里点 ID，
// 第二轮把对应图片附上再拍板（自主读图，两轮制，不破坏 system 静态前缀）。
function assetKindShort(kind) {
  if (kind === "character") return "C";
  if (kind === "scene") return "S";
  if (kind === "position") return "P";
  if (kind === "blocking") return "B";
  return "X";
}

export async function buildAssetCatalog(job) {
  let images = [];
  try {
    images = await listImages();
  } catch {
    return { catalog: "", byId: new Map() };
  }
  const wanted = new Set(["character", "scene", "position", "blocking"]);
  const rows = [];
  const byId = new Map();
  let n = 0;
  for (const img of images) {
    const kind = String(img.kind || "");
    if (!wanted.has(kind)) continue;
    // 只列本任务相关的：任务引用过的图＋全局角色/场景图（角色/场景是全局资产，位置图按任务）
    const usedByJob = (job.images || []).some((j) => j.id === img.id);
    if ((kind === "position" || kind === "blocking") && !usedByJob) continue;
    n += 1;
    const shortId = `${assetKindShort(kind)}${n}`;
    byId.set(shortId, path.join(UPLOADS_DIR, img.filename));
    const note = String(img.note || img.label || "").slice(0, 40);
    rows.push(`- ${shortId}｜${kind === "character" ? "角色" : kind === "scene" ? "场景底图" : kind === "position" ? "位置图" : "站位标注"}｜${img.label || "未命名"}${note && note !== img.label ? `（${note}）` : ""}`);
    if (rows.length >= 40) break;
  }
  return { catalog: rows.join("\n"), byId };
}

// 解析总控输出的 requestImages：支持短 ID（C1/S2）或图片真实 id，去重、限 4 张，映射回文件路径。
function resolveRequestedImages(requested, byId) {
  const out = [];
  const seen = new Set();
  for (const raw of Array.isArray(requested) ? requested : []) {
    const key = String(raw || "").trim();
    if (!key) continue;
    const p = byId.get(key) || byId.get(key.toUpperCase());
    if (p && !seen.has(p)) {
      seen.add(p);
      out.push(p);
    }
    if (out.length >= 4) break;
  }
  return out;
}

// 解析总控输出的 requestLogs：{"segmentIndex": n或null, "keywords": [...], "limit": 数字}。
// 缺失、空对象、无任何有效过滤条件 → 返回 null（不取日志）。
function normalizeRequestLogs(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  const segRaw = raw.segmentIndex;
  const segmentIndex = Number.isInteger(Number(segRaw)) && Number(segRaw) >= 0 ? Number(segRaw) : null;
  const keywords = (Array.isArray(raw.keywords) ? raw.keywords : [])
    .map((k) => String(k || "").trim())
    .filter(Boolean)
    .slice(0, 8);
  const limit = Number(raw.limit) > 0 ? Math.min(Math.floor(Number(raw.limit)), 200) : 0;
  if (segmentIndex == null && !keywords.length && !limit) return null;
  return { segmentIndex, keywords, limit };
}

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
      // 总控可能挂本地模型（推理慢），120 秒会频繁误超；默认放宽到 30 分钟，设置里仍可覆盖。
      timeoutMs: Number(agent.timeoutMs ?? 1800000),
      visionEnabled: true,
      // 思考（reasoning）开关：总控默认关闭，设置里显式开启
      mainReasoning: agent.reasoning === true,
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
    // 总控按需取原始日志的防循环标志：每个任务求助全程最多取一次
    logFetchUsed: false,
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
      reasoning: d.reasoning || "",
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
// budgetChars＝**对话块的字数上限**（见 planContextBudget：先截对话、再压历史）。
// 超预算时从**最旧**的一端丢（尾部是最新拍板/指令，权重最高，宁丢旧不丢新）；
// 正文一律先剥思考（历史里可能已存着带思考的旧数据，且思考不该被喂回给模型）。
function buildHistoryBlock(job, settings, { budgetChars = 0 } = {}) {
  const state = job?.agentState;
  const parts = [];
  const summary = stripThinking(state?.summary || "");
  if (summary) parts.push(`【总导演摘要】${sliceText(summary, 3000)}`);
  const retention = Number(settings?.agent?.dialogueRetention ?? 6);
  const recent = (state?.dialogue || []).slice(-Math.max(2, retention) * 2);
  if (recent.length) {
    let lines = recent.map((d) => `${d.role === "user" ? "用户" : "总导演"}：${sliceText(stripThinking(d.content), 600)}`);
    if (Number(budgetChars) > 0) {
      const kept = [];
      let used = 0;
      for (let i = lines.length - 1; i >= 0; i -= 1) {
        const len = lines[i].length + 1;
        // 至少留一条：预算再紧也要让模型看到"上一句说了什么"，否则对话连续性直接断掉
        if (used + len > Number(budgetChars) && kept.length) break;
        used += len;
        kept.unshift(lines[i]);
      }
      lines = kept;
    }
    parts.push(`【对话历史】\n${lines.join("\n")}`);
  }
  return parts.length ? `${parts.join("\n")}\n` : "";
}

// 关键日志摘要：从 job.events 倒序挑关键事件，压成时间线放进总控上下文（user 尾部）。
// 过滤口径：type 为 error/warning，或 message 命中故障/进度关键词。
const LOG_DIGEST_KEYWORDS = ["视觉校验", "未通过", "渲染失败", "总控", "重试", "段完成", "畸变", "求助"];
const LOG_DIGEST_MAX_ITEMS = 15;

function isDigestEvent(event) {
  const type = String(event?.type || "");
  if (type === "error" || type === "warning") return true;
  const message = String(event?.message || "");
  return LOG_DIGEST_KEYWORDS.some((kw) => message.includes(kw));
}

// 事件时间 → "HH:MM"（本地时区，与前端日志展示一致）
function formatLogTime(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "--:--";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function buildLogDigest(job, limitChars = 1200) {
  const events = Array.isArray(job?.events) ? job.events : [];
  if (!events.length) return "";
  // 倒序取关键事件（最新优先），最多 15 条，再按时间正序输出
  const picked = [];
  for (let i = events.length - 1; i >= 0 && picked.length < LOG_DIGEST_MAX_ITEMS; i -= 1) {
    const ev = events[i];
    if (!isDigestEvent(ev)) continue;
    const message = String(ev?.message || "").trim();
    if (!message) continue;
    picked.push(`- ${formatLogTime(ev.at)} ${sliceText(message, 120)}`);
  }
  if (!picked.length) return "";
  picked.reverse();
  let block = `【近期运行日志】\n${picked.join("\n")}`;
  if (limitChars > 0 && block.length > limitChars) {
    // 截断时保尾（最近日志权重更高）
    block = `…${block.slice(-(limitChars - 1))}`;
  }
  return block;
}

// 期6：注册表摘要——把八类注册表压成一段紧凑清单放进总控上下文（user 尾部，动态内容不进 system）。
// 总控据此定位条目（如「把 SC003 光照改暖」）并给修改建议；条目 id 与流水线面板一致，可直接对照编辑。
function buildRegistryDigest(job, limitChars = 1800) {
  const r = job?.registries;
  if (!r || typeof r !== "object") return "";
  const rows = [];
  const clip = (s, n) => sliceText(String(s || ""), n);
  const bible = r.visualBible;
  if (bible && (bible.tone || bible.atmosphereSuffix)) {
    rows.push(`风格圣经：色调「${clip(bible.tone, 40)}」｜氛围「${clip(bible.atmosphereSuffix, 40)}」`);
  }
  const skel = Array.isArray(r.narrativeSkeleton?.chapters) ? r.narrativeSkeleton.chapters : [];
  if (skel.length) {
    rows.push(`叙事骨架：${skel.length} 拍（${clip(skel.map((c) => c.location).filter(Boolean).join("→"), 120)}）`);
  }
  const chars = Array.isArray(r.characterRegistry?.characters) ? r.characterRegistry.characters : [];
  for (const c of chars) {
    rows.push(`角色 ${c.id || "?"}｜${c.name}｜外貌：${clip(c.appearanceAnchor, 50)}｜服装：${clip(c.wardrobe, 30)}${c.voiceAssetId ? `｜音色:${c.voiceAssetId}` : ""}${c.humanConfirmed ? "｜已确认" : ""}`);
  }
  const props = Array.isArray(r.propRegistry?.props) ? r.propRegistry.props : [];
  for (const p of props) {
    rows.push(`道具 ${p.id || "?"}｜${p.name}｜${clip(p.appearanceAnchor, 50)}${p.recurring ? "｜反复出现" : ""}`);
  }
  const scenes = Array.isArray(r.sceneRegistry?.scenes) ? r.sceneRegistry.scenes : [];
  for (const s of scenes) {
    rows.push(`场景 ${s.id || "?"}｜${s.name}｜空间：${clip(s.space, 40)}｜光照：${clip(s.lighting, 30)}${s.baseImageId ? `｜基准图:${s.baseImageId}` : ""}${s.humanConfirmed ? "｜已确认" : ""}`);
  }
  const trans = Array.isArray(r.transitionRegistry?.transitions) ? r.transitionRegistry.transitions : [];
  for (const t of trans) {
    rows.push(`转场 ${t.id || "?"}｜第${(Number(t.segmentIndex) || 0) + 1}段 ${t.fromScene}→${t.toScene}｜${t.technique}${t.reason ? `（${clip(t.reason, 30)}）` : ""}`);
  }
  const sound = r.soundRegistry || {};
  const bindings = Array.isArray(sound.bindings) ? sound.bindings : [];
  if (bindings.length) {
    rows.push(`声线绑定：${bindings.length} 条（${clip([...new Set(bindings.map((b) => b.speaker))].join("、"), 80)}）`);
  }
  const script = r.scriptRegistry || {};
  const scriptScenes = Array.isArray(script.scenes) ? script.scenes : [];
  if (scriptScenes.length) {
    rows.push(`标准剧本：${scriptScenes.length} 场${script.humanConfirmed ? "（已人工确认）" : "（待审阅）"}`);
  }
  if (!rows.length) return "";
  let block = `【注册表摘要】（条目 id 与流水线面板一致，registryPatches 的 entryId 必须逐字取自这里）\n${rows.join("\n")}`;
  if (block.length > limitChars) block = `${block.slice(0, limitChars - 1)}…`;
  return block;
}

// 总控按需取原始日志：按 segmentIndex（匹配 data.segmentIndex 或 message 里的"第N段"）
// 和 keywords 过滤 job.events，输出 ≤2000 字的原始片段。
function fetchRawLogs(job, { segmentIndex = null, keywords = [], limit = 0 } = {}) {
  const events = Array.isArray(job?.events) ? job.events : [];
  const segIdx = Number.isInteger(segmentIndex) && segmentIndex >= 0 ? segmentIndex : null;
  const kwList = (Array.isArray(keywords) ? keywords : []).map((k) => String(k || "").trim()).filter(Boolean);
  let maxCount = Number(limit) > 0 ? Math.min(Number(limit), 200) : 0;
  const matched = [];
  for (const ev of events) {
    let hit = true;
    if (segIdx != null) {
      const dataIdx = Number(ev?.data?.segmentIndex);
      const msg = String(ev?.message || "");
      const msgHit = dataIdx === segIdx || msg.includes(`第${segIdx + 1}段`) || msg.includes(`第 ${segIdx + 1} 段`);
      hit = msgHit;
    }
    if (hit && kwList.length) {
      const text = `${String(ev?.message || "")} ${JSON.stringify(ev?.data || {})}`;
      hit = kwList.some((kw) => text.includes(kw));
    }
    if (!hit) continue;
    const line = `${formatLogTime(ev?.at)} [${ev?.type || "info"}] ${sliceText(ev?.message, 200)}`;
    if (maxCount && matched.length >= maxCount) matched.shift();
    matched.push(line);
  }
  if (!matched.length) return "";
  let out = matched.join("\n");
  if (out.length > 2000) out = `…${out.slice(-1999)}`; // 超长保尾
  return out;
}

function buildContextBlock(job, materials = {}) {
  const seg = materials.segmentPublic || null;
  const segIndex = materials.segmentIndex != null ? materials.segmentIndex : seg?.segmentIndex ?? null;
  const lines = [];
  lines.push(`【任务】${job.id} · 段 ${segIndex != null ? segIndex + 1 : "?"}/${(job.segments || []).length}${materials.segmentTitle ? `·「${sliceText(materials.segmentTitle, 40)}」` : ""}${materials.sceneName ? ` · 场景：${materials.sceneName}` : ""} · 阶段：${materials.kind || "chat"}`);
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
  if (materials.renderError) lines.push(`【渲染失败】${sliceText(materials.renderError, 300)}`);
  if (materials.verifyIssues) lines.push(`【校验反馈】${sliceText(materials.verifyIssues, 600)}`);
  if (materials.assetCatalog) lines.push(`【资产目录】（requestImages 用短 ID 索取，下轮附上）\n${materials.assetCatalog}`);
  if (materials.previousReply) lines.push(`【你上一轮回复】${sliceText(materials.previousReply, 400)}`);
  if (materials.attachedNote) lines.push(`【本轮附图】${materials.attachedNote}`);
  // 总控按需索取的原始日志（requestLogs 二轮机制附进下一轮 user 尾部）
  if (materials.rawLogs) lines.push(`【原始日志片段】\n${materials.rawLogs}`);
  const active = (job.agentState?.directives || []).filter((d) => d.active);
  if (active.length) lines.push(`【已下发指令】${sliceText(active.map((d) => d.text).join("；"), 600)}`);
  if (materials.question) lines.push(`【问题】${sliceText(materials.question, 400)}`);
  // 日志摘要拼在返回值末尾（chat/consult 两条路径的 buildContextBlock 产物都进 user，
  // 严格遵守"动态内容只进 user 尾部、system 字节级静态"的前缀缓存铁律）
  const digest = buildLogDigest(job);
  const registryDigest = buildRegistryDigest(job);
  const base = lines.filter(Boolean).join("\n");
  const tail = [registryDigest, digest].filter(Boolean).join("\n");
  return tail ? `${base}\n${tail}` : base;
}

// system prompt 必须是字节级静态的（唯一例外：settings 对象本身结构变化）。
// 前缀缓存（OpenAI/Anthropic/DeepSeek）按逐字节匹配，system 里任何动态值
// （配置项、时间戳、计数）一变化，整个会话缓存全部作废。
// 所有动态素材（任务状态、当前段、校验反馈、图片张数等）一律放 user 尾部，
// 参照 Claude Code「越不变越靠前，越常变越靠后」+ compaction trailing instruction 的做法。
function buildSystemPrompt() {
  return `你是这部 AI 短剧的总导演（总控 Agent）。你在当前任务的上下文里工作，只在两件事上被激活：
1) 用户主动向你提问或下达指令；
2) 流水线在两个卡壳点（位置图 H3 抽帧连续多版通不过视觉校验或渲染失败、某段极速验证反复重试都不过）向你求助拍板。
你能看到的素材：剧本全文、全局说明（导演笔记/机位/术语）、分段数据（镜头/站位/尾帧预测/容量检查）、H3 提示词、位置图布局与校验反馈、视觉校验 issues/feedback、本轮附带的图片（张数见 user 尾部）、资产目录（角色图/场景底图/位置图，见 user 尾部【资产目录】）、历史对话摘要与决策记录。
你可以自主读图：如果判断需要看某张资产图（例如核对场景底图里到底有没有某参照物、确认某角色参考图的妆造、看位置图实际摆位），在输出的 requestImages 里填写其短 ID（如 ["S1","C2"]，最多 4 张），本轮可先不下最终结论（decision.action 填 "none"，reply 说明你要看什么）；系统会在下一轮把这些图附上再问你一次，那时再给拍板。不需要看图时 requestImages 留空数组。
你可以自主取日志：如果摘要不够、需要某段原始运行日志查明故障原因，在输出的 requestLogs 里填写过滤条件（形如 {"segmentIndex": 数字或null, "keywords": ["关键词"], "limit": 数字}），本轮 decision.action 填 "none"，系统会在下一轮把【原始日志片段】附上再问你一次；不需要时 requestLogs 留空对象 {}（每个任务全程最多取一次日志）。
你可能看到近期运行日志摘要，可据此主动回答故障原因。
你可能看到【注册表摘要】（角色/场景/道具/转场/声线/剧本等条目的 id 与关键字段）。用户要求修改某条目（如「把 SC003 光照改暖」「乙的音色换成低沉男声」）时：先确认注册表里是否已有该条目，把修改写成 registryPatches 输出（kind=注册表类型、entryId=条目 id、field=字段名、value=新值），系统会立即应用并双写落盘；条目 id 必须逐字来自【注册表摘要】，摘要里没有对应条目就绝不要编造 id（该条会被拒绝），此时在 reply 里说明原因。可改字段：角色的 appearanceAnchor/wardrobe/build/voiceAssetId，场景的 space/lighting/palette/materials/visualAnchor/baseImagePrompt，道具的 appearanceAnchor/trajectory，转场的 technique/reason/description，骨架章节的 location/mood/summary，风格圣经的 tone/lighting/materials/cameraLanguage/atmosphereSuffix/negativeStyle（风格圣经 entryId 留空）。id/humanConfirmed 等确认标志你不能改。拿不准用户要改成什么时先追问，不要瞎填 value。
输出必须是单个 JSON 对象，所有键名加双引号：
{
  "reply": "给用户或流水线的中文说明（2-4 句）",
  "directives": [ { "text": "给下游模型可直接照做的具体中文指令", "scope": "global 或 segment", "segmentIndex": 数字或 null } ],
  "registryPatches": [ { "kind": "注册表类型", "entryId": "条目 id 或 null", "field": "字段名", "value": "新值" } ],
  "decision": { "action": "relax 或 promptFix 或 adjustLayout 或 degrade 或 none", "detail": "判断依据" },
  "requestImages": ["资产短ID，如 S1/C2/P1，最多4个；不需要则为空数组"],
  "requestLogs": { "segmentIndex": 数字或null, "keywords": ["关键词"], "limit": 数字; 不需要则为空对象{} },
  "systemNotes": "可空字符串；仅当你发现系统提示词/系统规则/流程本身有问题时才填写（例如某条规则互相矛盾、某处约束无法满足），这是写给人类看的，不会自动生效"
}
规则：
- 普通提问时 decision.action 填 "none"；只有求助时才必须四选一（adjustLayout=改布局 / relax=放宽校验 / promptFix=修提示词方向 / degrade=降级放行），并给出理由。若你先要看图或取日志，本轮 decision.action 填 "none" 并在 requestImages/requestLogs 提出，下一轮再拍板。
- 同一轮里 requestImages 与 requestLogs 最多只能提出一种；若都填了，系统先附图，日志需等下一轮再取。
- 指令只作用于镜头语言、人物站位、布局描述、校验阈值方向、H3 提示词、剧本原文或分段内容这类"作品内容"。
- 严禁改动系统提示词、工作流参数、校验规则等系统组件——发现问题请写进 systemNotes 报告给人类，由人类决定，绝不能写入 directives。
- 指令必须具体可执行（例如："删除第 3 段'推进聚焦面部'的运镜"、"把人物站位容差放宽到 18%"、"第 2 段沙发固定在画面左下 1/4 处"），不要泛泛而谈。
- 不要修改台词原文、不要重写剧本故事本身。
- 只有 directives 会注入后续生成环节；reply 和 systemNotes 不会自动生效。`;
}

async function callAgent({ job, settings, system, context, images = [], maxTokens, onStream = null }) {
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
    onStream,
  });
}

// 上下文装配（**顺序硬性**：先截对话块 → 再压历史）：见 planContextBudget 的说明。
// 为什么抽成一个函数：agentChat / agentConsult 两处必须同一口径，否则总控在两条路径上看到的
// "记忆"长度不一样，同一个问题问两次会得到不同答案（缓存前缀也会两套）。
async function prepareHistoryBlock(job, settings, onEvent = () => {}) {
  const plan = planContextBudget({ job, settings });
  // ① 先按预算截「对话块」（摘要＋最近 N 轮原文），从最旧的一端丢
  let block = buildHistoryBlock(job, settings, { budgetChars: plan.dialogueCapChars });
  // ② 截完仍到压缩线（说明压不动的那部分自己就顶满了）→ 压缩历史，再重建一次
  if (plan.compressNow) {
    const result = await maybeRollSummary(job, settings, onEvent);
    if (result?.ok) block = buildHistoryBlock(job, settings, { budgetChars: plan.dialogueCapChars });
  }
  return block;
}

// 用户主动对话：必定写入对话记录与指令；失败向上抛错（用户能看到原因）。
export async function agentChat({ job, settings, userText, images = [], materials = {}, onEvent = () => {}, onStream = null, persist = null }) {
  const state = initAgentState(job, settings);
  if (!isAgentConfigured(settings)) {
    throw new Error("总控 Agent 未配置：请在运行设置里开启并填写云端模型地址");
  }
  const question = sliceText(userText, 2000);
  // 上下文装配：**先按预算截对话块，再压历史**（把稳定的摘要前置、原文收窄，保证前后缀尽量稳定，
  // 命中云端前缀缓存）。压缩与截断的顺序见 prepareHistoryBlock / planContextBudget。
  const { catalog } = await buildAssetCatalog(job);
  const historyBlock = await prepareHistoryBlock(job, settings, onEvent);
  const context = `${historyBlock}${buildContextBlock(job, { ...materials, assetCatalog: catalog })}\n【用户】${question}`;
  // 流式转发：内容/思考增量推给调用方（SSE），同时本地累计正文与思考全文用于落库回看
  let reasoningBuf = "";
  let contentBuf = "";
  const streamFn = (piece) => {
    if (piece?.content) contentBuf += String(piece.content);
    if (piece?.reasoning && reasoningBuf.length < 4000) {
      reasoningBuf = (reasoningBuf + piece.reasoning).slice(0, 4000);
    }
    if (onStream) {
      try {
        onStream(piece);
      } catch {
        // 转发失败不影响对话主流程
      }
    }
  };
  let payload;
  try {
    payload = await callAgent({ job, settings, system: buildSystemPrompt(), context, images, onStream: streamFn });
  } catch (error) {
    // 模型没按 JSON 格式输出 / 超时 / 连接中断：把已经流式收到的正文原样落库并返回，
    // 而不是整体抛错。否则前端在 finally 里清掉流式缓冲、又拉不到落库消息，
    // 用户就会看到"回复先出现、过一会突然消失"（用户 2026-09-10 报障）。
    const failedAt = new Date().toISOString();
    state.dialogue.push({ role: "user", content: question, images: (images || []).filter(Boolean), directives: [], at: failedAt });
    state.dialogue.push({
      role: "assistant",
      // 落盘前剥思考：正文里混着的 <thinking>/「思考：」不进对话记录（reasoning 另存，仅前端回看用）
      content: sliceText(stripThinking(contentBuf) || `（总控回复失败：${error?.message || error}）`, 2000),
      reasoning: reasoningBuf,
      images: [],
      directives: [],
      at: failedAt,
    });
    state.budget.roundCount += 1;
    try {
      await maybeRollSummary(job, settings, onEvent);
    } catch {
      // 压缩失败不影响本轮落库
    }
    return {
      reply: contentBuf,
      directives: [],
      decision: normalizeDecision(null, "none"),
      systemNotes: [],
      registryPatches: { applied: [], rejected: [] },
      agentState: publicAgentState(job),
      error: String(error?.message || error),
    };
  }
  const directives = normalizeDirectives(payload?.directives);
  const decision = normalizeDecision(payload?.decision, "none");
  const systemNotes = normalizeSystemNotes(payload?.systemNotes);
  const now = new Date().toISOString();
  const reasoning = reasoningBuf;
  state.dialogue.push({ role: "user", content: question, images: (images || []).filter(Boolean), directives: [], at: now });
  state.dialogue.push({ role: "assistant", content: sliceText(stripThinking(payload?.reply || ""), 2000), reasoning, images: [], directives, at: now });
  recordDirectives(job, directives, { source: "chat" });
  recordSystemNotes(job, systemNotes);
  // 期6 遗留补齐：总控直接改注册表——结构化补丁逐条应用（双写落盘），结果回传前端展示
  let registryPatchResult = { applied: [], rejected: [] };
  if (Array.isArray(payload?.registryPatches) && payload.registryPatches.length) {
    // 打补丁前先从磁盘同步（文件比快照新时以文件为准），避免旧快照回写冲掉新数据
    await syncRegistriesFromDisk(job).catch(() => {});
    registryPatchResult = await applyRegistryPatches({
      job,
      patches: payload.registryPatches,
      persist,
    });
    const { applied, rejected } = registryPatchResult;
    if (applied.length) onEvent(`注册表已更新 ${applied.length} 处：${applied.map((a) => `${a.kind}${a.entryId ? `/${a.entryId}` : ""}.${a.field}`).join("；")}`);
    for (const r of rejected) onEvent(`注册表补丁被拒（${r.kind}${r.entryId ? `/${r.entryId}` : ""}.${r.field}）：${r.error}`);
  }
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
  return {
    reply: payload?.reply || "",
    directives,
    decision,
    systemNotes,
    registryPatches: registryPatchResult,
    agentState: publicAgentState(job),
  };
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
    // 资产目录（第一轮构建；第二轮沿用，避免重复读盘与短 ID 漂移）
    let byId = materials.__byId || new Map();
    let catalogText = materials.assetCatalog || "";
    if (!materials.__round2) {
      const built = await buildAssetCatalog(job);
      catalogText = built.catalog;
      byId = built.byId;
    }
    const baseImages = [materials.framePath, materials.tailFramePath].filter(Boolean);
    const images = materials.__round2 ? [...baseImages, ...(materials.extraImages || [])] : baseImages;
    const historyBlock = await prepareHistoryBlock(job, settings, onEvent);
    const context = `${historyBlock}${buildContextBlock(job, { ...materials, kind, question, assetCatalog: catalogText })}`;
    const payload = await callAgent({ job, settings, system: buildSystemPrompt(), context, images });
    // 两轮制自主读图：总控点名索取资产图 → 附上图再问一次拍板（最多两轮，防递归）
    if (!materials.__round2 && !job.controller?.signal?.aborted) {
      const requested = resolveRequestedImages(payload?.requestImages, byId);
      if (requested.length > 0) {
        onEvent(`总控索取 ${requested.length} 张资产图（${requested.map((p) => path.basename(p)).join("、")}），取图后二轮拍板`);
        return agentConsult({
          job,
          settings,
          kind,
          materials: {
            ...materials,
            __round2: true,
            __byId: byId,
            assetCatalog: catalogText,
            extraImages: requested,
            previousReply: payload?.reply || "",
            attachedNote: `总控索取的资产图已附上：${requested.map((p) => path.basename(p)).join("、")}`,
          },
          onEvent,
        });
      }
    }
    // 两轮制按需取日志：总控输出 requestLogs 过滤条件 → 附【原始日志片段】再问一次拍板。
    // 防无限循环：logFetchUsed 保证每个任务全程最多取一次；__round2 保证求助总深度不超两轮；
    // 本轮 action 按 none 处理（直接进二轮，不落决策）。
    if (!materials.__round2 && !job.controller?.signal?.aborted && !state.logFetchUsed) {
      const req = normalizeRequestLogs(payload?.requestLogs);
      if (req) {
        state.logFetchUsed = true;
        const raw = fetchRawLogs(job, req);
        if (raw) {
          onEvent(`总控索取原始日志（${req.segmentIndex != null ? `第${req.segmentIndex + 1}段` : "全段"}${req.keywords.length ? ` 关键词:${req.keywords.join("、")}` : ""}），附日志后二轮拍板`);
          return agentConsult({
            job,
            settings,
            kind,
            materials: {
              ...materials,
              __round2: true,
              __byId: byId,
              assetCatalog: catalogText,
              rawLogs: raw,
              previousReply: payload?.reply || "",
            },
            onEvent,
          });
        }
        onEvent("总控索取原始日志，但未匹配到相关记录，直接拍板");
      }
    }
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
      images: images.slice(0, 3), // 附图张数计入上下文当量（只存路径，不入库 base64）
      at: now,
    });
    state.budget.roundCount += 1;
    onEvent(`总控拍板：${decision.action} — ${sliceText(decision.detail, 200)}`);
    // 总控（总导演）的拍板结果同样落进任务对话线：用户要求"每个节点都可以互相对话探讨"，
    // 卡壳点的裁决必须留在团队记忆里（to＝求助方，记不清是谁求助就记给全体）。
    const asker = materials.requestFrom || materials.fromRole || "REV";
    await recordLine(job, {
      from: "GDIR",
      to: [asker],
      kind: "裁决",
      text: `【总控拍板·${kind}】${decision.action}——${sliceText(decision.detail, 300) || sliceText(payload?.reply || "", 300)}`,
      refs: { stage: "agent", segment: materials.segmentIndex ?? undefined },
    }).catch(() => {});
    return { reply: payload?.reply || "", directives, decision };
  } catch (error) {
    if (job.controller?.signal?.aborted) return null;
    onEvent(`总控求助失败，沿用原策略：${error.message}`);
    return null;
  }
}

// 「一段消息流水 → 一段摘要」的**唯一实现**（总控的滚动摘要、团队对话块的压缩共用这一份）。
// 为什么抽出来共用而不是各写一份：摘要提示词本身就是压缩口径（保留什么、未决问题怎么列）。
// 两处各写一份，迟早出现"总控的摘要记得待办、团队对话的摘要忘了"——而用户的红线恰恰是
// 「仍未解决/待回答的问题逐条保留，不得丢」。
//   · overlay：真正发起这次压缩调用的模型设置。总控传 agentSettingsOverlay(settings)（云端总控模型），
//     团队对话块传 job.settings（任务自己这次调用用的模型）——显式传入，不让本函数去猜该用谁的配置。
//   · requirement：调用方补充的口径（团队对话要求"逐条保留谁对谁/结论/未决问题"）。
// 思考不进摘要：出口再剥一次（splitThinking 幂等；万一压缩模型把推理混进摘要，这里兜住）。
// 失败一律返回 {ok:false,reason}，绝不抛：压缩是优化，不该把调用方（任务主流程）打挂。
export async function summarizeDialogueChunk({ job, old = "", text = "", maxChars = 4000, requirement = "", overlay = null, maxTokens = 1024 } = {}) {
  try {
    const result = await chatJson({
      system:
        "你是任务级上下文压缩器。把「旧摘要」与「新对话」压缩成一段中文摘要，必须保留：已拍板决策与理由、已下发指令、用户关注点、当前卡点、人物/场景关键约束，以及**仍未解决/待回答的问题（逐条列出，不得丢失）**。只写结论与事实，不要写思考过程。输出 JSON：{\"summary\":\"摘要文本\"}",
      user:
        `【旧摘要】\n${old || "（无）"}\n\n【新对话】\n${text}\n\n【压缩要求】摘要不超过 ${maxChars} 字；未决问题单独成句保留。` +
        (requirement ? `\n${requirement}` : ""),
      settings: overlay || {},
      maxTokens,
      signal: job?.controller?.signal,
    });
    const summary = stripThinking(String(result?.summary || ""));
    if (!summary) return { ok: false, reason: "模型返回空摘要" };
    return { ok: true, summary: sliceText(summary, maxChars) };
  } catch (error) {
    return { ok: false, reason: String(error?.message || error) };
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
  // 压缩触发线＝55k token 口径（用户定稿："55k 开始压缩，留点空间"）；上限 64k 只作"是否已超窗"的判据。
  const { compressAtChars, limitChars } = contextBudget(settings);
  const messages = state.dialogue?.length || 0;
  const rounds = Math.ceil(messages / 2);
  const stats = contextStats(job, settings);
  const overRetention = rounds > retention;
  // 预算判定不再叠加 rounds>KEEP_RAW_ROUNDS：2 轮内超预算（多为附图当量）同样触发，
  // 只是无更早内容可压时下面会明确返回原因，前端据此提示「减图/重开对话」而非按钮置灰死锁。
  const overBudget = stats.totalChars >= compressAtChars;
  if (!force && !overRetention && !overBudget) {
    return {
      ok: false,
      reason: `未达压缩阈值（保留 ${retention} 轮 / 压缩线 ${formatCount(compressAtChars)} 字≈${CONTEXT_COMPRESS_TOKENS} token）`,
    };
  }
  if (rounds <= KEEP_RAW_ROUNDS) {
    return {
      ok: false,
      reason: overBudget
        ? `已达压缩线（${formatCount(compressAtChars)} 字，上限 ${formatCount(limitChars)}）但原文只剩最近 ${KEEP_RAW_ROUNDS} 轮（附图当量占大头），无可压缩内容——请减少附图或重开对话`
        : "已是最精简",
    };
  }
  try {
    const old = stripThinking(state.summary || "");
    const keepMessages = KEEP_RAW_ROUNDS * 2;
    const toCompress = (state.dialogue || []).slice(0, Math.max(0, messages - keepMessages));
    // 压缩输入同样先剥思考：思考不该被摘要器"读进去"，否则它会以更凝练的形式留在摘要里继续进上下文
    const text = toCompress
      .map((d) => `${d.role === "user" ? "用户" : "总导演"}：${stripThinking(d.content)}`)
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
    // 真正的调用在 summarizeDialogueChunk（与团队对话块的压缩共用同一份提示词与剥思考口径）。
    const result = await summarizeDialogueChunk({
      job,
      old,
      text: compressText,
      maxChars,
      overlay: agentSettingsOverlay(settings),
    });
    // 摘要同样剥思考：万一压缩模型把推理混进摘要，这里再剥一次（否则它会被长期注入）
    if (!result.ok) return { ok: false, reason: result.reason };
    state.summary = result.summary;
    state.summaryUpdatedAt = new Date().toISOString();
    state.dialogue = (state.dialogue || []).slice(-keepMessages);
    onEvent(
      overBudget
        ? `总控上下文已达压缩线（${formatCount(stats.totalChars)} ≥ ${formatCount(compressAtChars)} 字≈${CONTEXT_COMPRESS_TOKENS} token；上限 ${CONTEXT_LIMIT_TOKENS} token），已自动压缩：原文保留最近 ${KEEP_RAW_ROUNDS} 轮`
        : `总控上下文已压缩：原文保留最近 ${KEEP_RAW_ROUNDS} 轮（摘要 ${formatCount(maxChars)} 上限）`,
    );
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error.message };
  }
}

// 实时上下文统计：原文轮数（1 轮＝一问一答） / 摘要字数 / 累计字数 / 压缩次数，供前端展示与按钮可用性判断。
// 图片也是上下文的一部分：每张附图按分辨率当量估算成"字"计入预算，避免文本逼近上限时
// 叠加图片实际超窗（视觉 token 不走字数统计）。
export const IMAGE_CHARS_PER_IMAGE = 2000; // 单张 960px 抽帧 ≈ 1000~2000 视觉 token ≈ 2000 字当量

// 上下文预算（**单一来源**＝settings.js 的 CONTEXT_LIMIT_TOKENS / CONTEXT_COMPRESS_TOKENS）。
// 用户定稿口径：「上下文设定为 64k，对那些 agent 应该足够了吧，55k 开始压缩，留点空间」。
// 内部一律按"字"统计（历史实现如此），只在常量层按 1 token ≈ 1.5 字 换算一次；
// 返回的 token 数是由实际生效的字数反算的，所以用户改了字数上限时 token 口径跟着走，不会两套数字。
export function contextBudget(settings) {
  const agent = settings?.agent || {};
  const defaultLimitChars = tokenBudgetToChars(CONTEXT_LIMIT_TOKENS);
  const defaultCompressChars = tokenBudgetToChars(CONTEXT_COMPRESS_TOKENS);
  // 64k 是**硬上限**：老配置里存着的历史值（实测 data/settings.json 是 100000 字＝150k token）
  // 会把口径顶回去，与用户定稿的"上限 64k"直接冲突，所以这里一律封顶到 token 口径推导出的字数。
  // 允许下调（前端设置面板仍按千字读写 maxContextChars），但不允许超过定稿上限。
  const limitChars = Math.min(Number(agent.maxContextChars ?? defaultLimitChars), defaultLimitChars);
  const compressAtChars = Math.min(Number(agent.compressAtChars ?? defaultCompressChars), defaultCompressChars, limitChars);
  return {
    limitChars,
    compressAtChars,
    // token 口径：等于默认就直接报常量原值（单一来源，不因换算取整而漂移）；
    // 被下调过则按实际生效的字数反算，保证报出来的 token 与真正生效的字数一致。
    limitTokens: limitChars === defaultLimitChars ? CONTEXT_LIMIT_TOKENS : charsToTokens(limitChars),
    compressAtTokens: compressAtChars === defaultCompressChars ? CONTEXT_COMPRESS_TOKENS : charsToTokens(compressAtChars),
    tokensPerChar: TOKENS_PER_CHAR,
  };
}

// 上下文装配计划：**顺序是硬性的**——①先按预算截「对话块」→ ②再看要不要压缩历史。
// 为什么不能反过来：对话块每轮都在变长，先压历史再拼对话块＝刚压完又被对话块顶回超窗，
// 而且压缩是有代价的（一次模型调用 + 摘要损耗），不该为"能被截断的对话块"付这个代价。
// reservedChars＝压不动的东西（摘要/附图当量/运行求助/日志摘要/注册表摘要）：要先从这里扣，
// 剩下的才是对话块的额度——额度为 0 说明连关键词材料都塞不下，那就只能靠压缩历史腾地方。
export function planContextBudget({ job, settings, dialogueChars = null } = {}) {
  const stats = contextStats(job, settings);
  const { limitChars, compressAtChars } = contextBudget(settings);
  const want = dialogueChars == null ? stats.dialogueChars : Number(dialogueChars);
  const reservedChars =
    stats.summaryChars + stats.imageChars + stats.consultChars + stats.logDigestChars + stats.registryDigestChars;
  const dialogueCapChars = Math.max(0, compressAtChars - reservedChars);
  const cappedDialogueChars = Math.min(want, dialogueCapChars);
  const projectedChars = reservedChars + cappedDialogueChars;
  return {
    ...contextBudget(settings),
    reservedChars,
    dialogueCapChars,
    cappedDialogueChars,
    dialogueTrimmed: want > cappedDialogueChars,
    projectedChars,
    overLimit: projectedChars > limitChars,
    // 对话块已经按预算截过还到线 → 只能压缩历史（用户口径："先截对话、再压历史"）
    compressNow: projectedChars >= compressAtChars,
    stats,
  };
}

export function contextStats(job, settings) {
  const state = job?.agentState;
  const dialogue = state?.dialogue || [];
  const consultations = state?.consultations || [];
  const summaryChars = (state?.summary || "").length;
  const dialogueChars = dialogue.reduce((sum, d) => sum + String(d?.content || "").length, 0);
  const imageChars = dialogue.reduce((sum, d) => sum + (Array.isArray(d.images) ? d.images.length : 0), 0) * IMAGE_CHARS_PER_IMAGE;
  // 运行中求助同样占用真实上下文（问题＋拍板＋附图），此前完全不计导致统计远低于实际用量。
  const consultChars = consultations.reduce(
    (sum, c) =>
      sum +
      String(c?.trigger || "").length +
      String(c?.verifyIssues || "").length +
      String(c?.decision?.detail || "").length,
    0,
  );
  const consultImageChars = consultations.reduce(
    (sum, c) => sum + (Array.isArray(c?.images) ? c.images.length : 0) * IMAGE_CHARS_PER_IMAGE,
    0,
  );
  const rounds = Math.ceil(dialogue.length / 2);
  const retention = Number(settings?.agent?.dialogueRetention ?? 6);
  const budget = contextBudget(settings);
  const { limitChars: maxContextChars, compressAtChars } = budget;
  // 日志摘要每轮都拼在 user 尾部，占用真实上下文（第四期验收：计入 totalChars）
  const logDigestChars = buildLogDigest(job).length;
  // 注册表摘要同样每轮拼在 user 尾部（期6）
  const registryDigestChars = buildRegistryDigest(job).length;
  const totalChars = summaryChars + dialogueChars + imageChars + consultChars + consultImageChars + logDigestChars + registryDigestChars;
  return {
    dialogueRounds: rounds,
    dialogueTurns: rounds,
    summaryChars,
    dialogueChars,
    imageChars,
    consultChars: consultChars + consultImageChars,
    logDigestChars,
    registryDigestChars,
    totalChars,
    totalTokens: charsToTokens(totalChars),
    retention,
    keepRawRounds: KEEP_RAW_ROUNDS,
    maxContextChars,
    compressAtChars,
    maxContextTokens: budget.limitTokens,
    compressAtTokens: budget.compressAtTokens,
    summaryMaxChars: Number(settings?.agent?.summaryMaxChars ?? 4000),
    roundCount: state?.budget?.roundCount || 0,
    compressible: rounds > KEEP_RAW_ROUNDS,
    // overBudget＝已达**压缩线**（55k 口径），到它就压；overLimit＝已过上限（64k 口径）
    overBudget: totalChars >= compressAtChars,
    overLimit: totalChars > maxContextChars,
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
