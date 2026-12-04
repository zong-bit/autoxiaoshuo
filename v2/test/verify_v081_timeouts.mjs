// v0.8.1 验证：① 超时可配（默认值/改动读回/写死60分钟已消失）② 排队与生成分开计时（mock ComfyUI 三场景）
// ③ 真实耗时口径（final 240 → 虚拟时钟模拟 90 分钟仍等待，不被误判）④ 总控 maxTurns 可配（v0.8.3 默认 0＝不限制）+ 外部故障重复 2 次如实停升级
// ⑥ 零提交证据（只读探测真实节点 /queue）。
//
// **全程零提交真实 ComfyUI**：所有 ComfyUI 交互都打到本脚本起的**本地 mock**（127.0.0.1 随机端口）；
// 真实节点只做**只读 GET /queue** 探测。
// 时间手法（如实声明）：本脚本用**虚拟时钟**（覆写 Date.now，由 mock 每次收到 GET /queue 时推进固定步长）
// 把"排队 2 分钟 / 生成 90 分钟"这类长跑压缩成几秒真实时间——断言的是**计时口径**，不是真实墙钟；
// 真实 GPU 出片时长仍需用户真机上验证（见交付报告"存疑"）。
import { useMockLlm } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { fileURLToPath } from "node:url";
import { logFile, stateFile, segmentDir } from "../lib/paths.js";
import { upgradeSettings, resolveTier, resolveQueueTimeoutMs, validateSettings, publicSettings, loadSettings } from "../lib/settings.js";
import { resolveConductorMaxTurns } from "../lib/agentContext.js";
import { resolveTurnLimit } from "../lib/job.js";
import { runVideo } from "../lib/media.js";
import { runConductor } from "../lib/conductor.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2_ROOT = path.resolve(HERE, "..");

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// ───────────────────────── 虚拟时钟（如实声明：只为压缩长跑，断的是计时口径）─────────────────────────
const REAL_DATE_NOW = Date.now;
let vnow = REAL_DATE_NOW();
Date.now = () => vnow;
const advance = (ms) => { vnow += ms; };
process.on("exit", () => { Date.now = REAL_DATE_NOW; });

// ───────────────────────── 本地 mock ComfyUI（绝不碰真实节点）─────────────────────────
// 场景由 SCEN 控制；probe（/system_stats 后的第一次 /queue）不计入场景计数、不推进时间。
function makeMockComfy(scen) {
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, "http://127.0.0.1");
    const p = url.pathname;
    const json = (code, body) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
    if (p === "/system_stats") { scen.justProbed = true; return json(200, { system: { os: "mock" }, devices: [] }); }
    if (p === "/prompt" && req.method === "POST") {
      // 每次提交都把场景计数归零：一次生成一个场景（排队/生成/消失都相对本次提交）。
      scen.promptId = `mock-${++scen.promptSeq}`;
      scen.queueRequests = 0;
      return json(200, { prompt_id: scen.promptId });
    }
    if (p === "/queue" && req.method === "POST") { res.writeHead(200); return res.end("{}"); }
    if (p === "/interrupt" && req.method === "POST") { res.writeHead(200); return res.end("{}"); }
    if (p === "/queue") {
      if (scen.justProbed) { scen.justProbed = false; return json(200, { queue_running: [], queue_pending: [] }); }
      const n = scen.queueRequests += 1;
      let state = "empty";
      if (n <= scen.pendingPolls) { advance(scen.pendingAdvance); state = "pending"; }
      else {
        const rn = n - scen.pendingPolls;
        if (rn <= scen.runPolls) { advance(scen.runAdvance); state = "running"; }
        else { advance(scen.idleAdvance); }
      }
      const pid = scen.promptId;
      return json(200, {
        queue_running: state === "running" ? [[0, pid]] : [],
        queue_pending: state === "pending" ? [[0, pid]] : [],
      });
    }
    if (p.startsWith("/history/")) {
      const id = decodeURIComponent(p.slice("/history/".length));
      const n = scen.queueRequests;
      if (scen.completeAtCount && n >= scen.completeAtCount && id === scen.promptId) {
        return json(200, { [id]: { status: { completed: true, status_str: "success", messages: [] }, outputs: { "48": { videos: [{ filename: "mock.mp4", subfolder: "", type: "output" }] } } } });
      }
      return json(200, {});
    }
    if (p === "/view") { res.writeHead(200, { "Content-Type": "video/mp4" }); return res.end(Buffer.alloc(2048, 7)); }
    if (p === "/upload/image") { return json(200, {}); }
    return json(404, { error: "mock: no route " + p });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

