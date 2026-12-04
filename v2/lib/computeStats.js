// 算力利用率采样（**唯一一份实现**）：给「出片端到底跑满了没有」「3080 推理端用了多少」一个**显式数字**。
//
// 用户 2026-11-09 口径：
//   · ComfyUI 两个节点的利用率 **从第一次草稿开始计算**（之前的剧本/分镜/建模阶段 GPU 本来就闲着，不该拉低分母）；
//   · 3080 推理端的利用率 **从开始任务开始计算**（任务一开跑，LLM 就该被算进来）。
//   所以除了 5/15/60 分钟滚动窗口，还维护"自锚点以来"的累计计数（不受 65 分钟保留窗口限制）：
//     nodeAnchor ＝ 本任务第一次草稿真正开始渲染的时刻；llmAnchor ＝ 任务开始的时刻。
// **只看单个任务**（用户 2026-11-28 再次明确）：利用率**不跨任务累计**，每个任务各算各的——
//   样本按 jobId 归属；计数器/锚点按任务分开存；新任务开始就把自己的计数清零；
//   上一个任务的滚动窗口不会混进这个任务，任务停下后也不再往它名下记空闲采样。
//   面板默认显示"正在跑的那个任务"（没有在跑就显示最近跑过的那个）。
//
// 采样口径（如实，不美化成"跑满"）：
//   · 节点忙 ＝ `/queue` 的 **running > 0**（真在出片/出图，GPU 被占）。只有排队没跑**不算**占用
//     （那是"排到队里等着"，另记 queueDepth，避免把排队当成算力已用）。
//   · 节点 GPU 被占 ＝ 出片忙 **或** 同机 LLM 在推理（两台服务共用一块 GPU，见 nodes.js 的同机互斥）。
//   · 备用 LLM 忙 ＝ `/metrics` 的 live.state ∈ reading/generating/prefill/decoding 或 live.queued > 0。
//   · 采样间隔 10 秒；滚动窗口保留最近 65 分钟；锚点以来的比例用累计计数（全程有效）。
import fs from "node:fs/promises";
import path from "node:path";
import { listComputeNodes, resolveNodes, queueDepthLimit } from "./nodes.js";
import { loadSettings, resolveLlmNodes } from "./settings.js";
import { llmLiveBusy, secondarySettings, llmActiveCountFor, nodeSettings } from "./llm.js";
import { isLocalUrl, localGpuState } from "./localGpu.js";
import { jobDir, DATA_DIR } from "./paths.js";

export const UTIL_SAMPLE_MS = 10 * 1000;
export const UTIL_WINDOWS_MIN = [5, 15, 60];
const KEEP_MS = 65 * 60 * 1000;

// 每个样本：{ t, jobId, nodes: [{ id, name, baseUrl, online, busy, gpuBusy, queueDepth }], llm: {...} }
const samples = [];
let timer = null;
let lastError = "";
let lastSampleAt = 0;

// —— 任务归属（用户 2026-11-28：利用率只看单个任务，不跨任务）——
// activeJobId：此刻在跑的任务（采样只记到它名下）；lastJobId：最近跑过的任务（停下后仍显示它的最终数字）。
let activeJobId = "";
let lastJobId = "";
// 每个任务一套起算点/计数器（**互不相加**）。
const jobStates = new Map(); // jobId → { nodeAnchor, llmAnchor, nodeCounters, llmCounters, llmPrimaryCounters, llmLocalCounters, localGpuCounters }

function newJobState() {
  return {
    nodeAnchor: 0,   // 第一次草稿开始渲染（ComfyUI 利用率起算）
    llmAnchor: 0,    // 任务开始（推理利用率起算）
    nodeCounters: new Map(), // baseUrl → { total, busy, gpuBusy, blocked }
    llmCounters: { total: 0, busy: 0 },
    llmPrimaryCounters: { total: 0, busy: 0 },
    llmLocalCounters: { total: 0, busy: 0 },
    localGpuCounters: { total: 0, busy: 0 },
  };
}

function jobStateOf(jobId) {
  const key = String(jobId || "");
  if (!key) return null;
  let st = jobStates.get(key);
  if (!st) {
    st = newJobState();
    jobStates.set(key, st);
  }
  return st;
}

function stateToJson(st) {
  return {
    nodeAnchor: st.nodeAnchor,
    llmAnchor: st.llmAnchor,
    nodeCounters: [...st.nodeCounters.entries()],
    llmCounters: st.llmCounters,
    llmPrimaryCounters: st.llmPrimaryCounters,
    llmLocalCounters: st.llmLocalCounters,
    localGpuCounters: st.localGpuCounters,
  };
}

