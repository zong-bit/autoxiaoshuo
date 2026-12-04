// 媒体服务 / 下载路由（**唯一一份实现**；server.js 只做转发——主路由文件按 500/600 行铁律瘦身）。
//   GET /media/<jobId>/<rel>                        读 v2/data/<jobId>/ 下的图片/视频/txt（防目录穿越；支持 Range）
//   GET /api/jobs/<id>/mediainfo?path=              某文件真实分辨率/时长（ffprobe；只读）
//   GET /api/jobs/<id>/download?segment=&tier=      某段某档成片（附件流）
//   GET /api/jobs/<id>/download/all?tier=           全部成片打成 zip 流式下载
import fs from "node:fs/promises";
import { createReadStream } from "node:fs";
import path from "node:path";
import { jobDir, stateFile, safeName, safeNameRelPath, SEG, parseSegIndex, isSegIndex, segLabel } from "./paths.js";
import { segmentStatus, resolveSegmentVideo } from "./state.js";
import { loadSettings } from "./settings.js";
import { logEvent } from "./log.js";
import { probeMedia } from "./mediainfo.js";
import { planZipEntries, streamZipResponse, zipBaseName } from "./zip.js";
import { sendJson, dirExists, MEDIA_TYPES } from "./httpUtil.js";

// —— /media/<jobId>/<rel> ——（防目录穿越；支持 Range 供视频拖动）
export function resolveMedia(rawJobId, rawRel) {
  const jobId = safeName(decodeURIComponent(rawJobId), "");
  if (!jobId) return { status: 400, body: { ok: false, error: "缺少 jobId" } };
  const root = jobDir(jobId);
  let rel;
  try { rel = decodeURIComponent(rawRel); } catch { rel = rawRel; }
  const abs = path.resolve(root, rel);
  // 只允许 root 之内（abs===root 视为非法：要的是文件）
  if (abs === root || !abs.startsWith(root + path.sep)) {
    return { status: 403, body: { ok: false, jobId, path: rel, error: "路径越界：只允许读该任务目录下的文件" } };
  }
  const ext = path.extname(abs).toLowerCase();
  const type = MEDIA_TYPES[ext];
  if (!type) return { status: 403, body: { ok: false, jobId, path: rel, error: `不允许的媒体类型：${ext || "(无扩展名)"}` } };
  return { jobId, abs, rel, type };
}

// 解析"这个相对路径该读哪个文件"（**唯一一份**，纯函数+stat，可测）：
//   ① 精确路径存在 → 用它；
//   ② 否则**旧卡片宽容**（通则「程序必须认得自己写的产物」）：历史数据里闸门卡/状态存过**原始名**拼的路径
//      （如 `images/scene-分租楼窄巷（岔路口）.png`，全角括号），盘上真实文件却是 safeName 版
//      （`…_岔路口_.png`）→ 精确路径 404。按目录**逐段** safeName 再试一次，只在安全路径存在时才用它
//      （不改内容、不造文件）。
//   返回 { abs, alt }（abs 空串＝两处都没有）。真事故 job-097ea4：图在盘上、界面却"加载不出来"。
export async function resolveExistingFile(root, rel) {
  const abs = path.resolve(root, String(rel ?? ""));
  const st = await fs.stat(abs).catch(() => null);
  if (st && st.isFile()) return { abs, alt: false };
  const altRel = safeNameRelPath(rel);
  if (!altRel || altRel === rel) return { abs: "" };
  const altAbs = path.resolve(root, altRel);
  if (altAbs === root || !altAbs.startsWith(root + path.sep)) return { abs: "" };
  const alt = await fs.stat(altAbs).catch(() => null);
  return alt && alt.isFile() ? { abs: altAbs, alt: true } : { abs: "" };
}

export async function serveMedia(req, res, rawJobId, rawRel) {
  const resolved = resolveMedia(rawJobId, rawRel);
  if (resolved.status) return sendJson(res, resolved.status, resolved.body);
  const { jobId, rel, type } = resolved;
  const picked = await resolveExistingFile(jobDir(jobId), rel);
  if (!picked.abs) return sendJson(res, 404, { ok: false, jobId, path: rel, error: `文件不存在：${rel}` });
  const { abs: absUse } = picked;
  const stat = await fs.stat(absUse);
  const range = String(req.headers.range || "").trim();
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (match) {
      const start = match[1] ? Number(match[1]) : 0;
      const end = match[2] ? Number(match[2]) : stat.size - 1;
      if (start > end || end >= stat.size) {
        res.writeHead(416, { "Content-Range": `bytes */${stat.size}` });
        return res.end();
      }
      res.writeHead(206, {
        "Content-Type": type,
        "Content-Length": end - start + 1,
        "Content-Range": `bytes ${start}-${end}/${stat.size}`,
        "Accept-Ranges": "bytes",
      });
      return createReadStream(absUse, { start, end }).pipe(res);
    }
  }
  // 图片/视频一律 `no-store`：本机工作台，产物会被**覆盖重出**（同 URL 内容变）——不缓存，免客户端拿到旧图。
  res.writeHead(200, { "Content-Type": type, "Content-Length": stat.size, "Accept-Ranges": "bytes", "Cache-Control": "no-store" });
  return createReadStream(absUse).pipe(res);
}

