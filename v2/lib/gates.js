// 闸门（Gate）——「分步确认」的唯一一份实现（用户 2026-10-10 定：全自动太超前，改成人机协作）。
//
// 口径：
//   · 某道**空间相关**工序（场景图 / 站位 / 分镜图；P1 先落"场景图 + 成片"）产出后，程序**建一张待确认卡**，
//     并让总控**停下等人**（不再一口气跑到底，避免"跑到出片才发现全错"）。
//   · 人三种动作：**通过 / 让模型改（带批注）/ 驳回** → 落盘 → 总控据此继续（要求改的就地重做该工序）。
//   · 每道工序一张卡，按 `step + scope` 去重：同一份产物**只问一次**；一旦"通过"就不再因为同一份产物重复拦。
//     被"要求改/驳回"后，该工序**重出**时重新等确认。
//
// 程序只做结构：建卡 / 去重 / 落盘 / 拼给人看的事实；**不判内容好坏、不替人决定要不要通过**。
import fs from "node:fs/promises";
import { readState, writeState } from "./state.js";
import { stateFile } from "./paths.js";
import { DEFAULT_REQUIRE_STEPS, loadSettings } from "./settings.js";
import { logEvent } from "./log.js";
import { notify } from "./notify.js";

export const GATES_FILE = "gates.json";

// 工序 → 中文名（给人看；唯一一份）。
const STEP_LABEL = {
  positions: "站位/机位",
  video: "成片",
  "segment-ready": "本段准备确认",
  scene_image: "场景图",
  previs_scenes: "场景图（批量）",
  character_image: "角色定妆图",
  prop_image: "道具单品图",
  frame_image: "开场锚/起始帧",
  previs: "3D 预演",
  previs_model: "3D 白模",
  // 新人物第一次出现时的确认卡（用户 2026-11-08）：一个角色一张，不是整场只给一张。
  previs_character: "3D 白模·新人物",
  previs_video: "3D 预演视频",
  storyboard_image: "镜头参考图",
};
export function stepLabel(step) { return STEP_LABEL[String(step || "")] || String(step || "工序"); }

// 需要人确认的工序：设置里给了就用它；否则用默认（settings.js:DEFAULT_REQUIRE_STEPS）。
export function resolveRequireSteps(gatesSettings) {
  const list = Array.isArray(gatesSettings?.require) ? gatesSettings.require.map((x) => String(x || "").trim()).filter(Boolean) : null;
  return list && list.length ? list : [...DEFAULT_REQUIRE_STEPS];
}

function normalize(data) {
  const gates = Array.isArray(data?.gates) ? data.gates.filter((g) => g && typeof g === "object") : [];
  return gates.map((g) => ({
    gateId: String(g.gateId || ""),
    step: String(g.step || ""),
    scope: String(g.scope || ""),
    status: ["pending", "approved", "revise", "rejected"].includes(String(g.status)) ? String(g.status) : "pending",
    artifacts: Array.isArray(g.artifacts) ? g.artifacts : [],
    explain: String(g.explain || ""),
    askedAt: String(g.askedAt || ""),
    decidedAt: String(g.decidedAt || ""),
    note: String(g.note || ""),
    by: String(g.by || ""),
    // cycle:true ＝这张卡由"段循环"建的。**必须原样保留**：服务端靠它判断"通过后自动出草稿/正片"。
    //   2026-10-22 事故 job-38d55b：normalize 把未知字段全丢了 → 卡通过后 cycle 读成 undefined →
    //   不推进段循环，反而把总控唤醒重做了一遍（用户看到的"素材齐了却不出草稿"）。
    cycle: g.cycle === true,
  }));
}

// **内部**：只读原始卡表（**不带**任何读接口注解）——所有"读 → 改 → 写"都必须用它，
//   否则注解（bytes/atMs/artifactStale）会被写回文件，变成下一轮对不上的"旧指纹"。
async function readGatesRaw(jobId) {
  const res = await readState(jobId, GATES_FILE);
  return { ok: true, exists: res.ok, gates: res.ok ? normalize(res.data) : [] };
}