function stateFromJson(doc) {
  const st = newJobState();
  st.nodeAnchor = Number(doc?.nodeAnchor) || 0;
  st.llmAnchor = Number(doc?.llmAnchor) || 0;
  st.nodeCounters = new Map(Array.isArray(doc?.nodeCounters) ? doc.nodeCounters : []);
  for (const key of ["llmCounters", "llmPrimaryCounters", "llmLocalCounters", "localGpuCounters"]) {
    const v = doc?.[key];
    st[key] = v && typeof v === "object" ? { total: Number(v.total) || 0, busy: Number(v.busy) || 0 } : { total: 0, busy: 0 };
  }
  return st;
}

// **采样状态持久化**（用户 2026-11-19：重启后利用率全变成"等第一次草稿"，等于没有）。
//   以前 samples/锚点/累计计数都只在本进程内存里：每次重启（改代码、看护重启）全部归零，
//   面板上所有节点都退回"还没开始"。这里每 10 秒把这份状态原子写盘，启动时先恢复再采样。
const UTIL_STATE_FILE = path.join(DATA_DIR, "_compute-util.json");
let persistTimer = null;

async function persistUtilState() {
  // 只持久化最近的若干任务（每任务一套计数；太久远的直接丢掉，文件不会越滚越大）。
  const keepJobs = [...jobStates.entries()]
    .sort((a, b) => (b[1].llmAnchor || 0) - (a[1].llmAnchor || 0))
    .slice(0, 20);
  for (const id of [...jobStates.keys()]) {
    if (!keepJobs.some(([k]) => k === id)) jobStates.delete(id);
  }
  const body = {
    at: new Date().toISOString(),
    activeJobId, lastJobId,
    samples,
    jobStates: keepJobs.map(([id, st]) => [id, stateToJson(st)]),
    lastSampleAt, lastError,
  };
  try {
    await fs.mkdir(DATA_DIR, { recursive: true });
    const tmp = `${UTIL_STATE_FILE}.tmp-${process.pid}`;
    await fs.writeFile(tmp, `${JSON.stringify(body)}\n`, "utf8");
    await fs.rename(tmp, UTIL_STATE_FILE);
  } catch {}
}

function persistSoon() {
  if (persistTimer) return;
  persistTimer = setTimeout(() => {
    persistTimer = null;
    persistUtilState().catch(() => {});
  }, 1500);
  if (typeof persistTimer.unref === "function") persistTimer.unref();
}

async function restoreUtilState() {
  try {
    const raw = await fs.readFile(UTIL_STATE_FILE, "utf8");
    const doc = JSON.parse(raw);
    if (!doc || typeof doc !== "object") return false;
    // 旧格式（没有按任务分开的 jobStates）直接不恢复：那时是跨任务累计的数，不能当成本任务的。
    if (!Array.isArray(doc.jobStates)) return false;
    activeJobId = String(doc.activeJobId || "");
    lastJobId = String(doc.lastJobId || "");
    lastSampleAt = Number(doc.lastSampleAt) || 0;
    lastError = String(doc.lastError || "");
    const keep = Date.now() - KEEP_MS;
    samples.length = 0;
    for (const s of Array.isArray(doc.samples) ? doc.samples : []) {
      if (!s || Number(s.t) < keep) continue;
      samples.push({ ...s, jobId: String(s.jobId || "") });
    }
    jobStates.clear();
    for (const pair of doc.jobStates) {
      if (!Array.isArray(pair) || !pair[0]) continue;
      jobStates.set(String(pair[0]), stateFromJson(pair[1]));
    }
    return true;
  } catch {
    return false;
  }
}

// 推理端点视图（统一口径 2026-12-03）：llm.nodes 存在时按节点解析；否则回落到旧的主/备/extra。
//   primary＝主节点；secondary＝第一个启用的非主节点（用于展示"有没有别的端在跑"）；
//   locals＝所有启用且地址在本机的节点（Strata 这类吃本机 GPU 的端）。
function llmEndpointViews(settings) {
  const llm = settings?.llm || {};
  if (Array.isArray(llm.nodes) && llm.nodes.length) {
    const nodes = resolveLlmNodes({ llm });
    const primaryNode = nodes.find((n) => n.primary) || nodes[0];
    const rest = nodes.filter((n) => n !== primaryNode && n.enabled && String(n.baseUrl || "").trim());
    return {
      primary: primaryNode && String(primaryNode.baseUrl || "").trim() ? nodeSettings(llm, primaryNode) : null,
      secondary: rest.length ? nodeSettings(llm, rest[0]) : null,
      locals: nodes.filter((n) => n.enabled && String(n.baseUrl || "").trim() && isLocalUrl(n.baseUrl)).map((n) => nodeSettings(llm, n)),
    };
  }
  const extras = Array.isArray(llm.extra) ? llm.extra : [];
  const locals = extras
    .filter((x) => x && x.enabled === true && String(x.baseUrl || "").trim() && isLocalUrl(x.baseUrl))
    .map((e) => {
      const merged = { ...llm, ...e };
      delete merged.secondary;
      delete merged.extra;
      merged.maxConcurrency = Math.max(1, Number(e.maxConcurrency) || 1);
      merged.role = "extra";
      return merged;
    });
  return {
    primary: String(llm.baseUrl || "").trim() ? llm : null,
    secondary: secondarySettings(llm),
    locals,
  };
}

