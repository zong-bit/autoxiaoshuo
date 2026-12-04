// 段级产物账本（**唯一一份实现**）：总控每轮都拿到"每段走到哪、还缺什么"的一行摘要。
//
// 为什么必须有（2026-10-22 事故 job-0d54a2，用户原话：「这个应该是每轮都注入到总控的系统提示词里面的，
//   不然总控也可能忘记什么做了什么没做」）：段阶段以前只在**启动时**给一次（conductor.js 的 segPhaseFact），
//   跑到第 20 轮时总控早忘了第 1 段「草稿通过但正片没出」，于是把它当完成 → 整条任务静默停住。
//
// 口径（铁律一）：**只读结构**——直接复用 state.js 的 segmentStatus（文件在不在、标记在不在、时间先后），
//   不判内容好坏、不替总控决定下一步；"该做什么"仍是总控的判断。
import { segmentStatus, readState } from "./state.js";
import { segLabel } from "./paths.js";

const GAP = "｜";
const mark = (ok) => (ok ? "✔" : "✘");

function tierText(seg) {
  const draft = seg?.has?.videoDraft === true || seg?.tiers?.draft?.exists === true;
  const final = seg?.has?.videoFinal === true || seg?.tiers?.final?.exists === true;
  const legacy = seg?.has?.legacyVideo === true;
  if (legacy && !final) return "正片✔（老任务 video.mp4，无档位）";
  return `草稿${mark(draft)} 正片${mark(final)}`;
}

function segLine(seg) {
  const range = Number.isFinite(Number(seg.startUnit)) && Number.isFinite(Number(seg.endUnit))
    ? `${seg.startUnit}–${seg.endUnit}` : "区间缺";
  const parts = [`第 ${segLabel(seg.index)} 段`, range];
  if (seg.scene) parts.push(String(seg.scene));
  parts.push(seg.phaseLabel || seg.phase || "?");
  parts.push(tierText(seg));
  const reasons = Array.isArray(seg.phaseReasons) ? seg.phaseReasons : [];
  if (reasons.length) parts.push(`原因：${reasons.join("；")}`);
  return `- ${parts.join(GAP)}`;
}

// 汇总（程序只数数，不判该先做哪个）
function summaryText(list) {
  const n = list.length;
  const count = (fn) => list.filter(fn).length;
  const finalOk = count((s) => s?.has?.videoFinal === true || s?.has?.legacyVideo === true);
  const draftOnly = count((s) => !(s?.has?.videoFinal === true || s?.has?.legacyVideo === true) && (s?.has?.videoDraft === true));
  const review = count((s) => s?.phase === "review");
  const ready = count((s) => s?.phase === "ready");
  const noPrompt = count((s) => s?.has?.prompt !== true);
  return `共 ${n} 段：正片已出 ${finalOk} 段、只有草稿 ${draftOnly} 段、待复核 ${review} 段、待出片 ${ready} 段、还没提示词 ${noPrompt} 段。`;
}

// 返回纯事实文本；没有 segments.json 时返回空串（别拿空账本冒充"都做完了"）。
export async function segmentLedgerFact(jobId, settings = null) {
  const status = await segmentStatus(jobId, settings).catch(() => null);
  if (!status?.ok || !Array.isArray(status.segments) || !status.segments.length) return "";
  const list = status.segments;
  // 区间/场景在 segments.json 里，segmentStatus 只回了 scene；区间补读一次（只读结构）。
  const segRes = await readState(jobId, "segments.json").catch(() => null);
  const raw = segRes?.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const spans = new Map(raw.map((s) => [Number(s.index), { startUnit: s.startUnit, endUnit: s.endUnit }]));
  const rows = list.map((seg) => segLine({ ...seg, ...(spans.get(Number(seg.index)) || {}) }));
  return `【段级账本（程序按磁盘产物推导，**每轮刷新**；有没有做、做到哪，以这里为准，不要凭对话记忆）】\n`
    // 段表规模（段数/总秒数/原文目标时长）：每轮都摆在最前面——段表跟目标时长差太多时，
    //   先重切再往下准备，别把一整条线建在错的段表上（用户 2026-11-06 报障）。
    + (status.summary ? `${status.summary}\n` : "")
    + `${summaryText(list)}\n${rows.join("\n")}\n`
    + `（这只是**事实**：缺什么就补什么；正片没出＝还没完成。要不要重做某段、先做哪段，由你判断。）`;
}
