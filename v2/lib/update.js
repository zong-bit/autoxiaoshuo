// 客户端在线升级（服务端侧，**唯一一份实现**）：扫安装包目录 → 按**数字版本**挑最新 → 如实回报。
//
// 口径（与旧系统 server/lib/clientUpdate.js 同源）：
//   · 安装包命名 = H3剧情工作台_v2_Setup_<版本>.exe（与 v2/client/installer.iss 的 OutputBaseFilename 同源；
//     版本号唯一来源＝v2/client/pubspec.yaml 的 version，由 client/build-installer.ps1 同步写进 iss）。
//   · hasUpdate 只有「最新包版本 **严格大于** 本机版本」才为 true（只升不降：本机 ≥ 最新包时绝不提示更新）。
//   · 没有可用安装包 / current 缺失或非法 → **如实说**（不编版本号、不报假成功、不 500）。
//
// 铁律：只读安装包目录；只允许读 INSTALLER_DIR 之下的 .exe（防目录穿越）；安装包**二进制不进 JSON**（只回元数据）。
import fs from "node:fs/promises";
import path from "node:path";
import { createReadStream } from "node:fs";
import { INSTALLER_DIR } from "./paths.js";

// 安装包命名（与 installer.iss 的 OutputBaseFilename 同源）：H3剧情工作台_v2_Setup_<版本>.exe
const INSTALLER_NAME_RE = /^H3剧情工作台_v2_Setup_(\d+(?:\.\d+)*)\.exe$/i;

// 数值比较两个点分版本号：a>b 返回正、a<b 返回负、相等返回 0。
// 为什么要自己写：'0.10.0' > '0.9.9' 在**字符串比较**里是 false（逐字符比 '1' < '9'），
// 直接比字符串会把新包当成旧包、永远提示不了更新。
export function compareVersions(a, b) {
  const pa = String(a ?? "").trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  const pb = String(b ?? "").trim().split(".").map((n) => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i += 1) {
    const da = pa[i] ?? 0;
    const db = pb[i] ?? 0;
    if (da !== db) return da - db;
  }
  return 0;
}

// 版本号是否合法（纯数字点分，如 1 / 1.2 / 1.2.3）；带 build（1.2.3+4）按 + 前部分比。
// 认不出（"abc" / "v2" / 空）→ null（调用方据此如实提示，不硬猜）。
export function parseVersion(text) {
  const raw = String(text ?? "").trim();
  if (!raw) return null;
  const body = raw.split("+")[0];
  if (!/^\d+(?:\.\d+)*$/.test(body)) return null;
  return body.split(".").map((n) => Number.parseInt(n, 10));
}

// 从文件名提取版本（唯一口径）：优先 `_Setup_<版本>`；认不出再取文件名里最后一段点分数字（兜底，不改变主口径）。
export function versionFromFilename(name) {
  const raw = String(name ?? "");
  const m = INSTALLER_NAME_RE.exec(raw);
  if (m) return m[1];
  const tail = raw.replace(/\.[^.]+$/, "");
  const all = tail.match(/\d+(?:\.\d+)+/g);
  return all && all.length ? all[all.length - 1] : "";
}

// 扫安装包目录（**只读**）。返回 { ok, dir, items:[{version,file,absPath,bytes,mtime}], error? }，items 按版本升序。
export async function scanInstallers(dir = INSTALLER_DIR) {
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch (error) {
    return { ok: false, dir, items: [], error: `安装包目录不存在或不可读：${dir}（${error?.code || error?.message || error}）` };
  }
  const items = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (!/\.exe$/i.test(entry.name)) continue; // 只认 .exe
    const version = versionFromFilename(entry.name);
    if (!parseVersion(version)) continue;
    const absPath = path.join(dir, entry.name);
    let stat;
    try { stat = await fs.stat(absPath); } catch { continue; }
    items.push({ version, file: entry.name, absPath, bytes: stat.size, mtime: stat.mtime.toISOString() });
  }
  items.sort((x, y) => compareVersions(x.version, y.version));
  return { ok: true, dir, items };
}