// llm.extra / llm.nodes 里**本机地址**的那一个（合并成一份可调用的端点配置）；没配 → null。
function localExtraSettings(settings) {
  return llmEndpointViews(settings).locals[0] || null;
}

function trim(now) {
  const floor = now - KEEP_MS;
  while (samples.length && samples[0].t < floor) samples.shift();
}

// **任务开始**：显式新建/复跑任务时调用（把这个任务的计数清零；ComfyUI 等"第一次草稿"再起算）。
//   jobId 必传：利用率按任务分开记，新任务不会接着用上一个任务的数。
export function resetTaskAnchors(jobId = "") {
  const id = String(jobId || activeJobId || "");
  if (id) {
    activeJobId = id;
    lastJobId = id;
  }
  const st = newJobState();
  st.llmAnchor = Date.now();
  jobStates.set(id, st);
  persistSoon();
}

// 续跑/看护叫醒时调用：只在这个任务**没有起算点**时补一个（用任务目录创建时间，接近真实开始），不覆盖已有锚点。
export async function ensureTaskAnchor(jobId) {
  const id = String(jobId || "");
  if (!id) return;
  activeJobId = id;
  lastJobId = id;
  const st = jobStateOf(id);
  if (st.llmAnchor) {
    persistSoon();
    return;
  }
  const stat = await fs.stat(jobDir(id)).catch(() => null);
  const birth = Number(stat?.birthtimeMs);
  st.llmAnchor = Number.isFinite(birth) && birth > 0 ? birth : Date.now();
  persistSoon();
}

// **任务跑完/停下**：不再把这个任务的空闲时间算进它的利用率（用户 2026-11-28：只看任务本身）。
//   任务再续跑时 ensureTaskAnchor 会把它重新设为 active，锚点与已有计数都保留。
export function endTask(jobId) {
  const id = String(jobId || "");
  if (!id || activeJobId !== id) return;
  activeJobId = "";
  persistSoon();
}

// **第一次草稿真正开始渲染**：media.js 在草稿档提交前调用（只认该任务的第一次；之后的草稿不重置）。
export function noteFirstDraft(jobId = "") {
  const id = String(jobId || activeJobId || lastJobId || "");
  if (id) activeJobId = id;
  const st = jobStateOf(id);
  if (!st) return;
  if (!st.llmAnchor) st.llmAnchor = Date.now(); // 兜底：没走过任务开始也要有个起点
  if (st.nodeAnchor) return;
  st.nodeAnchor = Date.now();
  st.nodeCounters = new Map();
  persistSoon();
}

// 当前展示的那个任务的起算点（面板 / 总控事实都用它）。
function shownJobId(jobId = "") {
  return String(jobId || activeJobId || lastJobId || "");
}

export function anchorInfo(jobId = "") {
  const id = shownJobId(jobId);
  const st = id ? jobStates.get(id) : null;
  const nodeAnchor = st?.nodeAnchor || 0;
  const llmAnchor = st?.llmAnchor || 0;
  return {
    jobId: id || null,
    nodeSince: nodeAnchor ? new Date(nodeAnchor).toISOString() : null,
    llmSince: llmAnchor ? new Date(llmAnchor).toISOString() : null,
    nodeSinceMs: nodeAnchor || null,
    llmSinceMs: llmAnchor || null,
  };
}