// —— 下载：解析某段某档的成片文件（相对 job 根的路径）——
// 正片档优先 video.final.mp4；没有则回退老任务 video.mp4（如实标注 legacy）。草稿档＝video.draft.mp4。
async function resolveDownloadFile(jobId, segment, tier) {
  const n = parseSegIndex(segment);
  if (!isSegIndex(n)) return { status: 400, error: `segment 必须是段号（如 12 / 12-1；实际 ${segment}）` };
  const wantDraft = String(tier || "").toLowerCase() === "draft";
  const video = await resolveSegmentVideo(jobId, n);
  if (wantDraft) {
    if (!video.draft.exists) return { status: 404, error: `第 ${n} 段没有草稿档成片（${SEG.videoDraft} 未产出）` };
    return { tier: "draft", rel: video.draft.file, legacy: false };
  }
  if (video.final.exists) return { tier: "final", rel: video.final.file, legacy: false };
  if (video.legacy.exists) return { tier: "final", rel: video.legacy.file, legacy: true };
  return { status: 404, error: `第 ${n} 段没有正片档成片（${SEG.video} 未产出）` };
}

// 附件下载：只允许 job 目录内的文件（复用 resolveMedia 的越界防线）。
export async function handleDownloadOne(req, res, jobId, url) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const picked = await resolveDownloadFile(jobId, url.searchParams.get("segment"), url.searchParams.get("tier"));
  if (picked.status) return sendJson(res, picked.status, { ok: false, jobId, error: picked.error });
  const resolved = resolveMedia(jobId, picked.rel);
  if (resolved.status) return sendJson(res, resolved.status, { ok: false, jobId, error: resolved.body?.error || "路径不合法" });
  const stat = await fs.stat(resolved.abs).catch(() => null);
  if (!stat || !stat.isFile()) return sendJson(res, 404, { ok: false, jobId, error: `文件不存在：${picked.rel}` });
  const downloadName = `${jobId}_seg${String(Number(url.searchParams.get("segment")))}_${picked.tier}${path.extname(resolved.abs) || ".mp4"}`;
  res.writeHead(200, {
    "Content-Type": resolved.type,
    "Content-Length": stat.size,
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
  });
  return createReadStream(resolved.abs).pipe(res);
}

