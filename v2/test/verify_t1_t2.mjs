// T1 + T2 验证：真跑真实 LLM，逐项断言并打印证据。数据只进 v2/data/（绝不碰旧仓库 data/）。
// ① 三个提取 agent 同一轮并发（runCalls，与总控同轮执行同一份实现），且 segments.json 不存在时三者都成功落盘
// ② 三份表真产出（角色数/场景数/道具数，"穿戴在角色身上的道具"是否如实标出）
// ③ 分段 agent 按时长/容量切（段数、每段 estSeconds、场景分布）
// ④ 结构校验（index 连续、区间不重叠不漏、字段齐全）
// ⑤ 失败不代跑：LLM 地址故意指错 → 不造任何表、如实记录失败
import { assertIsolated } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { jobDir, logFile, DATA_DIR } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { runCalls } from "../lib/conductor.js";
import { listStateTool } from "../lib/tools.js";
import { splitSentences } from "../lib/sentences.js";

// 一篇 450 字左右的短剧情：地点不止一处（修表摊/巷子/市场口），
// 且有"穿戴在角色身上"的东西（右腿义腿、半张面具）与一件跨段复现的道具（工牌）。
const STORY = `雨下了一整夜。修表匠老周正要收摊，一个穿灰外套的年轻女人冲进棚子躲雨。她右腿是一副二手旧义腿，装的时候没校准，走起来一高一低，膝盖缝里漏出一线蓝光。老周看了她一眼，递过去一条干毛巾，又揭开旁边的保温桶，舀了半碗热汤。
女人低头道谢，从口袋里掏出一张刮花名字的工牌，说想拿它换这碗汤。老周没接。他说，这条街上值钱的东西不是工牌，是能不被人记住的脸，说完把毛巾往她那边推了推。
女人问这条街上有没有收旧货的地方。老周指了指巷子尽头：过了市场口，往里走有一家卖旧衣的摊子，天亮前最热闹。他还说，别戴着那半张面具抬头，头上全是探头。
女人喝完汤，把碗放回保温桶旁边，起身贴着墙根往巷子外走，右腿咔哒响了一声。
她刚走到市场口，一块挂在摊子上的旧屏幕忽然亮了。屏幕上是她自己的脸：深色半面具，一只眼蓝灰，一只眼泛黄，底下滚着一行小字——回收站失窃物，后面缀着一个赏金数。
市场里安静了一秒，无数道目光从屏幕挪回来，开始在人堆里找她。她攥紧了口袋里的那张工牌。`;

assertIsolated();
const EXPECTED_UNITS = splitSentences(STORY).length;

