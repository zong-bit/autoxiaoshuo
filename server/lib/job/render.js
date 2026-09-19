// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient } from "../comfy.js";
import { JOBS_DIR } from "../settings.js";
import { requiredVideoModels } from "../workflow.js";
import { CAMERA_REF_HEADER, waitForComfyReady } from "./comfy.js";
import { validateTailFrame } from "./tailFrame.js";

export const renderMethods = {
  async finalizeJob(job) {
    if (job.options.engine !== "demo") {
      const nodeUrls = [
        job.settings.comfyui.baseUrl,
        ...((job.settings.comfyui?.nodes || []) || [])
          .filter((node) => node?.baseUrl && node.enabled !== false)
          .map((node) => String(node.baseUrl).trim()),
      ]
        .map((url) => String(url || "").replace(/\/+$/, ""))
        .filter(Boolean);
      await Promise.all(
        [...new Set(nodeUrls)].map(async (url) => {
          try {
            await new ComfyClient(url).freeMemory();
          } catch {
            // Cleanup is best-effort.
          }
        }),
      );
    }
    if (job.persistTimer) {
      clearTimeout(job.persistTimer);
      job.persistTimer = null;
    }
    await this.persistJob(job).catch(() => {});
    return this.publicJob(job);
  }
,
  async markReplayCameraEligible(job, segmentIndex, eligible) {
    // 极速验证并发模式下草稿（_v）/正片 replay 文件分开落盘，存在哪个标哪个
    const base = `replay_seg_${String(segmentIndex + 1).padStart(2, "0")}`;
    const candidates = [
      path.join(JOBS_DIR, job.id, `${base}.json`),
      path.join(JOBS_DIR, job.id, `${base}_v.json`),
    ];
    for (const replayPath of candidates) {
    try {
      const payload = JSON.parse(await fs.readFile(replayPath, "utf8"));
      payload.cameraRefEligible = Boolean(eligible);
      await fs.writeFile(replayPath, JSON.stringify(payload, null, 2), "utf8");
    } catch {
      // replay 文件不存在（旧版本渲染或异常路径）时跳过。
    }
    }
  }
,
  async runHqReplay(job) {
    const sourceId = String(job.options.hqFrom);
    const sourceDir = path.join(JOBS_DIR, sourceId);
    job.settings.generation = {
      ...job.settings.generation,
      quality: "final",
      validateProcess: false,
      validateTailFrame: false,
    };
    const runnable = [];
    for (let i = 0; i < job.segments.length; i += 1) {
      try {
        const payload = JSON.parse(
          await fs.readFile(path.join(sourceDir, `replay_seg_${String(i + 1).padStart(2, "0")}.json`), "utf8"),
        );
        if (!payload?.prompt) continue;
        runnable.push({ index: i, payload });
      } catch {
        // 该段没有复用数据，跳过。
      }
    }
    if (!runnable.length) {
      throw new Error("源任务没有可复用的渲染数据：需要用当前版本工作流重新生成一次（旧任务缺少 replay 文件）");
    }
    const missing = job.segments.length - runnable.length;
    if (missing > 0) {
      this.addEvent(
        job,
        "warning",
        `有 ${missing} 段缺少复用数据（源任务未完成或版本过旧），本次仅高清直出 ${runnable.length} 段`,
      );
    }
    job.progress.total = runnable.length;
    job.progress.current = 0;
    const cameraRefEnabled = job.settings.generation?.hqCameraRef !== false;
    for (const item of runnable) {
      const payload = item.payload;
      if ((payload.refVideos || []).some((video) => video?.source === "lastVideo")) {
        item.cameraRef = null;
        continue;
      }
      // 运镜参考唯一来源是已验证的极速草稿：3D 白膜预演导出的 camera_seg_NN 运镜参考已随预演链
      // 一并摘除（见 docs/开发调研报告_2026-09-08.md「白膜链整体搁置，正式生产走图片记忆模式」）。
      if (
        cameraRefEnabled &&
        payload.fastQuality &&
        payload.draftVideoPath &&
        payload.cameraRefEligible !== false
      ) {
        item.cameraRef = {
          source: "cameraDraft",
          path: payload.draftVideoPath,
          label: "运镜参考（极速草稿）",
          durationSeconds: Number(payload.durationSeconds || job.options.defaultDuration || 10),
        };
      } else {
        item.cameraRef = null;
      }
    }
    const cameraCount = runnable.filter((item) => item.cameraRef).length;
    const workers = await this.resolveRenderWorkers(job, runnable.length);
    this.addEvent(
      job,
      "chains_planned",
      `高清直出：复用 ${runnable.length} 段已验证的提示词与参考图，双采样精修直出${workers.length > 1 ? `，已启用 ${workers.length} 台渲染节点并发执行` : ""}`,
      { segments: runnable.length, workers: workers.map((worker) => worker.name) },
    );
    if (cameraCount) {
      const parts = [`已启用运镜参考：${cameraCount} 段将跟随已验证草稿的机位与运镜（画质仍按正片渲染）`];
      const skipped = runnable.length - cameraCount;
      if (skipped) {
        parts.push(`${skipped} 段因带接续参考、草稿未过校验或缺少草稿数据而不使用运镜参考`);
      }
      this.addEvent(job, "status", parts.join("；"));
    }
    const queue = [...runnable];
    const runReplayWorker = async (worker) => {
      while (queue.length && !job.cancelled) {
        const item = queue.shift();
        const i = item.index;
        const segment = job.segments[i];
        job.currentSegmentIndex = i;
        this.addEvent(job, "segment_started", `高清直出第 ${i + 1}/${job.segments.length} 段：${segment.title}${worker.suffix}`, {
          segment: this.segmentPublic(segment, i),
          worker: worker.name,
        });
        const payload = item.payload;
        const promptResult = {
          finalPrompt: item.cameraRef ? `${CAMERA_REF_HEADER}${payload.prompt}` : payload.prompt,
          refs: payload.refs || [],
          refVideos: item.cameraRef
            ? [...(payload.refVideos || []), item.cameraRef]
            : payload.refVideos || [],
          voiceAudios: payload.voiceAudios || [],
          mode: payload.mode || "文戏",
          startFrameRequired: (payload.refs || []).some(
            (ref) => ref.source === "startFrame" || ref.source === "lastFrame",
          ),
        };
        try {
          const result = await this.runSegment(job, segment, i, promptResult, worker);
          job.results.push(result);
          job.progress.current = Math.min(job.progress.total, job.results.length);
          this.addEvent(job, "segment_completed", `第 ${i + 1} 段高清直出完成${worker.suffix}`, {
            result: this.resultPublic(result),
          });
          try {
            await new ComfyClient(worker.baseUrl).freeMemory();
          } catch {
            // Cleanup is best-effort.
          }
        } catch (error) {
          if (job.cancelled) break;
          this.addEvent(
            job,
            "warning",
            `第 ${i + 1} 段高清直出失败（${error.message}），自动重试一次`,
          );
          if (/fetch failed/i.test(String(error.message || ""))) {
            const ready = await waitForComfyReady(
              job.settings,
              job.controller.signal,
              180000,
              worker.baseUrl,
            );
            if (!ready) {
              this.addEvent(job, "warning", `第 ${i + 1} 段：ComfyUI 长时间未恢复，跳过该段`);
              continue;
            }
          }
          try {
            const result = await this.runSegment(job, segment, i, promptResult, worker);
            job.results.push(result);
            job.progress.current = Math.min(job.progress.total, job.results.length);
            this.addEvent(job, "segment_completed", `第 ${i + 1} 段高清直出重试成功${worker.suffix}`, {
              result: this.resultPublic(result),
            });
          } catch (retryError) {
            this.addEvent(
              job,
              "warning",
              `第 ${i + 1} 段高清直出重试仍失败，已跳过：${retryError.message}`,
            );
          }
        }
      }
    };
    await Promise.all(workers.map(runReplayWorker));
    job.results.sort((a, b) => Number(a.segmentIndex || 0) - Number(b.segmentIndex || 0));
    if (job.cancelled) {
      job.status = "cancelled";
      this.addEvent(job, "status", "任务已取消");
    } else {
      job.status = "completed";
      this.addEvent(job, "status", "全部片段高清直出完成", { count: job.results.length });
    }
  }
,
  // 渲染节点可用性探活：可达 + 具备所需视频模型（任何一步失败都算不可用）。
  // 探活自带 6 秒超时：主地址可能是被防火墙黑洞掉的机器，不能让一次探测拖住整条流水线。
  async videoWorkerUsable(job, baseUrl) {
    const url = String(baseUrl || "").trim().replace(/\/+$/, "");
    if (!url) return false;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 6000);
      let reachable = false;
      try {
        const res = await fetch(`${url}/system_stats`, { signal: controller.signal });
        reachable = res.ok === true;
      } finally {
        clearTimeout(timer);
      }
      if (!reachable) return false;
      const required = await requiredVideoModels(job.settings);
      if (!required || !Object.keys(required).length) return true;
      const models = await new ComfyClient(url).checkVideoModels(required);
      return models.ok !== false;
    } catch {
      return false;
    }
  }
