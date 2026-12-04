// 干净的 LLM 客户端（v2 唯一一份传输实现）：支持 OpenAI 与 Anthropic 两种格式，
// 带超时 / 重试 / 可选流式；连接信息从旧配置读（settings.llm，见 settings.js）。
// 只做传输：返回 { text, reasoning, usage, finishReason, model }，**不解析内容含义**。
//
// 多模态传图（**唯一一份实现**）：所有模型都支持视觉调用，**没有单独的视觉模型设置**——
// 调用方给 images=[本地图片路径]，本文件负责缩放/压缩后按 apiFormat 组装进请求：
//   · Anthropic /v1/messages：content 里插 {type:"image", source:{type:"base64", media_type, data}}
//   · OpenAI  /chat/completions：content 里插 {type:"image_url", image_url:{url:"data:...;base64,..."}}
// 图片读不到 / 处理失败 → **如实抛错**（不静默跳过、不发空图）。
import http from "node:http";
import https from "node:https";
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { V2_ROOT } from "./paths.js";

const execFileP = promisify(execFile);

// —— 传图口径（控制体积；不放大，避免无谓增大）——
const IMAGE_MAX_SIDE = 1536;        // 长边上限（像素）
const IMAGE_MAX_BYTES = 3_500_000;  // 单张压缩后目标上限（字节），超了就再压
// 中间 JPEG 的落地目录：**不用系统临时目录**（系统临时目录在 C 盘，C 盘一满 ffmpeg 直接写失败），
// 统一放工作区的 out/llm-img/ 下，转完即删。
const IMG_TMP_ROOT = String(process.env.V2_LLM_IMG_TMP || "").trim() || path.join(V2_ROOT, "..", "out", "llm-img");

