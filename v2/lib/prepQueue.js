// 准备队列（用户 2026-10-26：LLM 推理端 4 并发，别把准备链排成串行）。
//
// 分工边界（铁律）：这里只做**调度/排队/去重/记账**，不做内容判断；
//   真正干活的还是 `cyclePrepare`（它内部有步骤互斥，不会同一段跑两遍）。
//
// 并发口径（用户 2026-11-18 定死）：「依赖完整就进准备链，唯一的限制就只是看 llm 空闲程度」。
//   cap ＝ 配置的 LLM 并发总数 − 1（给总控留一路响应人），最少 1，见 prepCapacity。
//   **不再区分"完整链/内容链"的条数**：依赖齐了就都按完整链跑；没有白模的段照常进队，
//   环内由 cyclePrepare 自己处理（缺白模时它会把建模排上）。
// 只允许"提前准备"（prepare），**不允许**在这里出片/质检——出片有自己的后台任务与 GPU 节点配额。
// 两条刹车保留：① 暂停/取消 → 清空排队；② 同一段连续失败 ≥3 次的 30 分钟封期。
import { stopRequested } from "./pause.js";
import fs from "node:fs/promises";
import { readState } from "./state.js";
import { stateFile, segmentRel, SEG, parseSegIndex, isSegIndex } from "./paths.js";
import { loadSettings, resolveLlmNodes } from "./settings.js";
import { blockedStages, recordProgress, BLOCKED_WINDOW_MS } from "./taskLedger.js";
import { logEvent } from "./log.js";
import { runPrepTask } from "./prepRuntime.js";

const QUEUES = new Map(); // jobId → { focus, running: Map(segment→{startedAt}), waiting: [{segment, scene, at}], done: [] }

// 设置读不到时的兜底：主端点默认 4 路 − 总控 1 路。
const DEFAULT_CAP = 3;

// 准备链并发上限（用户 2026-11-18 定死）：**只由 LLM 槽位决定**。
//   = 主端点 llm.maxConcurrency（默认 4）
//   + 备用端点启用时的 secondary.maxConcurrency（默认 1）
//   + 每个启用的额外端点 maxConcurrency（默认 1，逐个相加）
//   − 1（给总控留一路响应人），最少 1。
export function prepCapacity(llm = {}) {
  // 统一口径（2026-12-03）：llm.nodes 存在时，总数＝所有启用节点 maxConcurrency 之和。
  if (Array.isArray(llm?.nodes) && llm.nodes.length) {
    const total = resolveLlmNodes({ llm }).filter((n) => n.enabled).reduce((s, n) => s + n.maxConcurrency, 0);
    return Math.max(1, total - 1);
  }
  const main = Math.max(1, Number(llm?.maxConcurrency) || 4);
  const secondary = llm?.secondary?.enabled === true
    ? Math.max(1, Number(llm.secondary.maxConcurrency) || 1)
    : 0;
  const extras = Array.isArray(llm?.extra) ? llm.extra : [];
  const extra = extras.reduce((sum, e) => (e && e.enabled === true
    ? sum + Math.max(1, Number(e.maxConcurrency) || 1)
    : sum), 0);
  return Math.max(1, main + secondary + extra - 1);
}

// 暂停/取消时清队列（用户 2026-10-26 报障"按钮停不掉"）：**不再起新的准备**。
//   正在跑的那一条靠准备链的步骤边界（cyclePrepare 的 stopHere）自己停；这里只保证不派新活。
export function stopQueue(jobId, reason = "") {
  const s = q(jobId);
  const dropped = s.waiting.map((x) => x.segment);
  s.waiting = [];
  return { ok: true, dropped, reason };
}

function q(jobId) {
  if (!QUEUES.has(jobId)) QUEUES.set(jobId, { focus: null, running: new Map(), waiting: [], done: [], cap: 0 });
  return QUEUES.get(jobId);
}

// 排队顺序＝**离 focus 越近越先**（下一段要先准备好），同距离按段号。
//   focus 会被后来的入队刷新（总控推进到第 N 段时，队列里原本的第 N+1 段要立刻升到最前）。
function sortWaiting(s) {
  const base = Number.isInteger(s.focus) ? s.focus : null;
  s.waiting.sort((a, b) => (base == null
    ? a.segment - b.segment
    : (Math.abs(a.segment - base) - Math.abs(b.segment - base)) || (a.segment - b.segment)));
}

