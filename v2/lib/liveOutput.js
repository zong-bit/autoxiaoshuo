// 实时输出缓冲：给工作台面板看「这个 agent 此刻/刚才这一轮写了什么」。
//
// 为什么是内存尾部缓冲，而不是复用 sessions：
//   1) 这些字节只是「正在看的一屏」，5 秒轮询一次；落盘会和 append-only 的 log.ndjson / sessions/*.jsonl
//      抢 IO，还要额外处理并发追加与清理。一轮结束后的完整输出本来就在会话文件里，可随时回读。
//   2) 一次正文可能几十万字符，界面只看得到尾部一两千字；所以正文与思考各只留**尾部 8000 字符**，
//      超出从头部截掉。但 `chars` 仍按**累加值**记——界面据此知道这一轮到底写了多少（不受尾部截断影响）。
//   3) 进程重启后这一轮已经结束，实时视图本就没有意义（历史可查 sessions/log），所以不做恢复。
//
// 跨进程（2026-11-16）：白模建模跑在子进程 tools/previs-run.mjs 里，它的 LLM 输出只进**子进程**的内存。
//   主服务要看见，就必须有一份「出进程」的副本 → 每条 turn 在内存更新的同时**镜像到文件**
//   `data/<job>/live/<安全化的 agent id>.json`（尾部 2000 字，节流落盘）；读端（主服务）把内存 + 别的
//   进程写的镜像**按 id 合并**（同 id 取 updatedAt 更新的那条）。镜像只是旁路副本：写失败静默，绝不影响主流程。
//
// 只做结构搬运：不做内容判断、不改写、不解读。
import fs from "node:fs";
import path from "node:path";
import { nowIso } from "./log.js";
import { jobDir } from "./paths.js";

const TAIL_LIMIT = 8000;
// 镜像只留尾部 2000 字（界面看几行就够；镜像文件每秒被读，别写大）。
const MIRROR_TAIL = 2000;
const MIRROR_MIN_GAP_MS = 250;              // 每个 agent 最多每 250ms 落一次盘（期间有更新则补写最后一版）
const MIRROR_STALE_MS = 30 * 60 * 1000;     // 30 分钟没更新过的镜像整条忽略（防陈旧残留混进快照）
const MIRROR_RUNNING_TTL_MS = 60 * 1000;    // running 但 60 秒没更新 → 按已停处理（子进程崩了不会永远呼吸）
const MIRROR_PRUNE_MS = 60 * 60 * 1000;     // 超过 1 小时的镜像文件直接删（不然目录会无限长大）
const MIRROR_MAX_RECORDS = 200;             // 一次最多回传多少条（防止异常情况下读太多文件）
// 读端共享缓存：SSE 每 200–500ms 取一次快照、多个连接各取一次，没必要每次都把目录重读一遍。
//   250ms 内的重复请求共用一个 Promise（也顺带把并发读盘压平，句柄数不会尖峰）。
const MIRROR_CACHE = new Map();             // jobId → { at, promise }
const MIRROR_CACHE_MS = 250;
const MIRROR_LAST_PRUNE = new Map();        // jobId → 上次清理时间

// jobId -> Map(agentId -> 记录)。记录字段即对外契约，避免再拼一层。
const JOBS = new Map();

// jobId -> Set(监听函数)。SSE 长连接据此「有新内容就推一帧」，与 JOBS 一一对应、按 job 隔离。
//   **纯内存、进程内**：连接断开时必须退订，否则监听者会一直攒着（见 subscribeLive 返回的退订函数）。
const LISTENERS = new Map();

function jobMap(jobId) {
  return JOBS.get(jobId) || null;
}

// 通知该 job 的所有监听者「实时缓冲刚有变化」。
// 监听者自己的异常**吞掉**：推送是旁路，绝不能因为它把主流程（agent 的正文写入）带崩。
function notifyLive(jobId) {
  const set = LISTENERS.get(String(jobId || "").trim());
  if (!set || set.size === 0) return;
  // 拷一份再遍历：监听者可能在回调里退订（直接遍历 Set 会跳过后续元素）。
  for (const listener of [...set]) {
    try { listener(); } catch { /* 监听者的错：忽略（主流程优先） */ }
  }
}

