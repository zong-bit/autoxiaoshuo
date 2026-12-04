// 算力节点编排（**唯一一份"选节点"实现**）：多台 ComfyUI 的在线/队列探测 + 按角色选节点。
//
// 角色口径（用户定）：
//   · 出片·草稿档 → roles 含 "draft" 的节点
//   · 出片·正片档 → roles 含 "final" 的节点
//   · 出图        → roles 含 "image" 的节点
// 选择口径：
//   · 组内先过滤"可用"（已启用 + 在线 + 还有排队余量）；**按负载升序**＝ queueOf(节点) / maxConcurrency，
//     同分在组内**轮询**（记录上次选中的那台）——用户 2026-11-16：以前按配置顺序取第一台有余量的，
//     队列永远压在第一台，另一台空着（实测 88 次"有空位"平均空 2.83 个位置却只派 1.03 段）；
//   · 组内所有节点都排满 → 才按队列最短排进去，并**如实标注"排队中"**；
//   · **同轮占位也算进队列**：本进程已派出、还没上机器的调用（见 comfy.js 的 reserveNode）——
//     否则同一轮里并发的多个调用会各自看到"某台有空"，全都选中同一台而把另一台空着；
//   · 组里有节点离线 → 只用在线节点，并**如实标注哪个离线、为什么**；
//   · 组为空（没有节点声明该角色）→ 回退到任意可用节点，并**如实标注"已回退到 X，原因 Y"**；
//   · 组内全离线 / 全盘无可用 → 如实报错（不瞎切别的节点当没事）。
// "空闲"判据＝**结构判断**：/system_stats 能通（在线）且 /queue 的 running/pending 都为空——
//   且**本进程没有已派给它的在途调用**（占位）；不猜内容。
import { clientForNode, reservedCount } from "./comfy.js";
import { defaultComputeNodes, loadSettings } from "./settings.js";
// 本机 GPU 互斥的另一半（用户 2026-11-11）：本机 Blender 正在渲白模时，不该再把出片/出图派给本机 ComfyUI。
import { localGpuState, isLocalUrl, setBlenderSameHost, blenderSameHost } from "./localGpu.js";
// 同机互斥的另一半（用户 2026-11-09 选的 A）：那台机器上的 **LLM 正在推理** 时，不该再把渲染派过去。
import { llmActiveCountFor, llmLiveBusy } from "./llm.js";
import { logEvent } from "./log.js";

// 被"同机推理"挡住时对外的**唯一原因文本**（nodes.js / computeStats.js / 客户端看到的是同一句）。
export const LLM_BUSY_BLOCK_REASON = "同机推理中（等它跑完才派片）";

// —— 交接事实（用户 2026-11-16）——
// 同一台机器 GPU 只有一块：LLM 在推理时这台**不接出片**；推理一跑完，立刻把这台交给出片。
// 交接必须留一条**总控每轮都能看到的事实**（不能静默，否则总控以为还在推理）。
// 记录口径：每台节点上一次 "被同机推理挡住 → 可用" 的切换；同一节点 15 分钟内只报一次（防刷屏）。
export const HANDOVER_KEEP_MS = 15 * 60 * 1000;
const HANDOVERS = new Map();   // baseUrl → { at, text, nodeId, nodeName, logged }
const LLM_BLOCKED_LAST = new Map(); // baseUrl → 上一次探测是否被同机推理挡住