export async function listGates(jobId) {
  const raw = await readGatesRaw(jobId);
  const gates = raw.gates.map((g) => ({ ...g, artifacts: (g.artifacts || []).map((a) => ({ ...a })) }));
  // 给产物图补 `bytes`（文件字节数）——客户端拿它当**缓存钥匙**：图被**覆盖重出**（同名同路径、内容变了）时，
  //   URL 里的 `?v=<bytes>` 会变，客户端才会重新拉新图；否则 Flutter 按 URL 缓存、永远显示旧图
  //   （真事故 job-097ea4：「改图改不动 / 重出了还是旧图」）。读不到就**不补**（如实，不假装有）。
  // **顺手判"卡上的产物是不是已经被换过"**（用户 2026-10-25）：卡只在 raise 的那一刻知道产物长什么样；
  //   之后上游重出（脚本/单步/重排都会覆盖同名文件），卡却还挂着旧结论等人拍板。
  //   这里只**标注**（artifactStale / stalePaths），不改状态——要不要重出卡由 cycleState / 人决定。
  for (const g of gates) {
    const stalePaths = [];
    g.artifacts = await Promise.all((g.artifacts || []).map(async (a) => {
      const rel = String(a?.path || "").trim();
      if (!rel) return a;
      const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
      if (!st || !st.isFile()) return a;
      const now = { bytes: st.size, atMs: Math.round(st.mtimeMs) };
      const changed = Boolean((a?.atMs && now.atMs !== Number(a.atMs)) || (a?.bytes && now.bytes !== Number(a.bytes)));
      if (changed) stalePaths.push(rel);
      return { ...a, ...now, changedSinceCard: changed };
    }));
    g.artifactStale = stalePaths.length > 0;
    g.stalePaths = stalePaths;
  }
  return { ...raw, gates };
}

export async function pendingGates(jobId) {
  const { gates } = await listGates(jobId);
  return gates.filter((g) => g.status === "pending");
}

const safe = (s) => String(s || "").trim().replace(/[^\w\u4e00-\u9fa5-]+/g, "_").slice(0, 60) || "x";
function gateKeyOf(g) { return `${g.step}::${g.scope}`; }
export function gateKey(step, scope) { return `${step}::${String(scope || "")}`; }
export function makeGateId(step, scope) { return `gate-${safe(step)}-${safe(scope)}`; }

// 产出一道工序产物后调用（总控每轮扫描本轮成功的媒体调用）：
//   · 还没有卡       → 建一张 pending → halt:true（停下等人）
//   · 同一张卡**来了新产物**（path 之前不在卡上，如该段又出了第 2/3 张分镜）→ 合并进这张卡并**重新等确认**（halt:true）
//     ——「同一份产物只问一次」不适用于**新增**的产物；否则"先确认第 1 张、再补出的第 2/3 张"会绕过确认。
//   · 已有 approved 且无新产物 → halt:false（这份已确认过，继续）
//   · 已有 pending 且无新产物   → halt:true（已在等）
//   · 已有 revise/rejected（无新产物）→ 重置为 pending（改了/驳回了，重出后要重新确认）→ halt:true
// 夜间全自动测试开关（用户 2026-10-23）：「设置了夜间全自动测试的开关，质控没有问题就自动过，不然夜间测试都浪费了」。
//   口径：**判据不变**——产物仍要过自检/质检才会走到 raiseGate；只是"本来要停下等人的那张卡"当场按**通过**落盘，
//   流程接着跑。质检判 escalated 的根本走不到这里（见 conductor.js）。关掉开关＝恢复"停下等人"。
export async function autoApproveEnabled() {
  const settings = await loadSettings().catch(() => null);
  return settings?.gates?.autoApprove === true;
}

