// 任务视图顶部的**只读汇总**：停止原因 + 待处置事项（**复用既有事件/状态**，不新造一套）。
// 数据来源只有两个：log.ndjson 的事件（停止/升级）+ jobSettings/directives（起始时间/人工指令）。
// 只做结构（读文件、挑事件、拼字符串）；**不解读内容、不判好坏**。
import fs from "node:fs/promises";
import { logFile } from "./paths.js";

const MAX_TAIL_BYTES = 256 * 1024;

// 读 log.ndjson 的**尾部**（按字节封顶，避免任务多时每次全量读）。
// 截断时可能切到半行 → 丢掉第一行（除非是从文件头开始的完整读）。
export async function readLogTailEvents(jobId, maxBytes = MAX_TAIL_BYTES) {
  const file = logFile(jobId);
  let stat;
  try { stat = await fs.stat(file); } catch { return { ok: false, events: [], error: "该任务没有 log.ndjson" }; }
  const start = Math.max(0, stat.size - maxBytes);
  let text = "";
  try {
    const fh = await fs.open(file, "r");
    try {
      const len = stat.size - start;
      const buf = Buffer.alloc(len);
      if (len > 0) await fh.read(buf, 0, len, start);
      text = buf.toString("utf8");
    } finally { await fh.close(); }
  } catch (error) {
    return { ok: false, events: [], error: `读日志失败：${String(error?.message || error)}` };
  }
  const lines = text.split("\n").map((l) => l.trim()).filter(Boolean);
  const events = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (start > 0 && i === 0) continue; // 半行
    try { events.push(JSON.parse(lines[i])); } catch { /* 坏行跳过 */ }
  }
  return { ok: true, events, truncated: start > 0 };
}

// 从事件里推**停止原因**（如实：拿不到就说"未记录"）。running=true 时优先标"运行中"。
export function deriveStopInfo(events, { running = false } = {}) {
  const list = Array.isArray(events) ? events : [];
  const lastJob = [...list].reverse().find((e) => e?.type === "job" && ["finished", "stopped", "crashed", "cancel", "awaiting-confirm", "awaiting-direction", "awaiting-answer", "awaiting-pause"].includes(String(e?.phase)));
  const lastEsc = [...list].reverse().find((e) => e?.type === "conductor" && e?.phase === "escalated");
  const lastDone = [...list].reverse().find((e) => e?.type === "conductor" && e?.phase === "done");
  if (running) {
    return { running: true, stopped: false, code: "running", label: "运行中", reason: "", at: String(lastJob?.at || "") };
  }
  if (lastJob) {
    const phase = String(lastJob.phase);
    const at = String(lastJob.at || "");
    if (phase === "finished") return { running: false, stopped: false, code: "finished", label: "已完成", reason: "", at };
    if (phase === "cancel") return { running: false, stopped: true, code: "cancelled", label: "已取消", reason: String(lastJob.note || lastJob.error || "收到取消信号"), at };
    if (phase === "crashed") return { running: false, stopped: true, code: "crashed", label: "总控异常退出", reason: String(lastJob.error || ""), at };
    // awaiting-confirm（分步确认）：工序产出 → 停下等用户确认（通过 / 让模型改 / 驳回）。
    if (phase === "awaiting-confirm") return { running: false, stopped: true, awaitingConfirm: true, code: "awaiting-confirm", label: "等待你确认", reason: String(lastJob.note || lastJob.error || "有工序产出待你确认"), at };
    // awaiting-direction（驳回后）：用户驳回某工序 → **不自动重做**，停下等用户在对话里给新方向。
    if (phase === "awaiting-direction") return { running: false, stopped: true, awaitingDirection: true, code: "awaiting-direction", label: "等你给新方向", reason: String(lastJob.note || lastJob.error || "某工序已被你驳回，等你在对话里说怎么做"), at };
    // awaiting-answer（总控提问）：缺角色/场景/道具信息 → 停下问用户，等用户回答后续跑。
    if (phase === "awaiting-answer") return { running: false, stopped: true, awaitingAnswer: true, code: "awaiting-answer", label: "等你回答", reason: String(lastJob.question || lastJob.note || "总控有问题要问你，等你在对话里回答"), at };
    // awaiting-pause（暂停）：分两种——**等后台任务**（任务一结束自动继续）和**停下等人**（点「继续」才动）。
    //   以前一律显示"已暂停·等你说话"，任务还在渲染时看起来像卡死了（用户 2026-11-06 报障）。
    if (phase === "awaiting-pause") {
      if (String(lastJob.waitingOn || "") === "tasks") {
        return {
          running: false, stopped: false, awaitingPause: true, waitingTask: true,
          code: "awaiting-pause", label: "后台任务进行中",
          reason: String(lastJob.note || "总控停下等后台任务；任务一结束会自动继续，不用点「继续」"), at,
        };
      }
      return { running: false, stopped: true, awaitingPause: true, code: "awaiting-pause", label: "已暂停·等你说话", reason: String(lastJob.note || "已暂停：停下等你（可讨论）；点「继续」恢复推进"), at };
    }
    // stopped：撞上限 / 升级 / 未 done
    const reason = String(lastEsc?.error || lastJob.error || "达到停止条件但未 done");
    return { running: false, stopped: true, code: "stopped", label: String(lastEsc?.reason || "总控已停下"), reason, at };
  }
  if (lastDone) return { running: false, stopped: false, code: "finished", label: "已完成", reason: "", at: String(lastDone.at || "") };
  if (lastEsc) return { running: false, stopped: true, code: "escalated", label: String(lastEsc.reason || "已升级待处置"), reason: String(lastEsc.error || ""), at: String(lastEsc.at || "") };
  return { running: false, stopped: false, code: "unknown", label: "未记录运行结论", reason: "", at: String(list[list.length - 1]?.at || "") };
}

