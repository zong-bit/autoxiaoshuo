// 服务身份指纹：让每个任务日志和 /api/health 都能看出「哪台机器、哪版代码在执行」。
// 双机共用同一份共享盘代码（W:＝4080 的 E:\autoxiaoshuo）但进程各自启动——
// Node 只在启动时加载代码，磁盘改动不自动生效；旧进程与新代码的行为差异曾造成
// "改了却不生效"的排障黑洞。指纹＝jobs.js 的磁盘 mtime（进程启动那一刻读进内存的版本）。
import os from "node:os";
import fsSync from "node:fs";

const startedAt = new Date();
let codeVersion = "unknown";
try {
  // 本地时间显示（用户核对文件 mtime 用本地时区，UTC 会造成"版本号对不上"的困惑）
  codeVersion = new Date(fsSync.statSync(new URL("./jobs.js", import.meta.url)).mtime)
    .toLocaleString("sv-SE", { hour12: false })
    .slice(0, 16)
    .replace(" ", " ");
} catch {
  // statSync 失败仅意味着指纹缺失，不影响服务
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