// 采一次（不抛错：采样失败如实记 lastError，不影响主流程）。
export async function sampleOnce() {
  const settings = await loadSettings().catch(() => null);
  if (!settings) return null;
  let nodes = [];
  try {
    nodes = await listComputeNodes(settings, { probe: true });
  } catch (error) {
    lastError = `探测算力节点失败：${String(error?.message || error)}`;
    return null;
  }
  const views = llmEndpointViews(settings);
  const sec = views.secondary;
  const live = sec ? await llmLiveBusy(sec).catch(() => ({ ok: false, busy: false })) : null;
  // 主推理端（Mac，Splash）：和备用端同口径，直接问它的 /metrics。
  const primCfg = views.primary;
  const primLive = primCfg ? await llmLiveBusy(primCfg).catch(() => ({ ok: false, busy: false })) : null;
  // 本机推理端（4080 上的 Strata）：**本进程在途请求数**就是它此刻忙不忙（调度是唯一调用方）。
  const localCfg = views.locals[0] || null;
  const localActive = localCfg ? llmActiveCountFor(localCfg) : 0;
  const now = Date.now();
  // 样本归属到"此刻在跑的任务"；没有在跑的任务就记 jobId=""（不并进任何任务的分母）。
  const sampleJobId = activeJobId;
  const sample = {
    t: now,
    jobId: sampleJobId,
    nodes: nodes.map((n) => ({
      id: n.id, name: n.name, baseUrl: n.baseUrl,
      online: n.online === true,
      busy: n.online === true && Number(n.queueRunning) > 0,
      gpuBusy: n.online === true && (Number(n.queueRunning) > 0 || n.llmBusy === true),
      queueDepth: n.online === true ? Number(n.queueLength) || 0 : 0,
      // 被互斥/策略挡住、当前不可派（用户 2026-11-16）：**不许在统计里显示成空闲**。
      blocked: n.blocked === true,
      blockedReason: String(n.blockedReason || ""),
    })),
    llm: sec
      ? {
        enabled: true,
        baseUrl: String(sec.baseUrl || ""),
        state: String(live?.state || ""),
        queued: Number(live?.queued) || 0,
        busy: live?.busy === true,
        known: live?.ok !== false,
      }
      : { enabled: false },
    llmPrimary: primCfg
      ? {
        enabled: true,
        baseUrl: String(primCfg.baseUrl || ""),
        state: String(primLive?.state || ""),
        queued: Number(primLive?.queued) || 0,
        busy: primLive?.busy === true,
        known: primLive?.ok !== false,
      }
      : { enabled: false },
    llmLocal: localCfg
      ? {
        enabled: true,
        baseUrl: String(localCfg.baseUrl || ""),
        state: localActive > 0 ? "generating" : "idle",
        inFlight: localActive,
        busy: localActive > 0,
        known: true,
      }
      : { enabled: false },
    // 本机 GPU 的其它占用者：Blender（白模）/ Kimodo（动作）。comfy 那一路已由 nodes 覆盖，
    //   这里 busy 只在"非 comfy 的 holder"时为 true，综合利用率并集时不会重复计数。
    localGpu: (() => {
      const g = localGpuState();
      const h = String(g?.holder || "");
      return {
        holder: h,
        reserved: Boolean(g?.reserved),
        blenderWaiting: Number(g?.blenderWaiting) || 0,
        busy: Boolean(h) && h !== "comfy",
      };
    })(),
  };
  samples.push(sample);
  trim(now);
  lastSampleAt = now;
  lastError = "";
  // 累计计数（只算**这个任务**锚点之后的样本）：这是"自第一次草稿/自任务开始"比例的唯一来源。
  const st = sampleJobId ? jobStates.get(sampleJobId) : null;
  if (st && st.nodeAnchor && now >= st.nodeAnchor) {
    for (const n of sample.nodes) {
      const c = st.nodeCounters.get(n.baseUrl) || { total: 0, busy: 0, gpuBusy: 0, blocked: 0 };
      c.total += 1;
      if (n.busy) c.busy += 1;
      if (n.gpuBusy) c.gpuBusy += 1;
      // 被互斥/策略挡住（如同机推理中）：**既不算忙、也不算空闲**（用户 2026-11-16）。
      if (n.blocked) c.blocked += 1;
      st.nodeCounters.set(n.baseUrl, c);
    }
  }
  if (st && st.llmAnchor && now >= st.llmAnchor && sample.llm.enabled && sample.llm.known !== false) {
    st.llmCounters.total += 1;
    if (sample.llm.busy) st.llmCounters.busy += 1;
  }
  if (st && st.llmAnchor && now >= st.llmAnchor && sample.llmPrimary.enabled && sample.llmPrimary.known !== false) {
    st.llmPrimaryCounters.total += 1;
    if (sample.llmPrimary.busy) st.llmPrimaryCounters.busy += 1;
  }
  if (st && st.llmAnchor && now >= st.llmAnchor && sample.llmLocal.enabled) {
    st.llmLocalCounters.total += 1;
    if (sample.llmLocal.busy) st.llmLocalCounters.busy += 1;
  }
  // 本机 GPU 的其它占用者（Blender / Kimodo）：与推理端同一锚点，只统计"非 comfy"部分。
  if (st && st.llmAnchor && now >= st.llmAnchor) {
    st.localGpuCounters.total += 1;
    if (sample.localGpu && sample.localGpu.busy) st.localGpuCounters.busy += 1;
  }
  persistSoon();
  return sample;
}

function ratio(hit, total) {
  if (!total) return null;
  return Math.round((hit / total) * 1000) / 1000;
}