// 订阅某个 job 的实时缓冲变化：返回**退订函数**（可重复调用，幂等）。
//   listener 不传参（要数据就用 liveSnapshot 自己取整帧快照），返回值被忽略。
//   jobId 为空或 listener 不是函数 → 返回一个空退订函数（不报错，调用方少写判断）。
export function subscribeLive(jobId, listener) {
  const jid = String(jobId || "").trim();
  if (!jid || typeof listener !== "function") return () => {};
  if (!LISTENERS.has(jid)) LISTENERS.set(jid, new Set());
  const set = LISTENERS.get(jid);
  set.add(listener);
  let active = true;
  return function unsubscribe() {
    if (!active) return;
    active = false;
    const current = LISTENERS.get(jid);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) LISTENERS.delete(jid);   // 空集合不留在表里（不留垃圾）
  };
}

function findRecord(jobId, agent) {
  const map = jobMap(String(jobId || "").trim());
  if (!map) return null;
  return map.get(String(agent || "").trim()) || null;
}

// 只留尾部：头部超出的直接丢（`chars` 由调用方按累加值另记）。
function tailAppend(prev, add) {
  const text = String(add ?? "");
  if (!text) return prev;
  const merged = prev + text;
  return merged.length > TAIL_LIMIT ? merged.slice(-TAIL_LIMIT) : merged;
}

// ───────── 镜像（跨进程那份副本）：落盘 / 读回 ─────────
// 文件名安全化：先把**一次性运行 id** 从调用键里去掉，再做 encodeURIComponent。
//   为什么要去掉：分镜/走位的 id 形如 `previs:shots:scene:2:mwjcgezq2byp`，尾巴是每次运行随机生成的；
//   直接拿它当文件名 → **每跑一次就多一个文件**（实测一个任务 276 个），而每次快照都要把目录全读一遍，
//   句柄数被瞬间冲到几千，凌晨直接把进程撑死（EMFILE，2026-11-17 实障）。
//   去掉尾巴后，同一对象（同一场景/同一段）复用同一个文件，文件数稳定在几十个。
// 注意别把普通单词当运行 id 削掉：运行 id 一定**含数字**（如 mwjcgezq2byp）；
//   像 `previs:placement` 这种纯字母尾巴要原样保留。
function stableMirrorKey(key) {
  return String(key ?? "").replace(/:([a-z0-9]{8,})$/i, (whole, token) => (/\d/.test(token) ? "" : whole));
}
function mirrorFileName(key) {
  const safe = encodeURIComponent(stableMirrorKey(key)).replace(/[^A-Za-z0-9_.-]/g, "_");
  return `${safe || "agent"}.json`;
}
function mirrorDir(jobId) {
  return path.join(jobDir(jobId), "live");
}
function mirrorFile(jobId, key) {
  return path.join(mirrorDir(jobId), mirrorFileName(key));
}

// 节流状态：`jobId\0agent` -> { lastAt, timer, again }；again＝写盘期间又有更新，写完立刻补最后一版。
const MIRROR_STATE = new Map();
// 正在写盘中的 key（防重入：同一 agent 的落盘不并发，避免旧内容覆盖新内容）。
const MIRROR_WRITING = new Set();

// 镜像内容：比内存多 pid（读端据此排除"本进程写的"）与 at（这次落盘的时刻）。
function mirrorPayload(record) {
  return {
    id: record.id,
    // key＝这一次调用的唯一键（agent id 或 sessionKey）。读端按 key 合并，
    //   同一 agent 的并发调用（不同场景）才不会互相覆盖。
    key: record.key || record.id,
    running: record.running,
    startedAt: record.startedAt,
    updatedAt: record.updatedAt,
    seq: record.seq,
    chars: record.chars,
    content: sliceTail(record.content, MIRROR_TAIL),
    reasoning: sliceTail(record.reasoning, MIRROR_TAIL),
    ok: record.ok,
    error: record.error,
    pid: process.pid,
    at: nowIso(),
  };
}

