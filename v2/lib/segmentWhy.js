// **每段"为什么还没出片"**（用户 2026-11-26）：面板原来只看"有没有 prompt/draft"，
//   于是"提示词过期 / 等确认卡 / 连续失败封期 / 等本机 Blender"这些真实卡点全被显示成"材料已就绪"，
//   看起来像调度不动。这里把调度真正会拦的条件逐条算出来，给面板直接显示（只读、不判内容）。
import fs from "node:fs/promises";
import { stateFile, segmentRel, SEG, safeName } from "./paths.js";
import { listGates } from "./gates.js";
import { blockedStages, BLOCKED_WINDOW_MS } from "./taskLedger.js";
import { localGpuState } from "./localGpu.js";

const mtime = (jobId, rel) => (rel
  ? fs.stat(stateFile(jobId, rel)).then((s) => s.mtimeMs).catch(() => 0)
  : Promise.resolve(0));

// 返回 [{ code, text }]，按"最靠前的阻塞"排序；空数组＝没有额外阻塞。
export async function explainSegment(jobId, seg) {
  const n = Number(seg?.index);
  if (!n) return [];
  const key = safeName(String(seg?.scene || ""), "scene");
  const [gatesRes, blocked, promptAt, shotsAt, draftAt] = await Promise.all([
    listGates(jobId).catch(() => ({ gates: [] })),
    blockedStages(jobId, { windowMs: BLOCKED_WINDOW_MS }).catch(() => []),
    mtime(jobId, segmentRel(n, SEG.prompt)),
    mtime(jobId, key ? `scene3d/${key}/shots-${n}.json` : ""),
    mtime(jobId, segmentRel(n, SEG.videoDraft)),
  ]);
  const out = [];
  const hasPrompt = seg?.has?.prompt === true;
  const hasDraft = seg?.has?.videoDraft === true || seg?.has?.video === true;
  const hasFinal = seg?.has?.videoFinal === true;

  if (!hasPrompt) out.push({ code: "no-prompt", text: "缺提示词：准备链还没写到这一步" });
  else if (shotsAt > promptAt + 1000) {
    out.push({ code: "prompt-stale", text: "提示词过期（镜头表比提示词新）：要先重写提示词，不会直接出片" });
  }

  if (hasDraft && !hasFinal && promptAt > draftAt + 1000) {
    out.push({ code: "draft-stale", text: "草稿过期（提示词比草稿新）：要先重出草稿，再出正片" });
  }

  if (hasDraft && !hasFinal) {
    const statusOf = (step) => (Array.isArray(gatesRes?.gates) ? gatesRes.gates : [])
      .filter((g) => String(g?.scope) === `seg-${n}` && String(g?.step) === step)
      .map((g) => String(g?.status || "")).pop() || "";
    const video = statusOf("video");
    if (video === "pending") out.push({ code: "gate-pending", text: "等你在面板确认草稿（正片卡还没通过）" });
    else if (video && video !== "approved") out.push({ code: "gate-rejected", text: `正片卡未通过（${video}）：先按意见重出草稿` });
    else if (!video) out.push({ code: "gate-missing", text: "还没有正片确认卡：草稿质检通过后才会建卡" });
  }

  for (const b of (Array.isArray(blocked) ? blocked : [])) {
    if (Number(b?.segment) !== n) continue;
    const stage = String(b?.stage || "");
    if (!["prepare", "draft", "final"].includes(stage)) continue;
    const label = stage === "prepare" ? "准备" : stage === "draft" ? "草稿" : "正片";
    out.push({
      code: `blocked-${stage}`,
      text: `${label}连续失败 ${Number(b.count) || 3} 次，暂停中（${Math.round(BLOCKED_WINDOW_MS / 60000)} 分钟后自动重试）：${String(b.reason || "").slice(0, 80)}`,
    });
  }

  const gpu = localGpuState();
  if (!hasDraft && gpu.blenderWaiting > 0) {
    out.push({ code: "wait-blender", text: `等本机 Blender（当前排队 ${gpu.blenderWaiting} 个）：白模/预演是出片前置` });
  }
  return out;
}
