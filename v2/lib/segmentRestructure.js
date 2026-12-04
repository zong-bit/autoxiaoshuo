// 段结构变更执行器（**唯一一份**，程序只做结构）——
// 质检（qc:segment）允许提出结构变更 ops：add / merge / split / delete；本文件负责：
//   ① 校验 ops 形状 → ②（有成本时）先回给总控裁决 → ③ 备份 → ④ 整批原子执行 + 自动重排 →
//   ⑤ 如实记账（从什么变成什么、哪些段产物失效需重出、哪些产物进了 _stale）。
//
// 铁律（与用户口径一致）：
//   · **一遍闭环**：ops 就是质检给出的就地修正，执行完即通过；同一个产物**不重复质检**（本文件不触发任何复检）。
//   · **模型做内容决定、程序只做结构**：程序不改六段正文；ops 自带的 sections 由质检给出，程序只按官方格式装配（复用 enrich.composePrompt）。
//   · **不许替事实说谎**：合并/拆分/删除导致 1:1 对不上的产物一律**如实标失效**（_stale 或 _invalid.json），绝不把旧产物错挂到新段上。
//   · **原子性**（整批要么全成要么全不动）＋**幂等**（同批 ops 不重复执行）＋**执行前备份**＋**日志写清从什么变成什么**。
//   · **不越权**：若结构变更会让**已出片**的段需要重出（有 GPU 成本）→ 如实回给总控裁决（needsConductor），不静默重出。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { jobDir, segmentsDir, segmentDir, segmentRel, stateFile, BACKUPS_DIR, SEG, newSegId, parseSegIndex, segLabel, childSegIndex } from "./paths.js";
import { readState, readTextState, writeState, withStateLock } from "./state.js";
import { logEvent, nowIso } from "./log.js";
import { markTransitionsStale } from "./transitions.js";
import { DIALOGUE_RATE, splitSentences } from "./sentences.js";
import { composePrompt } from "./enrich.js";
import { writeSegmentRefs } from "./continuity.js";
import { ensureSegmentIds } from "./segmentIdentity.js";
// 段结构唯一落盘口：写 _bounds.json（结构版本）+ 作废受影响段产物签名。
import { commitSegments, stashOrphanDirs } from "./segmentStructure.js";
import { SEGMENT_MODES } from "./validate.js";

const LEDGER = "restructure.json";
const STALE_DIR = "_stale";
const OPS = ["add", "merge", "split", "delete"];

// 一段是否已有成片（正片档或草稿档）——只判存在性（结构），不判好坏。
async function hasVideo(jobId, n) {
  for (const file of [SEG.video, SEG.videoDraft, SEG.legacyVideo]) {
    try { await fs.access(stateFile(jobId, segmentRel(n, file))); return true; } catch { /* next */ }
  }
  return false;
}
async function dirExists(abs) {
  try { return (await fs.stat(abs)).isDirectory(); } catch { return false; }
}
async function readLedger(jobId) {
  const res = await readState(jobId, LEDGER);
  return res.ok && res.data && typeof res.data === "object" ? res.data : { batches: [] };
}
function beforeSignature(segments) {
  const compact = segments.map((s) => [Number(s?.index), Number(s?.startUnit), Number(s?.endUnit), String(s?.title || "")]);
  return crypto.createHash("sha1").update(JSON.stringify(compact)).digest("hex").slice(0, 16);
}
// 幂等键＝**这一批 ops 本身**（同批 ops 不重复执行）。beforeSignature 只写进日志供追溯，不作为键
//（否则"应用一次后状态已变"，同批重放会被当成新批再执行一次——那就不叫幂等了）。
function batchSignature(ops) {
  return crypto.createHash("sha1").update(JSON.stringify(ops)).digest("hex").slice(0, 16);
}
// **原始 ops 的稳定签名**（只用于"同批重放幂等"）：不看当前 state，只按请求本身的字段。
//   为什么必须另有一份（2026-11-28）：split 之后被拆的原段号已经变成 `12-1`/`12-2`，
//   再按"当前段号"归一化会取不到 `at` → 同一批重放会被判"形状非法"，而不是幂等跳过。
//   用原始字段签名就能跨"段号已变"认出同一批（台账里同时记 signature 与 rawSignature）。
function rawBatchSignature(ops) {
  const list = (Array.isArray(ops) ? ops : []).map((o) => ({
    op: String(o?.op ?? ""), reason: String(o?.reason ?? ""),
    at: o?.at ?? null, index: o?.index ?? null, from: Array.isArray(o?.from) ? o.from : null,
    after: o?.after ?? null, keepFrom: o?.keepFrom ?? null,
    contentSource: String(o?.contentSource ?? ""), sections: o?.sections ?? null, refs: o?.refs ?? null,
    segment: o?.segment ?? null,
    parts: Array.isArray(o?.parts) ? o.parts.map((p) => ({
      startUnit: p?.startUnit ?? null, endUnit: p?.endUnit ?? null, scene: p?.scene ?? null, mode: p?.mode ?? null,
      title: p?.title ?? null, summary: p?.summary ?? null, estSeconds: p?.estSeconds ?? null,
    })) : null,
  }));
  return batchSignature(list);
}
// 失效产物去重目标：`_stale/<旧段号>`；若已存在（同类失效可来自不同批次）→ 追加序号，绝不覆盖已有失效产物。
async function uniqueStaleTarget(jobId, oldIdx) {
  const base = path.join(segmentsDir(jobId), STALE_DIR, String(oldIdx));
  if (!(await dirExists(base))) return base;
  for (let i = 1; i < 1000; i += 1) {
    const cand = `${base}_${i}`;
    if (!(await dirExists(cand))) return cand;
  }
  return `${base}_${Date.now().toString(36)}`;
}

// —— 台账自洽校验（**唯一实现**、**纯结构**、可单测）——
// 只核对"段号集合与去向是否自洽"，不判内容好坏；不自洽＝这份台账不可信 → 调用方应**拒绝落盘**。
// 规则（对应要求 ③）：
//   · fromTo 的旧段号必须落在**变更前的段号集合**里、新段号必须落在**变更后的段号集合**里；
//   · newSegments[].index 必须落在**变更后的段号集合**里；
//   · stale[].oldIndex 必须落在**变更前的段号集合**里，且带去向 to；
//   · **覆盖**：变更前每一段要么被保留（fromTo）、要么被标失效（stale）——有产物目录却两者都不占＝凭空消失；
//   · reason / invalidReason 里**不许出现含糊的段号表述**（"新段 N"这种；应写"第 i/k 份"，新段号由 needsRerender[].index 如实给）。
export function validateLedger({ summary = {}, beforeIndexes = [], afterIndexes = [], existingDirs = [] } = {}) {
  const issues = [];
  const before = new Set(beforeIndexes.map(Number));
  const after = new Set(afterIndexes.map(Number));
  const fromToKeys = new Set();
  for (const pair of summary.fromTo || []) {
    const m = String(pair).split("→");
    if (m.length !== 2) { issues.push({ at: "fromTo", error: `fromTo 条目格式不是 旧→新：${pair}` }); continue; }
    const from = Number(m[0]); const to = Number(m[1]);
    if (!before.has(from)) issues.push({ at: "fromTo", error: `fromTo 的旧段号 ${from} 不在变更前的段号集合里（${[...before].join(",")}）` });
    if (!after.has(to)) issues.push({ at: "fromTo", error: `fromTo 的新段号 ${to} 不在变更后的段号集合里（${[...after].join(",")}）` });
    fromToKeys.add(from);
  }
  for (const ns of summary.newSegments || []) {
    if (!after.has(Number(ns?.index))) issues.push({ at: "newSegments", error: `新段号 ${ns?.index} 不在变更后的段号集合里（${[...after].join(",")}）` });
  }
  const staleOlds = new Set();
  for (const st of summary.stale || []) {
    if (!before.has(Number(st?.oldIndex))) issues.push({ at: "stale", error: `stale 的旧段号 ${st?.oldIndex} 不在变更前的段号集合里（${[...before].join(",")}）` });
    if (!String(st?.to || "").trim()) issues.push({ at: "stale", error: `stale（旧段 ${st?.oldIndex}）缺少去向 to` });
    staleOlds.add(Number(st?.oldIndex));
  }
  // 覆盖：变更前**每一段**都必须有交代——要么被保留（fromTo）、要么标失效（stale）、要么如实记移除（removed）。
  // 少一个＝台账漏记一个旧段（凭空消失）→ 不自洽。（旧段若连目录都没有，也应出现在 removed 里，不许无声消失。）
  const removedOlds = new Set((summary.removed || []).map((r) => Number(r?.oldIndex)));
  const existing = new Set((existingDirs || []).map(Number));
  for (const b of before) {
    if (!fromToKeys.has(b) && !staleOlds.has(b) && !removedOlds.has(b)) {
      issues.push({ at: "coverage", error: `旧段 ${b} 在台账里既没保留（fromTo）、也没标失效（stale）或记录移除（removed）——凭空消失` });
    }
    if (existing.has(b) && !fromToKeys.has(b) && !staleOlds.has(b)) {
      issues.push({ at: "coverage", error: `旧段 ${b} 有产物目录，却既没被保留（fromTo）也没标失效（stale）——台账不自洽` });
    }
  }
  // 含糊段号表述（"新段 N"）：程序生成的账一律写"第 i/k 份"，新段号由 needsRerender[].index 如实给。
  const vague = /新段\s*\d+/;
  (summary.needsRerender || []).forEach((r, i) => { if (vague.test(String(r?.reason || ""))) issues.push({ at: "needsRerender", error: `第 ${i} 条的 reason 用了含糊表述「新段 N」，应写「第 i/k 份」（新段号由 needsRerender[].index 如实给）` }); });
  (summary.stale || []).forEach((s, i) => { if (vague.test(String(s?.reason || ""))) issues.push({ at: "stale", error: `第 ${i} 条的 reason 用了含糊表述「新段 N」` }); });
  (summary.ops || []).forEach((o, i) => { if (vague.test(String(o?.reason || ""))) issues.push({ at: "ops", error: `第 ${i} 条的 reason 用了含糊表述「新段 N」` }); });
  return { ok: issues.length === 0, issues };
}