// 单张图：读得到就用 ffmpeg 缩放/压缩成 JPEG（长边 ≤ IMAGE_MAX_SIDE，体积压到目标以下）；
// 读不到 / 转码失败 **如实抛错**（含路径与底层原因），绝不静默当没这张图。
async function prepareImage(input) {
  const file = typeof input === "string" ? input : String(input?.path || "");
  if (!file) throw new Error("传图失败：图片项没有路径（应为本地文件路径字符串）");
  let srcStat;
  try {
    srcStat = await fs.stat(file);
  } catch (error) {
    throw new Error(`图片读不到：${file}（${String(error?.message || error)}）`);
  }
  if (!srcStat.isFile()) throw new Error(`图片读不到：${file}（不是一个文件）`);
  await fs.mkdir(IMG_TMP_ROOT, { recursive: true });
  const dir = await fs.mkdtemp(path.join(IMG_TMP_ROOT, "img-"));
  try {
    let attempt = 0;
    let out = "";
    let bytes = 0;
    for (const side of [IMAGE_MAX_SIDE, 1024, 768]) {
      attempt += 1;
      out = path.join(dir, `img-${attempt}.jpg`);
      const filter = `scale='min(${side},iw)':'min(${side},ih)':force_original_aspect_ratio=decrease`;
      try {
        await execFileP("ffmpeg", ["-y", "-i", file, "-vf", filter, "-q:v", String(3 + (attempt - 1) * 3), out], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      } catch (error) {
        // ffmpeg 的真实原因在 stderr 末尾（前面全是版本/输入信息），所以取尾部而不是开头。
        const detail = String(error?.stderr || "").trim() || String(error?.message || error);
        throw new Error(`图片处理失败：${file}（ffmpeg：${detail.slice(-400)}）`);
      }
      bytes = (await fs.stat(out)).size;
      if (bytes <= IMAGE_MAX_BYTES) break;
    }
    const data = await fs.readFile(out);
    return {
      mediaType: "image/jpeg",
      data: data.toString("base64"),
      source: file,
      sourceBytes: srcStat.size,
      bytes: data.length,
      note: `原图 ${srcStat.size} 字节 → 缩放/压缩为 JPEG ${data.length} 字节（长边上限 ${IMAGE_MAX_SIDE}px）`,
    };
  } finally {
    await fs.rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

async function prepareImages(images) {
  const list = (Array.isArray(images) ? images : [images]).filter(Boolean);
  const prepared = [];
  for (const item of list) prepared.push(await prepareImage(item));
  return prepared;
}

// 把已准备好的图片挂到**最后一条消息**上（Anthropic 用 image 块 / OpenAI 用 image_url 块）。
function attachImages(messages, prepared, anthropic) {
  if (!prepared.length) return messages;
  const out = messages.map((m) => ({ ...m }));
  const last = out.length - 1;
  if (last < 0) return messages;
  const text = String(out[last].content ?? "").trim() || "请看这张图并按要求回答。";
  const blocks = anthropic
    ? [
        ...prepared.map((img) => ({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } })),
        { type: "text", text },
      ]
    : [
        { type: "text", text },
        ...prepared.map((img) => ({ type: "image_url", image_url: { url: `data:${img.mediaType};base64,${img.data}` } })),
      ];
  out[last] = { role: out[last].role, content: blocks };
  return out;
}

// 图片媒体的元信息（不含 base64，可安全写日志）：来源/原图字节/压缩后字节...
export function imageMeta(prepared) {
  return (prepared || []).map((img) => ({ source: img.source, sourceBytes: img.sourceBytes, bytes: img.bytes, mediaType: img.mediaType, note: img.note }));
}


// —— LLM 并发闸门（**按端点分道**，2026-11-08）——
// 口径：settings.llm.maxConcurrency = 该端点任意时刻最多几条请求在飞，默认 2。
//   为什么按端点分道：主端点（大机器）能跑 4 路，而备用端点是一台 3080Ti 的**单槽**服务（还和 ComfyUI 互斥）——
//   共用一条道会让"1 路本地任务"把主端点的 4 个槽位全堵住（或反过来），两端都跑不满。
const LANES = new Map();

function laneFor(key) {
  const k = String(key || "");
  let lane = LANES.get(k);
  if (!lane) {
    lane = { active: 0, waiters: [] };
    LANES.set(k, lane);
  }
  return lane;
}

function acquireLane(key, limit) {
  const lane = laneFor(key);
  const cap = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 2;
  return new Promise((resolve) => {
    const waiter = { resolve, done: false };
    waiter.attempt = () => {
      if (waiter.done) return;
      if (lane.active < cap) {
        lane.active += 1;
        waiter.done = true;
        resolve();
        return;
      }
      if (!lane.waiters.includes(waiter)) lane.waiters.push(waiter);
    };
    waiter.attempt();
  });
}

function releaseLane(key) {
  const lane = laneFor(key);
  lane.active = Math.max(0, lane.active - 1);
  // 每次释放都唤醒排队者（放不下的会在 attempt 里重新排队）
  for (const waiter of lane.waiters.splice(0)) waiter.attempt();
}

// 正在飞的 LLM 请求数（**只读事实**）：给总控看"槽位用了几个"，不参与调度、不改闸门行为。
export function llmActiveCount() {
  let total = 0;
  for (const lane of LANES.values()) total += lane.active;
  return total;
}

// 某个端点自己那条道上正在飞的请求数（动态分流要用：主端点压满、备用端点空闲才改道）。
function laneKeyOf(settings = {}) {
  const base = trimBaseUrl(settings.baseUrl);
  if (!base) return "";
  const anthropic = isAnthropicFormat(settings.baseUrl, settings.apiFormat);
  return anthropic ? anthropicUrl(base) : openaiUrl(base);
}

export function llmActiveCountFor(settings = {}) {
  const key = laneKeyOf(settings);
  return key ? laneFor(key).active : 0;
}

// **原子预占**（2026-11-08 实障：两条请求同一毫秒都判定"空闲"，第二条在队里干等几分钟，整条线变单流）。
//   判定和占位一步做完：拿不到名额就返回 null，调用方**直接留在主端点**（那边还有空槽，不排队）。
const RESERVED = new Map(); // laneKey → 已预占但还没开跑的请求数
export function tryReserveLane(settings = {}, limit = 1) {
  const key = laneKeyOf(settings);
  if (!key) return null;
  const cap = Math.max(1, Number(limit) || 1);
  const used = laneFor(key).active + (RESERVED.get(key) || 0);
  if (used >= cap) return null;
  RESERVED.set(key, (RESERVED.get(key) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    RESERVED.set(key, Math.max(0, (RESERVED.get(key) || 1) - 1));
  };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function trimBaseUrl(baseUrl) {
  return String(baseUrl || "").trim().replace(/\/+$/, "");
}

// OpenAI 兼容：.../v1 → .../v1/chat/completions
function openaiUrl(baseUrl) {
  const url = trimBaseUrl(baseUrl);
  if (/\/chat\/completions$/i.test(url)) return url;
  return `${url}/chat/completions`;
}

// Anthropic：.../v1 → .../v1/messages
function anthropicUrl(baseUrl) {
  const url = trimBaseUrl(baseUrl);
  if (/\/messages$/i.test(url)) return url;
  if (/\/chat\/completions$/i.test(url)) return url.replace(/\/chat\/completions$/i, "/messages");
  return `${url}/messages`;
}

// 格式判定：显式 apiFormat 优先；否则按地址猜（含 /messages 或 anthropic 字样即 Anthropic 格式）
function isAnthropicFormat(baseUrl, apiFormat) {
  const fmt = String(apiFormat || "").toLowerCase();
  if (fmt === "anthropic") return true;
  if (fmt === "openai") return false;
  const url = String(baseUrl || "");
  return /\/messages\/?$/i.test(url) || /anthropic/i.test(url);
}

// 思考开关（**唯一判据**）：
//   ① 全局 disableThinking 优先；② 显式黑名单 noThinkingAgents（支持 `前缀*`）——只放"纯机械"的 agent；
//   ③ 显式白名单 thinkingAgents（支持 `前缀*`）；④ 都没配 → **默认开**（MoE 模型不开思考会明显变傻）。
// 用户 2026-10-27 口径：思考预算本来约 1 万 token，**不能靠关思考换速度**；
//   只有"上下文压缩"这类纯机械活不需要思考。
const DEFAULT_NO_THINKING_AGENTS = ["summarize"];
export function agentMatch(list, id) {
  return (Array.isArray(list) ? list : []).some((p) => {
    const pat = String(p || "").trim();
    if (!pat) return false;
    return pat.endsWith("*") ? id.startsWith(pat.slice(0, -1)) : id === pat;
  });
}
export function reasoningEnabled(settings, role, agent) {
  if (settings.disableThinking === true) return false;
  const id = String(agent || "");
  // 没传 agent（老调用/直连 callLlm）→ 保持旧口径（按角色开关），不改变行为。
  if (!id) {
    if (role === "logic") return settings.logicReasoning !== false;
    if (role === "backup") return settings.logicBackupReasoning !== false;
    return settings.mainReasoning !== false;
  }
  const deny = Array.isArray(settings.noThinkingAgents) ? settings.noThinkingAgents : DEFAULT_NO_THINKING_AGENTS;
  if (agentMatch(deny, id)) return false;
  if (Array.isArray(settings.thinkingAgents) && settings.thinkingAgents.length) {
    return agentMatch(settings.thinkingAgents, id);
  }
  return true;
}

// —— 备用 LLM 端点（2026-11-08 用户口径）——
// 背景：用户有第二台本机推理端（3080Ti，单槽，**和 ComfyUI 互斥**）。希望把"建模"这类纯 JSON、可校验的活
//   交给它，把主端点的 4 个槽位让给别的步骤；但**忙时不要排队**（排队会和出片任务互相拖死），
//   直接把这一轮改回主端点。
// 配置（settings.llm.secondary）：
//   { enabled, baseUrl, apiKey, apiFormat, model, timeoutMs, maxConcurrency:1, supportsImages,
//     agents:["previs:space*", …], fallbackToMain:true,
//     dynamic:{ enabled, minMainActive, agents:["previs:blocking*", …] } }
//   · `agents` ＝**固定**分流（这些 agent 永远走备用端点）；
//   · `dynamic.agents` ＝**按负载**分流（平时走主端点，只有主端点压满 + 备用端点空闲时才临时改道）。
export function pickLlmRoute(primary = {}, agent = "", { dynamic = false } = {}) {
  const sec = primary?.secondary;
  if (!sec || typeof sec !== "object" || sec.enabled !== true) return { settings: primary, route: "main" };
  const id = String(agent || "").trim();
  if (!id) return { settings: primary, route: "main" };
  if (dynamic) {
    // 动态分流：名单里的 agent 平时走主端点，只有调用方已经确认"主端点压满 + 备用端点空闲"才会走到这里。
    const dyn = sec.dynamic && typeof sec.dynamic === "object" ? sec.dynamic : null;
    if (!dyn || dyn.enabled !== true || !agentMatch(dyn.agents, id)) return { settings: primary, route: "main" };
    // 排除名单（如总控/上下文压缩：它们是"串起整条线的脑子"，必须留在主端点）。
    if (agentMatch(dyn.exclude, id)) return { settings: primary, route: "main" };
  } else if (!agentMatch(sec.agents, id)) {
    return { settings: primary, route: "main" };
  }
  const merged = { ...primary, ...sec };
  delete merged.secondary;                 // 合并后的配置不再带路由表（避免自我递归）
  merged.maxConcurrency = Math.max(1, Number(sec.maxConcurrency) || 1);
  merged.timeoutMs = Math.max(1000, Number(sec.timeoutMs) || Number(primary.timeoutMs) || 600000);
  merged.role = "secondary";
  return {
    settings: merged,
    route: "secondary",
    reason: dynamic
      ? `主端点已压满、备用端点空闲 → 把「${id}」动态分给备用端点（${trimBaseUrl(merged.baseUrl)} / ${merged.model}）`
      : `按 llm.secondary.agents 把「${id}」交给备用端点（${trimBaseUrl(merged.baseUrl)} / ${merged.model}）`,
  };
}

// **备用端点的合并配置**（程序按负载分流用）：不看任何 agent 名单，只把 secondary 的字段盖到主配置上。
//   分流"该不该用备用端点"由调用方按**负载事实**判断（见 agentSession.js），这里只负责拼配置。
export function secondarySettings(primary = {}) {
  const sec = primary?.secondary;
  if (!sec || typeof sec !== "object" || sec.enabled !== true) return null;
  const merged = { ...primary, ...sec };
  delete merged.secondary;                 // 合并后的配置不再带路由表（避免自我递归）
  merged.maxConcurrency = Math.max(1, Number(sec.maxConcurrency) || 1);
  merged.timeoutMs = Math.max(1000, Number(sec.timeoutMs) || Number(primary.timeoutMs) || 600000);
  merged.role = "secondary";
  return merged;
}

// **推理节点的合并配置**（2026-12-03 统一口径）：把节点字段盖到主配置上，得到可直接调用的端点配置。
//   选哪个节点由 llmRouting.selectLlmNode 按结构事实决定；这里只负责拼配置（不判断该不该用）。
//   lane / 并发 / 探测都按合并后的 baseUrl 走，所以同一个 callLlm 不需要改。
export function nodeSettings(primary = {}, node = {}) {
  if (!node || typeof node !== "object") return null;
  const merged = { ...primary, ...node };
  delete merged.secondary;
  delete merged.extra;
  delete merged.nodes;
  merged.baseUrl = String(node.baseUrl || primary.baseUrl || "").trim();
  merged.model = String(node.model || primary.model || "").trim();
  merged.logicModel = String(node.logicModel || primary.logicModel || "").trim();
  merged.apiKey = String(node.apiKey ?? primary.apiKey ?? "");
  merged.apiFormat = String(node.apiFormat || primary.apiFormat || "openai");
  merged.maxConcurrency = Math.max(1, Number(node.maxConcurrency) || 1);
  merged.timeoutMs = Math.max(1000, Number(node.timeoutMs) || Number(primary.timeoutMs) || 600000);
  merged.maxTokens = Math.max(1, Number(node.maxTokens) || Number(primary.maxTokens) || 8192);
  merged.supportsImages = node.supportsImages !== false;
  merged.dropImages = node.dropImages === true;
  merged.role = node.primary === true ? "primary" : "node";
  merged.nodeId = String(node.id || "");
  merged.nodeName = String(node.name || node.id || "");
  return merged;
}

// **备用端点引擎的实时状态**（给"出片侧互斥"用）：reading/generating/queued>0 ＝正在吃 GPU。
//   为什么不能只数"本进程在途请求"：实测 job-bbadf3 10:39，本进程 0 条在途，但那台 ComfyUI 仍然
//   回 429 gpu_busy——GPU 被它的引擎占着（跨进程/刚结束还没释放）。所以这里直接问引擎自己。
//   **429 gpu_busy**（2026-11-09）：那台的 LLM 服务自己会拒绝请求（"GPU 正被图片生成占用"），
//   这时 LLM 并没有在推理（busy 应为 false，否则利用率会被算高），但 GPU 确实被占（gpuBusy=true）。
export async function llmLiveBusy(settings = {}, { timeoutMs = 2000 } = {}) {
  const base = trimBaseUrl(settings.baseUrl);
  if (!base) return { ok: false, busy: false };
  let origin;
  try { const u = new URL(base); origin = `${u.protocol}//${u.host}`; } catch { return { ok: false, busy: false }; }
  const headers = {};
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;
  try {
    const res = await httpGet(`${origin}/metrics`, { headers, timeoutMs });
    if (res.statusCode < 200 || res.statusCode >= 300) {
      const gpu = gpuBusyInfo(res.text);
      if (gpu) return { ok: true, busy: false, state: "gpu_busy", queued: 0, gpuBusy: true, reason: gpu.message };
      return { ok: true, busy: false, unknown: true };
    }
    // ① JSON 口径（llama.cpp / LM Studio 之类）：{ live: { state, queued } }
    let json = null;
    try { json = JSON.parse(res.text); } catch { json = null; }
    if (json) {
      const live = json.live || {};
      const state = String(live.state || "").toLowerCase();
      const queued = Number(live.queued || 0);
      const busy = queued > 0 || ["reading", "generating", "prefill", "decoding"].includes(state);
      return { ok: true, busy, state, queued };
    }
    // ② Prometheus 口径（Mac 主推理端 Splash）：splash_frontend_active / scheduler_queued / prefilling / decoding。
    //    用户 2026-11-11：主推理节点也要进利用率统计（第四个格子）。
    if (/\bsplash_/.test(res.text)) {
      const num = (name) => {
        const m = String(res.text).match(new RegExp(`^${name}\\s+(\\d+(?:\\.\\d+)?)\\s*$`, "m"));
        return m ? Number(m[1]) : 0;
      };
      const active = num("splash_frontend_active");
      const waiting = num("splash_frontend_waiting");
      const queued = num("splash_scheduler_queued");
      const prefilling = num("splash_scheduler_prefilling");
      const decoding = num("splash_scheduler_decoding");
      const busy = active > 0 || waiting > 0 || queued > 0 || prefilling > 0 || decoding > 0;
      const state = decoding > 0 ? "decoding" : prefilling > 0 ? "prefill" : queued > 0 ? "queued" : active > 0 ? "generating" : "idle";
      return { ok: true, busy, state, queued, active, waiting, decoding, prefilling };
    }
    return { ok: true, busy: false, unknown: true };
  } catch { return { ok: false, busy: false }; }
}

// 识别备用端点"GPU 被别的活占着"的拒绝（它的服务端自己返回 429 gpu_busy）。
function gpuBusyInfo(text) {
  try {
    const err = JSON.parse(String(text || ""))?.error;
    if (!err || typeof err !== "object") return null;
    const type = String(err.type || err.code || "");
    if (type !== "gpu_busy") return null;
    return { message: String(err.message || "GPU 正被其他任务占用"), retryAfter: Number(err.retry_after) || 0 };
  } catch {
    return null;
  }
}

// 备用端点的**短冷却**（用户 2026-11-09：并发很重时它一直在被拒，别每次调用都白试一次）。
let SEC_COOLDOWN_UNTIL = 0;
let SEC_COOLDOWN_REASON = "";
function setSecCooldown(seconds, reason) {
  const sec = Math.max(5, Number(seconds) || 20);
  SEC_COOLDOWN_UNTIL = Date.now() + sec * 1000;
  SEC_COOLDOWN_REASON = String(reason || "").slice(0, 120);
}

// 备用端点"忙不忙"探测：GET <origin>/slots（llama.cpp 口径）→ [{is_processing}]。
//   返回 { ok:true } ＝可以发；{ ok:false, busy:true } ＝正在跑别的（ComfyUI/别的一次推理）；
//   { ok:true, unknown:true } ＝对端没有 /slots 或不认识（**不因此跳过**，让请求自己去试）。
export async function probeLlmEndpoint(settings = {}, { timeoutMs = 2500, comfyUrl = "" } = {}) {
  const base = trimBaseUrl(settings.baseUrl);
  if (!base) return { ok: false, busy: false, reason: "没配地址" };
  let origin;
  try {
    const u = new URL(base);
    origin = `${u.protocol}//${u.host}`;
  } catch (error) {
    return { ok: false, busy: false, reason: `地址不合法：${base}` };
  }
  const headers = {};
  if (settings.apiKey) headers.Authorization = `Bearer ${settings.apiKey}`;

  // ⓪-0 **短冷却**：刚被它自己拒过（GPU 被出图占用）→ 这段时间内不再试，直接留在主端点。
  if (Date.now() < SEC_COOLDOWN_UNTIL) {
    const left = Math.max(1, Math.ceil((SEC_COOLDOWN_UNTIL - Date.now()) / 1000));
    return { ok: false, busy: true, reason: `备用端点暂不可用（${SEC_COOLDOWN_REASON || "GPU 被占用"}），约 ${left} 秒后再试` };
  }

  // ⓪ **同一台机器上的 ComfyUI 正在出片 → 也别抢**（2026-11-08 用户：两个 ComfyUI 节点并发全速跑不现实）：
  //    那台的 GPU 只有一块，ComfyUI 一开跑，LLM 要么被拒、要么把它拖慢。这里先看它的 /queue，有活就让开。
  if (comfyUrl) {
    try {
      const q = await httpGet(`${trimBaseUrl(comfyUrl)}/queue`, { headers: {}, timeoutMs });
      if (q.statusCode >= 200 && q.statusCode < 300) {
        let j = null;
        try { j = JSON.parse(q.text); } catch { j = null; }
        const running = Array.isArray(j?.queue_running) ? j.queue_running.length : 0;
        const pending = Array.isArray(j?.queue_pending) ? j.queue_pending.length : 0;
        if (running + pending > 0) {
          // 它正在出图/出片：设 20 秒冷却，别每次调用都来探一遍（用户 2026-11-09）。
          setSecCooldown(20, `同机 ComfyUI 正在出图/出片（跑 ${running} / 排 ${pending}）`);
          return { ok: false, busy: true, reason: `那台的 ComfyUI 正在出片（跑 ${running} / 排 ${pending}）→ 不抢 GPU` };
        }
      }
    } catch { /* 探测不到就按下面的 LLM 侧判断走 */ }
  }

  // ① **/metrics 的 live 最准**（2026-11-08 实测：`/slots` 偶发 429，拿它判断"忙"会误伤）：
  //    `live.state !== "unloaded"` 或 `live.queued > 0` ＝正在跑 / 有排队 → 忙。
  try {
    const res = await httpGet(`${origin}/metrics`, { headers, timeoutMs });
    if (res.statusCode >= 200 && res.statusCode < 300) {
      let m = null;
      try { m = JSON.parse(res.text); } catch { m = null; }
      const live = m?.live;
      if (live && typeof live === "object") {
        const state = String(live.state || "").toLowerCase();
        const queued = Number(live.queued || 0);
        // 实测这台的状态词：`unloaded`（没加载）/ `idle`（已加载、空着）/ `reading` / `generating`。
        //   **`idle` 是"闲"不是"忙"**——以前把 `state !== "unloaded"` 当忙，结果它真空闲时被判"正在跑"，
        //   previs:space 这类活一直回落主端点（2026-11-08 实障：日志 `state=idle, queued=0` 却被跳过）。
        const busyState = state !== "" && !["unloaded", "idle", "ready", "waiting"].includes(state);
        if (queued > 0 || busyState) {
          return { ok: false, busy: true, reason: `备用端点正在跑（state=${state || "?"}, queued=${queued}）` };
        }
        return { ok: true, busy: false, source: "metrics" };
      }
    } else {
      // **429 gpu_busy**：那台的服务自己说"GPU 正被图片生成占用" → 设冷却、如实报忙（不再白试）。
      const gpu = gpuBusyInfo(res.text);
      if (gpu) {
        setSecCooldown(gpu.retryAfter || 20, gpu.message);
        return { ok: false, busy: true, reason: gpu.message };
      }
    }
  } catch { /* 继续用 /slots 兜底 */ }

  // ② /slots（llama.cpp 口径）：任一会话在算 → 忙；空数组 → 闲。
  try {
    const res = await httpGet(`${origin}/slots`, { headers, timeoutMs });
    if (res.statusCode === 404 || res.statusCode === 405 || res.statusCode === 401 || res.statusCode === 403) {
      return { ok: true, unknown: true };
    }
    if (res.statusCode >= 200 && res.statusCode < 300) {
      let slots = null;
      try { slots = JSON.parse(res.text); } catch { slots = null; }
      if (Array.isArray(slots)) {
        const busy = slots.some((s) => s && s.is_processing === true);
        return busy
          ? { ok: false, busy: true, reason: `备用端点正在跑别的任务（${slots.filter((s) => s?.is_processing).length}/${slots.length} 槽占用）` }
          : { ok: true, busy: false, source: "slots" };
      }
      return { ok: true, unknown: true };
    }
    // 429/5xx 之类：**不当成"忙"**（实测这台会偶发 429，误判会让它一直闲着）→ 未知，交给请求自己去试。
    //   但若返回体是它自己的 `gpu_busy`（GPU 被出图占用），那是**确定的忙** → 设冷却、如实报忙。
    const gpu = gpuBusyInfo(res.text);
    if (gpu) {
      setSecCooldown(gpu.retryAfter || 20, gpu.message);
      return { ok: false, busy: true, reason: gpu.message };
    }
    return { ok: true, unknown: true, note: `探测回 HTTP ${res.statusCode}` };
  } catch (error) {
    // 连不上才算不可用；其它未知一律放行（请求失败会立刻回落主端点）。
    return { ok: false, busy: false, reason: `探测失败：${String(error?.message || error)}` };
  }
}

function httpGet(url, { headers, timeoutMs }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); } catch (error) { reject(new Error(`地址不合法：${url}`)); return; }
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.request(parsed, { method: "GET", headers, timeout: timeoutMs }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("end", () => resolve({ statusCode: response.statusCode || 0, text: data }));
    });
    request.on("timeout", () => request.destroy(new Error("探测超时")));
    request.on("error", reject);
    request.end();
  });
}

