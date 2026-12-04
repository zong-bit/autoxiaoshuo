// 三类"程序兜底"修复的合成用例（用户 2026-11-18 实障 job-a67671）：
//   A 台词只写一次：summary / retention_analysis / overall_soundscape 里的逐字复述在落盘前被删掉，`<d>` 一字不动；
//   B 走位嵌墙：落在墙里的 key 沿最近面法线推出墙外（身体表面留 0.2m + 0.05m），只改 pos；房间太窄 → 原样报错；
//   C 参考图 0 张：提示词里的 <Picture N> 与 <Subject N> 的图片绑定降级成纯文字（不编图），并记 picture-refs-stripped。
//
// 全程只跑**纯函数 + 临时夹具任务**（test/_fixture.mjs 把 V2_DATA_DIR 指到临时区），真实 data/ 一个字节不碰。
// 用法：node test/verify_repairs.mjs
import fs from "node:fs";
import path from "node:path";
import { assertIsolated, makeFixtureJob, cleanup } from "./_fixture.mjs";
import { jobDir } from "../lib/paths.js";
import { stripEchoedDialogue } from "../lib/enrich.js";
import { clampBlockingToBoxes, hardBlockingIssues } from "../lib/previsShots.js";
import { checkPromptRefs, stripPictureRefs, checkSubjectBindings } from "../lib/promptRefsCheck.js";

assertIsolated();
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

// ═══════════════ A. 台词重复：只删三个区块里的逐字复述，<d> 一字不动 ═══════════════
{
  const line = "这眼睛不是原装的吧。";
  const sections = {
    subject_definitions: "<Subject 1>是停尸场拆解间，参考 <Picture 1>",
    summary: "两人隔着台面对视。高个子女人先开口：「这眼睛不是原装的吧。」壮硕男人没有回答。",
    retention_analysis: `<Picture 1>：fully_preserved —— 保持原样。\n台词「${line}」保持不变。`,
    detailed_description: `[Shot 1] 画面里 <Subject 3> 抬眼。\n<d>[Chinese]${line}</d>\n说完后闭嘴。`,
    overall_soundscape: `她压低声音说出「${line}」，音量低。`,
    non_diegetic_music: "无背景音乐",
  };
  const r = stripEchoedDialogue(sections, [line], { keepIn: sections.detailed_description });
  check("A 三处复述全被删掉", ![r.sections.summary, r.sections.retention_analysis, r.sections.overall_soundscape]
    .some((t) => String(t).includes(line)), JSON.stringify(r.removed));
  check("A 记账 3 条（每条 1 次）", r.removed.length === 3 && r.removed.every((x) => x.count === 1), JSON.stringify(r.removed));
  check("A <d> 一字不动", r.sections.detailed_description === sections.detailed_description);
  check("A 其余正文保留（主体名/动作/声景）",
    r.sections.summary.includes("壮硕男人没有回答") && r.sections.summary.includes("两人隔着台面对视")
    && r.sections.retention_analysis.includes("fully_preserved") && r.sections.overall_soundscape.includes("音量低"));
  check("A 未涉及的小节原样", r.sections.subject_definitions === sections.subject_definitions
    && r.sections.non_diegetic_music === sections.non_diegetic_music);
  check("A 删完不留空引号", !/[「」]/.test(r.sections.summary), r.sections.summary);

  // 同一句在 summary 里复述两次 → 两条都删、count=2
  const twice = { ...sections, summary: `她说「${line}」；他又问「${line}」。` };
  const r2 = stripEchoedDialogue(twice, [line], { keepIn: sections.detailed_description });
  check("A 同一区块复述两次 → count=2", r2.removed[0]?.count === 2 && !r2.sections.summary.includes(line), JSON.stringify(r2.removed));

  // <d> 里本来就没有这句 → 不删（否则会变成"台词丢了"，那是另一种错）
  const noD = { ...sections, detailed_description: "[Shot 1] 画面里没有人说话。" };
  const r3 = stripEchoedDialogue(noD, [line], { keepIn: noD.detailed_description });
  check("A <d> 没有这句时不动任何区块", r3.removed.length === 0 && r3.sections.summary.includes(line));
}