// 台账里每个 stale 的去向目录必须**真的存在**（改名后才可判，故在落盘之后核对；不存在＝台账撒谎）。
export async function validateStaleTargets(jobId, stale = []) {
  const issues = [];
  for (const st of stale || []) {
    const rel = String(st?.to || "").trim();
    if (!rel) { issues.push({ at: "stale", error: `stale（旧段 ${st?.oldIndex}）缺少去向 to` }); continue; }
    if (!(await dirExists(stateFile(jobId, rel)))) {
      issues.push({ at: "stale", error: `stale（旧段 ${st?.oldIndex}）的去向 ${rel} 在盘上不存在——台账与事实不符` });
    }
  }
  return { ok: issues.length === 0, issues };
}

// 允许的 op 形状（只判结构：op 名、引用到的旧 index、区间是否合法）。
function normalizeOp(raw, oldMap, issues) {
  const op = String(raw?.op || "").trim();
  if (!OPS.includes(op)) { issues.push({ at: "op", error: `op 必须是 ${OPS.join("/")} 之一（实际「${op || "(空)"}」）` }); return null; }
  const reason = String(raw?.reason || "").trim();
  if (!reason) issues.push({ at: op, error: "每条结构变更必须带 reason（为什么非改不可）" });
  const seg = raw?.segment && typeof raw.segment === "object" ? raw.segment : {};
  const ref = (v) => { const n = parseSegIndex(v); return Number.isFinite(n) && oldMap.has(n) ? n : null; };
  const entry = { op, reason, contentSource: String(raw?.contentSource || "").trim(), sections: raw?.sections && typeof raw.sections === "object" ? raw.sections : null, refs: Array.isArray(raw?.refs) ? raw.refs : null };
  if (op === "add") {
    entry.after = raw?.after === null || raw?.after === undefined ? null : ref(raw.after);
    if (raw?.after !== null && raw?.after !== undefined && entry.after === null) issues.push({ at: "add", error: `after=${raw.after} 不是现有段号` });
    entry.segment = seg;
  } else if (op === "delete") {
    entry.index = ref(raw?.index);
    if (entry.index === null) issues.push({ at: "delete", error: `index=${raw?.index} 不是现有段号` });
  } else if (op === "merge") {
    const from = Array.isArray(raw?.from) ? raw.from.map(ref).filter((v) => v !== null) : [];
    if (from.length < 2) issues.push({ at: "merge", error: "merge.from 至少要有 2 个现有段号" });
    entry.from = [...from].sort((a, b) => a - b);
    entry.keepFrom = raw?.keepFrom === undefined || raw?.keepFrom === null ? null : ref(raw.keepFrom);
    entry.segment = seg;
  } else if (op === "split") {
    entry.at = ref(raw?.at);
    if (entry.at === null) issues.push({ at: "split", error: `at=${raw?.at} 不是现有段号` });
    const parts = Array.isArray(raw?.parts) ? raw.parts : [];
    if (parts.length < 2) issues.push({ at: "split", error: "split.parts 至少要有 2 段" });
    // 子段编号是 `12-1`..`12-9`（内部 12.1..12.9）：超过 9 份会与 12.1 撞号，结构上不允许。
    if (parts.length > 9) issues.push({ at: "split", error: `split.parts 最多 9 段（子段编号 12-1..12-9；收到 ${parts.length} 段）` });
    entry.parts = parts.map((p) => ({ startUnit: p?.startUnit, endUnit: p?.endUnit, scene: p?.scene, mode: p?.mode, title: p?.title, summary: p?.summary, estSeconds: p?.estSeconds }));
    // split.keepFrom = 要沿用旧产物的**子段下标**（0 起）；不给＝整段产物失效进 _stale。
    entry.keepFrom = Number.isInteger(Number(raw?.keepFrom)) && raw?.keepFrom !== null && raw?.keepFrom !== undefined ? Number(raw.keepFrom) : null;
    if (entry.keepFrom !== null && (entry.keepFrom < 0 || entry.keepFrom >= parts.length)) {
      issues.push({ at: "split", error: `split.keepFrom=${raw.keepFrom} 超出子段范围（0..${parts.length - 1}）` });
    }
  }
  // 模式（给了就必须合法，逐字）
  const checkMode = (m, at) => { if (m !== undefined && m !== null && !SEGMENT_MODES.includes(String(m).trim())) issues.push({ at, error: `mode 必须是 ${SEGMENT_MODES.join("/")} 之一（实际「${m}」）` }); };
  if (op === "add") checkMode(seg.mode, "add.segment.mode");
  if (op === "merge") checkMode(seg.mode, "merge.segment.mode");
  if (op === "split") entry.parts.forEach((p, i) => checkMode(p.mode, `split.parts[${i}].mode`));
  return entry;
}

// 把一个"新段"的字段补全（缺的从参考段继承；区间/时长必须由 ops 给全）。
// segId 一并带出（默认继承 base/patch 的；由调用处决定"沿用旧 id"还是"发新 id"）。
function makeSeg(base, patch, index) {
  const s = { ...(base || {}), ...(patch || {}) };
  // **区间变了，旧标题/摘要就不能再继承**（用户 2026-11-29 实障 job-89c0a6 第 10 段）：
  //   重切后第 10 段是「行了行了，先清这台」，但 title/summary 还是旧区间（门口进人）的，
  //   表演/镜头设计照着旧摘要演 → 白模里多走了一段、走到错的位置。
  //   规则：新区间与 base 不同、且这次没显式给 title/summary → 清空并标 metaStale，
  //   让下游只按【本段原文】写内容；等有新的摘要再填。
  const rangeChanged = Boolean(base)
    && (Number(s.startUnit) !== Number(base.startUnit) || Number(s.endUnit) !== Number(base.endUnit));
  const givenTitle = patch && patch.title !== undefined && patch.title !== null && String(patch.title).trim() !== "";
  const givenSummary = patch && patch.summary !== undefined && patch.summary !== null && String(patch.summary).trim() !== "";
  const out = {
    index,
    segId: String(s.segId ?? ""),
    startUnit: Number(s.startUnit),
    endUnit: Number(s.endUnit),
    scene: String(s.scene ?? base?.scene ?? ""),
    mode: s.mode !== undefined && s.mode !== null ? String(s.mode) : (base?.mode || "文戏"),
    title: givenTitle ? String(patch.title) : (rangeChanged ? "" : String(base?.title ?? "")),
    summary: givenSummary ? String(patch.summary) : (rangeChanged ? "" : String(base?.summary ?? "")),
    estSeconds: Number(s.estSeconds ?? base?.estSeconds) || 15,
  };
  if (rangeChanged && (!givenTitle || !givenSummary)) out.metaStale = true;
  return out;
}

