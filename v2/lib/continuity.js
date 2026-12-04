// 跨段连续性（T6）：**结构实现**，不做内容判断。
//  · 抽真实尾帧：从上一段成片 video.final.mp4 用 ffmpeg 抽出最后一帧 → segments/<n>/tail.png（幂等）。
//  · 给段内细化 agent 的跨段材料：上一段成片 / 真实尾帧 / 上一段 H3 提示词——
//    agent 自己从上一段提示词的末镜读出"谁在哪、什么姿态、手里拿着什么"并写进本段正文（内容归 agent）。
//  · 出片侧的接续：上一段成片接入模板接续链（970→59→72）+ 上一段尾帧作为额外参考图——见 media.js。
// 铁律：拿不到就如实说拿不到（不造占位帧、不编状态）。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stateFile, segmentDir, segmentRel, SEG, tierVideoFile, parseSegIndex, isSegIndex, segLabel } from "./paths.js";
import { readState, readTextState, resolveSegmentVideo, writeState } from "./state.js";
import { logEvent } from "./log.js";
import { canonicalRefsPayload, refsListOf, refsShapeIssue } from "./tables.js";
import { guardSegmentWrite, readSegmentSnapshot } from "./segmentIdentity.js";

const execFileP = promisify(execFile);

// 上一段是谁（**按段表排序后的相邻**，不是 index-1）：拆段后编号是 12-1/12-2，
//   第 12-2 段的上一段是 12-1，第 13 段的上一段是 12-2（用户 2026-11-26）。
export async function prevSegmentIndexOf(jobId, segmentIndex) {
  const n = parseSegIndex(segmentIndex);
  if (!isSegIndex(n)) return null;
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const list = (res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [])
    .map((s) => parseSegIndex(s?.index)).filter((v) => isSegIndex(v)).sort((a, b) => a - b);
  const i = list.indexOf(n);
  return i > 0 ? list[i - 1] : null;
}

// 某段某档的成片相对路径（档位省略＝成片＝正片档）。
export function videoRel(n, tier = "final") { return segmentRel(n, tierVideoFile(tier)); }
export function draftVideoRel(n) { return segmentRel(n, tierVideoFile("draft")); }
export function tailRel(n) { return segmentRel(n, SEG.tail); }
export function promptRel(n) { return segmentRel(n, SEG.prompt); }
export function refsRel(n) { return segmentRel(n, SEG.refs); }

// 段参考图清单 refs.json 的**写端唯一实现**（形状口径见 tables.js 的 canonicalRefsPayload）：
//   一律写成规范对象 { segment, scene, refs, missing, notes, issues, continuity }。
//   enrich.js（段内细化）与 segmentRestructure.js（重排）共用这一份，不再各写一套形状。
export async function writeSegmentRefs(jobId, segmentIndex, fields = {}) {
  const rel = refsRel(segmentIndex);
  await writeState(jobId, rel, canonicalRefsPayload(segmentIndex, fields));
  return rel;
}

// 读某段 refs.json 的 refs 数组（**读端唯一口径**：兼容裸数组与规范对象），形状异常**如实记日志**、不静默当空。
export async function readSegmentRefs(jobId, segmentIndex, meta = {}) {
  const rel = refsRel(segmentIndex);
  const res = await readState(jobId, rel);
  if (!res.ok) return { ok: false, rel, refs: [], error: res.error, shape: "", data: null };
  const shape = refsShapeIssue(res.data);
  if (shape) {
    await logEvent(jobId, {
      type: "refs-shape-mismatch", segment: Number(segmentIndex), file: rel, shape,
      note: "refs.json 形状异常（既非裸数组也无 refs 数组）：按空处理并如实记录，不静默",
      ...meta,
    });
  }
  return { ok: true, rel, refs: refsListOf(res.data), shape, data: res.data };
}

export async function fileExists(abs) {
  try { await fs.access(abs); return true; } catch { return false; }
}

