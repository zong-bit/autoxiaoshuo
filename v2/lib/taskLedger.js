// 任务台账（append-only NDJSON）：进度 + 算力利用率，**按任务落盘、重启不清零**。
//
// 解决的两个实际问题（用户 2026-11-17）：
//   ① 统计只在内存里，服务一重启就清零 → 这里把每次状态变化、每 10 秒一次利用率采样**追加到任务目录**；
//   ② "没有工作可派"时没人说得清为什么 → 台账能直接回答"哪个环节连续失败了几次、最后一次原因是什么"。
//
// 边界：只做结构（追加一行 / 逐行读 / 按规则数数），不解读业务、不拦流程。
// 关键约定（用户硬要求）：**写失败不抛给调用方**——调度不能因为记账失败而停；
//   但要在 log.ndjson 里如实记一条 `type:"ledger", phase:"write-fail"`，不静默当成功。
//
// 文件布局（都在任务目录下）：
//   data/<jobId>/ledger/progress.ndjson  一次状态变化一行
//   data/<jobId>/ledger/usage.ndjson     每 10 秒一行
import fs from "node:fs/promises";
import path from "node:path";
import { stateFile } from "./paths.js";
import { logEvent, nowIso } from "./log.js";

const PROGRESS_REL = "ledger/progress.ndjson";
const USAGE_REL = "ledger/usage.ndjson";
// 单个台账文件最多保留的行数（读的时候也只认最后这么多行，避免历史无限增长拖慢统计）。
const MAX_LINES = 20000;
// 每追加 500 次检查一次行数（**不是每次写都截断**：截断要整读整写，太频繁反而拖慢调度）。
const TRUNCATE_EVERY = 500;
// 利用率采样间隔：口径是"每 10 秒一行"，所以一行的忙时长按 10 秒计。
const USAGE_SAMPLE_MS = 10 * 1000;
// 封期窗口：同一段同一环节连续失败 ≥3 后，**暂停多久再自动重试**。
//   调度（dispatch）、准备队列（prepQueue）、失败返回体、面板文案**共用这一份**——
//   以前 dispatch 默认 6 小时、prepQueue 写死 30 分钟，同一段在面板上"已解封"却在队列里仍被跳过。
export const BLOCKED_WINDOW_MS = 30 * 60 * 1000;

// ───────── 写：同一份文件串行化（追加与截断不交错） ─────────
// 为什么必须串行：截断是"整读 → 保留最后 N 行 → 整写"，如果和另一条追加交错，
//   截断读到的是旧内容、写回时会把刚追加的那行覆盖掉（丢账）。
const writeChains = new Map();
function enqueue(file, task) {
  const prev = writeChains.get(file) || Promise.resolve();
  const next = prev.then(task, task); // 前一次失败也要继续执行后面的写（记账不能因一次失败永久停摆）
  writeChains.set(file, next.catch(() => {}));
  return next;
}

// 每个文件已追加的次数（用于"每 500 次截断一次"）。
const writeCounts = new Map();

async function truncateIfNeeded(file) {
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return;
    throw error;
  }
  const lines = text.split("\n").filter((line) => line.trim());
  if (lines.length <= MAX_LINES) return;
  const keep = lines.slice(-MAX_LINES);
  // 先写临时文件再 rename（与 lib/state.js 同一思路：读端不会看到半截台账）。
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  try {
    await fs.writeFile(tmp, `${keep.join("\n")}\n`, "utf8");
    await fs.rename(tmp, file);
  } catch (error) {
    await fs.unlink(tmp).catch(() => {});
    throw error;
  }
}

