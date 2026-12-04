// 阻塞/封期（blocked）整条链路的验证（用户 2026-11-18）：
//   ① 封期窗口只有一份（BLOCKED_WINDOW_MS，30 分钟）：dispatch / prepQueue / 台账默认值一致；
//   ② 封期内 cyclePrepare 不调用 LLM（用假端点计数）；
//   ③ 人工解封后立刻可派（台账追加 done，不删历史）；
//   ④ materialsPump 只按 executed 的结果写日志（不把计划里的 action 当成已入队），skipped 原因进台账；
//   ⑤ prepare 失败返回体带 streak / firstAt / lastAt；
//   ⑥ route-skip（route:true）不被面板判成"返工"。
// 数据目录由 _fixture 隔离：只写临时任务目录，真实 v2/data 一个字节都不碰。
//
// 用法：node test/verify_blocked_state.mjs
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import "./_fixture.mjs";
import { assertIsolated, makeFixtureJob } from "./_fixture.mjs";
import { stateFile } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import {
  recordProgress, readProgress, blockedStages, stageFailWindow, unblockStages, BLOCKED_WINDOW_MS,
} from "../lib/taskLedger.js";
import { prepQueueStatus, enqueuePrepare } from "../lib/prepQueue.js";
import { buildDispatchFacts, runDispatch } from "../lib/dispatch.js";
import { materialsPump } from "../lib/scheduler.js";
import { cyclePrepare } from "../lib/cycle.js";
import { callLlm } from "../lib/llm.js";
import { saveSettings } from "../lib/settings.js";
import { buildPipelineStatus } from "../lib/pipelineStatus.js";

assertIsolated();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function appendRaw(job, rows) {
  const file = stateFile(job, "ledger/progress.ndjson");
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.appendFile(file, rows.map((r) => `${JSON.stringify(r)}\n`).join(""), "utf8");
}

async function readLog(job) {
  const text = await fs.readFile(stateFile(job, "log.ndjson"), "utf8").catch(() => "");
  return text.split("\n").filter((line) => line.trim()).map((line) => {
    try { return JSON.parse(line); } catch { return null; }
  }).filter(Boolean);
}

// ───────── ① 窗口只有一份：默认 30 分钟（BLOCKED_WINDOW_MS），与 prepQueue 的跳过一致 ─────────
hr("① 封期窗口统一（30 分钟）：台账默认值 + prepQueue 跳过文案");
{
  check("① BLOCKED_WINDOW_MS = 30 分钟", BLOCKED_WINDOW_MS === 30 * 60 * 1000, String(BLOCKED_WINDOW_MS));

  const job = makeFixtureJob("_verify_blocked_window");
  const oldAt = new Date(Date.now() - 31 * 60 * 1000).toISOString();
  await appendRaw(job, [1, 2, 3].map((i) => ({
    at: oldAt, segment: 5, stage: "prepare", state: "failed", reason: `31 分钟前第 ${i} 次`,
  })));
  await recordProgress(job, { segment: 5, stage: "prepare", state: "failed", reason: "刚刚失败" });
  const byDefault = await stageFailWindow(job, { segment: 5, stage: "prepare" });
  const bySixHours = await stageFailWindow(job, { segment: 5, stage: "prepare", windowMs: 6 * 60 * 60 * 1000 });
  check("① 默认窗口只数 30 分钟内（streak=1）", byDefault.streak === 1, JSON.stringify(byDefault));
  check("① 显式 6 小时窗口数到 4（证明老账只是被窗口排除）", bySixHours.streak === 4, JSON.stringify(bySixHours));
  const blockedDefault = await blockedStages(job);
  const blockedSix = await blockedStages(job, { windowMs: 6 * 60 * 60 * 1000 });
  check("① blockedStages 默认窗口 30 分钟 → 不报（1<3）", blockedDefault.length === 0, JSON.stringify(blockedDefault));
  check("① blockedStages 显式 6 小时 → 报 1 处（4≥3）",
    blockedSix.length === 1 && blockedSix[0].count === 4, JSON.stringify(blockedSix));
  check("① blockedStages 带 firstAt / lastAt",
    Boolean(blockedSix[0]?.firstAt) && Boolean(blockedSix[0]?.lastAt)
    && Date.parse(blockedSix[0].firstAt) <= Date.parse(blockedSix[0].lastAt),
    JSON.stringify(blockedSix[0]));

  // prepQueue：3 次新鲜失败 → 本轮跳过，文案写清"30 分钟后自动再试"。
  const jobQ = makeFixtureJob("_verify_blocked_queue");
  await writeState(jobQ, "segments.json", { segments: [{ index: 1, scene: "测试场景", startUnit: 1, endUnit: 1 }] });
  for (let i = 1; i <= 3; i += 1) {
    await recordProgress(jobQ, { segment: 1, scene: "测试场景", stage: "prepare", state: "failed", reason: `第 ${i} 次失败` });
  }
  await enqueuePrepare(jobQ, [1], { focus: 1 });
  let done = null;
  for (let i = 0; i < 40 && !done; i += 1) {
    await sleep(25);
    done = prepQueueStatus(jobQ).done.find((x) => x.segment === 1);
  }
  check("① prepQueue 封期内跳过该段（不派活）", Boolean(done) && done.ok === false, JSON.stringify(done));
  check("① prepQueue 文案含「30 分钟后自动再试」",
    /30 分钟后自动再试/.test(String(done?.error || "")), String(done?.error || ""));
}