// 应用 ops 到有序 entries（不碰磁盘）：entries = [{ seg, keepOld|null, sections|null, refs|null, disposition }]。
function applyOps(oldMap, orderedOld, ops, issues) {
  // 初始：每段一条，disposition="keep"，keepOld=旧段号。
  let entries = orderedOld.map((seg) => ({ seg: { ...seg }, keepOld: Number(seg.index), sections: null, refs: null, disposition: "keep", srcOld: [Number(seg.index)] }));
  const findIdx = (oldIndex) => entries.findIndex((e) => e.keepOld === oldIndex);

  for (const op of ops) {
    if (!op) continue;
    if (op.op === "add") {
      const at = op.after === null ? 0 : findIdx(op.after) + 1;
      if (op.after !== null && at === 0) { issues.push({ at: "add", error: `找不到 after=${op.after} 的段（可能已被前面的 op 合并/删除）` }); continue; }
      const fresh = makeSeg(null, op.segment, 0);
      fresh.segId = newSegId(); // 新增段＝**新身份**（新段拿新 id）
      if (!Number.isFinite(fresh.startUnit) || !Number.isFinite(fresh.endUnit) || fresh.startUnit < 1 || fresh.endUnit < fresh.startUnit) {
        issues.push({ at: "add", error: `新增段的 startUnit/endUnit 必须合法（实际 ${op.segment?.startUnit}–${op.segment?.endUnit}）` }); continue;
      }
      entries.splice(at, 0, { seg: fresh, keepOld: null, sections: op.sections, refs: op.refs, disposition: op.sections ? "fresh-provided" : "fresh", srcOld: [] });
    } else if (op.op === "delete") {
      const i = findIdx(op.index);
      if (i < 0) { issues.push({ at: "delete", error: `找不到要删的旧段 ${op.index}` }); continue; }
      entries[i].disposition = "stale";
      entries[i].staleReason = `被 delete 删除：${op.reason}`;
      entries[i].keepOld = null;
      entries[i].seg = { ...entries[i].seg, _deleted: true };
    } else if (op.op === "merge") {
      const positions = op.from.map(findIdx).filter((i) => i >= 0).sort((a, b) => a - b);
      if (positions.length < 2) { issues.push({ at: "merge", error: `merge.from 在应用时不足 2 段（${op.from.join(",")}）` }); continue; }
      // 只许合并**相邻连续**的段（区间首尾相接）；不连续说明中间还隔着别的段，不许硬并（否则并出来的区间会吞掉没点的段）。
      const seq = positions.map((i) => entries[i].seg);
      let gap = false;
      for (let k = 1; k < seq.length; k += 1) {
        if (Number(seq[k].startUnit) !== Number(seq[k - 1].endUnit) + 1) {
          issues.push({ at: "merge", error: `merge 的段必须相邻连续：第 ${seq[k - 1].index} 段（${seq[k - 1].startUnit}-${seq[k - 1].endUnit}）与第 ${seq[k].index} 段（${seq[k].startUnit}-${seq[k].endUnit}）不连续` });
          gap = true; break;
        }
      }
      if (gap) continue;
      const first = entries[positions[0]];
      const merged = makeSeg(first.seg, { ...op.segment, startUnit: first.seg.startUnit, endUnit: entries[positions[positions.length - 1]].seg.endUnit }, 0);
      const keep = op.keepFrom !== null && positions.some((i) => entries[i].keepOld === op.keepFrom) ? op.keepFrom : null;
      // 身份口径：merge 指定的 keepFrom 段＝**被保留的段**，沿用它自己的 segId；否则是**新段**，拿新 id。
      const keptEntry = keep === null ? null : entries[positions.find((i) => entries[i].keepOld === keep)];
      merged.segId = keptEntry && String(keptEntry.seg.segId || "") ? String(keptEntry.seg.segId) : newSegId();
      const newEntry = { seg: merged, keepOld: keep, sections: op.sections, refs: op.refs, disposition: op.sections ? "fresh-provided" : (keep ? "keep-invalid" : "fresh-invalid"), srcOld: positions.map((i) => entries[i].keepOld).filter(Boolean) };
      // 同理：不写"新段"这种含糊词（合并后的真实新段号在 needsRerender[].index 里如实给）。
      if (keep) newEntry.invalidReason = `合并（旧段 ${newEntry.srcOld.join("+")} 合并成一段）：原段产物对应关系不再成立，需按新范围重出`;
      for (const i of [...positions].sort((a, b) => b - a)) entries.splice(i, 1);
      entries.splice(positions[0], 0, newEntry);
    } else if (op.op === "split") {
      const i = findIdx(op.at);
      if (i < 0) { issues.push({ at: "split", error: `找不到要拆的旧段 ${op.at}` }); continue; }
      const src = entries[i];
      const expectedStart = src.seg.startUnit;
      const parentIndex = Number(src.seg.index);
      let cursor = expectedStart;
      let bad = false;
      const newEntries = [];
      op.parts.forEach((part, pi) => {
        const startUnit = pi === 0 ? expectedStart : cursor;
        const endUnit = Number(part.endUnit);
        if (!Number.isFinite(endUnit) || endUnit < startUnit) { bad = true; return; }
        const keep = op.keepFrom === pi ? src.keepOld : null;
        const partSeg = makeSeg(src.seg, { ...part, startUnit, endUnit, index: 0 }, 0);
        // **拆段不重排后续编号**（用户 2026-11-26）：被拆段的子段编号＝`12-1`/`12-2`（内部 12.1/12.2），
        //   第 13 段及以后原样不动；下游只重做被拆出来的子段。
        const childIndex = childSegIndex(parentIndex, pi + 1);
        if (!Number.isFinite(childIndex)) { bad = true; return; }
        partSeg.index = childIndex;
        // 身份口径：keepFrom 指到的那一份＝**被保留的段**（沿用旧 id）；其余份＝新段（新 id）。
        partSeg.segId = keep ? (String(src.seg.segId || "") || newSegId()) : newSegId();
        newEntries.push({
          seg: partSeg,
          keepOld: keep,
          sections: op.sections && pi === 0 ? op.sections : null,
          refs: op.refs && pi === 0 ? op.refs : null,
          disposition: (op.sections && pi === 0) ? "fresh-provided" : (keep ? "keep-invalid" : "fresh-invalid"),
          srcOld: [src.keepOld],
          // 【台账不许在段号上含糊】`pi + 1` 是**第几份**（parts 下标），不是新段号；
          // 新段号由 childIndex 当场确定（`12-1`/`12-2`），台账里如实写。
          invalidReason: `拆分（旧段 ${segLabel(src.keepOld)} 的第 ${pi + 1}/${op.parts.length} 份 → 第 ${segLabel(childIndex)} 段）：原段产物对应关系不再成立，需按新范围重出`,
        });
        cursor = endUnit + 1;
      });
      if (bad || newEntries.length !== op.parts.length) { issues.push({ at: "split", error: "split.parts 的 endUnit 不合法或不连续" }); continue; }
      // 被拆的原目录（若没被任何子段保留）→ stale
      if (op.keepFrom === undefined || op.keepFrom === null) {
        src.disposition = "stale";
        src.staleReason = `被 split 拆分：${op.reason}`;
        src.keepOld = null;
      }
      entries.splice(i, 1, ...newEntries);
    }
  }
  return entries;
}

