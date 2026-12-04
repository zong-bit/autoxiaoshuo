// 单步执行（用户 2026-10-22 定）：「半自动一步一步」的**唯一实现**——一次只跑一个工序，跑完就停，
// 不替用户决定下一步、不自动往下连跑。
//
// 为什么要有：总控循环是"一轮里由模型决定派哪些活"，失败要靠下一轮猜；用户根本没法"跑一步、看一眼"。
//   这里把现有工具（call_agent / run_previs_* / call_media）原样暴露成**具名工序**：
//   · 每个工序有**前置产物**（文件在不在）——缺就不跑，如实说缺哪个；
//   · 跑完如实回报：调用结果 + 本次**变动的产物文件** + 结构校验问题（工具自己已经校验过）；
//   · 给出"下一步可跑的工序"（只建议，不执行）。
//
// 铁律：只做**结构编排**（工序表 + 前置文件 + 快照对比），不改任何内容、不替 agent 做判断。
import fs from "node:fs/promises";
import { jobDir, stateFile, parseSegIndex, isSegIndex } from "./paths.js";
import { loadSettings } from "./settings.js";
import { logEvent } from "./log.js";
import { listState, readState, segmentStatus } from "./state.js";
import { executeCall } from "./tools.js";
import { jobSignal } from "./jobCancel.js";

// 工序表（**唯一一份**）：id → { label, tool/role, requires:[...], segment?, scene?, tier? }
//   requires＝本工序必须已经存在的产物（相对 data/<job>/）；缺就拒跑（不猜、不代跑）。
//   role 走 call_agent；tool 走同名工具（previs/媒体）。
export const STEPS = [
  { id: "script", label: "剧本结构映射", role: "script", requires: ["story.txt"] },
  { id: "roles", label: "提取角色", role: "roles", requires: ["story.txt", "script.json"] },
  { id: "scenes", label: "提取场景", role: "scenes", requires: ["story.txt", "script.json"] },
  { id: "props", label: "提取道具", role: "props", requires: ["story.txt", "script.json"] },
  { id: "style", label: "视觉圣经（风格）", role: "style", requires: ["story.txt"] },
  { id: "segment", label: "分段", role: "segment", requires: ["story.txt", "script.json"] },
  { id: "sound", label: "声线", role: "sound", requires: ["story.txt", "script.json"] },
  // 台词归属改为**程序建表**（2026-11-05）：整表重出会重排段号/合并段/截断（实测三连败），
  //   而"哪句台词属于哪一段"是可算的（剧本归属 + 原文句区间），见 dialogueOwners.buildDialogueTable。
  { id: "dialogue", label: "台词归属", tool: "build_dialogue_table", requires: ["script.json", "segments.json"] },
  { id: "transitions", label: "转场设计", role: "transitions", requires: ["segments.json"] },
  { id: "acting", label: "段内表演方案", role: "enrich:acting", requires: ["segments.json"], segment: true },
  // 镜头设计（用户 2026-11-16 定：**白模之前**先定"这一段每镜拍什么"）：
  //   只写内容层（景别/主体/画面/切点/帧数/运镜/why），落 segments/<n>/shotlist.json；机位在 previs:shots 里解。
  //   **可以整场一次设计再按段拆分**（用户 2026-11-29）：只给 --scene 不给 --segment 时就是整场模式。
  { id: "previs:shotlist", label: "3D 预演镜头设计（每段每镜拍什么）", role: "previs:shotlist", requires: ["segments.json"], segment: true, segmentOptional: true },
  { id: "enrich", label: "段内细化（提示词+参考图）", role: "enrich", requires: ["segments.json", "roles.json", "scenes.json"], segment: true },
  { id: "qc:segment", label: "质检：本段提示词/参考图", role: "qc:segment", requires: ["segments.json"], segment: true },
  { id: "previs:space", label: "3D 白模空间与机位", role: "previs:space", requires: [], scene: true },
  // 场景图收表（scenes-approval.json）：建模的前置。用户自己给的图不建确认卡；缺图只如实报 missing。
  { id: "previs:scenes", label: "3D 场景图收表", tool: "run_previs_scenes", requires: [], scene: false },
  // 白模（Blender 建模 + 机位渲染图 + _spec.json）：渲预演视频的前置；场景级，一个场景只建一次。
  { id: "previs:model", label: "3D 白模建模", tool: "run_previs_model", requires: [], scene: true },
  { id: "previs:shots", label: "3D 预演镜头方案", tool: "run_previs_shots", requires: [], scene: true, segment: true },
  { id: "previs:video", label: "3D 预演视频/提示词", tool: "run_previs_prompt", requires: [], scene: true, segment: true },
  { id: "media:video", label: "出片（草稿/正片）", tool: "call_media", requires: ["segments.json"], segment: true, tier: true },
  { id: "qc:video", label: "质检：成片", role: "qc:video", requires: ["segments.json"], segment: true, tier: true },
];