// ───────── ② 封期内 cyclePrepare 不调用 LLM（假端点计数）─────────
hr("② 封期内 prepare 不调用 LLM（注入假端点）");
let fakeServer = null;
let fakeUrl = "";
let requests = 0;
{
  fakeServer = http.createServer((req, res) => {
    requests += 1;
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({
        model: "fake-model",
        choices: [{ message: { role: "assistant", content: "{}" }, finish_reason: "stop" }],
        usage: { prompt_tokens: 1, completion_tokens: 1 },
      }));
    });
  });
  await new Promise((resolve) => fakeServer.listen(0, "127.0.0.1", resolve));
  const port = fakeServer.address().port;
  fakeUrl = `http://127.0.0.1:${port}/v1`;
  const saved = await saveSettings({
    llm: {
      baseUrl: fakeUrl, model: "fake-model", apiFormat: "openai", apiKey: "",
      maxConcurrency: 1, timeoutMs: 3000, disableThinking: true,
      secondary: { enabled: false, baseUrl: "", model: "" },
      extra: [],
    },
  });
  check("② 假 LLM 设置已写入（测试隔离文件）", saved.ok === true, JSON.stringify(saved.errors || saved.ok));

  // 正向对照：假端点确实能被 llm.js 调通（否则"0 次请求"可能只是假端点没配对）。
  requests = 0;
  const direct = await callLlm({
    system: "", messages: [{ role: "user", content: "hi" }], retries: 0,
    settings: { baseUrl: fakeUrl, model: "fake-model", apiFormat: "openai", timeoutMs: 3000, maxConcurrency: 1, disableThinking: true },
  }).catch((error) => ({ text: "", error: String(error?.message || error) }));
  check("② 对照：假端点收到 1 次请求并返回正文", requests === 1 && direct.text === "{}",
    JSON.stringify({ requests, text: direct.text, error: direct.error }));

  const job = makeFixtureJob("_verify_blocked_llm");
  await fs.writeFile(stateFile(job, "story.txt"), "1-1 测试场 <日> <内>\n第一句。第二句。\n", "utf8");
  await writeState(job, "segments.json", {
    segments: [{ index: 1, scene: "1-1 测试场 <日> <内>", startUnit: 1, endUnit: 2 }],
  });
  for (let i = 1; i <= 3; i += 1) {
    await recordProgress(job, { segment: 1, stage: "prepare", state: "failed", reason: `封期第 ${i} 次` });
  }
  requests = 0;
  const startedAt = Date.now();
  const out = await cyclePrepare(job, 1);
  const elapsed = Date.now() - startedAt;
  const logs = await readLog(job);
  check("② 封期内返回 blocked:true 且带 streak/reason",
    out?.ok === false && out?.blocked === true && out?.streak === 3 && Boolean(out?.reason),
    JSON.stringify(out));
  check("② 封期内没有发出任何 LLM 请求", requests === 0, `requests=${requests}`);
  check("② 日志里没有 llm/request（只有 prep-blocked-skip）",
    !logs.some((e) => e?.type === "llm" && e?.phase === "request")
    && logs.some((e) => e?.phase === "prep-blocked-skip"),
    JSON.stringify(logs.map((e) => `${e?.type}/${e?.phase}`)));
  check("② 快速返回（< 2 秒，没进准备链）", elapsed < 2000, `${elapsed}ms`);

  // ───── ③ 人工解封后立刻可派（只追加 done，不删历史）─────
  const before = await readProgress(job);
  const un = await unblockStages(job, { segment: 1, stage: "prepare" });
  const after = await readProgress(job);
  check("③ 解封清楚返回清了几条（1 条）", un.cleared === 1 && un.items[0]?.segment === 1, JSON.stringify(un));
  check("③ 只追加一条 done（历史条数 +1，不删）",
    after.entries.length === before.entries.length + 1
    && after.entries[after.entries.length - 1]?.state === "done"
    && after.entries[after.entries.length - 1]?.by === "manual-unblock",
    JSON.stringify(after.entries[after.entries.length - 1]));
  check("③ 解封后 blockedStages 立刻为空", (await blockedStages(job)).length === 0);
  const facts = await buildDispatchFacts(job);
  check("③ dispatch facts 里该段 blocked 为空（立刻可派）", facts.segments[0]?.blocked?.length === 0,
    JSON.stringify(facts.segments[0]?.blocked));
  const dry = await runDispatch(job, { execute: false });
  check("③ 调度计划里第 1 段重新有可派动作、且不再报 blocked",
    dry.actions.some((a) => Number(a.segment) === 1) && dry.blocked.length === 0,
    JSON.stringify({ actions: dry.actions, blocked: dry.blocked }));
}

