// T0 验证：真跑真实 LLM，逐项断言并打印证据。数据只进 v2/data/（绝不碰旧仓库 data/）。
import { assertIsolated } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { jobDir, sessionFile, logFile, DATA_DIR } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { runConductor, runCalls } from "../lib/conductor.js";
import { callAgent, callMedia, listStateTool } from "../lib/tools.js";
import { askAgent } from "../lib/agentSession.js";

const STORY_MAIN = "雨夜，修表摊的老周正要收摊，一个穿雨衣的女孩冲进棚下避雨。老周递给她一条干毛巾，女孩低头道谢，袖口露出腕上的红绳。";
const STORY_PARALLEL = "深夜的便利店，店员小林在整理货架。一个戴口罩的男人推门进来，把一只黑色皮箱放在柜台上。";

assertIsolated();

async function freshJob(jobId, story = "") {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  if (story) await fs.writeFile(path.join(jobDir(jobId), "story.txt"), story, "utf8");
}

async function readJsonl(file) {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}

const settings = await loadSettings();

// ───────────────────────── ① 真跑一次真实 LLM：总控 → roles 子 agent → roles.json ─────────────────────────
console.log("\n================ ① 真跑：总控 → roles 子 agent ================");
await freshJob("t0-main", STORY_MAIN);
const run = await runConductor("t0-main", {
  story: STORY_MAIN,
  brief: "本轮只做一件事：调用 roles 子 agent，从原文里提取角色；拿到它的结果并确认 roles.json 落盘后就 done，不要再调用别的子 agent。",
  settings,
  maxTurns: 4,
});
const mainLog = await readJsonl(logFile("t0-main"));
const actions = mainLog.filter((e) => e.type === "conductor" && e.phase === "action");
console.log("① 总控动作 JSON：");
console.log(JSON.stringify(actions.map((a) => ({ turn: a.turn, say: a.say, calls: a.calls, done: a.done })), null, 2));
const callDone = mainLog.filter((e) => e.type === "call_agent" && e.phase === "done");
console.log("① 子 agent 返回（call_agent done 事件）：");
console.log(JSON.stringify(callDone, null, 2));

const rolesRaw = await fs.readFile(path.join(jobDir("t0-main"), "roles.json"), "utf8").catch(() => "");
assert.ok(rolesRaw, "① roles.json 应已落盘");
const roles = JSON.parse(rolesRaw);
console.log("① 落盘的 roles.json 片段（前 2 条 + skipped）：");
console.log(JSON.stringify({ characters: (roles.characters || []).slice(0, 2), skipped: roles.skipped || [] }, null, 2));

const conductorLines = await readJsonl(sessionFile("t0-main", "conductor"));
const rolesLines = await readJsonl(sessionFile("t0-main", "roles"));
console.log(`① 会话行数：sessions/conductor.jsonl=${conductorLines.length} 行；sessions/roles.jsonl=${rolesLines.length} 行`);
console.log("① 会话角色序列：conductor=[", conductorLines.map((l) => l.role).join(","), "] roles=[", rolesLines.map((l) => l.role).join(","), "]");
console.log("① log.ndjson 片段（总控与工具事件）：");
console.log(JSON.stringify(mainLog.filter((e) => e.type === "conductor" || e.type === "call_agent"), null, 2).slice(0, 1600));

assert.equal(run.ok, true, "① 总控应正常结束");
assert.equal(run.done, true, "① 总控应 done");
assert.ok(Array.isArray(roles.characters) && roles.characters.length >= 1, "① roles.json 应有非空 characters 数组");
assert.ok(callDone.some((e) => e.agent === "roles"), "① 应有一次 roles 子 agent 成功");

// ───────────────────────── ② 独立会话：不同 agent 不同文件；system 只写一次；第二轮只追加增量 ─────────────────────────
console.log("\n================ ② 独立会话 / system 只写一次 / 第二轮只追加增量 ================");
await freshJob("t0-sessions");
const sysA = "你是回声助手。收到任何消息，只回复两个字：收到。";
const sysB = "你是回声助手。收到任何消息，只回复两个字：好的。";
const r1 = await askAgent("t0-sessions", "echo_a", { newFacts: ["第一轮"], system: sysA, settings, round: 1 });
const r2 = await askAgent("t0-sessions", "echo_a", { newFacts: ["第二轮，请照旧回复"], system: sysA, settings, round: 2 });
await askAgent("t0-sessions", "echo_b", { newFacts: ["第一轮"], system: sysB, settings, round: 1 });

