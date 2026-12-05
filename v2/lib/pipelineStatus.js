// 工作台「agent 分组 + 段循环」的**只读**状态（GET /api/jobs/<id>/pipeline）。
// 铁律：只做结构推导——事件有没有、最后一次成没成、产物在不在；**不解读内容、不判好坏**。
// 数据来源只有三处：log.ndjson 尾部事件 + 任务汇总（summarizeJob 的 segments/gates）+ 设置里的思考开关。
//
// 状态词表（对外稳定，客户端据此上色）：
//   active 已激活（本轮参与过） / idle 未激活（本轮没动过） / rework 返工（本轮最后一次是失败/驳回）
import { readLogTailEvents } from "./jobSummary.js";
import { reasoningEnabled } from "./llm.js";
// 实时通道（纯内存）：只取"此刻在跑的 agent id"，用来给每一行标 live；**正文不进 pipeline 响应**。
import { liveAgentIds } from "./liveOutput.js";
// 任务台账（只读）：卡住的环节 + 每段每环节最近一次状态（用户 2026-11-17，面板/段循环用）。
import { blockedStages, latestStages, BLOCKED_WINDOW_MS } from "./taskLedger.js";
// 3D 建模队列（只读事实：在建模任务里 / 排队 / 缺参考图 / 已建完；用户 2026-11-18）。
import { modelingQueue, collectModelingQueue } from "./modelingQueue.js";
// 每段「材料是否就绪」（只读事实：有 acting+shotlist 就能进准备链；用户 2026-11-18）。
import { materialStatus, collectMaterialStatus } from "./materialStatus.js";

// 分组表（**唯一一份**）：顺序＝界面从左到右。match 里的字符串：
//   · 以 `:` 结尾 → 前缀匹配（`qc:` 收下所有 qc:*）；
//   · 其它 → 精确或子级匹配（`script` 收下 script:strategy / script:ep-1 …）。
// llmIds：这一行背后**真正会调 LLM 的 agent id**（思考开关按它们逐个判；一个行里可能有的开、有的关）。
const GROUPS = [
  {
    id: "upstream", label: "上游", note: "总控 → 剧本与三张表",
    agents: [
      // **总控自己也是一路 LLM**（用户 2026-12-05 实障：总控在解码，面板只显示"1 路调用中"却没有行）。
      //   以前 conductor 的事件被 ownerOf 丢掉，实时行也归不到任何行；这里给它一行，live/正文/阶段都能显示。
      { id: "conductor", label: "总控", match: ["conductor"], llmIds: ["conductor"] },
      { id: "script", label: "剧本", match: ["script"], llmIds: ["script", "script:strategy", "script:skeleton", "script:events", "script:insert"] },
      { id: "roles", label: "角色", match: ["roles"], llmIds: ["roles:content", "roles:struct"] },
      { id: "scenes", label: "场景", match: ["scenes"], llmIds: ["scenes:content", "scenes:struct"] },
      { id: "props", label: "道具", match: ["props"], llmIds: ["props:content", "props:struct"] },
      { id: "sound", label: "声线", match: ["sound"], llmIds: ["sound", "sound:patch"] },
      { id: "style", label: "风格", match: ["style"], llmIds: ["style"] },
      // 记录员（ops.recorder）：只在任务里做"复核/记录"，以前没有行 → 5 路在跑面板只显示 2 个。
      { id: "ops:recorder", label: "记录", match: ["ops:recorder"], llmIds: ["ops:recorder"] },
    ],
  },
  {
    id: "prepare", label: "段准备", note: "一段做完整",
    agents: [
      { id: "segment", label: "分段", match: ["segment"], llmIds: ["segment:cut", "segment:annotate"] },
      { id: "dialogue", label: "台词", match: ["dialogue"], llmIds: ["dialogue"] },
      { id: "acting", label: "表演", match: ["enrich:acting"], llmIds: ["enrich:acting"] },
      // 镜头设计（用户 2026-11-16 定：白模之前先定"这一段每镜拍什么"，只写内容、无坐标）。
      { id: "previs:shotlist", label: "镜头设计", match: ["previs:shotlist"], llmIds: ["previs:shotlist"] },
      // 段内镜头三环节（shots.js：多方案 → 互评 → 导演定稿），以前整组没有行。
      { id: "shots", label: "段内镜头", match: ["shots:cand", "shots:review", "shots:director"], llmIds: ["shots:cand", "shots:review", "shots:director"] },
      // 转场设计（transitions.js），以前没有行。
      { id: "transitions", label: "转场", match: ["transitions"], llmIds: ["transitions"] },
      { id: "enrich", label: "细化", match: ["enrich"], llmIds: ["enrich", "enrich:refs"] },
      { id: "qc:segment", label: "质检", match: ["qc:"], llmIds: ["qc:segment", "qc:extract", "qc:image", "qc:video", "qc:transitions"] },
    ],
  },
  {
    id: "previs", label: "3D 预演", note: "白模 → 镜头 → 预演",
    agents: [
      // 位置关系图视觉质检（position:qc，positionMap.js）也归到白模这一行；以前没登记 → 它在跑时面板看不到。
      { id: "previs:model", label: "白模", match: ["previs:inventory", "previs:space", "previs:placement", "previs:review", "previs:qc", "position:qc"], llmIds: ["previs:inventory", "previs:space.layout", "previs:space", "previs:placement", "previs:review", "previs:qc", "position:qc"] },
      { id: "previs:shots", label: "镜头", match: ["previs:shots", "previs:blocking"], llmIds: ["previs:shots", "previs:blocking", "previs:shots.review"] },
      { id: "previs:video", label: "预演视频", match: ["previs:video"], llmIds: ["previs:video.scene", "previs:video.performance", "previs:video.voice", "previs:video.assemble"] },
    ],
  },
  {
    id: "delivery", label: "交付", note: "确认 → 草稿 → 正片",
    agents: [
      { id: "gate", label: "确认包", kind: "gate" },
      { id: "draft", label: "草稿", kind: "media", tier: "draft" },
      { id: "final", label: "正片", kind: "media", tier: "final" },
    ],
  },
];