// ───────── ④ materialsPump：只按 executed 写日志，skipped 原因进台账 ─────────
hr("④ materialsPump 日志用 executed（queued/skipped），不把计划当已入队");
{
  const job = makeFixtureJob("_verify_materials_exec");
  const fakeDispatch = async () => ({
    plan: {
      actions: [
        { kind: "prepare", segment: 1 },
        { kind: "prepare", segment: 2 },
        { kind: "prepare", segment: 3 },
      ],
      blocked: [],
    },
    executed: { prepare: { ok: true, queued: [1], skipped: [{ segment: 2, reason: "正在准备" }] } },
  });
  const out = await materialsPump(job, { dispatch: fakeDispatch });
  const logs = await readLog(job);
  const reg = logs.filter((e) => e?.type === "materials" && e?.phase === "auto-register").pop();
  check("④ 返回值 queued 只含真正入队的段（1）", JSON.stringify(out.queued) === JSON.stringify([1]), JSON.stringify(out.queued));
  check("④ 日志 queued 只写 executed.queued，不写计划里的第 3 段",
    JSON.stringify(reg?.queued) === JSON.stringify([1]), JSON.stringify(reg?.queued));
  check("④ 日志带 skipped 原因（第 2 段 正在准备）",
    Array.isArray(reg?.skipped) && reg.skipped.some((x) => x.segment === 2 && /正在准备/.test(x.reason)),
    JSON.stringify(reg?.skipped));
  check("④ 日志文案不再声称第 3 段已排进队列", !/第 3 段/.test(String(reg?.note || "")), String(reg?.note || ""));
  const ledger = await readProgress(job);
  check("④ skipped 原因写进台账（state=skipped）",
    ledger.entries.some((e) => e.state === "skipped" && e.segment === 2 && /正在准备/.test(e.reason)),
    JSON.stringify(ledger.entries.filter((e) => e.state === "skipped")));
}

// ───────── ⑤ prepare 失败返回体带 streak / firstAt / lastAt ─────────
hr("⑤ prepare 失败返回体带失败连击与首次/最近时间");
{
  const job = makeFixtureJob("_verify_blocked_failbody");
  const out = await cyclePrepare(job, 1);
  check("⑤ 失败返回体带 streak≥1", out?.ok === false && Number(out?.streak) >= 1, JSON.stringify(out));
  check("⑤ 失败返回体带 firstAt / lastAt（可解析且 first≤last）",
    Boolean(out?.firstAt) && Boolean(out?.lastAt)
    && Number.isFinite(Date.parse(out.firstAt)) && Number.isFinite(Date.parse(out.lastAt))
    && Date.parse(out.firstAt) <= Date.parse(out.lastAt),
    JSON.stringify({ firstAt: out?.firstAt, lastAt: out?.lastAt }));
  const ledger = await readProgress(job);
  const failed = ledger.entries.filter((e) => e.state === "failed").pop();
  check("⑤ 台账失败行带 startedAt / elapsedMs（面板能算跑了多久）",
    Boolean(failed?.startedAt) && Number(failed?.elapsedMs) >= 0, JSON.stringify(failed));
}

// ───────── ⑥ route-skip 不被判"返工" ─────────
hr("⑥ route-skip（route:true）不改变面板的返工判定");
{
  const job = makeFixtureJob("_verify_blocked_route");
  const at = new Date().toISOString();
  const base = [
    { type: "llm", agent: "enrich:acting", round: 1, phase: "request", at, ok: true, endpoint: "http://fake" },
    { type: "session-turn", agent: "enrich:acting", round: 1, phase: "turn", at, ok: true },
  ];
  const skipEvent = { type: "llm", agent: "enrich:acting", round: 1, phase: "route-skip", at, ok: false, route: true };
  const run = async (events) => {
    const st = await buildPipelineStatus({
      jobId: job, settings: { llm: {} }, job: { segments: [], gates: {} }, events,
      running: false, busy: false, tasks: [],
    });
    const acting = st.groups.flatMap((g) => g.agents).find((a) => a.id === "acting");
    return acting || {};
  };
  const withRoute = await run([...base, skipEvent]);
  const withoutRoute = await run([...base, { ...skipEvent, route: false }]);
  check("⑥ route-skip 后状态是 active（不是 rework）、reworks=0",
    withRoute.state === "active" && withRoute.reworks === 0, JSON.stringify(withRoute));
  check("⑥ 对照：同一事件去掉 route:true 会被判 rework（证明判据生效）",
    withoutRoute.state === "rework" && withoutRoute.reworks === 1, JSON.stringify(withoutRoute));
}

await new Promise((resolve) => fakeServer.close(resolve));

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 阻塞/封期验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