const fileA = sessionFile("t0-sessions", "echo_a");
const fileB = sessionFile("t0-sessions", "echo_b");
const aLines = await readJsonl(fileA);
const bLines = await readJsonl(fileB);
console.log("② 会话文件：echo_a=", fileA);
console.log("② 会话文件：echo_b=", fileB);
assert.notEqual(fileA, fileB, "② 两个 agent 的会话应是不同文件");
console.log("② echo_a role 序列：", aLines.map((l) => l.role).join(" → "));
assert.equal(aLines.filter((l) => l.role === "system").length, 1, "② echo_a 的 system 只应写一次");
assert.equal(bLines.filter((l) => l.role === "system").length, 1, "② echo_b 的 system 只应写一次");
assert.equal(aLines.filter((l) => l.role === "user").length, 2, "② echo_a 应累积两条新增事实");
console.log(`② 两轮「本次新增事实」字数对比：第1轮 addedChars=${r1.session.addedChars}（"第一轮"），第2轮 addedChars=${r2.session.addedChars}（"第二轮，请照旧回复"）`);
console.log(`② system 长度=${sysA.length} 字（只在首轮写入一次，第二轮未重发）；两轮会话条数：第1轮 entries=${r1.session.entries} → 第2轮 entries=${r2.session.entries}`);
assert.equal(r1.session.addedChars, "第一轮".length);
assert.equal(r2.session.addedChars, "第二轮，请照旧回复".length);
assert.ok(r2.session.entries > r1.session.entries, "② 第二轮是追加而非重写");

// ②b **改提示词要生效**（2026-10-15 事故）：同一个会话、第三轮**换一份 system**（长度故意与 sysA 错开）——
//   会话文件里那条 system 建好后就不动了（仍只 1 条、仍是 sysA），但**实际发给模型的必须是新的那份**。
//   原先写 `storedSystem || system` ⇒ 改了提示词文件永远不生效（预演 agent 的剪枝规则连改三轮都没进过模型，
//   白造出一版 61 个体量、满屏凭空的两堵墙，我却在提示词里找原因）。
//   这里核的是**结构证据**：session-turn 里如实记着本轮 systemChars —— 不依赖模型怎么回。
const sysC = sysA + "（这一句只为把长度错开，用来核实际发出去的是哪一份 system。）";
await askAgent("t0-sessions", "echo_a", { newFacts: ["第三轮，请照旧回复"], system: sysC, settings, round: 3 });
const aLines3 = await readJsonl(fileA);
const turns3 = (await readJsonl(logFile("t0-sessions"))).filter((e) => e.type === "session-turn" && e.agent === "echo_a" && e.round === 3);
const lastTurn3 = turns3[turns3.length - 1] || {};
console.log(`②b 第三轮换了 system（sysA ${sysA.length} 字 → sysC ${sysC.length} 字）：会话文件里 system 条数=${aLines3.filter((l) => l.role === "system").length}（仍应 1 条、仍是首轮那份），本轮实际发出的 systemChars=${lastTurn3.systemChars}`);
assert.equal(aLines3.filter((l) => l.role === "system").length, 1, "②b 换 system 不应往会话里再写一条 system");
assert.equal(String(aLines3.find((l) => l.role === "system").text), sysA, "②b 会话文件里保留的仍是首轮写入的那份 system（历史不动）");
assert.ok(turns3.length >= 1, "②b 该轮应有 session-turn 记录");
assert.equal(lastTurn3.systemChars, sysC.length, `②b 本轮**实际发出**的应是新的 system（记到 ${lastTurn3.systemChars} 字，期望 ${sysC.length} 字；等于 ${sysA.length} 字＝还发着旧提示词）`);

// ───────────────────────── ③ 并行：同一轮两个 call_agent 并发发出 ─────────────────────────
console.log("\n================ ③ 同一轮两个 call_agent 并发 ================");
await freshJob("t0-parallel", STORY_PARALLEL);
const ctx3 = { jobId: "t0-parallel", settings, round: 1 };
const wall0 = Date.now();
const [rolesRes, propsRes] = await runCalls([
  { tool: "call_agent", args: { role: "roles", task: "从原文提取角色", scope: STORY_PARALLEL } },
  { tool: "call_agent", args: { role: "props", task: "从原文提取道具", scope: STORY_PARALLEL } },
], ctx3);
const wallMs = Date.now() - wall0;
const sumMs = (rolesRes.elapsedMs || 0) + (propsRes.elapsedMs || 0);
const pLog = await readJsonl(logFile("t0-parallel"));
const starts = pLog.filter((e) => e.type === "call_agent" && e.phase === "start")
  .map((e) => ({ agent: e.agent, at: e.at, startedAt: e.startedAt }));
const dones = pLog.filter((e) => e.type === "call_agent" && e.phase === "done")
  .map((e) => ({ agent: e.agent, startedAt: e.startedAt, endAt: e.startedAt + e.elapsedMs, elapsedMs: e.elapsedMs }));