// isExcluded（可选）：被互斥挡住、当前不可派的样本——**不算忙、也不算空闲**（从空闲里扣掉）。
function windowsOf(list, isBusy, valueOf = null, isExcluded = null) {
  const now = Date.now();
  const out = {};
  for (const minutes of UTIL_WINDOWS_MIN) {
    const from = now - minutes * 60000;
    const win = list.filter((s) => s.t >= from);
    const busyCount = win.filter(isBusy).length;
    const excludedCount = isExcluded ? win.filter(isExcluded).length : 0;
    const entry = {
      samples: win.length,
      busyRatio: ratio(busyCount, win.length),
      idleRatio: win.length ? ratio(Math.max(0, win.length - busyCount - excludedCount), win.length) : null,
    };
    if (isExcluded) entry.blockedRatio = ratio(excludedCount, win.length);
    if (valueOf) {
      const sum = win.reduce((acc, s) => acc + (Number(valueOf(s)) || 0), 0);
      entry.avg = win.length ? Math.round((sum / win.length) * 100) / 100 : null;
    }
    out[String(minutes)] = entry;
  }
  return out;
}

// 自锚点以来的比例（累计计数；锚点未到 → 全为 null，如实表示"还没开始算"）。
// excluded：被互斥挡住的样本数（不进空闲分母）。
function sinceOf(anchor, counters, excluded = 0) {
  if (!anchor || !counters || !counters.total) {
    return { startedAt: anchor ? new Date(anchor).toISOString() : null, minutes: anchor ? Math.round((Date.now() - anchor) / 60000) : null, samples: 0, busyRatio: null, idleRatio: null };
  }
  const busy = counters.busy || 0;
  const total = counters.total;
  return {
    startedAt: new Date(anchor).toISOString(),
    minutes: Math.round((Date.now() - anchor) / 60000),
    samples: total,
    busyRatio: ratio(busy, total),
    idleRatio: ratio(Math.max(0, total - busy - excluded), total),
  };
}