function buildRequest({ anthropic, settings, model, system, messages, maxTokens, reasoningOn, stream }) {
  const headers = {
    "Content-Type": "application/json",
    Accept: stream ? "text/event-stream" : "application/json",
  };
  const apiKey = String(settings.apiKey || "");
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    if (anthropic) {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }
  }
  const tokenCap = Math.max(1, Number(maxTokens || 0), Number(settings.maxTokens || 0));
  const temperature = Number(settings.temperature);

  if (anthropic) {
    const body = { model, max_tokens: tokenCap, system, messages, ...(stream ? { stream: true } : {}) };
    if (Number.isFinite(temperature)) body.temperature = temperature;
    const configuredBudget = Number(settings.thinkingBudgetTokens || 0);
    const budget = configuredBudget > 0 ? configuredBudget : 20000;
    if (!reasoningOn) {
      body.thinking = { type: "disabled" };
    } else {
      // Anthropic 硬约束：budget_tokens 必须小于 max_tokens（留一半给正文）
      const cap = Math.max(256, Math.floor(tokenCap / 2));
      body.thinking = { type: "enabled", budget_tokens: Math.max(256, Math.min(Math.round(budget), cap)) };
    }
    return { headers, body };
  }

  const body = {
    model,
    max_tokens: tokenCap,
    messages: [{ role: "system", content: system }, ...messages],
    ...(stream ? { stream: true, stream_options: { include_usage: true } } : {}),
  };
  if (Number.isFinite(temperature)) body.temperature = temperature;
  if (!reasoningOn) {
    body.reasoning_effort = "none";
    body.chat_template_kwargs = { enable_thinking: false };
  }
  return { headers, body };
}

