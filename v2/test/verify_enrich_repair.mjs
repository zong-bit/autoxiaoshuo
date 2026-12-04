// 定点修复轮单测（lib/enrich.js 的 buildRepairFacts / collectEchoFieldIssues / runWithRepair）。
// 背景（用户 2026-11-18）：自检失败只回一句"不合法"，模型只能猜，同一段连错 6 次。
// 现在：自检不过 → 结构化违规清单（字段名 + 原句 + 次数 + 改法）发回**同一会话** → 最多修 1 轮 → 再自检。
// 覆盖：
//   ① 反馈文本含 字段名 / 原句 / 次数 / `<d>` 一字不动 的要求（且不要求删 `<d>` 里那一处）；
//   ② 修复轮只调 1 次，通过后不再调用；
//   ③ 修复轮仍失败 → ok:false，error 含最后一次违规清单；
//   ④ 空清单 → 空字符串（不乱发）。
//
// 全程只跑纯函数 + 注入的假 produce/evaluate（test/_fixture.mjs 把 V2_DATA_DIR 指到临时区），
// 真实 data/ 一个字节不碰。用法：node test/verify_enrich_repair.mjs
import { assertIsolated, cleanup } from "./_fixture.mjs";
import { buildRepairFacts, collectEchoFieldIssues, runWithRepair } from "../lib/enrich.js";

assertIsolated();
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
function hr(title) {
  console.log(`\n──── ${title} ────`);
}

const LINE = "这眼睛不是原装的吧。";

// ═══════════════ ① 结构化违规清单 → 反馈文本（字段名 + 原句 + 次数 + 改法）═══════════════
hr("① 反馈文本：字段名 / 原句 / 次数 / `<d>` 一字不动");
{
  const sections = {
    subject_definitions: "<Subject 1>是停尸场拆解间，参考 <Picture 1>",
    summary: `两人隔着台面对视。高个子女人开口：「${LINE}」男人没答，她又问「${LINE}」`,
    retention_analysis: `<Picture 1>：fully_preserved；保留原句「${LINE}」。`,
    detailed_description: `[Shot 1] 她抬眼。\n<d>[Chinese]${LINE}</d>`,
    overall_soundscape: "灯管电流声持续。",
    non_diegetic_music: "无背景音乐",
  };
  const structured = collectEchoFieldIssues(sections, [{ text: LINE, count: 4 }]);
  const facts = buildRepairFacts(structured);
  check("① 含字段名 summary / retention_analysis",
    facts.includes("字段 summary") && facts.includes("字段 retention_analysis"), facts.split("\n")[1] || "");
  check("① 含原句", facts.includes(LINE));
  check("① 含次数（summary 2 次 / retention_analysis 1 次）",
    facts.includes("出现了 2 次") && facts.includes("出现了 1 次"), facts);
  check("① 含 `<d>` 内原句一字不动 的要求", facts.includes("<d> 内原句一字不动"), facts);
  check("① 含「只改这些，其余逐字不动」", facts.includes("只改这些，其余逐字不动"));
  check("① 明确只输出修正后的完整 JSON", facts.includes("只输出修正后的完整 JSON"));
  check("① 不要求删 `<d>` 里那一处（那是它该在的位置）", !facts.includes("请删掉 detailed_description（<d> 内）"), facts);
}

// ①-b 同一句在两个镜头的 `<d>` 里各一次 → 必须指出"只在它所属那一镜留一处"（不能静默放过）。
hr("①-b 跨镜 `<d>` 重复：指出只保留所属那一镜的一处");
{
  const structured = collectEchoFieldIssues(
    { detailed_description: `<d>[Chinese]${LINE}</d>\n[Shot 2] 她别过脸。\n<d>[Chinese]${LINE}</d>` },
    [{ text: LINE, count: 2 }],
  );
  const facts = buildRepairFacts(structured);
  check("①-b 指出 `<d>` 内出现了 2 次", facts.includes("<d> 内") && facts.includes("出现了 2 次"), facts);
  check("①-b 要求只保留一处", facts.includes("只保留一处"));
}

// ═══════════════ ② 自检不过 → 修复轮（恰好 1 次），通过后不再调用 ═══════════════
const issueList = [`台词「${LINE}」在提示词里出现了 2 次——每句只能写在它所属那一镜的 \`<d>\` 里一次`];
const structuredIssue = [{
  kind: "dialogue-echo", text: LINE, count: 2,
  occurrences: [{ field: "summary", count: 2 }, { field: "detailed_description（<d> 内）", count: 1 }],
}];
hr("② 自检不过 → 走修复轮 → 通过");
{
  const bad = { tag: "bad" };
  const good = { tag: "good" };
  const calls = [];
  const res = await runWithRepair({
    produce: async (facts) => {
      calls.push(facts);
      return { ok: true, parsed: calls.length === 1 ? bad : good };
    },
    evaluate: async (parsed) => (parsed === bad
      ? { ok: false, issues: issueList, structured: structuredIssue }
      : { ok: true, issues: [], structured: [] }),
  });
  check("② 修复轮只调 1 次（首轮 + 修复 = 2 次调用）", res.repairs === 1 && calls.length === 2, `repairs=${res.repairs} calls=${calls.length}`);
  check("② 首轮不带违规清单（材料在首轮给）", calls[0] === "");
  check("② 修复轮的 facts 是结构化清单（字段名 + 原句）",
    String(calls[1] || "").includes("字段 summary") && String(calls[1] || "").includes(LINE), String(calls[1] || ""));
  check("② 通过后不再调用", res.ok === true && calls.length === 2, `ok=${res.ok} calls=${calls.length}`);
  check("② 返回的是修复后的产物", res.parsed === good);
}

// ═══════════════ ③ 修复轮仍失败 → ok:false，error 带最后一次违规清单 ═══════════════
hr("③ 修复仍失败：如实返回，只修 1 轮");
{
  const bad = { tag: "bad" };
  const calls = [];
  const res = await runWithRepair({
    produce: async (facts) => {
      calls.push(facts);
      return { ok: true, parsed: bad };
    },
    evaluate: async () => ({ ok: false, issues: issueList, structured: structuredIssue }),
  });
  check("③ ok:false 且只修 1 轮", res.ok === false && res.repairs === 1 && calls.length === 2, `repairs=${res.repairs}`);
  check("③ error 含最后一次违规清单", String(res.error || "").includes(issueList[0]), String(res.error));
}

// ═══════════════ ④ 空清单 → 空（不乱发修复轮）═══════════════
hr("④ 空清单 → 空字符串");
{
  check("④ buildRepairFacts([]) === ''", buildRepairFacts([]) === "");
  check("④ buildRepairFacts(null/undefined) === ''", buildRepairFacts(null) === "" && buildRepairFacts(undefined) === "");
  check("④ 没有可用违规项（缺 detail）→ ''", buildRepairFacts([{ kind: "shot-numbering", field: "detailed_description" }]) === "");
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 定点修复轮：${pass}/${results.length} 通过 ===`);
cleanup();
process.exit(results.some((r) => !r.ok) ? 1 : 0);
