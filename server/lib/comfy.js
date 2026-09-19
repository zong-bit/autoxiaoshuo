import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { createNeutralPng } from "./png.js";

const MEDIA_EXTENSIONS = [".mp4", ".webm", ".mov", ".mkv", ".gif"];

const availableNodeTypesCache = new Map();
const NODE_TYPE_CACHE_TTL = 5 * 60 * 1000;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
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
      if (value.ui && typeof value.ui === "object") {
        for (const key of ["images", "gifs", "videos", "audio", "files"]) {
          if (Array.isArray(value.ui[key])) entries.push(...value.ui[key]);
        }
      }
    }
    for (const entry of entries) {
      if (entry && entry.filename) {
        files.push({ nodeId, ...entry });
      }
    }
  }
  return files;
}

function mimeFor(filename) {
  const ext = path.extname(filename).toLowerCase();
  if (ext === ".mp4") return "video/mp4";
  if (ext === ".webm") return "video/webm";
  if (ext === ".mov") return "video/quicktime";
  if (ext === ".png") return "image/png";
  if (ext === ".jpg" || ext === ".jpeg") return "image/jpeg";
  if (ext === ".webp") return "image/webp";
  if (ext === ".gif") return "image/gif";
  return "application/octet-stream";
}

// 提交前排队守卫的默认预算（30 分钟）：用户口径"15 秒视频大概率要 20 多分钟、不到 25 分钟"，
// 取 30 分钟保守值——正片常常排在前序任务后面，预算短于正常排队就成了"每次都假报队列没排空"。
export const DEFAULT_QUEUE_DRAIN_MS = 30 * 60 * 1000;

export class ComfyClient {
  constructor(baseUrl) {
    this.baseUrl = String(baseUrl || "http://127.0.0.1:8188").replace(/\/+$/, "");
    this.clientId = crypto.randomUUID();
  }