// 唯一入口：执行一批结构变更 ops。args = { ops:[...], confirmCost?:bool, reason?:string }
// **整段上锁**（segments.json 的读-改-写与其它写者互斥，见 state.withStateLock）——
//   否则与并发的 updateState（如 qc:segment / 分段 agent）交错：各自拿旧快照写回 → 丢改动（2026-10-13 定）。
export async function executeStructureOps(jobId, args = {}, ctx = {}) {
  return withStateLock(jobId, "segments.json", () => executeStructureOpsInner(jobId, args, ctx));
}
async function executeStructureOpsInner(jobId, args = {}, ctx = {}) {
  const startedAt = Date.now();
  const ops = Array.isArray(args?.ops) ? args.ops : [];
  if (!ops.length) return { ok: true, tool: "segment_restructure", applied: false, reason: "没有结构变更 ops" };

  // 同批重放幂等（**先判**）：按原始 ops 签名认，不受"段号已经变过"影响（见 rawBatchSignature 头注）。
  const rawSignature = rawBatchSignature(ops);
  const ledgerEarly = await readLedger(jobId);
  if (Array.isArray(ledgerEarly.batches) && ledgerEarly.batches.some((b) => b.rawSignature === rawSignature)) {
    await logEvent(jobId, { type: "restructure", ok: true, phase: "idempotent", signature: rawSignature, note: "同一批 ops 已执行过，本次跳过（幂等）" });
    return { ok: true, tool: "segment_restructure", applied: false, idempotent: true, signature: rawSignature, reason: "同批 ops 已执行过（幂等跳过）" };
  }

  // 旧任务数据没有 segId 时**就地补写**（落盘 + 如实记日志）：重组要改编号，没有稳定身份就会"产物与内容脱钩"。
  await ensureSegmentIds(jobId, { at: "before-restructure" });
  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) {
    await logEvent(jobId, { type: "restructure", ok: false, error: `读不到 segments.json：${segRes.error}` });
    return { ok: false, tool: "segment_restructure", error: `读不到 segments.json：${segRes.error}` };
  }
  const oldSegments = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  // **先对账再做结构变更**（用户 2026-11-06 实障）：整表重切后残留的段目录（段表里已经没有的段号）
  //   会让下面的台账自检判"旧段凭空消失"、把整批 ops 全拒。先把它们原样收进 `_stale/`，再校验。
  await stashOrphanDirs(jobId, oldSegments.map((s) => Number(s?.index)));
  const oldMap = new Map(oldSegments.map((s) => [Number(s.index), s]));
  const orderedOld = [...oldSegments].sort((a, b) => Number(a.index) - Number(b.index));

  const issues = [];
  const normOps = ops.map((raw) => normalizeOp(raw, oldMap, issues)).filter(Boolean);
  if (issues.length) {
    await logEvent(jobId, { type: "restructure", ok: false, phase: "validate", issues });
    return { ok: false, tool: "segment_restructure", phase: "validate", issues, error: `结构变更 ops 形状不合法（${issues.length} 条），整批不动` };
  }
  // **split 不许与 add/merge/delete 混在一批**（用户 2026-11-26）：split 保留后续编号（12-1/12-2），
  //   其它 op 走整表重排 1..N；混在一批会把两种编号口径揉在一起，必然打乱后续段号。要改请分两批发。
  if (normOps.some((o) => o.op === "split") && normOps.some((o) => o.op !== "split")) {
    const error = "同一批 ops 里 split 不能与 add/merge/delete 混用：split 保留后续段号（12-1/12-2），其它 op 会整表重排 1..N；混用会打乱编号。请拆成两批分别发";
    await logEvent(jobId, { type: "restructure", ok: false, phase: "validate", error });
    return { ok: false, tool: "segment_restructure", phase: "validate", error };
  }

  const entries = applyOps(oldMap, orderedOld, normOps, issues);
  if (issues.length) {
    await logEvent(jobId, { type: "restructure", ok: false, phase: "plan", issues });
    return { ok: false, tool: "segment_restructure", phase: "plan", issues, error: `结构变更执行计划不合法（${issues.length} 条），整批不动` };
  }
  const kept = entries.filter((e) => !e.seg._deleted);
  if (!kept.length) {
    await logEvent(jobId, { type: "restructure", ok: false, phase: "plan", error: "ops 会把全部段删光" });
    return { ok: false, tool: "segment_restructure", phase: "plan", error: "ops 会把全部段删光，整批不动（至少保留 1 段）" };
  }
  // 编号策略（**唯一处**，用户 2026-11-26 定）：
  //   · **只有 split 的批次**：后续段号一律不动，被拆段变成子编号 `12-1`/`12-2`（已在上面的 applyOps 里定好）；
  //   · 含 add/merge/delete 的批次：仍是整表重排 1..N（插入/合并/删除本来就不存在"保留后续编号"的说法）。
  const onlySplits = normOps.length > 0 && normOps.every((o) => o?.op === "split");
  if (onlySplits) {
    kept.forEach((e) => { e.newIndex = Number(e.seg.index); });
  } else {
    kept.forEach((e, i) => { e.newIndex = i + 1; e.seg.index = i + 1; });
  }

  const signature = batchSignature(normOps);
  const ledger = await readLedger(jobId);
  if (Array.isArray(ledger.batches) && ledger.batches.some((b) => b.signature === signature)) {
    await logEvent(jobId, { type: "restructure", ok: true, phase: "idempotent", signature, note: "同一批 ops 已执行过，本次跳过（幂等）" });
    return { ok: true, tool: "segment_restructure", applied: false, idempotent: true, signature, reason: "同批 ops 已执行过（幂等跳过）" };
  }

  // —— 成本判定：任何"需重出"的新段，其源旧段里**已有成片** → 有 GPU 成本 → 回总控裁决 ——
  const costSegments = [];
  for (const e of kept) {
    const needsRerender = e.disposition !== "keep";
    if (!needsRerender) continue;
    for (const oldIdx of e.srcOld) if (await hasVideo(jobId, oldIdx)) { costSegments.push({ newIndex: e.newIndex, sourceOld: e.srcOld }); break; }
  }
  // 删除段若已有成片 → 也是成本（白出的片被丢弃）
  for (const e of entries.filter((x) => x.disposition === "stale")) {
    const oldIdx = e.srcOld[0] ?? e.keepOld;
    if (oldIdx && await hasVideo(jobId, oldIdx)) costSegments.push({ deletedOld: oldIdx });
  }
  if (costSegments.length && args?.confirmCost !== true) {
    await logEvent(jobId, {
      type: "restructure", ok: true, applied: false, phase: "needs-conductor", signature,
      ops: normOps.map((o) => ({ op: o.op, reason: o.reason })), costSegments,
      note: "结构变更会让已出片的段需重出（有 GPU 成本）——按铁律如实回给总控裁决，不静默重出",
    });
    return {
      ok: true, tool: "segment_restructure", applied: false, needsConductor: true, signature, costSegments,
      error: `结构变更涉及 ${costSegments.length} 处已出片产物需重出（有 GPU 成本），如实回给总控裁决；如确认执行请带 confirmCost:true 重发`,
      note: "不越权：有成本时不静默重出",
    };
  }

  // —— 执行前备份（整批原子：备份失败 → 不执行）——
  const stamp = nowIso().replace(/[:.]/g, "-");
  const backupRoot = path.join(BACKUPS_DIR, stamp, "restructure", path.basename(jobDir(jobId)));
  try {
    await fs.mkdir(backupRoot, { recursive: true });
    await fs.copyFile(stateFile(jobId, "segments.json"), path.join(backupRoot, "segments.json"));
    if (await dirExists(segmentsDir(jobId))) await fs.cp(segmentsDir(jobId), path.join(backupRoot, "segments"), { recursive: true });
  } catch (error) {
    const msg = `执行前备份失败（整批不动）：${String(error?.message || error)}`;
    await logEvent(jobId, { type: "restructure", ok: false, phase: "backup", error: msg });
    return { ok: false, tool: "segment_restructure", phase: "backup", error: msg, note: "备份失败 → 不执行" };
  }

  // —— 执行计划（两阶段改名，避免新旧目录号碰撞）——
  // 保留归属的旧段：整目录改名到新号（keep=产物有效；keep-invalid=沿用但标失效）。
  // **其余一切现存数字目录一律进 segments/_stale/**（删除/合并掉/被拆掉的老段）——保证不错挂、不留孤儿目录。
  const keepRenames = [];
  for (const e of kept) {
    if (e.keepOld && (e.disposition === "keep" || e.disposition === "keep-invalid")) {
      keepRenames.push({ oldIdx: e.keepOld, newIdx: e.newIndex, kind: e.disposition, invalidReason: e.invalidReason || "" });
    }
  }
  const keepOldSet = new Set(keepRenames.map((r) => r.oldIdx));
  const staleReasonByOld = new Map();
  for (const e of entries) {
    if (e.disposition === "stale" && e.srcOld[0]) staleReasonByOld.set(e.srcOld[0], e.staleReason || "结构变更导致对应不成立");
    if (e.disposition === "fresh-invalid") for (const src of e.srcOld) if (!staleReasonByOld.has(src)) staleReasonByOld.set(src, e.invalidReason || "结构变更导致对应不成立");
  }
  let existingDirs = [];
  try { existingDirs = (await fs.readdir(segmentsDir(jobId), { withFileTypes: true })).filter((d) => d.isDirectory() && /^\d+(?:\.\d+)?$/.test(d.name)).map((d) => Number(d.name)); } catch { existingDirs = []; }
  const moves = [];
  for (const r of keepRenames) moves.push({ fromAbs: segmentDir(jobId, r.oldIdx), toAbs: segmentDir(jobId, r.newIdx), kind: r.kind, invalidReason: r.invalidReason });
  for (const oldIdx of existingDirs) {
    if (keepOldSet.has(oldIdx)) continue;
    moves.push({ fromAbs: segmentDir(jobId, oldIdx), toAbs: await uniqueStaleTarget(jobId, oldIdx), kind: "stale", reason: staleReasonByOld.get(oldIdx) || "结构变更导致对应不成立" });
  }
  const uniqueStale = moves.filter((m) => m.kind === "stale").map((m) => ({ oldIndex: Number(path.basename(m.fromAbs)), to: path.relative(jobDir(jobId), m.toAbs).replace(/\\/g, "/"), reason: m.reason }));

  // —— 【台账自洽校验】**落盘（改名/写 segments.json/写台账）之前**先自检，任何一项不自洽就**拒绝执行** ——
  // 为什么（事故背景）：job-d10743 的四批 split 台账里，stale[].reason 写成"旧段 5 → 新段 1/2"（实际是 5/6）——
  //   原因是把 **parts 的下标（第几份）** 当成了**新段号**；同一批 stale 又写成 `_stale/5`，两处对不上，全表成了不可信台账。
  //   所以这里**只做结构性自检**（段号集合的归属/去向是否自洽），**不判合格、不判内容**。
  const beforeIndexes = orderedOld.map((s) => Number(s.index));
  const afterIndexes = kept.map((e) => e.newIndex);
  const planFromTo = entries.filter((e) => !e.seg._deleted && e.keepOld).map((e) => `${e.keepOld}→${e.newIndex}`);
  // 台账要**完整交代**每个旧段：被保留的在 fromTo、有目录的去 _stale；**连目录都没有、又没被保留**的旧段也如实记一条
  // removed（不占目录、但旧段号确实消失了）——否则自检会判"凭空消失"（见 validateLedger 的覆盖规则）。
  const accounted = new Set([...planFromTo.map((p) => Number(String(p).split("→")[0])), ...uniqueStale.map((s) => Number(s.oldIndex))]);
  const planRemoved = beforeIndexes.filter((b) => !accounted.has(b))
    .map((b) => ({ oldIndex: b, reason: "结构变更后该旧段既未被保留、也无产物目录可移入 segments/_stale/（如实记录：旧段号已消失）" }));
  const planSummary = {
    ops: normOps.map((o) => ({ op: o.op, reason: o.reason })),
    fromTo: planFromTo,
    newSegments: kept.filter((e) => !e.keepOld).map((e) => ({ index: e.newIndex, disposition: e.disposition })),
    stale: uniqueStale,
    removed: planRemoved,
    needsRerender: kept.filter((e) => e.disposition !== "keep").map((e) => ({ index: e.newIndex, reason: e.invalidReason || "新增/合并/拆分的段尚无产物，需 enrich 重做" })),
  };
  const ledgerCheck = validateLedger({ summary: planSummary, beforeIndexes, afterIndexes, existingDirs });
  if (!ledgerCheck.ok) {
    const error = `台账自洽校验未通过（${ledgerCheck.issues.length} 项对不上）——拒绝落盘、整批不动：${ledgerCheck.issues.map((i) => `${i.at}: ${i.error}`).join("；")}`;
    await logEvent(jobId, { type: "restructure", ok: false, phase: "ledger-check", signature: batchSignature(normOps), issues: ledgerCheck.issues, error });
    return { ok: false, tool: "segment_restructure", phase: "ledger-check", issues: ledgerCheck.issues, error, note: "结构自检不通过 → 拒绝落盘（不是内容判定）" };
  }

  const applied = [];
  let newSegments = [];
  // 段号一变 → 转场设计必然失效（见 transitions.js 头注）：这里接住标记结果，写进台账与返回值。
  let txStale = { ok: true, marked: false, note: "未执行" };
  try {
    // 阶段 1：把要动的目录先改名到临时名
    for (let i = 0; i < moves.length; i += 1) {
      const m = moves[i];
      if (!(await dirExists(m.fromAbs))) { m.skip = true; continue; }
      m.tmpAbs = `${m.fromAbs}.rs-tmp-${process.pid}-${i}`;
      await fs.rename(m.fromAbs, m.tmpAbs);
    }
    // 阶段 2：临时名 → 目标名；同时保证目标目录存在
    await fs.mkdir(path.join(segmentsDir(jobId), STALE_DIR), { recursive: true });
    for (const m of moves) {
      if (m.skip) continue;
      await fs.mkdir(path.dirname(m.toAbs), { recursive: true });
      await fs.rename(m.tmpAbs, m.toAbs);
      applied.push({ kind: m.kind, to: path.relative(jobDir(jobId), m.toAbs).replace(/\\/g, "/") });
      if (m.kind === "keep-invalid") {
        await fs.writeFile(path.join(m.toAbs, "_invalid.json"), `${JSON.stringify({ invalid: true, reason: m.invalidReason, at: nowIso() }, null, 2)}\n`, "utf8");
      }
    }
    // 阶段 3：新段（fresh-provided）落盘 prompt/refs
    for (const e of kept) {
      if (e.disposition !== "fresh-provided") continue;
      const dir = segmentDir(jobId, e.newIndex);
      await fs.mkdir(dir, { recursive: true });
      const composed = composePrompt({ sections: e.sections });
      if (composed.text.trim()) {
        await fs.writeFile(path.join(dir, SEG.prompt), `${composed.text.trim()}\n`, "utf8");
      }
      if (e.refs) await writeSegmentRefs(jobId, e.newIndex, { scene: e.seg.scene, refs: e.refs, notes: "由 qc:segment 结构变更提供" });
      applied.push({ kind: "provided", segment: e.newIndex, promptIssues: composed.issues });
    }
    // 阶段 3b：台账里每个 stale 的去向目录必须真的存在（改名已完成，此刻可核对）——不符＝台账撒谎 → 抛错回滚。
    {
      const staleCheck = await validateStaleTargets(jobId, uniqueStale);
      if (!staleCheck.ok) throw new Error(`台账去向核对失败：${staleCheck.issues.map((i) => i.error).join("；")}`);
    }
    // 阶段 4：写新的 segments.json（原子）
    newSegments = kept.map((e) => e.seg);
    // 结构变更走唯一落盘口（segmentStructure.commitSegments）：给区间变了的段写 `_bounds.json`
    //   ＋作废其产物签名 → 下游只重做受影响的段（用户 2026-10-26「要去解决根本问题」）。
    await commitSegments(jobId, newSegments, { by: "restructure", reason: "结构 ops" });
    // 阶段 5：**段号一变，转场设计必然失效**——如实标失效（只写标记、不动条目），
    // 让下游 enrich 不再采用过时事实、由总控重做转场（唯一实现在 transitions.js）。
    // 不这么做就会死循环：实测 job-0b8161 段 4 split 后旧段 5 起全部 +1，而转场表没动 →
    // 段 5 拿到"本段要走进市场口"这条与它原文范围矛盾的过时事实 → qc 每轮判"进度越原文" → 回炉 enrich 无解。
    txStale = await markTransitionsStale(jobId, {
      signature,
      reason: `段结构变更（${normOps.map((o) => o.op).join("/")}）：转场设计是按旧段号生成的，已与当前段边界不一致，必须重做`,
    });
  } catch (error) {
    // 回滚：从备份恢复 segments.json + segments/（best-effort，如实留痕）
    let rollback = "ok";
    try {
      await fs.copyFile(path.join(backupRoot, "segments.json"), stateFile(jobId, "segments.json"));
      await fs.rm(segmentsDir(jobId), { recursive: true, force: true });
      if (await dirExists(path.join(backupRoot, "segments"))) await fs.cp(path.join(backupRoot, "segments"), segmentsDir(jobId), { recursive: true });
    } catch (e2) {
      rollback = `失败：${String(e2?.message || e2)}`;
    }
    const msg = `执行结构变更失败，已回滚（回滚 ${rollback}）：${String(error?.message || error)}`;
    await logEvent(jobId, { type: "restructure", ok: false, phase: "apply", error: msg, signature, backup: path.relative(BACKUPS_DIR, backupRoot).replace(/\\/g, "/") });
    return { ok: false, tool: "segment_restructure", phase: "apply", error: msg, rollback, backup: path.relative(BACKUPS_DIR, backupRoot).replace(/\\/g, "/") };
  }

  // —— 记账（从什么变成什么）——复用**自检过的那份** planSummary（唯一一份，不再重算一遍）。
  const summary = {
    ...planSummary,
    applied,
    // 转场设计随段号一并失效（如实入账；下游 enrich 会拒绝采用过时事实，等总控重做转场）
    transitions: { invalidated: txStale.marked === true, staleReason: txStale.marked ? String(txStale.staleReason || "") : String(txStale.note || "") },
  };
  const nextLedger = { ...ledger, batches: [...(Array.isArray(ledger.batches) ? ledger.batches : []), { signature, rawSignature, at: nowIso(), count: newSegments.length, summary }].slice(-20) };
  await writeState(jobId, LEDGER, nextLedger);
  await logEvent(jobId, {
    type: "restructure", ok: true, phase: "done", signature, round: ctx.round || 0,
    backup: path.relative(BACKUPS_DIR, backupRoot).replace(/\\/g, "/"),
    before: beforeSignature(oldSegments),
    fromCount: oldSegments.length, toCount: newSegments.length,
    transitionsInvalidated: txStale.marked === true,
    transitionsNote: txStale.marked ? "转场设计已标失效（段号变了），需重做" : String(txStale.note || ""),
    summary, elapsedMs: Date.now() - startedAt,
  });
  return {
    ok: true, tool: "segment_restructure", applied: true, signature, count: newSegments.length,
    segments: newSegments.map((s) => ({ index: s.index, label: segLabel(s.index), startUnit: s.startUnit, endUnit: s.endUnit, scene: s.scene, mode: s.mode })),
    fromTo: summary.fromTo, stale: uniqueStale, needsRerender: summary.needsRerender,
    transitionsInvalidated: txStale.marked === true,
    backup: path.relative(BACKUPS_DIR, backupRoot).replace(/\\/g, "/"),
    summary: `段结构已变更：${oldSegments.length} → ${newSegments.length} 段；`
      + (onlySplits
        ? `本次只做拆段：后续段号**未变**，被拆段变成子编号（${newSegments.filter((s) => !Number.isInteger(Number(s.index))).map((s) => segLabel(s.index)).join("、") || "—"}）；`
        : `重排编号 1..${newSegments.length}；`)
      + `需重出 ${summary.needsRerender.length} 段；失效产物 ${uniqueStale.length} 处已移入 segments/${STALE_DIR}/（去向已记账）；`
      + (txStale.marked
        ? `**转场设计已随段号失效（已标 stale）——必须重新 call_agent(role:"transitions") 重做，否则下游 enrich 拿不到有效的入场过渡**`
        : `转场设计未受影响（${txStale.note || "无需标记"}）`),
    startedAt, elapsedMs: Date.now() - startedAt,
  };
}

