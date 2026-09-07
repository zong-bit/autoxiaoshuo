import http from "node:http";
import https from "node:https";
import fs from "node:fs/promises";
import path from "node:path";
import { AsyncLocalStorage } from "node:async_hooks";
import { fileURLToPath } from "node:url";
import { loadSettings } from "./settings.js";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LLM_RAW_LOG = path.join(__dirname, "..", "..", "data", "logs", "llm_raw.log");

// —— 取消信号注入 ——
// 预览类接口（分段/预审/时长/逻辑机位检测）前端点「停止」会断开连接；服务端用 AsyncLocalStorage
// 把「客户端已断开」的 AbortController 注入当前请求作用域内的所有在途 LLM 调用，
// 连接一断就立刻中断 LLM 请求（连排队中的也取消），而不是让它在后台跑完。
export const llmAbortStore = new AsyncLocalStorage();

export function withLlmAbort(controller, task) {
  return llmAbortStore.run({ controller }, task);
}

function mergeAbortSignals(signal, ctxSignal) {
  const active = [signal, ctxSignal].filter(Boolean);
  if (active.length === 0) return undefined;
  if (active.length === 1) return active[0];
  const merged = new AbortController();
  const onAbort = () => merged.abort();
  for (const sig of active) {
    if (sig.aborted) {
      merged.abort();
      break;
    }
    sig.addEventListener("abort", onAbort, { once: true });
  }
  return merged.signal;
}

function mimeForFile(filePath) {
  const ext = path.extname(filePath || "").toLowerCase();
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

function normalizeBaseUrl(baseUrl) {
  const url = (baseUrl || "").trim().replace(/\/+$/, "");
  if (/\/chat\/completions$/i.test(url)) return url;
  return `${url}/chat/completions`;
}

// 图片统一压到 960px 最长边（0.5MP 上下）再 base64：视觉校验抽帧本就是 960px，足够看清楚；
// 更大的原图直传会成倍拉高 base64 体积与模型上下文 token 占用（128k 窗口几张图就满了）。
const VISION_IMAGE_MAX_EDGE = 960;
const VISION_IMAGE_JPEG_QUALITY = 85;
// 单次视觉请求的图片上限（每秒1帧的过程校验需要更多图）
export const MAX_VISION_IMAGES = 20;

async function readVisionImage(imagePath) {
  // 一律缩到 960 最长边（不放大），控制发给模型的图片体积/token
  const buffer = await sharp(imagePath)
    .rotate()
    .resize({
      width: VISION_IMAGE_MAX_EDGE,
      height: VISION_IMAGE_MAX_EDGE,
      fit: "inside",
      withoutEnlargement: true,
    })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: VISION_IMAGE_JPEG_QUALITY })
    .toBuffer();
  return { buffer, mime: "image/jpeg" };
}

export function extractJson(content) {
  const text = String(content || "").trim();
  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced ? fenced[1] : text;
  const candidates = findJsonCandidates(candidate).sort((a, b) => b.length - a.length);
  if (!candidates.length) {
    throw new Error(`模型没有返回 JSON：${text.slice(0, 300)}`);
  }
  let lastError = null;
  for (const item of candidates) {
    try {
      return JSON.parse(repairJsonSyntax(quoteObjectKeys(item)));
    } catch (error) {
      lastError = error;
    }
  }
  throw new Error(`模型没有返回有效 JSON：${lastError?.message || "未知错误"}`);
}

function findJsonCandidates(text) {
  const candidates = [];
  for (let start = 0; start < text.length; start += 1) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let index = start; index < text.length; index += 1) {
      const char = text[index];
      if (inString) {
        if (escaped) {
          escaped = false;
        } else if (char === "\\") {
          escaped = true;
        } else if (char === '"') {
          inString = false;
        }
        continue;
      }
      if (char === '"') {
        inString = true;
      } else if (char === "{") {
        depth += 1;
      } else if (char === "}") {
        depth -= 1;
        if (depth === 0) {
          candidates.push(text.slice(start, index + 1));
          break;
        }
      }
    }
  }
  return candidates;
}