// 从第 n 段成片抽**真实尾帧**（最后一帧）。已存在即复用（幂等）；没有成片就如实失败。
// 成片取正片档 video.final.mp4（老任务只有 video.mp4 时回退兼容，见 state.resolveSegmentVideo）。
export async function extractTailFrame(jobId, segmentIndex, { ffmpeg = "ffmpeg" } = {}) {
  const rel = tailRel(segmentIndex);
  const abs = stateFile(jobId, rel);
  if (await fileExists(abs)) {
    const stat = await fs.stat(abs);
    return { ok: true, reused: true, file: rel, path: abs, bytes: stat.size };
  }
  const source = await resolveSegmentVideo(jobId, segmentIndex);
  if (!source.hasVideo) {
    return { ok: false, file: rel, error: `第 ${segmentIndex} 段还没有成片（${SEG.video}），无法抽尾帧（程序不造占位帧）` };
  }
  const videoAbs = stateFile(jobId, source.video);
  // 【落盘护栏】写 segments/<n>/tail.png（该段产物）前核对"目标段 == 产物来源段"（段身份/区间，见 segmentIdentity.js）：
  // 抽帧来源是"第 n 段成片"，若此刻第 n 段已被重组/删除，尾帧就会挂到错的段上 → 如实拒绝（不静默）。
  {
    const snap = await readSegmentSnapshot(jobId, segmentIndex);
    if (!snap.ok) return { ok: false, file: rel, error: `落盘护栏：${snap.error}` };
    const guard = await guardSegmentWrite({ jobId, index: segmentIndex, expected: snap.snapshot, logType: "continuity" });
    if (!guard.ok) return { ok: false, file: rel, error: guard.error };
  }
  const startedAt = Date.now();
  await fs.mkdir(segmentDir(jobId, segmentIndex), { recursive: true });
  try {
    await execFileP(ffmpeg, ["-y", "-sseof", "-0.5", "-i", videoAbs, "-update", "1", "-q:v", "2", "-frames:v", "1", abs], { windowsHide: true });
  } catch (error) {
    return { ok: false, file: rel, error: `ffmpeg 抽尾帧失败：${String(error?.message || error).slice(0, 300)}` };
  }
  if (!await fileExists(abs)) return { ok: false, file: rel, error: "ffmpeg 没有产出尾帧文件" };
  const stat = await fs.stat(abs);
  const elapsedMs = Date.now() - startedAt;
  await logEvent(jobId, {
    type: "continuity", phase: "tail-extract", segment: segmentIndex,
    file: rel, bytes: stat.size, fromVideo: source.video, legacy: source.legacyFallback, elapsedMs,
  });
  return { ok: true, reused: false, file: rel, path: abs, bytes: stat.size, elapsedMs };
}

// 从第 n 段成片抽**过程帧**（帧级校验用；check.txt 的口径＝每秒抽一帧）。
// 来源＝正片档优先（老任务回退 video.mp4 作正片）；无正片时**回退草稿档**——草稿档的用途之一就是"便宜早筛"
// （先校草稿档、发现提示词缺陷先改，再拿正片去烧 GPU）。
// 产物：segments/<n>/frames/<前缀>_XX.png；正片 f_XX.png、草稿 d_XX.png（**两档帧分开命名**，
//   否则"先校草稿再校正片"会复用同一批帧＝拿草稿帧冒充正片帧校验）。已有帧即复用（幂等）。
// 返回带 tier（final/draft）——上层据此如实标注这次校的是哪一档。正片档/草稿档都没有 → 如实失败（不造占位帧）。
export async function extractProcessFrames(jobId, segmentIndex, { ffmpeg = "ffmpeg", count = 8, tier = "" } = {}) {
  const dirRel = path.posix.join("segments", String(segmentIndex), "frames");
  const dirAbs = stateFile(jobId, dirRel);
  const source = await resolveSegmentVideo(jobId, segmentIndex);
  // **校哪一档由调用方点名**（用户 2026-10-25 实障）：旧实现按"正片存在与否"挑源，
  //   于是"刚重出的草稿"被判的是几小时前的正片 → 新草稿一次没被看，卡片还盖了"自检通过"。
  const want = /^(final|draft)$/.test(String(tier || "")) ? String(tier) : "";
  const pick = (() => {
    if (want === "draft" && source.draft.exists) return { tier: "draft", rel: source.draft.file };
    if (want === "final" && source.final.exists) return { tier: "final", rel: source.final.file };
    if (source.final.exists) return { tier: "final", rel: source.final.file };
    if (source.legacyFallback) return { tier: "final", rel: source.legacy.file };
    if (source.draft.exists) return { tier: "draft", rel: source.draft.file };
    return { tier: "", rel: "" };
  })();
  const tierPicked = pick.tier;
  // 点名那一档还没有 → 回退到另一档，并如实标记（上层据此别把"这档没校过"当成"通过"）。
  const tierFallback = Boolean(want) && want !== tierPicked;
  const prefix = tierPicked === "draft" ? "d" : "f";
  const re = new RegExp(`^${prefix}_\\d+\\.png$`, "i");
  const existing = await fs.readdir(dirAbs).catch(() => []);
  const frames = existing.filter((n) => re.test(n)).sort();
  if (frames.length) {
    const stat = await fs.stat(path.join(dirAbs, frames[0]));
    return { ok: true, reused: true, tier: tierPicked, tierFallback, dir: dirRel, files: frames.map((n) => path.posix.join(dirRel, n)), paths: frames.map((n) => path.join(dirAbs, n)), count: frames.length, bytes: stat.size };
  }
  const videoRelPath = pick.rel;
  if (!videoRelPath) {
    return { ok: false, tier: tierPicked, tierFallback, dir: dirRel, error: `第 ${segmentIndex} 段还没有成片（正片档/草稿档都未产出），无法抽过程帧（程序不造占位帧）` };
  }
  const videoAbs = stateFile(jobId, videoRelPath);
  const startedAt = Date.now();
  await fs.mkdir(dirAbs, { recursive: true });
  const target = path.join(dirAbs, `${prefix}_%03d.png`);
  try {
    // -vf fps=1：每秒一帧；-frames:v N：最多 N 帧（短视频自然少于 N）。
    await execFileP(ffmpeg, ["-y", "-i", videoAbs, "-vf", "fps=1", "-frames:v", String(Math.max(1, Number(count) || 8)), target], { windowsHide: true });
  } catch (error) {
    return { ok: false, tier: tierPicked, tierFallback, dir: dirRel, error: `ffmpeg 抽过程帧失败：${String(error?.message || error).slice(0, 300)}` };
  }
  const produced = (await fs.readdir(dirAbs).catch(() => [])).filter((n) => re.test(n)).sort();
  if (!produced.length) return { ok: false, tier: tierPicked, tierFallback, dir: dirRel, error: "ffmpeg 没有产出任何过程帧文件" };
  const elapsedMs = Date.now() - startedAt;
  await logEvent(jobId, {
    type: "continuity", phase: "frames-extract", segment: segmentIndex, tier: tierPicked, tierFallback,
    dir: dirRel, count: produced.length, fromVideo: videoRelPath, legacy: source.legacyFallback, elapsedMs,
  });
  return { ok: true, reused: false, tier: tierPicked, tierFallback, dir: dirRel, files: produced.map((n) => path.posix.join(dirRel, n)), paths: produced.map((n) => path.join(dirAbs, n)), count: produced.length, elapsedMs };
}