// 供总控/质检读：最近一批结构变更的如实记录。
export async function readRestructureLedger(jobId) {
  return readLedger(jobId);
}

// —— 改某段时长（estSeconds）：**唯一通道**（2026-10-08 定稿）——
// 为什么非要它：时长归**段表**管，而 enrich 只产 `prompt.h3.txt` + `refs.json`、**改不动段表**——
//   于是"台词超预算"只能靠挪段/拆段解，**最省的解法（把本段放宽到装得下）根本走不通**。
//   实测 job-0b8161：总控自己写了「enrich 两次返工都没把 estSeconds 真正落到 25 秒（qc 仍按 15 秒判）」，
//   只能反复拆镜 → 第 4/5 段各绕 7 轮、每轮烧一次视频。
// 边界（铁律一）：程序只做**结构**——校验整数与 H3 硬规格 4~15 秒、写回 `estSeconds`、落日志；
//   **"该不该放宽、放宽到几秒"由总控判断**（程序不替它判内容）。
// 有成本保护（与 restructure 同口径，`hasVideo` 判存在性）：该段**已有成片**时，改时长＝成片作废要重出 →
//   默认拒绝、如实回 `needsConductor`；确认要改请带 `confirmCost:true`。
// 「定点补边界」（用户 2026-10-13 定）——**唯一一份实现**。
// 为什么需要它（真事故 job-a1b92b）：分段漏句（漏第 38/50/178 句、首段从第 11 句起）时，程序只**如实报 issues**，
//   总控选择了"**整表重切**" → 同一份剧本段数 **49 → 86**（2.6 倍漂移）。**根因不是模型不稳，是这条路只能整表重来。**
// 本工具把"漏句/边界问题"变成**定点修复**：**只改某一段的句区间**（startUnit/endUnit），
//   段数、其余段、段身份（segId）**一律不动**——"定点"由工具的形状保证，不靠模型自觉。
// 边界（铁律一）：程序只做**结构**——整数、区间合法、**不与相邻段重叠**；
//   **"这句该并进哪一段"是内容判断，归总控**（程序不替它挑段；越界时如实提示该改哪一段）。
export async function patchSegmentBounds(jobId, args = {}, ctx = {}) {
  // 整段上锁：与并发的 segments.json 写者（updateState / restructure / 改时长）互斥，避免"旧快照覆盖新改动"。
  return withStateLock(jobId, "segments.json", () => patchSegmentBoundsInner(jobId, args, ctx));
}
async function patchSegmentBoundsInner(jobId, args = {}, ctx = {}) {
  const startedAt = Date.now();
  const reason = String(args?.reason ?? "").trim();
  const confirmCost = args?.confirmCost === true;
  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) return { ok: false, tool: "patch_segment_bounds", error: `读不到 segments.json：${segRes.error}` };
  const list = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const index = parseSegIndex(args?.index ?? args?.segment);
  const seg = Number.isFinite(index) ? list.find((s) => Number(s?.index) === index) : null;
  if (!seg) {
    return { ok: false, tool: "patch_segment_bounds", error: `segments.json 里没有第 ${String(args?.index ?? args?.segment ?? "(空)")} 段（现有 ${list.length} 段：${list.map((s) => segLabel(s.index)).join("、")}）` };
  }
  if (!reason) return { ok: false, tool: "patch_segment_bounds", error: "必须写 reason（为什么这几句该并进这一段）——程序不替你想。" };
  const startUnit = Number(args?.startUnit ?? seg.startUnit);
  const endUnit = Number(args?.endUnit ?? seg.endUnit);
  if (!Number.isInteger(startUnit) || !Number.isInteger(endUnit) || startUnit < 1 || endUnit < startUnit) {
    return { ok: false, tool: "patch_segment_bounds", error: `startUnit/endUnit 必须构成合法整数区间（start ≥ 1、end ≥ start）；收到 ${JSON.stringify({ startUnit: args?.startUnit ?? seg.startUnit, endUnit: args?.endUnit ?? seg.endUnit })}` };
  }
  // 前后段按**排序后的相邻**取（拆段后编号是 12.1/12.2，不能再拿 index-1/index+1 当邻居）。
  const ordered = [...list].sort((a, b) => Number(a.index) - Number(b.index));
  const pos = ordered.findIndex((s) => Number(s?.index) === index);
  const prev = pos > 0 ? ordered[pos - 1] : null;
  const next = pos >= 0 && pos < ordered.length - 1 ? ordered[pos + 1] : null;
  if (prev && startUnit <= Number(prev.endUnit)) {
    return { ok: false, tool: "patch_segment_bounds", error: `不能与上一段重叠：第 ${segLabel(prev.index)} 段结束于第 ${prev.endUnit} 句，你给的 startUnit=${startUnit}。若要把缺口并进**上一段**，请改 index=${prev.index} 的 endUnit。` };
  }
  if (next && endUnit >= Number(next.startUnit)) {
    return { ok: false, tool: "patch_segment_bounds", error: `不能与下一段重叠：第 ${segLabel(next.index)} 段起于第 ${next.startUnit} 句，你给的 endUnit=${endUnit}。若要把缺口并进**下一段**，请改 index=${next.index} 的 startUnit。` };
  }
  if (Number(seg.startUnit) === startUnit && Number(seg.endUnit) === endUnit) {
    return { ok: true, tool: "patch_segment_bounds", applied: false, index, startUnit, endUnit, note: `第 ${segLabel(index)} 段本来就是第 ${startUnit}–${endUnit} 句，无需改动。` };
  }
  // 【护栏】不许用改边界把本段台词"挪给相邻段"（用户 2026-11-11 定）：
  //   台词归属是由句区间算出来的；缩减本段区间＝把原属本段的台词划到前后段，而前后段有它们自己的内容。
  //   超预算只能：①改本段时长；②restructure_segments 的 split 把本段拆成两段。
  //   本工具只允许"补缺口"（把没人认领的句子并进来）；缩减本段时若丢掉台词句，直接拒绝。
  {
    const storyRes = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
    const units = storyRes.ok ? splitSentences(storyRes.text) : [];
    const DIALOGUE_LINE = /^\s*[^：:]{1,16}[：:]\s*\S/;
    const META_SPEAKER = /^(生成时间|作品名|目标时长|剧情梗概|人物|本集结束点|本集用了哪些|关键取舍|伏笔|新增的改编提案|时长估算|画内信息)/;
    const removedDialogue = [];
    if (units.length) {
      for (let u = Number(seg.startUnit); u <= Number(seg.endUnit); u += 1) {
        if (u >= startUnit && u <= endUnit) continue; // 仍在新区间里
        const text = String(units[u - 1] || "");
        if (!DIALOGUE_LINE.test(text)) continue;
        const token = text.split(/[：:]/)[0].replace(/^[>#\-\s△▲]+/, "").trim();
        if (!token || META_SPEAKER.test(token) || token.length > 12) continue;
        removedDialogue.push({ unit: u, text: text.slice(0, 40) });
      }
    }
    if (removedDialogue.length) {
      const list = removedDialogue.slice(0, 8).map((x) => `第 ${x.unit} 句「${x.text}」`).join("；");
      const error = `不许把本段台词挪出本段：这次改动会让第 ${index} 段的 ${removedDialogue.length} 句台词（${list}）不再属于本段。`
        + `前后段有它们自己的内容，挪过去就是污染。超预算请用 restructure_segments 的 split（把本段拆成两段）；`
        + `本工具只用于补缺口（把没人认领的句子并进来），不用于缩减本段。`;
      await logEvent(jobId, {
        type: "structure", event: "patch-bounds-reject", ok: false, index,
        from: [Number(seg.startUnit), Number(seg.endUnit)], to: [startUnit, endUnit],
        removedDialogue: removedDialogue.slice(0, 12), reason,
        note: "拒绝缩减含台词的区间：台词不许跨段搬（改为拆段/改时长）",
      }).catch(() => {});
      return { ok: false, tool: "patch_segment_bounds", error, removedDialogue };
    }
  }
  // 有成本保护（与 set_segment_duration / restructure 同口径）：该段**已有成片** → 句区间变了内容就变了，
  //   成片作废要重出（有 GPU 成本）→ **默认拒绝、如实回 needsConductor**（绝不静默作废）。
  if ((await hasVideo(jobId, index)) && !confirmCost) {
    const msg = `第 ${index} 段已有成片——改句区间会让它作废、需重出（有 GPU 成本）；确认要改请带 confirmCost:true 重发`;
    await logEvent(jobId, { type: "structure", event: "patch-bounds", ok: false, index, from: [seg.startUnit, seg.endUnit], to: [startUnit, endUnit], needsConductor: true, reason });
    return { ok: true, tool: "patch_segment_bounds", applied: false, needsConductor: true, index, from: [Number(seg.startUnit), Number(seg.endUnit)], to: [startUnit, endUnit], error: msg, note: "不越权：有成本时不静默重出" };
  }
  const next_list = list.map((s) => (Number(s?.index) === index ? { ...s, startUnit, endUnit, stale: true } : s));
  await commitSegments(jobId, next_list, { by: String(ctx?.by || "conductor"), reason: `patch_segment_bounds：第 ${index} 段 ${seg.startUnit}–${seg.endUnit} → ${startUnit}–${endUnit}（${reason}）` });
  // 该段产物**如实标失效**（句区间变了 → prompt/refs/video 对不上新内容，必须重做）：写 `_invalid.json`，
  //   **不删产物**（保留证据）；下游以 `stale:true` + `_invalid.json` 为准，重做后由对应环节覆盖。
  try {
    const dir = segmentDir(jobId, index);
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(path.join(dir, "_invalid.json"), `${JSON.stringify({ reason: "句区间被 patch_segment_bounds 改动（定点补边界）", at: new Date().toISOString(), from: [Number(seg.startUnit), Number(seg.endUnit)], to: [startUnit, endUnit], by: String(ctx?.by || "conductor"), note: "该段 prompt/refs/成片已与新内容不符，需重做", reasonText: reason }, null, 2)}\n`, "utf8");
  } catch { /* 标失效失败不影响边界改动本身，日志里留痕 */ }
  await logEvent(jobId, {
    type: "structure", event: "patch-bounds", ok: true, index,
    from: [Number(seg.startUnit), Number(seg.endUnit)], to: [startUnit, endUnit],
    reason, note: "定点补边界：只动这一段；段数与其余段未变；该段产物已标失效需重做", round: ctx?.round || 0, elapsedMs: Date.now() - startedAt,
  });
  return {
    ok: true, tool: "patch_segment_bounds", applied: true, index,
    from: [Number(seg.startUnit), Number(seg.endUnit)], to: [startUnit, endUnit],
    note: `已**定点**把第 ${index} 段改成第 ${startUnit}–${endUnit} 句（段数与其余段未动）；该段产物已标失效，需重做 enrich/出图/出片。**别再整表重切**。`,
  };
}

// 「定点改段字段」（用户 2026-10-14 定）——段表**字段级**定点通道：只改某段的 mode / title / summary / scene。
//
// 为什么必须有（真事故 job-2f41bc，**5 轮改不动、反复弹确认**）：第 1 段的段表**自己矛盾**——`mode:"环境"`，
//   可同一行的 `summary` 写着"宗馨薇在远处缩进衣领避雨"。enrich 只看 `mode`（环境＝纯环境段）→ 判"无具名角色入画"
//   → 不引用女主图；qc:segment 只看 summary/原文 → 判"女主在场却没引用" → 升级。
//   **而总控没有任何工具能改这一段的 mode**（只有"改句区间 / 改时长 / 整表重切"三条路）→ 只能反复重跑 enrich
//   → 重跑还是同一个 mode → 产物一模一样 → 死循环。本工具补上这一格。
// 边界（铁律一）：程序只判**结构**（字段白名单、mode 属闭集、必须写 reason）；**"该改成什么"是内容判断，归调用方**。
export async function patchSegmentField(jobId, args = {}, ctx = {}) {
  // 整段上锁：与并发的 segments.json 写者互斥（同其它定点工具）。
  return withStateLock(jobId, "segments.json", () => patchSegmentFieldInner(jobId, args, ctx));
}
async function patchSegmentFieldInner(jobId, args = {}, ctx = {}) {
  const startedAt = Date.now();
  const reason = String(args?.reason ?? "").trim();
  const set = args?.set;
  if (!set || typeof set !== "object" || Array.isArray(set) || !Object.keys(set).length) {
    return { ok: false, tool: "patch_segment_field", error: `set 必须是**非空对象**（如 {"mode":"文戏"}）；实际 ${JSON.stringify(set ?? null)}` };
  }
  // `characters`（2026-10-21 加）：分段时漏了"只在舞台说明里被点名"的角色（例：「△老孙指着一旁的宗馨薇」），
  //   下游参考图只按 characters 取 → 人会真的不在画面里。**"该有谁"仍是内容判断**，这里只校验结构：
  //   必须是字符串数组、名字要能在 roles.json 里对上（拼错就会静默匹配不到图）。
  const FIELDS = ["mode", "title", "summary", "scene", "characters"];
  const bad = Object.keys(set).filter((k) => !FIELDS.includes(k));
  if (bad.length) return { ok: false, tool: "patch_segment_field", error: `字段不在可改集内：${bad.join("、")}（可改：${FIELDS.join(" / ")}）；句区间请走 patch_segment_bounds，整表请走 restructure_segments` };
  if (set.characters !== undefined) {
    if (!Array.isArray(set.characters) || set.characters.some((x) => typeof x !== "string" || !x.trim())) {
      return { ok: false, tool: "patch_segment_field", error: 'characters 必须是**字符串数组**（角色名逐字取自角色表）；本段没人写 []' };
    }
    const wanted = [...new Set(set.characters.map((x) => x.trim()))];
    const rolesRes = await readState(jobId, "roles.json");
    const roleList = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
    if (roleList.length) {
      const known = new Set(roleList.flatMap((r) => [r?.name, ...(Array.isArray(r?.aliases) ? r.aliases : [])]).map((x) => String(x ?? "").trim()).filter(Boolean));
      const unknown = wanted.filter((n) => !known.has(n));
      if (unknown.length) {
        return {
          ok: false, tool: "patch_segment_field",
          error: `characters 里的「${unknown.join("、")}」在角色表里找不到（逐字对不上 → 参考图会匹配不到）。角色表现有：${[...known].join("、")}`,
        };
      }
    }
    set.characters = wanted;
  }
  if (!reason) return { ok: false, tool: "patch_segment_field", error: "必须写 reason（为什么改这一段这个字段）——程序不替你想。" };
  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) return { ok: false, tool: "patch_segment_field", error: `读不到 segments.json：${segRes.error}` };
  const list = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const index = parseSegIndex(args?.index ?? args?.segment);
  const seg = Number.isFinite(index) ? list.find((s) => Number(s?.index) === index) : null;
  if (!seg) return { ok: false, tool: "patch_segment_field", error: `segments.json 里没有第 ${String(args?.index ?? args?.segment ?? "(空)")} 段（现有 ${list.length} 段：${list.map((s) => segLabel(s.index)).join("、")}）` };
  if (set.mode !== undefined && !SEGMENT_MODES.includes(String(set.mode).trim())) {
    return { ok: false, tool: "patch_segment_field", error: `mode 必须是 ${SEGMENT_MODES.join("/")} 之一；收到「${set.mode}」` };
  }
  const changes = [];
  for (const k of Object.keys(set)) {
    const from = seg[k] ?? null;
    const to = typeof set[k] === "string" ? set[k].trim() : set[k];
    const same = Array.isArray(from) || Array.isArray(to)
      ? JSON.stringify(from) === JSON.stringify(to)
      : String(from ?? "") === String(to ?? "");
    if (same) continue;
    changes.push({ field: k, from, to });
  }
  if (!changes.length) return { ok: true, tool: "patch_segment_field", applied: false, index, note: `第 ${index} 段这些字段本来就等于要改的值，无需改动。` };
  // 改 mode/scene/**characters** 会让该段的 prompt/refs 需**重做**（enrich 按 mode 挂专项技能、按场景取基准、
  // 按 characters 取角色参考图）；title/summary 只是展示字段。
  const invalidates = changes.some((c) => c.field === "mode" || c.field === "scene" || c.field === "characters");
  if (invalidates && (await hasVideo(jobId, index)) && args?.confirmCost !== true) {
    return {
      ok: true, tool: "patch_segment_field", applied: false, needsConductor: true, index, changes,
      error: `第 ${index} 段已有成片——改 ${changes.map((c) => c.field).join("/")} 会让它作废、需重出（有 GPU 成本）；确认要改请带 confirmCost:true 重发`,
      note: "不越权：有成本时不静默重出",
    };
  }
  const patch = Object.fromEntries(changes.map((c) => [c.field, c.to]));
  const next = list.map((s) => (Number(s?.index) === index ? { ...s, ...patch, ...(invalidates ? { stale: true } : {}) } : s));
  await commitSegments(jobId, next, { by: String(ctx?.by || "conductor"), reason: `patch_segment_field：第 ${index} 段 ${changes.map((c) => c.field).join("/")}` });
  if (invalidates) {
    try {
      const dir = segmentDir(jobId, index);
      await fs.mkdir(dir, { recursive: true });
      await fs.writeFile(path.join(dir, "_invalid.json"), `${JSON.stringify({ reason: `段字段被 patch_segment_field 改动（${changes.map((c) => c.field).join("/")}）`, at: new Date().toISOString(), changes, by: String(ctx?.by || "conductor"), note: "该段 prompt/refs 需按新字段重做", reasonText: reason }, null, 2)}\n`, "utf8");
      // **场景变了 → 位置关系图必须重渲**（2026-11-01 实障：只改 segments.json 的 scene，
      //   `position-map.png` 还是旧场景那张；16/17 段"改了场景名、图和参考图还是走廊"就是这样来的）。
      if (changes.some((c) => c.field === "scene")) {
        for (const f of ["position-map.png", "position-map.json"]) {
          await fs.rm(path.join(dir, f), { force: true }).catch(() => {});
        }
      }
    } catch { /* 标失效失败不影响字段改动本身，日志里留痕 */ }
  }
  await logEvent(jobId, {
    type: "structure", event: "patch-segment-field", ok: true, index, changes, invalidates, reason,
    round: ctx?.round || 0, elapsedMs: Date.now() - startedAt,
  });
  return {
    ok: true, tool: "patch_segment_field", applied: true, index, changes, invalidates,
    note: `已**定点**改第 ${index} 段：${changes.map((c) => `${c.field}: ${c.from} → ${c.to}`).join("；")}`
      + `（段数 / 句区间 / 段身份 segId **一律未动**）`
      + (invalidates ? "；该段产物已标失效，需重做 enrich（按新字段）。" : "（仅展示字段，产物不动）。"),
  };
}

