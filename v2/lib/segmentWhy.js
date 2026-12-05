// **每段"为什么还没出片"**（用户 2026-11-26）：面板原来只看"有没有 prompt/draft"，
//   于是"提示词过期 / 等确认卡 / 连续失败封期 / 等本机 Blender"这些真实卡点全被显示成"材料已就绪"，
//   看起来像调度不动。这里把调度真正会拦的条件逐条算出来，给面板直接显示（只读、不判内容）。
import fs from "node:fs/promises";
import path from "node:path";
import { stateFile, segmentRel, segmentDir, SEG, safeName } from "./paths.js";
import { listGates } from "./gates.js";
import { blockedStages, BLOCKED_WINDOW_MS } from "./taskLedger.js";
import { localGpuState } from "./localGpu.js";

const mtime = (jobId, rel) => (rel
  ? fs.stat(stateFile(jobId, rel)).then((s) => s.mtimeMs).catch(() => 0)
  : Promise.resolve(0));

// 出片在途（render-inflight-*.json）：说明"已经在算力节点上生成了"，不是缺材料、也不是等 Blender。
async function inflightRender(jobId, n) {
  try {
    const dir = segmentDir(jobId, n);
    const files = await fs.readdir(dir);
    const file = files.find((x) => /^render-inflight-(draft|final)-.*\.json$/.test(x));
    if (!file) return null;
    const info = JSON.parse(await fs.readFile(path.join(dir, file), "utf8"));
    const at = Date.parse(String(info?.at || ""));
    return {
      tier: String(info?.tier || ""),
      node: String(info?.nodeName || info?.nodeId || ""),
      minutes: Number.isFinite(at) ? Math.max(0, Math.round((Date.now() - at) / 60000)) : 0,
    };
  } catch {
    return null;
  }
}

// 返回 [{ code, text }]，按"最靠前的阻塞"排序；空数组＝没有额外阻塞。
export async function explainSegment(jobId, seg) {
  const n = Number(seg?.index);
  if (!n) return [];
  const key = safeName(String(seg?.scene || ""), "scene");
  const [gatesRes, blocked, promptAt, shotsAt, draftAt, inflight] = await Promise.all([
    listGates(jobId).catch(() => ({ gates: [] })),
    blockedStages(jobId, { windowMs: BLOCKED_WINDOW_MS }).catch(() => []),
    mtime(jobId, segmentRel(n, SEG.prompt)),
    mtime(jobId, key ? `scene3d/${key}/shots-${n}.json` : ""),
    mtime(jobId, segmentRel(n, SEG.videoDraft)),
    inflightRender(jobId, n),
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

  // 正片在途：草稿已出、正片正在算力节点生成——不要显示成"待出片/缺东西"。
  if (hasDraft && !hasFinal && inflight?.tier === "final") {
    out.push({
      code: "final-running",
      text: `正片生成中${inflight.node ? `（${inflight.node}` : "（算力节点"}${inflight.minutes > 0 ? `，已等 ${inflight.minutes} 分钟` : ""}）`,
    });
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

  // **已经在出片**：如实说"在算力节点生成中"，并带上等了几分钟；
  //   不能因为本机 Blender 队列里还有别的场景在建模，就把这一段说成"等 Blender"（用户 2026-12-05 实障）。
  if (!hasDraft && inflight) {
    const label = inflight.tier === "final" ? "正片" : "草稿";
    out.push({
      code: "draft-running",
      text: `${label}生成中${inflight.node ? `（${inflight.node}` : "（算力节点"}${inflight.minutes > 0 ? `，已等 ${inflight.minutes} 分钟` : ""}）：材料齐了，不是缺材料`,
    });
  }
  const gpu = localGpuState();
  if (!hasDraft && !inflight && gpu.blenderWaiting > 0) {
    out.push({ code: "wait-blender", text: `等本机 Blender（当前排队 ${gpu.blenderWaiting} 个）：白模/预演是出片前置` });
  }
  return out;
}
