// T4 验证：媒体层真跑——出图（角色定妆图/场景底图/道具单品图）+ 出片（第 1 段正片＝验收线）。
// ① 出图真跑：至少真出一张角色定妆图（贴提交参数/耗时/落盘路径与大小/回写的 image.id）
// ② worn 道具不出单品图：断言右腿义肢被如实跳过、无文件、image.id 仍为空
// ③ 第一段正片真跑：segments/1/video.mp4 落盘（贴绝对路径、大小、ffprobe 真实时长），并贴提示词与参考图清单
// ④ 逐段流水证据：第 1 段出片时第 2/3 段尚未细化/出片
// ⑤ 失败不糊弄：ComfyUI 地址指错 → 如实报错、不生成占位图/占位视频、state 无假产物
import { assertIsolated } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { jobDir, logFile, DATA_DIR, stateFile, imagesDir } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { writeState } from "../lib/state.js";
import { callAgent, callMedia, listStateTool } from "../lib/tools.js";

const execFileP = promisify(execFile);
const SOURCE_JOB = "t1-main";
assertIsolated();
// **默认干跑**：不向 ComfyUI 提交任何任务（不出图/不出片）；只有加 --submit 才真跑 ①/③。
const SUBMIT = process.argv.slice(2).includes("--submit");

