// v0.8.3 验证：**废掉固定轮数硬上限，改为"无进展熔断"**（全程零提交真实 ComfyUI）。
//
// 覆盖：
//   ① 32 段不再被小轮数掐死：mock "每轮都有结构性进展" 的长任务 → 跑到 >100 轮仍在继续、不因轮数停；
//   ② 无进展熔断真触发：mock "连续什么都没产出" → 第 stallTurns 轮如实停+升级（含 完成段数/总段数）；stallTurns 改成 3 → 第 3 轮停；
//   ③ 失败不算进展：mock "同一失败重复" → 判为无进展并停下（日志证据）；
//   ④ 按段数放大（maxTurns>0）：32 段 → 实际上限 = max(基线, 12+6×32)=204 且日志如实打印；maxTurns=0 → 不限制；
//   ⑥ 零提交证据：只读探测真实节点 /queue 前后一致。
//
// **全程零提交 ComfyUI**：所有调用只打到本地 mock LLM；本脚本根本不需要 ComfyUI（测试③用"表里没有该条目"的确定性失败）。
import { useMockLlm } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { jobDir, logFile, stateFile, V2_SETTINGS_FILE, V2_ROOT } from "../lib/paths.js";
import { loadSettings, publicSettings } from "../lib/settings.js";
import { resolveConductorMaxTurns, resolveConductorStallTurns, resolveConductorTurnLimit, conductorTurnFloor, CONDUCTOR_TURN_FLOOR_BASE, CONDUCTOR_TURN_FLOOR_PER_SEGMENT } from "../lib/agentContext.js";
import { runConductor } from "../lib/conductor.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// ───────────────── 本地 mock LLM（按**总控轮次**返回）─────────────────
// 注意：总控会话到压缩起点时，askAgent 会先发一条"请你自己压缩"的额外请求——那**不算一轮**。
// 这里按"非压缩请求"计数＝总控轮次，压缩请求回 {"summary":...}（链路走真实现，轮次不被带偏）。
function makeMockLlmSeq(fn) {
  let turns = 0;
  const reply = (content) => JSON.stringify({ id: "mock", model: "mock-conductor", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } });
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") { res.writeHead(404); return res.end("{}"); }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...msgs].reverse().find((m) => m.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : "";
      res.writeHead(200, { "Content-Type": "application/json" });
      if (text.includes("请你自己压缩")) return res.end(reply(JSON.stringify({ summary: "（mock 摘要：已完成各轮产物均已落盘）" })));
      turns += 1;
      const out = fn(turns);
      return res.end(reply(typeof out === "string" ? out : JSON.stringify(out)));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