export function repairJsonSyntax(text) {
  let output = "";
  let inString = false;
  let escaped = false;
  let stringIsKey = false;
  let pendingKey = null;
  const stack = [];
  let prevSig = "";

  const isWhitespace = (char) => /\s/.test(char);
  const isValueStart = (char) =>
    char === '"' || char === "{" || char === "[" || char === "-" || /[0-9tfn]/.test(char);

  for (const char of text) {
    if (inString) {
      if (escaped) {
        if (pendingKey !== null) pendingKey += char;
        else output += char;
        escaped = false;
        continue;
      }
      if (char === "\\") {
        if (pendingKey !== null) pendingKey += char;
        else output += char;
        escaped = true;
        continue;
      }
      if (char === '"') {
        if (pendingKey !== null) pendingKey += char;
        else output += char;
        inString = false;
        continue;
      }
      const repaired = char === "\n" ? "\\n" : char === "\r" ? "\\r" : char;
      if (pendingKey !== null) pendingKey += repaired;
      else output += repaired;
      continue;
    }

    if (char === '"') {
      const top = stack[stack.length - 1];
      stringIsKey =
        top === "object" &&
        prevSig !== ":" &&
        prevSig !== "[" &&
        prevSig !== "true" &&
        prevSig !== "false" &&
        prevSig !== "null";
      if (stringIsKey && prevSig && prevSig !== "{" && prevSig !== ",") {
        output += ",";
      }
      pendingKey = stringIsKey ? '"' : null;
      if (!stringIsKey) output += char;
      inString = true;
      prevSig = '"';
      continue;
    }

    if (pendingKey !== null) {
      if (isWhitespace(char)) continue;
      if (char === ":") {
        output += `${pendingKey}:`;
        pendingKey = null;
        prevSig = ":";
        continue;
      }
      if (char === ",") {
        output = output.replace(/,\s*$/, "");
        prevSig = lastSignificant(output);
        pendingKey = null;
        continue;
      }
      if (char === "}" || char === "]") {
        output = output.replace(/,\s*$/, "");
        output += char;
        pendingKey = null;
        stack.pop();
        prevSig = char;
        continue;
      }
      if (isValueStart(char)) {
        output += `${pendingKey}:`;
        pendingKey = null;
        prevSig = ":";
      } else {
        output += `${pendingKey}:`;
        pendingKey = null;
        prevSig = ":";
      }
    }

    if (isWhitespace(char)) {
      output += char;
      continue;
    }
    if (char === "：") {
      output += ":";
      prevSig = ":";
      continue;
    }
    if (char === "，") {
      output += ",";
      prevSig = ",";
      continue;
    }
    if (char === "{") {
      if (prevSig === '"' || prevSig === "}" || prevSig === "]" || /[0-9]/.test(prevSig)) {
        output += ",";
      }
      output += char;
      stack.push("object");
      prevSig = "{";
      continue;
    }
    if (char === "[") {
      if (prevSig === '"' || prevSig === "}" || prevSig === "]" || /[0-9]/.test(prevSig)) {
        output += ",";
      }
      output += char;
      stack.push("array");
      prevSig = "[";
      continue;
    }
    if (char === "}") {
      output += char;
      stack.pop();
      prevSig = "}";
      continue;
    }
    if (char === "]") {
      output += char;
      stack.pop();
      prevSig = "]";
      continue;
    }
    if (char === ":" || char === ",") {
      output += char;
      prevSig = char;
      continue;
    }
    output += char;
    prevSig = char;
  }
  return output.replace(/,\s*([}\]])/g, "$1");
}

function quoteObjectKeys(text) {
  let output = "";
  let inString = false;
  let escaped = false;
  let i = 0;
  const isIdentStart = (char) => /[A-Za-z_\u4e00-\u9fff]/.test(char);
  const isIdentChar = (char) => /[A-Za-z0-9_\u4e00-\u9fff]/.test(char);
  while (i < text.length) {
    const char = text[i];
    if (inString) {
      output += char;
      if (escaped) {
        escaped = false;
      } else if (char === "\\") {
        escaped = true;
      } else if (char === '"') {
        inString = false;
      }
      i += 1;
      continue;
    }
    if (char === '"') {
      output += char;
      inString = true;
      i += 1;
      continue;
    }
    if (char === "{" || char === ",") {
      output += char;
      i += 1;
      while (i < text.length && /\s/.test(text[i])) {
        output += text[i];
        i += 1;
      }
      if (i < text.length && isIdentStart(text[i])) {
        const start = i;
        while (i < text.length && isIdentChar(text[i])) i += 1;
        output += `"${text.slice(start, i)}"`;
      }
      continue;
    }
    output += char;
    i += 1;
  }
  return output;
}

function lastSignificant(text) {
  const match = String(text || "").match(/([^\s])\s*$/);
  return match ? match[1] : "";
}