console.log("③ call_agent start 时间戳：", JSON.stringify(starts, null, 2));
console.log("③ call_agent done 执行窗口：", JSON.stringify(dones, null, 2));
console.log(`③ 两调用各自耗时：roles=${rolesRes.elapsedMs}ms, props=${propsRes.elapsedMs}ms；串行应≈${sumMs}ms，实际墙钟=${wallMs}ms`);
assert.equal(starts.length, 2, "③ 应有两个 start 事件");
const startGap = Math.abs(starts[0].startedAt - starts[1].startedAt);
assert.ok(startGap < 200, `③ 两个调用应几乎同时发出（实际相差 ${startGap}ms）`);
const overlap = Math.max(starts[0].startedAt, starts[1].startedAt) < Math.min(dones[0].endAt, dones[1].endAt);
assert.ok(overlap, "③ 两个执行窗口应重叠（证明并发在跑而非串行等待）");
console.log(`③ 结论：start 相差 ${startGap}ms，执行窗口重叠=${overlap}，墙钟 ${wallMs}ms < 串行 ${sumMs}ms`);

// ───────────────────────── ④ 不代跑：子 agent 失败时如实回报，程序不补结果 ─────────────────────────
console.log("\n================ ④ 子 agent 失败：程序不代跑、不造结果 ================");
await freshJob("t0-fail", STORY_MAIN);
const badSettings = { ...settings, llm: { ...settings.llm, baseUrl: "http://127.0.0.1:9/v1", timeoutMs: 20000, maxConcurrency: 2 } };
const failRes = await callAgent({ role: "roles", task: "从原文提取角色", scope: STORY_MAIN }, { jobId: "t0-fail", settings: badSettings, round: 1 });
console.log("④ 子 agent 失败返回：", JSON.stringify(failRes, null, 2));
assert.equal(failRes.ok, false, "④ 失败应如实返回 ok:false");
assert.match(failRes.note || "", /程序不代跑/, "④ 应注明程序不代跑");
const failState = await listStateTool({}, { jobId: "t0-fail" });
console.log("④ 该任务全部 state 文件：", JSON.stringify(failState.files.map((f) => f.path)));
assert.ok(!failState.files.some((f) => f.path === "roles.json"), "④ 失败时不得有 roles.json（程序没有补一个结果）");
const failLog = await readJsonl(logFile("t0-fail"));
const failTurn = failLog.find((e) => e.type === "session-turn" && e.ok === false);
console.log("④ 事件原文（失败如实落盘）：");
console.log(JSON.stringify(failLog.filter((e) => e.type === "call_agent" || e.type === "session-turn"), null, 2).slice(0, 1400));
assert.ok(failTurn?.error, "④ 会话事件应如实记录失败原因");

// ───────────────────────── ⑤ 不糊弄：call_media（T4 真实现）连不上时如实报错、不造占位 ─────────────────────────
// 注：T0 的"未实现桩"在 T4 已被真实现替换；这里改为验证真实现的**如实失败**契约（精神不变：不糊弄）。
console.log("\n================ ⑤ call_media（T4 真实现）连不上时如实报错、不造占位 ================");
await freshJob("t0-media-fail");
const { writeState } = await import("../lib/state.js");
await writeState("t0-media-fail", "roles.json", {
  characters: [{ name: "老周", image: { id: "", kind: "角色参考图", usage: "主角参考", prompt: "中年修表匠，三视图，朴素深色旧外套" } }],
});
// 离线负例：节点选择现在以 compute.nodes 为准（旧 baseUrl 仅作默认节点兼容），故这里把节点也指到错地址。
const badComfy = { ...settings, comfyui: { ...settings.comfyui, baseUrl: "http://127.0.0.1:9" }, imageComfyui: { ...settings.imageComfyui, baseUrl: "http://127.0.0.1:9" }, compute: { nodes: [{ id: "dead", name: "离线测试机", baseUrl: "http://127.0.0.1:9", roles: ["draft", "final", "image"], enabled: true, maxConcurrency: 1 }] } };
const media = await callMedia({ kind: "image", type: "character", name: "老周" }, { jobId: "t0-media-fail", settings: badComfy, round: 1 });
console.log("⑤ call_media 返回：", JSON.stringify(media, null, 2));
assert.equal(media.ok, false, "⑤ 连不上 ComfyUI 时不得返回成功");
assert.notEqual(media.implemented, false, "⑤ 已不是 T0 桩（不应再标 implemented:false）");
assert.match(String(media.error || ""), /连不上|连接被拒绝|ECONNREFUSED|超时|请求失败/, "⑤ 错误文案必须如实写出连不上的原因");
const mediaState = await listStateTool({}, { jobId: "t0-media-fail" });
console.log("⑤ 该任务全部 state 文件：", JSON.stringify(mediaState.files.map((f) => f.path)));
assert.ok(!mediaState.files.some((f) => /\.(png|jpg|jpeg|webp|mp4)$/i.test(f.path)), "⑤ 失败不得产出任何媒体文件（不造占位）");
const rolesAfter = JSON.parse(await fs.readFile(path.join(jobDir("t0-media-fail"), "roles.json"), "utf8"));
assert.equal(String(rolesAfter.characters[0].image.id || ""), "", "⑤ 失败时不得回写 image.id（不假装出图成功）");
console.log("⑤ 结论：连不上 ComfyUI → ok:false + 如实错误文案 + state 无媒体文件 + image.id 未被回写");

console.log("\n✅ T0 五项验证全部通过");
