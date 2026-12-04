// 后台长任务（用户 2026-10-24 定：Blender/LLM 长步骤不能把总控卡住，让它去干别的）。
//
// 口径：
//   · 长步骤（建模/渲染等）用 `startTask` 提交，立刻拿到 taskId；真正的活在进程内 Promise 里跑；
//   · 状态落 `data/<job>/tasks/<id>.json`（running / done / failed / interrupted），刷新/换轮都能查到；
//   · 服务重启后内存里的 Promise 没了：读取时发现"标记 running 但进程里已不在跑" → 如实标 interrupted，
//     不假装还在跑（用户 2026-10-24：重启后任务看着停了却没有任何原因）。
//   · **判活看心跳，不只看内存**（用户 2026-11-16）：任务运行期间每 20 秒把 `heartbeatAt` 写回任务文件；
//     重启后"文件还是 running、本进程内存里没有"时，心跳仍在 60 秒内 → 认定**另一个进程还在跑**，不误判 interrupted。
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, stateFile } from "./paths.js";
import { readState, writeState } from "./state.js";
import { logEvent, nowIso } from "./log.js";

const RUNNING = new Map();   // taskId → Promise
// 运行期才知道的事实补给任务 meta（用户 2026-11-16）：例出片任务在**选中节点之后**才知道用的是哪台机器，
//   这时把 {nodeId, nodeName, baseUrl} 记进 meta —— agentSession 靠它做"备用端点同机互斥"判断。
//   只放内存、读任务时合并：running 文件不必反复改（心跳会整份盖写，写文件反而可能互相覆盖）。
const LIVE_META = new Map(); // taskId → { ...补写的 meta }
export function setTaskMeta(taskId, patch) {
  const id = String(taskId || "").trim();
  if (!id || !patch || typeof patch !== "object") return false;
  LIVE_META.set(id, { ...(LIVE_META.get(id) || {}), ...patch });
  return true;
}
function withLiveMeta(t) {
  const extra = LIVE_META.get(String(t?.id || ""));
  return extra ? { ...t, meta: { ...(t?.meta || {}), ...extra } } : t;
}
// 心跳间隔/超时（用户 2026-11-16）：15–30 秒写一次；超过 60 秒没更新才算"人没了"。
const HEARTBEAT_INTERVAL_MS = 20 * 1000;
const HEARTBEAT_TIMEOUT_MS = 60 * 1000;

// 心跳离现在多久（没有 heartbeatAt 的旧记录＝无穷大 → 按原口径判 interrupted）。
function heartbeatAgeMs(record) {
  const t = Date.parse(String(record?.heartbeatAt || ""));
  if (!Number.isFinite(t)) return Infinity;
  return Math.max(0, Date.now() - t);
}
function isHeartbeatFresh(record) {
  return heartbeatAgeMs(record) <= HEARTBEAT_TIMEOUT_MS;
}

// 任务运行期间定时把 heartbeatAt 写回任务文件（只改 running 的那条；任务一结束就不再写）。
//   返回 stop()：幂等；会等最后一次心跳写完，保证"完成记录"不会被一条迟到的心跳盖回 running。
function startHeartbeat(jobId, rel) {
  let stopped = false;
  let writing = Promise.resolve();
  const timer = setInterval(() => {
    if (stopped) return;
    writing = writing.then(async () => {
      if (stopped) return;
      const cur = await readState(jobId, rel).catch(() => ({ ok: false }));
      if (!cur.ok || String(cur.data?.status) !== "running") return;
      if (stopped) return;
      await writeState(jobId, rel, { ...cur.data, pid: process.pid, heartbeatAt: nowIso() }).catch(() => {});
    }).catch(() => {});
  }, HEARTBEAT_INTERVAL_MS);
  timer.unref?.();
  return async function stopHeartbeat() {
    stopped = true;
    clearInterval(timer);
    await writing.catch(() => {});
  };
}
// 任务完成（成功/失败/被打断）后的回调：server 用它把"等后台任务而停下的总控"叫醒
//   （用户 2026-10-25 定：不能总控自己停在那儿没人管）。
const DONE_HOOKS = [];
export function onTaskDone(fn) {
  if (typeof fn === "function") DONE_HOOKS.push(fn);
}
async function fireTaskDone(jobId, task) {
  for (const fn of DONE_HOOKS) {
    try { await fn(jobId, task); } catch { /* 钩子失败不影响任务本身 */ }
  }
}

