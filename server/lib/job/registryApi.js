// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import { withLlmStream } from "../llm.js";
import { setStageState } from "../pipeline/events.js";
import { ensureRegistriesForJob } from "../registries/migrate.js";
import { isRegistryKind } from "../registries/schema.js";
import { syncRegistriesFromDisk, writeRegistry } from "../registries/store.js";

export const registryApiMethods = {
  // —— 多Agent流水线：注册表读写（期0基础设施）——
  // 读：先从磁盘同步（文件比快照新时以文件为准），再兜底推导旧任务，最后返回。
  async getRegistries(id) {
    const job = this.get(id);
    if (!job) return null;
    await syncRegistriesFromDisk(job);
    await ensureRegistriesForJob(job, { persist: (j) => this.schedulePersist(j) });
    return job.registries || {};
  }
,
  async getRegistry(id, kind) {
    if (!isRegistryKind(kind)) throw new Error(`未知注册表类型：${kind}`);
    const job = this.get(id);
    if (!job) return null;
    await syncRegistriesFromDisk(job);
    await ensureRegistriesForJob(job, { persist: (j) => this.schedulePersist(j) });
    return (job.registries && job.registries[kind]) || null;
  }
,
  // 写（人工审核节点/前端编辑）：归一化+双写，标记 humanConfirmed（人工改过的绝不被推导/重跑冲掉）。
  async setRegistry(id, kind, data, { humanConfirmed = true } = {}) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    const payload = humanConfirmed ? { ...data, humanConfirmed } : data;
    return writeRegistry(job, kind, payload, { persist: (j) => this.schedulePersist(j) });
  }
,
  // —— 非 Agent 的黑箱耗时步骤统一接线 ——
  // 这些步骤原本只在运行日志里刷文字（导演细化/台词归属/资产出图/场景图与位置图/校验…），
  // DAG 上完全看不见。用 _runStep 包一层后它们与 Agent 一样有 running/done/failed 状态，
  // 且同样注入流式上下文（点开节点就能看到该步骤正在说什么、想什么）。
  _streamCtx(job, stageId, title) {
    return {
      stage: stageId,
      title,
      emit: (piece) => {
        if (!piece || (!piece.content && !piece.reasoning)) return;
        try {
          this.emitEphemeral(job, "agent_stream", {
            stage: stageId,
            title,
            content: piece.content || "",
            reasoning: piece.reasoning || "",
          });
        } catch {
          // 推流失败不影响执行
        }
      },
    };
  }
,
  // 写阶段状态 +（状态发生变化时）发一条 pipeline 事件。用于渲染循环里高频更新的步骤，
  // 状态没变就不刷事件。extra 会合并进阶段状态（可存进度计数等）。
  _markStage(job, stageId, status, extra = {}) {
    if (!job.pipeline || typeof job.pipeline !== "object") job.pipeline = {};
    if (!job.pipeline.stages || typeof job.pipeline.stages !== "object") job.pipeline.stages = {};
    if (!job.pipeline.stages[stageId]) {
      job.pipeline.stages[stageId] = { status: "pending", attempts: 0 };
    }
    const prev = job.pipeline.stages[stageId].status;
    setStageState(job, stageId, { status, ...extra });
    if (prev !== status) {
      this.addEvent(job, "pipeline", `${stageId} → ${status}`, { stage: stageId, status, ...extra });
    }
  }
,
  // 黑箱步骤统一执行器：取消即跳过；成功后标 done；异常标 failed（默认上抛，由调用方决定
  // 是停任务还是继续），并全程注入流式上下文。
  async _runStep(job, stageId, title, fn, { rethrow = true } = {}) {
    if (job.cancelled || job.controller?.signal?.aborted) {
      this._markStage(job, stageId, "skipped", { reason: "任务已取消" });
      return { ok: false, aborted: true };
    }
    this._markStage(job, stageId, "running", { startedAt: new Date().toISOString(), title });
    try {
      const result = (await withLlmStream(this._streamCtx(job, stageId, title), () => fn())) || {};
      this._markStage(job, stageId, "done", { finishedAt: new Date().toISOString() });
      return result;
    } catch (error) {
      const aborted =
        job.cancelled === true ||
        job.controller?.signal?.aborted === true ||
        /已取消|任务已取消|aborted|cancel/i.test(String(error?.message || ""));
      if (aborted) {
        this._markStage(job, stageId, "skipped", { reason: "任务已取消" });
        return { ok: false, aborted: true };
      }
      this._markStage(job, stageId, "failed", {
        finishedAt: new Date().toISOString(),
        error: String(error?.message || error).slice(0, 300),
      });
      if (rethrow) throw error;
      return { ok: false, error: error?.message || String(error) };
    }
  }
