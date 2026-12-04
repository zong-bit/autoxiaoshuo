// 导演锁定（**唯一一份**）：用户（导演）中途拍板的一条修改 → 落盘成**结构化锁定** → 之后所有 agent 不得再改、质检不得再报。
//
// 为什么需要它（用户 2026-10-18 定）：
//   导演中途改一处（例：把「矮凳」改成「沙发」、补一句「女主在场」），此前只能靠总控"记得"；
//   下游 enrich 每轮重读表格/剧本，会把旧内容又写回来（job-692f0c 的矮凳改了 6 次仍回到提示词），
//   qc 也会把同一件事反复升级。缺的不是提示词，而是**一个权威锚定物 + 改它时程序知道谁被锁死**。
// 口径（铁律：程序只做结构）：
//   · 锁定内容全部来自**用户原话/总控落地后的值**，程序不解读、不创作；
//   · 程序只做三件事：写锁定、把锁定作为硬事实注入下游、在落盘前**硬校验**产物里有没有违禁旧内容；
//   · 锁定不删改任何既有产物；要改内容仍由对应 agent 执行（导演的修改权由总控代为执行）。
import fs from "node:fs";
import { readState, writeState, readTextState } from "./state.js";
import { stateFile, parseSegIndex, isSegIndex } from "./paths.js";
import { logEvent } from "./log.js";

export const DIRECTOR_LOCKS_FILE = "director-locks.json";

function normalize(data) {
  const items = Array.isArray(data?.items) ? data.items.filter((x) => x && typeof x === "object") : [];
  return items.map((x) => ({
    id: String(x.id || ""),
    at: String(x.at || ""),
    text: String(x.text || ""),
    segments: Array.isArray(x.segments) ? x.segments.map((n) => parseSegIndex(n)).filter((n) => isSegIndex(n)) : [],
    forbid: Array.isArray(x.forbid) ? x.forbid.map((s) => String(s).trim()).filter(Boolean) : [],
    require: Array.isArray(x.require) ? x.require.map((s) => String(s).trim()).filter(Boolean) : [],
    table: String(x.table || ""),
    name: String(x.name || ""),
    fields: x.fields && typeof x.fields === "object" && !Array.isArray(x.fields) ? x.fields : null,
  }));
}

export async function listLocks(jobId) {
  const res = await readState(jobId, DIRECTOR_LOCKS_FILE);
  return res.ok ? normalize(res.data) : [];
}

// 锁定是否覆盖某一段（segments 为空＝全片）。
export function lockCoversSegment(lock, segment) {
  const list = Array.isArray(lock?.segments) ? lock.segments : [];
  if (!list.length) return true;
  return list.includes(Number(segment));
}

// 给下游 agent 的硬事实（segment 给数字＝只列覆盖本段的锁定；null＝只列全片锁定；undefined＝全部）。
export function locksFactText(locks, segment = undefined) {
  const list = (Array.isArray(locks) ? locks : []).filter((l) => {
    if (segment === undefined) return true;
    if (segment === null) return !l.segments.length;
    return lockCoversSegment(l, segment);
  });
  if (!list.length) return "";
  return [
    "【导演锁定（用户已拍板；这是**最终决定**，任何 agent 不得更改、质检不得再把它当问题上报）】",
    ...list.map((l) => {
      const scope = l.segments.length ? `第 ${l.segments.join("/")} 段` : "全片";
      const parts = [`- ${l.id}｜范围：${scope}｜导演原话：「${l.text}」`];
      if (l.forbid.length) parts.push(`  禁止再出现：${l.forbid.join("、")}`);
      if (l.require.length) parts.push(`  必须保持：${l.require.join("、")}`);
      if (l.table && l.name) parts.push(`  表字段：${l.table}／${l.name}${l.fields ? `／${Object.keys(l.fields).join("、")}` : ""}`);
      return parts.join("\n");
    }),
    "【硬要求】① 写产物时必须照锁定值写，**不许写回旧内容**（旧词一次都不许出现）；",
    "② 质检看到锁定项**直接跳过**，不要报、不要改、不要建议改回；",
    "③ 锁定项与其它材料冲突时，**以锁定为准**，冲突本身不作为问题上报。",
  ].join("\n");
}

