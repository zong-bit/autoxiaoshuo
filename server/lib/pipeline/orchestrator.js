// 轻量流水线编排器（选型结论：不引入 LangGraph/CrewAI 等外部框架，见 docs 方案 §2.1）。
// 职责：阶段声明（依赖图）→ 拓扑分批调度（无依赖关系的阶段并行）→ 每阶段重试/降级
// → 状态 checkpoint 到 job.pipeline（断点恢复：done 的阶段不重跑）→ 人工审核门。
// 阶段函数本身（怎么调 LLM/写注册表）不归这里管，见 server/lib/agents/*。

import { STAGE_STATUS, ensureStageState, setStageState } from "./events.js";
import { runStageWithRetry } from "./retry.js";

// stages: [{ id, title, dependsOn: [stageId], maxAttempts?, needsReview?,
//            run: async (ctx) => {ok, data?, error?}, fallback: (ctx) => any|null }]
// ctx: 传给阶段函数的上下文（job、注册表、settings、signal、emit 等），编排器不解读。
export async function runPipeline({ job, stages, ctx, emit, signal = null }) {
  const state = ensureStageState(job, stages.map((s) => s.id));
  const byId = new Map(stages.map((s) => [s.id, s]));

  const statusOf = (id) => state[id]?.status || STAGE_STATUS.pending;
  const isSettled = (id) =>
    [STAGE_STATUS.done, STAGE_STATUS.degraded, STAGE_STATUS.skipped].includes(statusOf(id));
  const isBlockedFailure = (id) =>
    [STAGE_STATUS.failed].includes(statusOf(id)) ||
    (statusOf(id) === STAGE_STATUS.needs_review && !state[id]?.approved);

  let waitingReview = false;
  let progressed = true;

  while (progressed) {
    progressed = false;
    if (signal?.aborted) break;

    // 人工审核门：done 但配了 needsReview 且未放行 → 转 needs_review，暂停下游
    for (const stage of stages) {
      if (stage.needsReview && statusOf(stage.id) === STAGE_STATUS.done && !state[stage.id]?.approved) {
        setStageState(job, stage.id, { status: STAGE_STATUS.needs_review, approved: false });
        emit(stage.id, STAGE_STATUS.needs_review, { title: stage.title });
        waitingReview = true;
      }
    }
    if (waitingReview) break;

    // 找出依赖全部就绪的 pending 阶段，一批并行跑
    const ready = stages.filter((stage) => {
      if (statusOf(stage.id) !== STAGE_STATUS.pending) return false;
      const deps = stage.dependsOn || [];
      // 任一依赖失败/待审 → 本阶段永久跳过（传递性由后续轮次处理）
      if (deps.some((d) => isBlockedFailure(d))) {
        setStageState(job, stage.id, { status: STAGE_STATUS.skipped, reason: "上游未就绪" });
        emit(stage.id, STAGE_STATUS.skipped, { title: stage.title, reason: "上游未就绪" });
        progressed = true;
        return false;
      }
      return deps.every(isSettled);
    });
    if (!ready.length) break;

    progressed = true;
    await Promise.all(
      ready.map(async (stage) => {
        setStageState(job, stage.id, { status: STAGE_STATUS.running, startedAt: new Date().toISOString() });
        emit(stage.id, STAGE_STATUS.running, { title: stage.title });
        const result = await runStageWithRetry({
          run: (attempt) => stage.run({ ...ctx, attempt, signal }),
          maxAttempts: stage.maxAttempts,
          signal,
          getFallback: stage.fallback ? () => stage.fallback(ctx) : null,
          onAttemptFailed: (attempt, max, error) =>
            emit(stage.id, "retry", { title: stage.title, attempt, max, error }),
        });
        const status = result.ok
          ? result.degraded ? STAGE_STATUS.degraded : STAGE_STATUS.done
          : result.aborted ? STAGE_STATUS.pending : STAGE_STATUS.failed;
        setStageState(job, stage.id, {
          status,
          attempts: result.attempts,
          finishedAt: new Date().toISOString(),
          error: result.error || "",
          approved: stage.needsReview ? false : undefined,
        });
        emit(stage.id, status, { title: stage.title, error: result.error || "", attempts: result.attempts });
      }),
    );
  }

  const summary = { done: 0, failed: 0, skipped: 0, pending: 0, needsReview: 0, degraded: 0 };
  for (const stage of stages) {
    const st = statusOf(stage.id);
    if (st === STAGE_STATUS.done) summary.done += 1;
    else if (st === STAGE_STATUS.failed) summary.failed += 1;
    else if (st === STAGE_STATUS.skipped) summary.skipped += 1;
    else if (st === STAGE_STATUS.needs_review) summary.needsReview += 1;
    else if (st === STAGE_STATUS.degraded) summary.degraded += 1;
    else summary.pending += 1;
  }
  return { summary, waitingReview, aborted: Boolean(signal?.aborted) };
}

// 人工放行审核门：标记 approved 并恢复为 done，供前端「确认注册表」调用
export function approveStage(job, stageId) {
  if (!job.pipeline?.stages?.[stageId]) return false;
  setStageState(job, stageId, { status: STAGE_STATUS.done, approved: true, approvedAt: new Date().toISOString() });
  return true;
}

// DAG 视图数据（GET /api/jobs/:id/pipeline）
export function pipelineView(stages, job) {
  const state = job.pipeline?.stages || {};
  return {
    stages: stages.map((s) => ({
      id: s.id,
      title: s.title,
      dependsOn: s.dependsOn || [],
      needsReview: Boolean(s.needsReview),
      status: state[s.id]?.status || STAGE_STATUS.pending,
      attempts: state[s.id]?.attempts || 0,
      error: state[s.id]?.error || "",
      startedAt: state[s.id]?.startedAt || null,
      finishedAt: state[s.id]?.finishedAt || null,
      approved: Boolean(state[s.id]?.approved),
    })),
  };
}

export { STAGE_STATUS };