// 某个节点/LLM 的**当前**利用率汇总（不联网，读采样缓存/累计计数）。settings 只用来知道有哪些节点/是否配了备用端点。
// jobId 不传 = 显示"正在跑的任务"（没有在跑就显示最近跑过的那个）；传了就只看那一个任务。
export function computeUtilization(settings, jobId = "") {
  const now = Date.now();
  trim(now);
  const id = shownJobId(jobId);
  const st = id ? jobStates.get(id) || null : null;
  const nodeAnchor = st?.nodeAnchor || 0;
  const llmAnchor = st?.llmAnchor || 0;
  const nodeCounters = st?.nodeCounters || new Map();
  const llmCounters = st?.llmCounters || { total: 0, busy: 0 };
  const llmPrimaryCounters = st?.llmPrimaryCounters || { total: 0, busy: 0 };
  const llmLocalCounters = st?.llmLocalCounters || { total: 0, busy: 0 };
  const localGpuCounters = st?.localGpuCounters || { total: 0, busy: 0 };
  // **只取这个任务的样本**：滚动窗口绝不混入别的任务。
  const jobSamples = id ? samples.filter((s) => s.jobId === id) : [];
  // 实时状态（此刻在线/在跑）用最新一份样本，不受任务过滤影响——那是"现在"，不是"这个任务的历史"。
  const latestOf = (pick) => {
    for (let i = samples.length - 1; i >= 0; i -= 1) {
      const v = pick(samples[i]);
      if (v) return v;
    }
    return null;
  };
  const nodes = resolveNodes(settings);
  const views = llmEndpointViews(settings);
  const sec = views.secondary;
  const primCfg = views.primary;
  const nodeStats = nodes.map((n) => {
    const list = jobSamples
      .map((s) => ({ t: s.t, node: s.nodes.find((x) => x.baseUrl === n.baseUrl) }))
      .filter((x) => x.node);
    const last = latestOf((s) => s.nodes.find((x) => x.baseUrl === n.baseUrl));
    const c = nodeCounters.get(n.baseUrl) || { total: 0, busy: 0, gpuBusy: 0, blocked: 0 };
    return {
      id: n.id,
      name: n.name,
      baseUrl: n.baseUrl,
      depthLimit: queueDepthLimit(n),
      // 主口径：**本任务**自第一次草稿以来的累计比例（用户 2026-11-09 / 2026-11-28）
      since: sinceOf(nodeAnchor, c, c.blocked || 0),
      gpuSince: sinceOf(nodeAnchor, { total: c.total, busy: c.gpuBusy }),
      // 明细口径：滚动窗口（供悬停查看）；blocked（同机推理中/Blender 在渲）不算空闲。
      windows: windowsOf(list, (x) => x.node.busy === true, (x) => x.node.queueDepth, (x) => x.node.blocked === true),
      gpuWindows: windowsOf(list, (x) => x.node.gpuBusy === true),
      current: last
        ? {
          online: last.online, busy: last.busy, gpuBusy: last.gpuBusy, queueDepth: last.queueDepth,
          blocked: last.blocked === true, blockedReason: last.blockedReason || "",
        }
        : { online: null, busy: null, gpuBusy: null, queueDepth: null, blocked: null, blockedReason: "" },
    };
  });
  const llmList = jobSamples.filter((s) => s.llm?.enabled === true).map((s) => ({ t: s.t, llm: s.llm }));
  const llmLast = latestOf((s) => (s.llm?.enabled === true ? s.llm : null));
  const llmPrimaryList = jobSamples.filter((s) => s.llmPrimary?.enabled === true).map((s) => ({ t: s.t, llmPrimary: s.llmPrimary }));
  const llmPrimaryLast = latestOf((s) => (s.llmPrimary?.enabled === true ? s.llmPrimary : null));
  // 本机推理端（4080 上的 Strata）：与本机/远端 LLM 同一套口径（自任务开始累计 + 5/15/60 分钟滚动）。
  const localCfg = localExtraSettings(settings);
  const llmLocalList = jobSamples.filter((s) => s.llmLocal?.enabled === true).map((s) => ({ t: s.t, llmLocal: s.llmLocal }));
  const llmLocalLast = latestOf((s) => (s.llmLocal?.enabled === true ? s.llmLocal : null));
  const localGpuList = jobSamples.filter((s) => s.localGpu).map((s) => ({ t: s.t, localGpu: s.localGpu }));
  const localGpuLast = latestOf((s) => s.localGpu || null);
  return {
    sampleMs: UTIL_SAMPLE_MS,
    windowsMinutes: UTIL_WINDOWS_MIN,
    // 这个任务的样本数（不是全局缓存条数）
    samples: jobSamples.length,
    jobId: id || null,
    lastSampleAt: lastSampleAt ? new Date(lastSampleAt).toISOString() : null,
    lastError,
    anchors: anchorInfo(id),
    nodes: nodeStats,
    llm: sec
      ? {
        enabled: true,
        baseUrl: String(sec.baseUrl || ""),
        since: sinceOf(llmAnchor, llmCounters),
        windows: windowsOf(llmList, (x) => x.llm.busy === true),
        current: llmLast
          ? { state: llmLast.state, queued: llmLast.queued, busy: llmLast.busy, known: llmLast.known }
          : { state: "", queued: 0, busy: null, known: false },
      }
      : { enabled: false },
    // 主推理端（Mac，Splash）：第四个统计格子，起算点与备用推理端相同（任务开始）。
    llmPrimary: primCfg
      ? {
        enabled: true,
        baseUrl: String(primCfg.baseUrl || ""),
        since: sinceOf(llmAnchor, llmPrimaryCounters),
        windows: windowsOf(llmPrimaryList, (x) => x.llmPrimary.busy === true),
        current: llmPrimaryLast
          ? { state: llmPrimaryLast.state, queued: llmPrimaryLast.queued, busy: llmPrimaryLast.busy, known: llmPrimaryLast.known }
          : { state: "", queued: 0, busy: null, known: false },
      }
      : { enabled: false },
    // 本机推理端（4080 上的 Strata）：第五个统计格子，与本机/远端 LLM 同口径（自任务开始）。
    llmLocal: localCfg
      ? {
        enabled: true,
        baseUrl: String(localCfg.baseUrl || ""),
        since: sinceOf(llmAnchor, llmLocalCounters),
        windows: windowsOf(llmLocalList, (x) => x.llmLocal.busy === true),
        current: llmLocalLast
          ? { state: llmLocalLast.state, inFlight: llmLocalLast.inFlight, queued: 0, busy: llmLocalLast.busy, known: llmLocalLast.known }
          : { state: "", inFlight: 0, queued: 0, busy: null, known: false },
      }
      : { enabled: false },
    // 本机 GPU 的其它占用者（Blender 白模 / Kimodo 动作）：并进"本机 GPU 综合"时不与 comfy 重复计。
    localGpu: {
      enabled: true,
      since: sinceOf(llmAnchor, localGpuCounters),
      windows: windowsOf(localGpuList, (x) => x.localGpu?.busy === true),
      current: localGpuLast
        ? {
          holder: String(localGpuLast.holder || ""),
          busy: localGpuLast.busy === true,
          reserved: localGpuLast.reserved === true,
          blenderWaiting: Number(localGpuLast.blenderWaiting) || 0,
        }
        : { holder: "", busy: null, reserved: false, blenderWaiting: 0 },
    },
  };
}

