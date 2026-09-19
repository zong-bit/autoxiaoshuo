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

// —— Agent 阶段流式输出注入 ——
// 执行某个 Agent 阶段时用 withLlmStream({ stage, title, emit }, fn) 包一层，
// chatJson 内部会自动把「正文 / 思考」增量经 emit 推给前端（SSE 瞬态事件），
// 这样 A0–A10 各 Agent 不必逐个改函数签名，就能在流水线面板实时看到输出与思考过程。
export const llmStreamStore = new AsyncLocalStorage();

export function withLlmStream(ctx, task) {
  return llmStreamStore.run(ctx, task);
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

// 是否是 DeepSeek 官方 API（参数约定与自建 vLLM/OMLX 不同，需要单独适配）
function isOfficialDeepSeek(endpoint) {
  try {
    return /(^|\.)deepseek\.com$/i.test(new URL(endpoint).hostname);
  } catch {
    return false;
  }
}

// 图片统一压到 960px 最长边（0.5MP 上下）再 base64：视觉校验抽帧本就是 960px，足够看清楚；
// 更大的原图直传会成倍拉高 base64 体积与模型上下文 token 占用（128k 窗口几张图就满了）。
const VISION_IMAGE_MAX_EDGE = 960;
const VISION_IMAGE_JPEG_QUALITY = 85;
// 单次视觉请求的图片上限（每秒1帧的过程校验需要更多图）
export const MAX_VISION_IMAGES = 20;

// Anthropic 格式的默认思考预算（token）。max_tokens 是「思考+正文」共用额度，
// 不给 budget_tokens 就等于思考无上限——探针实测（2026-09-11，OMLX /v1/messages）：
//   不发 thinking 字段：思考一路涨到 max_tokens 耗尽，stop_reason=max_tokens，正文一个字没写
//   thinking:{budget_tokens:400}：思考 639 字就收住，正文 767 字完整写出，stop_reason=end_turn
// 所以「0=不限」是个陷阱，配置为 0 时统一走这个默认值。
const DEFAULT_THINKING_BUDGET = 20000;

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
  const { spans, unclosed } = findJsonSpans(candidate);
  const sorted = spans.sort((a, b) => b.end - b.start - (a.end - a.start));
  if (!sorted.length) {
    throw new Error(`模型没有返回 JSON：${text.slice(0, 300)}`);
  }
  let lastError = null;
  const failed = [];
  for (const span of sorted) {
    // ① 落在**未闭合**容器之后的候选，都是被截断容器的残留碎片。
    //    顶层数组被截断时，里面每个元素各自都是合法 JSON；老逻辑"最长的先试、失败试下一个"
    //    会返回 1 个元素，调用方拿到形状不对的结果（非数组）却当成解析成功，重试机制被绕过。
    //    实测：场记定界返回单对象 → 定界判为"未产出可用结果" → 回退按字数切批
    //    → A8 场景全线错乱、交接验收反复打回。宁可抛错让上层重试。
    if (unclosed.some((start) => start < span.start)) continue;
    // ② 已解析失败的外层容器内部，同样不再退而取碎片
    if (failed.some((f) => span.start >= f.start && span.end <= f.end)) continue;
    const repaired = repairJsonSyntax(quoteObjectKeys(candidate.slice(span.start, span.end + 1)));
    try {
      return JSON.parse(repaired);
    } catch (error) {
      // ③ 模型把 JSON 引号写坏的定点补救（见 salvageQuotingSlips）：能救回就救，
      //    救不回来才算"这份输出不可用"，交给上层重试。
      const salvaged = salvageQuotingSlips(repaired, error);
      if (salvaged !== undefined) return salvaged;
      lastError = error;
      failed.push(span);
    }
  }
  throw new Error(`模型没有返回有效 JSON：${lastError?.message || "未知错误"}`);
}

// 模型偶发把 JSON 的引号写坏，实测两种笔误（2026-09-15 验收员输出的真实片段）：
//   ① 键名的开引号被写成单引号：…女孩看了一眼，没接……'破了。''不要了。','owner":"A1 故事分析师"
//      （应为 ,"owner" ，它写成了 ,'owner" ）
//   ② 值的收尾引号漏写：值串本该在 …' 处结束，却把分隔逗号也吞进了字符串里。
// 任一种都会让 JSON.parse 直接失败（"Expected ',' or '}' after property value in JSON at position N"），
// 于是整份交付物被判"不是合法 JSON" → chatJson 内部重试 3 轮 + 验收层再重试 1 轮，每次调用十余分钟
// （27B 模型本地推理）→ 阶段近一小时没有任何事件，看起来就是"卡死"（2026-09-15 实测：A1 交付第 2 轮
// 复核因此空耗 5 次调用、约 60 分钟）。
// 补救只做这两类**长度不变或只补一个引号**的机械修正，逐个候选重解析；补不回来返回 undefined，绝不猜内容。
function salvageQuotingSlips(text, error) {
  let current = text;
  let lastError = error;
  // 一轮修一处：模型可能在同一份输出里犯多处同类笔误（实测 16 条缺陷里出现 2 处），
  // 所以修完一处要重新解析、继续找下一处；上限 5 轮，避免在畸形输出上无限打转。
  for (let round = 0; round < 5; round += 1) {
    // ① 键名开引号写成单引号（长度不变，位置不会错位）
    const keyFixed = current.replace(/,'([^'"]{1,40})"\s*:/g, ',"$1":');
    if (keyFixed !== current) {
      current = keyFixed;
      try {
        return JSON.parse(current);
      } catch (caught) {
        lastError = caught;
        continue;
      }
    }
    // ② 值的收尾引号漏写：按报错位置，从近到远挑逗号补一个收尾引号
    const matched = String(lastError?.message || "").match(/after property value in JSON at position\s*(\d+)/);
    if (!matched) return undefined;
    const pos = Number(matched[1]);
    // 依次尝试报错位置左侧最近的几个逗号：能解析就直接返回；都不行就取"报错位置被推到更靠后"
    // 的那一个（说明这一处补对了、只是后面还欠一处），带着它继续下一轮；否则认输，绝不硬凑。
    let best = null;
    let tried = 0;
    for (let index = Math.min(pos, current.length - 1); index > 0 && tried < 3; index -= 1) {
      if (current[index] !== ",") continue;
      tried += 1;
      const candidate = `${current.slice(0, index)}"${current.slice(index)}`;
      try {
        return JSON.parse(candidate);
      } catch (caught) {
        const nextPos = Number(String(caught?.message || "").match(/position\s*(\d+)/)?.[1]);
        if (Number.isFinite(nextPos) && nextPos > pos && (!best || nextPos > best.pos)) {
          best = { candidate, pos: nextPos, error: caught };
        }
      }
    }
    if (!best) return undefined;
    current = best.candidate;
    lastError = best.error;
  }
  return undefined;
}

