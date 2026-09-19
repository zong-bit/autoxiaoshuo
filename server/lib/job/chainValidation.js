// 期7：从 orchestration.js runChainBody 拆出的「过程/尾帧校验 + 重试 + 总控兜底」段（逐字节搬运，mixin 到原型）。
// 返回本段渲染后的可变状态；调用方负责 cursor 控制与 continue/break。
import * as agent from "../agent.js";
import { cleanupProcessFrames, extractProcessFrames } from "../frames.js";
import { MAX_VISION_IMAGES } from "./comfy.js";
import { persistRelationAnchor } from "./io.js";
import { continuesFromPrevious } from "./chains.js";
import { validateSegmentProcess } from "./processCheck.js";
import { applyTailFrameRevision, classifyTailMismatch, validateTailFrame } from "./tailFrame.js";

export const chainValidationMethods = {
  async validateSegmentRender(ctx) {
    const {
      job, chain, worker, state, segment, next, previous, i,
      continuityMode, promptResult, fastValidateOn, validationWorker,
      fullAuto, advancedPipeline, autoBacktrackBudget, backtrackFeedback,
      noteValidationFailure, noteValidationSuccess, isHardStart,
    } = ctx;
    let result = ctx.result;
    const initial = await this.runInitialSegmentChecks({
      job, state, segment, next, previous, i, promptResult, result, isHardStart,
      noteValidationFailure, noteValidationSuccess,
    });
    const {
      tailVisionImages, tailVisionLabels, tailContextImages, tailContextLabels,
      relationAnchorEnabled, previousStateText,
    } = initial;
    let { tailValid, processValid, processFeedback, lastProcessCheck, lastTailCheck, lastAnchorRecords } =
      initial;
    let latestTailIssues = initial.initialTailIssues;
    const maxTailRetries = Math.max(
      0,
      Number(job.settings.generation?.maxTailRetries ?? 2) || 0,
    );
    let tailAttempt = 0;
        // 极速验证：记录"最后通过的提示词"，校验通过后正式渲染用它（重试只重验不重正式）
        let activePromptResult = promptResult;
        while (
          (!tailValid || !processValid) &&
          result.lastFramePath &&
          job.options.engine !== "demo" &&
          (job.settings.generation?.validateTailFrame !== false ||
            job.settings.generation?.validateProcess !== false) &&
          tailAttempt < maxTailRetries
        ) {
          tailAttempt += 1;
          // 每轮重试先无条件落一行文字（用户 2026-09-18 报障：P6 跑起来没有任何输出）。
          // 此前只在"拿到尾帧诊断"或"过程校验留了 feedback"时才发事件（见下面的 tail_retry /
          // process_retry），而诊断调用本身失败时 diagnosis=null → 重写提示词那几分钟一个字都没有，
          // 卡片上还停在上一次的"正在校验…"，看起来就是卡死。
          this.addEvent(
            job,
            "check_retry",
            `第 ${i + 1} 段校验未通过，正在按问题重写提示词重试（第 ${tailAttempt}/${maxTailRetries} 次）…`,
          );
          let diagnosis = null;
          if (!tailValid) {
            try {
              diagnosis = await classifyTailMismatch({
                job,
                segment,
                tailFramePath: result.lastFramePath,
                previousTailFramePath: state.lastFramePath || job.initialStartFramePath,
                settings: job.settings,
                visionImages: tailVisionImages,
                visionImageLabels: tailVisionLabels,
                signal: job.controller?.signal,
              });
            } catch (diagnoseError) {
              this.addEvent(
                job,
                "warning",
                `第 ${i + 1} 段尾帧错误分析失败，改用通用重试反馈：${diagnoseError.message || ""}`,
              );
              diagnosis = null;
            }
          }
          let retryFeedback =
            diagnosis?.promptFeedback || diagnosis?.issues || "请增强尾帧约束，确保结尾画面与预描写一致。";
          if (processFeedback) {
            retryFeedback = `过程校验发现的问题：${processFeedback}。${retryFeedback}`;
            this.addEvent(
              job,
              "process_retry",
              `第 ${i + 1} 段过程校验未通过，已把过程问题并入重试提示词（第 ${tailAttempt} 次）`,
              { issues: processFeedback },
            );
            processFeedback = "";
          }
          if (diagnosis && !diagnosis.predictionCorrect && diagnosis.revisedTailFramePrediction) {
            segment.tailFramePrediction = diagnosis.revisedTailFramePrediction;
            if (diagnosis.revisedEndingPositions.length) {
              segment.endingPositions = diagnosis.revisedEndingPositions;
            }
            if (diagnosis.revisedNextStateSummary) {
              segment.nextStateSummary = diagnosis.revisedNextStateSummary;
            }
            if (next && continuesFromPrevious(job.segments || [], i + 1) && diagnosis.revisedEndingPositions.length) {
              next.characterPositions = diagnosis.revisedEndingPositions;
            }
            retryFeedback = `尾帧预描写已根据剧情修正为：${diagnosis.revisedTailFramePrediction}。请严格按新的尾帧预描写生成，并把人物位置、朝向、姿态落实到 detailed_description 的结尾。${
              diagnosis.promptFeedback ? `另外：${diagnosis.promptFeedback}` : ""
            }`;
            this.addEvent(
              job,
              "tail_prediction_revised",
              `第 ${i + 1} 段尾帧预描写已重新预测：${diagnosis.revisedTailFramePrediction}`,
              { revisedTailFramePrediction: diagnosis.revisedTailFramePrediction },
            );
          } else if (diagnosis) {
            this.addEvent(
              job,
              "tail_retry",
              `第 ${i + 1} 段预描写正确但画面未达到，正在强化提示词重新生成（第 ${tailAttempt} 次）`,
              { issues: diagnosis.issues || "" },
            );
          }
          const closeupFailText = `${latestTailIssues} ${diagnosis?.issues || ""} ${diagnosis?.promptFeedback || ""} ${retryFeedback}`;
          if (/特写|近景/.test(closeupFailText)) {
            retryFeedback = `尾帧景别违规整改（必须逐条执行，禁止只贴景别标签敷衍）：上一版尾帧是特写/近景（面部或头肩躯干占满画面）。①删除 summary 和 detailed_description 里所有"推进聚焦面部/聚焦双眼/聚焦表情"的收尾方向描述，summary 不得把推进聚焦面部写成最终落点；②面部特写（如剧情需要）移到段中，其后必须拉回或切出；③重新设计最后一个镜头：机位后退或侧移到能同时拍到主要人物膝盖以上或全身、以及至少一个环境参照物（门/墙/家具/道具/另一人物）的位置，用固定镜头或缓缓拉远收尾，写清人物入画范围和参照物在画面中的方位——只写"中景"但机位对着脸、聚焦面部细节视为违规。${retryFeedback}`;
            this.addEvent(
              job,
              "tail_retry",
              `第 ${i + 1} 段尾帧为特写/近景，重试提示词已注入构图重构指令`,
              { issues: latestTailIssues },
            );
          }
          // 打回重写必须带原始上下文（用户 2026-09-15 定稿）：把**上一版提示词全文**一起回传，
          // 让模型只改被点出的问题，而不是从零重写——否则没问题的镜头结构、台词、走位也会跟着变，
          // 每轮都是抽卡（用户原话：「他起码要知道怎么改吧，没有问题的地方保留啊」）。
          const prevPromptText = String(activePromptResult?.finalPrompt || job.currentPrompt || "").trim();
          if (prevPromptText) {
            retryFeedback = `上一版提示词（被本次尾帧校验打回）：\n"""\n${prevPromptText}\n"""\n\n${retryFeedback}\n\n修改要求：**只改被点出的问题**，其余镜头结构、时间码、台词原文、人物走位、机位、运镜、光线、声音与参考图编号与上一版逐字保留，不要重写没问题的部分。`;
          }
          try {
            const revisedPrompt = await this.generateScenePrompt(
              job,
              segment,
              previous,
              next,
              continuityMode,
              retryFeedback,
              state,
            );
            job.currentPrompt = revisedPrompt.finalPrompt;
            job.currentPromptConstraintsLength = revisedPrompt.constraintsLength || 0;
            job.currentRefs = revisedPrompt.refs;
            this.addEvent(job, "prompt_ready", "尾帧重试提示词已生成", {
              prompt: revisedPrompt.finalPrompt,
              mode: revisedPrompt.mode,
              refs: revisedPrompt.refs,
            });
            activePromptResult = revisedPrompt;
            // 极速验证：重试只跑极速验证渲染（pass="validate"），正式渲染在校验通过后统一进行
            result = await this.runSegment(
              job,
              segment,
              i,
              revisedPrompt,
              validationWorker,
              fastValidateOn ? { pass: "validate" } : {},
            );
            const ownSlot = job.results.findIndex((item) => item.segmentIndex === result.segmentIndex);
            if (ownSlot >= 0) job.results[ownSlot] = result;
            else job.results.push(result);
            const retryProcessTask =
              result.videoPath &&
                job.options.engine !== "demo" &&
                job.settings.generation?.validateProcess !== false
                ? (async () => {
                    let retryFrameCtx = null;
                    try {
                      const segSec = Number(segment.durationSeconds) || job.options.defaultDuration || 10;
                      retryFrameCtx = await extractProcessFrames(result.videoPath, {
                        // 每秒 1 帧抽帧，把每秒画面变化喂给视觉模型判断是否符合原文剧情走向
                        intervalSeconds: 1,
                        maxFrames: Math.min(MAX_VISION_IMAGES - 4, Math.max(1, Math.ceil(segSec))),
                      });
                      const check = await validateSegmentProcess({
                        job,
                        segment,
                        frames: retryFrameCtx.frames,
                        promptBody: revisedPrompt.finalPrompt,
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
                      if (relationAnchorEnabled && check.anchors?.length && retryFrameCtx && retryFrameCtx.frames.length) {
                        const records = [];
                        for (const anchorItem of check.anchors.slice(0, 3)) {
                          const targetSec = Math.round(Number(anchorItem.sec));
                          const anchorFrame = retryFrameCtx.frames.find(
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
                      if (retryFrameCtx) await cleanupProcessFrames(retryFrameCtx.outDir);
                    }
                  })()
                : null;
            this.addEvent(job, "tail_checking", `正在重试校验第 ${i + 1} 段尾帧逻辑…`);
            const retryTailTask = validateTailFrame({
              segment,
              tailFramePath: result.lastFramePath,
              settings: job.settings,
              visionImages: tailVisionImages,
              visionImageLabels: tailVisionLabels,
              contextImages: tailContextImages,
              contextImageLabels: tailContextLabels,
              previousStateText,
              // 重试验证的是 revisedPrompt 渲染出的新视频，必须用最后实际渲染的提示词，
              // 否则校验模型拿旧提示词核对新画面会误判"画面与提示词不符"
              promptBody: activePromptResult?.finalPrompt || "",
              signal: job.controller?.signal,
            }).then(
              (check) => {
                lastTailCheck = check;
                return { check };
              },
              (error) => ({ error }),
            );
            const [retryProcessOutcome, retryTailOutcome] = await Promise.all([
              retryProcessTask,
              retryTailTask,
            ]);
            if (retryProcessOutcome?.check) {
              noteValidationSuccess();
              processValid = Boolean(retryProcessOutcome.check.ok);
              if (!processValid) {
                processFeedback = retryProcessOutcome.check.promptFeedback || retryProcessOutcome.check.issues || "";
              }
              const retryEscalatedMark = retryProcessOutcome.check.escalated ? "（置信度不足，已由更强模型复核）" : "";
              this.addEvent(
                job,
                "process_validation",
                `第 ${i + 1} 段过程重试校验：${processValid ? "通过" : "仍未通过"}${retryEscalatedMark}`,
                {
                  ok: processValid,
                  issues: retryProcessOutcome.check.issues || "",
                  escalated: Boolean(retryProcessOutcome.check.escalated),
                },
              );
            } else if (retryProcessOutcome?.error) {
              noteValidationFailure(i + 1, "过程重试校验", retryProcessOutcome.error.message);
            }
            if (retryTailOutcome?.check) {
              noteValidationSuccess();
              tailValid = Boolean(retryTailOutcome.check.ok);
              if (!tailValid) {
                latestTailIssues = retryTailOutcome.check.issues || latestTailIssues;
              }
              applyTailFrameRevision(segment, retryTailOutcome.check, next, {
                nextContinues: continuesFromPrevious(job.segments || [], i + 1),
              });
              this.addEvent(
                job,
                "tail_validation",
                `第 ${i + 1} 段尾帧重试校验：${tailValid ? "通过" : "仍未通过"}`,
                { ok: tailValid, issues: retryTailOutcome.check.issues || "" },
              );
            } else if (retryTailOutcome?.error) {
              noteValidationFailure(i + 1, "尾帧重试校验", retryTailOutcome.error.message);
              tailValid = false;
            }
          } catch (retryError) {
            this.addEvent(
              job,
              "warning",
              `第 ${i + 1} 段尾帧重试失败，停止重试：${retryError.message || ""}`,
            );
            break;
          }
        }
        // 兜底点 2：极速验证反复重试仍未通过（重试次数耗尽）→ 求助总控拍板
        if (
          fastValidateOn &&
          (!tailValid || !processValid) &&
          !job.controller?.signal?.aborted &&
          agent.isAgentConfigured(job.settings) &&
          job.settings.agent?.consultOnFallback !== false
        ) {
          const consulted = await agent.agentConsult({
            job,
            settings: job.settings,
            kind: "validate",
            materials: {
              segmentIndex: i,
              segmentPublic: this.segmentPublic(segment, i),
              tailIssues: latestTailIssues || "",
              processFeedback: processFeedback || "",
              tailFramePath: result?.lastFramePath,
              promptBody: activePromptResult?.finalPrompt,
              maxAttempts: maxTailRetries,
            },
            onEvent: (m) => this.addEvent(job, "agent", `【总控】${m}`),
          });
          if (consulted?.decision?.action === "relax") {
            this.addEvent(job, "agent", "【总控】放宽校验，本段按通过处理");
            tailValid = true;
            processValid = true;
            if (result) result.agentRelaxed = true;
          } else if (consulted?.decision?.action === "promptFix" && activePromptResult) {
            // 有界重试一次：按总控修正方向重新生成提示词并再跑一轮极速验证
            this.addEvent(job, "agent", `【总控】按修正方向重试一次极速验证：${consulted.decision.detail}`);
            try {
              const revisedPrompt = await this.generateScenePrompt(
                job,
                segment,
                previous,
                next,
                continuityMode,
                `总控修正方向：${consulted.decision.detail}`,
                state,
              );
              job.currentPrompt = revisedPrompt.finalPrompt;
              job.currentPromptConstraintsLength = revisedPrompt.constraintsLength || 0;
              job.currentRefs = revisedPrompt.refs;
              activePromptResult = revisedPrompt;
              result = await this.runSegment(job, segment, i, revisedPrompt, validationWorker, { pass: "validate" });
              const ownSlot = job.results.findIndex((item) => item.segmentIndex === result.segmentIndex);
              if (ownSlot >= 0) job.results[ownSlot] = result;
              else job.results.push(result);
              let retryTail = true;
              let retryProcess = true;
              if (
                result.lastFramePath &&
                job.options.engine !== "demo" &&
                job.settings.generation?.validateTailFrame !== false
              ) {
                try {
                  const check = await validateTailFrame({
                    job,
                    segment,
                    tailFramePath: result.lastFramePath,
                    settings: job.settings,
                    visionImages: tailVisionImages,
                    visionImageLabels: tailVisionLabels,
                    contextImages: tailContextImages,
                    contextImageLabels: tailContextLabels,
                    previousStateText,
                    promptBody: revisedPrompt.finalPrompt,
                    signal: job.controller?.signal,
                  });
                  retryTail = Boolean(check.ok);
                  if (!check.ok) latestTailIssues = check.issues || latestTailIssues;
                } catch (error) {
                  // 校验服务本身异常 ≠ 视频没问题：以前这里吞掉异常按"通过"放行，
                  // 等于服务质量最差的时候完全不校验。改为按未通过处理，停下报警。
                  retryTail = false;
                  latestTailIssues = `尾帧校验服务不可用（${error?.message || error}），无法确认尾帧逻辑`;
                  this.addEvent(job, "warning", `第 ${i + 1} 段尾帧校验服务不可用（${error?.message || error}），按未通过处理`);
                }
              }
              if (
                result.videoPath &&
                job.options.engine !== "demo" &&
                job.settings.generation?.validateProcess !== false
              ) {
                let frameCtx = null;
                try {
                  const segSec = Number(segment.durationSeconds) || job.options.defaultDuration || 10;
                  frameCtx = await extractProcessFrames(result.videoPath, {
                    intervalSeconds: 1,
                    maxFrames: Math.min(MAX_VISION_IMAGES - 4, Math.max(1, Math.ceil(segSec))),
                  });
                  const check = await validateSegmentProcess({
                    job,
                    segment,
                    frames: frameCtx.frames,
                    promptBody: revisedPrompt.finalPrompt,
                    settings: job.settings,
                    visionImages: tailVisionImages,
                    visionImageLabels: tailVisionLabels,
                    contextImages: tailContextImages,
                    contextImageLabels: tailContextLabels,
                    signal: job.controller?.signal,
                  });
                  retryProcess = Boolean(check.ok);
                } catch (error) {
                  // 同上：校验服务异常不再静默当"通过"，按未通过处理停下报警。
                  retryProcess = false;
                  this.addEvent(job, "warning", `第 ${i + 1} 段过程校验服务不可用（${error?.message || error}），按未通过处理`);
                } finally {
                  if (frameCtx) await cleanupProcessFrames(frameCtx.outDir).catch(() => {});
                }
              }
              tailValid = retryTail;
              processValid = retryProcess;
              if (!tailValid || !processValid) {
                // 总控修正方向也试过一轮、仍不过：**带风险放行**——本段画面已渲染出来，接受它并继续。
                // 不再停拍请示投资人（校验反复失败属团队自己能再改的范畴，由集中判定归类）；
                // 放行后把两个标志置真，避免下游同一件事再挡一次门、重复登记。
                await this.escalateOrRework(job, {
                  title: `第 ${i + 1} 段极速验证`,
                  stage: "check",
                  reason: `第 ${i + 1} 段极速验证总控修正后仍未通过`,
                  items: [String(segment?.title || "")].filter(Boolean),
                });
                tailValid = true;
                processValid = true;
              }
            } catch (error) {
              if (job.agentStopped) throw error;
              // 重试过程本身出异常（内部问题）：登记风险后照旧上抛，由链循环的集中出口统一收尾——
              // 不再直接停拍请示投资人。
              await this.escalateOrRework(job, {
                title: `第 ${i + 1} 段极速验证`,
                stage: "check",
                reason: `第 ${i + 1} 段总控修正重试异常：${error.message}`,
                items: [String(segment?.title || "")].filter(Boolean),
              });
              throw error;
            }
          } else if (consulted?.decision?.action === "degrade" || consulted?.decision?.action === "none") {
            // 总控判定"无法解决"：**带风险放行**——本段的验证版已经渲染出来，接受它继续往下，
            // 不再停拍把问题甩给投资人（用户红线：渲染/校验反复失败属团队自己范畴）。
            await this.escalateOrRework(job, {
              title: `第 ${i + 1} 段极速验证`,
              stage: "check",
              reason: `第 ${i + 1} 段极速验证反复未过，总控判定无法解决`,
              items: [String(segment?.title || "")].filter(Boolean),
            });
            tailValid = true;
            processValid = true;
          }
        }
    return {
      result, activePromptResult, tailValid, processValid,
      lastProcessCheck, lastTailCheck, lastAnchorRecords,
      backtrackFeedback, autoBacktrackBudget, relationAnchorEnabled,
    };
  },
};