// 挑最新（**唯一实现**）：数字比较，最大者；空列表 → null。
export function pickLatest(items) {
  if (!Array.isArray(items) || !items.length) return null;
  return items.reduce((best, cur) => (best == null || compareVersions(cur.version, best.version) > 0 ? cur : best), null);
}

// GET /api/update?current=<版本> 的唯一实现：只回**元数据**（版本/文件名/字节数/构建时间/下载地址）。
export async function getUpdateInfo(currentRaw) {
  const scan = await scanInstallers();
  const current = String(currentRaw ?? "").trim();
  const cur = parseVersion(current);
  const latestItem = pickLatest(scan.items);
  const latest = latestItem
    ? {
      version: latestItem.version,
      file: latestItem.file,
      bytes: latestItem.bytes,
      mtime: latestItem.mtime,
      downloadUrl: "/api/update/download",
    }
    : null;

  let hasUpdate = false;
  let note;
  if (!scan.ok) {
    note = `没有可用的安装包：${scan.error}`;
  } else if (!latest) {
    note = "没有可用的安装包：安装包目录里没有形如「H3剧情工作台_v2_Setup_<版本>.exe」的文件";
  } else if (!cur) {
    note = current
      ? `当前版本「${current}」不是合法版本号（形如 1.2.3），无法判断是否有更新；服务端最新版本是 ${latest.version}`
      : `请求未带 current（当前版本），无法判断是否有更新；服务端最新版本是 ${latest.version}`;
  } else {
    // 注意：cur 是 parseVersion 出来的**数字数组**，不能直接喂给 compareVersions（它按字符串分段）。
    // 这里用规范化后的点分字符串（cur.join(".")）比较，口径与旧系统一致：最新包版本 **严格大于** 当前版本才算有更新。
    const cmp = compareVersions(latest.version, cur.join("."));
    hasUpdate = cmp > 0;
    if (hasUpdate) note = `有新版本 ${latest.version}（当前 ${current}）`;
    else if (cmp === 0) note = `当前已是最新版本 ${latest.version}`;
    else note = `当前版本 ${current} 比服务端最新版本 ${latest.version} 还新（只提示不拒绝，不回退）`;
  }

  return {
    ok: true,
    latest,
    current,
    hasUpdate,
    note,
    installerCount: scan.items.length,
    dir: scan.dir,
    available: scan.items.map((x) => x.version),
  };
}

// GET /api/update/download 的唯一实现：流式下发**最新**安装包（带 Content-Length 与 Content-Disposition）。
// 安全：路径由 scanInstallers 在 INSTALLER_DIR 内列出，仍再校验一次（必须在本目录内、必须是 .exe）→ 防目录穿越。
export async function handleUpdateDownload(req, res, { sendJson }) {
  const scan = await scanInstallers();
  const latestItem = pickLatest(scan.items);
  if (!latestItem) {
    const error = scan.ok
      ? "没有可用的安装包：安装包目录里一个可解析的 .exe 都没有"
      : `没有可用的安装包：${scan.error}`;
    return sendJson(res, 404, { ok: false, error });
  }
  const root = path.resolve(INSTALLER_DIR);
  const abs = path.resolve(latestItem.absPath);
  if (!abs.startsWith(root + path.sep) || path.extname(abs).toLowerCase() !== ".exe") {
    return sendJson(res, 403, { ok: false, error: "拒绝下载：只允许读安装包目录下的 .exe" });
  }
  let stat;
  try {
    stat = await fs.stat(abs);
  } catch {
    return sendJson(res, 404, { ok: false, error: `安装包不存在：${latestItem.file}` });
  }
  res.writeHead(200, {
    "Content-Type": "application/vnd.microsoft.portable-executable",
    "Content-Length": stat.size,
    // 文件名与版本对得上：就是磁盘上那个最新安装包的真实文件名（如 H3剧情工作台_v2_Setup_0.7.1.exe）
    "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(latestItem.file)}`,
    "X-Latest-Version": latestItem.version,
  });
  if (req.method === "HEAD") return res.end();
  return createReadStream(abs).pipe(res);
}
