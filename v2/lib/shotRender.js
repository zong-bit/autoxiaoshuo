// 逐镜出片 + 拼成段（用户 2026-10-24 定，当日二次修正）：
//   · H3 单条 4–15 秒，且会把内容铺满时长 → **绝不生成后裁剪**；
//   · 单镜可以很短（1 秒），程序把**相邻镜头合成一条 H3 片段**（4–15 秒），每镜保留自己的机位/景别/台词，
//     H3 在一条片段里做内部切镜——**不会**为了凑 4 秒把两个说话人塞进同一个机位；
//   · 每条片段用**自己的提示词**（由各镜的单镜提示词拼成）+ **自己的预演片段**（各镜预演片段拼起来）；
//   · 片段按顺序拼成 `video.<tier>.mp4`（段可以超过 15 秒）；单条片段重抽只重出这一组，再自动重拼本段。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { stateFile, safeName, parseSegIndex } from "./paths.js";
import { readState } from "./state.js";
import { logEvent, nowIso } from "./log.js";
import { videoRel } from "./continuity.js";
import { resolveFps } from "./videoWorkflow.js";
import { runVideo } from "./media.js";
import { ensureShotPrompts, readGroupPrompt, groupPromptRel, shotsDirRel, groupShots, ensureGroupPrompts } from "./shotPrompts.js";
import { concatShotClips, ensureShotClips } from "./previsClips.js";
import { getSceneRegistry } from "./positions.js";

const CONCAT_TIMEOUT_MS = 10 * 60 * 1000;

function run(cmd, args, timeoutMs = CONCAT_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { timeout: timeoutMs, maxBuffer: 32 * 1024 * 1024, windowsHide: true },
      (error, out, err) => (error ? reject(Object.assign(error, { out, err })) : resolve({ out, err })));
  });
}

// 一条"生成片段"＝一组相邻镜头。
function unitFileRel(n, g, tier, raw = false) {
  return `${shotsDirRel(n)}/group-${Number(g)}.${tier === "draft" ? "draft" : "final"}${raw ? ".raw" : ""}.mp4`;
}
export function shotsManifestRel(n) {
  return `${shotsDirRel(n)}/manifest.json`;
}