// 给总控看的一句**显式利用率**：ComfyUI 自第一次草稿、3080 自任务开始（主口径），附近 15 分钟滚动值。
export function utilizationFactText(u) {
  if (!u) return "";
  const pct = (v) => (v == null ? "—" : `${Math.round(v * 100)}%`);
  const mins = (m) => (m == null ? "" : m < 60 ? `${m} 分钟` : `${Math.floor(m / 60)} 小时 ${m % 60} 分钟`);
  const parts = (u.nodes || []).map((n) => {
    const s = n.since || {};
    const w = n.windows?.["15"] || {};
    const ratioText = s.busyRatio == null
      ? "还没开始（等第一次草稿）"
      : `利用率 ${pct(s.busyRatio)}／空闲 ${pct(s.idleRatio)}（自第一次草稿起 ${mins(s.minutes)}，样本 ${s.samples ?? 0}）`;
    // 当前被互斥挡住：**说明它不可派**，别让人误以为空闲可派（用户 2026-11-16）。
    const blockedText = n.current?.blocked === true ? `；当前不可派（${n.current.blockedReason || "被互斥"}）` : "";
    return `${n.name}：${ratioText}；近 15 分钟 ${pct(w.busyRatio)}${blockedText}`;
  });
  const llmText = (label, x) => {
    const s = x.since || {};
    const w = x.windows?.["15"] || {};
    const cur = x.current || {};
    const ratioText = s.busyRatio == null
      ? "还没开始（任务未开始）"
      : `利用率 ${pct(s.busyRatio)}／空闲 ${pct(s.idleRatio)}（自任务开始起 ${mins(s.minutes)}，样本 ${s.samples ?? 0}）`;
    return `${label}：${ratioText}；近 15 分钟 ${pct(w.busyRatio)}`
      + `（当前 ${cur.known === false ? "探测不到" : `state=${cur.state || "?"}、排队 ${cur.queued ?? 0}`}）`;
  };
  if (u.llm?.enabled) parts.push(llmText("备用推理端", u.llm));
  // 第四个格子：Mac 主推理端（Splash），与备用推理端同口径。
  if (u.llmPrimary?.enabled) parts.push(llmText("Mac 主推理端", u.llmPrimary));
  // 第五个格子：本机 4080 上的 Strata，与备用推理端同口径。
  if (u.llmLocal?.enabled) parts.push(llmText("本机 4080 推理端", u.llmLocal));
  const head = `【算力利用率（只看本任务：ComfyUI 自第一次草稿、推理端自任务开始；每 ${Math.round((u.sampleMs || 10000) / 1000)} 秒采样）】`;
  return `${head}\n- ${parts.join("\n- ")}\n（节点"忙"＝真在跑 running>0；排队不算忙，但每台允许 1 跑 + 1 排）`;
}

// **首次启动/状态文件缺失时的兜底锚点**（用户 2026-11-19）：
//   以前重启后锚点都是 0 → 所有格子显示"等任务开始/等第一次草稿"，等于没有利用率。
//   这里从最新任务目录推**那个任务自己**的锚点：llmAnchor＝任务创建时间；nodeAnchor＝该任务最早一份草稿的落盘时间。
//   只填"最近跑过的那个任务"，不把它的数算到别的任务头上（用户 2026-11-28：只看单个任务）。
async function seedAnchorsFromData() {
  if (lastJobId && jobStates.has(lastJobId)) return;
  try {
    const names = await fs.readdir(DATA_DIR);
    const jobs = names.filter((n) => /^job-/.test(n));
    if (!jobs.length) return;
    let newest = null;
    for (const name of jobs) {
      const stat = await fs.stat(path.join(DATA_DIR, name)).catch(() => null);
      if (!stat) continue;
      if (!newest || stat.birthtimeMs > newest.ms) newest = { name, ms: stat.birthtimeMs };
    }
    if (!newest) return;
    const st = jobStateOf(newest.name);
    st.llmAnchor = newest.ms;
    const segNames = await fs.readdir(path.join(DATA_DIR, newest.name, "segments")).catch(() => []);
    let first = 0;
    for (const seg of segNames) {
      const stat = await fs.stat(path.join(DATA_DIR, newest.name, "segments", seg, "video.draft.mp4")).catch(() => null);
      if (stat && (!first || stat.mtimeMs < first)) first = stat.mtimeMs;
    }
    if (first) st.nodeAnchor = first;
    lastJobId = newest.name;
    persistSoon();
  } catch {}
}

// 常驻采样（服务启动时调一次；幂等）。**先恢复上盘状态再采样**（用户 2026-11-19）：
//   否则每次重启都从"锚点未到/0 个样本"开始，面板上所有节点都退回"等第一次草稿"。
// **GPU 综合利用率**（用户 2026-11-25）：同一块显卡上的"出片"和"推理"是同一份占用，
//   分开展示会让人以为还有一张卡闲着。按主机把两者并集（任一方忙即算忙；p = 1-∏(1-p_i)），
//   口径仍是"自起算点累计 + 5/15/60 滚动窗口"，与各分项完全一致。
const busyUnion = (vals) => 1 - vals.reduce((p, v) => {
  const x = Number(v);
  return p * (1 - (Number.isFinite(x) ? Math.min(1, Math.max(0, x)) : 0));
}, 1);

