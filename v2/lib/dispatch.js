// 统一派活入口（用户 2026-11-17）：把 lib/scheduler.js 的 computePlan 接成**唯一**的"该派什么活"来源。
//
// 为什么必须只有一处：以前"补演出手册 / 补镜头表 / 排准备"散在 materialsPump 的 nudge 里——
//   自己算缺什么、自己冷却、自己 slice(0,3)，调参靠改常量，没人说得清"这一刻为什么没派活"。
//   现在：facts（盘上事实）→ computePlan（纯函数）→ 只执行"进准备队列"一类动作。
//
// 边界（用户硬要求，别越界）：
//   · buildDispatchFacts **只读盘**：不发 HTTP、不起子进程、不写业务产物；
//   · runDispatch 只执行一类动作：
//       prepare / prompt / acting / shotlist → enqueuePrepare(jobId, [段号...], { focus, scene })
//     **segment（切段）一律不执行**（用户 2026-11-17：程序自动切段绝对不行——切到哪、切多长都由 agent 决定）；
//     draft / final **只列在计划里**，由现有 cycle.pumpDrafts 提交（避免两处提交同一段）；
//   · 计划快照落 data/<jobId>/plan.json（给人看/给测试断言），日志按签名去重，不刷屏。
import fs from "node:fs/promises";
import { readState, readTextState, writeState } from "./state.js";
import { stateFile, segmentRel, SEG, safeName, parseSegIndex, isSegIndex } from "./paths.js";
import { splitSentences } from "./sentences.js";
import { sceneUnitRanges, lastContentUnit } from "./unitStructure.js";
import { listGates } from "./gates.js";
import { blockedStages, BLOCKED_WINDOW_MS } from "./taskLedger.js";
import { enqueuePrepare, prepQueueStatus } from "./prepQueue.js";
import { llmActiveCountFor, nodeSettings } from "./llm.js";
import { localGpuState, isLocalUrl } from "./localGpu.js";
import { loadSettings, resolveLlmNodes } from "./settings.js";
import { computePlan } from "./scheduler.js";
import { logEvent, nowIso } from "./log.js";

const exists = async (jobId, rel) => {
  try { await fs.access(stateFile(jobId, rel)); return true; } catch { return false; }
};

async function readSegments(jobId) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  return res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
}

