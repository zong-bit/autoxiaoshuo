// 期7：从 orchestration.js runNow 原位拆出的准备阶段（mixin 到原型，this 调用点零改动）。
// runPrepStages：分段/时长同步/台词归属/导演细化/道具汇总/缺失资产/A2-A7 Agent/剧本格式化。
// runSegmentWithRetries：单段渲染重试 + ComfyUI 断连等待 + 总控求助兜底。
import * as agent from "../agent.js";
import { runCastParse } from "../agents/castParse.js";
import { runCharacterStage } from "../agents/characters.js";
import { runImagePromptsStage } from "../agents/imagePrompts.js";
import { runPropsStage } from "../agents/props.js";
import { runScenesStage } from "../agents/scenes.js";
import { resolveScriptDisputes } from "../agents/script.js";
import { runSoundDesignStage } from "../agents/sound.js";
import { runStyleStage } from "../agents/style.js";
import { runTransitionsStage, refreshTransitionRoutes } from "../agents/transitions.js";
import { runValidationStage } from "../agents/validators.js";
import { defectsToFeedback } from "../handoffReview.js";
import { runContinuityQc, runDialogueQc } from "../segmentQc.js";
import { ensureStageState, setStageState } from "../pipeline/events.js";
import { applySegmentPatches } from "./segmentationMethods.js";
import { refreshSegmentImageRefs } from "./assets.js";
import { enrichModeOf, ENRICH_SKIP } from "./enrichSegments.js";
import { describeBasisChange, dialogueBasisFingerprint, dialogueBasisParts } from "./dialogueAttribution.js";
import { sleep, waitForComfyReady } from "./comfy.js";
import { isJobCancelled } from "./chainLoop.js";

