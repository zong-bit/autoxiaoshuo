// 流水线事件：把每个阶段的状态变化转成 job 事件（SSE+日志），供可视化 DAG 与运行日志消费。
// 事件 type 统一 "pipeline"，data 里带 stage/status 等结构化字段，前端按 data 路由到 DAG。

export const STAGE_STATUS = {
  pending: "pending",
  running: "running",
  done: "done",
  failed: "failed",
  degraded: "degraded", // 重试耗尽后沿用旧值继续（兜底铁律：不弄挂整任务）
  skipped: "skipped",
  needs_review: "needs_review", // 产出已写入，等人工审核节点放行
};

export function makePipelineEmitter(job, addEvent) {
  return function emit(stageId, status, extra = {}) {
    addEvent(job, "pipeline", `${stageId} → ${status}`, {
      stage: stageId,
      status,
      ...extra,
      at: new Date().toISOString(),
    });
  };
}

// 初始化/恢复阶段状态表（幂等：已有状态保留，新声明的阶段补 pending）
export function ensureStageState(job, stageIds) {
  if (!job.pipeline || typeof job.pipeline !== "object") job.pipeline = {};
  if (!job.pipeline.stages || typeof job.pipeline.stages !== "object") job.pipeline.stages = {};
  for (const id of stageIds) {
    if (!job.pipeline.stages[id]) {
      job.pipeline.stages[id] = { status: STAGE_STATUS.pending, attempts: 0 };
    }
  }
  // 服务重启时 running 状态的阶段视为中断（编排器重跑该阶段）
  for (const [id, st] of Object.entries(job.pipeline.stages)) {
    if (st.status === STAGE_STATUS.running) {
      job.pipeline.stages[id] = { ...st, status: STAGE_STATUS.pending, interrupted: true };
    }
  }
  return job.pipeline.stages;
}

export function setStageState(job, stageId, patch) {
  if (!job.pipeline?.stages) return;
  job.pipeline.stages[stageId] = { ...(job.pipeline.stages[stageId] || {}), ...patch };
}