// 真正落盘一次：**先取内存里的最新一版**再写（补写时写的永远是最后一版），失败静默。
function mirrorFlush(jid, mapKey, st) {
  const lockKey = `${jid}\u0000${mapKey}`;
  if (MIRROR_WRITING.has(lockKey)) { st.again = true; return; }   // 正在写：记下"还要补一版"，写完再做
  const record = findRecord(jid, mapKey);
  if (!record) return;
  st.lastAt = Date.now();
  st.again = false;
  const file = mirrorFile(jid, mapKey);
  const payload = JSON.stringify(mirrorPayload(record));
  MIRROR_WRITING.add(lockKey);
  (async () => {
    try {
      await fs.promises.mkdir(path.dirname(file), { recursive: true });
      await fs.promises.writeFile(file, payload, "utf8");
    } catch { /* 镜像失败静默：这是旁路副本，绝不能因为落盘把 LLM 主流程带崩 */ }
    finally {
      MIRROR_WRITING.delete(lockKey);
      if (st.again) { st.again = false; mirrorFlush(jid, mapKey, st); }   // 写完了：补最后一版
    }
  })();
}

// 投递一次镜像更新。immediate=true（endTurn）不看节流、立刻写最终版；
// 其余按 250ms 节流，窗口内的更新由 trailing 定时器补写最后一版（`unref` 保证不挂住进程）。
//   mapKey＝调用键（agent id 或 sessionKey）：镜像文件与节流状态都按它区分。
function mirrorWrite(jobId, mapKey, { immediate = false } = {}) {
  const jid = String(jobId || "").trim();
  const key = String(mapKey || "").trim();
  if (!jid || !key) return;
  const stateKey = `${jid}\u0000${key}`;
  let st = MIRROR_STATE.get(stateKey);
  if (!st) { st = { lastAt: 0, timer: null, again: false }; MIRROR_STATE.set(stateKey, st); }
  if (immediate) {
    if (st.timer) { clearTimeout(st.timer); st.timer = null; }
    mirrorFlush(jid, key, st);
    return;
  }
  const wait = MIRROR_MIN_GAP_MS - (Date.now() - st.lastAt);
  if (wait > 0) {
    if (!st.timer) {
      st.timer = setTimeout(() => { st.timer = null; mirrorFlush(jid, key, st); }, wait);
      st.timer.unref?.();
    }
    return;
  }
  mirrorFlush(jid, key, st);
}

const NULL_ERROR = "失败（调用方未给出原因）";

// 开始一次调用。
//   · key＝这一次调用的唯一键（调用方给 sessionKey 就用它，否则用 agent id）：
//     同一 agent 并发处理多个对象（多场景建模）时，**各自一条记录**，不会互相覆盖（用户 2026-11-16 实障：
//     主节点 6 路在跑、界面只显示 2 个）。
//   · 同一个 key 的重复调用（工具循环里一轮多次请求）仍然后一次覆盖前一次。
export function beginTurn({ jobId, agent, key = "" } = {}) {
  const jid = String(jobId || "").trim();
  const aid = String(agent || "").trim();
  if (!jid || !aid) return null;
  const mapKey = String(key || aid).trim() || aid;
  const at = nowIso();
  const record = {
    id: aid,
    key: mapKey,     // 对外快照里带上：客户端按它分行（同一 agent 可能同时有多行）
    running: true,
    startedAt: at,
    updatedAt: at,
    seq: 0,
    chars: 0,
    content: "",
    reasoning: "",
    ok: null,        // 进行中为 null
    error: "",
  };
  if (!JOBS.has(jid)) JOBS.set(jid, new Map());
  JOBS.get(jid).set(mapKey, record);
  notifyLive(jid);
  mirrorWrite(jid, mapKey);   // 镜像：别的进程（主服务）也看得见这一轮开始了
  return record;
}

// 收到一段增量：正文/思考各自累加、各自只留尾部；chars 按累加值记；seq 每收到一次增量 +1。
//   第二个参数是**调用键**（与 beginTurn 的 key 一致）。
export function pushDelta(jobId, key, { content = "", reasoning = "" } = {}) {
  const record = findRecord(jobId, key);
  if (!record) return null;   // 没 beginTurn 过的增量不认（避免给早已结束的调用续内容）
  const piece = String(content ?? "");
  const think = String(reasoning ?? "");
  if (!piece && !think) return record;   // 空增量＝缓冲没变化，不通知（避免空帧刷屏）
  record.seq += 1;
  record.chars += piece.length + think.length;
  record.content = tailAppend(record.content, piece);
  record.reasoning = tailAppend(record.reasoning, think);
  record.updatedAt = nowIso();
  notifyLive(jobId);
  mirrorWrite(jobId, key);   // 镜像：节流 250ms，窗口内由 trailing 补充最后一版
  return record;
}