/** extractJson 的"不抛错"版：拿不到合法 JSON 就返回 null（用于兜底尝试） */
function tryExtractJson(text) {
  try {
    return extractJson(text);
  } catch {
    return null;
  }
}

// 扫描所有 JSON 容器，返回 { spans, unclosed }：
//   spans＝配对完整的容器区间（含嵌套），靠区间判断"候选是不是某个已失败容器的碎片"；
//   unclosed＝开了却没闭合的容器起始位置（输出被截断），其后的候选一律视为碎片丢弃。
function findJsonSpans(text) {
  const spans = [];
  const unclosed = [];
  // 必须同时识别 { 和 [ 两种顶层容器：此前只扫 {，导致模型返回的**顶层数组**
  // （如场记定界的 [{"scene":...,"startUnit":...}, ...]）被拆成一个个单独对象、
  // 再按长度取最长的那一个 —— 调用方永远只拿到 1 个元素，于是"定界总是没有产出可用结果"。
  for (let start = 0; start < text.length; start += 1) {
    const open = text[start];
    if (open !== "{" && open !== "[") continue;
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inString = false;
    let escaped = false;
    let closed = false;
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
      } else if (char === open) {
        depth += 1;
      } else if (char === close) {
        depth -= 1;
        if (depth === 0) {
          spans.push({ start, end: index });
          closed = true;
          break;
        }
      }
    }
    if (!closed) unclosed.push(start);
  }
  return { spans, unclosed };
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
  let reasoning = "";
  let finalMessageContent = "";
  let finishReason = null;
  let usage = null;
  for (const payload of payloads) {
    const choice = payload?.choices?.[0];
    if (choice?.delta?.content) content += choice.delta.content;
    const deltaReasoning = choice?.delta?.reasoning_content || choice?.delta?.reasoning || "";
    if (deltaReasoning) reasoning += deltaReasoning;
    if (choice?.message?.content) finalMessageContent = choice.message.content;
    if (choice?.message?.reasoning_content) reasoning = choice.message.reasoning_content;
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
          ...(reasoning ? { reasoning_content: reasoning } : {}),
        },
      },
    ],
    usage: usage || last?.usage || null,
  };
}

// —— Anthropic Messages 格式（/v1/messages）——
// 为什么需要它：OpenAI 格式里"思考"要靠服务端的 reasoning parser 拆到 reasoning_content，
// 而各家实现（vLLM/OMLX/mlx 系列）在关闭思考时会踩到"把所有输出都判成思考"的 bug（正文为空）。
// Anthropic 格式把思考和正文做成**不同事件类型**（thinking_delta / text_delta），结构上就不会混。
// 实测 OMLX（Qwen3.8-27B）的 /v1/messages：thinking 339 字 / text 439 字，完全分开。
function normalizeAnthropicUrl(baseUrl) {
  const url = (baseUrl || "").trim().replace(/\/+$/, "");
  if (/\/messages$/i.test(url)) return url;
  if (/\/chat\/completions$/i.test(url)) return url.replace(/\/chat\/completions$/i, "/messages");
  return `${url}/messages`;
}

function isAnthropicFormat(baseUrl, apiFormat) {
  if (String(apiFormat || "").toLowerCase() === "anthropic") return true;
  if (String(apiFormat || "").toLowerCase() === "openai") return false;
  const url = String(baseUrl || "");
  return /\/messages\/?$/i.test(url) || /anthropic/i.test(url);
}