function textHasAny(text, terms) {
  const body = String(text || "");
  return (Array.isArray(terms) ? terms : []).filter((t) => t && body.includes(t));
}

// 落盘前硬校验：本段产物（提示词/参考图清单）里**不许出现**锁定禁止词。
// 返回 [{ lockId, term, where }]；空数组＝通过。
export async function checkLockedTexts(jobId, segment, texts = []) {
  const locks = await listLocks(jobId);
  const hits = [];
  for (const lock of locks) {
    if (!lockCoversSegment(lock, segment) || !lock.forbid.length) continue;
    for (const { where, text } of texts) {
      const terms = textHasAny(text, lock.forbid);
      for (const term of terms) hits.push({ lockId: lock.id, term, where: String(where || "") });
    }
  }
  return hits;
}

// 落盘前硬校验（反向）：锁定里 `require` 的那些"必须保持"的写法，产物里**必须出现**。
//   为什么要（用户 2026-10-25：「来自人工的意见必须保持，这个是肯定的」）：只查禁词不够——
//   重写提示词时把"必须写的"整段丢掉，同样是把人的意见改没了。返回 [{lockId, term, where}]；空数组＝通过。
export async function checkRequiredTexts(jobId, segment, texts = []) {
  const locks = await listLocks(jobId);
  const missing = [];
  for (const lock of locks) {
    if (!lockCoversSegment(lock, segment) || !lock.require.length) continue;
    for (const { where, text } of texts) {
      const body = String(text || "");
      for (const term of lock.require) {
        if (term && !body.includes(term)) missing.push({ lockId: lock.id, term, where: String(where || "") });
      }
    }
  }
  return missing;
}

// 落盘前硬校验（**保留口径**）：`require` 的词**写之前有、写之后没了**才算违规。
//   为什么要这一版（用户 2026-10-25：「来自人工的意见必须保持」）：执行端改写的是**某一段/某一节**，
//   全片锁定的 require 措辞只落在部分段里；用"必须出现"会把这些段误杀（改一个不相关的小节也过不去）。
//   返回 [{lockId, term, where}]；空数组＝通过。
export async function checkRequiredPreserved(jobId, segment, beforeText, afterText, where = "") {
  const locks = await listLocks(jobId);
  const lost = [];
  const before = String(beforeText || "");
  const after = String(afterText || "");
  for (const lock of locks) {
    if (!lockCoversSegment(lock, segment) || !lock.require.length) continue;
    for (const term of lock.require) {
      if (term && before.includes(term) && !after.includes(term)) lost.push({ lockId: lock.id, term, where: String(where || "") });
    }
  }
  return lost;
}

// 质检要改表字段时：该字段是不是导演锁定的（锁了就不许改）。
export async function lockedField(jobId, table, name, field) {
  const locks = await listLocks(jobId);
  return locks.find((l) => l.table && l.name === String(name || "").trim() && l.table === String(table || "").trim()
    && l.fields && Object.prototype.hasOwnProperty.call(l.fields, String(field || "").trim())) || null;
}

