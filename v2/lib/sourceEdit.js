// 改剧本源头（**唯一通道**，用户 2026-10-25 定）：
//   「直接硬拦没意义……最简单的就是直接改剧本，从源头就掐断这个问题，而且下游所有的要跟着改变才行，
//     当然只是受到影响的下游产物。」
//
// 为什么必须从源头改（实测 job-071402）：
//   用户拍板"水珠不许写成拉长"，可 story.txt 第 16 句原文就是「照见那滴水在半空里拉长」。
//   于是 enrich / qc / 分镜师每一轮都"照材料写"，写完被锁定拦下 → 再改 → 又被拦……
//   不是执行端不听话，是**材料里就那么写**。硬拦只能制造停滞，唯一解是把原文这一句改掉。
//
// 分工（延续铁律）：
//   · "改成什么"由 agent/总控给（这里不生成任何文字）；
//   · 程序只做结构：定位编号句子 → 校验（句数不变/不写回禁词/必须保持的词不许丢）→ 原样替换 → 标记受影响的下游。
//
// 下游失效（只标受影响的段）：
//   写 `segments/<n>/source-stale.json`（n＝句区间覆盖被改句子的段）。依赖链各处已把它当上游：
//   acting.md 比它旧 → 重做表演；镜头计划比它旧 → 整场重排；预演/提示词/草稿/正片比它旧 → 依次重出（见 cycle.js）。
import fs from "node:fs/promises";
import path from "node:path";
import { BACKUPS_DIR, stateFile, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, readTextState, writeState } from "./state.js";
import { splitSentenceSpans } from "./sentences.js";
import { listLocks, lockCoversSegment } from "./directorLocks.js";
import { logEvent, nowIso } from "./log.js";

function backupStory(jobId, text) {
  const stamp = nowIso().replace(/[:.]/g, "-");
  const rel = path.join("story-edits", stamp, jobId, "story.txt");
  const abs = path.join(BACKUPS_DIR, rel);
  return fs.mkdir(path.dirname(abs), { recursive: true })
    .then(() => fs.writeFile(abs, text, "utf8"))
    .then(() => `backups/${rel.replace(/\\/g, "/")}`)
    .catch(() => "");
}

// 读编号句子（给总控定位"要改第几句"用；编号口径＝分段用的 startUnit/endUnit）。
export async function readStoryUnits(jobId, args = {}) {
  const story = await readTextState(jobId, "story.txt").catch((error) => ({ ok: false, error: String(error?.message || error) }));
  if (!story.ok) return { ok: false, tool: "read_story_units", error: `读不到 story.txt：${story.error || "未知原因"}` };
  const spans = splitSentenceSpans(story.text);
  const from = Math.max(1, Number(args?.from) || 1);
  const to = Math.min(spans.length, Number(args?.to) || spans.length);
  const contains = String(args?.contains || "").trim();
  const units = spans
    .map((s, i) => ({ n: i + 1, text: s.text }))
    .filter((u) => u.n >= from && u.n <= to && (!contains || u.text.includes(contains)));
  return {
    ok: true, tool: "read_story_units", total: spans.length, count: units.length, units,
    note: "编号＝分段用的 startUnit/endUnit 口径；改句子请用 rewrite_story（unit 就是这里的 n）",
  };
}