// ═══════════════ B. 走位嵌墙：推到墙外（只改 pos），房间太窄则原样 ═══════════════
const space = {
  boxes: [
    { name: "地面", center: [0, 0, -0.05], size: [10, 10, 0.1], rotZ: 0 },
    { name: "后墙", center: [0, 5, 1.5], size: [10, 0.2, 3], rotZ: 0 },
  ],
};
{
  const actors = [{
    occupant: "壮硕男人",
    keys: [
      { t: 0, pos: [0, 4.9, 0], heading: 90, action: "Idle_Loop" },
      { t: 3.5, pos: [1.2, 3.0, 0], heading: 90, action: "Walk_Loop" },
    ],
  }];
  const before = hardBlockingIssues(actors, space.boxes);
  check("B 修复前：报嵌墙", before.some((s) => s.includes("嵌进墙里")), JSON.stringify(before));
  const r = clampBlockingToBoxes(actors, space.boxes);
  check("B 只修嵌墙那一个 key", r.clamped.length === 1 && r.clamped[0].t === 0, JSON.stringify(r.clamped));
  check("B 推到后墙外（y=4.40，身体表面留 0.20+0.05m）",
    Math.abs(r.actors[0].keys[0].pos[1] - 4.4) < 1e-9, JSON.stringify(r.actors[0].keys[0].pos));
  check("B 只改 pos：动作/朝向/时间原样",
    r.actors[0].keys[0].heading === 90 && r.actors[0].keys[0].action === "Idle_Loop" && r.actors[0].keys[0].t === 0
    && r.actors[0].keys[1].pos.every((v, i) => v === actors[0].keys[1].pos[i]));
  check("B 记账字段齐全（actor/t/from/to/box）",
    r.clamped[0].actor === "壮硕男人" && r.clamped[0].box === "后墙" && Array.isArray(r.clamped[0].from) && Array.isArray(r.clamped[0].to));
  const after = hardBlockingIssues(r.actors, space.boxes);
  check("B 修复后：不再报嵌墙", !after.some((s) => s.includes("嵌进墙里")), JSON.stringify(after));
  check("B 不改入参（原对象仍是旧坐标）", actors[0].keys[0].pos[1] === 4.9);
}
{
  // 房间只有一层厚墙那么窄：四条面法线都被房间边界夹回墙里 → 推不出去，保持原样、如实报
  const narrow = {
    boxes: [
      { name: "地面", center: [0, 0, -0.05], size: [10, 10, 0.1], rotZ: 0 },
      { name: "整墙", center: [0, 0, 1.5], size: [10, 10, 3], rotZ: 0 },
    ],
  };
  const actors = [{ occupant: "甲", keys: [{ t: 0, pos: [0, 0, 0], heading: 0, action: "Idle_Loop" }] }];
  const r = clampBlockingToBoxes(actors, narrow.boxes);
  check("B 推不出去时不伪造（0 条记账、坐标原样）",
    r.clamped.length === 0 && r.actors[0].keys[0].pos.every((v, i) => v === actors[0].keys[0].pos[i]));
  check("B 推不出去 → hardBlockingIssues 照旧报", hardBlockingIssues(r.actors, narrow.boxes).some((s) => s.includes("嵌进墙里")));
}

