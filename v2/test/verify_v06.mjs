// 0.6 起任务/取消/上传 —— **真跑**验证（会真实调用 LLM 跑一小段总控）。
// 用法：node test/verify_v06.mjs
// 自己拉起一个临时服务实例（PORT=8792，避开 8790），跑完即关。
// 验证：①建任务并真的跑起来 ②上传落盘 ③取消真停 ④错误如实。
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { DATA_DIR } from "../lib/paths.js";

const V2_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8792;
const HOST = "127.0.0.1";
const STORY = [
  "雨下了一整夜，老周蹲在修表摊的棚子底下抽烟。",
  "一个年轻女人踩着水洼走进来，右腿的义肢发出咔哒声。",
  "老周递给她一条干毛巾和半碗热汤。",
  "女人道谢后把汤喝完，起身往市场口走去。",
].join("\n");

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

function req(rawPath, { method = "GET", headers = {}, body = null } = {}) {
  return new Promise((resolve, reject) => {
    const r = http.request({ host: HOST, port: PORT, path: rawPath, method, headers }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        const buf = Buffer.concat(chunks);
        let json = null;
        try { json = JSON.parse(buf.toString("utf8")); } catch { json = null; }
        resolve({ status: res.statusCode, headers: res.headers, bytes: buf.length, body: buf.toString("utf8"), json });
      });
    });
    r.on("error", reject);
    r.end(body);
  });
}