async function writeRawLog({ system, user, content, error }) {
  const entry = [
    "",
    `===== ${new Date().toISOString()} =====`,
    error ? `错误：${error}` : "",
    "--- SYSTEM ---",
    system || "",
    "--- USER ---",
    user || "",
    "--- RAW ---",
    content || "",
  ].join("\n");
  try {
    await fs.appendFile(LLM_RAW_LOG, `${entry}\n`, "utf8");
  } catch {
    // Logging must never break the request path.
  }
}

function parseSsePayload(raw) {
  const data = String(raw || "");
  const payloads = [];
  const lines = data.split(/\r?\n/);
  let currentData = [];
  const flush = () => {
    if (!currentData.length) return;
    const line = currentData.join("\n").trim();
    currentData = [];
    if (!line || line === "[DONE]") return;
    try {
      payloads.push(JSON.parse(line));
    } catch {
      // Ignore malformed SSE lines; the complete JSON may arrive in one event.
    }
  };
  for (const line of lines) {
    if (line.startsWith("data:")) {
      currentData.push(line.slice(5).trimStart());
    } else if (line.trim() === "") {
      flush();
    }
  }
  flush();
  return payloads;
}

function mergeStreamPayloads(payloads) {
  if (!payloads.length) return null;
  const last = payloads[payloads.length - 1];
  let content = "";
  let finalMessageContent = "";
  let finishReason = null;
  let usage = null;
  for (const payload of payloads) {
    const choice = payload?.choices?.[0];
    if (choice?.delta?.content) content += choice.delta.content;
    if (choice?.message?.content) finalMessageContent = choice.message.content;
    if (choice?.finish_reason != null) finishReason = choice.finish_reason;
    if (payload?.usage) usage = payload.usage;
  }
  const resolvedContent = content || finalMessageContent;
  const choice = last?.choices?.[0] || {};
  return {
    ...last,
    choices: [
      {
        ...choice,
        finish_reason: finishReason ?? choice.finish_reason ?? null,
        message: {
          role: choice?.message?.role || "assistant",
          content: resolvedContent,
        },
      },
    ],
    usage: usage || last?.usage || null,
  };
}

function requestJson(url, {
  method = "POST",
  headers = {},
  body,
  timeoutMs,
  signal,
  stream = false,
}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.request(
      parsed,
      { method, headers, timeout: timeoutMs },
      (response) => {
        let data = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          data += chunk;
        });
        response.on("end", () => {
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
            reject(new Error(`LLM 请求失败（${response.statusCode}）：${data.slice(0, 500)}`));
            return;
          }
          try {
            if (stream) {
              const payloads = parseSsePayload(data);
              const merged = mergeStreamPayloads(payloads);
              if (!merged) {
                reject(new Error(`LLM 返回流为空，没有有效数据：${data.slice(0, 300)}`));
                return;
              }
              resolve(merged);
            } else {
              resolve(JSON.parse(data));
            }
          } catch {
            reject(new Error(`LLM 返回不是有效 JSON：${data.slice(0, 300)}`));
          }
        });
      },
    );
    ACTIVE_LLM_REQUESTS.add(request);
    const abortError = new Error("This operation was aborted");
    abortError.name = "AbortError";
    const timeoutError = new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    timeoutError.name = "TimeoutError";
    request.on("timeout", () => request.destroy(timeoutError));
    request.on("error", reject);
    request.on("close", () => ACTIVE_LLM_REQUESTS.delete(request));
    if (signal) {
      if (signal.aborted) {
        request.destroy(abortError);
      } else {
        signal.addEventListener("abort", () => request.destroy(abortError), { once: true });
      }
    }
    request.write(body || "");
    request.end();
  });
}

const ACTIVE_LLM_REQUESTS = new Set();

export function cancelActiveLlmRequests() {
  const error = new Error("This operation was aborted");
  error.name = "AbortError";
  for (const request of ACTIVE_LLM_REQUESTS) {
    try {
      request.destroy(error);
    } catch {
      // Best-effort cancellation.
    }
  }
}

const LLM_LANE = {
  group: null,
  active: 0,
  waiters: [],
};

function laneGroupFor(model) {
  return `model:${String(model || "").trim()}`;
}

function reasoningEnabledFor(resolved, role) {
  if (role === "backup") {
    return resolved.llm?.logicBackupReasoning !== false;
  }
  if (role === "logic") {
    return resolved.llm?.logicReasoning !== false;
  }
  return resolved.llm?.mainReasoning !== false;
}

