// 缩略图服务：`GET /thumb/<jobId>/<rel>?w=320&v=<bytes>`
//
// 为什么要有（2026-10-22，用户报「网页画布很卡」）：
//   画布一次要铺几十张图，而 /media 返回的是**原始大图**（实测某任务：14 张用户图 137MB、3 张生成图 33MB）。
//   `cacheWidth` 只限制**解码**尺寸，不减少**下载**——浏览器/客户端仍要把整张原图拉下来。于是"一打开画布就卡"。
//   这里用 ffmpeg 生成并缓存小图（宽度按请求钳制），客户端缩略图全部走它。
//
// 边界：只做结构（缩放/缓存/回源），不改内容；任何失败都**回源到 /media**（不静默留白）。
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { createReadStream } from "node:fs";
import { jobDir, safeName } from "./paths.js";
import { resolveExistingFile } from "./mediaRoutes.js";

const CACHE_ROOT = path.join(os.tmpdir(), "h3v2-thumbs");
const inflight = new Map();

function keyOf(rel, width) {
  return crypto.createHash("sha1").update(`${rel}|${width}`).digest("hex").slice(0, 20);
}

function runFfmpeg(args, timeoutMs = 30000) {
  return new Promise((resolve) => {
    let done = false;
    const child = spawn("ffmpeg", args, { windowsHide: true });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill("SIGKILL"); } catch { /* ignore */ }
      resolve(false);
    }, timeoutMs);
    child.on("error", () => { if (!done) { done = true; clearTimeout(timer); resolve(false); } });
    child.on("exit", (code) => { if (!done) { done = true; clearTimeout(timer); resolve(code === 0); } });
  });
}

// 生成/复用缩略图；返回 { ok, file } 或 { ok:false, error }。
// 缓存键＝相对路径 + 宽度；新鲜度按**源文件 mtime** 判断（覆盖重出自动失效）。
export async function ensureThumb(jobId, rel, width) {
  const root = jobDir(safeName(jobId, "job"));
  const src = path.resolve(root, String(rel || ""));
  if (src === root || !src.startsWith(root + path.sep)) return { ok: false, error: "路径越界" };
  const st = await fs.stat(src).catch(() => null);
  if (!st?.isFile()) return { ok: false, error: "源文件不存在" };
  const dir = path.join(CACHE_ROOT, safeName(jobId, "job"));
  const out = path.join(dir, `${keyOf(rel, width)}-w${width}.jpg`);
  const outStat = await fs.stat(out).catch(() => null);
  if (outStat?.isFile() && outStat.size > 0 && outStat.mtimeMs >= st.mtimeMs) return { ok: true, file: out, cached: true };
  const cacheKey = `${jobId}|${rel}|${width}`;
  if (inflight.has(cacheKey)) return inflight.get(cacheKey);
  const task = (async () => {
    await fs.mkdir(dir, { recursive: true });
    // 临时文件必须**保留 .jpg 后缀**：ffmpeg 靠扩展名推断输出封装格式，`xxx.jpg.tmp-…` 会报
    // "Unable to find a suitable output format"（实测回源成了 14.5MB 原图）。
    const tmp = `${out}.tmp-${process.pid}-${Date.now()}.jpg`;
    const args = [
      "-y", "-loglevel", "error", "-i", src,
      "-vf", `scale='min(${width},iw)':-2`,
      "-frames:v", "1", "-q:v", "5", tmp,
    ];
    const ok = await runFfmpeg(args);
    if (!ok) { await fs.rm(tmp, { force: true }).catch(() => {}); return { ok: false, error: "ffmpeg 生成缩略图失败" }; }
    await fs.rename(tmp, out).catch(async () => {
      await fs.rm(out, { force: true }).catch(() => {});
      await fs.rename(tmp, out);
    });
    return { ok: true, file: out, cached: false };
  })().finally(() => inflight.delete(cacheKey));
  inflight.set(cacheKey, task);
  return task;
}

export async function serveThumb(req, res, rawJobId, rawRel, searchParams) {
  const jobId = safeName(decodeURIComponent(rawJobId || ""), "");
  if (!jobId) return sendJson(res, 400, { ok: false, error: "缺少 jobId" });
  let rel = String(rawRel || "");
  try { rel = decodeURIComponent(rel); } catch { /* keep */ }
  const want = Number(searchParams?.get("w") || 320);
  const width = Math.max(64, Math.min(1280, Number.isFinite(want) ? Math.round(want) : 320));

  // 旧卡片的宽容路径（原始名 → safeName）：缩略图也要认得，否则历史任务照样 404。
  const picked = await resolveExistingFile(jobDir(jobId), rel);
  if (!picked.abs) return sendJson(res, 404, { ok: false, jobId, path: rel, error: `文件不存在：${rel}` });
  const useRel = picked.alt ? path.relative(jobDir(jobId), picked.abs).split(path.sep).join("/") : rel;

  const thumb = await ensureThumb(jobId, useRel, width).catch((error) => ({ ok: false, error: String(error?.message || error) }));
  if (!thumb.ok) {
    // 失败回源：302 到原图（客户端仍能显示，只是大一点）。不静默留白。
    const q = searchParams?.get("v");
    const loc = `/media/${encodeURIComponent(jobId)}/${useRel.split("/").map(encodeURIComponent).join("/")}${q ? `?v=${encodeURIComponent(q)}` : ""}`;
    res.writeHead(302, { Location: loc, "Cache-Control": "no-store" });
    return res.end();
  }
  const stat = await fs.stat(thumb.file);
  res.writeHead(200, {
    "Content-Type": "image/jpeg",
    "Content-Length": stat.size,
    // 缩略图按源 mtime 失效；URL 带 v=<bytes>，内容变了 URL 也变，浏览器缓存无妨。
    "Cache-Control": "public, max-age=86400",
  });
  return createReadStream(thumb.file).pipe(res);
}

function sendJson(res, status, body) {
  const text = JSON.stringify(body);
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Content-Length": Buffer.byteLength(text) });
  res.end(text);
}