// 段循环的步骤（界面下方一排）。
const LOOP_STEPS = [
  { id: "segment", label: "分段" },
  { id: "prepare", label: "准备" },
  { id: "model", label: "3D 白模" },
  { id: "previs", label: "预演" },
  { id: "draft", label: "草稿" },
  { id: "final", label: "正片" },
];

// 「最后一次是坏的」判据（纯结构：ok=false 或 phase 命中这些词）。
const BAD_PHASE = /(fail|error|reject|retry|rollback|rework|redo|invalid|violat|escalat|deferred|mismatch|over|reject)/i;

function agentMatches(list, id) {
  return (Array.isArray(list) ? list : []).some((pat) => {
    const p = String(pat || "");
    if (!p) return false;
    if (p.endsWith(":")) return id.startsWith(p);
    return id === p || id.startsWith(`${p}:`) || id.startsWith(`${p}.`);
  });
}

function isBadEvent(e) {
  if (!e || typeof e !== "object") return false;
  // **路由说明不算返工**（用户 2026-11-18）：route-skip / route-fallback 只是"这次为什么没走备用端"，
  //   调用本身没失败。给这类事件打 route:true，面板的"最后一次是不是坏的"与返工计数都跳过它们。
  if (e.route === true) return false;
  if (e.ok === false) return true;
  return BAD_PHASE.test(String(e.phase || ""));
}

// 本轮窗口：round 取日志里最大的轮次；没有 start/resume 事件时退回"尾部第一条"。
function currentWindow(events) {
  const list = Array.isArray(events) ? events : [];
  const rounds = list.map((e) => Number(e?.round)).filter((n) => Number.isFinite(n) && n > 0);
  const round = rounds.length ? Math.max(...rounds) : 0;
  const lastStart = [...list].reverse().find((e) => e?.type === "job" && ["start", "resume"].includes(String(e?.phase)));
  const startAt = String(lastStart?.at || list[0]?.at || "");
  const inWindow = (e) => {
    const r = Number(e?.round);
    if (r > 0) return r === round;
    if (!startAt) return true;
    return String(e?.at || "") >= startAt;
  };
  return { round, startAt, inWindow };
}

