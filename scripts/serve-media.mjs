// 极简静态文件服务器：只服务 W:\data（查看器媒体），端口 8790
// 本机自用，禁止服务工作台(8787)
import http from "node:http";
import fs from "node:fs";
import path from "node:path";

const ROOT = "W:\\data";
const PORT = Number(process.env.PORT || 8790);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".ply": "application/octet-stream",
  ".mp4": "video/mp4",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

const stream = (res, filePath) => {
  const st = fs.statSync(filePath);
  res.writeHead(200, {
    "Content-Type": MIME[path.extname(filePath).toLowerCase()] || "application/octet-stream",
    "Content-Length": st.size,
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(filePath).pipe(res);
};

const server = http.createServer((req, res) => {
  try {
    let url = decodeURIComponent(req.url.split("?")[0]);
    if (url === "/") url = "/index.html";
    const abs = path.normalize(path.join(ROOT, url));
    if (!abs.startsWith(ROOT)) { res.writeHead(403); res.end("forbidden"); return; }
    const st = fs.statSync(abs);
    if (st.isDirectory()) {
      const list = fs.readdirSync(abs);
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(`<meta charset="utf-8"><style>body{font-family:system-ui;background:#14161a;color:#d8dde5;padding:24px}a{color:#5b96e8;text-decoration:none}</style>` +
        `<h3>${url}</h3>` + list.map(f => `<a href="${path.posix.join(url, f)}">${f}</a><br>`).join(""));
      return;
    }
    stream(res, abs);
  } catch (e) {
    res.writeHead(404); res.end("not found: " + req.url);
  }
});

server.listen(PORT, "0.0.0.0", () => {
  console.log(`[serve-media] W:\\data => http://0.0.0.0:${PORT}`);
});