export async function raiseGate(jobId, { step, scope = "", artifacts = [], explain = "", cycle = false, refreshExplain = false }) {
  const { gates } = await readGatesRaw(jobId);
  const key = gateKey(step, scope);
  const now = new Date().toISOString();
  const idx = gates.findIndex((g) => gateKeyOf(g) === key);
  const auto = await autoApproveEnabled();
  // 产物指纹（bytes + mtime）**先算**：新建卡与"比较是否有新产物"都要用（用户 2026-10-25）。
  const incoming = Array.isArray(artifacts) ? artifacts : [];
  const incomingWithBytes = [];
  for (const a of incoming) {
    const rel = String(a?.path || "").trim();
    const st = rel ? await fs.stat(stateFile(jobId, rel)).catch(() => null) : null;
    incomingWithBytes.push({ ...a, ...(st?.isFile() ? { bytes: st.size, atMs: Math.round(st.mtimeMs) } : {}) });
  }
  // 落一张卡：开关关着 → pending（停下等人）；开着 → 当场按通过落盘，并写穿场景图确认表。
  const settle = async (list, index, gate) => {
    if (!auto) {
      await writeState(jobId, GATES_FILE, { gates: list });
      // **推一条到手机**（2026-11-08）：建卡/刷新卡＝人要动手了。发不出去只记日志，不影响流程。
      //   附件＝卡上的图/片（最多 3 个，图片优先）——"看图确认"才是这张卡的意义。
      const label = `${stepLabel(gate.step)}${gate.scope ? `·${gate.scope}` : ""}`;
      const arts = (Array.isArray(gate.artifacts) ? gate.artifacts : [])
        .filter((a) => ["image", "video"].includes(String(a?.kind || "")) && String(a?.path || "").trim());
      const ordered = [...arts.filter((a) => a.kind === "image"), ...arts.filter((a) => a.kind === "video")];
      const attachments = ordered.slice(0, 3).map((a) => stateFile(jobId, String(a.path)));
      notify(jobId, {
        kind: "gate",
        title: `【等你确认】${label}`,
        body: String(gate.explain || "").slice(0, 500),
        dedupeKey: `gate:${gate.gateId}:${gate.askedAt}`,
        attachments,
      }).catch(() => {});
      return { ok: true, halt: true, gate };
    }
    const approved = {
      ...gate, status: "approved", decidedAt: new Date().toISOString(), by: "auto",
      note: "自动通过（夜间全自动测试开关打开：自检/质检已通过，不停人等）",
    };
    const next = list.slice(); next[index] = approved;
    await writeState(jobId, GATES_FILE, { gates: next });
    await syncSceneApproval(jobId, approved, "approved", approved.note).catch(() => {});
    await logEvent(jobId, {
      type: "job", phase: "gate-auto-approved", step: approved.step, scope: approved.scope,
      note: `「${stepLabel(approved.step)}${approved.scope ? `·${approved.scope}` : ""}」自动通过（夜间全自动测试开关打开）`,
    }).catch(() => {});
    return { ok: true, halt: false, gate: approved, autoApproved: true };
  };
  if (idx < 0) {
    // cycle:true ＝这张卡由"段循环"建的：客户端据此显示"本段准备确认"。
    //   普通总控流程建的卡不带这个标记，行为完全不变。
    // **产物必须带指纹（bytes + atMs）**：卡靠它判"之后文件有没有被换过"（用户 2026-10-25）。
    const gate = { gateId: makeGateId(step, scope), step: String(step), scope: String(scope || ""), status: "pending", artifacts: incomingWithBytes, explain, askedAt: now, decidedAt: "", note: "", by: "", ...(cycle ? { cycle: true } : {}) };
    return settle([...gates, gate], gates.length, gate);
  }
  const prev = gates[idx];
  // 这张卡是否属于段循环：本次带 cycle 或它本来就是段循环卡，都要**继续带上**（不能因为一次普通 raise 就丢掉）。
  const carriedCycle = cycle === true || prev.cycle === true;
  // 【2026-10-18 修：重做后卡片弹不出来】以前只按 path 判"有没有新产物"——同一场景重做白模/场景图时
  //   产物路径完全相同（覆盖同一文件），added 为空 + 上轮已 approved → 直接 halt:false，**不再弹新卡**。
  //   总控只能反复说"卡弹出来了"，用户却看不到（job-ed4254 实障）。
  // 现在：path 相同但**文件字节数变了**也算新产物 → 重新等确认。
  const prevArtifacts = Array.isArray(prev.artifacts) ? prev.artifacts : [];
  // **"产物被重做覆盖"怎么判**（2026-10-23 修）：以前这里取的是**当前文件的字节数**当"上一次的"，再拿当前比当前 →
  //   永远相等 → 同一路径重渲出来的白模**再也不会把卡重新弹出来**（用户在 UI 上只能看到旧图）。
  //   现在只认卡上**存过的** `bytes`/`atMs`；没存过（老卡）就不判"变了"，避免误弹。
  const prevBytes = new Map();
  const prevAts = new Map();
  for (const a of prevArtifacts) {
    const rel = String(a?.path || "").trim();
    if (!rel) continue;
    prevBytes.set(rel, Number(a?.bytes) || 0);
    prevAts.set(rel, Number(a?.atMs) || 0);
  }
  const added = incomingWithBytes.filter((a) => {
    const rel = String(a?.path || "").trim();
    if (!rel) return false;
    if (!prevBytes.has(rel)) return true;
    const before = prevBytes.get(rel);
    const beforeAt = prevAts.get(rel) || 0;
    const now = Number(a?.bytes) || 0;
    const nowAt = Number(a?.atMs) || 0;
    // 指纹＝(mtime, 字节数)：**字节数相同但内容换过**（同长度重渲）也要算"新产物"（用户 2026-10-25）。
    if (beforeAt && nowAt) return beforeAt !== nowAt || Boolean(now && before && now !== before);
    return Boolean(now && before && now !== before);
  });
  if (added.length) {
    // 新产物（含"同一路径内容被重做覆盖"）→ 合并进同一张卡、重新等确认（并清掉上一轮的批注/决定）。
    // **视频类只保留本次上报的那一条**（用户 2026-10-25 实障："让模型改一版，之前那个还带着，变成两个草稿"）：
    //   草稿档与正片档是**不同路径**（video.draft.mp4 / video.final.mp4），旧的合并逻辑会把两条都留在卡上；
    //   "改一版重出草稿"后，旧正片仍挂在待确认里，用户看到的就是两张视频。成片确认卡只该展示**当前这一版**。
    const incomingHasVideo = incomingWithBytes.some((a) => String(a?.kind) === "video");
    const basePrev = incomingHasVideo ? prevArtifacts.filter((a) => String(a?.kind) !== "video") : prevArtifacts;
    const mergedArtifacts = basePrev.map((a) => {
      const hit = added.find((x) => String(x?.path || "") === String(a?.path || ""));
      return hit ? { ...a, ...hit } : a;
    });
    for (const a of added) {
      if (!mergedArtifacts.some((x) => String(x?.path || "") === String(a?.path || ""))) mergedArtifacts.push(a);
    }
    const gate = { ...prev, status: "pending", askedAt: now, decidedAt: "", note: "", by: "", artifacts: mergedArtifacts, explain: explain || prev.explain, cycle: carriedCycle };
    const next = gates.slice(); next[idx] = gate;
    return settle(next, idx, gate);
  }
  // refreshExplain:true ＝ **只更新卡的说明文字**（产物没变、卡片状态与决定都不动）。
  //   用途（用户 2026-10-23）：白模走"直接复用"时也要把【空间结构】摘要挂到卡上，否则人只能靠肉眼猜房间多大、东西怎么排。
  if (refreshExplain && explain && String(explain) !== String(prev.explain || "")) {
    const gate = { ...prev, explain: String(explain) };
    const next = gates.slice(); next[idx] = gate;
    await writeState(jobId, GATES_FILE, { gates: next });
    return { ok: true, halt: prev.status === "pending" && !auto, gate };
  }
  if (prev.status === "approved") return { ok: true, halt: false, gate: prev };
  if (prev.status === "pending") {
    if (!auto) return { ok: true, halt: true, gate: prev };
    return settle(gates.slice(), idx, prev);
  }
  const gate = { ...prev, status: "pending", askedAt: now, decidedAt: "", note: "", artifacts: incoming.length ? incomingWithBytes : prev.artifacts, explain: explain || prev.explain, cycle: carriedCycle };
  const next = gates.slice(); next[idx] = gate;
  return settle(next, idx, gate);
}