// **边收边解析**的 POST（流式专用）。
// 为什么必须这样：httpPost 只把响应体累加成字符串、等 end 才 resolve，parseSse 也只在**整段响应读完之后**
//   才逐条回调 onStream——于是一个要跑 2~5 分钟的请求，工作台在这期间一个字都收不到（用户实测"一直显示正在准备"）。
//   实测主端点（anthropic 格式 SSE）和本机 Strata（openai 格式 SSE，会发 `data: {...delta:{reasoning_content}}`
//   和 `: keep-alive` 注释行）本身都支持流式，问题纯在读取方式：这里每来一个 chunk 就喂给增量解析器，
//   识别出的增量**当场**回调 onStream。
// 返回值与 httpPost 兼容：{ statusCode, text, streamed }。
//   · text     ＝ 完整原始响应体（错误信息、以及对端降级成普通 JSON 时的回退解析都要用它）；
//   · streamed ＝ 是否真的识别到 SSE 的 `data:` 行（对端无视 stream、直接回 application/json 时为 false）。
function httpPostStream(url, { headers, body, timeoutMs, signal, accumulator }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(new Error(`LLM 地址不合法：${url}（${error.message}）`));
      return;
    }
    // Content-Length 的理由同 httpPost：不带就会退化成 chunked，部分中转/网关直接 400。
    const payload = Buffer.from(body || "", "utf8");
    const sendHeaders = { ...headers, "Content-Length": String(payload.length) };
    const transport = parsed.protocol === "https:" ? https : http;
    let text = "";
    let settled = false;
    // 只结算一次：超时/中止与正常 end 可能先后都到，重复 resolve/reject 会让调用方状态错乱。
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      fn();
    };
    const request = transport.request(parsed, { method: "POST", headers: sendHeaders, timeout: timeoutMs }, (response) => {
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        if (settled) return;
        text += chunk;
        try {
          accumulator.push(chunk);
        } catch (error) {
          // 增量回调（onStream）自己抛错时也要如实失败，不能吞掉后继续读。
          request.destroy(error);
        }
      });
      response.on("end", () => settle(() => resolve({
        statusCode: response.statusCode || 0,
        text,
        streamed: Boolean(accumulator.streamed),
      })));
      response.on("error", (error) => settle(() => reject(error)));
    });
    const timeoutError = new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    timeoutError.name = "TimeoutError";
    request.on("timeout", () => request.destroy(timeoutError));
    request.on("error", (error) => settle(() => reject(error)));
    if (signal) {
      if (signal.aborted) {
        const abortError = new Error("已中断");
        abortError.name = "AbortError";
        request.destroy(abortError);
      } else {
        signal.addEventListener("abort", () => {
          const abortError = new Error("已中断");
          abortError.name = "AbortError";
          request.destroy(abortError);
        }, { once: true });
      }
    }
    request.write(payload);
    request.end();
  });
}

