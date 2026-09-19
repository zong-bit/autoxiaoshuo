// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient, DEFAULT_QUEUE_DRAIN_MS } from "../comfy.js";
import { writeDemoArtifacts } from "../demo.js";
import { runTechnicalQc } from "../qc.js";
import { JOBS_DIR } from "../settings.js";
import { buildWorkflow } from "../workflow.js";
import { isCameraRefSource } from "./chains.js";
import { estimateSegmentTimeoutMs, sleep } from "./comfy.js";
import { buildSegmentBaseName, exportFile, localUrl, sanitizeFileName } from "./io.js";

export const segmentRenderMethods = {
  async runSegmentInner(job, segment, index, promptResult, worker = null, options = {}) {
    // 段开始就判一次取消：本段可能是在"点了停止"之后才从 GPU 排队里轮到，
    // 不判就会照常上传素材、提交渲染——用户看到的就是"停了还在跑"。
    if (job.cancelled || job.controller?.signal?.aborted) {
      this.addEvent(job, "status", `已取消：第 ${index + 1} 段不再开始渲染（用户已取消）`);
      throw new Error("生成已取消");
    }
    // 极速验证渲染（pass="validate"）：只产出用于 vLLM 校验的快速草稿，不走正式档位、不导出输出目录。
    // 开启 fastValidate 后，链循环先跑验证渲染→校验→通过后再以 pass="final" 按正式档位生成正片。
    const validatePass =
      options.pass === "validate" &&
      job.options.engine !== "demo" &&
      job.settings?.generation?.fastValidate === true;
    // 极速验证并发（2026-09-09 用户决策）：草稿（validate pass）产物文件加 _v 后缀，
    // 与后台并发渲染的正片文件隔离——正片不再覆盖草稿尾帧/视频，草稿链与正片链互不干扰。
    const segFileSuffix = validatePass ? "_v" : "";
    const genSettings = job.settings?.generation || {};
    // 动作迁移模式：按各段时长切割原始参考视频并注入动作/音频参考。
    await this.injectActionMigrateRef(job, segment, index, promptResult);
    const workerBaseUrl = worker?.baseUrl || job.settings.comfyui.baseUrl;
    const workerKey = worker?.key || "primary";
    const jobDir = path.join(JOBS_DIR, job.id);
    const segmentIndex = index + 1;
    const outputBaseName = buildSegmentBaseName(
      segment,
      segmentIndex,
      promptResult.mode,
      segment.durationSeconds || job.options.defaultDuration,
    );
    if (job.options.engine === "demo") {
      await sleep(1000);
      const artifacts = await writeDemoArtifacts(jobDir, segmentIndex, segment, promptResult);
      let outputVideoPath = null;
      let outputLastFramePath = null;
      try {
        outputVideoPath = await exportFile(job.settings, job.id, `${outputBaseName}.svg`, artifacts.videoPath);
        outputLastFramePath = await exportFile(job.settings, job.id, `尾帧_${outputBaseName}.svg`, artifacts.lastFramePath);
      } catch (error) {
        this.addEvent(job, "warning", `保存到输出目录失败：${error.message}`);
      }
      return {
        segmentIndex,
        segment,
        engine: "demo",
        outputBaseName,
        prompt: promptResult.finalPrompt,
        mode: promptResult.mode,
        refs: promptResult.refs,
        videoPath: artifacts.videoPath,
        videoUrl: artifacts.videoUrl,
        previewImageUrl: artifacts.videoUrl,
        lastFramePath: artifacts.lastFramePath,
        lastFrameUrl: artifacts.lastFrameUrl,
        outputVideoPath,
        outputLastFramePath,
        startFrameUsed: promptResult.startFrameRequired,
      };
    }

    const client = new ComfyClient(workerBaseUrl);
    const videosDir = path.join(jobDir, "videos");
    const framesDir = path.join(jobDir, "frames");
    await fs.mkdir(videosDir, { recursive: true });
    await fs.mkdir(framesDir, { recursive: true });

    const uploadedRefs = [];
    for (const ref of promptResult.refs) {
      const uploaded = await client.uploadImage(ref.path, `${job.id}_ref${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase() || ".png"}`);
      uploadedRefs.push({ ...ref, ...uploaded });
    }
    const uploadedVideos = [];
    for (const video of promptResult.refVideos || []) {
      if (!video?.path) continue;
      // 极速验证档以前把"上一段视频接续"整条丢掉（理由是验证档分辨率与正式档不同，接上会炸），
      // 结果草稿的起始状态跟正式片完全不是一回事：用户实测草稿第 2 段一开头就"坐着"、
      // 而正式第 1 段结尾是"躺着"，动作跳变压根验证不出来 —— 这样的验证没有意义。
      // 正确做法：草稿接**上一段草稿**（同为验证档分辨率，天然一致），草稿链与正片链各自独立、各自连贯。
      if (validatePass && video.source === "lastVideo") {
        const prevDraftPath = String(video.path).replace(/\.mp4$/i, "_v.mp4");
        // 注意：这里必须用 node:fs 的 existsSync（同步探测）。本文件顶部默认导入的是
        // node:fs/promises（异步 API，没有 existsSync），写成 fs.existsSync 会直接抛
        // "fs.existsSync is not a function"，导致极速验证档每一段都必定 5 连败后停拍。
        if (prevDraftPath !== video.path && existsSync(prevDraftPath)) {
          video.path = prevDraftPath;
          this.addEvent(job, "status", "极速验证档接续上一段验证草稿（起始状态与草稿链一致，动作跳变才能被验出来）");
        } else {
          this.addEvent(job, "status", "上一段验证草稿不存在，本段验证跳过运动接续参考（仅验构图/站位/姿势）");
          continue;
        }
      }
      try {
        const uploaded = await client.uploadImage(
          video.path,
          `${job.id}_refvideo${uploadedVideos.length + 1}${path.extname(video.path).toLowerCase() || ".mp4"}`,
        );
        uploadedVideos.push({ ...video, ...uploaded });
      } catch (error) {
        if (isCameraRefSource(video.source)) {
          this.addEvent(
            job,
            "warning",
            `运镜参考视频上传失败，本段按无运镜参考渲染：${error.message}`,
          );
          continue;
        }
        throw error;
      }
    }
    const refAudios = [];
    // 动作迁移模式的原始音轨参考优先放入 refAudios 最前面（workflow.js 最多保留 4 条，
    // slice(0,4) 截断时优先保留原始音轨）
    if (promptResult.actionAudios?.length) {
      for (const asset of promptResult.actionAudios.slice(0, 2)) {
        try {
          const ext = path.extname(asset.path);
          const uploaded = await client.uploadImage(
            asset.path,
            `${job.id}_${sanitizeFileName(asset.label)}${ext}`,
          );
          refAudios.push({ filename: uploaded.filename, label: asset.label });
        } catch (error) {
          this.addEvent(job, "warning", `[动作迁移] 原始音轨上传失败，本段回退模型自动配音：${error.message}`);
        }
      }
    }
    // 角色参考音色作为补充（动作迁移时可能因 4 条上限被截断，属于预期）
    const voiceAudios = (promptResult?.voiceAudios || []).slice(0, Math.max(0, 4 - refAudios.length));
    if (voiceAudios.length) {
      job.voiceRefComfyNames = job.voiceRefComfyNames || {};
      for (const asset of voiceAudios) {
        try {
          const cacheKey = `${workerKey}::${asset.id}`;
          let comfyName = job.voiceRefComfyNames[cacheKey];
          if (!comfyName && workerKey === "primary") {
            comfyName = job.voiceRefComfyNames[asset.id];
          }
          if (comfyName && !(await client.verifyInputFile(comfyName))) {
            comfyName = null;
            this.addEvent(job, "warning", `角色「${asset.label}」的音频缓存已失效（ComfyUI 可能重启过），正在重新上传`);
          }
          if (!comfyName) {
            const uploaded = await client.uploadImage(
              asset.path,
              `${job.id}_${sanitizeFileName(asset.label)}_voice${asset.ext}`,
            );
            comfyName = uploaded.filename;
            job.voiceRefComfyNames[cacheKey] = comfyName;
          }
          refAudios.push({ filename: comfyName, label: asset.label });
        } catch (error) {
          this.addEvent(job, "warning", `角色「${asset.label}」参考音频上传失败，本段该角色由模型自动配音：${error.message}`);
        }
      }
    }
    const replayRender = Boolean(job.options.hqFrom);
    // 二采关闭（quality=fast）＝草稿直出，标记 fastQuality 供高清直出复用为运镜参考。
    // 注意：极速模式下线时曾误删该声明，导致渲染写 replay 文件抛 ReferenceError，此处补回。
    const fastQuality = job.settings?.generation?.quality === "fast";
    let contextLatentClipIndex = null;
    const wantsLatentChain =
      // 潜空间不能缩放：草稿档与正式档分辨率不同，所以两套槽位分开（草稿走 latentScope "_v"）；
      // 同一套槽位内部（草稿接草稿、正片接正片）分辨率才一致，可以复用潜空间。
      !replayRender &&
      Number(promptResult.contextLatentClipIndex) > 0 &&
      (promptResult.refVideos || []).some((video) => video?.source === "lastVideo");
    if (wantsLatentChain) {
      const clipIndex = Number(promptResult.contextLatentClipIndex);
      // 潜空间不能缩放：文戏 0.5MP / 武戏 0.6MP（模板里的 ResolutionSelector 按 mode 选尺寸）。
      // 相邻两段 mode 不同（文戏接武戏）时复用上一段的潜空间会被 H3 直接拒绝
      // （context_latent is 1056x608 but this clip is 736x416），一拒就是 5 连败停拍，
      // 所以先退回像素接续（画质略降，但能出片）。草稿档统一用验证档分辨率，不受 mode 影响。
      const prevSegment = (job.segments || [])[clipIndex - 1];
      const currentMode = promptResult?.mode || segment?.mode || "";
      const prevMode = prevSegment?.mode || "";
      const resolutionMatches = validatePass || !prevMode || !currentMode || prevMode === currentMode;
      if (!resolutionMatches) {
        this.addEvent(
          job,
          "warning",
          `第 ${clipIndex} 段是「${prevMode}」、本段是「${currentMode}」，两段分辨率不同（文戏 0.5MP／武戏 0.6MP），潜空间无法缩放 → 本段回退像素接续`,
        );
      } else {
        // 草稿档的潜空间存在独立的 "_v" 命名空间里，与正式档互不覆盖
        const latentFolder = `h3_context/${job.id}${validatePass ? "_v" : ""}`;
        const latentName = `clip_${String(clipIndex).padStart(5, "0")}.safetensors`;
        const latentReady = await client
          .verifyOutputFile(latentName, latentFolder)
          .catch(() => false);
        if (latentReady) {
          contextLatentClipIndex = clipIndex;
          this.addEvent(
            job,
            "status",
            `已启用潜空间接续：直接复用第 ${clipIndex} 段${validatePass ? "验证草稿" : "采样输出"}的潜空间（跳过 mp4 解码与 VAE 重编码的链式损耗）`,
          );
        } else {
          this.addEvent(
            job,
            "warning",
            `第 ${clipIndex} 段的潜空间缓存不可用（旧版本任务或 ComfyUI 重启清空），本段回退像素接续`,
          );
        }
      }
    }
    // 文戏/武戏分流：按 LLM 分段判断的 mode 动态调整融合模型 LoRA 链强度。
    // mystic＝文戏LoRA、wushu＝武戏LoRA、turbo＝加速常驻；动作迁移模式动作由参考视频主导，走中性档。
    const actionMigrating = job.options?.pipeline === "actionMigrate" || job.options?.actionMigrate === true;
    const segmentMode = actionMigrating ? "中性" : promptResult?.mode || segment?.mode || "文戏";
    const loraChain =
      segmentMode === "武戏"
        ? { mystic: 0.15, turbo: 1.0, wushu: 0.6 }
        : segmentMode === "文戏"
          ? { mystic: 0.6, turbo: 1.0, wushu: 0.0 }
          : { mystic: 0.5, turbo: 1.0, wushu: 0.3 };
    const workflow = await buildWorkflow({
      prompt: promptResult.finalPrompt,
      durationSeconds: Number(segment.durationSeconds || job.options.defaultDuration),
      refs: uploadedRefs,
      refVideos: uploadedVideos,
      refAudios,
      jobId: job.id,
      segmentIndex,
      outputBaseName,
      // 极速验证：固定极速草稿直出（不二采不放大），步数/分辨率用验证参数压到最快，
      // 用独立验证模板（validateTemplate，同节点结构的快模板）；正式渲染沿用用户档位。
      quality: validatePass ? "fast" : job.settings?.generation?.quality,
      upscale: validatePass ? false : job.settings?.generation?.upscale === true,
      aspectRatio: job.settings?.generation?.aspectRatio,
      draftMegapixels: validatePass
        ? genSettings.validateMegapixels ?? 0.25
        : job.settings?.generation?.draftMegapixels,
      finalMegapixels: job.settings?.generation?.finalMegapixels,
      // 正片标记：二采关（quality=fast）时全片只有一个分辨率控制点，
      // 必须靠它把正片顶到 finalMegapixels，否则正片会跟草稿同分辨率（见 workflow.js 分辨率段）
      isFinalPass: !validatePass,
      draftSteps: validatePass ? genSettings.validateSteps ?? 2 : undefined,
      loraChain: validatePass
        ? { mystic: 0.5, turbo: 1.0, wushu: 0.3 }
        : loraChain,
      contextLatentClipIndex,
      // 草稿档也要接续（否则草稿的起始状态与正片不是一回事，动作跳变验证不出来）：
      // 草稿把 latent 存进独立的 "_v" 槽位，与正式档互不覆盖。
      saveLatent: !replayRender,
      latentScope: validatePass ? "_v" : "",
      templateName: validatePass ? genSettings.validateTemplate || undefined : undefined,
      onEvent: (m) => this.addEvent(job, "warning", m),
    });
    const adaptedWorkflow = await this.adaptWorkflowForWorker(job, client, worker, workflow);
    // 提交前守卫：上一轮超时取消的渲染可能仍在 GPU 上收尾，双渲染挤同一张卡会互相拖到双双超时。
    // 预算 20 分钟（旧值 5 分钟短于"15 秒视频正常 20–30 分钟"的排队时长，前序任务还在跑就假报未排空）。
    if (!(await client.waitForQueueDrain(DEFAULT_QUEUE_DRAIN_MS, job.controller?.signal))) {
      // 排队守卫返回 false 有两种原因，必须分开报（旧代码共用一句 5 分钟未排空 → 取消时假报）：
      //   ① 被取消（signal abort）→ 立刻停止，绝不再提交新渲染；
      //   ② 真的等满了 → 仍按原计划提交（保持既有策略），只提示检查节点。
      if (job.cancelled || job.controller?.signal?.aborted) {
        this.addEvent(job, "status", `已取消：第 ${segmentIndex} 段已停止，未继续提交渲染`);
        throw new Error("生成已取消");
      }
      this.addEvent(job, "warning", `ComfyUI 队列 ${Math.round(DEFAULT_QUEUE_DRAIN_MS / 60000)} 分钟未排空（可能有僵尸渲染），仍按原计划提交——若本段反复超时请检查该节点`);
    }
    // 排队守卫期间（可能很长）用户可能已经点了取消：提交前必须再判一次——
    // 本轮迭代的取消检查点在链循环顶部，门外的这段等待它看不到，漏判就等于"取消后还往 GPU 塞新渲染"，
    // 用户只能反复点（实测任务 be5b17d8：点停止后仍提交并跑完）。
    if (job.cancelled || job.controller?.signal?.aborted) {
      this.addEvent(job, "status", `已取消：第 ${segmentIndex} 段已停止，未继续提交渲染`);
      throw new Error("生成已取消");
    }
    const promptId = await client.submit(adaptedWorkflow);
    this.addEvent(job, "comfy_started", `已提交 ComfyUI 任务 ${promptId}${worker?.suffix || ""}`, { promptId, worker: worker?.name || null, baseUrl: workerBaseUrl });
    const segmentSeconds = Number(segment.durationSeconds || job.options.defaultDuration);
    let history;
    let lastProgressLogAt = 0;
    try {
      history = await client.waitForHistory(promptId, {
        signal: job.controller.signal,
        timeoutMs: estimateSegmentTimeoutMs(
          job.settings,
          segmentSeconds,
          job.options.pipeline === "actionMigrate" ? segmentSeconds : 0,
        ),
        onProgress: (progress) => {
          job.comfyProgress = progress;
          // 节点级进度每 tick 都推 SSE 会导致前端全量重渲染把主线程打满；20 秒记一条保活性即可
          const now = Date.now();
          if (now - lastProgressLogAt > 20000) {
            lastProgressLogAt = now;
            this.addEvent(job, "comfy_progress", `ComfyUI 生成中 ${progress.value}/${progress.max}`, progress);
          }
        },
      });
    } catch (waitError) {
      let rescued = false;
      if (/超时|停滞/.test(String(waitError.message || ""))) {
        // 先抢救：可能刚好在判定超时的瞬间完成（history 已写入），别把成品当失败扔了。
        const rescue = await client.getHistoryEntry(promptId);
        if (rescue?.status && (rescue.status.completed || rescue.status.status === "success")) {
          this.addEvent(job, "warning", `${waitError.message}——但 ComfyUI 实际已完成本段，直接采用输出`);
          history = rescue;
          rescued = true;
        } else {
          const action = await client.cancelPrompt(promptId);
          // 取消后等 GPU 真正排空再抛错：否则下一轮重试提交时旧渲染还在跑，双倍负载必然再超时。
          const drained = await client.waitForIdle(promptId, 180000, job.controller?.signal);
          this.addEvent(
            job,
            "warning",
            `生成超时（预算 ${Math.round(estimateSegmentTimeoutMs(job.settings, segmentSeconds) / 60000)} 分钟），已取消 ComfyUI 任务 ${promptId.slice(0, 8)}（${action}）${drained ? "，GPU 已排空" : "，GPU 仍未排空——重试前会再等"}`,
            { promptId, action },
          );
          throw new Error(`ComfyUI 生成超时（节点仍在推进时不会重复提交；若反复超时请调大设置中的「单段渲染超时」或检查该节点）`);
        }
      }
      if (!rescued) throw waitError;
    }

    const videoFile = client.findVideo(history.outputs);
    const lastFrameFile = client.findLastFrame(history.outputs);
    if (!videoFile) throw new Error("ComfyUI 没有返回视频文件，请检查 VHS_VideoCombine 输出");

    const videoExt = path.extname(videoFile.filename).toLowerCase() || ".mp4";
    const frameExt = lastFrameFile ? path.extname(lastFrameFile.filename).toLowerCase() : ".png";
    const videoPath = path.join(videosDir, `video_seg_${String(segmentIndex).padStart(2, "0")}${segFileSuffix}${videoExt}`);
    let lastFramePath = null;
    await client.downloadFile(videoFile, videoPath);
    if (lastFrameFile) {
      lastFramePath = path.join(framesDir, `last_frame_seg_${String(segmentIndex).padStart(2, "0")}${segFileSuffix}${frameExt}`);
      await client.downloadFile(lastFrameFile, lastFramePath);
    } else {
      this.addEvent(job, "warning", "未在输出中找到尾帧图，将继续沿用上一段尾帧");
    }

    // 极速验证渲染跳过技术质检：QC 针对最终正片（正式渲染时做），验证视频只用于视觉校验。
    if (!validatePass && job.options.engine !== "demo" && job.settings?.generation?.technicalQc !== false) {
      let qc = null;
      try {
        qc = await runTechnicalQc(videoPath, { expectedSeconds: segmentSeconds });
      } catch (qcError) {
        // 用户定稿（2026-09-10）：质检执行失败不再"按通过处理"。技术质检覆盖的是时长截断、
        // 无音轨、文件损坏、首中末帧异常——全是废片特征。跑不起来质检就无从确认成片完好，
        // 必须停下而不是放行。
        throw new Error(`技术质检执行失败，无法确认成片完整性：${qcError.message}`);
      }
      if (qc && !qc.ok) {
        this.addEvent(
          job,
          "qc_failed",
          `第 ${segmentIndex + 1} 段技术质检未通过：${qc.issues.join("；")}`,
          qc,
        );
        throw new Error(`技术质检未通过（${qc.issues.join("；")}），自动重试`);
      }
      if (qc) {
        this.addEvent(
          job,
          "qc_passed",
          `第 ${segmentIndex + 1} 段技术质检通过：${qc.durationSeconds.toFixed(1)}s · ${
            qc.hasAudio ? "音轨正常" : "无音轨"
          } · ${(qc.sizeBytes / 1024 / 1024).toFixed(1)}MB · 首中末帧正常`,
          { durationSeconds: qc.durationSeconds, hasAudio: qc.hasAudio, sizeBytes: qc.sizeBytes },
        );
      }
    }

    await fs.writeFile(
      path.join(jobDir, `prompt_seg_${String(segmentIndex).padStart(2, "0")}${segFileSuffix}.txt`),
      promptResult.finalPrompt,
      "utf8",
    );
    await fs.writeFile(
      path.join(jobDir, `replay_seg_${String(segmentIndex).padStart(2, "0")}${segFileSuffix}.json`),
      JSON.stringify(
        {
          prompt: promptResult.finalPrompt,
          refs: (promptResult.refs || []).map((ref) => ({
            source: ref.source,
            label: ref.label,
            path: ref.path,
          })),
          refVideos: (promptResult.refVideos || []).map((video) => ({
            source: video.source,
            path: video.path,
          })),
          voiceAudios: (promptResult.voiceAudios || []).map((audio) => ({
            id: audio.id,
            label: audio.label,
            path: audio.path,
            ext: audio.ext,
          })),
          mode: promptResult.mode,
          durationSeconds: segment.durationSeconds || job.options.defaultDuration,
          draftVideoPath: videoPath,
          fastQuality: Boolean(fastQuality),
        },
        null,
        2,
      ),
      "utf8",
    );
    let outputVideoPath = null;
    let outputLastFramePath = null;
    // 极速验证渲染不导出输出目录（只留任务目录内的验证视频供抽帧校验），正式渲染才导出正片。
    if (!validatePass) {
      try {
        outputVideoPath = await exportFile(job.settings, job.id, `${outputBaseName}${videoExt}`, videoPath);
        if (lastFramePath) {
          outputLastFramePath = await exportFile(job.settings, job.id, `尾帧_${outputBaseName}${frameExt}`, lastFramePath);
        }
      } catch (error) {
        this.addEvent(job, "warning", `保存到输出目录失败：${error.message}`);
      }
    }
    return {
      segmentIndex,
      segment,
      engine: "comfy",
      outputBaseName,
      prompt: promptResult.finalPrompt,
      mode: promptResult.mode,
      refs: promptResult.refs,
      videoPath,
      videoUrl: localUrl(jobDir, path.relative(jobDir, videoPath)),
      previewImageUrl: null,
      lastFramePath,
      lastFrameUrl: lastFramePath ? localUrl(jobDir, path.relative(jobDir, lastFramePath)) : null,
      outputVideoPath,
      outputLastFramePath,
      startFrameUsed: promptResult.startFrameRequired,
      comfyPromptId: promptId,
      isValidatePass: validatePass || undefined,
    };
  },
};
