// 台词归属的**程序化对账**（唯一实现；用户 2026-10-26：「要去解决根本问题」）。
//
// 为什么需要（job-071402 实障 01:01→03:01）：
//   dialogue.json 的归属是 dialogue agent 出一版就存着的东西。分段后来被重切（2 段→3 段），
//   而 cycle 的"补归属"只看"文件里有没有本段"，有就跳过 → 归属永远停在旧分段；
//   于是 enrich / qc 拿到的是**旧归属**，把第 3 段的台词写进了第 2 段。
// 口径（只做结构，不改任何台词文本）：
//   · 一句台词能在原文里**唯一定位**到第 N 句 → 归属＝包含第 N 句的段（当前 segments.json 为准）；
//   · 找不到 / 多处命中 → 结构上不唯一，不动（程序不猜）；
//   · 落在**所有已有段之外**（后面的原文还没切）→ 留在原段不动（等它切出来再对账）。
// 台词文本、说话人、是否念（drop）、镜号一律原样保留，只换"它挂在哪一段"。
import { readTextState, readState, writeState } from "./state.js";
import { splitSentences } from "./sentences.js";
import { listSegments } from "./segmentStructure.js";
import { logEvent } from "./log.js";
import { logIssue } from "./issues.js";
import crypto from "node:crypto";