function httpPost(url, { headers, body, timeoutMs, signal }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch (error) {
      reject(new Error(`LLM 地址不合法：${url}（${error.message}）`));
      return;
    }
    // 【必须显式带 Content-Length】否则 Node 会退化成 Transfer-Encoding: chunked，
    // 而部分中转/网关会直接 400（"transfer encoding is not supported"）——实测于续跑首轮的大请求。
    const payload = Buffer.from(body || "", "utf8");
    const sendHeaders = { ...headers, "Content-Length": String(payload.length) };
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.request(parsed, { method: "POST", headers: sendHeaders, timeout: timeoutMs }, (response) => {
      let data = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => { data += chunk; });
      response.on("end", () => resolve({ statusCode: response.statusCode || 0, text: data }));
    });
    const timeoutError = new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    timeoutError.name = "TimeoutError";
    request.on("timeout", () => request.destroy(timeoutError));
    request.on("error", reject);
    if (signal) {
      if (signal.aborted) {
        const abortError = new Error("已中断");
        abortError.name = "AbortError";
        request.destroy(abortError);
      } else {
        signal.addEventListener("abort", () => {
          const abortError = new Error("已中断");
          abortError.name = "AbortError";
          request.destroy(abortError);
        }, { once: true });
      }
    }
    request.write(payload);
    request.end();
  });
}

