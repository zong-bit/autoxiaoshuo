// T8 验证（**真跑**真实 LLM）：质检层——独立会话、一遍闭环、改不动就升级、内容判断在模型。
//   ① 独立会话：两个质检角色是**不同会话文件**、各自 system 只写一次（贴文件名与各轮输入字数）
//   ② 一遍闭环（真跑）：造一个轻微、可自改的缺陷 → 质检自己给出修正值 → 程序真落回 state → 直接通过 → 该质检只调 1 次
//   ③ 改不动就升级：造一个"只有重跑上游才能解决"的缺陷 → 如实升级给总控（贴事件原文）、不判 failed、不打回责任人、不弹人工确认
//   ④ 内容判断在模型：源码级断言质检路径里**没有**词表/正则/长度阈值在判内容
// 前置：本脚本自己从 t5-live 复制一份到 t8-live（旧产物只读，不动 t5-live）。
import { assertIsolated } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { jobDir, sessionFile, logFile, stateFile, DATA_DIR, segmentRel, SEG } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { callAgent } from "../lib/tools.js";
import { readState, writeState } from "../lib/state.js";
import { readSession } from "../lib/agentSession.js";
import { SECTION_ORDER } from "../lib/enrich.js";

const JOB = "t8-live";
const SRC = "t5-live";
const PROMPT1 = segmentRel(1, SEG.prompt);
const PROMPT2 = segmentRel(2, SEG.prompt);
const REFS1 = segmentRel(1, SEG.refs);
const REFS2 = segmentRel(2, SEG.refs);

