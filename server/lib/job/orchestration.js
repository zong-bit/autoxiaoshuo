// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
// 链渲染主循环在 ./chainLoop.js（runChainBody），本文件只保留 runNow 调度。
import fs from "node:fs/promises";
import path from "node:path";
import { runTransitionsStage } from "../agents/transitions.js";
import { defectsToFeedback } from "../handoffReview.js";
import { formatUsage, formatUsageByStage, llmUsageDiff, llmUsageSnapshot } from "../llm.js";
import { extractGlobalNotes } from "../notes.js";
import { ensureStageState, setStageState } from "../pipeline/events.js";
import { serverInfoLine } from "../serverInfo.js";
import { UPLOADS_DIR, loadSettings } from "../settings.js";
import { annotateSceneVisits, buildSceneChains, sceneVisitNameOf } from "./chains.js";

export const orchestrationMethods = {
  // 任务 LLM 用量汇总：任务串行执行，所以"前后快照差值"就是这个任务自己的消耗。
  // 云端模型（如 DeepSeek 官方）按 token 计费，这一行直接告诉你这次烧了多少。
  reportLlmUsage(job, usageStart) {
    const usage = llmUsageDiff(usageStart, llmUsageSnapshot());
    const text = formatUsage(usage, {
      priceIn: Number(job.settings?.llm?.priceInputPerM || 0),
      priceOut: Number(job.settings?.llm?.priceOutputPerM || 0),
    });
    job.llmUsage = usage;
    if (!text) return;
    this.addEvent(job, "status", `LLM 用量｜${text}`);
    // 分阶段明细：一眼看出"骨架 / 分段 / 验收 / 细化"各烧多少，方便决定优化哪一环
    const byStage = formatUsageByStage(usage);
    if (byStage) this.addEvent(job, "status", `LLM 用量·分阶段｜${byStage}`);
  }
,
  async runNow(job) {
    const usageStart = llmUsageSnapshot();
    if (job.cancelled) {
      job.status = "cancelled";
      this.addEvent(job, "status", "任务已取消");
      return this.publicJob(job);
    }
    job.settings = await loadSettings();
    job.status = "running";
    this.addEvent(job, "status", `任务开始｜${serverInfoLine()}`);
    // 参考图剪枝：用户在资产面板删图后，旧分段/imageOrder 里冻结的 imageIds 仍指向已删文件，
    // 渲染时 ENOENT 反复重试全撞同一堵墙。启动时剔除文件已不存在的图片并同步清段内引用。
    try {
      const imagesBefore = job.images || [];
      const missingIds = new Set();
      for (const image of imagesBefore) {
        if (!image?.filename) continue;
        try {
          await fs.access(path.join(UPLOADS_DIR, image.filename));
        } catch {
          missingIds.add(String(image.id));
        }
      }
      if (missingIds.size) {
        const missingLabels = imagesBefore
          .filter((image) => missingIds.has(String(image.id)))
          .map((image) => image.label || image.id)
          .join("、");
        job.images = imagesBefore.filter((image) => !missingIds.has(String(image.id)));
        for (const segment of job.segments || []) {
          if (Array.isArray(segment.imageIds)) {
            segment.imageIds = segment.imageIds.filter((id) => !missingIds.has(String(id)));
          }
          if (segment.imageUsage) {
            for (const id of missingIds) delete segment.imageUsage[id];
          }
        }
        this.addEvent(
          job,
          "warning",
          `参考图剪枝：${missingIds.size} 张图已被删除但仍被引用（${missingLabels}），已从任务与分段引用中剔除；涉及段落将按剩余参考图重新选择`,
        );
      }
    } catch {
      // 剪枝失败不阻塞任务
    }
    try {
      if (job.options.hqFrom) {
        await this.runHqReplay(job);
        this.reportLlmUsage(job, usageStart);
        return await this.finalizeJob(job);
      }
      if (job.segments) {
        const extracted = extractGlobalNotes(job.story);
        job.notes = extracted.notes;
        job.story = extracted.cleanStory;
        job.segments = job.segments.map((segment) => ({
          ...segment,
          globalNotes: segment.globalNotes || job.notes,
        }));
      }
      await this.runPrepStages(job);
      const fullAuto = job.options.fullAuto === true;
      const advancedPipeline = job.options.pipeline !== "minimal";
      // 说明：标准模式不再做「容量检测→拆段」预检。分镜由在线强模型生成，其自身
      // 已按时长组织镜头；独立检测员模型判断不稳，会把一个连续镜头（如"惊愕→捂嘴→
      // 继续说"穿插）误拆成两段，破坏节奏。fitCheck 仅保留导演细化时的标注供参考。
      // 场景并发：按场景链调度（容量检测拆段已移除，见上方说明）
      // 拆段完成后、链调度前：补全各场景链的场景图与位置关系图（链首定场参考）
      if (
        !job.cancelled &&
        job.options.engine !== "demo" &&
        job.settings.generation?.autoGenerateMissingAssets !== false &&
        // P1 已在准备阶段（A6 之后）与 A5/A7 重叠跑过一次；ensureChainSceneImages 本身幂等，
        // 这里跳过只是避免重复_跑一遍阶段（actionMigrate 不走准备阶段，仍由这里兜底补图）
        job.pipeline?.stages?.sceneImages?.status !== "done"
      ) {
        await this._runStep(job, "sceneImages", "场景图补全 P1", () => this.ensureChainSceneImages(job));
      }
      // 转场落地（图对图）：拿前后两张场景图复核转场是否接得上，需要中间空间就生成过渡环境图，
      // 并挂人工确认门（投资人有图可看，只看画面像不像）。放在会签之前，让会签能连过渡图一起判。
      if (!job.cancelled && job.options.engine !== "demo" && job.segments.length) {
        await this._runStep(job, "transition", "转场落地·过渡图 P3", async () => {
          const pending = await this.ensureTransitionBridges(job);
          // 等人工看图拍板（未确认就停在这里，不往下烧算力）；点跳过则按两张场景图直接衔接
          if (pending.length) await this.settleTransitionGates(job);
          const attached = this.attachBridgeImagesToSegments(job);
          if (attached) {
            this.addEvent(job, "status", `过渡环境图已并入转场两侧段的参考图（${attached} 处引用）`);
          }
          return { ok: true, bridges: pending.length };
        });
      }
      // 开拍前会签（总负责人＝导演）：拿骨架/场景表/转场表/分段场次序列做总对账——
      // 前面每个角色只对自己那一环负责，只有这道门站在整片角度问"按这份场次表能不能拍"。
      // 不通过 → 按责任角色打回重做（转场 A6 重设计、场景图补全），仍不通过 → 停拍报警。
      if (!job.cancelled && job.options.engine !== "demo" && job.segments.length) {
        ensureStageState(job, ["director"]);
        await this._runStep(job, "director", "开拍前会签（导演）", async () => {
          const review = await this.runHandoffGate({
            job,
            stageId: "director",
            ...this.shootingPlanPayload(job),
            maxRounds: 2,
            // 会签的发言角色是**导演**本人（他自己签，不是制片主任代签）
            reviewer: "DIR",
            onRedo: async (defects) => {
              const owners = new Set((defects || []).map((d) => d.owner));
              if (owners.has("A6 转场指导")) {
                this.addEvent(job, "warning", "开拍前会签：打回 A6 转场指导，按缺陷清单重新设计转场（含过渡空间与空间对接关系）");
                // 缺陷清单必须交给 A6：否则只是原地重跑一遍，会签下一轮看到的是同样的设计
                const a6Defects = (defects || []).filter((d) => d.owner === "A6 转场指导");
                await this._runAgentStage(job, "transitions", "A6 转场设计", () =>
                  runTransitionsStage({
                    job,
                    settings: job.settings,
                    addEvent: (j, type, message) => this.addEvent(j, type, message),
                    persist: (j) => this.schedulePersist(j),
                    signal: job.controller.signal,
                    rejectFeedback: defectsToFeedback(a6Defects),
                  }),
                );
                // 转场重设计后重新做图级复核/过渡图（会签下一轮才看得到新转场）
                const pending = await this.ensureTransitionBridges(job);
                if (pending.length) await this.settleTransitionGates(job);
                this.attachBridgeImagesToSegments(job);
              }
              if (owners.has("A4 场景设计师") || owners.has("A8 分段工程师") || owners.has("A1 故事分析师")) {
                this.addEvent(job, "warning", "开拍前会签：补齐场景图（按场景注册表逐场景核对）");
                await this._runStep(job, "sceneImages", "场景图补全 P1", () => this.ensureChainSceneImages(job));
              }
            },
          });
          // 拍前会签＝多 Agent 对话的关键步骤之一（用户点名："各发己见讨论清楚"）：
          // 每个相关角色**自己用模型发言**（带自己的身份职责 + 刚交付的产物 + 别人产物要点 + 要签的
          // 拍摄计划要点），to=全体；随后导演再落一条会签裁决。发言失败自动降级、不挂任务（见 signOffShootingPlan）。
          // 它只增加对话记录，不改变会签的判定结果（下面照旧按 review 决定 ok/失败）。
          const plan = this.shootingPlanPayload(job);
          await this.signOffShootingPlan(job, {
            title: "开拍前会签（导演）",
            owners: plan.owners,
            defects: review.blocking || review.defects || [],
            accepted: review.accepted === true || review.unverified === true,
            summary: String(review.summary || "").slice(0, 200),
            refs: { stage: "director" },
            plan,
          });
          return review.accepted || review.unverified
            ? { ok: true }
            : { ok: false, error: review.summary || "开拍前会签不通过" };
        });
      }
      // 位置图/白膜门按「第几次访问」建，必须先标注再进位置图阶段
      // （否则同一场景的第二次访问会被当成第一次，沿用上一次访问的站位图）
      annotateSceneVisits(job.segments);
      // 开场白膜确认门：必须在 ensureChainSceneImages 之后——先补齐所有场景图/人物参考图，
      // 素材齐了才生成白膜并挂门确认（否则开场门拿不到第一段场景图，会错拿别的段的图）。
      // 功能被关闭（autoOpeningFrame=false）时**不再静默跳过**：那不是"没事发生"，而是全片 0.00 秒首帧
      // 都没人负责（每段开场只能按场景图自由发挥）→ 默认硬停报警，容错开关见 settings.allowNoOpeningFrame。
      if (!job.cancelled && job.options.engine !== "demo") {
        if (job.settings.generation?.autoOpeningFrame === false) {
          this.reportOpeningFrameDisabled(job);
        } else {
          if (job.options.startIndex === 0 && !job.initialStartFramePath) {
            await this._runStep(job, "position", "开场帧·位置图 P4", () => this.ensureOpeningFrame(job));
          }
          await this._runStep(job, "position", "开场帧·位置图 P4", () =>
            this.ensureChainPositionImages(job),
          );
        }
      }
      const chains = buildSceneChains(
        job.segments,
        job.options.startIndex,
        job.options.singleSegment,
        job.options.useLastFrame,
      );
      // 场景并发已按用户决策移除（2026-09-09）：并发会让新场景链抢在上一场景完成前开跑，
      // 链首段拿不到上一段尾帧做衔接参考，画面直接瞎编；还会引发参考图数量与
      // <Picture N> 编号错位（保险丝报错）。改为严格按段序串行：等确认门也排队等。
      const workers = await this.resolveRenderWorkers(job, 1);
      const parallel = false;
      const loopShared = {
        fullAuto,
        advancedPipeline,
        workers,
        // 后台正片在途队列（整片级，跨场景链共享）：草稿链一路连着跑，正片在后台并发；
        // 只有回退重做与整片收尾才等正片（用户 2026-09-15 定稿："草稿出草稿的"）
        pendingFinals: [],
      };
      this.addEvent(
        job,
        "chains_planned",
        `共 ${job.segments.length} 段，划分为 ${chains.length} 条场景链，按段序串行执行（保证跨场景尾帧衔接）`,
        { chains: chains.length, workers: workers.map((worker) => worker.name) },
      );
      const chainQueue = [...chains];
      // 场景链自己的确认门：链首场景挂了门（或开场门）就返回该门承诺，没有门返回 null。
      const chainGatePromise = (chain) => {
        const promises = job.positionGatePromises || {};
        // 用「访问标识」找门（第 2 次访问是「义体铺·第2次」），否则第二次访问会等到第一次那张图的门
        const gateKey = sceneVisitNameOf(job.segments?.[chain.start]) || "__opening";
        if (promises[gateKey]) return promises[gateKey];
        if (chain.start === (Number(job.options.startIndex) || 0) && promises.__opening) {
          return promises.__opening;
        }
        return null;
      };
      const runWorkerLoop = async (worker) => {
        while (chainQueue.length && !job.cancelled) {
          if (!parallel) {
            // 串行：严格按链序（即段序）执行，队头的链挂了确认门就等门，绝不跳序抢跑
            const chain = chainQueue.shift();
            const ownGate = chainGatePromise(chain);
            if (ownGate) {
              const decision = await ownGate;
              if (job.cancelled || decision?.action === "cancelled") break;
            }
            await this.runChainBody(job, chain, worker, loopShared);
            continue;
          }
          // 优先跑没有等确认门的链，被门的链留在队列里——等人工确认某场景时，
          // 空闲节点继续处理其他场景，不干等。
          let pickIndex = chainQueue.findIndex((chain) => !chainGatePromise(chain));
          let gateToWait = null;
          if (pickIndex < 0) {
            pickIndex = 0;
            gateToWait = chainGatePromise(chainQueue[0]);
            if (gateToWait) {
              const settled = await Promise.race(
                chainQueue.map((chain) => chainGatePromise(chain)).filter(Boolean),
              );
              if (job.cancelled || settled?.action === "cancelled") break;
              pickIndex = chainQueue.findIndex((chain) => !chainGatePromise(chain));
              if (pickIndex < 0) pickIndex = 0;
            }
          }
          const chain = chainQueue.splice(pickIndex, 1)[0];
          const ownGate = chainGatePromise(chain);
          if (ownGate) {
            const decision = await ownGate;
            if (job.cancelled || decision?.action === "cancelled") break;
          }
          if (parallel && chain.start > job.options.startIndex) {
            this.addEvent(
              job,
              "chain_started",
              `场景链并发启动：第 ${chain.start + 1}—${chain.indices[chain.indices.length - 1] + 1} 段（${worker.name}）`,
              { start: chain.start + 1, worker: worker.name },
            );
          }
          await this.runChainBody(job, chain, worker, loopShared);
        }
      };
      // 视频渲染阶段：整段渲染循环（逐段提示词 + ComfyUI 提交 + 校验 + 正片）都在这下面，
      // 用 _markStage 标 running，循环结束后统一落终态（循环内部只更新状态、不刷事件）。
      this._markStage(job, "render", "running", {
        startedAt: new Date().toISOString(),
        title: "视频渲染 P5",
      });
      await Promise.all(workers.map(runWorkerLoop));
      // 整片草稿链跑完，才统一等后台正片收尾（用户 2026-09-15 定稿：草稿一路出草稿、正片后台并发）。
      // 正片失败**不再在这里抛错整片失败**：失败点在链循环里当场登记 knownRisks + warning（带风险放行，
      // 保留已通过校验的验证版），任务照常出片——用户红线：这类问题属团队自己能再改的范畴，
      // 既不停拍请示投资人，也不为一段正片把整片判死。
      await this.drainPendingFinals(job, loopShared);
      // 期8方案二：渲染循环结束，A10 视频提示词师收尾（逐段生成完毕）
      if (job.pipeline?.stages?.videoPrompts?.status === "running") {
        setStageState(job, "videoPrompts", { status: "done", finishedAt: new Date().toISOString() });
        this.addEvent(job, "pipeline", "videoPrompts → done", { stage: "videoPrompts", status: "done", title: "A10 视频提示词师" });
      }
      // 渲染期各阶段收尾：正常跑完才落 done（任务被取消/失败时留给 catch 统一落 failed）
      if (!job.cancelled) {
        for (const id of ["render", "check", "finalize"]) {
          if (job.pipeline?.stages?.[id]?.status === "running") {
            this._markStage(job, id, "done", { finishedAt: new Date().toISOString() });
          }
        }
      }
      job.results.sort((a, b) => Number(a.segmentIndex || 0) - Number(b.segmentIndex || 0));
      // 失败停下（Agent 阶段失败报警）优先于取消：让前端明确显示"失败"而不是"已取消"，
      // 便于区分"自己点停"与"系统报错冻结"。
      if (job.agentStopped) {
        job.status = "failed";
        job.error = job.agentStopped.reason;
        this.addEvent(job, "error", job.agentStopped.reason);
      } else if (job.cancelled) {
        job.status = "cancelled";
        this.addEvent(job, "status", "任务已取消");
      } else {
        job.status = "completed";
        this.addEvent(job, "status", "全部片段生成完成", { count: job.results.length });
      }
    } catch (error) {
      // 任务异常结束：仍在 running 的阶段统一落 failed，避免 DAG 上永远转圈
      // （例如「视频渲染」中途抛错、「画面校验」未过停任务）。
      for (const [id, st] of Object.entries(job.pipeline?.stages || {})) {
        if (st?.status === "running") {
          setStageState(job, id, {
            status: "failed",
            finishedAt: new Date().toISOString(),
            error: String(error?.message || error).slice(0, 200),
          });
        }
      }
      if (job.agentStopped) {
        job.status = "failed";
        job.error = job.agentStopped.reason;
        this.addEvent(job, "error", job.agentStopped.reason);
      } else if (job.cancelled) {
        job.status = "cancelled";
        this.addEvent(job, "status", "任务已取消");
      } else {
        job.status = "failed";
        job.error = error.message;
        this.addEvent(job, "error", error.message, { stack: error.stack });
      }
    }
    // 无论成功/失败/取消都报一次用量：失败的任务往往最需要知道"已经烧掉多少"
    this.reportLlmUsage(job, usageStart);
    return await this.finalizeJob(job);
  }
};
