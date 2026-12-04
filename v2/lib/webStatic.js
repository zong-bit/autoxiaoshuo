// Web 客户端静态托管（唯一实现）：把 `v2/client/build/web` 挂在同一个 Node 服务上。
//
// 为什么放在服务端：用户 2026-10-17 定「先做 Web 版，Mac/Windows 都用浏览器」。
//   · 同一个 origin（默认 8790）→ `/api`、`/media` 不用 CORS；
//   · 构建在 Windows 上 `flutter build web`，服务端直接托管，Mac 打开网址即可。
// 口径：
//   · 只读静态文件，路径必须落在 build/web 内（防目录穿越）；
//   · 找不到文件且路径**没有扩展名** → 回 index.html（SPA 路由兜底）；
//   · index.html 不缓存（发版后浏览器立刻拿新入口），带 hash 的静态资源可缓存。
import fs from "node:fs/promises";
import path from "node:path";
import { V2_ROOT } from "./paths.js";

export const WEB_DIR = path.join(V2_ROOT, "client", "build", "web");

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".wasm": "application/wasm",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".map": "application/json; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".mp4": "video/mp4",
  ".webp": "image/webp",
};

async function statFile(abs) {
  const st = await fs.stat(abs).catch(() => null);
  return st && st.isFile() ? st : null;
}

// 返回 true＝已经响应（或已交给 res）；false＝不是静态文件请求，交回调用方。
export async function serveWeb(req, res, url) {
  if (req.method !== "GET" && req.method !== "HEAD") return false;
  const pathname = decodeURIComponent(url.pathname || "/");
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const abs = path.resolve(WEB_DIR, rel);
  // 防目录穿越：必须仍在 WEB_DIR 内。
  if (abs !== WEB_DIR && !abs.startsWith(WEB_DIR + path.sep)) return false;

  let file = abs;
  let st = await statFile(file);
  if (!st && !path.extname(rel)) {
    file = path.join(WEB_DIR, "index.html");
    st = await statFile(file);
  }
  if (!st) {
    if (pathname === "/" || !path.extname(rel)) {
      res.writeHead(503, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end("Web 客户端还没构建：在 v2/client 执行 `flutter build web`（Flutter 路径见 ARCHITECTURE 顶部），然后刷新。");
      return true;
    }
    return false;
  }

  const ext = path.extname(file).toLowerCase();
  const headers = {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Content-Length": st.size,
    // 构建产物文件名不带 hash（main.dart.js 等）——**必须 no-store**，否则重新构建后浏览器
    // 最多一小时还在跑旧 JS（实测：页面一直是旧版本，必须强刷）。Web 客户端很小，全量 no-store 代价可接受。
    "Cache-Control": "no-store, no-cache, must-revalidate",
  };
  res.writeHead(200, headers);
  if (req.method === "HEAD") { res.end(); return true; }
  const data = await fs.readFile(file);
  res.end(data);
  return true;
}
