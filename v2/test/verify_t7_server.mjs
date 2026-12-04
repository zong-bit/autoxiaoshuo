// T7 服务端验证（**真跑**）：只读服务 + 目录穿越防护 + 空/异常如实。
// 用法：node test/verify_t7_server.mjs
// 自己拉起一个临时实例（PORT=8791，不占用 8790），跑完即关。
import "./_fixture.mjs";
import http from "node:http";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";

const V2_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PORT = 8791;
const HOST = "127.0.0.1";

const results = [];
function check(name, ok, detail) {
  results.push({ name, ok: Boolean(ok), detail });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

// 原始 HTTP 请求：path 原样发出（不折叠 `..`，才能真正测目录穿越）。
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

async function waitUp() {
  for (let i = 0; i < 60; i += 1) {
    try { const r = await req("/api/jobs"); if (r.status === 200) return true; } catch { /* retry */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  return false;
}

const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
child.stdout.on("data", (d) => process.stdout.write(`[server] ${d}`));
child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));

try {
  const up = await waitUp();
  check("服务端启动", up, `http://${HOST}:${PORT} 可访问`);
  if (!up) throw new Error("服务端未起来");

  // ① 列任务 + 每段状态
  const jobs = await req("/api/jobs");
  const t5 = jobs.json?.jobs?.find((j) => j.id === "t5-live");
  check("GET /api/jobs", jobs.status === 200 && jobs.json?.ok === true, `status=${jobs.status} count=${jobs.json?.count}`);
  check("t5-live 在列且每段带 stage", Boolean(t5) && Array.isArray(t5.segments), t5 ? `segments=${JSON.stringify(t5.segments.map((s) => `#${s.index}:${s.stage}`))}` : "未找到");

  // 会话列表
  const sessions = await req("/api/jobs/t5-live/sessions");
  check("GET /api/jobs/t5-live/sessions", sessions.status === 200 && sessions.json?.ok === true, `status=${sessions.status} count=${sessions.json?.count} agents=${JSON.stringify((sessions.json?.agents || []).map((a) => `${a.id}(${a.entries})`))}`);

  // 单个会话
  const one = await req("/api/jobs/t5-live/sessions/conductor");
  check("GET .../sessions/conductor", one.status === 200 && one.json?.ok === true && Array.isArray(one.json?.entries), `status=${one.status} entries=${one.json?.entries?.length}`);
  const hasRole = (one.json?.entries || []).some((e) => e.role === "system") && (one.json?.entries || []).some((e) => e.role === "user") && (one.json?.entries || []).some((e) => e.role === "assistant");
  check("会话含 system/user/assistant", hasRole, `roles=${JSON.stringify([...new Set((one.json?.entries || []).map((e) => e.role))])}`);

  // 日志尾部
  const log = await req("/api/jobs/t5-live/log?tail=5");
  check("GET .../log?tail=5", log.status === 200 && log.json?.returned === 5, `status=${log.status} total=${log.json?.total} returned=${log.json?.returned}`);

  // state 路由
  const state = await req("/api/jobs/t5-live/state/segments.json");
  check("GET .../state/segments.json", state.status === 200 && Array.isArray(state.json?.data?.segments), `status=${state.status} segments=${state.json?.data?.segments?.length}`);

  // ① 媒体：成片能取到
  const video = await req("/media/t5-live/segments/1/video.mp4");
  check("GET /media/t5-live/segments/1/video.mp4", video.status === 200 && video.bytes > 0, `status=${video.status} Content-Length=${video.headers["content-length"]} 实收字节=${video.bytes}`);
  const png = await req("/media/t5-live/images/character-%E5%B9%B4%E8%BD%BB%E5%A5%B3%E4%BA%BA.png");
  check("GET 角色图 png", png.status === 200 && png.bytes > 0, `status=${png.status} Content-Length=${png.headers["content-length"]}`);

  // ② 目录穿越防护
  for (const bad of [
    "/media/t5-live/../../settings.json",
    "/media/t5-live/%2e%2e/%2e%2e/settings.json",
    "/media/t5-live/segments/1/../../../../data/settings.json",
    "/media/t5-live/..%2f..%2fsettings.json",
  ]) {
    const r = await req(bad);
    check(`目录穿越被拒 ${bad}`, r.status === 403 || r.status === 404, `status=${r.status} body=${(r.json?.error || r.body).slice(0, 60)}`);
  }
  const exeFile = await req("/media/t5-live/story.txt");
  check("允许的 txt 可读", exeFile.status === 200, `status=${exeFile.status} bytes=${exeFile.bytes}`);

  // ④ 空/异常如实
  const noJob = await req("/api/jobs/no-such-job/sessions");
  check("不存在任务 sessions 如实 404", noJob.status === 404 && String(noJob.json?.error || "").includes("没有这个任务"), `status=${noJob.status} error=${noJob.json?.error}`);
  const noLog = await req("/api/jobs/no-such-job/log");
  check("不存在任务 log 如实 404", noLog.status === 404, `status=${noLog.status} error=${noLog.json?.error}`);
  const noAgent = await req("/api/jobs/t5-live/sessions/no_such_agent");
  check("不存在 agent 会话如实 404", noAgent.status === 404 && String(noAgent.json?.error || "").includes("没有这个 agent"), `status=${noAgent.status} error=${noAgent.json?.error}`);

  // 只读：**未补的写方法**仍被拒（POST /api/jobs 现在是建任务接口，不再属于"被拒的写方法"）
  const put = await req("/api/jobs", { method: "PUT" });
  check("未支持的写方法被拒（PUT）", put.status === 405, `status=${put.status} error=${put.json?.error}`);
  // DELETE 现已是受支持的写接口（删任务）；对**不存在的任务**应如实 404（绝不误删真任务）。
  const del = await req("/api/jobs/no-such-job", { method: "DELETE" });
  check("DELETE 不存在的任务如实 404", del.status === 404 && String(del.json?.error || "").includes("没有这个任务"), `status=${del.status} error=${del.json?.error}`);

  // ⑤ 新增写接口的**结构**校验（不触发真实 LLM：只测错误分支与单个任务读接口）
  const noJobSingle = await req("/api/jobs/no-such-job");
  check("不存在任务详情如实 404", noJobSingle.status === 404 && String(noJobSingle.json?.error || "").includes("没有这个任务"), `status=${noJobSingle.status} error=${noJobSingle.json?.error}`);
  const t5Single = await req("/api/jobs/t5-live");
  check("GET /api/jobs/t5-live 返回单个任务", t5Single.status === 200 && t5Single.json?.job?.id === "t5-live", `status=${t5Single.status} segments=${t5Single.json?.job?.segments?.length}`);
  const emptyStory = await req("/api/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ story: "   " }) });
  check("空 story 如实 400", emptyStory.status === 400 && String(emptyStory.json?.error || "").includes("story 必填"), `status=${emptyStory.status} error=${emptyStory.json?.error}`);
  const cancelMissing = await req("/api/jobs/no-such-job/cancel", { method: "POST" });
  check("取消不存在的任务如实 404", cancelMissing.status === 404, `status=${cancelMissing.status} error=${cancelMissing.json?.error}`);
  const uploadMissing = await req("/api/jobs/no-such-job/uploads", { method: "POST", headers: { "Content-Type": "multipart/form-data; boundary=x" }, body: "--x--\r\n" });
  check("给不存在的任务上传如实 404", uploadMissing.status === 404, `status=${uploadMissing.status} error=${uploadMissing.json?.error}`);
  const badUpload = await req("/api/jobs/t5-live/uploads", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
  check("非 multipart 上传如实 400", badUpload.status === 400, `status=${badUpload.status} error=${badUpload.json?.error}`);
} finally {
  child.kill();
}

const failed = results.filter((r) => !r.ok);
console.log(`\n=== T7 服务端验证：${results.length - failed.length}/${results.length} 通过 ===`);
process.exit(failed.length ? 1 : 0);
