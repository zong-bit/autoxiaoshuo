// 段的**稳定身份**（segId）与**落盘护栏**（**唯一一份实现**）——
//
// 事故背景（必须理解，2026-10-09）：真实任务 job-d10743 里，段1 的 segments/1/prompt.h3.txt 里躺着段5/6 的台词
//   （13 行 <d>、去标点 340 字），并且段1 的正片就是拿它出的；而段1 的编号历史上从没变过
//   （四次重组的 fromTo 都是 1→1）。→ 问题不在"编号位移"，而在**此前没有任何一道校验**：写盘只看调用参数，
//   "内容是谁的"没人问。本文件提供两样东西堵这个口子（**只判结构，不判内容**）：
//     ① 段身份 segId：建段时生成、永不改变；编号只用于显示/排序，可随重组位移。旧数据没有 segId 时**按编号当身份**（legacy），
//        兼容不崩；也可调 ensureSegmentIds **就地补写**并如实记录这次补写。
//     ② 落盘护栏 guardSegmentWrite：写任何 segments/<n>/ 产物前，核对"目标段 == 产物来源段"（比 segId + 句子区间）。
// 铁律：这里一律**只比结构**（身份/编号/区间），**从不判内容好坏**；不符就**如实拒绝**（不静默、不自动删、不假装成功）。
//   （`_sig.json` 产物签名已于 2026-10-27 删除：只写不读，没有任何生产读取方。）
import { newSegId, isSegId } from "./paths.js";
import { readState, writeState } from "./state.js";
import { logEvent, nowIso } from "./log.js";
import { extractH3Dialogue } from "./sentences.js";

// ───────── ① 段身份 ─────────

// 就地给缺 segId 的段补一个稳定 id（**落盘 + 如实记录这次补写**；不改编号、不改区间）。
// 为什么允许补写：旧任务数据（job-d10743 那个年代）根本没有 segId 概念；不补的话"身份"永远只能是编号，
// 一重组就断。补写是**可追溯的结构动作**，所以必须落一条日志（assign/何时/给了哪些段）。
export async function ensureSegmentIds(jobId, opts = {}) {
  const persist = opts.persist !== false;
  const res = await readState(jobId, "segments.json");
  if (!res.ok) return { ok: false, error: `读不到 segments.json：${res.error}` };
  const list = Array.isArray(res.data?.segments) ? res.data.segments : [];
  const assigned = [];
  const next = list.map((s) => {
    const id = String(s?.segId || "").trim();
    if (id) return s;
    const segId = newSegId();
    assigned.push({ index: Number(s?.index), segId });
    return { ...s, segId };
  });
  if (!assigned.length) return { ok: true, changed: false, assigned: [], segments: next };
  if (!persist) return { ok: true, changed: true, assigned, segments: next, persisted: false };
  await writeState(jobId, "segments.json", { ...res.data, segments: next });
  await logEvent(jobId, {
    type: "segment-identity", phase: "backfill", assigned,
    ...(opts.at ? { callerAt: String(opts.at) } : {}), // 不传空 at（会把 logEvent 的真实时间戳冲掉）
    note: `旧任务数据没有段身份 segId：就地为 ${assigned.length} 段补写稳定 id 并落盘（如实记录本次补写；编号与句子区间原样不动）`,
  });
  return { ok: true, changed: true, assigned, segments: next, persisted: true };
}

// 给一批**新分段结果**分配 segId（唯一实现）：
//   · 已带 segId 的条目 → 沿用；
//   · 与某旧段**句子区间逐字相同**（startUnit/endUnit 都相等）且该旧段 id 未被占用 → 沿用旧段 id
//     （重跑分段 agent 时，没变的段保持身份稳定；变了的段视为新段、发新 id）；
//   · 其余 → 发新 id。
export function assignSegmentIds(prevSegments, newSegments) {
  const byRange = new Map();
  for (const s of prevSegments || []) {
    const id = String(s?.segId || "").trim();
    if (id) byRange.set(`${Number(s?.startUnit)}-${Number(s?.endUnit)}`, id);
  }
  const used = new Set();
  return (newSegments || []).map((s) => {
    const own = String(s?.segId || "").trim();
    if (own) { used.add(own); return { ...s, segId: own }; }
    const reuse = byRange.get(`${Number(s?.startUnit)}-${Number(s?.endUnit)}`);
    if (reuse && !used.has(reuse)) { used.add(reuse); return { ...s, segId: reuse }; }
    const segId = newSegId();
    used.add(segId);
    return { ...s, segId };
  });
}

