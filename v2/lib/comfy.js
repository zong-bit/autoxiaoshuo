// ComfyUI HTTP 客户端 —— **v2 新写的调用层**（T4）。
// 只做传输与排队：提交、轮询、取消、并发闸门、超时、重试、上传/下载、产物收集。
// **不 import 旧仓库 server/lib/comfy.js**（那正是要重写的东西）；
// 计算图模板沿用旧仓库 server/templates/*.json（作为数据复制到 v2/templates/，见 ARCHITECTURE.md 第 5 节）。
//
// 铁律：失败如实回报（含地址与底层原因），绝不把"看起来成功"当成功、绝不造占位产物。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
// 本机 GPU 互斥（用户 2026-11-11）：本机 ComfyUI 与本机 Blender 白模渲染共用一块 GPU，必须串行。
import { acquireLocalGpu, isLocalUrl, freeKimodoForGpu, freeStrataForGpu, reserveLocalGpu, heartbeatLocalGpu, releaseLocalGpuReservation, readGpuPowerWatts, blenderSameHost } from "./localGpu.js";
import { markResourceWait, clearResourceWait } from "./prepRuntime.js";

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const MEDIA_EXT = [".mp4", ".webm", ".mov", ".mkv"];
const IMAGE_EXT = [".png", ".jpg", ".jpeg", ".webp"];

// —— 显卡功率卡死看门狗（用户 2026-12-01 口径）——
// 「满功率约 150W 就是在算；50W 左右就是他妈卡死了，永远出不来，可以直接杀了」。
// 只用功率、不看 GPU 利用率（卡死时利用率照样 100%，那是假象）。
// 起步 3 分钟内不判（模型加载/首步功率会波动）；之后每 20 秒采一次，连续 5 次 ≤65W（约 100 秒）＝卡死。
const GPU_POWER_GRACE_MS = 3 * 60 * 1000;
const GPU_POWER_SAMPLE_MS = 20 * 1000;
const GPU_STALL_WATTS = 65;
const GPU_STALL_STREAK = 5;

function execFileOut(cmd, args, timeout = 15000) {
  return new Promise((resolve) => {
    execFile(cmd, args, { windowsHide: true, timeout }, (error, stdout) => resolve(error ? null : String(stdout || "")));
  });
}

// 真卡死时 /interrupt 对僵死的 ComfyUI **无效**（2026-12-01 实测：队列仍 running、GPU 利用率 100%，功率只剩约 50W）。
// 只有杀掉本机 ComfyUI 进程才解除。做法：按"监听该端口的 PID"定位，且命令行必须含 ComfyUI 才杀（防杀错进程）。
export async function killHungLocalComfy(baseUrl) {
  if (!isLocalUrl(baseUrl)) return { killed: false, reason: "非本机节点，不能杀" };
  let port = 8188;
  try { port = Number(new URL(baseUrl).port || 8188); } catch { /* 用默认 8188 */ }
  const pidOut = await execFileOut("powershell", ["-NoProfile", "-Command",
    `(Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | Select-Object -First 1 -ExpandProperty OwningProcess)`]);
  const pid = Number(String(pidOut || "").trim());
  if (!Number.isInteger(pid) || pid <= 0) return { killed: false, reason: `没找到监听 ${port} 端口的进程` };
  const cmdOut = await execFileOut("powershell", ["-NoProfile", "-Command",
    `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}").CommandLine`]);
  if (!/comfyui/i.test(String(cmdOut || ""))) return { killed: false, reason: `PID ${pid} 命令行不含 ComfyUI，未杀` };
  await new Promise((resolve) => {
    execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 15000 }, () => resolve());
  });
  return { killed: true, pid };
}