function parseAnthropic(payload) {
  const blocks = Array.isArray(payload?.content) ? payload.content : [];
  let text = "";
  let reasoning = "";
  for (const block of blocks) {
    if (block?.type === "text") text += String(block.text || "");
    else if (block?.type === "thinking") reasoning += String(block.thinking || "");
  }
  const usage = payload?.usage || {};
  return {
    text,
    reasoning,
    usage: {
      prompt_tokens: Number(usage.input_tokens || 0),
      completion_tokens: Number(usage.output_tokens || 0),
      cached_tokens: Number(usage.cache_read_input_tokens || 0),
    },
    finishReason: payload?.stop_reason || null,
    model: String(payload?.model || ""),
  };
}

function parseOpenAI(payload) {
  const choice = payload?.choices?.[0] || {};
  const message = choice.message || {};
  const usage = payload?.usage || {};
  return {
    text: String(message.content || ""),
    reasoning: String(message.reasoning_content || ""),
    usage: {
      prompt_tokens: Number(usage.prompt_tokens || 0),
      completion_tokens: Number(usage.completion_tokens || 0),
      // 前缀缓存命中（OpenAI 兼容：prompt_tokens_details.cached_tokens；没有就如实 0）。
      cached_tokens: Number(usage.prompt_tokens_details?.cached_tokens || 0),
    },
    finishReason: choice.finish_reason || null,
    model: String(payload?.model || ""),
  };
}