// 待处置事项（**只读**）：只显示**实际还没处理**的升级——不是把历史上所有升级累加。
//   ① 质检升级：以处理链为准，只取 `pending`（escalated 且之后既没重出、也没裁决）的条目；
//      已 record_decision / 已重出的会自动消失（用户 2026-10-17：不能"有一个加一个"）。
//   ② 总控升级：只显示**之后没有 resume/start/directive** 的那一条（续跑过＝已被处理）。
function atMillis(value) {
  const t = Date.parse(String(value || ""));
  return Number.isFinite(t) ? t : 0;
}
export function deriveAttention(events, chain = [], limit = 10) {
  const list = Array.isArray(events) ? events : [];
  const items = Array.isArray(chain) ? chain : [];
  const cap = typeof chain === "number" ? chain : limit;
  const out = [];
  for (const item of items) {
    if (!item?.pending) continue;
    const text = (Array.isArray(item.escalations) ? item.escalations : [])
      .map((x) => `[${x.needs || "?"}] ${x.problem || ""} —— ${x.reason || ""}`)
      .join("\n") || String(item.summary || "质检升级");
    out.push({
      kind: "qc-escalation",
      at: String(item.verdictAt || ""),
      segment: item.segment ?? null,
      agent: String(item.agent || ""),
      text,
    });
  }
  const lastEsc = [...list].reverse().find((e) => e?.type === "conductor" && e?.phase === "escalated");
  if (lastEsc) {
    const escAt = atMillis(lastEsc.at);
    const handledAfter = list.some((e) => e?.type === "job"
      && ["resume", "start", "directive"].includes(String(e.phase))
      && atMillis(e.at) > escAt);
    if (!handledAfter) {
      out.push({ kind: "conductor-escalated", at: String(lastEsc.at || ""), segment: null, text: String(lastEsc.error || lastEsc.reason || "总控升级") });
    }
  }
  out.sort((a, b) => atMillis(a.at) - atMillis(b.at));
  return out.slice(-Math.max(1, Number(cap) || 10));
}