function acquireLane(group, signal) {
  return new Promise((resolve, reject) => {
    const waiter = { group, signal, resolve, reject, done: false };
    const onAbort = () => {
      if (waiter.done) return;
      waiter.done = true;
      const index = LLM_LANE.waiters.indexOf(waiter);
      if (index >= 0) LLM_LANE.waiters.splice(index, 1);
      const error = new Error("This operation was aborted");
      error.name = "AbortError";
      reject(error);
    };
    const attempt = () => {
      if (waiter.done) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      if (LLM_LANE.group === null || LLM_LANE.group === waiter.group) {
        LLM_LANE.group = waiter.group;
        LLM_LANE.active += 1;
        waiter.done = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
        return;
      }
      if (LLM_LANE.waiters.indexOf(waiter) === -1) {
        LLM_LANE.waiters.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      }
    };
    waiter.attempt = attempt;
    attempt();
  });
}

function releaseLane() {
  LLM_LANE.active -= 1;
  if (LLM_LANE.active <= 0) {
    LLM_LANE.group = null;
    const waiters = LLM_LANE.waiters.splice(0);
    for (const waiter of waiters) waiter.attempt();
  }
}

async function withLane(group, signal, task) {
  await acquireLane(group, signal);
  try {
    return await task();
  } finally {
    releaseLane();
  }
}