// —— 上传前按需缩小（2026-11-08）——
// 为什么：渲染机器单次请求体上限约 1,048,576 字节；参考图原图 370 万–440 万字节时，
// 出片送料整单被拒（HTTP 413）。这里只在**文件超预算**时生成缩小副本上传，
// **磁盘上的参考图原件不动**；Python 不可用时如实退回原图（不静默改内容）。
const HERE_DIR = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const SHRINK_SCRIPT = path.join(HERE_DIR, "..", "tools", "shrink_image.py");
const SHRINK_TMP_DIR = path.join(HERE_DIR, "..", "tmp", "shrink");
const SHRINK_MAX_BYTES = 900000;
const SHRINK_MAX_SIDE = 1600;

function runShrinkScript(args) {
  return new Promise((resolve) => {
    let stdout = "";
    let child;
    try {
      child = spawn("python", args, { cwd: path.dirname(SHRINK_SCRIPT), windowsHide: true });
    } catch {
      resolve(null);
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* 已结束 */ } resolve(null); }, 60000);
    child.stdout.on("data", (d) => { stdout += d; });
    child.on("error", () => { clearTimeout(timer); resolve(null); });
    child.on("close", (code) => {
      clearTimeout(timer);
      if (code !== 0) { resolve(null); return; }
      const line = String(stdout).trim().split("\n").filter(Boolean).pop();
      try {
        const j = JSON.parse(line);
        resolve(j?.file ? { filePath: j.file, filename: path.basename(j.file) } : null);
      } catch { resolve(null); }
    });
  });
}

async function shrinkImageForUpload(filePath, filename) {
  const ext = path.extname(filePath).toLowerCase();
  if (!IMAGE_EXT.includes(ext)) return { filePath, filename };
  let size;
  try {
    size = (await fs.stat(filePath)).size;
  } catch {
    return { filePath, filename };
  }
  if (size <= SHRINK_MAX_BYTES) return { filePath, filename };
  const out = await runShrinkScript([
    SHRINK_SCRIPT, "--input", filePath, "--outdir", SHRINK_TMP_DIR,
    "--max-bytes", String(SHRINK_MAX_BYTES), "--max-side", String(SHRINK_MAX_SIDE),
  ]);
  if (!out) return { filePath, filename };
  return out;
}

function mimeFor(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  return "application/octet-stream";
}

// 连接失败的**可读诊断**：把底层 cause（ECONNREFUSED / 超时 / DNS）翻成用户能看懂的原因。
export function describeFailure(baseUrl, error) {
  const cause = error?.cause || {};
  const code = String(cause.code || cause.errno || error?.code || "").trim();
  const detail = String(cause.message || error?.message || error || "").replace(/\s+/g, " ").trim();
  let reason;
  if (/ECONNREFUSED/i.test(code) || /ECONNREFUSED/i.test(detail)) reason = "连接被拒绝（ECONNREFUSED：端口没有服务，ComfyUI 未启动或端口填错）";
  else if (/UND_ERR_CONNECT_TIMEOUT|ETIMEDOUT|TimeoutError|ABORT_ERR/i.test(code) || /timeout/i.test(detail)) reason = "连接超时（主机不可达 / 防火墙黑洞 / ComfyUI 未启动）";
  else if (/ENOTFOUND|EAI_AGAIN/i.test(code)) reason = "地址无法解析（域名或 DNS 不对）";
  else if (/ECONNRESET/i.test(code)) reason = "连接被重置（对端中途断开）";
  else reason = detail || "未知网络错误";
  return `连不上 ${baseUrl}：${reason}${code ? `［${code}］` : ""}`;
}