export function prepQueueStatus(jobId) {
  const s = q(jobId);
  return {
    focus: Number.isInteger(s.focus) ? s.focus : null,
    running: [...s.running.entries()].map(([segment, v]) => ({
      segment, startedAt: v.startedAt, contentOnly: v.contentOnly !== false,
      waitingOn: String(v.waitingOn || ""),
    })),
    waiting: s.waiting.map((x) => ({ segment: x.segment, scene: x.scene, at: x.at })),
    done: s.done.slice(-10),
    // 最近一次派活时的 LLM 槽位上限（异步设置读不到前退回默认口径）。
    workers: Number(s.cap) > 0 ? s.cap : DEFAULT_CAP,
    // 正在"思考"（占 LLM 槽）的条数：等 GPU / 等场景锁的不算。
    thinking: [...s.running.values()].filter((v) => !v.waitingOn).length,
  };
}

export function prepQueueFactText(jobId) {
  const st = prepQueueStatus(jobId);
  if (!st.running.length && !st.waiting.length) return "";
  const waitLabel = (w) => (w === "blender" ? "等 Blender" : w === "comfy" ? "等本机出片" : w === "scene-lock" ? "等同场景前一条" : w ? `等 ${w}` : "");
  const full = st.running.filter((x) => x.contentOnly === false).map((x) => `第 ${x.segment} 段（完整准备${x.waitingOn ? `，${waitLabel(x.waitingOn)}` : ""}）`);
  const content = st.running.filter((x) => x.contentOnly !== false).map((x) => `第 ${x.segment} 段（只跑内容链${x.waitingOn ? `，${waitLabel(x.waitingOn)}` : ""}）`);
  const run = [...full, ...content].join("、");
  const wait = st.waiting.map((x) => `第 ${x.segment} 段`).join("、");
  return `【准备队列】准备并发 ${st.workers} 路（由 LLM 槽位决定）；**优先当前段（最早缺料的段）**，空槽往前备`
    + (Number.isInteger(st.focus) ? `，当前推进第 ${st.focus} 段` : "")
    + (run ? `；正在准备：${run}` : "")
    + (wait ? `；排队：${wait}` : "")
    + "（同一段不会重复跑）";
}

// 入队：返回 { ok, queued:[], skipped:[], status }。
//   segments 可以是段号数组；已存在/正在跑/已排队的会被跳过（结构去重）。
//   focus＝"当前要推进的段"：队列按 |段号−focus| 优先，保证**下一段需要的内容先跑**。
export async function enqueuePrepare(jobId, segments = [], { scene = "", focus = null } = {}) {
  const s = q(jobId);
  const queued = [];
  const skipped = [];
  // 已暂停/取消 → 不进队（否则"点继续"之后会突然冒出没人要的准备任务）。
  const stop = await stopRequested(jobId).catch(() => ({ stop: false }));
  if (stop.stop) {
    for (const raw of segments) skipped.push({ segment: raw, reason: stop.reason });
    return { ok: true, queued, skipped, status: prepQueueStatus(jobId) };
  }
  const base = isSegIndex(parseSegIndex(focus)) ? parseSegIndex(focus) : null;
  if (base != null) s.focus = base;
  for (const raw of segments) {
    const n = parseSegIndex(raw);
    if (!isSegIndex(n)) { skipped.push({ segment: raw, reason: "段号非法" }); continue; }
    if (s.running.has(n)) { skipped.push({ segment: n, reason: "正在准备" }); continue; }
    if (s.waiting.some((x) => x.segment === n)) { skipped.push({ segment: n, reason: "已在排队" }); continue; }
    s.waiting.push({ segment: n, scene: String(scene || ""), at: new Date().toISOString() });
    queued.push(n);
  }
  // 队列里已有的段也按**新 focus** 重排（老优先级会过期：总控已经推进到下一段了）。
  sortWaiting(s);
  pump(jobId).catch(() => {});
  return { ok: true, queued, skipped, status: prepQueueStatus(jobId) };
}

// **当前推进段＝最早一个还没提示词的段**（用户 2026-11-11「不是优先准备第一段的吗」）。
//   每次派活前从盘上算一遍：不信任调用方传的 focus（并发的入队会把 focus 改来改去，
//   一不小心就把第 9 段当成"当前段"先完整准备，后面的段反而抢在前面）。
//   返回 null＝所有段都有提示词了（这时沿用调用方的 focus）。
async function earliestUnfilledSegment(jobId) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const segs = res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
  const sorted = [...segs].sort((a, b) => parseSegIndex(a.index) - parseSegIndex(b.index));
  for (const s of sorted) {
    const n = Number(s.index);
    if (!Number.isInteger(n) || n < 1) continue;
    const has = await fs.access(stateFile(jobId, segmentRel(n, SEG.prompt))).then(() => true).catch(() => false);
    if (!has) return n;
  }
  return null;
}