// ───────────────────────── 本地 mock LLM（只回总控动作 JSON）─────────────────────────
function makeMockLlm(actionJson) {
  let calls = 0;
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") { res.writeHead(404); return res.end("{}"); }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      calls += 1;
      const content = actionJson;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock-conductor", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, count: () => calls })));
}

// 只读探测真实节点队列（**从不提交**）
function queueProbe(baseUrl) {
  return new Promise((resolve) => {
    let url; try { url = new URL("/queue", baseUrl); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const req = http.get({ host: url.hostname, port: url.port || 80, path: "/queue", timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try { const j = JSON.parse(Buffer.concat(chunks).toString("utf8")); resolve({ ok: true, running: (j.queue_running || []).length, pending: (j.queue_pending || []).length }); }
        catch (e) { resolve({ ok: false, error: e.message }); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("超时")));
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
  });
}

async function readLog(jobId) {
  const text = await fs.readFile(logFile(jobId), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
async function writeJson(file, data) { await fs.mkdir(path.dirname(file), { recursive: true }); await fs.writeFile(file, JSON.stringify(data, null, 2), "utf8"); }

// 给一个任务备好 runVideo 所需的最小 state（segments / prompt / refs 空）
async function seedJob(jobId) {
  await writeJson(stateFile(jobId, "segments.json"), { segments: [{ index: 1, estSeconds: 15 }] });
  await fs.mkdir(segmentDir(jobId, 1), { recursive: true });
  await fs.writeFile(stateFile(jobId, "segments/1/prompt.h3.txt"), "（v0.8.1 验证占位提示词）", "utf8");
  await writeJson(stateFile(jobId, "segments/1/refs.json"), { refs: [] });
}
// 用真实设置克隆一份，把出片节点指到 mock、并覆盖超时/轮数
function settingsFor(base, { port, draftTimeout = 40, finalTimeout = 240, queueTimeout = 240, maxTurns = 0, llmPort = null } = {}) {
  const s = JSON.parse(JSON.stringify(publicSettings(base)));
  s.compute = { nodes: [{ id: "mock", name: "mock节点", baseUrl: `http://127.0.0.1:${port}`, roles: ["draft", "final", "image"], enabled: true, maxConcurrency: 1 }] };
  s.generation = { ...(s.generation || {}), draft: { ...(s.generation?.draft || {}), timeoutMinutes: draftTimeout }, final: { ...(s.generation?.final || {}), timeoutMinutes: finalTimeout }, queueTimeoutMinutes: queueTimeout };
  s.agent = { ...(s.agent || {}), conductor: { maxTurns } };
  if (llmPort) useMockLlm(s, `http://127.0.0.1:${llmPort}/v1`, { apiFormat: "openai", model: "mock-conductor", apiKey: "sk-mock", maxTokens: 4096, timeoutMs: 60000, maxConcurrency: 2, mainReasoning: false, temperature: 0.2 });
  return s;
}

async function main() {
  const base = await loadSettings({ force: true });
  // 本测试只验证排队/生成超时；预演护栏是另一条独立规则，这里显式关掉（不测它）。
  base.previs = { ...(base.previs || {}), requireVideoForVideo: false };

  // ───────────────── ① 默认值与可配：写死 60 分钟已无出处 ─────────────────
  hr("① 默认值与可配（不写盘：用内存对象验证默认/回退/校验）");
  // 旧设置（缺新键）→ upgradeSettings 幂等补默认
  const legacy = { generation: { draft: { width: 832, height: 480, steps: 10 }, final: { width: 1024, height: 576, steps: 2 } }, agent: { context: { default: 1, conductor: 1, byAgent: {} }, compressAt: { default: 1, conductor: 1, byAgent: {} } }, update: { autoCheck: true } };
  const up = upgradeSettings(legacy);
  const g = up.data.generation;
  console.log(`upgradeSettings 补出的键：${JSON.stringify(up.added.filter((k) => k.includes("timeout") || k.includes("conductor")))}`);
  check("默认值：draft.timeoutMinutes=40", g.draft.timeoutMinutes === 40, `实际 ${g.draft.timeoutMinutes}`);
  check("默认值：final.timeoutMinutes=240", g.final.timeoutMinutes === 240, `实际 ${g.final.timeoutMinutes}`);
  check("默认值：generation.queueTimeoutMinutes=240", g.queueTimeoutMinutes === 240, `实际 ${g.queueTimeoutMinutes}`);
  // v0.8.3：maxTurns 默认从 40 改为 0＝不限制（固定轮数硬上限已废），见 verify_v083_progress.mjs
  check("默认值：agent.conductor.maxTurns=0（不限制）", up.data.agent.conductor.maxTurns === 0, `实际 ${up.data.agent.conductor.maxTurns}`);
  const up2 = upgradeSettings(JSON.parse(JSON.stringify(up.data)));
  check("upgradeSettings 幂等（二次运行不再补键）", up2.added.filter((k) => k.includes("timeout") || k.includes("conductor")).length === 0, JSON.stringify(up2.added));

  // 改后读回（纯函数解析，不写盘）
  const changed = { generation: { ...g, queueTimeoutMinutes: 100, draft: { ...g.draft, timeoutMinutes: 7 }, final: { ...g.final, timeoutMinutes: 300 } }, agent: { conductor: { maxTurns: 55 } }, image: { sizes: {} } };
  check("改后：resolveTier(draft).timeoutMinutes=7", resolveTier(changed, "draft").timeoutMinutes === 7, `${resolveTier(changed, "draft").timeoutMinutes}`);
  check("改后：resolveTier(final).timeoutMinutes=300", resolveTier(changed, "final").timeoutMinutes === 300, `${resolveTier(changed, "final").timeoutMinutes}`);
  check("改后：resolveQueueTimeoutMs=100 分钟", resolveQueueTimeoutMs(changed) === 100 * 60000, `${resolveQueueTimeoutMs(changed)}`);
  check("改后：resolveConductorMaxTurns=55", resolveConductorMaxTurns(changed.agent) === 55, `${resolveConductorMaxTurns(changed.agent)}`);
  check("resolveTurnLimit 缺省=设置值（55）/ 显式覆盖优先（9）", resolveTurnLimit(changed, null) === 55 && resolveTurnLimit(changed, 9) === 9);
  // 校验：合法/非法
  const okV = validateSettings({ generation: { queueTimeoutMinutes: 200, draft: { timeoutMinutes: 10 }, final: { timeoutMinutes: 200 } }, agent: { conductor: { maxTurns: 60 } } });
  const badV = validateSettings({ generation: { queueTimeoutMinutes: 0 }, agent: { conductor: { maxTurns: 9999 } } });
  check("校验：合法值通过", okV.ok === true, JSON.stringify(okV.errors));
  check("校验：非法值被拒并说清（queue 0 / maxTurns 9999）", badV.ok === false && badV.errors.length === 2, badV.errors.map((e) => e.path).join(","));

  // 写死 60 分钟：确认全仓已无出处
  const mediaSrc = await fs.readFile(path.join(V2_ROOT, "lib", "media.js"), "utf8");
  const comfySrc = await fs.readFile(path.join(V2_ROOT, "lib", "comfy.js"), "utf8");
  check("media.js 已无 VIDEO_TIMEOUT_MS 常量", !/VIDEO_TIMEOUT_MS/.test(mediaSrc));
  check("media.js/comfy.js 已无 60 分钟写死（60 * 60 * 1000）", !/60\s*\*\s*60\s*\*\s*1000/.test(mediaSrc) && !/60\s*\*\s*60\s*\*\s*1000/.test(comfySrc));

  // ───────────────── ⑥ 零提交证据（前）─────────────────
  hr("⑥ 零提交证据：只读探测真实节点 /queue（前）");
  const realNodes = (base.compute?.nodes || []).map((n) => n.baseUrl);
  const before = {};
  for (const u of realNodes) { before[u] = await queueProbe(u); console.log(`  ${u} → ${JSON.stringify(before[u])}`); }

  // ───────────────── ② 排队/生成分开计时：mock ComfyUI 三场景 ─────────────────
  hr("②(i) 排队 2 分钟后转执行 → 排队不算生成超时；状态从「排队中」变「生成中」");
  {
    const mock = await makeMockComfy(makeScen({ pendingPolls: 3, pendingAdvance: 40000, runPolls: 5, runAdvance: 1000, completeAtCount: 6 }));
    const jobId = "v081-queue-then-run";
    await seedJob(jobId);
    const settings = settingsFor(base, { port: mock.port, draftTimeout: 1, finalTimeout: 240, queueTimeout: 240 }); // draft 生成超时仅 1 分钟
    const out = await runVideo({ jobId, segment: 1, settings, tier: "draft" });
    await new Promise((r) => mock.server.close(r));
    const logs = await readLog(jobId);
    const queueEv = logs.find((e) => e.type === "call_media" && e.kind === "video" && e.phase === "queue");
    const genEv = logs.find((e) => e.type === "call_media" && e.kind === "video" && e.phase === "generating");
    console.log(`[日志] queue    → ${queueEv?.note || "(无)"}`);
    console.log(`[日志] generating → ${genEv?.note || "(无)"}  queueMs=${genEv?.queueMs}`);
    console.log(`[结果] ok=${out.ok} queueMs=${out.queueMs} generationMs=${out.generationMs} error=${out.error || ""}`);
    check("(i) 有「排队中」日志", Boolean(queueEv), queueEv?.note || "");
    check("(i) 有「排队结束、开始生成」日志", Boolean(genEv) && /排队结束、开始生成/.test(genEv.note), genEv?.note || "");
    check("(i) 排队 2 分钟 > draft 生成超时 1 分钟，仍成功（排队不计入生成超时）", out.ok === true && out.queueMs > 60000 && out.generationMs < 60000, `queueMs=${out.queueMs} generationMs=${out.generationMs}`);
  }

  hr("②(ii) 生成中超过 draft.timeoutMinutes → 按该档超时失败");
  {
    const mock = await makeMockComfy(makeScen({ pendingPolls: 0, runPolls: 5, runAdvance: 30000, completeAtCount: 0 }));
    const jobId = "v081-gen-timeout";
    await seedJob(jobId);
    const settings = settingsFor(base, { port: mock.port, draftTimeout: 1, finalTimeout: 999, queueTimeout: 240 }); // draft=1分钟，final=999分钟
    const out = await runVideo({ jobId, segment: 1, settings, tier: "draft" });
    await new Promise((r) => mock.server.close(r));
    console.log(`[结果] ok=${out.ok} error=${out.error} failureCode=... generationMs=${out.timing?.generationMs}`);
    const logs = await readLog(jobId);
    const failEv = logs.find((e) => e.type === "call_media" && e.kind === "video" && e.phase === "fail");
    console.log(`[日志] fail → ${failEv?.error}  (code=${failEv?.failureCode}, timing=${JSON.stringify(failEv?.timing)})`);
    check("(ii) 按 draft 档(1分钟)超时失败（不是 final 999分钟）", out.ok === false && /生成超时/.test(String(out.error)) && /超过 1 分钟/.test(String(out.error)), out.error);
    check("(ii) 失败事件带 generationMs 且不含 externalFailure（超时不归外部故障）", (failEv?.timing?.generationMs || 0) > 0 && !failEv?.externalFailure, `generationMs=${failEv?.timing?.generationMs}`);
  }

  hr("②(iii) 进队 1 分钟后从队列消失且 /history 无记录 → 立刻如实失败");
  {
    const mock = await makeMockComfy(makeScen({ pendingPolls: 1, pendingAdvance: 0, runPolls: 0, idleAdvance: 60000, completeAtCount: 0 }));
    const jobId = "v081-queue-lost";
    await seedJob(jobId);
    const settings = settingsFor(base, { port: mock.port });
    const t0 = REAL_DATE_NOW();
    const out = await runVideo({ jobId, segment: 1, settings, tier: "final" });
    const realMs = REAL_DATE_NOW() - t0;
    await new Promise((r) => mock.server.close(r));
    const logs = await readLog(jobId);
    const failEv = logs.find((e) => e.type === "call_media" && e.kind === "video" && e.phase === "fail");
    console.log(`[结果] ok=${out.ok} error=${out.error}`);
    console.log(`[日志] fail → ${failEv?.error}  (externalFailure=${JSON.stringify(failEv?.externalFailure)})`);
    console.log(`[耗时] 真实墙钟 ${realMs} ms（虚拟排队时长 ${out.timing?.queueMs} ms）`);
    check("(iii) 立刻如实失败：文案含「从节点队列消失且无产出」", out.ok === false && /从节点队列消失且无产出/.test(String(out.error)), out.error);
    check("(iii) 不再等（真实墙钟 < 15 秒；虚拟排队 ≈1 分钟）", realMs < 15000 && (out.timing?.queueMs || 0) >= 60000, `realMs=${realMs} queueMs=${out.timing?.queueMs}`);
    check("(iii) 归类为外部故障 queue-lost（结构化事实带节点）", failEv?.externalFailure?.kind === "queue-lost" && Boolean(failEv?.externalFailure?.node?.baseUrl), JSON.stringify(failEv?.externalFailure));
  }

  // ───────────────── ③ 真实耗时口径：final 240 → 90 分钟仍在等待不被误判 ─────────────────
  hr("③ final.timeoutMinutes=240 → 虚拟时钟跑 90 分钟仍在等待，不被误判超时");
  {
    const mock = await makeMockComfy(makeScen({ pendingPolls: 0, runPolls: 5, runAdvance: 30 * 60 * 1000, completeAtCount: 4 }));
    const jobId = "v081-long-run";
    await seedJob(jobId);
    const settings = settingsFor(base, { port: mock.port, finalTimeout: 240 });
    const out = await runVideo({ jobId, segment: 1, settings, tier: "final" });
    await new Promise((r) => mock.server.close(r));
    const logs = await readLog(jobId);
    const doneEv = logs.find((e) => e.type === "call_media" && e.kind === "video" && e.phase === "done");
    console.log(`[结果] ok=${out.ok} queueMs=${out.queueMs} generationMs=${out.generationMs}（虚拟 = ${(out.generationMs / 60000).toFixed(1)} 分钟）`);
    check("③ 生成 90 分钟（>旧写死 60 分钟）仍成功，未被误判超时", out.ok === true && out.generationMs >= 80 * 60 * 1000 && out.generationMs < 240 * 60 * 1000, `generationMs=${out.generationMs}`);
    check("③ 完成事件如实记录 generationMs", (doneEv?.generationMs || 0) >= 80 * 60 * 1000, `${doneEv?.generationMs}`);
  }

  // ───────────────── ④ 总控：maxTurns 可配（v0.8.3 默认 0＝不限制）；外部故障重复 2 次 → 如实停+升级 ─────────────────
  hr("④ 总控 maxTurns（v0.8.3 默认 0＝不限制 / 可配） + 外部故障重复 2 次 → 如实停下升级");
  check("④ 默认 maxTurns=0＝不限制（设置缺键）", resolveConductorMaxTurns({}) === 0, `${resolveConductorMaxTurns({})}`);
  check("④ 可配：设置 maxTurns=12", resolveConductorMaxTurns({ conductor: { maxTurns: 12 } }) === 12);
  {
    // 这里要测的是「出片层把外部故障带回来 → 总控重复 2 次即升级」，所以直连媒体层：
    //   `fromStep:true` 跳过"出片转后台任务"的改道（那道改道会让本轮只拿到 submitted，拿不到故障事实），
    //   环节内部本来就是这么直连的（见 tools.callMedia 的 fromStep 分支）。
    const action = JSON.stringify({ say: "第1段正片档：重试出片", calls: [{ tool: "call_media", args: { kind: "video", segment: 1, tier: "final", fromStep: true } }], done: false });
    const llm = await makeMockLlm(action);
    const comfy = await makeMockComfy(makeScen({ pendingPolls: 1, pendingAdvance: 0, runPolls: 0, idleAdvance: 60000, completeAtCount: 0 }));
    const jobId = "v081-escalate";
    await seedJob(jobId);
    const settings = settingsFor(base, { port: comfy.port, llmPort: llm.port, maxTurns: 40 });
    const res = await runConductor(jobId, { story: "（验证用）", settings, maxTurns: null, signal: null });
    await new Promise((r) => comfy.server.close(r));
    await new Promise((r) => llm.server.close(r));
    const logs = await readLog(jobId);
    const esc = logs.find((e) => e.type === "conductor" && e.phase === "escalated");
    console.log(`[总控] escalated=${Boolean(esc)} turns=${res.turns} ok=${res.ok} error=${String(res.error || "").split("\n").join(" / ")}`);
    console.log(`[事件原文]\n${esc?.error || "(无)"}`);
    check("④ 第 2 次同一外部故障 → 程序如实停下（escalated=true）", res.escalated === true && Boolean(esc), `turns=${res.turns}`);
    check("④ 升级事件含：节点/现象/已试过/可选出路", Boolean(esc) && /哪台节点/.test(esc.error) && /什么现象/.test(esc.error) && /已试过/.test(esc.error) && /可选出路/.test(esc.error));
    check("④ 不是耗尽轮数才停（turns < maxTurns=40）", res.turns < 40, `turns=${res.turns}`);
  }

  // ───────────────── ⑥ 零提交证据（后）─────────────────
  hr("⑥ 零提交证据：只读探测真实节点 /queue（后）");
  const after = {};
  for (const u of realNodes) { after[u] = await queueProbe(u); console.log(`  ${u} → ${JSON.stringify(after[u])}`); }
  const unchanged = realNodes.every((u) => JSON.stringify(before[u]) === JSON.stringify(after[u]));
  check("⑥ 真实节点队列前后一致（全程零提交）", unchanged, JSON.stringify({ before, after }));

  hr(`结论：${failures === 0 ? "全部断言通过" : `有 ${failures} 条未通过`}`);
  Date.now = REAL_DATE_NOW;
  process.exit(failures === 0 ? 0 : 1);
}

// 场景工厂
function makeScen(over = {}) {
  return { pendingPolls: 0, pendingAdvance: 0, runPolls: 0, runAdvance: 0, idleAdvance: 0, completeAtCount: 0, queueRequests: 0, promptId: "", promptSeq: 0, justProbed: false, ...over };
}

main().catch((error) => { console.error("验证脚本异常：", error); Date.now = REAL_DATE_NOW; process.exit(1); });