async function probeFrames(abs) {
  try {
    const { out } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-count_frames", "-show_entries", "stream=nb_read_frames", "-of", "default=nw=1:nk=1", abs]);
    const n = Number(String(out).trim());
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

async function concatTo(jobId, clips, outRel, name, listDirSeg) {
  const listRel = `${shotsDirRel(listDirSeg ?? 1)}/_concat-${safeName(name, "seg")}.txt`;
  const lines = clips.map((rel) => {
    const p = stateFile(jobId, rel).replace(/\\/g, "/").replace(/'/g, "'\\''");
    return `file '${p}'`;
  }).join("\n");
  await fs.writeFile(stateFile(jobId, listRel), `${lines}\n`, "utf8");
  const outAbs = stateFile(jobId, outRel);
  await fs.mkdir(path.dirname(outAbs), { recursive: true });
  await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", stateFile(jobId, listRel), "-c", "copy", outAbs]);
  await fs.rm(stateFile(jobId, listRel), { force: true }).catch(() => {});
  const st = await fs.stat(outAbs).catch(() => null);
  if (!st?.isFile() || !st.size) throw new Error(`拼接后没有成片：${outRel}`);
  return st.size;
}

async function contextOf(jobId, n) {
  const segRes = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const seg = segRes.ok && Array.isArray(segRes.data?.segments)
    ? segRes.data.segments.find((x) => Number(x.index) === Number(n)) : null;
  if (!seg) return { ok: false, error: `segments.json 里没有第 ${n} 段` };
  const scene = String(seg.scene || "").trim();
  const key = safeName(scene, "scene");
  const shotsFile = `scene3d/${key}/shots-${n}.json`;
  const shotsRes = await readState(jobId, shotsFile).catch(() => ({ ok: false }));
  const shots = shotsRes.ok && Array.isArray(shotsRes.data?.shots) ? shotsRes.data.shots : [];
  // 镜头表文件的 mtime＝**这份镜头方案的生成时间**（预演片段必须比它新，否则就是拿旧机位的片段去出片）。
  const planAtMs = Number((await fs.stat(stateFile(jobId, shotsFile)).catch(() => null))?.mtimeMs) || 0;
  const block = shotsRes.ok && shotsRes.data?.blocking && typeof shotsRes.data.blocking === "object"
    ? shotsRes.data.blocking : { actors: [] };
  // 镜头表是按**哪个段时长**排的：段时长后来被改过（例如结构变更放宽到 15 秒），旧镜头表就不能硬出
  //   （H3 会把内容铺满新时长，画面节奏被拉长）。这里如实带出去，由调用方拦或提示。
  const plannedSeconds = Number(shotsRes.ok ? shotsRes.data?.estSeconds : 0) || 0;
  return { ok: true, seg, scene, key, shots, block, planAtMs, plannedSeconds, shotsFile };
}

// 本段 → 生成分组（每镜带自己的提示词段落与帧数）。
async function buildGroups(jobId, n, ctx, fps) {
  const ensured = await ensureShotPrompts(jobId, n);
  if (!ensured.ok) return { ok: false, error: ensured.error };
  const items = (ensured.items || [])
    .slice(0, ctx.shots.length)
    .map((it) => ({ ...it, frames: Number(ctx.shots[it.index - 1]?.frames) || 0 }));
  if (!items.length) return { ok: false, error: `第 ${n} 段没有可用镜头` };
  const groups = groupShots(items, fps);
  await ensureGroupPrompts(jobId, n, groups, fps);
  return { ok: true, groups };
}

// 这一组的预演片段：单镜＝该镜片段；多镜＝把各镜片段按顺序拼起来（H3 当 <Video 1>）。
async function groupPrevisClip(jobId, key, n, g, group) {
  const clips = [];
  for (const s of group.shots) {
    const rel = `scene3d/${key}/video/_clips/seg${n}-shot${String(s.index).padStart(2, "0")}.mp4`;
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    if (!st?.isFile() || !st.size) return "";
    clips.push(rel);
  }
  if (!clips.length) return "";
  if (clips.length === 1) return clips[0];
  const outRel = `scene3d/${key}/video/_clips/group-seg${n}-g${g}.mp4`;
  try {
    await concatShotClips({ jobId, key, clips, outRel, name: `group-${n}-${g}` });
    return outRel;
  } catch {
    return clips[0];
  }
}

// 给画布/接口的镜头状态：按"生成片段"分组列出（单镜时就是该镜）。
export async function listSegmentShots(jobId, n) {
  const ctx = await contextOf(jobId, n);
  if (!ctx.ok) return { ok: false, error: ctx.error };
  const fps = 24;
  const built = await buildGroups(jobId, n, ctx, fps).catch((e) => ({ ok: false, error: String(e?.message || e) }));
  if (!built.ok) return { ok: false, error: built.error };
  const manifestRes = await readState(jobId, shotsManifestRel(n)).catch(() => ({ ok: false }));
  const manifest = manifestRes.ok ? manifestRes.data : null;
  const units = [];
  for (const g of built.groups) {
    const files = {};
    for (const tier of ["draft", "final"]) {
      const rel = unitFileRel(n, g.index, tier);
      const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
      if (st?.isFile() && st.size > 0) files[tier] = { file: rel, bytes: st.size, at: st.mtime.toISOString() };
    }
    const prompt = await readGroupPrompt(jobId, n, g.index);
    units.push({
      index: g.index,
      shots: g.shots.map((s) => s.index),
      label: g.shots.length > 1 ? `第 ${g.shots[0].index}–${g.shots[g.shots.length - 1].index} 镜` : `第 ${g.shots[0].index} 镜`,
      seconds: g.frames / fps,
      frames: g.frames,
      cameras: g.shots.map((s) => String(ctx.shots[s.index - 1]?.camera || "")),
      promptRel: groupPromptRel(n, g.index),
      promptChars: prompt.length,
      prompt,
      files,
      meta: Array.isArray(manifest?.units) ? manifest.units.find((x) => Number(x.index) === g.index) || null : null,
    });
  }
  const currentSec = Number(ctx.seg?.estSeconds) || 0;
  const durationMismatch = ctx.plannedSeconds && currentSec && Math.abs(ctx.plannedSeconds - currentSec) > 0.5
    ? { planned: ctx.plannedSeconds, current: currentSec }
    : null;
  return {
    ok: true, segment: Number(n), scene: ctx.scene, shots: units,
    promptReady: units.every((u) => u.promptChars > 0), manifest,
    durationMismatch,
    warning: durationMismatch
      ? `镜头表是按 ${durationMismatch.planned} 秒排的，但这一段现在是 ${durationMismatch.current} 秒——先重排镜头表再出片`
      : "",
  };
}

// 逐镜（按生成片段）出片 → 拼接。`onlyShot` 传的是**片段序号**（画布上的"第 N 组"）。
//   taskId：所属后台任务 id（只透传给 runVideo：它选中节点后把节点补写进任务 meta）。
export async function renderSegmentByShots({ jobId, segment, settings, signal = null, tier = "final", onlyShot = 0, taskId = "" }) {
  const startedAt = Date.now();
  const n = parseSegIndex(segment);
  const tierName = tier === "draft" ? "draft" : "final";
  const ctx = await contextOf(jobId, n);
  if (!ctx.ok) return { ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName, error: ctx.error, skipped: false };
  if (ctx.shots.length < 1) return { ok: true, skipped: true, reason: "没有镜头表：按整段出片" };
  // **段时长与镜头表对不上就别出**（用户 2026-10-24 报障）：旧镜头表是按旧时长排的，
  //   H3 会把内容铺满新时长 → 观感被拉长/顶满。这里如实拒绝，让总控先重排镜头表（replan）。
  {
    const currentSec = Number(ctx.seg?.estSeconds) || 0;
    if (ctx.plannedSeconds && currentSec && Math.abs(ctx.plannedSeconds - currentSec) > 0.5) {
      return {
        ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName,
        error: `镜头表是按 ${ctx.plannedSeconds} 秒排的，但第 ${n} 段现在是 ${currentSec} 秒——旧镜头表不能硬出`
          + `（H3 会把内容铺满新时长，节奏会被拉长）。先重排镜头表（run_previs_shots 带 replan:true）再出片。`,
      };
    }
  }
  const fps = resolveFps(settings);
  const built = await buildGroups(jobId, n, ctx, fps);
  if (!built.ok) return { ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName, error: built.error };
  const groups = built.groups;

  // **出片前先确保预演片段对应的是当前这份镜头表**（用户 2026-10-25 实障 job-071402）：
  //   重排机位（16:28 改成正上方）后，17:53 / 17:56 / 18:08 三次出片仍然喂的是 15:10 渲的旧片段——
  //   因为这里只"读现成片段"，从不判它是不是这份镜头表渲的。上游（镜头表）变了、下游照样用旧的，这是程序的活。
  //   ensureShotClips 按"镜头表 mtime + 渲染口径版本"判：过期/缺就重渲，再交给分组拼接。
  try {
    // **本场所有站位**（不是本段出场人物）：`hiddenActorsForShot` 是"在场的人里，谁没走位就隐藏谁"——
    //   只把本段的人当"在场"，就永远算不出该隐藏谁。
    //   实障 job-c4dd80 第 1 段：这里传 `ctx.block`（形状是 {fps,durationSeconds,actors}）→ 它读 `block.blocking`
    //   读不到 → 算出"隐藏名单＝本段全部人物（宗馨薇）"→ 主角被隐藏、两个还没出场的拆件工反而留在画面里。
    const reg = await getSceneRegistry(jobId, ctx.scene).catch(() => null);
    const slotOccupants = (reg?.slots || []).map((s) => String(s?.occupant || "").trim()).filter(Boolean);
    const blockActors = Array.isArray(ctx.block?.actors) ? ctx.block.actors
      : (Array.isArray(ctx.block?.blocking) ? ctx.block.blocking : []);
    const occupants = [...new Set(slotOccupants.length ? slotOccupants : blockActors.map((a) => String(a?.occupant || "").trim()))].filter(Boolean);
    await ensureShotClips({
      jobId, scene: ctx.scene, key: ctx.key,
      seg: { index: n },
      // 走位统一给成 `{ blocking: [...] }` 的形状（下游按 block.blocking 读）。
      block: { blocking: blockActors },
      shots: ctx.shots,
      occupants,
      planAtMs: ctx.planAtMs,
      planRel: ctx.shotsFile || "",
      size: [608, 352],
    });
  } catch (error) {
    return {
      ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName,
      error: `第 ${n} 段的 3D 预演片段没跟上当前镜头表（重渲失败）：${String(error?.message || error).slice(0, 300)}`,
    };
  }

  const rendered = [];
  const only = Number(onlyShot) || 0;
  for (const g of groups) {
    const sec = Math.round(g.frames / fps);
    if (sec < 4 || sec > 15) {
      return {
        ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName,
        error: `第 ${g.index} 组（${g.shots.map((s) => s.index).join("、")} 镜）合计 ${(g.frames / fps).toFixed(2)} 秒，不在 H3 单条 4–15 秒范围内——`
          + `请调整这几镜的时长（程序只按顺序合组，不改内容）`,
      };
    }
    if (only && g.index !== only) {
      const exists = await fs.stat(stateFile(jobId, unitFileRel(n, g.index, tierName))).catch(() => null);
      if (!exists?.isFile()) {
        return { ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName, error: `只重抽第 ${only} 组，但第 ${g.index} 组还没有成片（先把整段出一次）` };
      }
      continue;
    }
    const prompt = await readGroupPrompt(jobId, n, g.index);
    if (!prompt.trim()) return { ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName, error: `第 ${g.index} 组没有提示词（${groupPromptRel(n, g.index)}）` };
    const previsClip = await groupPrevisClip(jobId, ctx.key, n, g.index, g);
    const rawRel = unitFileRel(n, g.index, tierName, true);
    await logEvent(jobId, {
      type: "call_media", kind: "video", segment: n, tier: tierName, phase: "shot-start",
      unit: g.index, shots: g.shots.map((s) => s.index), frames: g.frames, seconds: sec,
      previs: previsClip || "（这组没有预演片段，退回无预演）",
    }).catch(() => {});
    const out = await runVideo({
      jobId, segment: n, settings, signal, tier: tierName,
      promptOverride: prompt,
      promptSourceRel: groupPromptRel(n, g.index),
      previsOverride: previsClip,
      outputRel: rawRel,
      durationOverride: sec,
      shotIndex: g.index,
      taskId,
    });
    if (!out?.ok) {
      return { ...out, ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName, unit: g.index, error: `第 ${g.index} 组出片失败：${out?.error || "未知原因"}` };
    }
    // **不裁剪**：H3 已经把这一组的内容铺满整个时长；原始产物直接当这一组成片。
    const finalRel = unitFileRel(n, g.index, tierName);
    await fs.mkdir(path.dirname(stateFile(jobId, finalRel)), { recursive: true });
    await fs.rename(stateFile(jobId, rawRel), stateFile(jobId, finalRel)).catch(async () => {
      await fs.copyFile(stateFile(jobId, rawRel), stateFile(jobId, finalRel));
      await fs.rm(stateFile(jobId, rawRel), { force: true });
    });
    const actual = await probeFrames(stateFile(jobId, finalRel));
    rendered.push({ index: g.index, rel: finalRel, actual });
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "shot-done", unit: g.index, seconds: sec, actualFrames: actual }).catch(() => {});
  }

  // 拼接：按片段顺序拼成段（单组重抽时也走这里）。
  const clips = [];
  for (const g of groups) {
    const rel = unitFileRel(n, g.index, tierName);
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    if (!st?.isFile()) return { ok: false, tool: "call_media", kind: "video", segment: n, tier: tierName, error: `第 ${g.index} 组没有成片，无法拼接本段` };
    clips.push(rel);
  }
  const outRel = videoRel(n, tierName);
  const bytes = await concatTo(jobId, clips, outRel, String(n), n);
  const units = [];
  for (const g of groups) {
    const rel = unitFileRel(n, g.index, tierName);
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    units.push({
      index: g.index, shots: g.shots.map((s) => s.index), plannedFrames: g.frames,
      file: rel, bytes: st?.size || 0, promptRel: groupPromptRel(n, g.index),
      rerolledAt: rendered.some((r) => r.index === g.index) ? nowIso() : "",
    });
  }
  const manifest = { segment: n, tier: tierName, at: nowIso(), units, concat: outRel, bytes };
  await fs.mkdir(stateFile(jobId, shotsDirRel(n)), { recursive: true });
  await fs.writeFile(stateFile(jobId, shotsManifestRel(n)), `${JSON.stringify(manifest, null, 2)}\n`, "utf8");
  const elapsedMs = Date.now() - startedAt;
  await logEvent(jobId, {
    type: "call_media", kind: "video", segment: n, tier: tierName, phase: "shots-assembled",
    units: clips.length, rendered: rendered.length, file: outRel, bytes, elapsedMs,
  }).catch(() => {});
  return {
    ok: true, tool: "call_media", kind: "video", segment: n, tier: tierName,
    file: outRel, path: stateFile(jobId, outRel), bytes,
    shotMode: true, units, renderedUnits: rendered.map((r) => r.index),
    elapsedMs, prompt: "（逐组提示词，见 segments/<n>/shots/group-*.h3.txt）",
  };
}