// 解析 Anthropic SSE：把 thinking_delta / text_delta 分流，返回与 OpenAI 同形的 payload，
// 这样 chatJson 里"取 content / reasoning_content / finish_reason / usage"的逻辑一行都不用改。
function requestAnthropicJson(url, {
  method = "POST",
  headers = {},
  body,
  timeoutMs,
  signal,
  onStream = null,
}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.request(parsed, { method, headers, timeout: timeoutMs }, (response) => {
      let data = "";
      let buf = "";
      let content = "";
      let reasoning = "";
      let stopReason = null;
      let inputTokens = 0;
      let outputTokens = 0;
      let cachedTokens = 0;
      let model = "";
      let id = "";
      response.setEncoding("utf8");
      response.on("data", (chunk) => {
        data += chunk;
        buf += chunk;
        let idx;
        while ((idx = buf.indexOf("\n\n")) >= 0) {
          const block = buf.slice(0, idx);
          buf = buf.slice(idx + 2);
          for (const line of block.split(/\r?\n/)) {
            if (!line.startsWith("data:")) continue;
            const text = line.slice(5).trim();
            if (!text || text === "[DONE]") continue;
            let payload;
            try {
              payload = JSON.parse(text);
            } catch {
              continue;
            }
            const type = payload?.type;
            if (type === "message_start") {
              model = payload.message?.model || model;
              id = payload.message?.id || id;
              inputTokens = Number(payload.message?.usage?.input_tokens || 0);
              cachedTokens = Number(
                payload.message?.usage?.cache_read_input_tokens || payload.message?.usage?.cached_tokens || 0,
              );
            } else if (type === "content_block_delta") {
              const delta = payload.delta || {};
              if (delta.type === "thinking_delta" && delta.thinking) {
                reasoning += delta.thinking;
                try {
                  onStream?.({ content: "", reasoning: delta.thinking });
                } catch {
                  // 转发失败不影响主流程
                }
              } else if (delta.type === "text_delta" && delta.text) {
                content += delta.text;
                try {
                  onStream?.({ content: delta.text, reasoning: "" });
                } catch {
                  // 忽略
                }
              }
            } else if (type === "message_delta") {
              if (payload.delta?.stop_reason) stopReason = payload.delta.stop_reason;
              if (payload.usage?.output_tokens != null) outputTokens = Number(payload.usage.output_tokens);
              if (payload.usage?.input_tokens != null) inputTokens = Number(payload.usage.input_tokens);
            } else if (type === "error") {
              reject(new Error(`LLM 服务返回错误：${payload.error?.message || "未知"}`));
              return;
            }
          }
        }
      });
      response.on("end", () => {
        if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300) {
          reject(new Error(`LLM 请求失败（${response.statusCode}）：${data.slice(0, 500)}`));
          return;
        }
        // Anthropic 的 stop_reason → OpenAI 的 finish_reason（截断抢救逻辑依赖 "length"）
        const finishReason =
          stopReason === "max_tokens" ? "length" : stopReason === "end_turn" || stopReason === "stop_sequence" ? "stop" : stopReason;
        resolve({
          id,
          model,
          choices: [
            {
              index: 0,
              finish_reason: finishReason ?? null,
              message: {
                role: "assistant",
                content,
                ...(reasoning ? { reasoning_content: reasoning } : {}),
              },
            },
          ],
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            prompt_cache_hit_tokens: cachedTokens,
          },
        });
      });
    });
    ACTIVE_LLM_REQUESTS.add(request);
    const abortError = new Error("This operation was aborted");
    abortError.name = "AbortError";
    const timeoutError = new Error(`LLM 请求超时（${Math.round(timeoutMs / 1000)} 秒）`);
    timeoutError.name = "TimeoutError";
    request.on("timeout", () => request.destroy(timeoutError));
    request.on("error", reject);
    request.on("close", () => ACTIVE_LLM_REQUESTS.delete(request));
    if (signal) {
      if (signal.aborted) request.destroy(abortError);
      else signal.addEventListener("abort", () => request.destroy(abortError), { once: true });
    }
    request.write(body || "");
    request.end();
  });
}