export function gpuRollup(u = {}) {
  const hostOf = (url) => { try { return new URL(String(url || "")).hostname; } catch { return ""; } };
  const groups = new Map();
  const put = (host, member) => {
    if (!host) return;
    if (!groups.has(host)) groups.set(host, []);
    groups.get(host).push(member);
  };
  for (const n of (Array.isArray(u.nodes) ? u.nodes : [])) {
    put(hostOf(n.baseUrl), {
      kind: "comfy", id: n.id, name: n.name || n.id, baseUrl: n.baseUrl,
      since: n.since, windows: n.windows, current: n.current,
    });
  }
  for (const [key, kind, name] of [["llm", "llm", "备用推理"], ["llmLocal", "llm-local", "本机推理"], ["llmPrimary", "llm-primary", "主推理"]]) {
    const m = u[key];
    if (!m || m.enabled === false) continue;
    put(hostOf(m.baseUrl), { kind, id: key, name, baseUrl: m.baseUrl, since: m.since, windows: m.windows, current: m.current });
  }
  // 本机 GPU 的其它占用者（Blender 白模 / Kimodo 动作）：并进本机那一组，busy 只算"非 comfy"部分。
  const localHost = hostOf(u.llmLocal?.baseUrl)
    || hostOf((Array.isArray(u.nodes) ? u.nodes : []).find((n) => isLocalUrl(n.baseUrl))?.baseUrl);
  if (u.localGpu && u.localGpu.enabled !== false && localHost) {
    put(localHost, {
      kind: "local-gpu", id: "local-gpu", name: "白模/动作", baseUrl: `http://${localHost}`,
      since: u.localGpu.since, windows: u.localGpu.windows, current: u.localGpu.current,
    });
  }
  const out = [];
  for (const [host, members] of groups) {
    const comfy = members.find((m) => m.kind === "comfy");
    const sinceVals = members.map((m) => m.since?.busyRatio).filter((v) => v != null);
    const busy = sinceVals.length ? busyUnion(sinceVals) : null;
    const windows = {};
    for (const w of ["5", "15", "60"]) {
      const vals = members.map((m) => m.windows?.[w]?.busyRatio).filter((v) => v != null);
      if (vals.length) {
        const p = busyUnion(vals);
        windows[w] = { busyRatio: Number(p.toFixed(3)), idleRatio: Number((1 - p).toFixed(3)) };
      }
    }
    // **实时状态**（用户 2026-11-25）：这块卡此刻在干什么——出片 / 推理 / 白模 / 动作 / 空闲。
    const statusOf = () => {
      const busyMembers = members.filter((m) => m.current?.busy === true || m.current?.online === true && m.current?.queueDepth > 0);
      for (const m of busyMembers) {
        if (m.kind === "comfy") return { code: "comfy", label: "出片中" };
      }
      for (const m of busyMembers) {
        if (m.kind.startsWith("llm")) return { code: "llm", label: "LLM 推理中" };
      }
      for (const m of members) {
        if (m.kind !== "local-gpu") continue;
        const h = String(m.current?.holder || "");
        if (h === "blender") return { code: "blender", label: "白模渲染中" };
        if (h === "motion" || h === "kimodo") return { code: "kimodo", label: "动作生成中" };
        // 本机 LLM（Strata）也会占这块卡：它是独立的 holder，别笼统显示成"占用"。
        if (h === "llm") return { code: "llm-local", label: "LLM 推理中" };
        if (h && h !== "comfy") return { code: h, label: `占用中（${h}）` };
      }
      const anyOnline = members.some((m) => m.current?.online === true || m.current?.known === true);
      return anyOnline ? { code: "idle", label: "空闲" } : { code: "unknown", label: "离线/探测不到" };
    };
    out.push({
      host,
      label: comfy?.name || (members.length === 1 ? members[0].name : host),
      status: statusOf(),
      members: members.map((m) => ({
        kind: m.kind, id: m.id, name: m.name,
        sinceBusy: m.since?.busyRatio ?? null, current: m.current || null,
      })),
      since: busy == null ? null : {
        busyRatio: Number(busy.toFixed(3)),
        idleRatio: Number((1 - busy).toFixed(3)),
        minutes: Math.max(0, ...members.map((m) => Number(m.since?.minutes) || 0)),
        samples: Math.max(0, ...members.map((m) => Number(m.since?.samples) || 0)),
      },
      windows,
    });
  }
  out.sort((a, b) => String(a.host).localeCompare(String(b.host)));
  return out;
}

export function startComputeSampler() {
  if (timer) return;
  const start = async () => {
    await restoreUtilState().catch(() => {});
    await seedAnchorsFromData().catch(() => {});
    const tick = () => { sampleOnce().catch((error) => { lastError = String(error?.message || error); }); };
    tick();
    timer = setInterval(tick, UTIL_SAMPLE_MS);
    if (typeof timer.unref === "function") timer.unref();
  };
  start().catch(() => {});
}

export function stopComputeSampler() {
  if (timer) clearInterval(timer);
  timer = null;
}
