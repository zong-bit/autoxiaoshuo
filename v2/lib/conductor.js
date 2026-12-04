// 总控 agent 循环（conductor）：唯一有"决定权"的 agent。
// system 里**只写**：有哪些工具、有哪些子 agent、最终产物是什么（H3 分镜提示词 + 参考图）——
// 不给词表、不给内容判据。每轮它输出动作 JSON {say, calls:[{tool,args}], done}；
// 程序解析、执行、把结果作为**新事实**回给它下一轮。
//
// **停止口径（v0.8.3）：不用固定轮数硬上限**，只靠两件事：
//   ① 连续 stallTurns 轮**没有结构性进展**（progress.js 的唯一判定：没有新产物落地/状态前移）→ 如实停下 + 升级；
//   ② 可选的绝对轮数上限 agent.conductor.maxTurns（默认 0＝不限制；>0 时按段数放大下限 max(值, 12+6×段数)）。
// 为什么：一次出片十几分钟，**真正的成本是 GPU 时间、不是总控轮数**（见 ARCHITECTURE.md v0.8.3）。
import fs from "node:fs/promises";
import { askAgent } from "./agentSession.js";
import { executeCall, loadPrompt } from "./tools.js";
import { agentSkillNotes } from "./skills.js";
import { extractJson } from "./extractJson.js";
import { logEvent } from "./log.js";
import { notify } from "./notify.js";
import { listState, readState, countSegments, segmentStatus } from "./state.js";
import { segmentLedgerFact } from "./segmentLedger.js";
import { issuesFactText } from "./issues.js";
import { listComputeNodes, nodesFactText, videoParallelFactText } from "./nodes.js";
// 显式利用率（ComfyUI 自第一次草稿、3080 自任务开始）：总控要能如实回答"出片端跑满了没有、3080 闲着没有"。
import { computeUtilization, utilizationFactText, ensureTaskAnchor } from "./computeStats.js";
import { safeName, genImageRel, stateFile, parseSegIndex, isSegIndex, segLabel } from "./paths.js";
import { listUserRefFacts, userRefFactsText, unclaimedUserCharFact } from "./userRefFacts.js";
import { castGapFact } from "./castSheet.js";
import { styleGuideFact } from "./styleGuide.js";
import { loadJobSettings, storyStartTimeFactText, audioRefsFactText, reuseScenesFactText } from "./jobSettings.js";
import { pendingDirectives, directivesFactText, consumeDirectives } from "./directives.js";
import { listLocks, locksFactText } from "./directorLocks.js";
import { readPause, setPause, pauseFactText } from "./pause.js";
// 准备队列状态（只用于"暂停时等的是什么"：后台准备不是后台任务，写错 waitingOn 会让看护永远不叫醒）。
import { prepQueueStatus } from "./prepQueue.js";
// 三维预演环境：**程序自己解析 Blender 路径**（settings → BLENDER_PATH → 项目根 Blender/blender-*），
//   不要把"PATH 里没有 blender"当成"没装"（用户 2026-11-11 实障：总控用 where blender 误判，停摆去问人）。
import { resolveBlenderPath } from "./previs/blenderLocal.js";
// 后台任务（用户 2026-10-25 定）：总控自己按暂停时要知道"是不是在等任务"，等任务停了要自动叫醒。
import { listTasks } from "./background.js";
import { resolveRenderPlan, resolveTransitions } from "./settings.js";
import { QC_AGENTS } from "./qc.js";
import { finalTierFactText } from "./videoWorkflow.js";
import { resolveConductorStallTurns, resolveConductorTurnLimit, CONDUCTOR_TURN_FLOOR_BASE, CONDUCTOR_TURN_FLOOR_PER_SEGMENT } from "./agentContext.js";
import { structuralSummary } from "./agentBudget.js";
import { progressFingerprint, diffProgress, describeProgress } from "./progress.js";
import { loadChain, pendingVerdictFactText } from "./handlingChain.js";
import { listGates, raiseGate, gatesFactText, resolveRequireSteps, stepLabel } from "./gates.js";
import { positionsFactText } from "./positions.js";
import { appendMessage } from "./conversation.js";
import { mediaCapabilitiesFactText } from "./mediaCapabilities.js";
import { cycleFactText, storyCoverage } from "./cycle.js";

const CONDUCTOR_ID = "conductor";
const CONDUCTOR_PROMPT = "conductor.txt";

// 「现有 state 快照」的**结构性摘要**（用户 2026-11-21 实障 job-c96975：快照逐行列出 4153 个文件＝20.9 万字符，
//   历史压缩到底后仍撑爆本轮预算，总控第 1 轮就被拦下）。
//   · 簿记目录（sessions/tasks/_recorder）与用户上传（uploads/，另有 userRefsFact 单独说明）**不列**；
//   · 同一目录超过 6 个文件（_clips/_raw 这类批量中间件）合并成一行计数，不再逐帧一行；
//   · 语义产物（根文件、每段的 prompt/acting/shotlist/video、场景 _spec/白模）照旧逐项可见。
//   这不是"截断丢内容"：每条信息的取法仍在盘上，agent 随时 read_state / 列目录取回。
//   目标：把快照稳定在几千字符，任务跑多久都不会随产物数量线性膨胀。
const SNAPSHOT_SKIP_TOP_DIRS = new Set(["sessions", "tasks", "_recorder", "uploads"]);
const SNAPSHOT_SKIP_TOP_FILES = new Set(["log.ndjson"]);
const SNAPSHOT_DIR_INLINE_MAX = 6;

