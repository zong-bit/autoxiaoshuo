// HTTP 基础工具（**唯一一份实现**）：JSON 响应、请求体读取、multipart 解析、目录判断、媒体类型白名单。
// server.js / assetsHttp.js 共用这一份，避免各写一套（超长主路由文件也据此瘦身）。
import fs from "node:fs/promises";
import zlib from "node:zlib";

export const BODY_LIMIT = 64 * 1024 * 1024; // 上传参考图/库图：单次请求体上限 64MB

// 只读白名单：媒体只允许这几类扩展名（图片/视频/txt）
export const MEDIA_TYPES = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg",
  ".webp": "image/webp", ".gif": "image/gif",
  ".mp4": "video/mp4", ".webm": "video/webm", ".mov": "video/quicktime",
  ".txt": "text/plain; charset=utf-8",
};

// JSON 响应（唯一一份）。
// **gzip（2026-11-28）**：/api/jobs 这类列表在 30+ 段时约 1MB（pretty JSON），
//   远端（Tailscale）每 5 秒拉一次会明显挤占带宽、拉长传输时间 → 偶发超时/断开。
//   浏览器与 Dart 的 http 客户端都自动带 Accept-Encoding: gzip；这里压到 ~1/8。
export function sendJson(res, status, body) {
  const text = `${JSON.stringify(body, null, 2)}\n`;
  const raw = Buffer.from(text, "utf8");
  const accept = String(res?.req?.headers?.["accept-encoding"] || "");
  // **接口响应一律不缓存**（用户 2026-12-05 实障：网页端轮询助理进度，
  //   浏览器把第一次的"空进度"缓存住，之后每 350ms 都拿同一份空响应 → 永远看不到流式输出）。
  const headers = { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" };
  if (raw.length >= 1024 && /\bgzip\b/i.test(accept)) {
    const gz = zlib.gzipSync(raw);
    headers["Content-Encoding"] = "gzip";
    headers["Vary"] = "Accept-Encoding";
    headers["Content-Length"] = gz.length;
    res.writeHead(status, headers);
    res.end(gz);
    return;
  }
  headers["Content-Length"] = raw.length;
  res.writeHead(status, headers);
  res.end(raw);
}

export async function dirExists(dir) {
  try { return (await fs.stat(dir)).isDirectory(); } catch { return false; }
}

// —— 请求体读取（带上限；超限如实报错，不静默截断）——
export function readBody(req, limit = BODY_LIMIT) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on("data", (chunk) => {
      size += chunk.length;
      if (size > limit) { reject(new Error(`请求体过大（> ${limit} 字节）`)); req.destroy(); return; }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

// —— multipart/form-data 解析（只做结构；不解读文件内容）——
// 返回 { parts:[{name,filename,body}], error? }；解析不出就如实报 error，不硬猜。
export function parseMultipart(buffer, boundary) {
  const delim = Buffer.from(`--${boundary}`);
  const headerSep = Buffer.from("\r\n\r\n");
  const parts = [];
  let pos = buffer.indexOf(delim);
  if (pos < 0) return { parts, error: "找不到 multipart 分隔符（boundary 是否对？）" };
  pos += delim.length;
  while (pos < buffer.length) {
    if (buffer.slice(pos, pos + 2).toString() === "--") break; // 结束标记
    if (buffer.slice(pos, pos + 2).toString() === "\r\n") pos += 2;
    else if (buffer[pos] === 0x0a) pos += 1;
    const next = buffer.indexOf(delim, pos);
    if (next < 0) break;
    let chunk = buffer.slice(pos, next);
    if (chunk.slice(-2).toString() === "\r\n") chunk = chunk.slice(0, -2);
    const sep = chunk.indexOf(headerSep);
    if (sep >= 0) {
      const headerText = chunk.slice(0, sep).toString("utf8");
      const body = chunk.slice(sep + headerSep.length);
      const nameMatch = /name="([^"]*)"/i.exec(headerText);
      const fileMatch = /filename="([^"]*)"/i.exec(headerText);
      parts.push({ name: nameMatch ? nameMatch[1] : "", filename: fileMatch ? fileMatch[1] : "", body });
    }
    pos = next + delim.length;
  }
  return { parts };
}