export async function setSegmentDuration(jobId, args = {}, ctx = {}) {
  // 整段上锁：同 patch_segment_bounds——与并发的 segments.json 写者互斥，避免丢改动。
  return withStateLock(jobId, "segments.json", () => setSegmentDurationInner(jobId, args, ctx));
}
async function setSegmentDurationInner(jobId, args = {}, ctx = {}) {
  const startedAt = Date.now();
  const reason = String(args?.reason ?? "").trim();
  const confirmCost = args?.confirmCost === true;
  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) return { ok: false, tool: "set_segment_duration", error: `读不到 segments.json：${segRes.error}` };
  const list = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const index = parseSegIndex(args?.index ?? args?.segment);
  const seg = Number.isFinite(index) ? list.find((s) => Number(s?.index) === index) : null;
  if (!seg) {
    return { ok: false, tool: "set_segment_duration", error: `segments.json 里没有第 ${String(args?.index ?? "(空)")} 段（现有 ${list.length} 段：${list.map((s) => segLabel(s.index)).join("、")}）` };
  }
  if (!reason) return { ok: false, tool: "set_segment_duration", error: "必须写 reason（为什么非改这段时长不可）——程序不替你想。" };
  const seconds = Number(args?.seconds);
  if (!Number.isInteger(seconds) || seconds < 4 || seconds > 15) {
    return { ok: false, tool: "set_segment_duration", error: `seconds 必须是 4~15 的**整数**（H3 单段硬规格），收到 ${JSON.stringify(args?.seconds ?? null)}` };
  }
  const oldSeconds = Number(seg.estSeconds) || 0;
  if (oldSeconds === seconds) {
    return { ok: true, tool: "set_segment_duration", applied: false, index, seconds, note: `第 ${index} 段本来就写着 ${seconds} 秒，无需改动。` };
  }
  if ((await hasVideo(jobId, index)) && !confirmCost) {
    const msg = `第 ${index} 段已有成片（正片或草稿档）——改时长会让它作废、需重出（有 GPU 成本），如实回给你裁决；确认要改请带 confirmCost:true 重发`;
    await logEvent(jobId, { type: "structure", event: "duration", ok: false, index, from: oldSeconds, to: seconds, needsConductor: true, reason });
    return {
      ok: true, tool: "set_segment_duration", applied: false, needsConductor: true, index,
      from: oldSeconds, to: seconds, error: msg, note: "不越权：有成本时不静默重出",
    };
  }
  const next = list.map((s) => (Number(s?.index) === index ? { ...s, estSeconds: seconds } : s));
  await writeState(jobId, "segments.json", { ...segRes.data, segments: next });
  const oldBudget = Math.round(oldSeconds * DIALOGUE_RATE);
  const newBudget = Math.round(seconds * DIALOGUE_RATE);
  await logEvent(jobId, {
    type: "structure", event: "duration", ok: true, index, from: oldSeconds, to: seconds,
    oldBudget, newBudget, reason, round: ctx?.round || 0, elapsedMs: Date.now() - startedAt,
  });
  return {
    ok: true, tool: "set_segment_duration", applied: true, index,
    from: oldSeconds, to: seconds,
    oldDialogueBudget: oldBudget, newDialogueBudget: newBudget,
    summary: `第 ${index} 段时长 ${oldSeconds} → ${seconds} 秒；对应台词预算 ${oldBudget} → ${newBudget} 字（每秒 2 字；画外音同样计入）。`
      + `该段提示词与台词承载**按新预算重判**：超了就拆段（让 enrich 重做该段；**不许把台词挪到相邻段**），不超就可用；若它已有成片，请按新时长重出。`,
    startedAt, elapsedMs: Date.now() - startedAt,
  };
}
