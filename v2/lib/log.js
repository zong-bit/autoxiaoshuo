// 全过程如实日志（append-only，一行一个 JSON 事件）。
// 唯一职责：把"谁在什么时候做了什么、成没成"原样落盘。写失败**抛错**，绝不静默当成功。
import fs from "node:fs/promises";
import { jobDir, logFile } from "./paths.js";

// 北京时间 ISO（与旧仓库会话 at 口径一致；本机时区 Asia/Shanghai，带 +08:00 偏移）
export function nowIso(date = new Date()) {
  const pad = (n, w = 2) => String(n).padStart(w, "0");
  const offset = -date.getTimezoneOffset();
  const sign = offset >= 0 ? "+" : "-";
  const oh = pad(Math.floor(Math.abs(offset) / 60));
  const om = pad(Math.abs(offset) % 60);
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${pad(date.getMilliseconds(), 3)}`
    + `${sign}${oh}:${om}`;
}

// 追加一条日志事件，返回落盘后的对象（含 at）。await 保证"事件先落盘、再做下一步"。
export async function logEvent(jobId, event) {
  const record = { at: nowIso(), ...event };
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await fs.appendFile(logFile(jobId), `${JSON.stringify(record)}\n`, "utf8");
  return record;
}