async function pump(jobId) {
  const s = q(jobId);
  // **并发只看"正在思考"的 worker**（用户 2026-11-20 定：资源分层）。
  //   等本机 GPU（Blender / 本机 Comfy）或等场景单飞锁的 worker **让出 LLM 槽位**，
  //   别的段可以继续做纯文本步骤——视频出片几十分钟时，推理端不该跟着闲着。
  //   以前按 running.size 计并发，一个视频把 Blender 堵住 → 全部 worker 都算"在跑"→ 槽位满、LLM 全闲。
  //   （看门狗已删：卡死不是靠超时摘槽位解决的，见 prepRuntime 的资源记账。）

  // **并发只看 LLM 槽位**（用户 2026-11-18）：配置的推理端并发总数 − 1（给总控留一路）。
  //   LLM 层按端点自己限流/分流，这里只决定"最多几个准备 worker 在跑"。
  const settings = await loadSettings().catch(() => null);
  const cap = prepCapacity(settings?.llm);
  s.cap = cap;
  // **已阻塞的段本轮不派活**（用户 2026-11-17）：同一段准备连续失败 ≥3 次 → 跳过它，其它段照常；
  //   不跳过的话备料泵每 3 分钟把同一批失败段重排一次，反复空转（实测第 1/10/11 段）。
  // 窗口＝BLOCKED_WINDOW_MS（与 dispatch / 面板同一份）：卡住的段先停 30 分钟不烧 LLM，
  //   之后**自动再试一次**（不是永久封死）；修好上游（镜头表/走位/白模）后不需要人工解封。
  const blocked = await blockedStages(jobId, { windowMs: BLOCKED_WINDOW_MS }).catch(() => []);
  const retryNote = `${Math.round(BLOCKED_WINDOW_MS / 60000)} 分钟后自动再试`;
  const thinking = () => [...s.running.values()].filter((v) => !v.waitingOn).length;
  while (s.waiting.length) {
    // 等 GPU / 等场景锁的 worker 不算"正在思考"，槽位可以让给别的段做纯文本步骤。
    if (thinking() >= cap) return;
    // 每一步取活之前看一次：暂停/取消 → 清空排队、不再派新活。
    const stop = await stopRequested(jobId).catch(() => ({ stop: false }));
    if (stop.stop) { s.waiting = []; return; }
    // **当前推进段按盘上事实重算**（最早一个还没提示词的段）：保证第一段/当前段优先，
    //   不被并发的入队把 focus 改到后面去。
    const priority = await earliestUnfilledSegment(jobId).catch(() => null);
    if (Number.isInteger(priority)) s.focus = priority;
    sortWaiting(s);
    const job = s.waiting.shift();
    // **该段已阻塞 → 本轮跳过，不派活**（其它段不能连坐）：记一条日志 + 写进 done（ok:false），继续取下一段。
    const hit = blocked.find((b) => Number(b.segment) === Number(job.segment) && String(b.stage) === "prepare");
    if (hit) {
      await logEvent(jobId, {
        type: "cycle", phase: "prep-skip-blocked", segment: job.segment, reason: hit.reason, count: hit.count,
        note: `第 ${job.segment} 段准备已连续失败 ${hit.count} 次，本轮跳过（不派活，${retryNote}）；其它段照常准备`,
      }).catch(() => {});
      s.done.push({
        segment: job.segment, ok: false, stage: "prepare",
        error: `已阻塞（连续 ${hit.count} 次：${hit.reason}，${retryNote}）`, at: new Date().toISOString(),
      });
      if (s.done.length > 50) s.done.splice(0, s.done.length - 50);
      continue;
    }
    // **依赖齐了就都按完整链跑**（用户 2026-11-18）：不再按"完整/内容链"限制条数。
    //   有没有白模都照常进队，缺白模由 cyclePrepare 自己把建模排上；唯一限制是 LLM 空闲程度。
    const startedIso = new Date().toISOString();
    // waitingOn：""＝正在思考（占 LLM 槽）；"blender"/"comfy"/"scene-lock"＝在等硬件/锁（**不占** LLM 槽）。
    s.running.set(job.segment, { startedAt: startedIso, contentOnly: false, waitingOn: "" });
    // **派活那一刻就记 running**（用户 2026-11-18）：面板的"已跑多久"读的是台账里的 startedAt；
    //   只等收工才写，准备十几分钟的段在面板上一直没有开始时间。写失败不拦调度（recordProgress 自己兜住）。
    await recordProgress(jobId, {
      segment: job.segment, scene: String(job.scene || ""), stage: "prepare", state: "running",
      reason: "开始准备（完整链）",
      startedAt: startedIso, by: "prepQueue",
    });
    void runOne(jobId, job, { contentOnly: false, startedIso });
  }
}