,
  async resolveRenderWorkers(job, chainCount = 1) {
    const primaryUrl = String(job.settings.comfyui?.baseUrl || "http://127.0.0.1:8188")
      .trim()
      .replace(/\/+$/, "");
    const primary = {
      key: "primary",
      name: "主渲染节点",
      baseUrl: primaryUrl,
      suffix: "",
    };
    const seenUrls = new Set([primaryUrl]);
    const extraNodes = [];
    (job.settings.comfyui?.nodes || []).forEach((node, index) => {
      const baseUrl = String(node?.baseUrl || "").trim().replace(/\/+$/, "");
      if (!baseUrl || node.enabled === false || seenUrls.has(baseUrl)) return;
      seenUrls.add(baseUrl);
      extraNodes.push({
        key: `node_${baseUrl.replace(/[^a-zA-Z0-9]/g, "")}`,
        name: String(node?.name || "").trim() || `渲染节点 ${index + 1}`,
        baseUrl,
        suffix: "",
      });
    });
    // 主节点探活：主地址常被配成另一台机器，夜里那台关机或 ComfyUI 未启动时，
    // 直接提交只会连吃 fetch failed（实测「位置图定场草稿三连败」把任务停拍）。
    // 提交前先确认主节点活着；不活着就顺延到已启用且可用的节点，保证无人值守夜里能自己换机器。
    if (job.options.engine !== "demo" && !(await this.videoWorkerUsable(job, primaryUrl))) {
      for (const node of extraNodes) {
        if (!(await this.videoWorkerUsable(job, node.baseUrl))) continue;
        this.addEvent(
          job,
          "warning",
          `主渲染节点不可用（${primaryUrl}），本次改用渲染节点「${node.name}」（${node.baseUrl}）`,
        );
        return [{ ...node, suffix: `（${node.name}）` }];
      }
      this.addEvent(job, "warning", `主渲染节点不可用（${primaryUrl}），且没有其它可用渲染节点，仍按主节点提交`);
    }
    if (
      job.options.engine === "demo" ||
      chainCount <= 1 ||
      job.settings.comfyui?.parallelScenes === false ||
      !extraNodes.length
    ) {
      return [primary];
    }
    const checked = await Promise.all(
      extraNodes.map(async (node) => ({
        node,
        status: await new ComfyClient(node.baseUrl).status(),
      })),
    );
    const required = await requiredVideoModels(job.settings);
    await Promise.all(
      checked.map(async (item) => {
        if (!item.status.ok) return;
        item.models = await new ComfyClient(item.node.baseUrl).checkVideoModels(required);
      }),
    );
    const healthy = [];
    const offline = [];
    const missingModels = [];
    for (const item of checked) {
      if (!item.status.ok) {
        offline.push(item.node);
        continue;
      }
      if (item.models && !item.models.ok) {
        missingModels.push({ node: item.node, missing: item.models.missing });
        continue;
      }
      healthy.push({ ...item.node, suffix: `（${item.node.name}）` });
    }
    if (offline.length) {
      this.addEvent(
        job,
        "warning",
        `渲染节点离线，本次不参与并发：${offline
          .map((node) => `${node.name}（${node.baseUrl}）`)
          .join("、")}`,
      );
    }
    if (missingModels.length) {
      this.addEvent(
        job,
        "warning",
        `渲染节点缺少视频模型，本次不参与并发：${missingModels
          .map(
            (item) =>
              `${item.node.name}（缺 ${item.missing.slice(0, 3).join("、")}${item.missing.length > 3 ? " 等" : ""}）`,
          )
          .join("、")}`,
      );
    }
    return healthy.length ? [primary, ...healthy] : [primary];
  }
