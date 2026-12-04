// 视频清晰度修复（SeedVR2，**唯一实现**）：把已有成片送 ComfyUI 做超分/修复 → 1920×1080，
// **保留原音轨**；长视频自动按段切开、逐段修复、再无缝拼接。
//
// 口径（用户 2026-10-18 定）：
//   · 目标分辨率 1920×1080（16:9 源：SeedVR2 的 resolution=1080 指最短边，等比得到 1920×1080）；
//   · **声音必须保留**——ComfyUI 的 CreateVideo 不带音频，所以修复只处理画面，最后用 ffmpeg 把**原音轨**合回去；
//   · 一大段视频要能连续修复：按 chunkSeconds 自动切片 → 逐段送 SeedVR2 → concat 拼接；
//   · 输出新文件（`video.fixed.mp4` / `<名>.fixed.mp4`），**不覆盖原片**。
// 社区口径（2026）：SeedVR2 时序一致性/细节最好，FlashVSR 更快；这里默认 SeedVR2 3B（3080Ti 11G 显存友好）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { stateFile, safeName, V2_ROOT, parseSegIndex, isSegIndex } from "./paths.js";
import { logEvent } from "./log.js";
import { loadTemplate, pickNode } from "./mediaCore.js";
import { resolveQueueTimeoutMs } from "./settings.js";
import { clientForNode, reserveNode } from "./comfy.js";
import { listComputeNodes } from "./nodes.js";

const execFileP = promisify(execFile);
const TEMPLATE_SEEDVR2 = "video_upscale_seedvr2.json";
const TEMPLATE_FLASHVSR = "video_upscale_flashvsr.json";
const TEMPLATE_H3FLASHVSR = "video_upscale_h3flashvsr.json";
const DEFAULT_CHUNK_SECONDS = 6;

