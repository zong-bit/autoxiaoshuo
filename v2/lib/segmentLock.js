// 段确认锁（**唯一实现**）：一个段的"准备确认"或"成片确认"卡被**人**点了通过之后，
// 这段的产物（提示词 / 参考图 / 表演方案）就**不许再被 agent 悄悄改写**。
//
// 为什么必须有（2026-10-22 事故 job-38d55b）：第 1 段准备包 18:59 已建、19:01 用户点了通过；
//   随后总控被唤醒，19:11 重写 acting.md、19:14 重写 prompt.h3.txt——用户看到的是"我确认过的东西又变了"，
//   而且草稿/正片会按被改写后的提示词出。根因不是模型乱来，而是**程序里没有"已确认"这个状态**。
//
// 口径（纯结构，不判内容）：
//   · 只看 gates.json 里该段（scope=seg-N）的确认卡：segment-ready（准备）/ video（成片）；
//   · 以**最近一次决定**为准：approved → 锁定；revise / rejected / pending → 不锁（用户要求改就得能改）。
//   · 解锁由用户动作触发：在卡上点「要求改」或「驳回」，状态一变，锁自然解除。
import { readState } from "./state.js";
import { parseSegIndex, isSegIndex } from "./paths.js";

const CONFIRM_STEPS = new Set(["segment-ready", "video"]);

export async function segmentConfirmState(jobId, segmentIndex) {
  const n = parseSegIndex(segmentIndex);
  if (!isSegIndex(n)) return { locked: false, segment: null };
  const res = await readState(jobId, "gates.json").catch(() => ({ ok: false }));
  const gates = res.ok && Array.isArray(res.data?.gates) ? res.data.gates : [];
  const rows = gates.filter((g) => CONFIRM_STEPS.has(String(g?.step)) && String(g?.scope) === `seg-${n}`);
  if (!rows.length) return { locked: false, segment: n, gate: null };
  const at = (g) => String(g?.decidedAt || g?.askedAt || "");
  // **只有"人"点过的通过才算锁**（用户 2026-10-26 实障）：夜间自动测试（gates.autoApprove）把准备卡
  //   自动通过后，若也当成"人已确认"，agent 就再也改不动自己的产物 —— 总控只能停下来问人（job-071402
  //   03:14 就是这样停的）。自动通过＝"没人看过"，不构成锁；人点过（by !== "auto"）才锁。
  const approved = rows
    .filter((g) => String(g?.status) === "approved" && String(g?.by || "") !== "auto")
    .sort((a, b) => at(b).localeCompare(at(a)));
  // **后来点过「要求改 / 驳回」→ 解锁**（要能改）。否则只要有通过的卡就锁——
  //   "又出了一张 pending 的草稿卡"不算要求改，不能因此把已确认的提示词放开（2026-10-22 口径）。
  const unlockedBy = rows.filter((g) => ["revise", "rejected"].includes(String(g?.status)))
    .sort((a, b) => at(b).localeCompare(at(a)))[0];
  const latestApproved = approved[0];
  const locked = Boolean(latestApproved) && (!unlockedBy || at(latestApproved) > at(unlockedBy));
  return {
    locked,
    segment: n,
    gate: locked ? latestApproved : (unlockedBy || null),
    step: String((locked ? latestApproved : unlockedBy)?.step || ""),
    status: String((locked ? latestApproved : unlockedBy)?.status || ""),
  };
}

// 写盘前的判定：锁定就返回 { ok:false, error }（调用方**不许落盘**，如实回报，不吞掉）。
export async function assertSegmentWritable(jobId, segmentIndex, { what = "本段产物" } = {}) {
  const st = await segmentConfirmState(jobId, segmentIndex);
  if (!st.locked) return { ok: true, state: st };
  const label = st.step === "segment-ready" ? "准备确认" : "成片确认";
  return {
    ok: false,
    state: st,
    error: `第 ${segmentIndex} 段已由人确认（${label}卡已通过）：${what}**不许再被改写**。`
      + `要改请先在确认卡上点「要求改」（带批注），锁会自动解除，再重做本段。`,
  };
}

// 从任务相对路径里取段号（segments/3/prompt.h3.txt → 3）；不是段产物返回 null。
export function segmentIndexOfPath(jobRel) {
  const m = /(?:^|\/)segments\/(\d+)(?:\/|\.|$)/.exec(String(jobRel || "").replace(/\\/g, "/"));
  return m ? Number(m[1]) : null;
}
