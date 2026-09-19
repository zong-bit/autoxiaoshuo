// 期7：从 orchestration.js runNow 拆出的「单条场景链渲染主循环」（逐字节搬运，mixin 到原型）。
// shared 传入 runNow 作用域里的 fullAuto/advancedPipeline/workers，其余逻辑与原闭包一致。
import * as agent from "../agent.js";
import { ComfyClient } from "../comfy.js";
import { gpuGroupForUrl, gpuQueueStats } from "../gpuQueue.js";
import { withLlmStream } from "../llm.js";
import { continuesFromPrevious } from "./chains.js";

// 取消判定（照 registryApi.js:130-139 的既有范式）。为什么不只在调用点看 job.cancelled：
// ComfyUI 等待在 abort 时抛的是"生成已取消"这类**哨兵错误**，调用点上并不带 aborted 标志；
// 漏判的后果（实测任务 be5b17d8）＝用户自己点停止，取消哨兵被当成"后台正片渲染失败" →
// agentStopForUnsolved → 任务判 failed + 响报警音，"我点了停止"和"系统报错停了"再也分不开。
export function isJobCancelled(job, error) {
  if (error?.aborted === true) return true;
  if (job?.cancelled === true) return true;
  if (job?.controller?.signal?.aborted === true) return true;
  return /已取消|任务已取消|aborted|cancel/i.test(String(error?.message || error || ""));
}

