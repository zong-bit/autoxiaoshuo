// 期7：从 chainValidation.js validateSegmentRender 拆出的「首轮过程/尾帧校验」段（逐字节搬运，mixin 到原型）。
// 返回校验结果与共享输入，调用方（validateSegmentRender）负责重试循环与总控兜底。
import path from "node:path";
import { cleanupProcessFrames, extractProcessFrames } from "../frames.js";
import { UPLOADS_DIR } from "../settings.js";
import { MAX_VISION_IMAGES } from "./comfy.js";
import { persistRelationAnchor } from "./io.js";
import { continuesFromPrevious } from "./chains.js";
import { validateSegmentProcess } from "./processCheck.js";
import { applyTailFrameRevision, validateTailFrame } from "./tailFrame.js";

export const chainValidationInitialMethods = {
  async runInitialSegmentChecks(ctx) {
    const {
      job, state, segment, next, previous, i, promptResult, isHardStart,
      noteValidationFailure, noteValidationSuccess,
    } = ctx;
    const tailVisionSources = job.images
      ? job.images
          .filter(
            (image) =>
              i === 0 ||
              (image.kind !== "startFrame" && image.kind !== "lastFrame"),
          )
          .slice(0, 4)
      : [];
    const tailVisionImages = tailVisionSources.map((image) =>
      path.join(UPLOADS_DIR, image.filename),
    );
    const tailVisionLabels = tailVisionSources.map(
      (image) => `${image.label || "参考图"}（${image.kind === "scene" ? "场景" : image.kind === "character" ? "角色" : "道具"}参考图）`,
    );
    const tailContextImages = [];
    const tailContextLabels = [];
    if (i === 0 && job.initialStartFramePath) {
      tailContextImages.push(job.initialStartFramePath);
      tailContextLabels.push("第一段起始帧（本段 0.00 秒首帧）");
    }
    if (state.lastFramePath) {
      tailContextImages.push(state.lastFramePath);
      tailContextLabels.push(i === 0 ? "本段（第一段）实际尾帧" : "上一段尾帧（本段起始的连续性依据）");
    }
    // 图片记忆：把上一段选出的记忆图（全景关系图 + 单人物位置图）全部作为连续性基准传入，
    // 让校验模型判断它们是否已过时（keepMemory）以及本段是否产出新的合格记忆帧（anchors/anchorUsable）。
    const relationAnchorEnabled =
      job.options.engine !== "demo" && job.settings.generation?.relationAnchor === true;
    if (relationAnchorEnabled && Array.isArray(state.relationAnchors) && state.relationAnchors.length) {
      for (const anchor of state.relationAnchors.slice(0, 3)) {
        tailContextImages.push(path.join(UPLOADS_DIR, anchor.filename));
        tailContextLabels.push(
          `上一段图片记忆（${
            anchor.memoryKind === "person"
              ? `单人物位置：${anchor.subjects?.join("、") || "单人"}`
              : "全景人物关系"
          }参考，用于判断是否过时，不是本段画面）`,
        );
      }
    }
    let tailValid = true;
    let processValid = true;
    let processFeedback = "";
    // 图片记忆跟踪：记录最近一次过程/尾帧校验结果与过程帧锚点拷贝，供重试循环结束后解析最终记忆。
    let lastProcessCheck = null;
    let lastTailCheck = null;
    let lastAnchorRecords = [];
    const previousStateText =
      i === 0
        ? "第一段起始帧"
        : isHardStart
          ? // 硬启动新场景（用户 2026-09-17 定稿）：本段与上一段毫无关系，0.00 秒首帧由自己重新摆的
            // 位置关系图承载（不接上一段尾帧），环境与空间都是新的。
            // 注意：换地点但人物接着演的"换场"不算硬启动（continuesFromPrevious 为真），那不叫链首。
            "本段为硬启动的新场景起点：与上一段毫无关系，0.00 秒首帧由本段自己重新摆的位置关系图承载（不是上一段尾帧），环境、空间、在场人物都可能是全新的"
          : previous?.tailFramePrediction ||
            previous?.nextStateSummary ||
            previous?.summary ||
            "上一段结尾状态未提供";
    const processCheckEnabled = Boolean(
      ctx.result.videoPath &&
        job.options.engine !== "demo" &&
        job.settings.generation?.validateProcess !== false,
    );
    const processTask = processCheckEnabled
      ? (async () => {
          let frameCtx = null;
          try {
            this.addEvent(job, "process_checking", `正在校验第 ${i + 1} 段过程画面…`);
            const segmentSeconds =
              Number(segment.durationSeconds) || job.options.defaultDuration || 10;
            frameCtx = await extractProcessFrames(ctx.result.videoPath, {
              // 每秒 1 帧抽帧，把每秒画面变化喂给视觉模型判断是否符合原文剧情走向
              intervalSeconds: 1,
              maxFrames: Math.min(MAX_VISION_IMAGES - 4, Math.max(1, Math.ceil(segmentSeconds))),
            });
            const check = await validateSegmentProcess({
              job,
              segment,
              frames: frameCtx.frames,
              promptBody: promptResult?.finalPrompt,
              settings: job.settings,
              visionImages: tailVisionImages,
              visionImageLabels: tailVisionLabels,
              contextImages: tailContextImages,
              contextImageLabels: tailContextLabels,
              signal: job.controller?.signal,
            });
            lastProcessCheck = check;
            let anchorRecord = null;
            let anchorRecords = [];
            if (relationAnchorEnabled && check.anchors?.length && frameCtx && frameCtx.frames.length) {
              const records = [];
              for (const anchorItem of check.anchors.slice(0, 3)) {
                const targetSec = Math.round(Number(anchorItem.sec));
                const anchorFrame = frameCtx.frames.find(
                  (frame) => Math.round(Number(frame.approxSeconds)) === targetSec,
                );
                if (!anchorFrame) continue;
                try {
                  const record = await persistRelationAnchor(
                    anchorFrame.path,
                    `人物关系记忆·第${i + 1}段·约${targetSec}s${anchorItem.kind === "person" ? "·单人" : ""}`,
                    { kind: anchorItem.kind, subjects: anchorItem.subjects, segmentIndex: i },
                  );
                  records.push(record);
                } catch (error) {
                  this.addEvent(
                    job,
                    "warning",
                    `图片记忆帧保存失败，跳过本段锚点：${error.message}`,
                  );
                }
              }
              anchorRecord = records[0] || null;
              anchorRecords = records;
            }
            return { check, anchorRecord, anchorRecords };
          } catch (error) {
            return { error };
          } finally {
            if (frameCtx) await cleanupProcessFrames(frameCtx.outDir);
          }
        })()
      : null;
    const tailCheckEnabled = Boolean(
      ctx.result.lastFramePath &&
        job.options.engine !== "demo" &&
        job.settings.generation?.validateTailFrame !== false,
    );
    const tailTask = tailCheckEnabled
      ? (async () => {
          try {
            this.addEvent(job, "tail_checking", `正在校验第 ${i + 1} 段尾帧逻辑…`);
            const check = await validateTailFrame({
              segment,
              tailFramePath: ctx.result.lastFramePath,
              settings: job.settings,
              visionImages: tailVisionImages,
              visionImageLabels: tailVisionLabels,
              contextImages: tailContextImages,
              contextImageLabels: tailContextLabels,
              previousStateText,
              promptBody: promptResult?.finalPrompt || "",
              signal: job.controller?.signal,
            });
            lastTailCheck = check;
            return { check };
          } catch (error) {
            return { error };
          }
        })()
      : null;
    const [processOutcome, tailOutcome] = await Promise.all([processTask, tailTask]);
    if (processOutcome?.check) {
      noteValidationSuccess();
      processValid = Boolean(processOutcome.check.ok);
      if (!processValid) {
        processFeedback = processOutcome.check.promptFeedback || processOutcome.check.issues || "";
      }
      const escalatedMark = processOutcome.check.escalated ? "（置信度不足，已由更强模型复核）" : "";
      this.addEvent(
        job,
        "process_validation",
        `第 ${i + 1} 段过程校验：${processValid ? "通过" : "未通过"}${escalatedMark}`,
        {
          ok: processValid,
          issues: processOutcome.check.issues || "",
          escalated: Boolean(processOutcome.check.escalated),
        },
      );
    } else if (processOutcome?.error) {
      // 请求异常＝这次过程校验**实际没跑成**，绝不能默认"通过"（尾帧分支 216-218 一直是这么兜的，
      // 过程分支此前漏了：校验服务一挂，过程画面无人把关却照常放行后续段）。
      // 保留 warning（noteValidationFailure 内部会发，不静默），同时把 processValid 置 false，
      // 让链循环按"校验未通过"停下；取消导致的 abort 会被 chainLoop 的取消判定识别，不会误报失败。
      noteValidationFailure(i + 1, "过程校验", processOutcome.error.message);
      processValid = false;
    }
    if (tailOutcome?.check) {
      noteValidationSuccess();
      tailValid = Boolean(tailOutcome.check.ok);
      applyTailFrameRevision(segment, tailOutcome.check, next, {
        nextContinues: continuesFromPrevious(job.segments || [], i + 1),
      });
      this.addEvent(
        job,
        "tail_validation",
        `第 ${i + 1} 段尾帧校验：${tailValid ? "通过" : "未通过"}`,
        {
          ok: tailValid,
          issues: tailOutcome.check.issues || "",
        },
      );
      if (Array.isArray(tailOutcome.check.actualEndingPositions) && tailOutcome.check.actualEndingPositions.length && next && continuesFromPrevious(job.segments || [], i + 1)) {
        this.addEvent(
          job,
          "tail_position_inherited",
          `第 ${i + 1} 段尾帧实际落位已提取，并作为第 ${i + 2} 段的起始站位继承`,
          { actualEndingPositions: tailOutcome.check.actualEndingPositions },
        );
      }
    } else if (tailOutcome?.error) {
      noteValidationFailure(i + 1, "尾帧校验", tailOutcome.error.message);
      tailValid = false;
    }
    return {
      tailVisionImages, tailVisionLabels, tailContextImages, tailContextLabels,
      relationAnchorEnabled, previousStateText,
      tailValid, processValid, processFeedback,
      lastProcessCheck, lastTailCheck, lastAnchorRecords,
      initialTailIssues: tailOutcome?.check?.issues || "",
    };
  },
};