// 改剧本：fixes=[{unit, after}]，全部成功才落盘（整批原子）。
export async function rewriteStoryUnits(jobId, args = {}, ctx = {}) {
  const fixes = Array.isArray(args?.fixes) ? args.fixes : [];
  const reason = String(args?.reason || "").trim();
  if (!fixes.length) {
    return { ok: false, tool: "rewrite_story", error: "需要 fixes：[{unit, after}]（unit＝编号句子；先用 read_story_units 看清编号与原文）" };
  }
  if (!reason) return { ok: false, tool: "rewrite_story", error: "必须写 reason（为什么要改这句，用来追溯）" };

  const story = await readTextState(jobId, "story.txt");
  if (!story.ok) return { ok: false, tool: "rewrite_story", error: `读不到 story.txt：${story.error}` };
  const raw = story.text;
  const spans = splitSentenceSpans(raw);

  const segRes = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const segments = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const locks = await listLocks(jobId).catch(() => []);

  const edits = [];
  const affected = new Set();
  for (const fix of fixes) {
    const unit = Number(fix?.unit);
    const after = String(fix?.after || "").trim();
    if (!Number.isInteger(unit) || unit < 1 || unit > spans.length) {
      return { ok: false, tool: "rewrite_story", error: `unit 必须是 1–${spans.length} 的整数（实际 ${fix?.unit}）` };
    }
    if (!after) return { ok: false, tool: "rewrite_story", error: `第 ${unit} 句的 after 不能为空` };
    if (after.includes("\n")) return { ok: false, tool: "rewrite_story", error: `第 ${unit} 句的 after 不能换行（一句话就是一句，句数一变分段就漂）` };
    // 句数必须不变：after 内部不许再出现句末标点把一句切成两句（除非本来就是这样）。
    const afterSpans = splitSentenceSpans(after);
    if (afterSpans.length !== 1) {
      return { ok: false, tool: "rewrite_story", error: `第 ${unit} 句的 after 被切成 ${afterSpans.length} 句——必须仍是**一句**（句数变了，分段的句区间就全错位）` };
    }
    const before = spans[unit - 1].text;
    if (after === before) return { ok: false, tool: "rewrite_story", error: `第 ${unit} 句的 after 与原句一字不差（没有改动）` };

    // 这句属于哪些段（句区间覆盖）→ 只有这些段的下游要重做。
    const segsOfUnit = segments
      .filter((s) => Number(s?.startUnit) <= unit && unit <= Number(s?.endUnit))
      .map((s) => parseSegIndex(s.index))
      .filter((n) => isSegIndex(n));
    segsOfUnit.forEach((n) => affected.add(n));

    // 锁定校验：① 不许把禁词写进原文；② 原句里"必须保持"的词不许丢。
    const active = locks.filter((l) => !segsOfUnit.length || segsOfUnit.some((n) => lockCoversSegment(l, n)));
    const forbid = [...new Set(active.flatMap((l) => l.forbid))];
    const hit = forbid.filter((t) => t && after.includes(t));
    if (hit.length) {
      return {
        ok: false, tool: "rewrite_story",
        error: `第 ${unit} 句的 after 里仍有导演锁定禁词「${hit.join("、")}」——改剧本就是为了让源头不再有它，不能换个句子又写进来`,
      };
    }
    const lost = [...new Set(active.flatMap((l) => l.require))].filter((t) => t && before.includes(t) && !after.includes(t));
    if (lost.length) {
      return {
        ok: false, tool: "rewrite_story",
        error: `第 ${unit} 句原句里有"必须保持"的「${lost.join("、")}」，after 里改没了——必须保留`,
      };
    }
    edits.push({ unit, before, after, span: spans[unit - 1] });
  }

  // 从后往前替换（偏移量不受前面的改动影响）。
  let out = raw;
  for (const e of [...edits].sort((a, b) => b.span.start - a.span.start)) {
    out = out.slice(0, e.span.start) + e.after + out.slice(e.span.end);
  }
  // 结构护栏：句数必须与改前完全一致（分段/句区间才不需要重切）。
  if (splitSentenceSpans(out).length !== spans.length) {
    return { ok: false, tool: "rewrite_story", error: `改完后句子总数从 ${spans.length} 变成 ${splitSentenceSpans(out).length}——句数一变就会牵动全片分段，本次不落盘` };
  }

  const backup = await backupStory(jobId, raw);
  await fs.writeFile(stateFile(jobId, "story.txt"), out, "utf8");
  // 只给受影响的段落下游失效标记（别的段不动）。
  const at = nowIso();
  for (const n of affected) {
    await writeState(jobId, `segments/${n}/source-stale.json`, {
      at, atMs: Date.now(), units: edits.map((e) => e.unit), reason, edited: edits.map((e) => ({ unit: e.unit })),
      note: "剧本源头已改：本段表演/镜头/提示词/草稿/正片都算旧，需按新原文依次重做",
    });
  }
  await logEvent(jobId, {
    type: "source-rewrite", ok: true, by: String(ctx?.by || "conductor"), reason, backup,
    edits: edits.map((e) => ({ unit: e.unit, before: e.before, after: e.after })),
    affectedSegments: [...affected].sort((a, b) => a - b), totalUnits: spans.length,
  });
  const segs = [...affected].sort((a, b) => a - b);
  return {
    ok: true, tool: "rewrite_story",
    units: edits.map((e) => e.unit), affectedSegments: segs, backup,
    summary: `已改剧本源头 ${edits.length} 句（第 ${edits.map((e) => e.unit).join("、")} 句）`
      + (segs.length ? `；受影响的下游段：第 ${segs.join("、")} 段（表演/镜头/提示词/草稿/正片都要按新原文重做）` : "；没有被任何段覆盖，下游无需重做")
      + (backup ? `；改前原文已备份到 ${backup}` : ""),
    note: "程序只做定点替换与下游标记，不生成文字；要改的内容由你给。",
  };
}