function stateSnapshotFact(snapshot) {
  const files = Array.isArray(snapshot?.files) ? snapshot.files : [];
  if (!files.length) return "【现有 state】空——这是一个全新任务，什么产物都还没有。";
  const top = [];
  const grouped = new Map();
  let kept = 0;
  for (const f of files) {
    const parts = String(f.path || "").split("/").filter(Boolean);
    if (!parts.length) continue;
    if (parts.length > 1 && SNAPSHOT_SKIP_TOP_DIRS.has(parts[0])) continue;
    if (parts.length === 1 && SNAPSHOT_SKIP_TOP_FILES.has(parts[0])) continue;
    kept += 1;
    if (parts.length === 1) { top.push(`${parts[0]}（${f.bytes} 字节）`); continue; }
    const dir = parts.slice(0, -1).join("/");
    if (!grouped.has(dir)) grouped.set(dir, []);
    grouped.get(dir).push({ name: parts[parts.length - 1], bytes: f.bytes });
  }
  const lines = [];
  if (top.length) lines.push(top.join("\n"));
  for (const [dir, items] of [...grouped.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    // 每个目录固定一行：文件数 + 前 6 个文件名（多了就 +N）。既保留"这里有什么"，又不随帧数膨胀。
    const names = items.slice(0, SNAPSHOT_DIR_INLINE_MAX).map((it) => it.name).join("、");
    const more = items.length > SNAPSHOT_DIR_INLINE_MAX ? ` …+${items.length - SNAPSHOT_DIR_INLINE_MAX}` : "";
    lines.push(`${dir}/：${items.length} 个（${names}${more}）`);
  }
  return [
    "【现有 state（启动时快照；用 read_state/segment_status 读细节）】",
    `共 ${kept} 个产物文件；sessions/tasks/_recorder/uploads 等簿记与批量中间件已按目录合并，不逐行列出。`,
    ...lines,
  ].join("\n");
}

// 场景图确认状态（**唯一真源** scenes-approval.json）：每轮如实给总控，让它别再凭对话记忆判断
// "用户点没点通过"（2026-10-21 实障：三张都点了通过，总控仍说"还在等你点"，白停一轮）。
async function sceneApprovalFact(jobId) {
  const res = await readState(jobId, "scenes-approval.json").catch(() => ({ ok: false }));
  if (!res.ok || !res.data || !Array.isArray(res.data.scenes)) return "";
  const rows = res.data.scenes.map((r) => ({
    name: String(r?.name ?? "").trim(),
    status: String(r?.status ?? "").trim(),
    image: String(r?.image ?? "").trim(),
  })).filter((r) => r.name);
  if (!rows.length) return "";
  const approved = rows.filter((r) => r.image && r.status === "approved");
  const waiting = rows.filter((r) => r.image && r.status !== "approved");
  const missing = rows.filter((r) => !r.image);
  const line = (label, list) => (list.length ? `- ${label} ${list.length} 个：${list.map((r) => r.name).join("、")}` : "");
  return [
    "【场景图确认状态（程序从 scenes-approval.json 读；这是唯一真源）】",
    line("已确认、可以建模", approved),
    line("有图但没确认、不许建模（等用户点通过）", waiting),
    // 缺图口径（用户 2026-11-19 更新）：**默认**还是问用户要图（参考图代表真实空间，别凭空编）；
    //   但用户明确说过"你自己生成"时，就直接用 call_media 出场景底图（出完先 qc:image 自检再给人确认）。
    line("还没有任何图：默认 ask_user 要图；**用户已明确让你自己生成时**，用 call_media(kind:\"image\", type:\"scene\", name:<场景名>) 出底图 → call_agent(qc:image) 自检 → 再确认", missing),
    "判断用户点没点通过**只看这条**，不要凭对话记忆；已确认的场景直接往下做。",
  ].filter(Boolean).join("\n");
}

// 「有效动作」＝本轮**真的做成了事**（用户 2026-10-10 纠正：**不许用"有没有写新文件"当卡死判据**）。
// 为什么要改：原判据只看"产物指纹变没变"，于是这些**完全合法**的轮次都被算成"无进展"——
//   · 调 `qc:*` 判定"无需修改"（不写文件）；· 调查失败（read_log / read_session）；· 等用户确认后重排计划；
// 连着 6 轮就熔断停下，荒唐（用户原话：「你算算你改了多少轮了，不也还是他妈在改」）。
// 现在的口径：**只要有一个成功的"做事"调用就清零**（哪怕没写文件）；只有"全失败/什么都没干"**或"同一套动作原样重复"**才累计。
// **只读工具**（read_file/list_dir/read_state/list_state/read_log/read_session/read_skill/segment_status…）**不算**——
// 否则"反复读同一个文件"会被当成一直在推进。
const EFFECTIVE_TOOLS = new Set([
  "patch_segment_bounds",
  "patch_segment_field",
  "patch_entry",
  "call_agent", "call_media", "write_file", "write_state", "write_positions", "set_character", "get_characters", "record_decision", "run_command",
  // 3D 预演流水线（2026-10-17）：每一步都算"做事"，别把长流程误判成无进展。
  "run_previs_scenes", "approve_previs_scenes", "run_previs_model", "run_previs_scene_cam", "run_previs_shots", "run_previs_prompt",
  // 单点改站位（2026-10-25）：改人物朝向/姿势/位置 + 只重渲，不整场重做。
  "patch_previs_slots",
  // 看图就地追加体量（2026-10-25）：用户指图说"这块是门、加上去"→ 只追加 + 只重渲。
  "add_previs_detail",
  // 后台长任务（用户 2026-10-24）：长步骤提交后台后，用这两个工具查状态，不干等。
  "check_task", "list_tasks",
  // 段循环（2026-10-23）：一次调用＝推进一段（准备/草稿/正片），当然算"做事"。
  "run_cycle_step",
]);

// —— 动作 JSON 的**形状闸门**与**格式纠正事实**（唯一处；配合 §解析动作 的闸门＋重试）——
// 为什么需要：`extractJson` 的兜底会退回"第一个可解析容器"，模型输出坏 JSON 时会拿到**内层碎片**
// （实测 job-2e8e6a 拿到 `{tool,args}` / `[]`）→ 若不校验形状，"解析失败"就会伪装成"这轮没有动作"。
// 判据只认结构：是**对象**（非数组）且**至少含 say / calls / done 之一**。
// —— 「先自检、过了才给人看」（用户 2026-10-12 定）——
// 用户原话：「先让模型自己看一遍自己出的东西，别啥都直接给我看了，至少是模型看着能过的再给我看吧。」
// 口径：**出图 / 出片不再直接建卡**；该产物必须先过**自检**（`call_agent qc:image` / `qc:video`），
//   自检判 **`pass`** 才建卡停下给人看；判 `escalated`（交总控裁决）或 `fixed`（只改了表里的锚点/提示词，
//   图还是旧的）→ **都不建卡**，由总控改写/重出。
// 没有自检 agent 的工序（站位/3D 预演）仍按产物建卡（如实标注）。
const SELFCHECK_STEPS = new Set(["scene_image", "character_image", "prop_image", "frame_image", "storyboard_image", "video"]);
export function needsSelfcheck(step) { return SELFCHECK_STEPS.has(String(step || "")); }

// qc 目标的参数解析（与 qcImage.parseTarget 同口径：优先 {type,name}，兼容 target:"type:名字"），外加
//   开场锚/镜头参考图那种 **name＝段号**（storyboard 可 `段号:第几张`）的写法。
function qcTargetOf(args = {}) {
  let type = String(args?.type || "").trim();
  let name = String(args?.name || "").trim();
  const target = String(args?.target || "").trim();
  const m = target.match(/^(character|scene|prop|transition|frame|storyboard)\s*[:：]\s*(.+)$/);
  if (m) { type = type || m[1]; name = name || m[2].trim(); }
  if (!name && target && !m) name = target;
  return { type, name };
}

// 「自检**判通过**」→ 建卡候选（唯一一处）：只认 qc:image / qc:video 且 `result.status === "pass"`。
export function reviewedGateCandidate(call, result) {
  if (!result || result.ok !== true) return null;
  if (String(call?.tool || "") !== "call_agent") return null;
  if (String(result.status || "") !== "pass") return null;
  const role = String(call?.args?.role || "");
  const args = call?.args || {};
  if (role === "qc:image") {
    const { type, name } = qcTargetOf(args);
    if (!name) return null;
    if (type === "scene" || type === "character" || type === "prop") {
      const step = type === "scene" ? "scene_image" : (type === "character" ? "character_image" : "prop_image");
      return {
        step, scope: name,
        artifacts: [{ kind: "image", path: genImageRel(type, name), editTarget: name }],
        explain: `${stepLabel(step)}「${name}」已出图且**自检通过**，请确认`,
      };
    }
    // 开场锚 / 镜头参考图：name＝段号（storyboard 可 `段号:第几张`）。
    if (type === "frame" || type === "storyboard") {
      const m = String(name).match(/^(\d+)(?:\s*[:：]\s*(\d+))?$/);
      if (!m) return null;
      const seg = m[1]; const shot = m[2] || "";
      const step = type === "frame" ? "frame_image" : "storyboard_image";
      const path = type === "frame" ? `segments/${seg}/frame.png`
        : (shot ? `segments/${seg}/storyboard-${shot}.png` : `segments/${seg}/storyboard.png`);
      return {
        step, scope: `seg-${seg}`,
        artifacts: [{ kind: "image", path, editTarget: name }],
        explain: `${stepLabel(step)}（第 ${seg} 段${shot ? ` 第 ${shot} 张` : ""}）已出图且**自检通过**，请确认`,
      };
    }
    return null;
  }
  if (role === "qc:video") {
    const n = parseSegIndex(args.segment ?? args.index);
    if (!isSegIndex(n)) return null;
    const tier = String(args.tier || "final");
    return {
      step: "video", scope: `seg-${n}`,
      artifacts: [{ kind: "video", path: `segments/${n}/video.${tier === "draft" ? "draft" : "final"}.mp4`, tier }],
      explain: `第 ${n} 段${tier === "draft" ? "草稿档" : "正片档"}已出片且**自检通过**，请确认`,
    };
  }
  return null;
}

// 卡上的图必须是**磁盘上真实存在的文件**（2026-10-20 修用户报障「确认窗口看不到图」）：
// qc:image 建卡时按 `images/scene-*.png` 约定拼路径，但场景底图可能是**用户上传图**（image.file=`uploads/...`），
// 约定路径根本不存在 → 确认窗口空白。这里在表里找这张图实际落盘的路径；找不到就原样保留（界面如实报加载失败，不造假）。
async function withActualImagePaths(jobId, cand) {
  if (!cand || !Array.isArray(cand.artifacts) || !cand.artifacts.length) return cand;
  const fileExists = (rel) => fs.stat(stateFile(jobId, rel)).then((s) => s.isFile()).catch(() => false);
  const fix = async (a) => {
    if (!a || a.kind !== "image" || !a.path) return a;
    if (await fileExists(a.path)) return a;
    const actual = await findImageFile(jobId, cand.step, a.editTarget || cand.scope);
    return actual ? { ...a, path: actual } : a;
  };
  const artifacts = await Promise.all(cand.artifacts.map(fix));
  return { ...cand, artifacts };
}

// 按工序名 + 目标名，从表里取「这张图实际在哪」：只认已登记的文件，且必须真的存在。
async function findImageFile(jobId, step, name) {
  const target = String(name || "").trim();
  if (!target) return "";
  const fileExists = (rel) => fs.stat(stateFile(jobId, rel)).then((s) => s.isFile()).catch(() => false);
  const aliasHit = (rows) => rows.find((r) => String(r?.name || "").trim() === target)
    || rows.find((r) => Array.isArray(r?.aliases) && r.aliases.some((x) => String(x || "").trim() === target));

  if (step === "scene_image") {
    const res = await readState(jobId, "scenes.json");
    const hit = aliasHit(res.ok && Array.isArray(res.data?.scenes) ? res.data.scenes : []);
    const img = hit?.image || {};
    const candidates = [img.file, img.previs45, ...(Array.isArray(img.extraFiles) ? img.extraFiles.map((e) => e?.file) : [])];
    for (const rel of candidates) {
      if (rel && await fileExists(rel)) return rel;
    }
    return "";
  }
  if (step === "character_image") {
    const res = await readState(jobId, "roles.json");
    const hit = aliasHit(res.ok && Array.isArray(res.data?.characters) ? res.data.characters : []);
    const rel = hit?.image?.file;
    return rel && await fileExists(rel) ? rel : "";
  }
  if (step === "prop_image") {
    const res = await readState(jobId, "props.json");
    const hit = aliasHit(res.ok && Array.isArray(res.data?.props) ? res.data.props : []);
    const rel = hit?.image?.file;
    return rel && await fileExists(rel) ? rel : "";
  }
  return "";
}

export function isActionObject(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  return "calls" in value || "say" in value || "done" in value || "pause" in value;
}
// 解析失败时的**格式纠正事实**（同轮重试时追加；只讲格式，不讲内容）。
export const FORMAT_FIX_FACT = "【格式纠正】你上一条回复**不是合法的动作 JSON**，本轮请**重新只输出一个 JSON 对象**："
  + "第一个字符是 `{`、最后一个字符是 `}`，键为 say / calls / done / pause。"
  + "**`say` 里绝对不要出现英文双引号**（JSON 字符串内的引号必须转义，模型常常忘）——要引用一律用「」或『』。"
  + "`calls` 必须写全（不要只写在 say 里描述你打算调谁）。";

// 转场环节的**事实文本**（每轮注入）：设置 generation.transitions 决定总控要不要做转场设计 + 转场图。
export function transitionsFactText(settings) {
  if (!resolveTransitions(settings)) {
    return "【转场环节】已关闭（generation.transitions=false）：本轮**不要**起 transitions 子 agent、不要出转场图。";
  }
  return "【转场环节】已开启：段列表出来后，起 `call_agent(role:\"transitions\")` 产出各相邻换场的设计（transitions.json）；"
    + "对其中 `bridgeNeed=需要` 的换场，再 `call_media(kind:\"image\", type:\"transition\", name:\"甲场景→乙场景\")` 出转场图"
    + "（落 data/<job>/transitions/<甲→乙>.png，可被该段 refs.json 引用）。转场图是**静帧参考图**；与程序自动带的**潜空间接续链**（上一段成片的运动上下文）是两回事，两者互补、不互相替代。";
}

// 出片计划的**事实文本**（每轮注入）：设置 generation.renderPlan → 逐段出片时出哪几档；
// 并把「正片档定义」+「两个可选增强开关状态」如实附上（唯一实现在 videoWorkflow.js 的 finalTierFactText）。
// 两档各自独立：草稿档→video.draft.mp4（预览；用途＝便宜早筛），正片档→video.final.mp4（成片；接续与客户端默认播的都是它）。
export function renderPlanFactText(settings) {
  const plan = resolveRenderPlan(settings);
  const desc = plan === "draft-then-final"
    ? "先草稿后正片：每段先 call_media(video, tier:\"draft\") 出草稿档预览 → call_agent(qc:video) 先校草稿档（早筛：靠抽帧抓肢体/在场/进度/跨段跳变这类结构性缺陷，发现提示词缺陷先改 prompt.h3.txt）→ 再 call_media(video, tier:\"final\") 出正片档（**正片必须按修正后的提示词出**）→ 再 call_agent(qc:video) 校正片档"
    : "只跑正片：每段直接 call_media(video, tier:\"final\") 出正片档成片（不额外花草稿档的 GPU）→ call_agent(qc:video) 校一次";
  return `【出片计划】${plan} —— ${desc}。两档产物分开：草稿档 segments/<n>/video.draft.mp4（便宜预览、用于早筛），正片档 segments/<n>/video.final.mp4（成片）。`
    + `\n${finalTierFactText(settings)}`;
}

// 「当前可用的质检环节」事实（每轮注入）：**如实告诉总控现在有哪些质检可用**（从 QC_AGENTS 注册表推，唯一来源）。
// 是否默认自动调用由总控决定（**程序不强制**）；但契约必须在（它得知道 qc:image / qc:transitions 现在可用）。
export function qcAgentsFactText() {
  const ids = Object.keys(QC_AGENTS);
  const labels = ids.map((id) => `${id}（${QC_AGENTS[id].label}）`).join("；");
  return `【当前可用的质检环节（共 ${ids.length} 个；是否调用由你决定，程序不强制）】${labels}。`
    + "其中 `qc:image`（参考图质检）与 `qc:transitions`（转场质检）**现已可用**："
    + "前者在每张参考图出来后调（args 带 type + name；只看图、不重出图）；后者在转场图出来后调（核对 bridgeNeed=需要 的换场缺没缺图、图与上下游时空一不一致）。"
    + "两者都**不重出图**（重出图由你决定）。";
}

// 算力节点事实（**每轮刷新**，带极短节流：同一秒内不重复探测）。让总控知道现在有哪些算力可用、谁空闲。
const NODES_TTL_MS = 3000;
let NODES_CACHE = { at: 0, entries: [] };

async function freshNodesFact(jobId, settings) {
  const now = Date.now();
  if (now - NODES_CACHE.at > NODES_TTL_MS) {
    let entries = [];
    try {
      entries = await listComputeNodes(settings, { probe: true, jobId });
    } catch (error) {
      entries = [];
      await logEvent(jobId, { type: "compute", phase: "probe-fail", error: String(error?.message || error) }).catch(() => {});
    }
    NODES_CACHE = { at: now, entries };
  }
  const text = `${nodesFactText(NODES_CACHE.entries)}\n${utilizationFactText(computeUtilization(settings, jobId))}`;
  return { text, entries: NODES_CACHE.entries };
}

// 同轮多个调用**一起发出**（Promise.all）：互不依赖的（如角色/场景/道具提取）由此并发。
export async function runCalls(calls, ctx) {
  return Promise.all(calls.map((call) => executeCall(call, ctx)));
}

// —— 外部故障的**重复计数 + 如实停下升级**（唯一实现）——
// 口径：节点不可达 / 队列消失 / 长时间零进度（media.js 归好类的 externalFailure）在**短时间内**重复失败 ≥2 次
// → 如实停下并升级（写明：哪台节点、什么现象、已试过什么、可选出路），**不许靠耗尽轮数才停**。
// 不靠总控自己耗轮去查队列：每次失败都由媒体层把结构化事实带回来。
const EXTERNAL_FAILURE_WINDOW_MS = 2 * 60 * 60 * 1000; // 「短时间」＝2 小时内（正片档单次生成最长 4h，两次尝试的间隔通常落在此内）
const EXTERNAL_FAILURE_STOP_AT = 2;
const EXTERNAL_FAILURES = new Map(); // jobId -> Map(signature -> entry)

function trialLabel(call) {
  if (!call?.tool) return "（未知调用）";
  return `${call.tool}(${JSON.stringify(call.args || {}).slice(0, 120)})`;
}

// 扫描本轮工具结果里的 externalFailure，按「故障种类@节点地址」累计；返回 { seen, escalations }。
function trackExternalFailures(jobId, calls, results) {
  const registry = EXTERNAL_FAILURES.get(jobId) || new Map();
  EXTERNAL_FAILURES.set(jobId, registry);
  const now = Date.now();
  const seen = [];
  const escalations = [];
  results.forEach((result, i) => {
    const ef = result?.externalFailure;
    if (!ef) return;
    const node = ef.node || {};
    const signature = `${ef.kind}@${node.baseUrl || "unknown"}`;
    const prev = registry.get(signature);
    const within = prev && (now - prev.lastAt) <= EXTERNAL_FAILURE_WINDOW_MS;
    const entry = {
      kind: ef.kind,
      node,
      signature,
      count: within ? prev.count + 1 : 1,
      firstAt: within ? prev.firstAt : now,
      lastAt: now,
      message: String(ef.message || result?.error || ""),
      tried: [...(within ? prev.tried : []), trialLabel(calls[i])].slice(-4),
    };
    registry.set(signature, entry);
    seen.push(entry);
    if (entry.count >= EXTERNAL_FAILURE_STOP_AT) escalations.push(entry);
  });
  return { seen, escalations };
}

// 升级文本：哪台节点 / 什么现象 / 已试过什么 / 可选出路（**如实**，不编"预计剩余时间"这种假数字）。
function escalationReport(entry) {
  const nodeName = entry.node?.name || "(未知节点)";
  const nodeUrl = entry.node?.baseUrl || "(未知地址)";
  const kindLabel = { "node-unreachable": "节点不可达", "queue-lost": "任务从节点队列消失且无产出", "no-progress": "长时间零进度" }[entry.kind] || entry.kind;
  return `外部故障重复 ${entry.count} 次，如实停下并升级：\n`
    + `- 哪台节点：${nodeName}（${nodeUrl}）\n`
    + `- 什么现象：${kindLabel} —— ${entry.message}\n`
    + `- 已试过：${entry.tried.join("；") || "（无记录）"}\n`
    + `- 可选出路：① 检查该节点 ComfyUI 是否存活、队列里是否卡着僵尸任务（清掉后重跑）；`
    + `② 把该角色改派到别的节点（设置→算力节点）；`
    + `③ 调大 generation.draft/final.timeoutMinutes 或 generation.queueTimeoutMinutes 后重试。`;
}

// —— 闸门候选（唯一处）：从"本轮**成功**的媒体调用"里认出**要人确认的工序**产物 ——
// 只认结构（调用参数 + 是否成功），**不判内容好坏**。要人确认的工序列表＝settings.gates.require（默认见 lib/settings.js）。
// P1 落两类：成片（video）、场景图（image/scene）；分镜图（image/storyboard）与 3D 预演（previs）待 P3/P4 接。
// 场景图**一张一张**确认（用户 2026-10-20：一张卡里有的过、有的不过，说不清是哪张，模型也不知道指哪张）。
//   只拆 previs_scenes 的多图卡：每个场景一张卡（scope=场景名），其余产物（如九宫格）挂在第一张上。
//   其它工序不拆，行为不变。
export function splitGateCandidates(cand) {
  if (!cand) return [];
  if (cand.step !== "previs_scenes") return [cand];
  const artifacts = Array.isArray(cand.artifacts) ? cand.artifacts : [];
  const imgs = artifacts.filter((a) => a?.kind === "image" && a?.scene);
  if (imgs.length < 2) return [cand];
  const rest = artifacts.filter((a) => !(a?.kind === "image" && a?.scene));
  return imgs.map((a, i) => ({
    ...cand,
    scope: String(a.scene),
    artifacts: i === 0 ? [a, ...rest] : [a],
    explain: `场景「${a.scene}」的图已出，请单独确认（通过 / 让模型改 / 驳回）`,
  }));
}

export function gateCandidate(call, result) {
  if (!result || result.ok !== true) return null;
  const tool = String(call?.tool || "");
  const args = call?.args || {};
  // 位置契约（人物×机位注册表）：总控按用户的话落盘 → 要人确认站位/机位。
  if (tool === "write_positions") {
    const scene = String(args.scene || "").trim();
    if (!scene) return null;
    return {
      step: "positions", scope: scene,
      artifacts: [{ kind: "positions", path: "positions.json", scene }],
      explain: `位置契约（站位/机位）已写入：${String(result.summary || scene)} —— 请确认`,
    };
  }
  // 工作台 3D 预演流水线（2026-10-17）：
  //   · 批量场景图：候选阶段先给一张（scope=全部场景），再由 splitGateCandidates 拆成**一场景一张卡**；
  //   · 白模 / 预演视频各自成卡（只有 settings.gates.require 里点名才拦，默认不拦）。
  if (tool === "run_previs_scenes") {
    const artifacts = Array.isArray(result.artifacts) ? result.artifacts : [];
    if (!artifacts.length) return null;
    return {
      step: "previs_scenes", scope: "全部场景", artifacts,
      explain: String(result.summary || `全部场景图已出（${artifacts.length} 张），请确认`),
    };
  }
  if (tool === "run_previs_model") {
    const scene = String(args.scene || result.scene || "").trim();
    // 卡上要带**空间结构摘要**（用户 2026-10-23：「拆解了但没有空间结构——长宽多少、东西怎么排列」）：
    //   run_previs_model 已经按 space.json 统计好了（result.layout），这里原样挂到说明里；
    //   总控自己拼的这行说明以前会把流水线那份（带质检分+布局）整个顶掉，所以必须在这里补。
    const layout = String(result.layout || "").trim();
    const qcScore = Number(result?.qc?.score);
    return {
      step: "previs_model", scope: scene || "整任务",
      artifacts: Array.isArray(result.artifacts) ? result.artifacts : [],
      explain: `「${scene || "整任务"}」3D 白模已出（${result.rounds || 1} 轮${Number.isFinite(qcScore) ? `，质检 ${qcScore}/100` : ""}），请确认机位/空间`
        + (layout ? `\n\n【空间结构（程序按 space.json 统计）】\n${layout}` : ""),
    };
  }
  if (tool === "run_previs_shots" && result.videoRel) {
    const segment = parseSegIndex(args.segment);
    return {
      step: "previs_video", scope: `seg-${Number.isFinite(segment) ? segment : "?"}`,
      artifacts: Array.isArray(result.artifacts) ? result.artifacts : [{ kind: "video", path: result.videoRel }],
      explain: `第 ${Number.isFinite(segment) ? segLabel(segment) : "?"} 段 3D 预演视频已出，请确认机位/运镜/走位`,
    };
  }
  if (tool !== "call_media") return null;
  const kind = String(args.kind || "");
  if (kind === "video") {
    const n = parseSegIndex(args.segment ?? args.index);
    if (!isSegIndex(n)) return null;
    const tier = String(args.tier || "final");
    return {
      step: "video", scope: `seg-${n}`,
      artifacts: [{ kind: "video", path: `segments/${n}/video.${tier === "draft" ? "draft" : "final"}.mp4`, tier }],
      explain: `第 ${n} 段${tier === "draft" ? "草稿档" : "正片档"}已出片，请确认`,
    };
  }
  if (kind === "image") {
    const name = String(args.name || "").trim();
    // 出图有**两条来源**，都要认（2026-10-12 修真实 bug）：
    //   ① 直出：`args.type` = scene|storyboard|frame（`name` 就是目标名）；
    //   ② **编辑 / 图生图**：`args.type` = "edit"，`name` 形如 `scene:<场景名>` / `frame:<段号>` / `storyboard:<段号>[:<第几张>]`。
    //      实测 job-fc77c9 的**分镜图正是走这条出的**（日志 `imageType:"edit"`）；旧代码只认 ① 的 type →
    //      分镜图（以及"有用户图、走编辑"的场景图）**出了图却从不建卡** → 没有卡口，总控一路跑到草稿出片
    //      （用户报障"第一段合成的分镜没给我确认 / 没确认就出草稿"）。同类根因见 ARCHITECTURE §28「程序必须认得自己写的产物」。
    const effType = args.type === "edit"
      ? (name.match(/^(scene|frame|storyboard)\s*[:：]/) || [])[1] || ""
      : String(args.type || "");
    if (effType === "scene" || effType === "storyboard" || effType === "frame") {
      const step = effType === "scene" ? "scene_image" : effType === "frame" ? "frame_image" : "storyboard_image";
      // scene 在编辑路由下 `name` 带前缀（`scene:<名>`）→ 只取场景名；直出路由下 `name` 本就是场景名。
      const sceneName = effType === "scene" && args.type === "edit" ? name.replace(/^scene\s*[:：]\s*/, "").trim() : name;
      // 产物路径（只做拼路径：`frame:<段号>` / `storyboard:<段号>[:<第几张>]` / `scene:<场景名>`）。
      const m = name.match(/^(frame|storyboard)\s*[:：]\s*(\d+)(?:\s*[:：]\s*(\d+))?$/);
      const seg = m ? m[2] : "";
      const shot = m && m[3] ? m[3] : "";
      const path = effType === "scene" ? genImageRel("scene", sceneName)
        : effType === "frame" ? `segments/${seg}/frame.png`
          : (shot ? `segments/${seg}/storyboard-${shot}.png` : `segments/${seg}/storyboard.png`);
      // scope：场景图＝场景名（同名场景去重）；**开场锚/分镜＝整段**（同一段的多张分镜/开场锚归同一张卡，
      //   避免"一堆让我确认"；同卡来新产物由 gates.raiseGate 合并并重新等确认）。
      const scope = effType === "scene" ? (sceneName || step) : `seg-${seg || "?"}`;
      return {
        step, scope,
        artifacts: [{ kind: "image", path, editTarget: name }],
        explain: `${stepLabel(step)}「${effType === "scene" ? (sceneName || "（未命名）") : (name || "（未命名）")}」已出图，请确认`,
      };
    }
    // 角色定妆图（用户 2026-10-11 定）：用户**没给图**的角色由 agent 用 ComfyUI 生成 → **停下等用户确认**。
    // （道具图默认不拦——用户"道具一般用不到"；需要时可在 settings.gates.require 里加 "prop_image"。）
    if (args.type === "character" || args.type === "prop") {
      const step = args.type === "character" ? "character_image" : "prop_image";
      const relPath = genImageRel(args.type, name);
      return {
        step, scope: name || step,
        artifacts: [{ kind: "image", path: relPath, editTarget: name }],
        explain: `${stepLabel(step)}「${name || "（未命名）"}」已出图，请确认`,
      };
    }
    return null;
  }
  return null;
}

// 把上一轮工具结果整理成给总控的**新事实**（含失败原文，不美化、不掩藏）。
// 外部故障**另起一段**作为结构化事实，省得总控自己耗轮去查队列。
// 单条工具结果内联进总控上文的**结构护栏**（字符）。工具结果整块回灌无上限，会把总控本轮输入撑爆
// （job-182312 实证：read_session 一次 14 万字符 → 超上限停下）。
// 超护栏的处理＝**先压缩、再舍弃**（都不静默丢）：保留开头 + 结构化摘要（条数/字段），其余按上限省略并如实说明怎么取更多。
const TOOL_RESULT_INLINE_CAP = 20000;
const TOOL_RESULT_HEAD_KEEP = 2000;
function inlineToolResult(label, result) {
  let body;
  try { body = JSON.stringify(result); } catch { body = String(result); }
  if (body.length <= TOOL_RESULT_INLINE_CAP) return `- ${label} → ${body}`;
  const summary = structuralSummary(body);
  return [
    `- ${label} → ${body.slice(0, TOOL_RESULT_HEAD_KEEP)}`,
    `  【该工具结果过长：原文 ${body.length} 字符 > 单条内联上限 ${TOOL_RESULT_INLINE_CAP} 字符。`
      + `上面留了开头 ${TOOL_RESULT_HEAD_KEEP} 字符（压缩），其余按上限省略（不静默丢）。`
      + (summary ? `\n  结构摘要：${summary}` : ""),
    `  要看更多请改用范围更小的调用（read_log / read_session 给 tail 只看最近若干条、read_file 读具体文件、segment_status 看各段状态），不要整块重读。】`,
  ].join("\n");
}
function formatResults(pairs) {
  if (!pairs.length) return "【频道：agent 结果】上一轮没有调用任何工具。";
  const lines = pairs.map(({ request, result }) => {
    const label = `${request?.tool || "?"}(${JSON.stringify(request?.args || {}).slice(0, 120)})`;
    return inlineToolResult(label, result);
  });
  const extLines = pairs.filter((p) => p.result?.externalFailure).map((p) => {
    const ef = p.result.externalFailure;
    const node = ef.node || {};
    return `- 【外部故障】${ef.label || ef.kind}：节点「${node.name || "?"}」${node.baseUrl || ""} —— ${ef.message || ""}`;
  });
  const head = extLines.length ? ["【外部故障（结构化事实；同一故障重复时程序会如实停下升级）】", ...extLines] : [];
  return [...head, "【频道：agent 结果（这是子 agent / 工具的返回，**不是用户说的话**，不需要向用户汇报）】", ...lines].join("\n");
}

// —— 连续无进展熔断：升级报告（**如实**：完成段数/总段数、卡在哪、已试过什么、可选出路）——
// 只报事实，不编"预计剩余时间"，**不判 failed、不弹人工确认门、程序不代跑**。
async function stallReport(jobId, settings, { stallTurns, turn, recent }) {
  const status = await segmentStatus(jobId, settings).catch(() => null);
  const segs = Array.isArray(status?.segments) ? status.segments : [];
  const total = segs.length;
  const done = segs.filter((s) => s?.has?.video).length;
  const pending = segs.filter((s) => !s?.has?.video).map((s) => s.index);
  const tried = recent.map((t) => `  · 第 ${t.turn} 轮：${t.calls.length ? t.calls.join("；") : "（没有动作）"}${t.failed ? ` —— 其中 ${t.failed} 个调用失败` : ""}`);
  const firstStall = Math.max(1, turn - stallTurns + 1);
  return {
    counts: { done, total },
    text: `连续 ${stallTurns} 轮**没有做成事**（既没有新产物落地，也没有任何成功的做事调用；或同一套动作原样重复），如实停下并升级：\n`
      + `- 进度：已完成 ${done}/${total} 段（正片档成片）\n`
      + `- 卡在哪：第 ${firstStall}~${turn} 轮连续"没做成事"`
      + (total ? `；未出片的段：${pending.join("、") || "（无）"}` : "；当前还没分出段落（没有 segments.json）") + "\n"
      + `- 已试过（最近 ${recent.length} 轮）：\n${tried.join("\n") || "  · （无记录）"}\n`
      + `- 可选出路：① 看上面各轮失败的原文（或 read_log / read_session）先定位；`
      + `② 换/加算力节点后重跑该段（设置→算力节点）；`
      + `③ 调大 generation.*.timeoutMinutes / queueTimeoutMinutes；`
      + `④ 缩小段数、或降正片档（关潜空间放大/二次采样）后重试。`,
  };
}

// 跑一个任务的整条总控循环。返回 { ok, done, escalated?, stalled?, turns, say, error }。
// brief：用户给总控的指令（作为一条事实交给它；内容判断仍由总控自己做）。
// 停止口径（v0.8.3）：**只靠"连续无进展熔断" + 可选轮数上限**，不再有固定轮数硬上限。
export async function runConductor(jobId, { story = "", brief = "", settings = null, maxTurns = null, signal = null } = {}) {
  // 3080 推理端利用率需要"任务开始"这个起算点：显式新建/复跑时已重置；服务重启后由这里按任务目录创建时间补上。
  await ensureTaskAnchor(jobId).catch(() => {});
  const stallLimit = resolveConductorStallTurns(settings?.agent);
  // 轮数**基线**：调用方显式给（CLI --maxTurns）优先；否则读设置（0＝不限制）。
  // 实际上限（含按段数放大的下限）每轮由 resolveConductorTurnLimit 重算——那是唯一一处。
  const baseOverride = Number.isInteger(maxTurns) && maxTurns >= 1 ? maxTurns : null;
  EXTERNAL_FAILURES.delete(jobId); // 每次起跑清空该任务的重复计数，避免旧计数串场
  // system：conductor.txt + **技能索引 + 硬条款**（渐进式加载：总控自己按需 read_skill 读技能/规范正文）。
  const system = [await loadPrompt(CONDUCTOR_PROMPT), agentSkillNotes(CONDUCTOR_ID)].filter(Boolean).join("\n\n");
  const snapshot = await listState(jobId);
  const stateFact = stateSnapshotFact(snapshot);
  // 段阶段/段级账本：**每轮刷新**（见下方 segLedgerFact；用户 2026-10-22 定：「每轮都注入，不然总控会忘记
  //   什么做了什么没做」）。这里只在启动时算一次的那个已删除——启动快照到第 20 轮就过期了。
  // 用户剧本（基准文本）：当轮输入超上限时，总控可把它降级成「摘要+路径」（story.txt 可用 read_file/read_state 取回全文，见 agentBudget.js）。
  const storyText = String(story || "").trim();
  let pending = [{ text: `【用户剧本】\n${storyText || "（无剧本）"}`, path: storyText ? "story.txt" : "" }];
  let lastSay = "";
  let lastResults = [];
  const planFact = renderPlanFactText(settings);
  const txFact = transitionsFactText(settings);
  const qcFact = qcAgentsFactText();
  // 角色资产表缺口（程序按名字/别名比对 roles.json ↔ 角色资产表；只报事实）——
  //   roles.json 产出后才非空；它点明"哪些角色资产表没有 / 缺哪些字段"，要求总控**停下问用户**（不许自补）。
  const castGap = await castGapFact(jobId).catch(() => "");
  // 总体风格指导（用户手写、任务级权威）：让总控知道建筑风格/角色设计等的总取向，转发给子 agent 时别丢。
  const styleGuide = await styleGuideFact(jobId).catch(() => "");
  // 用户参考图**开局事实**（只读，见 userRefFacts.js）：如实列出"用户给了哪些图（名字/类别/文件）"，
  // 让总控一开局就知道有这些图，并据此把"出场即必须用用户图"交代给相关子 agent（规则见 conductor.txt）。
  const userRefs = await listUserRefFacts(jobId).catch(() => ({ refs: [], missing: [] }));
  const userRefsFact = userRefFactsText(userRefs.refs)
    + (userRefs.missing?.length ? `\n（清单与实际文件对不上的项：${userRefs.missing.map((m) => `${m.name || m.assetId || "?"}（${m.reason}）`).join("；")}）` : "");
  // 用户人物图**没人认领**的（结构判定，见 userRefFacts.unclaimedUserCharFact）：用户 2026-10-23——
  //   「有些角色没有具体命名…老是认不出来让我提供」。有这种图就**一次问清**，不许沉默、不许按长相猜。
  const unclaimedRefFact = await unclaimedUserCharFact(jobId).catch(() => "");
  // 场景图确认状态（唯一真源，见 sceneApprovalFact）：避免总控把"用户已经点过通过"误判成"还在等"。
  const sceneFact = await sceneApprovalFact(jobId).catch(() => "");
  // 正文起始时间（**任务级事实，唯一口径在 jobSettings.js**）：用户指定就照用；未指定就如实标「未指定」，
  // 绝不默认成昼夜（用户点名）。作为**开局事实**交给总控，并由它转达给 scenes/enrich/qc:segment（这些 agent 也会直接收到）。
  const jobSet = await loadJobSettings(jobId).catch(() => ({ settings: { storyStartTime: "" } }));
  const startTimeFact = storyStartTimeFactText(jobSet.settings);
  // 音频参考（人声固定）事实：出片时由程序自动挂/不挂，如实告诉总控（用户 2026-10-07 要求给入口）。
  const audioFact = audioRefsFactText(jobSet.settings);
  // 场景白模复用（用户 2026-11-11 定）：创建任务时可选；开着就复用、关了只重建一次，不许反复横跳。
  const reuseFact = reuseScenesFactText(jobSet.settings);
  const initialLimit = resolveConductorTurnLimit({ agentSettings: settings?.agent, override: baseOverride, segmentCount: await countSegments(jobId).catch(() => 0) });
  await logEvent(jobId, {
    type: "conductor", phase: "start", brief: String(brief || "").slice(0, 500), files: snapshot.files.length,
    maxTurns: initialLimit.unlimited ? 0 : initialLimit.limit, maxTurnsBase: initialLimit.base,
    unlimited: initialLimit.unlimited, stallTurns: stallLimit, renderPlan: resolveRenderPlan(settings), userRefs: userRefs.refs,
    storyStartTime: String(jobSet.settings?.storyStartTime || ""),
  });

  // 结构性进展的**基线指纹**（progress.js：排除 log.ndjson / sessions/ 这类每轮都写的簿记）。
  let prevFp = progressFingerprint(snapshot.files);
  let stallRun = 0;
  // 总控想收工、但原文还没覆盖完 → 拒绝次数（连续 3 次才如实停下交人，防死循环）。
  let doneDenied = 0;
  let stallFact = ""; // 逼近熔断时的**警告事实**（注入下一轮，让它自己换做法；见下方 stallFact 组装）
  const roundSigs = []; // 最近若干轮的"动作签名"（识别"同一套动作原样重复"＝原地打转）
  const segmentBlocks = new Map(); // 段号 → 连续被结构性拦住（没有 prompt / acting 过期）的次数
  let lastLimitKey = "";
  const recent = []; // 最近若干轮"试过什么"，供无进展停下时的升级报告
  const describeCall = (call) => `${call?.tool || "?"}(${JSON.stringify(call?.args || {}).slice(0, 80)})`;

  for (let turn = 1; ; turn += 1) {
    // 轮数上限：每轮按**当前段数**重算（唯一处 resolveConductorTurnLimit）；段数变多时如实把"按段数放大"打进日志。
    const segCount = await countSegments(jobId).catch(() => 0);
    const lim = resolveConductorTurnLimit({ agentSettings: settings?.agent, override: baseOverride, segmentCount: segCount });
    const limitKey = lim.unlimited ? "unlimited" : String(lim.limit);
    if (limitKey !== lastLimitKey) {
      const note = lim.unlimited
        ? "轮数不限制（agent.conductor.maxTurns=0）：只要有结构性进展就继续跑，连续无进展才熔断"
        : (lim.scaled
          ? `本轮上限按段数放大为 ${lim.limit}（基线 ${lim.base}，段数 ${segCount}，公式 max(基线, ${CONDUCTOR_TURN_FLOOR_BASE}+${CONDUCTOR_TURN_FLOOR_PER_SEGMENT}×段数)）`
          : `轮数上限 ${lim.limit}（基线 ${lim.base}，段数 ${segCount}）`);
      await logEvent(jobId, { type: "conductor", phase: "turn-limit", turn, unlimited: lim.unlimited, base: lim.base, floor: lim.floor, limit: lim.limit, scaled: lim.scaled, segmentCount: segCount, note });
      lastLimitKey = limitKey;
    }
    if (!lim.unlimited && turn > lim.limit) {
      await logEvent(jobId, { type: "conductor", phase: "max-turns", turn, maxTurns: lim.limit, base: lim.base, floor: lim.floor, segmentCount: segCount, scaled: lim.scaled });
      return { ok: false, done: false, turns: lim.limit, error: `达到轮数上限 ${lim.limit}（基线 ${lim.base}，段数 ${segCount}）仍未 done`, say: lastSay, lastResults };
    }

    // —— 暂停边界（**唯一处**；用户 2026-10-12 定：「停下来跟我讨论」）——
    // 暂停＝"停在**边界**等你说"：**不中断**任何在跑的调用（正在出的图/片照样跑完，不浪费 GPU），只在轮次边界决定停不停。
    //   · 暂停中且**没有**你的新消息 → 停下等人（状态 awaiting-pause），等「继续」。
    //   · 暂停中但**有**你的新消息 → 放行**一轮"讨论轮"**：总控只回答你、不推进任务（见下方 discussionTurn 处置）。
    //   · 没暂停 → 正常推进（你的消息仍在本轮事实里带上；见 dirFact）。
    const pauseState = await readPause(jobId);
    let discussionTurn = false;
    if (pauseState.paused) {
      const pend = await pendingDirectives(jobId).catch(() => []);
      if (!pend.length) {
        await logEvent(jobId, { type: "conductor", phase: "awaiting-pause", turn, by: pauseState.by, note: "已暂停：停下等人（用户点「继续」后接着跑；总控也可自行暂停）" });
        await logEvent(jobId, { type: "job", phase: "awaiting-pause", ok: false, turns: turn - 1, note: `已暂停（${pauseState.by === "conductor" ? "总控自行" : "用户"}按的暂停）：停在边界等你说；点「继续」接着跑` }).catch(() => {});
        return { ok: true, done: false, awaitingPause: true, paused: true, turns: turn - 1, say: lastSay, lastResults };
      }
      discussionTurn = true;
    }

    // 算力节点事实：每轮刷新（节流 3 秒），让总控自己决定把活儿派给谁。
    const nodesFact = await freshNodesFact(jobId, settings);
    // 出片并发口径（同一份节点实测）：3D 预演路线可同轮并发多段；FLF 必须逐段。
    const parallelFact = videoParallelFactText(nodesFact.entries);
    await logEvent(jobId, {
      type: "compute", phase: "facts", turn, fact: nodesFact.text,
      nodes: nodesFact.entries.map((n) => ({ id: n.id, name: n.name, baseUrl: n.baseUrl, roles: n.roles, enabled: n.enabled, online: n.online, idle: n.idle, queueLength: n.queueLength, error: n.error })),
    });
    // 【待裁决】事实（每轮刷新）：质检升级到总控、之后既没重出、也没裁决的条目。
    // 为什么要有：总控的裁决此前**只写在它自己那段话里**（日志文本）——程序不知道，客户端就只能显示 ⚠️「尚未重出」，
    // 用户分不清"总控已裁决接受"和"根本没人管"（2026-10-07 报障）。现在裁决有了唯一落盘通道（record_decision）。
    const pendingVerdicts = await loadChain(jobId).then((chain) => chain.filter((c) => c.pending)).catch(() => []);
    const verdictFact = pendingVerdictFactText(pendingVerdicts);
    if (pendingVerdicts.length) {
      await logEvent(jobId, {
        type: "conductor", phase: "pending-verdicts", turn, count: pendingVerdicts.length,
        ids: pendingVerdicts.map((v) => v.id), labels: pendingVerdicts.map((v) => v.targetLabel),
        note: "质检升级尚未裁决：已作为事实注入本轮，总控需调 record_decision 落盘裁决",
      });
    }
    // 人工「介入」指令：每轮读未消费的指令 → 作为**新事实**注进本轮输入 → LLM 成功后再标记消费
    //（失败不消费，下一轮重带，不丢）。没在跑时下达的指令先存着，等续跑第一轮带上（见 directives.js）。
    const pendingDirs = await pendingDirectives(jobId).catch(() => []);
    const dirFact = directivesFactText(pendingDirs);
    // 闸门事实（每轮刷新，唯一处）：待确认的（已停下等人）+ 最近"要求改/驳回"的批注（必须据此重做该工序）。
    const gateFact = gatesFactText(await listGates(jobId).then((r) => r.gates).catch(() => []));
    // 段循环事实（每轮刷新，唯一实现见 cycle.js）：现有段/每段到哪/缺哪些场景图/**下一步该调哪个动作**。
    //   用户 2026-10-23 定：最小循环由总控调动（循环大小＝一次推进几段，只是参数），所以每轮把"下一步"如实给它。
    const cycleFact = await cycleFactText(jobId).catch(() => "");
    // 段级账本（每轮刷新，唯一实现见 segmentLedger.js）：每段一行——区间/场景/阶段/草稿与正片在不在/为什么待复核。
    //   用户 2026-10-22 定：**每轮都注入**，不然总控跑到后面就忘了什么做了、什么没做（事故：第 1 段正片没出被当完成）。
    const segLedgerFact = await segmentLedgerFact(jobId, settings).catch(() => "");
    // 未解决问题（总控自己用 log_issue 记的；只回注未解决的前几条——**记录不是待办**，不拦流程）。
    const issueFact = await issuesFactText(jobId).catch(() => "");
    // 位置契约事实（每轮刷新）：当前已有哪些场景的站位/机位注册表（别重复问用户）。
    const posFact = await positionsFactText(jobId).catch(() => "");
    if (pendingDirs.length) {
      await logEvent(jobId, {
        type: "conductor", phase: "directives", turn, count: pendingDirs.length,
        ids: pendingDirs.map((d) => d.id), texts: pendingDirs.map((d) => d.text),
        note: "用户人工介入指令已注入本轮输入，总控据此调整",
      });
    }
    // 导演锁定：用户已拍板的内容（唯一实现见 directorLocks.js）。每轮都带上——总控重排/重跑时
    //   不许再把锁定项改回去；要改必须先经用户明确同意（再落一条新锁定）。
    const lockFact = locksFactText(await listLocks(jobId).catch(() => []));
    // 媒体能力（从模板读出，每轮给一次短的）：总控不许猜分辨率/时长/参考上限。
    const mediaCapFact = mediaCapabilitiesFactText(settings);
    // 三维预演环境（程序实测，每轮给一次）：Blender **不在 PATH 里**是正常的——程序按
    //   settings.previs.blenderPath → BLENDER_PATH → 项目根 Blender/blender-*/blender.exe 自动解析。
    //   不给这条，总控会用 `where blender` 误判"没装"、停下问人（2026-11-11 实障）。
    const blenderEnv = await resolveBlenderPath(settings).catch(() => ({ ok: false, error: "解析 Blender 路径异常" }));
    const previsEnvFact = blenderEnv.ok
      ? `【三维预演环境（程序实测）】建模程序已就绪：${blenderEnv.path}（来源：${blenderEnv.from || "自动探测"}）。`
        + "**不要用 `where blender` / `blender --version` 判断装没装**——它通常不在 PATH 里，但程序会直接调用这个绝对路径；"
        + "白模任务失败/中断时先看日志里的真实原因，不要归因成「没装 Blender」。"
      : `【三维预演环境（程序实测）】没有可用的 Blender：${blenderEnv.error}。`
        + "要建白模需要用户配置 previs.blenderPath，或由用户授权跳过三维预演；**不要反复重试建模任务**。";
    // 台词口型口径（用户 2026-11-11 实障：总控拿「想说什么想一下就行了，不用出声」来问"念出来还是只在心里想"，
    //   而 dialogue.json 里这条早就标了 mode=off（观澜=画外音）。表里已有答案的问题**不许再问用户**）。
    const dialogueModeFact = "【台词口型口径（程序已定，禁止再问用户）】每段 `dialogue.json` 的每条台词都有 `mode`："
      + "`speech`＝画内开口说（要口型）；`inner`＝心声（嘴唇不动，但**声音要出**）；`off`＝画外音/无实体角色（嘴唇不动，**声音要出**）。"
      + "台词怎么演**以这张表为准**——表里已有 mode 的句子，不许再问用户「念出来还是只在心里想」「要不要出声」；"
      + "只有 mode 缺失或前后矛盾时才问。";
    const facts = turn === 1
      ? [...pending, stateFact, segLedgerFact, issueFact, userRefsFact, unclaimedRefFact, sceneFact, startTimeFact, audioFact, reuseFact, nodesFact.text, parallelFact, verdictFact, planFact, txFact, qcFact, mediaCapFact, previsEnvFact, dialogueModeFact, styleGuide, castGap, dirFact, lockFact, gateFact, cycleFact, posFact, stallFact, brief ? `【用户指令】${String(brief).trim()}` : "", "【本轮任务】开始工作。判断该调用哪些子 agent / 媒体调用，按下面的输出契约给出你的动作 JSON。"].filter(Boolean)
      : [formatResults(lastResults), segLedgerFact, issueFact, userRefsFact, unclaimedRefFact, sceneFact, startTimeFact, audioFact, reuseFact, nodesFact.text, parallelFact, verdictFact, planFact, txFact, qcFact, mediaCapFact, previsEnvFact, dialogueModeFact, styleGuide, castGap, dirFact, lockFact, gateFact, cycleFact, posFact, stallFact].filter(Boolean);
    // 暂停态·讨论轮：告诉总控"只回答、不推进任务"（程序侧还会硬丢它的推进调用，见下）。
    if (discussionTurn) facts.push(pauseFactText(pauseState));

    // —— 请求 → 解析动作（**唯一处**）——
    // 实测 job-2e8e6a：模型在 `say` 里写了**未转义的英文双引号** → 整份动作 JSON 非法；
    // 而 `extractJson` 的兜底会返回**内层碎片**（实测返回 `{tool,args}` 或 `[]`）→ 于是"JSON 坏了"
    // 被伪装成"这一轮没有动作"，既不报错也无 parse-fail，空转到熔断停下（违反"失败如实回报"这条铁律）。
    // 所以：解析必须过**形状闸门**（对象 ＋ 至少含 say/calls/done 之一）；不过就如实记 parse-fail，
    // 并**同轮补一条格式纠正再要一次**；二次仍不过才如实失败停下（不再静默空转）。
    let action = null;
    let parseError = "";
    let llmOk = false;
    for (let attempt = 1; attempt <= 2; attempt += 1) {
      const out = await askAgent(jobId, CONDUCTOR_ID, {
        newFacts: attempt === 1 ? facts : [FORMAT_FIX_FACT], system, settings, signal, round: turn,
      });
      if (!out.ok) {
        await logEvent(jobId, { type: "conductor", phase: "llm-fail", turn, attempt, error: out.error });
        return { ok: false, done: false, turns: turn, error: out.error };
      }
      llmOk = true;
      try {
        const parsed = extractJson(out.data.text);
        if (!isActionObject(parsed)) {
          const got = Array.isArray(parsed) ? "数组" : typeof parsed;
          throw new Error(`取到的不是总控动作对象（缺 say/calls/done；拿到的是${got}${parsed && !Array.isArray(parsed) ? `，键＝${Object.keys(parsed).join("、") || "无"}` : ""}）`);
        }
        action = parsed;
        parseError = "";
        break;
      } catch (error) {
        parseError = String(error?.message || error);
        await logEvent(jobId, {
          type: "conductor", phase: "parse-fail", turn, attempt, error: parseError,
          willRetry: attempt < 2, raw: String(out.data.text || "").slice(0, 500),
        });
      }
    }
    if (llmOk && pendingDirs.length) await consumeDirectives(jobId, pendingDirs.map((d) => d.id)).catch(() => {});
    if (!action) {
      return { ok: false, done: false, turns: turn, error: `总控第 ${turn} 轮动作不是合法 JSON（已重试一次）：${parseError}` };
    }

    const calls = Array.isArray(action?.calls) ? action.calls : [];
    lastSay = String(action?.say || "");
    // 对话落盘（人↔总控，唯一一份见 conversation.js）：总控每轮的 say 作为一条"导演"发言。
    if (lastSay.trim()) await appendMessage(jobId, { by: "conductor", text: lastSay, round: turn }).catch(() => {});
    await logEvent(jobId, {
      type: "conductor", phase: "action", turn, say: lastSay, done: Boolean(action?.done),
      calls: calls.map((call) => ({ tool: call?.tool, args: call?.args })),
    });

    // 暂停态·**讨论轮**：只保留它说的话，**丢弃推进调用**（程序侧硬保证"暂停不推进"），直接回到边界。
    if (discussionTurn) {
      if (calls.length) {
        await logEvent(jobId, { type: "conductor", phase: "discussion-drop-calls", turn, count: calls.length, dropped: calls.map((c) => c?.tool), note: "暂停态：本轮丢弃推进调用（只回答用户，不推进任务）" });
      }
      continue;
    }

    // 总控**自行暂停**（动作 JSON 里 `pause:true`）的分支**在 calls 之后**处理（见下面）：
    //   实测事故（2026-10-25 14:33）：它一边说"我放后台重跑建模"、一边 `pause:true`，旧代码在这一步就
    //   直接 return → 那条 `run_previs_model` **被静默丢弃**，任务根本没提交，看着就是"又说又不动"。
    //   顺序必须改成：**先把这一轮的调用跑完，再停**（停的时候才看得见"有没有在等后台任务"）。

    if (calls.length) {
      const startedAt = Date.now();
      const results = await runCalls(calls, { jobId, settings, signal, round: turn });
      lastResults = calls.map((call, index) => ({ request: call, result: results[index] }));
      // 外部故障：结构化事实已随结果带回；**同一故障短时间内重复 ≥2 次** → 如实停下并升级（不靠耗尽轮数才停）。
      const { escalations } = trackExternalFailures(jobId, calls, results);
      // 同一段被**结构性**拦住（没有 prompt / acting 仍是旧句区间）连续 ≥3 轮 → 停下升级。
      // 2026-10-20 事故 job-4125ab 段19：没有 prompt，总控每轮改发 qc:segment，整夜空转 47 轮。
      for (let i = 0; i < results.length; i += 1) {
        const result = results[i];
        const segArg = parseSegIndex(calls[i]?.args?.segment ?? calls[i]?.segment);
        const blocked = parseSegIndex(result?.blockedSegment);
        if (isSegIndex(blocked)) segmentBlocks.set(blocked, (segmentBlocks.get(blocked) || 0) + 1);
        else if (result?.ok === true && isSegIndex(segArg)) segmentBlocks.delete(segArg);
      }
      const stuck = [...segmentBlocks.entries()].filter(([, count]) => count >= 3);
      if (stuck.length) {
        const report = stuck.map(([n, count]) => `第 ${n} 段连续 ${count} 轮被结构性拦住（没有 prompt.h3.txt，或 acting.md 仍是旧句区间）。程序已停止重试：先用 enrich:acting 重做表演，再用 enrich 整段重做，然后 resume。`).join("\n");
        await logEvent(jobId, {
          type: "conductor", phase: "escalated", turn, reason: "同一段连续被结构性拦住",
          stuck: stuck.map(([n, count]) => ({ segment: n, count })), error: report,
        });
        return { ok: false, done: false, escalated: true, turns: turn, error: report, say: lastSay, lastResults };
      }
      await logEvent(jobId, {
        type: "conductor", phase: "calls-done", turn, count: calls.length,
        wallMs: Date.now() - startedAt,
        perCallMs: results.map((result, index) => ({ tool: calls[index]?.tool, ok: result?.ok, elapsedMs: result?.elapsedMs ?? null })),
      });
      if (escalations.length) {
        const report = escalations.map(escalationReport).join("\n\n");
        await logEvent(jobId, {
          type: "conductor", phase: "escalated", turn, reason: "外部故障在短时间内重复",
          escalations: escalations.map((e) => ({ kind: e.kind, count: e.count, node: e.node, message: e.message, tried: e.tried })),
          error: report,
        });
        return { ok: false, done: false, escalated: true, turns: turn, error: report, say: lastSay, lastResults };
      }
      // —— 分步确认闸门（用户 2026-10-10）：本轮产出的"要人确认的工序"→ 建卡并**停下等人** ——
      // 通过 = 继续跑（同一份产物不再拦）；要求改/驳回 = 该工序重出后重新等确认（见 gates.js）。
      const requireSteps = resolveRequireSteps(settings?.gates);
      const raised = [];
      const deferred = [];
      for (let i = 0; i < calls.length; i += 1) {
        // 场景图拆成**一场景一张卡**（其余工序保持一张）。
        const cands = splitGateCandidates(await withActualImagePaths(jobId, gateCandidate(calls[i], results[i])));
        for (const cand of cands) {
          if (!requireSteps.includes(cand.step)) continue;
          // 需自检的工序：**产物出来先不建卡**（记下来，等自检判 pass 才建）——见 SELFCHECK_STEPS 头注。
          if (needsSelfcheck(cand.step)) deferred.push({ step: cand.step, scope: cand.scope });
          else { const { halt } = await raiseGate(jobId, cand); if (halt) raised.push(cand); }
        }
        // 自检**判通过** → 现在才建卡停下给人看（用户 2026-10-12：「至少是模型看着能过的再给我看」）。
        const reviewed = await withActualImagePaths(jobId, reviewedGateCandidate(calls[i], results[i]));
        if (reviewed && requireSteps.includes(reviewed.step)) {
          const { halt } = await raiseGate(jobId, reviewed);
          if (halt) raised.push(reviewed);
        }
      }
      if (deferred.length) {
        await logEvent(jobId, {
          type: "conductor", phase: "gate-deferred", turn, deferred,
          note: "产物已出但**未建卡**：先自检（call_agent qc:image / qc:video），自检判 pass 才会成卡停下给人看（用户 2026-10-12 定）",
        });
      }
      if (raised.length) {
        await logEvent(jobId, {
          type: "conductor", phase: "awaiting-confirm", turn,
          gates: raised.map((g) => ({ step: g.step, scope: g.scope, explain: g.explain })),
          note: "工序产出后建「待确认卡」，总控停下等用户确认（通过/让模型改/驳回）",
        });
        return { ok: true, done: false, awaitingConfirm: true, turns: turn, gates: raised, say: lastSay, lastResults };
      }
      // 段循环的卡是 `run_cycle_step` **自己建的**，不在上面的 gateCandidate 扫描里：
      //   结果带 awaitingConfirm → 一样"停下等人"（否则总控会在卡还挂着的时候继续抢跑下一段）。
      const cycleHalt = results.find((r) => r?.awaitingConfirm === true);
      if (cycleHalt) {
        await logEvent(jobId, {
          type: "conductor", phase: "awaiting-confirm", turn, cycle: true,
          gates: (cycleHalt.gates || []).map((g) => ({ step: g.step, scope: g.scope })),
          error: String(cycleHalt.error || ""),
          note: cycleHalt.gates?.length ? "段循环建了确认卡，停下等用户点" : "段循环被待确认卡挡住，停下等用户点",
        });
        return { ok: true, done: false, awaitingConfirm: true, turns: turn, gates: cycleHalt.gates || [], say: lastSay, lastResults };
      }
      // ask_user：总控**主动停下问用户**（缺角色信息等，不许自补）——用户回答后由对话/指令续跑。
      const ask = results.find((r) => r?.awaitingAnswer === true);
      if (ask) {
        await logEvent(jobId, {
          type: "conductor", phase: "awaiting-answer", turn,
          question: String(ask.question || ""),
          note: "总控停下问用户（等用户回答后再续跑）",
        });
        // **推一条到手机**（2026-11-08）：这就是"总控问你问题、但你不在屏幕前"的场景。
        notify(jobId, {
          kind: "awaiting-answer",
          title: "【总控在等你回答】",
          body: String(ask.question || "").slice(0, 800),
          dedupeKey: `ask:${turn}:${String(ask.question || "").slice(0, 60)}`,
        }).catch(() => {});
        return { ok: true, done: false, awaitingAnswer: true, turns: turn, question: String(ask.question || ""), say: lastSay, lastResults };
      }
    } else {
      lastResults = [];
    }

    // 总控**自行暂停**（`pause:true`）：**先把这一轮的调用跑完**，再停在这里等（见上面头注）。
    //   此时才看得见刚提交的后台任务：有 running 的 → `waitingOn:"tasks"`（任务一结束程序自动叫醒它）；
    //   没有 → 就是普通"停下等人"。
    if (action?.pause === true) {
      const runningTasks = await listTasks(jobId, { status: "running" }).catch(() => []);
      // **暂停请求可能已经过时**（用户 2026-11-06 报障：昨天 00:00:31 白模任务结束、00:00:36 总控才自行暂停"等它"，
      //   此时 listTasks(running) 为空 → waitingOn="" → 被当成"停下讨论"，看护永远不叫醒，任务整夜停着）。
      //   口径：没有正在跑的任务、但**刚有任务在 3 分钟内结束** → 不暂停，直接接着跑（要等的东西已经回来了）。
      let staleDone = [];
      if (!runningTasks.length) {
        const all = await listTasks(jobId).catch(() => []);
        staleDone = all.filter((t) => String(t?.status) !== "running" && t?.finishedAt
          && Date.now() - Date.parse(t.finishedAt) < 3 * 60 * 1000);
      }
      if (!runningTasks.length && staleDone.length) {
        await logEvent(jobId, {
          type: "conductor", phase: "pause-stale", turn,
          tasks: staleDone.map((t) => ({ id: t.id, kind: t.kind, status: t.status, finishedAt: t.finishedAt })),
          note: "总控请求暂停等后台任务，但任务在暂停前已经结束 → 不暂停、接着跑（否则会被当成「停下讨论」，看护不会叫醒）",
        }).catch(() => {});
      } else {
        // **等的是什么必须写准**（用户 2026-11-10 实障）：后台准备队列（分段/表演/细化/预演）
        //   不是 background 任务，listTasks 看不到它。旧口径在"准备队列满载、总控没事干"时写成 waitingOn=""，
        //   被当成"停下讨论"，准备跑完又没人叫醒 → 整条线停着、LLM 全闲。
        //   口径：还在准备（队列有活 / 材料登记仍有缺）→ waitingOn="prep"（跑空时程序自动叫醒）。
        const pq = prepQueueStatus(jobId);
        const prepActive = (pq.running.length + pq.waiting.length) > 0;
        let missingMaterials = false;
        if (!prepActive) {
          const mod = await import("./scheduler.js").catch(() => ({}));
          let rows = [];
          if (typeof mod.materialsStatus === "function") {
            rows = await mod.materialsStatus(jobId).catch(() => []);
          }
          missingMaterials = (Array.isArray(rows) ? rows : []).some((r) => (r?.missing || []).length > 0);
        }
        // **停下来的原因必须写准**（用户 2026-11-20）：`discuss`＝等人；`tasks`＝等后台任务；`prep`＝等准备队列。
        //   以前"没事可等"写成空串，看护把它当成"停下讨论"永远不叫醒；更糟的是总控暂停时准备队列刚好是空的、
        //   之后队列又有活了 → 状态还写着空串 → 看护只会一直跳过（实测 job-c96975 整夜停着、推理端闲置）。
        const waitingOn = runningTasks.length ? "tasks" : ((prepActive || missingMaterials) ? "prep" : "discuss");
        // **等准备队列不再自暂停**（用户 2026-11-20）：准备由调度器连续推进，总控停着也照样准备；
        //   一段准备完/出新段/草稿可派时，requestWake 会把总控叫回来。少一层「暂停→看护叫醒」的耦合。
        if (waitingOn === "prep") {
          await logEvent(jobId, {
            type: "conductor", phase: "yield-to-scheduler", turn,
            prep: { running: pq.running.map((x) => x.segment), waiting: pq.waiting.map((x) => x.segment), missingMaterials },
            note: "等准备队列：总控让位给调度器继续准备（不落暂停）；准备完/新段/可出片时自动叫醒",
          }).catch(() => {});
          return { ok: true, done: false, waiting: true, waitingOn, turns: turn, say: lastSay, lastResults };
        }
        await setPause(jobId, { by: "conductor", note: lastSay, waitingOn });
        await logEvent(jobId, {
          type: "conductor", phase: "awaiting-pause", turn, by: "conductor",
          waitingOn, waitingTasks: runningTasks.map((t) => ({ id: t.id, kind: t.kind, label: t.label })),
          prep: { running: pq.running.map((x) => x.segment), waiting: pq.waiting.map((x) => x.segment), missingMaterials },
          calls: calls.map((c) => c?.tool),
          note: waitingOn === "tasks"
            ? "总控自行暂停：在等后台任务完成（任务一结束程序会自动叫醒它，不用人手点）"
            : waitingOn === "prep"
              ? "总控自行暂停：在等后台准备队列/材料备完（备完程序会自动叫醒它，不用人手点）"
              : "总控自行暂停：停下与你讨论（用户点「继续」后接着跑）",
        });
        await logEvent(jobId, {
          type: "job", phase: "awaiting-pause", ok: false, turns: turn, waitingOn,
          note: waitingOn === "tasks"
            ? `已暂停（等后台任务）：${String(lastSay || "").slice(0, 120)}`
            : waitingOn === "prep"
              ? `已暂停（等后台准备）：${String(lastSay || "").slice(0, 120)}`
              : `已暂停（总控自行暂停）：${String(lastSay || "").slice(0, 120)}`,
        }).catch(() => {});
        return { ok: true, done: false, awaitingPause: true, paused: true, waitingTask: Boolean(waitingOn), turns: turn, say: lastSay, lastResults };
      }
    }

    // —— 本轮"有没有**做成事**"判定（判据 2026-10-10 已按用户纠正改成**看有效动作**，不再只看产物）——
    //   ① 产物指纹有变化（progress.js）＝最硬的进展；
    //   ② **成功的"做事"调用**（EFFECTIVE_TOOLS 命中且 ok:true）＝也算在推进，**哪怕没写新文件**
    //      （典型：qc 判定"无需修改"、媒体调用成功、写位置契约、跑一条命令）；
    //   ③ 只有**（产物没变 且 没有任何成功的做事调用）**才累计"没做成事"。**同一套动作重复**只作为
    //      报告里的解释（提醒它别原地打转），**不单独当卡死判据**——否则"重复跑同一个成功动作"也会被误判。
    const afterSnap = await listState(jobId);
    const nextFp = progressFingerprint(afterSnap.files);
    const diff = diffProgress(prevFp, nextFp);
    prevFp = nextFp;
    // 注意：lastResults 的每一项是 `{ request, result }`（见 runCalls 处）——取工具名要用 **request**。
    const effectiveOk = lastResults.filter((p) => p?.result?.ok === true && EFFECTIVE_TOOLS.has(String(p?.request?.tool || "")));
    const callsSig = JSON.stringify(calls.map((c) => [String(c?.tool || ""), c?.args || {}]));
    const repeated = callsSig !== "[]" && roundSigs.includes(callsSig);
    roundSigs.push(callsSig);
    if (roundSigs.length > 8) roundSigs.shift();
    const noWork = !diff.progressed && effectiveOk.length === 0; // 产物没变 且 没做成任何事
    stallRun = noWork ? stallRun + 1 : 0;
    const failedCount = lastResults.filter((p) => p?.result?.ok === false).length;
    recent.push({ turn, calls: calls.map(describeCall), failed: failedCount });
    if (recent.length > 8) recent.shift();
    await logEvent(jobId, {
      type: "conductor", phase: "progress", turn, progressed: diff.progressed,
      effectiveOk: effectiveOk.length, noWork, repeated,
      added: diff.added, changed: diff.changed, removed: diff.removed, evidence: describeProgress(diff),
      stallRun, stallTurns: stallLimit,
      note: `本轮：产物${diff.progressed ? "有变化" : "无变化"}、成功做事调用 ${effectiveOk.length} 个`
        + (repeated ? "、**同一套动作与上轮相同**" : "")
        + ` → 累计"没做成事" ${stallRun}/${stallLimit || "（熔断已关闭）"}`,
    });
    // 逼近熔断时**先提醒它自己换做法**（不等到熔断才说）：连续 3 轮没做成事就注入这条事实。
    stallFact = (stallLimit >= 2 && stallRun >= 3)
      ? `【⚠ 已连续 ${stallRun}/${stallLimit} 轮没有做成事（产物没变、也没有任何成功的做事调用）】`
        + (repeated ? "本轮动作还跟上一轮**一模一样**——别再重复同一个调用，先读它的返回/失败原文。"
          : "看每轮失败原文：是调用全失败了，还是什么都没干？")
        + `换做法：① read_log / read_session 看失败原文；② 改派算力节点或调大超时；③ 换成别的环节（先推进别的段/别的工序）；`
        + `④ 该问用户就问。再连续 ${Math.max(0, stallLimit - stallRun)} 轮没做成事会**如实停下升级**（这是保险，不是惩罚）。`
      : "";

    if (action?.done) {
      // 【不能提前收工】（用户 2026-10-26 实障）：三段出完就 done，可 story.txt 还有 100+ 句没做。
      //   完成度是**结构事实**（原文编号句子 vs 已切段覆盖），不是模型感觉；没覆盖到最后一句就不许结束。
      const cov = await storyCoverage(jobId).catch(() => null);
      if (cov?.ok && cov.remaining > 0) {
        doneDenied += 1;
        await logEvent(jobId, {
          type: "conductor", phase: "done-denied-coverage", turn, doneDenied,
          totalUnits: cov.totalUnits, coveredEnd: cov.coveredEnd, remaining: cov.remaining, nextUnit: cov.nextUnit,
          nextScene: cov.nextRange?.header || "", say: lastSay,
          note: `总控想结束，但原文还有 ${cov.remaining} 句没做（覆盖到第 ${cov.coveredEnd}/${cov.totalUnits} 句）——已拒绝 done，要求继续 prepare 下一段`,
        });
        if (doneDenied >= 3) {
          const error = `总控连续 ${doneDenied} 轮想结束，但原文还有 ${cov.remaining} 句（第 ${cov.nextUnit}–${cov.totalUnits} 句）没做——如实停下交人：`
            + `先查它为什么不继续切段（看 run_cycle_step 的失败原文），再决定下一步。`;
          await logEvent(jobId, { type: "conductor", phase: "escalated", turn, reason: "提前收工被连续拒绝", error });
          return { ok: false, done: false, escalated: true, turns: turn, error, say: lastSay, lastResults };
        }
        continue;
      }
      await logEvent(jobId, { type: "conductor", phase: "done", turn, say: lastSay });
      return { ok: true, done: true, turns: turn, say: lastSay, lastResults };
    }
    // 连续 stallTurns 轮**没做成事** → 如实停下 + 升级（不判 failed、不弹人工确认门、程序不代跑）。
    // stallTurns=0＝**熔断关闭**（用户显式选择：只靠闸门/轮数上限，不因"没进展"停下）。
    if (stallLimit >= 2 && stallRun >= stallLimit) {
      const report = await stallReport(jobId, settings, { stallTurns: stallLimit, turn, recent });
      await logEvent(jobId, {
        type: "conductor", phase: "escalated", turn, reason: "连续没有做成事", stalled: true,
        stallRun, stallTurns: stallLimit, segments: report.counts, error: report.text,
      });
      return { ok: false, done: false, escalated: true, stalled: true, turns: turn, error: report.text, say: lastSay, lastResults };
    }
    if (!calls.length) {
      // 既没调用也不 done：如实记录，让总控下一轮自己决定（程序不代它拿主意）
      await logEvent(jobId, { type: "conductor", phase: "idle", turn });
    }
  }
}
