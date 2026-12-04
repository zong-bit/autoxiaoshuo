// 本机 GPU 互斥闸门（用户 2026-11-11）：
//   「Blender 渲染和 ComfyUI 要分开，撞到一起两个都跑不完、可能直接崩」。
//   本机 Blender 白模渲染与本机 ComfyUI（127.0.0.1 / 本机网卡地址）共用一块 GPU →
//   **两者同一时刻只许一个在跑**；远端节点（3080 / 3080ti / Mac）不受影响。
//
// 口径（只做排队，不改任何生成参数）：
//   · Blender 侧：拿不到就**等**（FIFO；轮到它时先占住，再起 blender.exe）；
//   · 本机 ComfyUI 侧：Blender 占着就等；同时选节点会先把本机节点标忙，优先派远端（见 nodes.js）；
//   · 只在本进程内生效（多进程各跑各的时候用节点的 /queue 忙闲兜底）。
import os from "node:os";
import { execFile } from "node:child_process";
import { markLlmFirstPhaseDone } from "./llmPhase.js";
import { markResourceWait, clearResourceWait } from "./prepRuntime.js";
// 取消要**立刻停**（用户 2026-11-30 实障：取消后一直显示"运行中"——Blender 闸门在排队、
//   以及卸 Strata/Kimodo 的几十秒都不看取消信号，总控这一轮永远退不出来）。
import { jobSignal } from "./jobCancel.js";

let holder = "";      // "" | "blender" | "comfy"
const WAITERS = [];   // { kind, resolve, cleanup }
let blenderWaiting = 0;

// **ComfyUI ↔ Blender 是否同一台主机**（2026-12-03 可配置）：
//   true（默认）＝共用一块 GPU → 互斥；false＝不同机器/多卡 → 各跑各的（Blender 之间仍串行，因为共写 .blend）。
//   由 nodes.js 每次探测时按 settings.compute.blenderSameHost 写入（唯一热读入口）。
let BLENDER_SAME_HOST = true;
export function setBlenderSameHost(v) { BLENDER_SAME_HOST = v !== false; }
export function blenderSameHost() { return BLENDER_SAME_HOST; }

// ── GPU 预约（用户 2026-11-20）────────────────────────────────────────────
// 要解决的问题：视频/Blender **已经提交、还没拿到闸门**的那段时间，本机 LLM 路由还认为"GPU 空闲"，
//   于是把请求分到本机 Strata；Strata 立刻重载 39.97 GiB arena，和视频抢内存 → 引擎自己退出（无 traceback）。
// 预约的语义（**不是排队占位**）：
//   · 只在"本机出片任务真的提交了"时创建，只影响**路由**（本机 LLM 端点先让开），不阻塞任何任务；
//   · 必须**心跳**：默认 90 秒没心跳自动过期；另有 45 分钟硬上限。任务失败/取消/超时都会释放；
//   · 过期/释放后路由立刻恢复——不会留下"不干活还占着"的幽灵。
const RESERVATIONS = new Map(); // id -> { kind, at, beat, ttlMs, note }
let reserveSeq = 0;
const RESERVE_TTL_MS = 90 * 1000;
const RESERVE_HARD_MS = 45 * 60 * 1000;

export function reserveLocalGpu(kind, { ttlMs = RESERVE_TTL_MS, note = "" } = {}) {
  const id = `gpu-${Date.now().toString(36)}-${++reserveSeq}`;
  RESERVATIONS.set(id, {
    kind: String(kind || "comfy"), at: Date.now(), beat: Date.now(),
    ttlMs: Math.max(10_000, Number(ttlMs) || RESERVE_TTL_MS), note: String(note || ""),
  });
  return id;
}
export function heartbeatLocalGpu(id) { const r = RESERVATIONS.get(id); if (r) r.beat = Date.now(); }
export function releaseLocalGpuReservation(id) { if (id) RESERVATIONS.delete(id); }

// 当前有效的预约（顺手清掉过期/超时的）；没有就返回 null。
export function localGpuReserved() {
  const now = Date.now();
  let out = null;
  for (const [id, r] of [...RESERVATIONS.entries()]) {
    if (now - r.beat > r.ttlMs || now - r.at > RESERVE_HARD_MS) { RESERVATIONS.delete(id); continue; }
    if (!out) out = { kind: r.kind, since: r.at, note: r.note };
  }
  return out;
}

export function localGpuState() {
  return { holder, blenderWaiting, reserved: localGpuReserved() };
}