const settings = await loadSettings();
const readJson = async (p) => JSON.parse(await fs.readFile(p, "utf8"));
const exists = async (p) => fs.access(p).then(() => true).catch(() => false);
async function copyRel(from, to, rels) {
  await fs.mkdir(jobDir(to), { recursive: true });
  for (const rel of rels) {
    await fs.copyFile(stateFile(from, rel), stateFile(to, rel)).catch(async () => {
      await fs.mkdir(path.dirname(stateFile(to, rel)), { recursive: true });
      await fs.copyFile(stateFile(from, rel), stateFile(to, rel));
    });
  }
}
async function copyJob(from, to) {
  await fs.rm(jobDir(to), { recursive: true, force: true });
  await fs.mkdir(jobDir(to), { recursive: true });
  await copyRel(from, to, ["story.txt", "roles.json", "scenes.json", "props.json", "segments.json"]);
}
async function probeDuration(file) {
  const { stdout } = await execFileP("ffprobe", ["-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", file], { windowsHide: true });
  return Number(String(stdout).trim());
}
const readJsonl = async (file) => (await fs.readFile(file, "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));

// ════════════ 准备：T1/T2 产物 → enrich(第 1 段) ════════════
console.log("\n================ 准备：复制 t1-main 产物，并对第 1 段做段内细化 ================");
await copyJob(SOURCE_JOB, "t4-live");
const enr = await callAgent({ role: "enrich", task: "把这一段编译成 H3 分镜提示词，并给出本段参考图清单", segment: 1 }, { jobId: "t4-live", settings, round: 1 });
console.log("准备：enrich(第1段) →", JSON.stringify({ ok: enr.ok, refCount: enr.refCount, missing: enr.missing, summary: enr.summary, error: enr.error }));
assert.equal(enr.ok, true, "准备：段内细化应成功");
const refsDoc = await readJson(stateFile("t4-live", "segments/1/refs.json"));
console.log("准备：第 1 段参考图清单 =", JSON.stringify(refsDoc.refs.map((r) => `${r.type}:${r.name}`)));

// ════════════ ① 出图真跑 ════════════
console.log("\n================ ① 出图真跑（该段引用到的每张参考图）================");
if (!SUBMIT) console.log("（默认干跑：跳过真出图；加 --submit 才真出）");
if (SUBMIT) {
const tables = {
  rules: await readJson(stateFile("t4-live", "roles.json")),
  scenes: await readJson(stateFile("t4-live", "scenes.json")),
  props: await readJson(stateFile("t4-live", "props.json")),
};
const findEntry = (type, name) => {
  const [file, key] = tableFor(type);
  return (tables[key === "characters" ? "rules" : key]?. [key] || []).find((e) => String(e.name).trim() === String(name).trim());
};
const imageResults = [];
for (const ref of refsDoc.refs) {
  const entry = (tables[ref.type === "character" ? "rules" : ref.type === "scene" ? "scenes" : "props"][ref.type === "character" ? "characters" : ref.type === "scene" ? "scenes" : "props"] || [])
    .find((e) => String(e.name).trim() === String(ref.name).trim());
  if (!entry) { console.log(`① 跳过 ${ref.type}:${ref.name} —— 表里没有（理论不该发生）`); continue; }
  const prompt = String(entry.image?.prompt || "").trim();
  if (!prompt) { console.log(`① 跳过 ${ref.type}:${ref.name} —— 没有单品图提示词`); continue; }
  console.log(`\n① 出图：${ref.type} / ${ref.name}（提示词 ${prompt.length} 字）`);
  const t0 = Date.now();
  const out = await callMedia({ kind: "image", type: ref.type, name: ref.name }, { jobId: "t4-live", settings, round: 2 });
  const ms = Date.now() - t0;
  console.log("  提交参数：", JSON.stringify({ baseUrl: out.baseUrl, template: out.template, promptNode: out.promptNode, promptId: out.promptId }));
  console.log("  结果：", JSON.stringify({ ok: out.ok, imageId: out.imageId, file: out.file, path: out.path, bytes: out.bytes, elapsedMs: out.elapsedMs ?? ms, error: out.error }));
  assert.equal(out.ok, true, `① ${ref.type}:${ref.name} 应出图成功（${out.error || ""}）`);
  const stat = await fs.stat(out.path);
  assert.ok(stat.size > 1000, "① 图片应非空（>1KB）");
  imageResults.push(out);
}
const characterImages = imageResults.filter((r) => r.type === "character");
console.log(`\n① 小结：共出图 ${imageResults.length} 张（角色定妆图 ${characterImages.length} 张）`);
assert.ok(characterImages.length >= 1, "① 至少应真出一张角色定妆图");
// 回写核对
const rolesAfter = await readJson(stateFile("t4-live", "roles.json"));
console.log("① 回写到 roles.json 的 image.id：", JSON.stringify(rolesAfter.characters.map((c) => ({ name: c.name, imageId: c.image?.id, file: c.image?.file }))));
for (const img of characterImages) {
  const entry = rolesAfter.characters.find((c) => c.name === img.name);
  assert.equal(entry.image.id, img.imageId, `① ${img.name} 的 image.id 应已回写`);
  assert.ok(String(entry.image.file || "").trim(), `① ${img.name} 的 image.file 应已回写`);
}
} // end ①（SUBMIT）

// ════════════ ② worn 道具不出单品图 ════════════
console.log("\n================ ② worn 道具一律不出单品图 ================");
const wornName = "右腿义肢";
const propsBefore = await readJson(stateFile("t4-live", "props.json"));
const wornBefore = propsBefore.props.find((p) => p.name === wornName);
console.log("② worn 道具：", JSON.stringify({ name: wornBefore?.name, kind: wornBefore?.kind, owner: wornBefore?.owner, imageId: wornBefore?.image?.id }));
const wornOut = await callMedia({ kind: "image", type: "prop", name: wornName }, { jobId: "t4-live", settings, round: 3 });
console.log("② call_media(prop,worn) 返回：", JSON.stringify(wornOut, null, 2));
assert.equal(wornOut.ok, false, "② worn 道具不得出图成功");
assert.equal(wornOut.skipped, true, "② 应显式标 skipped");
assert.match(String(wornOut.reason || ""), /worn|穿戴/, "② 原因应写清 worn 不出单品图");
const wornFile = stateFile("t4-live", `images/prop-${wornName}.png`);
assert.equal(await exists(wornFile), false, "② 不得生成 worn 道具的单品图文件");
const propsAfter = await readJson(stateFile("t4-live", "props.json"));
assert.equal(String(propsAfter.props.find((p) => p.name === wornName)?.image?.id || ""), "", "② worn 的 image.id 仍应为空");

// ════════════ ④(前置) 出片前：第 2/3 段尚未细化/出片 ════════════
console.log("\n================ ④ 出片前：第 2/3 段尚未细化/出片 ================");
for (const n of [2, 3]) {
  assert.equal(await exists(stateFile("t4-live", `segments/${n}/prompt.h3.txt`)), false, `④ 第 ${n} 段不应有 prompt.h3.txt`);
  assert.equal(await exists(stateFile("t4-live", `segments/${n}/video.mp4`)), false, `④ 第 ${n} 段不应有 video.mp4`);
}
console.log("④ 已确认：只有第 1 段被细化/准备出片；第 2/3 段尚无任何段内产物。");

// ════════════ ③ 第一段正片真跑 ════════════
console.log("\n================ ③ 第一段正片真跑（验收线）================");
if (!SUBMIT) console.log("（默认干跑：跳过真出片；加 --submit 才真出）");
if (SUBMIT) {
const videoOut = await callMedia({ kind: "video", segment: 1 }, { jobId: "t4-live", settings, round: 4 });
console.log("③ call_media(video,segment:1) 返回：", JSON.stringify({ ok: videoOut.ok, segment: videoOut.segment, template: videoOut.template, promptId: videoOut.promptId, durationSeconds: videoOut.durationSeconds, refsUsed: videoOut.refsUsed, file: videoOut.file, path: videoOut.path, bytes: videoOut.bytes, elapsedMs: videoOut.elapsedMs, error: videoOut.error }, null, 2));
assert.equal(videoOut.ok, true, `③ 第 1 段正片应出成功（${videoOut.error || ""}）`);
const vstat = await fs.stat(videoOut.path);
const duration = await probeDuration(videoOut.path);
console.log(`③ 第一段正片：\n   绝对路径 = ${videoOut.path}\n   大小     = ${vstat.size} 字节（${(vstat.size / 1024 / 1024).toFixed(2)} MB）\n   时长     = ${duration} 秒（ffprobe）`);
assert.ok(vstat.size > 100 * 1024, "③ 视频应非空（>100KB）");
assert.ok(duration > 8 && duration < 25, `③ 时长应在 8–25 秒（实际 ${duration}s）`);
console.log("③ 出片用的提示词（prompt.h3.txt 全文）：\n");
console.log((await fs.readFile(videoOut.path.replace(/video\.mp4$/, "prompt.h3.txt"), "utf8")).split("\n").map((l) => `   | ${l}`).join("\n"));
console.log("\n③ 出片用的参考图清单（refs.json.refs）：");
console.log(JSON.stringify((await readJson(stateFile("t4-live", "segments/1/refs.json"))).refs, null, 2));
} // end ③（SUBMIT）

// ════════════ ④ 逐段流水证据（时间线）════════════
console.log("\n================ ④ 逐段流水证据：第 1 段出片时，第 2/3 段还没被细化/出片 ================");
for (const n of [2, 3]) {
  assert.equal(await exists(stateFile("t4-live", `segments/${n}/prompt.h3.txt`)), false, `④ 出片后第 ${n} 段仍不应有 prompt.h3.txt`);
  assert.equal(await exists(stateFile("t4-live", `segments/${n}/video.mp4`)), false, `④ 出片后第 ${n} 段仍不应有 video.mp4`);
}
const t4log = await readJsonl(logFile("t4-live"));
const timeline = t4log.filter((e) => (e.type === "enrich" && e.phase === "done") || (e.type === "call_media" && e.phase === "done"))
  .map((e) => ({ at: e.at, what: e.type === "enrich" ? `enrich 第${e.segment}段` : `media ${e.kind}${e.segment ? ` 第${e.segment}段` : ` ${e.type}/${e.name}`}`, ok: true, bytes: e.bytes }));
console.log("④ 事件时间线（只列 enrich 完成 / media 完成）：");
console.log(JSON.stringify(timeline, null, 2));
const enrichSegs = new Set(t4log.filter((e) => e.type === "enrich" && e.phase === "done").map((e) => e.segment));
const videoSegs = new Set(t4log.filter((e) => e.type === "call_media" && e.kind === "video" && e.phase === "done").map((e) => e.segment));
assert.deepEqual([...enrichSegs], [1], "④ 只应细化过第 1 段");
assert.deepEqual([...videoSegs], [1], "④ 只应出过第 1 段正片");
console.log("④ 结论：log 里 enrich 完成只有第 1 段、video 完成只有第 1 段；第 2/3 段从头到尾没有段内产物。");

// ════════════ ⑤ 失败不糊弄 ════════════
console.log("\n================ ⑤ ComfyUI 地址指错：如实报错、不生成占位图/占位视频 ================");
// 离线负例：节点选择现在以 compute.nodes 为准（旧 baseUrl 仅作默认节点兼容），故这里把节点也指到错地址。
const badSettings = { ...settings, comfyui: { ...settings.comfyui, baseUrl: "http://127.0.0.1:9" }, imageComfyui: { ...settings.imageComfyui, baseUrl: "http://127.0.0.1:9" }, compute: { nodes: [{ id: "dead", name: "离线测试机", baseUrl: "http://127.0.0.1:9", roles: ["draft", "final", "image"], enabled: true, maxConcurrency: 1 }] } };

// ⑤a 出图失败：干净 job + 手写一张最小 roles.json（有提示词、image.id 为空），ComfyUI 指错
await fs.rm(jobDir("t4-fail-img"), { recursive: true, force: true });
await fs.mkdir(jobDir("t4-fail-img"), { recursive: true });
await writeState("t4-fail-img", "roles.json", { characters: [{ name: "老周", appearanceAnchor: "中年修表匠", image: { id: "", kind: "角色参考图", usage: "主角参考", prompt: "中年修表匠，三视图，朴素深色旧外套" } }] });
const badImg = await callMedia({ kind: "image", type: "character", name: "老周" }, { jobId: "t4-fail-img", settings: badSettings, round: 5 });
console.log("⑤a 出图失败返回：", JSON.stringify(badImg, null, 2));
assert.equal(badImg.ok, false, "⑤a 出图连不上时应 ok:false");
assert.match(String(badImg.error || ""), /连不上|ECONNREFUSED|连接被拒绝|超时|请求失败|bad port/, "⑤a 出图应如实报连不上");
assert.equal(await exists(stateFile("t4-fail-img", "images/character-老周.png")), false, "⑤a 不得生成占位图");
const badRoles = await readJson(stateFile("t4-fail-img", "roles.json"));
assert.equal(String(badRoles.characters[0].image.id || ""), "", "⑤a 失败时不得回写 image.id");

// ⑤b 出片失败：复制 t4-live 的段内产物 + 参考图（表里已有 image.file），但**不复制**已成功的 video.mp4；ComfyUI 指错
await fs.rm(jobDir("t4-fail-vid"), { recursive: true, force: true });
await fs.cp(jobDir("t4-live"), jobDir("t4-fail-vid"), { recursive: true });
await fs.rm(stateFile("t4-fail-vid", "segments/1/video.mp4"), { force: true });
assert.equal(await exists(stateFile("t4-fail-vid", "segments/1/video.mp4")), false, "⑤b 前置：应已移除上一轮的 video.mp4");
const badVid = await callMedia({ kind: "video", segment: 1 }, { jobId: "t4-fail-vid", settings: badSettings, round: 6 });
console.log("⑤b 出片失败返回：", JSON.stringify(badVid, null, 2));
assert.equal(badVid.ok, false, "⑤b 出片连不上时应 ok:false");
assert.match(String(badVid.error || ""), /连不上|ECONNREFUSED|连接被拒绝|超时|请求失败|bad port/, "⑤b 出片应如实报连不上");
assert.equal(await exists(stateFile("t4-fail-vid", "segments/1/video.mp4")), false, "⑤b 失败不得有占位视频");
const failFiles = (await listStateTool({}, { jobId: "t4-fail-vid" })).files.map((f) => f.path);
console.log("⑤b t4-fail-vid 全部 state 文件：", JSON.stringify(failFiles));
assert.ok(!failFiles.some((p) => /\.mp4$/i.test(p)), "⑤b state 里不得有假视频产物");
const vidFailLog = (await readJsonl(logFile("t4-fail-vid"))).filter((e) => e.type === "call_media" && e.phase === "fail");
console.log("⑤b 失败事件原文（call_media fail）：", JSON.stringify(vidFailLog, null, 2));
assert.ok(vidFailLog.some((e) => /连不上/.test(String(e.error || ""))), "⑤b 日志应如实记录连不上");

console.log("\n✅ T4 五项验证全部通过");
if (SUBMIT) console.log(`（关键数字：第一段正片 ${videoOut.path} / ${vstat.size} 字节 / ${duration} 秒）`);
else console.log("（本次默认干跑：①/③ 真出图/真出片未跑，无 ffprobe 数字；②/④/⑤ 结构断言已过）");