// 结束一次调用：running=false、ok 落成 true/false；失败时 error 必须是一句可读的原因。
// 记录**不删**，保留到下一次 beginTurn——界面据此显示「最后一轮」。
export function endTurn(jobId, key, { ok = true, error = "" } = {}) {
  const record = findRecord(jobId, key);
  if (!record) return null;
  record.running = false;
  record.ok = ok !== false;
  record.error = record.ok ? "" : (String(error || "").trim() || NULL_ERROR);
  record.updatedAt = nowIso();
  notifyLive(jobId);
  mirrorWrite(jobId, key, { immediate: true });   // 收工：立刻写最终版（不等节流）
  return record;
}

// 快照截尾：缓冲里留 8000 字是为了界面有上下文，但**每次轮询只传最后 tail 字**——
//   十个 agent 各传 8000+8000 会让每秒轮询上百 KB，前端解析/布局跟不上（用户 2026-11-16「不太流畅」）。
//   界面本来只显示最后几十个字，传全量纯属浪费带宽和主线程。
function sliceTail(text, n) {
  const s = String(text || "");
  const cap = Number(n) > 0 ? Math.floor(Number(n)) : 0;
  return cap && s.length > cap ? s.slice(s.length - cap) : s;
}

// 对外快照（契约字段一一对应）：只含该 job 的 agent；一条记录都没有时返回 []。
//   tail＝正文/思考各自最多回传多少字（默认 600）；`chars` 仍是完整累加值，不受截尾影响。
//   **合并内存 + 镜像**（异步：镜像要读盘）。镜像里是**别的进程**（白模子进程）写的输出。
export async function liveSnapshot(jobId, { tail = 600 } = {}) {
  const records = await mergedRecords(jobId);
  return records
    .sort((a, b) => (Date.parse(a.startedAt) - Date.parse(b.startedAt)) || String(a.id).localeCompare(String(b.id)))
    .map((r) => ({
      id: r.id,
      // key＝这一次调用的唯一键：同一 agent 的并发调用（不同场景/不同段）各自一行；
      //   客户端按 key 做行标识，不再按 id 合并成一条。
      key: r.key || r.id,
      running: r.running,
      startedAt: r.startedAt,
      updatedAt: r.updatedAt,
      seq: r.seq,
      chars: r.chars,
      content: sliceTail(r.content, tail),
      reasoning: sliceTail(r.reasoning, tail),
      ok: r.ok,
      error: r.error,
    }));
}

// 该 agent 此刻是否正在实时通道里 running（供 pipelineStatus 判 live）。
export async function isLive(jobId, agent) {
  const aid = String(agent || "").trim();
  if (!aid) return false;
  const records = await mergedRecords(jobId);
  return records.find((r) => r.id === aid)?.running === true;
}

// 该 job 此刻 running 的 agent id 列表（供 pipelineStatus 按分组规则把 live 归到某一行）。
export async function liveAgentIds(jobId) {
  const records = await mergedRecords(jobId);
  return records.filter((r) => r.running === true).map((r) => r.id);
}

// 合并快照的"版本"：最大 updatedAt ＋ 此刻 running 的 id 集合。
//   SSE 靠它在 500ms 轮询里发现**子进程**带来的变化（内存通知只覆盖本进程）。
export async function liveVersion(jobId) {
  const records = await mergedRecords(jobId);
  let maxAt = 0;
  for (const r of records) {
    const t = Date.parse(r.updatedAt);
    if (Number.isFinite(t) && t > maxAt) maxAt = t;
  }
  const running = records.filter((r) => r.running === true).map((r) => String(r.key || r.id)).sort();
  return `${maxAt}|${running.join(",")}`;
}