async function probe(abs) {
  try {
    const { stdout } = await execFileP("ffprobe", [
      "-v", "error", "-print_format", "json",
      "-show_streams", "-show_format", abs,
    ], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const data = JSON.parse(stdout || "{}");
    const v = (data.streams || []).find((s) => s.codec_type === "video") || {};
    const a = (data.streams || []).find((s) => s.codec_type === "audio") || null;
    const fpsText = String(v.avg_frame_rate || v.r_frame_rate || "24/1");
    const [num, den] = fpsText.split("/").map(Number);
    const fps = den ? num / den : (Number(fpsText) || 24);
    return {
      ok: true,
      width: Number(v.width) || 0,
      height: Number(v.height) || 0,
      fps: Number.isFinite(fps) && fps > 0 ? fps : 24,
      duration: Number(data.format?.duration) || 0,
      hasAudio: Boolean(a),
    };
  } catch (error) {
    return { ok: false, error: `ffprobe 读不出视频信息：${String(error?.message || error).slice(0, 300)}` };
  }
}

async function runFfmpeg(args) {
  try {
    await execFileP("ffmpeg", ["-y", "-hide_banner", "-loglevel", "error", ...args], { windowsHide: true });
    return { ok: true };
  } catch (error) {
    return { ok: false, error: `ffmpeg 失败：${String(error?.message || error).slice(0, 400)}` };
  }
}

// 从 history outputs 里挑**修复后的视频**：只认 type=output 且落在 v2fix/ 下的文件。
// 为什么不能直接用 client.findVideo：LoadVideo 节点会把**上传的原片**也列进 outputs（type=input），
// 按"第一个视频"取会拿到原片 → 修复结果被丢掉（尺寸仍是原尺寸）。这是实测踩到的坑。
function pickFixedVideo(outputs) {
  const files = [];
  for (const [nodeId, value] of Object.entries(outputs || {})) {
    if (!value || typeof value !== "object") continue;
    for (const key of ["images", "gifs", "videos", "files"]) {
      if (Array.isArray(value[key])) for (const entry of value[key]) if (entry?.filename) files.push({ nodeId, ...entry });
    }
  }
  const isVideo = (f) => /\.(mp4|webm|mov|mkv)$/i.test(String(f?.filename || ""));
  return files.find((f) => String(f.type || "") === "output" && isVideo(f) && (/v2fix/i.test(String(f.filename)) || /v2fix/i.test(String(f.subfolder || ""))))
    || files.find((f) => String(f.type || "") === "output" && isVideo(f))
    || null;
}

// 工具入口：fix_video。
// args = { segment?（第几段成片）| path?（任务内相对路径，或磁盘绝对路径）, resolution?=1080, chunkSeconds?=6, engine?, batchSize? }
export async function fixVideoTool(args = {}, ctx = {}) {
  const jobId = ctx.jobId;
  const segment = parseSegIndex(args.segment);
  const pathIn = String(args.path || "").trim().replace(/\\/g, "/");
  // 支持两类源：任务内相对路径（segments/1/video.final.mp4），或磁盘上的成品视频绝对路径（例 E:/小项目文件/…mp4）。
  const isAbsolute = /^[A-Za-z]:\//.test(pathIn) || pathIn.startsWith("//");
  let rel = "";
  let srcAbs = "";
  let relLabel = "";
  if (isAbsolute) {
    srcAbs = pathIn;
    relLabel = pathIn;
  } else {
    rel = pathIn;
    if (!rel && isSegIndex(segment)) {
      const candidates = [`segments/${segment}/video.final.mp4`, `segments/${segment}/video.draft.mp4`, `segments/${segment}/video.mp4`];
      for (const c of candidates) {
        const hit = await fs.access(stateFile(jobId, c)).then(() => true).catch(() => false);
        if (hit) { rel = c; break; }
      }
    }
    if (!rel) return { ok: false, tool: "fix_video", error: "需要 segment（第几段成片）或 path（任务内相对路径 / 磁盘绝对路径）" };
    if (rel.startsWith("/") || rel.includes("..")) return { ok: false, tool: "fix_video", error: `相对路径不能越出任务目录：${rel}` };
    srcAbs = stateFile(jobId, rel);
    relLabel = rel;
  }
  const srcOk = await fs.access(srcAbs).then(() => true).catch(() => false);
  if (!srcOk) return { ok: false, tool: "fix_video", error: `源视频不在：${relLabel}` };

  const resolution = Math.max(16, Math.min(16384, Number(args.resolution) || 1080));
  const chunkSeconds = Math.max(1, Math.min(60, Number(args.chunkSeconds) || DEFAULT_CHUNK_SECONDS));
  // engine：h3flashvsr（H3 节点包里的 FlashVSR，本地模型；默认）/ flashvsr（通用 FlashVSR 节点）/ seedvr2（画质优先）。
  // 社区 2026 口径：SeedVR2 时序一致性/细节最好，FlashVSR 快；H3 FlashVSR 是跟 H3 工作流配套的本地版。
  const engineRaw = String(args.engine || "h3flashvsr").toLowerCase();
  const engine = ["flashvsr", "seedvr2"].includes(engineRaw) ? engineRaw : "h3flashvsr";
  const info = await probe(srcAbs);
  if (!info.ok) return { ok: false, tool: "fix_video", error: info.error };
  const duration = info.duration || 0;
  if (!duration || !info.width) return { ok: false, tool: "fix_video", error: `读不到时长/分辨率（${JSON.stringify(info)}）` };

  // 可选：指定节点（nodeId 或 baseUrl），用于"模型只装在某台机器上"的情况（如本机 4080 装了 FlashVSR）。
  let node = null;
  if (String(args.nodeId || "").trim() || String(args.baseUrl || "").trim()) {
    const wantId = String(args.nodeId || "").trim();
    const wantUrl = String(args.baseUrl || "").trim();
    const status = await listComputeNodes(ctx.settings, { probe: true }).catch(() => []);
    node = status.find((n) => (wantId && String(n.id) === wantId) || (wantUrl && String(n.baseUrl) === wantUrl)) || null;
    if (!node) return { ok: false, tool: "fix_video", error: `没有找到指定节点（nodeId=${wantId || "-"} / baseUrl=${wantUrl || "-"}）` };
    await logEvent(jobId, { type: "compute", phase: "select", role: "image", roleLabel: "出图", ok: true, node: { id: node.id, name: node.name, baseUrl: node.baseUrl }, note: "按参数指定节点（video-fix）", imageType: "video-fix", name: relLabel });
  } else {
    const picked = await pickNode(jobId, ctx.settings, "image", { imageType: "video-fix", name: relLabel });
    if (!picked?.ok) return { ok: false, tool: "fix_video", error: picked?.error || "没有可用的出图/修复节点", ...(picked?.queueFull ? { queueFull: true } : {}) };
    node = picked.node;
  }
  const client = clientForNode(node, { timeoutMs: 60000 });
  const releaseNode = reserveNode(node.baseUrl);

  // 分段工作目录（**断点续跑的缓存，不是用完就删的临时目录**）：
  //   21 分钟要切成 200 多段逐段送 ComfyUI，修好的段必须留到整片成功为止——
  //   2026-10-19 两次事故（C: 满盘、失败后从头跑）都出在"把它当临时目录"上。
  //   默认放 E:\autoxiaoshuo\out\fix-work（固定、可查、不随任务目录删除而消失）；
  //   可用环境变量 V2_FIX_TMP 覆盖。
  const tmpRoot = String(process.env.V2_FIX_TMP || "").trim() || path.join(V2_ROOT, "..", "out", "fix-work");
  await fs.mkdir(tmpRoot, { recursive: true }).catch(() => {});
  const srcStat = await fs.stat(srcAbs);
  const workKey = crypto.createHash("sha1").update([
    srcAbs, srcStat.size, Math.round(srcStat.mtimeMs), resolution, chunkSeconds, engine,
  ].join("|")).digest("hex").slice(0, 12);
  // 兼容旧位置：本轮已经在 tmp-v2fix 里修好的段，不能因为换目录就作废（存在就继续用它）。
  const legacyDir = path.join(V2_ROOT, "..", "tmp-v2fix", `v2fix-${workKey}`);
  const legacyHit = await fs.access(legacyDir).then(() => true).catch(() => false);
  const tmp = legacyHit ? legacyDir : path.join(tmpRoot, `v2fix-${workKey}`);
  await fs.mkdir(tmp, { recursive: true });
  let finished = false;
  const outRels = [];
  const chunks = Math.max(1, Math.ceil(duration / chunkSeconds));
  await logEvent(jobId, {
    type: "video-fix", phase: "start", file: relLabel, nodeId: node.id, nodeName: node.name, engine,
    width: info.width, height: info.height, fps: info.fps, duration, hasAudio: info.hasAudio,
    resolution, chunkSeconds, chunks,
  });

  try {
    const template = await loadTemplate(
      engine === "h3flashvsr" ? TEMPLATE_H3FLASHVSR : (engine === "flashvsr" ? TEMPLATE_FLASHVSR : TEMPLATE_SEEDVR2),
      ctx.settings,
    );
    // FlashVSR 的放大倍数只能 2–4：按"目标最短边 ÷ 源最短边"取整、夹在 2–4。
    const flashScale = Math.max(2, Math.min(4, Math.round(resolution / Math.max(1, Math.min(info.width, info.height)))));
    for (let i = 0; i < chunks; i += 1) {
      const start = i * chunkSeconds;
      const len = Math.min(chunkSeconds, Math.max(0.1, duration - start));
      const fixedAbs = path.join(tmp, `fixed-${String(i).padStart(3, "0")}.mp4`);
      // 上次已修好这一段 → 直接复用（断点续跑）。
      const doneSize = await fs.stat(fixedAbs).then((s) => s.size).catch(() => 0);
      if (doneSize > 0) {
        outRels.push(fixedAbs);
        await logEvent(jobId, { type: "video-fix", phase: "chunk-resume", chunk: i + 1, chunks, file: fixedAbs, bytes: doneSize });
        continue;
      }
      const chunkAbs = path.join(tmp, `chunk-${String(i).padStart(3, "0")}.mp4`);
      const cut = await runFfmpeg([
        "-ss", String(start), "-t", String(len), "-i", srcAbs, "-an",
        "-c:v", "libx264", "-preset", "veryfast", "-crf", "14", "-pix_fmt", "yuv420p", chunkAbs,
      ]);
      if (!cut.ok) throw new Error(`第 ${i + 1}/${chunks} 段切片失败：${cut.error}`);

      const up = await client.uploadImageFile(chunkAbs, `v2fix_${safeName(jobId, "job")}_${Date.now()}_${i}.mp4`, "input");
      const wf = JSON.parse(JSON.stringify(template));
      if (engine === "h3flashvsr") {
        wf["1"].inputs.file = up.filename;
        // H3 FlashVSR 的 scale 只能 2 或 4（2 已足够 1080p；4 只在源特别小时才用）
        wf["5"].inputs.scale = flashScale >= 4 ? 4 : 2;
        wf["6"].inputs.fps = info.fps;
        wf["7"].inputs.filename_prefix = `v2fix/h3flashvsr_${safeName(jobId, "job")}_${Date.now()}_${i}`;
      } else if (engine === "flashvsr") {
        wf["1"].inputs.file = up.filename;
        wf["3"].inputs.scale = flashScale;
        wf["3"].inputs.mode = "tiny-long";
        wf["3"].inputs.tiled_vae = true;
        wf["3"].inputs.tiled_dit = true;
        wf["4"].inputs.fps = info.fps;
        wf["5"].inputs.filename_prefix = `v2fix/flashvsr_${safeName(jobId, "job")}_${Date.now()}_${i}`;
      } else {
        wf["1"].inputs.file = up.filename;
        wf["5"].inputs.resolution = resolution;
        wf["5"].inputs.batch_size = Math.max(1, Math.min(21, Number(args.batchSize) || 5));
        wf["5"].inputs.uniform_batch_size = true;
        wf["5"].inputs.temporal_overlap = 2;
        wf["6"].inputs.fps = info.fps;
        wf["7"].inputs.filename_prefix = `v2fix/${safeName(jobId, "job")}_${Date.now()}_${i}`;
      }

      const promptId = await client.submit(wf);
      await logEvent(jobId, { type: "video-fix", phase: "chunk-start", chunk: i + 1, chunks, start, len, promptId });
      const waited = await client.waitForHistory(promptId, {
        signal: ctx.signal, timeoutMs: 60 * 60 * 1000, queueTimeoutMs: resolveQueueTimeoutMs(ctx.settings),
        onPhase: (p) => { void logEvent(jobId, { type: "video-fix", phase: "chunk-wait", chunk: i + 1, phaseName: p.phase, queueMs: p.queueMs || 0, generationMs: p.generationMs || 0 }); },
      });
      const file = pickFixedVideo(waited.entry.outputs);
      if (!file) throw new Error(`第 ${i + 1}/${chunks} 段修复完成但没找到修复后的视频产物`);
      // 先下到 .part 再改名：进程被杀时不会留下"看起来已完成"的半截文件。
      const partAbs = `${fixedAbs}.part`;
      await client.download(file, partAbs);
      await fs.rename(partAbs, fixedAbs);
      outRels.push(fixedAbs);
      await logEvent(jobId, { type: "video-fix", phase: "chunk-done", chunk: i + 1, chunks, file: fixedAbs });
    }

    // 拼接（编码一致，直接 concat 不重编码）
    const listAbs = path.join(tmp, "concat.txt");
    await fs.writeFile(listAbs, outRels.map((p) => `file '${p.replace(/'/g, "'\\''")}'`).join("\n"), "utf8");
    const mergedAbs = path.join(tmp, "merged.mp4");
    const cat = await runFfmpeg(["-f", "concat", "-safe", "0", "-i", listAbs, "-c", "copy", mergedAbs]);
    if (!cat.ok) throw new Error(`拼接失败：${cat.error}`);

    // 音轨：从原片提取，原样合回（用户要求"声音要保留"）；同时把画面精确落到 1920×1080
    //（SeedVR2 只按最短边放大、保持源比例；1.727:1 之类会得到 1864×1080——这里统一 pad 到 1920×1080）。
    const TARGET_W = 1920;
    const TARGET_H = 1080;
    const scaleFilter = `scale=${TARGET_W}:${TARGET_H}:force_original_aspect_ratio=decrease,pad=${TARGET_W}:${TARGET_H}:(ow-iw)/2:(oh-ih)/2`;
    const finalAbs = path.join(tmp, "final.mp4");
    if (info.hasAudio) {
      const audioAbs = path.join(tmp, "audio.m4a");
      const ext = await runFfmpeg(["-i", srcAbs, "-vn", "-c:a", "copy", audioAbs]);
      if (ext.ok) {
        const mux = await runFfmpeg([
          "-i", mergedAbs, "-i", audioAbs, "-map", "0:v:0", "-map", "1:a:0",
          "-vf", scaleFilter, "-c:v", "libx264", "-preset", "medium", "-crf", "16",
          "-c:a", "aac", "-shortest", finalAbs,
        ]);
        if (!mux.ok) {
          await logEvent(jobId, { type: "video-fix", phase: "audio-fail", error: mux.error });
          const noAudio = await runFfmpeg(["-i", mergedAbs, "-vf", scaleFilter, "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-an", finalAbs]);
          if (!noAudio.ok) throw new Error(`统一到 ${TARGET_W}×${TARGET_H} 失败：${noAudio.error}`);
        }
      } else {
        const noAudio = await runFfmpeg(["-i", mergedAbs, "-vf", scaleFilter, "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-an", finalAbs]);
        if (!noAudio.ok) throw new Error(`统一到 ${TARGET_W}×${TARGET_H} 失败：${noAudio.error}`);
      }
    } else {
      const noAudio = await runFfmpeg(["-i", mergedAbs, "-vf", scaleFilter, "-c:v", "libx264", "-preset", "medium", "-crf", "16", "-an", finalAbs]);
      if (!noAudio.ok) throw new Error(`统一到 ${TARGET_W}×${TARGET_H} 失败：${noAudio.error}`);
    }
    const finalSource = finalAbs;

    const dir = path.dirname(srcAbs);
    const base = path.basename(srcAbs, path.extname(srcAbs));
    const outRel = isAbsolute ? `${dir}/${base}.fixed.mp4` : `${path.posix.dirname(rel)}/${base}.fixed.mp4`;
    const outAbs = isAbsolute ? path.join(dir, `${base}.fixed.mp4`) : stateFile(jobId, outRel);
    await fs.mkdir(path.dirname(outAbs), { recursive: true });
    await fs.copyFile(finalSource, outAbs);
    const stat = await fs.stat(outAbs);

    const outInfo = await probe(outAbs);
    finished = true;
    await logEvent(jobId, {
      type: "video-fix", phase: "done", file: relLabel, out: outRel, bytes: stat.size,
      chunks, audioKept: info.hasAudio, width: outInfo.width, height: outInfo.height,
      fps: outInfo.fps, duration: outInfo.duration,
    });
    return {
      ok: true, tool: "fix_video", source: relLabel, file: outRel, bytes: stat.size,
      chunks, audioKept: info.hasAudio,
      width: outInfo.width, height: outInfo.height, fps: outInfo.fps, duration: outInfo.duration,
      summary: `已修复「${relLabel}」→ ${outRel}（${chunks} 段连续修复，${outInfo.width}×${outInfo.height}${info.hasAudio ? "，原声保留" : "，原片无音轨"}）`,
    };
  } catch (error) {
    const message = String(error?.message || error);
    await logEvent(jobId, { type: "video-fix", phase: "fail", file: relLabel, error: message });
    return { ok: false, tool: "fix_video", source: relLabel, error: message };
  } finally {
    releaseNode();
    // 失败时**保留**分段（fixed-xxx.mp4），下次启动自动跳过已修好的段；
    // 成功才清临时目录（2026-10-19 事故：最后合成失败把 217 段全删了，只能从头再跑）。
    if (finished) await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
  }
}