// **显卡功率**（用户 2026-12-01 实障：H3 卡死时 GPU 利用率仍显示 100%，只有功率会掉下来）：
//   满功率约 150W ＝ 真的在算；≈50W ＝ 卡死，永远出不来 → 直接判失败/取消。
//   只在 Windows + nvidia-smi 可用时返回数字；读不到就返回 null（远端节点没有这个指标，不误判）。
let POWER_CACHE = { at: 0, w: null };
export async function readGpuPowerWatts({ cacheMs = 10000 } = {}) {
  if (Date.now() - POWER_CACHE.at < cacheMs) return POWER_CACHE.w;
  POWER_CACHE = { at: Date.now(), w: null };
  try {
    const out = await new Promise((resolve, reject) => {
      execFile("nvidia-smi", ["--query-gpu=power.draw", "--format=csv,noheader,nounits"], { windowsHide: true, timeout: 4000 },
        (error, stdout) => (error ? reject(error) : resolve(String(stdout || ""))));
    });
    const w = Number(out.trim().split(/\r?\n/)[0]);
    POWER_CACHE.w = Number.isFinite(w) && w > 0 ? w : null;
  } catch { POWER_CACHE.w = null; }
  return POWER_CACHE.w;
}

export function isLocalHost(host) {
  const h = String(host || "").trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!h) return false;
  if (["127.0.0.1", "localhost", "::1", "0.0.0.0"].includes(h)) return true;
  const addrs = new Set();
  for (const list of Object.values(os.networkInterfaces() || {})) {
    for (const a of list || []) {
      const addr = String(a?.address || "").toLowerCase().replace(/^\[|\]$/g, "").split("%")[0];
      if (addr) addrs.add(addr);
    }
  }
  return addrs.has(h.split("%")[0]);
}

export function isLocalUrl(url) {
  try { return isLocalHost(new URL(String(url || "")).hostname); } catch { return false; }
}

function makeRelease(kind) {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    if (holder === kind) holder = "";
    const next = WAITERS.shift();
    if (!next) return;
    if (next.kind === "blender") blenderWaiting = Math.max(0, blenderWaiting - 1);
    next.cleanup?.();
    occupy(next.kind, next.jobId);
    next.resolve(makeRelease(next.kind));
  };
}

// 占住本机 GPU 的**唯一入口**：一旦真开工，就说明**这个任务**的第一阶段 LLM 推理基本结束——
//   之后这个任务不再往 +2（3080Ti / 本机 Strata）派新请求（用户 2026-11-14），把本机 GPU 让给出片。
//   **必须带 jobId**：多个任务并行时，A 任务渲片不能把 B 任务的 +2 一起关掉
//   （实测 job-7cbcfc：旧任务每 45s 起一次 Blender，把新任务的 3080/本机推理全关了）。
function occupy(kind, jobId = "") {
  holder = kind;
  const job = String(jobId || "").trim();
  if (job) markLlmFirstPhaseDone(`本机 GPU 要开工（${kind}）`, { jobId: job });
  return makeRelease(kind);
}

// **非阻塞**占用（用户 2026-11-17）：本机推理端只"能接就接、接不到就让"，绝不排队。
//   排队会让一条 LLM 请求卡在出片后面几分钟；这里拿不到就立刻返回 null，调用方回主端点。
export function tryAcquireLocalGpu(kind, { jobId = "" } = {}) {
  const k = String(kind || "comfy");
  if (holder) return null;
  return occupy(k, jobId);
}

// 拿本机 GPU 闸门：拿到＝返回 release；被 signal 取消＝返回 null。
//   jobId：这个 GPU 活属于哪个任务（用于只关那个任务的第一阶段闸门）。
export function acquireLocalGpu(kind, { signal = null, jobId = "" } = {}) {
  const k = String(kind || "comfy");
  if (signal?.aborted) return Promise.resolve(null);
  if (!holder) return Promise.resolve(occupy(k, jobId));
  return new Promise((resolve) => {
    const waiter = { kind: k, resolve, cleanup: null, jobId };
    const onAbort = () => {
      const i = WAITERS.indexOf(waiter);
      if (i < 0) return;
      WAITERS.splice(i, 1);
      if (waiter.kind === "blender") blenderWaiting = Math.max(0, blenderWaiting - 1);
      resolve(null);
    };
    if (signal) {
      if (signal.aborted) { resolve(null); return; }
      signal.addEventListener("abort", onAbort, { once: true });
      waiter.cleanup = () => signal.removeEventListener("abort", onAbort);
    }
    WAITERS.push(waiter);
    if (k === "blender") blenderWaiting += 1;
  });
}