,
  // 极速验证节点解析：按设置里 validateWorker 的名字/键/baseUrl 匹配主节点与并发节点，
  // 验证渲染固定提交到该节点，正片仍走场景链节点池；未配置或找不到时回退到当前链节点。
  resolveValidationWorker(job, chainWorker) {
    const wanted = String(job.settings?.generation?.validateWorker || "").trim();
    if (!wanted) return chainWorker;
    const primaryUrl = String(job.settings.comfyui?.baseUrl || "http://127.0.0.1:8188")
      .trim()
      .replace(/\/+$/, "");
    const candidates = [
      { key: "primary", name: "主渲染节点", baseUrl: primaryUrl },
      ...(Array.isArray(job.settings.comfyui?.nodes) ? job.settings.comfyui.nodes : [])
        .filter((node) => node?.baseUrl && node.enabled !== false)
        .map((node, index) => ({
          key: `node_${String(node.baseUrl).trim().replace(/[^a-zA-Z0-9]/g, "")}`,
          name: String(node?.name || "").trim() || `渲染节点 ${index + 1}`,
          baseUrl: String(node.baseUrl).trim().replace(/\/+$/, ""),
        })),
    ];
    const found = candidates.find(
      (worker) => worker.name === wanted || worker.key === wanted || worker.baseUrl === wanted,
    );
    if (!found) {
      this.addEvent(
        job,
        "warning",
        `未找到验证节点「${wanted}」，验证渲染回退到当前链节点（${chainWorker?.name || "主渲染节点"}）`,
      );
      return chainWorker;
    }
    return { ...found, suffix: "" };
  }
};