,
  // 期3：Agent 阶段统一接线——写 DAG 状态（running→done/failed）+ pipeline 事件，
  // 供流水线面板可视化。阶段函数返回 { ok, degraded? }。
  // 收口走**集中判定**（escalation.js）：此前这里无条件停拍报警，等于把"内容不合格/模型判不过"这类
  // 团队自己能返工的问题直接甩给投资人（用户定稿：只有他能提供的外部输入才允许停拍）。
  // 现在只有"模型服务不可用/未配置/算力"这类外部故障才停拍请示；其余登记 knownRisks + warning 后继续，
  // 交给下游验收门/质检去打回返工或带风险放行（绝不静默）。
  async _runAgentStage(job, stageId, title, fn) {
    // 取消后不再启动新阶段（否则每个 Agent 在已取消的任务里继续白烧模型算力，阶段状态还显示 done）
    if (job.cancelled || job.controller?.signal?.aborted) {
      setStageState(job, stageId, { status: "skipped", finishedAt: new Date().toISOString() });
      this.addEvent(job, "pipeline", `${stageId} → skipped（任务已取消）`, { stage: stageId, status: "skipped", title });
      return { ok: false, aborted: true };
    }
    setStageState(job, stageId, { status: "running", startedAt: new Date().toISOString() });
    this.addEvent(job, "pipeline", `${stageId} → running`, { stage: stageId, status: "running", title });
    let result;
    try {
      // 注入流式上下文：本阶段内所有 LLM 调用的「正文/思考」增量都会经 SSE 推给前端，
      // 流水线面板点开该节点即可实时看到 Agent 在说什么、想什么
      result = (await withLlmStream(this._streamCtx(job, stageId, title), () => fn())) || {};
    } catch (error) {
      result = { ok: false, error: error?.message || String(error) };
    }
    // 任务被取消：不算失败，不报警。
    // 注意：Agent 在取消时通常返回 { ok:false, error:"已取消" } 而**不带** aborted 标志，
    // 只认 result.aborted 会把"用户主动停止"误判成"Agent 失败"、冻结任务并响报警音
    // （实测任务 06b14f21：点停止后任务被标 failed + agent_unsolved）。
    const aborted =
      result.aborted === true ||
      job.cancelled === true ||
      job.controller?.signal?.aborted === true ||
      /已取消|任务已取消|aborted|cancel/i.test(String(result.error || ""));
    if (aborted) {
      setStageState(job, stageId, { status: "skipped", finishedAt: new Date().toISOString() });
      this.addEvent(job, "pipeline", `${stageId} → skipped`, { stage: stageId, status: "skipped", title });
      return result;
    }
    if (result.ok === false || result.degraded) {
      const reason = String(result.error || `${title}输出不可用`).slice(0, 300);
      setStageState(job, stageId, {
        status: "failed",
        finishedAt: new Date().toISOString(),
        error: reason,
      });
      this.addEvent(job, "pipeline", `${stageId} → failed`, { stage: stageId, status: "failed", title });
      // 任一 Agent 阶段 ok:false 的**通用收口**：走集中判定（见本方法上方说明）。
      await this.escalateOrRework(job, {
        title,
        stage: stageId,
        reason: `${title}失败：${reason}`,
        error: reason,
      });
      return result;
    }
    setStageState(job, stageId, { status: "done", finishedAt: new Date().toISOString() });
    this.addEvent(job, "pipeline", `${stageId} → done`, { stage: stageId, status: "done", title });
    return result;
  }
};