// —— 全进程唯一 ComfyUI 并发闸门（按 baseUrl 分道）——
// GPU 一次只跑一个任务，默认通道容量 1；未拿到名额的调用排队等待（真实并发闸门，不是"看起来并发"）。
const LANES = new Map();
function laneFor(baseUrl) {
  let lane = LANES.get(baseUrl);
  if (!lane) {
    lane = { active: 0, waiters: [] };
    LANES.set(baseUrl, lane);
  }
  return lane;
}
function acquireLane(baseUrl, limit) {
  const lane = laneFor(baseUrl);
  const cap = Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1;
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
function releaseLane(baseUrl) {
  const lane = laneFor(baseUrl);
  lane.active = Math.max(0, lane.active - 1);
  for (const waiter of lane.waiters.splice(0)) waiter.attempt();
}

// —— 「同轮占位」（唯一一份实现）——
// 为什么需要：同一轮里并发的多个 call_media **各自**探活选点，几乎同时看到"某台空闲"，
// 于是**都选中同一台**，然后在 runExclusive 里自己排自己，另一台空着（2026-10-07 实测：
// 段1 草稿档与段2 开场锚同轮发出、都落到「备用」，开场锚排在 7 分钟的草稿后面）。
// 做法：选点成功后**先占位**，把"已派出、还没上机器"的名额算进选点的队列长度（见 nodes.js 的 selectNode）；
// 跑完（成功/失败都）释放。纯进程内计数，不落盘、不影响单机行为。
const RESERVED = new Map();
export function reserveNode(baseUrl) {
  const key = String(baseUrl || "");
  RESERVED.set(key, (RESERVED.get(key) || 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (RESERVED.get(key) || 1) - 1;
    if (next > 0) RESERVED.set(key, next);
    else RESERVED.delete(key);
  };
}

// 该节点当前有几笔"已派出、还没上机器"的调用（选点用；0＝没有）。
export function reservedCount(baseUrl) {
  return RESERVED.get(String(baseUrl || "")) || 0;
}

function collectOutputFiles(outputs) {
  const files = [];
  for (const [nodeId, value] of Object.entries(outputs || {})) {
    const entries = [];
    if (Array.isArray(value)) entries.push(...value);
    if (value && typeof value === "object") {
      for (const key of ["images", "gifs", "videos", "audio", "files"]) {
        if (Array.isArray(value[key])) entries.push(...value[key]);
      }
    }
    for (const entry of entries) if (entry?.filename) files.push({ nodeId, ...entry });
  }
  return files;
}

export class ComfyClient {
  constructor(baseUrl, { timeoutMs = 30000, limit = 1 } = {}) {
    this.baseUrl = String(baseUrl || "http://127.0.0.1:8188").replace(/\/+$/, "");
    this.timeoutMs = Math.max(1000, Number(timeoutMs) || 30000);
    this.limit = limit;
    this.clientId = crypto.randomUUID();
    // 本次 runExclusive 的"提交成功即释放 lane"钩子（见 runExclusive / submit）。
    this._laneReleases = new Set();
  }

  // 单次 HTTP 请求（显式超时 + 可选 signal）；失败抛带地址与原因的错误。
  async request(url, { method = "GET", body = null, headers = {}, timeoutMs = this.timeoutMs, signal = null, expectJson = true } = {}) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error(`请求超时（${Math.round(timeoutMs / 1000)} 秒）`)), timeoutMs);
    const onAbort = () => abort.abort(new Error("已中断"));
    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      const response = await fetch(url, { method, body, headers, signal: abort.signal });
      const text = await response.text();
      if (!response.ok) throw new Error(`ComfyUI 请求失败（HTTP ${response.status}）：${text.slice(0, 400)}`);
      return expectJson ? JSON.parse(text) : text;
    } catch (error) {
      if (/请求超时|已中断/.test(String(error?.message || ""))) throw error;
      throw new Error(describeFailure(this.baseUrl, error));
    } finally {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
    }
  }

  // 网络抖动重试（仅对可重复的传输；生成等待的超时**不在此重试**，那是真失败）。
  async withRetry(fn, { attempts = 2, delayMs = 800 } = {}) {
    let lastError;
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      try {
        return await fn();
      } catch (error) {
        lastError = error;
        if (attempt < attempts - 1) await sleep(delayMs * (attempt + 1));
      }
    }
    throw lastError;
  }

  async status() {
    try {
      const stats = await this.request(`${this.baseUrl}/system_stats`, { timeoutMs: 8000 });
      return { ok: true, stats };
    } catch (error) {
      return { ok: false, error: String(error?.message || error) };
    }
  }

  async queue() {
    return this.request(`${this.baseUrl}/queue`);
  }

  // 提交一张计算图；返回 promptId。节点错误**立即抛出**（不静默）。
  async submit(workflow) {
    const payload = await this.withRetry(() => this.request(`${this.baseUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: this.clientId }),
    }));
    const errors = payload.node_errors || {};
    if (Object.keys(errors).length) {
      const detail = Object.entries(errors).map(([nodeId, error]) => `${nodeId}: ${JSON.stringify(error)}`).join("；");
      throw new Error(`ComfyUI 节点错误：${detail}`);
    }
    if (!payload.prompt_id) throw new Error("ComfyUI 没有返回 prompt_id");
    // **提交成功即释放 lane**（用户 2026-11-16）：任务已经进了节点的 /queue，之后就由节点自己排；
    //   再占着本进程的并发名额只会让同机第 2 个任务排到上一段渲完（实测 104 次出片里 96 次排队时间为 0）。
    const releases = [...this._laneReleases];
    this._laneReleases.clear();
    for (const release of releases) release();
    return payload.prompt_id;
  }

  // 取消：优先从队列删除；正在执行则中断。
  async cancel(promptId) {
    try {
      const queue = await this.queue();
      const inList = (list) => (Array.isArray(list) ? list : []).some((item) => String(item?.[1] ?? item?.prompt_id) === String(promptId));
      if (inList(queue.queue_pending)) {
        await this.request(`${this.baseUrl}/queue`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: [promptId] }), expectJson: false });
        return "已从队列移除";
      }
      if (inList(queue.queue_running)) {
        await this.request(`${this.baseUrl}/interrupt`, { method: "POST", expectJson: false });
        return "已中断正在执行的任务";
      }
      return "任务已不在队列中";
    } catch (error) {
      return `取消失败：${String(error?.message || error)}`;
    }
  }

  // 严格取消：提交后立刻取消可能撞上"还没入队"，这里轮询直到在队列里看到它再删/中断（避免留下真在跑的渲染）。
  async cancelStrict(promptId, { attempts = 12, delayMs = 500 } = {}) {
    for (let i = 0; i < attempts; i += 1) {
      let queue = null;
      try {
        queue = await this.queue();
      } catch {
        await sleep(delayMs);
        continue;
      }
      const inList = (list) => (Array.isArray(list) ? list : []).some((item) => String(item?.[1] ?? item?.prompt_id) === String(promptId));
      try {
        if (inList(queue.queue_pending)) {
          await this.request(`${this.baseUrl}/queue`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ delete: [promptId] }), expectJson: false });
          return "已从队列移除";
        }
        if (inList(queue.queue_running)) {
          await this.request(`${this.baseUrl}/interrupt`, { method: "POST", expectJson: false });
          return "已中断正在执行的任务";
        }
      } catch (error) {
        return `取消失败：${String(error?.message || error)}`;
      }
      await sleep(delayMs);
    }
    return `提交后 ${Math.round((attempts * delayMs) / 1000)} 秒内未在队列中找到（可能已完成或已被处理）`;
  }

  async uploadImage(buffer, filename, type = "input") {
    const form = new FormData();
    form.append("image", new Blob([buffer], { type: mimeFor(filename) }), filename);
    const payload = await this.withRetry(() => this.request(
      `${this.baseUrl}/upload/image?overwrite=true&type=${encodeURIComponent(type)}`,
      { method: "POST", body: form },
    ));
    if (!payload?.name) throw new Error("ComfyUI 上传图片未返回文件名");
    return { filename: payload.name, subfolder: payload.subfolder || "", type: payload.type || type };
  }

  async uploadImageFile(filePath, filename, type = "input") {
    const eff = await shrinkImageForUpload(filePath, filename);
    const buffer = await fs.readFile(eff.filePath);
    return this.uploadImage(buffer, eff.filename || filename, type);
  }

  // 轮询交付：**排队与生成分开计时 + 每轮探活**（唯一实现）。
  // 提交后先确认进队，区分两种状态、各自独立计时：
  //   · 在 /queue 的 pending 里（还没轮到）        → **排队中**，用 queueTimeoutMs 兜底；
  //   · 在 /queue 的 running 里（就是本任务在跑）  → **生成中**，用 timeoutMs（该档）兜底。
  //   状态切换时回调 onPhase（供调用方**如实落日志**：例「排队结束、开始生成（排队 6 分钟）」）。
  // 探活（关键）：每轮核对自己的 promptId 是否仍在 /queue（running 或 pending）或已出现在 /history：
  //   · 从队列里消失且 /history 里没有 → **立刻如实失败**（可能被挤掉/节点重启），不再傻等；
  //   · 在 /history 里且状态是 error → 把节点给的原话如实抛出。
  // 返回 { entry, timing }：entry=/history 条目；timing={ totalMs, queueMs, generationMs, phase, ... }。
  // 抛出的错误带 .code（queue-lost / queue-timeout / generation-timeout / gpu-stall / execution-error / cancelled）
  // 与 .timing，供调用方归类"外部故障"并如实记录。
  // 注意：**不在这里编造"预计剩余时间"**——只报已等待/已生成的真实墙钟。
  async waitForHistory(promptId, { signal = null, timeoutMs = null, queueTimeoutMs = null, stallMs = 30 * 60 * 1000, onPhase = null, pollMs = 1500, appearGraceMs = 90000 } = {}) {
    const startedAt = Date.now();
    let queueStartedAt = null;      // 首次观测到"排队中"的时刻
    let generationStartedAt = null; // 首次观测到"生成中"的时刻
    let phase = "unknown";          // unknown | pending | running
    let sawProgress = false;        // 是否收到过采样进度上报（功率读不到时的兜底判据）
    let lastProgressAt = 0;
    let lowPowerStreak = 0;         // 连续低功率采样次数（功率看门狗）
    let nextPowerSampleAt = 0;      // 下次采功率的时刻
    let powerReadable = false;      // 最近一次功率能不能读到（读不到退回进度兜底）
    const timing = () => {
      const now = Date.now();
      return {
        totalMs: now - startedAt,
        queueMs: queueStartedAt ? (generationStartedAt || now) - queueStartedAt : 0,
        generationMs: generationStartedAt ? now - generationStartedAt : 0,
        phase,
        enteredQueue: queueStartedAt !== null,
        startedGenerating: generationStartedAt !== null,
      };
    };
    const fail = (code, message) => {
      const error = new Error(message);
      error.code = code;
      error.timing = timing();
      return error;
    };
    const emitPhase = (next, extra = {}) => {
      phase = next;
      if (typeof onPhase === "function") {
        try { onPhase({ phase: next, at: Date.now(), ...extra }); } catch { /* 回调失败不影响等待 */ }
      }
    };
    const inList = (list) => (Array.isArray(list) ? list : []).some((item) => String(item?.[1] ?? item?.prompt_id) === String(promptId));

    for (;;) {
      if (signal?.aborted) {
        await this.cancel(promptId);
        throw fail("cancelled", "生成已取消");
      }
      let queue = null;
      let history = null;
      let queueOk = true;
      try { queue = await this.queue(); } catch { queueOk = false; }
      try { history = await this.request(`${this.baseUrl}/history/${promptId}`); } catch { /* 单次查询抖动不判死 */ }

      const entry = history?.[promptId];
      const inRunning = queue ? inList(queue.queue_running) : false;
      const inPending = queue ? inList(queue.queue_pending) : false;

      if (entry) {
        // ① 已在 /history：完成 / 报错（节点原话）
        const status = entry.status || {};
        const messages = Array.isArray(status.messages) ? status.messages : [];
        const last = messages[messages.length - 1];
        if (Array.isArray(last) && last[0] === "progress" && Number.isFinite(Number(last[1]))) {
          sawProgress = true;
          lastProgressAt = Date.now();
        }
        const execError = messages.find((item) => Array.isArray(item) && item[0] === "execution_error");
        if (status.status === "error" || status.status_str === "error" || execError) {
          const node = execError?.[1]?.node_type ? `节点 ${execError[1].node_type}：` : "";
          const msg = execError?.[1]?.exception_message || JSON.stringify(execError || status).slice(0, 800);
          throw fail("execution-error", `ComfyUI 执行失败：${node}${String(msg).slice(0, 800)}`);
        }
        if (status.completed || status.status === "success") return { entry, timing: timing() };
        // 有条目但未完成 → 视为生成中
        if (phase !== "running") {
          const fromQueue = phase === "pending";
          generationStartedAt = generationStartedAt || Date.now();
          emitPhase("running", { queueMs: queueStartedAt ? generationStartedAt - queueStartedAt : 0, fromQueue });
        }
      } else if (inRunning) {
        // ② 在 running 里：生成中
        if (phase !== "running") {
          const fromQueue = phase === "pending";
          generationStartedAt = Date.now();
          emitPhase("running", { queueMs: queueStartedAt ? generationStartedAt - queueStartedAt : 0, fromQueue });
        }
      } else if (inPending) {
        // ③ 在 pending 里：排队中
        if (phase !== "pending" && phase !== "running") {
          queueStartedAt = Date.now();
          emitPhase("pending", {});
        }
      } else if (queueOk) {
        // ④ 既不在队列也不在 /history：**探活判定**
        if (phase === "unknown") {
          // 提交后短暂尚未刷新 → 给一个"进场宽限"，超了仍不见才算丢
          if (Date.now() - startedAt > appearGraceMs) {
            throw fail("queue-lost", `提交后 ${Math.round(appearGraceMs / 1000)} 秒内既不在节点队列、也没有 /history 记录（promptId ${promptId}）——可能没进队或节点已重启`);
          }
        } else {
          // 曾在队列里，现在消失且无产出 → **立刻如实失败，不再等**
          throw fail("queue-lost", "任务已从节点队列消失且无产出（可能被挤掉/节点重启）：当前 /queue 的 running/pending 里都没有它，/history 也没有记录");
        }
      }
      // queueError 非空＝本轮无法确认队列状态，故上面的"消失"判定不会触发；靠下面的零进度/硬顶兜底。

      const now = Date.now();
      // ⑤ 排队超时（**独立**于生成超时）
      if (phase === "pending" && queueStartedAt && Number.isFinite(queueTimeoutMs) && now - queueStartedAt > queueTimeoutMs) {
        await this.cancel(promptId);
        throw fail("queue-timeout", `排队等待超时（已排队 ${Math.round((now - queueStartedAt) / 60000)} 分钟仍未开始生成，超过 ${Math.round(queueTimeoutMs / 60000)} 分钟），已尝试取消`);
      }
      // ⑥ 生成超时（该档）
      if (phase === "running" && generationStartedAt && Number.isFinite(timeoutMs) && now - generationStartedAt > timeoutMs) {
        await this.cancel(promptId);
        throw fail("generation-timeout", `生成超时（已生成 ${Math.round((now - generationStartedAt) / 60000)} 分钟，超过 ${Math.round(timeoutMs / 60000)} 分钟），已尝试取消`);
      }
      // ⑦ 显卡功率看门狗（用户 2026-12-01 口径：**只看功率**，不看 GPU 利用率——卡死时利用率照样 100%）。
      //   满功率约 150W ＝ 在算；≤65W 持续约 80 秒 ＝ 卡死、永远出不来 → 直接取消。
      if (phase === "running" && generationStartedAt && isLocalUrl(this.baseUrl)
        && now - generationStartedAt > GPU_POWER_GRACE_MS && now >= nextPowerSampleAt) {
        nextPowerSampleAt = now + GPU_POWER_SAMPLE_MS;
        const watts = await readGpuPowerWatts({ cacheMs: 0 });
        powerReadable = watts !== null;
        if (watts === null) {
          lowPowerStreak = 0;
        } else if (watts <= GPU_STALL_WATTS) {
          lowPowerStreak += 1;
          if (lowPowerStreak >= GPU_STALL_STREAK) {
            await this.cancel(promptId);
            // /interrupt 对僵死的 ComfyUI 无效：给 5 秒看它是否真退出；还在队列里就直接杀本机进程，
            // 否则它会永远占着队列、后面每一段都跟着卡（用户 2026-12-01：「这种情况就可以直接杀了」）。
            await sleep(5000);
            let stillRunning = false;
            try {
              const q = await this.queue();
              stillRunning = inList(q.queue_running) || inList(q.queue_pending);
            } catch { /* 查不到就保守不杀（避免误杀） */ }
            const kill = stillRunning ? await killHungLocalComfy(this.baseUrl) : { killed: false, reason: "interrupt 后已退出队列" };
            throw fail("gpu-stall", `显卡功率连续 ${lowPowerStreak} 次只有 ${Math.round(watts)}W（满功率约 150W；≤${GPU_STALL_WATTS}W 视为卡死）`
              + (kill.killed
                ? `，/interrupt 无效，已杀掉卡死的 ComfyUI 进程（PID ${kill.pid}）——**ComfyUI 需要重新启动**`
                : `，已尝试取消（${kill.reason}）`));
          }
        } else {
          lowPowerStreak = 0;
        }
      }
      // ⑦' 兜底：本机功率读不到（nvidia-smi 不可用）或非本机节点时，退回"长时间零进度"判据。
      if (phase === "running" && generationStartedAt && !powerReadable && Number.isFinite(stallMs) && stallMs > 0) {
        const idleLimit = sawProgress ? stallMs : Math.max(15 * 60 * 1000, stallMs);
        const lastAt = sawProgress && lastProgressAt ? lastProgressAt : generationStartedAt;
        if (now - lastAt > idleLimit) {
          await this.cancel(promptId);
          throw fail("no-progress", `生成长时间零进度（已 ${Math.round((now - lastAt) / 60000)} 分钟没有任何进度上报，上限 ${Math.round(idleLimit / 60000)} 分钟），已尝试取消`);
        }
      }
      await sleep(pollMs);
    }
  }

  async isActive(promptId) {
    try {
      const queue = await this.queue();
      const inList = (list) => (Array.isArray(list) ? list : []).some((item) => String(item?.[1] ?? item?.prompt_id) === String(promptId));
      return inList(queue.queue_running) || inList(queue.queue_pending);
    } catch {
      return true; // 查询失败时保守视为存活，交给硬顶超时兜底
    }
  }

  viewUrl(file) {
    const params = new URLSearchParams({ filename: file.filename, type: file.type || "output" });
    if (file.subfolder) params.set("subfolder", file.subfolder);
    return `${this.baseUrl}/view?${params.toString()}`;
  }

  // 下载产物到 destination；写盘失败如实抛错（不吞）。
  async download(file, destination) {
    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(new Error("下载超时")), Math.max(this.timeoutMs, 120000));
    try {
      const response = await fetch(this.viewUrl(file), { signal: abort.signal });
      if (!response.ok) throw new Error(`下载输出失败（HTTP ${response.status}）`);
      const buffer = Buffer.from(await response.arrayBuffer());
      if (!buffer.length) throw new Error("下载到的产物是 0 字节");
      await fs.mkdir(path.dirname(destination), { recursive: true });
      await fs.writeFile(destination, buffer);
      return destination;
    } catch (error) {
      throw new Error(describeFailure(this.baseUrl, error));
    } finally {
      clearTimeout(timer);
    }
  }

  findImages(outputs) {
    return collectOutputFiles(outputs).filter((file) => IMAGE_EXT.includes(path.extname(file.filename).toLowerCase()));
  }

  findVideo(outputs) {
    return collectOutputFiles(outputs).find((file) => MEDIA_EXT.includes(path.extname(file.filename).toLowerCase())) || null;
  }

  // 在并发闸门内跑一整次生成（提交→等待→下载由 fn 负责）；保证 GPU 不并发抢占。
  // **lane 只保护"上传 + 提交"这一段**（用户 2026-11-16）：拿到 prompt_id 就立刻释放（见 submit），
  //   不再一直持有到等待/下载结束——否则同一台节点的第 2 个任务要等上一段渲完十几分钟才进队，
  //   节点 /queue 里永远看不到"排队"。真实容量由 nodes.js 的 spareQueueSlots 判断
  //   （节点 /queue 实测计数 + 本进程在途占位），maxConcurrency 只作**上限**。
  // **本机节点再串一道"本机 GPU 闸门"**（用户 2026-11-11）：本机 ComfyUI 与本机 Blender 共用一块 GPU，
  //   两边同时跑会互相拖垮甚至崩；Blender 占着就等它渲完（远端节点不受影响）。
  //   这道闸门**仍持有到整次生成结束**（中途放开会让 Blender 和出片同时抢卡）。
  //   `jobId`：这次出片属于哪个任务——只关**那个任务**的第一阶段闸门（见 localGpu.occupy）。
  async runExclusive(fn, { jobId = "" } = {}) {
    const localComfy = isLocalUrl(this.baseUrl);
    if (localComfy) markResourceWait("comfy");   // 准备任务等本机出片时不占 LLM 槽位（2026-11-20 资源分层）
    await acquireLane(this.baseUrl, this.limit);
    let laneReleased = false;
    const releaseLaneOnce = () => {
      if (laneReleased) return;
      laneReleased = true;
      releaseLane(this.baseUrl);
    };
    this._laneReleases.add(releaseLaneOnce);
    const reserveId = localComfy ? reserveLocalGpu("comfy", { note: `job:${jobId || "-"}` }) : "";
    const reserveBeat = localComfy ? setInterval(() => heartbeatLocalGpu(reserveId), 20000) : null;
    // 只有「ComfyUI 与 Blender 同一台主机」时才走 GPU 互斥闸门；不同机各跑各的。
    const releaseGpu = localComfy && blenderSameHost() ? await acquireLocalGpu("comfy", { jobId }) : null;
    try {
      // 本机出片前先把 Strata / Kimodo 请走（一个吃 44 GB 内存，一个吃 11 GB 显存，用户 2026-11-12）。
      if (releaseGpu) {
        await freeStrataForGpu();
        await freeKimodoForGpu();
      }
      return await fn();
    } finally {
      this._laneReleases.delete(releaseLaneOnce);
      releaseGpu?.();
      releaseLaneOnce();
      if (localComfy) clearResourceWait();
      if (reserveBeat) clearInterval(reserveBeat);
      if (reserveId) releaseLocalGpuReservation(reserveId);
    }
  }
}

// 按**算力节点**建一个客户端实例（多台 ComfyUI：每个节点一份地址 + 自己的并发闸门容量）。
// 这是"按节点调用"的唯一入口（节点从设置 compute.nodes 来；选择逻辑见 nodes.js）。
export function clientForNode(node, { timeoutMs = 30000 } = {}) {
  const limit = Number(node?.maxConcurrency);
  return new ComfyClient(node?.baseUrl, {
    timeoutMs,
    limit: Number.isFinite(limit) && limit >= 1 ? Math.floor(limit) : 1,
  });
}