  async requestJson(url, options = {}) {
    const response = await fetch(url, options);
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`ComfyUI 请求失败（${response.status}）：${detail.slice(0, 600)}`);
    }
    return response.json();
  }

  async status() {
    try {
      const stats = await this.requestJson(`${this.baseUrl}/system_stats`);
      return { ok: true, stats };
    } catch (error) {
      return { ok: false, error: error.message };
    }
  }

  async objectInfo(nodeId) {
    return await this.requestJson(
      `${this.baseUrl}/object_info/${encodeURIComponent(nodeId)}`,
    );
  }

  async availableNodeTypes() {
    const cached = availableNodeTypesCache.get(this.baseUrl);
    if (cached && Date.now() - cached.at < NODE_TYPE_CACHE_TTL) return cached.types;
    const info = await this.requestJson(`${this.baseUrl}/object_info`);
    const types = new Set(Object.keys(info || {}));
    availableNodeTypesCache.set(this.baseUrl, { types, at: Date.now() });
    return types;
  }

  async cancelPrompt(promptId) {
    try {
      const queue = await this.requestJson(`${this.baseUrl}/queue`);
      const ids = (list) =>
        (Array.isArray(list) ? list : []).some((item) => String(item?.[0] ?? item?.prompt_id) === String(promptId));
      if (ids(queue.queue_pending)) {
        await this.requestJson(`${this.baseUrl}/queue`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ delete: [promptId] }),
        });
        return "已从队列移除";
      }
      if (ids(queue.queue_running)) {
        await this.requestJson(`${this.baseUrl}/interrupt`, { method: "POST" });
        return "已中断正在执行的任务";
      }
      return "任务已不在队列中";
    } catch (error) {
      return `取消失败：${error.message}`;
    }
  }

  async listLoaderValues(nodeId, inputKey) {
    try {
      const info = await this.objectInfo(nodeId);
      const input = info?.[nodeId]?.input?.required?.[inputKey]?.[0];
      if (Array.isArray(input)) return input.map(String);
    } catch {
      // 节点不存在或接口不可用时按空列表处理。
    }
    return [];
  }

  async checkVideoModels(required = {}) {
    const [unets, vaes, clips, loras] = await Promise.all([
      this.listLoaderValues("UNETLoader", "unet_name"),
      this.listLoaderValues("VAELoader", "vae_name"),
      this.listLoaderValues("CLIPLoader", "clip_name"),
      this.listLoaderValues("LoraLoaderModelOnly", "lora_name"),
    ]);
    const pools = { unet: unets, vae: vaes, clip: clips, lora: loras };
    const missing = [];
    for (const [kind, files] of Object.entries(required)) {
      for (const file of files) {
        if (file && !pools[kind]?.includes(file)) missing.push(`${kind}: ${file}`);
      }
    }
    return { ok: missing.length === 0, missing, pools };
  }

  async verifyInputFile(filename) {
    try {
      const response = await fetch(
        `${this.baseUrl}/view?filename=${encodeURIComponent(filename)}&subfolder=&type=input`,
        { method: "GET" },
      );
      return response.ok;
    } catch {
      return false;
    }
  }

  async verifyOutputFile(filename, subfolder = "") {
    try {
      const params = new URLSearchParams({ filename, subfolder, type: "output" });
      const response = await fetch(`${this.baseUrl}/view?${params}`, {
        headers: { Range: "bytes=0-0" },
      });
      try {
        response.body?.cancel?.();
      } catch {
        // 只需要状态码，正文立刻丢弃。
      }
      return response.ok;
    } catch {
      return false;
    }
  }

  async uploadImage(filePath, filename) {
    const buffer = await fs.readFile(filePath);
    const form = new FormData();
    form.append("image", new Blob([buffer], { type: mimeFor(filename) }), filename);
    const response = await fetch(`${this.baseUrl}/upload/image?overwrite=true&type=input`, {
      method: "POST",
      body: form,
    });
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`图片上传失败（${response.status}）：${detail.slice(0, 400)}`);
    }
    const payload = await response.json();
    return {
      filename: payload.name,
      subfolder: payload.subfolder || "",
      type: payload.type || "input",
    };
  }

  async uploadBlankPng(filename = `blank_${crypto.randomUUID().slice(0, 8)}.png`) {
    const tempPath = path.join(process.cwd(), "data", `.blank_${crypto.randomUUID().slice(0, 8)}.png`);
    await fs.writeFile(tempPath, createNeutralPng());
    try {
      return await this.uploadImage(tempPath, filename);
    } finally {
      await fs.unlink(tempPath).catch(() => {});
    }
  }

  async submit(workflow) {
    const payload = await this.requestJson(`${this.baseUrl}/prompt`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ prompt: workflow, client_id: this.clientId }),
    });
    const errors = payload.node_errors || {};
    if (Object.keys(errors).length) {
      const detail = Object.entries(errors)
        .map(([nodeId, error]) => `${nodeId}: ${JSON.stringify(error)}`)
        .join("；");
      throw new Error(`ComfyUI 节点错误：${detail}`);
    }
    if (!payload.prompt_id) throw new Error("ComfyUI 没有返回 prompt_id");
    try {
      await fs.writeFile(
        path.join(process.cwd(), "data", `submitted_${payload.prompt_id}.json`),
        JSON.stringify(workflow, null, 2),
      );
    } catch {}
    return payload.prompt_id;
  }

  // 该 prompt 是否还在 ComfyUI 排队或执行中（模型加载阶段没有 step 进度，但任务确实在跑，
  // 用队列存活判定避免把"正在加载模型/正在渲染"误杀成超时）。
  async isPromptActive(promptId) {
    try {
      const queue = await this.requestJson(`${this.baseUrl}/queue`);
      const inList = (list) =>
        (Array.isArray(list) ? list : []).some((item) => String(item?.[0] ?? item?.prompt_id) === String(promptId));
      return inList(queue.queue_running) || inList(queue.queue_pending);
    } catch {
      // 队列查询失败时保守当作"仍存活"，交给硬顶超时兜底，绝不因查询抖动误杀正在生成的任务。
      return true;
    }
  }

  // 等待该 prompt 彻底离开队列（取消/中断后 GPU 排空）。返回 true=已空闲，false=超时仍在跑。
  // 重试前必须调用：旧任务没排空就重新提交＝两个渲染挤同一张卡，互相拖到双双超时。
  async waitForIdle(promptId, maxMs = 120000, signal = null) {
    const deadline = Date.now() + maxMs;
    while (Date.now() < deadline) {
      if (signal?.aborted) return false;
      if (!(await this.isPromptActive(promptId))) return true;
      await sleep(3000);
    }
    return !(await this.isPromptActive(promptId));
  }

  // 提交前守卫：等整台机器的队列（running+pending）排空再提交。
  // GPU 锁本应保证串行，但超时取消后旧任务可能仍在收尾；不排空就提交＝双渲染挤一张卡互拖超时。
  // 预算 30 分钟（见 DEFAULT_QUEUE_DRAIN_MS）：旧值 5 分钟比"15 秒视频要 20 多分钟"还短，
  // 前序任务还在跑就必然等满 → 假报"队列未排空"。
  async waitForQueueDrain(maxMs = DEFAULT_QUEUE_DRAIN_MS, signal = null) {
    const deadline = Date.now() + maxMs;
    for (;;) {
      if (signal?.aborted) return false;
      let busy = false;
      try {
        const queue = await this.requestJson(`${this.baseUrl}/queue`);
        busy =
          (Array.isArray(queue.queue_running) && queue.queue_running.length > 0) ||
          (Array.isArray(queue.queue_pending) && queue.queue_pending.length > 0);
      } catch {
        busy = false; // 查询失败不阻塞提交
      }
      if (!busy) return true;
      if (Date.now() >= deadline) return false;
      await sleep(5000);
    }
  }

  // 单次拉取 history 条目（超时后抢救"其实刚好完成"的结果用）。
  async getHistoryEntry(promptId) {
    try {
      const history = await this.requestJson(`${this.baseUrl}/history/${promptId}`);
      return history[promptId] || null;
    } catch {
      return null;
    }
  }

  async waitForHistory(promptId, { signal, onProgress, timeoutMs = 60 * 60 * 1000, stallMs = 15 * 60 * 1000 } = {}) {
    const startedAt = Date.now();
    // 实时进度：/history/<id> 只在任务完成后才有条目，执行期间的 progress 只能从
    // WebSocket 事件流拿（ComfyUI 每个采样步都会推 progress 事件）。
    // 节流 2 秒：每步都回调会让 SSE 全量推送打满前端主线程。
    let ws = null;
    let lastLiveProgressAt = 0;
    // 保活时钟：任何"仍在推进"的证据（step 进度事件 / 任务还在队列里）都刷新它。
    // 只有连续 stallMs 毫无进展才判卡死，避免把慢速但正常的渲染（尤其模型加载首步）误杀。
    let lastActivityAt = Date.now();
    try {
      const wsUrl = `${this.baseUrl.replace(/^http/, "ws")}/ws?clientId=${encodeURIComponent(this.clientId)}`;
      ws = new WebSocket(wsUrl);
      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message.type !== "progress" || message.data?.prompt_id !== promptId) return;
          lastActivityAt = Date.now();
          const now = Date.now();
          if (now - lastLiveProgressAt < 2000) return;
          lastLiveProgressAt = now;
          if (typeof onProgress === "function") {
            onProgress({ value: message.data.value, max: message.data.max, live: true });
          }
        } catch {}
      };
      ws.onerror = () => {};
    } catch {}
    const closeWs = () => {
      try {
        ws?.close();
      } catch {}
    };
    let lastQueueCheckAt = 0;
    try {
      while (!signal?.aborted) {
        const history = await this.requestJson(`${this.baseUrl}/history/${promptId}`);
        const entry = history[promptId];
        if (entry) {
          const status = entry.status || {};
          const messages = Array.isArray(status.messages) ? status.messages : [];
          const last = messages[messages.length - 1];
          if (Array.isArray(last) && last[0] === "progress" && typeof onProgress === "function") {
            onProgress({ value: last[1], max: last[2] });
          }
          // 快速失败：任务一旦报错立即抛出，不再空转——此前只认 status.status==="error"，
          // 而部分 ComfyUI 版本只在 messages 里推 execution_error、status_str 才是 "error"，
          // 导致节点 1 秒就崩的任务被当成"仍在推进"（队列存活刷新保活时钟）白等满 15 分钟预算。
          const hasExecutionError = messages.some((item) => Array.isArray(item) && item[0] === "execution_error");
          if (status.status === "error" || status.status_str === "error" || hasExecutionError) {
            const message = messages.find((item) => Array.isArray(item) && item[0] === "execution_error");
            try {
              await fs.writeFile(
                path.join(process.cwd(), "data", `exec_error_${promptId}.json`),
                JSON.stringify(entry.prompt || {}, null, 2),
              );
            } catch {}
            const errNode = message?.[1]?.node_type ? `节点 ${message[1].node_type}：` : "";
            const errMsg = message?.[1]?.exception_message || JSON.stringify(message || status).slice(0, 800);
            throw new Error(`ComfyUI 执行失败：${errNode}${String(errMsg).slice(0, 800)}`);
          }
          if (status.completed || status.status === "success") {
            return entry;
          }
        }
        // 队列存活探测（10 秒一次）：任务还在 running/pending 就刷新保活时钟——
        // 模型加载、长步采样这些"没有 step 事件但确实在跑"的阶段不再被误判卡死。
        const now = Date.now();
        if (now - lastQueueCheckAt > 10000) {
          lastQueueCheckAt = now;
          if (await this.isPromptActive(promptId)) lastActivityAt = now;
        }
        // 卡死判定：连续 stallMs 无任何进度证据（step 事件/队列存活）才杀；
        // 硬顶判定：超过用户可调的总预算 timeoutMs 无条件杀（防真·无限挂起）。
        if (now - lastActivityAt > stallMs && !(await this.isPromptActive(promptId))) {
          throw new Error(`ComfyUI 生成停滞（连续 ${Math.round(stallMs / 60000)} 分钟无进度且不在队列中）`);
        }
        if (now - startedAt > timeoutMs) {
          throw new Error("ComfyUI 生成超时");
        }
        await sleep(1200);
      }
      throw new Error("生成已取消");
    } finally {
      closeWs();
    }
  }

  findVideo(outputs) {
    const files = collectOutputFiles(outputs);
    const video = files.find((file) => MEDIA_EXTENSIONS.includes(path.extname(file.filename).toLowerCase()));
    return video || null;
  }

  findLastFrame(outputs) {
    const files = collectOutputFiles(outputs);
    const fromSaveNode = files.find((file) => file.nodeId === "165" && /\.(png|jpg|jpeg|webp)$/i.test(file.filename));
    return fromSaveNode || files.find((file) => /\.(png|jpg|jpeg|webp)$/i.test(file.filename)) || null;
  }

  findImages(outputs) {
    return collectOutputFiles(outputs).filter((file) =>
      /\.(png|jpg|jpeg|webp)$/i.test(file.filename || ""),
    );
  }

  async freeMemory() {
    try {
      const response = await fetch(`${this.baseUrl}/free`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
      });
      return response.ok;
    } catch {
      return false;
    }
  }

  viewUrl(file) {
    const params = new URLSearchParams({
      filename: file.filename,
      type: file.type || "output",
    });
    if (file.subfolder) params.set("subfolder", file.subfolder);
    return `${this.baseUrl}/view?${params.toString()}`;
  }

  async downloadFile(file, destination) {
    const response = await fetch(this.viewUrl(file));
    if (!response.ok) {
      const detail = await response.text();
      throw new Error(`下载输出文件失败（${response.status}）：${detail.slice(0, 400)}`);
    }
    const buffer = Buffer.from(await response.arrayBuffer());
    await fs.mkdir(path.dirname(destination), { recursive: true });
    await fs.writeFile(destination, buffer);
    return destination;
  }
}

// watch-probe 2026-08-26
// watch-probe-2