function stepById(id) {
  return STEPS.find((s) => s.id === String(id || "").trim()) || null;
}

async function exists(jobId, rel) {
  try { await fs.access(stateFile(jobId, rel)); return true; } catch { return false; }
}

// 本任务当前哪些工序可跑（只判文件在不在；不判内容）。
export async function listSteps(jobId) {
  const list = [];
  for (const step of STEPS) {
    const missing = [];
    for (const rel of step.requires) if (!(await exists(jobId, rel))) missing.push(rel);
    let segments = null;
    if (step.segment) {
      const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
      segments = res.ok && Array.isArray(res.data?.segments) ? res.data.segments.map((s) => Number(s.index)).filter(Number.isInteger) : [];
      if (!segments.length) missing.push("segments.json（还没有段）");
    }
    list.push({ id: step.id, label: step.label, ready: missing.length === 0, missing, needsSegment: Boolean(step.segment), needsScene: Boolean(step.scene), needsTier: Boolean(step.tier), segments: segments || undefined });
  }
  return list;
}

// 工序 → 具体工具调用（**程序只拼参数，不写内容**）。
function callOf(step, args) {
  if (step.tool) {
    if (step.tool === "call_media") {
      // `fromStep:true`＝这是**工序内部**的出片调用（已经在后台任务里），不要再被转成后台任务，
      //   否则 cycleRender → renderFinish → runStep → call_media → cycleRender 会递归（见 tools.js callMedia 护栏）。
      // `taskId`＝本后台任务的 id（只透传、不解释）：media.js 选中节点后把节点补写进它的 meta（同机互斥判断用）。
      return { tool: "call_media", args: { kind: "video", segment: args.segment, tier: args.tier || "draft", fromStep: true, ...(args.taskId ? { taskId: String(args.taskId) } : {}) } };
    }
    // toolArgs：工具的额外具名参数（如 previs:shots 的 autoPick/render）——程序只透传，不解释。
    return { tool: step.tool, args: { ...(step.scene ? { scene: args.scene } : {}), ...(step.segment ? { segment: args.segment } : {}), ...(args.toolArgs && typeof args.toolArgs === "object" ? args.toolArgs : {}) } };
  }
  const a = { role: step.role };
  if (step.segment) a.segment = args.segment;
  if (step.scene || args.scene) a.scene = args.scene;
  if (step.tier) a.tier = args.tier || "draft";
  if (args.task) a.task = String(args.task);
  if (args.scope) a.scope = String(args.scope);
  return { tool: "call_agent", args: a };
}

// 快照（只取文件名/字节/mtime；用于"这一步改动了哪些产物"）。
async function snapshot(jobId) {
  const res = await listState(jobId).catch(() => ({ ok: false, files: [] }));
  const map = new Map();
  for (const f of res.files || []) map.set(f.path, `${f.bytes}|${f.at}`);
  return map;
}