// **所有会起 Blender 的子进程都走这里**（用户 2026-11-12 实障）：
//   白模渲染 / 预演视频（tools/previs-video.mjs、previs-run.mjs）/ 位置关系图，都必须全局串行——
//   它们共写同一个 `scene3d/<场景>/<场景>-白模.blend`，并抢同一块本机 GPU。
//   以前只给 runBlenderLocal 加了锁，previs-video.mjs 这条路径没锁 → 多个段的预演同时渲，
//   互相覆盖 .blend，出现"whitemodel.py 没写出 .blend"和**大面积纯白帧**（job-c88fbb 实障）。
// **起 Blender 前先卸载本机 ComfyUI 的模型**（用户 2026-11-12）：只互斥不够，模型还占着显存/内存。
let comfyFreeHook = null;
let lastFreeAt = 0;
export function setComfyFreeHook(fn) { comfyFreeHook = typeof fn === "function" ? fn : null; }

// **起 Blender 前也要把本机 Kimodo（动作服务）请走**（用户 2026-11-12）：
//   它 4bit 文本编码器 + 扩散常驻要占 11+ GB，比 ComfyUI 还狠；不卸就等着 OOM。
let kimodoFreeHook = null;
export function setKimodoFreeHook(fn) { kimodoFreeHook = typeof fn === "function" ? fn : null; }
export async function freeKimodoForGpu() {
  if (kimodoFreeHook) await kimodoFreeHook().catch(() => {});
}

// 本机 Strata（推理端）同样要让路：44 GB 内存 + 11 GB 显存，比前两个都狠。
let strataFreeHook = null;
export function setStrataFreeHook(fn) { strataFreeHook = typeof fn === "function" ? fn : null; }
export async function freeStrataForGpu() {
  if (strataFreeHook) await strataFreeHook().catch(() => {});
}

// 不同机模式：Blender 只与**其它 Blender** 串行（共写同一个 .blend），不等 ComfyUI、不卸本机模型。
let BLENDER_ONLY_CHAIN = Promise.resolve();
async function withBlenderOnlySlot(fn, { jobId = "" } = {}) {
  const sig = jobId ? jobSignal(jobId) : null;
  const aborted = () => Object.assign(new Error("已取消"), { name: "AbortError" });
  if (sig?.aborted) throw aborted();
  let releaseChain = () => {};
  const gate = new Promise((resolve) => { releaseChain = resolve; });
  const prev = BLENDER_ONLY_CHAIN;
  BLENDER_ONLY_CHAIN = prev.then(() => gate).catch(() => {});
  await prev.catch(() => {});
  try {
    if (sig?.aborted) throw aborted();
    return await fn();
  } finally {
    releaseChain();
  }
}

export async function withBlenderSlot(fn, { jobId = "" } = {}) {
  // ComfyUI 与 Blender 不同机 → 不互斥（各跑各的）；Blender 之间仍串行。
  if (!blenderSameHost()) return withBlenderOnlySlot(fn, { jobId });
  // **准备链里的 Blender 等待/渲染期间，让出 LLM 槽位**（用户 2026-11-20：资源分层）。
  //   视频出片几十分钟时，Blender 在 FIFO 里等；这段等待以前照样占着 LLM 槽位 → 推理端整段闲置。
  //   **取消要立刻停**（用户 2026-11-30）：排队、卸 Strata/Kimodo、起 Blender 之前都看任务信号，
  //   否则取消后这一轮会卡在"等闸门/卸模型"里，界面一直显示运行中。
  const sig = jobId ? jobSignal(jobId) : null;
  const aborted = () => Object.assign(new Error("已取消"), { name: "AbortError" });
  if (sig?.aborted) throw aborted();
  markResourceWait("blender");
  const release = await acquireLocalGpu("blender", { jobId, signal: sig });
  if (!release) { clearResourceWait(); throw aborted(); }
  try {
    if (sig?.aborted) throw aborted();
    // 从其它本机推理切到 Blender：先停 Strata，再退 Kimodo，最后卸 ComfyUI 模型，腾干净再起 Blender。
    await freeStrataForGpu();
    if (sig?.aborted) throw aborted();
    await freeKimodoForGpu();
    if (sig?.aborted) throw aborted();
    //   60 秒内只卸一次（按镜渲会连续起很多次 Blender，不能每镜都打一次 /free）。
    if (comfyFreeHook && Date.now() - lastFreeAt > 60000) {
      lastFreeAt = Date.now();
      await comfyFreeHook().catch(() => {});
    }
    if (sig?.aborted) throw aborted();
    return await fn();
  } finally {
    release?.();
    clearResourceWait();
  }
}
