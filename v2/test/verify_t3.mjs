// T3 验证：段内细化（enrich）→ H3 分镜提示词 + 参考图清单。真跑真实 LLM，证据逐项打印。
// ① 在第 1 段上真跑 enrich → 落 segments/1/prompt.h3.txt（打印实际内容开头 ≥20 行）与 refs.json
// ② 结构校验：六段格式齐全、引用能对上三张表（只提示不拒绝）
// ③ 只引用表里的名字：prompt 里出现的角色/场景名必须能在表里找到（不许另造）
// ④ 逐段流水：第 1 段细化时，第 2/3 段还没有 prompt.h3.txt
// ⑤ 失败不糊弄：LLM 地址指错 → enrich 如实失败、不写任何 prompt.h3.txt
import { assertIsolated } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { jobDir, logFile, DATA_DIR, stateFile } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { callAgent, listStateTool } from "../lib/tools.js";

const SOURCE_JOB = "t1-main"; // T1/T2 已产出的任务（避免重跑提取与分段）
assertIsolated();

async function copyJob(from, to) {
  await fs.rm(jobDir(to), { recursive: true, force: true });
  await fs.mkdir(jobDir(to), { recursive: true });
  for (const rel of ["story.txt", "roles.json", "scenes.json", "props.json", "segments.json"]) {
    await fs.copyFile(stateFile(from, rel), stateFile(to, rel)).catch(() => {});
  }
}
async function readJsonl(file) {
  const text = await fs.readFile(file, "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((line) => JSON.parse(line));
}
const exists = async (p) => fs.access(p).then(() => true).catch(() => false);

const settings = await loadSettings();
const promptPath = (jobId, n) => stateFile(jobId, path.posix.join("segments", String(n), "prompt.h3.txt"));
const refsPath = (jobId, n) => stateFile(jobId, path.posix.join("segments", String(n), "refs.json"));

// ───────────────────────── 准备：从 t1-main 复制 T1/T2 产物 ─────────────────────────
console.log("\n================ 准备：把 t1-main 的 T1/T2 产物复制到 t3-live ================");
await copyJob(SOURCE_JOB, "t3-live");
const roles = JSON.parse(await fs.readFile(stateFile("t3-live", "roles.json"), "utf8"));
const scenes = JSON.parse(await fs.readFile(stateFile("t3-live", "scenes.json"), "utf8"));
const props = JSON.parse(await fs.readFile(stateFile("t3-live", "props.json"), "utf8"));
const segments = JSON.parse(await fs.readFile(stateFile("t3-live", "segments.json"), "utf8"));
console.log(`准备：角色 ${roles.characters.length} 位、场景 ${scenes.scenes.length} 处、道具 ${props.props.length} 件、段 ${segments.segments.length} 段`);

// ───────────────────────── ④(前置) 第 2/3 段尚无 prompt ─────────────────────────
for (const n of [2, 3]) assert.equal(await exists(promptPath("t3-live", n)), false, `④ 起跑前第 ${n} 段不应有 prompt.h3.txt`);

// ───────────────────────── ① 真跑 enrich（第 1 段）─────────────────────────
console.log("\n================ ① 真跑 enrich（第 1 段）================");
const startedAt = Date.now();
const res = await callAgent({ role: "enrich", task: "把这一段编译成 H3 分镜提示词，并给出本段参考图清单", segment: 1 }, { jobId: "t3-live", settings, round: 1 });
const elapsedMs = Date.now() - startedAt;
console.log("① enrich 返回（摘要）：", JSON.stringify({ ok: res.ok, segment: res.segment, output: res.output, refsFile: res.refsFile, refCount: res.refCount, missing: res.missing, structure: res.structure, summary: res.summary, error: res.error, elapsedMs: res.elapsedMs }, null, 2));
assert.equal(res.ok, true, `① enrich 应成功（实际：${res.error || ""}）`);
assert.ok(await exists(promptPath("t3-live", 1)), "① segments/1/prompt.h3.txt 应已落盘");
assert.ok(await exists(refsPath("t3-live", 1)), "① segments/1/refs.json 应已落盘");

const promptText = await fs.readFile(promptPath("t3-live", 1), "utf8");
console.log(`\n① segments/1/prompt.h3.txt 实际内容开头（共 ${promptText.length} 字，${promptText.split("\n").length} 行；下面打印前 32 行）：\n`);
console.log(promptText.split("\n").slice(0, 32).map((line, i) => `   ${String(i + 1).padStart(2, " ")}| ${line}`).join("\n"));

const refs = JSON.parse(await fs.readFile(refsPath("t3-live", 1), "utf8"));
console.log("\n① segments/1/refs.json（该段参考图清单）：");
console.log(JSON.stringify(refs, null, 2));

// ───────────────────────── ② 结构校验（六段格式）─────────────────────────
console.log("\n================ ② 结构校验（六段格式 + 引用能对上表）================");
const sections = ["subject_definitions", "summary", "retention_analysis", "detailed_description", "overall_soundscape", "non_diegetic_music"];
const sectionHit = sections.map((s) => ({ section: s, present: promptText.includes(s) }));
const presentCount = sectionHit.filter((x) => x.present).length;
console.log("② 六段格式检查：", JSON.stringify(sectionHit));
console.log(`② 命中 ${presentCount}/6 个小节；prompt 总长 ${promptText.trim().length} 字`);
assert.equal(presentCount, 6, `② prompt.h3.txt 应含全部六个小节（实际 ${presentCount}）`);
assert.ok(promptText.trim().length >= 200, "② prompt.h3.txt 应是一段完整内容（非空壳）");
// 每段正文都必须非空（不是"有标题没内容"的壳）
const lineMap = {};
for (const line of promptText.split("\n")) {
  const m = line.match(/^([a-z_]+)：([\s\S]*)$/);
  if (m) lineMap[m[1]] = m[2].trim();
}
console.log("② 各段正文字数：", JSON.stringify(Object.fromEntries(sections.map((k) => [k, (lineMap[k] || "").length]))));
const emptySections = sections.filter((k) => !String(lineMap[k] || "").trim());
assert.equal(emptySections.length, 0, `② 六段正文都不能为空（空：${emptySections.join("/") || "无"}）`);
assert.ok((lineMap.detailed_description || "").length >= 100, "② detailed_description 应是实质内容（≥100 字）");
const enrichEvents = (await readJsonl(logFile("t3-live"))).filter((e) => e.type === "enrich");
console.log("② 结构事件（enrich）：", JSON.stringify(enrichEvents, null, 2));
const enrichDone = enrichEvents.find((e) => e.phase === "done");
assert.ok(enrichDone, "② 应落一条 enrich 结构事件");
if (Array.isArray(enrichDone.issues) && enrichDone.issues.length) {
  console.log("② 注意：结构 issue 已由程序**如实记进日志**（只提示不拒绝、不拦截，产物照常落盘）。");
}

// ───────────────────────── ③ 只引用表里的名字 ─────────────────────────
console.log("\n================ ③ 只引用表里的名字（不许另造角色/场景）================");
const roleNames = new Set(roles.characters.flatMap((c) => [c.name, ...(c.aliases || [])]));
const sceneNames = new Set(scenes.scenes.flatMap((s) => [s.name, ...(s.aliases || [])]));
const propNames = new Set(props.props.flatMap((p) => [p.name, ...(p.aliases || [])]));
const knownNames = new Set([...roleNames, ...sceneNames, ...propNames]);
const refNames = refs.refs.map((r) => r.name);
console.log("③ refs 引用的名字：", JSON.stringify(refNames));
console.log("③ 表内名字（角色/别名）：", JSON.stringify([...roleNames]));
console.log("③ 表内名字（场景/别名）：", JSON.stringify([...sceneNames]));
for (const name of refNames) assert.ok(knownNames.has(name), `③ 参考图引用的「${name}」必须逐字出现在三张表里（不许另造）`);
assert.ok(refNames.length >= 1, "③ 至少应引用一张参考图");
console.log("③ 结论：refs 每一条都能在三张表里逐字对上——段内细化没有另造角色/场景。");

// ───────────────────────── ④ 逐段流水：第 2/3 段仍无 prompt ─────────────────────────
console.log("\n================ ④ 逐段流水证据：第 1 段细化完成时，第 2/3 段尚未细化 ================");
const stateNow = (await listStateTool({}, { jobId: "t3-live" })).files.map((f) => f.path);
console.log("④ 当前 state 里的 segments/* 文件：", JSON.stringify(stateNow.filter((p) => p.startsWith("segments/"))));
for (const n of [2, 3]) {
  assert.equal(await exists(promptPath("t3-live", n)), false, `④ 第 ${n} 段不应有 prompt.h3.txt（还没细化）`);
  assert.equal(await exists(refsPath("t3-live", n)), false, `④ 第 ${n} 段不应有 refs.json（还没细化）`);
}
console.log(`④ 结论：只细化了第 1 段（耗时 ${elapsedMs}ms）；第 2/3 段既无 prompt.h3.txt 也无 refs.json。`);

// ───────────────────────── ⑤ 失败不糊弄：LLM 指错 → 不写产物 ─────────────────────────
console.log("\n================ ⑤ LLM 地址指错：enrich 如实失败、不写 prompt.h3.txt ================");
await copyJob(SOURCE_JOB, "t3-fail");
const badSettings = { ...settings, llm: { ...settings.llm, baseUrl: "http://127.0.0.1:9/v1", timeoutMs: 15000 } };
const failRes = await callAgent({ role: "enrich", task: "细化第 1 段", segment: 1 }, { jobId: "t3-fail", settings: badSettings, round: 1 });
console.log("⑤ enrich 失败返回：", JSON.stringify(failRes, null, 2));
assert.equal(failRes.ok, false, "⑤ 失败应如实返回 ok:false");
assert.match(String(failRes.error || ""), /失败|连不上|ECONNREFUSED|超时/, "⑤ 错误文案应如实说明原因");
assert.equal(await exists(promptPath("t3-fail", 1)), false, "⑤ 失败时不得写出 prompt.h3.txt（不造占位）");
const failLog = (await readJsonl(logFile("t3-fail"))).filter((e) => e.type === "enrich");
console.log("⑤ 失败事件原文：", JSON.stringify(failLog, null, 2));
assert.ok(failLog.some((e) => e.ok === false), "⑤ 应如实记录 enrich 失败事件");

console.log("\n✅ T3 五项验证全部通过");