// 读某段的身份（**只读**）：segId 缺失时按**编号**当身份用（legacy=true），**不崩、不写盘**。
export async function resolveSegmentIdentity(jobId, index) {
  const n = Number(index);
  const res = await readState(jobId, "segments.json");
  if (!res.ok) return { ok: false, segId: "", legacy: false, entry: null, error: `读不到 segments.json：${res.error}` };
  const list = Array.isArray(res.data?.segments) ? res.data.segments : [];
  const entry = list.find((s) => Number(s?.index) === n) || null;
  if (!entry) return { ok: false, segId: "", legacy: false, entry: null, error: `segments.json 里没有第 ${n} 段` };
  const segId = String(entry.segId || "").trim();
  return { ok: true, segId: segId || String(n), legacy: !segId, entry };
}

// 取某段的**身份快照**（写产物前先存一份，写盘时用它跟"当前段"比）——只含结构字段。
export async function readSegmentSnapshot(jobId, index) {
  const id = await resolveSegmentIdentity(jobId, index);
  if (!id.ok) return { ok: false, error: id.error, snapshot: null };
  return {
    ok: true,
    snapshot: {
      segId: String(id.entry?.segId || "").trim(),
      index: Number(id.entry?.index),
      startUnit: Number(id.entry?.startUnit),
      endUnit: Number(id.entry?.endUnit),
    },
  };
}

// ───────── ② 落盘护栏 ─────────
// 写任何 segments/<n>/ 产物**之前**调用：核对"目标段 == 产物来源段"。
// expected＝生成该产物时该段的身份快照 { segId?, startUnit, endUnit }（可由 readSegmentSnapshot 或生成流程里的 seg 得到）。
// 不符 → 返回 ok:false、**如实记日志（from/to 都记）**，调用方据此拒绝写盘。**这里不做任何内容判断。**
export async function guardSegmentWrite({ jobId, index, expected = {}, logType = "segment-guard", at = "" } = {}) {
  const n = Number(index);
  const from = {
    segId: String(expected?.segId || ""),
    startUnit: Number(expected?.startUnit),
    endUnit: Number(expected?.endUnit),
  };
  const res = await readState(jobId, "segments.json");
  const list = res.ok && Array.isArray(res.data?.segments) ? res.data.segments : null;
  // 注：日志的 at 一律由 logEvent 打（不能传空 at 把真实时间戳冲掉）。
  const caller = at ? { callerAt: at } : {};
  if (!list) {
    const error = `落盘护栏：写盘前读不到 segments.json（${res.error || "无 segments 数组"}）——本次产物不落盘`;
    await logEvent(jobId, { type: logType, phase: "guard", segment: n, ok: false, error, from, to: null, ...caller });
    return { ok: false, error, from, to: null };
  }
  const now = list.find((s) => Number(s?.index) === n) || null;
  if (!now) {
    const error = `落盘护栏：第 ${n} 段在写盘前已不存在（可能刚被重组/删除）——本次产物不落盘`;
    await logEvent(jobId, { type: logType, phase: "guard", segment: n, ok: false, error, from, to: null, ...caller });
    return { ok: false, missing: true, error, from, to: null };
  }
  const to = { segId: String(now.segId || ""), startUnit: Number(now.startUnit), endUnit: Number(now.endUnit) };
  // 身份只比**两个都像 segId** 时才算（旧数据按编号当身份不参与身份比对，避免 legacy↔real 误报）。
  const identityChanged = isSegId(from.segId) && isSegId(to.segId) && from.segId !== to.segId;
  // 区间比对只在**两侧都给了有限数**时才判（缺区间时无从比对——不把"没给"当成"变了"，避免误拒）。
  const rangeFinite = Number.isFinite(from.startUnit) && Number.isFinite(from.endUnit) && Number.isFinite(to.startUnit) && Number.isFinite(to.endUnit);
  const rangeChanged = rangeFinite && (from.startUnit !== to.startUnit || from.endUnit !== to.endUnit);
  if (identityChanged || rangeChanged) {
    const bits = [];
    if (identityChanged) bits.push(`段身份变了（生成时 ${from.segId}，现在 ${to.segId}）`);
    if (rangeChanged) bits.push(`句子区间变了（生成时 ${from.startUnit}–${from.endUnit}，现在 ${to.startUnit}–${to.endUnit}）`);
    const error = `落盘护栏：第 ${n} 段${bits.join("；")}——这份产物是按旧段写的，不落盘（如实报，需按当前段重做）`;
    await logEvent(jobId, { type: logType, phase: "guard", segment: n, ok: false, error, from, to, ...caller });
    return { ok: false, mismatch: true, error, from, to };
  }
  return { ok: true, segId: to.segId || from.segId, from, to };
}