export async function chatJson({
  system,
  user,
  settings,
  maxTokens,
  images,
  signal,
  reasoningRole = "main",
}) {
  const resolved = settings || (await loadSettings());
  if (resolved.app?.demoMode) return { demo: true };
  // 合并外层取消（客户端断开/停止按钮）：任一 abort 都会中断本次 LLM 调用（含排队中）
  const ctxSignal = llmAbortStore.getStore()?.controller?.signal;
  if (ctxSignal) signal = mergeAbortSignals(signal, ctxSignal);
  const visionCfg = resolved.llm?.vision || {};
  const hasImages = Array.isArray(images) && images.some((path) => path);
  const attachImages = Boolean(resolved.llm.visionEnabled && hasImages);
  const routeVision = Boolean(attachImages && String(visionCfg.model || "").trim());
  const model = routeVision ? String(visionCfg.model).trim() : resolved.llm.model;
  const endpoint = normalizeBaseUrl(
    routeVision && visionCfg.baseUrl ? visionCfg.baseUrl : resolved.llm.baseUrl,
  );
  const apiKey = routeVision && visionCfg.apiKey ? visionCfg.apiKey : resolved.llm.apiKey;
  const laneGroup = laneGroupFor(model);
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (apiKey) headers.Authorization = `Bearer ${apiKey}`;
  const hardTokenCap = Math.max(
    1,
    Number(maxTokens || resolved.llm.maxTokens || 8192),
  );
  let tokenLimit = hardTokenCap;
  const timeoutMs = Number(resolved.llm.timeoutMs || 300000);

  const requestOnce = async (limit, feedback = "") => {
    let userContent = user;
    if (feedback) {
      if (Array.isArray(userContent)) {
        userContent = [{ type: "text", text: `${user}\n\n${feedback}` }, ...userContent.filter((part) => part.type !== "text")];
      } else {
        userContent = `${user}\n\n${feedback}`;
      }
    }
    if (attachImages) {
      const parts = [{ type: "text", text: user }];
      for (const imagePath of images.slice(0, MAX_VISION_IMAGES)) {
        if (!imagePath) continue;
        try {
          const { buffer, mime } = await readVisionImage(imagePath);
          parts.push({
            type: "image_url",
            image_url: {
              url: `data:${mime};base64,${buffer.toString("base64")}`,
              ...(visionCfg.detail ? { detail: visionCfg.detail } : {}),
            },
          });
        } catch {
          // Skip images that cannot be read.
        }
      }
      if (parts.length > 1) userContent = parts;
    }
    return withLane(laneGroup, signal, async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener("abort", () => controller.abort(), { once: true });
        }
      }
      const requestBody = {
        model,
        temperature: Number(resolved.llm.temperature ?? 0.7),
        max_tokens: limit,
        stream: true,
        messages: [
          { role: "system", content: system },
          { role: "user", content: userContent },
        ],
      };
      if (!reasoningEnabledFor(resolved, reasoningRole)) {
        requestBody.reasoning_effort = "none";
        requestBody.chat_template_kwargs = { enable_thinking: false };
      }
      try {
        return await requestJson(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          timeoutMs,
          signal: controller.signal,
          stream: true,
        });
      } finally {
        clearTimeout(timeout);
      }
    });
  };

  let lastError = null;
  let jsonFeedback = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const payload = await requestOnce(tokenLimit, jsonFeedback);
      const content = payload.choices?.[0]?.message?.content;
      const finishReason = payload.choices?.[0]?.finish_reason;
      if (!content) {
        const serverError = payload?.error?.message || "";
        if (serverError) {
          throw new Error(`LLM 服务返回错误：${serverError}`);
        }
        if (finishReason === "length" && tokenLimit < hardTokenCap) {
          tokenLimit = Math.min(tokenLimit * 2, hardTokenCap);
          continue;
        }
        throw new Error(
          "LLM 返回内容为空：模型可能仍在思考，或“最大输出 Token”设置太小，请调大后重试",
        );
      }
      try {
        return extractJson(content);
      } catch (jsonError) {
        lastError = jsonError;
        await writeRawLog({ system, user, content, error: jsonError.message });
        jsonFeedback = `上一次输出不是合法 JSON（${jsonError.message}）。请只输出一个合法 JSON 对象，不要输出 Markdown、解释或代码块，所有键名都必须加双引号。`;
        if (tokenLimit < hardTokenCap) {
          tokenLimit = Math.min(tokenLimit * 2, hardTokenCap);
        }
      }
    } catch (error) {
      if (error.name === "AbortError" || error.name === "TimeoutError") {
        throw new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）或已中断，请检查模型服务、调大超时时间或缩短小说文本`);
      }
      throw error;
    }
  }
  throw new Error(
    `模型返回的 JSON 不完整或格式错误（${lastError?.message || "未知错误"}）。建议调大“最大输出 Token”后重试。`,
  );
}

let backupRunTail = Promise.resolve();

export function runBackupSingleConcurrency(task) {
  const run = backupRunTail.then(task, task);
  backupRunTail = run.then(
    () => {},
    () => {},
  );
  return run;
}

const REFUSAL_PATTERNS = [
  /我(?:很)?(?:抱歉|无法|不能|不愿意)(?:帮你|回答|处理|提供|生成|检查|分析|评估|继续)?/i,
  /拒绝(?:回答|处理|提供|生成|检查|分析|评估)/i,
  /无法(?:满足|提供|生成|处理|回答|协助|执行)/i,
  /不能(?:提供|生成|处理|回答|协助|执行)/i,
  /(?:sorry|i cannot|i can't|cannot comply|not able to)/i,
  /内容(?:政策|安全|审查)|安全审查|不合适|不适当/i,
];

function looksLikeRefusal(value) {
  if (typeof value === "string") {
    return REFUSAL_PATTERNS.some((pattern) => pattern.test(value));
  }
  if (Array.isArray(value)) {
    return value.some(looksLikeRefusal);
  }
  if (value && typeof value === "object") {
    return Object.values(value).some(looksLikeRefusal);
  }
  return false;
}

export async function chatJsonLogic({ system, user, settings, maxTokens, images, signal }) {
  const base = settings || (await loadSettings());
  const logicModel = String(base.llm?.logicModel || "").trim();
  const backupModel = String(base.llm?.logicBackupModel || "").trim();
  if (!logicModel) {
    return chatJson({ system, user, settings: base, maxTokens, images, signal });
  }
  const call = (model, reasoningRole) =>
    chatJson({
      system,
      user,
      settings: { ...base, llm: { ...base.llm, model } },
      maxTokens,
      images,
      signal,
      reasoningRole,
    });
  try {
    const result = await call(logicModel, "logic");
    if (backupModel && looksLikeRefusal(result)) {
      console.log("[chatJsonLogic] 逻辑审查主模型疑似拒答，切换到备用模型");
      return await runBackupSingleConcurrency(() => call(backupModel, "backup"));
    }
    return result;
  } catch (primaryError) {
    if (signal?.aborted || !backupModel) throw primaryError;
    try {
      console.log("[chatJsonLogic] 逻辑审查主模型失败，切换到备用模型:", primaryError.message);
      return await runBackupSingleConcurrency(() => call(backupModel, "backup"));
    } catch (backupError) {
      throw new Error(
        `逻辑审查主模型失败：${primaryError.message}；备用模型也失败：${backupError.message}`,
      );
    }
  }
}

export async function checkLlm(settings) {
  if (settings.app?.demoMode) return { ok: true, demo: true };
  if (!settings.llm.baseUrl) return { ok: false, error: "未配置 LLM 地址" };
  if (!settings.llm.model) return { ok: false, error: "未配置模型名称" };
  return { ok: true };
}