async function readLog(jobId) {
  const text = await fs.readFile(logFile(jobId), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
async function writeJson(file, data) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8"); }

// 真跑一套 mock 设置：compute.nodes=[]（**绝不探测/提交任何真实节点**）、llm 指向本地 mock。
function conductorSettings(base, { llmPort, stallTurns = 6, maxTurns = 0 }) {
  const s = JSON.parse(JSON.stringify(publicSettings(base)));
  s.compute = { nodes: [] };
  s.agent = { ...(s.agent || {}), conductor: { stallTurns, maxTurns } };
  useMockLlm(s, `http://127.0.0.1:${llmPort}/v1`, { apiFormat: "openai", model: "mock-conductor", apiKey: "sk-mock", maxTokens: 4096, timeoutMs: 60000, maxConcurrency: 2, mainReasoning: false, temperature: 0.2 });
  return s;
}

// 只读探测真实节点队列（**从不提交**）
function queueProbe(baseUrl) {
  return new Promise((resolve) => {
    let url; try { url = new URL("/queue", baseUrl); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const req = http.get({ host: url.hostname, port: url.port || 80, path: "/queue", timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => { try { const j = JSON.parse(Buffer.concat(chunks).toString("utf8")); resolve({ ok: true, running: (j.queue_running || []).length, pending: (j.queue_pending || []).length }); } catch (e) { resolve({ ok: false, error: e.message }); } });
    });
    req.on("timeout", () => req.destroy(new Error("超时")));
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
  });
}

async function main() {
  const base = await loadSettings({ force: true });
  const settingsSnapshot = await fs.readFile(V2_SETTINGS_FILE, "utf8");
  const realNodes = (base.compute?.nodes || []).map((n) => n.baseUrl);
  const madeJobs = [];

  hr("⑥ 零提交证据：只读探测真实节点 /queue（前）");
  const before = {};
  for (const u of realNodes) { before[u] = await queueProbe(u); console.log(`  ${u} → ${JSON.stringify(before[u])}`); }

  // ───────────────── ① 长任务（每轮都有进展）不被任何轮数掐死 ─────────────────
  hr("① mock '每轮都有结构性进展' 的长任务 → 跑到 >100 轮仍在继续，不因轮数停");
  {
    const jobId = "v083-long"; madeJobs.push(jobId);
    const N = 130; // 第 131 轮收尾（done 同时仍写一份产物）
    const llm = await makeMockLlmSeq((i) => {
      const write = { tool: "write_file", args: { path: `data/${jobId}/progress/turn-${i}.txt`, content: `第 ${i} 轮产物\n${"x".repeat(i)}\n` } };
      if (i > N) return JSON.stringify({ say: "收尾", calls: [write], done: true });
      return JSON.stringify({ say: `第 ${i} 轮：写一份新产物`, calls: [write], done: false });
    });
    const settings = conductorSettings(base, { llmPort: llm.port, stallTurns: 6, maxTurns: 0 });
    const res = await runConductor(jobId, { story: "（验证①：长任务，每轮都有新产物）", settings, maxTurns: null });
    await new Promise((r) => llm.server.close(r));
    const logs = await readLog(jobId);
    const progress = logs.filter((e) => e.type === "conductor" && e.phase === "progress");
    const turnLimits = logs.filter((e) => e.type === "conductor" && e.phase === "turn-limit");
    const maxTurnsEv = logs.filter((e) => e.type === "conductor" && e.phase === "max-turns");
    console.log(`[①] done=${res.done} turns=${res.turns} ok=${res.ok}；progress 事件 ${progress.length} 条；turn-limit 事件 ${turnLimits.length} 条；max-turns 事件 ${maxTurnsEv.length} 条`);
    console.log(`[①] turn-limit 原文：${turnLimits[0]?.note || "(无)"}`);
    for (const t of [1, 50, 100, 131]) {
      const e = progress.find((p) => p.turn === t);
      console.log(`[①] 第 ${t} 轮 progress：progressed=${e?.progressed} stallRun=${e?.stallRun}/${e?.stallTurns} note=${e?.note}`);
    }
    check("① 跑到 >100 轮仍在继续（第 131 轮才 done）", res.done === true && res.turns === N + 1, `turns=${res.turns}`);
    check("① 全程没有因轮数被停（无 max-turns 事件）", maxTurnsEv.length === 0, `max-turns=${maxTurnsEv.length}`);
    check("① maxTurns=0 → 日志如实标注「轮数不限制」", turnLimits[0]?.unlimited === true && /不限制/.test(String(turnLimits[0]?.note)), String(turnLimits[0]?.note));
    check("① 每轮都判为有进展（progressed 全 true）", progress.length === N + 1 && progress.every((p) => p.progressed === true), `progress=${progress.length}`);
    check("① progress 事件带可核证据（新增 N 项）", /新增/.test(String(progress[0]?.evidence)) && Array.isArray(progress[0]?.added) && progress[0].added.length === 1, String(progress[0]?.evidence));
  }

  // ───────────────── ② 无进展熔断（默认 6 轮 / 改成 3 轮行为跟着变）─────────────────
  hr("② mock '连续什么都没产出' → 第 stallTurns 轮如实停+升级（含 完成段数/总段数）");
  {
    const jobId = "v083-stall6"; madeJobs.push(jobId);
    const llm = await makeMockLlmSeq(() => JSON.stringify({ say: "本轮没有动作", calls: [], done: false }));
    const settings = conductorSettings(base, { llmPort: llm.port, stallTurns: 6, maxTurns: 0 });
    const res = await runConductor(jobId, { story: "（验证②：连续无进展）", settings, maxTurns: null });
    await new Promise((r) => llm.server.close(r));
    const logs = await readLog(jobId);
    const esc = logs.find((e) => e.type === "conductor" && e.phase === "escalated");
    const progress = logs.filter((e) => e.type === "conductor" && e.phase === "progress");
    console.log(`[②] escalated=${Boolean(esc)} stalled=${res.stalled} turns=${res.turns}`);
    console.log(`[②] 事件原文：\n${esc?.error || "(无)"}`);
    check("② 默认 stallTurns=6 → 第 6 轮如实停下+升级", res.escalated === true && res.stalled === true && res.turns === 6, `turns=${res.turns}`);
    check("② 升级事件含「完成段数/总段数」", /已完成 0\/0 段/.test(String(esc?.error)), String(esc?.error).split("\n")[1]);
    check("② 每轮都如实记 progress（无进展、累计递增）", progress.length === 6 && progress.every((p) => p.progressed === false) && progress[5]?.stallRun === 6, `progress=${progress.length} 末轮=${progress[5]?.stallRun}`);
    check("② 未判 failed、未弹确认门（返回 escalated 而非 error 崩溃）", res.ok === false && Boolean(esc) && !esc?.failed, `reason=${esc?.reason}`);
  }
  {
    const jobId = "v083-stall3"; madeJobs.push(jobId);
    const llm = await makeMockLlmSeq(() => JSON.stringify({ say: "本轮没有动作", calls: [], done: false }));
    const settings = conductorSettings(base, { llmPort: llm.port, stallTurns: 3, maxTurns: 0 });
    const res = await runConductor(jobId, { story: "（验证②改设置）", settings, maxTurns: null });
    await new Promise((r) => llm.server.close(r));
    console.log(`[②] stallTurns=3 → turns=${res.turns} escalated=${res.escalated}`);
    check("② 行为跟着设置变：stallTurns=3 → 第 3 轮就停", res.escalated === true && res.turns === 3, `turns=${res.turns}`);
  }

  // ───────────────── ③ 失败不算进展 ─────────────────
  hr("③ mock '同一失败重复' → 判为无进展并停下（失败不落产物）");
  {
    const jobId = "v083-fail"; madeJobs.push(jobId);
    // 表里没有该条目 → call_media 确定性失败（ok:false，不是外部故障）；每轮同一种失败。
    // `fromStep:true` 跳过"出图转后台任务"的改道：那道改道会让本轮只拿到 submitted（ok:true），
    // 于是"同一失败重复"变成"每轮都成功提交"，熔断永远不触发、总控无限循环（实测卡死 11 小时）。
    await writeJson(stateFile(jobId, "roles.json"), { characters: [{ name: "甲" }] });
    const llm = await makeMockLlmSeq(() => JSON.stringify({
      say: "重试出图", calls: [{ tool: "call_media", args: { kind: "image", type: "character", name: "不存在的角色", fromStep: true } }], done: false,
    }));
    const settings = conductorSettings(base, { llmPort: llm.port, stallTurns: 6, maxTurns: 0 });
    const res = await runConductor(jobId, { story: "（验证③：同一失败重复）", settings, maxTurns: null });
    await new Promise((r) => llm.server.close(r));
    const logs = await readLog(jobId);
    const esc = logs.find((e) => e.type === "conductor" && e.phase === "escalated");
    const progress = logs.filter((e) => e.type === "conductor" && e.phase === "progress");
    const firstMediaFail = logs.find((e) => e.type === "call_media" && e.ok === false);
    console.log(`[③] turns=${res.turns} escalated=${res.escalated} stalled=${res.stalled}；失败原文：${firstMediaFail?.error || "(无)"}`);
    console.log(`[③] progress（末轮）：progressed=${progress[5]?.progressed} evidence=${progress[5]?.evidence} stallRun=${progress[5]?.stallRun}/${progress[5]?.stallTurns}`);
    console.log(`[③] 升级事件「已试过」片段：${String(esc?.error).split("\n").filter((l) => /已试过|个调用失败/.test(l)).join(" / ")}`);
    check("③ 同一失败重复 → 全部判为无进展（progressed=false）", progress.length === 6 && progress.every((p) => p.progressed === false), `progress=${progress.length}`);
    check("③ 第 6 轮如实停下（escalated）", res.escalated === true && res.turns === 6, `turns=${res.turns}`);
    check("③ 证据含「无新产物落地」+ 失败计数", /无新产物落地/.test(String(progress[0]?.evidence)) && /个调用失败/.test(String(esc?.error)), `${progress[0]?.evidence} | ${/个调用失败/.test(String(esc?.error))}`);
  }

  // ───────────────── ④ 按段数放大（maxTurns>0）／maxTurns=0 不限制 ─────────────────
  hr("④ 按段数放大：32 段 → 实际上限 = max(基线, 12+6×32)=204 且日志如实打印；maxTurns=0 → 不限制");
  {
    const floor32 = conductorTurnFloor(32);
    const lim32 = resolveConductorTurnLimit({ agentSettings: { conductor: { maxTurns: 50 } }, segmentCount: 32 });
    const lim0 = resolveConductorTurnLimit({ agentSettings: { conductor: { maxTurns: 0 } }, segmentCount: 32 });
    console.log(`[④] 公式：floor(32)=${CONDUCTOR_TURN_FLOOR_BASE}+${CONDUCTOR_TURN_FLOOR_PER_SEGMENT}×32=${floor32}；max(50,${floor32})=${lim32.limit}（scaled=${lim32.scaled}）`);
    console.log(`[④] maxTurns=0 → unlimited=${lim0.unlimited} base=${lim0.base}`);
    check("④ 32 段、maxTurns=50 → 实际 204（按段数放大）", lim32.limit === 204 && lim32.scaled === true && floor32 === 204, `limit=${lim32.limit}`);
    check("④ maxTurns=0 → 不限制（unlimited）", lim0.unlimited === true && lim0.base === 0, `unlimited=${lim0.unlimited}`);

    const jobId = "v083-scale32"; madeJobs.push(jobId);
    await writeJson(stateFile(jobId, "segments.json"), { segments: Array.from({ length: 32 }, (_, i) => ({ index: i + 1, estSeconds: 15 })) });
    const llm = await makeMockLlmSeq((i) => {
      const write = { tool: "write_file", args: { path: `data/${jobId}/progress/turn-${i}.txt`, content: `第 ${i} 轮\n` } };
      return JSON.stringify({ say: `第 ${i} 轮`, calls: [write], done: i > 4 });
    });
    const settings = conductorSettings(base, { llmPort: llm.port, stallTurns: 6, maxTurns: 50 });
    const res = await runConductor(jobId, { story: "（验证④：32 段按段数放大）", settings, maxTurns: null });
    await new Promise((r) => llm.server.close(r));
    const logs = await readLog(jobId);
    const turnLimits = logs.filter((e) => e.type === "conductor" && e.phase === "turn-limit");
    const maxTurnsEv = logs.filter((e) => e.type === "conductor" && e.phase === "max-turns");
    console.log(`[④] done=${res.done} turns=${res.turns}；turn-limit 原文：${turnLimits[0]?.note || "(无)"}`);
    check("④ 32 段 + maxTurns=50：日志如实打印「按段数放大为 204」", turnLimits[0]?.scaled === true && /按段数放大为 204/.test(String(turnLimits[0]?.note)) && turnLimits[0]?.limit === 204, String(turnLimits[0]?.note));
    check("④ 未达上限（mock 第 5 轮 done）不触发 max-turns", res.done === true && maxTurnsEv.length === 0, `max-turns=${maxTurnsEv.length}`);
  }

  // 纯函数：设置解析口径
  hr("④b 唯一解析处：resolveConductorMaxTurns / resolveConductorStallTurns 默认值");
  check("④b 默认 maxTurns=0（不限制）", resolveConductorMaxTurns({}) === 0, `${resolveConductorMaxTurns({})}`);
  check("④b 默认 stallTurns=6", resolveConductorStallTurns({}) === 6, `${resolveConductorStallTurns({})}`);
  check("④b 可配：maxTurns=55 / stallTurns=3", resolveConductorMaxTurns({ conductor: { maxTurns: 55 } }) === 55 && resolveConductorStallTurns({ conductor: { stallTurns: 3 } }) === 3);

  // ───────────────── ⑦ 判据纠正（2026-10-10，用户纠正）：**"没写新文件" ≠ "卡死"** ─────────────────
  // 用户原话：「就是导演六轮没有输出有实质性的结果？这他妈不是扯淡吗？你算算你改了多少轮了，不也还是他妈在改」。
  // 旧判据只看"产物指纹变没变" → 把"质检判定无需修改""调查失败""等用户确认"这类**合法轮次**都算成无进展，6 轮就熔断。
  // 新判据：只要有**成功的做事调用**（call_agent / call_media / write_* / write_positions / run_previs / record_decision / run_command）
  // 就清零；只有"全失败/什么都没干"或"同一套动作原样重复"才累计。stallTurns=0＝关闭熔断。
  hr("⑦ 成功的做事调用（即使没写文件）不算卡死；stallTurns=0 → 关闭熔断");
  {
    // ⑦-1 每轮一个成功的做事调用（run_command 跑只读命令，**不产生任何新产物**）→ 不熔断。
    //      旧判据会在第 6 轮就熔断停下——这正是用户骂的那件事。
    const jobId = "v083-effective"; madeJobs.push(jobId);
    const N = 12;
    const llm = await makeMockLlmSeq((i) => {
      if (i > N) return JSON.stringify({ say: "收尾", calls: [], done: true });
      return JSON.stringify({ say: `第 ${i} 轮：做一件事（不写文件）`, calls: [{ tool: "run_command", args: { cmd: "node --version" } }], done: false });
    });
    const settings = conductorSettings(base, { llmPort: llm.port, stallTurns: 6, maxTurns: 0 });
    const res = await runConductor(jobId, { story: "（验证⑦-1：不写文件但每轮都有成功动作）", settings, maxTurns: null });
    await new Promise((r) => llm.server.close(r));
    const logs = await readLog(jobId);
    const progress = logs.filter((e) => e.type === "conductor" && e.phase === "progress");
    const escalated = logs.filter((e) => e.type === "conductor" && e.phase === "escalated");
    console.log(`[⑦-1] done=${res.done} turns=${res.turns} escalated=${escalated.length}；末轮 progress note=${progress[progress.length - 1]?.note || "(无)"}`);
    check("⑦-1 全程不写产物、但每轮都有成功做事调用 → **不熔断**（跑到 mock 自己收尾）", res.done === true && escalated.length === 0 && res.turns === N + 1, `turns=${res.turns} escalated=${escalated.length}`);
    // 只看**干活的那 N 轮**（最后一轮是 mock 的"收尾"：calls=[] → 它自己就是"没做成事"，不算问题）。
    const workTurns = progress.filter((p) => Number(p.turn) <= N);
    check("⑦-1 干活各轮 stallRun 都是 0（成功做事调用把它清零）", workTurns.length === N && workTurns.every((p) => p.stallRun === 0), JSON.stringify(workTurns.map((p) => p.stallRun)));
    check("⑦-1 日志如实记「成功做事调用 ≥1 个」", workTurns.every((p) => Number(p.effectiveOk) >= 1), JSON.stringify(workTurns.map((p) => p.effectiveOk)));

    // ⑦-2 stallTurns=0＝**关闭熔断**：mock 什么都不干，也不该因"没做成事"停（只按 mock 自己收尾）。
    const jobId2 = "v083-stalloff"; madeJobs.push(jobId2);
    const llm2 = await makeMockLlmSeq((i) => (i > 10
      ? JSON.stringify({ say: "收尾", calls: [], done: true })
      : JSON.stringify({ say: `第 ${i} 轮：什么都不干`, calls: [], done: false })));
    const settings2 = conductorSettings(base, { llmPort: llm2.port, stallTurns: 0, maxTurns: 0 });
    const res2 = await runConductor(jobId2, { story: "（验证⑦-2：熔断关闭）", settings: settings2, maxTurns: null });
    await new Promise((r) => llm2.server.close(r));
    const logs2 = await readLog(jobId2);
    const esc2 = logs2.filter((e) => e.type === "conductor" && e.phase === "escalated");
    const prog2 = logs2.filter((e) => e.type === "conductor" && e.phase === "progress");
    console.log(`[⑦-2] done=${res2.done} turns=${res2.turns} escalated=${esc2.length}；首轮 note=${prog2[0]?.note || "(无)"}`);
    check("⑦-2 stallTurns=0 → 连续 10 轮什么都不干也**不熔断**", res2.done === true && esc2.length === 0 && res2.turns === 11, `turns=${res2.turns} escalated=${esc2.length}`);
    check("⑦-2 日志如实标注「熔断已关闭」", /熔断已关闭/.test(String(prog2[0]?.note)), String(prog2[0]?.note));

    // ⑦-3 纯函数：0 可解析（关闭熔断）、3 照用、非法（1）回默认 6。
    check("⑦-3 resolveConductorStallTurns：0=关闭 / 3=3 / 非法回默认 6",
      resolveConductorStallTurns({ conductor: { stallTurns: 0 } }) === 0
      && resolveConductorStallTurns({ conductor: { stallTurns: 3 } }) === 3
      && resolveConductorStallTurns({ conductor: { stallTurns: 1 } }) === 6,
      `${resolveConductorStallTurns({ conductor: { stallTurns: 0 } })}/${resolveConductorStallTurns({ conductor: { stallTurns: 3 } })}/${resolveConductorStallTurns({ conductor: { stallTurns: 1 } })}`);
  }

  // ───────────────── ⑥ 零提交证据（后）─────────────────
  hr("⑥ 零提交证据：只读探测真实节点 /queue（后）");
  const after = {};
  for (const u of realNodes) { after[u] = await queueProbe(u); console.log(`  ${u} → ${JSON.stringify(after[u])}`); }
  const unchanged = realNodes.every((u) => JSON.stringify(before[u]) === JSON.stringify(after[u]));
  check("⑥ 真实节点队列前后一致（全程零提交）", unchanged, JSON.stringify({ before, after }));

  // 收尾：还原设置文件（逐字节）+ 清理本次任务的临时产物
  await fs.writeFile(V2_SETTINGS_FILE, settingsSnapshot, "utf8").catch(() => {});
  for (const j of madeJobs) await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});
  void V2_ROOT;

  hr(`结论：${failures === 0 ? "全部断言通过" : `有 ${failures} 条未通过`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