// 人对某张卡做决定：approve（通过）/ revise（让模型改）/ reject（驳回）。批注原文照存，不解读。
export async function decideGate(jobId, gateId, { decision, note = "", by = "user" } = {}) {
  const d = String(decision || "").trim();
  if (!["approve", "revise", "reject"].includes(d)) {
    return { ok: false, error: `非法决定：${d || "(空)"}（可选 approve / revise / reject）` };
  }
  const { gates } = await readGatesRaw(jobId);
  const idx = gates.findIndex((g) => g.gateId === String(gateId));
  if (idx < 0) return { ok: false, error: `没有这个闸门：${gateId}` };
  const status = d === "approve" ? "approved" : d === "revise" ? "revise" : "rejected";
  const gate = { ...gates[idx], status, note: String(note || ""), by: String(by || "user"), decidedAt: new Date().toISOString() };
  const next = gates.slice(); next[idx] = gate;
  await writeState(jobId, GATES_FILE, { gates: next });
  // 场景图确认**当场写穿**到 scenes-approval.json（唯一数据源）：
  //   不写穿的话，确认卡显示"已通过"、建模步骤读的审批表却还是 pending → 总控会一直说"没收到确认"（2026-10-21 实障）。
  const syncedScenes = await syncSceneApproval(jobId, gate, status, note);
  return { ok: true, gate, ...(syncedScenes.length ? { syncedScenes } : {}) };
}