export const chainLoopMethods = {
  // 等后台在途正片收尾（整片级队列）。调用点只有两处：
  // ① 回退重做前——旧正片完成后会覆盖重做段的新结果，必须先等在途的正片结束；
  // ② 整片所有场景链跑完后的收尾（在 orchestration.runNow 里调用）。
  // 刻意**不**在每条场景链末尾调用：那会让草稿链在每次场景切换处被正片按住等待，
  // 表现出来就是"草稿和正片串行"（用户 2026-09-15 反馈："不应该是草稿出草稿的吗"）。
  async drainPendingFinals(job, shared) {
    const pending = shared?.pendingFinals || [];
    if (!pending.length) return;
    this.addEvent(job, "status", `等待 ${pending.length} 个后台正片渲染完成…`);
    await Promise.allSettled(pending);
    pending.length = 0;
  },
  async runChainBody(job, chain, worker, shared) {
    const { fullAuto, advancedPipeline, workers } = shared;
    const isFirstChain = chain.start === job.options.startIndex;
    // 极速验证模式：本链各段先跑极速验证渲染→vLLM 校验→通过后再按正式档位生成正片；
    // 校验重试只重验不重正式，正式渲染每段只跑一次。
    const fastValidateOn =
      job.options.engine !== "demo" && job.settings.generation?.fastValidate === true;
    // 极速验证调度（2026-09-08 设计）：验证节点（默认本机 4080）优先跑验证，
    // 正片优先去其他节点（远程）；其他节点都忙且验证节点无积压时，验证节点也并发跑正片。
    // 验证渲染固定提交到设置的验证节点（一个跑验证、一个跑正片），正片节点动态选择。
    const validationWorker =
      fastValidateOn && this.resolveValidationWorker
        ? this.resolveValidationWorker(job, worker)
        : worker;
    // 正片节点选择：链节点≠验证节点 → 用链节点（验证已剥离给验证机）；
    // 链节点＝验证节点 → 有空闲的其他节点就去那台；都忙就留在验证节点排队
    // （GPU 队列 FIFO，正片自然排在验证后面，验证优先）。
    const pickFinalWorker = () => {
      if (!fastValidateOn) return worker;
      const vUrl = validationWorker?.baseUrl;
      if (!vUrl || worker.baseUrl !== vUrl) return worker;
      const stats = gpuQueueStats();
      const groupBusy = (url) => {
        const entry = stats.find((s) => s.group === gpuGroupForUrl(url));
        return Boolean(entry && (entry.running || entry.queued.length > 0));
      };
      const freeOther = workers.find(
        (w) => w.baseUrl !== vUrl && !groupBusy(w.baseUrl),
      );
      return freeOther || worker;
    };
    let autoBacktrackBudget = fullAuto && advancedPipeline
      ? Math.max(0, Number(job.settings.generation?.maxAutoBacktracks ?? 8) || 0)
      : 0;
    // 总控求助次数上限：回退预算耗尽后向总控 Agent 求助，最多采纳 3 次修正建议，防止反复求助空转
    let agentConsultRetries = 0;
    let backtrackFeedback = "";
    // 跨场景接续（用户 2026-09-15 定稿：转场进来的链首段也用上一场尾帧接续）：
    // 链首段的 0.00 秒首帧 = **上一段（上一场最后一段）的尾帧**。
    // 为什么需要：链首段不再建位置图了（chains.js positionGateNeeded：段上挂着转场过渡图就跳过），
    // 首帧来源就是这张尾帧——它连同 A6 的转场设计（fromScene 场景图 + 过渡图）把画面从上一场演到本场。
    // 为什么能从 job.results 直接取：场景链严格按段序串行跑（orchestration.js 的 parallel=false，
    // 就是为了保证"链首段拿得到上一段尾帧"），而且结果落盘，重启续跑同样成立（不依赖进程内状态）。
    // previous 仍保持 null——那是"上一段的文字状态"，跨场景不当作本段开场状态描述用；跨场景要交代的走转场设计。
    const carriedTail = isFirstChain
      ? null
      : job.results.find((item) => item.segmentIndex === chain.start) || null;
    const state = {
      lastFramePath: isFirstChain ? job.lastFramePath : carriedTail?.lastFramePath || null,
      lastFrameFileUrl: isFirstChain ? job.lastFrameFileUrl : carriedTail?.lastFrameUrl || null,
      lastVideoPath: isFirstChain ? job.lastVideoPath : carriedTail?.videoPath || null,
      lastVideoFileUrl: isFirstChain ? job.lastVideoFileUrl : carriedTail?.videoUrl || null,
      lastSegmentIndex: null,
    };
    let cursor = 0;
    let prefetched = null;
    // 正片并发调度（2026-09-09 用户决策）：验证节点与链渲染节点分开时，草稿校验通过
    // 即把正片渲染发射到后台（不阻塞草稿链，立即用草稿尾帧衔接下一段），整链草稿跑完
    // 再统一等正片收尾。每段正片的提示词/起始帧在草稿通过时已定死，正片间互不依赖。
    // 同一台节点时维持原串行（await 正片），避免正片排队挡死草稿链。
    const finalsParallel =
      fastValidateOn &&
      Boolean(validationWorker?.baseUrl) &&
      Boolean(worker?.baseUrl) &&
      String(validationWorker.baseUrl) !== String(worker.baseUrl);
    // 后台正片在途队列放在**整片级** shared 上（跨场景链共享）。用户定稿（2026-09-15）：
    // "草稿出草稿的"——草稿链要一路连着跑、正片在后台并发到底；只有回退重做与整片收尾才等正片。
    // 以前这两个数组是链内局部、收尾还写在每条场景链末尾，于是每换一次场景就把草稿链按在
    // 那里等正片渲染完，表现出来就是"草稿和正片串行"（用户反馈原话）。
    const pendingFinals = shared.pendingFinals || (shared.pendingFinals = []);
    const drainFinals = () => this.drainPendingFinals(job, shared);
    // 正片尾帧修复（高清放大）：方法体在 ./tailRepair.js（repairFinalTailFrame）
    // 校验服务（vLLM）健康哨兵：校验请求失败一律按"未通过"处理（不再静默当通过放行），
    // 连续 3 次失败额外升级为 error 提示检查服务。调用方必须紧接着把对应 valid 置 false。
    let validationFailureStreak = 0;
    const noteValidationFailure = (segmentNumber, stage, message) => {
      validationFailureStreak += 1;
      if (validationFailureStreak >= 3) {
        this.addEvent(
          job,
          "error",
          `校验服务连续 ${validationFailureStreak} 次请求失败（最近一次：第 ${segmentNumber} 段${stage}），画面质量校验实际未生效，请检查 vLLM 服务是否正常`,
        );
      } else {
        this.addEvent(job, "warning", `第 ${segmentNumber} 段${stage}请求失败，按未通过处理（不静默放行）：${message}`);
      }
      return false;
    };
    const noteValidationSuccess = () => {
      validationFailureStreak = 0;
    };
    while (cursor >= 0 && cursor < chain.indices.length && !job.cancelled) {
      const i = chain.indices[cursor];
      const segment = job.segments[i];
      job.currentSegmentIndex = i;
      if (job.progress) job.progress.detail = `渲染第 ${i + 1}/${job.segments.length} 段：${segment.title || ""}`;
      this.addEvent(job, "segment_started", `开始生成第 ${i + 1}/${job.segments.length} 段：${segment.title}${worker.suffix}`, {
        segment: this.segmentPublic(segment, i),
        worker: worker.name,
      });
    // 链内前后项取的是 **chain.indices 的相邻项**（链恒为连续区间，见 chains.js buildSceneChains）。
    const chainPrevIndex = cursor > 0 ? chain.indices[cursor - 1] : -1;
    const chainNextIndex = cursor < chain.indices.length - 1 ? chain.indices[cursor + 1] : -1;
    const next = chainNextIndex >= 0 ? job.segments[chainNextIndex] : null;
    const chainHead = cursor === 0;
    // 链首＝与上一段毫无关系的硬启动新场景（用户 2026-09-17 定稿）：它不要上一段的尾帧，
    // 0.00 秒首帧由自己重新摆的位置关系图承载（见 chains.js positionGateNeeded）。
    const isHardStart = chainHead && !isFirstChain && !continuesFromPrevious(job.segments, i);
    const previous = chainPrevIndex >= 0 ? job.segments[chainPrevIndex] : null;
    // 接续模式（continuityMode）：决定本段 0.00 秒首帧从哪来。
    //   start        = 用户给的第一段起始帧（渲染期排 <Picture 1>）；
    //   continuation = 上一段尾帧（+ 运动上下文）——**默认路径**：同场景继续、换地点但接着演、
    //                  段内换过场景（回忆/想象闪回）都走这条（用户 2026-09-17 定稿：不用尾帧会导致
    //                  人物关系跳变，"除非新片段跟上一个片段完全没有关系、硬启动新场景"）；
    //   null         = 没有可用首帧（硬启动新场景把首帧交给它自己的位置关系图、纯环境开场、
    //                  未开 useLastFrame 等）。
    const continuityMode =
      chainHead && isFirstChain && job.options.startIndex === 0 && Boolean(job.initialStartFramePath)
        ? "start"
        : job.options.useLastFrame && !isHardStart && Boolean(state.lastFramePath)
          ? "continuation"
          : null;
    const prefetchedData = prefetched ? await prefetched : null;
    prefetched = null;
    let promptResult = null;
    if (
      prefetchedData &&
      !backtrackFeedback &&
      prefetchedData.segmentIndex === i &&
      prefetchedData.continuityMode === continuityMode &&
      prefetchedData.stateFramePath === state.lastFramePath &&
      prefetchedData.predictionSnapshot === String(previous?.tailFramePrediction || "") &&
      prefetchedData.nextSummarySnapshot === String(previous?.nextStateSummary || "") &&
      prefetchedData.positionsSnapshot === JSON.stringify(segment.characterPositions || []) &&
      prefetchedData.relationAnchorSnapshot ===
        JSON.stringify(Array.isArray(state.relationAnchors) ? state.relationAnchors : null) &&
      prefetchedData.tailAnchorUsableSnapshot === (state.tailAnchorUsable === true)
    ) {
      promptResult = prefetchedData.promptResult;
      this.addEvent(job, "status", `第 ${i + 1} 段提示词已提前生成（与上一段校验并行）`);
    } else {
      promptResult = await this.generateScenePrompt(
        job,
        segment,
        previous,
        next,
        continuityMode,
        backtrackFeedback,
        state,
      );
    }
    backtrackFeedback = "";
    job.currentPrompt = promptResult.finalPrompt;
    job.currentPromptConstraintsLength = promptResult.constraintsLength || 0;
    job.currentRefs = promptResult.refs;
    this.addEvent(job, "prompt_ready", "提示词已生成", {
      prompt: promptResult.finalPrompt,
      mode: promptResult.mode,
      refs: promptResult.refs,
    });

    let result;
    try {
      // 极速验证：先用极速工作流渲染验证版（pass="validate"），校验通过后由下方
      // finalizeSegmentRender 按正式档位生成正片；关闭时维持原有单次渲染。
      result = await this.runSegmentWithRetries(
        job,
        segment,
        i,
        promptResult,
        validationWorker,
        fastValidateOn ? { pass: "validate" } : {},
      );
    } catch (error) {
      if (isJobCancelled(job, error)) break;
      if (fullAuto && autoBacktrackBudget > 0) {
        // 回退重做会使旧提示词的后台正片作废：先等所有在途正片结束，再回退，
        // 避免旧正片完成后覆盖重做段的新结果
        await drainFinals();
        autoBacktrackBudget -= 1;
        if (cursor > 0) {
          const prevResultIndex = job.results.findIndex(
            (item) => item.segmentIndex === i,
          );
          const prevResult =
            prevResultIndex >= 0 ? job.results[prevResultIndex] : null;
          state.lastFramePath = prevResult?.lastFramePath || job.initialStartFramePath;
          state.lastFrameFileUrl = prevResult?.lastFrameUrl || job.initialStartFrameUrl;
          state.lastVideoPath = prevResult?.videoPath || null;
          state.lastVideoFileUrl = prevResult?.videoUrl || null;
          state.lastSegmentIndex = prevResult?.segmentIndex || null;
          if (prevResultIndex >= 0) job.results.splice(prevResultIndex, 1);
          backtrackFeedback = `第 ${i + 1} 段（下一段）生成失败，怀疑第 ${i} 段尾帧或逻辑有问题。请重新生成本段，确保尾帧人物位置、朝向、姿态清晰可延续。`;
          this.addEvent(
            job,
            "auto_backtrack",
            `第 ${i + 1} 段视频生成连续失败，回退到第 ${i} 段重新生成`,
            { reason: error.message },
          );
          cursor -= 1;
          continue;
        } else {
          state.lastFramePath = job.initialStartFramePath;
          state.lastFrameFileUrl = job.initialStartFrameUrl;
          state.lastVideoPath = null;
          state.lastVideoFileUrl = null;
          state.lastSegmentIndex = null;
          backtrackFeedback = `第 ${chain.start + 1} 段视频生成失败：${error.message}。请重新检查本段起始画面、人物位置、朝向、接触关系和提示词逻辑，重新生成本段，直到尾帧可延续。`;
          this.addEvent(
            job,
            "auto_backtrack",
            `第 ${i + 1} 段视频生成连续失败，重新生成并检查逻辑`,
            { reason: error.message },
          );
          cursor = 0;
          continue;
        }
      }
      if (fullAuto && advancedPipeline) {
        // 用户定稿（2026-09-10）：回退预算耗尽后不再"跳过该段继续"——下一段会接续更早的画面，
        // 跨段连续性直接崩，等于白烧剩下的算力。改为求助总控 Agent 拍板：
        // 总控给出可执行的修正方向就带反馈重做一次；给不出（degrade/none/未配置）就停下报警。
        const consulted = await agent.agentConsult({
          job,
          settings: job.settings,
          kind: "renderFailure",
          materials: {
            segmentIndex: i,
            segmentTitle: String(segment?.title || ""),
            sceneName: String(segment?.scene || ""),
            error: String(error?.message || "").slice(0, 600),
            prompt: String(activePromptResult?.finalPrompt || "").slice(0, 800),
            question:
              "该段视频在自动回退预算耗尽后仍然渲染失败（现象如上）。请给方向：promptFix＝按你的修正建议改提示词重做；relax＝放宽约束重做；degrade/none＝停止任务交人工。",
          },
          onEvent: (m) => this.addEvent(job, "agent", m),
        });
        // 注意：决策动作必须用 agent.js 的 DEFAULT_ACTIONS 白名单取值
        // （relax / promptFix / adjustLayout / degrade / none）——normalizeDecision 会把白名单外的
        // 动作兜底成 degrade，所以此前写的 "adjustPrompt"/"retry" 永远匹配不上、只会一路走到停拍。
        // 同理修正建议只能读 decision.detail：normalizeDecision 只保留 action + detail，
        // 此前读的 promptHint/suggestion 恒为空，即便动作对上也不会重做。
        const action = consulted?.decision?.action;
        const hint = String(consulted?.decision?.detail || "").trim();
        if (
          (action === "promptFix" || action === "adjustLayout" || action === "relax") &&
          hint &&
          agentConsultRetries < 3
        ) {
          agentConsultRetries += 1;
          autoBacktrackBudget = 1;
          backtrackFeedback = `总控修正方向（${action}）：${hint}`;
          this.addEvent(
            job,
            "auto_backtrack",
            `第 ${i + 1} 段渲染反复失败，总控给出修正方向（${action}），按建议重做`,
            { reason: action },
          );
          continue;
        }
        // 内部返工到底（自动回退预算 + 总控修正方向都用尽）仍然渲染失败：**带风险放行**——
        // 登记 knownRisks + warning 后停掉本场景链（不再停拍请示投资人：这是渲染问题，团队自己能再改，
        // 只有"模型服务不可用/算力"这类外部故障才会被集中判定归到投资人）。
        await this.escalateOrRework(job, {
          title: `第 ${i + 1} 段渲染`,
          stage: "render",
          reason: `第 ${i + 1} 段渲染反复失败${worker.suffix}，总控判定无法解决：${String(error?.message || "").slice(0, 200)}`,
          items: [segment?.title || `第 ${i + 1} 段`],
        });
        break;
      }
      throw error;
    }
    if (job.cancelled) break;
    job.results.push(result);
    const nextCursor = cursor + 1;
    const nextChainIndex = nextCursor < chain.indices.length ? chain.indices[nextCursor] : null;
    if (
      nextChainIndex != null &&
      !job.cancelled &&
      job.options.engine !== "demo" &&
      job.options.useLastFrame &&
      result.lastFramePath &&
      // 极速验证模式下此刻 result 还是低清验证版，正式渲染会替换它，
      // 预取的尾帧快照必然与正式尾帧不匹配而被作废——跳过预取，避免白烧一次提示词生成
      !fastValidateOn
    ) {
      const prefetchSegment = job.segments[nextChainIndex];
      const prefetchNext =
        nextChainIndex + 1 < job.segments.length ? job.segments[nextChainIndex + 1] : null;
      const predictionSnapshot = String(segment.tailFramePrediction || "");
      const nextSummarySnapshot = String(segment.nextStateSummary || "");
      const positionsSnapshot = JSON.stringify(prefetchSegment.characterPositions || []);
      const relationAnchorSnapshot = JSON.stringify(
        Array.isArray(state.relationAnchors) ? state.relationAnchors : null,
      );
      const tailAnchorUsableSnapshot = state.tailAnchorUsable === true;
      const prefetchFramePath = result.lastFramePath;
      prefetched = this.generateScenePrompt(
        job,
        prefetchSegment,
        segment,
        prefetchNext,
        "continuation",
        "",
        {
          lastFramePath: result.lastFramePath,
          lastFrameFileUrl: result.lastFrameUrl,
          lastVideoPath: result.videoPath || null,
          lastVideoFileUrl: result.videoUrl || null,
          lastSegmentIndex: result.segmentIndex,
          // 图片记忆：预取时快照当前记忆库与尾帧全景信号；本段校验后若记忆更新，预取结果作废重生成
          relationAnchors: Array.isArray(state.relationAnchors) ? state.relationAnchors : null,
          tailAnchorUsable: state.tailAnchorUsable === true,
        },
      )
        .then((prefetchResult) => ({
          segmentIndex: nextChainIndex,
          promptResult: prefetchResult,
          continuityMode: "continuation",
          stateFramePath: prefetchFramePath,
          predictionSnapshot,
          nextSummarySnapshot,
          positionsSnapshot,
          relationAnchorSnapshot,
          tailAnchorUsableSnapshot,
        }))
        .catch(() => null);
    } else {
      prefetched = null;
    }
    let tailValid = true;
    let processValid = true;
    let lastProcessCheck = null;
    let lastTailCheck = null;
    let lastAnchorRecords = [];
    let activePromptResult = promptResult;
    let relationAnchorEnabled = false;
    // 画面校验阶段（尾帧逻辑 + 过程画面）：逐段跑，只在状态变化时刷事件（_markStage 内部已判重）
    this._markStage(job, "check", "running", {
      startedAt: job.pipeline?.stages?.check?.startedAt || new Date().toISOString(),
      title: "画面校验 P6",
      detail: `第 ${i + 1}/${job.segments.length} 段`,
    });
    // P6 校验期间也要有"思考文字"（用户 2026-09-18 报障：画面校验跑起来界面上没有任何输出，像卡住）。
    // 校验是多模态 LLM 调用（看首帧/尾帧/过程帧），一次几十秒到几分钟；此前这里是裸 await，
    // 没接流式上下文 → chatJson 拿不到 emit（见 llm.js 的 effectiveOnStream 回落），
    // 模型的思考/正文增量无处可去，卡片上只剩一行静态的"正在校验…"再无动静。
    // 沿用 _runStep/_runAgentStage 的既有机制（withLlmStream + _streamCtx）注入 check 阶段上下文：
    // 校验模型的思考与正文增量照常推到 P6 卡片（对校验判定逻辑零改动）。
    ({ result, activePromptResult, tailValid, processValid, lastProcessCheck, lastTailCheck, lastAnchorRecords, backtrackFeedback, autoBacktrackBudget, relationAnchorEnabled } =
      await withLlmStream(this._streamCtx(job, "check", "画面校验 P6"), () =>
        this.validateSegmentRender({
          job, chain, worker, state, segment, next, previous, i,
          continuityMode, promptResult, result, fastValidateOn, validationWorker,
          fullAuto, advancedPipeline, autoBacktrackBudget, backtrackFeedback,
          noteValidationFailure, noteValidationSuccess, isHardStart,
        })));
    // 极速验证：vLLM 校验通过后按正式档位生成正片（每段只正式渲染一次；验证视频已抽帧完毕可安全覆盖）。
    // 校验重试只跑极速验证（上面 while 内 pass="validate"），正式渲染用最后通过的提示词。
    if (fastValidateOn && tailValid && processValid && result?.isValidatePass) {
      const finalWorker = pickFinalWorker();
      // 正片渲染阶段：极速验证通过后按正式档位二次渲染（+ 尾帧高清修复）
      this._markStage(job, "finalize", "running", {
        startedAt: job.pipeline?.stages?.finalize?.startedAt || new Date().toISOString(),
        title: "正片渲染·尾帧修复 P7",
        detail: `第 ${i + 1}/${job.segments.length} 段`,
      });
      this.addEvent(
        job,
        "segment_started",
        finalsParallel
          ? `第 ${i + 1} 段极速验证通过，正片已发射后台渲染（${finalWorker?.name || "主渲染节点"}），草稿链继续下一段`
          : `第 ${i + 1} 段极速验证通过，正在按正式档位生成正片（${finalWorker?.name || "主渲染节点"}）${finalWorker?.suffix || ""}`,
        { segment: this.segmentPublic(segment, i), worker: finalWorker?.name || null },
      );
      if (finalsParallel) {
        // 发射式并发：不 await，草稿链立即用草稿尾帧衔接下一段；正片收尾在回调里做
        const draftResult = result;
        // 完成后从在途队列移除：队列长度要如实反映"还在渲染的正片数"（限流靠它判断）
        let finalTask = null;
        finalTask = this.runSegmentWithRetries(job, segment, i, activePromptResult, finalWorker, { pass: "final" })
          .then(async (finalResult) => {
            const slot = job.results.findIndex((item) => item.segmentIndex === finalResult.segmentIndex);
            if (slot >= 0) job.results[slot] = finalResult;
            else job.results.push(finalResult);
            await this.repairFinalTailFrame(job, finalResult, i + 1).catch(() => {});
            this.addEvent(job, "segment_rendered", `第 ${i + 1} 段正片已生成（正式档位·后台）`, {
              segmentIndex: i + 1,
            });
            await this.persistJob(job).catch(() => {});
          })
          .catch(async (finalError) => {
            // 用户点了停止 → 这是"取消收尾"，不是"正片渲染失败"：写 error + 停任务报警会把
            // "自己点停"直接判成任务失败（实测 be5b17d8 的假失败就是这么来的），只留一条状态说明。
            if (isJobCancelled(job, finalError)) {
              this.addEvent(job, "status", `第 ${i + 1} 段后台正片已停止：用户已取消`);
              return;
            }
            // 渲染重试已耗尽：**带风险放行**——保留已通过校验的验证版作为该段成片，登记 knownRisks + warning。
            // 不再"立即停任务报警"（用户红线：渲染失败是团队自己能再改的问题，不该甩给投资人；
            // 只有集中判定归到"模型服务不可用/算力"的外部故障才会停拍请示他）。
            this.addEvent(
              job,
              "warning",
              `第 ${i + 1} 段极速验证已通过，但后台正片渲染失败——保留验证版按已知风险放行：${finalError.message}`,
            );
            await this.escalateOrRework(job, {
              title: `第 ${i + 1} 段后台正片`,
              stage: "render",
              reason: `第 ${i + 1} 段后台正片渲染失败：${finalError.message}`,
              items: [segment?.title || `第 ${i + 1} 段`],
            });
          })
          .finally(() => {
            const slot = pendingFinals.indexOf(finalTask);
            if (slot >= 0) pendingFinals.splice(slot, 1);
          });
        pendingFinals.push(finalTask);
        result = draftResult;
        // 在途正片限流（用户 2026-09-15："草稿出草稿的"，但队列不能无限堆）：草稿链允许领先，
        // 到上限时只等**最早一条**正片完成再继续发射（不是等全部），草稿链仍基本连着走。
        // 为什么必须有上限：后段正片会排到 ComfyUI 队尾，排队时间一旦顶到 waitForHistory 的
        // 1 小时硬顶，就成了"ComfyUI 生成超时"——那一段白跑。上限默认 3，可调。
        const maxInflightFinals = Math.max(1, Number(job.settings?.generation?.maxInflightFinals) || 3);
        while (pendingFinals.length >= maxInflightFinals && !job.cancelled) {
          await Promise.race(pendingFinals).catch(() => {});
        }
      } else {
        try {
          result = await this.runSegmentWithRetries(job, segment, i, activePromptResult, finalWorker, { pass: "final" });
        } catch (finalError) {
          // 取消导致的正式档位渲染中断不算渲染失败：不写 error、不报警，抛给上层按"已取消"收尾。
          if (isJobCancelled(job, finalError)) {
            this.addEvent(job, "status", `第 ${i + 1} 段正式档位渲染已停止：用户已取消`);
            throw finalError;
          }
          // 验证已通过、正式渲染失败：问题出在正式档位渲染本身，记录后抛错交由上层失败兜底
          this.addEvent(
            job,
            "error",
            `第 ${i + 1} 段极速验证已通过，但正式档位渲染失败：${finalError.message}`,
          );
          throw finalError;
        }
        const finalSlot = job.results.findIndex((item) => item.segmentIndex === result.segmentIndex);
        if (finalSlot >= 0) job.results[finalSlot] = result;
        else job.results.push(result);
        this.addEvent(
          job,
          "segment_rendered",
          `第 ${i + 1} 段正片已生成（正式档位）`,
          { segmentIndex: i + 1 },
        );
      }
    }
    // 用户定稿（2026-09-10）：过程校验未通过必须停下。此前只检查尾帧（下方 else if (!tailValid)），
    // 过程崩坏（人物跳变/动作错乱/剧情不符）但尾帧恰好合格就被静默放行——这正是
    // "第 1 段过程校验 3 次未过、却照样继续生成第 2 段及之后"的根因。
    if (!processValid && isJobCancelled(job)) {
      // 取消后校验请求会被 abort（见 chainValidationInitial：请求异常一律置 processValid=false），
      // 那不是"画面崩坏"——按校验未过停拍报警＝把用户点停判成失败，只留状态说明直接收尾。
      this.addEvent(job, "status", `第 ${i + 1} 段过程校验中止：用户已取消`);
      return;
    }
    if (!processValid) {
      // 过程校验反复未过（重试已用尽）：不再"带风险放行"直接放过——先**归因**（提示词？参考图？剧情？
      // 分段？还是模型能力限制），再按归因**打回责任人重做并重跑本段**；只有归因→打回→重跑→内部大讨论
      // 全部走完仍无解时，才由 releaseInternalWithRisk 带风险放行（最后一档，见 failureAttribution.js）。
      const outcome = await this.escalateOrRework(job, {
        title: `第 ${i + 1} 段过程校验`,
        stage: "check",
        reason: `第 ${i + 1} 段过程校验反复未通过（重试已用尽）`,
        items: [segment?.title || `第 ${i + 1} 段`],
        // 归因要看本段产物与失败原文，判定才不是猜（issues＝过程校验报出的具体问题）
        segmentIndex: i,
        issues: [lastProcessCheck?.issues, lastProcessCheck?.promptFeedback].filter(Boolean).join("；"),
        prompt: activePromptResult?.finalPrompt || "",
      });
      // 归因把问题打回责任人并重写了本段产物 → **重跑本段**（不跳过该段、也不跳过该链）
      if (outcome?.restartSegment === true && !job.cancelled && !job.controller?.signal?.aborted) {
        const own = job.results.findIndex((item) => item.segmentIndex === i + 1);
        if (own >= 0) job.results.splice(own, 1);
        this.addEvent(job, "status", `第 ${i + 1} 段：按归因结论重跑本段（责任人已返工，不跳过该段）`);
        continue;
      }
    }
    await this.markReplayCameraEligible(job, i, tailValid && processValid);
    if (result.lastFramePath && job.options.engine !== "demo" && tailValid && !finalsParallel) {
      // 未开极速验证时没有正片二次渲染，但尾帧仍要高清放大修复——这一段同样耗时，纳入正片阶段
      this._markStage(job, "finalize", "running", {
        startedAt: job.pipeline?.stages?.finalize?.startedAt || new Date().toISOString(),
        title: "正片渲染·尾帧修复 P7",
        detail: `第 ${i + 1}/${job.segments.length} 段尾帧`,
      });
      await this.repairFinalTailFrame(job, result, i + 1);
    } else if (!tailValid) {
      // 取消（含取消导致的校验请求 abort）也会让尾帧校验"未通过"：这里同样不能停拍报警，
      // 否则用户点一次停止会收到"尾帧逻辑校验未通过"的假失败。
      if (isJobCancelled(job)) {
        this.addEvent(job, "status", `第 ${i + 1} 段尾帧校验中止：用户已取消`);
        return;
      }
      if (job.options.pipeline === "minimal") {
        this.addEvent(
          job,
          "error",
          `第 ${i + 1} 段尾帧逻辑校验未通过，已停止任务，避免在错误基础上继续生成`,
        );
        throw new Error(
          `第 ${i + 1} 段尾帧逻辑校验未通过，已停止任务，避免在错误基础上继续生成`,
        );
      }
      if (fullAuto && autoBacktrackBudget > 0) {
        // 同渲染失败回退：先等在途正片收尾，旧正片不会覆盖重做段的新结果
        await drainFinals();
        autoBacktrackBudget -= 1;
        if (cursor > 0) {
          const selfResultIndex = job.results.findIndex(
            (item) => item.segmentIndex === i + 1,
          );
          if (selfResultIndex >= 0) job.results.splice(selfResultIndex, 1);
          const prevResultIndex = job.results.findIndex(
            (item) => item.segmentIndex === i,
          );
          const prevResult =
            prevResultIndex >= 0 ? job.results[prevResultIndex] : null;
          state.lastFramePath = prevResult?.lastFramePath || job.initialStartFramePath;
          state.lastFrameFileUrl = prevResult?.lastFrameUrl || job.initialStartFrameUrl;
          state.lastVideoPath = prevResult?.videoPath || null;
          state.lastVideoFileUrl = prevResult?.videoUrl || null;
          state.lastSegmentIndex = prevResult?.segmentIndex || null;
          if (prevResultIndex >= 0) job.results.splice(prevResultIndex, 1);
          backtrackFeedback = `第 ${i + 1} 段（下一段）尾帧校验失败，怀疑第 ${i} 段尾帧有问题。请重新生成本段，确保尾帧人物位置、朝向、姿态清晰可延续，并给出可靠的 tailFramePrediction。`;
          this.addEvent(
            job,
            "auto_backtrack",
            `第 ${i + 1} 段尾帧连续未通过，回退到第 ${i} 段重新生成`,
            { reason: "全自动回溯" },
          );
          cursor -= 1;
          continue;
        } else {
          state.lastFramePath = job.initialStartFramePath;
          state.lastFrameFileUrl = job.initialStartFrameUrl;
          state.lastVideoPath = null;
          state.lastVideoFileUrl = null;
          state.lastSegmentIndex = null;
          backtrackFeedback = `第 ${chain.start + 1} 段尾帧校验失败。请重新检查本段起始画面、人物位置、朝向和接触关系，重新生成本段，并给出可靠的 tailFramePrediction。`;
          this.addEvent(
            job,
            "auto_backtrack",
            `第 ${i + 1} 段尾帧连续未通过，重新生成并检查逻辑`,
            { reason: "全自动回溯" },
          );
          cursor = 0;
          continue;
        }
      }
      // 尾帧反复校验未过（自动回退预算也用尽）：不再"带风险放行"直接往下——先归因（谁的问题），
      // 再打回责任人重做并重跑本段；归因→打回→重跑→内部大讨论全部走完仍无解才由最后一档收口。
      const outcome = await this.escalateOrRework(job, {
        title: `第 ${i + 1} 段尾帧校验`,
        stage: "check",
        reason: `第 ${i + 1} 段尾帧逻辑校验反复未通过（回退重试已用尽）`,
        items: [segment?.title || `第 ${i + 1} 段`],
        segmentIndex: i,
        issues: String(lastTailCheck?.issues || ""),
        prompt: activePromptResult?.finalPrompt || "",
      });
      if (outcome?.restartSegment === true && !job.cancelled && !job.controller?.signal?.aborted) {
        const own = job.results.findIndex((item) => item.segmentIndex === i + 1);
        if (own >= 0) job.results.splice(own, 1);
        this.addEvent(job, "status", `第 ${i + 1} 段：按归因结论重跑本段（责任人已返工，不跳过该段）`);
        continue;
      }
    }
    await this.updateRelationMemory({
      job, state, segment, next, result, i,
      relationAnchorEnabled, lastTailCheck, lastAnchorRecords, lastProcessCheck,
    });
    // 尾帧能否看全全员位置（供下一段决定是否启用记忆图兜底）：本段尾帧即下一段起始帧，
    // 若尾帧校验判定它是合格全景（能看到全员相对站位），下一段不需要记忆图占参考名额。
    state.tailAnchorUsable = lastTailCheck?.anchorUsable === true;
    if (result.lastFramePath) {
      state.lastFramePath = result.lastFramePath;
      state.lastFrameFileUrl = result.lastFrameUrl;
    }
    if (result.videoPath) {
      state.lastVideoPath = result.videoPath;
      state.lastVideoFileUrl = result.videoUrl;
      state.lastSegmentIndex = result.segmentIndex;
    }
    job.progress.current = Math.min(job.progress.total, job.results.length);
    this.addEvent(job, "segment_completed", `第 ${i + 1} 段完成${worker.suffix}`, {
      result: this.resultPublic(result),
      worker: worker.name,
    });
    try {
      await new ComfyClient(worker.baseUrl).freeMemory();
    } catch {
      // Cleanup is best-effort.
    }
    cursor += 1;
    }
    // 链末**不再**等后台正片（收尾挪到整片级，见 orchestration.runNow 里的 drainPendingFinals）：
    // 草稿链要一路跑到整片结束，正片在后台并发；每条链末都等一次会退化成"半串行"。
  },
};