function json(body) {
  return { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

function multipart(files) {
  const boundary = `----v06${Math.random().toString(16).slice(2)}`;
  const chunks = [];
  for (const f of files) {
    chunks.push(Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${f.filename}"\r\n`
      + `Content-Type: ${f.type || "application/octet-stream"}\r\n\r\n`));
    chunks.push(Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data));
    chunks.push(Buffer.from("\r\n"));
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`));
  return { headers: { "Content-Type": `multipart/form-data; boundary=${boundary}` }, body: Buffer.concat(chunks) };
}

async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try { const r = await req("/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

// 轮询日志，直到 predicate(lines, body) 为真或超时；返回最后一次的 body。
async function pollLog(jobId, predicate, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  let last = null;
  while (Date.now() < deadline) {
    const r = await req(`/api/jobs/${jobId}/log?tail=200`);
    last = r.json;
    if (r.status === 200 && predicate(r.json?.lines || [], r.json)) return last;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  return last;
}

// 1x1 透明 PNG（真实字节，供"只落盘"验证）
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+M8AAAMBAQAY3Y2wAAAAAElFTkSuQmCC",
  "base64");

const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));

try {
  const up = await waitUp();
  check("服务端启动", up, `http://${HOST}:${PORT} 可访问`);
  if (!up) throw new Error("服务端未起来");

  // ── ① 建任务并真的跑起来 ──
  const created = await req("/api/jobs", { method: "POST", ...json({ name: "v06-验证", story: STORY }) });
  const jobId = created.json?.jobId;
  console.log(`\n[建任务] status=${created.status} jobId=${jobId} note=${created.json?.note}`);
  check("POST /api/jobs 返回 jobId", created.status === 200 && created.json?.ok === true && /^job-/.test(String(jobId)), `status=${created.status} jobId=${jobId}`);

  const storyMedia = await req(`/media/${jobId}/story.txt`);
  check("story.txt 已落盘（经 /media 读回）", storyMedia.status === 200 && storyMedia.body.includes("老周"), `status=${storyMedia.status} bytes=${storyMedia.bytes}`);
  const storyOnDisk = await fs.readFile(path.join(DATA_DIR, jobId, "story.txt"), "utf8").catch(() => "");
  check("story.txt 磁盘内容一致", storyOnDisk.trim() === STORY.trim(), `磁盘 ${storyOnDisk.length} 字 / 期望 ${STORY.length} 字`);

  const single = await req(`/api/jobs/${jobId}`);
  check("GET /api/jobs/<id> 能读到该任务", single.status === 200 && single.json?.job?.id === jobId, `status=${single.status}`);

  // 等总控真的动起来：日志里出现 conductor 事件 + call_agent（子 agent 被调用）
  const logAfter = await pollLog(jobId, (lines) => lines.some((l) => l.type === "conductor" && l.phase === "action") && lines.some((l) => l.type === "call_agent"), 180000);
  const conductorActions = (logAfter?.lines || []).filter((l) => l.type === "conductor" && l.phase === "action");
  const callAgents = (logAfter?.lines || []).filter((l) => l.type === "call_agent");
  console.log(`[总控] conductor action 事件 ${conductorActions.length} 条；call_agent 事件 ${callAgents.length} 条`);
  if (conductorActions[0]) console.log(`[总控首轮] ${conductorActions[0].say} → calls=${JSON.stringify(conductorActions[0].calls)}`);
  check("总控真的跑起来（有 conductor action）", conductorActions.length > 0, `conductor action=${conductorActions.length}`);
  check("总控真的在调度子 agent（有 call_agent）", callAgents.length > 0, `call_agent=${callAgents.length} 首个=${callAgents[0]?.agent || "?"}`);

  // 会话文件在长（conductor.jsonl 存在且非空）
  const sessRes = await req(`/api/jobs/${jobId}/sessions`);
  const conductorSession = (sessRes.json?.agents || []).find((a) => a.id === "conductor");
  const condFile = path.join(DATA_DIR, jobId, "sessions", "conductor.jsonl");
  const condStat = await fs.stat(condFile).catch(() => null);
  console.log(`[会话] agents=${JSON.stringify((sessRes.json?.agents || []).map((a) => `${a.id}(${a.entries})`))}`);
  check("sessions/conductor.jsonl 在长", Boolean(conductorSession) && conductorSession.entries > 0 && condStat && condStat.size > 0, `conductor 条数=${conductorSession?.entries} 字节=${condStat?.size}`);

  // ── ② 上传参考图（multipart，只落盘）──
  const up1 = await req(`/api/jobs/${jobId}/uploads`, { method: "POST", ...multipart([
    { filename: "ref-a.png", type: "image/png", data: TINY_PNG },
    { filename: "../../../evil.png", type: "image/png", data: TINY_PNG },
  ]) });
  const uploadedNames = (up1.json?.files || []).map((f) => f.name);
  console.log(`[上传] status=${up1.status} files=${JSON.stringify(uploadedNames)}`);
  check("上传返回文件名列表", up1.status === 200 && up1.json?.ok === true && uploadedNames.length === 2, `status=${up1.status} files=${JSON.stringify(uploadedNames)}`);
  const uploadsDir = path.join(DATA_DIR, jobId, "uploads");
  const onDiskUploads = (await fs.readdir(uploadsDir).catch(() => [])).sort();
  check("文件真的落到 uploads/", onDiskUploads.length === 2, `uploads/=${JSON.stringify(onDiskUploads)}`);
  check("路径穿越文件名被安全化（无 .. 逃逸）", uploadedNames.every((n) => !n.includes("..") && !n.includes("/") && !n.includes("\\")), `names=${JSON.stringify(uploadedNames)}`);
  // 确认没有被写到任务目录之外
  const escaped = await fs.stat(path.join(DATA_DIR, "evil.png")).catch(() => null);
  check("未逃逸到 data/ 之外（data/evil.png 不存在）", escaped === null, `data/evil.png exists=${escaped !== null}`);

  // ── ③ 取消真停 ──
  const cancel = await req(`/api/jobs/${jobId}/cancel`, { method: "POST" });
  console.log(`[取消] status=${cancel.status} running=${cancel.json?.running} note=${cancel.json?.note}`);
  check("cancel 如实返回", cancel.status === 200 && cancel.json?.ok === true, `status=${cancel.status} running=${cancel.json?.running}`);
  const logStop = await pollLog(jobId, (lines) => lines.some((l) => l.type === "job" && (l.phase === "stopped" || l.phase === "crashed")), 60000);
  const stopEvent = (logStop?.lines || []).find((l) => l.type === "job" && (l.phase === "stopped" || l.phase === "crashed"));
  console.log(`[停止事件] ${JSON.stringify(stopEvent)}`);
  check("总控真的停下（job:stopped）", Boolean(stopEvent), JSON.stringify(stopEvent || {}).slice(0, 160));
  const afterCancel = await req(`/api/jobs/${jobId}`);
  check("取消后 running=false", afterCancel.json?.job?.running === false, `running=${afterCancel.json?.job?.running}`);
  // 再取消一次：如实说"没有在跑的总控"，不假装
  const cancel2 = await req(`/api/jobs/${jobId}/cancel`, { method: "POST" });
  check("重复取消如实说明没在跑", cancel2.status === 200 && cancel2.json?.running === false, `running=${cancel2.json?.running} note=${cancel2.json?.note}`);
  const logTail = await req(`/api/jobs/${jobId}/log?tail=6`);
  console.log(`[取消后日志尾部]\n${(logTail.json?.lines || []).map((l) => JSON.stringify(l)).join("\n")}`);

  // ── ④ 错误如实 ──
  const empty = await req("/api/jobs", { method: "POST", ...json({ story: "   " }) });
  check("空 story → 400 并说清原因", empty.status === 400 && String(empty.json?.error || "").includes("story 必填"), `status=${empty.status} error=${empty.json?.error}`);
  const noJob = await req("/api/jobs/no-such-job/log");
  check("不存在的 job → 404", noJob.status === 404, `status=${noJob.status} error=${noJob.json?.error}`);
  const trav = await req(`/media/${jobId}/..%2f..%2fsettings.json`);
  check("路径穿越 → 403/404", trav.status === 403 || trav.status === 404, `status=${trav.status} error=${trav.json?.error}`);
} finally {
  child.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== 0.6 起任务/取消/上传 真跑验证：${results.length - failed.length}/${results.length} 通过 ===`);
process.exit(failed.length ? 1 : 0);
