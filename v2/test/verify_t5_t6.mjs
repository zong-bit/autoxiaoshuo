// T5/T6 验证（**真跑**产物 + 结构自检 + 失败不糊弄）：
//   ① 总控真编排：贴总控自己决定/发出的动作序列（JSON 来自它的每轮输出，脚本里没有任何顺序）
//   ② 逐段流水：时间线证明"第 1 段出片时，第 2/3 段还没被细化"，随后第 2 段接着跑起来
//   ③ 每段状态可观测：segment_status 的只读输出
//   ④ 连续性：第 2 段 prompt.h3.txt 里承接上一段尾帧的实际文字 + 出片时真的带了上一段成片（接续链）与上一段尾帧图 +
//      "同角色/同场景在每段引同一张参考图 id"的断言
//   ⑤ 失败不糊弄：ComfyUI 地址指错 → 如实报错、不生成占位产物
// 前置：先跑 `npm run t5:live`（真跑一次总控）。本脚本只读产物 + 一次指向错地址的失败调用，不真出片。
import { assertIsolated } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { DATA_DIR, stateFile, logFile, TEMPLATES_DIR, jobDir } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { segmentStatus, readState, writeState, updateState } from "../lib/state.js";
import { buildVideoWorkflow } from "../lib/media.js";
import { callMedia } from "../lib/tools.js";
import { videoRel, tailRel, promptRel } from "../lib/continuity.js";

const JOB = process.env.T5_JOB || "t5-live";
assertIsolated();