function parseBody(text, anthropic) {
  let payload;
  try {
    payload = JSON.parse(text);
  } catch {
    throw new Error(`LLM 返回不是有效 JSON：${String(text).slice(0, 300)}`);
  }
  if (payload?.error) {
    throw new Error(`LLM 服务返回错误：${payload.error.message || JSON.stringify(payload.error)}`);
  }
  const parsed = anthropic ? parseAnthropic(payload) : parseOpenAI(payload);
  if (!parsed.text && !parsed.reasoning) throw new Error("LLM 返回内容为空（正文与思考都为空）");
  return parsed;
}

// 流式（可选）：把 SSE 事件合并成与 parseBody 同形的结果，并把增量经 onStream 转发。
function parseSse(text, anthropic, onStream) {
  let content = "";
  let reasoning = "";
  let finishReason = null;
  let model = "";
  const usage = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 };
  for (const block of String(text).split(/\n\n/)) {
    for (const line of block.split(/\r?\n/)) {
      if (!line.startsWith("data:")) continue;
      const rawText = line.slice(5).trim();
      if (!rawText || rawText === "[DONE]") continue;
      let payload;
      try {
        payload = JSON.parse(rawText);
      } catch {
        continue;
      }
      if (anthropic) {
        if (payload.type === "message_start") {
          model = payload.message?.model || model;
          usage.prompt_tokens = Number(payload.message?.usage?.input_tokens || 0);
          usage.cached_tokens = Number(payload.message?.usage?.cache_read_input_tokens || 0);
        } else if (payload.type === "content_block_delta") {
          const delta = payload.delta || {};
          if (delta.type === "thinking_delta" && delta.thinking) {
            reasoning += delta.thinking;
            onStream?.({ content: "", reasoning: delta.thinking });
          } else if (delta.type === "text_delta" && delta.text) {
            content += delta.text;
            onStream?.({ content: delta.text, reasoning: "" });
          }
        } else if (payload.type === "message_delta") {
          if (payload.delta?.stop_reason) finishReason = payload.delta.stop_reason;
          if (payload.usage?.output_tokens != null) usage.completion_tokens = Number(payload.usage.output_tokens);
        }
      } else {
        const choice = payload.choices?.[0] || {};
        const delta = choice.delta || {};
        const piece = delta.content || "";
        const think = delta.reasoning_content || delta.reasoning || "";
        if (piece || think) {
          content += piece;
          reasoning += think;
          onStream?.({ content: piece, reasoning: think });
        }
        if (choice.finish_reason != null) finishReason = choice.finish_reason;
        if (payload.usage) {
          usage.prompt_tokens = Number(payload.usage.prompt_tokens || 0);
          usage.completion_tokens = Number(payload.usage.completion_tokens || 0);
          usage.cached_tokens = Number(payload.usage.prompt_tokens_details?.cached_tokens || 0);
        }
        if (payload.model) model = payload.model;
      }
    }
  }
  return { text: content, reasoning, usage, finishReason, model };
}

// **增量** SSE 解析器：事件语义与 parseSse 逐条一致（anthropic 的 message_start /
//   content_block_delta(thinking_delta|text_delta) / message_delta；openai 的 choices[0].delta.*、
//   finish_reason、usage），区别只在于**边收边解**：push 到一个完整事件就立刻回调 onStream。
// 为什么不能等整段读完再解：见 httpPostStream 的注释——工作台要看到"此刻正在输出什么"。
//   · push 收到的可能是半行（TCP 把一个 JSON 事件劈成两个 chunk 很常见）→ 用 pending 缓存到换行再解；
//   · 注释行（`: keep-alive`）、空行、`event:` / `id:` 全部忽略；`data: [DONE]` 也忽略；
//   · finish() 返回与 parseBody 同形的结果，并补处理最后一段没有换行的事件。
export function createSseAccumulator(anthropic, onStream) {
  let content = "";
  let reasoning = "";
  let finishReason = null;
  let model = "";
  const usage = { prompt_tokens: 0, completion_tokens: 0, cached_tokens: 0 };
  let pending = "";
  let sawData = false; // 是否真的看到过 SSE 的 `data:` 行（判断"对端是否降级成普通 JSON"）

  const handleLine = (rawLine) => {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith("data:")) return;
    const rawText = line.slice(5).trim();
    if (!rawText) return;
    sawData = true;
    if (rawText === "[DONE]") return;
    let payload;
    try {
      payload = JSON.parse(rawText);
    } catch {
      return; // 单条事件坏了不拖垮整条流（与 parseSse 一致）
    }
    if (anthropic) {
      if (payload.type === "message_start") {
        model = payload.message?.model || model;
        usage.prompt_tokens = Number(payload.message?.usage?.input_tokens || 0);
        usage.cached_tokens = Number(payload.message?.usage?.cache_read_input_tokens || 0);
      } else if (payload.type === "content_block_delta") {
        const delta = payload.delta || {};
        if (delta.type === "thinking_delta" && delta.thinking) {
          reasoning += delta.thinking;
          onStream?.({ content: "", reasoning: delta.thinking });
        } else if (delta.type === "text_delta" && delta.text) {
          content += delta.text;
          onStream?.({ content: delta.text, reasoning: "" });
        }
      } else if (payload.type === "message_delta") {
        if (payload.delta?.stop_reason) finishReason = payload.delta.stop_reason;
        if (payload.usage?.output_tokens != null) usage.completion_tokens = Number(payload.usage.output_tokens);
      }
    } else {
      const choice = payload.choices?.[0] || {};
      const delta = choice.delta || {};
      const piece = delta.content || "";
      const think = delta.reasoning_content || delta.reasoning || "";
      if (piece || think) {
        content += piece;
        reasoning += think;
        onStream?.({ content: piece, reasoning: think });
      }
      if (choice.finish_reason != null) finishReason = choice.finish_reason;
      if (payload.usage) {
        usage.prompt_tokens = Number(payload.usage.prompt_tokens || 0);
        usage.completion_tokens = Number(payload.usage.completion_tokens || 0);
        usage.cached_tokens = Number(payload.usage.prompt_tokens_details?.cached_tokens || 0);
      }
      if (payload.model) model = payload.model;
    }
  };

  return {
    push(chunk) {
      pending += chunk;
      let idx = pending.indexOf("\n");
      while (idx >= 0) {
        handleLine(pending.slice(0, idx));
        pending = pending.slice(idx + 1);
        idx = pending.indexOf("\n");
      }
    },
    finish() {
      if (pending) {
        handleLine(pending);
        pending = "";
      }
      return { text: content, reasoning, usage, finishReason, model };
    },
    get streamed() {
      return sawData;
    },
  };
}

