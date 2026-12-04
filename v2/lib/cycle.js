// 段循环（用户 2026-10-22 定的"一步"＝**一段的最小闭环**，不是 17 个工序）：
//
//   准备（程序自动跑：懒分段 → acting → enrich → qc:segment → 机位/预演）→ **一张确认包**
//     → 你通过 → 草稿档 → **草稿卡**
//     → 你通过 → 正片档 ＋ 同时准备下一段 → 回到准备
//
// 口径：
//   · 一段只有**两个确认点**（准备包、草稿），不再把机位/预演/提示词拆成多张卡；
//   · 准备阶段允许自动连跑，只有"契约被破坏 / 缺料 / 质检升级"才停；
//   · 确认包的闸门带 `cycle:true`，服务端据此在"通过"后自动推进下一步（普通总控流程不受影响）。
//
// 铁律：程序只做**编排与结构汇总**（跑哪个工序、文件在不在、把产物列出来），不改内容、不替 agent 写词。
import fs from "node:fs/promises";
import { safeName, stateFile, segmentRel, SEG, parseSegIndex, isSegIndex, segLabel } from "./paths.js";
import { readState, readTextState, writeState, updateState, fileContentSig } from "./state.js";
// 人物位置关系图（⑤.4b）：合成/复用这一张参考图。
import { ensurePositionMap } from "./positionMap.js";
// 设置（LLM 槽位只用于**事实展示**，见 cycleFactText）。
import { loadSettings, llmTotalConcurrency } from "./settings.js";
// 正在飞的 LLM 请求数（只读计数，用于事实展示）。
import { llmActiveCount } from "./llm.js";
// 算力节点（满载派活用：按"还能再排几个"算并发容量，见 nodes.js 的 spareQueueSlots）。
import { listComputeNodes, spareQueueSlots } from "./nodes.js";
import { splitSentences } from "./sentences.js";
// 台词归属对账（结构修正）：按当前段边界把台词搬回正确的段（只搬位置，不改台词文本）。
// **建表**（2026-11-05 起）：台词表改由程序按"剧本归属 + 原文句区间"重建，不再让台词 agent 重出整表。
import { reconcileDialogueOwners, buildDialogueTable } from "./dialogueOwners.js";
// 记录员/复核员（用户 2026-11-05）：只在定义好的节点调用，不参与流程。
import { verifyProgramResult } from "./recorder.js";
// 选图师可单跑（用户 2026-11-16）：白模在渲时先给后续段定参考图清单，不写提示词、不碰机位。
import { runRefsOnly } from "./enrich.js";
import { sceneUnitRanges, lastContentUnit } from "./unitStructure.js";
import { runStep } from "./stepRunner.js";
import { raiseGate, listGates, stepLabel } from "./gates.js";
import { getSceneRegistry } from "./positions.js";
import { visibleLine } from "./previsFrustum.js";
import { promptSourceSig } from "./previsShots.js";
import { runSegmentMotion } from "./motionStage.js";
import { parseStorySceneHeaders } from "./grounding.js";
import { logEvent } from "./log.js";
// 任务台账（用户 2026-11-17）：准备失败/连续失败、切段推进都记账，重启不清零。
//   BLOCKED_WINDOW_MS＝封期窗口（与 dispatch/prepQueue/面板同一份常量）。
import { recordProgress, stageFailWindow, blockedStages, BLOCKED_WINDOW_MS } from "./taskLedger.js";
// 后台长任务（用户 2026-10-24）：每轮把"正在跑的步骤"如实告诉总控，别干等。
import { tasksFactText, startTask, listTasks } from "./background.js";
// 准备队列（用户 2026-10-26）：LLM 4 并发时，把"下一段/下下段"的准备并行排出去。
import { enqueuePrepare, prepQueueFactText } from "./prepQueue.js";
// 暂停/取消的统一判定（用户 2026-10-26 报障"按钮停不掉"）：准备链每一步之前看它。
import { stopRequested } from "./pause.js";
// 有新活 → 叫醒总控（用户 2026-11-06）：准备链不是后台任务，不会触发 onTaskDone。
import { requestWake } from "./wake.js";

const exists = async (jobId, rel) => {
  try { await fs.access(stateFile(jobId, rel)); return true; } catch { return false; }
};

// 准备链里所有工序都走这里（带 by:"cycle"）：日志不会再把自动执行写成"单步执行"。
//   用户 2026-11-11 问过"我什么时候手动点单步执行了"——那两行是准备链自动跑建模/镜头方案时
//   共用 stepRunner.runStep 打出来的，文案混了。单步接口（server/step.js）仍用默认 by:"step"。
const runCycleStep = (jobId, id, args = {}) => runStep(jobId, id, { ...args, by: "cycle" });

// 本段"内容链已完成"标记（用户 2026-11-11）：contentOnly 跑完（分段 + 表演）就落一份，
//   记下**当时的输入**（段边界 / 场景 / 表演方案内容签名）。下次材料没变就直接认它——
//   备料泵不会再把同一段反复排进准备队列（实测每段被排 17–18 次，全是"提示词还缺"引起的空转）。
export async function contentReadyOf(jobId, n, seg = null) {
  const row = await readState(jobId, segmentRel(n, "content-ready.json")).catch(() => ({ ok: false }));
  if (!row.ok) return null;
  const actingSig = await fileContentSig(stateFile(jobId, segmentRel(n, "acting.md")));
  if (!actingSig) return null;
  const got = row.data || {};
  const want = {
    startUnit: Number(seg?.startUnit ?? got.startUnit),
    endUnit: Number(seg?.endUnit ?? got.endUnit),
    scene: seg ? String(seg.scene || "") : String(got.scene || ""),
    actingSig,
  };
  const same = Number(got.startUnit) === want.startUnit
    && Number(got.endUnit) === want.endUnit
    && String(got.scene || "") === want.scene
    && String(got.actingSig || "") === want.actingSig;
  return same ? got : null;
}

async function readSegments(jobId) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  return res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
}

// 镜头表是不是按**旧时长**排的（用户 2026-11-19 实障第 11/12 段）：
//   镜头表总帧数 ÷ 24 与段时长偏差 > 1.5 秒 → 出片会被结构核对挡回（"旧镜头表不能硬出"），
//   准备链要按当前时长重排一次镜头设计（内容仍由 shotlist agent 写）。
async function shotlistDurationMismatch(jobId, n, seg) {
  const est = Number(seg?.estSeconds) || 0;
  if (!est) return false;
  const res = await readState(jobId, segmentRel(n, "shotlist.json")).catch(() => ({ ok: false }));
  const shots = res.ok && Array.isArray(res.data?.shots) ? res.data.shots : [];
  const frames = shots.reduce((sum, s) => sum + (Number(s?.frames) || 0), 0);
  if (!frames) return false;
  return Math.abs(frames / 24 - est) > 1.5;
}

// 本场还有几段"缺/旧"镜头设计（用户 2026-11-29：整场连续设计再拆分）。
//   只看结构：有表演、但 shotlist 缺失 / 比 _bounds 旧 / 总帧数与段时长差 >1.5s。
async function sceneShotlistPending(jobId, scene) {
  const name = String(scene || "").trim();
  if (!name) return 0;
  const segs = await readSegments(jobId);
  let count = 0;
  for (const s of segs) {
    if (String(s?.scene || "").trim() !== name) continue;
    const n = parseSegIndex(s.index);
    if (!isSegIndex(n)) continue;
    const acting = await fs.stat(stateFile(jobId, segmentRel(n, "acting.md"))).catch(() => null);
    if (!acting) continue;
    const shot = await fs.stat(stateFile(jobId, segmentRel(n, "shotlist.json"))).catch(() => null);
    const bnd = await fs.stat(stateFile(jobId, segmentRel(n, "_bounds.json"))).catch(() => null);
    if (!shot || (bnd && bnd.mtimeMs > shot.mtimeMs + 1000)) { count += 1; continue; }
    if (await shotlistDurationMismatch(jobId, n, s)) count += 1;
  }
  return count;
}