const norm = (t) => String(t || "").replace(/[\s。，、！？；：""''…—－\-.,!?;:（）()《》〈〉「」『』【】"]/g, "");
// 台账指纹（同一批内容只记一次）。
const fp = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 12);
// 台词表**结构签名**（只取"归属 + 台词行 + 语义字段"，不含 builtAt）：
//   用来判断"这次重建会不会产出与盘上一模一样的结果"——一样就跳过重建（用户 2026-11-11：
//   实测同一份材料被准备链重建 1699 次，内容一个字没变，全是 mtime 变化触发的白干）。
const tableStructureSig = (rows) => fp(JSON.stringify((Array.isArray(rows) ? rows : []).map((r) => [
  Number(r?.index),
  (Array.isArray(r?.lines) ? r.lines : []).map((l) => [
    String(l?.text || ""), String(l?.speaker || ""), String(l?.mode || ""),
    l?.drop === true, l?.shot == null ? null : Number(l.shot),
  ]),
])));

// 在原文的句序列里定位一句台词（**唯一才返回**，否则 null、不猜）。
//   2026-11-05 修两处判据缺陷（用户「程序不可能 100% 正确」→ 修完仍保留模型复核）：
//   ① **台词行优先**：以前在"所有句子"里找，动作句也会抢命中——实测「往右。」同时出现在
//      「脑海中的声音：往右。」和「△她转身往右。」→ 判成"多处命中"直接放弃。现在先只在
//      **台词行**（`说话人：…` 开头）里找，找不到才退回所有句子；
//   ② **跨句拼接**：台词被句号/问号切成 2–3 句时（「抓住她！跑不了！」＝原文第 117、118 两句），
//      以前只按单句找、子句回退又过滤 <4 字 → 永远 0 命中。现在先拼连续 2–3 句再比。
//   仍然坚持"唯一才用"：多处命中就返回 null，交给模型复核/总控，不猜。
const DIALOGUE_LINE = /^[^：:]{1,12}[：:]/;
const hitsOf = (arr, predicate) => {
  const out = [];
  arr.forEach((u, i) => { if (predicate(String(u))) out.push(i + 1); });
  return out;
};
const unique = (arr) => (arr.length === 1 ? arr[0] : null);

export function locateInUnits(rawUnits, key) {
  if (!key || !Array.isArray(rawUnits) || !rawUnits.length) return null;
  const raw = String(key).trim();
  const flat = norm(raw);
  // ① 台词行优先（原样，保留标点）
  const dlgHits = hitsOf(rawUnits, (u) => DIALOGUE_LINE.test(u.trim()) && u.includes(raw));
  if (dlgHits.length === 1) return dlgHits[0];
  if (dlgHits.length > 1) return null;
  // ② 任意句原样唯一命中
  const h2 = hitsOf(rawUnits, (u) => u.includes(raw));
  if (h2.length === 1) return h2[0];
  if (h2.length > 1) return null;
  // ③ 去标点后单句唯一命中（台词与原文只差标点）
  if (flat) {
    const h3 = hitsOf(rawUnits, (u) => norm(u).includes(flat));
    if (h3.length === 1) return h3[0];
    if (h3.length > 1) return null;
  }
  // ④ 跨句拼接：连续 2–3 句（"抓住她！跑不了！"＝两句）
  for (const span of [2, 3]) {
    const hits = [];
    for (let i = 0; i + span <= rawUnits.length; i += 1) {
      const joined = rawUnits.slice(i, i + span).join("");
      if (joined.includes(raw) || (flat && norm(joined).includes(flat))) hits.push(i + 1);
    }
    if (hits.length === 1) return hits[0];
    if (hits.length > 1) return null;
  }
  // ⑤ 子句回退（≥3 字，唯一才用；短句"好。"这类不靠它）
  const clauses = raw.split(/[。！？!?…；;]/).map((x) => x.trim()).filter((x) => x.length >= 3)
    .sort((a, c) => c.length - a.length);
  for (const c of clauses) {
    const hit = unique(hitsOf(rawUnits, (u) => u.includes(c)));
    if (hit) return hit;
  }
  return null;
}

// **台词表的程序化产出**（用户 2026-11-05：「有归属的情况下程序是否就可以准确判断」→ 可以，那就让程序建表）。
//   为什么换掉"模型出整表"：整表重出＝每补一段就重采样一次全片，模型会重排段号/合并段/截断，
//   实测三连败（82 处错位 → 整段并空 → 无输出）。而"哪句台词属于哪一段"是**可算的**：
//     script.json 里 `kind:"dialogue"` 的 beat 已经带 `speaker`（剧本阶段就判过，实测 51/51、77/77 都有归属）；
//     把 beat 文本在 story.txt 里唯一定位到第 N 句 → N 落在哪段（segments.json 的 startUnit/endUnit）。
//   程序**只建结构**：text / speaker / 段号。语义字段（mode/drop/shot/voice）按"同段 + 同文本"从旧表**继承**，
//   没有就给默认（mode=speech、drop=false）——那些才需要模型判断，不该每轮重采样。
//   定位不到的 beat **不进表**，如实进 `unassigned`（不猜、不丢）：可能是原文改写，或还没切到那一段。
export async function buildDialogueTable(jobId, { by = "cycle", force = false } = {}) {
  const [story, segs, scriptRes, dlg] = await Promise.all([
    readTextState(jobId, "story.txt").catch(() => ({ ok: false })),
    listSegments(jobId).catch(() => []),
    readState(jobId, "script.json").catch(() => ({ ok: false })),
    readState(jobId, "dialogue.json").catch(() => ({ ok: false })),
  ]);
  if (!story.ok || !String(story.text || "").trim()) return { ok: false, error: "没有 story.txt，无法建台词表" };
  if (!Array.isArray(segs) || !segs.length) return { ok: false, error: "还没有分段，无法建台词表" };
  if (!scriptRes.ok || !Array.isArray(scriptRes.data?.scenes)) return { ok: false, error: "没有 script.json（台词归属在剧本阶段定），无法建表" };

  const beats = [];
  for (const sc of scriptRes.data.scenes) {
    for (const b of (Array.isArray(sc?.beats) ? sc.beats : [])) {
      if (String(b?.kind || "").trim() !== "dialogue") continue;
      if (!String(b?.text || "").trim()) continue;
      beats.push(b);
    }
  }
  const rawUnits = splitSentences(story.text);

  // ── 台词行的**主来源＝原文**（用户 2026-11-05 挖到根因后定）──
  //   以前只认 script.json 的 dialogue beat：剧本按场次分批映射，多个场次被写成同一地点名时，
  //   合并会把前一批整场覆盖掉（实测 job-670b5a：1-2 过道争执的 20 多句被 1-3 覆盖），台词表就跟着空。
  //   而原文里的台词行本身就带说话人（`说话人：台词`），可以直接建表——这才是"台词"的事实来源；
  //   script.json 只用来补**规范说话人**与语义字段（口型模式等），漏了也不影响台词表完整。
  const SPEAKER_RE = /^\s*([^：:]{1,16})[：:]\s*(.+)$/;
  const META_SPEAKER = /^(生成时间|作品名|目标时长|剧情梗概|人物|本集结束点|本集用了哪些.*|关键取舍.*|伏笔|新增的改编提案|时长估算.*|画内信息)$/;
  const aliasToName = new Map();
  const voiceOnlyNames = new Set();
  const rolesRes = await readState(jobId, "roles.json").catch(() => ({ ok: false }));
  {
    const chars = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
    for (const r of chars) {
      const n = String(r?.name || "").trim();
      if (!n) continue;
      aliasToName.set(n, n);
      if (r?.voiceOnly === true) voiceOnlyNames.add(n);
      for (const a of (Array.isArray(r?.aliases) ? r.aliases : [])) {
        const s = String(a || "").trim();
        if (s) aliasToName.set(s, n);
      }
    }
  }
  // **材料没变就不重建**（用户 2026-11-11）：输入＝原文 + 段边界 + 剧本 + 角色；输出＝盘上台词表的结构。
  //   两者都与上次落盘的签名一致 → 重建只会写出同样的内容（白烧一次整表 + 可能触发复核调用）。
  let buildInputSig = "";
  {
    buildInputSig = fp(JSON.stringify({
      story: String(story.text || ""),
      segs: (segs || []).map((s) => [Number(s.index), Number(s.startUnit), Number(s.endUnit), String(s.scene || "")]),
      script: scriptRes.data,
      roles: rolesRes.ok ? rolesRes.data : null,
    }));
    const sig = `${buildInputSig}|${tableStructureSig(dlg.ok ? dlg.data?.segments : [])}`;
    const marker = await readState(jobId, "dialogue-build.json").catch(() => ({ ok: false }));
    if (!force && marker.ok && String(marker.data?.sig || "") === sig) {
      const rows = dlg.ok && Array.isArray(dlg.data?.segments) ? dlg.data.segments : [];
      const total = rows.reduce((n, r) => n + (Array.isArray(r?.lines) ? r.lines.length : 0), 0);
      return {
        ok: true, skipped: true, lines: total, beats: beats.length, storyLines: 0,
        pending: [], unassigned: [], duplicates: [], segments: rows,
      };
    }
  }
  // 说话人规范化：`OS（宗馨薇）`→宗馨薇、`壮硕男人（拆件工甲）`→壮硕男人、别名（脑海中的声音）→正式名（观澜）。
  const resolveSpeaker = (raw) => {
    const s = String(raw || "").trim();
    const os = s.match(/^OS\s*[（(]([^）)]+)[）)]$/i);
    const base = (os ? os[1] : s.replace(/[（(][^）)]*[）)]/g, "")).trim();
    return aliasToName.get(base) || base || s;
  };
  // **口型模式不能合并**（用户 2026-11-05 指出）：`OS（宗馨薇）` 是**心声**（嘴唇不动），
  //   `宗馨薇：…` 是**开口说话**（要口型），`脑海中的声音`（voiceOnly 角色）是**画外音**——
  //   说话人名字可以归一成同一个角色，但 mode 必须保留 speech / inner / off 的差别。
  const normalizeMode = (m) => {
    const s = String(m || "").trim().toLowerCase();
    return ["speech", "inner", "off"].includes(s) ? s : "";
  };
  const inferMode = (rawToken) => {
    if (/^OS\s*[（(]/i.test(String(rawToken || "").trim())) return "inner";
    return voiceOnlyNames.has(resolveSpeaker(rawToken)) ? "off" : "speech";
  };
  const storyRows = [];
  rawUnits.forEach((u, i) => {
    const m = String(u).match(SPEAKER_RE);
    if (!m) return;
    const rawToken = m[1].trim();
    const text = m[2].trim();
    if (!rawToken || !text) return;
    // 元信息行（`> 生成时间：…`、`- 伏笔：…`）与动作行（`△画内信息：…`）不是台词。
    if (/^[>#\-△▲]/.test(rawToken)) return;
    const token = rawToken.replace(/^[>#\-\s]+/, "").trim();
    if (!token || META_SPEAKER.test(token) || token.length > 12) return;
    storyRows.push({ unit: i + 1, text, speakerRaw: rawToken, mode: inferMode(rawToken) });
  });

  const prev = dlg.ok && dlg.data && typeof dlg.data === "object" ? dlg.data : {};
  // 旧表的语义字段：按 `${段号}|${规范化文本}` 索引，继承 mode/drop/shot。
  const prevLines = new Map();
  for (const row of (Array.isArray(prev.segments) ? prev.segments : [])) {
    for (const line of (Array.isArray(row?.lines) ? row.lines : [])) {
      prevLines.set(`${Number(row.index)}|${norm(line?.text)}`, line);
    }
  }
  const table = new Map(segs.map((s) => [Number(s.index), []]));
  const unassigned = [];
  const pending = [];
  const duplicates = [];
  // 段内去重键：同一段里"同一说话人 + 同一句"只留一条。
  //   为什么需要（2026-11-05 实障 job-ba8b67）：script.json 里同一段剧情被两个场次名各收了一遍
  //   （停尸场 / 逃亡选择场，25 条对白逐条相同）→ 程序建表会把同一句写两遍，成片里演员把同一句说两遍。
  //   去重只删**完全相同**的重复，并把重复如实上报（不替人判断该删哪一场）。
  const seen = new Set();

  // ① script 的 beat 先走（它带规范说话人/口型模式）：能对上原文台词行的，用**原文的文本与句号**；
  // ② 原文里有、script 里漏掉的台词行，**直接补进来**（不再依赖模型整表重出）。
  const storyByNorm = new Map();
  const storyRowByUnit = new Map();
  for (const r of storyRows) {
    const k = norm(r.text);
    if (k) {
      if (!storyByNorm.has(k)) storyByNorm.set(k, []);
      storyByNorm.get(k).push(r);
    }
    if (!storyRowByUnit.has(r.unit)) storyRowByUnit.set(r.unit, r);
  }
  const used = new Set();
  const rows = [];
  for (const b of beats) {
    const text = String(b.text).trim();
    const speaker = resolveSpeaker(b.speaker || "");
    const cand = (storyByNorm.get(norm(text)) || []).find((r) => !used.has(r));
    if (cand) {
      used.add(cand);
      rows.push({
        unit: cand.unit, text: cand.text, speaker: speaker || resolveSpeaker(cand.speakerRaw),
        // 剧本的 mode 是定稿（speech/inner/off）；剧本没写才用原文行推断的 mode。
        mode: normalizeMode(b.mode) || cand.mode,
      });
      continue;
    }
    const hit = locateInUnits(rawUnits, text);
    if (!hit) {
      unassigned.push({ text, speaker, reason: "在原文里定位不到或不唯一（多处命中／被改写）" });
      continue;
    }
    // **跨句 beat 不要和原文台词行重复**（2026-11-05 实障）：剧本把「这给我弄哪里来了？停尸间？」
    //   合成了一条 beat，而原文里这是一条台词行 + 一个续句。以前两边都入表 → 同一句出现两次。
    //   这里：beat 覆盖到的原文台词行标记为已用，**只保留 beat 的完整文本**（说话人/口型取原文行）。
    const inSpan = [];
    for (let u = hit; u <= hit + 2 && u <= rawUnits.length; u += 1) {
      const row = storyRowByUnit.get(u);
      if (row && !used.has(row) && norm(text).includes(norm(row.text))) inSpan.push(row);
    }
    if (inSpan.length) {
      for (const row of inSpan) used.add(row);
      rows.push({
        unit: inSpan[0].unit, text, speaker: speaker || resolveSpeaker(inSpan[0].speakerRaw),
        mode: normalizeMode(b.mode) || inSpan[0].mode,
      });
      continue;
    }
    rows.push({
      unit: hit, text, speaker,
      mode: normalizeMode(b.mode) || (voiceOnlyNames.has(speaker) ? "off" : "speech"),
    });
  }
  for (const r of storyRows) {
    if (used.has(r)) continue;
    rows.push({ unit: r.unit, text: r.text, speaker: resolveSpeaker(r.speakerRaw), mode: r.mode });
  }
  rows.sort((a, b) => a.unit - b.unit);
  for (const r of rows) {
    const owner = segs.find((s) => Number(s.startUnit) <= r.unit && r.unit <= Number(s.endUnit));
    if (!owner) {
      // 这句台词所在的原文句还没有被切进任何段（懒分段的正常状态）——不算问题，等它切出来再入表。
      pending.push({ text: r.text, speaker: r.speaker, mode: r.mode, unit: r.unit });
      continue;
    }
    const idx = Number(owner.index);
    const dedupeKey = `${idx}|${r.speaker}|${r.mode}|${norm(r.text)}`;
    if (seen.has(dedupeKey)) {
      duplicates.push({ text: r.text, speaker: r.speaker, mode: r.mode, segment: idx });
      continue;
    }
    seen.add(dedupeKey);
    const old = prevLines.get(`${idx}|${norm(r.text)}`);
    const line = {
      text: r.text,
      speaker: r.speaker,
      // 口型模式：剧本定稿 > 原文行推断 > 旧表；**绝不把 inner/off 当 speech**。
      mode: r.mode || String(old?.mode || "speech"),
      drop: old?.drop === true,
    };
    if (old?.shot != null) line.shot = old.shot;
    table.get(idx).push(line);
  }
  const out = {
    voices: prev.voices && typeof prev.voices === "object" ? prev.voices : {},
    segments: [...table.entries()].sort((a, b) => a[0] - b[0]).map(([index, lines]) => ({ index, lines })),
    disputes: Array.isArray(prev.disputes) ? prev.disputes : [],
    builtAt: new Date().toISOString(),
    builtBy: String(by || ""),
  };
  await writeState(jobId, "dialogue.json", out);
  // 记下"这次重建用的输入 + 产出的结构"：下一次材料没变就直接命中、不再重建。
  await writeState(jobId, "dialogue-build.json", {
    sig: `${buildInputSig}|${tableStructureSig(out.segments)}`, by: String(by || ""), at: new Date().toISOString(),
  }).catch(() => {});
  const total = out.segments.reduce((n, s) => n + s.lines.length, 0);
  await logEvent(jobId, {
    type: "dialogue-owners", phase: "built", ok: true, by: String(by || ""),
    lines: total, beats: beats.length, storyLines: storyRows.length, pending: pending.length,
    unassigned: unassigned.length, duplicates: duplicates.length,
    note: "台词表由程序按原文台词行 + 剧本归属重建（模型不再重出整表）",
  }).catch(() => {});
  // **台账去重**（用户 2026-11-05）：以前每轮重建都写一条同样的记录（job-ba8b67 里同一批句子写了 26 遍）。
  //   指纹＝这批内容本身；内容没变就不再写第二遍。
  if (unassigned.length) {
    await logIssue(jobId, {
      kind: "contract",
      what: `台词表里有 ${unassigned.length} 句定位不到归属段（已如实跳过，没有丢）`,
      evidence: unassigned.slice(0, 8).map((u) => `${u.speaker ? `${u.speaker}：` : ""}${u.text}（${u.reason}）`).join("；"),
      fingerprint: `dialogue-unassigned|${fp(unassigned.map((u) => `${u.speaker}|${u.text}`).sort().join("|"))}`,
      by: "dialogue-build",
    }).catch(() => {});
  }
  if (duplicates.length) {
    await logIssue(jobId, {
      kind: "contract",
      what: `台词表去掉了 ${duplicates.length} 条重复台词（剧本里同一段剧情被两个场次各收了一遍）`,
      evidence: duplicates.slice(0, 6).map((d) => `第 ${d.segment} 段｜${d.speaker ? `${d.speaker}：` : ""}${d.text}`).join("；"),
      fingerprint: `dialogue-duplicate|${fp(duplicates.map((d) => `${d.segment}|${d.speaker}|${d.text}`).sort().join("|"))}`,
      by: "dialogue-build",
    }).catch(() => {});
  }
  return { ok: true, lines: total, beats: beats.length, storyLines: storyRows.length, pending, unassigned, duplicates, segments: out.segments };
}


export async function reconcileDialogueOwners(jobId, { by = "", reason = "" } = {}) {
  const story = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
  const segs = await listSegments(jobId);
  const dlg = await readState(jobId, "dialogue.json").catch(() => ({ ok: false }));
  if (!story.ok || !String(story.text || "").trim() || !segs.length || !dlg.ok) {
    return { ok: true, checked: false, moved: [], note: "缺 story/segments/dialogue 之一，未对账" };
  }
  const units = splitSentences(story.text);
  const rows = Array.isArray(dlg.data?.segments) ? dlg.data.segments : [];
  if (!rows.length) return { ok: true, checked: true, moved: [], note: "台词表为空" };

  const ownerOfUnit = (unitNo) => segs.find((s) => Number(s.startUnit) <= unitNo && unitNo <= Number(s.endUnit)) || null;

  // 收齐所有台词行（保留原对象与原有顺序），按当前段边界算应有归属。
  const all = [];
  for (const row of rows) {
    for (const line of (Array.isArray(row?.lines) ? row.lines : [])) {
      all.push({ line, from: Number(row.index) });
    }
  }
  // 一句台词**跨句**时（剧本里被问号/句号切开，splitSentences 会拆成两个 unit），整句匹配永远 0 命中 →
  //   归属永远停在旧段。实测 2026-10-31 job-9f9f28：「这给我弄哪里来了？停尸间？」在原文里是第 88、89 两个 unit，
  //   整句谁都装不下 → 归属一直挂在第 16 段；第 16 段按它演了一遍，等台词步后来把它改到第 17 段，
  //   第 17 段就被「台词必须出现」和「上一段已演完不许重演」夹死，3 轮后停机。
  //   口径不变（**唯一才动**）：定位见 `locateInUnits`（台词行优先 + 跨句拼接）。
  const locateUnit = (text) => locateInUnits(units, text);

  const moved = [];
  const target = new Map(); // 段号 → 台词行
  for (const item of all) {
    let to = item.from;
    const hit = locateUnit(String(item.line?.text || ""));
    if (hit) {
      const owner = ownerOfUnit(hit);
      if (owner) to = Number(owner.index);
    }
    if (to !== item.from) moved.push({ text: String(item.line?.text || "").slice(0, 40), textFull: String(item.line?.text || ""), from: item.from, to, unit: null });
    if (!target.has(to)) target.set(to, []);
    target.get(to).push(item.line);
  }
  if (!moved.length) return { ok: true, checked: true, moved: [], note: "归属与当前分段一致" };

  // 重建：已有段保留（即使台词被搬空），新归属段若原先不在表里就补一条；其它字段（voices/disputes…）原样。
  const byIndex = new Map(rows.map((r) => [Number(r.index), { ...r, lines: [] }]));
  for (const [idx, lines] of target) {
    if (!byIndex.has(idx)) byIndex.set(idx, { index: idx, lines: [] });
    byIndex.get(idx).lines = lines;
  }
  const segments = [...byIndex.values()].sort((a, b) => Number(a.index) - Number(b.index));
  await writeState(jobId, "dialogue.json", { ...dlg.data, segments });
  await logEvent(jobId, {
    type: "dialogue-owners", phase: "reconciled", ok: true, by: String(by || ""), reason: String(reason || ""),
    moved: moved.map((m) => ({ text: m.text, from: m.from, to: m.to })),
    note: "台词归属已按当前分段边界重算（只搬位置，台词/说话人/是否念/镜号原样）",
  });
  // **搬走一句"已经演过"的台词 → 把冲突原文报给总控**（2026-10-31 job-9f9f28 因此死锁 3 轮停机）：
  //   源段的表演/提示词是在旧归属下写的（它把那句念了），目标段又会被"台词必须出现"要求再念一遍——
  //   两段念同一句，目标段还会被"上一段已演完不许重演"顶住。程序不替人决定改哪边，只报事实。
  for (const m of moved) {
    const from = Number(m.from);
    if (!Number.isFinite(from) || from === Number(m.to)) continue;
    const prev = await readTextState(jobId, `segments/${from}/prompt.h3.txt`).catch(() => ({ ok: false }));
    if (!prev.ok || !String(m.textFull || "").trim()) continue;
    if (!String(prev.text || "").includes(String(m.textFull).trim())) continue;
    await logIssue(jobId, {
      kind: "agent",
      what: `台词归属已改到第 ${m.to} 段，但第 ${from} 段的提示词里已经演过「${m.text}」——两段会念同一句`,
      evidence: `segments/${from}/prompt.h3.txt 含该句；dialogue.json 现在把它归给第 ${m.to} 段（按原文句区间唯一命中）`,
      by: "dialogue-owners",
    }).catch(() => {});
  }
  return { ok: true, checked: true, moved, note: `按当前分段纠正了 ${moved.length} 条台词归属` };
}