// 工具入口：set_director_lock。
// args = { text, segments?, forbid?, require?, table?, name?, fields? }
// 程序只校验形状与"是否真的落地"（表字段现值必须等于锁定值；可见产物里不许还有禁词）。
export async function setDirectorLock(jobId, args = {}, ctx = {}) {
  const text = String(args?.text || "").trim();
  if (!text) return { ok: false, tool: "set_director_lock", error: "必须写 text（导演原话，用来追溯这条锁定为什么存在）" };
  const segments = Array.isArray(args?.segments)
    ? args.segments.map((n) => parseSegIndex(n)).filter((n) => isSegIndex(n))
    : [];
  const forbid = Array.isArray(args?.forbid) ? args.forbid.map((s) => String(s).trim()).filter(Boolean) : [];
  const require = Array.isArray(args?.require) ? args.require.map((s) => String(s).trim()).filter(Boolean) : [];
  const table = String(args?.table || "").trim();
  const name = String(args?.name || "").trim();
  const fields = args?.fields && typeof args.fields === "object" && !Array.isArray(args.fields) ? args.fields : null;
  if (!forbid.length && !require.length && !(table && name && fields)) {
    return {
      ok: false, tool: "set_director_lock",
      error: "锁定至少要有一样具体内容：forbid（禁止再出现的旧词）/ require（必须保持的新值）/ table+name+fields（锁死某条表字段的当前值）",
    };
  }

  // 表字段锁：现值必须已经等于锁定值——否则就是"说改了、其实没改"，不许锁一个没落地的状态。
  if (table && name && fields) {
    const TABLE_FILES = { roles: ["roles.json", "characters"], scenes: ["scenes.json", "scenes"], props: ["props.json", "props"], transitions: ["transitions.json", "transitions"] };
    const spec = TABLE_FILES[table];
    if (!spec) return { ok: false, tool: "set_director_lock", error: `table 只能是 ${Object.keys(TABLE_FILES).join(" / ")}` };
    const res = await readState(jobId, spec[0]);
    const list = res.ok && Array.isArray(res.data?.[spec[1]]) ? res.data[spec[1]] : [];
    const entry = list.find((it) => String(it?.name ?? "").trim() === name);
    if (!entry) return { ok: false, tool: "set_director_lock", error: `${spec[0]} 里没有「${name}」，无法锁定` };
    const mismatch = Object.keys(fields).filter((k) => JSON.stringify(entry?.[k] ?? null) !== JSON.stringify(fields[k] ?? null));
    if (mismatch.length) {
      return {
        ok: false, tool: "set_director_lock",
        error: `这些字段的现值还不等于锁定值，先改好再锁：${mismatch.map((k) => `${k}（现值=${JSON.stringify(entry?.[k] ?? null)}，要锁=${JSON.stringify(fields[k] ?? null)}）`).join("；")}`,
      };
    }
  }

  // 产物锁：指定段里已经不许再有禁词——否则"锁定"只是空话。
  if (forbid.length && segments.length) {
    const texts = [];
    for (const n of segments) {
      const p = await readTextState(jobId, `segments/${n}/prompt.h3.txt`);
      if (p.ok && String(p.text || "").trim()) texts.push({ where: `第 ${n} 段提示词`, text: p.text });
      const r = await readState(jobId, `segments/${n}/refs.json`);
      if (r.ok) texts.push({ where: `第 ${n} 段参考图清单`, text: JSON.stringify(r.data) });
    }
    const hits = [];
    for (const lock of [{ forbid, segments }]) {
      for (const { where, text: body } of texts) {
        for (const term of textHasAny(body, lock.forbid)) hits.push({ term, where });
      }
    }
    if (hits.length) {
      return {
        ok: false, tool: "set_director_lock",
        error: `锁定还没有真正落地——这些产物里仍有旧内容：${hits.map((h) => `${h.where}里的「${h.term}」`).join("；")}。先把它们改干净，再锁定。`,
      };
    }
  }

  const locks = await listLocks(jobId);
  const item = {
    id: `lock-${Date.now().toString(36)}-${locks.length + 1}`,
    at: new Date().toISOString(),
    text, segments, forbid, require, table, name, fields,
  };
  await writeState(jobId, DIRECTOR_LOCKS_FILE, { items: [...locks, item] });
  await logEvent(jobId, {
    type: "director-lock", ok: true, id: item.id, text, segments, forbid, require,
    table, name, fields, round: ctx?.round || 0,
  });
  const scope = segments.length ? `第 ${segments.join("/")} 段` : "全片";
  return {
    ok: true, tool: "set_director_lock", lock: item,
    summary: `已记录**导演锁定**（${scope}）：${text}`
      + (forbid.length ? `；禁止再出现：${forbid.join("、")}` : "")
      + (require.length ? `；必须保持：${require.join("、")}` : "")
      + "。之后细化/质检都会以它为准，不会再改回、也不会再报同一问题。",
  };
}

// 供落盘护栏复用：是否存在覆盖该段的锁定（没有就不必读产物）。
export async function hasLocksForSegment(jobId, segment) {
  const locks = await listLocks(jobId);
  return locks.some((l) => lockCoversSegment(l, segment) && (l.forbid.length || l.require.length));
}

// 文件存在性（测试/诊断用，保持轻量）。
export async function locksFileExists(jobId) {
  return fs.access(stateFile(jobId, DIRECTOR_LOCKS_FILE)).then(() => true).catch(() => false);
}