// 跑一个工序：返回 { ok, step, call, result, changed:[{path,bytes,at}], next:[...] }。
//   不做：自动连跑、自动裁决、自动重试（重试由用户再跑一次）。
export async function runStep(jobId, stepId, args = {}) {
  const step = stepById(stepId);
  if (!step) {
    return { ok: false, jobId, error: `未知工序「${stepId || "(空)"}」；可用：${STEPS.map((s) => s.id).join(" / ")}` };
  }
  if (!(await fs.stat(jobDir(jobId)).catch(() => null))?.isDirectory()) {
    return { ok: false, jobId, error: `没有这个任务：${jobId}` };
  }
  // 前置产物（结构）：缺就不跑，如实说缺哪个——不猜、不代跑。
  const missing = [];
  for (const rel of step.requires) if (!(await exists(jobId, rel))) missing.push(rel);
  const segment = parseSegIndex(args.segment);
  if (step.segment) {
    const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
    const segs = res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
    if (!segs.length) missing.push("segments.json（还没有段）");
    if (!isSegIndex(segment)) {
      if (!step.segmentOptional) missing.push("--segment <段号>（这一步按段跑）");
    } else if (segs.length && !segs.some((s) => parseSegIndex(s.index) === segment)) {
      missing.push(`第 ${segment} 段（现有 ${segs.map((s) => s.index).join("、")}）`);
    }
  }
  if (step.scene && !String(args.scene || "").trim()) missing.push("--scene <场景名>");
  if (missing.length) {
    await logEvent(jobId, { type: "step", phase: "blocked", step: step.id, missing, note: "工序前置产物缺失，拒跑" }).catch(() => {});
    return { ok: false, jobId, step: step.id, label: step.label, missing, error: `前置产物缺失：${missing.join("；")}` };
  }

  const settings = await loadSettings().catch(() => null);
  // 谁在跑这一步：`step`＝用户/接口手动单步；`cycle`＝准备链自动执行（cycle.js 传入）。
  //   两者共用这一份执行器——日志必须分清，否则会自动跑出来的工序被误读成"用户点了单步"（2026-11-11）。
  const by = String(args.by || "step");
  // 单步也要能被「取消任务」立刻打断（用户 2026-10-26）：挂本任务的取消信号。
  const ctx = { jobId, settings, round: 0, signal: jobSignal(jobId), by };
  const call = callOf(step, args);
  const before = await snapshot(jobId);
  const startedAt = new Date().toISOString();
  await logEvent(jobId, {
    type: "step", phase: "run", step: step.id, label: step.label, call, by,
    note: by === "cycle" ? `准备链自动执行：${step.label}` : `单步执行：${step.label}（不自动往下）`,
  }).catch(() => {});

  let result;
  try {
    result = await executeCall(call, ctx);
  } catch (error) {
    result = { ok: false, error: String(error?.message || error) };
  }
  const after = await snapshot(jobId);
  const changed = [];
  for (const [p, sig] of after) if (before.get(p) !== sig) changed.push({ path: p });
  for (const p of before.keys()) if (!after.has(p)) changed.push({ path: p, removed: true });
  const changedWithSize = [];
  for (const c of changed) {
    let bytes = 0;
    if (!c.removed) bytes = Number((await fs.stat(stateFile(jobId, c.path)).catch(() => null))?.size) || 0;
    changedWithSize.push({ ...c, bytes });
  }

  const list = await listSteps(jobId).catch(() => []);
  const next = list.filter((s) => s.ready && s.id !== step.id).map((s) => ({ id: s.id, label: s.label, needsSegment: s.needsSegment }));
  await logEvent(jobId, {
    type: "step", phase: "done", step: step.id, label: step.label, ok: result?.ok === true, by,
    changed: changedWithSize.slice(0, 40), error: String(result?.error || "").slice(0, 300),
    note: result?.ok === true
      ? (by === "cycle"
        ? `「${step.label}」已完成（准备链自动继续）`
        : `已跑完「${step.label}」：产物变动 ${changedWithSize.length} 个文件；停在这里等你决定下一步`)
      : `「${step.label}」失败：${String(result?.error || "").slice(0, 200)}`,
  }).catch(() => {});
  return { ok: result?.ok === true, jobId, step: step.id, label: step.label, call, startedAt, result, changed: changedWithSize, next };
}

// 给一步的"人话摘要"（CLI/接口共用）：产物 + 校验问题 + 下一步建议。
export async function stepSummary(jobId) {
  const status = await segmentStatus(jobId, await loadSettings().catch(() => null)).catch(() => null);
  return status;
}
