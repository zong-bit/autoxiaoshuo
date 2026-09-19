// 通用"阶段 + 交接验收门"执行器。
//
// 与 Agent 内部自查的区别：验收方是**下游/总负责人视角**，依据是原始材料（原文/骨架），
// 不合格就按责任角色把缺陷清单**打回该阶段重做**（重跑时带上缺陷清单，不是盲目重跑）；
// 反复不过走会诊，只有团队确实解决不了才升级投资人停拍（链路都在 runHandoffGate 里）。
//
// 此前只有 A8 分段与开拍前会签两道门、且打回逻辑是各自手写的；这里统一成一个入口，
// 各环节的验收标准/材料/被验收物查 stageGates.js 的配置表。
import { defectsToFeedback } from "../handoffReview.js";
import { createHash } from "node:crypto";
import { setStageState } from "../pipeline/events.js";
import { stageGateConfig } from "./stageGates.js";

// 交付物指纹：用来给"已通过验收的产物"打标（见下面的跳过逻辑）。
// 交付物是纯文本装配，逐字节一致 ⇒ 重新验收不可能得出不同结论（除了模型随机性），
// 重跑就是纯粹烧算力/烧电。
function hashArtifact(artifact) {
  return createHash("sha1").update(String(artifact ?? "")).digest("hex").slice(0, 16);
}

// 允许"入口直接跳过整个阶段"的阶段白名单（详见 _runGatedAgentStage 里的说明）：
// 产物是纯文本装配、阶段本体除了写自己的注册表没有别的副作用，产物没变时重跑没有任何意义。
const STAGE_REUSE_WHITELIST = new Set(["sound", "imagePrompts"]);