// 「现在正在跑」的判据（用户 2026-11-02 实障：段准备 4 个 agent 全绿，实际只有一个推理在跑；
//   2026-11-10 又报「展示的正在运行有时候对不上」）。
//   **按"开/合标记配对"，不再看"最后一条事件像不像在跑"**：
//     · 开：start / *-start / request（LLM 请求发出）/ queue / generating / render-start / step:run；
//     · 合：done / *-done / assembled / fail / error / reject / cancel / stopped / **session-turn**（一次 LLM 回合结束）。
//   · **按子 agent id 分组**配对（同一行可能并行好几个子 agent：previs:shots + previs:blocking、
//     多段 call_media…）——某一条收工不会把另一条还在跑的关掉。
//   · 只有"开"且没等到"合"才算 running；开的超时（20 分钟）自动作废，避免崩溃后永远呼吸。
const OPEN_PHASE = /^(start|.*-start|request|queue|generating|running|render-start)$/i;
// interrupt：心跳超时被判"打断"的建模事件（用户 2026-11-16）——它也是"收工"，不能让它一直显示在跑。
const CLOSE_PHASE = /(done|assembled|fail|error|reject|cancel|stopped|skip|interrupt)/i;
const OPEN_STALE_MS = 20 * 60 * 1000;

function eventMarker(e) {
  const type = String(e?.type || "").toLowerCase();
  const phase = String(e?.phase || "").toLowerCase();
  if (type === "session-turn") return "close";                       // 一次 LLM 回合结束
  if (type === "llm" && phase === "request") return "open";          // 请求发出（长调用期间保持 running）
  if (type === "llm" && /(done|fail|error|cancel|timeout)/.test(phase)) return "close";
  if (type === "step" && phase === "run") return "open";
  if (CLOSE_PHASE.test(phase)) return "close";
  if (OPEN_PHASE.test(phase)) return "open";
  return "";   // 没有开合语义的事件（merge/range-warn/framing-review…）：不改变运行态
}

function agentStateFromEvents(events) {
  if (!events.length) return { state: "idle", phase: "", lastAt: "", reworks: 0 };
  const last = events[events.length - 1];
  const reworks = events.filter(isBadEvent).length;
  const now = Date.now();
  // 按子 agent（agent id；没有就按 类型+段+场景）分组，逐组配对开/合。
  const groups = new Map();
  for (const e of events) {
    const id = String(e?.agent || "").trim();
    const key = id || `#${String(e?.type || "")}:${String(e?.segment ?? "")}:${String(e?.scene ?? "")}`;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(e);
  }
  let running = false;
  for (const list of groups.values()) {
    list.sort((a, b) => Date.parse(String(a?.at || "")) - Date.parse(String(b?.at || "")));
    let open = false;
    let openAt = 0;
    for (const e of list) {
      const m = eventMarker(e);
      const t = Date.parse(String(e?.at || ""));
      if (m === "open") { open = true; openAt = Number.isFinite(t) ? t : now; }
      else if (m === "close") open = false;
    }
    if (open && now - openAt < OPEN_STALE_MS) { running = true; break; }
  }
  return {
    // running＝此刻真的有在途调用；active＝本轮跑过、现在已经收工（界面上要比 running 淡）。
    state: running ? "running" : (isBadEvent(last) ? "rework" : "active"),
    phase: String(last?.phase || ""),
    lastAt: String(last?.at || ""),
    reworks,
  };
}

// 段号/场景：**向前找该 agent 自己带 segment 的事件**——最后一条常常是 llm/session-turn 这类无段号的事件，
//   只看最后一条会永远拿不到段号。找不到（或不是数字）就是 null / ""。
function lastSegmentOf(events) {
  const list = Array.isArray(events) ? events : [];
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const raw = list[i]?.segment;
    if (raw === null || raw === undefined || raw === "") continue;
    const n = Number(raw);
    if (Number.isFinite(n)) return { segment: n, scene: String(list[i]?.scene ?? "") };
  }
  return { segment: null, scene: "" };
}

function mediaCounts(segments) {
  const list = Array.isArray(segments) ? segments : [];
  return {
    draft: list.filter((s) => s?.has?.videoDraft === true).length,
    final: list.filter((s) => s?.has?.videoFinal === true || s?.has?.video === true).length,
    prompt: list.filter((s) => s?.has?.prompt === true).length,
    total: list.length,
  };
}