const pad2 = (n) => String(n).padStart(2, "0");
function clockText(d = new Date()) {
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

// 探测完一批节点后：识别"推理结束 → 交给出片"的切换，并（有 jobId 时）落一条日志。
// 不打断推理：本函数只读探测结果，不碰正在跑的 LLM 请求。
async function noteLlmHandovers(nodes, jobId = "") {
  const now = Date.now();
  for (const n of nodes) {
    const key = String(n.baseUrl || "");
    if (!key) continue;
    const wasBlocked = LLM_BLOCKED_LAST.get(key) === true;
    const isBlocked = n.llmBlocked === true;
    LLM_BLOCKED_LAST.set(key, isBlocked);
    if (!wasBlocked || isBlocked || n.online !== true) continue;
    const prev = HANDOVERS.get(key);
    if (prev && now - prev.at < HANDOVER_KEEP_MS) continue; // 15 分钟内同一节点只报一次
    const who = n.id || n.name || "节点";
    HANDOVERS.set(key, {
      at: now, nodeId: n.id || "", nodeName: n.name || "",
      text: `${who}：推理已结束（${clockText()}），已切给出片`,
      logged: false,
    });
  }
  if (!jobId) return;
  // 落日志：这次调用带着 jobId 时，把还没写过日志的交接事实补上（一条，之后标记已写）。
  for (const [key, h] of HANDOVERS) {
    if (h.logged || now - h.at > HANDOVER_KEEP_MS) continue;
    h.logged = true;
    await logEvent(jobId, {
      type: "compute", phase: "handover",
      nodeId: h.nodeId, nodeName: h.nodeName, baseUrl: key, note: h.text,
    }).catch(() => {});
  }
}

// 最近 15 分钟内的交接事实（给 nodesFactText / 总控每轮看）。
export function handoverFacts() {
  const now = Date.now();
  return [...HANDOVERS.values()]
    .filter((h) => now - h.at <= HANDOVER_KEEP_MS)
    .map((h) => ({ at: h.at, text: h.text, nodeId: h.nodeId, nodeName: h.nodeName }));
}

// 同机推理时是否**仍允许**派片（默认 false＝阻塞）。新键 compute.allowRenderWhileLlmBusy；
// 旧键 compute.blockNodeWhileLlmBusy 仍兼容读：只有用户**显式改过**（_meta.editedKeys）且写成 false
// 才视为"允许同机共存"；程序写的 false（上一轮误改的默认）不放开。
export function allowRenderWhileLlmBusy(settings) {
  const c = settings?.compute || {};
  if (c.allowRenderWhileLlmBusy !== undefined) return c.allowRenderWhileLlmBusy === true;
  const edited = Array.isArray(settings?._meta?.editedKeys) ? settings._meta.editedKeys : [];
  return edited.includes("compute.blockNodeWhileLlmBusy") && c.blockNodeWhileLlmBusy === false;
}

// 节点**开关态**热读（**唯一实现**）：只按 id 覆盖 `enabled`，节点结构（有哪些节点/地址/角色）仍按传入的 settings 走。
// 为什么必须热读"开关"：任务跑起来时拿的是**启动那一刻的 settings 快照**，而客户端开关节点走 saveSettings——
//   它把进程缓存换成**一个新对象**（settings.js: `cached = next`），跑着的任务攥着旧引用 → 关掉也不生效。
//   实测报障（用户）：「任务运行中我把那个节点关掉了，但是还是调用了已经关掉的节点」。
// 为什么**只**覆盖开关、不整份替换：整份替换会把"调用方显式传入的节点清单"也丢掉——离线验证里用 mock 节点
//   跑 `runVideo/runConductor` 的用例会因此改去戳真节点（实测：verify_v081_timeouts 直接挂死）。
// 边界（如实）：**加节点/删节点/改地址，仍需在任务开始前设置好**（那属于配置变更，不是运行中开关）。
async function overlayLiveEnabled(nodes) {
  const fresh = await loadSettings({ force: true }).catch(() => null);
  const live = resolveNodes(fresh);
  if (!live.length) return nodes;
  const enabledById = new Map(live.map((n) => [n.id, n.enabled]));
  let changed = false;
  const merged = nodes.map((n) => {
    if (!enabledById.has(n.id)) return n;
    const enabled = enabledById.get(n.id);
    if (enabled === n.enabled) return n;
    changed = true;
    return { ...n, enabled };
  });
  return changed ? merged : nodes;
}

export const COMPUTE_ROLE_LABELS = { draft: "出片·草稿档", final: "出片·正片档", image: "出图" };

export function roleLabel(role) {
  return COMPUTE_ROLE_LABELS[role] || String(role || "");
}

// 从设置里解析节点列表；没有 compute.nodes（旧设置）→ 用旧地址生成默认节点（**兼容，不丢**）。
export function resolveNodes(settings) {
  const raw = settings?.compute?.nodes;
  const list = Array.isArray(raw) ? raw : [];
  const cleaned = list
    .filter((n) => n && typeof n === "object" && String(n.baseUrl || "").trim())
    .map((n) => ({
      id: String(n.id || n.name || "node").trim(),
      name: String(n.name || n.id || "节点").trim(),
      baseUrl: String(n.baseUrl).trim().replace(/\/+$/, ""),
      roles: [...new Set((Array.isArray(n.roles) ? n.roles : []).map((r) => String(r)))],
      enabled: n.enabled !== false,
      maxConcurrency: Number.isFinite(Number(n.maxConcurrency)) && Number(n.maxConcurrency) >= 1 ? Math.floor(Number(n.maxConcurrency)) : 1,
      // 出片优先级：数值越大越先派（用户 2026-11-25：让 3080 当主力，本机 GPU 让给 Blender）。
      priority: Number.isFinite(Number(n.priority)) ? Number(n.priority) : 0,
    }));
  if (cleaned.length) return cleaned;
  return defaultComputeNodes(settings).map((n) => ({
    id: String(n.id),
    name: String(n.name),
    baseUrl: String(n.baseUrl).replace(/\/+$/, ""),
    roles: [...n.roles],
    enabled: n.enabled !== false,
    maxConcurrency: Number(n.maxConcurrency) || 1,
    priority: Number.isFinite(Number(n.priority)) ? Number(n.priority) : 0,
  }));
}

// 探测单个节点：在线=能取到 /system_stats；队列=running/pending 结构计数。
export async function probeNode(node) {
  const client = clientForNode(node, { timeoutMs: 6000 });
  const status = await client.status();
  if (!status.ok) {
    return { online: false, error: String(status.error || "连不上"), queueRunning: null, queuePending: null };
  }
  let queueRunning = null;
  let queuePending = null;
  let queueError = "";
  try {
    const queue = await client.queue();
    queueRunning = Array.isArray(queue?.queue_running) ? queue.queue_running.length : null;
    queuePending = Array.isArray(queue?.queue_pending) ? queue.queue_pending.length : null;
  } catch (error) {
    queueError = String(error?.message || error);
  }
  return { online: true, error: "", queueRunning, queuePending, queueError };
}

// 每个节点的**实测状态**（在线/离线、队列长度、是否空闲）。probe=false 时只列结构不联网。
// 开关态走**热读**（见 overlayLiveEnabled）：总控事实、出图/出片选节点、客户端 /api/nodes 全走这一个漏斗，
// 所以「运行中在客户端开关节点」在这里一处生效，不必每个调用点各改一次。
export async function listComputeNodes(settings, { probe = true, jobId = "" } = {}) {
  const nodes = await overlayLiveEnabled(resolveNodes(settings));
  // 同机互斥开关（2026-12-03）：每次探测都按设置热更新（默认 true＝保持原行为）。
  setBlenderSameHost(settings?.compute?.blenderSameHost !== false);
  // **同机互斥（出片侧，可配置）**：备用推理端那台机器的 GPU 只有一块——它上面有 LLM 在推理时，
  //   渲染提交过去会被它自己的 ComfyUI 直接拒（HTTP 5xx / gpu_busy）。
  //   实测 job-bbadf3：一晚上 44 次出片失败全是 gpu_busy（03 点 12 次 / 04 点 24 次 / 10 点 7 次）。
  //   用户 2026-11-16 定：同机 LLM 与出片**只能二选一** → 默认阻塞（`compute.allowRenderWhileLlmBusy=false`），
  //   等这次推理跑完（不打断）再把这台交给出片；显式设 true 才允许同机共存。`llmBusy` 字段仍如实报告。 
  const allowRender = allowRenderWhileLlmBusy(settings);
  const hostOf = (u) => { try { return new URL(String(u || "")).hostname; } catch { return ""; } };
  // **统一口径（2026-12-03）**：不再只看 secondary——所有启用的推理节点都可能与某台算力节点同机。
  //   只探测「与算力节点同主机」的那些（通常只有一台），避免每次列表都串行打一堆 /metrics。
  const llmCfg = settings?.llm || {};
  const llmNodes = Array.isArray(llmCfg.nodes) && llmCfg.nodes.length
    ? llmCfg.nodes.filter((n) => n && n.enabled !== false && String(n.baseUrl || "").trim())
    : [
      ...(String(llmCfg.baseUrl || "").trim() ? [{ name: "主推理端", baseUrl: llmCfg.baseUrl }] : []),
      ...(llmCfg.secondary?.enabled === true ? [llmCfg.secondary] : []),
      ...(Array.isArray(llmCfg.extra) ? llmCfg.extra.filter((e) => e && e.enabled !== false) : []),
    ];
  const computeHosts = new Set(nodes.map((n) => hostOf(n.baseUrl)).filter(Boolean));
  const llmBusyHosts = new Map(); // host → 推理节点名（此刻有在途/引擎自报忙）
  for (const n of llmNodes) {
    const h = hostOf(n.baseUrl);
    if (!h || !computeHosts.has(h)) continue;
    // 两个信号取并集：本进程在途请求 + **引擎自己报的实时状态**（覆盖跨进程/刚结束还没释放的情况）。
    const active = llmActiveCountFor(n) > 0;
    const live = active ? null : await llmLiveBusy(n).catch(() => ({ busy: false }));
    if (active || live?.busy === true) llmBusyHosts.set(h, String(n.name || n.baseUrl));
  }
  const gpu = localGpuState();
  const probed = await Promise.all(nodes.map(async (node) => {
    const p = probe ? await probeNode(node) : { online: null, error: "", queueRunning: null, queuePending: null, queueError: "" };
    const queueLength = (p.queueRunning ?? 0) + (p.queuePending ?? 0);
    const base = {
      ...node,
      online: p.online,
      idle: p.online === true && p.queueRunning === 0 && p.queuePending === 0,
      queueRunning: p.queueRunning,
      queuePending: p.queuePending,
      queueLength: p.online === true ? queueLength : null,
      // 本进程在途（已派给它、还没跑完）的笔数：含"正在跑"和"在等它的闸门"两类，界面用它看"排队有没有留出来"。
      inFlight: reservedCount(node.baseUrl),
      // 被互斥/策略挡住、当前**不可派**（用户 2026-11-16）：如实标出来，别在统计里显示成空闲。
      blocked: false,
      blockedReason: "",
      error: p.error || "",
      queueError: p.queueError || "",
    };
    // **本机 Blender 与本机 ComfyUI 互斥**（用户 2026-11-11）：Blender 正在渲时，本机节点一律当忙 → 新活优先派远端；
    //   远端都满了再由 comfy 的 GPU 闸门让它在本地排队（不会一起抢）。
    //   **排队等 GPU 不算占用**（用户 2026-11-17 实障：一个预演在排队，本机 4080 ComfyUI 被整小时标"不可派"，
    //   而它实际利用率 40%+）——只看 holder === "blender"，blenderWaiting 不再参与判断。
    if (blenderSameHost() && isLocalUrl(node.baseUrl) && base.online === true && gpu.holder === "blender") {
      return {
        ...base, idle: false, blenderBusy: true, blocked: true,
        blockedReason: "本机 Blender 正在渲白模（本机 GPU 互斥）：出片/出图先不派给本机节点",
        queueLength: (base.queueLength ?? 0) + 1,
        queueError: "本机 Blender 正在渲白模（本机 GPU 互斥）：出片/出图先不派给本机节点",
      };
    }
    const llmBusyName = llmBusyHosts.get(hostOf(node.baseUrl));
    if (llmBusyName && base.online === true) {
      if (allowRender) {
        // 显式允许同机共存（compute.allowRenderWhileLlmBusy=true）：不拦，只如实标注 LLM 在推理。
        return { ...base, llmBusy: true, llmBlocked: false, llmBusyName };
      }
      return {
        ...base, idle: false, llmBusy: true, llmBlocked: true, blocked: true,
        blockedReason: LLM_BUSY_BLOCK_REASON,
        queueError: LLM_BUSY_BLOCK_REASON,
        llmBusyName,
      };
    }
    return base;
  }));
  // 交接事实：某台从"同机推理中"变回可用 → 记一条（总控每轮都能看到，不静默）。
  await noteLlmHandovers(probed, jobId);
  return probed;
}

// 排序用的"队列长度"＝节点实测队列 + **本进程已派给它、还没上机器的占位**（同轮并发时不再都抢同一台）。
const queueOf = (n) => (Number.isFinite(n.queueLength) ? n.queueLength : 1e9) + reservedCount(n.baseUrl);

// —— 负载均衡选点（用户 2026-11-16）——
// 以前按配置顺序取"第一台还有余量的"，队列永远压在第一台（两台 maxConcurrency 都是 1 时更明显）。
// 现在按 队列长度 / maxConcurrency 升序（maxConcurrency 仍是**上限**，不是队列计数）；
// 同分时在组内轮询：记下上一次选中的节点，把同分组里"它后面的那台"排到最前，避免每轮都压同一台。
const LAST_PICKED = new Map();

function loadRatio(node) {
  const mc = Number.isFinite(Number(node?.maxConcurrency)) && Number(node.maxConcurrency) >= 1
    ? Math.floor(Number(node.maxConcurrency))
    : 1;
  return queueOf(node) / mc;
}

function pickByLoad(list, key) {
  if (!Array.isArray(list) || !list.length) return null;
  const maxOf = (n) => (Number.isFinite(Number(n?.maxConcurrency)) && Number(n.maxConcurrency) >= 1
    ? Math.floor(Number(n.maxConcurrency)) : 1);
  const roomOf = (n) => maxOf(n) - queueOf(n);
  const pri = (n) => Number(n?.priority) || 0;
  // 排序口径（用户 2026-11-25）：**有余量的永远优先**；同组内 priority 大的先（出片主力），再按负载升序。
  //   优先级只在"两台都还有空位"时起作用——不会把活硬塞给已经排满的高优先级节点。
  const ordered = [...list].sort((a, b) => {
    const ra = roomOf(a) > 0 ? 0 : 1;
    const rb = roomOf(b) > 0 ? 0 : 1;
    if (ra !== rb) return ra - rb;
    if (pri(b) !== pri(a)) return pri(b) - pri(a);
    return loadRatio(a) - loadRatio(b);
  });
  const rankOf = (n) => `${roomOf(n) > 0 ? 0 : 1}|${-pri(n)}|${loadRatio(n)}`;
  const head = ordered[0];
  const tie = ordered.filter((n) => rankOf(n) === rankOf(head));
  if (tie.length > 1) {
    const lastId = LAST_PICKED.get(key) || "";
    const at = tie.findIndex((n) => n.id === lastId);
    if (at >= 0) tie.push(...tie.splice(0, at + 1));
  }
  const chosen = tie[0];
  LAST_PICKED.set(key, chosen.id);
  return chosen;
}

// —— 排队深度（用户 2026-11-09：「两个 comfyui 都在出片时，每个节点至少还有一个任务在排队，别一个跑完才去准备下一个」）——
// 每台节点的提交上限 ＝ maxConcurrency（跑）**+ 1**（排）。默认 1 路 → 1 跑 + 1 排 = 深度 2。
// 为什么不改 maxConcurrency：显存/内存只够单路**真并发**；排队的那一个只是在 ComfyUI 队列里等，不额外吃显存。
export const QUEUE_DEPTH_SLACK = 1;

export function queueDepthLimit(node) {
  const mc = Number.isFinite(Number(node?.maxConcurrency)) && Number(node.maxConcurrency) >= 1
    ? Math.floor(Number(node.maxConcurrency))
    : 1;
  return mc + QUEUE_DEPTH_SLACK;
}

// 节点当前"占着的"深度 ＝ max(实测队列（跑+排）, 本进程在途占位)。
//   为什么取 max 而不是相加：本进程的在途占位（reserveNode）**覆盖整个生成过程**（提交前就占、跑完才释放），
//   节点正在跑的那一笔同时出现在 /queue 的 running 和占位里——相加会把它算两次，等于每台只能派 1 个，
//   永远留不出"排队"的那一格（用户 2026-11-09 要的正是这一格）。max 把"同一笔"去重：
//     1 笔在跑（queue 1 / 占位 1）→ 深度 1；再派 1 笔（占位 2）→ 深度 2（到上限）；
//     别处进程排了 2 笔（queue 2 / 占位 0）→ 深度 2（也如实算满）。
export function currentQueueDepth(node) {
  const queue = Number.isFinite(node?.queueLength) ? Number(node.queueLength) : 0;
  return Math.max(queue, reservedCount(node?.baseUrl));
}

// 还能再塞几个（0 ＝ 到深度上限，提交只能等；离线节点恒为 0）。
// 同机推理中（llmBlocked）＝**当前不可派**，恒为 0（不能算成空闲余量）；本机 Blender 互斥仍按旧口径排队。
export function spareQueueSlots(node) {
  if (node?.online !== true || node?.enabled === false || node?.llmBlocked === true) return 0;
  return Math.max(0, queueDepthLimit(node) - currentQueueDepth(node));
}

// 按角色选一个节点。返回 { ok, node, status, idle, spareSlots, room, fallback, note, error, candidates }。
export async function selectNode({ role, settings, status = null } = {}) {
  const roleName = String(role || "");
  const list = status || await listComputeNodes(settings, { probe: true });
  const enabled = list.filter((n) => n.enabled !== false);
  const inRole = enabled.filter((n) => n.roles.includes(roleName));
  const online = (n) => n.online === true;
  // 「空闲」＝节点实测空闲 **且** 本进程没有已派给它的在途调用（同轮占位；见文件头说明）。
  const idle = (n) => n.idle === true && reservedCount(n.baseUrl) === 0;
  const room = (n) => spareQueueSlots(n) > 0;
  // 「不可派」＝同机推理中（llmBlocked）或本机 Blender 正在渲（blocked）；两者都意味着这台 GPU 此刻没空。
  const isBlocked = (n) => n.blocked === true;

  if (inRole.length) {
    // 保留角色过滤与在线判断；组内按负载升序（同分轮询，见 pickByLoad）。
    const onlineInRole = inRole.filter(online).sort((a, b) => loadRatio(a) - loadRatio(b));
    const offlineInRole = inRole.filter((n) => !online(n));
    if (!onlineInRole.length) {
      const detail = inRole.map((n) => `${n.name}（${n.baseUrl}：${n.error || "离线"}）`).join("；");
      return { ok: false, fallback: false, candidates: inRole, error: `${roleLabel(roleName)}：该角色组的节点全部连不上——${detail}（不切到别的节点当没事）` };
    }
    // **不可派的节点一律不选**：同机推理中（llmBlocked）/ 本机 Blender 正在渲（blocked）都是"此刻 GPU 没空"。
    //   以前只挡 llmBlocked，本机 Blender 正在渲时仍会被当成"还有排队余量"往里塞 → 远端一空就出现
    //   "本机排 3 个、3080 一个没有"（用户 2026-11-29 报障）。现在交给 pickNode 等它空出来再派。
    const selectable = onlineInRole.filter((n) => !isBlocked(n));
    const blockedInRole = onlineInRole.filter(isBlocked);
    const blockedReason = blockedInRole.length ? String(blockedInRole[0].blockedReason || "被互斥") : "";
    if (!selectable.length) {
      const detail = blockedInRole.map((n) => `${n.name}（${n.blockedReason || "被互斥"}）`).join("；");
      return {
        ok: false, fallback: false, blocked: true, blockedReason, candidates: inRole,
        error: `${roleLabel(roleName)}：${detail}——等 GPU 空出来再派（不打断正在跑的 Blender / 推理）`,
      };
    }
    const blockedNote = blockedInRole.length
      ? `同组「${blockedInRole.map((n) => n.name).join("、")}」暂不可派（${blockedReason}），`
      : "";
    const offlineNote = offlineInRole.length
      ? `同组「${offlineInRole.map((n) => n.name).join("、")}」离线未选用（${offlineInRole.map((n) => n.error).join("；")}）`
      : "";
    const roomOnes = selectable.filter(room);
    if (roomOnes.length) {
      const chosen = pickByLoad(roomOnes, `role:${roleName}`);
      const chosenIdle = idle(chosen);
      const busy = selectable.filter((n) => n !== chosen && !idle(n));
      const busyNote = busy.length
        ? `同组其它节点忙（${busy.map((n) => `${n.name} 队列${n.queueLength}${reservedCount(n.baseUrl) ? `+在途${reservedCount(n.baseUrl)}` : ""}`).join("、")}），`
        : "";
      return {
        ok: true, node: chosen, status: chosen, idle: chosenIdle, spareSlots: spareQueueSlots(chosen), room: true, fallback: false,
        blockedReason,
        note: `${blockedNote}${busyNote}选了${chosenIdle ? "空闲的" : "还有排队余量的"}「${chosen.name}」`
          + `（队列 ${chosen.queueRunning ?? 0} 跑／${chosen.queuePending ?? 0} 排，还能再排 ${spareQueueSlots(chosen)}；`
          + `负载 ${queueOf(chosen)}/${Number(chosen.maxConcurrency) || 1}` + (chosen.llmBusy ? "，同机 LLM 在推理（已显式允许同机共存）" : "") + `）`
          + `${offlineNote ? `；${offlineNote}` : ""}`,
        candidates: onlineInRole,
      };
    }
    const chosen = pickByLoad(selectable, `role:${roleName}`);
    // **队列积压保护**（用户 2026-11-26）：组内没有余量、且选中的节点已经**到/超**硬上限（1 跑 + 1 排）时，
    //   不能再往里提交——实测 ComfyUI 半死时一路塞到 21 个排队，重启全丢。调用方按 queueFull 稍后再试。
    return {
      ok: true, node: chosen, status: chosen, idle: false, spareSlots: 0, room: false, fallback: false, candidates: onlineInRole,
      queueFull: true,
      queueLength: Number(chosen.queueLength) || 0,
      queueLimit: queueDepthLimit(chosen),
      blockedReason,
      note: `${blockedNote}${roleLabel(roleName)}：组内可用节点都排满了（每台上限 ${queueDepthLimit(chosen)}＝1 跑 + 1 排），按队列最短选「${chosen.name}」`
        + `（运行 ${chosen.queueRunning}／等待 ${chosen.queuePending}${reservedCount(chosen.baseUrl) ? `／在途 ${reservedCount(chosen.baseUrl)}` : ""}）`
        + `——**已到上限，不再继续提交**${offlineNote ? `；${offlineNote}` : ""}`,
    };
  }

  // 组为空 → 回退到任意可用节点（被互斥/Blender 占着 GPU 的除外），并如实标注原因
  const anyOnline = enabled.filter((n) => online(n) && !isBlocked(n)).sort((a, b) => loadRatio(a) - loadRatio(b));
  const anyBlocked = enabled.filter((n) => online(n) && isBlocked(n));
  if (anyOnline.length) {
    const roomOnes = anyOnline.filter(room);
    const chosen = pickByLoad(roomOnes.length ? roomOnes : anyOnline, `fallback:${roleName}`);
    return {
      ok: true, node: chosen, status: chosen, idle: chosen.idle === true, spareSlots: spareQueueSlots(chosen), room: room(chosen), fallback: true, candidates: anyOnline,
      queueFull: !room(chosen), queueLength: Number(chosen.queueLength) || 0, queueLimit: queueDepthLimit(chosen),
      blockedReason: anyBlocked.length ? String(anyBlocked[0].blockedReason || "被互斥") : "",
      note: `没有任何节点声明「${roleLabel(roleName)}」角色（该角色组为空）——已回退到「${chosen.name}」（${chosen.baseUrl}），原因：没有节点承担该角色`
        + (anyBlocked.length ? `；另有 ${anyBlocked.map((n) => n.name).join("、")} 暂不可派（${anyBlocked[0].blockedReason || "被互斥"}）` : ""),
    };
  }
  if (anyBlocked.length) {
    return {
      ok: false, fallback: false, blocked: true, blockedReason: String(anyBlocked[0].blockedReason || "被互斥"), candidates: enabled,
      error: `没有任何可用算力节点——${anyBlocked.map((n) => `${n.name}（${n.blockedReason || "被互斥"}）`).join("；")}（等这轮推理跑完再派片，不打断正在跑的推理）`,
    };
  }
  const detail = enabled.length ? enabled.map((n) => `${n.name}（${n.error || "离线"}）`).join("；") : "（没有任何已启用节点）";
  return { ok: false, fallback: false, candidates: enabled, error: `没有任何可用算力节点——${detail}（不瞎切、不假装）` };
}

// 出片并发口径（每轮给总控的一条事实）：某档能同时提交几段 ＝ 该档**在线**节点的 queueDepthLimit 之和
//   （每台默认 1 跑 + 1 排 = 2）；其中"正在跑"的额度是 maxConcurrency 之和，多出来的会在节点上排队。
//   3D 预演路线的段彼此独立（不接上一段尾帧）→ 可以同轮多发；FLF 首尾帧段必须逐段（程序另有串行闸门，见 media.js）。
export function videoParallelFactText(nodes) {
  const online = (Array.isArray(nodes) ? nodes : []).filter((n) => n && n.enabled !== false && n.online === true);
  const sumOf = (role, fn) => online
    .filter((n) => Array.isArray(n.roles) && n.roles.includes(role))
    .reduce((sum, n) => sum + fn(n), 0);
  const runningCap = (node) => (Number.isFinite(Number(node.maxConcurrency)) && Number(node.maxConcurrency) >= 1 ? Math.floor(Number(node.maxConcurrency)) : 1);
  const draft = sumOf("draft", runningCap);
  const final = sumOf("final", runningCap);
  const draftSubmit = sumOf("draft", queueDepthLimit);
  const finalSubmit = sumOf("final", queueDepthLimit);
  return `【出片并发口径（每轮实测）】草稿档可同时提交 ${draftSubmit} 段（其中 ${draft} 段会立刻开跑，其余排队）；`
    + `正片档可同时提交 ${finalSubmit} 段（其中 ${final} 段立刻开跑，其余排队）。每台节点上限 1 跑 + 1 排。\n`
    + "- **3D 预演路线**（该段没有 `segments/<n>/keyframes.md`）的段彼此独立：已就绪的段可以**同一轮一起发** `call_media(video)`，"
    + "总数不超过该档可同时提交段数（多发的会在节点上排队，不会丢）。\n"
    + "- **FLF 首尾帧路线**（该段有 `segments/<n>/keyframes.md`，下一段要接上一段尾帧）**必须逐段出片**：上一段出完再发下一段；程序会强制串行。";
}

// 给总控看的**事实文本**（每轮刷新）：有哪些节点、用途、是否空闲、队列长度、还能再排几个。
export function nodesFactText(nodes) {
  if (!nodes.length) return "【可用算力节点】没有任何已配置的算力节点（请在设置里添加）。";
  const lines = nodes.map((n) => {
    const roles = n.roles.map((r) => roleLabel(r)).join("、") || "（未声明用途）";
    const spare = spareQueueSlots(n);
    const state = n.enabled === false
      ? "已停用"
      : (n.online === true
        ? (n.blocked === true
          // 被互斥/策略挡住：**不许显示成空闲**（用户 2026-11-16）。
          ? `不可派（${n.blockedReason || "被互斥"}；队列 ${n.queueLength}，还能再排 ${spare}）`
          : (n.idle
            ? `空闲（队列 ${n.queueLength}，还能再排 ${spare}）`
            : `在跑（运行 ${n.queueRunning}／等待 ${n.queuePending}，还能再排 ${spare}）`
              + (n.llmBusy ? "；**同机 LLM 在推理**（已显式允许同机共存，出片照常排）" : "")))
        : `离线（${n.error || "连不上"}）`);
    return `- ${n.name} ${n.baseUrl} 用途：${roles}；状态：${state}`;
  });
  // 交接事实（15 分钟内有效）：推理跑完 → 这台已交给出片。总控每轮都能看到，不必以为它还在推理。
  const handovers = handoverFacts();
  const handoverText = handovers.length ? `\n【同机推理→出片 交接（最近 15 分钟）】${handovers.map((h) => h.text).join("；")}` : "";
  return `【可用算力节点（每轮实测刷新）】\n${lines.join("\n")}${handoverText}\n（派活口径：出片草稿档→声明“出片·草稿档”的节点；出片正片档→“出片·正片档”；出图→“出图”。`
    + `每台节点上限 1 跑 + 1 排：只要还能再排（>0），就该继续派，别等它跑完。程序会按此路由并如实回退。）`;
}