function requestJson(url, {
  method = "POST",
  headers = {},
  body,
  timeoutMs,
  signal,
  stream = false,
  onStream = null,
}) {
  return new Promise((resolve, reject) => {
    const parsed = new URL(url);
    const transport = parsed.protocol === "https:" ? https : http;
    const request = transport.request(
      parsed,
      { method, headers, timeout: timeoutMs },
      (response) => {
        let data = "";
        let sseBuffer = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          data += chunk;
          // 实时转发增量（总控对话流式输出用）：按 SSE 事件块切分。
          // 思考与正文的分流**完全按服务端字段**来（DeepSeek/vLLM 的官方约定）：
          // 思考在 delta.reasoning_content，正文在 delta.content，客户端不做任何标签猜测。
          // 实测本机 OMLX 服务端（Qwen3.8-27B）就是这样返回的，见探针输出。
          if (stream && onStream) {
            sseBuffer += chunk;
            let idx;
            while ((idx = sseBuffer.indexOf("\n\n")) >= 0) {
              const block = sseBuffer.slice(0, idx);
              sseBuffer = sseBuffer.slice(idx + 2);
              for (const line of block.split(/\r?\n/)) {
                if (!line.startsWith("data:")) continue;
                const payloadText = line.slice(5).trim();
                if (!payloadText || payloadText === "[DONE]") continue;
                try {
                  const payload = JSON.parse(payloadText);
                  const delta = payload?.choices?.[0]?.delta || {};
                  const piece = delta.content || "";
                  const think = delta.reasoning_content || delta.reasoning || "";
                  if (piece || think) {
                    try {
                      onStream({ content: piece, reasoning: think });
                    } catch {
                      // 转发失败不影响主流程
                    }
                  }
                } catch {
                  // 忽略不完整/非法 SSE 行
                }
              }
            }
          }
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

// —— LLM 用量统计（回答"这个任务烧了多少 token"）——
// 服务端 usage 字段各家略有差异：DeepSeek 官方给 prompt_cache_hit_tokens / reasoning_tokens，
// OpenAI 风格给 prompt_tokens_details.cached_tokens，都兼容读一遍。
// 同时按**阶段**分桶（withLlmStream 注入的 stage），这样能一眼看出"骨架/分段/验收各烧了多少"。
const LLM_USAGE = { calls: 0, prompt: 0, completion: 0, reasoning: 0, cached: 0, byStage: {} };

function addUsage(usage) {
  if (!usage || typeof usage !== "object") return;
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0);
  const prompt = num(usage.prompt_tokens);
  const completion = num(usage.completion_tokens);
  const reasoning = num(usage.completion_tokens_details?.reasoning_tokens);
  const cached = num(usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens);
  LLM_USAGE.calls += 1;
  LLM_USAGE.prompt += prompt;
  LLM_USAGE.completion += completion;
  LLM_USAGE.reasoning += reasoning;
  LLM_USAGE.cached += cached;
  const stage = String(llmStreamStore.getStore()?.stage || "").trim() || "未归属";
  const row = (LLM_USAGE.byStage[stage] ||= { calls: 0, prompt: 0, completion: 0, reasoning: 0, cached: 0 });
  row.calls += 1;
  row.prompt += prompt;
  row.completion += completion;
  row.reasoning += reasoning;
  row.cached += cached;
}

export function llmUsageSnapshot() {
  return { ...LLM_USAGE, byStage: JSON.parse(JSON.stringify(LLM_USAGE.byStage)) };
}

/** 任务前后各取一次快照，差值是这次任务自己的用量（任务串行执行，天然隔离） */
export function llmUsageDiff(before, after) {
  const d = {};
  for (const key of ["calls", "prompt", "completion", "reasoning", "cached"]) {
    d[key] = Math.max(0, Number(after?.[key] || 0) - Number(before?.[key] || 0));
  }
  d.byStage = {};
  for (const [stage, afterRow] of Object.entries(after?.byStage || {})) {
    const beforeRow = before?.byStage?.[stage] || {};
    const row = {};
    for (const key of ["calls", "prompt", "completion", "reasoning", "cached"]) {
      row[key] = Math.max(0, Number(afterRow?.[key] || 0) - Number(beforeRow?.[key] || 0));
    }
    if (row.calls || row.prompt || row.completion) d.byStage[stage] = row;
  }
  return d;
}

export function formatUsage(usage, { priceIn = 0, priceOut = 0 } = {}) {
  if (!usage?.calls) return "";
  const parts = [
    `${usage.calls} 次模型调用`,
    `输入 ${usage.prompt} tok${usage.cached ? `（缓存命中 ${usage.cached}）` : ""}`,
    `输出 ${usage.completion} tok${usage.reasoning ? `（其中思考 ${usage.reasoning}）` : ""}`,
  ];
  const cost = (usage.prompt / 1e6) * Number(priceIn || 0) + (usage.completion / 1e6) * Number(priceOut || 0);
  if (cost > 0) parts.push(`≈ ¥${cost.toFixed(3)}`);
  return parts.join("，");
}

/** 分阶段明细（按总 token 从大到小，最多 8 个阶段）：骨架 入8.2k/出0.3k · 分段 入26k/出3.1k */
export function formatUsageByStage(usage) {
  const rows = Object.entries(usage?.byStage || {})
    .map(([stage, r]) => ({ stage, total: (r.prompt || 0) + (r.completion || 0), r }))
    .filter((x) => x.total > 0)
    .sort((a, b) => b.total - a.total)
    .slice(0, 8);
  if (!rows.length) return "";
  const k = (n) => (n >= 1000 ? `${(n / 1000).toFixed(1)}k` : String(n));
  return rows.map((x) => `${x.stage} 入${k(x.r.prompt)}/出${k(x.r.completion)}`).join(" · ");
}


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
  active: 0,
  waiters: [],
};

// LLM 并发上限：settings.llm.maxConcurrency（用户定稿 2026-09-11：他的推理服务器在
// 2 并发时效率最高，超过反而互相拖慢）。这里是**全局**闸门——此前这个设置只在
// 导演细化/逻辑检查两处生效，其余调用（分段批、逐段提示词、评审…）完全不受限。
// 用户定稿（2026-09-13）修正并发语义：**主模型与逻辑模型合起来**最多 maxConcurrency 条，
// 允许跨模型并存（实测推理服务端能同时服务主模型+逻辑模型两条），
// 但**绝不允许"每组各自 N 条"**（那会变成 2 主 + 2 逻辑 = 4 条把服务端压垮）。
// 直接说就是：全进程任意时刻最多 maxConcurrency 条 LLM 请求在飞 —— 这正是下面这个计数器的含义。
function laneLimitFor(resolved) {
  const n = Math.floor(Number(resolved?.llm?.maxConcurrency));
  return Number.isFinite(n) && n >= 1 ? n : 2;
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

function acquireLane(signal, limit) {
  const cap = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 2;
  return new Promise((resolve, reject) => {
    const waiter = { signal, resolve, reject, done: false };
    const onAbort = () => {
      if (waiter.done) return;
      waiter.done = true;
      const index = LLM_LANE.waiters.indexOf(waiter);
      if (index >= 0) LLM_LANE.waiters.splice(index, 1);
      const error = new Error("This operation was aborted");
      error.name = "AbortError";
      reject(error);
    };
    const enqueue = () => {
      if (LLM_LANE.waiters.indexOf(waiter) === -1) {
        LLM_LANE.waiters.push(waiter);
        signal?.addEventListener("abort", onAbort, { once: true });
      }
    };
    const attempt = () => {
      if (waiter.done) return;
      if (signal?.aborted) {
        onAbort();
        return;
      }
      // 只要全局在飞数没到上限就放行，不区分模型（主/逻辑可以同时跑）
      if (LLM_LANE.active < cap) {
        LLM_LANE.active += 1;
        waiter.done = true;
        signal?.removeEventListener("abort", onAbort);
        resolve();
        return;
      }
      enqueue();
    };
    waiter.attempt = attempt;
    attempt();
  });
}

function releaseLane() {
  LLM_LANE.active = Math.max(0, LLM_LANE.active - 1);
  // 每次释放都唤醒排队者：放不下的（已达全局上限）会自己在 attempt 里重新排队
  const waiters = LLM_LANE.waiters.splice(0);
  for (const waiter of waiters) waiter.attempt();
}

async function withLane(signal, limit, task) {
  await acquireLane(signal, limit);
  try {
    return await task();
  } finally {
    releaseLane();
  }
}

// 端点 → 已被证实不支持约束解码字段。只记进程内：重启后重探一次，避免一次误判长期生效。
const structuredOutputsUnsupported = new Set();

// 把 JSON Schema 挂到请求体上（约束解码）。不同服务端字段名不同，按设置选：
//   vllm（v0.12 之前）/ sglang → guided_json（兼容面最广，默认用这个）
//   vllm（v0.12+）            → {"structured_outputs": {"json": …}}
//   openai 兼容              → response_format.json_schema
// 设置项 llm.structuredOutputs 为空/off 时完全不挂＝行为与改动前逐字节一致。
export function attachStructuredOutputs(body, schema, mode, endpoint) {
  if (!schema || structuredOutputsUnsupported.has(endpoint)) return false;
  const how = String(mode || "").toLowerCase();
  if (!how || how === "off" || how === "none") return false;
  const bare = schema.schema || schema;
  if (how === "openai") {
    body.response_format = { type: "json_schema", json_schema: schema.schema ? schema : { name: "out", schema } };
    return true;
  }
  if (how === "structured_outputs") {
    body.structured_outputs = { json: bare };
    return true;
  }
  body.guided_json = bare;
  return true;
}

// 判断报错是不是"服务端不认这个字段"。只在**已经挂了字段**的情况下用来决定是否降级重试一次。
function isUnsupportedFieldError(error) {
  const msg = String(error?.message || error || "");
  return (
    /\b(400|422)\b/.test(msg) &&
    /(guided_json|structured_outputs|response_format|unknown|unrecognized|unexpected|unsupported|extra fields|invalid)/i.test(msg)
  );
}

// 多轮历史归一化：只收 { role: "user"|"assistant", content: 文本 }。
// 非法 role 一律当 user；空内容丢弃（不让空历史把 messages 结构搞坏，某些服务端会因此报 400）。
export function normalizeHistory(history) {
  return (Array.isArray(history) ? history : [])
    .map((m) => ({
      role: m?.role === "assistant" ? "assistant" : "user",
      content: String(m?.content ?? ""),
    }))
    .filter((m) => m.content.trim());
}

export async function chatJson({
  system,
  user,
  settings,
  maxTokens,
  images,
  signal,
  reasoningRole = "main",
  onStream = null,
  // 多轮历史（可选）：形如 [{ role: "user"|"assistant", content: "…" }]，插在 system 之后、本轮 user 之前。
  // 为什么需要：生产 Agent 此前每轮都是**单轮独立请求**（messages 里永远只有一条 user），
  // 于是"打回重做/多轮商议"其实是每轮重新开庭——模型看不到自己上一轮说了什么，
  // 就会反复横跳、重复犯同一个错。只收纯文本，不收图片（避免历史里的图反复上传）。
  history = [],
  // 约束解码（可选）：给 JSON Schema，让服务端在**采样阶段**就屏蔽掉不合语法的 token。
  // 为什么值得开：非法 JSON 从"不太可能"变成"物理上不可能生成"（Outlines/XGrammar 的做法，vLLM 已内置），
  // 于是"格式不对 → 重问一次"的整类消耗直接消失。默认不传＝行为与改动前完全一致；
  // 服务端不支持这个字段时会**自动去掉并重试一次**（见下面的降级逻辑），不会把调用打挂。
  jsonSchema = null,
}) {
  const historyMessages = normalizeHistory(history);
  const resolved = settings || (await loadSettings());
  if (resolved.app?.demoMode) return { demo: true };
  // 流式推送：调用方没显式给 onStream 时，回落到当前 Agent 阶段的流式上下文
  // （由 _runAgentStage 用 withLlmStream 注入），实现"无需各 Agent 改签名"的实时输出
  const streamCtx = llmStreamStore.getStore();
  const effectiveOnStream =
    onStream || (typeof streamCtx?.emit === "function" ? streamCtx.emit : null);
  // 合并外层取消（客户端断开/停止按钮）：任一 abort 都会中断本次 LLM 调用（含排队中）
  const ctxSignal = llmAbortStore.getStore()?.controller?.signal;
  if (ctxSignal) signal = mergeAbortSignals(signal, ctxSignal);
  const visionCfg = resolved.llm?.vision || {};
  const hasImages = Array.isArray(images) && images.some((path) => path);
  const attachImages = Boolean(resolved.llm.visionEnabled && hasImages);
  const routeVision = Boolean(attachImages && String(visionCfg.model || "").trim());
  const model = routeVision ? String(visionCfg.model).trim() : resolved.llm.model;
  // API 格式：openai（默认，/chat/completions）或 anthropic（/v1/messages，思考与正文分事件类型）。
  // 未显式配置时按地址猜（含 /messages 或 anthropic 字样即为 Anthropic 格式）。
  const anthropicFormat = isAnthropicFormat(resolved.llm.baseUrl, resolved.llm.apiFormat);
  const rawBase = routeVision && visionCfg.baseUrl ? visionCfg.baseUrl : resolved.llm.baseUrl;
  const endpoint = anthropicFormat ? normalizeAnthropicUrl(rawBase) : normalizeBaseUrl(rawBase);
  const officialDeepSeek = isOfficialDeepSeek(endpoint);
  const apiKey = routeVision && visionCfg.apiKey ? visionCfg.apiKey : resolved.llm.apiKey;
  const headers = {
    "Content-Type": "application/json",
    Accept: "text/event-stream",
  };
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`;
    if (anthropicFormat) {
      headers["x-api-key"] = apiKey;
      headers["anthropic-version"] = "2023-06-01";
    }
  }
  // 输出额度：各 Agent 有自己的期望值（分段/剧本等传 8192），设置里的「最大输出 Token」是可抬高的全局上限。
  // 必须取两者较大值——原先 `maxTokens || llm.maxTokens` 会让 Agent 传的 8192 把全局值盖掉，
  // 用户在设置里把上限调到 131072 也进不了请求体，于是"还没到总输出上限就被截断"（真凶）。
  const hardTokenCap = Math.max(
    1,
    Number(maxTokens || 0),
    Number(resolved.llm.maxTokens || 0),
  );
  let tokenLimit = hardTokenCap;
  const timeoutMs = Number(resolved.llm.timeoutMs || 300000);

  const requestOnce = async (limit, feedback = "", { forceNoThinking = false, thinkingBudget = 0 } = {}) => {
    // 注意：带图分支必须用这个"已拼上反馈"的文本，别再用原始 user —— 否则重试时
    // 反馈（JSON 格式要求 / 截断引导）会被丢掉，重试等于白跑。
    const textContent = feedback ? `${user}\n\n${feedback}` : user;
    let userContent = textContent;
    if (attachImages) {
      if (anthropicFormat) {
        // Anthropic 的图片是 content block：{type:"image", source:{type:"base64", media_type, data}}
        const blocks = [{ type: "text", text: textContent }];
        for (const imagePath of images.slice(0, MAX_VISION_IMAGES)) {
          if (!imagePath) continue;
          try {
            const { buffer, mime } = await readVisionImage(imagePath);
            blocks.push({
              type: "image",
              source: { type: "base64", media_type: mime, data: buffer.toString("base64") },
            });
          } catch {
            // Skip images that cannot be read.
          }
        }
        if (blocks.length > 1) userContent = blocks;
      } else {
        const parts = [{ type: "text", text: textContent }];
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
    }
    return withLane(signal, laneLimitFor(resolved), async () => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      if (signal) {
        if (signal.aborted) {
          controller.abort();
        } else {
          signal.addEventListener("abort", () => controller.abort(), { once: true });
        }
      }
      const reasoningOn = !forceNoThinking && reasoningEnabledFor(resolved, reasoningRole);
      let requestBody;
      if (anthropicFormat) {
        // Anthropic Messages：system 是顶层字段；思考用 thinking.type + budget_tokens。
        // 实测 OMLX（Qwen3.8-27B，/v1/messages）：disabled → 思考 0 字；
        // budget_tokens=200 → 思考 317 字 / 输出 265 tok；=800 → 思考 687 字 / 471 tok。
        // 也就是说：**给了预算，思考就不会把输出额度吃光，正文一定有机会写出来**（不再触发整轮重试重想）。
        requestBody = {
          model,
          max_tokens: limit,
          stream: true,
          system,
          messages: [...historyMessages, { role: "user", content: userContent }],
        };
        const configuredBudget = Number(resolved.llm.thinkingBudgetTokens || 0);
        const budget = Math.max(0, Number(thinkingBudget || 0)) || configuredBudget || DEFAULT_THINKING_BUDGET;
        if (!reasoningOn) {
          requestBody.thinking = { type: "disabled" };
        } else {
          // Anthropic 硬约束：budget_tokens 必须小于 max_tokens。这里再留一半额度给正文，
          // 否则一旦预算 ≥ 输出上限，思考照样会把正文挤掉（截断→重试的死循环又回来了）。
          const cap = Math.max(256, Math.floor(limit / 2));
          requestBody.thinking = { type: "enabled", budget_tokens: Math.max(256, Math.min(Math.round(budget), cap)) };
        }
      } else {
        requestBody = {
          model,
          max_tokens: limit,
          stream: true,
          messages: [
            { role: "system", content: system },
            ...historyMessages,
            { role: "user", content: userContent },
          ],
        };
        if (officialDeepSeek) {
          // —— DeepSeek 官方 API 适配（以下全部用真实 key 实测过，不是猜的）——
          // · max_tokens 不会被拒（实测 32768 通过）→ 不夹取，免得截断长输出
          // · 思考模式默认开启（effort=high）；要关就是 thinking:{type:"disabled"}（实测思考归零）
          // · temperature 在思考模式不生效（官方文档），干脆不发
          // · 流式必须显式要 usage，否则算不出 token 花费
          requestBody.stream_options = { include_usage: true };
          if (!reasoningOn) requestBody.thinking = { type: "disabled" };
        } else {
          requestBody.temperature = Number(resolved.llm.temperature ?? 0.7);
          if (!reasoningOn) {
            requestBody.reasoning_effort = "none";
            requestBody.chat_template_kwargs = { enable_thinking: false };
          }
        }
      }
      const callOnce = () =>
        (anthropicFormat ? requestAnthropicJson : requestJson)(endpoint, {
          method: "POST",
          headers,
          body: JSON.stringify(requestBody),
          timeoutMs,
          signal: controller.signal,
          stream: true,
          onStream: effectiveOnStream,
        });
      const attached = !anthropicFormat && attachStructuredOutputs(requestBody, jsonSchema, resolved.llm?.structuredOutputs, endpoint);
      try {
        return await callOnce();
      } catch (error) {
        // 服务端不认约束解码字段（老版本 vLLM / 别的推理框架）→ 去掉字段重试一次，并记住这个端点，
        // 免得每次调用都白撞一次 400。宁可退化成"靠提示词要 JSON"，也不能把调用打挂。
        if (attached && isUnsupportedFieldError(error)) {
          structuredOutputsUnsupported.add(endpoint);
          delete requestBody.guided_json;
          delete requestBody.structured_outputs;
          delete requestBody.response_format;
          console.error(`[llm] ${endpoint} 不支持约束解码字段，已自动降级并记住该端点`);
          return await callOnce();
        }
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    });
  };

  let lastError = null;
  let jsonFeedback = "";
  let brevityFeedback = "";
  let forceNoThinking = false;
  let thinkingBudget = 0;
  let truncationCount = 0;
  let lastFailure = null;
  const reasoningAllowed = reasoningEnabledFor(resolved, reasoningRole);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      const feedback = [jsonFeedback, brevityFeedback].filter(Boolean).join("\n\n");
      const payload = await requestOnce(tokenLimit, feedback, { forceNoThinking, thinkingBudget });
      addUsage(payload?.usage);
      const content = payload.choices?.[0]?.message?.content;
      const reasoningText = String(payload.choices?.[0]?.message?.reasoning_content || "");
      const finishReason = payload.choices?.[0]?.finish_reason;
      if (!content) {
        const serverError = payload?.error?.message || "";
        if (serverError) {
          throw new Error(`LLM 服务返回错误：${serverError}`);
        }
        // —— 已知服务端 bug 兜底（vllm-mlx#537 / maclocal-api#34）——
        // 关掉思考后，服务端的 reasoning parser 可能把**所有**输出都判成思考（模板不注入
        // think 块时它落进 implicit 默认分支），于是正文全进了 reasoning_content、content 为空。
        // 我们明明要求"不要思考"，那思考字段里出现的 JSON 就只能是答案 → 直接取回，不重试。
        if (!reasoningAllowed && !forceNoThinking && reasoningText.trim()) {
          const early = tryExtractJson(reasoningText);
          if (early) {
            await writeRawLog({
              system,
              user,
              content: reasoningText,
              error: "服务端把正文归到了 reasoning_content（已知 parser bug），已从该字段取回 JSON",
            }).catch(() => {});
            return early;
          }
        }
        // 输出被截断：实测最常见的原因是**预算全用在思考上**——思考被截停、正文一个字都没开始。
        // 判定放宽到"有思考但没正文"：有些服务端截断时根本不给 finish_reason，只靠 length 会漏判。
        // 注意：tokenLimit 初始就等于硬上限，所以历史上那个"翻倍"分支永远不会触发。
        const truncated = finishReason === "length" || reasoningText.trim().length > 0;
        if (truncated && officialDeepSeek) {
          // 官方 DeepSeek 实测（真实 key）：思考与正文**共用** max_tokens 额度——
          // max_tokens=200 时 reasoning_tokens=200、正文为空。所以思考过长同样会把正文挤掉。
          // 但用户明确要思考质量，所以这里**不动思考开关**：普通重试 + 一句温和引导，
          // 最后一枪再从思考字段兜底捞 JSON。
          lastFailure = new Error(
            `模型只输出了思考、没有开始正文（已生成 ${reasoningText.length} 字思考）。建议调大「最大输出 Token」后重试。`,
          );
          await writeRawLog({ system, user, content: reasoningText, error: lastFailure.message }).catch(() => {});
          if (attempt < 2) {
            brevityFeedback = "请尽快给出最终 JSON；思考不必面面俱到。";
            continue;
          }
          // 最后一枪兜底：正文可能被服务端归到了思考字段，直接取回，避免整轮白跑
          const salvaged = tryExtractJson(reasoningText);
          if (salvaged) {
            await writeRawLog({
              system,
              user,
              content: reasoningText,
              error: "服务端把正文归到了 reasoning_content，已从该字段取回 JSON",
            }).catch(() => {});
            return salvaged;
          }
          throw lastFailure;
        }
        if (truncated) {
          // 自建服务端（vLLM/OMLX 等）：思考与正文共用同一份输出预算，思考太长会把正文挤掉。
          // 抢救策略（不再"整轮重发让它重新想一遍"）：
          //   ① 收紧思考预算（Anthropic 格式的 budget_tokens，实测有效）→ 逼它尽快给正文；
          //   ② 仍不行就彻底关掉思考；
          //   ③ 最后一枪从思考字段里捞 JSON 兜底。
          truncationCount += 1;
          if (tokenLimit < hardTokenCap) tokenLimit = Math.min(tokenLimit * 2, hardTokenCap);
          if (truncationCount >= 2) forceNoThinking = true;
          else
            thinkingBudget = Math.max(
              256,
              Math.round((Number(resolved.llm.thinkingBudgetTokens) || DEFAULT_THINKING_BUDGET) / 2),
            );
          brevityFeedback =
            truncationCount >= 2
              ? "上一次输出全部用在思考上导致被截断。这一次不要展开思考，直接输出最终 JSON。"
              : "上一次输出在思考阶段就被截断了（思考太长，正文没来得及写）。请把思考压到 100 字以内，尽快输出最终 JSON。";
          jsonFeedback = "";
          lastFailure = new Error(
            `模型只输出了思考、没有开始正文（思考被截停${reasoningText ? `，已生成 ${reasoningText.length} 字思考` : ""}）${truncationCount >= 2 ? "，且已尝试关闭思考仍失败" : ""}。` +
              "建议：调小「思考长度」或关闭「主模型推理」，或调大「最大输出 Token」后重试。",
          );
          // 留原始证据（data/logs/llm_raw.log）：便于确认"到底是在思考阶段被截断"还是别的原因
          await writeRawLog({
            system,
            user: `${user}\n\n【本轮引导】${brevityFeedback}`,
            content: reasoningText,
            error: lastFailure.message,
          }).catch(() => {});
          if (attempt < 2) continue;
          // 最后一枪仍"只有思考没正文"：有些服务端在思考被关掉后，reasoning parser 会把
          // **所有**增量都判成思考（模板不注入 think 块时 parser 落进 implicit 默认分支，
          // 见 vllm-mlx#537 / maclocal-api#34）——此时正文其实已经在 reasoning_content 里。
          // 兜底：从思考字段里捞一次 JSON 再放弃，避免整轮白跑。
          const salvaged = tryExtractJson(reasoningText);
          if (salvaged) {
            await writeRawLog({
              system,
              user,
              content: reasoningText,
              error: "服务端把正文归到了 reasoning_content（思考字段），已从该字段取回 JSON",
            }).catch(() => {});
            return salvaged;
          }
          throw lastFailure;
        }
        throw new Error(
          "LLM 返回内容为空：模型可能仍在思考，或“最大输出 Token”设置太小，请调大后重试",
        );
      }
      try {
        return extractJson(content);
      } catch (jsonError) {
        lastError = jsonError;
        lastFailure = jsonError;
        await writeRawLog({ system, user, content, error: jsonError.message });
        // 不能写死"一个 JSON 对象"：场记定界这类 Agent 要求的是**顶层数组**，
        // 上一版反馈会让模型把数组改成一个对象，越修越错（返回单对象 → 定界判为无产出）。
        jsonFeedback = `上一次输出不是合法 JSON（${jsonError.message}）。请严格按上文要求只输出一个合法 JSON（要求数组就输出数组，要求对象就输出对象），不要输出 Markdown、解释或代码块，所有键名都必须加双引号，并确保括号完整闭合、不截断。`;
        brevityFeedback = "";
        if (tokenLimit < hardTokenCap) {
          tokenLimit = Math.min(tokenLimit * 2, hardTokenCap);
        }
        // 输出是在**写 JSON 途中**被截断的（finish_reason=length）：这种失败靠"原样重发＋一句格式
        // 提醒"是确定性无效的——同一条思考预算会把它截在同一处（额度已被思考吃掉），于是整段重试
        // 全部白烧。实测 2026-09-15：验收员 11.5k–16k 字的输出连续 3 次截断，每次调用约 12 分钟，
        // 叠加验收层自身的重试＝一个阶段近 60 分钟没有任何事件，看起来就是"卡死"。
        // 真正能改变条件的是"收紧思考预算 → 仍不行就关掉思考"，把额度让给正文，
        // 与下面"只有思考、没有正文"的抢救共用同一条升级路径。
        if (finishReason === "length") {
          truncationCount += 1;
          if (truncationCount >= 2) {
            forceNoThinking = true;
          } else {
            thinkingBudget = Math.max(
              256,
              Math.round((Number(resolved.llm.thinkingBudgetTokens) || DEFAULT_THINKING_BUDGET) / 2),
            );
          }
          brevityFeedback =
            truncationCount >= 2
              ? "上一次输出写到一半就被截断了。这一次不要展开思考，直接输出完整 JSON。"
              : "上一次输出写 JSON 写到一半就被截断了（思考占掉了输出额度）。请把思考压到 100 字以内，尽快输出完整 JSON。";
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
    lastFailure?.message?.startsWith("模型只输出了思考")
      ? lastFailure.message
      : `模型返回的 JSON 不完整或格式错误（${lastError?.message || "未知错误"}）。建议调大“最大输出 Token”后重试。`,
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

export async function chatJsonLogic({ system, user, settings, maxTokens, images, signal, history = [], jsonSchema = null }) {
  const base = settings || (await loadSettings());
  const logicModel = String(base.llm?.logicModel || "").trim();
  const backupModel = String(base.llm?.logicBackupModel || "").trim();
  if (!logicModel) {
    return chatJson({ system, user, settings: base, maxTokens, images, signal, history, jsonSchema });
  }
  const call = (model, reasoningRole) =>
    chatJson({
      system,
      user,
      history,
      jsonSchema,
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