// 段循环的当前步：先看"本轮还在动的 agent"（最可靠），否则按最早一段的阶段推。
const PHASE_STEP = {
  segmented: "prepare", acting: "prepare", refined: "prepare", review: "prepare", ready: "draft", rendered: "final",
};
function deriveLoop({ segments, agentsById, counts }) {
  const list = Array.isArray(segments) ? segments : [];
  const steps = LOOP_STEPS.map((s) => ({ ...s, state: "idle", done: false, current: false, count: 0 }));
  const byId = new Map(steps.map((s) => [s.id, s]));

  if (counts.total > 0) {
    byId.get("segment").done = true;
    byId.get("segment").count = counts.total;
    const prepareDone = list.every((s) => s?.has?.prompt === true);
    byId.get("prepare").done = prepareDone;
    byId.get("prepare").count = counts.prompt;
  }
  byId.get("draft").count = counts.draft;
  byId.get("final").count = counts.final;
  byId.get("draft").done = counts.total > 0 && counts.draft >= counts.total;
  byId.get("final").done = counts.total > 0 && counts.final >= counts.total;

  // 本轮还在动 → 用 agent 所在步骤当"当前步"（取最靠后的那个）。
  // 注意：**不要求总控在跑**——3D 白模等子进程可能在总控停下时空转（用户 2026-10-29：得看得出谁在动）。
  const ORDER = ["segment", "prepare", "model", "previs", "draft", "final"];
  const liveStep = (() => {
    const recent = (id) => {
      const a = agentsById.get(id);
      if (!a || !["active", "running"].includes(a.state) || !a.lastAt) return 0;
      const t = Date.parse(a.lastAt);
      return Number.isFinite(t) ? t : 0;
    };
    const now = Date.now();
    const pick = [
      { step: "model", t: recent("previs:model") },
      { step: "previs", t: recent("previs:video") || recent("previs:shots") },
      { step: "draft", t: recent("draft") },
      { step: "final", t: recent("final") },
    ].filter((x) => x.t > 0 && now - x.t < 15 * 60 * 1000);
    if (!pick.length) return "";
    pick.sort((a, b) => ORDER.indexOf(b.step) - ORDER.indexOf(a.step) || b.t - a.t);
    return pick[0].step;
  })();

  const firstOpen = list.find((s) => s?.phase !== "rendered" && s?.has?.video !== true);
  const phaseStep = (firstOpen && PHASE_STEP[String(firstOpen.phase || "")]) || (counts.total === 0 ? "segment" : "final");
  const current = liveStep || phaseStep;

  for (const step of steps) {
    if (step.id === current) {
      step.current = true;
      const a = step.id === "model" ? agentsById.get("previs:model")
        : step.id === "previs" ? agentsById.get("previs:video")
          : step.id === "segment" ? agentsById.get("segment")
            : step.id === "prepare" ? agentsById.get("enrich")
              : agentsById.get(step.id);
      step.state = a?.state === "rework" ? "rework" : (a?.state === "running" ? "running" : "active");
      continue;
    }
    if (step.done) step.state = "active";
  }
  if (!counts.total) byId.get("segment").state = "active";
  return { current, steps };
}