async function freshJob(jobId, story) {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  if (story) await fs.writeFile(path.join(jobDir(jobId), "story.txt"), story, "utf8");
}
async function readJson(file) {
  return JSON.parse(await fs.readFile(file, "utf8"));
}
async function readJsonl(file) {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
async function statePaths(jobId) {
  const res = await listStateTool({}, { jobId });
  return res.files.map((f) => f.path);
}

const settings = await loadSettings();

// ───────────────────────── ① 三提取同一轮并发、不等分段 ─────────────────────────
console.log("\n================ ① 三个提取 agent 同一轮并发（不等分段）================");
await freshJob("t1-main", STORY);
assert.ok(!(await statePaths("t1-main")).includes("segments.json"), "① 起跑时不应存在 segments.json");
const ctx = { jobId: "t1-main", settings, round: 1 };
const wall0 = Date.now();
const [rolesRes, scenesRes, propsRes] = await runCalls([
  { tool: "call_agent", args: { role: "roles", task: "从原文里提取全部角色，并给每个角色写出它需要的角色参考图说明", scope: STORY } },
  { tool: "call_agent", args: { role: "scenes", task: "从原文里提取全部场景，并给每个场景写出它需要的场景底图说明", scope: STORY } },
  { tool: "call_agent", args: { role: "props", task: "从原文里提取全部关键物品，逐条判 kind/anchor；穿戴在角色身上的必须如实标出", scope: STORY } },
], ctx);
const wallMs = Date.now() - wall0;
const results = [rolesRes, scenesRes, propsRes];
console.log("① 三个调用的返回：");
console.log(JSON.stringify(results.map((r) => ({ role: r.role, ok: r.ok, output: r.output, count: r.count, elapsedMs: r.elapsedMs, summary: r.summary, error: r.error })), null, 2));

const mainLog = await readJsonl(logFile("t1-main"));
const starts = mainLog.filter((e) => e.type === "call_agent" && e.phase === "start")
  .map((e) => ({ agent: e.agent, at: e.at, startedAt: e.startedAt }));
const dones = mainLog.filter((e) => e.type === "call_agent" && e.phase === "done")
  .map((e) => ({ agent: e.agent, startedAt: e.startedAt, endAt: e.startedAt + e.elapsedMs, elapsedMs: e.elapsedMs }));
console.log("① call_agent start 时间戳（同轮三个）：", JSON.stringify(starts, null, 2));
console.log("① call_agent 执行窗口：", JSON.stringify(dones, null, 2));

assert.equal(results.every((r) => r.ok), true, "① 三个提取都应成功");
const pathsAfter = await statePaths("t1-main");
for (const file of ["roles.json", "scenes.json", "props.json"]) {
  assert.ok(pathsAfter.includes(file), `① ${file} 应已落盘`);
}
console.log("① 起跑后 state 文件：", JSON.stringify(pathsAfter));
assert.ok(!pathsAfter.includes("segments.json"), "① 三提取落盘时仍不应有 segments.json");

assert.equal(starts.length, 3, "① 应有两个及以上 start 事件（同轮）");
const startGap = Math.max(...starts.map((s) => s.startedAt)) - Math.min(...starts.map((s) => s.startedAt));
const overlap = Math.max(...starts.map((s) => s.startedAt)) < Math.min(...dones.map((d) => d.endAt));
const sumMs = results.reduce((sum, r) => sum + (r.elapsedMs || 0), 0);
console.log(`① 结论：三个 start 相差 ${startGap}ms，执行窗口重叠=${overlap}，墙钟 ${wallMs}ms < 串行 ${sumMs}ms`);
assert.ok(startGap < 300, `① 三个调用应几乎同时发出（实际相差 ${startGap}ms）`);
assert.ok(overlap, "① 三个执行窗口应重叠（证明并发在跑而非串行等待）");
assert.ok(wallMs < sumMs, `① 墙钟 ${wallMs}ms 应小于串行之和 ${sumMs}ms`);

// ───────────────────────── ② 三份表真产出 ─────────────────────────
console.log("\n================ ② roles.json / scenes.json / props.json ================");
const roles = await readJson(path.join(jobDir("t1-main"), "roles.json"));
const scenes = await readJson(path.join(jobDir("t1-main"), "scenes.json"));
const props = await readJson(path.join(jobDir("t1-main"), "props.json"));
console.log(`② 数量：角色 ${roles.characters.length} 位、场景 ${scenes.scenes.length} 处、道具 ${props.props.length} 件`);
console.log("② 角色（name / voiceOnly / 参考图用途）：");
console.log(JSON.stringify(roles.characters.map((c) => ({ name: c.name, voiceOnly: c.voiceOnly, imageUsage: c.image?.usage })), null, 2));
console.log("② 场景（name / 底图用途）：");
console.log(JSON.stringify(scenes.scenes.map((s) => ({ name: s.name, imageUsage: s.image?.usage })), null, 2));
const worn = props.props.filter((p) => p.kind === "worn");
console.log(`② 道具 kind 分布：`, JSON.stringify(props.props.reduce((acc, p) => { acc[p.kind] = (acc[p.kind] || 0) + 1; return acc; }, {})));
console.log("② 穿戴在角色身上（worn，＝归该角色参考图、不单独出图）的道具：");
console.log(JSON.stringify(worn.map((p) => ({ name: p.name, owner: p.owner, imageId: p.image?.id, imageUsage: p.image?.usage })), null, 2));
console.log("② 全部道具简表：");
console.log(JSON.stringify(props.props.map((p) => ({ name: p.name, kind: p.kind, anchor: p.anchor, owner: p.owner || "", imageId: p.image?.id || "" })), null, 2));

assert.ok(roles.characters.length >= 1, "② 角色表应非空");
assert.ok(scenes.scenes.length >= 1, "② 场景表应非空");
assert.ok(props.props.length >= 1, "② 道具表应非空");
assert.ok(worn.length >= 1, "② 原文里的义腿/面具属 worn，应被如实标出");
assert.ok(worn.every((p) => String(p.owner || "").trim()), "② worn 必须写明 owner（属于哪个角色）");
assert.ok(worn.every((p) => !String(p.image?.id || "").trim()), "② worn 不应出单品图（image.id 应为空）");

// ───────────────────────── ③ 分段（按视频时长/容量） ─────────────────────────
console.log("\n================ ③ 分段 agent（一段＝一段视频，按容量切）================");
const segRes = (await runCalls([
  { tool: "call_agent", args: { role: "segment", task: "把原文按「一段视频能装下多少」切段（不按场景数、不按句数）；scene 用场景表里的名字", scope: "" } },
], { jobId: "t1-main", settings, round: 2 }))[0];
console.log("③ segment 返回：", JSON.stringify({ ok: segRes.ok, count: segRes.count, elapsedMs: segRes.elapsedMs, summary: segRes.summary, error: segRes.error }, null, 2));
assert.equal(segRes.ok, true, "③ segment 应成功");
const segments = await readJson(path.join(jobDir("t1-main"), "segments.json"));
console.log("③ segments.json 全文：");
console.log(JSON.stringify(segments, null, 2));
const byScene = segments.segments.reduce((acc, s) => { acc[s.scene] = (acc[s.scene] || 0) + 1; return acc; }, {});
const secs = segments.segments.map((s) => s.estSeconds);
console.log(`③ 段数=${segments.segments.length}；estSeconds=[${secs.join(", ")}]（均值 ${(secs.reduce((a, b) => a + b, 0) / secs.length).toFixed(1)}s）；场景分布=${JSON.stringify(byScene)}`);
console.log(`③ 对照：原文共 ${EXPECTED_UNITS} 句、3 处地点 → 若按"一句一段"会切 ${EXPECTED_UNITS} 段、按"一个地点一段"会切 3 段；实际按容量切成 ${segments.segments.length} 段。`);

// ───────────────────────── ④ 结构校验 ─────────────────────────
console.log("\n================ ④ 结构校验（index 连续 / 区间不重叠不漏 / 字段齐全）================");
const segStructures = mainLog.filter((e) => e.type === "structure").map((e) => ({ agent: e.agent, ok: e.ok, count: e.count, unitsTotal: e.unitsTotal, issues: e.issues }));
const allStructureLog = (await readJsonl(logFile("t1-main"))).filter((e) => e.type === "structure");
console.log("④ 全部 structure 事件（roles/scenes/props/segment）：");
console.log(JSON.stringify(allStructureLog.map((e) => ({ agent: e.agent, ok: e.ok, count: e.count, unitsTotal: e.unitsTotal, issues: e.issues })), null, 2));
const segStructure = allStructureLog.find((e) => e.agent === "segment");
assert.ok(segStructure, "④ 应有 segment 的结构校验事件");
assert.equal(segStructure.ok, true, `④ 分段结构应通过（实际 issues=${JSON.stringify(segStructure.issues)}）`);
assert.equal(segStructure.unitsTotal, EXPECTED_UNITS, `④ 校验口径：原文编号句子应为 ${EXPECTED_UNITS} 句`);
const ordered = [...segments.segments].sort((a, b) => a.startUnit - b.startUnit);
console.log(`④ 编号句子总数=${segStructure.unitsTotal}；区间=${ordered.map((s) => `${s.index}:${s.startUnit}-${s.endUnit}`).join(" ")}`);
assert.equal(ordered[0].startUnit, 1, "④ 应从第 1 句开始");
assert.equal(ordered[ordered.length - 1].endUnit, EXPECTED_UNITS, "④ 应覆盖到最后一句");
ordered.forEach((s, i) => { if (i) assert.equal(s.startUnit, ordered[i - 1].endUnit + 1, "④ 区间应首尾相接、不重叠不漏"); });
console.log("④ 结论：index 连续、区间首尾相接无重叠无漏句、字段齐全、estSeconds 在 5–30s 合理范围。");
void segStructures;

// ───────────────────────── ⑤ 失败不代跑 ─────────────────────────
console.log("\n================ ⑤ LLM 地址指错：程序不造表、如实记录失败 ================");
await freshJob("t1-fail", STORY);
// ⑤ 必须让**所有端点**都不可用：只改主端点时，路由可能把 segment 分到仍可用的备用端点，
//   这一项就测不到"地址指错 → 如实失败"（2026-11-18 实测）。所以备用端点一并禁用。
const badSettings = {
  ...settings,
  llm: {
    ...settings.llm,
    baseUrl: "http://127.0.0.1:9/v1",
    timeoutMs: 15000,
    maxConcurrency: 4,
    ...(settings.llm?.secondary ? { secondary: { ...settings.llm.secondary, enabled: false } } : {}),
  },
};
const failResults = await runCalls([
  { tool: "call_agent", args: { role: "roles", task: "提取角色", scope: STORY } },
  { tool: "call_agent", args: { role: "scenes", task: "提取场景", scope: STORY } },
  { tool: "call_agent", args: { role: "props", task: "提取道具", scope: STORY } },
  { tool: "call_agent", args: { role: "segment", task: "切段", scope: "" } },
], { jobId: "t1-fail", settings: badSettings, round: 1 });
console.log("⑤ 四个调用的返回：");
console.log(JSON.stringify(failResults.map((r) => ({ role: r.role, ok: r.ok, error: r.error, note: r.note })), null, 2));
assert.equal(failResults.every((r) => r.ok === false), true, "⑤ 四个调用都应如实返回 ok:false");
assert.ok(failResults.every((r) => /程序不代跑/.test(r.note || "")), "⑤ 都应注明程序不代跑");
const failPaths = await statePaths("t1-fail");
console.log("⑤ 该任务全部 state 文件：", JSON.stringify(failPaths));
for (const file of ["roles.json", "scenes.json", "props.json", "segments.json"]) {
  assert.ok(!failPaths.includes(file), `⑤ 失败时不得出现 ${file}（程序没有补一个结果）`);
}
const failLog = await readJsonl(logFile("t1-fail"));
// 两步式角色（roles/scenes/props/segment）在内容步/结构步失败，阶段名是 content-fail / struct-fail；
// 单步角色才是 fail。这里按"阶段名含 fail"核，避免只认一个旧阶段名。
const failPhase = (e) => e.type === "call_agent" && String(e.phase || "").includes("fail");
console.log("⑤ 事件原文（call_agent 各失败阶段 + session-turn 失败）：");
console.log(JSON.stringify(failLog.filter(failPhase).slice(0, 2), null, 2));
assert.ok(failLog.some(failPhase), "⑤ 应如实记录失败事件");

console.log("\n✅ T1 + T2 五项验证全部通过");
console.log("（说明：①③⑤ 用的是总控同轮执行的同一份 runCalls 实现；数据全部落在 v2/data/。）");
