// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import fs from "node:fs/promises";
import path from "node:path";
import * as agent from "../agent.js";
import { normalizePositionLayout, positionFingerprint } from "../blocking.js";
import { ComfyClient } from "../comfy.js";
import { gpuGroupForUrl, withGpuQueue } from "../gpuQueue.js";
import { buildPositionFramePrompt, openingStateLine, verifyWithRetry } from "../positionImage.js";
import { extractVideoFrame } from "../qc.js";
import { JOBS_DIR, UPLOADS_DIR } from "../settings.js";
import { addImage } from "../store.js";
import { pickCharacterImage } from "../text.js";
import { buildWorkflow } from "../workflow.js";
import { oneOffPropsForSegment } from "./assets.js";
import { extractSpatialBrief } from "./chains.js";
import { estimateSegmentTimeoutMs } from "./comfy.js";

export const positionSynthMethods = {
  async synthesizePositionViaDraft(job, {
    sceneName,
    sceneImage,
    placedRefs,
    layoutBrief,
    checks = [],
    layout,
    visionReady,
    openingState = "",
    oneOffProps = [],
    videoNodeUrl = null,
    onEvent = () => {},
  }) {
    const jobDir = path.join(JOBS_DIR, job.id);
    const draftsDir = path.join(jobDir, "position_drafts");
    await fs.mkdir(draftsDir, { recursive: true });
    // 未显式指定节点时走统一的节点解析（而不是直接取 comfyui.baseUrl）：主地址可能指向
    // 离线机器（开场帧实测连吃 3 次 fetch failed 导致停拍），解析器会探活并顺延到可用节点。
    const nodeUrl = videoNodeUrl || (await this.resolveRenderWorkers(job, 1))[0].baseUrl;
    const client = new ComfyClient(nodeUrl);
    // 位置靠"逐人就位描述"的文字落位：把就位描述（谁贴在哪张台子/墙边、门内还是门口、头朝哪边）
    // 直接写进提示词。不再有画在底图上的站位标记可依赖——那套标记整体摘掉了（见 lib/blocking.js 顶部说明）。
    const basePrompt = buildPositionFramePrompt({
      sceneImage,
      placedRefs,
      layoutBrief,
      layout,
      styleSuffix: String(job.registries?.visualBible?.atmosphereSuffix || "").trim(),
      openingState,
      oneOffProps,
    });
    const maxAttempts = visionReady ? 3 : 1;
    const probeTimestamps = [1, 2, 3];
    let lastVerify = { ok: false, issues: "", feedback: "" };
    let lastFailedFrame = null;

    // 单次定场草稿渲染 + 抽帧 [1,2,3]s + 视觉校验 的完整闭环（供重试/总控有界重试复用）
    const renderAttempt = async (attempt, feedback) => {
      if (job.controller?.signal?.aborted) throw new Error("已取消");
      const prompt = [basePrompt, feedback ? `上一版画面存在的问题（本版必须修正）：${feedback}` : ""]
        .filter(Boolean)
        .join("");
      const refs = [];
      if (sceneImage) {
        refs.push({
          path: path.join(UPLOADS_DIR, sceneImage.filename),
          label: `场景：${sceneName || sceneImage.label}`,
          source: "positionScene",
        });
      }
      for (const item of placedRefs) {
        refs.push({
          path: path.join(UPLOADS_DIR, item.image.filename),
          label: `人物：${item.name}`,
          source: "positionChar",
        });
      }
      const uploadedRefs = [];
      for (const ref of refs) {
        const uploaded = await client.uploadImage(
          ref.path,
          `${job.id}_pos${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase() || ".png"}`,
        );
        uploadedRefs.push({ ...ref, ...uploaded });
      }
      onEvent(`【H3抽帧】正在用视频模型渲染定场草稿（第 ${attempt} 版，${refs.length} 张参考图，时间静止·每秒一机位）`);
      const workflow = await buildWorkflow({
        prompt,
        durationSeconds: 3,
        refs: uploadedRefs,
        refVideos: [],
        refAudios: [],
        jobId: job.id,
        segmentIndex: 0,
        outputBaseName: `posdraft_v${attempt}_${Date.now()}`,
        quality: "fast",
        upscale: false, // 定场草稿固定极速直出，不走高清放大
        aspectRatio: job.settings?.generation?.aspectRatio,
        draftMegapixels: 0.6,
        draftSteps: 8,
        saveLatent: false,
        onEvent: (m) => onEvent(`【参考注入】${m}`),
      });
      const adapted = await this.adaptWorkflowForWorker(job, client, null, workflow);
      // 与正式段渲染、生图共用同一台 GPU 的排队锁（按主机分组：本机两个 ComfyUI 环境同卡，
      // 也归同一组串行）——之前草稿直接 submit，多链并发草稿+段渲染挤同一张卡互相拖超时。
      const videoPath = await withGpuQueue(
        gpuGroupForUrl(nodeUrl),
        async () => {
          await client.waitForQueueDrain(300000, job.controller?.signal);
          const promptId = await client.submit(adapted);
          let history;
          try {
            history = await client.waitForHistory(promptId, {
              signal: job.controller?.signal,
              timeoutMs: estimateSegmentTimeoutMs(job.settings, 3),
              onProgress: (progress) => {
                job.comfyProgress = progress;
              },
            });
          } catch (waitError) {
            if (/超时|停滞/.test(String(waitError.message || ""))) {
              const rescue = await client.getHistoryEntry(promptId);
              if (rescue?.status && (rescue.status.completed || rescue.status.status === "success")) {
                history = rescue;
              } else {
                await client.cancelPrompt(promptId);
                await client.waitForIdle(promptId, 120000, job.controller?.signal);
              }
            }
            if (!history) throw waitError;
          }
          const videoFile = client.findVideo(history.outputs);
          if (!videoFile) throw new Error("定场草稿没有返回视频文件");
          const vp = path.join(draftsDir, `pos_draft_v${attempt}${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
          await client.downloadFile(videoFile, vp);
          return vp;
        },
        {
          label: `定场草稿·${sceneName || ""}`,
          onQueued: ({ ahead }) =>
            onEvent(`【H3抽帧】同机 GPU 忙碌，定场草稿已排队（前方 ${ahead} 个任务）`),
        },
      );
      await client.freeMemory();
      onEvent(`【H3抽帧】定场草稿 v${attempt} 渲染完成，抽取候选帧并用视觉模型核对人物位置`);

      let bestFrame = null;
      for (const [frameIdx, timestamp] of probeTimestamps.entries()) {
        const framePath = path.join(draftsDir, `pos_frame_v${attempt}_${frameIdx + 1}.jpg`);
        try {
          await extractVideoFrame(videoPath, timestamp, framePath);
        } catch {
          continue;
        }
        if (!visionReady) {
          bestFrame = { path: framePath, verify: { ok: true, unverified: true, issues: "", feedback: "" } };
          break;
        }
        try {
          const verify = await verifyWithRetry(
            {
              settings: job.settings,
              signal: job.controller?.signal,
              imagePath: framePath,
              layoutBrief,
              checks,
              sceneImage,
              placedRefs,
              characters: layout?.characters?.map((item) => item?.name).filter(Boolean),
            },
            { onEvent },
          );
          onEvent(`【视觉校验】候选帧 ${frameIdx + 1}（${timestamp}s）校验：${verify.ok ? "通过" : `未通过——${String(verify.issues || "").slice(0, 220)}`}`);
          if (verify.ok) {
            bestFrame = { path: framePath, verify };
            break;
          }
          if (!bestFrame || String(bestFrame.verify.issues || "").length < String(verify.issues || "").length) {
            bestFrame = { path: framePath, verify };
          }
        } catch (error) {
          onEvent(`【视觉校验】候选帧 ${frameIdx + 1} 校验服务不可用（${error.message}），按未校验处理`);
          bestFrame = { path: framePath, verify: { ok: true, unverified: true, issues: "", feedback: "" } };
          break;
        }
      }
      if (!bestFrame) throw new Error("定场草稿抽帧失败：没有可用候选帧");
      lastVerify = bestFrame.verify;
      if (lastVerify.ok) {
        return { ok: true, framePath: bestFrame.path, verify: lastVerify, videoPath, attempt };
      }
      lastFailedFrame = { path: bestFrame.path, verify: bestFrame.verify, attempt, videoPath };
      return { ok: false, framePath: bestFrame.path, verify: bestFrame.verify, videoPath, attempt };
    };

    let lastRenderError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      let outcome = null;
      try {
        outcome = await renderAttempt(attempt, String(lastVerify.feedback || "").trim());
      } catch (renderError) {
        // 渲染本身失败（超时/节点报错）：记下来，剩余尝试次数内重试一次；
        // 全部失败后与"校验不过"同样进入总控求助，不再静默降级。
        lastRenderError = renderError;
        if (job.controller?.signal?.aborted) throw renderError;
        onEvent(`【H3抽帧】定场草稿第 ${attempt} 版渲染失败：${String(renderError.message || renderError).slice(0, 150)}`);
        continue;
      }
      lastRenderError = null;
      if (outcome.ok) {
        return {
          imagePath: outcome.framePath,
          passed: true,
          verify: outcome.verify,
          attempts: outcome.attempt,
          videoPath: outcome.videoPath,
          mode: "draftFrame",
        };
      }
    }

    // 兜底点 1：位置图连做 N 版不过（含渲染失败）→ 求助总控拍板（未配置/求助失败返回 null 走原逻辑，绝不阻塞）
    if (
      (lastFailedFrame || lastRenderError) &&
      !job.controller?.signal?.aborted &&
      agent.isAgentConfigured(job.settings) &&
      job.settings.agent?.consultOnFallback !== false
    ) {
      const consultSegIdx = this.findSegmentIndexByScene(job, sceneName);
      const consulted = await agent.agentConsult({
        job,
        settings: job.settings,
        kind: "positionDraft",
        materials: {
          sceneName,
          segmentIndex: consultSegIdx,
          segmentTitle: (consultSegIdx != null ? job.segments?.[consultSegIdx]?.title : "") || "",
          layoutBrief,
          checks,
          layout,
          verify: lastVerify,
          verifyIssues: [lastVerify?.issues, lastVerify?.feedback].filter(Boolean).join("；"),
          framePath: lastFailedFrame?.path || null,
          renderError: lastRenderError ? String(lastRenderError.message || lastRenderError).slice(0, 200) : "",
          attempts: maxAttempts,
          videoPath: lastFailedFrame?.videoPath || null,
          question: lastRenderError
            ? `位置图定场草稿连续 ${maxAttempts} 版渲染失败（超时/节点报错，如上），请拍板：改布局 / 放宽校验 / 修提示词方向 / 降级放行？`
            : undefined,
        },
        onEvent: (m) => onEvent(`【总控】${m}`),
      });
      if (consulted?.decision?.action === "relax") {
        if (lastFailedFrame) {
          onEvent("【总控】放宽校验，采用最后一版位置图");
          return {
            ...lastFailedFrame,
            // 必须补 imagePath：lastFailedFrame 里的字段名是 path，而 runPositionPipeline 只用
            // imagePath 判"有没有拿到帧"（`if (!draft.imagePath) throw`）。缺了它，总控刚说
            // "放宽校验采用本版"，下一行就被判成"草稿抽帧未产出可用帧"——放宽这条逃生路是断的。
            imagePath: lastFailedFrame.path,
            passed: true,
            verify: { ...lastVerify, agentRelaxed: true, issues: `${lastVerify.issues || ""}（总控放宽校验）` },
            attempts: maxAttempts,
            mode: "draftFrame",
            agentReviewed: true,
          };
        }
        onEvent("【总控】放宽校验，但没有可用帧（渲染均失败）——位置图仍然缺图，交调用方按「程序侧拿不到图」处理（默认硬停等人）");
      }
      if (consulted?.decision?.action === "promptFix") {
        // 有界重试一次：按总控修正方向重新渲染
        let retry = null;
        try {
          retry = await renderAttempt(
            maxAttempts + 1,
            `${String(lastVerify.feedback || "")} 总控修正方向：${consulted.decision.detail}`,
          );
        } catch (retryError) {
          onEvent(`【总控】按修正方向重渲染仍失败：${String(retryError.message || retryError).slice(0, 150)}`);
        }
        if (retry?.ok) {
          return {
            imagePath: retry.framePath,
            passed: true,
            verify: retry.verify,
            attempts: retry.attempt,
            videoPath: retry.videoPath,
            mode: "draftFrame",
            agentReviewed: true,
          };
        }
        // 按总控方向重渲染仍不过 → **再问一次总控要最终裁决**，而不是直接判死。
        // 用户口径（2026-09-15 定稿＋既有铁律）：位置图不合格是"重抽 → 问导演（总控拍板）→
        // 都无解才停下报清楚"，promptFix 只是"怎么改"，不等于"无解"——只有总控明确 relax
        // （放宽校验采用这一版）或 degrade/none（确认无解）才算拍板。此前一次 promptFix 修不好就
        // 交调用方硬停，实测任务 33c142e0 的「雾街巷口废铁架处」链首因此把整片停拍。
        const finalVerdict = await agent.agentConsult({
          job,
          settings: job.settings,
          kind: "positionDraft",
          materials: {
            sceneName,
            segmentIndex: consultSegIdx,
            segmentTitle: (consultSegIdx != null ? job.segments?.[consultSegIdx]?.title : "") || "",
            layoutBrief,
            checks,
            layout,
            verify: lastVerify,
            verifyIssues: [lastVerify?.issues, lastVerify?.feedback].filter(Boolean).join("；"),
            framePath: lastFailedFrame?.path || null,
            attempts: maxAttempts + 1,
            videoPath: lastFailedFrame?.videoPath || null,
            question:
              `位置图已按你给的「promptFix」方向重渲染过一版（第 ${maxAttempts + 1} 版），仍未通过同一条视觉校验：` +
              `${String(lastVerify?.issues || "").slice(0, 300)}。请只做最终裁决，不要再给"再改一版"的方向：` +
              `relax＝放宽校验、采用这一版继续拍（画面可用）；degrade 或 none＝确认无解、停拍等人处理。`,
          },
          onEvent: (m) => onEvent(`【总控】${m}`),
        });
        if (finalVerdict?.decision?.action === "relax" && lastFailedFrame) {
          onEvent("【总控】最终裁决：放宽校验，采用最后一版位置图（带 agentRelaxed 标记进门交人拍板）");
          return {
            ...lastFailedFrame,
            // 同上面的 relax 分支：runPositionPipeline 只认 imagePath，缺了它这一版会被判成"没拿到帧"。
            imagePath: lastFailedFrame.path,
            passed: true,
            verify: {
              ...lastVerify,
              agentRelaxed: true,
              issues: `${lastVerify.issues || ""}（总控放宽校验）`,
            },
            attempts: maxAttempts + 1,
            mode: "draftFrame",
            agentReviewed: true,
          };
        }
        // 为什么这里只上报、不自己停任务：位置图是「链首定场参考」，它的处置权在调用方
        // （ensureChainPositionImages / ensureOpeningFrame）。此前这里调 agentStopForUnsolved 会把整片一起停掉
        // ——实测任务 13b10f2c 只有两个场景的位置图没过，就把已跑通准备阶段的 31 段任务全冻结。
        // 现在的口径（用户 2026-09-15 定稿）：**图合成出来但校验没过**属于"程序侧产物不合格"，
        // 调用方在没有人工确认门兜着时会硬停报警等人（allowNoOpeningFrame 是唯一容错出口），
        // 而不是在这里悄悄把整任务停掉。
        onEvent("【总控】按修正方向重渲染仍未通过：位置图不可用，交调用方处置（默认硬停等人处理）");
        return {
          imagePath: lastFailedFrame?.path || null,
          passed: false,
          verify: lastVerify,
          attempts: maxAttempts + 1,
          mode: "draftFrame",
        };
      }
      if (consulted?.decision?.action === "degrade" || consulted?.decision?.action === "none") {
        // 同上：总控判定"无解"只代表放弃这一张位置图，怎么处置由调用方定（默认硬停等人，
        // 只有用户显式打开 allowNoOpeningFrame 才降级继续）。
        onEvent("【总控】判定该位置图无法解决，交调用方处置（默认硬停等人处理）");
        return { imagePath: lastFailedFrame?.path || null, passed: false, verify: lastVerify, attempts: maxAttempts, mode: "draftFrame" };
      }
    }

    if (lastFailedFrame) {
      return {
        imagePath: lastFailedFrame.path,
        passed: false,
        verify: lastFailedFrame.verify,
        attempts: maxAttempts,
        videoPath: lastFailedFrame.videoPath,
        mode: "draftFrame",
      };
    }
    return {
      imagePath: null,
      passed: false,
      verify: lastVerify,
      attempts: maxAttempts,
      mode: "draftFrame",
      error: lastRenderError
        ? `草稿抽帧 ${maxAttempts} 版渲染均失败：${String(lastRenderError.message || lastRenderError).slice(0, 300)}`
        : `草稿抽帧 ${maxAttempts} 版均未通过视觉校验：${String(lastVerify.issues || "").slice(0, 300)}`,
    };
  }
,
  // 单个场景链首位置图合成（就位描述已完成）：绑定参考图 → H3/双轨合成 → 入库。
  // 可指定视频节点（videoNodeUrl）实现多机并行；nodeTag 用于事件日志区分渲染节点。
  async synthesizeChainPositionImage(job, item, { videoNodeUrl = null, nodeTag = "", visionReady }) {
    const { segment, visitName, labelBase, declaredCharacters, characterImages, sceneImage, described, positionLayout, positionText } = item;
    // 本链路内部一律用「访问标识」（第 2 次访问是「义体铺·第2次」）：中间产物（定场草稿）
    // 与任务日志才不会把同一场景的两次访问混成一张。
    const sceneName = String(visitName || item.sceneName || "").trim();
    // 本段开场的瞬间状态（眼态/表情）：位置图是开场画面的权威，不带这条就会画出"睁大眼睛、
    // 精神饱满"的常态脸，视频首帧跟着错（实测第 1 段该从朦胧里苏醒，画出来却是清醒睁眼）。
    const openingState = openingStateLine(segment);
    // 本段一次性道具（只在本段出现、没有单品图）：位置图必须按文字把它们画进该在的位置，
    // 而不是引用一张并不存在的单品图（用户 2026-09-15 定稿：该摆哪就画在哪）。
    const oneOffProps = oneOffPropsForSegment(job, segment);
    const boundRefs = declaredCharacters
      .map((name) => {
        const image = pickCharacterImage(
          characterImages,
          name,
          `${segment.storyText || ""} ${segment.globalNotes || ""}`,
        );
        return image ? { image, name } : null;
      })
      .filter(Boolean);
    for (const name of declaredCharacters) {
      if (boundRefs.some((entry) => entry.name === name)) continue;
      const label = String(described.roleBindings?.[name] || "").trim();
      if (!label) continue;
      const image =
        characterImages.find((entry) => String(entry.label || "").trim() === label) ||
        characterImages.find((entry) => entry.label && (entry.label.includes(label) || label.includes(entry.label)));
      if (image && !boundRefs.some((entry) => entry.id === image.id)) boundRefs.push({ image, name });
    }
    const placeable = Math.max(0, 5 - (sceneImage ? 1 : 0));
    // 缺角色参考图**不再降级合成**（用户 2026-09-15 定稿）：此前是"缺图角色靠布局文字描述出场 + 强制人工确认"，
    // 等于把"缺图"这件事画进画面、再让人眼去兜（用户原话：「默认降级是怎么回事」）。
    // 现在的口径只有两条路：要么补上素材（调用方在进这里之前会先自动补生成缺失的角色图），
    // 要么**如实抛错停任务**等人处理。抛错带 code，调用方（ensureChainPositionImages）按 missing_characters
    // 收尾——连图都不入库，免得一张"人不全"的位置图又去占确认门、又被人误当成可用定场图。
    if (boundRefs.length < Math.min(declaredCharacters.length, placeable)) {
      const missingRefs = declaredCharacters.filter((name) => !boundRefs.some((entry) => entry.name === name));
      const error = new Error(
        `场景「${sceneName}」链首人物 ${missingRefs.join("、")} 没有可用的角色参考图（缺素材要先补生成素材，不能降级按文字把人画进画面）`,
      );
      error.code = "missing_characters";
      throw error;
    }
    const placedRefs = boundRefs.slice(0, placeable);
    let layoutBrief = String(described.layoutBrief || "").trim();
    if (!layoutBrief) layoutBrief = positionText || extractSpatialBrief(segment.storyText || segment.summary || "");
    const checks = Array.isArray(described.checks) ? described.checks.map(String) : [];
    // 布局↔底图审计（合成前强制）：图中不存在的参照物以图为准剔除，矛盾交总控/人工，绝不静默硬合成
    const auditResult = await this.auditLayoutVsScene({
      job,
      sceneName,
      sceneImage,
      described,
      layoutBrief,
      tag: `场景「${sceneName}」${nodeTag}`,
      eventType: "chain_position",
      segmentIndex: (job.segments || []).indexOf(segment),
      segmentTitle: segment?.title || "",
    });
    let effectiveLayout = positionLayout;
    if (auditResult.anchorsRemoved && described?.layout) {
      effectiveLayout = normalizePositionLayout(described.layout, declaredCharacters);
    }
    // 就位描述缺人物时不落指纹（同开场）：残缺布局不能让下一次当成"没变化"复用
    if (effectiveLayout?.missing?.length) effectiveLayout = null;
    const fingerprint =
      effectiveLayout && sceneImage ? positionFingerprint(effectiveLayout, sceneImage.id) : null;
    if (job.cancelled) return { skipped: true };
    const synthesis = await this.runPositionPipeline(job, {
      settings: job.settings,
      signal: job.controller?.signal,
      sceneName,
      sceneImage,
      placedRefs,
      layoutBrief,
      checks,
      layout: effectiveLayout,
      visionReady,
      openingState,
      oneOffProps,
      videoNodeUrl,
      onEvent: (message) => this.addEvent(job, "chain_position", `「${sceneName}」${nodeTag}${message}`),
    });
    const passed = synthesis.passed;
    if (!passed) {
      // 不合格的图**不入库**（用户 2026-09-15 定稿）：以前会存成「…（校验未过）」并挂进图库，
      // 再被确认门弹给用户看 —— 等于把废图推给人凑合（用户原话：「质检都不通过的图片为啥还要给我看呢，
      // 直接重新抽就好了，抽不出来就找导演」）。现在只回报结论，由调用方按"重抽过、总控也问过"收尾；
      // 图片文件仍留在磁盘（generated/position/）供排查，但不进图库、不进段清单、不进任何门。
      return {
        image: null,
        passed: false,
        verify: synthesis.verify,
        attempts: synthesis.attempts,
        forceConfirm: auditResult.forceConfirm,
      };
    }
    const image = await addImage({
      filePath: synthesis.imagePath,
      originalName: `position_${Date.now()}.png`,
      label: labelBase,
      kind: "position",
      source: "generated",
      extra: effectiveLayout
        ? {
            positionLayout: effectiveLayout,
            positionFingerprint: fingerprint,
            positionSceneImageId: sceneImage?.id || null,
            positionRefLabels: placedRefs.map((entry) => `${entry.name}=${entry.image.label}`).join(";"),
            positionOpeningState: openingState || "",
            // 一次性道具的落位文字随图存档：驳回重做时没有 segment 可查，得靠它把道具按原样再画一遍
            positionOneOffProps: oneOffProps,
          }
        : null,
    });
    job.images = [...(job.images || []), image];
    return {
      image,
      passed: true,
      verify: synthesis.verify,
      attempts: synthesis.attempts,
      forceConfirm: auditResult.forceConfirm,
    };
  }
};