// —— 唯一导出：一次 LLM 调用 ——
// messages：[{ role:"user"|"assistant", content:"…" }]（不含 system；system 单独传）
// images：本地图片路径数组（可空）；会缩放/压缩后挂到**最后一条消息**上（按 apiFormat 组装）。
export async function callLlm({
  system = "",
  messages = [],
  settings = {},
  maxTokens = 0,
  signal = null,
  stream = false,
  onStream = null,
  role = "main",
  agent = "",
  retries = 2,
  images = [],
} = {}) {
  const baseUrl = trimBaseUrl(settings.baseUrl);
  const model = String(settings.model || "");
  if (!baseUrl) throw new Error("未配置 LLM 地址（settings.llm.baseUrl）");
  if (!model) throw new Error("未配置模型名（settings.llm.model）");

  const anthropic = isAnthropicFormat(settings.baseUrl, settings.apiFormat);
  const endpoint = anthropic ? anthropicUrl(settings.baseUrl) : openaiUrl(settings.baseUrl);
  const reasoningOn = reasoningEnabled(settings, role, agent);
  const timeoutMs = Math.max(1000, Number(settings.timeoutMs || 300000));
  const limit = Number(settings.maxConcurrency);

  // 传图：图片读不到 / 处理失败会在这里如实抛错（不静默跳过）。只处理一次，重试复用。
  const preparedImages = await prepareImages(images);
  const requestMessages = attachImages(messages, preparedImages, anthropic);
  const usingImages = imageMeta(preparedImages);

  let lastError = null;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    const startedAt = Date.now();
    try {
      const { headers, body } = buildRequest({ anthropic, settings, model, system, messages: requestMessages, maxTokens, reasoningOn, stream });
      await acquireLane(endpoint, limit);
      // 流式走**边收边解析**：每来一段就解析并回调 onStream；非流式路径完全保持原样。
      const sse = stream ? createSseAccumulator(anthropic, onStream) : null;
      let response;
      try {
        response = stream
          ? await httpPostStream(endpoint, { headers, body: JSON.stringify(body), timeoutMs, signal, accumulator: sse })
          : await httpPost(endpoint, { headers, body: JSON.stringify(body), timeoutMs, signal });
      } finally {
        releaseLane(endpoint);
      }
      const { statusCode, text } = response;
      if (statusCode < 200 || statusCode >= 300) {
        const error = new Error(`LLM 请求失败（HTTP ${statusCode}）：${text.slice(0, 400)}`);
        error.statusCode = statusCode;
        throw error;
      }
      // 流式请求的响应可能是**普通 JSON**（对端不认 SSE，或中间的网关把它降级了）：
      //   这时 `data:` 行一个都没有（streamed=false），增量解析器得到的是空串——同一份响应按普通 JSON
      //   再解一次即可，**不必再发一次请求**（请求次数/重试次数都不变）。
      let parsed;
      if (stream) {
        parsed = response.streamed ? sse.finish() : parseBody(text, anthropic);
      } else {
        parsed = parseBody(text, anthropic);
      }
      return { ...parsed, endpoint, apiFormat: anthropic ? "anthropic" : "openai", images: usingImages, elapsedMs: Date.now() - startedAt };
    } catch (error) {
      lastError = error;
      if (signal?.aborted) throw error;
      const status = Number(error.statusCode || 0);
      // **408 / 504 也算可重试**（2026-10-27 实障：本地推理服务回 `HTTP 408 timeout_error`，
      //   我们判成致命 → 总控直接停；其实只是上游排队/换模型超时，重试一次通常就过）。
      const retryable = error.name === "TimeoutError" || !status || status >= 500 || status === 429
        || status === 408 || status === 504;
      if (!retryable || attempt >= retries) throw error;
      await sleep(500 * (attempt + 1));
    }
  }
  throw lastError || new Error("LLM 调用失败（未知原因）");
}