// 段内细化要看的**跨段材料**（第 n>1 段）。返回 { facts, prev, tail }；第 1 段返回空。
// 用户 2026-10-17 定：**不再抽尾帧、也不把尾帧当参考图**——跨段只用上一段提示词的末镜做文字承接。
// 上一段**末镜**的收束（**结构化摘取**：最后一段 [Shot N] 文字），给 acting/enrich 当"已经演完、本段不许重演"的硬事实。
//   为什么需要（用户 2026-10-23 报障）：第 1 段末镜已经"睁眼"，第 2 段的表演/提示词又把"上眼睑抬起、瞳孔收缩"
//   演了一遍 → 两段视频看起来严重重复。程序只摘原文，不判断内容。
export async function previousEndStateFacts(jobId, segmentIndex) {
  const prev = await prevSegmentIndexOf(jobId, segmentIndex);
  if (!prev) return [];
  const res = await readTextState(jobId, promptRel(prev));
  if (!res.ok || !String(res.text || "").trim()) return [];
  const text = String(res.text);
  const idx = text.lastIndexOf("[Shot");
  const tail = (idx >= 0 ? text.slice(idx) : text.slice(-900)).trim().slice(0, 900);
  return [`【上一段（第 ${segLabel(prev)} 段）的**末镜**——这些动作已经演完，本段不许重演】\n${tail}\n`
    + "本段第 1 镜从这些动作的**结果状态**开始写（例：上一段已经睁眼 → 本段只写眼睛已睁着、视线/眨眼/开口，"
    + "**不许**再写一次「上眼睑缓慢抬起」）。"];
}

export async function buildContinuityFacts(jobId, segmentIndex) {
  const prev = await prevSegmentIndexOf(jobId, segmentIndex);
  if (!prev) return { facts: [], prev: null, tail: null };
  const source = await resolveSegmentVideo(jobId, prev);
  const hasVideo = source.hasVideo;
  const promptRes = await readTextState(jobId, promptRel(prev));

  const lines = [`【上一段（第 ${segLabel(prev)} 段）的成片与提示词——本段按文字承接】`];
  lines.push(hasVideo
    ? `上一段实际成片：${source.video}${source.legacyFallback ? "（历史文件，回退兼容）" : "（正片档成片）"}（已生成）`
    : `上一段实际成片：尚未生成（本段仍按上一段提示词的末镜承接）`);
  lines.push(promptRes.ok
    ? `上一段 H3 提示词（其 detailed_description 的末镜＝本段起始状态的依据）：\n${String(promptRes.text).trim()}`
    : `上一段 H3 提示词：没有（${promptRes.error}）`);
  const facts = [lines.join("\n")];

  const prevRefs = await readSegmentRefs(jobId, prev, { at: "buildContinuityFacts" });
  if (prevRefs.refs.length) {
    const names = prevRefs.refs.map((r) => `${r.type}:${r.name}`).join("、");
    facts.push(`【上一段参考图清单——同一角色/场景在每段必须逐字引用同一张参考图（只从三张表取，不许每段重出图）】\n${names}`);
  }
  await logEvent(jobId, {
    type: "continuity", phase: "facts-ready", segment: Number(segmentIndex), prev,
    prevVideoReady: hasVideo, tailDisabled: true,
  });
  return { facts, prev, tail: null };
}