// ───────── ④ 台词归属护栏 ─────────
// 用户 2026-10-26 实障（job-071402）：分段从 2 段重切成 3 段后，qc:segment 在 03:01 改第 2 段时，
//   把**属于第 3 段**的台词「这是哪儿？」写进了第 2 段（第 2 段原句区间 14–16 里根本没有这句），
//   总控随后判"同一句话会念两遍"，但第 2 段已被确认卡锁住 → 只能停下来问人。
// 口径（只做逐字比对，不判内容好坏）：dialogue.json 是**台词归属的唯一权威**（分段后由 dialogue 环节按段给出）。
//   · 提示词里的 `<d>…</d>` 若只属于别的段 → 越界（告诉它属于第几段）；
//   · 哪一段都没有 → 原文里没有这句（也拦，避免模型自造台词）；
//   · 本段有、但 `drop:true`（已标记不念）→ 也拦。
export async function dialogueScopeIssues(jobId, index, promptText) {
  const n = Number(index);
  const dlg = await readState(jobId, "dialogue.json").catch(() => ({ ok: false }));
  if (!dlg.ok) return { ok: true, checked: false, issues: [], note: "读不到 dialogue.json：无法比对台词归属（如实跳过，不假装通过）" };
  const segs = Array.isArray(dlg.data?.segments) ? dlg.data.segments : [];
  // 归一化：去掉 [Chinese] 前缀、空白，**以及标点**。
  //   为什么连标点一起去掉（2026-11-08 实障）：分镜师把「我这是怎么了？我，我到底是谁？」写成
  //   「我这是怎么了？。我，我到底是谁？」（多一个句号）→ 逐字比对判"dialogue.json 里没有这句"，
  //   整段提示词落不了盘、总控反复重试。标点差异不是"念了别的段的台词"，不该按越界拦。
  const norm = (t) => String(t || "")
    .replace(/^\s*\[Chinese\]\s*/i, "")
    .replace(/[\s。，、！？；：…—·,.!?;:~"“”'‘’（）()【】\[\]《》<>「」『』\-]/g, "")
    .trim();
  const owner = new Map();   // 台词 → 出现它的所有段号
  const dropped = new Set(); // 被标记 drop 的台词
  const mine = new Set();    // 本段可念的台词
  const mineLines = [];      // 本段可念的整行（归一化）——用来认"长句被切开写"的情况
  const mineDroppedLines = []; // 本段标了 drop 的整行
  const otherLines = [];     // 其它段的整行
  for (const s of segs) {
    const si = Number(s?.index);
    for (const line of (Array.isArray(s?.lines) ? s.lines : [])) {
      const t = norm(line?.text);
      if (!t) continue;
      if (!owner.has(t)) owner.set(t, new Set());
      owner.get(t).add(si);
      if (line?.drop === true) dropped.add(t);
      else if (si === n) mine.add(t);
      if (si === n) (line?.drop === true ? mineDroppedLines : mineLines).push(t);
      else otherLines.push(t);
    }
  }
  const { texts } = extractH3Dialogue(promptText);
  const issues = [];
  const seen = new Set();
  for (const raw of texts) {
    const t = norm(raw);
    if (!t || seen.has(t)) continue;
    seen.add(t);
    if (mine.has(t)) continue;
    // **长句被切成几段写**（结构，不判内容）：H3 提示词里的 `<d>` 是按镜/按逗号切的，
    //   而 dialogue.json 存的是整句。只要写出来的这句是**本段某条整行的连续子串**，就算归属正确。
    //   （2026-10-27 实障：第 13 段「我这是怎么了？我，我到底是谁？」被切成两句写；
    //     dialogue.json 里同一句还残留了第 1 段的一份 → 用"别的段也有就拒绝"会误杀。）
    if (t.length >= 4 && mineLines.some((L) => L.includes(t))) continue;
    // **反过来也认：把本段相邻的两句合成一行写**（「有人来了。」+「先躲起来。」→「有人来了。先躲起来。」）。
    //   以前只认"长句被切开"，合成一句时逐字比对判"dialogue.json 里没有这句" → 整段提示词落不了盘
    //   （2026-11-18 实障：第 8 段连续失败）。判据仍是结构：写出来的这句能被本段台词整行**拼满**，
    //   没有夹带别的段的词。
    if (t.length >= 4) {
      let rest = t;
      for (let guard = 0; guard < 8; guard += 1) {
        const hit = mineLines.filter((L) => L && rest.includes(L)).sort((a, b) => b.length - a.length)[0];
        if (!hit) break;
        rest = rest.split(hit).join("");
      }
      if (rest.length === 0) continue;
    }
    const owners = owner.get(t) ? [...owner.get(t)].sort((a, b) => a - b) : [];
    if (dropped.has(t) && owners.includes(n)) {
      issues.push({ text: String(raw).trim(), belongsTo: owners, reason: `这句台词在本段已标记为不念（drop），不许写进提示词` });
    } else if (mineDroppedLines.some((L) => L.includes(t)) && !mineLines.some((L) => L.includes(t)) && !otherLines.some((L) => L.includes(t))) {
      issues.push({ text: String(raw).trim(), belongsTo: [n], reason: `这句台词在本段已标记为不念（drop），不许写进提示词` });
    } else if (owners.length) {
      issues.push({ text: String(raw).trim(), belongsTo: owners, reason: `这句台词属于第 ${owners.join("/")} 段，不是第 ${n} 段` });
    } else {
      issues.push({ text: String(raw).trim(), belongsTo: [], reason: `dialogue.json 里没有任何段有这句台词（不是本段的台词）` });
    }
  }
  return { ok: issues.length === 0, checked: true, issues, note: issues.length ? "" : "台词归属与 dialogue.json 一致" };
}

// 落盘前调用：越界就返回 { ok:false, error }（调用方不许落盘，如实回报）。
export async function assertDialogueScope(jobId, index, promptText) {
  const res = await dialogueScopeIssues(jobId, index, promptText).catch((error) => ({ ok: true, checked: false, issues: [], note: String(error?.message || error) }));
  if (res.ok) return res;
  const list = res.issues.map((x) => `「${x.text}」${x.reason}`).join("；");
  return {
    ok: false, checked: res.checked, issues: res.issues,
    error: `台词越界（第 ${index} 段）：${list}。台词归属以 dialogue.json 为准——本段只能写本段的台词；`
      + `若确实要挪到本段，先让总控改台词归属（或在卡上点「要求改」说明），不要在这里硬写。`,
  };
}
