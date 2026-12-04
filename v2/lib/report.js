// 运行报告（**只记录，不拦截、不自动改任何规则**）——用户 2026-10-22 定。
//
// 为什么要有：现阶段程序还在测试，需要一份"像产品使用报告一样"的东西——哪些坑踩过、踩了几次、
//   是偶发还是复现、导演（用户）纠正过什么、成本花在哪。它**只做统计与记录**：
//   · "偶发/复现"只是**标注**，不拦流程、不自动改提示词、不自动改契约；
//   · 建议一律是 proposed，最终由用户（+更强的模型）逐条裁决。
//
// 数据源（全部是已有文件，不新增埋点）：log.ndjson / gates.json / directives.json / issues.ndjson（有才读）。
// 口径：程序只做**结构归并**（按事件类型+阶段+错误文本归并、计数、跨任务比对），不判内容、不推断因果。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DATA_DIR, jobDir, logFile, parseSegIndex, isSegIndex } from "./paths.js";

const RECENT_JOBS_LIMIT = 30;      // 跨任务统计最多看这么多个任务
const EXAMPLES_PER_GROUP = 3;      // 每组最多留几条证据

async function readJson(file) {
  try { return JSON.parse(await fs.readFile(file, "utf8")); } catch { return null; }
}

async function readLines(file) {
  try {
    const text = await fs.readFile(file, "utf8");
    return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// 错误文本归一（只做结构归一：去时间/数字/路径，压空白）——目的是"同类"能归到一组，不改语义。
function normalize(text) {
  return String(text || "")
    .replace(/[A-Za-z]:\\[^\s，；]+/g, "<path>")
    .replace(/\b\d{4}-\d{2}-\d{2}T[\d:.+Z-]+/g, "<time>")
    .replace(/\b\d+(\.\d+)?\b/g, "<n>")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 120);
}

// 生命周期类事件**不是失败**（停下等人、暂停、恢复、进度……）。不排除的话报告会被"正常停下"灌满，
//   真正的坑反而看不见（实测：第一版把 awaiting-confirm 记成了 8 次"失败"）。
const LIFECYCLE_PHASES = new Set([
  "stopped", "finished", "resume", "directive", "gate-decide", "gate-batch-wait", "gate-deferred",
  "awaiting-confirm", "awaiting-pause", "pause-requested", "pause-cleared", "pending-verdicts",
  "progress", "action", "start", "turn-limit", "directives", "calls-done", "generating", "video-start", "video-done",
]);
const isFail = (e) => {
  const phase = String(e?.phase || e?.event || "");
  if (LIFECYCLE_PHASES.has(phase)) return false;
  if (e?.ok === false) return true;
  return /fail|error|blocked|denied/i.test(phase);
};

function sigOf(e) {
  return [String(e?.type || ""), String(e?.phase || e?.event || ""), String(e?.agent || e?.tool || ""), normalize(e?.error || e?.note || "")].join(" | ");
}

// 跨任务复现索引（**每个进程算一次**）：sig → 出现在哪些任务里。只读其它任务的 log.ndjson。
//   这里只看"失败/拦截事件"，不解语义；用来给"偶发/复现"打**标注**（不拦流程）。
let CROSS_INDEX = null;
async function crossIndex(excludeJobId) {
  if (CROSS_INDEX) return CROSS_INDEX;
  const map = new Map();
  let dirs = [];
  try { dirs = (await fs.readdir(DATA_DIR, { withFileTypes: true })).filter((d) => d.isDirectory() && d.name.startsWith("job-")).map((d) => d.name); } catch { dirs = []; }
  for (const j of dirs.slice(0, RECENT_JOBS_LIMIT)) {
    if (j === excludeJobId) continue;
    const lines = await readLines(path.join(DATA_DIR, j, "log.ndjson"));
    const seen = new Set();
    for (const e of lines) {
      if (!isFail(e)) continue;
      const sig = sigOf(e);
      if (seen.has(sig)) continue;
      seen.add(sig);
      const arr = map.get(sig) || [];
      arr.push(j);
      map.set(sig, arr);
    }
  }
  CROSS_INDEX = map;
  return map;
}

async function crossJobCounts(sig, excludeJobId) {
  const idx = await crossIndex(excludeJobId);
  const names = idx.get(sig) || [];
  return { jobs: names.length, names };
}

function ms(n) { return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`; }

// 收集某任务的原始素材
async function collect(jobId) {
  const events = await readLines(logFile(jobId));
  const gatesRaw = await readJson(path.join(jobDir(jobId), "gates.json"));
  const gates = Array.isArray(gatesRaw?.gates) ? gatesRaw.gates : (Array.isArray(gatesRaw) ? gatesRaw : []);
  const dirsRaw = await readJson(path.join(jobDir(jobId), "directives.json"));
  const directives = Array.isArray(dirsRaw?.items) ? dirsRaw.items : (Array.isArray(dirsRaw) ? dirsRaw : []);
  // issues.ndjson：总控的问题记录（有就一起统计；没有不报错）
  const issues = (await readLines(path.join(jobDir(jobId), "issues.ndjson"))).filter((e) => e && e.what);
  return { events, gates, directives, issues };
}

// 失败/拦截分组（**只做归并，不推断原因**）
async function groupFailures(jobId, events) {
  const map = new Map();
  for (const e of events) {
    if (!isFail(e)) continue;
    const sig = sigOf(e);
    const g = map.get(sig) || { sig, count: 0, first: e.at || "", last: e.at || "", agents: new Set(), examples: [] };
    g.count += 1;
    if (!g.first || String(e.at) < g.first) g.first = String(e.at || "");
    if (!g.last || String(e.at) > g.last) g.last = String(e.at || "");
    if (e.agent) g.agents.add(String(e.agent));
    if (e.tool) g.agents.add(String(e.tool));
    if (g.examples.length < EXAMPLES_PER_GROUP) {
      g.examples.push({
        at: String(e.at || ""), type: String(e.type || ""), phase: String(e.phase || e.event || ""),
        agent: String(e.agent || e.tool || ""), error: String(e.error || e.note || e.message || "").slice(0, 200),
      });
    }
    map.set(sig, g);
  }
  const out = [];
  for (const g of map.values()) {
    const cross = await crossJobCounts(g.sig, jobId);
    // **只是标注**：单次=偶发（仅记录）；≥3 次或跨 ≥2 个任务=复现；这里不触发任何动作。
    const label = cross.jobs >= 1 ? "跨任务复现" : (g.count >= 3 ? "本任务内复现" : "单次（偶发，仅记录）");
    out.push({
      sig: g.sig, count: g.count, first: g.first, last: g.last,
      agents: [...g.agents], examples: g.examples,
      recurrence: { label, crossJobs: cross.jobs, crossJobIds: cross.names.slice(0, 5) },
      note: "标注仅供人工判断，不拦截、不自动改规则",
    });
  }
  return out.sort((a, b) => (b.recurrence.crossJobs - a.recurrence.crossJobs) || (b.count - a.count));
}

// 导演纠正（用户说的话 + 闸门驳回/要求改）
function collectCorrections(gates, directives) {
  const out = [];
  for (const g of gates) {
    if (!g || (g.status !== "revise" && g.status !== "rejected")) continue;
    out.push({
      at: String(g.decidedAt || g.askedAt || ""), kind: "gate", source: `${g.step}${g.scope ? `·${g.scope}` : ""}`,
      text: String(g.note || "").slice(0, 400), status: g.status,
    });
  }
  for (const d of directives) {
    out.push({ at: String(d.at || ""), kind: "directive", source: "对话", text: String(d.text || "").slice(0, 400), status: "instruction" });
  }
  return out.sort((a, b) => String(a.at).localeCompare(String(b.at)));
}

// "纠正之后是否复发"（结构比对：同段/同环节的失败事件是否晚于纠正时间）——只对能对上段的闸门纠正做。
function recurrenceAfter(correction, events) {
  const m = /seg-(\d+)/.exec(String(correction.source || ""));
  if (!m) return null;
  const seg = Number(m[1]);
  const after = events.filter((e) => isFail(e) && String(e.at || "") > correction.at && Number(e.segment) === seg);
  return { checked: true, segment: seg, afterCount: after.length, lastAt: after.length ? String(after[after.length - 1].at || "") : "" };
}

// 成本/返工（按段：出片调用次数、失败次数、累计生成时长）
function collectCost(events) {
  const bySeg = new Map();
  const starts = new Map(); // 段+档位 → 开始时间（同一轮可有多段并发，不能用单个变量）
  const touch = (n) => bySeg.get(n) || bySeg.set(n, { segment: n, mediaCalls: 0, mediaFails: 0, generateMs: 0, tiers: [] }).get(n);
  for (const e of events) {
    const seg = parseSegIndex(e.segment);
    if (!isSegIndex(seg)) continue;
    const key = `${seg}|${String(e.tier || "")}`;
    if (e.type === "call_media" && (e.phase === "generating" || e.phase === "start")) {
      const s = touch(seg); s.mediaCalls += 1;
      if (e.tier && !s.tiers.includes(e.tier)) s.tiers.push(e.tier);
      starts.set(key, Date.parse(e.at || "") || 0);
    } else if (e.type === "call_media" && (e.phase === "done" || e.phase === "fail")) {
      const s = touch(seg);
      if (e.phase === "fail") s.mediaFails += 1;
      const t = Date.parse(e.at || "") || 0;
      const st = starts.get(key) || 0;
      if (st && t > st) s.generateMs += t - st;
      starts.delete(key);
    }
  }
  return [...bySeg.values()].sort((a, b) => a.segment - b.segment);
}

function topBy(list, n) { return list.slice(0, n); }

// 主入口：算 + 落盘，返回 { ok, mdPath, jsonPath, report }
export async function buildReport(jobId) {
  if (!(await fs.stat(jobDir(jobId)).catch(() => null))?.isDirectory()) {
    return { ok: false, error: `没有这个任务：${jobId}` };
  }
  const { events, gates, directives, issues } = await collect(jobId);
  const failures = await groupFailures(jobId, events);
  const corrections = collectCorrections(gates, directives).map((c) => ({ ...c, recurrenceAfter: recurrenceAfter(c, events) }));
  const cost = collectCost(events);
  const rounds = events.filter((e) => e.type === "conductor" && e.phase === "action").length;
  const approved = gates.filter((g) => g.status === "approved").length;
  const revised = gates.filter((g) => g.status === "revise").length;
  const rejected = gates.filter((g) => g.status === "rejected").length;
  const span = events.length ? { from: String(events[0].at || ""), to: String(events[events.length - 1].at || "") } : { from: "", to: "" };
  const totalMediaMs = cost.reduce((n, s) => n + s.generateMs, 0);

  const report = {
    jobId, generatedAt: new Date().toISOString(), span,
    summary: {
      events: events.length, rounds,
      gates: { approved, revise: revised, rejected, pending: gates.filter((g) => g.status === "pending").length },
      directives: directives.length,
      failures: failures.reduce((n, g) => n + g.count, 0),
      recurringGroups: failures.filter((g) => g.recurrence.label !== "单次（偶发，仅记录）").length,
      segmentsWithCost: cost.length, mediaCalls: cost.reduce((n, s) => n + s.mediaCalls, 0), mediaMs: totalMediaMs,
      issuesOpen: issues.filter((i) => String(i.status || "open") === "open").length,
    },
    failures, corrections, cost, issues,
    // 建议只出"候选"，**不写动作**——reporter agent / 人或更强的模型来裁决（用户 2026-10-22 定）
    candidates: topBy(failures.filter((g) => g.recurrence.label !== "单次（偶发，仅记录）").map((g, i) => ({
      id: `C${i + 1}`, title: String(g.sig.split(" | ").pop() || "").slice(0, 60),
      evidence: g.examples.map((x) => `${x.at} ${x.agent} ${x.error}`).slice(0, 3),
      recurrence: g.recurrence, suggested_action: null, status: "unreviewed",
    })), 10),
    policy: "本报告只做记录：不拦截任何流程、不自动修改提示词/契约；“偶发/复现”仅为标注，裁决权在人。",
  };

  const dir = path.join(jobDir(jobId), "reports");
  await fs.mkdir(dir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const mdPath = path.join(dir, `report-${stamp}.md`);
  const jsonPath = path.join(dir, `report-${stamp}.json`);
  await fs.writeFile(mdPath, renderMarkdown(report), "utf8");
  await fs.writeFile(jsonPath, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  await fs.writeFile(path.join(dir, "latest.md"), renderMarkdown(report), "utf8");
  await fs.writeFile(path.join(dir, "latest.json"), `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return { ok: true, jobId, mdPath, jsonPath, report };
}

function renderMarkdown(r) {
  const s = r.summary;
  const lines = [];
  lines.push(`# 任务运行报告 · ${r.jobId}`);
  lines.push("");
  lines.push(`生成时间：${r.generatedAt}`);
  lines.push(`时间跨度：${r.span.from || "—"} → ${r.span.to || "—"}`);
  lines.push("");
  lines.push("> 本报告**只做记录**：不拦截任何流程、不自动改提示词/契约；“偶发/复现”只是标注，最终由人裁决。");
  lines.push("");
  lines.push("## 1. 概览");
  lines.push("");
  lines.push("| 指标 | 值 |");
  lines.push("|---|---|");
  lines.push(`| 事件数 | ${s.events} |`);
  lines.push(`| 总控决策轮 | ${s.rounds} |`);
  lines.push(`| 确认卡（通过/要求改/驳回/待定） | ${s.gates.approved} / ${s.gates.revise} / ${s.gates.rejected} / ${s.gates.pending} |`);
  lines.push(`| 人工介入（对话指令） | ${s.directives} |`);
  lines.push(`| 失败/拦截事件 | ${s.failures}（其中复现组 ${s.recurringGroups} 组） |`);
  lines.push(`| 出片调用 / 累计生成时长 | ${s.mediaCalls} 次 / ${ms(s.mediaMs)} |`);
  lines.push(`| 未解决记录（issues.ndjson） | ${s.issuesOpen} |`);
  lines.push("");
  lines.push("## 2. 踩过的坑（按复现度排序）");
  lines.push("");
  if (!r.failures.length) lines.push("（没有任何失败/拦截事件）");
  else {
    lines.push("| # | 环节 | 次数 | 标注 | 首次 | 最近 |");
    lines.push("|---|---|---|---|---|---|");
    r.failures.slice(0, 30).forEach((g, i) => {
      const [type, phase, agent] = String(g.sig).split(" | ");
      const label = g.recurrence.label + (g.recurrence.crossJobIds.length ? `（${g.recurrence.crossJobIds.join("、")}）` : "");
      lines.push(`| ${i + 1} | ${agent || "?"} / ${phase || type} | ${g.count} | ${label} | ${g.first} | ${g.last} |`);
    });
    lines.push("");
    lines.push("证据样本：");
    for (const g of r.failures.slice(0, 10)) {
      const [type, phase, agent] = String(g.sig).split(" | ");
      lines.push("");
      lines.push(`- **${agent || "?"} / ${phase || type}** ×${g.count}`);
      for (const x of g.examples) lines.push(`  - ${x.at}：${String(x.error).replace(/\n/g, " ").slice(0, 160)}`);
    }
  }
  lines.push("");
  lines.push("## 3. 导演纠正（用户说的话 / 驳回）");
  lines.push("");
  if (!r.corrections.length) lines.push("（没有）");
  else {
    for (const c of r.corrections) {
      const after = c.recurrenceAfter
        ? `；纠正后同段失败 ${c.recurrenceAfter.afterCount} 次${c.recurrenceAfter.lastAt ? `（最近 ${c.recurrenceAfter.lastAt}）` : ""}`
        : "；无可对齐的段号（需人工判断是否复发）";
      lines.push(`- ${c.at}｜${c.kind === "gate" ? `闸门·${c.source}` : "对话"}：${String(c.text).replace(/\n/g, " ").slice(0, 240)}${after}`);
    }
  }
  lines.push("");
  lines.push("## 4. 成本与返工（按段）");
  lines.push("");
  if (!r.cost.length) lines.push("（还没有出片调用）");
  else {
    lines.push("| 段 | 出片调用 | 失败 | 累计生成 | 档位 |");
    lines.push("|---|---|---|---|---|");
    for (const c of r.cost) lines.push(`| ${c.segment} | ${c.mediaCalls} | ${c.mediaFails} | ${ms(c.generateMs)} | ${c.tiers.join("、") || "—"} |`);
  }
  lines.push("");
  lines.push("## 5. 候选问题（待裁决，不是建议）");
  lines.push("");
  if (!r.candidates.length) lines.push("（无复现组；偶发问题只在上表记录，不进这里）");
  else {
    for (const c of r.candidates) {
      lines.push(`- **${c.id}** ${c.title}｜${c.recurrence.label}×${c.recurrence.crossJobs ? `跨${c.recurrence.crossJobs}个任务` : "本任务"}｜证据 ${c.evidence.length} 条｜状态 ${c.status}`);
    }
    lines.push("");
    lines.push("（`suggested_action` 一律为空：要改什么由人或更强的模型裁决后人工落表。）");
  }
  lines.push("");
  lines.push("## 6. 未解决问题（issues.ndjson）");
  lines.push("");
  if (!r.issues.length) lines.push("（本任务还没有记录任何问题）");
  else {
    for (const i of r.issues.slice(0, 30)) lines.push(`- [${i.status || "open"}] ${i.at || ""}｜${i.kind || ""}｜${String(i.what || "").slice(0, 160)}`);
  }
  lines.push("");
  lines.push(`> 记录口径：${r.policy}`);
  lines.push("");
  return lines.join("\n");
}

// CLI：node lib/report.js <jobId>
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const jobId = String(process.argv[2] || "").trim();
  if (!jobId) {
    console.error("用法：node lib/report.js <jobId>");
    process.exit(2);
  }
  const out = await buildReport(jobId);
  if (!out.ok) {
    console.error(out.error);
    process.exit(1);
  }
  const s = out.report.summary;
  console.log(`\n✅ 报告已生成：${out.mdPath}`);
  console.log(`   机器可读：${out.jsonPath}`);
  console.log(`   概览：${s.events} 事件 / ${s.rounds} 轮 / 失败 ${s.failures}（复现组 ${s.recurringGroups}）/ 人工介入 ${s.directives} / 出片 ${s.mediaCalls} 次\n`);
  process.exit(0);
}