// 对外唯一入口：events 由调用方读（便于复用缓存），job 用 summarizeJob 的同一份结构。
// busy＝"这台任务此刻有没有在干活"：总控在跑，或还有后台任务（出片/白模）、后台准备链在跑。
//   只判 running（总控）不够——总控经常"停下来等后台任务"，那时 ComfyUI/Blender 还在跑，
//   面板却显示"已停下 + 全灰"，就是用户说的"对不上"（2026-11-10）。
export async function buildPipelineStatus({ jobId = "", settings, job, events, running, busy, tasks = [], modeling = null, materials = null }) {
  const apiBusy = running === true || busy === true;
  const list = Array.isArray(events) ? events : [];
  const { round, inWindow } = currentWindow(list);
  // **后台任务也是"正在跑"**（用户 2026-11-16 实障：白模在跑，面板却整组是灰的、没有实时行）。
  //   白模建模（kind=previs:model）与出片（kind=cycle:render）都走后台 task，日志里往往**没有 agent 字段**
  //   （只有 task/start + 心跳），只看日志会把"正在跑"判成 idle。这里按 kind 直接映射到对应的行。
  const runningByRow = new Map();
  for (const t of Array.isArray(tasks) ? tasks : []) {
    if (!t || String(t.status || "") !== "running") continue;
    const kind = String(t.kind || "");
    let row = "";
    if (kind === "previs:model") row = "previs:model";
    else if (kind === "cycle:render") row = String(t.meta?.tier || "final") === "draft" ? "draft" : "final";
    if (!row) continue;
    runningByRow.set(row, {
      phase: kind === "previs:model" ? "Blender 建模" : "出片渲染",
      segment: Number.isInteger(t.meta?.segment) ? t.meta.segment : null,
      scene: String(t.meta?.scene || ""),
      lastAt: String(t.heartbeatAt || t.startedAt || ""),
    });
  }
  const llm = settings?.llm || {};
  const segments = Array.isArray(job?.segments) ? job.segments : [];
  const counts = mediaCounts(segments);
  const pendingGates = Number(job?.gates?.pendingCount) || 0;

  // 事件按 agent 归组（**先到先得**：enrich:acting 归"表演"，不会被"细化"抢走）。
  const ownerOf = (id) => {
    for (const g of GROUPS) {
      for (const a of g.agents) {
        if (a.kind || !a.match) continue;
        if (agentMatches(a.match, id)) return a.id;
      }
    }
    return "";
  };
  const groupEvents = (source) => {
    const map = new Map();
    for (const e of source) {
      const id = String(e?.agent || "").trim();
      if (!id) continue;
      const owner = ownerOf(id);
      if (!owner) continue;
      if (!map.has(owner)) map.set(owner, []);
      map.get(owner).push(e);
    }
    return map;
  };
  const inWindowEvents = list.filter(inWindow);
  const byAgent = groupEvents(inWindowEvents);
  // 段号/场景要"向前找该 agent 自己的历史事件"，所以另有一份**不过滤本轮窗口**的归组。
  const allByAgent = groupEvents(list);

  // 实时通道：只取此刻 running 的 agent id，按**同一套分组规则**归到某一行（避免 enrich:acting 同时点亮两行）。
  //   liveAgentIds 会合并"子进程写的镜像"（白模建模的 LLM 输出在子进程里），所以这里必须 await。
  // liveCalls＝此刻真实在跑的 LLM 调用**条数**（同一 agent 多场景并发算多条）；
  //   liveOwners 只用于给行标 live。两者分开：前者回答"几路在解码"，后者回答"哪一行在跑"。
  const liveIds = await liveAgentIds(jobId);
  const liveCalls = liveIds.length;
  const liveOwners = new Set();
  for (const id of liveIds) {
    const owner = ownerOf(id);
    if (owner) liveOwners.add(owner);
  }

  const agentsById = new Map();
  const groups = GROUPS.map((g) => ({
    id: g.id,
    label: g.label,
    note: g.note,
    agents: g.agents.map((a) => {
      let entry;
      const thinkingIds = (Array.isArray(a.llmIds) ? a.llmIds : []).map((id) => ({ id, on: reasoningEnabled(llm, "main", id) }));
      if (a.kind === "gate") {
        entry = {
          id: a.id, label: a.label, state: pendingGates > 0 ? "active" : "idle",
          phase: pendingGates > 0 ? `待确认 ${pendingGates}` : "", lastAt: "", reworks: 0,
          thinking: null, thinkingIds: [], count: pendingGates,
          segment: null, scene: "", live: false,
        };
      } else if (a.kind === "media") {
        const n = counts[a.tier] || 0;
        const hits = inWindowEvents.filter((e) => e?.type === "call_media" && e?.kind === "video"
          && String(e?.tier || "final") === a.tier);
        const st = hits.length ? agentStateFromEvents(hits) : null;
        // 段号取**全部历史**里这一档最近一条带 segment 的媒体事件（不要求是本轮窗口内的）。
        const { segment, scene } = lastSegmentOf(list.filter((e) => e?.type === "call_media" && e?.kind === "video"
          && String(e?.tier || "final") === a.tier));
        entry = {
          id: a.id, label: a.label,
          // 有产出≠正在跑：最后一笔媒体事件是"排队/生成中"时仍要显示 running（否则草稿在渲、面板还是绿着的旧状态）。
          state: st?.state === "rework" ? "rework" : (st?.state === "running" ? "running" : (n > 0 ? "active" : (st?.state || "idle"))),
          phase: st?.phase || "", lastAt: st?.lastAt || "", reworks: st?.reworks || 0,
          thinking: null, thinkingIds: [], count: n,
          segment, scene, live: false,   // 出片走的是 ComfyUI 任务，不在 LLM 实时通道里
        };
      } else {
        const hits = byAgent.get(a.id) || [];
        // 预演视频的事件（previs/video-start、video-done…）不带 agent 字段，单独归到「预演视频」这一行；
        //   只借它判"在不在跑"，次数仍用本行自己的 hits（否则一条视频会被算成几百次）。
        const evs = hits.length ? hits : (a.id === "previs:video"
          ? inWindowEvents.filter((e) => e?.type === "previs" && /^video-/.test(String(e?.phase || "")))
          : hits);
        const st = agentStateFromEvents(evs);
        const ownedAll = allByAgent.get(a.id) || [];
        const { segment, scene } = lastSegmentOf(ownedAll.length ? ownedAll : evs);
        entry = {
          id: a.id, label: a.label, state: st.state, phase: st.phase, lastAt: st.lastAt,
          reworks: st.reworks, count: hits.length,
          // 思考开关按 **agent id** 逐个判（与 agentSession 调 callLlm 时同一个判据）。
          // thinking＝这一行是否全开（全开 true / 全关 false / 有开有关 null，交给 thinkingIds 细看）。
          thinking: thinkingIds.length ? (thinkingIds.every((x) => x.on) ? true : (thinkingIds.some((x) => x.on) ? null : false)) : null,
          thinkingIds,
          // 只加这三个字段（其余字段一个不动）：段号 / 场景 / 此刻是否在实时通道里 running。
          // live 是布尔量、**不带正文**——否则 5 秒轮询一次会把整块 payload（和客户端视图）一直重建。
          segment, scene, live: liveOwners.has(a.id),
        };
      }
      // 后台任务正在跑 → 这一行就是 running（日志没有 agent 字段也能点亮）。
      const taskHit = runningByRow.get(a.id);
      if (taskHit) {
        entry.state = "running";
        entry.phase = taskHit.phase;
        entry.lastAt = taskHit.lastAt || entry.lastAt;
        if (taskHit.segment != null) entry.segment = taskHit.segment;
        if (taskHit.scene) entry.scene = taskHit.scene;
      }
      agentsById.set(a.id, entry);
      return entry;
    }),
  }));

  // 任务**真的**没在干活（总控停了、后台任务也空了、准备链也没跑）→ 不可能有在途调用：把 running 降回 active，
  //   否则面板会在"已经停下"的任务上继续呼吸，等于骗人。等后台任务/准备链时**不许降**（那会显示成全灰）。
  if (!apiBusy) {
    for (const a of agentsById.values()) if (a.state === "running") a.state = "active";
  }

  const conductor = {
    id: "conductor", label: "总控",
    thinking: reasoningEnabled(llm, "main", "conductor"),
  };
  const loop = deriveLoop({ segments, agentsById, counts });
  // 台账只读视图（失败就空数组，不影响面板）：blocked＝连续失败 ≥3 的环节；stages＝每段每环节最近一次。
  const blockedMinutes = Math.round(BLOCKED_WINDOW_MS / 60000);
  const blocked = (await blockedStages(jobId).catch(() => [])).map((b) => ({
    ...b,
    // 面板文案（客户端只显示 reason）：把"多久后自动再试"写进原因末尾，和封期窗口同一份常量。
    reason: `${String(b.reason || "")}（${blockedMinutes} 分钟后自动再试）`,
    retryInMinutes: blockedMinutes,
  }));
  const stages = await latestStages(jobId).catch(() => []);

  return {
    ok: true,
    round,
    running: running === true,
    busy: apiBusy,
    // 此刻在跑的 LLM 调用条数（同一 agent 多场景并发算多条）：面板用它显示"5 路解码中"。
    liveCalls,
    thinking: { disableThinking: llm.disableThinking === true, deny: Array.isArray(llm.noThinkingAgents) ? llm.noThinkingAgents : [] },
    conductor,
    groups,
    loop,
    counts,
    // 3D 建模队列（串行）：正在建 / 排队 / 缺参考图 / 已建完。没传就返回空结构（不猜）。
    modeling: modeling || modelingQueue(),
    // 材料已就绪的段（用户 2026-11-18）：进准备链 / 可写提示词 / 每条缺什么。没传就返回空结构。
    materials: materials || materialStatus(),
    blocked,
    stages,
  };
}

export async function readPipelineStatus(jobId, { settings, job, running, busy, tasks = [] }) {
  // 日志尾部、建模队列、材料清单**并行**读（两者都要 stat 一堆文件，串行会把接口拖慢）。
  const [logRes, modeling, materials] = await Promise.all([
    readLogTailEvents(jobId).catch(() => ({ ok: false, events: [] })),
    collectModelingQueue(jobId, { tasks }).catch(() => modelingQueue()),
    collectMaterialStatus(jobId).catch(() => materialStatus()),
  ]);
  return buildPipelineStatus({ jobId, settings, job, events: logRes.events, running, busy, tasks, modeling, materials });
}