// 场景图确认卡 → scenes-approval.json 写穿（approve=approved；revise/reject=退回 pending 并记批注）。
// 只认 previs_scenes / scene_image 两种步骤；scope="全部场景"（或空）＝整张表。返回被改动的场景名。
async function syncSceneApproval(jobId, gate, status, note) {
  const step = String(gate?.step || "");
  if (step !== "previs_scenes" && step !== "scene_image") return [];
  const res = await readState(jobId, "scenes-approval.json");
  if (!res.ok || !res.data || typeof res.data !== "object") return [];
  const doc = res.data;
  const list = Array.isArray(doc.scenes) ? doc.scenes : [];
  const scope = String(gate?.scope || "").trim();
  const targets = (!scope || scope === "全部场景") ? list : list.filter((row) => String(row?.name ?? "").trim() === scope);
  if (!targets.length) return [];
  const now = new Date().toISOString();
  for (const row of targets) {
    if (status === "approved") {
      row.status = "approved";
      row.approvedAt = now;
      row.approvedBy = `工作台确认卡（${String(gate?.by || "user")}）`;
      delete row.gateNote;
    } else {
      row.status = "pending";
      row.approvedAt = "";
      row.approvedBy = "";
      row.gateNote = String(note || "");
    }
  }
  doc.at = now;
  await writeState(jobId, "scenes-approval.json", doc);
  return targets.map((row) => String(row?.name || "")).filter(Boolean);
}

// 给总控的事实文本（每轮注入）：待确认的（已停下等人）+ 最近"要求改/驳回"的（带批注）。
// **两个动作有实质区别**（用户 2026-10-10 追问"让模型改和驳回有什么区别"）：
//   · 要求改（revise）＝**做法认可、细节不对** → 该工序**就地重做**，按批注调整，重出后重新等确认；
//   · 驳回（reject）＝**做法不认可** → **不许自己照原样重做**，先按批注（或用户随后给的新方向）**提出新方案**等人点头。
export function gatesFactText(gates) {
  const list = Array.isArray(gates) ? gates : [];
  const approved = list.filter((g) => g.status === "approved");
  const pending = list.filter((g) => g.status === "pending");
  const revise = list.filter((g) => g.status === "revise");
  const rejected = list.filter((g) => g.status === "rejected");
  const lines = [];
  // **已通过也要给**（2026-10-22 实障：用户在画布点了通过，总控却还说"第 1 段还在等你确认"——
  //   因为旧事实只列 pending/revise/rejected，模型拿不到"已通过"的新事实，只能凭对话记忆瞎猜）。
  if (approved.length) {
    lines.push("【**已通过**（以本节为准：这些**不用再等、不要再问**；凭对话记忆说「还在等」是错的）】\n"
      + approved.slice(-20).map((g) => `- ${stepLabel(g.step)}「${g.scope || "整任务"}」${g.by === "auto" ? "（夜间全自动测试：自动通过）" : ""}`).join("\n"));
  }
  if (pending.length) {
    lines.push("【待用户确认（程序已停下等人；**不要绕过**）】\n"
      + pending.map((g) => `- ${stepLabel(g.step)}「${g.scope || "整任务"}」：${g.explain || ""}`
        + (g.artifactStale === true
          ? `\n  · **这张卡上的产物在卡片建立之后又被重出过**（${(g.stalePaths || []).join("、") || "同名文件"}）——卡上的结论对应的是旧版，别当成你上次看到的那个版本；要不要按当前素材重出卡，先说清楚再动`
          : "")).join("\n"));
  }
  if (revise.length) {
    lines.push("【用户**要求改**（做法认可、细节不对 → **就地重做该工序**，按批注调整）】\n"
      + revise.map((g) => `- ${stepLabel(g.step)}「${g.scope || "整任务"}」：${g.note || "（无批注）"}`).join("\n"));
  }
  if (rejected.length) {
    lines.push("【用户**驳回**（做法不认可 → **不许自己照原样重做**；先按批注/用户新方向**提出新方案**再等确认）】\n"
      + rejected.map((g) => `- ${stepLabel(g.step)}「${g.scope || "整任务"}」：${g.note || "（无批注）"}`).join("\n"));
  }
  return lines.join("\n");
}