// 读镜像目录（**不缓存**：一个 job 最多几十个小文件，每次现读，简单正确）。
//   · 只收 `pid !== process.pid` 的记录：本进程写的那份以内存为准，不要重复算；
//   · 解析失败、updatedAt 超过 30 分钟的整条忽略；
//   · running:true 但 updatedAt 超过 60 秒 → 按 running:false 处理（子进程崩溃不会永远"呼吸"）。
export async function readMirror(jobId) {
  const jid = String(jobId || "").trim();
  if (!jid) return [];
  const dir = mirrorDir(jid);
  let names = [];
  try { names = await fs.promises.readdir(dir); } catch { return []; }   // 目录不存在＝还没有镜像
  // 顺带清理：10 分钟最多扫一次，把 1 小时以上的老文件删掉（防止目录无限增长把句柄撑爆）。
  const lastPrune = MIRROR_LAST_PRUNE.get(jid) || 0;
  if (Date.now() - lastPrune > 10 * 60 * 1000) {
    MIRROR_LAST_PRUNE.set(jid, Date.now());
    for (const name of names) {
      if (!/\.json$/i.test(name)) continue;
      const f = path.join(dir, name);
      try {
        const st = await fs.promises.stat(f);
        if (Date.now() - st.mtimeMs > MIRROR_PRUNE_MS) await fs.promises.unlink(f).catch(() => {});
      } catch { /* 文件刚被删/占用：忽略 */ }
    }
  }
  const now = Date.now();
  const out = [];
  for (const name of names) {
    if (!/\.json$/i.test(name)) continue;
    let obj = null;
    try { obj = JSON.parse(await fs.promises.readFile(path.join(dir, name), "utf8")); } catch { continue; }
    if (!obj || typeof obj !== "object" || !String(obj.id || "").trim()) continue;
    if (Number(obj.pid) === process.pid) continue;                     // 本进程写的：以内存为准
    const updatedAt = Date.parse(obj.updatedAt);
    if (!Number.isFinite(updatedAt) || now - updatedAt > MIRROR_STALE_MS) continue;
    out.push({
      id: String(obj.id),
      key: String(obj.key || obj.id),
      running: obj.running === true && (now - updatedAt) <= MIRROR_RUNNING_TTL_MS,
      startedAt: String(obj.startedAt || ""),
      updatedAt: String(obj.updatedAt || ""),
      seq: Number(obj.seq) || 0,
      chars: Number(obj.chars) || 0,
      content: String(obj.content || ""),
      reasoning: String(obj.reasoning || ""),
      ok: obj.ok ?? null,
      error: String(obj.error || ""),
      pid: Number(obj.pid) || 0,
      at: String(obj.at || ""),
    });
  }
  // 极端情况下（目录异常）也不给上层返回无限多条：只取最新的 N 条。
  out.sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt));
  return out.slice(0, MIRROR_MAX_RECORDS);
}

// 读端共享缓存（250ms）：SSE 的 200ms 帧推送 + 500ms 版本轮询 + 多个连接，会把同一份目录重读很多遍。
//   共用一个 Promise，句柄尖峰没了，读盘量也下来了。
async function readMirrorCached(jobId) {
  const jid = String(jobId || "").trim();
  if (!jid) return [];
  const hit = MIRROR_CACHE.get(jid);
  if (hit && Date.now() - hit.at < MIRROR_CACHE_MS) return hit.promise;
  const promise = readMirror(jid).catch(() => []);
  MIRROR_CACHE.set(jid, { at: Date.now(), promise });
  return promise;
}

// 内存 + 镜像合并：同 id 取 updatedAt 更新的那条（并列时保留内存那条）。
async function mergedRecords(jobId) {
  const jid = String(jobId || "").trim();
  // **按调用键合并**（不是 agent id）：同一 agent 的并发调用是**多条记录**，不能互相覆盖。
  const byKey = new Map();
  const map = jobMap(jid);
  if (map) for (const [key, record] of map) byKey.set(key, record);
  for (const mirrored of await readMirrorCached(jid)) {
    const k = String(mirrored.key || mirrored.id);
    const mem = byKey.get(k);
    if (!mem || Date.parse(mirrored.updatedAt) > Date.parse(mem.updatedAt)) byKey.set(k, mirrored);
  }
  return [...byKey.values()];
}