// 台词覆盖率（结构，2026-10-28）：把这一段句区间里的原文对白，和 dialogue.json 的归属逐条比对。
//   只做字符串匹配（去标点/去「」/去空白），不判台词该怎么写。
//   为什么：实测 job-d28414 剧本 51 条对白、dialogue.json 只有 12 条，成片几乎听不到台词，且没人报错。
function normDialogueText(t) {
  return String(t || "")
    .replace(/^\s*\[Chinese\]\s*/i, "")
    .replace(/[「」『』“”"'‘’，。、！？：；…—\-~\s]/g, "")
    .trim();
}
async function dialogueCoverage(jobId, n) {
  const [scriptRes, storyRes, dlgRes, segs] = await Promise.all([
    readState(jobId, "script.json").catch(() => ({ ok: false })),
    readTextState(jobId, "story.txt").catch(() => ({ ok: false })),
    readState(jobId, "dialogue.json").catch(() => ({ ok: false })),
    readSegments(jobId),
  ]);
  const seg = segs.find((s) => Number(s.index) === Number(n));
  if (!seg || !storyRes.ok || !scriptRes.ok) return { expected: 0, missing: [] };
  const units = splitSentences(storyRes.text).slice(Math.max(0, Number(seg.startUnit) - 1), Number(seg.endUnit));
  const haystack = units.map(normDialogueText).join("｜");
  const beats = [];
  for (const sc of scriptRes.data.scenes || []) {
    for (const b of sc.beats || []) {
      if (String(b?.kind || "").trim() !== "dialogue") continue;
      const key = normDialogueText(b.text);
      if (key && haystack.includes(key)) beats.push({ speaker: String(b.speaker || ""), text: String(b.text || "").trim(), key });
    }
  }
  const row = (dlgRes.ok && Array.isArray(dlgRes.data?.segments) ? dlgRes.data.segments : [])
    .find((x) => Number(x.index) === Number(n));
  const have = (Array.isArray(row?.lines) ? row.lines : [])
    .map((l) => normDialogueText(l?.text)).filter(Boolean);
  const missing = beats
    .filter((b) => !have.some((h) => h.includes(b.key) || b.key.includes(h)))
    .map((b) => `${b.speaker ? `${b.speaker}：` : ""}${b.text}`);
  return { expected: beats.length, missing };
}

// **表演方案（acting.md）里的台词必须进台词表**（用户 2026-11-24 实障）：
//   acting.md 会写「还有我的腿，怎么会……」，但台词表只从 story.txt 的说话人行 + script.json 的 dialogue beat 建，
//   acting 里新增/改写的台词进不了表 → 成片没有口型、也没有声，看起来就是"一段不知所谓纯动作"。
//   这里只做**文本结构比对**（不判断演法）：acting 里带「」/“”的句子，在本段台词表里一条都找不到 → 阻断。
async function actingDialogueGap(jobId, n) {
  const acting = await readTextState(jobId, segmentRel(n, "acting.md")).catch(() => ({ ok: false }));
  if (!acting.ok || !String(acting.text || "").trim()) return { ok: true, gap: [] };
  const quoted = [...String(acting.text).matchAll(/[「“]([^」”\n]{2,160})[」”]/g)]
    .map((m) => normDialogueText(m[1])).filter(Boolean);
  if (!quoted.length) return { ok: true, gap: [] };
  const dlg = await readState(jobId, "dialogue.json").catch(() => ({ ok: false }));
  const row = (dlg.ok && Array.isArray(dlg.data?.segments) ? dlg.data.segments : [])
    .find((x) => Number(x.index) === Number(n));
  const have = (Array.isArray(row?.lines) ? row.lines : [])
    .map((l) => normDialogueText(l?.text)).filter(Boolean);
  if (!have.length) return { ok: false, gap: quoted, reason: "acting.md 有台词，但台词表（dialogue.json）本段为空" };
  // **程序自己会按容量把长台词切成多行存表**（逗号处切到相邻镜），所以必须先把本段所有台词拼起来再比；
  //   以前逐行比对，整句在 acting 里、表里被切成两半 → 永远匹配不上，整段被误判"台词丢失"（job-34fbad 第 3 段）。
  const haveJoined = have.join("");
  const gap = quoted.filter((q) => !haveJoined.includes(q) && !have.some((h) => h.includes(q) || q.includes(h)));
  // 只对"丢了一半以上"才阻断：acting 里的「」偶尔是引用道具/场景名，少量不匹配只记事实，避免误杀。
  const severe = gap.length > 0 && gap.length >= Math.ceil(quoted.length / 2);
  return {
    ok: !severe, gap, severe,
    reason: severe ? "acting.md 里有台词没进台词表" : (gap.length ? "acting.md 有少量引用未匹配台词表（已记事实）" : ""),
  };
}

// 段质检**终检不重复**（用户 2026-10-27：质检只做一轮终检，材料没变就别再检一遍）。
//   指纹只取"被检的那份产物"（prompt / refs / 段边界），不掺全局会频繁变化的文件——
//   否则永远命中不了（实测 job-80e440：qc:segment 31 次、qc-reuse 0 次）。
//   **用内容签名，不用 mtime**（用户 2026-11-11）：同一份材料被原样重写（例如准备链再跑一次）
//   mtime 就变了，指纹随之失效 → 质检被反复重跑。内容没变就该命中。
async function segmentQcFingerprint(jobId, n) {
  const rels = [segmentRel(n, SEG.prompt), segmentRel(n, SEG.refs), segmentRel(n, "_bounds.json")];
  const parts = [];
  for (const rel of rels) {
    const sig = await fileContentSig(stateFile(jobId, rel));
    parts.push(`${rel}:${sig || "-"}`);
  }
  return parts.join("|");
}

// LLM 槽位默认值（只用于事实展示；真实闸门仍是 lib/llm.js 的 maxConcurrency）。
const LLM_SLOT_DEFAULT = 4;

// 懒切段的**任务原文**（唯一一份）：主链与"提前切下一段"共用，避免两处口径漂移。
function cutTaskText({ from, header, nextIndex }) {
  return `本轮**只切 1 段**：从第 ${from} 句开始（场次：${header}），只切到这一段结束为止；`
    + `**这一段要 8–15 秒**：按"台词字数 ÷ 3 + 动作节拍时间"估，估出来不足 8 秒就往后多看几句、`
    + `把同一个连续动作链（抬手→擦额头→看手背）合进这一段，**不要把同一件事拆成两段**；`
    + `只有"确实只有一句台词或一个动作收尾"时才允许 6–7 秒。`
    + `**不要一次切完整个场次**——第 ${from} 句之后的原文若还够一段，留给下一轮再切。段号＝${nextIndex}。`
    + `切完这 1 段就停，不要补后面的。`;
}

// **程序不再自动切段**（用户 2026-11-17：「你这自动切绝对不行……完全就是给模型挖坑」）：
//   以前这里在本段准备完/等建模时顺手切下一段（prefetchNextSegment），后来又改成按原文覆盖度自动推进。
//   两种都是"程序替总控决定切哪一段"，实测会在剧本没写完时抢跑（前置产物缺失：script.json），
//   也会让模型在一个不是它选的边界上开工。**现在只有总控按链路推进到某一段、准备链发现该段还不存在时，
//   才会调用 segment agent 懒切这一刀**（见 cyclePrepare 的懒分段），内容与边界都由 agent 决定。
//   这里保留空实现只为不改动调用点的调用链顺序。
async function prefetchNextSegment(_jobId, _n, _steps) {
  return;
}

// **本段进入长步骤时，顺手把下一段的内容链派出去**（用户 2026-11-08）：
//   「建模的时候是不是就只建模，其他的啥也不做，这肯定是不行啊——这就是出片材料准备太慢的根源」。
//   空间拆解 / Blender 建白模 / 排镜头这几步一跑就是十几分钟，这段时间 LLM 槽位基本是空的、
//   而下一段的**分段补切 + 表演方案**并不依赖白模/机位 → 交给后台准备队列并行跑（contentOnly）。
//   只预取**紧邻的下一段**（不是一串），且不越过本段的确认点；白模仍然一次只建一个场景。
async function nudgeNextContent(jobId, n, focus = n) {
  const segs = await readSegments(jobId);
  const next = segs
    .filter((s) => Number(s.index) > Number(n))
    .sort((a, b) => Number(a.index) - Number(b.index))[0];
  if (!next) return;
  const nx = Number(next.index);
  // 已经有提示词：这一段的整条准备链早就跑完了 → 不用再排（也避免重复烧调用）。
  if (await exists(jobId, segmentRel(nx, SEG.prompt))) return;
  // 内容链已经跑完且材料没变（contentOnly 落过标记）→ 也不用再排：它缺的是白模/机位，不是内容。
  if (await contentReadyOf(jobId, nx, next)) return;
  const r = await enqueuePrepare(jobId, [nx], { focus }).catch(() => null);
  if (!r?.queued?.length) return;
  await logEvent(jobId, {
    type: "cycle", phase: "content-ahead", segment: n, ahead: nx,
    note: `第 ${focus} 段进入长步骤（空间/建模/排镜头）：顺手把第 ${nx} 段的内容链排进后台并行跑（不占 Blender）`,
  }).catch(() => {});
}

// **建模等待期先给后续段选图**（用户 2026-11-16）：白模一跑十几分钟，而"选图师"只吃原文/三张表/用户给的图，
//   **不依赖机位和白模**（机位是选完图之后排镜头才用到的东西）——不趁这段时间选，就白白等到出片前才做。
//   只做选图：不写提示词、不起 Blender；失败只记日志，不影响当前段。
//   为什么要节流：本函数每约 20 秒被叫一次（总控重提建模时），失败了若不设间隔就会反复烧 LLM 调用；
//   同段 10 分钟内只试一次，覆盖条件（refs.json 出现了 / 材料齐了）后自然再来。
const REFS_WARMING = new Set();       // 同一段同时在跑的选图任务只留一条（去重，仿 PREP_WARMING）
const REFS_ATTEMPT = new Map();       // job|段 → 上次尝试时间（别每 20 秒重烧一次）
const REFS_ATTEMPT_GAP_MS = 10 * 60 * 1000;
// **同场景建模在跑时的"等待"日志节流**（用户 2026-11-16）：总控约 20 秒重提一次建模，
//   不能每轮都写一条（以前日志刷了 10+ 条 `model-skip already-running`，纯空转）；
//   同一场景 10 分钟内最多记一条，说明"不是卡住，是在等同一个后台任务"。
const AWAIT_MODEL_LOG = new Map();    // job|场景 → 上次记日志时间
const AWAIT_MODEL_LOG_GAP_MS = 10 * 60 * 1000;
async function nudgeNextRefs(jobId, n, settings, { max = 2 } = {}) {
  // **全局并发上限**：选图是 LLM 调用，不能因为总控每 20 秒来一次就堆出十几路；
  //   同时在跑的选图最多 2 段（各段的 10 分钟节流见 REFS_ATTEMPT）。
  if (REFS_WARMING.size >= 2) return;
  const segs = await readSegments(jobId);
  const ordered = [...segs].sort((a, b) => Number(a.index) - Number(b.index));
  const picked = [];
  for (const s of ordered) {
    if (picked.length >= max) break; // 一次最多 2 段，避免刷屏/抢 LLM 槽位
    const k = parseSegIndex(s.index);
    if (!isSegIndex(k) || k <= Number(n)) continue;
    if (await exists(jobId, segmentRel(k, SEG.refs))) continue; // 图单已定稿：不再重复选
    const key = `${jobId}|${k}`;
    if (REFS_WARMING.has(key)) continue;
    if (Date.now() - (REFS_ATTEMPT.get(key) || 0) < REFS_ATTEMPT_GAP_MS) continue;
    picked.push(k);
  }
  for (const k of picked) {
    const key = `${jobId}|${k}`;
    REFS_WARMING.add(key);
    REFS_ATTEMPT.set(key, Date.now());
    const t0 = Date.now();
    // 不 await：选图是 LLM 调用（分钟级），不能把本段准备卡在这里（与 prewarmNextScenePrep 同一口径）。
    runRefsOnly(jobId, k, { settings, round: 0 })
      .then(async (r) => {
        await logEvent(jobId, {
          type: "cycle", phase: "refs-ahead", segment: k,
          ok: r.ok === true, refCount: Array.isArray(r.resolved) ? r.resolved.length : 0,
          refsFile: r.refsFile || "", error: r.ok ? "" : String(r.error || ""),
          durationMs: Date.now() - t0,
          note: r.ok
            ? `建模等待期顺手给第 ${k} 段定好参考图清单（不写提示词、不碰机位）`
            : `建模等待期给第 ${k} 段选图失败：只记日志，不影响当前段`,
        }).catch(() => {});
      })
      .catch(async (error) => {
        await logEvent(jobId, {
          type: "cycle", phase: "refs-ahead", segment: k, ok: false,
          error: String(error?.message || error), durationMs: Date.now() - t0,
          note: `建模等待期给第 ${k} 段选图异常：只记日志，不影响当前段`,
        }).catch(() => {});
      })
      .finally(() => { REFS_WARMING.delete(key); })
      .catch(() => {});
  }
}

// **建模前置预热**（用户 2026-11-16）：空间清单/布局/白模规格这些 JSON 不占 GPU——
//   某场景第一次被本段准备引用时，顺手把**段表里下一个不同场景**的前置 JSON 也备好（只跑 previs:space，不起 Blender）。
//   幂等：space.json 已在盘上 → 跳过；同一场景已有预热在跑 → 跳过。失败只记日志，不影响当前段。
const PREP_WARMING = new Set();
async function prewarmNextScenePrep(jobId, n, sceneNow) {
  const segs = await readSegments(jobId);
  const next = segs
    .filter((s) => Number(s.index) > Number(n))
    .sort((a, b) => Number(a.index) - Number(b.index))
    .map((s) => String(s.scene || "").trim())
    .find((s) => s && s !== String(sceneNow || ""));
  if (!next) return { ok: false, reason: "no-next-scene" };
  const wkey = `${jobId}|${next}`;
  if (PREP_WARMING.has(wkey)) return { ok: false, reason: "already-warming" };
  const key = safeName(next, "scene");
  if (await exists(jobId, `scene3d/${key}/space.json`)) {
    await logEvent(jobId, {
      type: "previs", phase: "model-prep", stage: "skip", scene: next, segment: n, reason: "up-to-date",
      note: "下一个场景的前置 JSON 已在盘上：跳过预热",
    }).catch(() => {});
    return { ok: false, reason: "up-to-date" };
  }
  // 没有参考图不许预热（前置 JSON 要照着图拆空间，缺图只能瞎编——与建模同一条硬口径）。
  const appr = await readState(jobId, "scenes-approval.json").catch(() => ({ ok: false }));
  const rows = appr.ok && Array.isArray(appr.data?.scenes) ? appr.data.scenes : [];
  const row = rows.find((x) => String(x?.name || "").trim() === next);
  if (!row || !String(row.image || "").trim()) {
    await logEvent(jobId, {
      type: "previs", phase: "model-prep", stage: "skip", scene: next, segment: n, reason: "no-image",
      note: "下一个场景还没有参考图：不预热（等用户给图）",
    }).catch(() => {});
    return { ok: false, reason: "no-image" };
  }
  PREP_WARMING.add(wkey);
  const t0 = Date.now();
  await logEvent(jobId, {
    type: "previs", phase: "model-prep", stage: "start", scene: next, segment: n,
    note: "本段准备期间，顺手为下一个场景预热建模前置 JSON（不占 GPU、不起 Blender）",
  }).catch(() => {});
  // 不 await：预热（LLM）跑它的，本段内容链/出片照常往下走。
  runCycleStep(jobId, "previs:space", { scene: next })
    .then(async (r) => {
      await logEvent(jobId, {
        type: "previs", phase: "model-prep", stage: r.ok ? "done" : "fail", scene: next, segment: n,
        durationMs: Date.now() - t0, error: r.ok ? "" : String(r.result?.error || ""),
        note: r.ok ? "下一个场景的前置 JSON 已备好（清单/布局/规格）；等它被段准备引用时再起 Blender" : "前置 JSON 预热失败（不影响当前段）",
      }).catch(() => {});
    })
    .catch(async (error) => {
      await logEvent(jobId, {
        type: "previs", phase: "model-prep", stage: "fail", scene: next, segment: n,
        durationMs: Date.now() - t0, error: String(error?.message || error),
        note: "前置 JSON 预热异常（不影响当前段）",
      }).catch(() => {});
    })
    .finally(() => { PREP_WARMING.delete(wkey); })
    .catch(() => {});
  return { ok: true, scene: next };
}

// **后面的场景也提前建白模**（用户 2026-11-08）：「如果 mac 端空闲可以让他去建模后面的场景啊」。
//   内容链全部备好后，唯一还在挡出片的就是白模。
//   **用户 2026-11-18 定：串行**——建模是大任务，一次只建一个场景，不再"1 个在渲 + 1 个在排"。
const MODEL_SCENE_PARALLEL = 1;
// 同一场景**只许提交一次**（2026-11-08 实障：两条预排同一毫秒各读了一次"还没建"，
//   结果同一个场景被提交了两条建模任务）。check+add 之间不能有 await，否则又会被插队。
const SCENE_SUBMIT_LOCK = new Set();

// **选哪个场景来建白模**（纯函数：不做 IO、不写盘，便于单测）。
//   候选来源（用户 2026-11-18 定）：
//     · **场景表优先**：`scenes` 按剧本顺序（scenes-approval.json 的 scenes）；
//     · 场景表不足时，再并入 `segments` 里出现的场景名（去重，保持先后）。
//   能不能建**只看三件事**（不要求有段、有镜头、有走位——那些都是后加的）：
//     · 有参考图（approvalRows 里该场景有 image）；
//     · 没有 `_spec.json`/`-白模.blend`（已建完的场景由 modeledScenes 给出）；
//     · 不在建（runningScenes）。
//   串行（用户 2026-11-18 定）：同时在造的已有 parallel 个（默认 1 = 串行）→ 不挑第二个。
//   返回 `{ scene, segment }`；segment 只给日志/展示用，场景表里没有对应段时给 0。
export function pickNextSceneToModel({ scenes = [], segments = [], runningScenes = [], approvalRows = [], modeledScenes = [], parallel = MODEL_SCENE_PARALLEL } = {}) {
  const toSet = (v) => new Set((v instanceof Set ? [...v] : Array.isArray(v) ? v : [])
    .map((x) => String(x || "").trim()).filter(Boolean));
  const running = toSet(runningScenes);
  // 串行：已有 parallel 个在造，本轮什么都不挑（用户 2026-11-18 定：建模是大任务，一次只建一个场景）。
  if (running.size >= Math.max(1, Number(parallel) || MODEL_SCENE_PARALLEL)) return null;
  const modeled = toSet(modeledScenes);
  const rows = Array.isArray(approvalRows) ? approvalRows : [];
  // 段表只用来补场景名 + 给一个段号，不是"能不能建"的前置。
  const ordered = (Array.isArray(segments) ? segments : [])
    .filter((s) => isSegIndex(parseSegIndex(s?.index)))
    .sort((a, b) => parseSegIndex(a.index) - parseSegIndex(b.index));
  // 场景名：场景表在前（剧本顺序），段表追加（去重、保持先后）。
  const names = [];
  const seen = new Set();
  const push = (v) => {
    const scene = String(v || "").trim();
    if (!scene || seen.has(scene)) return;
    seen.add(scene);
    names.push(scene);
  };
  for (const x of Array.isArray(scenes) ? scenes : []) push(typeof x === "string" ? x : x?.name);
  for (const s of ordered) push(s?.scene);
  // 场景名 → 首次出现的段号（场景表里没有段的场景给 0）。
  const segNoOf = new Map();
  for (const s of ordered) {
    const scene = String(s?.scene || "").trim();
    if (scene && !segNoOf.has(scene)) segNoOf.set(scene, Number(s.index));
  }
  for (const scene of names) {
    if (running.has(scene) || modeled.has(scene)) continue; // 同场景不重复提交 / 已建完不重跑
    // 没参考图不许建模（否则只能瞎编空间，用户 2026-10-21 定的硬口径）。
    const row = rows.find((x) => String(x?.name || "").trim() === scene);
    if (!row || !String(row.image || "").trim()) continue;
    return { scene, segment: segNoOf.get(scene) || 0 };
  }
  return null;
}

export async function nudgeNextScenes(jobId, n, { exclude = [], max = 0 } = {}) {
  // 串行（用户 2026-11-18 定）：已有 1 个在跑就**直接返回**，本轮不再挑第二个。
  const running = await listTasks(jobId, { kind: "previs:model", status: "running" }).catch(() => []);
  const slots = Math.min(MODEL_SCENE_PARALLEL - running.length, max > 0 ? max : Infinity);
  if (slots <= 0) return;
  // 场景表（剧本顺序）：有 image 才算有参考图。
  const appr = await readState(jobId, "scenes-approval.json").catch(() => ({ ok: false }));
  const rows = appr.ok && Array.isArray(appr.data?.scenes) ? appr.data.scenes : [];
  // 段表只用来**补**场景名和给日志一个段号；没有段的场景照样能建。
  const segs = await readSegments(jobId).catch(() => []);
  const ordered = [...segs].sort((a, b) => Number(a.index) - Number(b.index));
  const excluded = new Set(exclude.map((x) => String(x || "").trim()));
  // 候选场景名：场景表在前（保持剧本顺序），再并入段里出现的场景名（去重、保持先后）。
  const sceneNames = [];
  const seen = new Set();
  const push = (v) => {
    const scene = String(v || "").trim();
    if (!scene || seen.has(scene)) return;
    seen.add(scene);
    sceneNames.push(scene);
  };
  for (const row of rows) push(row?.name);
  for (const s of ordered) push(s?.scene);
  // 已建完（`_spec.json` + `-白模.blend` 都在）的场景：不重跑（每个场景只查一次）。
  const modeledScenes = new Set();
  for (const scene of sceneNames) {
    if (excluded.has(scene)) continue;
    const key = safeName(scene, "scene");
    const specSt = await fs.stat(stateFile(jobId, `scene3d/${key}/_spec.json`)).catch(() => null);
    const blendSt = await fs.stat(stateFile(jobId, `scene3d/${key}/${key}-白模.blend`)).catch(() => null);
    if (specSt && blendSt) modeledScenes.add(scene);
  }
  const runningScenes = running.map((t) => String(t?.meta?.scene || "").trim()).filter(Boolean);
  const target = pickNextSceneToModel({
    scenes: sceneNames.filter((s) => !excluded.has(s)),
    segments: ordered,
    runningScenes,
    approvalRows: rows,
    modeledScenes,
  });
  if (!target) return;
  // check+add 同步完成（中间不能有 await）：同名场景只允许一条提交。
  if (SCENE_SUBMIT_LOCK.has(target.scene)) return;
  SCENE_SUBMIT_LOCK.add(target.scene);
  let r = null;
  try {
    r = await runCycleStep(jobId, "previs:model", { scene: target.scene, toolArgs: { async: true } }).catch(() => null);
  } finally {
    SCENE_SUBMIT_LOCK.delete(target.scene);
  }
  // 只有"真的提交成了一条正在跑的后台任务"才算数（被中断的旧任务/已完成复用都没有起新活）。
  if (!r?.result?.taskId || String(r.result?.status || "") !== "running") return;
  await logEvent(jobId, {
    type: "cycle", phase: "scene-ahead-model", segment: n, scene: target.scene, firstUseSegment: target.segment, taskId: r.result.taskId,
    note: `白模**串行**：提交「${target.scene}」建模（一次只建一个场景，别的等它建完）`,
  }).catch(() => {});
}

// **新人物确认卡**（用户 2026-11-08）：「白模确认卡应该是每次出现新人物就应该有一个确认的图片卡，而不是只给一个」。
//   口径（用户当场定的）：**不额外渲图**，直接用**参考图机位**那张白模截图（cam-ref.png）；
//   只在"这个角色第一次出现"的那一段建卡，一个人一张；自动模式下由 raiseGate 自己过，不拦流程。
async function ensureCharacterCards(jobId, n, sceneName) {
  const segs = await readSegments(jobId);
  const cur = segs.find((s) => Number(s.index) === Number(n));
  const cast = (Array.isArray(cur?.characters) ? cur.characters : [])
    .map((x) => String(x || "").trim()).filter(Boolean);
  if (!cast.length) return [];
  const earlier = new Set();
  for (const s of segs) {
    if (Number(s.index) >= Number(n)) continue;
    for (const c of Array.isArray(s.characters) ? s.characters : []) earlier.add(String(c || "").trim());
  }
  const fresh = cast.filter((c) => !earlier.has(c));
  if (!fresh.length) return [];
  const key = safeName(sceneName, "scene");
  const renderDir = `scene3d/${key}/render`;
  const entries = await fs.readdir(stateFile(jobId, renderDir)).catch(() => []);
  const pngs = entries.filter((f) => /\.png$/i.test(f) && !/depth/i.test(f)).map((f) => `${renderDir}/${f}`);
  if (!pngs.length) return [];
  // 参考图机位那张（没有就退第一张）：用户只要"参考图机位直接截图"，不做中景/特写。
  const refShot = pngs.find((p) => /cam-ref\.png$/i.test(p)) || pngs[0];
  const gatesNow = (await listGates(jobId).catch(() => ({ gates: [] }))).gates || [];
  const made = [];
  for (const who of fresh) {
    if (gatesNow.some((g) => String(g.step) === "previs_character" && String(g.scope) === who)) continue;
    await raiseGate(jobId, {
      step: "previs_character", scope: who,
      artifacts: [{ kind: "image", path: refShot, scene: sceneName }],
      explain: `第 ${n} 段第一次出现「${who}」。\n\n这张是「${sceneName}」白模**参考图机位**的截图（不是成片，只用来确认人形/体型/站位对不对）。`
        + `\n通过＝这个人物的白模可以；让模型改＝写批注说明哪里不对（体型/衣着/站位）。`,
    }).catch(() => {});
    made.push(who);
    await logEvent(jobId, {
      type: "previs", phase: "character-card", segment: n, scene: sceneName, character: who, file: refShot,
      note: `第 ${n} 段新人物「${who}」：用参考图机位截图建了一张确认卡`,
    }).catch(() => {});
  }
  return made;
}

// 本段镜头表/预演视频是否要重排（**结构事实**）：没有视频，或镜头表/源头改稿/段边界比视频新。
async function previsShotsStale(jobId, n, sceneName, previsVideo) {
  if (!previsVideo) return true;
  const key = safeName(sceneName, "scene");
  const shotsSt = await fs.stat(stateFile(jobId, `scene3d/${key}/shots-${n}.json`)).catch(() => null);
  const videoSt = await fs.stat(stateFile(jobId, previsVideo)).catch(() => null);
  const srcSt = await fs.stat(stateFile(jobId, segmentRel(n, "source-stale.json"))).catch(() => null);
  const boundsSt = await fs.stat(stateFile(jobId, segmentRel(n, "_bounds.json"))).catch(() => null);
  // 白模重建过（_spec.json 比预演视频新）→ 预演视频也必须重渲：预演是按白模渲的，
  //   白模改了（货架/机位/人形）而预演还是旧的，成片就会照着一个错的空间拍（2026-10-28）。
  const specSt = await fs.stat(stateFile(jobId, `scene3d/${key}/_spec.json`)).catch(() => null);
  // 镜头设计（shotlist.json）改过也算"上游更新"（用户 2026-11-16）：内容变了，机位/镜头表/预演都要重解。
  const shotlistSt = await fs.stat(stateFile(jobId, segmentRel(n, "shotlist.json"))).catch(() => null);
  const upMs = Math.max(
    shotsSt ? shotsSt.mtimeMs : 0,
    srcSt ? srcSt.mtimeMs : 0,
    boundsSt ? boundsSt.mtimeMs : 0,
    specSt ? specSt.mtimeMs : 0,
    shotlistSt ? shotlistSt.mtimeMs : 0,
  );
  return Boolean(videoSt && upMs > 0 && upMs > videoSt.mtimeMs + 1000);
}

async function findPrevisVideo(jobId, scene, segment) {
  const key = safeName(scene, "scene");
  const dir = stateFile(jobId, `scene3d/${key}/video`);
  let names = [];
  try { names = await fs.readdir(dir); } catch { return ""; }
  const hit = names.find((n) => new RegExp(`^seg${segment}(?:-|_|\\.)`, "i").test(n) && /\.mp4$/i.test(n));
  return hit ? `scene3d/${key}/video/${hit}` : "";
}

function excerpt(text, n = 1200) {
  const t = String(text || "").trim();
  return t.length <= n ? t : `${t.slice(0, n)}\n…（完整内容见 segments/<n>/prompt.h3.txt）`;
}

// **同一段不并发跑两遍**（用户 2026-11-08）：准备链现在有两条触发路径（总控直调 prepare / 后台准备队列），
//   同一段可能被两边同时拉起；进程内先占位，后到的一条如实回"已在准备中"，不重复烧 LLM/Blender。
const PREPARING = new Set();

// 准备一段：懒分段 → acting → enrich → qc:segment → 机位/预演 → 一张确认包（gate: segment-ready）
//   contentOnly:true ＝ 只跑**内容链**（前置工序/分段/表演），到白模之前就收手——后台预取下一段时用，
//   这样它跟正在建白模的本段**不抢 Blender、不抢空间拆解**（用户 2026-11-08：「建模的时候不能啥也不做」）。
async function cyclePrepareInner(jobId, segment, { scene = "", settings = null, contentOnly = false, focus = null } = {}) {
  const n = parseSegIndex(segment);
  if (!isSegIndex(n)) return { ok: false, error: `段号必须存在（如 12 / 12-1；收到 ${segment}）` };
  const steps = [];
  // 本次准备链的起点：失败落账时带上 startedAt/elapsedMs，面板能显示"这一段跑了多久才失败"。
  const prepStartedAt = Date.now();
  const prepStartedIso = new Date(prepStartedAt).toISOString();
  // 失败台账要带场景，但 seg/sceneName 在后面才解析：先留一个安全取值（前面的 fail 调用时它还是空）。
  let segScene = "";
  const fail = async (stage, detail) => {
    await logEvent(jobId, { type: "cycle", phase: "blocked", segment: n, stage, error: String(detail || "").slice(0, 400) }).catch(() => {});
    // 台账（append-only）：每次准备失败都记一行，blockedStages/stageFailStreak 据此判"连续几次、最后一次原因"。
    await recordProgress(jobId, {
      segment: n, scene: String(scene || segScene || ""), stage: "prepare", state: "failed",
      reason: `${stage}：${detail}`, startedAt: prepStartedIso,
      elapsedMs: Date.now() - prepStartedAt, by: stage,
    });
    // 失败连击窗口用**同一份封期窗口**（30 分钟）：返回体里的 streak/firstAt/lastAt 与 blockedStages 判据一致。
    const win = await stageFailWindow(jobId, { segment: n, stage: "prepare" })
      .catch(() => ({ streak: 0, firstAt: "", lastAt: "" }));
    const streak = win.streak;
    if (streak >= 3) {
      await logEvent(jobId, {
        type: "cycle", phase: "stage-blocked", segment: n, stage: "prepare", streak,
        firstAt: win.firstAt, lastAt: win.lastAt,
        note: `第 ${n} 段准备连续 ${streak} 次失败，已暂停该段准备 ${Math.round(BLOCKED_WINDOW_MS / 60000)} 分钟后自动再试，继续切/备其它段`,
      }).catch(() => {});
    }
    return {
      ok: false, segment: n, stage, error: `${stage} 失败：${detail}`, steps,
      streak, firstAt: win.firstAt, lastAt: win.lastAt,
    };
  };
  // **暂停/取消的边界**（用户 2026-10-26 报障「按钮停不掉」）：
  //   以前 pause/cancel 只停"总控那一轮"，准备链（分段→表演→细化→质检→预演）照跑到底。
  //   现在每一步之前看一眼 pause.json：用户按了暂停/取消就不再起新步骤（在跑的那一步跑完为止，不中断在途请求）。
  const stopHere = async () => {
    const s = await stopRequested(jobId).catch(() => ({ stop: false }));
    if (!s.stop) return null;
    await logEvent(jobId, { type: "cycle", phase: "stopped", segment: n, by: s.by, note: s.reason }).catch(() => {});
    steps.push({ step: "stopped", ok: false, by: s.by });
    return { ok: false, segment: n, stage: "stopped", paused: true, by: s.by, error: s.reason, steps };
  };

  // ⓪ 前置工序（**只补缺的**）：剧本（逐场核对，缺哪场补哪场）→ 风格圣经 → 角色/场景/道具 → 声线。
  //   为什么按场核对而不是"文件存在就算"：剧本是按场次分批产出的，一次失败（场次头写错）会停在中间；
  //   只看文件在不在，会把"只写了 1 场"当成"剧本已完成"，后面分段永远切不到第二场。
  {
    const stop0 = await stopHere();
    if (stop0) return stop0;
    const story = await readTextState(jobId, "story.txt");
    if (!story.ok || !String(story.text || "").trim()) return fail("script", "读不到 story.txt");
    const headers = parseStorySceneHeaders(story.text);
    const scriptRes = await readState(jobId, "script.json").catch(() => ({ ok: false }));
    const done = scriptRes.ok && Array.isArray(scriptRes.data?.scenes) ? scriptRes.data.scenes : [];
    const norm = (s) => String(s ?? "").trim().replace(/\s+/g, "");
    const covered = (h) => done.some((s) => norm(s.location) === norm(h.location)
      && norm(s.timeOfDay) === norm(h.timeOfDay) && norm(s.intExt) === norm(h.intExt));
    if (!headers.length) {
      // 老剧本（没有场次头）：整篇一次性映射（与旧行为一致）。
      if (!done.length) {
        const r = await runCycleStep(jobId, "script");
        steps.push({ step: "script", ok: r.ok, error: r.result?.error || "" });
        if (!r.ok) return fail("script", r.result?.error);
      }
    } else {
      for (const h of headers.filter((x) => !covered(x))) {
        // 任务里**逐字**给出场次头和该写的值：模型最容易把 <晨> 写成"早上"（口径不同 → 被程序拒收）。
        const task = `只写第 ${h.no} 场（原文场次头：${h.line}）；其余场次不要写。`
          + `这一场的时间字段必须逐字写「${h.timeOfDay}」（不许写成近义词），内外逐字写「${h.intExt}」。`;
        let r = await runCycleStep(jobId, "script", { task });
        if (!r.ok) {
          // 带错误**重试一次**（ACI：把程序拒收的原文反馈给模型，只让它改场次头/格式，不改剧情）。
          const why = String(r.result?.error || "失败").slice(0, 400);
          r = await runCycleStep(jobId, "script", {
            task: `${task}\n\n上一次被程序拒收，原因：${why}\n按上面原因改正后**重交这一场**（剧情内容不变，只改场次头字段/格式）。`,
          });
        }
        steps.push({ step: "script", ok: r.ok, error: r.result?.error || "" });
        if (!r.ok) return fail("script", `${h.line}：${r.result?.error || "失败"}`);
      }
    }
  }
  // 视觉圣经（全片锚点）：roles/scenes/props/enrich 都要对齐它——缺则先跑，否则后面全是各写各的风格。
  if (!(await exists(jobId, "style.json"))) {
    const res = await runCycleStep(jobId, "style");
    steps.push({ step: "style", ok: res.ok, error: res.result?.error || "" });
    if (!res.ok) return fail("style", res.result?.error);
  }
  for (const [step, file] of [["roles", "roles.json"], ["scenes", "scenes.json"], ["props", "props.json"]]) {
    if (await exists(jobId, file)) continue;
    const res = await runCycleStep(jobId, step);
    steps.push({ step, ok: res.ok, error: res.result?.error || "" });
    if (!res.ok) return fail(step, res.result?.error);
  }
  // **场景图早期盘点（不阻塞）**：用户 2026-10-23 定——场景图可以一开始就盘点，人有时间提前准备；
  //   材料齐的段直接开跑，只有"当前段缺图"才停（在下面的 previs:scenes 处判）。
  //   这一步只收表/列缺图，失败也**不拦**（记一条日志就继续）。
  if (!(await exists(jobId, "scenes-approval.json"))) {
    const r = await runCycleStep(jobId, "previs:scenes", {});
    steps.push({ step: "previs:scenes", ok: r.ok, early: true, error: r.result?.error || "" });
    const rows = Array.isArray(r.result?.scenes) ? r.result.scenes : [];
    const missing = rows.filter((x) => !String(x?.image || "").trim()).map((x) => String(x?.name || ""));
    if (missing.length) {
      await logEvent(jobId, {
        type: "cycle", phase: "scenes-missing-early", missing,
        note: `提前盘点：这 ${missing.length} 个场景还没有参考图（${missing.join("、")}）——有空可以先补；**当前段不需要它们就不用等**。`,
      }).catch(() => {});
    }
  }
  // 声线绑定（enrich 给每个说话人固定声线）：缺则跑。
  if (!(await exists(jobId, "sound.json"))) {
    const res = await runCycleStep(jobId, "sound");
    steps.push({ step: "sound", ok: res.ok, error: res.result?.error || "" });
    if (!res.ok) return fail("sound", res.result?.error);
  }

  // ① 懒分段：**一次只切 1 段**（用户 2026-10-22：「分段也应该是一次写一点，这样才能保证最大质量」）。
  //   不再"把整个场次一次切完"——程序按已切到的句号往后推，够第 n 段就停，后面的原文留给下一轮。
  let segs = await readSegments(jobId);
  let seg = segs.find((s) => Number(s.index) === n);
  if (!seg) {
    const story = await readTextState(jobId, "story.txt");
    if (!story.ok || !String(story.text || "").trim()) return fail("segment", "读不到 story.txt");
    const units = splitSentences(story.text);
    const ranges = sceneUnitRanges(units);
    if (!ranges.length) return fail("segment", "原文没有场次头，没法按场次懒分段（需要先人工指定切到哪一句）");
    let guard = 0;
    while (!seg && guard < 30) {
      guard += 1;
      segs = await readSegments(jobId);
      const lastEnd = segs.reduce((m, s) => Math.max(m, Number(s.endUnit) || 0), 0);
      const target = ranges.find((r) => Number(r.end) > lastEnd) || ranges[ranges.length - 1];
      const from = Math.max(lastEnd + 1, Number(target.start) || 1);
      if (from > Number(target.end)) break; // 原文已经切到底了
      const lastMax = segs.length ? Math.max(...segs.map((s) => parseSegIndex(s.index) || 0)) : 0;
      const nextIndex = segs.length ? Math.floor(lastMax + 1e-9) + 1 : 1;
      const task = cutTaskText({ from, header: target.header, nextIndex });
      const r = await runCycleStep(jobId, "segment", { task });
      steps.push({ step: "segment", ok: r.ok, error: r.result?.error || "" });
      if (!r.ok) return fail("segment", r.result?.error || "分段失败");
      const after = await readSegments(jobId);
      const added = after.length - segs.length;
      if (added > 1) {
        await logEvent(jobId, {
          type: "cycle", phase: "segment-overcut", segment: n, added,
          note: `本轮要求只切 1 段，实际切了 ${added} 段——程序照收（内容归 agent），但记录：切多了会让这一段之外的注意力被摊薄`,
        }).catch(() => {});
      }
      segs = after;
      seg = segs.find((s) => Number(s.index) === n);
    }
    if (!seg) return fail("segment", `分完只到第 ${segs.length} 段，还没有第 ${n} 段（先把前面的段做完）`);
  }
  segScene = String(seg?.scene || "");

  // ①-b0 台词归属按**当前**段边界对账（用户 2026-10-26 根本修复）：
  //   dialogue.json 是模型产物，分段重切后它不会自己更新；而下面 ①-b 只按"文件里有没有本段"跳过，
  //   于是归属永远停在旧分段上（job-071402：第 3 段的台词被写进了第 2 段）。这里在准备前先程序化搬正。
  {
    const rec = await reconcileDialogueOwners(jobId, { by: "cycle", reason: `准备第 ${n} 段前按当前分段对账` }).catch(() => null);
    if (rec?.moved?.length) steps.push({ step: "dialogue-owners", ok: true, moved: rec.moved.length });
  }

  // ①-b 台词归属：**程序建表**（用户 2026-11-05）。
  //   为什么不再调台词 agent：它是"整表重出"，而补一段就重出全片 → 模型重排段号/合并段/截断，
  //   实测三连败（82 处错位 → 第 6 段并进第 1 段、后面全空 → 无输出）。而归属在**剧本阶段已经定好**
  //   （script.json 的 dialogue beat 带 speaker，实测 51/51、77/77 无缺失），段归属也**可算**（句区间）。
  //   所以这里改成：程序按"剧本归属 + 原文句区间"重建整表；语义字段从旧表继承（不重采样）。
  {
    const built = await buildDialogueTable(jobId, { by: "cycle" })
      .catch((error) => ({ ok: false, error: String(error?.message || error) }));
    steps.push({
      step: "dialogue", ok: built.ok, lines: built.lines || 0,
      unassigned: Array.isArray(built.unassigned) ? built.unassigned.length : 0,
      duplicates: Array.isArray(built.duplicates) ? built.duplicates.length : 0,
      error: built.error || "",
    });
    if (!built.ok) return fail("dialogue", built.error);
    // **模型复核程序结论**（用户 2026-11-05：「应该由模型判断一遍程序的结果是否正确」，
    //   而且「程序不可能 100% 正确，修完也得留着这道校验」）：
    //   程序做了**不确定的判断**才触发——有 beat 定位不到，或有重复台词被去掉。
    //   程序算得干干净净就不花这次调用（"不可能每一步都记录"）。复核只写全局台账，不改台词表。
    const uncertain = (built.unassigned?.length || 0) + (built.duplicates?.length || 0);
    if (uncertain) {
      const verdict = await verifyProgramResult(jobId, {
        what: "台词表（程序按剧本归属 + 原文句区间建）",
        conclusion: `已入表 ${built.lines} 行 / 剧本对白 ${built.beats} 句；`
          + `定位不到 ${built.unassigned?.length || 0} 句、去掉重复 ${built.duplicates?.length || 0} 句。\n`
          + (built.unassigned || []).map((u) => `未定位｜${u.speaker ? `${u.speaker}：` : ""}${u.text}｜${u.reason}`).join("\n")
          + ((built.unassigned || []).length && (built.duplicates || []).length ? "\n" : "")
          + (built.duplicates || []).map((d) => `重复｜第 ${d.segment} 段｜${d.speaker ? `${d.speaker}：` : ""}${d.text}`).join("\n"),
        evidence: (built.segments || [])
          .flatMap((s) => s.lines.map((l) => `第 ${s.index} 段｜${l.speaker ? `${l.speaker}：` : ""}${l.text}`))
          .join("\n"),
        segment: n, ctx: { settings },
        onceKey: `dialogue-uncertain-${uncertain}`,
      }).catch(() => null);
      if (verdict?.agree === false) steps.push({ step: "recorder:verify", ok: true, problems: verdict.problems.length });
    }
  }
    // **台词覆盖率对账**（2026-10-28 实障）：剧本这一段里的对白必须都落到 dialogue.json。
    //   实测 job-d28414：剧本 51 条对白、dialogue.json 只有 12 条 → 成片几乎没台词。
    //   判据是**结构匹配**（这句原文在不在这段的句区间里、有没有出现在归属表里），不判台词好坏。
    //   **必须放在"这一段原来有没有行"的判断之外**：盘上 36 段都在、20 多段的 lines 是空数组，
    //   旧的"有行就跳过"会把缺台词全放过去。
    {
      const cov = await dialogueCoverage(jobId, n).catch(() => null);
      if (cov && cov.missing.length) {
        const markerRel = segmentRel(n, "_dialogue-cov.json");
        const sig = JSON.stringify({ expected: cov.expected, missing: cov.missing });
        const prevMarker = await readState(jobId, markerRel).catch(() => ({ ok: false }));
        const tried = prevMarker.ok && prevMarker.data?.sig === sig;
        if (tried) {
          // 同一批缺失已经补算过 → 不再重复烧调用（模型补不上就如实留着，等换分段/改剧本）。
          await logEvent(jobId, {
            type: "cycle", phase: "dialogue-missing-kept", segment: n,
            expected: cov.expected, missing: cov.missing.length,
            note: "这批对白上次已经补算过仍没落进归属表——不再重复；缺的句子如实记着",
          }).catch(() => {});
        } else {
          await writeState(jobId, markerRel, { sig, at: new Date().toISOString() }).catch(() => {});
          await logEvent(jobId, {
            type: "cycle", phase: "dialogue-missing", segment: n,
            expected: cov.expected, missing: cov.missing.slice(0, 12),
            note: `这段原文里有 ${cov.expected} 句对白，归属表只认了 ${cov.expected - cov.missing.length} 句——按剧本归属重算一次`,
          }).catch(() => {});
          // **补覆盖＝重算，不是重出**（2026-11-05）：台词表由程序按 script.json 归属 + 句区间重建；
          //   仍缺的多半是 beat 在原文里定位不到（改写/跨句），`buildDialogueTable` 会把它记进 unassigned 台账。
          const rebuilt = await buildDialogueTable(jobId, { by: "cycle:coverage" }).catch(() => null);
          const cov2 = await dialogueCoverage(jobId, n).catch(() => null);
          await logEvent(jobId, {
            type: "cycle", phase: "dialogue-coverage", segment: n, ok: Boolean(rebuilt?.ok),
            expected: cov.expected, missing: cov2 ? cov2.missing.length : -1,
            unassigned: Array.isArray(rebuilt?.unassigned) ? rebuilt.unassigned.length : -1,
            note: cov2 && cov2.missing.length
              ? `按剧本归属重算后本段仍缺 ${cov2.missing.length} 句（已如实记进问题台账，不替模型编台词）`
              : "重算后本段对白已全部覆盖",
          }).catch(() => {});
        }
      }
    }

  // ①-b2 一镜最多一个说话人（用户 2026-10-24 定）：H3 改成**按镜出片**后，限制单位从"段"变成"镜"。
  //   同一段里可以有多个说话人（分属不同镜）；只有"同一镜里出现两个说话人"才拦。
  //   台词没标镜号（shot 为空）时不在这里拦——由 enrich 落镜时再判（不猜镜号）。
  {
    const dlg = await readState(jobId, "dialogue.json").catch(() => ({ ok: false }));
    const row = dlg.ok && Array.isArray(dlg.data?.segments)
      ? dlg.data.segments.find((x) => Number(x.index) === n) : null;
    const lines = Array.isArray(row?.lines) ? row.lines.filter((l) => l && l.drop !== true) : [];
    const byShot = new Map();
    for (const l of lines) {
      const speaker = String(l.speaker || "").trim();
      const shot = Number(l.shot);
      if (!speaker || !Number.isInteger(shot) || shot < 1) continue;
      if (!byShot.has(shot)) byShot.set(shot, new Set());
      byShot.get(shot).add(speaker);
    }
    const badShots = [...byShot.entries()].filter(([, set]) => set.size > 1);
    if (badShots.length) {
      return fail("dialogue",
        `第 ${n} 段有 ${badShots.length} 个镜头里出现多个说话人（${badShots.map(([k, set]) => `第 ${k} 镜：${[...set].join("、")}`).join("；")}）`
        + `——用户 2026-10-24 定：**一镜最多一个说话人**（H3 逐镜出片，同一镜里多人对话会串脸/串口型）。`
        + `请把这几镜再拆开（或把说话人分到不同镜），再继续准备。`);
    }
  }

  // ②-前置 **白模建模提前开跑**（用户 2026-10-26："建模也是慢动作，应该有一路建模不停在跑"）：
  //   建模只依赖场景名与参考图，**不依赖本段内容** → 在内容链（表演/细化/质检）跑的同时并行建模，
  //   到 ④-0 再等它，别让 9–10 分钟的 Blender 挡在内容链后面。
  const sceneNameEarly = String(scene || seg.scene || "").trim();
  const spaceKeyEarly = sceneNameEarly ? safeName(sceneNameEarly, "scene") : "";
  let spacePromise = null;
  // **进入长步骤之前，先给下一段派活**（用户 2026-11-08）：建模/空间链在跑的时候程序不能干等，
  //   顺手把下一段的内容链（分段补切 → 表演方案）排进后台——它不依赖白模/机位，跟 Blender 不抢资源。
  if (!contentOnly) await nudgeNextContent(jobId, n).catch(() => {});
  if (!contentOnly && sceneNameEarly && !(await exists(jobId, `scene3d/${spaceKeyEarly}/space.json`))) {
    // .catch 兜底：前面任何一步提前 return 都不会留下"未处理的 rejection"。
    spacePromise = runCycleStep(jobId, "previs:space", { scene: sceneNameEarly })
      .catch((error) => ({ ok: false, result: { error: String(error?.message || error) } }));
    // **顺带预热下一个场景的建模前置 JSON**（用户 2026-11-16）：只做 JSON（清单/布局/规格），不起 Blender，
    //   这样等它被后面某段引用时，Blender 那一步直接就能开跑，不必再等前置。
    prewarmNextScenePrep(jobId, n, sceneNameEarly).catch(() => {});
  }

  // ② 表演方案（缺则跑）
  //   源头改过剧本（segments/<n>/source-stale.json 比 acting.md 新）→ 表演方案也按新原文重做。
  const actingRel = segmentRel(n, "acting.md");
  const actingSt = await fs.stat(stateFile(jobId, actingRel)).catch(() => null);
  const sourceSt = await fs.stat(stateFile(jobId, segmentRel(n, "source-stale.json"))).catch(() => null);
  const boundsSt = await fs.stat(stateFile(jobId, segmentRel(n, "_bounds.json"))).catch(() => null);
  const upActingMs = Math.max(sourceSt ? sourceSt.mtimeMs : 0, boundsSt ? boundsSt.mtimeMs : 0);
  const actingStale = Boolean(actingSt && upActingMs > actingSt.mtimeMs + 1000);
  if (!actingSt || actingStale) {
    const stopActing = await stopHere();
    if (stopActing) return stopActing;
    const r = await runCycleStep(jobId, "acting", { segment: n });
    steps.push({ step: "acting", ok: r.ok, stale: actingStale, error: r.result?.error || "" });
    if (!r.ok) return fail("acting", r.result?.error);
  }

  // ②-b **镜头设计（每段每镜拍什么）**（用户 2026-11-16 定：先定内容、再解机位；白模之前就能做）。
  //   产物 `segments/<n>/shotlist.json` 是**内容层**（景别/主体/画面/切点/帧数/运镜/why），不含坐标；
  //   机位由 previs:shots 在拍板后按内容 + 白模空间求解。失败**只记日志、不拦内容链**（下一轮会重试）。
  //   **时长对不上也要重排**（用户 2026-11-19 实障第 11/12 段）：镜头表按 10 秒排、段后来变成 13/15 秒，
  //   出片会被结构核对挡回（"旧镜头表不能硬出"），而这一环以前只看"文件在不在"→ 永远不重排、永远挡着。
  const shotlistSt = await fs.stat(stateFile(jobId, segmentRel(n, "shotlist.json"))).catch(() => null);
  // **段边界改过也要重排镜头设计**（用户 2026-11-29）：旧镜头表是按旧句区间设计的，
  //   边界一变（第 10 段 54–58 → 74–79）它就会继续按旧剧情排镜头。
  const shotlistStale = Boolean(shotlistSt && boundsSt && boundsSt.mtimeMs > shotlistSt.mtimeMs + 1000);
  if (!shotlistSt || shotlistStale || await shotlistDurationMismatch(jobId, n, seg)) {
    const stopShotlist = await stopHere();
    if (stopShotlist) return stopShotlist;
    // **整场连续设计再拆分**（用户 2026-11-29）：同场有 ≥2 段缺/旧镜头设计时，一次把这场排完，
    //   避免每段各调一次 agent（节奏/轴线也才连得上）。整场失败 → 回退按段，保证这一段照常推进。
    const wholeScene = await sceneShotlistPending(jobId, String(seg.scene || scene || "")) >= 2;
    let r = wholeScene
      ? await runCycleStep(jobId, "previs:shotlist", { scene: String(seg.scene || scene || "") })
        .catch((error) => ({ ok: false, result: { error: String(error?.message || error) } }))
      : null;
    if (!r || !r.ok) {
      if (wholeScene) {
        await logEvent(jobId, {
          type: "cycle", phase: "shotlist-scene-fallback", segment: n,
          error: String(r?.result?.error || r?.error || "").slice(0, 300),
          note: "整场镜头设计没成功：回退到按段设计这一段",
        }).catch(() => {});
      }
      r = await runCycleStep(jobId, "previs:shotlist", { segment: n })
        .catch((error) => ({ ok: false, result: { error: String(error?.message || error) } }));
    }
    steps.push({ step: "previs:shotlist", ok: r.ok, stale: shotlistStale, wholeScene, error: r.result?.error || "" });
    if (!r.ok) {
      await logEvent(jobId, {
        type: "cycle", phase: "shotlist-skip", segment: n,
        error: String(r.result?.error || "").slice(0, 300),
        note: "镜头设计这一步没成功：只记日志，内容链照常继续（下一轮会重试；previs:shots 会按旧口径跑这一段）",
      }).catch(() => {});
    }
  }

  // **内容链完成的标记**（完整准备与只跑内容链都写）：分段/表演已按当前边界备好。
  //   备料泵与"顺手预取下一段"看到标记且材料没变，就不再重复排队——
  //   （以前只有 contentOnly 写，第一条推进段走完整链时永远没标记，备料泵每 30 秒把它重新排一遍）。
  await writeState(jobId, segmentRel(n, "content-ready.json"), {
    startUnit: Number(seg.startUnit), endUnit: Number(seg.endUnit), scene: String(seg.scene || ""),
    actingSig: await fileContentSig(stateFile(jobId, segmentRel(n, "acting.md"))),
    focus: Number(focus) || null, at: new Date().toISOString(),
  }).catch(() => {});

  // **内容链到此为止**（后台预取用）：白模/空间/机位等本段真的推进到那一步再排，
  //   这样"正在建模的那一段"不会被后面段的白模/空间拆解抢走算力（用户 2026-11-05 的教训）。
  if (contentOnly) {
    // **一路接一路**（用户 2026-11-08「当一个 agent 的活干完之后就继续分配给其他 agent 用」）：
    //   本段内容链跑完，当前推进段还在长步骤里 → 紧接着排下一段的内容链，始终保持 1 路在跑，
    //   不把建模这十几分钟的 LLM 槽位空着；仍然只跑内容链，不碰白模/机位。
    if (Number(focus) > 0) await nudgeNextContent(jobId, n, Number(focus)).catch(() => {});
    await logEvent(jobId, {
      type: "cycle", phase: "content-ahead-done", segment: n, focus: Number(focus) || null,
      note: `第 ${n} 段内容链先跑完（分段/表演）；白模与机位等第 ${focus ?? "当前"} 段准备完再排——不抢 Blender`,
    }).catch(() => {});
    return {
      ok: true, segment: n, stage: "content-ready", deferred: true, steps,
      note: `第 ${n} 段内容链已就绪（分段/表演）；白模与机位等第 ${focus ?? "当前"} 段准备完再排`,
    };
  }

  // ③ 段内细化**不再提前写提示词**（用户 2026-10-27「能合的合掉」）：
  //   预演路线里，提示词的最终写端是 `previs:video`（它要绑 `<Video 1>`、按镜头表/走位重写整份），
  //   原来这里先跑一次 enrich 写一份、⑤.5 再整份覆盖——多花 2 次调用（选图 + 正文）和 1 次质检，产物一个字都不留。
  //   现在只在 ⑤.5「预演写提示词失败且本段彻底没有提示词」时才退回 enrich 兜底。

  // ④-0 空间/白模先过一遍（用户 2026-10-26：镜头计划只依赖原文/段表/机位/站位，**不依赖提示词**）：
  //   把"建模 + 白模确认"提到质检之前，紧接着就能把排镜头（十几分钟级）与质检**并行**开跑。
  // **以段表里的场景为准**（用户 2026-11-19 实障：第 18/19/20/22 段被按「停尸场拆解间」排镜头，
  //   报"本场没有第 18 段"并连续失败 3 次封 30 分钟）。批量入队时旧代码把整批的 scene 统一取成
  //   min(段号) 那一段的场景，跨场批次就会把后面场景的段也塞进第一个场景。
  //   调用方传进来的 scene 只在段表这一行缺场景时才用。
  const segSceneName = String(seg.scene || "").trim();
  const sceneName = segSceneName || String(scene || "").trim();
  if (scene && segSceneName && scene !== segSceneName) {
    await logEvent(jobId, {
      type: "cycle", phase: "scene-override", segment: n, scene: segSceneName, passed: scene,
      note: `入队时带的场景「${scene}」与段表「${segSceneName}」不一致，以段表为准`,
    }).catch(() => {});
  }
  if (!sceneName) return fail("previs", "本段没有 scene（段表字段为空）");
  const key = safeName(sceneName, "scene");
  {
    const stopPrevis = await stopHere();
    if (stopPrevis) return stopPrevis;
  }
  if (spacePromise) {
    const r = await spacePromise;
    steps.push({ step: "previs:space", ok: r.ok, error: r.result?.error || "" });
    if (!r.ok) return fail("previs:space", r.result?.error);
  } else if (!(await exists(jobId, `scene3d/${key}/space.json`))) {
    const r = await runCycleStep(jobId, "previs:space", { scene: sceneName });
    steps.push({ step: "previs:space", ok: r.ok, error: r.result?.error || "" });
    if (!r.ok) return fail("previs:space", r.result?.error);
  }
  // 预演视频必须有：渲视频要先"拍板"用哪套镜头方案；准备阶段没有人拍板 →
  //   autoPick 只取评审 agent 的 recommended（评审没推荐才退成第 1 套），并在卡上写明用哪套、可驳回换。
  //   另外渲视频需要**白模**（scene3d/<场景>/_spec.json）；没有就先建模（silent：不单独弹白模卡）。
  let previsVideo = await findPrevisVideo(jobId, sceneName, n);
  if (!previsVideo && !(await exists(jobId, "scenes-approval.json"))) {
    const r = await runCycleStep(jobId, "previs:scenes", {});
    steps.push({ step: "previs:scenes", ok: r.ok, error: r.result?.error || "" });
    if (!r.ok) return fail("previs:scenes", r.result?.error);
  }
  // **本段场景必须有参考图**：没有就停在这里要图（用户 2026-10-21 定：参考图一律由用户提供，不自动编图）。
  //   不能往下跑——没图的场景建模只能瞎编，用户看到的会是"又一个凭空地点"。
  if (!previsVideo) {
    const appr = await readState(jobId, "scenes-approval.json").catch(() => ({ ok: false }));
    const rows = appr.ok && Array.isArray(appr.data?.scenes) ? appr.data.scenes : [];
    const mine = rows.find((x) => String(x?.name || "").trim() === sceneName);
    if (!mine || !String(mine.image || "").trim()) {
      return fail("previs:scenes",
        `本段场景「${sceneName}」没有参考图：请上传该场景的图（要看清空间结构 / 光线 / 材质），上传后我再继续准备本段。`
        + (rows.length ? `（当前场景表里有：${rows.map((x) => `${x.name}${String(x.image || "").trim() ? "✓" : "✗缺图"}`).join("、")}）` : ""));
    }
  }
  // 白模这一步**每次都过一遍**（已有产物时是"直接复用"，几乎不花时间）：作用是保证"白模卡"一定存在且是最新的，
  //   人确认过的空间才允许往下排镜头（用户 2026-10-23：「3D 模型那都没确认，直接给我谈草稿出片机位去了」）。
  if (!previsVideo) {
    // **同场景已有建模在跑 → 不再提交**（用户 2026-11-16）：以前每轮都重提一次，日志刷满
    //   `previs/model-skip already-running`，实际什么都没干（纯空转）。这里在调用工序**之前**先查
    //   同场景的 running 任务——有就直接把"等它"作为本步结果返回，既不提交、也不打 model-skip。
    const runningModels = await listTasks(jobId, { kind: "previs:model", status: "running" }).catch(() => []);
    const sameSceneTask = runningModels.find((t) => String(t?.meta?.scene || "").trim() === sceneName);
    if (sameSceneTask) {
      // 节流：总控约 20 秒来一次，同一 scene 10 分钟内只记一条（只说明"在等哪条任务"）。
      const logKey = `${jobId}|${sceneName}`;
      if (Date.now() - (AWAIT_MODEL_LOG.get(logKey) || 0) >= AWAIT_MODEL_LOG_GAP_MS) {
        AWAIT_MODEL_LOG.set(logKey, Date.now());
        await logEvent(jobId, {
          type: "cycle", phase: "await-model-task", segment: n, scene: sceneName, taskId: sameSceneTask.id,
          note: "同场景建模在跑，等它完成（不再重复提交）",
        }).catch(() => {});
      }
      steps.push({ step: "previs:model", ok: true, waiting: true, taskId: sameSceneTask.id, reusedTask: true });
      // **等待期照样"填空"**（用户 2026-11-16）：以前这条早退分支直接 return，
      //   而总控每 ~20 秒走的就是这条——结果"切下一段/选图/排下一场建模"只在提交那一次跑过，
      //   整个建模期剩下的时间又变成空转。这里把四个 nudge 也带上（它们都幂等、各自有节流）。
      await prefetchNextSegment(jobId, n, steps).catch(() => {});
      await nudgeNextContent(jobId, n).catch(() => {});
      await nudgeNextRefs(jobId, n, settings).catch(() => {});
      await nudgeNextScenes(jobId, n).catch(() => {});
      return {
        ok: true, segment: n, stage: "previs:model", waiting: true, taskId: sameSceneTask.id,
        steps, note: `「${sceneName}」建模还在后台跑（${sameSceneTask.id}）：等它完成，不再重复提交`,
      };
    }
    // **异步建模**（用户 2026-10-24 定：长步骤不能把总控卡住）：提交后台立刻返回，
    //   总控先去干别的；下一轮再 prepare 本段时再看结果（完成/失败都有记录）。
    const r = await runCycleStep(jobId, "previs:model", { scene: sceneName, toolArgs: { async: true } });
    steps.push({
      step: "previs:model", ok: r.ok, error: r.result?.error || "",
      taskId: r.result?.taskId || "", waiting: r.result?.waiting === true,
    });
    if (!r.ok) return fail("previs:model", r.result?.error);
    if (r.result?.waiting === true) {
      await logEvent(jobId, {
        type: "cycle", phase: "await-model-task", segment: n, scene: sceneName,
        taskId: r.result?.taskId || "",
        note: "建模已提交后台：先做别的，完成后再 prepare 本段（不空等）",
      }).catch(() => {});
      // **建模等待期也算准备时间**（用户 2026-11-09：「切第二段不算吗？一段一段的切啊」）：
      //   以前这段是直接 return 的，而"顺手切下一段"是在函数末尾——建模这十几分钟里，
      //   段表里永远只有当前这一段，后面的内容链无段可准备。这里先切出下一段（只切 1 段），
      //   再让后台队列去跑它的内容链（表演方案）；白模/机位仍然不抢。
      await prefetchNextSegment(jobId, n, steps).catch(() => {});
      // **别的场景也别闲着**（用户 2026-11-08）：「如果 mac 端空闲可以让他去建模后面的场景」。
      await nudgeNextContent(jobId, n).catch(() => {});
      // **这段等待时间先给后续段选图**（用户 2026-11-16）：选图不依赖机位/白模，不必等出片前才做。
      await nudgeNextRefs(jobId, n, settings).catch(() => {});
      await nudgeNextScenes(jobId, n).catch(() => {});
      return {
        ok: true, segment: n, stage: "previs:model", waiting: true, taskId: r.result?.taskId || "",
        steps, note: "「" + sceneName + "」建模在后台跑：先做别的能做的，完成后再 prepare 本段",
      };
    }
    const gatesNow = (await listGates(jobId).catch(() => ({ gates: [] }))).gates || [];
    const pendingModel = gatesNow.find((g) => g.step === "previs_model" && g.status === "pending");
    if (pendingModel) {
      await logEvent(jobId, {
        type: "cycle", phase: "await-model", segment: n, scene: sceneName,
        gateId: pendingModel.gateId,
        note: "白模已出，停下等人工确认（通过后会自动继续本段准备：排镜头 → 预演视频 → 本段确认包）",
      }).catch(() => {});
      return { ok: true, segment: n, stage: "previs:model", steps, gate: pendingModel, note: "白模已出，等确认后再排镜头/出预演" };
    }
  }

  // **新人物确认卡**（用户 2026-11-08）：这一段第一次出现的角色，一人一张（参考图机位截图，不额外渲图）。
  await ensureCharacterCards(jobId, n, sceneName).catch(() => {});

  // ④-1 镜头计划/预演视频（只依赖原文/段表/机位/站位/白模）：这里起跑后不等，到写提示词之前再收结果（⑤）。
  //   shotsStarted＝本段已经起过排镜头：后面的"过期重渲"不再重复起第二次（互斥锁本身也会拒绝）。
  const shotsReason = (await previsShotsStale(jobId, n, sceneName, previsVideo))
    ? (previsVideo ? "stale" : "missing")
    : "";
  let shotsStarted = false;
  let shotsPromise = null;
  if (shotsReason) {
    shotsStarted = true;
    // .catch 兜底：万一后面质检失败提前 return，也不留一个"未处理的 rejection"。
    shotsPromise = runCycleStep(jobId, "previs:shots", {
      scene: sceneName, segment: n, toolArgs: { autoPick: true, render: true },
    }).catch((error) => ({ ok: false, result: { error: String(error?.message || error) } }));
  }

  // ④ 提示词质检**挪到提示词最后定稿之后**（用户 2026-10-27「步骤太碎，能合就合」）：
  //   原来在排镜头之前就检一次，而排完镜头⑤.5会请 previs:video **整份重写**提示词——
  //   检的那份随即被覆盖，等于白检一次（实测 job-80e440：qc:segment 31 次、qc-reuse 0 次，
  //   指纹机制因为"检完又被重写"从来没命中）。现在只在**最终提示词**上检一次，见 ⑤.6。

  // ⑤ 收镜头计划/预演视频的结果（④-1 已经起跑；这里才等它）
  if (shotsPromise) {
    const r = await shotsPromise;
    steps.push({ step: "previs:shots", ok: r.ok, parallel: true, error: r.result?.error || "" });
    if (!r.ok) return fail("previs:shots", r.result?.error);
    if (shotsReason === "stale") {
      await logEvent(jobId, {
        type: "cycle", phase: "previs-rerender", segment: n, scene: sceneName,
        note: "整场镜头计划比本段预演视频新 → 已按新计划重派生并重渲预演视频（与质检并行跑完）",
      }).catch(() => {});
    }
  }
  previsVideo = await findPrevisVideo(jobId, sceneName, n);
  if (!previsVideo) return fail("previs:video", "预演视频没找到（scene3d/<场景>/video/seg-N-*.mp4）——先渲出预演视频再确认");

  // ⑤.3 **段内动作**（用户 2026-11-13：「先接入工作台，看看真正运行过程中的需求」）：
  //   走位表(blocking) → Kimodo 生成 → 重定向成**原地**动作库（scene3d/<场景>/motion/seg-N/）。
  //   非拦路：失败只记进 steps，不影响本段继续出预演/写提示词；走位表没变时命中缓存、几乎不花时间。
  {
    const stopMotion = await stopHere();
    if (!stopMotion) {
      const m = await runSegmentMotion({ jobId, scene: sceneName, segment: n })
        .catch((error) => ({ ok: false, error: String(error?.message || error) }));
      steps.push({
        step: "previs:motion", ok: m.ok === true, cached: m.cached === true,
        spans: Array.isArray(m.spans) ? m.spans.length : 0,
        failed: m.failed || 0,
        note: m.note || "", error: m.error || "",
      });
    }
  }

  // ⑤.4 本段镜头表变了 → 本段预演视频过期（用户 2026-10-24 定的依赖链）：
  //   镜头表 → 预演视频 → 提示词 → 草稿/正片。
  //   **只比本段镜头表的 mtime**（用户 2026-10-25："只是受到影响的下游产物"）：整场重排时，
  //   内容没变的段不会被重写（previsShots 逐字比对后跳过），所以这里也就不用 plan.at 判——
  //   否则同场里没改的段会被"重排"带着一起白重出。
  //   shotsStarted＝本段已在 ④-1 起过排镜头（并已收结果），这里不再起第二次。
  if (!shotsStarted && previsVideo) {
    const shotsSt = await fs.stat(stateFile(jobId, `scene3d/${key}/shots-${n}.json`)).catch(() => null);
    const videoSt = await fs.stat(stateFile(jobId, previsVideo)).catch(() => null);
    // 源头改剧本也算上游（用户 2026-10-25）：被改句子覆盖的段，预演要按新原文重排/重渲。
    const srcSt = await fs.stat(stateFile(jobId, segmentRel(n, "source-stale.json"))).catch(() => null);
    const boundsSt2 = await fs.stat(stateFile(jobId, segmentRel(n, "_bounds.json"))).catch(() => null);
    const upMs = Math.max(shotsSt ? shotsSt.mtimeMs : 0, srcSt ? srcSt.mtimeMs : 0, boundsSt2 ? boundsSt2.mtimeMs : 0);
    if (upMs > 0 && videoSt && upMs > videoSt.mtimeMs + 1000) {
      const r = await runCycleStep(jobId, "previs:shots", {
        scene: sceneName, segment: n, toolArgs: { autoPick: true, render: true },
      });
      steps.push({ step: "previs:shots", ok: r.ok, error: r.result?.error || "", rerender: true });
      if (!r.ok) return fail("previs:shots", r.result?.error);
      previsVideo = await findPrevisVideo(jobId, sceneName, n);
      await logEvent(jobId, {
        type: "cycle", phase: "previs-rerender", segment: n, scene: sceneName,
        note: "整场镜头计划比本段预演视频新 → 已按新计划重派生并重渲预演视频",
      }).catch(() => {});
    }
  }

  // ⑤.4b **人物位置关系图**（用户 2026-10-26）：特写里环境被遮住，H3 会猜人物在第几排/头朝哪 →
  //   用该场景全景白模/深度当画布合成一张"人物在空间里的位置与朝向"，作为参考图喂给出片。
  //   新生成时补进 refs.json，并**强制重写提示词**（否则提示词里没有这个 <Picture N>）。
  let refsChanged = false;
  {
    const stopMap = await stopHere();
    if (stopMap) return stopMap;
    const map = await ensurePositionMap(jobId, n, { scene: sceneName, settings }).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (map?.ok) {
      // **幂等**：不管这次是新生还是复用，只要 refs.json 里没有这条就补上（补了就要重写提示词）。
      let added = false;
      await updateState(jobId, segmentRel(n, SEG.refs), (data) => {
        const list = Array.isArray(data?.refs) ? data.refs : [];
        if (!list.some((r) => String(r?.file || "") === map.rel)) {
          list.push({
            type: "file", name: "人物位置关系图", file: map.rel,
            usage: `出片参考图 ${list.length + 1}（与提示词 <Picture ${list.length + 1}> 对应）：人物在场景中的位置与朝向`,
          });
          added = true;
        }
        return data;
      }).catch(() => null);
      if (added) refsChanged = true;
      steps.push({ step: "position-map", ok: true, reused: map.reused === true, addedRef: added, file: map.rel });
    } else if (map?.error) {
      steps.push({ step: "position-map", ok: false, error: map.error });
      await logEvent(jobId, { type: "cycle", phase: "position-map-fail", segment: n, error: map.error }).catch(() => {});
      // **没有可用位置图 → 把 refs 里指向它的条目删掉**：否则提示词里的 <Picture N> 会对不上可用图张数，
      //   出片必被拒、qc 还会继续判"没问题"（用户 2026-11-12 实障）。
      const staleRel = `segments/${n}/position-map.png`;
      let removedStale = false;
      await updateState(jobId, segmentRel(n, SEG.refs), (data) => {
        const list = Array.isArray(data?.refs) ? data.refs : [];
        const kept = list.filter((r) => String(r?.file || "") !== staleRel);
        if (kept.length !== list.length) { data.refs = kept; removedStale = true; }
        return data;
      }).catch(() => null);
      if (removedStale) refsChanged = true;
    }
  }

  // ⑤.5 出片提示词**必须晚于预演视频**：提示词里要绑 `<Video 1>`（机位顺序/走位以预演为准）。
  //   准备阶段 ③ 可能先跑了 enrich（那时还没渲预演），那份提示词里没有 `<Video 1>` → 出片时模型拿不到运动参考，
  //   人物朝向/动作只能自己猜（用户 2026-10-24：第 3 段"坐起又躺回"时人物朝向瞬间翻转）。
  //   只在"提示词不存在 / 比预演视频旧"时补跑；失败不中止（已有提示词仍可出片，照实记进 steps）。
  {
    const stopPrompt = await stopHere();
    if (stopPrompt) return stopPrompt;
    // 台词先对账（用户 2026-11-24）：表演方案里写了台词、台词表里没有 → 不许往下写提示词（否则成片无声无口型）。
    const dlgGap = await actingDialogueGap(jobId, n).catch(() => ({ ok: true, gap: [] }));
    if (!dlgGap.ok) {
      await logEvent(jobId, {
        type: "cycle", phase: "dialogue-gap", segment: n, gap: dlgGap.gap,
        note: `${dlgGap.reason}：${dlgGap.gap.join(" / ")}`,
      }).catch(() => {});
      return fail("dialogue", `${dlgGap.reason}：${dlgGap.gap.join(" / ")}——先把这些台词补进台词来源（story.txt 的「说话人：台词」行或 script.json 的 dialogue beat），再写提示词`);
    }
    if (Array.isArray(dlgGap.gap) && dlgGap.gap.length) {
      await logEvent(jobId, {
        type: "cycle", phase: "dialogue-gap-minor", segment: n, gap: dlgGap.gap,
        note: "acting.md 里少量引用没匹配到台词表（可能是道具/场景名的引号）——只记事实，不阻断",
      }).catch(() => {});
    }
    const promptRel = segmentRel(n, SEG.prompt);
    const stVideo = await fs.stat(stateFile(jobId, previsVideo)).catch(() => null);
    const stPrompt = await fs.stat(stateFile(jobId, promptRel)).catch(() => null);
    // 提示词的上游是**镜头表 + 预演视频**（用户 2026-10-25）：只比视频会漏掉"镜头表改了、视频还没重渲"。
    const shotsSt = await fs.stat(stateFile(jobId, `scene3d/${safeName(sceneName, "scene")}/shots-${n}.json`)).catch(() => null);
    // 源头改剧本（story.txt 的句子被改写）也算提示词上游：按新原文重写提示词，否则会把旧描写再写一遍。
    const srcSt = await fs.stat(stateFile(jobId, segmentRel(n, "source-stale.json"))).catch(() => null);
    const boundsSt3 = await fs.stat(stateFile(jobId, segmentRel(n, "_bounds.json"))).catch(() => null);
    const upMs = Math.max(stVideo ? stVideo.mtimeMs : 0, shotsSt ? shotsSt.mtimeMs : 0, srcSt ? srcSt.mtimeMs : 0, boundsSt3 ? boundsSt3.mtimeMs : 0);
    // **成片质检要求改提示词**（segments/<n>/rerender.json，needed 且未消费、且不比提示词旧）：也算"提示词过期"。
    //   草稿档与正片档都走这条恢复路径（重写提示词 → 重出草稿 → 通过后重出正片）。
    const fixTier = await livePromptFix(jobId, n);
    const qcFixNeeded = fixTier !== "";
    if (refsChanged || qcFixNeeded || (upMs > 0 && (!stPrompt || stPrompt.mtimeMs < upMs))) {
      let r = await runCycleStep(jobId, "previs:video", { scene: sceneName, segment: n });
      // 写提示词要串行跑 4 个 agent（8–10 分钟），期间并行的"镜头方案/整场补齐"可能重排镜头表 →
      //   旧逻辑直接把整份产物作废、甩给下一轮（实测白写 2 次、各 8–10 分钟）。这里**自动按新表重试一次**。
      if (!r.ok && /镜头表.*变了|abort-stale-snapshot/.test(String(r.result?.error || ""))) {
        await logEvent(jobId, {
          type: "cycle", phase: "prompt-stale-retry", segment: n, scene: sceneName,
          note: "写提示词期间镜头表被重排 → 自动按新镜头表重试一次（不把这次白写甩给下一轮）",
        }).catch(() => {});
        await new Promise((resolve) => setTimeout(resolve, 3000));
        r = await runCycleStep(jobId, "previs:video", { scene: sceneName, segment: n });
        steps.push({ step: "previs:video", ok: r.ok, retry: true, error: r.result?.error || "" });
      } else {
        steps.push({ step: "previs:video", ok: r.ok, error: r.result?.error || "" });
      }
      await logEvent(jobId, {
        type: "cycle", phase: r.ok ? "prompt-after-previs" : "prompt-after-previs-failed", segment: n, scene: sceneName,
        note: r.ok
          ? "预演视频比提示词新 → 按预演重写本段提示词（绑 <Video 1>），保证机位/走位与预演同一套"
          : `预演视频比提示词新，但重写提示词失败：${String(r.result?.error || "未知原因").slice(0, 200)}`,
      }).catch(() => {});
    }
    // **兜底**（用户 2026-10-27：提示词只写一次，但不许因此没提示词）：
    //   预演路线没写出提示词、而本段**彻底没有**提示词 → 才退回 enrich 写一次；
    //   已有旧提示词的保留（不覆盖人确认过的内容）。
    if (!(await exists(jobId, segmentRel(n, SEG.prompt)))) {
      const e = await runCycleStep(jobId, "enrich", { segment: n });
      steps.push({ step: "enrich", ok: e.ok, fallback: true, error: e.result?.error || "" });
      if (!e.ok) return fail("enrich", e.result?.error);
      await logEvent(jobId, {
        type: "cycle", phase: "prompt-fallback-enrich", segment: n, scene: sceneName,
        note: "预演路线没写出提示词、且本段没有提示词 → 退回 enrich 写一次兜底",
      }).catch(() => {});
    }
  }

  // ⑤.6 提示词质检（**在最终提示词上跑一次**；只检不阻断）
  //   **不阻断**（用户 2026-10-27：「剧情是确定的，画面不对只该改这一段的提示词；这一段不该牵连后面的段——
  //   那这时质检就没意义了，直接跑草稿，比质检还快」）：这里只如实记录结论，照样出确认包；
  //   真正的把关交给草稿成片的 `qc:video`（它看的是画面）。
  let qc = null;
  {
    const stopQc = await stopHere();
    if (stopQc) return stopQc;
    const fp = await segmentQcFingerprint(jobId, n);
    const cached = await readState(jobId, `qc-reuse/seg-${n}.json`).catch(() => ({ ok: false }));
    const cachedStatus = String(cached.ok ? cached.data?.status : "");
    if (cached.ok && cached.data?.fp === fp && (cachedStatus === "pass" || cachedStatus === "fixed")) {
      // 材料没变：沿用上次结论，不再调模型（终检只跑一轮）。
      qc = { ok: true, result: { status: cachedStatus, summary: "材料没变，沿用上次质检结论（qc-reuse）" } };
      steps.push({ step: "qc:segment", ok: true, status: cachedStatus, reused: true });
      await logEvent(jobId, {
        type: "cycle", phase: "qc-reuse", segment: n, status: cachedStatus,
        note: "材料指纹与上次一致（prompt/refs/段边界都没变）→ 不重复质检",
      }).catch(() => {});
    } else {
      qc = await runCycleStep(jobId, "qc:segment", { segment: n });
      steps.push({ step: "qc:segment", ok: qc.ok, status: qc.result?.status, error: qc.result?.error || "" });
      const st = String(qc.result?.status || "");
      if (qc.ok && (st === "pass" || st === "fixed")) {
        await writeState(jobId, `qc-reuse/seg-${n}.json`, { fp, status: st, at: new Date().toISOString() }).catch(() => {});
      }
    }
  }
  const qcStatus = String(qc.result?.status || "");
  if (!qc.ok || (qcStatus && qcStatus !== "pass" && qcStatus !== "fixed")) {
    await logEvent(jobId, {
      type: "cycle", phase: "qc-nonblock", segment: n, ok: qc.ok, status: qcStatus,
      note: qc.ok
        ? `提示词质检判「${qcStatus}」：${String(qc.result?.summary || "").slice(0, 200)}——不阻断，交给草稿成片质检`
        : `提示词质检调用失败：${String(qc.result?.error || "未知原因").slice(0, 200)}——不阻断，交给草稿成片质检`,
    }).catch(() => {});
  }

  // ⑥ 汇总确认包（一张卡）
  {
    const stopCard = await stopHere();
    if (stopCard) return stopCard;
  }
  const prompt = await readTextState(jobId, segmentRel(n, SEG.prompt));
  const refsRes = await readState(jobId, segmentRel(n, SEG.refs)).catch(() => ({ ok: false }));
  const refs = refsRes.ok && Array.isArray(refsRes.data?.refs) ? refsRes.data.refs : [];
  const shots = await readState(jobId, `scene3d/${key}/shots-${n}.json`).catch(() => ({ ok: false }));
  const shotList = shots.ok && Array.isArray(shots.data?.shots) ? shots.data.shots : [];
  // 镜头设计（用户 2026-11-16 定：白模之前先定"这一段每镜拍什么"）：内容层，落 segments/<n>/shotlist.json。
  //   放进确认包＝人能直接看到"这一段每镜拍什么"，不用去翻 shotplan。
  const shotlistDoc = await readState(jobId, segmentRel(n, "shotlist.json")).catch(() => ({ ok: false }));
  const shotlistShots = shotlistDoc.ok && Array.isArray(shotlistDoc.data?.shots) ? shotlistDoc.data.shots : [];
  const shotlistLines = shotlistShots.map((s, i) => `- 第 ${i + 1} 镜（${s?.shotSize || "?"}｜${Number(s?.frames) || "?"} 帧）主体：${s?.subject || "?"}`
    + `${s?.subjectAction ? `（${s.subjectAction}）` : ""}${s?.move && s.move !== "none" ? `｜运镜 ${s.move}` : ""}\n`
    + `  画面：${s?.content || "?"}\n  切点：${s?.cutAt || "?"}｜为什么：${s?.why || "?"}`).join("\n");
  const picked = shots.ok && shots.data?.picked != null ? Number(shots.data.picked) : null;
  const recommended = shots.ok ? Number(shots.data?.review?.recommended) : NaN;
  const reg = await getSceneRegistry(jobId, sceneName).catch(() => null);
  const cams = reg?.cameras || [];
  const slots = reg?.slots || [];
  // 白模质检（模型看图给的结论）——准备包里如实列一行：用户 2026-10-28 问"建模到底有没有质检"。
  //   质检是**模型看图**给的，可能有误判，所以同时给出原始文件位置，便于人直接对照白模图核。
  const wmQc = await readState(jobId, `scene3d/${key}/qc.json`).catch(() => ({ ok: false }));
  const wmScore = wmQc.ok ? Number(wmQc.data?.score) : NaN;
  const wmIssues = wmQc.ok && Array.isArray(wmQc.data?.issues) ? wmQc.data.issues : [];
  const wmQcLine = Number.isFinite(wmScore)
    ? `${wmScore}/100${wmIssues.length ? `，问题 ${wmIssues.length} 条：${wmIssues.slice(0, 3).map((x) => String(x?.item || x?.fix || "")).filter(Boolean).join("；")}` : ""}（明细 scene3d/${key}/qc.json；结论是模型看图给的，会有误判）`
    : "没有质检结论（scene3d/" + key + "/qc.json 不存在）";

  const refLines = refs.map((r, i) => `${i + 1}. ${r?.name || "?"}（${r?.type || "?"}）${r?.file ? ` → ${r.file}` : ""}`).join("\n");
  const camLines = cams.map((c) => `- ${c.id}｜${c.lens || "?"}mm｜${c.desc || ""}`).join("\n");
  const slotLines = slots.map((s) => `- ${s.id}｜${s.occupant || "（空）"}｜${s.facing || ""}`).join("\n");
  // **每镜几何上能看见什么**（用户 2026-10-25）：由"你给的参考图"建出来的 space.json + 这一镜机位算的纯几何结果，
  //   放进确认包就是为了让人一眼看出"这段文字里写的背景，这几镜根本装不进画面"。
  const visLines = shotList.map((s, i) => {
    const lens = s?.cameraDef?.lens ? `${s.cameraDef.lens}mm` : "焦距未写";
    if (!Array.isArray(s?.visible)) return `- 第 ${i + 1} 镜（${lens}）：（这一镜还没做视锥盘点）`;
    const v = s.visible;
    return `- 第 ${i + 1} 镜（${lens}）：${v.length ? visibleLine(v) : "（几何上没有体量进画面：贴近主体或对着空处）"}`;
  }).join("\n");
  const explain = [
    `第 ${n} 段「${seg.title || ""}」准备完毕：场景「${sceneName}」，句区间 ${seg.startUnit}–${seg.endUnit}，${seg.estSeconds || "?"} 秒。`,
    "",
    `【参考图（顺序＝<Picture N>）】\n${refLines || "（没有）"}`,
    "",
    `【镜头方案】3D 预演镜头表：${shotList.length} 镜（机位/景别/运镜以它为准）`
      + (picked != null
        ? (shotlistShots.length
          // 镜头设计已定稿：没有"选哪套拍法"的问题（不经过评审/拍板）。
          ? "\n预演视频按已定稿的镜头设计渲（内容只有一份，不走评审选套）。"
          : `\n预演视频＝第 ${picked} 套方案${Number.isInteger(recommended) ? `（评审推荐第 ${recommended} 套）` : "（评审没给推荐，程序先取第 1 套）"}——不同意就在批注里说换哪套，不用重排。`)
        : ""),
    "",
    `【镜头设计（先定的内容层：这一段每镜拍什么）】\n${shotlistLines || "（没有 shotlist：本段按旧口径由分镜师整场排，机位同样由程序解）"}`,
    "",
    `【机位/站位】\n${camLines || "（没有机位契约）"}${slotLines ? `\n${slotLines}` : ""}`,
    "",
    `【每镜几何上能看见的体量（用你给的参考图建的模型 + 这一镜的机位算出来的；看不见的背景写不进画面）】\n${visLines || "（没有镜头表）"}`,
    "",
    `【质检】${qcStatus || "pass"}`,
    "",
    `【白模质检】${wmQcLine}`,
    "",
    `【提示词】\n${excerpt(prompt.text)}`,
    "",
    "（通过＝按这份提示词/参考图/预演出草稿；要求改＝把你的批注带回去重做本段；驳回＝停下等你说方向。）",
  ].join("\n");

  const artifacts = [
    { kind: "file", path: segmentRel(n, SEG.prompt), name: "提示词" },
    { kind: "file", path: segmentRel(n, SEG.refs), name: "参考图清单" },
    ...(shotlistShots.length ? [{ kind: "file", path: segmentRel(n, "shotlist.json"), name: "镜头设计（每镜拍什么）" }] : []),
    { kind: "video", path: previsVideo, name: `3D 预演（第 ${n} 段）` },
    ...refs.filter((r) => r?.file).map((r) => ({ kind: "image", path: String(r.file), name: String(r.name || "") })),
  ];
  const gate = await raiseGate(jobId, {
    step: "segment-ready", scope: `seg-${n}`, artifacts, explain, cycle: true,
  });
  const auto = gate?.autoApproved === true;
  await logEvent(jobId, {
    type: "cycle", phase: auto ? "ready-auto" : "ready", segment: n, scene: sceneName, gateId: gate?.gate?.gateId || "",
    shots: shotList.length, refs: refs.length, qc: qcStatus, video: previsVideo,
    note: auto
      ? `第 ${n} 段准备完毕：夜间全自动测试开关开着，确认卡已**自动通过**（不停人等）`
      : `第 ${n} 段准备完毕：已建一张确认包（分段/细化/质检/机位/预演都跑完了）`,
  }).catch(() => {});
  // 提前量（用户 2026-10-26）：本段准备完，顺手把**下一段**切出来（只切 1 段，不跑后续准备）。
  //   放在建卡之后：卡先弹出来给人看，切段失败也不影响本段结论（只记 steps/日志）。
  await prefetchNextSegment(jobId, n, steps).catch((error) => {
    steps.push({ step: "segment", prefetch: true, ok: false, error: String(error?.message || error) });
  });
  // **一段准备完 → 叫醒总控**（用户 2026-11-06 报障）：准备链不是后台任务，跑完不触发 onTaskDone；
  //   不叫醒的话，总控在等别段渲染时会一直冻着，空闲节点也派不出草稿。放在切下一段之后，唤醒时能看到新段。
  await requestWake(jobId, `segment-ready:${n}`).catch(() => {});
  return { ok: true, segment: n, gate: gate?.gate || null, autoApproved: auto, steps, package: { scene: sceneName, prompt: segmentRel(n, SEG.prompt), refs: refs.length, shots: shotList.length, shotlist: shotlistShots.length, previsVideo, qc: qcStatus } };
}

// 对外唯一入口：带上"同一段不并发"的进程内占位。
export async function cyclePrepare(jobId, segment, opts = {}) {
  const n = parseSegIndex(segment);
  // **封期内直接拒跑**（用户 2026-11-18）：总控直调 prepare 以前绕过准备队列的 blocked 检查，
  //   同一段明明已连续失败 3 次，还会再烧一次 LLM。这里在入口按**同一份封期窗口**先看一眼：
  //   该段该环节还在封期 → 直接回 blocked（不占 PREPARING、不进准备链、不调用 LLM）。
  if (isSegIndex(n)) {
    const blocked = await blockedStages(jobId, { windowMs: BLOCKED_WINDOW_MS }).catch(() => []);
    const hit = blocked.find((b) => Number(b.segment) === n && String(b.stage) === "prepare");
    if (hit) {
      const minutes = Math.round(BLOCKED_WINDOW_MS / 60000);
      await logEvent(jobId, {
        type: "cycle", phase: "prep-blocked-skip", segment: n, stage: "prepare",
        streak: hit.count, firstAt: hit.firstAt, lastAt: hit.lastAt, reason: hit.reason,
        note: `第 ${n} 段准备仍在封期（连续失败 ${hit.count} 次）→ 不调用 LLM，${minutes} 分钟后自动再试`,
      }).catch(() => {});
      return {
        ok: false, segment: n, stage: "prepare", blocked: true,
        reason: hit.reason, streak: hit.count, firstAt: hit.firstAt, lastAt: hit.lastAt,
        note: `第 ${n} 段准备已连续失败 ${hit.count} 次：本段在 ${minutes} 分钟封期内不再调用 LLM（${minutes} 分钟后自动再试）`,
      };
    }
  }
  const key = `${jobId}:${n}`;
  if (PREPARING.has(key)) {
    return {
      ok: true, segment: n, stage: "preparing", waiting: true, steps: [],
      note: `第 ${n} 段已经在准备了（另一条准备链在跑）：先做别的，完成后再看`,
    };
  }
  PREPARING.add(key);
  try {
    return await cyclePrepareInner(jobId, n, opts);
  } finally {
    PREPARING.delete(key);
  }
}

// **正片前置条件**（纯函数，便于单测）：草稿必须存在、不比上游旧，且草稿卡已通过。
//   用户 2026-11-17 实障：第 7 段草稿质检判 escalated、**没有建卡**，总控却直接调 call_media(final) 出了正片。
//   统一队列（fillRenderCapacity）本来就有这道校验，但总控直调时绕过了；这里补上，所有入口共用。
export function finalGateProblem({ hasDraft, staleDraft, gateStatus } = {}) {
  if (!hasDraft) return "还没有草稿档：先出草稿并通过，再出正片";
  if (staleDraft) return "草稿比上游（镜头表/提示词/预演）旧：先重出草稿并通过，再出正片";
  const status = String(gateStatus || "");
  if (status !== "approved") {
    return `草稿卡没通过（${status || "还没有卡——多半是草稿质检没过"}）：先出草稿并通过，再出正片`;
  }
  return "";
}

// **成片质检的修正要求是否仍然有效**（用户 2026-11-19）：needed 且未消费，且意见**不比当前提示词旧**。
//   提示词后来改过 → 旧意见已经作废；不这样判，红色会永远亮着，准备链也会被同一份旧意见反复拖进去。
//   返回 "draft" | "final" | ""（""＝没有有效要求）。
async function livePromptFix(jobId, n) {
  const [rr, prSt, rrSt] = await Promise.all([
    readState(jobId, segmentRel(n, "rerender.json")).catch(() => ({ ok: false })),
    fs.stat(stateFile(jobId, segmentRel(n, SEG.prompt))).catch(() => null),
    fs.stat(stateFile(jobId, segmentRel(n, "rerender.json"))).catch(() => null),
  ]);
  if (!(rr.ok && rr.data?.needed === true && !rr.data?.consumedAt)) return "";
  // **只认结构字段**（用户 2026-11-22）：成片不合格（videoOk=false）或草稿档结构硬伤（blocking=true）。
  //   不再看 promptFeedback 文本——"无"/"无需修改"这类非空字符串曾被当成"有意见"，把段落无限拖回准备链。
  if (!(rr.data?.videoOk === false || rr.data?.blocking === true)) return "";
  if (prSt && rrSt && prSt.mtimeMs > rrSt.mtimeMs + 1000) return "";
  return String(rr.data?.tier || "draft") === "final" ? "final" : "draft";
}

// 出片前的**结构核对**（不满足就别提交，立刻如实回，不占 GPU/后台槽）。
async function renderPrecheck(jobId, n, t) {
  const segs = await readSegments(jobId);
  const seg = segs.find((x) => Number(x.index) === n);
  const st = await segmentStaleness(jobId, n, String(seg?.scene || ""));
  if (st.stalePrompt) {
    const byLabel = { source: "剧本原文（源头已改）", bounds: "段落边界（分段重切/改区间）", shots: "镜头表", previs: "预演视频" };
    const by = byLabel[st.stalePromptBy] || "预演视频";
    const why = `第 ${n} 段的提示词比${by}旧——先用 prepare 按当前镜头表重写提示词，再出片`;
    await logEvent(jobId, { type: "cycle", phase: "render-blocked-stale-prompt", segment: n, tier: t, by, note: why }).catch(() => {});
    return { ok: false, segment: n, tier: t, stage: "precheck", error: why };
  }
  // **提示词引用的参考图编号必须在本段真实图张数内**（结构性核对，用户 2026-11-19 实障第 8 段连续 48 次失败）。
  //   以前只有 media 里才挡（提交后台任务后才失败）→ 每 30 秒重提交一次、面板刷出几十次。
  //   这里提前挡，并落一份"要按 refs.json 改编号"的修正要求（与 qc:video 同一个读端 rerender.json），
  //   准备链随后会重写提示词；提示词没改好之前不再反复提交。
  {
    const promptText = await fs.readFile(stateFile(jobId, segmentRel(n, SEG.prompt)), "utf8").catch(() => "");
    const refsRes = await readState(jobId, segmentRel(n, SEG.refs)).catch(() => ({ ok: false }));
    const refCount = Array.isArray(refsRes.data?.refs) ? refsRes.data.refs.length : 0;
    const maxRef = [...promptText.matchAll(/<Picture\s*(\d+)>/g)]
      .reduce((m, x) => Math.max(m, Number(x[1]) || 0), 0);
    if (maxRef > refCount) {
      const why = `第 ${n} 段提示词引用 <Picture ${maxRef}>，但本段实际参考图只有 ${refCount} 张（编号越界）——先按 refs.json 修正提示词编号，再出片`;
      const prev = await readState(jobId, segmentRel(n, "rerender.json")).catch(() => ({ ok: false }));
      const old = prev.ok && prev.data && typeof prev.data === "object" ? prev.data : {};
      await writeState(jobId, segmentRel(n, "rerender.json"), {
        ...old, needed: true, at: new Date().toISOString(), segment: n, tier: t,
        videoOk: false, confident: true, source: "precheck",
        issues: why,
        promptFeedback: `参考图编号对不上：提示词引用了本段不存在的 <Picture ${maxRef}>。按 segments/${n}/refs.json 的真实参考图（共 ${refCount} 张）重写编号：只引用真实存在的图；没有图就不要写 <Picture>。`,
        note: "出片前结构核对失败（编号越界）→ 需要按 refs.json 重写提示词",
      }).catch(() => {});
      await recordProgress(jobId, {
        segment: n, stage: t === "final" ? "final" : "draft",
        state: "failed", reason: why, by: "cycle:precheck",
      }).catch(() => {});
      await logEvent(jobId, { type: "cycle", phase: "render-blocked-ref-index", segment: n, tier: t, maxRef, refCount, note: why }).catch(() => {});
      return { ok: false, segment: n, tier: t, stage: "precheck", error: why };
    }
  }
  //   设置把 video 从 gates.require 里去掉（明确不要卡）时，只要求草稿存在且不旧。
  if (t === "final") {
    const settingsNow = await loadSettings().catch(() => null);
    const requireGate = (Array.isArray(settingsNow?.gates?.require) ? settingsNow.gates.require : []).includes("video");
    const hasDraft = await exists(jobId, segmentRel(n, SEG.videoDraft));
    const gateStatus = requireGate
      ? String((await listGates(jobId).catch(() => ({ gates: [] }))).gates
        ?.find((g) => String(g?.step) === "video" && String(g?.scope) === `seg-${n}`)?.status || "")
      : "approved";
    const problem = finalGateProblem({ hasDraft, staleDraft: st.staleDraft === true, gateStatus });
    if (problem) {
      const why = `第 ${n} 段不能出正片：${problem}`;
      await logEvent(jobId, { type: "cycle", phase: "render-blocked-no-draft-gate", segment: n, tier: t, note: why }).catch(() => {});
      return { ok: false, segment: n, tier: t, stage: "precheck", error: why };
    }
  }
  return { ok: true };
}

// 真正出片 + 自检 + 建卡（**后台任务里跑的就是这一份**，不复制逻辑）。
//   taskId：本任务的 id（media.js 会把实际用的节点补写进它的 meta，见 background.setTaskMeta）。
async function renderFinish(jobId, n, t, { taskId = "", verifyOnly = false } = {}) {
  // verifyOnly＝已有成片、只缺"质检+建卡"（例如质检被重启打断 / 卡被清掉）：不重渲，只补自检。
  const r = verifyOnly ? { ok: true } : await runCycleStep(jobId, "media:video", { segment: n, tier: t, taskId });
  if (!r.ok) {
    // 队列满（没提交）原样透传：上层按"稍后再试"，不记成内容失败。
    return { ok: false, segment: n, tier: t, error: r.result?.error || "出片失败", queueFull: r.result?.queueFull === true, steps: [{ step: "media:video", ok: false }] };
  }
  // 刚重出的这一档如果有**上一版的抽帧**，qc 会拿旧帧判新片（结构上一定错）→ 先清掉再抽（帧是派生物，可重建）。
  await fs.rm(stateFile(jobId, `segments/${n}/frames`), { recursive: true, force: true }).catch(() => {});
  const qc = await runCycleStep(jobId, "qc:video", { segment: n, tier: t });
  const qcStatus = String(qc.result?.status || "");
  // **校错档就不许建卡**（用户 2026-10-25 实障）：曾经出现"刚出的草稿，质检抽的是几小时前的正片"，
  //   结果新草稿一次没被看、卡片还盖了"自检通过"。这里只做结构核对：校的档 ≠ 刚出的档 → 如实失败。
  const qcTier = String(qc.result?.tier || "");
  if (qc.ok && qcTier && qcTier !== t) {
    const why = `质检校的是「${qcTier === "draft" ? "草稿档" : "正片档"}」，不是刚出的「${t === "draft" ? "草稿档" : "正片档"}」——这一档其实没被检查，不建卡`;
    await logEvent(jobId, { type: "cycle", phase: "qc-tier-mismatch", segment: n, tier: t, qcTier, note: why }).catch(() => {});
    return { ok: false, segment: n, tier: t, stage: "qc:video", qc: qcStatus, error: why, steps: [{ step: "media:video", ok: true }, { step: "qc:video", ok: false, status: qcStatus }] };
  }
  if (!qc.ok || qcStatus !== "pass") {
    const why = qc.ok
      ? `成片自检判「${qcStatus}」：${String(qc.result?.summary || "").slice(0, 300)}`
      : `成片自检调用失败：${String(qc.result?.error || qc.result?.note || "未知原因").slice(0, 300)}`;
    await logEvent(jobId, {
      type: "cycle", phase: "qc-block", segment: n, tier: t, status: qcStatus,
      note: `第 ${n} 段${t === "draft" ? "草稿" : "正片"}档**未建卡**：${why}`,
    }).catch(() => {});
    return {
      ok: false, segment: n, tier: t, stage: "qc:video", qc: qcStatus,
      error: `${why}——先按它指出的问题改提示词/重出，再出卡。`,
      steps: [{ step: "media:video", ok: true }, { step: "qc:video", ok: qc.ok, status: qcStatus }],
    };
  }
  const rel = segmentRel(n, t === "final" ? SEG.video : SEG.videoDraft);
  const size = Number((await fs.stat(stateFile(jobId, rel)).catch(() => null))?.size) || 0;
  const gate = await raiseGate(jobId, {
    step: "video", scope: `seg-${n}`,
    artifacts: [{ kind: "video", path: rel, tier: t, bytes: size }],
    explain: (t === "draft"
      ? `第 ${n} 段草稿档已出（${(size / 1024 / 1024).toFixed(1)} MB）。通过＝出正片并准备下一段；要求改＝带回批注重做本段。`
      : `第 ${n} 段正片档已出（${(size / 1024 / 1024).toFixed(1)} MB）。通过＝这一段收工。`)
      + `（成片自检：${qcStatus || "pass"}）`,
    cycle: true,
  });
  const auto = gate?.autoApproved === true;
  await logEvent(jobId, {
    type: "cycle", phase: auto ? `${t}-auto` : t, segment: n, bytes: size, gateId: gate?.gate?.gateId || "",
    note: `第 ${n} 段${t === "draft" ? "草稿" : "正片"}档已出` + (auto ? "，夜间全自动测试已自动通过" : "，已建卡"),
  }).catch(() => {});
  return { ok: true, segment: n, tier: t, file: rel, bytes: size, gate: gate?.gate || null, autoApproved: auto };
}

// **出片/补检失败要记账**（用户 2026-11-18：第 8 段因提示词引用了不存在的 <Picture 2>，
//   每 30 秒被重新提交一次、连失败十几次，没人知道"它卡在什么上"）。
//   记账 → 同一环节连续失败 3 次由调度层封 30 分钟（不空转）；
//   "参考图编号对不上"这种**提示词结构错误**再落一份 rerender.json（与 qc:video 同一个读端），
//   下一轮准备链会按它重写提示词、重选图，而不是一遍遍重渲同一个必败的活。
async function recordRenderFailure(jobId, n, t, out) {
  // **队列满不是内容失败**（用户 2026-11-26）：没提交 GPU，不记 failed、不触发段级封期。
  if (out?.queueFull === true) return;
  const error = String(out?.error || "出片失败");
  await recordProgress(jobId, {
    segment: n, stage: t === "final" ? "final" : "draft",
    state: "failed", reason: error.slice(0, 400), by: "cycle:render",
  }).catch(() => {});
  if (/参考图编号对不上|编号越界/.test(error)) {
    const rel = segmentRel(n, "rerender.json");
    const prev = await readState(jobId, rel).catch(() => ({ ok: false }));
    const old = prev.ok && prev.data && typeof prev.data === "object" ? prev.data : {};
    await writeState(jobId, rel, {
      ...old, needed: true, at: new Date().toISOString(), segment: n, tier: t === "final" ? "final" : "draft",
      videoOk: false, confident: true, source: "media",
      issues: error.slice(0, 1200),
      promptFeedback: `参考图编号对不上：提示词引用了本段不存在的 <Picture N>。按 segments/${n}/refs.json 的真实参考图张数重写编号（只引用真实存在的图；没有图就不要写 <Picture>）。`,
      note: "出片结构核对失败（编号越界）→ 需要按 refs.json 重写提示词",
    }).catch(() => {});
  }
}


export async function cycleRender(jobId, segment, tier = "draft", { background = true } = {}) {
  const n = parseSegIndex(segment);
  const t = tier === "final" ? "final" : "draft";
  // 暂停/取消后**不再提交新的出片**（已经在 GPU 上的不打断，见 pause.js 口径）。
  const stop = await stopRequested(jobId).catch(() => ({ stop: false }));
  if (stop.stop) {
    return { ok: false, segment: n, tier: t, paused: true, error: `${stop.reason}（出片没有提交）` };
  }
  const pre = await renderPrecheck(jobId, n, t);
  if (!pre.ok) return pre;
  // **已有这一档、只是缺"通过卡" → 只补质检+建卡，不重渲**（用户 2026-11-18：第 5 段草稿质检被重启打断，
  //   之后没有任何环节会再去看它 → 一直没卡、正片永远不出；而重渲一遍要白烧十几分钟 GPU）。
  if (t === "draft" && await exists(jobId, segmentRel(n, SEG.videoDraft))) {
    const segs = await readSegments(jobId);
    const scene = String(segs.find((x) => Number(x.index) === n)?.scene || "");
    const st = await segmentStaleness(jobId, n, scene).catch(() => ({}));
    const gates = (await listGates(jobId).catch(() => ({ gates: [] }))).gates || [];
    const hasVideoGate = gates.some((g) => String(g?.step) === "video" && String(g?.scope) === `seg-${n}`);
    const fixTier = await livePromptFix(jobId, n);
    const needsPromptFix = fixTier !== "";
    if (!st.stalePrompt && st.staleDraft !== true && !hasVideoGate && !needsPromptFix) {
      if (!background) return renderFinish(jobId, n, t, { verifyOnly: true });
      // **同一段只许有一个后台补检**（否则出片泵每 30 秒又提交一次，质检任务叠成一串）。
      const busy = (await listTasks(jobId, { kind: "cycle:render" }).catch(() => []))
        .filter((x) => x.status === "running" && Number(x?.meta?.segment) === n && String(x?.meta?.tier) === t);
      if (busy.length) {
        return {
          ok: true, segment: n, tier: t, background: true, alreadyRunning: true, taskId: busy[0].id,
          note: `第 ${n} 段正在后台补质检+自检，不用重复提交`,
        };
      }
      const taskId = await startTask(jobId, {
        kind: "cycle:render",
        label: `补质检+建卡·第${n}段`,
        meta: { segment: n, tier: t, verifyOnly: true },
      }, async (bgTaskId) => {
        const out = await renderFinish(jobId, n, t, { taskId: bgTaskId, verifyOnly: true });
        if (out?.ok !== true) await recordRenderFailure(jobId, n, t, out);
        return out;
      });
      await logEvent(jobId, {
        type: "cycle", phase: "verify-only-submitted", segment: n, tier: t, taskId,
        note: `第 ${n} 段草稿已在、只缺通过卡 → 已提交后台补质检+建卡（不重渲）；完成会自动叫醒总控`,
      }).catch(() => {});
      return {
        ok: true, segment: n, tier: t, background: true, taskId, submitted: true, verifyOnly: true,
        note: `第 ${n} 段草稿已在：只补质检+建卡（不重渲），**不用等它**`,
      };
    }
  }
  if (!background) return renderFinish(jobId, n, t);
  // 同一段同一档**只许有一个后台任务**（不重复烧 GPU）。
  const running = (await listTasks(jobId, { kind: "cycle:render" }).catch(() => []))
    .filter((x) => x.status === "running" && Number(x?.meta?.segment) === n && String(x?.meta?.tier) === t);
  if (running.length) {
    return {
      ok: true, segment: n, tier: t, background: true, alreadyRunning: true, taskId: running[0].id,
      note: `第 ${n} 段${t === "draft" ? "草稿" : "正片"}正在后台出片+自检，不用重复提交`,
    };
  }
  // 任务 meta 里除段号/档位外，还会在 media.js 选中节点后补写 `nodeId/nodeName/baseUrl`
  //   （用户 2026-11-16：agentSession 靠它判断"备用端点那台机器自己是不是正在出片"，做**同机**互斥）。
  const meta = { segment: n, tier: t };
  const taskId = await startTask(jobId, {
    kind: "cycle:render",
    label: `出片+自检·${t === "draft" ? "草稿" : "正片"}·第${n}段`,
    meta,
  }, async (bgTaskId) => {
    const out = await renderFinish(jobId, n, t, { taskId: bgTaskId });
    if (out?.ok !== true) await recordRenderFailure(jobId, n, t, out);
    return out;
  });
  await logEvent(jobId, {
    type: "cycle", phase: "render-submitted", segment: n, tier: t, taskId,
    note: "已提交后台出片+自检：总控不用等，接着准备下一段；完成会自动叫醒",
  }).catch(() => {});
  return {
    ok: true, segment: n, tier: t, background: true, taskId, submitted: true,
    note: `第 ${n} 段${t === "draft" ? "草稿" : "正片"}已提交后台出片+自检；**不用等它**，去准备下一段/下一场`,
  };
}

// 本段产物的**依赖链**：镜头表 → 预演视频 → prompt.h3.txt → 草稿 → 正片。
//   上游一变（重排镜头 / 重渲预演 / 重写提示词），下游就必须重出——否则画布上"上游已经变了、下游还是旧的"
//   （用户 2026-10-24："上游素材都变更了，为什么下游的素材没有重新出呢"）。
//   程序只比文件 mtime（结构事实），不判内容好坏；容差 1s 防同一次落盘的毫秒抖动。
//   **镜头表必须算进来**（用户 2026-10-25 实障）：提示词是按 `shots-<n>.json` 写的（每镜机位/帧数/台词全在里面），
//   只比"预演视频"会漏掉"镜头表改了、视频还没重渲"这一格 → 提示词按旧表写、预演按新表渲。
async function segmentStaleness(jobId, n, scene) {
  const mtime = async (rel) => (rel ? (await fs.stat(stateFile(jobId, rel)).catch(() => null))?.mtimeMs || 0 : 0);
  const key = scene ? safeName(scene, "scene") : "";
  const shots = await mtime(key ? `scene3d/${key}/shots-${n}.json` : "");
  const previsVideo = scene ? await findPrevisVideo(jobId, scene, n) : "";
  const previs = await mtime(previsVideo);
  const prompt = await mtime(segmentRel(n, SEG.prompt));
  const draft = await mtime(segmentRel(n, SEG.videoDraft));
  const final = await mtime(segmentRel(n, SEG.video));
  // 源头改过剧本（用户 2026-10-25：人工意见落到 story.txt，从源头掐断）→ 本段所有下游都算旧。
  //   标记由 lib/sourceEdit.js 落盘（segments/<n>/source-stale.json），只对被改句子覆盖的段写。
  const source = await mtime(segmentRel(n, "source-stale.json"));
  // 段边界变过（重切/定点改区间）→ 本段产物全部算旧（用户 2026-10-26：结构一变，下游必须跟着变）。
  const bounds = await mtime(segmentRel(n, "_bounds.json"));
  // **场景/动作也是正片的上游**（用户 2026-11-24 实障）：白模规格（_spec/space）在收尾时被 patch 重建、
  //   动作库重做，已出的正片就与当前场景不一致（36 个正片全部是重建前的，没一个被判过期）。
  //   `_spec.json` 只在真正重建白模时更新（renderOnly 不写），所以不会因为"重渲一帧"把整片判旧。
  const spec = await mtime(key ? `scene3d/${key}/_spec.json` : "");
  const space = await mtime(key ? `scene3d/${key}/space.json` : "");
  const motion = await mtime(key ? `scene3d/${key}/motion/seg-${n}/manifest.json` : "");
  const sceneUp = Math.max(spec, space, motion);
  const newer = (up, down) => Boolean(up && down && up > down + 1000);
  // **提示词过期＝"镜头表内容变了"**（用户 2026-10-27 实障）：白模重渲/借渲一帧会把 `shots-<n>.json` 重写
  //   （多出 `visible` 视锥结果），mtime 全变新 → 以前整场每段提示词都被判过期、逐段重写几十次 LLM 调用，
  //   而机位/帧数/走位一个字没变。现在比**内容签名**（`segments/<n>/.prompt-src.json` 里记着写提示词时那版）：
  //   没有签名（老数据）才退回比 mtime。
  const shotsDoc = key ? await readState(jobId, `scene3d/${key}/shots-${n}.json`).catch(() => ({ ok: false })) : { ok: false };
  const srcRec = await readState(jobId, segmentRel(n, ".prompt-src.json")).catch(() => ({ ok: false }));
  let shotsChanged = null;
  if (shotsDoc.ok && srcRec.ok && String(srcRec.data?.sig || "").trim()) {
    shotsChanged = promptSourceSig(shotsDoc.data) !== String(srcRec.data.sig);
  }
  const shotsNewer = shotsChanged === null ? newer(shots, prompt) : shotsChanged;
  // 预演视频本身的 mtime **不算**上游：白模一重渲，整场 mp4 都会变新，但机位/走位没变。
  const stalePrompt = shotsNewer || newer(source, prompt) || newer(bounds, prompt);
  // 谁的更新（给"为什么重出"一句能核对的话）：取最新的那个上游。
  const upstream = [
    { by: "bounds", ms: bounds }, { by: "source", ms: source },
    ...(shotsNewer ? [{ by: "shots", ms: shots }] : []),
  ].sort((a, b) => b.ms - a.ms)[0];
  const stalePromptBy = !stalePrompt ? "" : (upstream?.by || "shots");
  const promptEff = prompt;
  const staleDraft = newer(promptEff, draft);
  const staleFinal = newer(Math.max(promptEff, draft, sceneUp), final);
  return { previsVideo, shots, previs, source, prompt, draft, final, spec, space, motion, stalePrompt, stalePromptBy, staleDraft, staleFinal };
}

// 全片完成度（**硬事实**，用户 2026-10-26 报障）：
//   总控在三段出完后直接宣告 done，但 story.txt 还有大半个第 1 集没切（只覆盖到第 18 句）。
//   这里只按结构算：原文编号句子共几句、已切段的 endUnit 覆盖到第几句、还剩几句、下一段从第几句/哪个场次开始。
export async function storyCoverage(jobId) {
  const story = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
  if (!story.ok || !String(story.text || "").trim()) return { ok: false, error: "读不到 story.txt" };
  const units = splitSentences(story.text);
  // 覆盖目标＝**最后一句正文**（用户 2026-12-02 实障 job-fc7b90）：剧本末尾常跟
  //   `## 创作说明（不属于正文）` 附录（含来源章节/取舍/时长估算），以前用 units.length 当总句数，
  //   正文 207 句全拍完后仍剩附录 12 句 → 总控连续 3 轮 done 被拒、任务被判"提前收工"停下来。
  //   结构分类已有唯一实现（classifyUnits/lastContentUnit），这里直接用。
  const totalUnits = lastContentUnit(units);
  const segs = await readSegments(jobId);
  const coveredEnd = segs.reduce((m, s) => Math.max(m, Number(s.endUnit) || 0), 0);
  const remaining = Math.max(0, totalUnits - coveredEnd);
  const nextUnit = coveredEnd + 1;
  const ranges = sceneUnitRanges(units);
  const nextRange = remaining > 0 ? (ranges.find((r) => Number(r.end) >= nextUnit) || null) : null;
  return {
    ok: true, totalUnits, coveredEnd, remaining, nextUnit,
    nextRange: nextRange ? { no: nextRange.no, header: nextRange.header, start: nextRange.start, end: nextRange.end } : null,
    segments: segs.length,
  };
}

// **检查点（用户 2026-11-02）**：能不能"等"不是看时间，而是看还有没有活没干。
//   ① 有空闲渲染节点 + 有可出的段 → 必须出；② 下一段没准备 → 必须准备；
//   ③ 后面要用的场景没白模 → 必须建模；④ 只有最后一段已经在渲（或全部收尾），才可以等。
async function buildWorkCheckpoints(jobId, items) {
  const settings = await loadSettings().catch(() => null);
  let nodes = [];
  try { nodes = await listComputeNodes(settings, { probe: true }); } catch { nodes = []; }
  // 「还能再塞几个」：每台节点 1 跑 + 1 排（用户 2026-11-09：别等一个跑完才准备下一个）。
  const spareSlots = nodes
    .filter((n) => n.enabled !== false && n.online === true)
    .reduce((sum, n) => sum + spareQueueSlots(n), 0);
  const readyDrafts = items.filter((it) => it.hasPrompt && !it.hasDraft && !it.renderingDraft && !it.stalePrompt).map((it) => it.index);
  const nextPrepare = (items.find((it) => !it.hasPrompt) || null)?.index || null;
  const upcoming = items.filter((it) => !it.hasFinal).slice(0, 3);
  const unmodeled = [];
  for (const it of upcoming) {
    const scene = String(it.scene || "").trim();
    if (!scene) continue;
    const key = safeName(scene, "scene");
    const built = await fs.access(stateFile(jobId, `scene3d/${key}/space.json`)).then(() => true).catch(() => false);
    if (!built && !unmodeled.some((x) => x.scene === scene)) unmodeled.push({ segment: it.index, scene });
  }
  const lastRendering = Boolean(items.length && (items[items.length - 1].renderingFinal || items[items.length - 1].renderingDraft));
  const work = spareSlots > 0 && readyDrafts.length ? "draft"
    : nextPrepare ? "prepare"
      : unmodeled.length ? "model"
        : lastRendering ? "wait" : "wait";
  return { spareSlots, readyDrafts, nextPrepare, unmodeled, lastRendering, work };
}

export async function cycleState(jobId) {
  const segs = await readSegments(jobId);
  const approvals = await readState(jobId, "scenes-approval.json").catch(() => ({ ok: false }));
  const rows = approvals.ok && Array.isArray(approvals.data?.scenes) ? approvals.data.scenes : [];
  const missingScenes = rows.filter((r) => !String(r?.image || "").trim()).map((r) => String(r?.name || ""));
  const gatesRes = await listGates(jobId).catch(() => ({ gates: [] }));
  const pendingGates = (gatesRes.gates || []).filter((g) => g.status === "pending")
    .map((g) => ({
      gateId: g.gateId, step: g.step, scope: g.scope, cycle: g.cycle === true,
      // 卡建立之后产物又被重出过（脚本 / 单步 / 重排都会覆盖同名文件）→ 卡上的结论已经不对应当前文件。
      //   只如实标注，不自动重出（重出＝再烧一次 GPU，得由人或总控决定）。
      artifactStale: g.artifactStale === true, stalePaths: Array.isArray(g.stalePaths) ? g.stalePaths : [],
    }));
  const items = [];
  // 预演视频目录按场景缓存一次（18 段逐段 readdir 太贵）。
  const previsVideoCache = new Map();
  const hasPrevisVideo = async (sceneKey, n) => {
    if (!previsVideoCache.has(sceneKey)) {
      const files = await fs.readdir(stateFile(jobId, `scene3d/${sceneKey}/video`)).catch(() => []);
      previsVideoCache.set(sceneKey, files);
    }
    return (previsVideoCache.get(sceneKey) || []).some((f) => new RegExp(`^seg${n}-[\\d.]+s\\.mp4$`).test(f));
  };
  // 正在后台跑的"出片+自检"（用户 2026-10-26：GPU 渲的这段时间不能再被当成"这段还没开始"）。
  const renderTasks = (await listTasks(jobId, { kind: "cycle:render" }).catch(() => []))
    .filter((t) => t.status === "running");
  const rendering = (n, tier) => renderTasks.some((t) => Number(t?.meta?.segment) === Number(n) && String(t?.meta?.tier) === tier);
  for (const s of segs) {
    const n = Number(s.index) || 0;
    const st = await segmentStaleness(jobId, n, String(s.scene || ""));
    const sceneKey = safeName(String(s.scene || ""), "scene");
    const hasPrompt = await exists(jobId, segmentRel(n, SEG.prompt));
    // 提示词落盘时间：出片调度用它做"上游静默窗口"（刚写完的提示词先别急着烧 GPU）。
    const promptAt = hasPrompt
      ? (await fs.stat(stateFile(jobId, segmentRel(n, SEG.prompt))).catch(() => null))?.mtimeMs || 0
      : 0;
    const hasDraft = await exists(jobId, segmentRel(n, SEG.videoDraft));
    const hasFinal = await exists(jobId, segmentRel(n, SEG.video));
    // 材料链（用户 2026-11-11：总控每轮要有一张总体进度表，能看出每段材料缺哪一步）。
    const [hasActing, hasRefs, hasShots, hasModel] = await Promise.all([
      exists(jobId, `segments/${n}/acting.md`),
      exists(jobId, segmentRel(n, SEG.refs)),
      exists(jobId, `scene3d/${sceneKey}/shots-${n}.json`),
      exists(jobId, `scene3d/${sceneKey}/${sceneKey}-白模.blend`),
    ]);
    const hasPrevis = await hasPrevisVideo(sceneKey, n);
    // 成片质检要求改提示词（未消费、且不比提示词旧）：这一段要走准备链重写提示词，不要补质检/重渲。
    const fixTier = await livePromptFix(jobId, n);
    const needsPromptFix = fixTier !== "";
    items.push({
      index: n, scene: String(s.scene || ""), title: String(s.title || ""), estSeconds: Number(s.estSeconds) || 0,
      hasPrompt, hasDraft, hasFinal, promptAt,
      // 成片（video）卡状态：草稿在、但**根本没有卡**（质检被打断/卡被清掉）→ 出片泵补质检建卡，不重渲。
      videoGate: String((gatesRes.gates || []).find((g) => g.step === "video" && g.scope === `seg-${n}`)?.status || ""),
      needsPromptFix,
      hasActing, hasRefs, hasShots, hasPrevis, hasModel,
      // 后台正在出片/自检（文件还没有，但这段并不是"没做"）。
      renderingDraft: !hasDraft && rendering(n, "draft"),
      // 草稿在、但后台正在补质检（不重渲）：出片泵不要重复提交。
      verifyRunning: hasDraft && rendering(n, "draft"),
      renderingFinal: !hasFinal && rendering(n, "final"),
      // 上游变了、这个产物还是旧的（程序只比 mtime；下游要重出，画布上才算"最新"）
      stalePrompt: hasPrompt && st.stalePrompt,
      // 提示词为什么过期：`shots`＝镜头表更新了 / `previs`＝预演视频更新了（给人看的一句可核对的话）
      stalePromptBy: hasPrompt && st.stalePrompt ? st.stalePromptBy : "",
      staleDraft: hasDraft && (st.stalePrompt || st.staleDraft),
      staleFinal: hasFinal && (st.stalePrompt || st.staleDraft || st.staleFinal),
    });
  }
  const last = items.length ? items[items.length - 1] : null;
  const checkpoints = await buildWorkCheckpoints(jobId, items).catch(() => null);
  // 过期段（最早的一段优先）：上游素材变了就先把这一段的下游重出，再谈往后推进。
  const stale = items.filter((it) => it.stalePrompt || it.staleDraft || it.staleFinal)
    .sort((a, b) => a.index - b.index)[0] || null;
  const gateOf = (step, seg) => (gatesRes.gates || []).find((g) => g.step === step && g.scope === `seg-${seg}`);
  // 全片完成度（每轮都算一次，既给"下一步"用，也原样交给总控当硬事实）。
  const coverage = await storyCoverage(jobId).catch(() => null);
  let next = { action: "prepare", segment: 1, reason: "还没有分过段：先准备第 1 段" };
  // **按段号顺序推进：永远从"最早一段还没出正片"的段往下走**（用户 2026-10-27 实障：
  //   「顺序跳着做 1,2,3,6,7，正片一个没出」）。以前只看**最后一段**（last）——
  //   于是 1/2/3 的草稿通过后永远排不上正片，中间的 4/5 还会被整段跳过。
  const firstNoFinal = items.find((it) => !it.hasFinal && !it.renderingFinal) || null;
  if (pendingGates.length) {
    // **等确认卡 ≠ 全队停工**（用户 2026-11-02 实障：草稿卡等人确认时总控把所有 agent 都停了，ComfyUI 还有空节点）。
    //   确认卡只卡"那一段的下一步"，不卡"把后面的段准备好"：还有没准备的下一段就先 prepare-ahead，
    //   只有实在没有可推进的活才 wait。
    const gated = new Set(pendingGates
      .map((g) => Number(String(g?.scope || "").replace(/^seg-/, "")))
      .filter((n) => Number.isFinite(n)));
    const ahead = items.find((it) => !it.hasPrompt && !gated.has(it.index) && it.index > (last?.index || 0))
      || items.find((it) => !it.hasPrompt && !gated.has(it.index))
      || null;
    next = ahead
      ? {
        action: "prepare-ahead", segment: ahead.index,
        reason: `有 ${pendingGates.length} 张待确认卡（等用户点），**不等**：先把第 ${ahead.index} 段准备好（后台队列）`,
      }
      : { action: "wait", segment: last?.index || 1, reason: "有待确认的卡：先去确认" };
  }
  else if (!last) next = { action: "prepare", segment: 1, reason: "还没有分过段：先准备第 1 段" };
  else if (stale) {
    // 依赖链：镜头表 → 预演视频 → 提示词 → 草稿 → 正片。哪一环旧了就从那一环重出。
    if (stale.stalePrompt) {
      const byLabel = { source: "剧本原文（源头已改）", bounds: "段落边界（分段重切/改区间）", shots: "镜头表（每镜机位/帧数）", previs: "预演视频" };
      const by = byLabel[stale.stalePromptBy] || "预演视频";
      next = { action: "prepare", segment: stale.index, reason: `第 ${stale.index} 段的${by}比提示词新：重写提示词（绑 <Video 1>），下游随后重出` };
    } else if (stale.staleDraft) {
      next = { action: "draft", segment: stale.index, reason: `第 ${stale.index} 段的上游（镜头表/提示词/预演）比草稿新：重出草稿` };
    } else {
      next = { action: "final", segment: stale.index, reason: `第 ${stale.index} 段的上游（提示词/草稿）比正片新：重出正片` };
    }
  } else if (firstNoFinal) {
    const it = firstNoFinal;
    const gateStatus = String(gateOf("video", it.index)?.status || "");
    if (!it.hasPrompt) {
      next = { action: "prepare", segment: it.index, reason: `第 ${it.index} 段还没有提示词：先准备这一段（按段号顺序推进）` };
    } else if (it.renderingDraft) {
      const itPos = items.findIndex((x) => x.index === it.index);
      const ahead = itPos >= 0 && itPos + 1 < items.length ? items[itPos + 1] : null;
      next = ahead && !ahead.hasPrompt
        ? { action: "prepare-ahead", segment: ahead.index, reason: `第 ${segLabel(it.index)} 段草稿正在后台出片+自检：同时去准备第 ${segLabel(ahead.index)} 段` }
        : { action: "wait", segment: it.index, reason: `第 ${segLabel(it.index)} 段草稿正在后台出片+自检：等它回来再出正片` };
    } else if (!it.hasDraft) {
      next = { action: "draft", segment: it.index, reason: `第 ${it.index} 段还没有草稿：出草稿` };
    } else if (gateStatus === "approved") {
      next = { action: "final+next", segment: it.index, reason: `第 ${it.index} 段草稿已通过：出正片（后台渲），同时准备下一段` };
    } else {
      // 草稿已经在、但没有通过卡：分两种情况，别一上来就重渲（用户 2026-11-18）。
      const fixTier = await livePromptFix(jobId, it.index);
      const rr = await readState(jobId, segmentRel(it.index, "rerender.json")).catch(() => ({ ok: false }));
      const fix = fixTier ? String(rr.data?.promptFeedback || rr.data?.issues || "").trim() : "";
      next = fix
        ? {
          action: "prepare", segment: it.index,
          reason: `第 ${it.index} 段草稿质检要求先改提示词（${fix.slice(0, 120)}${fix.length > 120 ? "…" : ""}）：重写提示词后再按新提示词重出草稿`,
        }
        : {
          action: "draft", segment: it.index,
          reason: `第 ${it.index} 段草稿已经在、但没有通过卡（${gateStatus || "没有卡"}）：只补质检+建卡，不重渲`,
        };
    }
  } else if (last.hasFinal || last.renderingFinal) {
    // **原文覆盖到最后一句才算完**（用户 2026-10-26）：还有没切的句子 → 必须继续 prepare 下一段。
    if (coverage?.ok && coverage.remaining > 0) {
      // 下一段的段号：整数段号 +1；拆出的子段（12-2）之后是下一个整数段（13）。
      const nextIndex = Number.isInteger(last.index) ? last.index + 1 : Math.floor(last.index) + 1;
      next = {
        action: "prepare", segment: nextIndex,
        reason: `${last.renderingFinal ? `第 ${segLabel(last.index)} 段正片正在后台渲染` : `第 ${segLabel(last.index)} 段正片已出`}，但原文还有 ${coverage.remaining} 句没做（第 ${coverage.nextUnit}–${coverage.totalUnits} 句）——准备第 ${segLabel(nextIndex)} 段`,
      };
    } else {
      next = { action: "done", segment: last.index, reason: `原文 ${coverage?.totalUnits ?? "?"} 句已全部覆盖（到第 ${coverage?.coveredEnd ?? "?"} 句）：可以结束` };
    }
  } else {
    next = { action: "prepare", segment: last.index, reason: `第 ${last.index} 段还没准备完：继续准备` };
  }
  // **有活没干就不许 wait**（用户 2026-11-02）：只有"最后一段在渲/全部收尾"才允许等。
  if (checkpoints && next.action === "wait") {
    if (checkpoints.spareSlots > 0 && checkpoints.readyDrafts.length) {
      next = { action: "draft", segment: checkpoints.readyDrafts[0], reason: `还有 ${checkpoints.spareSlots} 个提交余量（每台 1 跑 + 1 排）、第 ${checkpoints.readyDrafts[0]} 段可出草稿：先补满节点` };
    } else if (checkpoints.nextPrepare) {
      next = { action: "prepare-ahead", segment: checkpoints.nextPrepare, reason: `第 ${checkpoints.nextPrepare} 段还没准备：趁渲染先准备（不等）` };
    } else if (checkpoints.unmodeled.length) {
      next = { action: "prepare", segment: checkpoints.unmodeled[0].segment, reason: `第 ${checkpoints.unmodeled[0].segment} 段要用「${checkpoints.unmodeled[0].scene}」，白模还没建：先建模` };
    }
  }
  // 文案里的段号统一成拆段口径（`第 12.1 段` → `第 12-1 段`）：reason 里常直接拼了数字。
  const fixSegRefs = (t) => String(t || "").replace(/第\s*(\d+)\.(\d+)\s*段/g, (_, a, b) => `第 ${a}-${String(b).split("").join("-")} 段`);
  next = { ...next, reason: fixSegRefs(next.reason) };
  return { ok: true, jobId, segments: items, missingScenes, pendingGates, next, coverage, checkpoints };
}

// 通过"草稿卡"后的下一步：出正片 ＋ 准备下一段（顺序执行：先出正片，再准备下一段）
export async function cycleAfterDraftApproved(jobId, segment) {
  const n = parseSegIndex(segment);
  const final = await cycleRender(jobId, n, "final");
  // 下一段按**段表相邻**取（拆段后是 12-1/12-2；没有下一段才用 整数+1 开新段）。
  const segs = await readSegments(jobId).catch(() => []);
  const order = segs.map((s) => parseSegIndex(s?.index)).filter((v) => isSegIndex(v)).sort((a, b) => a - b);
  const at = order.indexOf(n);
  const nextN = at >= 0 && at + 1 < order.length ? order[at + 1] : (Number.isInteger(n) ? n + 1 : Math.floor(n) + 1);
  const next = await cyclePrepare(jobId, nextN).catch((error) => ({ ok: false, stage: "prepare-next", error: String(error?.message || error) }));
  return { ok: true, final, next };
}

// —— 总控侧的唯一入口（用户 2026-10-23 定：最小循环由**总控调动**，循环大小只是参数）——
// 总控每轮只调一次 `run_cycle_step`；程序在这个调用里按顺序把"这一段"的准备/出片跑完，跑完自己建卡。
// 为什么不给总控"自己拼一段"（enrich + previs + media 各发一次）：那样**不会建准备包**、也没有确认点，
//   等于把"一段两个确认点"的闭环拆散了（用户 2026-10-22 定的口径）。
// **满载派活**（用户 2026-11-02）：段之间**没有尾帧依赖**——尾帧只是写提示词时的文字承接，
//   提示词/草稿/正片都是**本段私有**；只有"剧本/分段改变（bounds）"或"共享场景资产（场景图/白模/预演视频）"
//   变化才会牵连下游。所以**草稿可以并发**：夜间全自动（确认卡自动通过）下，把"已出提示词、还没草稿"的段
//   按"提交位"（每台 1 跑 + 1 排）一并提交，不再让节点空转。手动模式不做（确认点是人，抢跑没意义）。
// **出片统一队列**（用户 2026-11-16）：草稿与正片进**同一个队列**，谁就绪谁上。
//   以前：只并发派草稿、正片逐段串行，且提示词刚写完 90 秒内一律不派。实测 job-7cbcfc：
//   双渲染时长占比 5.9%、等 LLM 59.8%、出片机利用率 20%；88 次"有空位"平均空 2.83 个位置却只派 1.03 段。
//   现在只受 ①节点提交余量（spareQueueSlots＝节点 /queue 实测 + 在途占位）②"已就绪段数"约束；
//   正片不再逐段强制串行（同一轮有几段已就绪就派几段）。
// 铁律不变：只按**结构事实**判"就绪"（文件在不在/旧不旧 + 确认卡状态），不猜内容；
//   非全自动模式（gates.autoApprove≠true）**不并发派**——确认点是人，抢跑没意义（这是回退开关之一）。
async function fillRenderCapacity(jobId, ctx, st, excludeSeg) {
  if (ctx?.settings?.gates?.autoApprove !== true) {
    return { filled: [], idle: 0, note: "非全自动模式：不并发派出片（保留人工确认点）" };
  }
  let nodes = [];
  try { nodes = await listComputeNodes(ctx.settings, { probe: true }); } catch { nodes = []; }
  // 容量＝每台节点"还能再排几个"之和（1 跑 + 1 排）；不是只数"现在完全空闲的台数"。
  const spare = nodes
    .filter((n) => n.enabled !== false && n.online === true)
    .reduce((sum, n) => sum + spareQueueSlots(n), 0);
  if (spare <= 0) return { filled: [], idle: 0, note: "所有节点的提交位都已排满（每台 1 跑 + 1 排）" };
  // **上游静默窗口改为可配置**（用户 2026-11-16）：默认 0＝不等待；想恢复"提示词刚落盘先别急着烧 GPU"
  //   就把 `compute.draftSilentWindowMs` 设回 90000。
  const silentMs = Math.max(0, Number(ctx?.settings?.compute?.draftSilentWindowMs) || 0);
  const nowMs = Date.now();
  // 同一场景还有预演任务在跑时先不派（它随时会重写镜头表 → 提示词跟着过期，急着出片＝白烧 GPU）——**保留**。
  const previsBusyScenes = new Set((await listTasks(jobId).catch(() => []))
    .filter((tk) => String(tk?.status) === "running" && /^previs:/.test(String(tk?.kind || "")))
    .map((tk) => String(tk?.meta?.scene || ""))
    .filter(Boolean));
  // 正片就绪＝有提示词、有草稿、两者都不旧，且**草稿卡已通过**（与 cycleTool 的 final 护栏同一口径）。
  const approved = new Set((await listGates(jobId).catch(() => ({ gates: [] }))).gates
    .filter((g) => String(g?.step) === "video" && String(g?.status) === "approved")
    .map((g) => Number(String(g?.scope || "").replace(/^seg-/, "")))
    .filter((n) => Number.isFinite(n)));
  // **封期内的环节不再提交**（用户 2026-11-19 实障：第 8 段因"参考图编号对不上"连续提交 48 次）。
  //   调度计划里的 blocked 只管 plan.actions；出片泵是另一条提交路径，必须用同一份台账判断，
  //   否则每 30 秒重试一次、面板上刷出几十次失败。
  const blockedNow = await blockedStages(jobId, { windowMs: BLOCKED_WINDOW_MS }).catch(() => []);
  const blockedSet = new Set(blockedNow
    .filter((x) => Number(x?.count) >= 3)
    .map((x) => `${Number(x?.segment)}|${String(x?.stage)}`));
  const isBlocked = (seg, stage) => blockedSet.has(`${Number(seg)}|${stage}`);
  const finalReady = (it) => it.hasPrompt && it.hasDraft && !it.stalePrompt && !it.staleDraft
    && !it.renderingFinal && (!it.hasFinal || it.staleFinal === true) && approved.has(Number(it.index))
    && !isBlocked(it.index, "final");
  // 草稿就绪＝有提示词、提示词没旧，且"没草稿 或 草稿比提示词旧"（草稿过期也算可派，用户 2026-11-10）。
  const draftReady = (it) => it.hasPrompt && !it.renderingDraft && !it.stalePrompt && (it.staleDraft === true || !it.hasDraft)
    && it.needsPromptFix !== true && !isBlocked(it.index, "draft");
  // **草稿在、但没有通过卡**（质检被重启打断 / 卡被清掉）：补质检+建卡，不重渲（用户 2026-11-18）。
  //   只认"根本没有卡"：pending（等人确认）不重跑，approved 直接走正片。
  const verifyReady = (it) => it.hasDraft && !it.renderingDraft && !it.renderingFinal && it.verifyRunning !== true
    && it.videoGate === "" && it.staleDraft !== true && !it.stalePrompt && it.needsPromptFix !== true
    && !isBlocked(it.index, "draft");
  const items = Array.isArray(st?.segments) ? st.segments : [];
  const cands = items
    .filter((it) => Number(it.index) !== Number(excludeSeg))
    .filter((it) => !(silentMs > 0 && it.promptAt && nowMs - Number(it.promptAt) < silentMs))
    .filter((it) => !previsBusyScenes.has(String(it.scene || "")))
    // 同一段一轮只派一档：正片优先（它离收尾更近），否则草稿；跨段按段号从小到大（不跳段）。
    .map((it) => (finalReady(it) ? { segment: Number(it.index), tier: "final" }
      : (draftReady(it) ? { segment: Number(it.index), tier: "draft" }
        : (verifyReady(it) ? { segment: Number(it.index), tier: "draft", verifyOnly: true } : null))))
    .filter(Boolean)
    .sort((a, b) => a.segment - b.segment)
    .slice(0, spare);
  const filled = [];
  for (const c of cands) {
    const r = await cycleRender(jobId, c.segment, c.tier)
      .catch((error) => ({ ok: false, error: String(error?.message || error) }));
    filled.push({ segment: c.segment, tier: c.tier, verifyOnly: c.verifyOnly === true, ok: r?.ok === true, taskId: r?.taskId || "", error: r?.error || "" });
  }
  if (filled.length) {
    await logEvent(jobId, { type: "cycle", phase: "fill-renders", spare, filled }).catch(() => {});
  }
  const drafts = filled.filter((f) => f.tier === "draft").map((f) => f.segment);
  const finals = filled.filter((f) => f.tier === "final").map((f) => f.segment);
  return {
    filled, idle: spare,
    note: filled.length
      ? `提交位 ${spare} 个：统一队列派出 ${filled.length} 段出片`
        + `${drafts.length ? `（草稿 第 ${drafts.join("、")} 段）` : ""}`
        + `${finals.length ? `（正片 第 ${finals.join("、")} 段）` : ""}`
      : "没有可并发的段（都已备好/在渲）",
  };
}

export async function pumpDrafts(jobId) {
  const settings = await loadSettings().catch(() => null);
  if (settings?.gates?.autoApprove !== true) return { filled: [], note: "非全自动：不并发派出片" };
  const st = await cycleState(jobId).catch(() => null);
  if (!st?.ok) return { filled: [], note: "读不到段循环状态" };
  return fillRenderCapacity(jobId, { settings }, st, 0);
}

export async function cycleStepTool(args = {}, ctx = {}) {
  const jobId = ctx?.jobId;
  const action = String(args?.action || "").trim();
  if (action === "state") return { ...(await cycleState(jobId)), tool: "run_cycle_step" };
  // **auto：由程序按 state 决定下一步**（用户 2026-10-27：「顺序不该由总控拍脑袋」）——
  //   总控只调 `{action:"auto"}`，程序取 `cycleState().next` 去执行；wait/done 原样返回。
  //   这样"先做哪一段、现在出草稿还是正片"不再依赖模型每次读一堆事实自己算。
  if (action === "auto") {
    const st = await cycleState(jobId).catch(() => null);
    if (!st?.ok) return { ok: false, tool: "run_cycle_step", action, error: "读不到段循环状态（cycleState 失败）" };
    const nx = st.next || {};
    const autoActions = ["prepare", "prepare-ahead", "draft", "final", "final+next", "prepare+draft"];
    if (!autoActions.includes(String(nx.action)) || !isSegIndex(parseSegIndex(nx.segment))) {
      // wait/done 也先把"已就绪"的段派出去（用户 2026-11-16：别让节点干等）——非全自动模式下这里直接返回空。
      const fill = await fillRenderCapacity(jobId, ctx, st, 0).catch(() => null);
      return {
        ok: true, tool: "run_cycle_step", action, segment: nx.segment ?? null, next: nx,
        ...(fill && Array.isArray(fill.filled) && fill.filled.length ? { fill } : {}),
        note: `程序按当前产物判定：${nx.action || "wait"}——${nx.reason || ""}`,
      };
    }
    const out = await cycleStepTool({ ...args, action: String(nx.action), segment: parseSegIndex(nx.segment) }, ctx);
    // 主动作提交完（draft/prepare-ahead 都是快速返回）→ 按空闲节点把"已就绪"的段一并派出去（草稿+正片统一队列）。
    const fill = await fillRenderCapacity(jobId, ctx, st, parseSegIndex(nx.segment)).catch(() => null);
    return fill && Array.isArray(fill.filled) && fill.filled.length ? { ...out, fill } : out;
  }
  if (!["prepare", "prepare-ahead", "draft", "final", "final+next", "prepare+draft"].includes(action)) {
    return {
      ok: false, tool: "run_cycle_step",
      error: `action 必须是 auto / prepare / prepare-ahead / prepare+draft / draft / final / final+next / state（收到「${action || "(空)"}」）`,
    };
  }
  const seg = parseSegIndex(args?.segment);
  if (!isSegIndex(seg)) {
    return { ok: false, tool: "run_cycle_step", error: `segment 必须是段号（如 12 / 12-1；收到「${args?.segment}」）` };
  }
  // **待确认就不许推进**（硬护栏）：卡还在等人，抢跑等于把"确认点"绕过去。
  const gates = (await listGates(jobId).catch(() => ({ gates: [] }))).gates || [];
  const pending = gates.filter((g) => g.status === "pending");
  // 待确认卡只卡"会越过确认点"的动作；**准备（prepare/prepare-ahead）不越过确认点**，照常放行——
  //   否则"等草稿确认"会把整条流水线一起停住（用户 2026-11-02）。
  const GATED_ACTIONS = ["draft", "final", "final+next", "prepare+draft"];
  if (pending.length && GATED_ACTIONS.includes(action)) {
    return {
      ok: false, tool: "run_cycle_step", action, segment: seg, awaitingConfirm: true,
      pendingGates: pending.map((g) => ({ step: g.step, scope: g.scope })),
      error: `还有 ${pending.length} 张待确认卡（${pending.map((g) => `${stepLabel(g.step)}「${g.scope || "整任务"}」`).join("、")}）：等用户点了通过再推进`,
    };
  }
  // **草稿没过确认，不许出正片**（用户 2026-10-25 实障 job-071402）：
  //   用户点「让模型改」后，总控改完提示词自己调 `action:"final"` 就直接出正片，
  //   把"重出草稿 → 人再看一遍"这一步整个跳过去了（日志实证：gate-decide=revise 后紧接着 tier:"final"）。
  //   这里按**结构事实**卡住：该段必须有草稿文件，且草稿卡状态是 approved，才允许出正片。
  //   （夜间全自动不受影响：草稿卡在自动模式下会当场 approved。）
  if (action === "final" || action === "final+next") {
    const hasDraft = await exists(jobId, segmentRel(seg, SEG.videoDraft));
    const draftGate = gates.find((g) => String(g.step) === "video" && String(g.scope) === `seg-${seg}`);
    if (!hasDraft) {
      return {
        ok: false, tool: "run_cycle_step", action, segment: seg,
        error: `第 ${seg} 段还没有草稿——先 action:"draft" 出草稿，让人看过再出正片`,
      };
    }
    // **草稿比提示词旧 → 不许直接出正片**（用户 2026-10-27 实障：提示词后来被重写过，旧草稿出的正片是旧内容）：
    //   只比结构（文件 mtime），提示词更新就要求先重出草稿。
    {
      const promptMs = (await fs.stat(stateFile(jobId, segmentRel(seg, SEG.prompt))).catch(() => null))?.mtimeMs || 0;
      const draftMs = (await fs.stat(stateFile(jobId, segmentRel(seg, SEG.videoDraft))).catch(() => null))?.mtimeMs || 0;
      if (promptMs && draftMs && promptMs > draftMs + 1000) {
        return {
          ok: false, tool: "run_cycle_step", action, segment: seg,
          error: `第 ${seg} 段的提示词比草稿新（提示词后来被重写过）——先 action:"draft" 按新提示词重出草稿，再出正片`,
        };
      }
    }
    if (String(draftGate?.status) !== "approved") {
      return {
        ok: false, tool: "run_cycle_step", action, segment: seg, gate: draftGate || null,
        error: `第 ${seg} 段的草稿还没通过（当前草稿卡状态：${draftGate?.status || "没有卡"}）——`
          + `先按批注重出草稿（action:"draft"），等用户点「通过」再出正片`,
      };
    }
  }
  // 建了卡就**如实说"在等人"**：总控据 awaitingConfirm 停下（见 conductor.js），不靠它自己猜。
  const mark = (out) => {
    const raised = [out?.gate, out?.final?.gate, out?.next?.gate]
      .filter((g) => g && String(g.status || "") === "pending");
    return {
      ...out, tool: "run_cycle_step", action, segment: seg,
      ...(raised.length ? { awaitingConfirm: true, gates: raised } : {}),
    };
  };
  if (action === "prepare") {
    const out = await cyclePrepare(jobId, seg, { settings: ctx?.settings || null });
    // **全片重排不要一段一段串行**（用户 2026-11-10：材料准备太慢、节点利用率不到一半）：
    //   多段提示词同时过期时，把其余过期段一起排进后台准备队列（并发 3、同一段去重）。
    //   总控只等第 1 段，其余段在后台并行备料；每段备完由渲染泵立刻派草稿，GPU 不用等下一轮。
    try {
      const st2 = await cycleState(jobId);
      const stale = (st2.segments || [])
        .filter((s) => s.stalePrompt && s.hasPrompt && Number(s.index) !== seg)
        .map((s) => Number(s.index)).slice(0, 6);
      if (stale.length) {
        await enqueuePrepare(jobId, stale, { focus: seg });
        await logEvent(jobId, {
          type: "cycle", phase: "prepare-parallel", segment: seg, queued: stale,
          note: `其余 ${stale.length} 段提示词也过期（第 ${stale.join("、")} 段）→ 已排进后台准备队列并行备，不再一段一段串行`,
        }).catch(() => {});
      }
    } catch { /* 排队失败不影响本段结果 */ }
    return mark(out);
  }
  // **提前准备（队列）**：把第 seg..seg+ahead 段放进后台准备队列（默认并发 3），总控不用等。
  //   只做 prepare（不出片）；同一段不会被重复跑（队列去重 + 步骤互斥）。
  if (action === "prepare-ahead") {
    // **当前段没准备完就不许提前准备后面的**（用户 2026-11-05：「过犹不及」）：
    //   实测 job-ba8b67：第 1 段还卡在建模，prepare-ahead 已把 3/5/7/9/11/13 段排进队列（并发 3），
    //   两个场景的白模同时建、LLM 槽位被后面段抢走，第 1 段反而从 13:56 等到 14:42 还没完成。
    //   判据是**结构事实**：本段（或上一段）有没有准备包（segment-ready 闸门，pending/approved 都算准备完）。
    const gatesAhead = (await listGates(jobId).catch(() => ({ gates: [] }))).gates || [];
    const hasReady = (k) => gatesAhead.some((g) => String(g.step) === "segment-ready"
      && String(g.scope) === `seg-${k}` && ["pending", "approved"].includes(String(g.status)));
    // 段序（按 segments.json 排序）：拆段后编号是 12-1/12-2，不能再拿 `seg-1` 当上一段、`seg+i` 当后续段。
    const segOrderRes = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
    const segOrder = (segOrderRes.ok && Array.isArray(segOrderRes.data?.segments) ? segOrderRes.data.segments : [])
      .map((s) => parseSegIndex(s?.index)).filter((v) => isSegIndex(v)).sort((a, b) => a - b);
    const segAt = segOrder.indexOf(seg);
    const prevSegIndex = segAt > 0 ? segOrder[segAt - 1] : null;
    if (!hasReady(seg) && !(prevSegIndex !== null && hasReady(prevSegIndex))) {
      await logEvent(jobId, {
        type: "cycle", phase: "prepare-ahead-blocked", segment: seg,
        note: `第 ${segLabel(seg)} 段还没有准备包（上一段也没有）→ 不提前排后面的段：先准备完当前段`,
      }).catch(() => {});
      return {
        ok: false, tool: "run_cycle_step", action, segment: seg,
        error: `第 ${segLabel(seg)} 段的准备包还没出来（上一段也没有）——先 action:"prepare" 把这一段准备完，再提前准备后面的段`,
        note: "不提前排队：当前段没准备完就开后面的段，会让多个场景的白模同时建、当前段反而更慢",
      };
    }
    const ahead = Math.max(1, Math.min(3, Number(args?.ahead) || 1));
    const list = segAt >= 0 ? segOrder.slice(segAt, segAt + ahead + 1) : [seg];
    const r = await enqueuePrepare(jobId, list, { scene: String(args?.scene || ""), focus: seg });
    await logEvent(jobId, {
      type: "cycle", phase: "prepare-ahead", segment: seg, queued: r.queued, skipped: r.skipped,
      note: "已把后续段放进准备队列（后台并发准备，不阻塞总控、不占出片节点）",
    }).catch(() => {});
    return {
      ok: true, tool: "run_cycle_step", action, segment: seg,
      queued: r.queued, skipped: r.skipped, queue: r.status,
      note: `已排队准备：${r.queued.length ? r.queued.map((n) => `第 ${n} 段`).join("、") : "（没有新入队）"}；后台并发跑，总控可以继续派别的活`,
    };
  }
  // **一次往返把"准备 + 出草稿（后台）"都提交掉**（用户 2026-10-26：prepare/draft 两次总控往返，每轮约 60 秒）。
  //   口径与单独调用完全一致：准备没跑完 → 不出草稿；准备包还是 pending（非自动通过）→ **不出草稿**，如实说"等确认"。
  if (action === "prepare+draft") {
    const prepared = await cyclePrepare(jobId, seg, { settings: ctx?.settings || null })
      .catch((error) => ({ ok: false, stage: "prepare", error: String(error?.message || error) }));
    if (!prepared?.ok) {
      return {
        ok: false, tool: "run_cycle_step", action, segment: seg, prepared,
        stage: prepared?.stage || "prepare",
        error: `第 ${seg} 段**准备没跑完**（卡在 ${prepared?.stage || "prepare"}）：${prepared?.error || "未知原因"}`
          + `——先按这个原因修好；**草稿没有提交**`,
      };
    }
    const gate = prepared.gate || null;
    const gateStatus = String(gate?.status || "");
    const waiting = prepared.waiting === true;
    const ready = !waiting && (prepared.autoApproved === true || gateStatus === "approved");
    if (!ready) {
      return {
        ok: true, tool: "run_cycle_step", action, segment: seg, prepared, draft: null,
        ...(gateStatus === "pending" ? { awaitingConfirm: true, gates: [gate] } : {}),
        note: waiting
          ? `第 ${seg} 段「${prepared.stage || "previs:model"}」还在后台/等确认：准备包还没建，**草稿没有提交**；等它完成后再 prepare+draft`
          : `第 ${seg} 段准备包已建（${gateStatus || "没有卡"}）：等用户点「通过」后再 action:"draft" 出草稿，**本次草稿没有提交**`,
      };
    }
    const draft = await cycleRender(jobId, seg, "draft")
      .catch((error) => ({ ok: false, stage: "draft", error: String(error?.message || error) }));
    if (draft?.ok !== true) {
      return {
        ok: false, tool: "run_cycle_step", action, segment: seg, prepared, draft,
        stage: draft?.stage || "draft",
        error: `第 ${seg} 段准备已完成，但**草稿提交失败**（卡在 ${draft?.stage || "draft"}）：${draft?.error || "未知原因"}`,
      };
    }
    return mark({ ok: true, segment: seg, prepared, draft, gate: draft?.gate || null });
  }
  if (action === "draft") return mark(await cycleRender(jobId, seg, "draft"));
  if (action === "final") return mark(await cycleRender(jobId, seg, "final"));
  return mark(await cycleAfterDraftApproved(jobId, seg));
}

// 给总控的段循环事实（每轮注入）：只给**结构**（现有几段、每段到哪、缺哪些场景图、下一步该调什么）。
export async function cycleFactText(jobId) {
  const st = await cycleState(jobId).catch(() => null);
  if (!st?.ok) return "";
  const yes = (b) => (b ? "✔" : "✘");
  const materialReady = (s) => s.hasActing && s.hasPrompt && s.hasRefs && s.hasShots && s.hasPrevis;
  const progressSummary = (() => {
    const n = st.segments.length;
    const materialOk = st.segments.filter(materialReady).length;
    const notStarted = st.segments.filter((s) => !s.hasActing && !s.hasPrompt).length;
    const inPrep = Math.max(0, n - materialOk - notStarted);
    const finalOk = st.segments.filter((s) => s.hasFinal).length;
    const missingModels = [...new Set(st.segments.filter((s) => !s.hasModel).map((s) => s.scene).filter(Boolean))];
    return `【总体进度（每轮刷新；演=表演 词=提示词 图=参考图 镜=镜头表 预=预演）】`
      + `共 ${n} 段：材料齐全 ${materialOk} 段、准备中 ${inPrep} 段、未开始 ${notStarted} 段；正片已出 ${finalOk} 段。`
      + (missingModels.length ? `\n白模还没就绪的场景：${missingModels.join("、")}` : "");
  })();
  const segLines = st.segments.length
    ? st.segments.map((s) => {
      const state = s.hasFinal ? "**正片已出**"
        : s.renderingFinal ? "**正片后台渲染中（不用等）**"
          : s.hasDraft ? "草稿已出（等确认）"
            : s.renderingDraft ? "**草稿后台渲染中（不用等）**"
              : s.hasPrompt ? "提示词已出" : "未准备";
      // 上游变了 → 下游已过期（画布上会同时看到新旧素材）：如实标出来，别当"已完成"。
      const stale = [
        s.stalePrompt ? "提示词过期" : "",
        s.staleDraft ? "草稿过期" : "",
        s.staleFinal ? "正片过期" : "",
      ].filter(Boolean).join("、");
      const scene = `${s.scene || "?"}${s.hasModel ? "" : "（白模缺）"}`;
      const stages = `演${yes(s.hasActing)} 词${yes(s.hasPrompt)} 图${yes(s.hasRefs)} 镜${yes(s.hasShots)} 预${yes(s.hasPrevis)}`;
      return `- 第 ${s.index} 段｜${scene}｜${stages}｜草${yes(s.hasDraft)} 正${yes(s.hasFinal)}｜${state}${stale ? `（**${stale}**：上游已变更，需重出）` : ""}`;
    }).join("\n")
    : "- （还没有分段）";
  const pendingLine = st.pendingGates.length
    ? `\n- **待确认**：${st.pendingGates.map((g) => `${stepLabel(g.step)}「${g.scope || "整任务"}」`).join("、")}——先等用户点，**不要**调 run_cycle_step 抢跑`
    : "";
  const missingLine = st.missingScenes.length
    ? `\n- 缺参考图的场景：${st.missingScenes.join("、")}（当前段不需要它们就不用等；需要时用 ask_user 要图）`
    : "";
  const nextLine = st.next.action === "wait"
    ? `（等用户确认，不要调 run_cycle_step）`
    : st.next.action === "done"
      ? `（原文已全部覆盖，可以结束）`
      : `run_cycle_step {action:"${st.next.action}", segment:${st.next.segment}}`;
  // 全片完成度（硬事实）：用户 2026-10-26 报障——三段出完就宣告完成，其实原文只做了 12% 的句子。
  const cov = st.coverage;
  const coverageLine = cov?.ok
    ? `【全片完成度（程序按 story.txt 的编号句子算，**硬事实**）】原文共 ${cov.totalUnits} 句；已切段覆盖到第 ${cov.coveredEnd} 句；`
      + `**还剩 ${cov.remaining} 句没做**`
      + (cov.remaining > 0 && cov.nextRange ? `（下一段从第 ${cov.nextUnit} 句开始，场次「${cov.nextRange.header}」）` : "")
      + (cov.remaining > 0 ? "\n【硬规则】原文没覆盖到最后一句之前**不许 done**：必须继续 run_cycle_step {action:\"prepare\"} 切下一段。" : "")
    : "";
  const tasksLine = await tasksFactText(jobId).catch(() => "");
  const queueLine = prepQueueFactText(jobId);
  // 集数计划（程序按事件量算的时长累计切集；只展示，不做内容判断）。
  const segDoc = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const ep = segDoc.ok ? segDoc.data?.episodes : null;
  const epLine = ep && Array.isArray(ep.items)
    ? `【集数（程序按事件时长累计切分；每集目标 ${ep.targetSeconds} 秒）】共 ${ep.items.length} 集：`
      + ep.items.map((e) => `第${e.index}集 第${e.startSegment}–${e.endSegment}段/${e.seconds}s`).join("；")
    : "";
  // LLM 槽位（**只作事实展示**，不实现调度队列）：让人看见"一共几个槽、现在飞着几个"。
  //   取值顺序：agent.llmConcurrency（人显式写死的总上限）→ 主端点 maxConcurrency + 备用端点 maxConcurrency。
  //   2026-11-08：备用端点（3080Ti，单槽）也真能并行干活，所以总量是 **4+1=5**，不是 4。
  //   它在出片时不会接 LLM（我们探测到 ComfyUI 忙就跳过），那一刻实际可用就是 4——不需要在这里扣。
  const settings = await loadSettings().catch(() => null);
  // 统一口径（2026-12-03）：llm.nodes 存在时，总槽位＝所有启用节点 maxConcurrency 之和；
  //   旧配置回落到「主 + 备用」。
  const nodesCap = Array.isArray(settings?.llm?.nodes) && settings.llm.nodes.length
    ? llmTotalConcurrency(settings)
    : 0;
  const secCap = settings?.llm?.secondary?.enabled === true && !nodesCap
    ? Math.max(1, Number(settings.llm.secondary.maxConcurrency) || 1)
    : 0;
  const slotCap = Number(settings?.agent?.llmConcurrency)
    || (nodesCap || ((Number(settings?.llm?.maxConcurrency) || LLM_SLOT_DEFAULT) + secCap));
  const slotLine = `【LLM 槽位 ${slotCap}：当前在跑 ${llmActiveCount()} 个】（只作事实：能并行的就同轮发出去，别排成串行）`;
  return [
    "【段循环（**唯一的推进方式**：一次只做一段）】",
    coverageLine,
    progressSummary,
    "现有段：",
    segLines + pendingLine + missingLine,
    tasksLine ? `【后台任务】\n${tasksLine}` : "",
    queueLine,
    epLine,
    slotLine,
    `下一步（程序判定）：**${nextLine}** —— ${st.next.reason}`,
    "动作口径：**默认用 `action:\"auto\"`**——程序按现有产物（提示词/草稿/正片 + 过期链）自己决定"
      + "「做哪一段、prepare 还是 draft 还是 final」，**顺序永远从最早一段没出正片的段往下推**，你不用自己算；"
      + "确需指定时才用显式动作：prepare＝懒切 1 段 → 表演 → 细化 → 质检 → 机位/预演 → **一张准备包**；"
      + "prepare-ahead＝把后续段放进**后台准备队列**（并发 3，不阻塞总控）；"
      + "prepare+draft＝同上，准备包已通过时**当场提交后台草稿**（少一次往返；还没通过就只回准备包）；"
      + "draft＝按准备包出草稿档并弹草稿卡；final+next＝出正片，同时把下一段准备好；state＝只看现状（只读）。",
    "铁律：**不要**绕开 run_cycle_step 自己发 enrich / qc / media 去拼某一段——那样不会建准备包、也没有确认点。",
    "并行口径（用户 2026-10-26）：**出片是后台任务，提交后立刻返回**——不要等它渲完；这段时间马上去 prepare 下一段/下一场。"
      + "**正片在后台渲时，必须继续 prepare 下一段/切下一段**（GPU 在渲、LLM 不该空转）；"
      + "GPU 渲完会自动质检、建卡并叫醒你；你只需在下一轮看结果、接着派活。",
  ].join("\n");
}