async function appendRecord(jobId, rel, record) {
  const file = stateFile(jobId, rel);
  return enqueue(file, async () => {
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(record)}\n`, "utf8");
    const count = (writeCounts.get(file) || 0) + 1;
    writeCounts.set(file, count);
    if (count % TRUNCATE_EVERY === 0) await truncateIfNeeded(file);
  });
}

// 写失败：只记日志、**不抛**（logEvent 自己也失败就吞掉，不能再把调度带崩）。
async function reportWriteFail(jobId, rel, error) {
  await logEvent(jobId, {
    type: "ledger",
    phase: "write-fail",
    file: rel,
    error: String(error?.message || error),
  }).catch(() => {});
}

// ───────── 读：逐行 JSON.parse，坏行跳过并计数 ─────────
// 返回 { entries, badLines }：entries 是能解析成对象的行（保持文件顺序）。
// 超过 MAX_LINES 行时只认最后 MAX_LINES 行（与截断口径一致；更老的账本来也该被截掉了）。
async function readLines(jobId, rel) {
  const file = stateFile(jobId, rel);
  let text;
  try {
    text = await fs.readFile(file, "utf8");
  } catch {
    return { entries: [], badLines: 0 };
  }
  const raw = text.split("\n").filter((line) => line.trim());
  const window = raw.length > MAX_LINES ? raw.slice(-MAX_LINES) : raw;
  const entries = [];
  let badLines = 0;
  for (const line of window) {
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object") entries.push(parsed);
      else badLines += 1; // 合法 JSON 但不是对象（如数字/字符串）也不算一条账，如实计入坏行
    } catch {
      badLines += 1;
    }
  }
  return { entries, badLines };
}

// ───────── 进度台账 ─────────

// 记一次状态变化。entry = { segment, scene, stage, state, reason, startedAt, elapsedMs, by }
// state ∈ "queued" | "running" | "done" | "failed" | "blocked"
// 时间戳（at）由台账自己写：读侧按它做 since / 时间窗口过滤。
export async function recordProgress(jobId, entry) {
  const src = entry && typeof entry === "object" ? entry : {};
  const record = {
    at: nowIso(),
    segment: Number(src.segment) || 0,
    scene: String(src.scene ?? ""),
    stage: String(src.stage ?? ""),
    state: String(src.state ?? ""),
    reason: String(src.reason ?? ""),
    startedAt: String(src.startedAt ?? ""),
    elapsedMs: Number(src.elapsedMs) || 0,
    by: String(src.by ?? ""),
  };
  try {
    await appendRecord(jobId, PROGRESS_REL, record);
    return { ok: true, entry: record };
  } catch (error) {
    await reportWriteFail(jobId, PROGRESS_REL, error);
    return { ok: false, error: `写进度台账失败：${String(error?.message || error)}`, entry: record };
  }
}

// 读进度台账。since（ISO 字符串，可选）、segment（数字，可选，0＝不过滤）、limit（取最后 N 条）。
// 返回 { entries, badLines }；坏行只计数、不打断读取。
export async function readProgress(jobId, { since = "", segment = 0, limit = 2000 } = {}) {
  const { entries: all, badLines } = await readLines(jobId, PROGRESS_REL);
  // 时间比较用 Date.parse（台账里存的是带 +08:00 的本地 ISO；调用方传 UTC 也能比，别用字符串比大小）。
  const sinceMs = since ? Date.parse(String(since)) : NaN;
  let entries = all;
  if (Number.isFinite(sinceMs)) {
    entries = entries.filter((row) => {
      const at = Date.parse(String(row?.at || ""));
      return Number.isFinite(at) && at >= sinceMs; // 没有可用时间的行无法核对，不冒充"在窗口内"
    });
  }
  const segNum = Number(segment) || 0;
  if (segNum > 0) entries = entries.filter((row) => Number(row?.segment) === segNum);
  const max = Math.max(0, Number(limit) || 0);
  if (max > 0 && entries.length > max) entries = entries.slice(-max);
  return { entries, badLines };
}

// 同一段同一环节最近 windowMs 内的失败连击窗口：{ streak, firstAt, lastAt }。
// 判据：从后往前数 failed/blocked，遇到 done 就停；queued / running / skipped 不计入、也不打断
//   （它们只是"又排了一次/正在重试/这次没派"，失败连击仍然成立）。
// firstAt＝这一串连续失败里**最早**一条的 at；lastAt＝最近一条的 at（给"多久后自动再试"和面板用）。
export async function stageFailWindow(jobId, { segment, stage, windowMs = BLOCKED_WINDOW_MS } = {}) {
  const segNum = Number(segment) || 0;
  const stageName = String(stage ?? "");
  if (!segNum || !stageName) return { streak: 0, firstAt: "", lastAt: "" };
  const { entries } = await readLines(jobId, PROGRESS_REL);
  const minAt = Date.now() - Math.max(0, Number(windowMs) || 0);
  const rows = entries.filter((row) => Number(row?.segment) === segNum
    && String(row?.stage ?? "") === stageName
    && Number.isFinite(Date.parse(String(row?.at || "")))
    && Date.parse(String(row.at)) >= minAt);
  let streak = 0;
  let firstAt = "";
  let lastAt = "";
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const state = String(rows[i]?.state || "");
    if (state === "done") break;
    if (state === "failed" || state === "blocked") {
      streak += 1;
      firstAt = String(rows[i]?.at ?? "");
      if (!lastAt) lastAt = String(rows[i]?.at ?? "");
    }
  }
  return { streak, firstAt, lastAt };
}

// 同一段同一环节最近 windowMs 内 failed/blocked 的**连续次数**（从后往前数，遇到 done 就停）。
export async function stageFailStreak(jobId, { segment, stage, windowMs = BLOCKED_WINDOW_MS } = {}) {
  const win = await stageFailWindow(jobId, { segment, stage, windowMs });
  return win.streak;
}

// 当前所有"卡住"的环节：[{ segment, stage, reason, count, firstAt, lastAt }]
// 判据：同一段同一环节最近一条是 failed/blocked，且连续次数 ≥ minStreak（默认 3）。
// 窗口默认＝BLOCKED_WINDOW_MS（30 分钟）：窗口外的老账不再算"当前卡住"，等于自动再试一次。
export async function blockedStages(jobId, { minStreak = 3, windowMs = BLOCKED_WINDOW_MS } = {}) {
  const { entries } = await readLines(jobId, PROGRESS_REL);
  const need = Math.max(1, Number(minStreak) || 3);
  const minAt = Date.now() - Math.max(0, Number(windowMs) || 0);
  const groups = new Map();
  for (const row of entries) {
    const segment = Number(row?.segment) || 0;
    const stage = String(row?.stage ?? "");
    if (!segment || !stage) continue;
    const at = Date.parse(String(row?.at || ""));
    if (!Number.isFinite(at) || at < minAt) continue; // 窗口外的老账不参与当前判定
    const key = `${segment}|${stage}`;
    if (!groups.has(key)) groups.set(key, { segment, stage, rows: [] });
    groups.get(key).rows.push(row);
  }
  const out = [];
  for (const group of groups.values()) {
    let count = 0;
    let firstAt = "";
    for (let i = group.rows.length - 1; i >= 0; i -= 1) {
      const state = String(group.rows[i]?.state || "");
      if (state === "done") break;
      if (state === "failed" || state === "blocked") {
        count += 1;
        firstAt = String(group.rows[i]?.at ?? "");
      }
    }
    const last = group.rows[group.rows.length - 1];
    const lastState = String(last?.state || "");
    if ((lastState === "failed" || lastState === "blocked") && count >= need) {
      out.push({
        segment: group.segment,
        stage: group.stage,
        reason: String(last?.reason ?? ""),
        count,
        firstAt,
        lastAt: String(last?.at ?? ""),
      });
    }
  }
  out.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)) || a.segment - b.segment);
  return out;
}

// 人工解封：清掉某段某环节（或全部）当前的失败连击。
// **只追加一条 state:"done"（by:"manual-unblock"），不删历史**——台账是 append-only，
//   "连续失败"的判定看的是最后一条状态；最后一条变成 done，连击自然归零。
// 返回 { cleared, items }：items＝实际被解封的 blockedStages 项（带 firstAt/lastAt 便于核对）。
export async function unblockStages(jobId, { segment = 0, stage = "", windowMs = BLOCKED_WINDOW_MS } = {}) {
  const segNum = Number(segment) || 0;
  const stageName = String(stage ?? "");
  const all = await blockedStages(jobId, { windowMs });
  const targets = all.filter((b) => (!segNum || Number(b.segment) === segNum)
    && (!stageName || String(b.stage) === stageName));
  for (const t of targets) {
    await recordProgress(jobId, {
      segment: t.segment, stage: t.stage, state: "done",
      reason: "人工解封（manual-unblock）：清掉失败连击，下一次调度立刻重试",
      by: "manual-unblock",
    });
  }
  return { cleared: targets.length, items: targets };
}

// 每段每环节**最近一次**状态（给 UI 用）：[{ segment, scene, stage, state, reason, startedAt, elapsedMs, at }]
// limit：只扫最后 N 行（默认 4000），避免长任务每次全量扫。
export async function latestStages(jobId, { limit = 4000 } = {}) {
  const { entries } = await readLines(jobId, PROGRESS_REL);
  const max = Math.max(0, Number(limit) || 0);
  const start = Math.max(0, entries.length - max);
  const map = new Map();
  for (let i = start; i < entries.length; i += 1) {
    const row = entries[i];
    const segment = Number(row?.segment) || 0;
    const stage = String(row?.stage ?? "");
    if (!segment || !stage) continue;
    map.set(`${segment}|${stage}`, {
      segment,
      scene: String(row?.scene ?? ""),
      stage,
      state: String(row?.state ?? ""),
      reason: String(row?.reason ?? ""),
      startedAt: String(row?.startedAt ?? ""),
      elapsedMs: Number(row?.elapsedMs) || 0,
      at: String(row?.at ?? ""),
    });
  }
  return [...map.values()].sort((a, b) => a.segment - b.segment || a.stage.localeCompare(b.stage));
}

// ───────── 利用率台账 ─────────

// 记一次利用率采样（每 10 秒一行）。
// sample = { units: { main, secondary, extra, comfyLocal, comfyRemote, blender: { busy: bool, holder: string } } }
// 单元值允许直接给布尔（等价于 { busy, holder:"" }）；落盘时统一成 { busy, holder }，读侧好算。
export async function recordUsage(jobId, sample) {
  const src = sample && typeof sample === "object" && sample.units && typeof sample.units === "object" ? sample.units : {};
  const units = {};
  for (const [name, value] of Object.entries(src)) {
    if (value && typeof value === "object") {
      units[name] = { busy: value.busy === true, holder: String(value.holder ?? "") };
    } else {
      units[name] = { busy: value === true, holder: "" };
    }
  }
  const record = { at: nowIso(), units };
  try {
    await appendRecord(jobId, USAGE_REL, record);
    return { ok: true, entry: record };
  } catch (error) {
    await reportWriteFail(jobId, USAGE_REL, error);
    return { ok: false, error: `写利用率台账失败：${String(error?.message || error)}`, entry: record };
  }
}

// 汇总最近 windowMs 的利用率：
// { windowMs, minutes, units: { 单元名: { busyRatio, samples, busyMs, idleMs } } }
// 忙时长按"每 10 秒一行"的采样间隔计（busyMs = 忙的采样数 × 10 秒），ratio = 忙采样数 / 采样数。
export async function usageSummary(jobId, { windowMs = 60 * 60 * 1000 } = {}) {
  const window = Math.max(1, Number(windowMs) || 60 * 60 * 1000);
  const { entries } = await readLines(jobId, USAGE_REL);
  const minAt = Date.now() - window;
  const rows = entries.filter((row) => {
    const at = Date.parse(String(row?.at || ""));
    return Number.isFinite(at) && at >= minAt;
  });
  const counted = {};
  for (const row of rows) {
    const units = row && typeof row.units === "object" && row.units ? row.units : {};
    for (const [name, value] of Object.entries(units)) {
      if (!counted[name]) counted[name] = { samples: 0, busy: 0 };
      counted[name].samples += 1;
      if (value && value.busy === true) counted[name].busy += 1;
    }
  }
  const units = {};
  for (const [name, item] of Object.entries(counted)) {
    units[name] = {
      busyRatio: item.samples ? Math.round((item.busy / item.samples) * 1000) / 1000 : 0,
      samples: item.samples,
      busyMs: item.busy * USAGE_SAMPLE_MS,
      idleMs: (item.samples - item.busy) * USAGE_SAMPLE_MS,
    };
  }
  return {
    windowMs: window,
    minutes: Math.round((window / 60000) * 100) / 100,
    units,
  };
}