export const stageGateRunnerMethods = {
  // { job, stageId, title, runStage }；runStage(rejectFeedback, history) → { ok, skipped?, turn?, ... }
  // history＝累积的返工对话（真多轮）：上一轮验收提了什么 + 该角色上一轮交了什么。
  // 没有它，每轮打回都是"重新开庭"——模型看不到自己的上一版，容易反复横跳、重复犯错。
  // 没配门的阶段自动退化为普通 _runAgentStage（行为与改动前一致）
  async _runGatedAgentStage(job, stageId, title, runStage) {
    const gate = stageGateConfig(stageId, job);
    if (!gate) return this._runAgentStage(job, stageId, title, () => runStage(""));

    // —— 阶段本体复用：产物没变就别重跑（用户 2026-09-15：「重新开始这个又他妈开始 A7,A9 重复跑」）——
    // 当前产物指纹 == 上次通过验收时的指纹 ⇒ 产物逐字节没变，重跑只会得出同一份东西，
    // 白白烧一次完整 LLM 调用（实测 A7 声音设计、A9 图片提示词每次恢复都从头跑一遍）。
    // 此前这层指纹只用于**跳过后置验收**，阶段本体照样先跑完再说——顺序反了。
    // 例外：gateBlocked（上一轮打回、责任人还没改对）时不跳，必须重跑。
    //
    // 白名单只放"纯文本装配、本体无副作用"的阶段；其余阶段先不放开：它们的产物之外还可能带出
    // 参考图生成、注册表写入等副作用，跳过会丢东西，要逐个确认无副作用再往里加。
    if (STAGE_REUSE_WHITELIST.has(stageId)) {
      const prevState = job.pipeline?.stages?.[stageId];
      const verifiedHash = job.stageVerified?.[stageId]?.hash;
      // pending 也接受：服务重启时 ensureStageState 会把 running 重置成 pending，那是"假 pending"，
      // 不代表这个阶段没跑过（实测就是这个状态让判定失效、又白跑一遍）。
      const statusReusable = prevState?.status === "done" || prevState?.status === "pending";
      if (verifiedHash && statusReusable && !prevState?.gateBlocked) {
        try {
          const currentHash = hashArtifact(
            typeof gate.deliverable === "function" ? await gate.deliverable() : gate.deliverable,
          );
          if (currentHash === verifiedHash) {
            this.addEvent(
              job,
              "status",
              `${title}：产物与上次通过验收的版本完全一致，跳过重复执行（不再调一次 LLM）`,
            );
            return { ok: true, reused: true, skippedStage: true };
          }
        } catch {
          // 交付物读取异常就照常执行：复用判定只是省算力，不能把阶段卡住
        }
      }
    }

    return this._runAgentStage(job, stageId, title, async () => {
      let produced = await runStage("");
      if (job.cancelled || job.controller?.signal?.aborted) {
        return { ok: false, aborted: true, error: "已取消" };
      }
      // 阶段本身没产出（失败/跳过）时没有可验收的东西，直接按原结果返回；
      // 幂等复用（reused）或本轮没有新设计（designed === 0）时也没新东西可验，
      // 不必再花一次验收调用（省 token，也避免把用户手工确认过的内容反复挑刺）。
      //
      // 但有个洞：**上一轮门判过不过、责任人返工又没改对**的，注册表里留着的还是那份错误内容，
      // 恢复后就会因 designed===0 被静默跳过验收（实测：A4 街面卡返工 3 次没改对，
      // 恢复后跳过验收门，错的卡直接进了生图）。所以只要该阶段还挂着 gateBlocked 标记，
      // 即使本轮没新设计也必须重验，验过才清标记。
      const stageState = job.pipeline?.stages?.[stageId];
      const gateBlocked = stageState?.gateBlocked;
      if (produced?.skipped || produced?.ok === false) return produced;
      // —— 验收通过打标（产物指纹）——
      // 产物与**上次通过验收时逐字节一致** ⇒ 这次重验除了模型随机性以外不可能得出别的结论。
      // 用户实测："那些校验每次恢复任务都要重新跑……反复在同一件事上纠结，纯粹浪费算力和电"。
      // 所以命中打标就直接跳过；产物一变（哪怕一个字段）指纹就不匹配，照样重验。
      const artifactHash = hashArtifact(
        typeof gate.deliverable === "function" ? await gate.deliverable() : gate.deliverable,
      );
      const verifiedHash = stageId ? job.stageVerified?.[stageId]?.hash : null;
      const alreadyVerified = Boolean(verifiedHash) && verifiedHash === artifactHash;
      if ((produced?.reused === true || produced?.designed === 0) && !gateBlocked) {
        if (alreadyVerified) {
          this.addEvent(
            job,
            "status",
            `${gate.title}：产物与上次验收通过时一致（已打标），跳过复验`,
          );
        }
        return produced;
      }
      if (gateBlocked) {
        this.addEvent(
          job,
          "warning",
          `${gate.title}：上一轮验收未通过的问题仍在（本轮无新产出，按标记强制重验）`,
        );
      }

      const review = await this.runHandoffGate({
        job,
        // stageId：本门的跨运行缺陷记忆按它存档（重启后重进本门时能把上轮报过的缺陷带走）
        stageId,
        title: gate.title,
        criteria: gate.criteria,
        materials: gate.materials,
        owners: gate.owners,
        // 交付物每轮现取：打回重做后要验的是新产出
        deliverable: gate.deliverable,
        // 本环节的定点修补写法（可改字段 + 示例）；没配＝该环节不支持定点修补
        patchGuide: gate.patchGuide || "",
        // 已由程序校验过的项目：让验收员别再报（省下注意力给"只能靠人看的"）
        verifiedNotes: typeof gate.verifiedNotes === "function" ? gate.verifiedNotes(job) : gate.verifiedNotes || [],
        maxRounds: 2,
        // 验收人视角：A0 风格圣经由**导演**审定（其余环节走通用验收员）
        systemOverride: gate.systemOverride || "",
        // 对话线里"打回/放行"的发言角色：审 A0 的是导演，其余门是制片主任（验收员）
        reviewer: gate.reviewer || "REV",
        onRedo: async (defects) => {
          // **定点修补优先**：验收员给了"改哪一处、改成什么"的（如"第3场第2行台词应为…"）就地改掉，
          // 不重跑整条阶段——这类问题本质是一次校对，重跑一遍反而会把没问题的场次一起改坏。
          let remaining = defects || [];
          if (typeof gate.applyPatches === "function") {
            const res = await gate.applyPatches(job, remaining, { persist: (j) => this.schedulePersist(j) });
            if (res?.applied?.length) {
              this.addEvent(
                job,
                "status",
                `${gate.title}：定点修补 ${res.applied.length} 处字段（就地改，不重做整条）`,
              );
            }
            remaining = res?.remaining || remaining;
          }
          // 补丁全落地 → 没有要重做的东西，直接进下一轮复核（复核看的是改过的交付物）
          if (!remaining.length) return;
          const roles = [...new Set(remaining.map((d) => d.owner).filter(Boolean))].join("、") || "责任方";
          this.addEvent(job, "warning", `${gate.title}：不通过，打回 ${roles} 按缺陷清单重做`);
          // 注意：**故意不回放上一版产物**（此处曾把 produced.turn 作为 assistant 消息塞进历史）。
          // 依据 Contextual Drag（arXiv 2602.04288）：把失败的尝试放进上下文，会让后续生成**朝同构的错误偏移**，
          // 实测 10–20% 性能下降、严重的模型直接自我恶化。该角色要"改哪一处"的信息在缺陷清单里，
          // 要"现在是什么样"的信息在它自己的 user（现行版本）里 —— 回放旧稿只会把错误再喂一遍。
          produced = await runStage(defectsToFeedback(remaining));
        },
      });
      if (job.cancelled || job.controller?.signal?.aborted) {
        return { ok: false, aborted: true, error: "已取消" };
      }
      // unverified＝验收链路不可用（runHandoffGate 已报警告）：按现状接手，不能因此判任务失败
      if (!review.accepted && !review.unverified) {
        // 记下"这一关没过"——恢复后即使本轮无新产出，也要按这个标记强制重验（见上）
        setStageState(job, stageId, {
          gateBlocked: {
            at: new Date().toISOString(),
            blocking: review.blocking?.length ?? 0,
            summary: String(review.summary || "").slice(0, 200),
          },
        });
        return { ok: false, error: review.summary || `${gate.title}交接验收未通过` };
      }
      // 通过（含"带风险放行"）：清掉标记——已经放行/登记 knownRisks 的问题不该每次恢复都被反复重审
      if (job.pipeline?.stages?.[stageId]?.gateBlocked) delete job.pipeline.stages[stageId].gateBlocked;
      // 给这次通过验收的产物打标：记下它的指纹，下次恢复时产物没变就直接跳过复验（见上）
      if (stageId) {
        job.stageVerified = {
          ...(job.stageVerified || {}),
          [stageId]: {
            at: new Date().toISOString(),
            title: gate.title,
            hash: hashArtifact(
              typeof gate.deliverable === "function" ? await gate.deliverable() : gate.deliverable,
            ),
          },
        };
      }
      if (review.acceptedWithRisk) {
        this.addEvent(
          job,
          "warning",
          `${gate.title}：${review.stalled ? "返工停滞，带风险接手" : "会诊判定带风险接手"}，问题已登记 knownRisks（可在客户端查看）`,
        );
      }
      return { ok: true };
    });
  },
};
