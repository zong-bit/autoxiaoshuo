// 视频超分「看门狗」：定时任务每小时跑一次。
// 职责：确认那条 21 分钟的视频超分还在正常推进；挂了就自动重启。
// 判定：
//   · 输出 `<源名>.fixed.mp4` 已存在 → done（不再启动）。
//   · 有 node 进程在跑 run-video-fix.mjs / tmp-run-fix.mjs → 看最近一条 video-fix 日志；
//     超过 STALL_MINUTES 分钟没有任何新事件 → 判卡死，杀掉重启。
//   · 没有进程且未完成 → 直接重启。
// 输出一段 JSON，供定时任务的 agent 直接汇报。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const ROOT = "E:/autoxiaoshuo/v2";
const SOURCE = "E:/autoxiaoshuo/out/e3b707ba2520fe1b52f1f397049bafcd_raw.mp4";
const OUT = "E:/autoxiaoshuo/out/e3b707ba2520fe1b52f1f397049bafcd_raw.fixed.mp4";
const LOG = path.join(ROOT, "data/job-ed4254/log.ndjson");
const RUN_SCRIPT = path.join(ROOT, "tools/run-video-fix.mjs");
const RUN_LOG = path.join(ROOT, "tmp-fix-run.out.log");
const ERR_LOG = path.join(ROOT, "tmp-fix-run.err.log");
const STALL_MINUTES = 30;

async function exists(p) {
  return fs.access(p).then(() => true).catch(() => false);
}

async function runningProcesses() {
  try {
    const { stdout } = await execFileP("powershell.exe", [
      "-NoProfile", "-Command",
      "Get-CimInstance Win32_Process -Filter \"Name='node.exe'\" | Select-Object ProcessId,CommandLine | ConvertTo-Json -Compress",
    ], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
    const raw = String(stdout || "").trim();
    if (!raw) return [];
    const list = JSON.parse(raw);
    return (Array.isArray(list) ? list : [list])
      .filter((p) => /run-video-fix\.mjs|tmp-run-fix\.mjs/.test(String(p?.CommandLine || "")));
  } catch {
    return [];
  }
}

async function lastVideoFixEvent() {
  try {
    const text = await fs.readFile(LOG, "utf8");
    const lines = text.split("\n").filter(Boolean);
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      try {
        const obj = JSON.parse(lines[i]);
        if (obj?.type === "video-fix") return obj;
      } catch { /* 跳过坏行 */ }
    }
  } catch { /* 日志不在 */ }
  return null;
}

async function startRun() {
  const errHandle = await fs.open(ERR_LOG, "a").catch(() => null);
  await execFileP("powershell.exe", [
    "-NoProfile", "-Command",
    `Start-Process -FilePath 'C:\\Program Files\\nodejs\\node.exe' -ArgumentList '${RUN_SCRIPT.replace(/'/g, "''")}','${SOURCE.replace(/'/g, "''")}','flashvsr','6','http://127.0.0.1:8188' -WorkingDirectory '${ROOT}' -RedirectStandardOutput '${RUN_LOG.replace(/'/g, "''")}' -RedirectStandardError '${ERR_LOG.replace(/'/g, "''")}' -WindowStyle Hidden`,
  ], { windowsHide: true });
  if (errHandle) await errHandle.close().catch(() => {});
}

const outExists = await exists(OUT);
if (outExists) {
  console.log(JSON.stringify({ ok: true, state: "done", output: OUT, note: "修复已完成，无需重启" }, null, 2));
  process.exit(0);
}

const procs = await runningProcesses();
const last = await lastVideoFixEvent();
const lastAt = last?.at ? Date.parse(last.at) : 0;
const ageMinutes = lastAt ? Math.round((Date.now() - lastAt) / 60000) : null;
const phase = last?.phase || "";
const stalled = Boolean(lastAt && ageMinutes != null && ageMinutes > STALL_MINUTES);

// 2026-10-19 事故：217 段全跑完后，最后 1080p 合成写 C: 报 No space left on device；
//   进程退出、产物不存在 → 旧逻辑当成"没进程"直接从头重启，白跑两个多小时。
//   **失败是终态，不是卡死**：没有进程且最后一条是 fail/audio-fail → 只报告，不重启。
const terminalFailure = phase === "fail" || phase === "audio-fail";
if (!procs.length && terminalFailure) {
  console.log(JSON.stringify({
    ok: true, state: "failed",
    lastPhase: phase, lastChunk: last?.chunk ?? null, lastChunks: last?.chunks ?? null,
    error: String(last?.error || ""),
    note: "上一次超分以失败结束（不是卡死）——不自动从头重启；先清盘/修问题再手动跑",
  }, null, 2));
  process.exit(0);
}

// 启动前先看临时盘空间：不够就别开（开了也会在最后合成时失败）。
async function freeGB(dir) {
  try {
    const s = await fs.statfs(dir);
    return (Number(s.bavail) * Number(s.bsize)) / 1024 ** 3;
  } catch {
    return null;
  }
}
const free = await freeGB("E:/autoxiaoshuo");
const NEED_GB = 12;
if (free != null && free < NEED_GB) {
  console.log(JSON.stringify({
    ok: true, state: "disk-low", freeGB: Math.round(free * 10) / 10, needGB: NEED_GB,
    note: "临时盘（E:）剩余空间不足，不启动超分",
  }, null, 2));
  process.exit(0);
}

if (procs.length && !stalled) {
  console.log(JSON.stringify({
    ok: true, state: "running", pids: procs.map((p) => p.ProcessId),
    lastPhase: phase, lastChunk: last?.chunk ?? null, lastChunks: last?.chunks ?? null,
    minutesSinceLastEvent: ageMinutes, note: "正在正常推进，不干预",
  }, null, 2));
  process.exit(0);
}

// 卡死 → 杀掉旧进程再重启；没进程 → 直接重启。
for (const p of procs) {
  try { await execFileP("powershell.exe", ["-NoProfile", "-Command", `Stop-Process -Id ${Number(p.ProcessId)} -Force`], { windowsHide: true }); } catch { /* 忽略 */ }
}
await startRun();
console.log(JSON.stringify({
  ok: true, state: procs.length ? "restarted-after-stall" : "restarted",
  killedPids: procs.map((p) => p.ProcessId),
  lastPhase: phase, lastChunk: last?.chunk ?? null, lastChunks: last?.chunks ?? null,
  minutesSinceLastEvent: ageMinutes,
  note: "已重新启动超分（从头开始；原片不会被动）",
}, null, 2));