// 打包下载：把该任务成片打成 zip 流式下载。tier=auto|draft|final|both（**默认 auto**）：
//   · auto（默认）＝**全部已出片子**：每段正片优先、只有草稿的段含草稿（文件名带档位）。
//   · final/draft/both ＝ 显式只打该档 / 两档都要。
// **如实**：包内**总是**附一份「清单.txt」（逐段列档位/大小/缺失）；一段成片都没有 → 404 如实说明（不给空包）。
export async function handleDownloadAll(res, jobId, url) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const settings = await loadSettings().catch(() => null);
  const status = await segmentStatus(jobId, settings);
  if (!status.ok) return sendJson(res, 409, { ok: false, jobId, error: `读不到该任务的段列表：${status.error}` });
  const rawTier = String(url.searchParams.get("tier") || "auto").toLowerCase();
  const tier = ["auto", "draft", "final", "both"].includes(rawTier) ? rawTier : "auto";
  const want = tier === "both" ? ["draft", "final"] : (tier === "auto" ? [] : [tier]);
  const tierLabelOf = (t) => (t === "draft" ? "草稿档" : (t === "final" ? "正片档" : "成片"));

  const media = [];    // 实际要打包的文件
  const missing = [];  // 逐段逐档如实记缺（段号 + 档 + 原因）
  for (const seg of status.segments) {
    const n = seg.index;
    // 存在性看 seg.has.*（seg.files.* 是路径字符串，**恒非空**，不能当存在性用）。
    const hasDraft = seg.has?.videoDraft === true;
    const hasFinal = seg.has?.videoFinal === true;
    const hasLegacy = seg.has?.legacyVideo === true;
    if (tier === "auto") {
      // 正片优先 → 只有草稿的段含草稿（文件名标档位）→ 两档都没有＝如实记缺（不静默少文件）。
      if (hasFinal) media.push({ name: `seg${n}_final.mp4`, filePath: stateFile(jobId, seg.files.videoFinal) });
      else if (hasLegacy) media.push({ name: `seg${n}_final.mp4`, filePath: stateFile(jobId, seg.files.video) });
      else if (hasDraft) media.push({ name: `seg${n}_draft.mp4`, filePath: stateFile(jobId, seg.files.videoDraft) });
      else missing.push({ segment: n, tier: "any", reason: `${SEG.videoDraft} / ${SEG.video} / ${SEG.legacyVideo} 未产出` });
      continue;
    }
    for (const t of want) {
      if (t === "draft") {
        if (hasDraft) media.push({ name: `seg${n}_draft.mp4`, filePath: stateFile(jobId, seg.files.videoDraft) });
        else missing.push({ segment: n, tier: "draft", reason: `${SEG.videoDraft} 未产出` });
      } else if (hasFinal) {
        media.push({ name: `seg${n}_final.mp4`, filePath: stateFile(jobId, seg.files.videoFinal) });
      } else if (hasLegacy) {
        // 老任务只有 video.mp4：作为正片档回退打包（真成片，不算缺失）。
        media.push({ name: `seg${n}_final.mp4`, filePath: stateFile(jobId, seg.files.video) });
      } else {
        missing.push({ segment: n, tier: "final", reason: `${SEG.video} / ${SEG.legacyVideo} 未产出` });
      }
    }
  }
  const plannedMedia = planZipEntries(media);
  if (!plannedMedia.length) {
    const detail = missing.map((m) => `第 ${m.segment} 段${tierLabelOf(m.tier)}`).join("、");
    return sendJson(res, 404, {
      ok: false, jobId, tier, missing,
      error: `该任务没有任何可打包的成片${detail ? `（${detail} 未产出）` : ""}`,
    });
  }

  const entries = [...plannedMedia];
  // **总是**附「清单.txt」：逐段列已含文件（档位 + 大小）+ 缺失段（如实写明未出片）——不许静默少文件。
  entries.push(...planZipEntries([{ name: "清单.txt", content: Buffer.from(buildZipManifest(jobId, tier, plannedMedia, missing), "utf8") }]));
  const segCount = new Set(plannedMedia.map((e) => /^seg([\d.]+)_/.exec(e.name)?.[1]).filter(Boolean)).size;
  const tierLabel = tier === "both" ? "两档" : (tier === "auto" ? "全部已出" : tierLabelOf(tier));
  await logEvent(jobId, { type: "job", phase: "download-zip", ok: true, count: plannedMedia.length, tier, skipped: missing }).catch(() => {});
  return streamZipResponse(res, entries, {
    contentType: "application/zip",
    contentDisposition: `attachment; filename*=UTF-8''${encodeURIComponent(zipBaseName(jobId, segCount, tierLabel))}`,
  });
}

// 包内「清单.txt」正文（如实）：导出档位 + 已包含文件（档位/大小）+ 缺失清单（哪段为什么空）。
function buildZipManifest(jobId, tier, plannedMedia, missing) {
  const tierLabel = tier === "auto" ? "全部已出片子（正片优先，只有草稿的段含草稿）"
    : (tier === "both" ? "两档都要（草稿档 + 正片档）" : (tier === "draft" ? "草稿档" : "正片档"));
  const segCount = new Set(plannedMedia.map((e) => /^seg([\d.]+)_/.exec(e.name)?.[1]).filter(Boolean)).size;
  const tierOfName = (name) => (name.includes("_draft") ? "草稿档" : "正片档");
  const lines = [
    `${jobId} 成片打包清单`,
    "",
    `导出档位：${tierLabel}`,
    `打包时间：${new Date().toISOString()}`,
    `本包共 ${plannedMedia.length} 个成片文件，涉及 ${segCount} 个段。`,
    "",
    "【已包含】",
    ...plannedMedia.map((e) => `  ${e.name}（${tierOfName(e.name)} · ${(e.size / 1024 / 1024).toFixed(1)} MB）`),
    "",
    "【缺失（未出片，故不在本包内）】",
  ];
  const bySeg = new Map();
  for (const m of missing) {
    const t = m.tier === "draft" ? "草稿档" : (m.tier === "final" ? "正片档" : "成片");
    const line = `${t}（${m.reason}）`;
    if (!bySeg.has(m.segment)) bySeg.set(m.segment, []);
    bySeg.get(m.segment).push(line);
  }
  for (const [n, items] of [...bySeg.entries()].sort((a, b) => a[0] - b[0])) {
    lines.push(`  第 ${n} 段：${items.join("、")}`);
  }
  if (!bySeg.size) lines.push("  （无：全部段都已出片）");
  lines.push("");
  return lines.join("\n");
}

// —— /api/jobs/<id>/mediainfo?path= ——（只读，ffprobe）
export async function handleMediaInfo(res, jobId, url) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const rel = url.searchParams.get("path") || "";
  const resolved = resolveMedia(jobId, rel);
  if (resolved.status) return sendJson(res, resolved.status, { ok: false, jobId, path: rel, error: resolved.body?.error || "路径不合法" });
  const info = await probeMedia(resolved.abs);
  return sendJson(res, info.ok ? 200 : 500, { jobId, path: rel, ...info });
}