function newId() {
  return `task-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function isRunningTask(id) {
  return RUNNING.has(String(id || ""));
}

// 提交一个后台任务；返回 taskId（状态已落盘为 running）。
//   fn 会收到 taskId（老调用不接参数也没关系）：长任务跑到一半才确定的事实（例：出片落在哪台节点）
//   用 setTaskMeta(taskId, …) 补进自己的 meta。
export async function startTask(jobId, { kind, label = "", meta = {} }, fn) {
  const id = newId();
  const rel = `tasks/${id}.json`;
  const base = {
    id, kind: String(kind || "task"), label: String(label || ""), meta,
    status: "running", startedAt: nowIso(), finishedAt: "", ok: null, summary: "", error: "",
    // 判活用的两样（用户 2026-11-16）：哪个进程在跑、最后一次心跳是什么时候。
    pid: process.pid, heartbeatAt: nowIso(),
  };
  // **先占 RUNNING，再写 running 文件**（用户 2026-11-11 实障：文件已写 running、内存还没登记时，
  //   并发的 listTasks/getTask 会把它判成"running 但没人跑"→ 假的 interrupted → 总控反复重试建模）。
  RUNNING.set(id, Promise.resolve());
  let stopHeartbeat = async () => {};
  try {
    await writeState(jobId, rel, base);
  } catch (error) {
    RUNNING.delete(id);
    throw error;
  }
  // 文件落盘后开始心跳（每 20 秒一次）——重启后别的进程/下一次启动能凭它认出"这条还在跑"。
  stopHeartbeat = startHeartbeat(jobId, rel);
  let finalRecord = null;
  const promise = (async () => {
    try {
      const out = await fn(id);
      const ok = out?.ok !== false;
      const done = {
        ...base, meta: { ...(base.meta || {}), ...(LIVE_META.get(id) || {}) }, status: ok ? "done" : "failed", ok,
        finishedAt: nowIso(), summary: String(out?.summary || ""), error: String(out?.error || ""),
      };
      // 先停心跳再写完成记录（否则一条迟到的心跳会把 done 盖回 running）。
      await stopHeartbeat();
      await writeState(jobId, rel, done).catch(() => {});
      await logEvent(jobId, {
        type: "task", phase: ok ? "done" : "failed", taskId: id, kind: base.kind,
        summary: done.summary, error: done.error,
      }).catch(() => {});
      finalRecord = done;
      return done;
    } catch (error) {
      const failed = {
        ...base, meta: { ...(base.meta || {}), ...(LIVE_META.get(id) || {}) }, status: "failed", ok: false, finishedAt: nowIso(),
        summary: "", error: String(error?.message || error).slice(0, 500),
      };
      await stopHeartbeat();
      await writeState(jobId, rel, failed).catch(() => {});
      await logEvent(jobId, {
        type: "task", phase: "failed", taskId: id, kind: base.kind, error: failed.error,
      }).catch(() => {});
      finalRecord = failed;
      return failed;
    } finally {
      await stopHeartbeat();
      RUNNING.delete(id);
      // 任务结束（成功/失败）→ 通知等它的总控（用户 2026-10-25 定：不能停在那儿没人管）。
      if (finalRecord) await fireTaskDone(jobId, finalRecord);
      LIVE_META.delete(id);
    }
  })();
  RUNNING.set(id, promise);
  await logEvent(jobId, { type: "task", phase: "start", taskId: id, kind: base.kind, label: base.label, meta }).catch(() => {});
  return id;
}

// 把一条"文件写着 running、但心跳已超时"的记录如实改成 interrupted（幂等：已是 interrupted 就不再动）。
//   返回是否真的改了（启动扫描用它计数）。
async function markInterrupted(jobId, id, t) {
  const rel = `tasks/${String(id)}.json`;
  const silentMs = heartbeatAgeMs(t);
  const patched = {
    ...t, status: "interrupted", ok: false, finishedAt: nowIso(),
    error: `心跳超时：最后心跳 ${t.heartbeatAt || "（旧记录没有心跳）"}，已超过 ${Math.round(HEARTBEAT_TIMEOUT_MS / 1000)} 秒没有更新，`
      + "判定后台任务已中断（服务重启或进程退出；产物可能不完整，重跑该步骤即可）",
  };
  await writeState(jobId, rel, patched).catch(() => {});
  // 建模任务被判定中断 → 统一记一条（含场景/任务/原因/跑了多久），便于事后核对到底断在哪。
  if (String(t.kind) === "previs:model") {
    const startedMs = Date.parse(String(t.startedAt || ""));
    await logEvent(jobId, {
      type: "previs", phase: "model-interrupted", scene: String(t?.meta?.scene || ""), taskId: String(id),
      reason: "heartbeat-timeout", lastHeartbeatAt: String(t.heartbeatAt || ""),
      silentMs: Number.isFinite(silentMs) ? Math.round(silentMs) : null,
      elapsedMs: Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : null,
      note: "心跳超过 60 秒没有更新：判定这次建模已中断（不是仍在别的进程里跑）",
    }).catch(() => {});
  }
  return true;
}

export async function getTask(jobId, id) {
  const res = await readState(jobId, `tasks/${String(id)}.json`);
  if (!res.ok) return { ok: false, missing: true, error: `没有这个任务：${id}` };
  const t = res.data || {};
  if (t.status === "running" && !RUNNING.has(String(id))) {
    // 本进程里没有这条 Promise：**先看心跳**（用户 2026-11-16）——
    //   心跳仍新鲜 → 别的进程还在跑，照旧当 running（重启后不再误判"被打断"、不再重提建模）。
    if (isHeartbeatFresh(t)) return { ok: true, task: t, aliveByHeartbeat: true };
    // 心跳也超时了 → 确实没人跑，如实标 interrupted。
    await markInterrupted(jobId, id, t);
    const after = await readState(jobId, `tasks/${String(id)}.json`).catch(() => ({ ok: false }));
    return { ok: true, task: after.ok ? after.data : { ...t, status: "interrupted", ok: false }, swept: true };
  }
  return { ok: true, task: withLiveMeta(t) };
}

// 服务启动时主动扫一遍所有任务目录（用户 2026-11-16）：心跳超时的 running → interrupted。
//   一次、幂等；本进程内存里的 RUNNING 优先（不会动自己正在跑的）。
export async function sweepStaleTasks() {
  let patched = 0;
  const dirs = await fs.readdir(DATA_DIR, { withFileTypes: true }).catch(() => []);
  for (const dir of dirs) {
    if (!dir.isDirectory() || !/^job-/.test(dir.name)) continue;
    const names = await fs.readdir(path.join(DATA_DIR, dir.name, "tasks")).catch(() => []);
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const got = await getTask(dir.name, name.slice(0, -5)).catch(() => null);
      if (got?.swept) patched += 1;
    }
  }
  return { ok: true, patched };
}

// 列出该任务的后台任务（新的在前）；顺手把"running 但没人跑"的标成 interrupted。
export async function listTasks(jobId, { kind = "", status = "" } = {}) {
  const dir = stateFile(jobId, "tasks");
  const names = await fs.readdir(dir).catch(() => []);
  const items = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const got = await getTask(jobId, name.slice(0, -5));
    if (!got.ok) continue;
    const t = got.task;
    if (kind && String(t.kind) !== kind) continue;
    if (status && String(t.status) !== status) continue;
    items.push(t);
  }
  items.sort((a, b) => String(b.startedAt).localeCompare(String(a.startedAt)));
  return items;
}

// 找某类/某场景最近的一个任务（cycle 用它判断"建模是不是还在后台跑"）。
export async function findTask(jobId, { kind, scene = "" } = {}) {
  const items = await listTasks(jobId, { kind });
  const hit = items.filter((t) => !scene || String(t?.meta?.scene || "") === String(scene));
  // **有 running 就优先返回 running**（用户 2026-11-11）：否则一条更新的 interrupted 记录会把
  //   仍在跑的长任务盖住 → 总控以为没人在建，又提交一条，多个 Blender 同时渲同一个场景。
  return hit.find((t) => String(t?.status) === "running") || hit[0] || null;
}

// 给总控看的一段事实（只列正在跑 / 最近失败的）。
export async function tasksFactText(jobId) {
  const items = await listTasks(jobId);
  const running = items.filter((t) => t.status === "running");
  const failed = items.filter((t) => t.status === "failed" || t.status === "interrupted").slice(0, 3);
  if (!running.length && !failed.length) return "";
  const lines = [];
  if (running.length) {
    lines.push("正在后台跑的步骤：");
    for (const t of running) {
      lines.push(`- ${t.label || t.kind}（${t.id}）开始于 ${t.startedAt}${t?.meta?.scene ? `，场景「${t.meta.scene}」` : ""}`);
    }
    lines.push("（这些不用等：先做别的能做的，完成后再调 `check_task` / 重新 prepare；不要为等它空转）");
  }
  if (failed.length) {
    lines.push("最近失败/被中断的后台步骤：");
    for (const t of failed) lines.push(`- ${t.label || t.kind}（${t.id}）${t.status}：${t.error || t.summary || "（无说明）"}`);
  }
  return lines.join("\n");
}