// 组装 computePlan 需要的事实（**只读盘**，字段口径与 cycle/materialsPump 已有的判断一致）。
export async function buildDispatchFacts(jobId, { settings = null } = {}) {
  const cfg = settings ?? await loadSettings().catch(() => null);
  const segs = await readSegments(jobId);
  const gates = (await listGates(jobId).catch(() => ({ gates: [] }))).gates || [];
  const approvedVideoScope = new Set(
    gates
      .filter((g) => String(g?.step) === "video" && String(g?.status) === "approved")
      .map((g) => String(g?.scope || "")),
  );
  // 准备包（segment-ready）＝**草稿的前置卡**：出草稿只看这份卡通过没有，
  //   不看 video 卡（video 卡要等草稿渲出来才建，反过来卡就会死锁：
  //   没有草稿 → 没有 video 卡 → gateApproved=false → 永远不派草稿；2026-11-18 实障）。
  const approvedReadyScope = new Set(
    gates
      .filter((g) => String(g?.step) === "segment-ready" && String(g?.status) === "approved")
      .map((g) => String(g?.scope || "")),
  );

  // 台账里"同一段同一环节连续失败 ≥3"的阻塞项：按段分组，原样交给 computePlan 判。
  //   封期窗口与 prepQueue/面板**共用 BLOCKED_WINDOW_MS**（30 分钟），窗口一过自动再试。
  const blockedAll = await blockedStages(jobId, { windowMs: BLOCKED_WINDOW_MS }).catch(() => []);
  const blockedBySegment = new Map();
  for (const item of blockedAll) {
    const n = Number(item?.segment);
    if (!n) continue;
    if (!blockedBySegment.has(n)) blockedBySegment.set(n, []);
    blockedBySegment.get(n).push({
      stage: String(item?.stage ?? ""),
      reason: String(item?.reason ?? ""),
      count: Number(item?.count) || 0,
    });
  }

  const segments = [];
  for (const seg of segs) {
    const n = parseSegIndex(seg?.index);
    if (!isSegIndex(n)) continue;
    const scene = String(seg?.scene || "");
    const key = scene ? safeName(scene, "scene") : "";
    const hasActing = await exists(jobId, segmentRel(n, "acting.md"));
    const hasPrompt = await exists(jobId, segmentRel(n, SEG.prompt));
    const hasShotlist = await exists(jobId, segmentRel(n, "shotlist.json"));
    const hasShots = Boolean(key) && await exists(jobId, `scene3d/${key}/shots-${n}.json`);
    // 白模＝_spec.json 与 <场景>-白模.blend **都在**（与 prepQueue.segmentSceneModeled 同口径）。
    const hasModel = Boolean(key)
      && await exists(jobId, `scene3d/${key}/_spec.json`)
      && await exists(jobId, `scene3d/${key}/${key}-白模.blend`);
    const hasDraft = await exists(jobId, segmentRel(n, SEG.videoDraft));
    const hasFinal = await exists(jobId, segmentRel(n, SEG.video));
    // 成片质检要求改提示词（rerender.json：needed 且未消费、且不比提示词旧）→ 这一段重新进准备链。
    //   以前只处理草稿档、正片档"交总控裁决"，结果正片被判要重出的段红着没人动（用户 2026-11-19 实障）：
    //   正片档也走同一条恢复路径——重写提示词 → 重出草稿 → 通过后重出正片。
    const rr = await readState(jobId, segmentRel(n, "rerender.json")).catch(() => ({ ok: false }));
    const rrStat = await fs.stat(stateFile(jobId, segmentRel(n, "rerender.json"))).catch(() => null);
    const promptStat = hasPrompt ? await fs.stat(stateFile(jobId, segmentRel(n, SEG.prompt))).catch(() => null) : null;
    // 意见比当前提示词旧 → 已作废（提示词后来改过），不再把这段拖进准备链。
    const rrFresh = !(promptStat && rrStat && promptStat.mtimeMs > rrStat.mtimeMs + 1000);
    // **只认结构字段**（用户 2026-11-22）：videoOk=false（成片不合格）或 blocking=true（草稿档结构硬伤）。
    //   历史 rerender.json 里有 videoOk=true 的脏记录（当时把"无"当成有意见），这里一律不认。
    const rrStructural = rr.ok && (rr.data?.videoOk === false || rr.data?.blocking === true);
    const needsPromptFix = rrFresh && rrStructural && rr.data?.needed === true && !rr.data?.consumedAt;
    // 镜头表按**旧时长**排的（总帧数 ÷ 24 与段时长差 > 1.5 秒）→ 出片会被结构核对挡回；
    //   要重排一次镜头设计（调度派 shotlist 活，准备链按当前时长重排）。
    let shotlistStale = false;
    if (hasShotlist) {
      const sl = await readState(jobId, segmentRel(n, "shotlist.json")).catch(() => ({ ok: false }));
      const shots = sl.ok && Array.isArray(sl.data?.shots) ? sl.data.shots : [];
      const frames = shots.reduce((sum, s) => sum + (Number(s?.frames) || 0), 0);
      const est = Number(seg?.estSeconds) || 0;
      shotlistStale = Boolean(est && frames && Math.abs(frames / 24 - est) > 1.5);
    }
    segments.push({
      index: n,
      scene,
      hasActing,
      hasPrompt,
      hasShotlist,
      hasShots,
      hasModel,
      hasDraft,
      hasFinal,
      gateApproved: approvedVideoScope.has(`seg-${n}`),
      readyApproved: approvedReadyScope.has(`seg-${n}`),
      needsPromptFix,
      shotlistStale,
      blocked: blockedBySegment.get(n) || [],
    });
  }

  // 原文覆盖口径与 cycle 的懒分段**同一份**：totalUnits＝**最后一句正文**的编号（末尾的
  //   创作说明附录/分隔线不算，不能用 units.length——否则正文全拍完还永远显示"还剩几句"），
  //   rangesCount＝有场次头时的场次区间数，lastEndUnit＝段表里最大的 endUnit。
  const storyRes = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
  const units = storyRes.ok ? splitSentences(storyRes.text) : [];
  const storyRanges = sceneUnitRanges(units);
  const story = {
    totalUnits: lastContentUnit(units),
    lastEndUnit: segs.reduce((max, seg) => Math.max(max, Number(seg?.endUnit) || 0), 0),
    rangesCount: storyRanges.length,
    // 最后一场的末句：**切段能到的最远处**（cycle 懒分段的目标区间也取自场次区间，
    //   超过最后一场的尾句永远切不出来）。不带上这一项，调度会一直派"切下一段"、
    //   模型每次都说"只到第 N 段"，白烧调用还把段封 30 分钟（2026-11-18 实障）。
    rangesEndUnit: storyRanges.reduce((max, r) => Math.max(max, Number(r.end) || 0), 0),
  };

  // 算力余量**只做进程内粗算**（绝不发 HTTP）：
  //   · LLM 槽位＝设置里的 maxConcurrency − 这条端点当前在飞数；
  //   · comfy/blender：准备队列/渲染泵自己按 GPU 串行，**排队≠开工**。这里不因为"本机 GPU 正在渲"
  //     就把材料登记停掉（否则建模十几分钟期间整条备料会断），拿不到远端余量时保守给 1/1。
  const llmSettings = cfg?.llm && typeof cfg.llm === "object" ? cfg.llm : {};
  // **LLM 余量＝所有端点之和**（主 / 备用 / 额外）：用户 2026-11-18 定"准备链唯一的限制就是 LLM 空闲程度"，
  //   只看主端点会让备用与本机空着也不派活。
  const endpoints = [];
  const gpu = localGpuState();
  if (Array.isArray(llmSettings.nodes) && llmSettings.nodes.length) {
    // 统一口径（2026-12-03）：每个启用的推理节点都是一个端点，各按自己的 maxConcurrency 计入余量。
    for (const node of resolveLlmNodes({ llm: llmSettings })) {
      if (!node.enabled || !String(node.baseUrl || "").trim() || !String(node.model || "").trim()) continue;
      // 本机 GPU 已被占/已预约（视频/Blender）→ 本机 LLM 端点此刻不参与余量（用户 2026-11-20）。
      if (isLocalUrl(node.baseUrl) && (gpu.holder || gpu.reserved)) continue;
      endpoints.push({ cfg: nodeSettings(llmSettings, node), max: Math.max(1, Number(node.maxConcurrency) || 1) });
    }
  } else {
    const mainMax = Number(llmSettings.maxConcurrency) > 0 ? Math.floor(Number(llmSettings.maxConcurrency)) : 4;
    endpoints.push({ cfg: llmSettings, max: mainMax });
    const secCfg = llmSettings.secondary;
    if (secCfg?.enabled === true) {
      endpoints.push({ cfg: secCfg, max: Number(secCfg.maxConcurrency) > 0 ? Math.floor(Number(secCfg.maxConcurrency)) : 1 });
    }
    const extraCfg = llmSettings.extra;
    const extras = Array.isArray(extraCfg) ? extraCfg : (extraCfg ? [extraCfg] : []);
    for (const e of extras) {
      if (!e || e.enabled === false) continue;
      // **本机 GPU 已被占/已预约（视频/Blender）→ 本机 LLM 端点此刻不参与余量**（用户 2026-11-20）。
      //   否则调度按"主 4 + 本机 1"派活，多出来的那一路会撞在瓶颈上；预约过期/释放后自动恢复。
      if (isLocalUrl(e.baseUrl) && (gpu.holder || gpu.reserved)) continue;
      endpoints.push({ cfg: e, max: Number(e.maxConcurrency) > 0 ? Math.floor(Number(e.maxConcurrency)) : 1 });
    }
  }
  const llmFree = endpoints.reduce((sum, e) => sum + Math.max(0, e.max - llmActiveCountFor(e.cfg)), 0);
  const capacities = {
    llmFree,
    // 本机 ComfyUI 正占着 GPU 时，本机出片余量为 0；远端节点情况这里不猜（draft/final 也不在这里提交）。
    comfyFree: gpu.holder === "comfy" ? 0 : 1,
    // Blender 侧保持 1：准备队列拿不到 GPU 会自己排队，调度层不因此停止登记材料。
    blenderFree: 1,
  };

  // 正在准备（prepQueue 内存里的 running）的段：同一段同一环节不再重复派。
  const q = prepQueueStatus(jobId);
  const runningSegments = q.running
    .map((x) => parseSegIndex(x?.segment))
    .filter((n) => isSegIndex(n));
  const running = {
    segments: runningSegments,
    stages: runningSegments.length ? ["prepare"] : [],
  };

  return { segments, story, capacities, running };
}

