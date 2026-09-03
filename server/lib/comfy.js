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

  async waitForHistory(promptId, { signal, onProgress, timeoutMs = 30 * 60 * 1000 } = {}) {
    const startedAt = Date.now();
    // 实时进度：/history/<id> 只在任务完成后才有条目，执行期间的 progress 只能从
    // WebSocket 事件流拿（ComfyUI 每个采样步都会推 progress 事件）。
    // 节流 2 秒：每步都回调会让 SSE 全量推送打满前端主线程。
    let ws = null;
    let lastLiveProgressAt = 0;
    try {
      const wsUrl = `${this.baseUrl.replace(/^http/, "ws")}/ws?clientId=${encodeURIComponent(this.clientId)}`;
      ws = new WebSocket(wsUrl);
      ws.onmessage = (event) => {
        try {
          const message = JSON.parse(event.data);
          if (message.type !== "progress" || message.data?.prompt_id !== promptId) return;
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
          if (status.status === "error") {
            const message = messages.find((item) => Array.isArray(item) && item[0] === "execution_error");
            try {
              await fs.writeFile(
                path.join(process.cwd(), "data", `exec_error_${promptId}.json`),
                JSON.stringify(entry.prompt || {}, null, 2),
              );
            } catch {}
            throw new Error(`ComfyUI 执行失败：${JSON.stringify(message || status).slice(0, 800)}`);
          }
          if (status.completed || status.status === "success") {
            return entry;
          }
        }
        if (Date.now() - startedAt > timeoutMs) {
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