async function runOne(jobId, job, { contentOnly = false, startedIso = "" } = {}) {
  const s = q(jobId);
  const startedAt = startedIso ? (Date.parse(startedIso) || Date.now()) : Date.now();
  const entry = s.running.get(job.segment);
  let result = null;
  try {
    // 动态 import：避免 cycle.js ↔ prepQueue 的静态循环依赖。
    const { cyclePrepare } = await import("./cycle.js");
    // contentOnly 由 pump 在派活时**同步判定**（见上）：这里不再异步算，否则同一批并发派活会各自算成完整链。
    // **资源记账**：进入"等 GPU / 等场景锁"时把这一条标成 waitingOn 并立刻让出槽位（pump 会派下一条），
    //   拿到资源后恢复"正在思考"。只影响调度，不改准备链的任何行为。
    result = await runPrepTask({
      jobId, segment: job.segment,
      onChange: (waitingOn) => {
        if (entry) entry.waitingOn = String(waitingOn || "");
        // 让出/收回槽位都重算一次：等 GPU 时别的段可以开始做纯文本步骤。
        pump(jobId).catch(() => {});
      },
    }, () => cyclePrepare(jobId, job.segment, { scene: job.scene, contentOnly, focus: s.focus }));
  } catch (error) {
    result = { ok: false, error: String(error?.message || error) };
  } finally {
    s.running.delete(job.segment);
    const elapsedMs = Date.now() - startedAt;
    s.done.push({
      segment: job.segment, ok: result?.ok !== false, stage: result?.stage || "", contentOnly,
      error: String(result?.error || "").slice(0, 300), elapsedMs,
      at: new Date().toISOString(),
    });
    if (s.done.length > 50) s.done.splice(0, s.done.length - 50);
    // 台账（append-only，重启不清零）：成功记 done、失败记 failed（cycle.fail 已记过也不要紧）。
    //   暂停/取消不算失败（否则连续暂停 3 次会被误判成"该段阻塞"，把正常段也挡掉）；
    //   "已在准备中"（waiting）也不是真正的完成，不记 done（否则会把失败连击清零）。
    const paused = result?.paused === true || result?.waiting === true || String(result?.stage || "") === "stopped";
    if (!paused) {
      // **失败只记一次**（用户 2026-11-17）：cyclePrepare 内部的 fail() 已经记过（带 stage 与 elapsedMs），
      //   这里再记一遍会把"连续失败"翻倍（2 次真失败就被判成 3 次 → 误封段）；
      //   只有"没有 stage 的失败"（准备链外面抛出来的异常 / 段号非法等）才在这里补记。
      const blockedEarly = result?.blocked === true;
      const recordedInside = !blockedEarly && result?.ok === false && String(result?.stage || "").trim();
      if (blockedEarly) {
        // 派活后才发现已进封期（并发失败）：这一轮**没有真跑**，写一条 skipped 收尾。
        //   不写 failed/blocked：那会把失败连击继续往上加，封期永远等不到过期。
        await recordProgress(jobId, {
          segment: job.segment, stage: "prepare", state: "skipped",
          reason: `封期内未跑：${String(result?.reason || "该段准备已阻塞")}`.slice(0, 300),
          startedAt: startedIso || "", elapsedMs, by: "prepQueue",
        });
      } else if (!recordedInside) {
        await recordProgress(jobId, {
          segment: job.segment, stage: "prepare", state: result?.ok === false ? "failed" : "done",
          reason: String(result?.error || (result?.ok === false ? "准备失败" : "准备完成")).slice(0, 300),
          startedAt: startedIso || "", elapsedMs, by: "prepQueue",
        });
      }
    }
    // **备料完成即出片（渲染泵）**：提示词/预演一就绪就把能出的草稿派出去，不让 ComfyUI 等总控下一轮。
    if (result?.ok !== false) {
      import("./cycle.js").then((m) => m.pumpDrafts?.(jobId)).catch(() => {});
    }
    // **队列跑空了 → 叫醒总控**（用户 2026-11-10 实障）：后台准备不是 background 任务，
    //   跑完不触发 onTaskDone；总控若在"等准备队列"，没人叫醒就会整夜停着、LLM 全闲。
    //   只在整个队列(正在跑+排队)都空了叫一次，避免每完成一段就白跑一轮总控。
    pump(jobId).then(() => {
      if (s.running.size === 0 && s.waiting.length === 0) {
        import("./wake.js").then((m) => m.requestWake?.(jobId, "prep-drained")).catch(() => {});
      }
    }).catch(() => {});
  }
}