assertIsolated();
const settings = await loadSettings();
const exists = (p) => fs.access(p).then(() => true).catch(() => false);
const readJsonl = async (file) => (await fs.readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const readText = (p) => fs.readFile(p, "utf8");

// ───────────────────────── 准备：把 t5-live 的产物复制到 t8-live（不复制 sessions，质检用全新会话） ─────────────────────────
async function copyJob(from, to) {
  await fs.rm(jobDir(to), { recursive: true, force: true });
  await fs.mkdir(jobDir(to), { recursive: true });
  const files = [
    "story.txt", "roles.json", "scenes.json", "props.json", "segments.json",
    segmentRel(1, SEG.prompt), segmentRel(1, SEG.refs),
    segmentRel(2, SEG.prompt), segmentRel(2, SEG.refs),
  ];
  for (const rel of files) {
    const dst = stateFile(to, rel);
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.copyFile(stateFile(from, rel), dst).catch(() => {});
  }
}
console.log("\n================ 准备：t5-live → t8-live（真跑质检用；t5-live 只读不动）================");
await copyJob(SRC, JOB);

// 把某段 refs.json 的 imageId/file 按三张表归一（只为了让②③的"被质检对象"干净：refs 自身的 file 与表一致）
async function normalizeRefs(n) {
  const tables = { character: ["roles.json", "characters"], scene: ["scenes.json", "scenes"], prop: ["props.json", "props"] };
  const refs = (await readState(JOB, segmentRel(n, SEG.refs))).data;
  for (const ref of refs.refs || []) {
    const [file, key] = tables[ref.type] || [];
    if (!file) continue;
    const res = await readState(JOB, file);
    const entry = (res.data?.[key] || []).find((item) => String(item?.name ?? "").trim() === String(ref.name).trim());
    if (entry?.image) { ref.imageId = String(entry.image.id || ""); ref.file = String(entry.image.file || ""); }
  }
  await writeState(JOB, segmentRel(n, SEG.refs), refs);
}
await normalizeRefs(1);
await normalizeRefs(2);
console.log(`准备：角色 ${(await readState(JOB, "roles.json")).data.characters.length} 位、段 ${(await readState(JOB, "segments.json")).data.segments.length} 段；segments/1、2 的 prompt.h3.txt / refs.json 就位`);

// ════════════ ②A 一遍闭环（提取类产物）：漏掉一个角色的外貌锚点 → 质检自己补上并落回 state ════════════
console.log("\n================ ②A 一遍闭环：提取类产物（给某角色漏一个外貌锚点字段）================");
const rolesBefore = (await readState(JOB, "roles.json")).data;
const target = rolesBefore.characters.find((c) => c.name === "年轻女人");
const anchorBefore = target.appearanceAnchor;
target.appearanceAnchor = ""; // 造的缺陷：外貌锚点被清空（轻微、可自改）
await writeState(JOB, "roles.json", rolesBefore);
console.log(`②A 改动前：roles.json 里「年轻女人」.appearanceAnchor = ${JSON.stringify(anchorBefore)}\n   注入缺陷后 = ${JSON.stringify("")}`);

const t0 = Date.now();
const qcExtract = await callAgent(
  { role: "qc:extract", task: "质检角色表/场景表/道具表这三份提取产物：逐条核对能不能交给下游复现，缺字段/写空了/写不清的，你自己给出修正值直接改掉。" },
  { jobId: JOB, settings, round: 1 },
);
console.log(`②A qc:extract 返回：${JSON.stringify({ ok: qcExtract.ok, status: qcExtract.status, verdict: qcExtract.verdict, fixCount: qcExtract.fixCount, applied: qcExtract.applied, escalations: qcExtract.escalations, summary: qcExtract.summary, elapsedMs: qcExtract.elapsedMs }, null, 2)}`);

const rolesAfter = (await readState(JOB, "roles.json")).data;
const anchorAfter = rolesAfter.characters.find((c) => c.name === "年轻女人").appearanceAnchor;
console.log(`②A 改动后：roles.json 里「年轻女人」.appearanceAnchor = ${JSON.stringify(anchorAfter)}（${anchorAfter.length} 字）`);
assert.equal(qcExtract.ok, true, "②A 质检应 ok:true（不是失败）");
const anchorFix = (qcExtract.applied || []).find((a) => a.type === "character" && a.name === "年轻女人" && a.field === "appearanceAnchor");
assert.ok(anchorFix, "②A 质检应自己给出「年轻女人.appearanceAnchor」的修正值，并由程序落回 state");
assert.ok(anchorAfter.trim().length > 0, "②A 修正值应真落回 state（appearanceAnchor 不再为空）");
const qcExtractStarts = (await readJsonl(logFile(JOB))).filter((e) => e.type === "qc" && e.phase === "start" && e.agent === "qc:extract");
console.log(`②A qc:extract 被调用次数 = ${qcExtractStarts.length}（一遍闭环：不再跑第二遍）`);
assert.equal(qcExtractStarts.length, 1, "②A 该质检只应被调用 1 次（一遍闭环）");
console.log(`②A 结论：质检自己给出修正值 → 程序按结构落回 state → 直接通过（status=${qcExtract.status}，耗时 ${Math.round((Date.now() - t0) / 1000)}s）`);

// ════════════ ②B 一遍闭环（段产物）：把第 1 段 prompt 的某一节清空 → 质检自己补回该节并落回 state ════════════
console.log("\n================ ②B 一遍闭环：段产物（把第 1 段 prompt 的 summary 一节清空）================");
const prompt1Before = await readText(stateFile(JOB, PROMPT1));
const summaryBefore = prompt1Before.split("\n").find((l) => l.startsWith("summary：")) || "";
const prompt1Broken = prompt1Before.split("\n").map((l) => (l.startsWith("summary：") ? "summary：" : l)).join("\n");
await fs.writeFile(stateFile(JOB, PROMPT1), prompt1Broken, "utf8");
console.log(`②B 改动前：summary 一节正文 ${summaryBefore.length - "summary：".length} 字 → 注入缺陷后该节正文被清空（行仍在、内容空）`);
assert.ok(prompt1Broken.split("\n").some((l) => l.trim() === "summary："), "②B 起跑前 summary 应已成空节");

const t1 = Date.now();
const qcSegment1 = await callAgent(
  { role: "qc:segment", task: "质检第 1 段：prompt.h3.txt + refs.json 能不能直接拿去出片；有问题的你自己给出修正值直接改掉。", segment: 1 },
  { jobId: JOB, settings, round: 2 },
);
console.log(`②B qc:segment(第1段) 返回：${JSON.stringify({ ok: qcSegment1.ok, status: qcSegment1.status, verdict: qcSegment1.verdict, fixCount: qcSegment1.fixCount, applied: qcSegment1.applied, escalations: qcSegment1.escalations, summary: qcSegment1.summary, elapsedMs: qcSegment1.elapsedMs }, null, 2)}`);
const prompt1After = await readText(stateFile(JOB, PROMPT1));
const summaryAfter = prompt1After.split("\n").find((l) => l.startsWith("summary：")) || "";
console.log(`②B 改动后：summary 一节正文 = ${JSON.stringify(summaryAfter.replace(/^summary：/, ""))}（${summaryAfter.replace(/^summary：/, "").trim().length} 字）`);
assert.equal(qcSegment1.ok, true, "②B 质检应 ok:true（不是失败）");
const sectionFix = (qcSegment1.applied || []).find((a) => a.target === "section" && a.section === "summary");
assert.ok(sectionFix, "②B 质检应自己给出 summary 这一节的修正正文，并由程序写回 prompt.h3.txt");
assert.ok(summaryAfter.replace(/^summary：/, "").trim().length > 0, "②B 修正值应真落回 state（summary 已不再是空节）");
const qcSeg1Starts = (await readJsonl(logFile(JOB))).filter((e) => e.type === "qc" && e.phase === "start" && e.agent === "qc:segment" && e.segment === 1);
console.log(`②B call_agent(qc:segment, segment:1) 被调用次数 = ${qcSeg1Starts.length}（一遍闭环：不再跑第二遍）`);
assert.equal(qcSeg1Starts.length, 1, "②B 该段质检只应被调用 1 次（一遍闭环）");
console.log(`②B 结论：质检自己给出整节修正 → 程序写回 state → 直接通过（status=${qcSegment1.status}，耗时 ${Math.round((Date.now() - t1) / 1000)}s）`);

// ════════════ ③ 改不动就升级：把角色表里整个「老周」删掉（只有重跑提取才能补回）════════════
console.log("\n================ ③ 改不动就升级：把角色表里整个「老周」删掉（只有重跑提取才能补回）================");
const roles3 = (await readState(JOB, "roles.json")).data;
const removed = roles3.characters.filter((c) => c.name === "老周").length;
roles3.characters = roles3.characters.filter((c) => c.name !== "老周");
await writeState(JOB, "roles.json", roles3);
console.log(`③ 注入缺陷：roles.json 删掉整个「老周」；角色表现在只有 ${JSON.stringify(roles3.characters.map((c) => c.name))}，而原文与第 2 段 refs 都依赖老周（表里整条缺失＝只有重跑提取才能补回）`);
assert.equal(removed, 1, "③ 前提：roles.json 原本有「老周」");

const t2 = Date.now();
const qcExtract2 = await callAgent(
  { role: "qc:extract", task: "质检角色表/场景表/道具表这三份提取产物；有问题的你自己给出修正值直接改掉；改不动的如实升级，不要凭空补整条。" },
  { jobId: JOB, settings, round: 3 },
);
console.log(`③ qc:extract 返回：${JSON.stringify({ ok: qcExtract2.ok, status: qcExtract2.status, verdict: qcExtract2.verdict, fixCount: qcExtract2.fixCount, applied: qcExtract2.applied, unapplied: qcExtract2.unapplied, escalations: qcExtract2.escalations, summary: qcExtract2.summary, elapsedMs: qcExtract2.elapsedMs }, null, 2)}`);

const log3 = await readJsonl(logFile(JOB));
const escEvents = log3.filter((e) => e.type === "qc-escalation" && e.agent === "qc:extract" && e.round === 3);
const qcFailEvents = log3.filter((e) => e.type === "qc" && e.phase === "fail");
const humanGate = log3.filter((e) => /human|confirm|人工|确认门/i.test(String(e.type || "")));
const reassign = log3.filter((e) => /reassign|打回|返工/i.test(String(e.type || "")));
console.log(`③ 升级事件（type=qc-escalation）原文：\n${JSON.stringify(escEvents, null, 2)}`);
console.log(`③ 不判 failed：qc phase=fail 事件数 = ${qcFailEvents.length}；返回 ok = ${qcExtract2.ok}`);
console.log(`③ 不打回责任人：打回/返工类事件数 = ${reassign.length}；不弹人工确认：人工确认类事件数 = ${humanGate.length}`);
const roleNamesAfter = ((await readState(JOB, "roles.json")).data.characters || []).map((c) => c.name);
console.log(`③ 删掉后角色表 = ${JSON.stringify(roleNamesAfter)}（程序没有凭空把它补回）`);
assert.equal(qcExtract2.ok, true, "③ 质检应 ok:true（不判 failed）");
assert.equal(qcExtract2.status, "escalated", "③ 改不动的问题应被如实升级（status=escalated）");
assert.ok((qcExtract2.escalations || []).length >= 1, "③ 应把「改不动」的问题放进 escalations 交总控");
assert.equal(escEvents.length, 1, "③ 应落一条 qc-escalation 事件（如实升级给总控）");
assert.equal(qcFailEvents.length, 0, "③ 全程不得出现 qc 失败事件");
assert.equal(reassign.length, 0, "③ 不得把问题打回责任人重做");
assert.equal(humanGate.length, 0, "③ 不得弹人工确认门");
assert.ok(!roleNamesAfter.includes("老周"), "③ 程序不得凭空把「老周」补回（不代跑、不造结果）");
console.log(`③ 结论：改不动 → 如实升级给总控裁决（ok:true、不判 failed、不打回、不弹人工确认、不凭空补整条），耗时 ${Math.round((Date.now() - t2) / 1000)}s`);

// ════════════ ① 独立会话：两个质检角色是不同会话文件、各自 system 只写一次 ════════════
console.log("\n================ ① 独立会话：不同质检角色 = 不同会话文件 + 独立 system（只写一次）================");
const fileExtract = sessionFile(JOB, "qc:extract");
const fileSegment = sessionFile(JOB, "qc:segment");
console.log(`① 会话文件：qc:extract = ${fileExtract}`);
console.log(`① 会话文件：qc:segment = ${path.relative(jobDir(JOB), fileSegment)}（绝对：${fileSegment}）`);
assert.notEqual(fileExtract, fileSegment, "① 两个质检角色应是不同会话文件");
const sExtract = await readSession(JOB, "qc:extract");
const sSegment = await readSession(JOB, "qc:segment");
const sysExtract = sExtract.entries.filter((e) => e.role === "system");
const sysSegment = sSegment.entries.filter((e) => e.role === "system");
console.log(`① qc:extract 会话：system ${sysExtract.length} 条、user ${sExtract.entries.filter((e) => e.role === "user").length} 条、assistant ${sExtract.entries.filter((e) => e.role === "assistant").length} 条`);
console.log(`① qc:segment 会话：system ${sysSegment.length} 条、user ${sSegment.entries.filter((e) => e.role === "user").length} 条、assistant ${sSegment.entries.filter((e) => e.role === "assistant").length} 条`);
assert.equal(sysExtract.length, 1, "① qc:extract 的 system 只应写一次（独立 system）");
assert.equal(sysSegment.length, 1, "① qc:segment 的 system 只应写一次（独立 system）");
assert.notEqual(sysExtract[0].text, sysSegment[0].text, "① 两个质检角色的 system 应是各自独立的两份（不共用）");
console.log(`① 两份 system 长度：qc:extract = ${sysExtract[0].text.length} 字；qc:segment = ${sysSegment[0].text.length} 字（各自独立，只写一次）`);
const turns = log3.filter((e) => e.type === "session-turn" && (e.agent === "qc:extract" || e.agent === "qc:segment"));
console.log("① 各轮「本次新增事实」字数（来自会话事件）：");
for (const e of turns) console.log(`   ${e.agent} 第 ${turns.filter((x) => x.agent === e.agent).indexOf(e) + 1} 轮：addedChars=${e.addedChars}，replyChars=${e.replyChars}，entries=${e.entries}`);
const reformat = log3.filter((e) => e.type === "qc" && e.phase === "reformat");
console.log(`① 格式重发（phase=reformat，仅格式、非再审）次数 = ${reformat.length}；每次质检的 phase=start 仍各 1 条`);

// ════════════ ④ 内容判断在模型：源码级断言质检路径里没有词表/正则/长度阈值在判内容 ════════════
console.log("\n================ ④ 内容判断在模型：质检路径源码里没有词表/正则/长度阈值判内容 ================");
const stripComments = (src) => src.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
const qcSrc = stripComments(await readText(new URL("../lib/qc.js", import.meta.url)));
const checks = [
  { name: "汉字字符正则（拿汉字串/词表判内容）", re: /\\u4e00-\\u9fff|\\p\{Script=Han\}/u },
  { name: "内容长度阈值（拿字数判内容）", re: /\.length\s*(>=|<=|>|<)\s*\d+/ },
  { name: "词表/黑名单变量", re: /(badWords|blocklist|blacklist|forbidden|词表|敏感词|禁用词|黑名单)/i },
  { name: "对内容串做正则判定(.test/.match)", re: /\.(test|match)\(\s*\/[^/]/ },
];
for (const c of checks) {
  const hit = c.re.test(qcSrc);
  console.log(`④ ${c.name}：${hit ? "❌ 命中（不允许）" : "✅ 未出现"}`);
  assert.equal(hit, false, `④ 质检路径里不得出现「${c.name}」`);
}
console.log("④ 质检路径只做结构：organize 材料（原文/表/本段产物）→ askAgent 起独立质检 agent → 收纳 JSON 形状 → 按结构落回 state。");
console.log(`④ 状态判定是纯计数：status = escalations.length ? "escalated" : (applied.length ? "fixed" : "pass")（源码含该行：${/status = escalations\.length \? "escalated"/.test(qcSrc)}）`);

console.log("\n✅ T8 四项验证全部通过（真跑见上）");