export const orchestrationPrepMethods = {
  // 并发跑一批互不依赖的阶段。
  // 为什么要这个：LLM 并发上限（settings.llm.maxConcurrency，用户定稿 2）是**全局**闸门，
  // 但准备阶段原本是串行 await —— 同一时刻只有 1 个阶段在跑，也就只有 1 个请求在飞，
  // 上限 2 等于空着一半。把"数据上互不依赖"的阶段并起来，两个槽位才真正跑满。
  // 取消/失败联动：任一阶段真失败（_runAgentStage 会置 job.cancelled）或抛异常 →
  // 立刻掐断同批仍在飞的 LLM 请求，不让其余阶段白烧算力。
  async runStageBatch(job, label, tasks) {
    const list = tasks.filter(Boolean);
    if (!list.length) return [];
    const settled = await Promise.allSettled(
      list.map(async (task) => {
        if (job.cancelled || job.controller?.signal?.aborted) return { skipped: true };
        return task();
      }),
    );
    const failure = settled.find((r) => r.status === "rejected");
    if (failure || job.cancelled) {
      this.addEvent(job, "warning", `${label}：有阶段失败或任务被取消，本批其余阶段一并中止`);
      job.controller?.abort?.();
    }
    if (failure) throw failure.reason;
    return settled.map((r) => r.value);
  }
,
  async runPrepStages(job) {
      const isActionMigrate = job.options.pipeline === "actionMigrate" || job.options.actionMigrate === true;
      if (!job.segments) {
        if (isActionMigrate) {
          // 动作迁移模式：没有 segments 不应该发生（/api/action-migrate 已经塞好了），
          // 兜底跳过，让后续渲染循环直接用空 summary 跑
          this.addEvent(job, "segmented", "动作迁移：使用预设切段", { count: 0 });
        } else {
          this.addEvent(job, "segmenting", "正在自动分段…");
          // 期8方案二：A8 分段工程师阶段状态（segmentStory 内含 A1 骨架 + A8 薄分段）
          const segResult = await this._runAgentStage(job, "segment", "A8 视频分段", async () => {
            // 交接验收 → 打回责任方（A8/编剧）重做 → 内部会诊 → 只有团队解决不了才升级投资人。
            // 分段是下游一切的输入，错了会让场景设计、场景图、转场全线崩
            // （实测骨架地点「西区下水道」「回忆·出租屋」被 A8 吞掉，没有场景卡/场景图/转场）。
            const buildSegments = (rework = null) =>
              this.segmentStory(job, { skipEnrich: job.options.pipeline !== "minimal", rework });
            let produced = await buildSegments();
            if (job.cancelled || job.controller?.signal?.aborted) {
              return { ok: false, aborted: true, error: "已取消" };
            }
            const payload = this.segmentationHandoffPayload(job, produced);
            const review = await this.runHandoffGate({
              job,
              // 分段门同样带跨运行缺陷记忆（重启后重切时不必把上轮报过的缺陷再吵一遍）
              stageId: "segmentation",
              title: payload.title,
              criteria: payload.criteria,
              // 材料每轮重取：编剧可能被验收判责、定点重写了剧本，下一轮复核必须看新剧本
              materials: () => this.segmentationHandoffPayload(job, produced).materials,
              owners: payload.owners,
              // 本环节的定点修补写法（验收员要按它给 patch，否则给出无法落地的字段）
              patchGuide: payload.patchGuide,
              // 交付物每轮重新取：打回重切后要验的是新分段，不是旧分段
              deliverable: () => this.segmentationHandoffPayload(job, produced).deliverable,
              maxRounds: 2,
              onRedo: async (defects) => {
                // 1) **定点修补**：验收员给了"段号＋字段＋正确值"的（如"第3段 scene 应为回忆·出租屋"），
                //    就地改那一个字段，改完直接复核——不重切、不重认定界。这类问题本质是一次校对。
                //    此前不问青红皂白就把整批（最多 140 句）重切一遍，既慢又会把本来没问题的段落改坏
                //    （实测越修越坏：一个漏字 → 整批重切 → 又留缺口 → 被判"顺序错乱" → 会诊 → 停拍）。
                const patches = defects.flatMap((d) => d.patch || []);
                const patched = applySegmentPatches(produced, patches);
                // 2) **剧本责任**：判给「A5 编剧」的缺陷 → 交编剧定点重写对应场次（不是重跑整篇剧本），
                //    改完必须重切受影响的段落——分段是照旧剧本切的。这条链路此前根本不存在，
                //    所以"剧本漏了节拍"永远只能算在 A8 头上，A8 又不敢违背剧本自己补 → 反复打回修不完。
                const ownerIsWriter = (d) => /编剧/.test(String(d.owner || ""));
                const scriptDefects = defects.filter(ownerIsWriter);
                let scriptFixed = 0;
                if (scriptDefects.length) {
                  const res = await resolveScriptDisputes({
                    job,
                    settings: job.settings,
                    signal: job.controller.signal,
                    disputes: scriptDefects.map((d) => ({
                      stage: "A8 分段验收门",
                      problem: `${d.item}${d.fix ? `（验收要求：${d.fix}）` : ""}`,
                      sourceText: d.evidence || "",
                    })),
                    report: (type, message) => this.addEvent(job, type, `剧本商议｜${message}`),
                    persist: (j) => this.schedulePersist(j),
                  }).catch((error) => {
                    this.addEvent(
                      job,
                      "warning",
                      `剧本返回修失败（${String(error?.message || error).slice(0, 100)}），按现有剧本继续`,
                    );
                    return null;
                  });
                  scriptFixed = res?.scriptFixed || 0;
                  if (scriptFixed) {
                    this.addEvent(
                      job,
                      "status",
                      `验收把 ${scriptDefects.length} 条缺陷判给了编剧：已定点修正剧本 ${scriptFixed} 处，接下来重切受影响的段落`,
                    );
                  }
                }
                const contentDefects = defects.filter((d) => !(d.patch || []).length && !ownerIsWriter(d));
                if (patched) {
                  this.addEvent(
                    job,
                    "segmenting_progress",
                    `验收打回：就地修正 ${patched} 处字段问题（不重切，只复核）——${patches
                      .slice(0, 4)
                      .map((p) => `第${p.index}段 ${p.field}→${String(p.value).slice(0, 12)}`)
                      .join("、")}`,
                  );
                }
                // 字段级问题就地改完、剧本又没被判责 → 直接复核，一次重切都不用
                if (!contentDefects.length && !scriptFixed) return;
                // 3) 走到这里才有真东西要重切：内容级缺陷（节拍真丢、顺序真错），或剧本刚被改过
                //    （旧分段是照旧剧本切的，必须重切受影响段落）。
                //    定界是场记已核定的硬事实，**不再每轮作废重掷**——重掷会让边界每轮漂移
                //    （实测同一场次从[170-256]漂到[171-256]），"顺序错乱"这类报错就永远修不完。
                produced = await buildSegments({
                  feedback: defectsToFeedback(contentDefects.length ? contentDefects : scriptDefects),
                  defects: contentDefects,
                  previousSegments: produced,
                });
              },
            });
            if (job.cancelled || job.controller?.signal?.aborted) {
              return { ok: false, aborted: true, error: "已取消" };
            }
            // unverified＝验收服务不可用（已报警告，按现状接手），不能因此把任务判失败
            if (!review.accepted && !review.unverified) {
              return { ok: false, error: review.summary || "分段交接验收未通过" };
            }
            job.segments = produced;
            return { ok: true };
          });
          if (segResult?.aborted) return;
          this.addEvent(job, "segmented", `分段完成，共 ${(job.segments || []).length} 段`, {
            count: (job.segments || []).length,
          });
        }
      } else if (!isActionMigrate && job.options.engine !== "demo") {
        // 续跑/重跑：分段已存在，A8 标记 skipped（不重切，保留用户手改的段）
        ensureStageState(job, ["segment"]);
        if (job.pipeline?.stages?.segment?.status !== "done") {
          setStageState(job, "segment", { status: "skipped", reason: "复用已有分段" });
          this.addEvent(job, "pipeline", "segment → skipped", { stage: "segment", status: "skipped", title: "A8 视频分段", reason: "复用已有分段" });
        }
        // 时长同步：续跑/重跑时旧段可能带着过期 durationSeconds（改设置前分好的段），
        // 统一按当前 defaultDuration 刷新；手动延长过（manualDuration）的段保持原值不动。
        // 同时清掉旧 fitCheck，让容量检测按新时长重跑。
        const targetDuration = Number(job.options.defaultDuration) || 10;
        let durationSynced = 0;
        for (const segment of job.segments) {
          if (segment.manualDuration === true) continue;
          if (Number(segment.durationSeconds) !== targetDuration) {
            segment.durationSeconds = targetDuration;
            segment.fitCheck = null;
            durationSynced += 1;
          }
        }
        if (durationSynced) {
          this.addEvent(
            job,
            "status",
            `时长同步：${durationSynced} 个片段时长刷新为 ${targetDuration} 秒（以当前设置「每段视频时长」为准）`,
          );
        }
        const hasUnitRanges = job.segments.every(
          (segment) => Number(segment.startUnit) > 0,
        );
        if (!job.options.singleSegment && hasUnitRanges) {
          // 传场次区间：覆盖修复的"补缺段"要按区间取正确场景名，不能抄邻居（否则整段场景名被改坏）
          job.segments = this.repairSegmentCoverage(job.segments, job.story, job.registries?.sceneBoundaries || []);
        }
      }
      // A0 风格锚定：真实依赖只有「叙事骨架 + 分段」（读骨架的地点清单、读分段/角色表的角色名），
      // **不读 A12 台词归属、也不读 A13 导演细化的输出**。所以在这里先启动、不 await，让它与下面的
      // 「A12 → A13」这条链并行跑——enrich 自身是 limit=1 串行的，另一个 LLM 并发额度原先一直空着。
      // 要读风格圣经的阶段（A2/A3/A4/A5/A6/A7/A9/P1…）统一挂下面的 styleReady 闸门，
      // 不再在批前 await 一次（那样会把提前启动的东西又串回来）。
      // 异常先在启动处接住（避免后续提前 return/throw 时变成 unhandled rejection），真正的抛错留到闸门处。
      let styleTask = null;
      let styleError = null;
      if (!isActionMigrate && job.options.engine !== "demo" && job.segments.length) {
        // 注意：ensureStageState 会把 running 的阶段重置为 pending（服务重启语义），
        // 所以整条准备链只在**这里**调一次，且要**一次点全**——下面任何提前启动的阶段
        // 若之后又被 ensureStageState 扫到，就会被正在跑的时候打回 pending。
        ensureStageState(job, [
          "style", "characters", "props", "scenes", "sceneImages", "transitions",
          "script", "sound", "imagePrompts", "assets",
        ]);
        styleTask = this._runGatedAgentStage(job, "style", "A0 风格锚定", (rejectFeedback) =>
          runStyleStage({
            job,
            settings: job.settings,
            addEvent: (j, type, message) => this.addEvent(j, type, message),
            persist: (j) => this.schedulePersist(j),
            signal: job.controller.signal,
            rejectFeedback,
          }),
        ).then(
          (r) => r,
          (e) => {
            styleError = e;
            return null;
          },
        );
      }
      // ——— 与 A12/A13 并行的前置链：A2 → A4 →（A5 编剧 ‖ A7 声音 ‖ P1 场景图 → A6 转场）———
      // 为什么提前：这条链里**没有一环读 A13 的产出**——
      //   · A2 读骨架/分段/角色表/风格圣经；A4 再读 A2；A5 读骨架+A2+A4（压根不读 job.segments）；
      //   · A7 读 A12 归属好的 dialogueDetails + A2 + A4；
      //   · A6 读分段的 scene/timeSkip（A8 就写了，见 prompts/agents/segment.txt）+ A4 场景简报
      //     + P1 回填的 sceneRegistry.baseImageId。
      // 此前它们被 `await A12 → await A13` 这道串行屏障连带着锁在 A13 之后，而 A13 是 33 次串行
      // 调用（limit=1）——那整段时间第二个 LLM 额度是空转的。
      // 顺带说明「A5 编剧为什么排在最靠后」：它自己的启动条件是「A2+A4 齐」（所以写成 a4Task.then），
      // 而 a4Task 的定义位置在屏障之后 → 链尾被连带推到 A13 后面。这是连带效应、不是设计意图，
      // 代码里也没有任何"A5 要等 A13"的依赖。真正必须排在 A13 之后的只有 A3（它读 A13 汇总的 job.props）。
      const advancedPrep = !isActionMigrate && job.options.engine !== "demo" && job.segments.length;
      // 任一阶段真失败 → 立即 abort（掐断仍在飞的 LLM 请求），与 runStageBatch 的联动语义一致
      const failFast = (p) =>
        p.then(
          (v) => v,
          (e) => {
            job.controller?.abort?.();
            throw e;
          },
        );
      // 这些 task 要到最后的 runStageBatch 才被 await；中途若主流程先抛错（例如 A13 失败停拍），
      // 没挂处理器的 rejection 会变成 unhandled rejection（Node 默认直接崩进程），先挂个空 catch 兜住。
      const keepAlive = (p) => {
        p.catch(() => {});
        return p;
      };
      // A0 完成闸门：要读风格圣经的阶段都挂这里；A0 失败则抛出（与原先 await styleTask 处语义一致）
      const styleReady = styleTask
        ? styleTask.then(() => {
            if (styleError) throw styleError;
          })
        : Promise.resolve();
      // A12 / A13 完成闸门（deferred）：不改变启动时机，只给 A7 / A3 当"前置已满足"的信号。
      // 用 deferred 而不是把 A12/A13 包成 task，是为了不动那两段已经稳定的代码。
      let markDialogueDone = () => {};
      const dialogueDone = new Promise((resolve) => {
        markDialogueDone = resolve;
      });
      let markEnrichDone = () => {};
      const enrichDone = new Promise((resolve) => {
        markEnrichDone = resolve;
      });
      const assetsEnabled = job.settings.generation?.autoGenerateMissingAssets !== false;
      let a2Task = null;
      let a3Task = null;
      let a4Task = null;
      let a5Task = null;
      let a6Task = null;
      let a7Task = null;
      let a9Task = null;
      let p1Task = null;
      let p2Task = null;
      if (advancedPrep) {
        a2Task = keepAlive(
          failFast(
            styleReady.then(() =>
              this._runGatedAgentStage(job, "characters", "A2 角色注册", async (rejectFeedback) => {
                // 先让「演员统筹」用模型把用户手填的角色表原文读成结构化 cast（幂等，读不出来不阻断）。
                // 放在 A2 阶段内部：不新增 DAG 节点，流式输出仍落在 A2 卡片上（旧客户端也不会丢输出）。
                await runCastParse({
                  job,
                  settings: job.settings,
                  addEvent: (j, type, message) => this.addEvent(j, type, message),
                  signal: job.controller.signal,
                }).catch(() => {});
                return runCharacterStage({
                  job,
                  settings: job.settings,
                  addEvent: (j, type, message) => this.addEvent(j, type, message),
                  persist: (j) => this.schedulePersist(j),
                  signal: job.controller.signal,
                  rejectFeedback,
                });
              }),
            ),
          ),
        );
        // A4 只依赖 A2（不读道具表）→ A2 一完成就启动，不等 A3
        a4Task = keepAlive(
          failFast(
            a2Task.then(() =>
              this._runGatedAgentStage(job, "scenes", "A4 场景设计", (rejectFeedback) =>
                runScenesStage({
                  job,
                  settings: job.settings,
                  addEvent: (j, type, message) => this.addEvent(j, type, message),
                  persist: (j) => this.schedulePersist(j),
                  signal: job.controller.signal,
                  rejectFeedback,
                }),
              ),
            ),
          ),
        );
        // P1 场景图补全：只依赖 A4 的 baseImagePrompt（+A0），**必须早于 A6**——A6 正是靠它回填的
        // sceneRegistry.baseImageId 解析转场两侧的图片引用。此前把 P1 排在 A6 之后（注释理由写反了），
        // 结果 A6 永远拿到"一张都没图"，只能退回图片库 label 兜底，转场表的图引用基本是空的。
        p1Task = assetsEnabled
          ? keepAlive(
              failFast(
                a4Task.then(() =>
                  this._runStep(job, "sceneImages", "场景图补全 P1", () => this.ensureChainSceneImages(job)),
                ),
              ),
            )
          : Promise.resolve(null);
        // A5 编剧（内容定稿层）已整段移进「分段阶段」内部、A8 之前（骨架 →（剧本 ‖ 定界）→ 分段），
        // 因为 A8 要**主要参考剧本**切段；这里不再有它的任务。
        // A7 声音设计：要读 A12 归属好的 dialogueDetails（故挂 A12 闸门），但不读 A13。
        // 声线缺失/名字对不上**一律在 A7 内部降级放行**（兜底描述 + knownRisks + 警告），
        // 绝不返回 ok:false/degraded —— 那两个标志都会让 _runAgentStage 把阶段标 failed 并停拍，
        // 而声线描述只是提示词层的软约束（用户定稿：没有必要那么提前设计），不该冻住整条流水线。
        a7Task = keepAlive(
          failFast(
            Promise.all([a4Task, dialogueDone]).then(() =>
              this._runGatedAgentStage(job, "sound", "A7 声音设计", (rejectFeedback) =>
                runSoundDesignStage({
                  job,
                  settings: job.settings,
                  addEvent: (j, type, message) => this.addEvent(j, type, message),
                  persist: (j) => this.schedulePersist(j),
                  signal: job.controller.signal,
                  rejectFeedback,
                }),
              ),
            ),
          ),
        );
        // A6 转场设计：分段的 scene/timeSkip（A8）+ A4 场景简报 + P1 的图 id。
        // 不再等 A13：它在挑"上一场结尾"时优先用 A13 的尾帧摘要，取不到就退回分段原文。
        a6Task = keepAlive(
          failFast(
            Promise.all([a4Task, p1Task]).then(() =>
              this._runAgentStage(job, "transitions", "A6 转场设计", () =>
                runTransitionsStage({
                  job,
                  settings: job.settings,
                  addEvent: (j, type, message) => this.addEvent(j, type, message),
                  persist: (j) => this.schedulePersist(j),
                  signal: job.controller.signal,
                }),
              ),
            ),
          ),
        );
        // A3 道具注册：job.props 是从 A13 写的 segment.imagePrompts 汇总出来的 → 必须等 A13
        a3Task = keepAlive(
          failFast(
            Promise.all([styleReady, enrichDone]).then(() =>
              this._runGatedAgentStage(job, "props", "A3 道具注册", (rejectFeedback) =>
                runPropsStage({
                  job,
                  settings: job.settings,
                  addEvent: (j, type, message) => this.addEvent(j, type, message),
                  persist: (j) => this.schedulePersist(j),
                  signal: job.controller.signal,
                  rejectFeedback,
                }),
              ),
            ),
          ),
        );
        // A9 需要 A2+A3 两张注册表（缺图清单从角色表+道具表出）→ 两者都完成才启动
        a9Task = keepAlive(
          failFast(
            Promise.all([a2Task, a3Task]).then(() =>
              this._runGatedAgentStage(job, "imagePrompts", "A9 图片提示词师", (rejectFeedback) =>
                runImagePromptsStage({
                  job,
                  settings: job.settings,
                  addEvent: (j, type, message) => this.addEvent(j, type, message),
                  persist: (j) => this.schedulePersist(j),
                  signal: job.controller.signal,
                  rejectFeedback,
                }),
              ),
            ),
          ),
        );
        // P2 缺失资产出图：A9 定稿提示词后再生图（生图走 ComfyUI，不占 LLM 额度）
        p2Task = assetsEnabled
          ? keepAlive(
              failFast(
                a9Task.then(() =>
                  this._runStep(job, "assets", "缺失资产出图 P2", () => this.ensureMissingAssets(job, job.segments)),
                ),
              ),
            )
          : Promise.resolve(null);
      }
      // A8 分段时对剧本提的疑点（切段已按"异常时以原文为准"处理过，这里只把剧本记录改对）：
      // 走多轮商议（编剧 ↔ 下游，编剧连续两轮定不了才问导演），修完剧本再往下走。
      if (
        Array.isArray(job.scriptDisputes) &&
        job.scriptDisputes.length &&
        !job.cancelled &&
        !job.controller?.signal?.aborted
      ) {
        await resolveScriptDisputes({
          job,
          settings: job.settings,
          signal: job.controller.signal,
          disputes: job.scriptDisputes,
          report: (type, message) => this.addEvent(job, type, `剧本商议｜${message}`),
        }).catch((error) =>
          this.addEvent(
            job,
            "warning",
            `剧本商议失败（${String(error?.message || error).slice(0, 120)}），按现有剧本继续`,
          ),
        );
      }
      if (
        !isActionMigrate &&
        job.options.engine !== "demo" &&
        job.settings.generation?.dialogueLLMAttribution !== false
      ) {
        // 台词归属/质检这一相还没走完：A13 的"就绪条件"（见下面的 isReady）在此期间一律不成立。
        job.dialogueFinalized = false;
        // 先看**依据有没有变**（分段原文 + 剧本 + 角色表）。没变就复用上一轮的定稿，不再整体重判。
        // 为什么：归属是 LLM 逐段判定、不是确定性的，同一份输入两次跑结论会变；而任务每次启动/恢复
        // 都会把归属整体重置重判 —— 结果就是"台词归属来回横跳"，质检刚改对的错误重启后又犯一遍
        // （实测第16段「观澜是无实体角色应判 off」一夜被质检报了三次，每次都是"新的一轮"）。
        // 需要强制重判时走客户端「重新校验台词归属」按钮（它会作废本指纹）。
        const basisFingerprint = dialogueBasisFingerprint(job);
        const basisParts = dialogueBasisParts(job);
        const basisReusable =
          job.dialogueBasis?.finalized === true && job.dialogueBasis?.fingerprint === basisFingerprint;
        if (basisReusable) {
          this.addEvent(
            job,
            "dialogue_attribution",
            `台词归属依据未变（分段原文/剧本/角色表均无改动），复用上一轮已过质检的定稿，不再重判（共 ${job.segments.length} 段）`,
          );
          // 跳过不等于没跑：DAG 上这一相仍要显示 done，否则客户端会一直显示它在 pending/未跑
          this._markStage(job, "dialogue", "done", { finishedAt: new Date().toISOString(), title: "台词归属 A12" });
          job.dialogueFinalized = true;
        } else {
          // 依据变了（或上一轮没跑完）→ 重跑台词归属（含幻觉防护/原文校验）：存量脏数据（幻觉句、叙述碎片/子段重复）在此被清洗
          let resetCount = 0;
          for (const segment of job.segments) {
            if (segment.dialogueManual === true) continue;
            if (segment.dialogueLLMAttributed === true) {
              segment.dialogueLLMAttributed = false;
              resetCount += 1;
            }
          }
          if (resetCount) {
            this.addEvent(
              job,
              "dialogue_attribution",
              `任务启动：重置 ${resetCount} 个分段的台词归属标记，重新校验（${describeBasisChange(job.dialogueBasis?.parts, basisParts)}；上一轮定稿时间 ${job.dialogueBasis?.at || "无记录"}）`,
            );
          }
          await this._runStep(job, "dialogue", "台词归属 A12", async () => {
            await this.attributeDialogues(job, { signal: job.controller.signal });
            // 下游对剧本的疑点 → **先找编剧商议**（编剧也定不了 → 问导演）。
            // 用户定稿：剧本不是权威、可以被质疑，原文同样可以被质疑；两份参考摆在一起互相印证，
            // 不同角色从不同角度看才容易发现问题。放在台词质检之前做，让质检判的是修正后的剧本。
            if (job.scriptDisputes?.length && !job.cancelled && !job.controller?.signal?.aborted) {
              await resolveScriptDisputes({
                job,
                settings: job.settings,
                signal: job.controller.signal,
                disputes: job.scriptDisputes,
                report: (type, message) => this.addEvent(job, type, `剧本商议｜${message}`),
              }).catch((error) =>
                this.addEvent(
                  job,
                  "warning",
                  `剧本商议失败（${String(error?.message || error).slice(0, 120)}），按现有剧本继续`,
                ),
              );
            }
            // 台词归属质检（全片一次）：复核说话人与口型三分类，发现问题**直接给修正值**写回，
            // 再用修正后的结果复核一轮；两轮仍不过则交总控（导演）裁决——此前这一环完全没有质检。
            if (!job.cancelled && !job.controller?.signal?.aborted) {
              const qc = await runDialogueQc({
                job,
                settings: job.settings,
                signal: job.controller.signal,
                report: (type, message) => this.addEvent(job, type, `台词归属质检｜${message}`),
              });
              // 只有**导演也判定无法继续**（directorStopped）才收口；总控不可用时只报警告、继续任务。
              // 收口走集中判定：台词归属属"团队自己能再改"的内容问题 → 带风险放行（登记 knownRisks + warning），
              // 不再停拍把问题甩给投资人。
              if (qc.directorStopped) {
                await this.escalateOrRework(job, {
                  title: "台词归属质检 A12",
                  stage: "dialogue",
                  reason: `台词归属质检两轮修正后仍有 ${qc.issues.length} 处未解决，导演判定无法继续：\n${qc.issues
                    .map((it) => `第${it.index}段 ${it.problem}`)
                    .join("\n")}`,
                  items: qc.issues.map((it) => `第${it.index}段 ${it.problem}`),
                });
              }
            }
            return { ok: true };
          });
          // 这一相跑完才写"定稿指纹"：中途失败/取消（cancelled）时不写，
          // 下次启动照常重跑 —— 绝不能把"没跑完的归属"当成定稿复用。
          if (!job.cancelled && !job.controller?.signal?.aborted) {
            job.dialogueBasis = {
              fingerprint: dialogueBasisFingerprint(job),
              // 分项指纹随总指纹一起落盘：下次重判时由 describeBasisChange 点名"是哪一项变了"
              // （用户实测痛点：日志只说"重置 30 个分段"，看不出依据哪变了）
              parts: dialogueBasisParts(job),
              finalized: true,
              at: new Date().toISOString(),
            };
            // **立刻落盘**，不走 3 秒防抖（schedulePersist）：这一相刚跑完就被重启/杀掉时，
            // 防抖里的那次写盘根本来不及执行 —— 内存里的定稿指纹随之丢失，下次启动又整片重判。
            // 实测：今天 12:27 那轮 A12 跑完，落盘指纹却还是昨天 01:01 的，于是"一开始又重判台词确认"。
            await this.persistJob?.(job);
          }
        }
      }
      // 台词归属 + 剧本商议 + 台词归属质检这一相到此结束：标记"台词这层已经定稿、不会再用它变"，
      // A13 的就绪条件从这里开始放行（见下面 enrichSegments 的 isReady）。
      job.dialogueFinalized = true;
      // A12 完成 → 放行 A7 声音设计（它要读归属好的 dialogueDetails）
      markDialogueDone();
      if (
        !isActionMigrate &&
        job.options.engine !== "demo" &&
        job.options.pipeline !== "minimal" &&
        // "A13 这一步要不要跑"必须与 A13 内部"哪一段要跑"同一份判定（enrichModeOf），
        // 两处各写一套的后果：A8「导演剧本模式」的分段自带 shots + 尾帧，旧谓词判成"不用细化"
        // → 整个 A13 被跳过，这些段永远拿不到 lens/spaceType/performance/lighting（全片口径不统一）。
        // 注意**不能**拿 fitCheck == null 当"未细化"的判据：fitCheck 是「容量检测」的产物，
        // 而容量检测 2026-09-08 已按用户决策移除、该字段永远是 null → 每次启动都会判定需要细化、
        // 把 25 段全部重跑一遍，白烧一倍算力（用户 2026-09-10 报障：同一任务出现两轮完整导演细化）。
        job.segments.some(
          (segment) =>
            enrichModeOf(segment, {
              globalNotes: job.notes,
              sceneSpaces: job.registries?.sceneRegistry?.scenes || [],
              // 自由运镜判据之一（visualBible.cameraLanguage）：必须与 enrichSegments 内部同源，
              // 否则"要不要跑 A13"与"A13 内部哪段要跑"两处口径一漂，就会出现整段跳过/整段重跑。
              cameraLanguage: job.registries?.visualBible?.cameraLanguage || "",
            }) !== ENRICH_SKIP,
        )
      ) {
        this.addEvent(job, "enriching", "正在生成导演细化信息…");
        try {
          const enriched = await this._runStep(job, "enrich", "导演细化 A13", async () => {
            const result = await this.enrichSegments({
              segments: job.segments,
              story: job.story,
              globalNotes: job.notes,
              images: job.images,
              // 第二份参考：剧本场次（原文与剧本并列摆给 A13，有出入时它按 dispute 字段报出来）
              scriptScenes: job.registries?.scriptRegistry?.scenes || [],
              // A4 场景卡：R1 判场景空间类型（面积/层高）的唯一依据，R3 的空间红线要用它
              sceneSpaces: job.registries?.sceneRegistry?.scenes || [],
              // 全片场景清单：段级场景边界四字段只能逐字取用这份清单里的地点名（用户 2026-09-17 定稿）
              sceneNames: (job.registries?.sceneRegistry?.scenes || []).map((card) => card?.name),
              // 参考图清单的程序推导（见 assets.js 的 resolveSegmentImageRefs）要读注册表与旧口径道具表
              registries: job.registries,
              props: job.props,
              // 参考图真实预算：A13 用它做多角色超额预警（只报不裁；真裁剪仍在渲染期）
              maxRefImages: job.options?.maxRefImages,
              settings: job.settings,
              duration: job.options.defaultDuration,
              signal: job.controller.signal,
              // R2 某一路失败、或 R3 收口发现/修补了什么 → 写进任务日志（此前这类信息只有 console）
              onNotice: (message) => this.addEvent(job, "warning", message),
              // 就绪即派发（用户定稿 2026-09-13）：调度只看两条 —— ①输入条件 ②并发数量，
              // 两条都满足就启动，欠缺就每 10s 再看一次。
              // 这里 A13 的输入条件是"本段的台词归属 + 全片台词归属质检都已定稿"——
              // 质检是**整片一次**跑的、会直接改 speaker/mode，所以在它结束前任何段都不算定稿；
              // 只有"人工锁定的段 / 原文本就没有对白的段"可以不等。
              // 将来任何一个前提变成"部分就绪"（比如想让某些段先跑），改这一个判断即可，
              // 调度侧不用动。
              isReady: (segment) =>
                job.dialogueFinalized === true ||
                job.settings?.generation?.dialogueLLMAttribution === false ||
                segment?.dialogueManual === true ||
                !(Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails.length : 0),
              onWait: (segment, index) =>
                this.addEvent(
                  job,
                  "warning",
                  `导演细化 A13：第 ${index + 1} 段的台词归属/质检还没定稿，已等待超过 5 分钟，本段暂不启动（等待期间不占用 LLM 额度，其它就绪段照常跑）`,
                ),
              onProgress: (index, total) => {
                if (job.progress) job.progress.detail = `导演细化 ${Math.min(index + 1, total)}/${total} 段`;
                this.addEvent(job, "enriching", `导演细化 ${Math.min(index + 1, total)}/${total} 段`);
              },
            });
            if (Array.isArray(result) && !job.cancelled && !job.controller?.signal?.aborted) {
              job.segments = result;
              // 参考图清单**全段落定**（用户 2026-09-16 定稿）：A13 只对 full 模式的段重推清单，
              // 判 skip 的段（A8「导演剧本模式」自带 shots 骨架的那批）会一直带着 A8 清空的空清单
              // 走到渲染。这里统一按段重推一次（纯程序、幂等、不调 LLM），见 assets.js 的
              // refreshSegmentImageRefs 顶部事故记录。
              const refRefreshed = refreshSegmentImageRefs({
                segments: job.segments,
                registries: job.registries,
                props: job.props,
                images: job.images,
                // 推导过程中"用户必须知道"的事（如两处地点共用一张定场图）要写进任务日志，不许静默
                onNotice: (message) => this.addEvent(job, "warning", message),
              });
              if (refRefreshed.length) {
                this.addEvent(
                  job,
                  "status",
                  `参考图清单：按本段场景卡/出场角色/道具重推 ${refRefreshed.length} 段（第 ${refRefreshed.slice(0, 8).join("、")}${
                    refRefreshed.length > 8 ? " 等" : ""
                  } 段）`,
                );
              }
              // 转场卡的"三图链"也要在 A13 之后重算一遍：A6 排在 A13 之前跑，那一刻场景边界四字段
              // 还没生成（上一轮 A6 就是靠"场景名变了"粗判的），换场卡的起点/终点/切回来的场景会错。
              // 只刷新程序字段，LLM 设计的手法与衔接说明一个字不动。
              const routesRefreshed = await refreshTransitionRoutes(job, {
                persist: (target) => this.schedulePersist?.(target),
              }).catch((error) => {
                this.addEvent(job, "warning", `转场三图链刷新失败（不影响继续）：${String(error?.message || error).slice(0, 160)}`);
                return 0;
              });
              if (routesRefreshed) {
                this.addEvent(job, "status", `转场卡三图链：按导演细化定稿的场景边界刷新 ${routesRefreshed} 条`);
              }
              // A13 也拿了两份参考（原文 + 剧本）：它对剧本提出的疑点走同一套商议（编剧 → 导演）
              const enrichDisputes = result
                .map((segment, i) => ({ segmentIndex: i + 1, problem: segment?.scriptDispute }))
                .filter((item) => String(item.problem || "").trim());
              for (const segment of result) delete segment.scriptDispute;
              if (enrichDisputes.length) {
                await resolveScriptDisputes({
                  job,
                  settings: job.settings,
                  signal: job.controller.signal,
                  disputes: enrichDisputes.map((item) => ({ stage: "A13 导演细化", ...item })),
                  report: (type, message) => this.addEvent(job, type, `剧本商议｜${message}`),
                }).catch((error) =>
                  this.addEvent(
                    job,
                    "warning",
                    `剧本商议失败（${String(error?.message || error).slice(0, 120)}），按现有剧本继续`,
                  ),
                );
              }
              // 连贯性质检（全片一次）：把全部分段的紧凑摘要一次性交给逻辑审查模型，查跨段连贯
              // （上一段尾帧状态 vs 下一段开头站位）。发现问题**直接给修正值**写回，再复核一轮；
              // 两轮仍不过则交总控（导演）裁决——此前这一环完全没有质检。
              const qc = await runContinuityQc({
                job,
                settings: job.settings,
                signal: job.controller.signal,
                report: (type, message) => this.addEvent(job, type, `连贯性质检｜${message}`),
              });
              // 收口走集中判定（同 A12）：连贯性属"团队自己能再改"的内容问题 → 带风险放行，不停拍。
              if (qc.directorStopped) {
                await this.escalateOrRework(job, {
                  title: "导演细化连贯性质检 A13",
                  stage: "enrich",
                  reason: `导演细化连贯性质检两轮修正后仍有 ${qc.issues.length} 处未解决，导演判定无法继续：\n${qc.issues
                    .map((it) => `第${it.index}段 ${it.problem}`)
                    .join("\n")}`,
                  items: qc.issues.map((it) => `第${it.index}段 ${it.problem}`),
                });
              }
            }
            return result;
          });
          // 取消时 _runStep 返回 {ok:false,aborted:true} 而非数组——只能接受数组，防止把
          // 对象写进 job.segments（历史脏数据就是这么来的，客户端会直接崩）
          if (Array.isArray(enriched)) job.segments = enriched;
          if (job.cancelled || job.controller?.signal?.aborted) return;
        } catch (error) {
          // 导演细化（A13）整体失败：内部返工（阶段内已有重试/质检）已经用过，走到这里＝仍不达标。
          // 按集中判定收尾：导演细化属"团队自己能再改"的范畴 → **带风险放行**（登记 knownRisks + warning），
          // 后续阶段用未细化的分段继续跑出片；不再停拍把问题甩给投资人，也绝不静默（warning 必写）。
          await this.escalateOrRework(job, {
            title: "导演细化 A13",
            stage: "enrich",
            reason: `导演细化失败：${error?.message || error}`,
          });
        }
      }
      // 第三期：先把各段 imagePrompts 里的道具汇总成 job.props（供缺失清单与参考注入用）
      this.buildPropsFromSegments(job);
      // A13（+道具汇总）完成 → 放行 A3 道具注册（它读的 job.props 正是上面这行产出的）
      markEnrichDone();
      // 期8方案二：缺失资产生成挪到 A9 之后——角色/道具生图提示词先由注册表锚点定稿，
      // 再用定稿提示词生成参考图（原先在注册表前用细化雏形生图，A9 的高品质提示词永远轮不到）。
      // 期3：A0 风格锚定（已在上面与 A12/A13 并行启动，这里只收尾）+ A4 场景设计Agent——
      // 在批1 之前，产出 visualBible（全片风格圣经）与 sceneRegistry（场景卡）。必须在
      // ensureChainSceneImages 之前，场景图生成才能读到注册表里的 baseImagePrompt。
      // 两者失败均降级（不弄挂任务）：风格缺失→各段自行把握；场景缺失→回退逐段现写。
      if (advancedPrep) {
        // 提前启动的那条链在这里统一收口：任务本身早在 A12/A13 之前就已经在跑了，
        // 这里只是等全部落地（任一真失败 → runStageBatch 会 abort 并抛出）。
        await this.runStageBatch(
          job,
          "准备阶段（A2→A4→A5/A7/P1→A6 与 A12/A13 并行；A3→A9→P2 挂 A13 之后）",
          [a2Task, a3Task, a4Task, a9Task, a6Task, a5Task, a7Task, p2Task, p1Task].map((t) => () => t),
        );
      }
      // （A2/A4/A5/A7/P1/A6 已提到 A12/A13 之前启动：它们的真实依赖里没有 A13，
      //   原先被串行 await 挡在 A13 之后，让第二个 LLM 额度在 A13 的 33 次串行调用期间空转）
      // 期6：全链路自洽性终检——A2-A7 全部完成后跑一次，跨注册表引用一致性检查；
      // error 级最多重生成一轮（humanConfirmed 保护），残留问题落 stage 红标，绝不弄挂任务。
      if (!isActionMigrate && job.options.engine !== "demo" && job.segments.length) {
        try {
          await this._runStep(job, "validate", "全链路终检 P8", () =>
            runValidationStage({
              job,
              settings: job.settings,
              addEvent: (j2, type, message) => this.addEvent(job, type, `全链路校验｜${message}`),
              persist: (j) => this.schedulePersist(j),
              signal: job.controller.signal,
            }),
          );
        } catch (validationError) {
          this.addEvent(job, "warning", `全链路校验阶段异常（${validationError.message}），渲染按现有注册表继续`);
        }
      }
      // 期8方案二：A10 视频提示词师——提示词在渲染循环逐段生成（scenePromptGenerate），
      // 这里只声明阶段；running/done 由 buildPromptResult 与渲染收尾处翻转。
      if (!isActionMigrate && job.options.engine !== "demo") {
        ensureStageState(job, ["videoPrompts"]);
      }
      job.progress.total = Math.max(
        1,
        (job.options.singleSegment
          ? job.options.startIndex + 1
          : job.segments.length) - job.options.startIndex,
      );
  },
  async runSegmentWithRetries(job, segment, index, promptResult, worker, options = {}) {
    const fullAuto = job.options.fullAuto === true;
    const advancedPipeline = job.options.pipeline !== "minimal";
        const maxAttempts = fullAuto && advancedPipeline
          ? Math.max(1, Number(job.settings.generation?.maxSegmentRetries ?? 5) || 1)
          : 2;
        let lastError = null;
        let effectivePrompt = promptResult;
        // 引擎级不兼容的报错签名：这类失败跟提示词、画质都无关，原样重试只会再炸一遍
        // （实测第 2 段 5 连败 → 总控判无解 → 停拍）。多节点环境里尤其常见：某台机器上的
        // H3 插件没打"关键帧与参考共存"补丁，只要要接续就必然失败。
        //   payload patch could not be applied —— 该节点缺 H3 共存补丁
        //   context_latent is A but this clip is B —— 潜空间不能缩放（分辨率档不同）
        const engineIncompatible =
          /payload patch could not be applied|context_latent is .*but (this|the) clip is/i;
        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          // 每次重试前再判一次取消：重试间隔里（等 ComfyUI 恢复、sleep 5s、引擎降级 sleep 2s）
          // 用户可能已经点了停止，不判就会又提交一轮新渲染，白烧 GPU。
          if (job.cancelled || job.controller?.signal?.aborted) throw new Error("生成已取消");
          try {
            return await this.runSegment(job, segment, index, effectivePrompt, worker, options);
          } catch (error) {
            lastError = error;
            // 取消哨兵（abort 抛的"生成已取消"）不是"生成失败"：不再记 warning、不再进重试/求助流程。
            if (isJobCancelled(job, error)) throw error;
            this.addEvent(
              job,
              "warning",
              `第 ${index + 1} 段视频生成失败（第 ${attempt} 次）${worker?.suffix || ""}：${error.message}`,
            );
            // 引擎级不兼容 → 就地降级后再试：去掉"运动上下文接续"（上一段视频 + 潜空间），
            // 只保留首帧（上一段尾帧）作为参考。画面连续性略降，但片子能出，
            // 不用把 5 次重试全烧在一个注定失败的参数组合上，更不该因此停拍。
            if (engineIncompatible.test(String(error.message || "")) && effectivePrompt === promptResult) {
              effectivePrompt = {
                ...promptResult,
                refVideos: (promptResult.refVideos || []).filter((video) => video?.source !== "lastVideo"),
                contextLatentClipIndex: null,
              };
              this.addEvent(
                job,
                "warning",
                `该渲染节点不支持「运动上下文接续」（H3 共存补丁未安装或潜空间分辨率不匹配）：第 ${index + 1} 段降级为只按上一段尾帧接续，不再复用上一段视频/潜空间`,
              );
              job.knownRisks = [
                ...(job.knownRisks || []),
                {
                  stage: `渲染第 ${index + 1} 段`,
                  reason: "渲染节点不支持运动上下文接续（H3 共存补丁未安装），本段降级为仅首帧接续",
                  items: [String(error.message || "").slice(0, 200)],
                  at: new Date().toISOString(),
                },
              ];
              await sleep(2000);
              continue;
            }
            if (/fetch failed/.test(String(error.message || ""))) {
              this.addEvent(
                job,
                "warning",
                "ComfyUI 连接中断，正在等待服务恢复后自动重试…",
              );
              const ready = await waitForComfyReady(
                job.settings,
                job.controller.signal,
                180000,
                worker?.baseUrl,
              );
              if (!ready) {
                if (job.cancelled) throw error;
                throw new Error(`ComfyUI 长时间未恢复：${error.message}`);
              }
            }
            await sleep(5000);
          }
        }
        // 重试耗尽：求助总控拍板（未配置/求助失败返回 null 走原逻辑抛错，绝不阻塞）
        if (
          !job.cancelled &&
          !job.controller?.signal?.aborted &&
          agent.isAgentConfigured(job.settings) &&
          job.settings.agent?.consultOnFallback !== false
        ) {
          const consulted = await agent.agentConsult({
            job,
            settings: job.settings,
            kind: "segmentRender",
            materials: {
              // 统一约定：materials.segmentIndex 一律 0-based（buildContextBlock 显示时 +1）
              segmentIndex: index,
              segmentTitle: segment.title || "",
              question: `第 ${index + 1} 段连续 ${maxAttempts} 次生成失败（错误如上），请拍板：修提示词方向 / 放宽校验 / 降级放行（跳过本段）/ 停止任务？`,
              renderError: String(lastError?.message || lastError).slice(0, 300),
            },
            onEvent: (m) => this.addEvent(job, "agent", m),
          });
          const action = consulted?.decision?.action;
          if (action === "degrade" || action === "none") {
            // 总控判"无法解决"：走集中判定（渲染反复失败属团队自己能再改的范畴 → 带风险放行）。
            // 登记 knownRisks + warning 后仍抛错，让链循环按既有回溯/收口机制处理；不再直接停拍请示投资人。
            await this.escalateOrRework(job, {
              title: `第 ${index + 1} 段渲染`,
              stage: "render",
              reason: `第 ${index + 1} 段连续 ${maxAttempts} 次生成失败，总控判定无法解决`,
              items: [String(segment?.title || "")].filter(Boolean),
            });
          }
          // relax/promptFix/adjustLayout 或未获拍板：仍抛错让链循环走既有回溯；总控指令已记录，下次生成提示词会带上
        }
        throw lastError || new Error("视频生成失败");
  },
};