// ═══════════════ C. 参考图 0 张：降级成纯文字（不编图）═══════════════
const prompt = [
  "subject_definitions：<Subject 1>是停尸场拆解间，参考 <Picture 1>",
  "<Subject 2>是壮硕男人（Zhuang Shuo Nan Ren），参考 <Picture 2>，声线描述：男声，中年，粗哑",
  "<Subject 3>是本段 3D 运镜预演，参考 <Video 1>，场景以 <Picture 1> 为准",
  "summary：两人隔着台面对视。",
  "retention_analysis：<Picture 1>：fully_preserved —— 空间布局保持原样。",
  "detailed_description：[Shot 1] 画面里 <Subject 2> 站着。",
  "overall_soundscape：灯管电流声持续。",
  "non_diegetic_music：无背景音乐",
].join("\n");
const jobId = makeFixtureJob("_verify_repairs");
{
  const r = await checkPromptRefs(jobId, 1, prompt, { logType: "previs" });
  check("C refs.json 不存在 → 降级后可通过（能落盘）", r.ok === true, JSON.stringify(r.issues));
  check("C 图号全部去掉", !/<Picture\s*\d+>/.test(r.text), r.text.split("\n")[0]);
  check("C 主体名/声线保留", r.text.includes("<Subject 2>是壮硕男人") && r.text.includes("声线描述：男声，中年，粗哑"));
  check("C <Video 1> 不动", r.text.includes("参考 <Video 1>"));
  check("C retention 的图号行改成「参考图：」", r.text.includes("参考图：fully_preserved"));
  check("C 可用张数如实 0、refs 为空", r.count === 0 && Array.isArray(r.refs) && r.refs.length === 0);
  check("C 不编图（没有生成 refs.json、也没有新增图片）",
    !fs.existsSync(path.join(jobDir(jobId), "segments/1/refs.json"))
    && !fs.existsSync(path.join(jobDir(jobId), "uploads")));
  const log = fs.readFileSync(path.join(jobDir(jobId), "log.ndjson"), "utf8");
  check("C 日志记了 picture-refs-stripped", log.includes('"phase":"picture-refs-stripped"'), "");
  check("C 日志写明因为实际 0 张图", log.includes("实际可用参考图 0 张"));

  // 本来就没有图号的提示词：不记"降级"日志
  const plain = prompt.replace(/，参考 <Picture \d+>/g, "").replace(/<Picture \d+>：/g, "参考图：").replace(/场景以 <Picture \d+> 为准/, "");
  const r2 = await checkPromptRefs(jobId, 3, plain);
  check("C 没有图号的提示词：直接通过、不算降级", r2.ok === true && r2.stripped === false, JSON.stringify(r2.issues));
}
{
  // refs.json 真有图（文件也在盘上）→ 原样通过，不动正文
  const seg = path.join(jobDir(jobId), "segments/2");
  fs.mkdirSync(path.join(jobDir(jobId), "uploads"), { recursive: true });
  fs.writeFileSync(path.join(jobDir(jobId), "uploads/scene.png"), "png");
  fs.mkdirSync(seg, { recursive: true });
  fs.writeFileSync(path.join(seg, "refs.json"), JSON.stringify({
    refs: [{ name: "停尸场拆解间", type: "scene", file: "uploads/scene.png" }],
  }));
  const one = "subject_definitions：<Subject 1>是停尸场拆解间，参考 <Picture 1>\n<Subject 2>是壮硕男人，参考 <Picture 1>，声线描述：男声\nsummary：两人对视。\ndetailed_description：[Shot 1] 画面里 <Subject 2> 站着。";
  const r = await checkPromptRefs(jobId, 2, one);
  check("C refs.json 有 1 张真图 → 通过且正文不变", r.ok === true && r.text === one && r.count === 1, JSON.stringify(r.issues));
}

// 纯函数：stripPictureRefs 不碰 <d> 台词、不碰主体名
{
  const s = stripPictureRefs("<Subject 1>是停尸场拆解间，参考 <Picture 1>\n<d>[Chinese]这台谁的？</d>");
  check("C 降级不动台词 <d>", s.text.includes("<d>[Chinese]这台谁的？</d>"));
  check("C 降级保留主体名", s.text.includes("<Subject 1>是停尸场拆解间"));
  check("C 0 张时不再要求主体绑图（否则永远过不了）", checkSubjectBindings("<Subject 1>是某人", 0).ok === true);
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 三类兜底修复：${pass}/${results.length} 通过 ===`);
cleanup();
process.exit(results.some((r) => !r.ok) ? 1 : 0);
