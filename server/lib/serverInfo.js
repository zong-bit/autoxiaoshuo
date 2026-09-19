// 服务身份指纹：让每个任务日志和 /api/health 都能看出「哪台机器、哪版代码在执行」。
// 双机共用同一份共享盘代码（W:＝4080 的 E:\autoxiaoshuo）但进程各自启动——
// Node 只在启动时加载代码，磁盘改动不自动生效；旧进程与新代码的行为差异曾造成
// "改了却不生效"的排障黑洞。
// 期8 修正：原先只读 jobs.js 单文件 mtime，期7 拆分后该壳文件不再更新，指纹冻结在
// 09-09 造成误判（实际跑的是新代码）。现取 server/lib 下全部 js 的最新 mtime。
import os from "node:os";
import fsSync from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const startedAt = new Date();

function latestMtime(dir) {
  let max = 0;
  for (const entry of fsSync.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      try {
        max = Math.max(max, latestMtime(full));
      } catch {
        // 子目录不可读时跳过
      }
    } else if (entry.name.endsWith(".js")) {
      max = Math.max(max, fsSync.statSync(full).mtimeMs);
    }
  }
  return max;
}

let codeVersion = "unknown";
try {
  const libDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  // 本地时间显示（用户核对文件 mtime 用本地时区，UTC 会造成"版本号对不上"的困惑）
  codeVersion = new Date(latestMtime(libDir))
    .toLocaleString("sv-SE", { hour12: false })
    .slice(0, 16)
    .replace(" ", " ");
} catch {
  // 指纹缺失仅影响显示，不影响服务
}

export const SERVER_INFO = {
  host: os.hostname(),
  codeVersion,
  pid: process.pid,
  startedAt: startedAt.toISOString(),
};

export function serverInfoLine() {
  return `执行服务：${SERVER_INFO.host}｜代码版本 ${SERVER_INFO.codeVersion}｜PID ${SERVER_INFO.pid}`;
}