// 上一次已记录的计划签名（**进程内**）：同一份计划不重复写日志（30 秒一轮不刷屏）。
const LAST_PLAN_SIG = new Map();

export async function runDispatch(jobId, { execute = true, executors = null, maxActions = 12 } = {}) {
  const facts = await buildDispatchFacts(jobId);
  const plan = computePlan(facts);
  // **切段由调度层派给模型**（用户 2026-11-18 纠正）：
  //   "程序自己切内容"绝对不行（2026-11-17 的原话），但"什么时候该切"也不该只等总控——
  //   调度层按原文覆盖度算出该切第几段，然后把这个活派给 **segment agent**（cyclePrepare 的懒分段），
  //   内容与边界仍由模型决定，程序只负责排期与触发。
  plan.summary = { ...(plan.summary || {}), dispatchable: plan.actions.length };

  // 计划快照：写 data/<jobId>/plan.json（给人看，也给测试断言；不参与任何判断）。
  await writeState(jobId, "plan.json", {
    at: nowIso(),
    actions: plan.actions,
    blocked: plan.blocked,
    nextSegment: plan.nextSegment,
    summary: plan.summary,
  });

  // 日志按签名去重：与上一条 plan 相同就不重复记。
  const sig = `${JSON.stringify(plan.actions)}${JSON.stringify(plan.blocked)}`;
  if (LAST_PLAN_SIG.get(jobId) !== sig) {
    LAST_PLAN_SIG.set(jobId, sig);
    const kinds = plan.actions.map((a) => a.kind);
    await logEvent(jobId, {
      type: "dispatch",
      phase: "plan",
      dispatchable: plan.actions.length,
      blocked: plan.blocked.length,
      nextSegment: plan.nextSegment,
      actions: plan.actions.map((a) => ({ kind: a.kind, segment: a.segment })),
      note: plan.actions.length
        ? `可派 ${plan.actions.length} 条（${kinds.join("、")}）；卡住 ${plan.blocked.length} 处`
          + `${plan.nextSegment ? `；下一段＝第 ${plan.nextSegment} 段` : ""}`
        : `没有可派的活${plan.blocked.length ? `（卡住 ${plan.blocked.length} 处）` : ""}`,
    }).catch(() => {});
  }

  if (execute !== true) return plan;

  // 只执行一类动作：进准备队列（不新开路径）。
  //   **准备链包含 segment / acting / shotlist / prepare / prompt 五种 kind**：
  //   segment＝该段还不存在 → 进队列后由 cyclePrepare 的**懒分段**调 segment agent 切这一刀（模型写内容）；
  //   其余四种＝这一段要进准备队列，由 prepQueue 自己决定是只跑内容链还是完整链。
  const limit = Number(maxActions);
  const cap = Number.isFinite(limit) && limit >= 0 ? Math.floor(limit) : 12;
  const actions = plan.actions.slice(0, cap);
  const PREPARE_KINDS = new Set(["segment", "prepare", "prompt", "acting", "shotlist"]);
  const prepareActions = actions.filter((a) => PREPARE_KINDS.has(String(a.kind)));

  const use = {
    prepare: typeof executors?.prepare === "function"
      ? executors.prepare
      : (id, segments, opts) => enqueuePrepare(id, segments, opts),
  };

  const executed = { prepare: null };
  if (prepareActions.length) {
    const segments = prepareActions.map((a) => parseSegIndex(a.segment)).filter((n) => isSegIndex(n));
    const focus = segments.length ? Math.min(...segments) : null;
    // **一批只入队一次，但 scene 只在"整批同一场"时才带上**（用户 2026-11-19 实障）：
    //   以前取 min(段号) 那一段的场景当整批的场景，跨场批次（6 + 18/19/20/22）就把后面场景的段
    //   按「停尸场拆解间」排镜头 → "本场没有第 18 段"连失败 3 次封 30 分钟。
    //   场景现在由 cyclePrepare 以**段表里该段自己的 scene** 为准；整批不同场时这里就不传（传了也会被忽略）。
    const sceneSet = new Set(prepareActions.map((a) => String(a.scene || "").trim()).filter(Boolean));
    const scene = sceneSet.size === 1 ? [...sceneSet][0] : "";
    executed.prepare = await use.prepare(jobId, segments, { focus, scene });
  }

  return { plan, executed };
}
