// 台词重复的**确定性去重**单测（lib/enrich.js 的 stripEchoedDialogue + checkDialogueCoverage）。
// 背景（用户 2026-11-18 实障 job-a67671 第 8 段）：同一句台词在 summary 里被逐字复述一遍、
//   又在它所属那一镜的 `<d>` 里写了一遍 → 结构自检报「出现了 2 次」，连续 6 次卡死。
// 覆盖：
//   ① `<d>` 内一次 + summary 里一次 → 落盘前只删 summary 那份，`<d>` 一字不动，自检通过；
//   ② 同一句在两个镜头的 `<d>` 里各一次 → 不删、仍判重复（如实失败，不替它判断台词归属）。
//
// 全程只跑纯函数 + 临时夹具任务（test/_fixture.mjs 把 V2_DATA_DIR 指到临时区），真实 data/ 一个字节不碰。
// 用法：node test/verify_enrich_dedupe.mjs
import fs from "node:fs";
import path from "node:path";
import { assertIsolated, makeFixtureJob, cleanup } from "./_fixture.mjs";
import { jobDir } from "../lib/paths.js";
import { stripEchoedDialogue, checkDialogueCoverage, composePrompt } from "../lib/enrich.js";

assertIsolated();
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

const LINE = "这眼睛不是原装的吧。";
const jobId = makeFixtureJob("_verify_enrich_dedupe");
fs.mkdirSync(jobDir(jobId), { recursive: true });
fs.writeFileSync(path.join(jobDir(jobId), "dialogue.json"), JSON.stringify({
  segments: [{ index: 1, lines: [{ speaker: "高个子女人", text: LINE }] }],
}));

// ═══════════════ ① 非 <d> 区域（summary / overall_soundscape）的逐字复述被删，<d> 一字不动 ═══════════════
{
  const sections = {
    subject_definitions: "<Subject 1>是停尸场拆解间，参考 <Picture 1>",
    summary: `两人隔着台面对视。高个子女人先开口：「${LINE}」壮硕男人没有回答。`,
    retention_analysis: "<Picture 1>：fully_preserved —— 保持原样。",
    detailed_description: `[Shot 1] 画面里 <Subject 3> 抬眼。\n<d>[Chinese]${LINE}</d>\n说完后闭嘴。`,
    overall_soundscape: `灯管电流声持续；她压低声音说出「${LINE}」，音量很低。`,
    non_diegetic_music: "无背景音乐",
  };
  const r = stripEchoedDialogue(sections, [LINE], { keepIn: sections.detailed_description });
  check("① summary 里的逐字复述被删掉", !r.sections.summary.includes(LINE), r.sections.summary);
  check("① overall_soundscape 里的逐字复述被删掉", !r.sections.overall_soundscape.includes(LINE), r.sections.overall_soundscape);
  check("① `<d>` 一字不动", r.sections.detailed_description === sections.detailed_description);
  check("① 只删「整句」：其余文字保留",
    r.sections.summary.includes("两人隔着台面对视") && r.sections.summary.includes("壮硕男人没有回答")
    && r.sections.overall_soundscape.includes("灯管电流声持续") && r.sections.overall_soundscape.includes("音量很低"),
    r.sections.summary);
  check("① 没被复述的小节一字不动",
    r.sections.subject_definitions === sections.subject_definitions
    && r.sections.retention_analysis === sections.retention_analysis
    && r.sections.non_diegetic_music === sections.non_diegetic_music);
  check("① 记账（哪句前 24 字 + 删了几处）",
    r.removed.length === 2 && r.removed.every((x) => x.text === LINE.slice(0, 24) && x.count === 1),
    JSON.stringify(r.removed));

  const prompt = composePrompt({ sections: r.sections }).text;
  check("① 去重后整份提示词里只剩 `<d>` 内那一次", prompt.split(LINE).length - 1 === 1, String(prompt.split(LINE).length - 1));
  const cov = await checkDialogueCoverage(jobId, 1, prompt);
  check("① 去重后结构自检通过", cov.ok === true, JSON.stringify(cov.issues));
}

// ═══════════════ ② 两个镜头的 <d> 各一次：不删、仍判重复 ═══════════════
{
  const sections = {
    subject_definitions: "<Subject 1>是停尸场拆解间，参考 <Picture 1>",
    summary: "两人隔着台面对视。",
    retention_analysis: "<Picture 1>：fully_preserved —— 保持原样。",
    detailed_description: `[Shot 1] 她抬眼。\n<d>[Chinese]${LINE}</d>\n`
      + `[Shot 2] 她别过脸。\n<d>[Chinese]${LINE}</d>`,
    overall_soundscape: "灯管电流声持续。",
    non_diegetic_music: "无背景音乐",
  };
  const r = stripEchoedDialogue(sections, [LINE], { keepIn: sections.detailed_description });
  check("② 两镜 `<d>` 各一次 → 一处都不删", r.removed.length === 0, JSON.stringify(r.removed));
  check("② `<d>` 原样（不替它判断台词归属）", r.sections.detailed_description === sections.detailed_description);

  const prompt = composePrompt({ sections: r.sections }).text;
  const cov = await checkDialogueCoverage(jobId, 1, prompt);
  check("② 仍判重复、自检失败（如实报）",
    cov.ok === false && cov.issues.some((s) => s.includes("出现了 2 次")), JSON.stringify(cov.issues));
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 台词逐字去重：${pass}/${results.length} 通过 ===`);
cleanup();
process.exit(results.some((r) => !r.ok) ? 1 : 0);