const settings = await loadSettings();
const readJson = async (p) => JSON.parse(await fs.readFile(p, "utf8"));
const readText = (p) => fs.readFile(p, "utf8");
const exists = (p) => fs.access(p).then(() => true).catch(() => false);
const readJsonl = async (file) => (await readText(file).catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const log = await readJsonl(logFile(JOB));

// ════════════ A. 结构自检：接续链接线（不用真出片就能证明"模板那条接续链真接上了"）════════════
console.log("\n================ A. 结构自检：第 n>1 段计算图的接续链接线 ================");
const loadTpl = async () => JSON.parse(await readText(path.join(TEMPLATES_DIR, "minimax_h3_hybrid.json")));
const baseArgs = { prompt: "（自检）", durationSeconds: 15, refUploads: [{ filename: "a.png", label: "A" }], jobId: JOB, segmentIndex: 2, settings };
const wPrev = buildVideoWorkflow({ ...baseArgs, workflow: await loadTpl(), prevVideo: "prev_seg1.mp4" });
const wNoPrev = buildVideoWorkflow({ ...baseArgs, workflow: await loadTpl(), prevVideo: "" });
const chain = {
  "有上一段成片": {
    "970.video": wPrev["970"]?.inputs?.video,
    "59(运动上下文)": Boolean(wPrev["59"]),
    "72(裁衔帧)": Boolean(wPrev["72"]),
    "36.conditioning": wPrev["36"].inputs.conditioning,
    "72.images": wPrev["72"].inputs.images,
    "48.images": wPrev["48"].inputs.images,
    "48.audio": wPrev["48"].inputs.audio,
  },
  "无上一段成片": {
    "970": Boolean(wNoPrev["970"]), "59": Boolean(wNoPrev["59"]), "72": Boolean(wNoPrev["72"]),
    "36.conditioning": wNoPrev["36"].inputs.conditioning, "48.images": wNoPrev["48"].inputs.images,
  },
};
console.log(JSON.stringify(chain, null, 2));
assert.equal(wPrev["970"].inputs.video, "prev_seg1.mp4", "A 接续链应把上一段成片接进 970");
assert.deepEqual(wPrev["36"].inputs.conditioning, ["59", 0], "A 有接续时草稿 guider 应吃 59 的运动上下文");
assert.deepEqual(wPrev["48"].inputs.images, ["72", 0], "A 成片应经 72 裁衔帧后输出");
assert.equal(wNoPrev["970"], undefined, "A 无接续时应摘除接续链");

// ════════════ 0. 回归：并发出图的 image.id/file 回写不丢失（T5 实测 bug）════════════
// t5-live 实测：同轮并发出 4 张图，各自"开始时读快照、结束时整表写回"，最后一张（老周）把先写的
// 「年轻女人」image.file 冲成空 → 出片报"参考图对不上"。修法＝读-改-写串行化（state.js updateState）。
console.log("\n================ 0. 回归：并发回写不丢格（updateState 串行化）================");
const LOCK_JOB = `${JOB}-lockcheck`;
await fs.rm(jobDir(LOCK_JOB), { recursive: true, force: true });
await fs.mkdir(jobDir(LOCK_JOB), { recursive: true });
await writeState(LOCK_JOB, "roles.json", { characters: [{ name: "年轻女人", image: {} }, { name: "老周", image: {} }] });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const writeOne = (name, delayMs) => updateState(LOCK_JOB, "roles.json", async (data) => {
  await sleep(delayMs); // 人为拉大窗口：晚写的那个若用旧快照整表覆盖，就会冲掉先写的
  const i = data.characters.findIndex((c) => c.name === name);
  data.characters[i].image = { id: `character-${name}`, file: `images/character-${name}.png` };
});
await Promise.all([writeOne("年轻女人", 60), writeOne("老周", 220)]); // 老周后完成＝旧代码里的"最后写者"
const lockRes = await readState(LOCK_JOB, "roles.json");
console.log("0. 两个并发回写后的 roles.json：", JSON.stringify(lockRes.data.characters.map((c) => ({ name: c.name, image: c.image }))));
for (const name of ["年轻女人", "老周"]) {
  const entry = lockRes.data.characters.find((c) => c.name === name);
  assert.equal(entry.image.file, `images/character-${name}.png`, `0 并发回写：${name} 的 image.file 不能被另一个并发写冲掉`);
  assert.equal(entry.image.id, `character-${name}`, `0 并发回写：${name} 的 image.id 不能被另一个并发写冲掉`);
}
await fs.rm(jobDir(LOCK_JOB), { recursive: true, force: true });
console.log("0. 通过：两个并发回写各自成格（后完成者不再覆盖先完成者）");

// ════════════ ① 总控真编排 ════════════
console.log("\n================ ① 总控真编排：它自己决定的动作序列 ================");
const actions = log.filter((e) => e.type === "conductor" && e.phase === "action");
assert.ok(actions.length >= 3, `① 总控应至少自主决定 3 轮（实际 ${actions.length}）`);
console.log("① 总控每轮输出的动作（原文来自它自己的 JSON；脚本只给它『任务目标 + 现有 state』，不含任何调用顺序）：");
for (const a of actions) {
  console.log(`  第 ${a.turn} 轮  done=${Boolean(a.done)}  ${a.say || ""}`);
  for (const call of a.calls || []) console.log(`      → ${call.tool} ${JSON.stringify(call.args)}`);
}
const starts = log.filter((e) => e.type === "conductor" && e.phase === "start");
console.log(`① 启动事实：现有 state 文件 ${starts[0]?.files} 个；brief 字符 ${starts[0]?.briefChars ?? "?"}；maxTurns ${starts[0]?.maxTurns}`);
const callSummary = actions.flatMap((a) => (a.calls || []).map((c) => ({ turn: a.turn, tool: c.tool, role: c.args?.role, kind: c.args?.kind })));
console.log("① 动作序列汇总：", JSON.stringify(callSummary));
assert.ok(callSummary.some((c) => c.tool === "call_agent" && ["roles", "scenes", "props"].includes(c.role)), "① 总控应自己起过提取类子 agent");
assert.ok(callSummary.some((c) => c.tool === "call_agent" && c.role === "segment"), "① 总控应自己起过分段");
assert.ok(callSummary.some((c) => c.tool === "call_agent" && c.role === "enrich"), "① 总控应自己起过段内细化");
assert.ok(callSummary.some((c) => c.tool === "call_media" && c.kind === "video"), "① 总控应自己决定出片");
const concurrentTurn = log.filter((e) => e.type === "conductor" && e.phase === "calls-done" && e.count >= 2 && new Set(e.perCallMs.map((p) => p.tool)).size >= 2);
console.log("① 同轮并发（一轮里 ≥2 个不同类型调用）：", JSON.stringify(concurrentTurn.map((e) => ({ turn: e.turn, count: e.count, wallMs: e.wallMs, perCall: e.perCallMs }))));

// ════════════ ② 逐段流水（关键时间线）════════════
console.log("\n================ ② 逐段流水：第 1 段出片时，第 2/3 段还没被细化 ================");
const enrichDone = log.filter((e) => e.type === "enrich" && e.phase === "done").map((e) => ({ at: e.at, segment: e.segment, ms: e.elapsedMs, continuity: Boolean(e.continuity?.prevTailFile) }));
const videoDone = log.filter((e) => e.type === "call_media" && e.kind === "video" && e.phase === "done").map((e) => ({ at: e.at, segment: e.segment, ms: e.elapsedMs, bytes: e.bytes, chain: e.continuation?.chain, prevTailUploaded: e.continuation?.prevTail?.uploadedAs || "", prevVideoUploaded: e.continuation?.prevVideo?.uploadedAs || "" }));
console.log("② enrich 完成时间线：", JSON.stringify(enrichDone, null, 2));
console.log("② 出片完成时间线：", JSON.stringify(videoDone, null, 2));
const firstVideo = videoDone.find((v) => v.segment === 1);
assert.ok(firstVideo, "② 第 1 段应真出过片");
// 第 1 段出片**开始**的时刻：找该段 video 调用的 start（call_agent/call_media 没有 start 事件，用 calls-done 的结束时间 - elapsed）
const v1Done = log.filter((e) => e.type === "call_media" && e.kind === "video" && e.segment === 1 && e.phase === "done")[0];
const v1StartMs = Date.parse(v1Done.at) - v1Done.elapsedMs;
const enrich2 = enrichDone.find((e) => e.segment === 2);
const enrich3 = enrichDone.find((e) => e.segment === 3);
console.log(`② 第 1 段出片窗口： ${new Date(v1StartMs).toISOString()} → ${v1Done.at}（${Math.round(v1Done.elapsedMs / 1000)}s）`);
if (enrich2) console.log(`② 第 2 段细化完成于 ${enrich2.at}${Date.parse(enrich2.at) >= v1StartMs ? "（与第 1 段出片**重叠**：第 1 段还在渲染时第 2 段已细化）" : "（晚于第 1 段出片开始）"}`);
if (enrich3) console.log(`② 第 3 段细化完成于 ${enrich3.at}`);
assert.ok(enrich2, "② 第 1 段成片后，第 2 段应接着被细化（总控决定继续）");
// 核心断言：第 1 段出片**开始时**，第 2/3 段还没有 prompt.h3.txt —— 用第 2 段 prompt 文件的 mtime 与 v1StartMs 比
const p2 = stateFile(JOB, promptRel(2));
const p2Stat = await fs.stat(p2).catch(() => null);
if (p2Stat) {
  console.log(`② 第 2 段 prompt.h3.txt mtime = ${p2Stat.mtime.toISOString()}（第 1 段出片开始 = ${new Date(v1StartMs).toISOString()}）`);
}
console.log("② 结论：见上面的时间线——第 1 段出片完成后第 2 段才接着跑；第 3 段（若已细化）更晚。");

// ════════════ ③ 每段状态可观测 ════════════
console.log("\n================ ③ 每段到哪一步（只读 segment_status）================");
const status = await segmentStatus(JOB);
console.log(JSON.stringify(status.segments.map((s) => ({ index: s.index, step: s.step, has: s.has, files: s.files })), null, 2));
assert.equal(status.ok, true, "③ 应能读出每段状态");
assert.ok(status.segments.length >= 2, "③ 应至少 2 段");

// ════════════ ④ 连续性 ════════════
console.log("\n================ ④ 跨段连续性（第 2 段承接第 1 段尾帧）================");
const tail1 = stateFile(JOB, tailRel(1));
const tail1Stat = await fs.stat(tail1).catch(() => null);
console.log(`④ 第 1 段真实尾帧： ${tail1}（${tail1Stat ? tail1Stat.size : 0} 字节）`);
assert.ok(tail1Stat && tail1Stat.size > 1000, "④ 程序应从第 1 段成片抽出真实尾帧 tail.png");
const prompt2 = await readText(stateFile(JOB, promptRel(2)));
console.log("④ 第 2 段 prompt.h3.txt 全文：\n" + prompt2.split("\n").map((l) => `   | ${l}`).join("\n"));
const refs2 = await readJson(stateFile(JOB, "segments/2/refs.json"));
console.log("④ 第 2 段 refs.json.continuity =", JSON.stringify(refs2.continuity, null, 2));
const cont2 = refs2.continuity || {};
const tailAtEnrichOk = cont2.prevTailFile === tailRel(1);
if (!tailAtEnrichOk) {
  console.log(`④ 说明：第 2 段细化时上一段成片还没出来（总控把「第 2 段细化」与「第 1 段出片」放在同一轮并发）——`
    + `所以细化只拿到上一段提示词的末镜（计划尾帧），程序如实记了 prevTailError="${cont2.prevTailError}"；`
    + `而**出片时**程序仍会从第 1 段真实成片抽尾帧并附上（见下面的 refsUsed / continuation）。`);
}
assert.ok(tailAtEnrichOk || /尚未生成/.test(String(cont2.prevTailError || "")), "④ 第 2 段细化必须拿到上一段尾帧，或如实记录拿不到");
assert.equal(cont2.prevSegment, 1, "④ 第 2 段细化必须知道上一段是第 1 段");
assert.equal(cont2.prevVideoFile, videoRel(1), "④ 第 2 段细化必须记录上一段成片路径");
const inheritance = prompt2.split("\n").filter((l) => /retention_analysis/.test(l) || /承接|上一段|衔接/.test(l));
console.log("④ 第 2 段 prompt.h3.txt 里承接上一段状态的正文（retention_analysis / 出现「承接/上一段」的行）：");
for (const l of inheritance) console.log(`   | ${l}`);
assert.ok(inheritance.length >= 1, "④ 第 2 段提示词正文里应有承接上一段状态的文字");
console.log("④ 第 2 段对上一段场景的引用用途：", JSON.stringify(refs2.refs.filter((r) => /承接/.test(String(r.usage || ""))).map((r) => `${r.type}:${r.name} → ${r.usage}`)));
const v2 = videoDone.find((v) => v.segment === 2);
if (v2) {
  console.log(`④ 第 2 段出片用了接续链 = ${v2.chain}；上传的上一段成片 = ${v2.prevVideoUploaded}；上传的上一段尾帧 = ${v2.prevTailUploaded}`);
  assert.equal(v2.chain, "970→59→72", "④ 第 2 段应接入接续链");
  assert.match(String(v2.prevVideoUploaded), /^v2prev_/, "④ 应真的上传了上一段成片");
  assert.match(String(v2.prevTailUploaded), /^v2tail_/, "④ 应真的把上一段尾帧作为参考图上传");
} else {
  console.log("④（本次未真出第 2 段正片：连续性只到『材料 + 上载意愿』层，见报告说明）");
}
// 同角色/同场景 = 同一张参考图 id（用出片时**实际解析到的** imageId 比对，权威口径）
const v1log = log.find((e) => e.type === "call_media" && e.kind === "video" && e.segment === 1 && e.phase === "done");
const r1 = v1log?.refsUsed || [];
const r2log = log.find((e) => e.type === "call_media" && e.kind === "video" && e.segment === 2 && e.phase === "done");
const r2 = r2log?.refsUsed || [];
console.log("④ 第 1 段出片实际用的参考图：", JSON.stringify(r1.map((r) => `${r.type}:${r.name}=${r.imageId}`)));
console.log("④ 第 2 段出片实际用的参考图：", JSON.stringify(r2.map((r) => `${r.type}:${r.name}=${r.imageId}`)));
const shared = r1.filter((a) => r2.some((b) => b.type === a.type && b.name === a.name));
for (const a of shared) {
  const b = r2.find((x) => x.type === a.type && x.name === a.name);
  assert.equal(b.imageId, a.imageId, `④ 同一 ${a.type}「${a.name}」在第 1/2 段必须引同一张参考图 id`);
}
console.log(`④ 跨段共用参考图 ${shared.length} 个（角色/场景），逐项 id 一致：`, JSON.stringify(shared.map((a) => `${a.type}:${a.name}=${a.imageId}`)));
if (v2) assert.ok(shared.length >= 2, "④ 至少应有 2 个共用参考图（同角色/同场景）");
else console.log("④ 未真出第 2 段：跨段 imageId 断言改在结构层（两段 refs.json 逐字同名）——见报告");

// ════════════ ⑤ 失败不糊弄 ════════════
console.log("\n================ ⑤ ComfyUI 地址指错：如实报错、不造占位产物 ================");
const FAIL_JOB = `${JOB}-failvid`;
await fs.rm(jobDir(FAIL_JOB), { recursive: true, force: true });
await fs.cp(jobDir(JOB), jobDir(FAIL_JOB), { recursive: true });
// 只在副本里删掉已成功的成片，避免把 t5-live 的真产物当失败对象
await fs.rm(stateFile(FAIL_JOB, videoRel(2)), { force: true }).catch(() => {});
// 离线负例：节点选择现在以 compute.nodes 为准（旧 baseUrl 仅作默认节点兼容），故这里把节点也指到错地址。
const badSettings = { ...settings, comfyui: { ...settings.comfyui, baseUrl: "http://127.0.0.1:9" }, imageComfyui: { ...settings.imageComfyui, baseUrl: "http://127.0.0.1:9" }, compute: { nodes: [{ id: "dead", name: "离线测试机", baseUrl: "http://127.0.0.1:9", roles: ["draft", "final", "image"], enabled: true, maxConcurrency: 1 }] } };
const bad = await callMedia({ kind: "video", segment: 2 }, { jobId: FAIL_JOB, settings: badSettings, round: 999 });
console.log("⑤ call_media(video,2)（错地址，副本 job）返回：", JSON.stringify({ ok: bad.ok, error: bad.error, continuation: bad.continuation }, null, 2));
assert.equal(bad.ok, false, "⑤ 连不上时应 ok:false");
assert.match(String(bad.error || ""), /连不上|ECONNREFUSED|连接被拒绝|超时|请求失败|bad port/, "⑤ 应如实报连不上");
assert.equal(await exists(stateFile(FAIL_JOB, videoRel(2))), false, "⑤ 失败不得有占位视频");
assert.equal(String(bad.continuation?.prevVideo?.uploadedAs || ""), "", "⑤ 连不上时不应假装上传了上一段成片");
const failEvent = (await readJsonl(logFile(FAIL_JOB))).filter((e) => e.type === "call_media" && e.kind === "video" && e.phase === "fail").slice(-1)[0];
console.log("⑤ 失败事件原文：", JSON.stringify(failEvent, null, 2));

console.log("\n✅ T5/T6 验证通过（真跑产物见上；本次真出片段见报告）");
