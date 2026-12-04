// LLM 第一阶段闸门（用户 2026-11-14）：
//   LLM 调度是 **4+2** —— 主端点 4 路；"+2"＝3080Ti 备用端（1 路）+ 本机 Strata（1 路）。
//   这 +2 **只在第一阶段**（准备材料、出第一段草稿样片之前）参与推理。
//
// 关闭条件（**任一成立即关闭，本任务内不再打开**）：
//   ① 第 1 段材料就绪（`segments/1/prompt.h3.txt`，与原来停 3080 的口径一致）；
//   ② 本机 GPU 组任一要开工：Blender / Kimodo / ComfyUI（谁先要 GPU，就说明推理阶段基本结束）。
// 关闭后：
//   · **不再往 +2 派新的 LLM 请求**（在飞的那一单让它跑完，不 abort）；
//   · 之后本任务所有 LLM 只走主节点。
//
// 两种关闭对象（为什么分两种）：
//   · **带 jobId**：判据是"这一个任务的材料就绪"——看护线程每轮都会扫所有历史任务目录，
//     不能让它把别的任务（或新任务）的 +2 一起关掉；
//   · **不带 jobId**：本机 GPU 开工是**机器级事实**（Blender/ComfyUI/Kimodo 的调用点拿不到 jobId），
//     对之后所有任务生效，直到新任务创建时 reset（见 job.js:prepareJob）。
let globalClosed = false;
let globalReason = "";
let globalAt = "";
const CLOSED_JOBS = new Map(); // jobId → { reason, at }

// 标记第一阶段结束（幂等）。jobId 为空＝机器级关闭。
export function markLlmFirstPhaseDone(reason, { jobId = "" } = {}) {
  const why = String(reason || "").trim() || "第一阶段结束";
  const job = String(jobId || "").trim();
  const at = new Date().toISOString();
  if (job) {
    if (CLOSED_JOBS.has(job)) return false;
    CLOSED_JOBS.set(job, { reason: why, at });
    import("./log.js").then(({ logEvent }) => logEvent(job, {
      type: "llm", phase: "first-phase-closed", ok: true,
      note: `${why} → +2 推理端（备用/本机）不再接新请求，之后只走主节点（在飞的那单跑完）`,
    })).catch(() => {});
    return true;
  }
  if (globalClosed) return false;
  globalClosed = true;
  globalReason = why;
  globalAt = at;
  return true;
}

// 第一阶段是否已结束（jobId 为空＝只看机器级标记）。
export function llmFirstPhaseClosed(jobId = "") {
  if (globalClosed) return true;
  const job = String(jobId || "").trim();
  return Boolean(job && CLOSED_JOBS.has(job));
}

export function llmFirstPhaseState(jobId = "") {
  const job = String(jobId || "").trim();
  const hit = job ? CLOSED_JOBS.get(job) : null;
  return {
    closed: llmFirstPhaseClosed(job),
    reason: hit?.reason || globalReason || "",
    at: hit?.at || globalAt || "",
  };
}

// 新任务开始时重新打开第一阶段（机器级标记 + 各任务标记一起清）。
export function resetLlmFirstPhase() {
  globalClosed = false;
  globalReason = "";
  globalAt = "";
  CLOSED_JOBS.clear();
}
