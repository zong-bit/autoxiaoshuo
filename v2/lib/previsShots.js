// 3D 预演「一段戏的机位＋运镜」多方案并行 → 互相讨论（评审）→ 导演（人）拍板 → 合成 3D 预演视频。
//
// 用户 2026-10-16 原话：「有一种方式就是让模型**并行多选择几个机位和运镜表现手法**，当然这个是根据剧情来的，
//   然后**互相讨论**，最终**导演拍板**，决定用哪个镜头，最后**合成 3D 预演视频**。」
//
// 与既有家底的分工（**不另起一套**，只把它们串起来）：
//   · 「机位」＝ positions.json 里该场景的 `cameras`（头注见 lib/positions.js）——机位 id（cam-A…）**就是白模里的相机名**；
//   · 「镜头表 → 多镜预演视频」＝ tools/previs-video.mjs（本环节只**产出**那份镜头表，再把它交给它渲；**不复制**它的逻辑）；
//   · 「剧情依据」＝ segments.json 那一条（标题/梗概/时长/句区间）+ story.txt 按句区间切片（**唯一口径**：materials.segmentAnchorFacts）。
//
// 铁律（沿用）：
//   · 程序只做**结构**：并行调 N 次「分镜师」、调一次「评审」、按**人给的** `--pick` 拍板、落盘、调下游渲染。
//     **内容判断全归 agent / 人**——哪套好是评审说的、用哪套是导演（人）拍的，程序**不替它们选**。
//   · 任一步失败**如实返回失败**（ok:false + error），不静默、不编内容、不代跑。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { PROMPTS_DIR, V2_ROOT, safeName, stateFile, segmentRel, parseSegIndex, isSegIndex, segLabel } from "./paths.js";
import { writeState, readState, readTextState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent, nowIso } from "./log.js";
import { getSceneRegistry, slotSupportZ, referenceCameraOf } from "./positions.js";
import { segmentAnchorFacts } from "./materials.js";
import { agentSkillNotes } from "./skills.js";
import { listAllPoses } from "./previs/blenderLocal.js";
// 所有会起 Blender 的子进程都要走同一道本机闸门（用户 2026-11-12：多个预演同时渲 → .blend 互相覆盖 → 白帧/失败）。
import { withBlenderSlot } from "./localGpu.js";
// 按镜渲、按段拼（用户 2026-10-24 定）：镜头切分/走位裁剪/隐藏不该出现的人/拼段都在 previsClips.js（唯一实现）。
//   cast（每镜在场角色）的规则也只在 previsClips.castForWindow：这里派生镜头表时写进 shot.cast。
import { ensureShotClips, concatShotClips, measureFlatVideo, withShotCast, unionCast, hiddenByCast } from "./previsClips.js";
// 视锥盘点（纯几何）：每镜"几何上能看见哪些体量"，派生镜头表时算一次。
// `cameraOcclusionWarnings`：渲染前先用盒子射线算"谁被谁挡住"（2026-11-03，别等 Blender 渲完才发现）。
// `roomLimitsOf` 也在这里（房间可放机位的范围）：与机位求解共用同一份口径。
import { shotVisibility, cameraOcclusionWarnings, roomLimitsOf, solidAtPoint } from "./previsFrustum.js";
// 机位求解（用户 2026-11-16 定：**先定镜头内容，再解机位**）：分镜师只写内容层，坐标由这里按
//   内容 + space.json + 走位 + 参考机位方向解出来；解不出如实报错（见 lib/cameraSolve.js 头注）。
import { SHOT_SIZES, normalizeShotSize, solveBlockCameras, verifyShotCamera, solveVerifiedCamera, resolveSubject } from "./cameraSolve.js";
// 镜头设计（用户 2026-11-16 定：**先定内容、再解机位**）：`segments/<n>/shotlist.json` 是内容唯一来源；
//   本文件只负责"按它解机位 → 校验 → 渲关键帧复核"，不再让模型生成镜头内容。
import { SHOT_MOVES, readShotlist, shotlistSignature } from "./previsShotlist.js";
// 导演锁定（人工已拍板的内容）：分镜师/走位师/评审都必须先看到它，否则会照原文把旧写法又排进 why/endState。
import { listLocks, locksFactText, lockCoversSegment } from "./directorLocks.js";
// 转场表的"连续空间"判定（用户 2026-11-27）：跨场连续时，下一场第一块要从上一段末态/连通口接手，不能重置。
import { TRANSITIONS_FILE } from "./transitions.js";
// 测试环节的功能记录（用户 2026-11-05）：整场预演视频出完时请记录员确认一次"这个功能点这次跑通没有"。
import { recordTest } from "./recorder.js";
// 问题台账（用户 2026-11-09）：每次挡回由**程序自动**记一条（带 fingerprint 复发计数）；
//   段准备时把"这一场这一段踩过的坑"直接喂给分镜师/走位师，不再每次从零试。
import { logIssue, issuesForTopic, pitfallsFact } from "./issues.js";
// 取消任务要**立刻停**（用户 2026-10-26）：子进程（node 预演 / Blender）统一走 runChild。
import { runChild, isJobCanceled } from "./jobCancel.js";
// 预演开始前的走位几何校验（用户 2026-11-16）：藏身点 / 瞬移 / 跨场转移 / 终点出口。
//   纯函数 + 一层任务读写壳；失败即列全部问题，不改数据（settings.previs.blockingCheck="warn" 只记录）。
import { checkBlockingForJob, repairBlockingPositions, segmentEvidence } from "./blockingCheck.js";
// 碰撞体积（人胶囊 + 家具体量）：家具"离门多远"的事实与走位校验共用同一份几何（唯一口径）。
import { doorAndFurnitureFacts } from "./collision.js";
// 准备任务资源记账：等 GPU / 等场景锁时让出 LLM 槽位（用户 2026-11-20）。
import { markResourceWait, clearResourceWait } from "./prepRuntime.js";

// 两个环节的 agent id（**唯一口径**）：候选「分镜师」一个、评审一个。
//   注意文件名映射（照 previs:space → previs.space.txt 的规则）：冒号落成点 ⇒ previs.shots.txt / previs.shots.review.txt。
export const PREVIS_SHOTS_AGENT = "previs:shots";
// **走位师独立成一个 agent**（用户 2026-10-24 定：镜头表与走位表分开）：
//   排镜要盯"哪句给近景、切点在哪"，走位要盯"人怎么走、承载面/姿势对不对"——两件事混在一个输出里，
//   模型的注意力会互相挤占（实测：镜头对了走位写反、走位对了镜头跨段）。
export const PREVIS_BLOCKING_AGENT = "previs:blocking";
export const PREVIS_SHOTS_REVIEW_AGENT = "previs:shots.review";
const SHOTS_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.shots.txt");
const BLOCKING_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.blocking.txt");
const REVIEW_PROMPT = path.join(PROMPTS_DIR, "agents", "previs.shots.review.txt");

// 运镜闭集（与提示词、与下游共用同一套词）：固定 / 推 / 拉 / 左摇 / 右摇。
//   注：下游 tools/blender/previsvideo.py 现已实现 none/pushin/pullout/panleft/panright/trackleft/trackright/rise/lower/tiltup/tiltdown
//   ——本闭集里出现的取值下游都能渲，故这里不再有"暂时拍不出来"的告警（DOWNSTREAM_MOVES 覆盖了闭集）；
//   若将来闭集里新增了下游还没实现的取值，renderShots 会**如实提示**（见下）。
//   取值定义在 lib/previsShotlist.js（镜头设计与这里共用一份，不另写第二套）。
const MOVES = SHOT_MOVES;
// 下游真能渲的运镜（用于如实告警，不改变镜头表）——与 previsvideo.py 的 SUPPORTED_MOVES、previs-video.mjs 的 SUPPORTED_MOVES 同一份口径。
const DOWNSTREAM_MOVES = ["none", "pushin", "pullout", "panleft", "panright", "trackleft", "trackright", "rise", "lower", "tiltup", "tiltdown"];
const FPS = 24;
// 镜头自检的**规则版本**（改判据就 +1）：整场计划里记着这个数，版本一变旧计划会被重新复查，
//   不会出现"规则改了、旧计划里的坏镜头继续往下流"（用户 2026-11-06：机位抬到天花板上凑距离）。
const SHOT_GATE_VERSION = 4;
//   v2：机位必须在房间内（反"抬到天花板上凑距离"）。
//   v3：白屏判据（POV 离目标过近、机位贴着墙/天花/地面）。
//   v4：景别改成"到身体中心"的距离（以前用最近的点，合格的中景也被判成特写）。

// 三套「取向」——**为什么必须点名**（用户要的是"多套**不同**的机位＋运镜"）：只换一句"再来一套"，实测模型会给出几乎相同的一版
//   （同一批机位、同样的推镜）；把"这一套该偏什么"写进材料，三套才会真的分道扬镳。
//   第 1 套**不再固定"建立镜头"**（用户 2026-10-24：只有新场景第一段才需要交代环境，后续段跟随事件走）。
//   **差异只写在拍法上**（谁占画面、切在哪、景别节奏）——坐标由程序解，不在这里比机位。
const ORIENTATIONS = [
  "按剧情走（默认）：景别与切点由这一段要演的事件决定，不为交代空间单独加镜头；只有本场第一块才用全景建立空间。",
  "贴人物情绪：**让主体占画面**（近景为主，少用全景），切在情绪转折的那一下，让观众看清脸上的变化。",
  "细节插入 / 节奏：用**局部特写与短镜快切**控制节奏，把戏切在「动作结果落地 / 信息交代完 / 情绪转过」的那一刻。",
];
const GENERIC_ORIENTATION = "换一种拍法：**不要**重复前面方案已经用过的景别顺序与切点节奏，换一种取舍（谁占画面、切在哪）。";

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// **previs:shots 的分支判定**（纯函数，便于测试；用户 2026-11-16 定）：
//   有合法 `shotlist.json` → **只解机位**（不生成镜头内容、不并行三套、不评审、不按评审拍板）；
//   没有 / 形状不合法 → 旧口径（分镜师整场排），机位同样由程序解、同样做关键帧校验（旧任务兼容）。
export function shotlistRunPlan(shotlistRes) {
  const ok = Boolean(shotlistRes?.ok && shotlistRes?.shotlist);
  return {
    mode: ok ? "shotlist" : "legacy",
    reason: ok ? "" : (shotlistRes?.exists ? "shotlist-invalid" : "shotlist-absent"),
    generateShotContent: !ok,   // 是否让分镜师生成镜头内容
    parallelProposals: !ok,     // 是否并行三套方案
    review: !ok,                // 是否让评审比较三套
    pickByReview: !ok,          // 是否按评审推荐拍板选套
    solveCameras: true,         // 两条分支都由程序解机位
    verifyFrames: true,         // 两条分支都做关键帧视觉校验（旧数据只告警不重解）
  };
}

// 帧数网格锚：下游 H3 的 length 网格是 `17g+5`——给 agent 一个"总帧数取到哪"的锚，程序**只算锚、不替它分镜**。
export function frameGridTarget(estSeconds, fps = FPS) {
  const want = Math.round((Number(estSeconds) || 0) * fps);
  const g = Math.max(0, Math.round((want - 5) / 17));
  return 17 * g + 5;
}

// 一套方案的总帧数（纯结构求和）。
export function totalFrames(shots) {
  return (Array.isArray(shots) ? shots : []).reduce((n, s) => n + (Number(s?.frames) || 0), 0);
}

// **单镜帧数上限**：下游 H3 单条 15 秒 → 24fps 下最多 360 帧。
export const MAX_SHOT_FRAMES = Math.round(15 * FPS);

// **哪些"被挡回"的 phase 必须强制重建这一块**（不能只复查就沿用）：复查只能看计划本身的
//   结构/几何，看不了"渲出来是不是白屏""机位根本解不出""走位几何校验不过"这类沉在产物/求解器里的问题；
//   只复查就沿用 = 拿同一份坏计划反复渲（实障：第 7 段连败 9 次）。
export function mustForceRebuild(phase) {
  return /^(blank-clips-reject|blocking-physical-reject|blocking-continuity-reject|camera-solve-reject|blocking-check|shot-duration)$/
    .test(String(phase || ""));
}

// **确定性拆镜**（纯函数）：单镜超过帧上限就按帧拆成多镜（切点落在镜头边界），
//   内容字段（shotSize/subject/subjectAction/content/move/why/camera/cameraDef…）原样保留；
//   总帧数守恒。帧数不是正整数的镜不在这里判（交给既有校验如实报）。
export function splitOverlongShots(shots, { maxFrames = MAX_SHOT_FRAMES } = {}) {
  const list = Array.isArray(shots) ? shots : [];
  const out = [];
  const splits = [];
  const max = Math.max(1, Math.floor(Number(maxFrames) || MAX_SHOT_FRAMES));
  for (let i = 0; i < list.length; i += 1) {
    const shot = list[i];
    const frames = Number(shot?.frames);
    if (!Number.isFinite(frames) || frames <= 0 || frames <= max) {
      out.push(shot);
      continue;
    }
    const parts = Math.ceil(frames / max);
    const base = Math.floor(frames / parts);
    const rem = frames - base * parts;
    const framesOf = Array.from({ length: parts }, (_, k) => base + (k < rem ? 1 : 0));
    const sum = framesOf.reduce((a, b) => a + b, 0);
    if (!framesOf.every((f) => f >= 1) || sum !== frames) {
      return { ok: false, shots: list, splits: [], error: `第 ${i + 1} 镜 ${frames} 帧无法按 ${max} 帧上限拆分` };
    }
    framesOf.forEach((f, k) => {
      out.push({ ...shot, frames: f, splitOf: i + 1, splitPart: k + 1, splitParts: parts });
    });
    splits.push({ shot: i + 1, frames, parts: framesOf });
  }
  return { ok: true, shots: out, splits };
}

// 结构归一 + 校验（**只判形状，不判内容**）：
//   · **内容层是主路径**（用户 2026-11-16 定：先定镜头内容，再解机位）：每镜给
//     `shotSize`（景别闭集）/ `subject` / `subjectAction` / `content` / `frames` / `move` / `why`；
//     **坐标不归模型**——cameraDef 由 lib/cameraSolve.js 在拍板后按内容 + 空间 + 走位解出来。
//   · **向后兼容**：旧镜头表带 `cameraDef{pos,lookAt,lens}`（或 `camera` 命中机位表）的照旧收下，
//     不因为口径升级就把历史任务全判坏（旧数据保留原坐标、不重算）。
//   坏镜**如实剔除并记数**（不猜、不补）；剩下的照原样保留。
export function normalizeShots(raw, camIds, { occupants = null } = {}) {
  const list = Array.isArray(raw?.shots) ? raw.shots : [];
  const ids = Array.isArray(camIds) ? camIds : [];
  const occSet = Array.isArray(occupants) ? occupants : null;
  const shots = [];
  const bad = [];
  const num3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(Number(n)));
  list.forEach((s, idx) => {
    // 机位标识：内容层 schema 不再由模型给，缺就按镜号造一个稳定 id（下游只把它当名字用）。
    const no = Number.isFinite(Number(s?.no)) ? Math.round(Number(s.no)) : idx + 1;
    const camera = String(s?.camera ?? "").trim() || `shot${no}`;
    const frames = Math.round(Number(s?.frames));
    const move = String(s?.move ?? "none").trim().toLowerCase();
    const why = String(s?.why ?? "").trim();
    // 第一人称 POV（用户 2026-10-28）：`pov`＝这一镜是谁的眼睛（逐字用站位表里的名字）。
    //   名字不在本场站位表里就当没写（不许凭空造一个"视角角色"）；镜头本身照常保留。
    const povRaw = String(s?.pov ?? "").trim();
    const pov = povRaw && (!occSet || occSet.includes(povRaw)) ? povRaw : "";
    // **内容层字段**（用户 2026-11-16）：景别 / 主体 / 主体在做什么 / 画面里要看到什么。
    const shotSize = normalizeShotSize(s?.shotSize);
    const subject = String(s?.subject ?? "").trim();
    const subjectAction = String(s?.subjectAction ?? "").trim();
    const content = String(s?.content ?? "").trim();
    const defSource = s?.cameraDef && typeof s.cameraDef === "object" ? s.cameraDef : s;
    const hasDef = num3(defSource?.pos) && num3(defSource?.lookAt) && Number.isFinite(Number(defSource?.lens));
    const problems = [];
    if (hasDef && !(Number(defSource.lens) >= 10 && Number(defSource.lens) <= 300)) problems.push(`cameraDef.lens 必须在 10–300 之间（${defSource?.lens}）`);
    // 没给 cameraDef 的（新 schema）必须有内容层四件套；否则既没坐标也没内容，没法解机位。
    if (!hasDef) {
      if (!shotSize) problems.push(`缺 shotSize（景别，只能是 ${SHOT_SIZES.join(" / ")}）`);
      if (!subject) problems.push("缺 subject（这一镜拍谁 / 拍哪件东西）");
      if (!content) problems.push("缺 content（画面里要看到什么）");
      // 旧口径：机位 id 打在机位表里也认（历史数据/手工镜头表）。
      if ((!shotSize || !subject || !content) && !pov && !ids.includes(camera)) {
        problems.push(`没给 cameraDef、也没写全内容层，机位「${camera}」也不在机位表里`);
      }
    }
    if (!Number.isFinite(frames) || frames <= 0) problems.push(`frames 不是正整数（${s?.frames}）`);
    if (!MOVES.includes(move)) problems.push(`move「${move}」不在闭集（${MOVES.join("/")}）`);
    if (!why) problems.push("缺 why（没写这一镜为什么这么拍）");
    if (problems.length) { bad.push({ shot: s, problems }); return; }
    const out = { camera, frames, move, why };
    if (hasDef) {
      out.cameraDef = {
        pos: defSource.pos.map(Number),
        lookAt: defSource.lookAt.map(Number),
        lens: Number(defSource.lens),
      };
    }
    if (shotSize) out.shotSize = shotSize;
    if (subject) out.subject = subject;
    if (subjectAction) out.subjectAction = subjectAction;
    if (content) out.content = content;
    if (pov) out.pov = pov;
    // 单拍某人/切镜镜头：不在程序里"把全员框进来"（透传给渲染端，见 previsvideo.py 的 CAMERA-FIT-SKIP）。
    if (s?.autoFit === false) out.autoFit = false;
    if (move === "pushin" || move === "pullout") out.amount = clamp(Number(s?.amount ?? 0.12), 0, 0.3);
    shots.push(out);
  });
  return { shots, bad };
}

function buildSystem(promptText, agentId) {
  // 与 previs:space 同口径：提示词正文 + 该环节内联的技能正文（这两个环节**没有 read_skill 入口** → 技能内联）。
  return [promptText, agentSkillNotes(agentId)].filter(Boolean).join("\n\n");
}

// 走位表（blocking）归一 + 校验（**只判形状，不判内容**）——与 normalizeShots 的"选择性剔除"同一取舍。
//   · occupant 必须是本场景【可用站位】里已有的角色（**不许凭空加人**）——写错就整条 actor 剔除；
//   · 每个关键帧：t 落在 0..本段时长；pos 是 3 个数字、z≈0（脚下在地面上）；heading 是数字；action 逐字在姿势清单里；
//   · 坏关键帧**如实剔除并记数**（不猜、不补）；整条 actor 一个合法帧都没有就**剔除该 actor**。
//   为什么"剔"而不是"整份作废"：一套方案里偶尔写错一帧，不该把整套有用的方案一起丢掉；剔了哪几条如实落在 bad 里，供人核对。
export function normalizeBlocking(raw, { occupants, poses, durationSeconds, grounds, postures, supportAreas } = {}) {
  const b = raw?.blocking;
  // 跨场景转移标记（`transition` / `sceneTransition` / `transfer`）：**块级**字段，校验器要用（跨场必须交代怎么过去的）。
  //   以前归一化只留 actors，块级字段被静默丢掉 → 校验器永远看不到转移标记。这里原样保留（形状不对时由校验器报）。
  const transition = b?.transition ?? b?.sceneTransition ?? b?.transfer ?? raw?.transition ?? null;
  const actors = [];
  const bad = [];
  const fixed = [];
  if (b == null) return { actors, bad, fixed, missing: true, transition };
  const occSet = Array.isArray(occupants) ? occupants : [];
  const poseSet = Array.isArray(poses) ? poses : [];
  const dur = Number(durationSeconds) || 0;
  const zTol = 0.12;    // pos.z 容差：给一点点浮点余量（台面/地面都是真实存在的面）
  // **承载面是一组面，不是一个高度**（用户 2026-11-01 实障）：以前把场景注册表里那个"躺在台上"的
  //   slot 的 z 当**唯一**承载面、把 slot 的姿势当硬约束 → 女主从台上下来之后每一帧都被判非法
  //   或被强制改回 Lie_Supine，9 个段的走位/位置关系图完全一样（MD5 相同），预演里她永远躺着。
  //   现在只核对"脚落在某个真实存在的面上（地面 0 / 台面 0.8…）"；用哪个面、什么姿势归走位师。
  const supportsOf = (who) => {
    const g = grounds?.[who];
    if (Array.isArray(g)) return g.map(Number).filter((v) => Number.isFinite(v));
    return Number.isFinite(Number(g)) ? [Number(g)] : [0];
  };
  const list = Array.isArray(b?.actors) ? b.actors : [];
  for (const a of list) {
    const occupant = String(a?.occupant ?? "").trim();
    if (!occupant) { bad.push({ occupant: "(空)", problems: ["缺 occupant"] }); continue; }
    if (!occSet.includes(occupant)) { bad.push({ occupant, problems: [`occupant「${occupant}」不在本场景站位表里（不许凭空加人）`] }); continue; }
    const supports = supportsOf(occupant);
    const keys = [];
    const problems = [];
    for (const k of (Array.isArray(a?.keys) ? a.keys : [])) {
      const t = Number(k?.t);
      const pos = Array.isArray(k?.pos) ? k.pos.map(Number) : null;
      const heading = Number(k?.heading);
      let action = String(k?.action ?? "").trim();
      const kp = [];
      if (!Number.isFinite(t) || t < 0 || t > dur) kp.push(`t=${k?.t} 不在 0..${dur}`);
      if (!pos || pos.length !== 3 || !pos.every(Number.isFinite)) kp.push(`pos 不是 3 个数字（${JSON.stringify(k?.pos)}）`);
      // **承载面不只查高度，还要查水平范围**（用户 2026-11-24 实障 job-c96975：人躺 z=台面高度、x=0.56 已出台面 0.5，
      //   白模把她渲成悬在过道上。老逻辑只看 z，所以"高度对、位置飞出去"完全放行）。
      //   只对躺/坐/跪/蹲这类"必须贴着承载物"的姿势生效；站在地面（z≈0）不限水平位置。
      //   **越界不剔帧，改成几何吸附**（用户 2026-11-25 实障 job-34fbad：硬剔导致整块走位为空 →
      //   位置图回退成"场景全景图"（里面站着两个拆件工），比坐标偏更糟）：水平夹进承载面、z 贴到该面高度。
      //   放在 z 硬校验**之前**：z 写偏（如 0.75 vs 台面 1.0）也走吸附，而不是直接判非法丢掉这一帧。
      //   **夹的是"身体"不是"中心点"**（用户 2026-11-28 实障 job-e8a421：中心点夹到台沿 x=0.4 后，
      //   0.5m 宽的身体仍有一半悬在台外）——按姿态算身体占地（躺/趴沿 heading 长 1.7m、宽 0.5m；
      //   坐/跪/蹲约 0.6m 见方），把整副身体收进台面内；台面实在放不下就居中放（并如实记一条）。
      else if (SUPPORTED_POSE.test(action) && pos[2] > 0.05
        && Array.isArray(supportAreas?.[occupant]) && supportAreas[occupant].length) {
        const areas = supportAreas[occupant];
        const hd = (Number.isFinite(heading) ? heading : 0) * Math.PI / 180;
        const lying = /lie|sleep|躺|趴/i.test(action);
        const halfLen = lying ? LYING_BODY_LEN / 2 : SUPPORTED_HALF;
        const halfWid = lying ? LYING_BODY_WID / 2 : SUPPORTED_HALF;
        // heading 0＝头朝 +Y（与白模同口径）：长轴沿 (sin h, cos h)。
        const dx = Math.abs(Math.sin(hd)) * halfLen + Math.abs(Math.cos(hd)) * halfWid;
        const dy = Math.abs(Math.cos(hd)) * halfLen + Math.abs(Math.sin(hd)) * halfWid;
        const clampArea = (a) => {
          const loX = a.cx - a.hx + dx; const hiX = a.cx + a.hx - dx;
          const loY = a.cy - a.hy + dy; const hiY = a.cy + a.hy - dy;
          const fits = loX <= hiX && loY <= hiY;
          return {
            fits,
            x: fits ? Math.min(Math.max(pos[0], loX), hiX) : a.cx,
            y: fits ? Math.min(Math.max(pos[1], loY), hiY) : a.cy,
          };
        };
        const insideArea = (a) => Math.abs(pos[0] - a.cx) <= a.hx - dx + 0.02 && Math.abs(pos[1] - a.cy) <= a.hy - dy + 0.02;
        const hit = areas.find(insideArea);
        const near = hit || areas
          .map((a) => ({ a, d: Math.hypot(pos[0] - a.cx, pos[1] - a.cy) }))
          .sort((x, y) => x.d - y.d)[0].a;
        const tgt = clampArea(near);
        const moved = Math.abs(pos[0] - tgt.x) > 1e-6 || Math.abs(pos[1] - tgt.y) > 1e-6;
        if (moved) {
          fixed.push(`${occupant} t=${t}：(${pos[0]},${pos[1]}) ${hit ? "身体压出承载面" : "在承载面外"} → 收进「${near.name}」(${tgt.x.toFixed(2)},${tgt.y.toFixed(2)})，z=${near.z}`);
          pos[0] = tgt.x; pos[1] = tgt.y;
        }
        if (Math.abs(pos[2] - near.z) > zTol) {
          fixed.push(`${occupant} t=${t}：承载面高度 ${pos[2]} → ${near.z}（吸附到「${near.name}」台面）`);
        }
        pos[2] = near.z;
        if (!tgt.fits) {
          fixed.push(`${occupant} t=${t}：「${near.name}」台面（${(near.hx * 2).toFixed(2)}×${(near.hy * 2).toFixed(2)}m）放不下整副身体，已把身体中心放在台面中央`);
        }
      }
      else if (!supports.some((s) => Math.abs(pos[2] - s) <= zTol)) kp.push(`pos.z=${pos[2]} 不在任何承载面（可站/躺的面：${supports.join(" / ")}）`);
      if (!Number.isFinite(heading)) kp.push(`heading 不是数字（${k?.heading}）`);
      if (!action) kp.push("缺 action");
      else if (!poseSet.includes(action)) kp.push(`action「${action}」不在姿势清单里`);
      if (kp.length) { problems.push(`关键帧 t=${k?.t}：${kp.join("；")}`); continue; }
      // `anchor` 是蹲伏/藏身点的**结构说明**（相对哪件家具/哪一侧/距边缘多少米），校验器要读它；归一化时不能丢。
      //   原样留着（写了字符串/数组也留着）：校验器会明确指出"anchor 写法不对"，比悄悄丢成"缺少 anchor"更好排查。
      keys.push({
        t, pos, heading, action, why: String(k?.why ?? "").trim(),
        ...(k?.jump === true ? { jump: true } : {}),
        ...(k?.anchor != null ? { anchor: k.anchor } : {}),
        // **动作时长/动作类型**（用户 2026-11-29）：走位表可以显式写清这一帧开始的动作要多久、属于哪类，
        //   程序只在缺省时才按"动作对/距离"现算。原样保留，不在归一化时丢掉。
        ...(Number.isFinite(Number(k?.seconds)) && Number(k.seconds) > 0 ? { seconds: Number(k.seconds) } : {}),
        ...(["pose", "walk", "run", "crawl", "sneak", "rolloff", "turn"].includes(String(k?.motion ?? ""))
          ? { motion: String(k.motion) } : {}),
        ...(k?.fromPose ? { fromPose: String(k.fromPose) } : {}),
        ...(k?.toPose ? { toPose: String(k.toPose) } : {}),
      });
    }
    keys.sort((x, y) => x.t - y.t);
    if (!keys.length) { bad.push({ occupant, problems: problems.length ? problems : ["没有任何合法关键帧"] }); continue; }
    const out = { occupant, relations: String(a?.relations ?? "").trim(), keys };
    if (problems.length) out.bad = problems;    // 剔掉的坏帧如实留着，供人核
    actors.push(out);
  }
  return { actors, bad, fixed, missing: !actors.length, transition };
}

// 走位的**几何检测**（2026-11-02 用户定：程序只检测、不兜底）：穿模 / 瞬移 / 人物互撞 / 跨块接续。
//   检测到冲突由 runBlocking 把事实退回模型改；程序**不改坐标**。
//   2026-11-03 按 StoryBlender 的 animation_planner 补齐三件事：
//     ① 原来只查"关键帧这个点"落不落在体量里，两点之间穿墙查不出来 → 改成**扫掠矩形**整段查；
//     ② 角色之间没有任何净距要求（红绿圆柱站在一起）→ 加**足迹 + 活动余量**的净距；
//     ③ 上一块末状态到本块首帧的位移没人查 → 加**接续**检查（跳变＝人瞬移）。
const CHARACTER_HALF = 0.3;      // 米：站立人形足迹半宽（肩宽/2）
// 米：每个角色额外的活动余量（甩手/跨步）。两人净距 ≥ 1.0m（0.6 足迹 + 0.2 余量×2）——
//   StoryBlender 用 0.5（净距 1.6m），实测会把"并排站着说话"也判成冲突，按我们的场景收到 0.2。
const CHARACTER_PADDING = 0.2;
const LYING_GAP = 0.4;           // 米：躺着的人不甩手，净距按这个算（停尸床上并排是合法的）
// 坐/跪/躺这类姿势是按"承载面"定义的（椅子/台面），位置本来就贴在家具上，不参与"点落在体量内"判定；
//   不排除的话每个躺姿关键帧都会被报一次穿模（实测 job-275842 停尸间 16 段全中）。
const SUPPORTED_POSE = /lie|lying|sleep|sit|crouch|kneel|lounge|躺|坐|跪/i;
// 身体占地（米）：躺/趴 = 长 1.7（默认身高）× 宽 0.5；坐/跪/蹲只按**落座接触面**算 ≈0.4 见方
//   （坐在台沿、腿垂到台外是合法的，不能按整个身体把人也推回台中央）。
//   承载面吸附夹的是**整副身体**，不是中心点（用户 2026-11-28：只夹中心点，人还是一半悬在台外）。
const LYING_BODY_LEN = 1.7;
const LYING_BODY_WID = 0.5;
const SUPPORTED_HALF = 0.2;

function orient2D(a, b, c) {
  return (b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0]);
}

function segmentsCross2D(a0, a1, b0, b1) {
  const d1 = orient2D(a0, a1, b0); const d2 = orient2D(a0, a1, b1);
  const d3 = orient2D(b0, b1, a0); const d4 = orient2D(b0, b1, a1);
  return ((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0));
}

function pointSegDist2D(p, a, b) {
  const vx = b[0] - a[0]; const vy = b[1] - a[1];
  const L2 = vx * vx + vy * vy;
  let t = L2 > 1e-12 ? ((p[0] - a[0]) * vx + (p[1] - a[1]) * vy) / L2 : 0;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(p[0] - (a[0] + vx * t), p[1] - (a[1] + vy * t));
}

// 两条 2D 线段的最近距离（相交＝0）；用来判两个人**整条路径**有没有贴太近
function segDist2D(a0, a1, b0, b1) {
  if (segmentsCross2D(a0, a1, b0, b1)) return 0;
  return Math.min(
    pointSegDist2D(a0, b0, b1), pointSegDist2D(a1, b0, b1),
    pointSegDist2D(b0, a0, a1), pointSegDist2D(b1, a0, a1),
  );
}

const isLyingAction = (action) => /lie|lying|sleep|躺/i.test(String(action || ""));

// **装饰性体量不是实体**（用户 2026-11-19 实障第 20 段：「壮硕男人 t=1.5s / t=4.5s 埋在「雾气」里面」）。
//   体积雾/烟/汽/尘、以及写了 `opacity < 1` 的半透明盒子：人站进去、机位放进去、视线穿过去都合法。
//   以前把它们当实心墙判，走位被判"埋在体量里"、机位被判"落在体量内部 / 主体被它挡住（可见 0%）"，
//   同一段连封 3 次。白模照样按 space.json 渲这团雾，只是**不参与几何判据**。
const DECOR_BOX = /雾|烟|汽|尘|霾|雨幕|光柱|光晕|fog|smoke|mist|haze|vapor/i;
export function isSolidSpaceBox(b) {
  if (DECOR_BOX.test(String(b?.name || ""))) return false;
  const op = Number(b?.opacity);
  return !(Number.isFinite(op) && op > 0 && op < 1);
}
export function solidSpaceBoxes(boxes) {
  return (Array.isArray(boxes) ? boxes : []).filter(isSolidSpaceBox);
}

// 实心体量归一（穿模/承载面判据共用一份）：去掉地面/天花这类薄板，坐标换成中心+半长。
function solidBoxes(boxes) {
  return solidSpaceBoxes(boxes).map((b) => {
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!c || !s || c.length !== 3 || s.length !== 3) return null;
    let hx = Math.abs(s[0]) / 2;
    let hy = Math.abs(s[1]) / 2;
    const rz = (((Number(b.rotZ) || 0) % 360) + 360) % 360;
    if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
    return { name: String(b?.name || ""), c, hx, hy, hz: Math.abs(s[2]) / 2 };
  }).filter(Boolean).filter((b) => !/地面|天花/.test(b.name) && b.hz > 0.03);
}

// **物理上做不到的动作**（用户 2026-11-06 实障 job-49e157：「宗馨薇飘起来了/站在停尸床上/又坐起来，动作差太多」）：
//   这一类不是"拍得好不好"，是"人做不到"——预演里直接表现为人物腾空、站在家具顶上、一帧之内从躺变站。
//   根因是走位表把**姿势与承载面**各写各的：站姿仍留着台面高度 z=0.85（＝站在停尸床上），
//   躺姿一帧切站姿（＝飘起来），坐在台面上一帧切成蹲地上（＝瞬移下台）。
//   这里只判结构（姿势名 + 高度 + 时间），不判内容；返回的每一条都可以直接喂回走位师。
//   三条：① 人埋在实心体量里；② 站/走/跑却不在墙面高度（台面/床面）；③ 姿态组跳变却缺过渡帧。
const STANDING_POSE = /^(idle|walk|run|sprint|jog|talk|stand)/i;
const isStandingAction = (a) => {
  const s = String(a || "").trim();
  return STANDING_POSE.test(s) && !/sit|crouch|kneel|lie|sleep/i.test(s);
};
const postureGroup = (a) => {
  const s = String(a || "");
  if (/lie|sleep|躺/i.test(s)) return "躺";
  if (/sit|坐/i.test(s)) return "坐";
  if (/crouch|kneel|蹲|跪/i.test(s)) return "蹲跪";
  return "站";
};

// 「人半宽 / 身体表面离墙余量」的**唯一口径**：硬判据（报"贴着/嵌进墙里"）与落盘前兜底修复共用，
//   免得"校验按一套、修复按另一套"（改一处两边一起变）。
const BODY_HALF = 0.25;
const WALL_GAP = 0.2;
const WALL_NAME = /墙|隔断/;
// 名字里带"墙"、其实是**家具/开口**的（「后墙货架-左」「靠墙的柜子」「后墙左侧的木门」「门洞」）不当墙判：
//   以前按"离墙面 0.45m"要求它 → 一条 0.65m 宽的床间通道里人无处可站，兜底修复还把人从 -1.45 推到 -1.60
//   （越推越贴对面的床），第 11 段连续 3 次被拒；门板只有 6cm 厚，却按"墙"把人往旁边推 0.45m，
//   把"躲在门后"的走位推散（第 21 段）。门/窗/门洞本来就是**能走过去的开口**（2026-11-19）。
const FURNITURE_LIKE = /货架|架子|柜|台|床|桌|椅|桶|箱|灯|门|窗|通道/;
const isWallBox = (name) => WALL_NAME.test(String(name || "")) && !FURNITURE_LIKE.test(String(name || ""));

export function hardBlockingIssues(actors, boxes, { boundaries = [] } = {}) {
  const list = solidBoxes(boxes);
  const issues = [];
  // 门/门洞/窗/通道是能穿过去的开口，不算"埋在体量里"（不然"从门口进来"会全被判穿模）。
  const PASSABLE = /门|门洞|入口|通道|窗/;
  // 人自己（以及同场其它角色）在 space.json 里也有占位体量——那不是家具。
  const peopleBoxNames = new Set((Array.isArray(actors) ? actors : []).map((a) => String(a?.occupant || "").trim()).filter(Boolean));
  for (const a of Array.isArray(actors) ? actors : []) {
    const who = String(a?.occupant || "").trim();
    const ks = (Array.isArray(a?.keys) ? a.keys : [])
      .filter((k) => Array.isArray(k?.pos) && k.pos.length === 3 && k.pos.every((v) => Number.isFinite(Number(v))));
    // ① 埋在实心体量里：脚下/身下落在占地内、却比它顶面低 0.15m 以上。
    const buried = new Map();
    for (const k of ks) {
      const p = k.pos.map(Number);
      const b = list.find((x) => !PASSABLE.test(x.name) && !peopleBoxNames.has(x.name)
        && Math.abs(p[0] - x.c[0]) <= x.hx && Math.abs(p[1] - x.c[1]) <= x.hy
        && p[2] >= x.c[2] - x.hz - 0.1 && p[2] < x.c[2] + x.hz - 0.15);
      if (!b) continue;
      const top = Number((b.c[2] + b.hz).toFixed(2));
      const got = buried.get(b.name);
      if (got) got.times.push(Number(k.t));
      else buried.set(b.name, { top, times: [Number(k.t)] });
    }
    for (const [name, v] of buried) {
      const shown = v.times.slice(0, 3).map((t) => `t=${t}s`).join("、") + (v.times.length > 3 ? ` 等 ${v.times.length} 帧` : "");
      issues.push(`${who} 的 ${shown} **埋在「${name}」里面**（这件体量的顶面在 ${v.top}m，走位 pos.z 写得更低）——人陷在体量里，拍它的镜头只会拍到一整块表面；站在/躺在它上面就把 pos.z 写成 ${v.top}`);
    }
    // ② 站/走/跑/说话 是**站在地面**上的姿势：pos.z 还留在台面高度＝站在停尸床/解剖台上。
    const onSurface = new Map();
    for (const k of ks) {
      if (!isStandingAction(k.action)) continue;
      const z = Number(k.pos[2]);
      if (!(z > 0.2)) continue;
      const key = Number(z.toFixed(2));
      const times = onSurface.get(key) || [];
      times.push(Number(k.t));
      onSurface.set(key, times);
    }
    for (const [z, times] of onSurface) {
      const shown = times.slice(0, 3).map((t) => `t=${t}s`).join("、") + (times.length > 3 ? ` 等 ${times.length} 帧` : "");
      issues.push(`${who} 的 ${shown} 是**站姿却站在 ${z}m 高的台面/床上**（站/走/说话这类姿势的 pos.z 必须是地面 0）——要站起来先下到地面，或者这一段就用坐/蹲/躺的姿势`);
    }
    // ③ 姿态组跳变：躺↔站、坐↔蹲/站且高度在 2.5 秒内变了 0.3m 以上＝缺"起身/下台"的过渡帧（预演里就是飘起来/瞬移）。
    //   `jump:true` 只允许省略**镜头切走时的水平位移**；**起身/下台/躺→站这类关键物理动作不许用它省略**
    //   （用户 2026-11-27 实障：第 7 段"从台子上下来"整个过程被 jump 跳过，观众看不懂）。
    for (let i = 1; i < ks.length; i += 1) {
      const dt = Number(ks[i].t) - Number(ks[i - 1].t);
      if (!(dt > 0) || dt > 2.5) continue;
      const g0 = postureGroup(ks[i - 1].action);
      const g1 = postureGroup(ks[i].action);
      const z0 = Number(ks[i - 1].pos[2]);
      const z1 = Number(ks[i].pos[2]);
      const dz = Math.abs(z1 - z0);
      if (ks[i]?.jump === true) {
        // 关键物理动作：躺→其它 / 坐→站 / 从台面落到地面 —— 必须有过渡帧。
        const keyMove = g0 !== g1 && (g0 === "躺" || g1 === "躺" || (z0 > 0.25 && z1 <= 0.25));
        if (keyMove) {
          issues.push(`${who} 在 t=${Number(ks[i - 1].t)}s→${Number(ks[i].t)}s 用 jump 跳过了「${g0}→${g1}」`
            + `（高度 ${z0}m→${z1}m）——起身/下台/躺→站这类关键动作**不许用 jump 省略**，中间必须补过渡帧（例如 坐起→挪到台边→站到地面）`);
        }
        continue;
      }
      if (g0 === g1) continue;                 // 同一姿态组内的上下移动由速度判据管
      if (dz < 0.3 && !((g0 === "躺" && g1 === "站") || (g0 === "站" && g1 === "躺"))) continue;
      issues.push(`${who} 在 t=${Number(ks[i - 1].t)}s→${Number(ks[i].t)}s 之间从「${g0}」直接变「${g1}」`
        + `（高度 ${z0}m→${z1}m，只隔了 ${dt.toFixed(2)}s）——缺起身/下台/上台的过渡帧，预演里会看成飘起来或瞬移；`
        + `中间补一帧（例如 坐起→挪到台边→站到地面）`);
    }
  }
  // ④ **人别嵌进墙里**（用户 2026-11-13 实障：两个拆件工 x=-2，墙内表面 -2.195、人半宽 0.25 → 嵌进去 5cm）。
  //   注意必须用 solidBoxes 归一后的体量（`list`）——space.json 里是 center/size，直接读 hx/hy 全是 0，这条判据会永远不报。
  //   **分两档**（用户 2026-11-19 第 19/21 段）：身体真的穿进墙里＝物理上做不到（硬）；
  //   只是离墙 0.25–0.45m（身体没碰到、只是甩手余量不够）＝舒适余量，只记提醒，别把整段卡死。
  const walls = list.filter((x) => isWallBox(x.name));
  const gapToWall = (p, w) => Math.hypot(
    Math.max(0, Math.abs(p[0] - w.c[0]) - w.hx),
    Math.max(0, Math.abs(p[1] - w.c[1]) - w.hy),
  );
  for (const a of (walls.length ? (Array.isArray(actors) ? actors : []) : [])) {
    const who = String(a?.occupant || "").trim();
    const embedded = [];
    const hugging = [];
    for (const k of (Array.isArray(a?.keys) ? a.keys : [])) {
      const p = (k?.pos || []).map(Number);
      if (p.length !== 3 || !p.every(Number.isFinite)) continue;
      const b = walls.find((w) => gapToWall(p, w) < BODY_HALF + WALL_GAP
        && p[2] >= w.c[2] - w.hz - 0.3 && p[2] <= w.c[2] + w.hz + 0.3);
      if (!b) continue;
      const line = `t=${Number(k.t)}s（${p.map((v) => v.toFixed(2)).join(",")}，墙「${b.name}」）`;
      if (gapToWall(p, b) < BODY_HALF) embedded.push(line);
      else hugging.push(line);
    }
    if (embedded.length) {
      issues.push(`${who} 的走位**嵌进墙里**：${embedded.slice(0, 3).join("、")}${embedded.length > 3 ? ` 等 ${embedded.length} 处` : ""}`
        + `——人半宽 ${BODY_HALF}m，身体已经穿进墙面，渲出来会被墙切开；把人挪到墙内侧 ${(BODY_HALF + WALL_GAP).toFixed(2)}m 以外`);
    } else if (hugging.length) {
      issues.push(`${who} 的走位贴着墙（${hugging.slice(0, 3).join("、")}${hugging.length > 3 ? ` 等 ${hugging.length} 处` : ""}）`
        + `——身体没进墙，只是离墙内表面不到 ${(BODY_HALF + WALL_GAP).toFixed(2)}m（甩手余量不足）；能挪就挪，不影响这一段往下渲`);
    }
  }
  // ⑤ **追人的一方必须跟着被追的人跑**（用户 2026-11-13：两个拆件工"跑的完全就是反方向"、"摆的初始位置就不对"）。
  //   判据两件事：① 追的人净位移要和被追的人**同向**（dot < -0.5 ＝ 一正一反）；② 追的人起步不能已经在那个人**前方**。
  //   "谁在追"从语义文本（relations / why）里读——动作名只有 Sprint_Loop 这类姿势，读 action 永远读不到"追"（旧判据因此从不生效）。
  const textOf = (a) => [a?.relations, ...((Array.isArray(a?.keys) ? a.keys : []).map((k) => k?.why))]
    .map((s) => String(s || "")).join(" ");
  // 「追兵」是**名词**：被追的人也会写"位于两名追兵前方/与身后追兵保持 3m"，不能据此把她判成追的人
  //   （2026-11-19 实障：19 段把「宗馨薇」判成 chaser，再拿她跟别人比方向，报"追的人倒着跑"）。
  const chaseOf = (a) => /追|赶|扑/.test(textOf(a).replace(/追兵/g, "").replace(/被追/g, ""));
  const moves = [];
  for (const a of Array.isArray(actors) ? actors : []) {
    const ks = (Array.isArray(a?.keys) ? a.keys : []).filter((k) => Array.isArray(k?.pos) && k.pos.length === 3 && k.pos.every((v) => Number.isFinite(Number(v))));
    const who = String(a?.occupant || "").trim();
    const chase = chaseOf(a);
    if (ks.length < 2) { moves.push({ who, dx: 0, dy: 0, chase, p0: ks[0] ? ks[0].pos.map(Number) : null }); continue; }
    const p0 = ks[0].pos.map(Number); const p1 = ks[ks.length - 1].pos.map(Number);
    moves.push({ who, dx: p1[0] - p0[0], dy: p1[1] - p0[1], chase, p0 });
  }
  const byLen = moves.slice().sort((x, y) => Math.hypot(y.dx, y.dy) - Math.hypot(x.dx, x.dy));
  // 被追的人＝不写"追"的、位移最大的那个（找不到才退回全场位移最大的人）。
  const pursued = byLen.find((m) => !m.chase) || byLen[0];
  const ref = pursued ? Math.hypot(pursued.dx, pursued.dy) : 0;
  for (const m of moves) {
    if (!m.chase || !pursued || m === pursued || ref < 0.3) continue;
    const len = Math.hypot(m.dx, m.dy);
    if (len < 0.3) continue;
    const dot = (m.dx * pursued.dx + m.dy * pursued.dy) / (len * ref);
    if (dot < -0.5) {
      issues.push(`「${m.who}」在做「追」的动作，但净位移方向（Δx=${m.dx.toFixed(2)}, Δy=${m.dy.toFixed(2)}）`
        + `和「${pursued.who}」（Δx=${pursued.dx.toFixed(2)}, Δy=${pursued.dy.toFixed(2)}）相反`
        + `——追人的人要跟着被追的人同一个方向跑（只在后面留距离），不能倒着跑`);
      continue;
    }
    if (m.p0 && pursued.p0) {
      // 沿被追者前进方向投影 > 1.5m ＝ 追的人明显跑到前面去了（实障：两个拆件工在她前方 2.15m、还往反方向跑）。
      //   阈值不能太小：走廊里"她在右道、追兵在左道"本来就可能有 1m 以内的纵向差（并行追击），那是合法的。
      const ahead = ((m.p0[0] - pursued.p0[0]) * pursued.dx + (m.p0[1] - pursued.p0[1]) * pursued.dy) / ref;
      if (ahead > 1.5) {
        issues.push(`「${m.who}」在追，但开场位置已经跑到「${pursued.who}」**前方 ${ahead.toFixed(2)}m**（沿她的前进方向）`
          + `——追的人必须在她身后起步（她朝 +Y 跑，追的人 y 要比她小），不能先站到前面去`);
      }
    }
  }
  // ⑥ 「推门 / 开门 / 敲门」必须真的站在门旁边（用户 2026-11-13 实障：她站在走廊右侧 x=1.5 做 Push_Loop，
  //   而左侧那扇门在 x=-2.16——离门 3.7m，画面上就是"凭空推空气"）。
  const DOOR_ACTION = /push|open|door|knock|推门|开门|敲门|拧/i;
  const doorBoxes = list.filter((x) => /门|门洞|入口|通道口/.test(String(x.name || "")) && !/门楣/.test(String(x.name || "")));
  if (doorBoxes.length) {
    for (const a of Array.isArray(actors) ? actors : []) {
      const who = String(a?.occupant || "").trim();
      const far = [];
      for (const k of (Array.isArray(a?.keys) ? a.keys : [])) {
        if (!DOOR_ACTION.test(String(k?.action || ""))) continue;
        const p = (k?.pos || []).map(Number);
        if (p.length !== 3 || !p.every(Number.isFinite)) continue;
        // 点到门体量（XY 平面）的距离：人身体的中心离门面 >1.2m 就是够不着。
        const d = Math.min(...doorBoxes.map((bx) => Math.hypot(
          Math.max(0, Math.abs(p[0] - bx.c[0]) - bx.hx),
          Math.max(0, Math.abs(p[1] - bx.c[1]) - bx.hy),
        )));
        if (d > 1.2) far.push(`t=${Number(k.t)}s（离最近的门 ${d.toFixed(2)}m）`);
      }
      if (far.length) {
        issues.push(`${who} 在做「推门/开门」的动作，但人没站在门边：${far.slice(0, 3).join("、")}`
          + `——伸手够不到门（要站在门面外侧 0.6–1.2m），先把人走到那扇门前再做这个动作`);
      }
    }
  }
  // ⑦ 跑/走的动作不能**原地不动**（用户 2026-11-13 实障：她后半段 6 秒站在原地放 Sprint_Loop，等于原地滑步）。
  const RUN_ACTION = /sprint|run|jog|walk/i;
  const SPRINT_ACTION = /sprint|run|jog/i;
  for (const a of Array.isArray(actors) ? actors : []) {
    const who = String(a?.occupant || "").trim();
    const ks = (Array.isArray(a?.keys) ? a.keys : [])
      .filter((k) => Array.isArray(k?.pos) && k.pos.length === 3 && k.pos.every((v) => Number.isFinite(Number(v))))
      .slice().sort((x, y) => Number(x.t) - Number(y.t));
    const still = [];
    const slowRun = [];
    for (let i = 1; i < ks.length; i += 1) {
      const dt = Number(ks[i].t) - Number(ks[i - 1].t);
      if (!(dt > 0.2) || ks[i].jump === true) continue;
      // **两端都是跑/走**才算"一路都在跑"：Sprint→Push/Idle 的那一段是"跑到门前停住"，不算原地跑。
      if (!RUN_ACTION.test(String(ks[i - 1].action || ""))) continue;
      if (!RUN_ACTION.test(String(ks[i].action || ""))) continue;
      const d = Math.hypot(Number(ks[i].pos[0]) - Number(ks[i - 1].pos[0]), Number(ks[i].pos[1]) - Number(ks[i - 1].pos[1]));
      if (d / dt < 0.15) still.push(`t=${ks[i - 1].t}s→${ks[i].t}s（只挪了 ${d.toFixed(2)}m）`);
      // **跑/冲刺必须按真速度**（用户 2026-11-14："跑起来还是像原地踏步"）：2.5–3.5 m/s 才是跑。
      //   以前只判"别静止"，结果 10 秒摊 3m（0.3 m/s）也算过 → 渲出来就是原地滑步。
      if (SPRINT_ACTION.test(String(ks[i - 1].action || "")) && SPRINT_ACTION.test(String(ks[i].action || ""))
        && dt >= 0.5 && d / dt < 1.5) {
        slowRun.push(`t=${ks[i - 1].t}s→${ks[i].t}s（${(d / dt).toFixed(2)} m/s）`);
      }
    }
    if (still.length) {
      issues.push(`${who} 在做跑/走的动作却**几乎原地不动**：${still.slice(0, 3).join("、")}`
        + `——预演里会看成原地滑步/空蹬；要么真给这段位移，要么停住的那几秒换成 Idle_Loop 这类原地姿势`);
    }
    if (slowRun.length) {
      issues.push(`${who} 的跑/冲刺段**速度只有 ${slowRun.slice(0, 2).join("、")}**（真实跑是 2.5–3.5 m/s）`
        + `——把整段摊平就会渲成原地踏步；只在**被拍到的那 1–2 秒**给真位移（0.8 秒 2.5m / 1.2 秒 3.6m），`
        + `镜头切走之后的时间换 Idle_Loop 或慢走（观众看不到）`);
    }
  }
  return issues;
}

// **走位嵌墙·落盘前几何兜底**（用户 2026-11-18 实障 job-a67671 第 7 段：壮硕男人的走位 t=0s (-1.75,4.55,0.00)、
//   t=3.5s (-2.60,2.80,0.00) 都嵌进「后墙左侧的深绿色门」里，走位师重试 3 轮仍改不动 → 这一段永远被物理闸门拒收）。
//   这里做**纯几何**修复：只动 pos——把落进墙体（与 hardBlockingIssues ④ 同一判据：身体表面已进墙）的 key
//   沿**最近的面法线**推到墙外，身体表面离墙内表面留 WALL_GAP + clearance；再夹进房间边界。
//   动作 / 朝向 / 时间**一律不动**；推不出去（房间本身太窄、夹在两面墙之间）就不动，
//   交给 hardBlockingIssues 照旧如实报错——**不伪造**"已修好"。
//   家具（非墙）不走这里：人陷在台子/货架里由埋入判据负责，改了 z 会破坏"站/坐/躺"的语义。
export function clampBlockingToBoxes(actors, boxes, { clearance = 0.05, room = null } = {}) {
  const list = solidBoxes(boxes);
  const walls = list.filter((x) => isWallBox(x.name));
  const limits = room || roomLimitsOf(boxes);
  const inWall = (p, w) => Math.abs(p[0] - w.c[0]) <= w.hx + BODY_HALF + WALL_GAP
    && Math.abs(p[1] - w.c[1]) <= w.hy + BODY_HALF + WALL_GAP
    && p[2] >= w.c[2] - w.hz - 0.3 && p[2] <= w.c[2] + w.hz + 0.3;
  const inRoom = (x, y) => !limits
    || (x >= limits.xMin && x <= limits.xMax && y >= limits.yMin && y <= limits.yMax);
  const clampRoom = (x, y) => (limits
    ? [Math.min(Math.max(x, limits.xMin), limits.xMax), Math.min(Math.max(y, limits.yMin), limits.yMax)]
    : [x, y]);
  const clamped = [];
  const out = (Array.isArray(actors) ? actors : []).map((a) => {
    if (!Array.isArray(a?.keys)) return a;
    const keys = a.keys.map((k) => (Array.isArray(k?.pos) ? { ...k, pos: k.pos.map(Number) } : k));
    for (const k of keys) {
      if (!Array.isArray(k?.pos) || !k.pos.every(Number.isFinite)) continue;
      const from = k.pos.slice();
      // 一面墙一面墙地解（角落会同时贴两面）：最多 4 遍，避免来回推。
      let hitWall = null;
      for (let pass = 0; pass < 4; pass += 1) {
        const w = walls.find((x) => inWall(k.pos, x));
        if (!w) break;
        hitWall = hitWall || w;
        const lx = w.hx + BODY_HALF + WALL_GAP + clearance;
        const ly = w.hy + BODY_HALF + WALL_GAP + clearance;
        // 四个最近面：|位移| 最小的那个方向就是最近的面法线。
        const cands = [
          [w.c[0] + lx, k.pos[1]], [w.c[0] - lx, k.pos[1]],
          [k.pos[0], w.c[1] + ly], [k.pos[0], w.c[1] - ly],
        ].map(([x, y]) => clampRoom(x, y))
          .map(([x, y]) => ({ x, y, d: Math.hypot(x - k.pos[0], y - k.pos[1]) }))
          .sort((p, q) => p.d - q.d);
        // 只接受"推完真的出了这面墙、且仍在房间里"的方向；一个都没有 ＝ 房间太窄 → 原样留着，如实报。
        const pick = cands.find((c) => {
          if (!inRoom(c.x, c.y)) return false;
          const probe = [c.x, c.y, k.pos[2]];
          return !walls.some((x) => inWall(probe, x));
        });
        if (!pick) break;
        k.pos = [pick.x, pick.y, k.pos[2]];
      }
      if (k.pos[0] !== from[0] || k.pos[1] !== from[1]) {
        clamped.push({
          actor: String(a?.occupant || "").trim(), t: Number(k.t), from, to: k.pos.slice(),
          box: String(hitWall?.name || ""),
        });
      }
    }
    return { ...a, keys };
  });
  return { actors: out, clamped };
}

// ── 路径穿模的**精确判定**（2026-11-19）──────────────────────────────
// 以前用"起止两帧的 AABB 扫掠矩形"：把 **x 方向的重叠**和 **y 方向的重叠**当成同一时刻发生——
//   斜着从体量旁边走过时（x 的重叠发生在路径起点、y 的重叠发生在路径末端），明明离它越来越远，
//   也会被判成"路径穿过"。实障 job-5e46fb 第 11 段：壮硕男人从 (-2.55,4.95) 斜走到 (-0.68,3.8)，
//   全程在「后墙货架-左」（y≥5.0）**外侧**，AABB 按"x 区间重叠 0.67m + y 区间重叠 0.20m"判成穿模，
//   连封 3 次。现在改成**线段 × 扩张矩形**的精确求交（矩形按人体足迹外扩），只报真的压进去的那一段。
//   `PATH_MIN_TOP`：顶面低于 0.6m 的（塑料桶 0.45m 这类矮道具）不算路径障碍——人能跨过去/蹭一下，
//     这与 blockingCheck 的 minCoverHeight 口径一致；把 0.6m 的肩宽按 0.45m 的桶判穿模，只会把整段卡死。
//   `PATH_TOUCH_TOL`：允许肩膀擦进去的余量。停尸间的床间通道只有 0.475m 宽（床 0.9m 一排、间距 1.3m，
//     中间还摆着桶），0.6m 肩宽走过去必然贴边；判"擦进去 0.1m 以内"没有意义，只拦真正的穿越。
const PATH_MIN_TOP = 0.6;
const PATH_TOUCH_TOL = 0.1;

// 线段 × 轴对齐矩形（2D）：返回相交的参数区间 {t0,t1}（0≤t0≤t1≤1）；不相交返回 null。
function segRectParams2D(p0, p1, xMin, xMax, yMin, yMax) {
  const dx = p1[0] - p0[0];
  const dy = p1[1] - p0[1];
  let t0 = 0;
  let t1 = 1;
  for (const [start, delta, lo, hi] of [[p0[0], dx, xMin, xMax], [p0[1], dy, yMin, yMax]]) {
    if (Math.abs(delta) < 1e-9) {
      if (start < lo || start > hi) return null;
      continue;
    }
    let a = (lo - start) / delta;
    let b = (hi - start) / delta;
    if (a > b) { const t = a; a = b; b = t; }
    t0 = Math.max(t0, a);
    t1 = Math.min(t1, b);
    if (t0 > t1) return null;
  }
  return { t0, t1 };
}

const pathZOverlap = (p0, p1, b) => {
  const zMin = Math.min(p0[2], p1[2]);
  const zMax = Math.max(p0[2], p1[2]) + 1.6;   // 站着/走着的人形高度
  return Math.min(zMax, b.c[2] + b.hz) - Math.max(zMin, b.c[2] - b.hz) > 0.1;
};

// 一段走位**真压过**哪些体量（精确求交）：返回 [{ box, depth }]。
//   `depth`＝路径在扩张矩形里**压得最深**的那一点离矩形边界有多深（= 人体埋进体量多少）；
//   不按"扫掠区间重叠"算，也不按"压在投影里的长度"算——斜着擦过体量的一个角时长度很短、深度也很浅，
//   这两种都不该判成人穿过去（真穿一张停尸床时深度是几十厘米）。
export function pathCrossingsOf(p0, p1, solids, half, { minDepth = 0.05 } = {}) {
  const out = [];
  const len = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
  if (!(len > 1e-6)) return out;
  for (const b of solids) {
    if (b.c[2] + b.hz < PATH_MIN_TOP) continue;   // 矮道具不算路径障碍（能跨过去）
    // **门/门洞/窗/通道是能走过去的开口**（与 hardBlockingIssues ① 同一口径）：从门里穿过去不是穿模，
    //   否则"她推门进屋"每一段都会被判穿门（2026-11-19 第 21 段实障）。
    if (/门|门洞|入口|出口|通道|窗|portal|door|exit|passage|gate/i.test(String(b.name || ""))) continue;
    const seg = segRectParams2D(p0, p1,
      b.c[0] - b.hx - half, b.c[0] + b.hx + half,
      b.c[1] - b.hy - half, b.c[1] + b.hy + half);
    if (!seg) continue;
    if (!pathZOverlap(p0, p1, b)) continue;
    // 沿线取几个点找"压得最深"的位置（线性函数，8 段采样误差 < 1cm）
    let depth = 0;
    for (let k = 0; k <= 8; k += 1) {
      const u = seg.t0 + (seg.t1 - seg.t0) * (k / 8);
      const x = p0[0] + (p1[0] - p0[0]) * u;
      const y = p0[1] + (p1[1] - p0[1]) * u;
      const d = Math.min(b.hx + half - Math.abs(x - b.c[0]), b.hy + half - Math.abs(y - b.c[1]));
      if (d > depth) depth = d;
    }
    if (depth < minDepth) continue;               // 只擦着一个角
    out.push({ box: b, depth });
  }
  return out;
}

// **路径穿模·确定性绕行**（用户 2026-11-19：第 11 段连续 3 次被"路径穿过"封住）。
//   直线路径真的压过体量时，在体量**外侧**插一个路点（四个角里挑"最短、且两段路都不再压任何体量"的那个），
//   时间按已走距离分摊（速度不变）、动作/朝向沿用走路那一端；**只改路径，不改起止点与起止时间**。
//   绕不过去（房间太窄、绕行距离在剩余时间里走不完）就**原样保留**并如实记 ok:false，交给闸门照旧报错——不伪造。
export function detourBlockingPaths(actors, boxes, {
  characterHalf = CHARACTER_HALF,
  margin = 0,
  maxSpeed = 4,
  room = null,
  maxInsert = 12,
} = {}) {
  const list = solidBoxes(boxes);
  const peopleNames = new Set((Array.isArray(actors) ? actors : [])
    .map((a) => String(a?.occupant || "").trim()).filter(Boolean));
  const solids = list.filter((b) => !peopleNames.has(String(b.name || "")));
  const half = Math.max(0.05, characterHalf - PATH_TOUCH_TOL);   // 与 validateBlockingGeometry 同一口径
  const routeHalf = characterHalf + margin;                      // 路点离体量外缘多远
  const limits = room || roomLimitsOf(boxes);
  const inRoom = (x, y) => !limits
    || (x >= limits.xMin && x <= limits.xMax && y >= limits.yMin && y <= limits.yMax);
  const detours = [];
  const out = (Array.isArray(actors) ? actors : []).map((a) => {
    if (!Array.isArray(a?.keys)) return a;
    const keys = a.keys
      .filter((k) => Array.isArray(k?.pos) && k.pos.length === 3 && k.pos.every((v) => Number.isFinite(Number(v))))
      .map((k) => ({ ...k, pos: k.pos.map(Number), t: Number(k.t) }))
      .sort((x, y) => x.t - y.t);
    if (keys.length < 2) return { ...a, keys };
    const who = String(a?.occupant || "").trim();
    const locomotion = /sprint|run|jog|walk/i;
    let guard = 0;
    for (let i = 1; i < keys.length && guard < 200; ) {
      guard += 1;
      const k0 = keys[i - 1];
      const k1 = keys[i];
      const dt = Number(k1.t) - Number(k0.t);
      if (!(dt > 0) || k1.jump === true) { i += 1; continue; }
      // 坐/躺/跪的位移是上下台子/起身，不可能绕行（与闸门同一口径）
      if (SUPPORTED_POSE.test(String(k0.action || "")) || SUPPORTED_POSE.test(String(k1.action || ""))) {
        i += 1; continue;
      }
      const p0 = k0.pos;
      const p1 = k1.pos;
      const hits = pathCrossingsOf(p0, p1, solids, half).sort((x, y) => y.depth - x.depth);
      if (!hits.length) { i += 1; continue; }
      const target = hits[0].box;   // 先处理压得最深的那一处
      // 候选路线：绕过这个体量的四个角（单个角＝从旁边拐一次；两个角＝绕过整条边）。
      //   只收"每一段都不再压任何体量、且路点都在房间内"的路线，取总长度最短的那条。
      const corners = [
        [target.c[0] - target.hx - routeHalf, target.c[1] - target.hy - routeHalf],
        [target.c[0] + target.hx + routeHalf, target.c[1] - target.hy - routeHalf],
        [target.c[0] - target.hx - routeHalf, target.c[1] + target.hy + routeHalf],
        [target.c[0] + target.hx + routeHalf, target.c[1] + target.hy + routeHalf],
      ];
      let best = null;
      const tryRoute = (pts) => {
        if (!pts.every((c) => inRoom(c[0], c[1]))) return;
        const seq = [p0, ...pts.map((c) => [c[0], c[1], null]), p1];
        let len = 0;
        for (let k = 1; k < seq.length; k += 1) {
          const u0 = seq[k - 1];
          const u1 = seq[k];
          const z0 = u0[2] == null ? p0[2] : u0[2];
          const z1 = u1[2] == null ? p1[2] : u1[2];
          if (pathCrossingsOf([u0[0], u0[1], z0], [u1[0], u1[1], z1], solids, half).length) return;
          len += Math.hypot(u1[0] - u0[0], u1[1] - u0[1]);
        }
        if (!best || len < best.len) best = { pts, len };
      };
      for (const c1 of corners) {
        tryRoute([c1]);
        for (const c2 of corners) if (c2 !== c1) tryRoute([c1, c2]);
      }
      if (!best) {
        detours.push({ actor: who, box: target.name, ok: false, reason: "四个方向都绕不过去（通道太窄/被别的体量挡住）" });
        i += 1;
        continue;
      }
      if (best.len / dt > maxSpeed) {
        detours.push({
          actor: who, box: target.name, ok: false,
          reason: `绕行要 ${best.len.toFixed(2)}m，在 ${dt.toFixed(1)}s 内走不完（>${maxSpeed} m/s）`,
        });
        i += 1;
        continue;
      }
      // 按累计路程分摊时间（速度保持不变），z 沿线插值
      let walked = 0;
      const segLens = [];
      for (let k = 1; k < best.pts.length + 1; k += 1) {
        const u0 = k === 1 ? p0 : [best.pts[k - 2][0], best.pts[k - 2][1], p0[2]];
        const u1 = k <= best.pts.length ? [best.pts[k - 1][0], best.pts[k - 1][1], p1[2]] : p1;
        segLens.push(Math.hypot(u1[0] - u0[0], u1[1] - u0[1]));
      }
      const act = locomotion.test(String(k1.action || ""))
        ? k1.action
        : (locomotion.test(String(k0.action || "")) ? k0.action : k1.action);
      const insertAt = i;
      best.pts.forEach((c, k) => {
        walked += segLens[k];
        const t = k0.t + dt * (walked / best.len);
        const z = p0[2] + (p1[2] - p0[2]) * ((t - k0.t) / dt);
        keys.splice(insertAt + k, 0, {
          t: Number(t.toFixed(2)),
          pos: [Number(c[0].toFixed(3)), Number(c[1].toFixed(3)), Number(z.toFixed(3))],
          heading: Number.isFinite(Number(k1.heading)) ? Number(k1.heading) : k0.heading,
          action: act,
          why: `自动绕行：直线路径压过「${target.name}」，程序在它外侧 ${routeHalf.toFixed(2)}m 插一个路点（只改路径，不改动作/朝向/起止点与起止时间）`,
          autoDetour: true,
        });
      });
      detours.push({
        actor: who, box: target.name, ok: true,
        fromT: k0.t, toT: k1.t,
        via: best.pts.map((c) => [Number(c[0].toFixed(2)), Number(c[1].toFixed(2))]),
        added: Number((best.len - Math.hypot(p1[0] - p0[0], p1[1] - p0[1])).toFixed(2)),
      });
      if (detours.length >= maxInsert) break;
      // 不 i+=1：下一轮检查 p0 → 新路点那一段
    }
    return { ...a, keys };
  });
  return { actors: out, detours };
}

export function validateBlockingGeometry(actors, boxes, {
  maxSpeed = 4,
  prevPose = null,
  characterHalf = CHARACTER_HALF,
  padding = CHARACTER_PADDING,
  touchTol = PATH_TOUCH_TOL,
} = {}) {
  const list = solidBoxes(boxes);
  // **角色自己的站位占位盒不是障碍物**：space.json 里每个角色都有一条同名的占位盒，
  //   追兵跑过被追者起点、或自己绕回起点时会误报"路径穿过「某人」"（实测 2026-11-14）。
  const peopleNames = new Set((Array.isArray(actors) ? actors : [])
    .map((a) => String(a?.occupant || "").trim()).filter(Boolean));
  const solids = list.filter((b) => !peopleNames.has(String(b.name || "")));
  const inside = (p, b) => Array.isArray(p) && p.length === 3
    && Math.abs(p[0] - b.c[0]) <= b.hx + 0.05 && Math.abs(p[1] - b.c[1]) <= b.hy + 0.05
    // 站/躺在**顶面上**不算"在里面"：只有比顶面低 0.25m 以上才算人陷进体量（否则躺在台上每帧都误报）。
    && p[2] >= b.c[2] - b.hz + 0.06 && p[2] <= b.c[2] + b.hz - 0.25;
  const issues = [];
  // 「人埋在体量里 / 站姿站在台面上 / 姿态跳变」＝物理上做不到的事，先由硬判据统一筛一遍（见 hardBlockingIssues）。
  issues.push(...hardBlockingIssues(actors, boxes));
  for (const a of Array.isArray(actors) ? actors : []) {
    const ks = Array.isArray(a?.keys) ? a.keys : [];
    // 同一个(人,体量)只报一行（原来每个关键帧各报一次，16 段全是同一句"落在解剖台内部"）。
    const hits = new Map();
    for (const k of ks) {
      if (SUPPORTED_POSE.test(String(k?.action || ""))) continue;   // 坐/躺/跪的位置贴在承载面上，由站位绑定负责
      const hit = solids.find((b) => inside(k?.pos, b));
      if (!hit) continue;
      const times = hits.get(hit.name) || [];
      times.push(Number(k.t));
      hits.set(hit.name, times);
    }
    for (const [name, times] of hits) {
      const shown = times.slice(0, 4).map((t) => `t=${t}s`).join("、") + (times.length > 4 ? ` 等 ${times.length} 帧` : "");
      issues.push(`${a.occupant} 的 ${shown} 落在「${name}」内部（穿模）——人陷在体量里（预演里只剩一截），挪到它旁边或顶面`);
    }
    for (let i = 1; i < ks.length; i += 1) {
      // **切镜跳变**（用户 2026-11-04：允许"省略过程"的硬切）：这一帧标了 `jump:true` 就是一次有意的不连续，
      //   不做速度/穿模判定（真实影视里"她坐在台上→切→她已经蹲在台底"就是这么拍的）。
      if (ks[i]?.jump === true) continue;
      const dt = Number(ks[i]?.t) - Number(ks[i - 1]?.t);
      const p0 = ks[i - 1]?.pos; const p1 = ks[i]?.pos;
      if (!Array.isArray(p0) || !Array.isArray(p1) || !(dt > 0)) continue;
      const d = Math.hypot(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]);
      if (d / dt > maxSpeed) {
        issues.push(`${a.occupant} 从 t=${ks[i - 1].t}s 到 t=${ks[i].t}s 位移 ${d.toFixed(2)}m（${(d / dt).toFixed(1)} m/s，超过可达速度 ${maxSpeed} m/s）`);
      }
      // **同块内的朝向跳变**：**只有躺着**的时候 heading 变了才等于在台面上掉了个头
      //   （用户 2026-11-06：一会正着躺一会倒着躺）。坐着/蹲着/跪着原地转身是正常调度（用户 2026-11-29 第 8 段：
      //   她坐在台沿上转向过道再缩下去，被判成"头脚掉头"直接拒收）。
      {
        const a0 = String(ks[i - 1]?.action || "");
        const a1 = String(ks[i]?.action || "");
        const onSurface = (s) => /^lie_|lying/i.test(s);
        if ((onSurface(a0) || onSurface(a1)) && Number.isFinite(Number(ks[i]?.heading)) && Number.isFinite(Number(ks[i - 1]?.heading))) {
          const dh = Math.abs(((Number(ks[i].heading) - Number(ks[i - 1].heading) + 540) % 360) - 180);
          if (dh > 45) {
            issues.push(`${a.occupant} 在 t=${ks[i - 1].t}s→${ks[i].t}s 之间 heading 从 ${Number(ks[i - 1].heading)}° 变成 ${Number(ks[i].heading)}°（差 ${Math.round(dh)}°）——躺着时等于头脚掉头，渲出来两个镜头会一个近一个远`);
          }
        }
      }
      // ② 整段路径：关键帧都在空地、中间却真的穿墙/穿台子（精确求交，见 pathCrossingsOf 头注）
      if (d < 0.02) continue;
      // 起/落两帧里只要有一帧是"坐/躺/跪"，这一段的位移就是**上下台子/起身**——
      //   直线必然从台面里穿过去（人从躺到站本来就要翻下台），不算穿模。
      const lowPose = SUPPORTED_POSE.test(String(ks[i - 1]?.action || ""))
        || SUPPORTED_POSE.test(String(ks[i]?.action || ""));
      if (lowPose) continue;
      const half = Math.max(0.05, characterHalf - touchTol);
      for (const hit of pathCrossingsOf(p0, p1, solids, half)) {
        if (inside(p0, hit.box) || inside(p1, hit.box)) continue;   // 端点已在体量里，上面那条已经报过
        issues.push(`${a.occupant} 从 t=${ks[i - 1].t}s ${JSON.stringify(p0)} 到 t=${ks[i].t}s ${JSON.stringify(p1)} 的**路径穿过「${hit.box.name}」**（人体压进去 ${hit.depth.toFixed(2)}m）——要么绕开，要么改这段走位`);
      }
    }
    // ④ 跨块接续：上一块这个人停在哪，这一块第一帧就该从哪开始（差 >0.1m 就是瞬移）
    const prev = prevPose && typeof prevPose === "object" ? prevPose[a.occupant] : null;
    const first = ks[0]?.pos;
    if (prev && Array.isArray(prev.pos) && Array.isArray(first) && ks[0]?.jump !== true) {
      const gap = Math.hypot(first[0] - prev.pos[0], first[1] - prev.pos[1], first[2] - prev.pos[2]);
      if (gap > 0.1) {
        issues.push(`${a.occupant} 上一块停在 (${prev.pos.map((v) => Number(v).toFixed(2)).join(", ")})，本块 t=${ks[0].t}s 却在 (${first.map((v) => Number(v).toFixed(2)).join(", ")})——**跨块位移 ${gap.toFixed(2)}m**（没有移动说明就是瞬移），本块第一帧要从上一块末位置接上`);
      }
    }
    // ④.1 **朝向接续**（用户 2026-11-06：「一会正着躺一会倒着躺」）：
    //   躺/趴时 `heading` 决定头朝哪一端——跨块从 0° 跳到 180° 就是头脚掉了个头，
    //   渲出来就是"上一镜头在近处、下一镜头在远处"。以前只比 pos，朝向怎么跳都不报。
    const headingGap = (h0, h1) => Math.abs(((Number(h1) - Number(h0) + 540) % 360) - 180);
    const onSurfacePose = (act) => /^lie_|sit|crouch|kneel/i.test(String(act || ""));
    if (prev && Number.isFinite(Number(prev.heading)) && Number.isFinite(Number(ks[0]?.heading)) && ks[0]?.jump !== true) {
      const dh = headingGap(prev.heading, ks[0].heading);
      if ((onSurfacePose(prev.action) || onSurfacePose(ks[0]?.action)) && dh > 45) {
        issues.push(`${a.occupant} 上一块朝 ${Number(prev.heading)}°，本块第一帧朝 ${Number(ks[0].heading)}°（差 ${Math.round(dh)}°）——`
          + `躺着时这等于**头脚掉了个头**；本块第一帧的 heading 要接上上一块的朝向`);
      }
      const groupOf = (act) => {
        const s = String(act || "");
        if (/^lie_/i.test(s)) return "躺/趴";
        if (/sit/i.test(s)) return "坐";
        if (/crouch|kneel/i.test(s)) return "蹲/跪";
        if (/idle|walk|run|stand/i.test(s)) return "站/走";
        return "";
      };
      const g0 = groupOf(prev.action);
      const g1 = groupOf(ks[0]?.action);
      if (g0 && g1 && g0 !== g1) {
        issues.push(`${a.occupant} 上一块结束是「${prev.action}」（${g0}），本块第一帧却是「${ks[0]?.action}」（${g1}）——**姿态跨块跳变**：`
          + `要么上一块末帧先做到这个姿态，要么本块第一帧保持上一块末姿态再过渡`);
      }
    }
  }
  // ③ 人物之间的净距：**同一时刻**两两比（不是"整条路径"互相比）。
  //   追人戏里后面的人必然要经过前面那个人刚跑过的路——按路径比会把合法的追击判成"贴在一起"
  //   （用户 2026-11-13 实障：宗馨薇横穿到门口，两个追兵随后沿同一条走廊跑，路径重叠 0.10m 被连续退回）。
  const paths = (Array.isArray(actors) ? actors : [])
    .map((a) => {
      const ks = (Array.isArray(a?.keys) ? a.keys : [])
        .filter((k) => Array.isArray(k?.pos) && k.pos.length === 3 && k.pos.every(Number.isFinite));
      if (!ks.length) return null;
      const lying = ks.every((k) => isLyingAction(k.action));
      return { who: String(a.occupant || ""), ks, lying };
    })
    .filter(Boolean);
  const sampleAt = (p, t) => {
    const ks = p.ks;
    if (!ks.length) return null;
    if (t <= Number(ks[0].t)) return ks[0].pos.map(Number);
    const last = ks[ks.length - 1];
    if (t >= Number(last.t)) return last.pos.map(Number);
    for (let i = 1; i < ks.length; i += 1) {
      const t0 = Number(ks[i - 1].t); const t1 = Number(ks[i].t);
      if (!(t1 > t0) || t < t0 || t > t1) continue;
      const u = (t - t0) / (t1 - t0);
      const p0 = ks[i - 1].pos; const p1 = ks[i].pos;
      return [0, 1, 2].map((k) => Number(p0[k]) + (Number(p1[k]) - Number(p0[k])) * u);
    }
    return last.pos.map(Number);
  };
  const tEnd = Math.max(0, ...paths.map((p) => Math.max(...p.ks.map((k) => Number(k.t) || 0))));
  for (let i = 0; i < paths.length; i += 1) {
    for (let j = i + 1; j < paths.length; j += 1) {
      const A = paths[i]; const B = paths[j];
      // 不同楼层/高差 >1.5m 的两个人不会被判"贴在一起"（上下铺、夹层）。
      if (Math.abs(A.ks[0].pos[2] - B.ks[0].pos[2]) > 1.5) continue;
      const need = A.lying && B.lying
        ? LYING_GAP
        : 2 * characterHalf + 2 * padding;
      let best = Infinity;
      // 0.25s 采样足够密（人最快 4 m/s ⇒ 每步 1m，比 1.0m 净距还小一档）。
      for (let t = 0; t <= tEnd + 1e-9; t += 0.25) {
        const pa = sampleAt(A, t); const pb = sampleAt(B, t);
        if (!pa || !pb) continue;
        const d = Math.hypot(pa[0] - pb[0], pa[1] - pb[1]);
        if (d < best) best = d;
        if (best < need) break;
      }
      if (!Number.isFinite(best)) {
        best = Math.hypot(A.ks[0].pos[0] - B.ks[0].pos[0], A.ks[0].pos[1] - B.ks[0].pos[1]);
      }
      if (best < need) {
        // **真叠在一起**（各自半宽 0.3m ⇒ 中心距 < 0.6m 就是身体互相穿过）与"贴得近"分开说：
        //   前者是物理上做不到，会进硬闸门；后者只是舒适余量（并排走 0.95m），只记提醒（用户 2026-11-19）。
        const overlap = best < Math.min(0.6, need);
        issues.push(`「${A.who}」和「${B.who}」在**同一时刻**最近只差 ${best.toFixed(2)}m（要求 ≥ ${need.toFixed(2)}m：各自足迹 0.3m + 活动余量 ${padding}m）——`
          + (overlap
            ? "**两个人叠在一起**（身体已经互相穿过），必须挪开站位或改其中一条路径"
            : "两个人贴得太近，挪开站位或改其中一条路径"));
      }
    }
  }
  return issues;
}

// ── 场景级镜头表（用户 2026-10-24 定）────────────────────────────────────
// 为什么改成整场排：轴线、景别、人物在画面哪一侧，本来就是**场景级**属性。按段各排 → 每段都会重新"建立空间"、
//   段与段之间可以合法越轴、同一动作在相邻段被拍两遍。改成：**一场戏一次排完、按段分块**，程序再从同一份
//   计划里给每段派生 `shots-<n>.json`（预演视频/出片提示词/出片仍按段，读派生表，下游一行不用改）。
export async function readSceneSegments(jobId, scene) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const all = res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
  const list = all
    .filter((s) => String(s?.scene || "").trim() === String(scene || "").trim())
    .map((s) => ({
      index: parseSegIndex(s.index),
      segId: String(s.segId || s.index),
      startUnit: Number(s.startUnit),
      endUnit: Number(s.endUnit),
      estSeconds: Number(s.estSeconds) || 0,
      title: String(s.title || ""),
      summary: String(s.summary || ""),
      // 段模式（文戏/武戏/环境，结构枚举）：排镜要把"这一段要表现什么"给分镜师（见 blockIntentFacts）。
      mode: String(s.mode || ""),
      // 场景名要带进段列表：计划指纹（planSignature）用它判"段换了场景 → 旧计划失效"；
      //   以前这里没带，签名里的 scene 恒为空，改段场景不会触发重排（2026-11-02 修）。
      scene: String(s.scene || ""),
      // 本段出场人物（标注师按原文填的结构事实）：走位必须覆盖这些人，否则渲染时会被当成"不在场"隐藏。
      characters: Array.isArray(s.characters) ? s.characters.map((c) => String(c).trim()).filter(Boolean) : [],
    }))
    .filter((s) => isSegIndex(s.index))
    .sort((a, b) => a.startUnit - b.startUnit || a.index - b.index);
  // 「连续出现」分组：同一场景可能被别的场景打断后再回来（拆解间→走廊→拆解间）。
  //   每一次连续出现是一段独立的表演（run）；runFirst 块才允许建立空间，跨 run 不接上一块的末镜。
  // 判"连续"必须按**全局段序的相邻位置**（拆段后编号是 12-1/12-2，用 index+1 会误判为新 run）。
  const order = [...all].sort((a, b) => parseSegIndex(a?.index) - parseSegIndex(b?.index)).map((s) => parseSegIndex(s?.index));
  const posOf = new Map(order.map((n, i) => [n, i]));
  let run = 0;
  let prevPos = null;
  for (const s of list) {
    const pos = posOf.get(s.index);
    if (prevPos == null || pos == null || pos !== prevPos + 1) run += 1;
    s.run = run;
    s.runFirst = false;
    prevPos = pos ?? null;
  }
  for (let i = 0; i < list.length; i += 1) {
    if (i === 0 || list[i].run !== list[i - 1].run) list[i].runFirst = true;
  }
  return list;
}

// 计划指纹（用户 2026-11-10「计划复用」）：只算**结构输入**，不算"计划自己会改的数值"。
//   旧口径把机位 pos/lens、站位 pos/pose 都算进指纹：计划一拍板就会 refine 机位、写站位 →
//   下一次调用指纹立刻变 → 又整场重排。实测 8.5 小时里同一场景分镜/走位各重跑 25 次、planReused 0 次。
//   现在：段身份/句区间/时长/场景 + 机位 **id 集合** + 站位 **角色集合** + **白模空间内容哈希**（模型真变了才失效）。
//   `sigVersion` 配套：口径升级后旧计划自动失效一次，之后按新口径复用。
function planSignature(segs, cameras, slots, modelSig = "") {
  return [
    // **场景也算签名**（2026-11-01）：段被改了 scene 之后，旧计划/旧镜头表/旧位置图必须失效——
    //   实障：只改 segments.json 的 scene，预演计划签名没变 → 16/17 段继续用走廊的镜头表与参考图。
    segs.map((s) => `${s.segId}:${s.startUnit}-${s.endUnit}:${s.estSeconds}:${String(s.scene || "")}`).join("|"),
    cameras.map((c) => String(c?.id || "")).sort().join(","),
    slots.map((s) => `${s?.id || ""}:${s?.occupant || ""}`).sort().join(","),
    String(modelSig || ""),
  ].join("||");
}

// **按块指纹**（用户 2026-11-11）：懒切段每加一段都会改变整场的"段列表/机位集合/站位集合/锁定集合"，
//   旧口径用整场指纹判计划可用 → 新段一来旧段全部被判失效 → 整场重排（实测 16 次、每次 6–15 分钟，
//   还连带重渲 533 条镜头片段、作废 13 次正在组装的提示词）。
//   这里改成：每一块只算**它自己会用到**的输入——段身份/边界、它自己的镜头与走位、
//   它引用到的机位/站位定义、白模内容哈希。新增的机位/站位/别的段**不进**这一块的指纹。
//   导演锁定仍按段单独算（见 locksSigFor），不放进这里。
const BLOCK_SIG_VERSION = 1;
function blockSignature({ seg, block, cameras, slots, modelSig = "" }) {
  const shots = Array.isArray(block?.shots) ? block.shots : [];
  const camIds = new Set(shots.map((s) => String(s?.camera || "")).filter(Boolean));
  const camDefs = (Array.isArray(cameras) ? cameras : [])
    .filter((c) => camIds.has(String(c?.id || "")))
    .map((c) => ({
      id: String(c?.id || ""),
      pos: Array.isArray(c?.pos) ? c.pos.map(Number) : null,
      lookAt: Array.isArray(c?.lookAt) ? c.lookAt.map(Number) : null,
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  const actorNames = new Set((Array.isArray(block?.blocking) ? block.blocking : [])
    .map((a) => String(a?.occupant || "")).filter(Boolean));
  const slotDefs = (Array.isArray(slots) ? slots : [])
    .filter((s) => actorNames.has(String(s?.occupant || "")))
    .map((s) => ({
      id: String(s?.id || ""),
      occupant: String(s?.occupant || ""),
      pos: Array.isArray(s?.pos) ? s.pos.map(Number) : null,
      heading: s?.heading == null ? null : Number(s.heading),
      pose: s?.pose == null ? null : String(s.pose),
      on: s?.on == null ? null : String(s.on),
    }))
    .sort((a, b) => `${a.id}:${a.occupant}`.localeCompare(`${b.id}:${b.occupant}`));
  return crypto.createHash("sha1").update(JSON.stringify({
    v: BLOCK_SIG_VERSION,
    // 只取会让"这一块"变错的结构字段；why/endState 这类纯文字不进指纹。
    seg: [Number(seg.index), String(seg.segId || ""), Number(seg.startUnit), Number(seg.endUnit),
      Number(seg.estSeconds) || 0, String(seg.scene || "")],
    shots: shots.map((s) => ({
      camera: String(s?.camera || ""),
      frames: Number(s?.frames) || 0,
      move: String(s?.move || ""),
      amount: s?.amount == null ? null : Number(s.amount),
      cameraDef: s?.cameraDef || null,
    })),
    blocking: (Array.isArray(block?.blocking) ? block.blocking : [])
      .map((a) => ({
        occupant: String(a?.occupant || ""),
        // 只取**驱动渲染**的几何字段：why/relations 是解释文字，改字不该触发重渲。
        keys: (Array.isArray(a?.keys) ? a.keys : []).map((k) => ({
          t: Number(k?.t) || 0,
          pos: Array.isArray(k?.pos) ? k.pos.map(Number) : null,
          heading: k?.heading == null ? null : Number(k.heading),
          action: String(k?.action || ""),
          jump: k?.jump === true,
        })),
      })),
    camDefs, slotDefs, modelSig: String(modelSig || ""),
    // 镜头设计指纹（只有走 shotlist 的块才有）：内容变了才重解机位/重派生。
    //   没有这个字段的旧块**不加键**（指纹与以前逐字一致，不因口径升级把旧计划全判失效）。
    ...(block?.shotlistSig ? { shotlistSig: String(block.shotlistSig) } : {}),
  })).digest("hex").slice(0, 16);
}

// 镜头重复自检（**结构**，2026-10-28 B3）：只比"机位坐标 + 焦段 + 运镜是否全固定"，不判内容。
//   事故 job-d28414：前 13 段 31 镜里 18 个 50mm、29 个 move=none，
//   段 3/4/5/6/7/8 的机位坐标逐字相同 → 草稿看起来像同一镜头重放。
//   命中就如实记出来（进计划、进日志、进返回），交给评审/人；程序**不替分镜师改机位**（那是内容判断）。
const CAM_TOL = 0.3;
function sameCam(a, b) {
  const A = a?.cameraDef;
  const B = b?.cameraDef;
  if (!A || !B) return false;
  if (!Array.isArray(A.pos) || !Array.isArray(A.lookAt) || !Array.isArray(B.pos) || !Array.isArray(B.lookAt)) return false;
  const near = (x, y) => Math.abs(Number(x) - Number(y)) <= CAM_TOL;
  if (![0, 1, 2].every((i) => near(A.pos[i], B.pos[i]))) return false;
  if (![0, 1, 2].every((i) => near(A.lookAt[i], B.lookAt[i]))) return false;
  return Math.abs((Number(A.lens) || 0) - (Number(B.lens) || 0)) < 1;
}
export function shotRepetitionWarnings(segs, blocks) {
  const out = [];
  const list = [];
  for (const s of (Array.isArray(segs) ? segs : [])) {
    const block = (Array.isArray(blocks) ? blocks : []).find((b) => String(b?.segId) === String(s.segId))
      || (Array.isArray(blocks) ? blocks : []).find((b) => Number(b?.index) === Number(s.index));
    if (block && Array.isArray(block.shots) && block.shots.length) list.push({ seg: s, block });
  }
  for (let i = 0; i < list.length; i += 1) {
    const { seg, block } = list[i];
    const shots = block.shots;
    const allNone = shots.every((s) => String(s?.move ?? "none").trim().toLowerCase() === "none");
    if (shots.length >= 2 && allNone) out.push(`第 ${seg.index} 段 ${shots.length} 镜全是固定机位（none）`);
    for (let k = 1; k < shots.length; k += 1) {
      if (sameCam(shots[k - 1], shots[k])) out.push(`第 ${seg.index} 段第 ${k}、${k + 1} 镜同机位同焦段（坐标差 ≤${CAM_TOL}m）`);
    }
    if (i > 0) {
      const prev = list[i - 1];
      const last = prev.block.shots[prev.block.shots.length - 1];
      if (sameCam(last, shots[0])) out.push(`第 ${prev.seg.index} 段末镜与第 ${seg.index} 段首镜同机位同焦段`);
    }
  }
  return out;
}

// 段落里写的场景名可能只是场景表里某个场景的**子区域**（实测：段 15/16 写「停尸间不锈钢台」，
//   场景表只有「停尸间」）。用户 2026-11-02 定：子区域**共用同一个白模**。
//   解析顺序：精确目录有 space.json → 用它；否则在 scene3d/ 里按"互相包含"取最长匹配；都没有才退回原名（后面会如实报缺 space）。
async function resolveSceneKey(jobId, scene) {
  const exact = safeName(scene, "scene");
  const hasSpace = async (k) => (await readState(jobId, `scene3d/${k}/space.json`).catch(() => ({ ok: false }))).ok;
  if (await hasSpace(exact)) return exact;
  const norm = (s) => String(s || "").replace(/[\\/／_\-—\s]/g, "").toLowerCase();
  const target = norm(scene);
  if (!target) return exact;
  const dirs = await fs.readdir(stateFile(jobId, "scene3d")).catch(() => []);
  let best = "";
  for (const d of dirs) {
    const dn = norm(d);
    if (!dn || !(target.includes(dn) || dn.includes(target))) continue;
    if (dn.length <= norm(best).length) continue;
    if (await hasSpace(d)) best = d;
  }
  return best || exact;
}

// 「头在哪、脸朝哪」——**结构事实**（用户 2026-10-25 实障）：
//   躺姿时 `slot.pos` 是**身体中心**（白模按它对齐台面），脸并不在 pos 上——它在长轴的一端。
//   分镜只看 pos 就会把 `lookAt` 放在身体中心（胸口），于是"正上方拍脸"的特写拍成了躯干。
//   这里按"站位 + heading + 姿态 + 身高"算出头的坐标给分镜；身高取白模 previs.json 里记的（没有就按 1.7m 估）。
async function buildHeadFacts(jobId, scene, slots) {
  const key = await resolveSceneKey(jobId, scene);
  const pv = await readState(jobId, `scene3d/${key}/previs.json`).catch(() => ({ ok: false }));
  const sizeByName = new Map();
  for (const a of (pv.ok && Array.isArray(pv.data?.actors) ? pv.data.actors : [])) {
    const n = String(a?.name || "").trim();
    const h = Number(a?.size?.[2]) || 0;
    if (n && h > 0) sizeByName.set(n, h);
  }
  const out = new Map();
  const r2 = (v) => Math.round(v * 100) / 100;
  for (const s of Array.isArray(slots) ? slots : []) {
    const who = String(s?.occupant || "").trim();
    if (!who) continue;
    const p = Array.isArray(s?.pos) ? s.pos.map(Number) : null;
    if (!p || !p.every(Number.isFinite)) continue;
    const a = (Number(s?.heading) || 0) * Math.PI / 180;
    const lying = /^lie_/i.test(String(s?.pose || ""));
    const L = sizeByName.get(who) || 1.7;
    if (lying) {
      // 脚那端（第一人称"看自己的脚"要用）：身体中心 ± 半身长，沿朝向的反方向。
      const feet = [r2(p[0] - Math.sin(a) * (L / 2)), r2(p[1] - Math.cos(a) * (L / 2)), r2(p[2] + 0.15)];
      out.set(who, {
        at: [r2(p[0] + Math.sin(a) * (L / 2)), r2(p[1] + Math.cos(a) * (L / 2)), r2(p[2] + 0.25)],
        feet,
        lying: true,
        face: "脸朝上（天花板）",
        note: `躺/趴：pos 是**身体中心**，头顶约在 [${r2(p[0] + Math.sin(a) * (L / 2))},${r2(p[1] + Math.cos(a) * (L / 2))},${r2(p[2] + 0.25)}]、脚那端约在 [${feet[0]},${feet[1]},${feet[2]}]（身长按 ${L}m 估）`,
      });
    } else {
      out.set(who, {
        at: [r2(p[0]), r2(p[1]), r2(p[2] + L)],
        feet: [r2(p[0]), r2(p[1]), r2(p[2])],
        lying: false,
        face: `脸朝 heading ${Number(s?.heading) || 0}° 方向`,
        note: `站/坐/蹲：头顶约在 [${r2(p[0])},${r2(p[1])},${r2(p[2] + L)}]`,
      });
    }
  }
  return out;
}

// **家具/床位的坐标清单**（用户 2026-11-06：「应该在最里面靠墙那排停尸床开始对话」「躲到远离门口那面的床下」）：
//   这些话要落到人身上，走位师必须能查到"哪一排、哪一张、离门多远"。以前材料里只有站位和门，家具一个坐标都没有 →
//   它只能挑个大概位置（实测两个人一路走到女主解剖台旁边）。这里按体量分组给出中心点（程序汇总，不判内容）。
function furnitureFacts(boxes, people = []) {
  const peopleSet = new Set((Array.isArray(people) ? people : []).map((n) => String(n || "").trim()).filter(Boolean));
  const groups = new Map();
  for (const b of (Array.isArray(boxes) ? boxes : [])) {
    const name = String(b?.name || "").trim();
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!name || !c || !s || c.some((v) => !Number.isFinite(v)) || s.some((v) => !Number.isFinite(v))) continue;
    if (peopleSet.has(name)) continue;                                    // 人物占位体量不是家具
    if (/(地面|地板|地坪|天花|吊顶|顶棚|屋顶|墙|门)/.test(name)) continue;  // 地面/天花/墙/门另有事实
    if (Math.abs(s[0] * s[1]) < 0.3) continue;                           // 小杂物（桶/器械）不占"哪一排"
    const base = name.replace(/[-－_—\s]*[0-9０-９]+$/, "").trim() || name;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push({ c, s, top: Number((c[2] + Math.abs(s[2]) / 2).toFixed(2)) });
  }
  if (!groups.size) return "";
  const lines = [];
  for (const [base, list] of groups) {
    const tops = [...new Set(list.map((x) => x.top))];
    const spots = list.slice(0, 12).map((x) => `(${x.c[0].toFixed(1)},${x.c[1].toFixed(1)})`).join("、");
    const size = `${Math.abs(list[0].s[0]).toFixed(1)}×${Math.abs(list[0].s[1]).toFixed(1)}`;
    lines.push(`- ${base}：${list.length} 个，中心(x,y)=${spots}${list.length > 12 ? "…" : ""}｜占地 ${size}m｜顶面 ${tops.join("/")}m`);
  }
  return "【本场家具/床位（程序从空间规格汇总；**「哪一排/最里面/靠哪面墙/离门多远」按这些坐标说**）】\n" + lines.join("\n")
    + "\n" + doorAndFurnitureFacts({ boxes });
}

// **可直行的通道**（用户 2026-11-07：「走位不能穿过物体」）：
//   以前材料只给"家具在哪"，不给"哪里能走直线"——实测走位师把冲刺写成沿 x=0 一路直冲，
//   正好从**中列停尸床的中间**穿过去（程序只在事后打印一条告警，照样渲）。
//   这里按「地面边界 × 家具占地」做纯几何扫描：把地面沿 y 采样，某个 x 在所有 y 上都没被家具占住＝可以直行；
//   连续的这些 x 就是通道。**只报事实（x 带 + 宽度）**，不替模型选路。
export function corridorFacts(boxes, people = []) {
  const list = Array.isArray(boxes) ? boxes : [];
  const peopleSet = new Set((Array.isArray(people) ? people : []).map((n) => String(n || "").trim()).filter(Boolean));
  const floor = list.find((b) => /(地面|地板|地坪)/.test(String(b?.name || "")));
  const fc = Array.isArray(floor?.center) ? floor.center.map(Number) : null;
  const fsz = Array.isArray(floor?.size) ? floor.size.map(Number) : null;
  if (!fc || !fsz || fc.some((v) => !Number.isFinite(v)) || fsz.some((v) => !Number.isFinite(v))) return "";
  const x0 = fc[0] - Math.abs(fsz[0]) / 2;
  const x1 = fc[0] + Math.abs(fsz[0]) / 2;
  const y0 = fc[1] - Math.abs(fsz[1]) / 2;
  const y1 = fc[1] + Math.abs(fsz[1]) / 2;
  // **地面边界就是墙内表面**：人能站的 x/y 要再往里收「半身宽 + 甩手余量」。
  //   以前只报地面全宽（走廊 4.39m ⇒ x≈±2.1 也算"可直行"），走位师照着写到 x=-2 → 人嵌进墙 5cm
  //   （用户 2026-11-13 实障：两个拆件工贴着左墙跑）。这是材料给错的事实，必须在这里就收进来。
  const BODY_HALF = 0.25;
  const WALL_MARGIN = 0.2;
  const x0w = x0 + BODY_HALF + WALL_MARGIN;
  const x1w = x1 - BODY_HALF - WALL_MARGIN;
  const y0w = y0 + BODY_HALF + WALL_MARGIN;
  const y1w = y1 - BODY_HALF - WALL_MARGIN;
  if (!(x1w > x0w) || !(y1w > y0w)) return "";
  const obstacles = [];
  for (const b of list) {
    const name = String(b?.name || "").trim();
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!name || !c || !s || c.some((v) => !Number.isFinite(v)) || s.some((v) => !Number.isFinite(v))) continue;
    if (peopleSet.has(name)) continue;                                   // 人物会走动，不算固定障碍
    if (/(地面|地板|地坪|天花|吊顶|顶棚|屋顶|墙|门)/.test(name)) continue; // 地与墙另有口径（门是能穿过去的开口）
    if (Number(c[2]) - Math.abs(Number(s[2])) / 2 > 1.6) continue;        // 吊在高处的（无影灯）不挡人
    obstacles.push({ name, x0: c[0] - Math.abs(s[0]) / 2, x1: c[0] + Math.abs(s[0]) / 2, y0: c[1] - Math.abs(s[1]) / 2, y1: c[1] + Math.abs(s[1]) / 2 });
  }
  // 采样：y 每 0.25m 一格、x 每 0.05m 一格。某 x 在**几乎所有** y 上都不被家具占住才算"能直行"——
  //   允许 ≤5% 的 y 被挡（贴墙的柜子/货架只占很小一段，不该把整条通道判死）；
  //   桶/床这种沿整条走廊反复出现的障碍会远超 5%，照样能把那条 x 判掉。
  const ySamples = [];
  for (let y = y0w + 0.1; y <= y1w - 0.1 + 1e-9; y += 0.25) ySamples.push(y);
  const freeX = (x) => {
    let blocked = 0;
    for (const y of ySamples) {
      if (obstacles.some((o) => x > o.x0 + 1e-6 && x < o.x1 - 1e-6 && y > o.y0 + 1e-6 && y < o.y1 - 1e-6)) blocked += 1;
    }
    return blocked / Math.max(1, ySamples.length) <= 0.05;
  };
  const bands = [];
  let start = null;
  for (let x = x0w + 0.05; x <= x1w - 0.05 + 1e-9; x += 0.05) {
    const ok = freeX(x);
    if (ok && start == null) start = x;
    if (!ok && start != null) { bands.push([start, x - 0.05]); start = null; }
  }
  if (start != null) bands.push([start, x1w - 0.05]);
  const wide = bands.filter(([a, b]) => b - a >= 0.45);
  if (!wide.length) return "";
  const lines = wide.map(([a, b]) => `x≈${((a + b) / 2).toFixed(2)}（宽 ${(b - a).toFixed(1)}m，x∈[${a.toFixed(1)},${b.toFixed(1)}]）`);
  return "【可直行的通道（程序按地面×家具占地算的几何事实；**沿这些 x 直着走/跑**）】\n"
    + (lines.length ? lines.join("、") : "（没有能直行的 x 带）")
    + `。**人的中心只能站在 x∈[${x0w.toFixed(2)},${x1w.toFixed(2)}]、y∈[${y0w.toFixed(2)},${y1w.toFixed(2)}] 之内**`
    + `（地面边界就是墙内表面，已扣掉半身宽 ${BODY_HALF}m + 甩手余量 ${WALL_MARGIN}m；写出去＝人嵌进墙里，程序会退回重改）。`
    + "**x 落在家具带里就是穿模**（床/台子/桶是实心的）；要横穿过去就在空隙处拐，别一条直线切过去。"
    + "（通道只是「能直行」的 x 带，具体走哪条、走到哪由你按剧情定。）";
}

// 给分镜师的**整场**材料：本场锚（含每段句区间/时长/目标帧数）+ 整场原文（按段）+ 机位/站位/姿势。
function buildSceneMaterials(scene, segs, anchors, cameras, slots, poses, heads = null, spaceBoxes = []) {
  const facts = [];
  const runs = [...new Set(segs.map((s) => s.run))].length;
  facts.push(`【本场锚（程序解析，**唯一权威**；不要自己换算段号/边界）】场景=${scene}；本场共 ${segs.length} 段${runs > 1 ? `、分 ${runs} 次进入这个空间（中间离开过）` : "（连续一场）"}：`
    + segs.map((s) => `第 ${s.index} 段（segId=${s.segId}，原文第 ${s.startUnit}–${s.endUnit} 句，${s.estSeconds} 秒 ≈ ${frameGridTarget(s.estSeconds)} 帧，`
      + (s.metaStale
        ? `标题/摘要在段边界改过后已失真——按本段原文为准`
        : `标题「${s.title}」：${s.summary || "（未写梗概）"}`)
      + `${s.runFirst ? `｜**第 ${s.run} 次进入本场的第一块**` : ""}）`).join("；")
    + `。**只有"每一次进入本场的第一块"可以建立空间**（这次是第 ${segs.filter((s) => s.runFirst).map((s) => s.index).join("、")} 段）；其它块直接从人物状态/正在发生的事切入。`);
  // **只给"本段"的原文，不给整场**（2026-10-30 根因：本场全部段的原文一起喂进去，
  //   模型就顺着往后排——实测第 17 段（115–126 句）排出了 115–215 句共 **100 个镜头**，
  //   预演视频拼成 6.5 分钟。让它"看不见后面"，比事后截断更根本。）
  //   跨段连续性靠两样东西：① 上面的【本场锚】里有每段的标题/梗概；② 会话里已经排过的前一块（含 endState）。
  facts.push("【本场其余段的原文不再逐段贴出】只有下面【本块原文】这一段是本块的排镜依据；"
    + "前面各段你已经排过（会话里带着它们的 shots 与 endState），后面各段**还没轮到**，不许提前排。");
  // 【参考机位】只给**复刻参考图视点的那一台**（用户 2026-10-25 定）：它说明"参考图从哪看过去"，
  //   程序解机位时默认沿它的方向拍；多传几台白模检查机位只会诱导照抄（实测模型抄了 cam-A 的"右前方低机位斜看"去拍水滴落脸，脸是斜的）。
  //   保留 cam-ref 是因为它是**与参考图同视点**的那台：给分镜一个"参考图从哪看过去 + 空间尺度"的参照，不多不少。
  const refCams = (() => {
    const refs = (cameras || []).filter((c) => /ref/i.test(String(c.id || "")));
    return refs.length ? refs : (cameras || []).slice(0, 1);
  })();
  facts.push("【参考机位（**只给复刻参考图视点的那一台**；不是拍摄机位）】\n"
    + refCams.map((c) => `- ${c.id}｜焦距 ${c.lens || "未写"}mm｜位置 [${(c.pos || []).join(",")}]｜朝向 [${(c.lookAt || []).join(",")}]｜${c.desc || ""}`).join("\n")
    + `\n（另有 ${Math.max(0, (cameras || []).length - refCams.length)} 台白模检查用的其它角度——与拍摄无关，已省略。）`
    + "\n**机位坐标由程序求解**（用户 2026-11-16）：按你给的景别/主体/内容 + 空间几何 + 走位，"
    + "默认**顺着参考图的方向**拍（要过肩/侧面就在 `content` 里写明，程序会在同向上偏 15–45°）。"
    + "你**不要**输出 pos/lookAt/lens 或任何坐标——这台只用来理解「参考图是从哪看过去的」和空间尺度。");
  // **方向硬规则**（用户 2026-11-07）：出片时只有一张环境参考图，反向机位拍到的是图里没有的那一面。
  if (Array.isArray(cameras) && cameras.length) {
    facts.push("【方向（硬规则）】出片时只有**一张**环境参考图：程序默认沿参考图看过去的方向解机位。"
      + "你只要写清这一镜拍谁、拍哪一面、画面里还要看到什么（背景里的墙/门/货架必须是参考图里有的那一面）；"
      + "**不要**要求反打/绕到参考图背面。");
  }
  if (slots.length) {
    const furniture = furnitureFacts(spaceBoxes, slots.map((s) => s.occupant));
    if (furniture) facts.push(furniture);
    const corridors = corridorFacts(spaceBoxes, slots.map((s) => s.occupant));
    if (corridors) facts.push(corridors);
    // **空间尺度**（程序按地面/吊顶算）：只用来判断"这一镜的景别放不放得下"（全景要装得下整排台子），
    //   机位坐标由程序求解、并会被夹进这个范围（不会飞到天花板上面）。
    const room = roomLimitsOf(spaceBoxes);
    if (room) {
      facts.push(`【本场空间尺度（程序按地面/吊顶算）】可站范围 x ${(room.xMin + 0.15).toFixed(2)}~${(room.xMax - 0.15).toFixed(2)}｜`
        + `y ${(room.yMin + 0.15).toFixed(2)}~${(room.yMax - 0.15).toFixed(2)}｜`
        + `z ${(room.zMin + 0.15).toFixed(2)}~${(room.zMax - 0.15).toFixed(2)}（净高 ${(room.zMax - room.zMin).toFixed(2)}m）。`
        + "全景/远景要装下「整排台子/门/通道纵深」时，用这个尺度判断能不能成立；放不下就拆成两镜（近段/回看远段）。");
    }
    facts.push("【坐标口径（站位/走位表用，单位米）】x＝横向（正数往右）；y＝进深（正数往房间里面）；z＝**高度**（地面 0，台面/承载面就是站位里的那个 z）。**z 不是进深。** 你不需要写任何坐标。");
    facts.push("【可用站位（这场戏有谁、在哪、朝哪、什么姿态）】\n"
      + slots.map((s) => {
        const hun = heads && typeof heads.get === "function" ? heads.get(String(s.occupant || "").trim()) : null;
        const onName = String(s.on || "").trim();
        const sup = Number(s.pos?.[2]) > 0.01
          ? `（承载面 z=${Number(s.pos[2])}：人是在${onName ? `「${onName}」` : "台面/桌面"}**上面**，不是地面）`
          : "（地面）";
        return `- ${s.id}｜${s.occupant || "（空位）"}｜位置 [${(s.pos || []).join(",")}]${sup}｜朝向 ${s.facing || "未写"}${s.heading == null ? "" : `(heading ${s.heading})`}${s.pose ? `｜姿态 ${s.pose}` : ""}`
          + (hun ? `｜**${hun.note}、${hun.face}**` : "");
      }).join("\n")
      + "\n**这些坐标只帮你判断「人朝哪一面、躺还是站、在房间哪一侧」**（决定这一镜该拍正面还是侧面、画面里能看到什么）；"
      + "**不用抄进输出**——坐标由程序解。"
      + "\n**走位表的 pos.z 必须等于该角色的承载面高度**（地面 0；躺在台面上就是台面高度）；"
      + "**站/坐/蹲/走的人不许写成躺姿，躺/趴的人也不许写成站/坐/走**（程序会按站位事实改齐并如实记一条）。");
  }
  if (Array.isArray(poses) && poses.length) {
    facts.push("【可用姿势清单（走位表 blocking 里每个关键帧的 action **只能逐字取这里面的名字**）】\n" + poses.join(" / "));
  }
  return facts;
}

// 「现在只写第 i 块」——每次调用只追加这一条（会话里已带着整场材料与前面的块）。
//   带上本块的原文切片：会话被压缩时也不会丢掉"这一段到底在演什么"（这是排镜的唯一依据）。
// **本块人物坐标锚**（用户 2026-11-06：「3D 预演大部分不知道在拍什么」的根因）：
//   整场材料（含【可用站位】的绝对坐标）以前**只喂给第 1 块**；第 2 块起分镜师只能凭上文记忆写 `lookAt`，
//   实测 job-679c76 方案 1：第 1 块 lookAt=(0,-3.65,1.17)（正确＝头顶），第 2 块漂到 (0.15,-1.2,1.1)、
//   第 4 块漂到 (0,0,1.2)——镜头全对着空地/墙，渲出来就是"不知道在拍什么"。
//   这里每块都把本段出场人物的绝对坐标再贴一次（只贴本块的人，不刷整场），让数字始终在手边。
function blockAnchorFact(seg, slots, heads, prevPose = null) {
  const lines = [];
  for (const name of (Array.isArray(seg?.characters) ? seg.characters : [])) {
    // **优先用"上一块末帧的真实位置"**（用户 2026-11-07）：站位表是"这一场开场时人在哪"，
    //   女主从台上下来、躲到别处之后，锚还指着解剖台 → 分镜师把机位全对着台面，
    //   实测段8 六镜里四镜"画面里没有任何角色"。人动过就以当前位置为准。
    const cur = prevPose && prevPose[String(name).trim()];
    const st = (Array.isArray(slots) ? slots : []).find((s) => String(s?.occupant || "").trim() === String(name).trim());
    const h = heads && typeof heads.get === "function" ? heads.get(String(name).trim()) : null;
    if (cur && Array.isArray(cur.pos) && cur.pos.length === 3) {
      const p = cur.pos.map(Number);
      const act = String(cur.action || "");
      const lying = isLyingAction(act);
      const low = /sit|crouch|kneel/i.test(act);
      const hd = (Number(cur.heading) || 0) * Math.PI / 180;
      // **站/蹲的人 `pos` 是脚底**（z=0），不是身体中心——用户 2026-11-07：「大量拍下半身的镜头」：
      //   以前把 pos 原样当"身体中心"给分镜，机位照 z=0 对准，画面就全切在腰以下。
      //   这里把胸口高度算出来（站 0.95m / 蹲 0.55m），并单独给出脚底。
      const chestZ = lying ? p[2] : p[2] + (low ? 0.55 : 0.95);
      const at = lying
        ? [p[0] + Math.sin(hd) * 0.85, p[1] + Math.cos(hd) * 0.85, p[2] + 0.25]
        : [p[0], p[1], p[2] + (low ? 0.9 : 1.65)];
      const feet = lying ? [p[0] - Math.sin(hd) * 0.85, p[1] - Math.cos(hd) * 0.85, p[2] + 0.15] : [p[0], p[1], p[2]];
      lines.push(`- ${name}：**胸口/身体中心 [${p[0].toFixed(2)},${p[1].toFixed(2)},${chestZ.toFixed(2)}]**（上一块末帧的位置）｜头顶约 [${at.map((v) => v.toFixed(2)).join(",")}]｜脚底 [${feet.map((v) => v.toFixed(2)).join(",")}]｜姿势 ${act || "未写"}`
        + (lying ? "（躺姿：**身体中心不是头**）" : "（站/蹲的人 `pos.z` 是脚底，别把机位对准脚底）"));
      continue;
    }
    if (!st || !Array.isArray(st.pos) || !h) continue;
    const p = st.pos.map(Number);
    // 站/蹲的人 pos.z 是脚底：身体中心给胸口高度（同上一段注释，别让机位对准脚底）。
    const chest = h.lying ? p : [p[0], p[1], p[2] + (/sit|crouch|kneel/i.test(String(st.pose || "")) ? 0.55 : 0.95)];
    lines.push(`- ${name}：身体中心 [${chest.map((v) => v.toFixed(2)).join(",")}]｜头顶 [${h.at.join(",")}]${Array.isArray(h.feet) ? `｜脚那端 [${h.feet.join(",")}]` : ""}｜${h.face}`
      + (h.lying ? "（躺姿：**身体中心不是头**）" : "（站/蹲的人 `pos.z` 是脚底，别把机位对准脚底）"));
  }
  if (!lines.length) return "";
  return "【本块人物坐标（程序算的**绝对坐标**；写了「上一块末帧」的就是人**现在**的位置）】\n" + lines.join("\n") + "\n"
    + "**这些坐标只帮你判断「这一镜拍谁、他朝哪一面、躺还是站、在空间哪一侧」**（决定景别与画面里还能看到什么）；"
    + "**不要输出坐标**——机位（pos/lookAt/lens）由程序按你的内容层求解。";
}

// **本块走位（已定稿）交给分镜师**：先走位、后镜头（用户 2026-11-07 定）之后，分镜必须按这条路径取景，
//   否则整段都对着"起点"拍，人一跑就出画（实测段8 六镜里四镜画面里没人）。
function blockingPathFact(blk, estSeconds) {
  const actors = Array.isArray(blk?.actors) ? blk.actors : [];
  if (!actors.length) return "";
  const lines = actors.map((a) => {
    const ks = (Array.isArray(a?.keys) ? a.keys : [])
      .map((k) => `t=${Number(k.t).toFixed(1)}s [${(Array.isArray(k.pos) ? k.pos : []).map((v) => Number(v).toFixed(2)).join(",")}] ${k.action} heading=${k.heading}${k.jump ? "（硬切）" : ""}`)
      .join(" → ");
    return `- ${a.occupant}：${ks}`;
  });
  return `【本块走位（**已定稿**：人在这 ${estSeconds} 秒里怎么动）】\n${lines.join("\n")}\n`
    + "**每一镜的 `lookAt` 要指向「这一镜那几秒里他实际在的位置」**（按上面的 `t` 对时间）。"
    + "人在这一段里移动超过约 1.5m 时：把切点放在他**不动**的那几秒上，或者让 `lookAt` 跟着落点走"
    + "（运镜用 pushin/pullout/panleft/panright）；**不许整段都对着他的起点拍**——那样后面几镜画面里就没有人了。"
    + "走位是定稿，**不许改走位**；只能按它选机位/景别/切点。"
    // 两组人隔得很远时（例：两人在门口、她躲在屋里另一头），每一镜都要明确拍**哪一组**；
    //   对着两组之间的空地拍 = 画面里没人（实测段5 连续挡回）。
    + "**这一块里的人如果分成相隔很远的两组**：每一镜明确拍其中一组（`why` 里写清拍的是谁），"
    + "不要在两组之间的空地上取景；两组要交替给到（不能整段只拍一组、另一组一次都不出现）。";
}

// **机位可行性 / 顺向机位模板**：已随"先定内容、再解机位"（2026-11-16）删除——
//   坐标不再由模型照抄模板，统一交给 lib/cameraSolve.js 按内容 + 空间 + 走位求解。
// **本段要表现什么**（用户 2026-11-06）：「不是有怎么运镜什么镜头想表达什么的技能吗，剧本是不是也有些这一段要表现些什么」——
//   技能（08 镜头设计 / 00 镜头语言 / 10 机位术语）确实常驻在分镜师 system 里；缺的是**这一段自己的意图**：
//   `segments.json` 的 title/summary/mode 以前只出现在【本场锚】里（而且只在第 1 块给整场材料时给一次），
//   第 2 块起分镜师只看得到原文切片 + 人名 → 只能"按句子切镜头"，说不出这一段要表现什么。
//   这里把本段的标题/模式/梗概，以及 enrich:acting 已写好的表演方案（每镜动作/情绪外化/视线落点）逐块贴给它。
async function blockIntentFacts(jobId, seg) {
  const facts = [];
  const title = String(seg?.title || "").trim();
  const summary = String(seg?.summary || "").trim();
  const mode = String(seg?.mode || "").trim();
  if (title || summary || mode) {
    facts.push("【本段要表现什么（段表事实：标题/模式/梗概——排镜为它服务）】"
      + `标题「${title || "（未写）"}」｜模式 ${mode || "（未标）"}｜梗概：${summary || "（未写）"}\n`
      + "**景别与角度按它选**：这一段要让观众看清的那件事（谁发现了什么/什么变了/什么被看见）才给近景或特写，"
      + "其余用中景/全景交代「人在哪、正在发生什么」；每一镜都要能说出「它在表现本段的哪一点」。");
  }
  const act = await readTextState(jobId, segmentRel(Number(seg?.index) || 0, "acting.md")).catch(() => ({ ok: false }));
  const text = act.ok ? String(act.text || "").trim() : "";
  if (text) {
    facts.push("【本段表演方案（enrich:acting 按原文写的：每镜动作/情绪外化/视线落点）】\n" + text + "\n"
      + "（镜数与机位仍由你定，不要被上面的「共 N 个镜头」绑住；这里要看的是**观众每一刻该看清什么**——"
      + "「视线落点」写的就是镜头该给的地方。）");
  }
  return facts;
}

// 本块出场人物（**只列本场站位表里有的**）：段表里偶尔会有幻觉出来的名字（实测「观澜」），
//   走位师照着写 → 被"不许凭空加人"退回，白烧一轮，还把注意力从真正的调度上引开。
function castLine(seg, occupants) {
  const want = (Array.isArray(seg?.characters) ? seg.characters : []).map((s) => String(s || "").trim()).filter(Boolean);
  const ok = occupants && occupants.length ? want.filter((n) => occupants.includes(n)) : want;
  const drop = want.filter((n) => !ok.includes(n));
  return `${ok.join("、") || "（未标注）"}`
    + (drop.length ? `\n（段表里还写了 ${drop.join("、")}，但本场站位表里没有这个人——**不要写他/她**）` : "");
}

// **走位版**（给走位师）：只写人的走位，**不掺机位/景别那三条**。
//   以前两份共用同一个 blockAsk，里面有"不要再交代环境、直接从正在发生的事切入"——走位师看到就不写"从门口进来"了，
//   这正是"拆件工凭空站在女主床边"的程序侧根因（用户 2026-11-07 追问后挖到）。
function blockAskBlocking(segs, i, slice = "", occupants = []) {
  const seg = segs[i];
  return `【现在只写第 ${i + 1} 块＝第 ${seg.index} 段（segId=${seg.segId}，原文第 ${seg.startUnit}–${seg.endUnit} 句，${seg.estSeconds} 秒）】\n`
    + (slice ? `【本块原文（第 ${seg.startUnit}–${seg.endUnit} 句）】\n${slice}\n` : "")
    + `【本块出场人物（segments.json 原始事实）】\n${castLine(seg, occupants)}\n`
    + "**没写进 actors 的人，渲染时会被当成“不在场”隐藏**——只要本块里有他/她在场（哪怕站着不动），就要给一条关键帧。\n"
    + "**站位表不等于「这一刻他在哪」**：导演锁定/原文写了他刚从门外进来、或已经走开到别处，"
    + "第一帧就要写那个位置（门口/别处），**不要直接照抄【可用站位】的坐标**。\n"
    + "**站/走/跑/说话这类姿势的 pos.z 一律是地面 0**（站在台面/床面上＝人站到床上了）；"
    + "躺/坐在台面上才写台面高度，而且上下台要有过渡帧。\n"
    + "**家具是实心的**：床/台子/货架是实体方块，「躲在床下」要写成贴着它外侧蹲着，pos 落在它的占地之外。\n"
    + "**只输出这一块的走位 JSON**（segId 逐字照抄）；镜头由分镜师在你之后按你给的路径来排。";
}

function blockAsk(segs, i, slice = "", anchor = "", occupants = []) {
  const seg = segs[i];
  const first = Boolean(seg.runFirst);
  return `【现在只写第 ${i + 1} 块＝第 ${seg.index} 段（segId=${seg.segId}，原文第 ${seg.startUnit}–${seg.endUnit} 句，${seg.estSeconds} 秒 ≈ ${frameGridTarget(seg.estSeconds)} 帧）】\n`
    + (slice ? `【本块原文（第 ${seg.startUnit}–${seg.endUnit} 句）】\n${slice}\n` : "")
    + `【本块出场人物（segments.json 原始事实）】\n${castLine(seg, occupants)}\n`
    + (anchor ? `${anchor}\n` : "")
    + "**只写镜头内容层**（景别 / 主体 / 主体在做什么 / 画面里要看到什么 / 帧数 / 运镜 / 为什么这么拍）；"
    + "**禁止写任何坐标**（pos/lookAt/lens/cameraDef 都不要）——机位由程序解。\n"
    + (first
      ? "本块是**这一次进入空间**的第一块：**必须有一镜全景**——让人、台子/家具和所在空间一起进画面（这一镜是观众的「这是哪儿」）。其余几镜再用近景/特写。\n"
      : "本块不是本次进入空间的第一块：**不要再交代环境**，直接从人物状态/正在发生的事切入，并与【上一块末镜】接上——"
        + "但仍要有一镜**中景/全景**，让人看得出他在哪。\n")
    + "**三条硬约束（程序会自动核对，违反就整段退回）**：① 除纯反应段，整块**至少一镜中景或全景**（让人看得出空间）；"
    + "② **连续两镜不许同景别同主体同动作**（等于原地重复，要换景别或换切点）；"
    + "③ **台词镜必须给近景**（说话人的脸要看得清口型）。\n"
    + "只输出**这一块**的 JSON（segId 逐字照抄）；这一块的镜头**只覆盖本段这几句**，不许跨段。";
}

// 并行产出**一套**整场方案：同一会话里按段顺序逐块写（每块都能看到前面已定的块 → 跨段连续性有据可依）。
//   为什么逐块：一次吐整场容易超长/漏镜；逐块输出短、可校验，且上一块的 endState 能显式传给下一块。
// 镜头表的**内容签名**（只看"写提示词会用到"的字段：机位/帧数/运镜/why/走位）。
//   为什么不用 mtime（用户 2026-10-27 实障）：白模重渲/借渲一帧会把 `shots-<n>.json` 重写一遍
//   （里面带 `visible` 视锥盘点结果），mtime 全变新 → 整场每段提示词被判"过期"、逐段重写几十次调用，
//   而机位/帧数/走位一个字没变。提示词落盘时把这份签名记进 `segments/<n>/.prompt-src.json`，
//   之后用签名比，就不用再猜 mtime 了。
export function promptSourceSig(shotsDoc) {
  const shots = Array.isArray(shotsDoc?.shots) ? shotsDoc.shots : [];
  const proj = shots.map((s) => ({
    c: String(s?.camera || ""), f: Number(s?.frames) || 0, m: String(s?.move || ""),
    a: s?.amount == null ? null : Number(s.amount), w: String(s?.why || ""),
    d: s?.cameraDef || null, p: String(s?.pov || ""),
  }));
  const actors = Array.isArray(shotsDoc?.blocking?.actors) ? shotsDoc.blocking.actors : [];
  const blocking = actors.map((a) => ({ o: String(a?.occupant || ""), k: a?.keys || [] }));
  return crypto.createHash("sha1").update(JSON.stringify({ proj, blocking })).digest("hex").slice(0, 16);
}

// **每一步都带原图**（用户 2026-11-04：「我感觉每一步都应该有原图做参考」）。
//   分镜师 / 走位师原来只拿文字（场景描述 + 体量清单），"台子在画面哪一侧、门在图的哪边、货架多高"全靠二次想象；
//   白模和参考图对不上，一半是这一步没图可看。这里按**场景表**取该场景的原图（`image.file` + `sourceImages`，
//   别名命中也算），最多 3 张（成本上限）；缺图就少给，不编。
async function sceneRefImages(jobId, scene, limit = 3) {
  const res = await readState(jobId, "scenes.json").catch(() => ({ ok: false }));
  const list = res.ok && Array.isArray(res.data?.scenes) ? res.data.scenes : [];
  const nm = (v) => String(v ?? "").trim();
  const hit = list.find((s) => nm(s?.name) === nm(scene))
    || list.find((s) => (Array.isArray(s?.aliases) ? s.aliases : []).some((a) => nm(a) === nm(scene)));
  if (!hit) return [];
  const rels = [];
  if (hit?.image?.file) rels.push(String(hit.image.file));
  for (const r of (Array.isArray(hit?.sourceImages) ? hit.sourceImages : [])) rels.push(String(r));
  const out = [];
  for (const rel of [...new Set(rels.filter(Boolean))]) {
    if (out.length >= limit) break;
    const abs = stateFile(jobId, rel);
    try { await fs.access(abs); out.push(abs); } catch { /* 缺图就少给 */ }
  }
  return out;
}

// **把机位实际拍到的画面回给分镜师**（用户 2026-11-07 定）：
//   cameraDef 只是"想象"出来的坐标——实际拍出来常常是要脸给了胸、人被挡住、或者人早跑出画。
//   以前程序只会事后告警（"打不到体量""被某某挡住"），**不告诉模型它能怎么改**。
//   这里按镜渲一张关键帧（previsvideo.py 的 stills 模式），把图连同**它能动的旋钮**一起回给同一个分镜师会话，
//   让它只改自己判断不对的镜。程序只做结构校验（坐标是 3 个数字、lens 10–300），**不替它判内容**。
async function renderBlockStills(ctx, { scene, key, seg, shots, blocking, occupants = [], specSuffix = "" }) {
  const suffix = String(specSuffix || "").trim();
  const specRel = `scene3d/${key}/video/_stills/_spec-${seg.index}${suffix ? `-${safeName(suffix, "x")}` : ""}.json`;
  const specAbs = stateFile(ctx.jobId, specRel);
  await fs.mkdir(path.dirname(specAbs), { recursive: true });
  // **本段走位里没有的人不摆假人**（用户 2026-11-14：「如果是纯环境的话，是不是先不添加那个模型假人」）：
  //   白模里每个登记站位都有一具假人，逐镜/逐段渲时必须把"这一段不出场的人"藏掉，
  //   否则纯环境镜头里也会站着几个人。判据与逐镜片段完全一致（previsClips.castForWindow）：
  //   本段所有镜头 cast 的并集之外的人 → 藏掉。
  const blockActors = Array.isArray(blocking?.actors) ? blocking.actors : [];
  // cast＝整段并集（这条渲染是"一次渲整段的多张关键帧"，没法按镜切）：段外登记的角色藏掉。
  const cast = unionCast(shots, { blocking: blockActors });
  const hiddenActors = hiddenByCast(occupants, { blocking: blockActors }, cast);
  const spec = {
    name: `seg${seg.index}${suffix ? `-${safeName(suffix, "x")}` : ""}`,
    width: 480, height: 278, fps: FPS,
    shots: (Array.isArray(shots) ? shots : []).map((s) => ({
      camera: s.camera, frames: Number(s.frames) || 24, move: s.move || "none",
      ...(s.cameraDef ? { cameraDef: s.cameraDef } : {}),
      ...(s.amount != null ? { amount: s.amount } : {}),
    })),
    blocking: { fps: FPS, durationSeconds: Number(seg.estSeconds) || 0, actors: blockActors },
    ...(hiddenActors.length ? { hiddenActors } : {}),
  };
  await fs.writeFile(specAbs, `${JSON.stringify(spec, null, 2)}\n`, "utf8");
  // 白模已存在就复用（否则预演视频那边会**每次**重建一遍，+40 秒）；不存在时交给它建。
  const blendExists = await fs.stat(stateFile(ctx.jobId, `scene3d/${key}/${key}-白模.blend`)).then(() => true).catch(() => false);
  const stillArgs = [
    path.join(V2_ROOT, "tools", "previs-video.mjs"), ctx.jobId, scene,
    "--shots", specAbs, "--blocking", specAbs, "--stills", "--no-manifest",
    ...(blendExists ? ["--reuse-blend"] : []),
  ];
  // previs-video.mjs 只转 `--hide-actors`（spec 里的 hiddenActors 会被丢掉）→ 必须以命令行传一次。
  if (hiddenActors.length) stillArgs.push("--hide-actors", hiddenActors.join(","));
  const out = await withBlenderSlot(() => runNode(ctx.jobId, stillArgs, 20 * 60 * 1000, castEnv(cast)), { jobId: ctx.jobId });
  const line = String(out?.out || out?.stdout || "").split("\n").filter((l) => l.includes("__PREVISSTILLS__")).pop();
  if (!line) return [];
  try {
    const payload = JSON.parse(line.slice(line.indexOf("__PREVISSTILLS__") + "__PREVISSTILLS__".length).trim());
    return Array.isArray(payload?.stills) ? payload.stills : [];
  } catch {
    return [];
  }
}

async function reviewShotFraming({ ctx, scene, key, seg, shots, blocking, sessionId, shotsPrompt, refImages, occupants = [] }) {
  let stills = [];
  try {
    stills = await renderBlockStills(ctx, { scene, key, seg, shots, blocking, occupants });
  } catch (error) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "framing-review-skip", note: `渲关键帧失败，跳过看图改机位：${String(error?.message || error).slice(0, 200)}` }).catch(() => {});
    return { shots, changed: 0, stills: [] };
  }
  if (!stills.length) return { shots, changed: 0, stills: [] };
  const map = stills.map((x, i) => `图 ${i + 1} = 第 ${x.shotIndex} 镜（机位 ${x.camera}）`).join("；");
  const ask = [
    "【你刚才给的这一块镜头，**实际渲出来的画面**如下（按上面的图，一张对一镜）】",
    map,
    "看完这些图，**哪些镜拍到的不是你想要的**？（例如：要脸给了胸口、要手给了空台面、人被挡住、人不在画面里、太远看不出在拍什么）",
    "**你可以自己调，程序会照你说的重排这一块**：",
    "· 机位抬高 / 降低：改 `pos[2]`（±0.2 ~ 0.8；别低于 0.4、别高过吊顶下沿）",
    "· 左右 / 前后平移：改 `pos[0]` / `pos[1]`（±0.3 ~ 1.0）",
    "· 换焦段：`lens` 取 24 / 35 / 50 / 85（越长越近）",
    "· 改 `lookAt` 指向（对脸、对胸口、对手、对脚下）",
    "**判断没问题的镜不要动**（镜头顺序、帧数、why 都不改）。",
    "只输出 JSON：`{\"revisions\":[{\"index\":1,\"cameraDef\":{\"pos\":[x,y,z],\"lookAt\":[x,y,z],\"lens\":50},\"why\":\"…\"}],\"keep\":[2,3]}`（index 从 1 开始）",
    "如果每一镜都没问题，就输出 `{\"revisions\":[]}`。",
  ].join("\n");
  const out = await askAgent(ctx.jobId, sessionId, {
    newFacts: [ask], system: buildSystem(shotsPrompt, PREVIS_SHOTS_AGENT),
    settings: ctx.settings, signal: ctx.signal, round: ctx.round,
    images: [...(Array.isArray(refImages) ? refImages : []), ...stills.map((s) => s.file)],
  });
  if (!out.ok) return { shots, changed: 0, stills };
  let raw = null;
  try { raw = extractJson(out.data?.text); } catch { return { shots, changed: 0, stills }; }
  const revs = Array.isArray(raw?.revisions) ? raw.revisions : [];
  const num3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => Number.isFinite(Number(n)));
  const next = (Array.isArray(shots) ? shots : []).map((s) => ({ ...s }));
  let changed = 0;
  for (const r of revs) {
    const idx = Number(r?.index) - 1;
    const d = r?.cameraDef;
    if (!(idx >= 0 && idx < next.length)) continue;
    if (!num3(d?.pos) || !num3(d?.lookAt)) continue;
    const lens = Number(d?.lens);
    if (!(lens >= 10 && lens <= 300)) continue;
    next[idx] = { ...next[idx], cameraDef: { pos: d.pos.map(Number), lookAt: d.lookAt.map(Number), lens } };
    changed += 1;
  }
  return { shots: next, changed, stills };
}

// ── 关键帧空白检测（复用 positionMap.measureFlatVideo 的口径：缩成小灰度图算标准差）──
// 只对 still 图算「灰度标准差 + 纯白比例」；量不了（ffmpeg 缺/图坏）不拦，如实返回 null。
export async function measureStillBlank(jobId, absPath) {
  const tmp = path.join(V2_ROOT, "tmp", `previs-still-gray-${process.pid}-${Date.now()}-${Math.floor(Math.random() * 1e6)}.raw`);
  await fs.mkdir(path.dirname(tmp), { recursive: true }).catch(() => {});
  try {
    await runChild(jobId, "ffmpeg", ["-y", "-v", "error", "-i", absPath, "-vf", "scale=64:36,format=gray", "-f", "rawvideo", tmp], { timeout: 60000 });
    const buf = await fs.readFile(tmp).catch(() => null);
    if (!buf || buf.length < 256) return null;
    let sum = 0;
    let sum2 = 0;
    let white = 0;
    for (const v of buf) {
      sum += v;
      sum2 += v * v;
      if (v >= 250) white += 1;
    }
    const mean = sum / buf.length;
    return {
      stddev: Math.sqrt(Math.max(0, sum2 / buf.length - mean * mean)),
      whiteRatio: white / buf.length,
      mean,
      pixels: buf.length,
    };
  } catch {
    return null;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

// 纯白/纯色的结构判据：标准差 < 2（0–255）或白像素 ≥98% 都算"这张关键帧是空的"。
export function stillBlankVerdict(stats) {
  const sd = Number(stats?.stddev);
  if (!Number.isFinite(sd)) return { blank: false, checked: false };
  const white = Number(stats?.whiteRatio);
  return {
    blank: sd < 2 || (Number.isFinite(white) && white >= 0.98),
    checked: true,
    stddev: sd,
    whiteRatio: Number.isFinite(white) ? white : null,
  };
}

// 渲一批关键帧 + 空白检测：纯白则**同机位重渲一次**（只重渲空白的那几张），仍白才记 bad。
//   render(shots) / measure(absPath) 都可注入（单测用假渲染器，不启动 Blender/ffmpeg）。
export async function renderStillsWithBlankCheck({ shots, render, measure, maxRetry = 1 }) {
  const list = Array.isArray(shots) ? shots : [];
  const out = { stills: [], blank: [], retried: 0, error: "" };
  if (!list.length || typeof render !== "function") return out;
  const measureList = async (rendered) => {
    const measured = [];
    for (let i = 0; i < rendered.length; i += 1) {
      const item = rendered[i] || {};
      let stats = null;
      if (typeof measure === "function") {
        try { stats = await measure(item.file); } catch { stats = null; }
      }
      const v = stillBlankVerdict(stats);
      measured.push({
        ...item,
        ...(v.checked ? { stddev: v.stddev, whiteRatio: v.whiteRatio } : {}),
        blank: v.blank,
      });
    }
    return measured;
  };
  try {
    out.stills = await measureList(await render(list));
  } catch (error) {
    out.error = String(error?.message || error).slice(0, 200);
    return out;
  }
  for (let attempt = 0; attempt < maxRetry; attempt += 1) {
    const blankIdx = out.stills.map((x, i) => (x.blank ? i : -1)).filter((i) => i >= 0);
    if (!blankIdx.length) break;
    let again;
    try {
      // **整批重渲**（不是只渲空白那几张）：这一批共用同一条段内时间轴，只渲子集会让后面的
      //   镜头时间从 0 重新起算 → 走位取到的帧不对。机位本身不变（同机位）。
      again = await render(list);
    } catch (error) {
      out.error = String(error?.message || error).slice(0, 200);
      break;
    }
    out.retried += 1;
    const measured = await measureList(again);
    for (const i of blankIdx) {
      if (!measured[i]) continue;
      // 把 shotIndex 还原成**整段里的镜号**，后面的排序/对应才不会错位。
      out.stills[i] = { ...measured[i], shotIndex: i + 1 };
    }
  }
  out.blank = out.stills
    .map((x, i) => (x.blank ? { no: Number(x.shotIndex) || i + 1, stddev: x.stddev, whiteRatio: x.whiteRatio } : null))
    .filter(Boolean);
  return out;
}

// ── 白模级视觉校验（用户 2026-11-16 定：机位求解后，**实际渲一帧**检查拍对没有）──────────
// 两步（顺序＝先几何判定、再渲图供人看）：
//   ① 纯几何判定（previsFrustum + 画面尺寸）：主体可见比例 ≥60%、头/脚在画内（全景看头脚）、
//      景别达成度（主体高度占比落在宽容区间）。不过 → 按 cameraSolve 的放宽顺序**再解一档**；
//      仍不过 → 写 `shot.solveError`（派生镜头表时进 `bad`）+ 日志 `camera-verify-fail`，**不静默通过**。
//   ② 关键帧：本段每一镜渲一张（复用 framing-review 的 stills 入口，**不另写一套 Blender 调用**），
//      拷到 `segments/<n>/verify/shot-<k>.png`（k＝这一段第几镜），日志里带路径。
// 铁律：程序不改镜头内容、不改阈值蒙混；解不出/拍不对就如实报冲突。
// **反向视角参考图**（用户 2026-11-29）：出片只有一张环境参考图；机位绕到参考图背面时，
//   画面里的墙/门/货架都是参考图没有的那一面，模型只能瞎编。只有在**该场景已有校验过的反向参考图**时，
//   才允许反向机位（契约：scene3d/<key>/ref-reverse.json = { verified:true, file:"..." }，文件真实存在）。
//   没有就一律按"参考图同侧"解机位：放不下就降档/如实失败，不绕到反面。
async function hasVerifiedReverseRef(jobId, key) {
  if (!key) return false;
  const res = await readState(jobId, `scene3d/${key}/ref-reverse.json`).catch(() => ({ ok: false }));
  if (!res.ok || res.data?.verified !== true) return false;
  const rel = String(res.data?.file || "").trim().replace(/\\/g, "/");
  if (!rel) return false;
  return fs.access(stateFile(jobId, rel)).then(() => true).catch(() => false);
}

async function verifySegmentCameras(ctx, { scene, key, seg, block, boxes, refCam, heads, occupants, withStills = false, allowReverse = false }) {
  const shots = Array.isArray(block?.shots) ? block.shots : [];
  const room = roomLimitsOf(boxes);
  const failures = [];
  const relaxed = [];
  const legacyWarn = [];
  let checked = 0;
  let acc = 0;
  for (let i = 0; i < shots.length; i += 1) {
    const shot = shots[i];
    const startSec = acc / FPS;
    acc += Number(shot?.frames) || 0;
    if (!shot || shot.solveError || !shot.cameraDef) continue;
    // 旧数据（只有 cameraDef、没有内容层景别）没法判景别达成度 → 跳过（不制造噪音）；
    // 第一人称（POV）拍的是自己的手/脚，景别占比不作为判据。
    if (!shot.shotSize) continue;
    checked += 1;
    if (shot.pov) {
      shot.cameraVerify = { ok: true, reasons: [], facts: { skipped: "第一人称" } };
      continue;
    }
    const subj = resolveSubject({
      subject: shot.pov || shot.subject, blocking: Array.isArray(block.blocking) ? block.blocking : [], heads, boxes, t: startSec,
    });
    if (!subj) {
      shot.cameraVerify = { ok: false, reasons: ["找不到主体，无法做视觉校验"] };
      failures.push({ shot, problems: shot.cameraVerify.reasons });
      continue;
    }
    const verdict = verifyShotCamera(shot.cameraDef, {
      shotSize: shot.shotSize, subject: subj, boxes, room, width: 480, height: 278,
    });
    if (verdict.ok) {
      shot.cameraVerify = { ...verdict, relax: shot.cameraSolve?.relax || "旧数据" };
      continue;
    }
    // 旧数据（模型自带的 cameraDef、没有求解记录）：只如实告警，不重解、不判死（向后兼容）。
    if (!shot.cameraSolve) {
      shot.cameraVerify = { ...verdict, legacy: true };
      legacyWarn.push({ no: i + 1, reasons: verdict.reasons });
      continue;
    }
    // 求解出来的镜拍不对 → 按放宽顺序**再解一档**（用户口径："可放宽一次"）。
    const retry = solveVerifiedCamera(shot, {
      spaceBoxes: boxes, refCam, heads, blocking: Array.isArray(block.blocking) ? block.blocking : [],
      startSec, aspect: 608 / 352, room,
    }, { maxTries: 2, width: 480, height: 278, allowReverse });
    if (retry.ok) {
      shot.cameraDef = retry.cameraDef;
      shot.shotSize = retry.shotSize;
      shot.cameraSolve = {
        distance: retry.distance, lens: retry.lens, angleDeg: retry.angleDeg,
        relax: retry.relax, subject: retry.subject, subjectSource: retry.subjectSource,
        ...(retry.pov ? { pov: true } : {}),
        // **景别降档如实记录**（用户 2026-11-19：放不下自动降一档，但必须看得见）：
        //   内容层要的是 `from`，这一镜实际拍成 `to`；确认包/镜头表都带这条。
        ...(retry.sizeDowngrade ? { sizeDowngrade: retry.sizeDowngrade } : {}),
      };
      shot.cameraVerify = { ...retry.verify, relaxed: true, ...(retry.sizeDowngrade ? { sizeDowngrade: retry.sizeDowngrade } : {}) };
      relaxed.push({ no: i + 1, was: verdict.reasons, relax: retry.relax, ...(retry.sizeDowngrade ? { sizeDowngrade: retry.sizeDowngrade } : {}) });
      if (retry.sizeDowngrade) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "shot-size-downgraded",
          shot: i + 1, from: retry.sizeDowngrade.from, to: retry.sizeDowngrade.to,
          reasons: verdict.reasons,
          note: `第 ${seg.index} 段第 ${i + 1} 镜：空间里放不下「${retry.sizeDowngrade.from}」（${(verdict.reasons || []).join("；")}）→ 自动降一档按「${retry.sizeDowngrade.to}」解，已记进镜头表（不是静默改）`,
        }).catch(() => {});
      }
      continue;
    }
    // 仍不过 → 如实记冲突（原因写清是哪条：被挡 / 不在画面 / 景别不对）。
    //   最后一档的机位留着**只为渲一张"冲突画面"给人看**：solveError 会让它进 `bad`、不进镜头表/下游。
    if (retry.cameraDef) shot.cameraDef = retry.cameraDef;
    shot.solveError = retry.reason;
    shot.cameraVerify = {
      ok: false,
      reasons: retry.verify?.reasons?.length ? retry.verify.reasons : [retry.reason],
      relaxed: true,
    };
    failures.push({ shot, problems: [retry.reason], reasons: shot.cameraVerify.reasons });
  }

  // 关键帧（供人看）：**按整段的时间轴**渲（缺机位的镜用参考机位兜一张，保证后面的镜时间不错位）。
  //   机位冲突的镜渲出来就是"冲突画面"，日志里会标明；它不进镜头表、不影响下游。
  let stills = [];
  let stillsError = "";
  let stillsRetried = 0;
  let stillsBlank = [];
  const fallbackDef = refCam && Array.isArray(refCam.pos) && Array.isArray(refCam.lookAt)
    ? { pos: refCam.pos.map(Number), lookAt: refCam.lookAt.map(Number), lens: Number(refCam.lens) || 35 }
    : null;
  const stillEntries = withStills
    ? shots.map((s, idx) => ({
      no: idx + 1,
      // 缺机位的镜用参考机位兜一张（时间轴因此不会错位）；它只出现在关键帧里，不进镜头表。
      out: s.cameraDef ? s : (fallbackDef ? { ...s, cameraDef: fallbackDef, cameraFallback: true } : null),
    })).filter((x) => x.out)
    : [];
  if (stillEntries.length) {
    try {
      // **只渲不测空白 = 白图照样被当"复核通过"**（用户 2026-11-18）：渲完先量灰度标准差/纯白比例，
      //   纯白就**同机位重渲一次**；仍白才记 bad（进日志/返回值，不静默当合格）。
      const rendered = await renderStillsWithBlankCheck({
        shots: stillEntries.map((x) => x.out),
        render: (list) => renderBlockStills(ctx, {
          scene, key, seg, shots: list,
          blocking: { actors: Array.isArray(block.blocking) ? block.blocking : [] },
          occupants, specSuffix: "verify",
        }),
        measure: (abs) => measureStillBlank(ctx.jobId, abs),
      });
      stills = rendered.stills;
      stillsRetried = rendered.retried;
      stillsBlank = rendered.stills
        .map((x, i) => (x.blank ? { shot: stillEntries[i]?.no ?? i + 1, stddev: x.stddev, whiteRatio: x.whiteRatio } : null))
        .filter(Boolean);
      if (rendered.error) stillsError = rendered.error;
    } catch (error) {
      stillsError = String(error?.message || error).slice(0, 200);
    }
  }
  const paths = [];
  if (stills.length) {
    const ordered = [...stills].sort((a, b) => Number(a?.shotIndex) - Number(b?.shotIndex));
    for (let i = 0; i < ordered.length && i < stillEntries.length; i += 1) {
      const entry = stillEntries[i];
      const rel = `${segmentRel(seg.index, "verify")}/shot-${entry.no}.png`;
      try {
        const abs = stateFile(ctx.jobId, rel);
        await fs.mkdir(path.dirname(abs), { recursive: true });
        await fs.copyFile(ordered[i].file, abs);
        paths.push({
          shot: entry.no, file: rel,
          ...(entry.out.cameraFallback ? { fallback: true } : {}),
          ...(ordered[i].blank
            ? {
              blank: true,
              ...(ordered[i].stddev != null ? { stddev: ordered[i].stddev } : {}),
              ...(ordered[i].whiteRatio != null ? { whiteRatio: ordered[i].whiteRatio } : {}),
            }
            : {}),
        });
      } catch (error) {
        stillsError = stillsError || String(error?.message || error).slice(0, 200);
      }
    }
  }
  return { checked, failures, relaxed, legacyWarn, stills: paths, stillsError, stillsRetried, stillsBlank };
}

// ───────── 跨场连续（用户 2026-11-27）─────────
// "连续空间组"的**交接事实**：本场第一段的上一段（可能是另一个场景）末态，从本场的连通口接手。
//   · 只认 transitions.json 的 `continuous:true`（同场景名缺省也算连续）；
//   · 转场表 stale（段结构刚变过、还没重做）→ 不交接，避免拿旧判定；
//   · 坐标不跨场景硬搬（各自 .blend 原点不同）——只交"谁、什么姿态/朝向、在门口"，位置由本场门口重新落。
export async function loadContinuityCarryIn(jobId, segs = []) {
  const first = Array.isArray(segs) ? segs[0] : null;
  if (!first) return null;
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const all = (res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [])
    .slice().sort((a, b) => parseSegIndex(a?.index) - parseSegIndex(b?.index));
  const pos = all.findIndex((s) => Number(s?.index) === Number(first.index));
  if (pos <= 0) return null;
  const prev = all[pos - 1];
  const txRes = await readState(jobId, TRANSITIONS_FILE).catch(() => ({ ok: false }));
  const txData = txRes.ok && txRes.data && typeof txRes.data === "object" ? txRes.data : null;
  if (txData?.stale === true) return null;
  const tx = Array.isArray(txData?.transitions)
    ? txData.transitions.find((t) => Number(t?.fromSegment) === Number(prev.index) && Number(t?.toSegment) === Number(first.index))
    : null;
  const hasFlag = tx && tx.continuous !== undefined && tx.continuous !== null && String(tx.continuous).trim() !== "";
  const continuous = hasFlag
    ? (tx.continuous === true || String(tx.continuous).trim() === "连续")
    : String(prev.scene || "") === String(first.scene || "");
  if (!continuous) return null;
  const prevKey = safeName(String(prev.scene || ""), "scene");
  const shots = await readState(jobId, `scene3d/${prevKey}/shots-${prev.index}.json`).catch(() => ({ ok: false }));
  const actors = shots.ok && Array.isArray(shots.data?.blocking?.actors) ? shots.data.blocking.actors : [];
  const end = {};
  for (const a of actors) {
    const who = String(a?.occupant || "").trim();
    const ks = Array.isArray(a?.keys) ? a.keys.slice().sort((x, y) => Number(x.t) - Number(y.t)) : [];
    const k = ks[ks.length - 1];
    if (who && k) end[who] = { pos: k.pos, heading: k.heading, action: k.action };
  }
  if (!Object.keys(end).length) return null;
  return {
    fromSegment: Number(prev.index), fromScene: String(prev.scene || ""),
    toSegment: Number(first.index), toScene: String(first.scene || ""),
    via: String(tx?.name || ""), end,
  };
}

// 本场的连通口（门/入口/通道/出口/楼梯/巷口/洞口）：给"跨场连续进场"定位用。
export function sceneConnectors(spaceBoxes = []) {
  const out = [];
  const seen = new Set();
  for (const b of (Array.isArray(spaceBoxes) ? spaceBoxes : [])) {
    const name = String(b?.name || "").trim();
    if (!name || !/门|入口|通道|出口|楼梯|巷口|洞口|舱口/.test(name)) continue;
    const c = Array.isArray(b?.center) ? b.center : (Array.isArray(b?.c) ? b.c : null);
    if (!c || c.length < 2) continue;
    const x = Number(c[0]);
    const y = Number(c[1]);
    if (!Number.isFinite(x) || !Number.isFinite(y)) continue;
    const key = `${name}|${x.toFixed(2)}|${y.toFixed(2)}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ name, pos: [x, y] });
  }
  return out;
}

function crossSceneIssues(actors, carryIn, connectors) {
  const out = [];
  if (!carryIn || !Array.isArray(connectors) || !connectors.length) return out;
  for (const a of (Array.isArray(actors) ? actors : [])) {
    const who = String(a?.occupant || "").trim();
    const prev = carryIn.end?.[who];
    const first = (Array.isArray(a?.keys) ? a.keys : [])[0];
    if (!who || !prev || !first) continue;
    const near = connectors.some((c) => Math.hypot(Number(first.pos?.[0]) - c.pos[0], Number(first.pos?.[1]) - c.pos[1]) <= 1.5);
    if (!near) {
      out.push(`${who} 从上一场连续进入，但本场第一帧不在连通口 1.5m 内（本场连通口：${connectors.map((c) => c.name).join("、")}）——必须从门口/通道起步，不许凭空出现在房间中间`);
    }
    // 朝向：只在同一姿态组里比（躺姿 heading 是"头朝哪"，与站姿"面朝哪"语义不同）。
    if (postureGroup(prev.action) === postureGroup(first.action)
      && Number.isFinite(Number(prev.heading)) && Number.isFinite(Number(first.heading))) {
      const diff = Math.abs(((Number(first.heading) - Number(prev.heading) + 540) % 360) - 180);
      if (diff > 120 && !/转身|回头|掉头|拐|绕/.test(String(first.why || ""))) {
        out.push(`${who} 跨场连续进入，但朝向从 ${prev.heading}° 变成 ${first.heading}°（没有原文转身依据）——状态要接上一段末态`);
      }
    }
  }
  return out;
}

async function buildSceneProposal(ctx, { scene, segs, anchors, k, orientation, baseFacts, camIds, occupants, slots = [], boxes = [], poses, grounds, postures, supportAreas = {}, sessionId, blockingSessionId, shotsPrompt, blockingPrompt, reuseBlocks = null, onlyIndexes = null, heads = null, fixNote = "", blockFixNote = "", fixedShotBlocks = null, carryIn = null, connectors = [] }) {
  // **本场已知坑**（用户 2026-11-09）：从问题台账取这一场踩过的坑（含复发次数），段准备时直接喂给对应 agent。
  //   作用：不靠"每次重新试出来"——同一段被挡回过的原因，下一次排这一块时必须先看到并避开。
  const knownIssues = await issuesForTopic(ctx.jobId, { scene, limit: 60 }).catch(() => []);
  const SHOT_REJECT_PHASES = new Set(["shot-variety-reject", "shot-legibility-reject", "blank-clips-reject"]);
  const BLOCK_REJECT_PHASES = new Set(["blocking-continuity-reject", "blocking-physical-reject"]);
  const knownForSeg = (segIndex, phases) => knownIssues.filter((x) => (
    (x.segment == null || Number(x.segment) === Number(segIndex))
    && phases.has(String(x.phase || ""))
  ));
  // 同一场的多套方案共用同一批原图（分镜、走位都要看图）。
  const refImages = await sceneRefImages(ctx.jobId, scene);
  // **参考图视点**（cam-ref）：用来判"这一镜是不是绕到了参考图的反面"（见下方镜头结构统计）。
  const regOnce = await getSceneRegistry(ctx.jobId, scene).catch(() => null);
  const refCam = (regOnce?.cameras || []).find((c) => String(c?.id || "") === "cam-ref") || null;
  const blocks = [];
  let prevEnd = "";
  let prevBlockEnd = "";
  // 上一块走位的**末坐标**（结构事实，不是让它读文字猜）：下一块的第一帧必须从这里接，
  //   否则每块都会退回"可用站位"（实障：女主从台上下来后，每段仍从台上 begin）。
  let prevEndPose = null;
  // **走位(i) 与 分镜(i+1) 流水线**（用户 2026-10-27 问"为什么这么多轮"）：走位只依赖「本块已定稿的镜头表
  //   + 上一块走位末状态」，不依赖下一块分镜 → 原来 2N 次串行调用压成 N+1 拍，产物逐字不变。
  //   下一块走位必须等上一块走位落定（blockEnd 要逐块接），所以 pending 在「下一块分镜返回后」才结算。
  let pending = null;   // { block, promise }
  const settle = async () => {
    if (!pending) return;
    const { block, promise } = pending;
    pending = null;
    const { blk, blockEnd } = await promise;
    block.blocking = blk.actors;
    block.blockingBad = blk.bad;
    block.blockingFixed = blk.fixed;
    // 跨场景转移标记（块级）：走位师写了的就挂到块上，落进 shotplan 供校验器/下游读；没写就是 null（校验器会报）。
    block.transition = blk.transition ?? null;
    block.blockEnd = blockEnd;
    prevBlockEnd = blockEnd;
    const endPose = {};
    for (const a of blk.actors || []) {
      const k = Array.isArray(a.keys) && a.keys.length ? a.keys[a.keys.length - 1] : null;
      if (k) endPose[a.occupant] = { pos: k.pos, heading: k.heading, action: k.action };
    }
    prevEndPose = Object.keys(endPose).length ? endPose : null;
  };
  // 一块的走位：失败**不丢镜头**（走位本来就是可选的），如实记进 blockingBad，白模仍按镜头渲染。
  //   **顺序**（用户 2026-11-07 定：先走位、后镜头）：`shots` 不再传进来——走位按原文排，
  //   镜头拿到走位路径后再取景（以前反着来，分镜师不知道人要跑到哪，整段对着起点拍 → 人一跑就出画）。
  const runBlocking = async ({ seg, i, slice, shots = null }) => {
    let blk = { actors: [], bad: [], fixed: [], missing: true };
    let blockEnd = "";
    const prevBlockEndText = prevBlockEnd;
    const prevPose = prevEndPose;
    // **确定性修复先跑在"喂给几何闸门"之前**（用户 2026-11-29）：保持帧合并（A14）、换姿势时长（A11）、
    //   静止滑步（A8）、一前一后（A5）、原地走（A13）都是纯几何；不先修，模型会被同一处反复拒收。
    const prevEndForBlock = {};
    for (const [who, k] of Object.entries(prevPose || {})) {
      if (Array.isArray(k?.pos)) prevEndForBlock[who] = { pos: k.pos.map(Number), anchor: null };
    }
    const repairForCheck = (b) => {
      if (!b || !Array.isArray(b.actors) || !b.actors.length) return b;
      const rep = repairBlockingPositions(b.actors, { boxes, people: occupants }, {
        segment: Number(seg.index), prevEnd: prevEndForBlock,
      });
      if (!rep.repaired.length) return b;
      for (const r of rep.repaired) {
        void logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_BLOCKING_AGENT, scene, segment: seg.index,
          phase: "positions-repaired", actor: r.actor, t: r.t, from: r.from, to: r.to, rule: r.rule, note: r.note || "",
        });
      }
      return { ...b, actors: rep.block };
    };
    // 这一块在问题台账里踩过的**走位坑**（含复发次数）：直接给走位师，别让它再试一遍。
    const blockingKnown = pitfallsFact(knownForSeg(seg.index, BLOCK_REJECT_PHASES), { title: `第 ${seg.index} 段已知坑（走位）` });
    const prevPoseText = prevPose
      ? Object.entries(prevPose).map(([who, k]) => `- ${who} @ (${(k.pos || []).map((v) => Number(v).toFixed(2)).join(", ")}) heading=${k.heading} action=${k.action}`).join("\n")
      : "";
    const shotLines = Array.isArray(shots) && shots.length
      ? shots.map((s, idx) =>
        `第 ${idx + 1} 镜：机位 ${s.camera}｜${s.frames} 帧（${(s.frames / FPS).toFixed(2)} 秒）｜move=${s.move}${s.amount == null ? "" : ` amount=${s.amount}`}｜why: ${s.why}`).join("\n")
      : "";
    const carryInActive = Boolean(carryIn) && i === 0 && Number(seg.index) === Number(carryIn.toSegment);
    const carryInFact = carryInActive
      ? `【跨场连续（同一条白模时间轴，不是硬切重来）】上一段（第 ${carryIn.fromSegment} 段·场景「${carryIn.fromScene}」）→ 本场「${carryIn.toScene}」。`
        + `本场第一块第一帧必须从**本场的连通口**（${connectors.length ? connectors.map((c) => c.name).join("、") : "门/入口/通道"}）起步，`
        + `姿态/朝向接上一段末态，**不要回到【可用站位】的初始位置/朝向**。上一段末态：\n`
        + Object.entries(carryIn.end).map(([who, k]) => `- ${who} @ (${(k.pos || []).map((v) => Number(v).toFixed(2)).join(", ")}) heading=${k.heading} action=${k.action}`).join("\n")
      : "";
    const bFacts = [
      ...baseFacts,
      shotLines ? `【本块镜头表（已定稿，**不许改镜**；走位要配合它）】\n${shotLines}` : "",
      carryInFact,
      i > 0 && seg.runFirst
        ? "【本场中断后**重新进入**这个空间】走位按站位初始位置开始，不接上一块。"
        : `【上一块走位末状态】${prevBlockEndText || "（上一块没有走位：按【可用站位】的初始位置开始）"}`,
      "【本段是整场动作线的一个窗口（用户 2026-11-27 修正）】先把这一场戏从进入到离开的整条动作线想清楚，"
        + "本段只写这一段窗口内的动作；但它必须接上整条线——上一段的终点＝本段起点，本段终点＝下一段起点，"
        + "同一场里人物的主运动方向/站位/躲藏点连续，不许在段界回到起点或换个地方重来。"
        + "**不许在本段把整条路/整场戏跑完**（否则下一段只能倒回去重跑）。",
      i === 0
        ? "【本段第一块】本段开始时**不在场**的人，必须从本场的门/门洞/通道口起步"
          + "（逐字用体量名带「门 / 入口 / 通道」的那几件）；**不许拿【可用站位】当入场点、更不许凭空出现在房间中间**。"
        : "",
      i > 0 && !seg.runFirst && prevPoseText
        ? `【上一块走位末坐标（程序从上一块走位表取的结构事实；本块第一帧必须从这里接，除非原文明确写了移动）】\n${prevPoseText}`
        : "",
      blockAskBlocking(segs, i, slice, occupants),
      // 走位被挡回的原因只给走位师（镜头被挡回的原因只给分镜师）：两块注意力不互相挤占。
      blockFixNote && (!onlyIndexes || onlyIndexes.has(Number(seg.index))) ? blockFixNote : "",
      blockingKnown,
    ].filter((x) => String(x || "").trim());
    const bOut = await askAgent(ctx.jobId, blockingSessionId, {
      newFacts: bFacts, system: buildSystem(blockingPrompt, PREVIS_BLOCKING_AGENT),
      settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: refImages,
    });
    if (bOut.ok) {
      try {
        const bRaw = extractJson(bOut.data?.text);
        blk = normalizeBlocking(bRaw, { occupants, poses, durationSeconds: seg.estSeconds, grounds, postures, supportAreas });
        blockEnd = String(bRaw?.endState || "").trim();
      } catch (error) {
        blk = { actors: [], bad: [{ occupant: "(整块)", problems: [`走位输出不是合法 JSON：${error.message}`] }], fixed: [], missing: true };
      }
    } else {
      blk = { actors: [], bad: [{ occupant: "(整块)", problems: [`走位师调用失败：${bOut.error || "未知原因"}`] }], fixed: [], missing: true };
    }
    if (blk.missing && !blk.actors.length) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_BLOCKING_AGENT, scene, segment: seg.index, phase: "warn", note: "本块没有可用走位（镜头照常渲染）", bad: blk.bad });
    }
    blk = repairForCheck(blk);
    // 承载面几何吸附留痕（水平夹进台面 / z 贴到台面高度）：**不剔帧**，但必须能核对程序动过什么。
    if (Array.isArray(blk.fixed) && blk.fixed.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_BLOCKING_AGENT, scene, segment: seg.index,
        phase: "positions-snapped", count: blk.fixed.length, fixed: blk.fixed.slice(0, 8),
        note: "承载面吸附：躺着/坐着的人被夹进承载物台面（水平）并对齐台面高度；没有剔除关键帧",
      });
    }
    // 程序只做**几何检测**（穿模 / 路径穿体量 / 人物净距 / 跨块接续 / 瞬移）；检测到冲突就把事实退回模型改，
    // **程序不改坐标、不兜底**。按 StoryBlender 的做法给 3 轮，并且**保留错误最少的那一版**（越改越差就退回）。
    // **被形状校验剔掉的帧也要退回模型改**（2026-11-03 实障 job-c47d50）：走位师把"她躲在台子底下"写成
    //   pos.z=0.4（承载面只有地面 0 / 台面 0.755）→ 归一化把这几帧静默剔掉、再按站位补一条"躺在台上"
    //   → 14–17 段她的表演被悄悄换成"一直躺着"，预演和剧情对不上还不报错。剔掉的理由必须喂回去让模型改。
    const geoOpts = { prevPose: (i > 0 && !seg.runFirst) ? prevPose : null };
    const shapeIssuesOf = (b) => [
      ...(Array.isArray(b?.bad) ? b.bad.flatMap((x) => (x?.problems || []).map((p) => `${x?.occupant || "?"}：${p}`)) : []),
      ...(Array.isArray(b?.actors) ? b.actors.flatMap((a) => (Array.isArray(a?.bad) ? a.bad.map((p) => `${a.occupant}：${p}`) : [])) : []),
    ];
    const issuesOf = (b) => [
      ...shapeIssuesOf(b),
      ...validateBlockingGeometry(b?.actors || [], boxes, geoOpts),
      ...(carryInActive ? crossSceneIssues(b?.actors || [], carryIn, connectors) : []),
    ];
    let geoIssues = issuesOf(blk);
    let bestBlk = blk;
    let bestEnd = blockEnd;
    let bestIssues = geoIssues;
    let turns = 0;
    for (let turn = 1; turn <= 3 && bestIssues.length; turn += 1) {
      turns = turn;
      const bOutN = await askAgent(ctx.jobId, blockingSessionId, {
        newFacts: [...bFacts, `【程序几何/形状检测（事实；请按它改坐标，不要改语义）】\n${bestIssues.map((x) => `- ${x}`).join("\n")}`],
        system: buildSystem(blockingPrompt, PREVIS_BLOCKING_AGENT),
        settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: refImages,
      });
      if (!bOutN.ok) break;
      let cand = null;
      let candEnd = blockEnd;
      try {
        const rawN = extractJson(bOutN.data?.text);
        cand = normalizeBlocking(rawN, { occupants, poses, durationSeconds: seg.estSeconds, grounds, postures, supportAreas });
        candEnd = String(rawN?.endState || "").trim();
      } catch { break; }   // 解析失败 → 保留当前最好的一版
      if (!(cand.actors || []).length) continue;   // 没给走位不算改进
      cand = repairForCheck(cand);
      const candIssues = issuesOf(cand);
      if (candIssues.length < bestIssues.length) {
        bestBlk = cand; bestEnd = candEnd; bestIssues = candIssues;
      } else {
        break;   // 这一轮没变好：不烧更多轮次
      }
    }
    blk = bestBlk;
    blockEnd = bestEnd;
    geoIssues = bestIssues;
    if (turns) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_BLOCKING_AGENT, scene, segment: seg.index, phase: "blocking-geometry",
        turns, issues: geoIssues.length,
        note: geoIssues.length
          ? `几何冲突仍有 ${geoIssues.length} 条（退回模型改了 ${turns} 轮，保留错误最少的一版，未兜底）`
          : `几何冲突已由模型在 ${turns} 轮内修正`,
      }).catch(() => {});
    }
    if (geoIssues.length) {
      // 去重后被替换（而不是无限 push）：重排/重试会把同样的几何问题反复追加（实测堆到 531 条）。
      blk.bad = compactBad([...(Array.isArray(blk.bad) ? blk.bad : []), { occupant: "(几何)", problems: geoIssues }]);
    }
    // **不再给"走位表里没写的人"补 t=0 静止帧**（用户 2026-11-16）：
    //   以前这里按【可用站位】给本段出场、但走位师没写的人补一条静止帧 —— 那样后进场的人会被**提前**固定在 t=0，
    //   预演里就变成"一开始就站在那儿"。现在每镜该出现谁只由 `shot.cast`（见 previsClips.castForWindow）决定：
    //   走位里没有的人＝这一镜不在场（渲染时隐藏）；走位里有、只是首帧晚的人，保留他的原 keys（在首帧那一刻才进场）。
    return { blk, blockEnd };
  };
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i];
    // **增量补段**（用户 2026-10-26："速度接受不了"）：已经有块的旧段**不再重新生成**，原样搬过来；
    //   只对 onlyIndexes 里的新段问一次分镜/走位。省掉"每加一段就把整场重排一遍"的十几分钟。
    const reuse = reuseBlocks?.get(Number(seg.index));
    const mustBuild = !onlyIndexes || onlyIndexes.has(Number(seg.index));
    if (reuse && !mustBuild) {
      await settle();
      blocks.push(reuse);
      prevEnd = String(reuse.endState || "");
      prevBlockEnd = String(reuse.blockEnd || "");
      // **复用块也要把"上一块末坐标"接上**（用户 2026-11-06）：定点重排只重建一块时，
      //   前面的块是原样搬过来的；这里不补 prevEndPose，后面那块走位师就不知道从哪接，
      //   朝向/姿态又会跳——刚加的连续性闸门会一直拒收同一处。
      const endPose = {};
      for (const a of (Array.isArray(reuse.blocking) ? reuse.blocking : [])) {
        const k = (Array.isArray(a?.keys) ? a.keys : [])[(a.keys || []).length - 1];
        if (k) endPose[a.occupant] = { pos: k.pos, heading: k.heading, action: k.action };
      }
      prevEndPose = Object.keys(endPose).length ? endPose : null;
      continue;
    }
    const slice = String(anchors?.[seg.index]?.slicedText || "").trim();
    // **shotlist 模式：没定稿内容、又不是本次要重写的块 → 不替它编镜头**（用户 2026-11-18）。
    //   以前这里的兜底是"退回分镜师重新写"：分镜师会顺着原文往后写、越过本段句区间，
    //   被越段校验整场拒收（同一原因连续失败、段被封 30 分钟）。没有定稿内容就如实跳过，
    //   等它自己的准备链把 shotlist.json 补出来再排。
    if (fixedShotBlocks instanceof Map && !fixedShotBlocks.has(Number(seg.index)) && !mustBuild) {
      await settle();
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "block-skip-no-shotlist",
        note: `第 ${seg.index} 段还没有定稿镜头设计（shotlist.json）：本轮不替它编镜头内容（留给它自己的准备链）`,
      }).catch(() => {});
      continue;
    }
    const reopen = i > 0 && seg.runFirst;
    // **① 先排走位**（用户 2026-11-07 定：先走位、后镜头）。走位师只按原文+场景事实排，
    //   不依赖镜头表；排完它才把"人在这 10 秒里怎么动"交给分镜师取景。
    await settle();
    const blkEarly = await runBlocking({ seg, i, slice });
    // **本块走位的第一帧就是"人现在在哪"**（权威）：它比"上一块末帧"新、更比站位表新。
    //   以前只用上一块末帧/站位表 → 段5 两个拆件工明明在门口，镜头却还对着他们的开场站位（1.1,−3.5）。
    const blockStartPose = (() => {
      const out = {};
      for (const a of (Array.isArray(blkEarly?.blk?.actors) ? blkEarly.blk.actors : [])) {
        const ks = Array.isArray(a?.keys) ? a.keys.slice().sort((x, y) => Number(x.t) - Number(y.t)) : [];
        const k = ks[0];
        if (k) out[String(a.occupant || "").trim()] = { pos: k.pos, heading: k.heading, action: k.action };
      }
      return Object.keys(out).length ? out : null;
    })();
    const anchor = blockAnchorFact(seg, slots, heads, blockStartPose || prevEndPose);
    // **人物现在的绝对坐标**（用户 2026-11-07 实障 job-49e157 段5）：分镜师以前只拿得到【可用站位】——
    //   那是"这一场开场时人在哪"；女主已经从台上下来躲到别处，机位却还按站位表对着解剖台拍 →
    //   四镜"画面里没有任何角色"，被程序连续挡回 3 次。这里把上一块末帧的真实坐标摊给它，并说明以哪个为准。
    const prevPoseFacts = (i > 0 && !reopen && prevEndPose && !blockStartPose)
      ? "【本块人物起点坐标（程序从上一块走位表取的**绝对坐标**，与走位表同一套口径）】\n"
        + Object.entries(prevEndPose).map(([who, k]) => `- ${who} @ [${(Array.isArray(k.pos) ? k.pos : []).map((v) => Number(v).toFixed(2)).join(",")}]｜heading ${k.heading}｜${k.action}`).join("\n")
        + "\n**这些坐标只用来判断人现在在哪、朝哪一面**（取景要拍他/她，不要对着开场站位拍）；"
        + "**不要输出坐标**——机位由程序按你写的景别/主体/内容解。"
      : "";
    const intentFacts = await blockIntentFacts(ctx.jobId, seg);
    const pathFact = blockingPathFact(blkEarly.blk, seg.estSeconds);
    const facts = (i === 0
      ? [...baseFacts, `【你这一套的取向（第 ${k} 种）】${orientation}`, ...intentFacts, pathFact, blockAsk(segs, i, slice, anchor, occupants)]
      : [reopen
        ? "【本场中断后**重新进入**这个空间】不要接上一块的末镜；按剧情重新交代所在位置即可（可以给一个建立镜头）。"
        : `【上一块（第 ${segs[i - 1].index} 段）末镜】${prevEnd || "（上一块没写 endState：按它最后的镜头表自己接，别跳变）"}`,
        prevPoseFacts, ...intentFacts, pathFact, blockAsk(segs, i, slice, anchor, occupants)]).filter((x) => String(x || "").trim());
    // **定点重排**：只重写这一块时，把它上一次被程序挡回的原因直接摆在这一块的输入里。
    if (fixNote && (!onlyIndexes || onlyIndexes.has(Number(seg.index)))) facts.push(fixNote);
    // **本段已知坑（分镜）**：从问题台账累积的同类挡回原因（含复发次数），这次必须避开。
    const shotsKnown = pitfallsFact(knownForSeg(seg.index, SHOT_REJECT_PHASES), { title: `第 ${seg.index} 段已知坑（分镜）` });
    if (shotsKnown) facts.push(shotsKnown);
    // **镜头内容已由「镜头设计」定稿**（segments/<n>/shotlist.json）：这一块**不再问分镜师**，
    //   直接拿内容层镜头（用户 2026-11-16：先定镜头内容、再解机位；内容已经定了就不该再让模型重排）。
    //   走位仍由走位师排（机位求解与关键帧校验都要靠它）。
    const fixed = fixedShotBlocks instanceof Map ? fixedShotBlocks.get(Number(seg.index)) : null;
    let raw = null;
    if (fixed) {
      raw = { shots: Array.isArray(fixed.shots) ? fixed.shots : [], endState: String(fixed.endState || "") };
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "shotlist-block",
        shots: raw.shots.length,
        note: `第 ${seg.index} 段按已定稿的镜头设计（${raw.shots.length} 镜）走：不再生成镜头内容/机位`,
      }).catch(() => {});
    } else {
      const out = await askAgent(ctx.jobId, sessionId, {
        newFacts: facts, system: buildSystem(shotsPrompt, PREVIS_SHOTS_AGENT),
        settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: refImages,
      });
      if (!out.ok) {
        await settle();
        return { ok: false, index: k, error: `第 ${seg.index} 段块：${out.error || "分镜师调用失败"}` };
      }
      try {
        raw = extractJson(out.data?.text);
      } catch (error) {
        await settle();
        return { ok: false, index: k, error: `第 ${seg.index} 段块输出不是合法 JSON（${error.message}）` };
      }
    }
    const { shots, bad } = normalizeShots(raw, camIds, { occupants });
    // **越段镜头＝结构错误，先拒收**（2026-10-30 根因见 buildSceneMaterials）：
    //   `why` 里写了"第 N 句"，而 N **越过了本段句区间的末尾** → 这一块整块退回重排（消息里给允许区间与越界镜头号），
    //   而不是先截断再放过（截断只能掩盖"顺着往后排"的根因）。
    //   只判"往后越界"：往前提到上一段某句（承接/回指）是合法的，不判；没写句号的镜头也不判（无法据此定位，避免误伤）。
    {
      const outRange = [];
      // 定稿镜头设计（shotlist）时**不据此拒收**：内容是镜头设计师写的，程序只如实记一条，不改内容。
      if (!fixed) shots.forEach((s, i) => {
        const m = String(s?.why || "").match(/第\s*(\d+)(?:\s*[-–~]\s*(\d+))?\s*句/);
        if (!m) return;
        const a = Number(m[1]); const b = m[2] ? Number(m[2]) : a;
        if (b > Number(seg.endUnit)) outRange.push({ no: i + 1, unit: m[2] ? `${a}-${b}` : `${a}` });
      });
      if (outRange.length) {
        await settle();
        return {
          ok: false, index: k,
          error: `第 ${seg.index} 段只覆盖原文第 ${seg.startUnit}–${seg.endUnit} 句，`
            + `但第 ${outRange.slice(0, 8).map((x) => x.no).join("、")}${outRange.length > 8 ? "…" : ""} 镜写到了第 ${outRange[0].unit} 句`
            + `——这一块只排本段这几句；后面各段还没轮到，不许提前排`,
        };
      }
    }
    // **看图改机位**（用户 2026-11-07）：把这一块每镜**实际渲出来的关键帧**回给分镜师，让它自己调。
    //   只做一轮（它说"没问题"就一镜不动）；改完的机位只做结构校验（坐标 3 个数、lens 10–300），不判内容。
    // **看图改机位只在镜头自带坐标时才有意义**（2026-11-16：内容层 schema 不再由模型给坐标）：
    //   新 schema 的镜头没有 cameraDef，渲不出"这一镜的实际画面"，也**不许**让模型借这一步偷偷补坐标 →
    //   跳过并如实记一条；机位统一在拍板后由 lib/cameraSolve.js 求解。
    const allHaveDef = shots.length > 0 && shots.every((s) => s?.cameraDef);
    if (ctx.stillsReview !== false && allHaveDef) {
      const stillsKey = await resolveSceneKey(ctx.jobId, scene).catch(() => safeName(scene, "scene"));
      const rev = await reviewShotFraming({
        ctx, scene, key: stillsKey, seg, shots, blocking: blkEarly.blk, sessionId, shotsPrompt, refImages, occupants,
      });
      if (rev.changed) {
        shots.splice(0, shots.length, ...rev.shots);
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "framing-review",
          changed: rev.changed, stills: rev.stills.length,
          note: `看了这一块的 ${rev.stills.length} 张实际画面，分镜师改了 ${rev.changed} 个机位（其余不动）`,
        }).catch(() => {});
      } else if (rev.stills.length) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "framing-review",
          changed: 0, stills: rev.stills.length, note: `看了这一块的 ${rev.stills.length} 张实际画面，分镜师认为不用改`,
        }).catch(() => {});
      }
    } else if (ctx.stillsReview !== false && shots.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "framing-review-skip",
        note: "这一块是内容层镜头（没有 cameraDef）：跳过看图改机位；机位在拍板后由求解器按内容补",
      }).catch(() => {});
    }
    // **镜头结构统计**（用户 2026-11-04）：程序**只统计并如实记一条**，不改镜头、不替模型选。
    //   ① 特写过量：10 秒段里出现 2 个以上特写（≥85mm 或 相机到目标 <1.5m）→ 观众失去空间感。
    //   ② 反向视角：出片时只有**一张环境参考图**；机位绕到图的背面时，画面里的墙/门/货架都是图里没有的那一面，
    //      模型没有参考只能瞎猜。这里判"视线方向与 cam-ref 视线夹角 > 95°"。
    try {
      const camDir = (c) => {
        const p = Array.isArray(c?.pos) ? c.pos.map(Number) : null;
        const l = Array.isArray(c?.lookAt) ? c.lookAt.map(Number) : null;
        if (!p || !l || p.length !== 3 || l.length !== 3 || ![...p, ...l].every(Number.isFinite)) return null;
        const d = [l[0] - p[0], l[1] - p[1], l[2] - p[2]];
        const n = Math.hypot(d[0], d[1], d[2]) || 1;
        return { d: d.map((x) => x / n), dist: n };
      };
      const refDir = refCam ? camDir(refCam) : null;
      const reverse = [];
      let closeups = 0;
      shots.forEach((s, i) => {
        const dir = camDir(s?.cameraDef);
        if (!dir) return;
        const lens = Number(s?.cameraDef?.lens || 0) || 0;
        if (lens >= 85 || dir.dist < 1.5) closeups += 1;
        if (refDir) {
          const dot = dir.d[0] * refDir.d[0] + dir.d[1] * refDir.d[1] + dir.d[2] * refDir.d[2];
          const deg = (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
          if (deg > 95) reverse.push({ no: i + 1, deg: Math.round(deg) });
        }
      });
      if (closeups > 1 || reverse.length) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "shot-composition-warn",
          closeups, reverse,
          note: [
            closeups > 1 ? `本段 ${shots.length} 镜里有 ${closeups} 个特写（10 秒段最多 1 个）` : "",
            reverse.length ? `第 ${reverse.map((r) => r.no).join("、")} 镜与参考图视角反向（夹角 ${reverse.map((r) => `${r.deg}°`).join("/")}）——出片时没有对应环境参考` : "",
          ].filter(Boolean).join("；"),
        }).catch(() => {});
      }
    } catch { /* 纯统计，失败不影响出镜 */ }

    const maxShots = Math.max(2, Math.min(12, Math.ceil((Number(seg.estSeconds) || 8) / 1.5)));
    // 有定稿镜头设计（shotlist）时**不截断内容**（用户 2026-11-16：机位/程序不许反过来改内容）。
    if (!fixed && shots.length > maxShots) {
      const requested = shots.length;
      shots.splice(maxShots);
      await logEvent(ctx.jobId, {
        type: "previs", phase: "shots-over-cap", segment: seg.index,
        requested, kept: maxShots, dropped: requested - maxShots, estSeconds: seg.estSeconds,
        note: `第 ${seg.index} 段排了 ${requested} 个镜头（段时长 ${seg.estSeconds}s），超过结构上限 ${maxShots}（每镜≥1.5s）——已截断；分镜要按段时长收敛`,
      }).catch(() => {});
    }
    if (!shots.length) {
      await settle();
      return { ok: false, index: k, error: `第 ${seg.index} 段块没有任何合法镜头（机位对不上 / 帧数非法 / 缺 why）`, bad };
    }
    // 单镜最长 15 秒（H3 单条上限）；**短镜允许**——出片时会与相邻镜头合成一条 4–15 秒片段（保留各自机位）。
    const badDur = shots
      .map((s, i) => ({ no: i + 1, sec: (Number(s.frames) || 0) / FPS }))
      .filter((x) => !(x.sec > 0 && x.sec <= 15 + 1e-6));
    if (badDur.length) {
      await settle();
      return {
        ok: false, index: k,
        error: `第 ${seg.index} 段有 ${badDur.length} 个镜头超过 H3 单条上限 15 秒：`
          + badDur.map((x) => `第 ${x.no} 镜 ${x.sec.toFixed(2)} 秒`).join("、")
          + `——请拆成多个镜头后重排`,
      };
    }
    const endState = String(raw?.endState || "").trim();
    const block = {
      segId: seg.segId, index: seg.index, startUnit: seg.startUnit, endUnit: seg.endUnit,
      estSeconds: seg.estSeconds, targetFrames: frameGridTarget(seg.estSeconds),
      shots, bad, blocking: [], blockingBad: [], blockingFixed: [], endState,
      // 走位末状态：增量补下一段时要把它交给走位师（否则新段会从初始位置重排、接不上）。
      blockEnd: "",
      // 镜头设计的内容指纹（只有 shotlist 模式才有）：内容改了才需要重解机位/重派生（见 blockSignature）。
      ...(fixed?.signature ? { shotlistSig: String(fixed.signature) } : {}),
    };
    blocks.push(block);
    prevEnd = endState;
    // 走位已经在**排镜头之前**跑完了（先走位、后镜头）：这里只把它挂到块上（settle 里的记账逻辑不变）。
    pending = { block, promise: Promise.resolve(blkEarly) };
    await settle();
  }
  await settle();
  return { ok: true, index: k, orientation, blocks };
}

// **固定参考机位的全程监看**（用户 2026-11-07 定）：「增加一个固定机位，就是参考图的那个参考机位，全程全览的看一下到底是怎么回事」。
//   每段额外渲一条 `seg<N>-overview.mp4`：cam-ref 一动不动、覆盖整段时长、带完整走位。
//   它不是交付镜头（不进提示词、不参与拼片），只用来核对"人怎么走、躲到哪、有没有穿模"。
//   失败只记日志，不影响本段（监看是附加产物）。
async function renderOverviewClip(ctx, { scene, key, seg, block, cam, cast = [], hiddenActors = [] }) {
  if (!cam || !Array.isArray(cam.pos) || !Array.isArray(cam.lookAt)) return "";
  const shots = Array.isArray(block?.shots) ? block.shots : [];
  const total = shots.reduce((n, s) => n + (Number(s?.frames) || 0), 0);
  if (!total) return "";
  const name = `seg${seg.index}-overview`;
  const spec = {
    name, width: 608, height: 352, fps: FPS,
    shots: [{
      camera: String(cam.id || "cam-ref"), frames: total, move: "none",
      why: "固定参考机位全程监看（核对走位/躲避位置，不是交付镜头）",
      cameraDef: { pos: cam.pos.map(Number), lookAt: cam.lookAt.map(Number), lens: Number(cam.lens) || 35 },
    }],
    blocking: { fps: FPS, durationSeconds: Number(seg.estSeconds) || 0, actors: Array.isArray(block?.blocking) ? block.blocking : [] },
  };
  const specRel = `scene3d/${key}/video/_clips/_spec-overview-${seg.index}.json`;
  await writeState(ctx.jobId, specRel, spec);
  const args = [path.join(V2_ROOT, "tools", "previs-video.mjs"), ctx.jobId, scene, "--shots", stateFile(ctx.jobId, specRel), "--blocking", stateFile(ctx.jobId, specRel)];
  // 监看是"整段一次渲"：cast 取整段并集，段外登记的人藏掉（否则白模里没被本段排到的人会站在默认站位上）。
  if (hiddenActors.length) args.push("--hide-actors", hiddenActors.join(","));
  const out = await withBlenderSlot(() => runNode(ctx.jobId, args, 30 * 60 * 1000, castEnv(cast)), { jobId: ctx.jobId });
  const rel = `scene3d/${key}/video/${name}.mp4`;
  await fs.access(stateFile(ctx.jobId, rel)).catch(() => { throw new Error(`监看视频没生成：${rel}（${String(out?.stderr || "").slice(-200)}）`); });
  return rel;
}

// 一镜的**几何自检（aimFact）已随评审口径改成内容层而删除**（2026-11-16）：
//   坐标在拍板后才由 lib/cameraSolve.js 求解，评审不再拿到 pos/lookAt/lens，也就没有"指向点离头顶多远"这串数字可看。
//   镜头可读性仍由 shotLegibilityIssues / cameraOcclusionWarnings 在派生镜头表时按真实机位核。

// 给「评审」的材料：整场锚/分段/原文/参考方向 + 每套方案的**内容层**（景别 / 主体 / 画面内容 / 切点 / 帧数 / 运镜）。
//   **不再摆坐标**（用户 2026-11-16 定：先定镜头内容、再解机位）：机位由程序在拍板后按内容 + 空间 + 走位求解，
//   评审只在这**同一层**上比较（拍什么 / 景别 / 切点 / 信息密度），比坐标才是本末倒置。
function buildSceneReviewMaterials(scene, segs, anchors, cameras, proposals) {
  const facts = [];
  facts.push(`【本场锚】场景=${scene}；本场共 ${segs.length} 段。`);
  facts.push("【本场分段（核镜头有没有跨段、每段帧数对不对得上；标注＝这一次进入空间的第一块）】\n"
    + segs.map((s) => `- 第 ${s.index} 段｜segId=${s.segId}｜原文第 ${s.startUnit}–${s.endUnit} 句｜${s.estSeconds} 秒 ≈ ${frameGridTarget(s.estSeconds)} 帧｜${s.title}${s.runFirst ? `｜**第 ${s.run} 次进入本场的第一块**` : ""}`).join("\n"));
  facts.push("【本场剧本（按段）】\n"
    + segs.map((s) => `—— 第 ${s.index} 段 ——\n${String(anchors[s.index]?.slicedText || "")}`).join("\n"));
  // 只给"复刻参考图视点"的那一台，用来说明**参考图是从哪看过去的**（程序解机位时默认沿这个方向）。
  const refCamsReview = (() => {
    const refs = (cameras || []).filter((c) => /ref/i.test(String(c.id || "")));
    return refs.length ? refs : (cameras || []).slice(0, 1);
  })();
  facts.push("【参考方向（**只用来判断画面里能看到哪一面**；不是拍摄机位，机位坐标由程序求解）】\n"
    + refCamsReview.map((c) => `- ${c.id}｜${c.desc || ""}`).join("\n"));
  // 每镜的切点（累计秒数）：内容层的"切在哪"是评审要比的维度之一。
  const cutSpans = (shots) => {
    let acc = 0;
    return (Array.isArray(shots) ? shots : []).map((s) => {
      const f = Number(s?.frames) || 0;
      const a = acc / FPS;
      acc += f;
      return `${a.toFixed(1)}–${(acc / FPS).toFixed(1)}s`;
    });
  };
  facts.push("【被评审的方案（匿名并排；**只比内容层**：拍什么 / 景别 / 主体动作 / 切点 / 帧数 / 运镜）】\n"
    + proposals.map((p) => `—— 方案 ${p.index} ——\n`
      + (p.blocks || []).map((b) => `  ▸ 第 ${b.index} 段（原文第 ${b.startUnit}–${b.endUnit} 句，目标 ${b.targetFrames} 帧，实排 ${totalFrames(b.shots)} 帧，共 ${(b.shots || []).length} 镜）\n`
        + (() => {
          const spans = cutSpans(b.shots);
          return (b.shots || []).map((s, i) => `    第 ${i + 1} 镜｜${spans[i]}（${s.frames} 帧）`
            + `｜景别 ${s.shotSize || "未写"}｜主体 ${s.subject || "未写"}${s.subjectAction ? `（${s.subjectAction}）` : ""}`
            + `｜画面：${s.content || "未写"}｜move=${s.move}${s.amount == null ? "" : ` amount=${s.amount}`}`
            + `${s.pov ? `｜第一人称 POV=${s.pov}` : ""}｜why: ${s.why}`).join("\n");
        })()
        + (b.endState ? `\n    末镜状态：${b.endState}` : "")).join("\n")).join("\n\n"));
  facts.push("【评审口径（用户 2026-11-16 定）】\n"
    + "- 只评**内容层**：这一镜拍什么、景别对不对、主体动作说清没有、画面里该看到的东西写了没有、切点落在哪、信息密度够不够。\n"
    + "- **不要评机位坐标/焦段/朝向**——那些由程序按内容 + 空间几何 + 走位求解，会在拍板后补上；方案里也没有坐标。\n"
    + "- 信息密度：每 10 秒 3–5 镜；切点应落在「动作结果落地 / 信息交代完 / 情绪转过」的那一刻，不是按时间均匀切。\n"
    + "- 建立镜：`why` 说是交代空间/建立环境的那一镜，`content` 里必须写清「整排台子/货架、门在哪、通道纵深」；只写一个人一张台＝建立不了。\n"
    + "- 景别节奏：整段不能全是同一景别（尤其不能连续两镜同景别同主体同动作）；也不能整段只有特写、没有中景/全景交代空间。");
  return facts;
}

// 从「拍板那套」的某一块派生出该段的 `shots-<n>.json`（下游 previs-video.mjs / 提示词 / 出片读它）。
//   顺带把**这一镜几何上能看见哪些体量**算一次（用户 2026-10-25：只做一轮，存进镜头表，下游照抄）；
//   纯几何、不判内容，用来暴露"文字写着三排台子、这一镜其实只装得下地面和一张台"这种结构错。
// **第一人称 POV 的相机**（用户 2026-10-28）：分镜只写 `pov: "<角色>"` + `lookAt`（看哪儿），
//   眼睛的世界坐标由程序按「站位 + 姿态 + 身高」算（buildHeadFacts 已经算好头/眼位置）——
//   让模型自己猜三维眼位只会错。相机从头部移开一点（站着沿视线前移、躺着往上抬），避免落在头颅网格里。
// 老计划回填 POV（结构，2026-10-28）：旧镜头表没有 `pov` 字段，但 `why` 里可能已经写了
//   "第一人称 POV / 主观视角"。这一镜本来就该是第一人称，只是当时没有这个字段——
//   这里按"why 里写了 POV + 本段只有一个出场角色"把 `pov` 补上（多个角色时不猜，保持客观机位）。
function backfillPov(shot, seg, heads) {
  if (String(shot?.pov || "").trim()) return shot;
  if (!/(第一人称|主观视角|\bPOV\b)/i.test(String(shot?.why || ""))) return shot;
  const chars = Array.isArray(seg?.characters)
    ? seg.characters.map((x) => String(x || "").trim()).filter(Boolean) : [];
  const who = chars.length === 1
    ? chars[0]
    : (heads && typeof heads.size === "number" && heads.size === 1 ? [...heads.keys()][0] : "");
  return who ? { ...shot, pov: who } : shot;
}

export function applyPovCamera(shot, heads) {
  const who = String(shot?.pov || "").trim();
  if (!who) return shot;
  const h = heads && typeof heads.get === "function" ? heads.get(who) : null;
  const at = h && Array.isArray(h.at) ? h.at.map(Number) : null;
  if (!at || at.length !== 3 || !at.every(Number.isFinite)) return shot;
  const def = shot.cameraDef && typeof shot.cameraDef === "object" ? shot.cameraDef : {};
  const lookRaw = Array.isArray(def.lookAt) ? def.lookAt.map(Number) : null;
  const feet = h && Array.isArray(h.feet) && h.feet.length === 3 ? h.feet.map(Number) : null;
  // **POV 看向哪里必须由这一镜的内容决定**（用户 2026-11-27 实障：躺着看天花板，预演却看向自己的尸体台）：
  //   旧默认一律看"自己的身体/脚"，躺着的 POV 就永远看不到天花板。现在按 content 的语义取：
  //   天花板 → 正上方；看自己的手 → 朝身体前方一小段；看脚 → 脚；都没写时：躺着默认看天花板，站着才看脚。
  const text = [shot?.content, shot?.subjectAction, shot?.why].map((x) => String(x || "")).join(" ");
  const wantsCeiling = /天花板|顶棚|房顶|屋顶|正上方|头顶上方/.test(text);
  const wantsOwnHand = /自己的手|手背|手指|掌心|看着手|手上/.test(text);
  const wantsOwnFeet = /自己的脚|脚边|脚那头|脚尖/.test(text);
  const look = lookRaw && lookRaw.length === 3 && lookRaw.every(Number.isFinite)
    ? lookRaw
    : (wantsCeiling
      ? [at[0], at[1], at[2] + 2]
      : (wantsOwnHand
        ? (feet
          ? [at[0] + (feet[0] - at[0]) * 0.28, at[1] + (feet[1] - at[1]) * 0.28, at[2] - 0.05]
          : [at[0], at[1], at[2] - 0.2])
        : (wantsOwnFeet
          ? (feet || [at[0], at[1], Math.max(0, at[2] - 1.2)])
          : (h?.lying
            ? [at[0], at[1], at[2] + 2]
            : (feet || [at[0], at[1], Math.max(0, at[2] - 1.2)])))));
  const dx = look[0] - at[0], dy = look[1] - at[1], dz = look[2] - at[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  const r2 = (v) => Number(Number(v).toFixed(2));
  // 眼位偏移：
  //   · 站着：从头顶往下 0.08m＝眼高，再沿视线往前 0.12m（离开脸部网格）；
  //   · 躺着：头顶是头的那一端，往上抬 0.18m（离开头颅），再朝目标方向 0.05m——
  //     抬头看天花板时不会被自己的头/胸挡住。
  const pos = h?.lying
    ? [r2(at[0] + (dx / len) * 0.05), r2(at[1] + (dy / len) * 0.05), r2(at[2] + 0.18)]
    : [r2(at[0] + (dx / len) * 0.12), r2(at[1] + (dy / len) * 0.12), r2(at[2] - 0.08)];
  return {
    ...shot,
    cameraDef: {
      pos,
      lookAt: look.map(r2),
      lens: Number(def.lens) || 35,
    },
  };
}

// 走位表 → 机位遮挡预检的"要看见谁"清单（脚下坐标 + 高度按姿势估）。
//   躺着按 0.5m、坐/跪按 1.05m、站着按 1.7m——不按姿势估的话，躺姿会把采样点打到床面上方的空气里，
//   明明是"被床栏挡住"也会算成可见。
function actorSubjects(blocking) {
  const out = [];
  for (const a of Array.isArray(blocking) ? blocking : []) {
    const k = (Array.isArray(a?.keys) ? a.keys : []).find((x) => Array.isArray(x?.pos) && x.pos.length === 3);
    if (!k) continue;
    const act = String(k.action || "");
    const height = isLyingAction(act) ? 0.5 : (/sit|crouch|kneel|跪|坐/i.test(act) ? 1.05 : 1.7);
    out.push({ name: a.occupant, pos: k.pos, height });
  }
  return out;
}

// 问题清单的去重 + 封顶（唯一实现）：同一句话反复出现只留一条，最多留 max 条。
//   为什么需要：重试会把同样的报错反复追加（实测同一段堆到 531 条），既撑大文件，也让"到底几镜坏了"看不出来。
function compactBad(list, max = 30) {
  const seen = new Set();
  const out = [];
  for (const item of Array.isArray(list) ? list : []) {
    if (!item || typeof item !== "object") continue;
    const problems = [...new Set((Array.isArray(item.problems) ? item.problems : [item.problems])
      .map((p) => String(p ?? "").trim()).filter(Boolean))];
    const entry = { ...item, problems };
    const key = JSON.stringify(entry);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(entry);
    if (out.length >= max) break;
  }
  return out;
}

function deriveSegmentManifest({ scene, seg, block, camIds, picked, review, planAt, spaceBoxes = [], heads = null, subjects = [] }) {
  const estSeconds = Number(seg.estSeconds) || 0;
  // **机位求解失败的镜头不进镜头表，但如实记进 `bad`**（用户 2026-11-16：不静默丢镜头）。
  //   这些镜没有 cameraDef（程序解不出），留着会让下游渲染直接炸；剔除 + 原因可见才是"如实"。
  const solveBad = (Array.isArray(block.shots) ? block.shots : [])
    .filter((s) => s?.solveError)
    .map((s) => ({ camera: s.camera, subject: s.subject || "", problems: [`机位求解失败：${s.solveError}`] }));
  // **每镜 cast 在这里写进镜头表**（唯一事实源，规则见 previsClips.castForWindow）：
  //   本镜时间窗 [t0,t1) 内有走位/动作的人算在场；这一镜之后才第一次出现的人不在场；
  //   渲染（逐镜片段/整段兜底/位置关系图/监看）都以它为准，不再各自按站位猜全员。
  //   注意：cast 要在**全部镜头**上按时间算完再剔除求解失败的（否则后面的镜时间窗会前移，与走位对不上）。
  const shotsWithCast = withShotCast(Array.isArray(block.shots) ? block.shots : [], block)
    .filter((s) => !s?.solveError);
  const shots = shotsWithCast.map((raw) => {
    // 老计划先回填 POV（why 里写了第一人称但没有 pov 字段），再算眼睛位置，再按最终相机做视锥盘点。
    //   2026-11-16：机位求解器已经按**走位里这一刻的眼位**解好 POV 的，就不要再按站位表重算（人可能早就走开了）。
    const s = raw?.cameraSolve?.pov ? raw : applyPovCamera(backfillPov(raw, seg, heads), heads);
    if (!s?.cameraDef || !spaceBoxes.length) return s;
    // **总是写这两个字段**（哪怕是空数组）：空数组＝"算过了、这一镜确实没有体量进画面 / 没人被挡"，
    //   字段缺失＝"还没算"——两者不能混（否则确认包会把"没算"说成"看不见"）。
    return {
      ...s,
      visible: shotVisibility(s.cameraDef, spaceBoxes, { width: 608, height: 352 }),
      // 机位遮挡预检（渲染前，纯盒子射线）：这一镜机位里谁被谁挡住。Blender 渲完还会实测一次，这里只为提前暴露。
      occluded: cameraOcclusionWarnings(s.cameraDef, spaceBoxes, subjects),
    };
  });
  // 归一阶段剔掉的坏镜 + 机位求解失败的镜头：都如实落在 `bad`（确认包/人能看到哪一镜为什么没了）。
  // **去重并封顶**（用户 2026-11-17 实障）：每次重试都会往 block.bad 里追加同样的几何问题，
  //   一个段能堆到 531 条一样的错（文件几百 KB），还把"解不出几镜"的真实数目埋掉了。
  const bad = compactBad([...(Array.isArray(block.bad) ? block.bad : []), ...solveBad]);
  return {
    name: safeName(`seg${seg.index}-${estSeconds}s`, `seg${seg.index}`),
    width: 608, height: 352, fps: FPS,
    scene, segment: seg.index, at: nowIso(),
    estSeconds, targetFrames: Number(block.targetFrames) || frameGridTarget(estSeconds), cameras: camIds,
    source: "shotplan", planAt,
    picked,
    review: review ? { recommended: review.recommended ?? null, reason: String(review.reason || ""), mergeable: String(review.mergeable || "") } : null,
    ...(bad.length ? { bad } : {}),
    shots,
    blocking: { fps: FPS, durationSeconds: estSeconds, actors: Array.isArray(block.blocking) ? block.blocking : [] },
  };
}

// 拍板那套 → 交给**现有** tools/previs-video.mjs 渲视频（**不复制它的逻辑**，直接子进程调它）。
//   为什么用子进程而不是 import：previs-video.mjs 是纯脚本（没有导出可调函数），按最小改动就直接调它。
//   取消任务要**立刻停**（用户 2026-10-26）：走 runChild，取消时杀进程树（Blender 是孙进程）。
const RENDER_TIMEOUT_MS = 60 * 60 * 1000;
// env：把"这一镜/这一段该出现谁（cast）"传给下游 Blender（previs-video.mjs 只转发固定参数，不认自定义字段；
//   它起的 whitemodel.py / previsvideo.py 都继承这条进程的环境变量）。按每次调用单独传，并发各镜互不影响。
function runNode(jobId, args, timeoutMs, env = null) {
  return runChild(jobId, process.execPath, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, cwd: V2_ROOT, ...(env ? { env } : {}) });
}

// 把 cast 拼成子进程环境（空 cast 不传，让下游保持"没有 cast＝旧行为"）。
function castEnv(cast) {
  const list = Array.isArray(cast) ? cast.map((n) => String(n || "").trim()).filter(Boolean) : [];
  return list.length ? { ...process.env, PREVIS_CAST: list.join(",") } : null;
}

// hasBlocking=true 时把**同一份** manifest 也当走位表交给 previs-video.mjs（--blocking）：
//   那份文件里既有 `shots`（镜头表）、也有 `blocking`（走位表，落盘时写进去的），previs-video 会读它的 `blocking` 字段。
//   为什么用同一个文件：少一处路径、少一份可能对不上的副本；不给走位表（hasBlocking=false）时**命令行与现在完全一致**。
async function renderShots(jobId, scene, manifestAbs, hasBlocking, hiddenActors = [], cast = []) {
  const script = path.join(V2_ROOT, "tools", "previs-video.mjs");
  const args = [script, jobId, scene, "--shots", manifestAbs];
  if (hasBlocking) args.push("--blocking", manifestAbs);
  // **兜底路径也必须交代"谁不该出现"**（用户 2026-11-16）：以前这里不带 --hide-actors，
  //   按镜渲失败回退整段时全员出现（后进场的人一开始就在画面里）。
  //   整段一条 mp4 没法按镜切，只能按"整段 cast 之外的场景登记角色"整段隐藏；真有前段缺席的人仍靠 per-shot 逐镜渲。
  if (hiddenActors.length) args.push("--hide-actors", hiddenActors.join(","));
  const res = await withBlenderSlot(() => runNode(jobId, args, RENDER_TIMEOUT_MS, castEnv(cast)), { jobId });
  return { ok: true, stdout: String(res.out || ""), stderr: String(res.err || "") };
}

// 跑一次：并行方案 → 互评 → 拍板（人给）→（可选）渲视频。返回 { ok, ... } 或如实失败。
// 镜头表 / 走位表**结构校验**（2026-10-20，P6）：只判形状与引用，不判内容好坏。
// 为什么要有：这份 manifest 直接喂给 Blender（tools/previs-video.mjs）——机位名打错、frames 写成 0、
//   走位关键帧缺 pos，都会在渲染阶段才炸；这里在**落盘前**如实拒绝，让 agent 重出。
export function validateShotsManifest(data, { cameraIds = [], requireShots = false } = {}) {
  const errors = [];
  const num3 = (v) => Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));
  if (!data || typeof data !== "object" || Array.isArray(data)) return { ok: false, errors: ["必须是一个 JSON 对象"] };
  if (!String(data.name || "").trim()) errors.push("name 不能为空（产物文件名靠它）");
  for (const key of ["width", "height", "fps"]) {
    const n = Number(data[key]);
    if (!Number.isFinite(n) || n <= 0) errors.push(`${key} 必须是正数（实际 ${JSON.stringify(data[key])}）`);
  }
  const cameras = Array.isArray(cameraIds) ? cameraIds.filter(Boolean) : [];
  const shots = Array.isArray(data.shots) ? data.shots : null;
  if (!shots) errors.push("shots 必须是数组");
  else if (!shots.length && requireShots) errors.push("shots 是空的（已拍板要渲染，至少要有一镜）");
  else shots.forEach((s, i) => {
    const camera = String(s?.camera || "").trim();
    // **每镜自带机位是主路径**（用户 2026-10-25）：`camera` 只是稳定标识，**不要求**它来自本场景机位表。
    //   实测事故（job-071402 14:03）：生成/渲染端都认 `cameraDef`，只有这里（拍板时的整表校验）还按
    //   "机位名必须在表里"拒收 → 三套方案全被拦，总控只能停下请人改代码。口径统一成：有 cameraDef 就放行。
    const hasDef = num3(s?.cameraDef?.pos) && num3(s?.cameraDef?.lookAt) && Number.isFinite(Number(s?.cameraDef?.lens));
    if (!camera) errors.push(`shots[${i}] 缺 camera（机位 id，稳定标识）`);
    else if (cameras.length && !cameras.includes(camera) && !hasDef) errors.push(`shots[${i}] 没给 cameraDef，机位「${camera}」也不在本场景机位表里（可用：${cameras.join("、")}）`);
    const frames = Number(s?.frames);
    if (!Number.isInteger(frames) || frames <= 0) errors.push(`shots[${i}] 的 frames 必须是正整数（实际 ${JSON.stringify(s?.frames)}）`);
    if (s?.move != null && typeof s.move !== "string") errors.push(`shots[${i}] 的 move 必须是字符串（如 none / push / pan）`);
    if (s?.pov != null && typeof s.pov !== "string") errors.push(`shots[${i}] 的 pov 必须是字符串（角色名；不是第一人称就别写）`);
  });
  const blocking = data.blocking;
  if (blocking != null) {
    if (typeof blocking !== "object" || Array.isArray(blocking)) errors.push("blocking 必须是对象（{fps,durationSeconds,actors}）");
    else {
      if (!Array.isArray(blocking.actors)) errors.push("blocking.actors 必须是数组");
      else blocking.actors.forEach((a, i) => {
        if (!String(a?.occupant || "").trim()) errors.push(`blocking.actors[${i}] 缺 occupant（角色名）`);
        if (!Array.isArray(a?.keys)) { errors.push(`blocking.actors[${i}] 的 keys 必须是数组`); return; }
        a.keys.forEach((k, j) => {
          const t = Number(k?.t);
          if (!Number.isFinite(t) || t < 0) errors.push(`blocking.actors[${i}].keys[${j}] 的 t 必须是非负数字`);
          if (!num3(k?.pos)) errors.push(`blocking.actors[${i}].keys[${j}] 的 pos 必须是 3 个数字 [x,y,z]`);
        });
      });
    }
  }
  if (data.picked != null && !Number.isInteger(Number(data.picked))) errors.push("picked 必须是整数序号或 null");
  return { ok: errors.length === 0, errors };
}

// **镜头重复自检**（用户 2026-11-05；2026-11-16 改成内容层口径）：
//   分成两档（用户定：连续才算硬伤）：
//     · **连续两镜**拍法一样（景别 + 主体 + 动作）→ 硬伤（中间没有切镜变化＝原地重复），自动拍板拒收、要求 replan；
//     · **非连续重复**（中间隔了别的镜头）→ 只记警告交评审/人看，不拦。
//   为什么不再比坐标：坐标由 lib/cameraSolve.js 按内容确定性求解，同样的内容必然解出同一台——
//   那正是"内容层原地重复"的证据；判据放在内容层，才不会把"同一个内容"误报成"模型偷懒换坐标"。
//   旧数据没有内容层字段时，退回坐标 + 焦段（≤0.4m 且焦距相同）。
const sameCamera = (a, b) => {
  const pa = Array.isArray(a?.cameraDef?.pos) ? a.cameraDef.pos.map(Number) : null;
  const pb = Array.isArray(b?.cameraDef?.pos) ? b.cameraDef.pos.map(Number) : null;
  if (!pa || !pb || pa.length !== 3 || pb.length !== 3) return false;
  if (pa.some((v) => !Number.isFinite(v)) || pb.some((v) => !Number.isFinite(v))) return false;
  if (String(a?.cameraDef?.lens ?? "") !== String(b?.cameraDef?.lens ?? "")) return false;
  return Math.abs(pa[0] - pb[0]) <= 0.4 && Math.abs(pa[1] - pb[1]) <= 0.4 && Math.abs(pa[2] - pb[2]) <= 0.4;
};

// 一镜的"拍法指纹"：内容层优先（景别/主体/动作），没有内容层才退回机位坐标。
function shotFingerprint(s) {
  const size = String(s?.shotSize || "").trim();
  const subject = String(s?.subject || "").trim();
  const act = String(s?.subjectAction || "").trim();
  if (size || subject || act) return `content|${size}|${subject}|${act}`;
  const p = Array.isArray(s?.cameraDef?.pos) ? s.cameraDef.pos.map(Number) : null;
  if (!p || p.length !== 3 || p.some((v) => !Number.isFinite(v))) return "";
  return `camera|${p.join(",")}|${String(s?.cameraDef?.lens ?? "")}`;
}

export function cameraVarietyIssues(proposal) {
  const blocking = [];
  const repeated = [];
  for (const b of (Array.isArray(proposal?.blocks) ? proposal.blocks : [])) {
    const shots = Array.isArray(b?.shots) ? b.shots : [];
    const keys = shots.map(shotFingerprint);
    for (let i = 1; i < shots.length; i += 1) {
      const same = keys[i] && keys[i - 1]
        ? keys[i] === keys[i - 1]
        : sameCamera(shots[i - 1], shots[i]);
      if (!same) continue;
      const label = [shots[i]?.shotSize, shots[i]?.subject, shots[i]?.subjectAction].filter(Boolean).join("｜");
      blocking.push(`第 ${b.index} 段第 ${i} 镜与第 ${i + 1} 镜连续是同一拍法${label ? `（${label}）` : ""}——等于原地重复，中间没有切镜变化`);
    }
    const first = new Map();
    for (let i = 0; i < shots.length; i += 1) {
      const key = keys[i];
      if (!key) continue;
      const prev = first.get(key);
      if (prev == null) { first.set(key, i + 1); continue; }
      // 连续重复已在上面记成硬伤，这里只记"隔了别的镜头又回来"的重复。
      if (i - prev > 1) repeated.push(`第 ${b.index} 段第 ${prev} 镜与第 ${i + 1} 镜又用回同一拍法（${[shots[i]?.shotSize, shots[i]?.subject, shots[i]?.subjectAction].filter(Boolean).join("｜") || "同机位"}）`);
    }
  }
  return { blocking, repeated };
}

// 「视线上最近的一面墙/天花/地面」：slab 法逐盒求交，只认"平的、整面的"东西。
//   为什么不用 `shotVisibility` 的 pct：它算的是**投影矩形的占比**，地面/墙这种整间大小的盒子
//   在任何机位下都覆盖满画面（永远是 100%）——用它判白屏，每一镜都会误报。
function nearestFlatSurface(pos, fwd, boxes) {
  let best = null;
  for (const b of (Array.isArray(boxes) ? boxes : [])) {
    if (!/(墙|天花|吊顶|顶棚|屋顶|地面|地板|地坪)/.test(String(b?.name || ""))) continue;
    const c = (Array.isArray(b?.center) ? b.center : []).map(Number);
    const s = (Array.isArray(b?.size) ? b.size : []).map(Number);
    if (c.length !== 3 || s.length !== 3 || ![...c, ...s].every(Number.isFinite)) continue;
    // **rotZ 90/270 要交换横纵半长**（用户 2026-11-19 实障第 21 段「机位贴着左侧墙 0.01m」）：
    //   space.json 的墙是按"长边沿 x"写的，转了 90° 才立在两侧；以前直接拿 size 当世界尺寸，
    //   左墙（长 9.9m）被当成"横贯整个房间的一层薄板"——机位只要 y≈0 就判成贴着它（其实中间隔着一整个房间）。
    //   与 previsFrustum.worldExtent 同一口径。
    let hx = Math.abs(s[0]) / 2;
    let hy = Math.abs(s[1]) / 2;
    const rz = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
    if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
    const h = [hx, hy, Math.abs(s[2]) / 2];
    let t0 = 0.01;
    let t1 = Infinity;
    let hit = true;
    for (let i = 0; i < 3; i += 1) {
      const lo = c[i] - h[i];
      const hi = c[i] + h[i];
      if (Math.abs(fwd[i]) < 1e-9) {
        if (pos[i] < lo || pos[i] > hi) { hit = false; break; }
        continue;
      }
      let a = (lo - pos[i]) / fwd[i];
      let z = (hi - pos[i]) / fwd[i];
      if (a > z) { const t = a; a = z; z = t; }
      t0 = Math.max(t0, a);
      t1 = Math.min(t1, z);
      if (t0 > t1) { hit = false; break; }
    }
    if (hit && (!best || t0 < best.dist)) best = { name: String(b.name || "平面"), dist: t0 };
  }
  return best;
}

// **房间可放机的范围**已挪到 previsFrustum.roomLimitsOf（与机位求解共用同一份几何口径，不另写一套）。

// **镜头可读性自检**（用户 2026-11-06：「3D 预演大部分我不知道在拍什么」）：
//   实测 job-679c76 第 1 段 4 镜全是 1–1.5m 的俯拍/贴脸（一帧是身体局部、一帧是墙角+桶，画面里根本没人）。
//   评审规则只管"帧数/机位重复/建立镜"，**没有"画面里有没有人、有没有中景"这一条**，所以四镜都能过。
//   这里只做结构判据（不判内容）：
//     ① 机位落在体量内部 → 贴脸白块；
//     ② 画面里没有任何角色（按视线/焦段估算）→ 不知道在拍什么；
//     ③ 整段所有镜离角色都 < 2.2m → 全是特写，没有交代空间。
export function shotLegibilityIssues(block, spaceBoxes, refCam = null) {
  const issues = [];
  const shots = Array.isArray(block?.shots) ? block.shots : [];
  const actors = Array.isArray(block?.blocking) ? block.blocking : [];
  // **角色采样点按"这一镜的那个时刻"取**（用户 2026-11-07 实障 job-49e157 段7/8）：
  //   以前一律取走位表的**第一帧**——人在这段里走开/躲下去之后，后面的镜头就按"他还在原地"判，
  //   于是正常镜头被判成"画面里没有任何角色"，连续挡回。
  const FPS = 24;
  const windows = [];
  {
    let acc = 0;
    for (const s of shots) {
      const f = Number(s?.frames) || 0;
      windows.push({ start: acc / FPS, end: (acc + f) / FPS });
      acc += f;
    }
  }
  const poseAt = (a, t) => {
    const ks = (Array.isArray(a?.keys) ? a.keys : []).filter((k) => Array.isArray(k?.pos) && k.pos.length === 3);
    if (!ks.length) return null;
    if (t <= Number(ks[0].t)) return ks[0];
    for (let i = 1; i < ks.length; i += 1) {
      if (t <= Number(ks[i].t)) {
        const p0 = ks[i - 1];
        const p1 = ks[i];
        const span = Math.max(1e-6, Number(p1.t) - Number(p0.t));
        const r = Math.max(0, Math.min(1, (t - Number(p0.t)) / span));
        return {
          pos: [0, 1, 2].map((j) => Number(p0.pos[j]) + (Number(p1.pos[j]) - Number(p0.pos[j])) * r),
          heading: Number(p1.heading),
          action: String(p1.action || ""),
        };
      }
    }
    return ks[ks.length - 1];
  };
  // **站着的采样点必须覆盖"从脚到头"**（用户 2026-11-07 实障 job-49e157 段6）：
  //   以前三个点全在 `pos.z + 0.12`（脚踝高度），而 `lookAt` 指的是头顶 1.7m ——
  //   几何上"视线 0.59,−0.80,0.11 却没有角色"，5 个镜头全被判空镜、连续挡回 3 次。
  //   站着的人：脚 / 胸 / 头 三个高度；躺/坐/蹲：身体中心 + 沿朝向的头脚两端。
  const subjectPointsAt = (t) => {
    const pts = [];
    const centers = [];
    for (const a of actors) {
      const k = poseAt(a, t);
      if (!k) continue;
      const p = k.pos.map(Number);
      const act = String(k.action || "");
      const lying = isLyingAction(act);
      centers.push(lying ? p : [p[0], p[1], p[2] + 0.95]);
      if (lying) {
        const h = (Number(k.heading) || 0) * Math.PI / 180;
        const dx = Math.sin(h) * 0.85;
        const dy = Math.cos(h) * 0.85;
        pts.push(p, [p[0] + dx, p[1] + dy, p[2] + 0.12], [p[0] - dx, p[1] - dy, p[2] + 0.12]);
      } else {
        const hh = /sit|crouch|kneel/i.test(act) ? 0.9 : 1.65;
        pts.push([p[0], p[1], p[2] + 0.08], [p[0], p[1], p[2] + hh * 0.5], [p[0], p[1], p[2] + hh]);
      }
    }
    return { pts, centers };
  };
  const insideBox = (p) => (Array.isArray(spaceBoxes) ? spaceBoxes : []).find((b) => {
    const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!c || !s) return false;
    // **rotZ 90/270 要交换横纵半长**（用户 2026-11-19 实障：第 20 段机位被判"在左墙内部"）：
    //   左墙是 9.4m 长、转 90° 立在侧面的；按未旋转的 size 判，它就成了横贯整间屋子的薄板，
    //   机位站在房间中间也会被判"在墙里"。
    let hx = s[0] / 2;
    let hy = s[1] / 2;
    const rz = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
    if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
    return Math.abs(p[0] - c[0]) < hx - 0.05
      && Math.abs(p[1] - c[1]) < hy - 0.05
      && Math.abs(p[2] - c[2]) < s[2] / 2 - 0.05;
  });
  // **房间边界**（用户 2026-11-06 挖到的根因）：`离人 ≥2.5m` 只看三维直线距离，
  //   而白模的天花板是**一块薄板**、机位站在它上面不算"在体量内部"——
  //   于是模型为了凑够 2.5m，直接把机位抬到天花板以上（实测 job-c4dd80 第 1 段 s1-cam1 的 z=4.6，
  //   房间净高只有 2.5m）。渲出来就是一块白板/天花板，正是"不知道在拍什么"。
  //   这里按地面与吊顶算出房间范围，机位必须落在里面；"够不够远"也只算**房间内**的机位。
  const roomLimits = roomLimitsOf(spaceBoxes);
  const dists = [];
  const emptyShots = [];
  // 这一段的镜头**声明**了哪些景别（只有中景/全景/远景算"交代了空间"）。
  //   用户 2026-11-19 实障第 17 段：4 镜离角色确实都不到 2m（她在死胡同尽头，机位退不出去），
  //   但镜头设计写的是「中景/近景/中景/近景」，其中中景那一镜用 11mm 短焦在 0.8m 处取景、
  //   画面装下 2.6m，空间交代得很清楚——旧判据只看"距离 <2m"就判"整段全是特写"，连挡 3 次。
  //   现在：**只有所有镜头都声明成近景/特写**，才认为这一段没交代空间。
  const declaredSizes = [];
  const SPACE_SIZES = new Set(["中景", "全景", "远景"]);
  for (let i = 0; i < shots.length; i += 1) {
    // 第一人称 POV：`pos` 是占位 [0,0,0]，眼睛位置由程序按站位算（applyPovCamera）——
    //   这里拿占位坐标判"画面里没人"只会误报，跳过（POV 本来就是刻意不出现自己的脸）。
    if (String(shots[i]?.pov || "").trim()) continue;
    const d = shots[i]?.cameraDef;
    if (!d || !Array.isArray(d.pos) || !Array.isArray(d.lookAt)) continue;
    const pos = d.pos.map(Number);
    const look = d.lookAt.map(Number);
    if (pos.some((v) => !Number.isFinite(v)) || look.some((v) => !Number.isFinite(v))) continue;
    const box = insideBox(pos);
    if (box) issues.push(`第 ${block.index} 段第 ${i + 1} 镜机位在「${box.name || "体量"}」内部（画面是一块白）`);
    {
      const sz = normalizeShotSize(shots[i]?.shotSize);
      if (sz) declaredSizes.push(sz);
    }
    const outOfRoom = roomLimits && (
      pos[2] > roomLimits.zMax - 0.15 || pos[2] < roomLimits.zMin + 0.05
      || pos[0] < roomLimits.xMin - 0.2 || pos[0] > roomLimits.xMax + 0.2
      || pos[1] < roomLimits.yMin - 0.2 || pos[1] > roomLimits.yMax + 0.2
    );
    if (outOfRoom) {
      issues.push(`第 ${block.index} 段第 ${i + 1} 镜机位在房间外（pos [${pos.map((v) => v.toFixed(2)).join(",")}]；`
        + `房间 x ${roomLimits.xMin.toFixed(1)}~${roomLimits.xMax.toFixed(1)}、y ${roomLimits.yMin.toFixed(1)}~${roomLimits.yMax.toFixed(1)}、`
        + `高 ${roomLimits.zMin.toFixed(1)}~${roomLimits.zMax.toFixed(1)}m）——多半是抬到天花板上面凑距离了，渲出来是一块白板`);
    }
    const f = [look[0] - pos[0], look[1] - pos[1], look[2] - pos[2]];
    const fl = Math.hypot(f[0], f[1], f[2]) || 1;
    const fwd = f.map((v) => v / fl);
    const lens = Number(d.lens) || 35;
    // 这一镜的时间窗（角色在这段时间里在哪）：**起止两端都算**——人在跑的时候，镜头只要在窗内
    //   拍到了她经过的一段就算拍到了（只取中点会把"她跑出画面"的正常跟随镜判成空镜）。
    const win = windows[i] || { start: 0, end: 0 };
    const atStart = subjectPointsAt(win.start);
    const atEnd = subjectPointsAt((win.start + win.end) / 2);
    const pts = [...atStart.pts, ...atEnd.pts];
    const centers = [...atStart.centers, ...atEnd.centers];
    // 35mm 画幅近似：水平半角 atan(18/lens)、垂直半角 atan(10/lens)，取较小的 0.85 当"在框内"。
    const halfMin = Math.min(Math.atan(18 / lens), Math.atan(10 / lens)) * 0.85;
    let any = false;
    let nearest = Infinity;
    for (const p of pts) {
      const v = [p[0] - pos[0], p[1] - pos[1], p[2] - pos[2]];
      const len = Math.hypot(v[0], v[1], v[2]) || 1;
      nearest = Math.min(nearest, len);
      const cos = (v[0] * fwd[0] + v[1] * fwd[1] + v[2] * fwd[2]) / len;
      if (Math.acos(Math.max(-1, Math.min(1, cos))) <= halfMin) any = true;
    }
    // 画面里没有人：**允许 1 个**（插入镜/空床/门的特写是正常镜头语言——「少一具」就得拍空床），
    //   但整段 2 个以上"没人"的镜头就是"不知道在拍什么"，退回重排。2026-11-07 段7 实测被这条卡死 3 次。
    if (pts.length && !any && !outOfRoom) {
      emptyShots.push({ no: i + 1, lens, fwd });
    }
    // **白屏判据**（用户 2026-11-06：「预演视频一大半都是白屏」）：
    //   ① POV 机位离要看的东西太近（实测第 1 段 POV 离头只有 0.18m，画面整块白）；
    //   ② 机位贴着墙/天花/地面拍（<0.8m）——那种画面就是一块白，看不到人和陈设。
    if (String(shots[i]?.pov || "").trim()) {
      const dPov = Math.hypot(look[0] - pos[0], look[1] - pos[1], look[2] - pos[2]);
      if (dPov < 0.35) issues.push(`第 ${block.index} 段第 ${i + 1} 镜是第一人称，但相机离要看的东西只有 ${dPov.toFixed(2)}m（画面会糊成一块白）`);
    } else if (!outOfRoom) {
      // 视线上最近的一面"平的东西"（墙/天花/地面）离机位多近：<0.8m 就是贴着它拍，画面一整块白。
      //   注意**不能**用"投影占比"判——地面/墙是整间大小，投影矩形的占比永远是 100%（第一版这么判，每一镜都误报）。
      const flatHit = nearestFlatSurface(pos, fwd, Array.isArray(spaceBoxes) ? spaceBoxes : []);
      if (flatHit && flatHit.dist < 0.8) {
        issues.push(`第 ${block.index} 段第 ${i + 1} 镜机位贴着「${flatHit.name}」只有 ${flatHit.dist.toFixed(2)}m——画面会是这一块白`);
      }
    }
    // 房间外的机位不算"拉开距离"（那正是把距离凑到天花板上去的错法）；景别按**到身体中心**的距离算。
    if (!outOfRoom && centers.length) {
      const cd = Math.min(...centers.map((c) => Math.hypot(c[0] - pos[0], c[1] - pos[1], c[2] - pos[2])));
      if (Number.isFinite(cd)) dists.push(cd);
    }
  }
  // **反向机位**（用户 2026-11-07：「前面大部分都是往回看的…既没有参考图也没有尾帧，只会增加不确定性」）：
  //   出片时只有**一张**环境参考图；机位绕到它的背面，画面里的墙/门/货架都是图里没有的那一面，视频模型只能瞎猜。
  //   最多允许 **1 镜**反向（交代反向的人物关系用），2 镜以上直接退回重排。
  if (refCam && Array.isArray(refCam.pos) && Array.isArray(refCam.lookAt)) {
    // **本段顺向到底有没有机位**（用户 2026-11-10 根因）：角色贴着参考侧墙（离墙 <0.65m 净空）时，
    //   所有机位都只能反向，"反向最多 1 镜"物理上不可能满足 → 这一段不适用该限制（材料里已说明）。
    const room = roomLimitsOf(spaceBoxes);
    const maxForwardSpace = room && actors.length
      ? Math.max(...actors.map((a) => {
        const ks = (Array.isArray(a?.keys) ? a.keys : []).filter((k) => Array.isArray(k?.pos) && k.pos.length === 3);
        const p = ks[0]?.pos?.map(Number) || [];
        return p.length === 3 && p.every(Number.isFinite) ? p[1] - (room.yMin + 0.65) : -Infinity;
      }))
      : null;
    const noForward = Number.isFinite(maxForwardSpace) && maxForwardSpace <= 0.2;
    const dirOf = (c) => {
      const p = Array.isArray(c?.pos) ? c.pos.map(Number) : null;
      const l = Array.isArray(c?.lookAt) ? c.lookAt.map(Number) : null;
      if (!p || !l || p.some((v) => !Number.isFinite(v)) || l.some((v) => !Number.isFinite(v))) return null;
      const d = [l[0] - p[0], l[1] - p[1], l[2] - p[2]];
      const n = Math.hypot(d[0], d[1], d[2]) || 1;
      return d.map((v) => v / n);
    };
    const rd = dirOf(refCam);
    if (rd) {
      const reverse = [];
      shots.forEach((s, i) => {
        const d = dirOf(s?.cameraDef);
        if (!d) return;
        const dot = d[0] * rd[0] + d[1] * rd[1] + d[2] * rd[2];
        const deg = (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
        if (deg > 95) reverse.push({ no: i + 1, deg: Math.round(deg) });
      });
      if (reverse.length >= 2 && !noForward) {
        issues.push(`第 ${block.index} 段有 ${reverse.length} 镜机位方向与参考图相反（第 ${reverse.map((r) => r.no).join("/")} 镜，夹角 ${reverse.map((r) => `${r.deg}°`).join("/")}）`
          + "——出片只有一张环境参考图，反向机位拍到的是图里没有的那一面，视频模型只能猜；**最多允许 1 镜反向**，其余要顺着参考图的方向拍");
      }
    }
  }
  // 一个"没人"的镜头可以是插入镜；两个以上就说明这一段没在拍人。
  if (emptyShots.length >= 2) {
    issues.push(`第 ${block.index} 段有 ${emptyShots.length} 镜画面里没有任何角色（第 ${emptyShots.map((x) => x.no).join("/")} 镜）——除了最多一个插入镜，其余镜头都要拍到人`);
  }
  // 阈值 2.0m（到身体中心）：这是"中景"的下限；提示词里要的是 ≥2.5m，这里留出余量，
  //   免得 2.17m 这种合格的中景因为差 3cm 被判成"全是特写"（实测连续挡回 4 次）。
  //   **只在整段没有一镜声明中景/全景/远景时才判**（短焦近距同样能交代空间，见上面的说明）。
  const allTight = declaredSizes.length > 0 && declaredSizes.every((s) => !SPACE_SIZES.has(s));
  if (allTight && dists.length >= 2 && dists.every((d) => d < 2.0)) {
    issues.push(`第 ${block.index} 段 ${dists.length} 镜离角色都不到 2.0m（${dists.map((d) => d.toFixed(1)).join("/")}m）——整段全是特写，没有中景/全景交代空间`);
  }
  return issues;
}

// **下一轮"还能不能用这份计划"的判定**（纯函数，把所有条件收在一处，便于单测）：
//   planFresh＝整场计划直接复用；canScopedFix＝只复查/重写本段这一块；
//   forceRebuild＝被挡回的原因复查看不出来（白屏/机位解不出/走位几何/超时长），必须重写这一块。
export function planReuseState({
  planDoc, segment, segs = [], rejectInfo = null,
  sigStale = false, gateStale = false, locksStale = false, forceScoped = false,
  invalidBlocks = [], newSegs = [],
} = {}) {
  const blocksOfProposal = (p) => (Array.isArray(p?.blocks) ? p.blocks : []);
  const coversAll = (p) => (Array.isArray(segs) ? segs : []).every((s) => blocksOfProposal(p)
    .some((b) => (String(b?.segId || "") && String(b.segId) === String(s.segId || "")) || Number(b?.index) === Number(s.index)));
  const coversEveryBlock = (p) => blocksOfProposal(p).length > 0 && coversAll(p);
  const proposals = Array.isArray(planDoc?.proposals) ? planDoc.proposals : [];
  const planFresh = Boolean(planDoc
    && !sigStale
    && !rejectInfo
    && !gateStale
    && !locksStale
    && !forceScoped
    && invalidBlocks.length === 0
    && newSegs.length === 0
    && proposals.length
    && proposals.every(coversEveryBlock));
  const canScopedFix = Boolean(planDoc
    && !sigStale
    && (gateStale || locksStale || forceScoped || rejectInfo
      || invalidBlocks.some((b) => Number(b.index) === Number(segment)))
    && proposals.length);
  const forceRebuild = Boolean(locksStale || forceScoped || mustForceRebuild(rejectInfo?.phase));
  return { planFresh, canScopedFix, forceRebuild };
}

// 被挡回记录的**唯一写入口径**：按段合并（只挡这一段），issues 只留前 8 条。
export function nextRejected(rejectedMap, segment, phase, issues, at = nowIso()) {
  return {
    ...(rejectedMap && typeof rejectedMap === "object" && !Array.isArray(rejectedMap) ? rejectedMap : {}),
    [Number(segment)]: {
      phase: String(phase || ""),
      issues: (Array.isArray(issues) ? issues : []).slice(0, 8),
      at,
    },
  };
}

// 同一场景的分镜/走位**单飞（single-flight）**（用户 2026-11-10 实障）：
//   准备队列 3 路并发时，同一场景的 3 段会同时进来；它们都看到"旧计划不可用" → 各排一遍整场，
//   实测同一秒 3 个 full replan、还互相覆盖 shotplan.json。现在同场景串行：后来的等前一个写完，
//   再按刚写好的计划走"复用"，只补自己那一段该补的。
const SCENE_LOCKS = new Map();
async function withSceneLock(key, fn) {
  const prev = SCENE_LOCKS.get(key) || Promise.resolve();
  let release = () => {};
  const gate = new Promise((r) => { release = r; });
  // **等这条场景锁时不占 LLM 槽位**（用户 2026-11-20 资源分层）：同一场景的段串行，
  //   后面排队的段只是"在等"，它不该把推理端的并发槽位吃满。
  markResourceWait("scene-lock");
  const run = prev.catch(() => {}).then(() => { clearResourceWait(); return fn(); });
  SCENE_LOCKS.set(key, gate);
  try {
    return await run;
  } finally {
    clearResourceWait();
    release();
    if (SCENE_LOCKS.get(key) === gate) SCENE_LOCKS.delete(key);
  }
}

export async function runPrevisShots(args = {}, ctx = {}) {
  const key = `${String(ctx.jobId || "")}:${String(args.scene || "").trim()}`;
  return withSceneLock(key, () => runPrevisShotsInner(args, ctx));
}

async function runPrevisShotsInner(args = {}, ctx = {}) {
  const startedAt = Date.now();
  const scene = String(args.scene || "").trim();
  const segment = parseSegIndex(args.segment);
  if (!scene) return { ok: false, error: "缺 scene（要给哪个场景的哪一段排镜头）" };
  if (!isSegIndex(segment)) return { ok: false, error: `段号必须存在（如 12 或 12-1；实际 ${args.segment}）` };
  // **看图改机位**（用户 2026-11-07）：每块排完镜头，把实际渲出来的关键帧回给分镜师让它自己调。
  //   默认开；`stillsReview:false`（CLI `--no-stills-review`）可关掉——关掉后行为与以前完全一致。
  ctx.stillsReview = args.stillsReview !== false;
  const count = clamp(Number(args.proposals) || 3, 2, 5);

  // 本次取向（**可选、一次性输入**）：`--style "<一句话取向>"` 只**替换第 1 套**方案的取向，用来做一次性的
  // 「换一种取向」试验（例：本次"多给特写"）。**不给 --style 时逐字等于现状**（仍用 ORIENTATIONS 那三套默认取向）。
  //   这是「能力/入口」，不写死任何取向；**不改** prompts/agents/previs.shots.txt（分镜师）与
  //   previs.shots.review.txt（评审）的任何默认口径——那两份提示词文件本轮一字未动。
  const style = String(args.style || "").trim();
  const orientations = ORIENTATIONS.slice();
  if (style) orientations[0] = style;   // 有 --style 时只替换第 1 套；其余套照旧

  // ① 机位表（该场景）——没有带坐标的机位就没法排镜头（白模里没有相机可引用）。
  const reg = await getSceneRegistry(ctx.jobId, scene);
  const cameras = (reg?.cameras || []).filter((c) => Array.isArray(c.pos) && c.pos.length === 3);
  if (!cameras.length) {
    return { ok: false, scene, segment, error: `位置注册表里「${scene}」没有带坐标的机位（cameras）——先跑 tools/previs-run.mjs 定机位` };
  }
  const camIds = cameras.map((c) => String(c.id));
  // 固定监看机位＝复刻参考图视点的那一台（用户 2026-11-07：全程全览看一遍到底怎么回事）。
  // **朝向自检**（用户 2026-11-29）：cam-ref 若与场景清单里的"画面正后方/尽头"语义相反（机位反了），
  //   这里拿到的是镜像纠正后的参考机位——否则整段预演都会拍成"参考图的反面"。
  const overviewCam = (await referenceCameraOf(ctx.jobId, scene).catch(() => null))
    || cameras.find((c) => /ref/i.test(String(c.id || ""))) || cameras[0] || null;
  // **站位的承载面按 `on` 那件体量的顶面解析**（用户 2026-11-06 实障）：`positions.json` 里
  //   「宗馨薇｜躺在不锈钢解剖台上」写的是 pos [0,-5,0]（z=0＝地面），程序照它把人放进台子内部 →
  //   俯拍台面的 3 个镜头整帧纯色（八段预演里一半"白屏"）。这里把承载面吸到顶面（台面 0.85m），
  //   头/身体坐标、走位承载面、镜头模板才会一起对上。原始 z 记进 `posZRaw` 供日志核对。
  const key = await resolveSceneKey(ctx.jobId, scene);
  // 反向机位只在"该场景有校验过的反向参考图"时才允许（见 hasVerifiedReverseRef）。
  const allowReverse = await hasVerifiedReverseRef(ctx.jobId, key).catch(() => false);
  const spaceDoc = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  // **人物不是场景体量**（用户 2026-11-19 实障）：space.json 把「宗馨薇/壮硕男人/高个子女人」也写成了盒子，
  //   被当成家具后 → 机位射线"被主体自己挡住（可见 0%）"、机位"落进人物内部"，整段机位全解不出。
  //   这里按站位表的人名把人物盒剔掉（空间体量只留墙/家具/门/地面）。
  const personNames = new Set((reg?.slots || []).map((s) => String(s?.occupant || s?.name || "").trim()).filter(Boolean));
  const boxesForBlocking = solidSpaceBoxes(spaceDoc.ok && Array.isArray(spaceDoc.data?.boxes) ? spaceDoc.data.boxes : [])
    .filter((b) => !personNames.has(String(b?.name || "").trim()));
  const slots = (reg?.slots || []).map((s) => {
    if (!Array.isArray(s.pos)) return s;
    const z = slotSupportZ(s, boxesForBlocking);
    const z0 = Number(s.pos[2]);
    if (!Number.isFinite(z) || (Number.isFinite(z0) && Math.abs(z - z0) < 1e-6)) return s;
    return { ...s, pos: [Number(s.pos[0]), Number(s.pos[1]), z], posZRaw: Number.isFinite(z0) ? z0 : null };
  });

  // ② 本场所有段（**场景级**：一场戏一次排完、按段分块）+ 每段锚/原文切片（唯一口径）。
  const segs = await readSceneSegments(ctx.jobId, scene);
  const thisSeg = segs.find((s) => s.index === segment);
  if (!thisSeg) {
    return { ok: false, scene, segment, error: `segments.json 里「${scene}」没有第 ${segment} 段（本场现有：${segs.map((s) => s.index).join("、") || "无"}）——先确认段表的场景名` };
  }
  // **跨场连续交接**（用户 2026-11-27）：本场第一段若与上一段是 continuous，第一块从本场连通口接手。
  const carryIn = await loadContinuityCarryIn(ctx.jobId, segs).catch(() => null);
  const connectors = sceneConnectors(spaceDoc.ok && Array.isArray(spaceDoc.data?.boxes) ? spaceDoc.data.boxes : []);
  if (carryIn) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_BLOCKING_AGENT, scene, segment: carryIn.toSegment, phase: "continuity-carry-in",
      fromSegment: carryIn.fromSegment, fromScene: carryIn.fromScene, toScene: carryIn.toScene,
      connectors: connectors.map((c) => c.name), actors: Object.keys(carryIn.end),
      note: `连续空间：第 ${carryIn.fromSegment} 段（${carryIn.fromScene}）→ 第 ${carryIn.toSegment} 段（${carryIn.toScene}）；本场第一块从连通口接手（不重置站位/朝向）`,
    }).catch(() => {});
  }
  const anchor = await segmentAnchorFacts(ctx.jobId, segment);
  if (!anchor.ok) return { ok: false, scene, segment, error: anchor.error };
  const segScene = String(anchor.seg?.scene || "").trim();
  if (segScene && segScene !== scene) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "scene-mismatch", ok: false, warning: `第 ${segment} 段标的是场景「${segScene}」，与所选场景「${scene}」不一致（机位用的是「${scene}」的）` });
  }
  const estSeconds = Number(thisSeg.estSeconds) || 0;
  const targetFrames = frameGridTarget(estSeconds);
  // 整场材料/评审都要每段的锚（句区间 + 原文切片）。
  const anchors = {};
  for (const s of segs) {
    const a = await segmentAnchorFacts(ctx.jobId, s.index);
    if (!a.ok) return { ok: false, scene, segment, error: `第 ${s.index} 段锚读取失败：${a.error}` };
    anchors[s.index] = a;
  }

  // ③ 三份提示词（读不到＝结构依赖缺失，如实报错、不静默当空）。
  let shotsPrompt;
  let blockingPrompt;
  let reviewPrompt;
  try {
    shotsPrompt = await fs.readFile(SHOTS_PROMPT, "utf8");
    blockingPrompt = await fs.readFile(BLOCKING_PROMPT, "utf8");
    reviewPrompt = await fs.readFile(REVIEW_PROMPT, "utf8");
  } catch (error) {
    return { ok: false, scene, segment, error: `镜头/走位/评审提示词读取失败：${String(error?.message || error)}` };
  }

  const poses = await listAllPoses();     // 姿势清单（结构事实）：动作库 + 程序自带躺姿；走位表的 action 只能逐字取这里面的名字
  const occupants = slots.map((s) => String(s.occupant || "").trim()).filter(Boolean);
  // **承载面给一组面**（用户 2026-11-01）：地面永远可以站/躺；站位在台面/床面上时，台面高度也算合法。
  //   以前只给"站位那一层"（0.8），女主下台后所有帧都判非法 → 走位永远是躺着的（实障见 normalizeBlocking 头注）。
  //   姿势不再由程序强制（postures 只作为材料事实给出，不再改写动作）。
  const grounds = {};
  const postures = {};
  // **承载面水平范围**（用户 2026-11-24 实障）：躺/坐/跪的人必须落在承载物（台/床/椅）的台面范围内。
  //   承载物＝slot.on 指向的家具；名字对不上时取"顶面高度与 slot 相同、面积最小"的盒子。
  //   以前只有 z 高度一组承载面，所以 x/y 飞出家具也照样通过（第 1 段人悬在过道上）。
  const supportBoxes = solidBoxes(spaceDoc.ok ? spaceDoc.data.boxes : [])
    .filter((b) => !personNames.has(String(b?.name || "").trim()));
  const supportAreas = {};
  for (const s of slots) {
    const who = String(s.occupant || "").trim();
    const z = Number(s.pos?.[2]);
    if (!who || !(Number.isFinite(z) && z > 0.05)) continue;   // 站在地面的人不限水平位置
    const onName = String(s.on || "").trim();
    let box = onName ? supportBoxes.find((b) => b.name === onName) : null;
    if (!box) {
      const near = supportBoxes
        .filter((b) => Math.abs((b.c[2] + b.hz) - z) <= 0.15)
        .sort((a, b) => (a.hx * a.hy) - (b.hx * b.hy));
      box = near[0] || null;
    }
    if (!box) continue;
    (supportAreas[who] ||= []).push({
      name: box.name, z: Number((box.c[2] + box.hz).toFixed(3)),
      cx: box.c[0], cy: box.c[1], hx: box.hx, hy: box.hy,
    });
  }
  for (const s of slots) {
    const who = String(s.occupant || "").trim();
    if (!who) continue;
    const z = Number(s.pos?.[2]);
    grounds[who] = Number.isFinite(z) && z > 0.05 ? [0, Number(z.toFixed(2))] : [0];
    if (String(s.pose || "").trim()) postures[who] = String(s.pose).trim();
  }
  const heads = await buildHeadFacts(ctx.jobId, scene, slots).catch(() => null);
  const baseFacts = buildSceneMaterials(scene, segs, anchors, cameras, slots, poses, heads, boxesForBlocking);
  // 导演锁定：本场涉及的各段锁定都给出（分镜师按段落 why/endState 时不许写回旧写法、必须保持用户要的写法）。
  const locks = await listLocks(ctx.jobId).catch(() => []);
  const lockFact = locksFactText(locks);
  // **导演改口了 → 只重排他点到的那几段**（用户 2026-11-06：拆件工不该走到女主床边）：
  //   锁定的文字会进材料，但旧计划是按旧材料排的，签名里又没有锁定 → 不加这一条，改完锁定程序会照旧复用。
  //   这里把锁定算进"计划签名"：锁定一变，覆盖到的那几段就当作过期，走定点重排（只重写那一段，不整场重来）。
  // 材料版本：**给 agent 的结构事实改了就要 +1**（这次：承载面解析 / 机位可放范围 / 家具坐标 / 门的朝向口径 /
  //   站姿与承载面的硬约束）。版本一变，旧块就是"按旧材料排的"，要被当成过期重排。
  const MATERIAL_FACTS_VERSION = 15;   // v15：给"顺向机位模板"（与参考图同向、可直接抄的数字）
  // 计划指纹口径版本（改了 planSignature 的算法就 +1：旧计划自动失效一次，不会拿旧口径的指纹误判"新鲜"）。
  // v3（2026-11-11）：计划校验改成**按块**（blockSigs）；v2 及更早的计划没有 blockSigs，升级后整场重排一次。
  // v4（2026-11-27）：走位口径改成"整场动作线窗口 + 连续空间交接 + 躲藏点/下台必须演"——
  //   旧计划是按旧口径排的（每段各自重置、jump 可跳过下台），升级后整场重排一次，别拿旧计划绕过新闸门。
  // v5（2026-11-28）：承载面吸附改成"夹整副身体"、埋在顶面上的不再被横推（旧计划里躺位被推到台外 0.46m，
  //   预演里人悬在台子边上）——旧计划一律重排一次。
  const SHOT_PLAN_SIG_VERSION = 5;
  // 导演锁定按**段**算（用户 2026-11-11）：旧口径用一张全局 locksSig，新段新增一条锁定就会把整场旧块
  //   全判成"锁定变了"→ 整场重排。现在每条锁定只影响它覆盖的段（segments 为空＝全片）。
  const locksForSegment = (n) => locks.filter((l) => {
    const scope = Array.isArray(l?.segments) ? l.segments : [];
    return !scope.length || scope.includes(Number(n));
  });
  const locksSigFor = (n) => crypto.createHash("sha1")
    .update(JSON.stringify([MATERIAL_FACTS_VERSION, locksForSegment(n).map((l) => [l.id, l.text, l.segments])]))
    .digest("hex").slice(0, 12);
  const locksSigGlobal = crypto.createHash("sha1")
    .update(JSON.stringify([MATERIAL_FACTS_VERSION, locks.map((l) => [l.id, l.text, l.segments])]))
    .digest("hex").slice(0, 12);
  const locksSig = locksSigFor(Number(segment));
  if (lockFact) baseFacts.push(lockFact);

  // 本次运行的随机尾串：**让每次调用都是全新的独立会话**（不然第二次跑会在上文看到自己上一轮的答案、照抄一遍）。
  const runTag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;

  // 计划复用：指纹（段身份/句区间/时长 + 机位 id 集合 + 站位角色集合 + 白模空间哈希）没变 → 直接复用已排好的整场计划，不再重排。
  const planRel = `scene3d/${key}/shotplan.json`;
  // 白模空间**内容**哈希（不是 mtime）：space.json 被重写但内容没变时不该让计划失效；
  //   真改了体量/布局才失效。这就是"场景模型变了才重排"的结构判据。
  const spaceRaw = await fs.readFile(stateFile(ctx.jobId, `scene3d/${key}/space.json`), "utf8").catch(() => "");
  const modelSig = spaceRaw ? crypto.createHash("sha1").update(spaceRaw).digest("hex").slice(0, 12) : "";
  const signature = planSignature(segs, cameras, slots, modelSig);
  const existingPlan = await readState(ctx.jobId, planRel).catch(() => ({ ok: false }));
  const planDoc = existingPlan.ok ? existingPlan.data : null;
  // 计划可用＝指纹一致 + 每套方案都覆盖了本场**每一段**（缺块的计划当作不可用，下次调用会自动重排）。
  // **源头改剧本也算失效**（用户 2026-10-25）：`why`/`endState` 是从原文抄的，原文改了就不能再拿旧计划派生镜头表
  //   （否则旧描写会顺着 shots 表流进提示词 → 执行端又写回去）。
  // 计划的两个上游（都是"结构事实"）：① 剧本源头改过（source-stale）；② 段落边界变过（_bounds，重切/改区间）。
  //   **只算计划里已有的段**（用户 2026-10-27 报障「每出一段就跑一次分镜/走位/评审」）：
  //   懒分段每切出新段都会写 `segments/<n>/_bounds.json`，旧口径把它当"上游变过" → 增量补段被禁掉、
  //   退回整场重排（3 套方案 × 每块镜头+走位 + 评审）。新增段本来就该走"增量补段"，不该触发整场重排。
  const plannedIdx = new Set((Array.isArray(planDoc?.segments) ? planDoc.segments : []).map((s) => Number(s.index)));
  let upstreamAtMs = 0;
  const staleSegs = new Set();
  const staleAt = new Map();
  const newSegsForIncremental = [];
  for (const s of segs) {
    const n = Number(s.index);
    const isNew = plannedIdx.size > 0 && !plannedIdx.has(n);
    if (isNew) { newSegsForIncremental.push(n); continue; }
    const src = await fs.stat(stateFile(ctx.jobId, `segments/${n}/source-stale.json`)).catch(() => null);
    const bnd = await fs.stat(stateFile(ctx.jobId, `segments/${n}/_bounds.json`)).catch(() => null);
    const at = Math.max(src ? src.mtimeMs : 0, bnd ? bnd.mtimeMs : 0);
    if (!at) continue;
    upstreamAtMs = Math.max(upstreamAtMs, at);
    staleSegs.add(n);
    staleAt.set(n, at);
  }
  const planAtMs = planDoc ? Date.parse(String(planDoc.at || "")) : NaN;
  const upstreamNewer = Boolean(upstreamAtMs && !(Number.isFinite(planAtMs) && planAtMs >= upstreamAtMs + 1000));
  // 被闸门挡回过的段：**按段记**（用户 2026-11-10 实障：只要计划里有 rejectedSegment=6，其它段 prepare
  //   都会以为"整场计划不可用" → 整场重排 20 分钟。实测 8.5 小时里每场重排 25 次、planReused 0 次）。
  //   现在只影响"被挡的那一段"：其它段照常复用；被挡段自己走定点重排/复查。
  const rejectedMap = planDoc?.rejected && typeof planDoc.rejected === "object" && !Array.isArray(planDoc.rejected)
    ? { ...planDoc.rejected } : {};
  if (planDoc && Number.isInteger(Number(planDoc.rejectedSegment)) && Number(planDoc.rejectedSegment) > 0) {
    const legacy = Number(planDoc.rejectedSegment);
    if (!rejectedMap[legacy]) rejectedMap[legacy] = { phase: planDoc.rejectedPhase, issues: planDoc.rejectedIssues, at: planDoc.rejectedAt };
  }
  const rejectInfo = rejectedMap[Number(segment)] || null;
  // 指纹口径升级过 → 旧计划按新口径不可信，重排一次（之后就能复用）。
  const sigStale = Boolean(planDoc && Number(planDoc.sigVersion) !== SHOT_PLAN_SIG_VERSION);
  // 规则版本变过（判据升级）→ 旧计划要按新规则复查一遍，不能当"可用计划"直接往下流。
  const gateStale = Boolean(planDoc && Number(planDoc.gateVersion) !== SHOT_GATE_VERSION);
  // 导演锁定变过、且覆盖这一段 → 这一段的走位要按新说法重排（只这一段）。
  //   **按块记**：一次只重写一段，如果只写一个全局 locksSig，重写完第一段后其余段就会被当成"已是最新"而永不重排。
  const blockLocksSig = planDoc?.blockLocksSig && typeof planDoc.blockLocksSig === "object" ? planDoc.blockLocksSig : {};
  const locksStale = Boolean(planDoc && String(blockLocksSig[Number(segment)] || "") !== locksSig);
  // **人工/验证时"只重排这一段"**（args.scoped=true）：不需要先被闸门挡回，也不整场重排。
  const forceScoped = args.scoped === true;
  // —— 按块校验（v3，用户 2026-11-11）——
  //   旧计划里每一块只对照它自己的 blockSig；新增的段/机位/站位/锁定不再让整场失效。
  //   only：段边界、该块自己的镜头/走位、它引用到的机位/站位定义、白模内容、覆盖该段的锁定。
  const blockSigsDoc = planDoc?.blockSigs && typeof planDoc.blockSigs === "object" && !Array.isArray(planDoc.blockSigs)
    ? planDoc.blockSigs : {};
  const baseProposal = planDoc && Array.isArray(planDoc.proposals) && planDoc.proposals.length
    ? (planDoc.proposals.find((p) => Number(p.index) === Number(planDoc.picked)) || planDoc.proposals[0])
    : null;
  const blockAt = (seg) => (Array.isArray(baseProposal?.blocks) ? baseProposal.blocks : [])
    .find((b) => (String(b?.segId || "") && String(b.segId) === String(seg.segId || "")) || Number(b?.index) === Number(seg.index)) || null;
  // **镜头设计（segments/<n>/shotlist.json）**（用户 2026-11-16 定）：
  //   有 → 它是这一段**唯一的内容来源**（不生成内容/机位，只解机位 → 校验 → 关键帧复核）；
  //   没有/形状不合法 → 走旧口径（兼容旧任务），并如实记一条"本段没有 shotlist"。
  const shotlistRes = await readShotlist(ctx.jobId, segment);
  // 分支判定收在纯函数里（shotlistRunPlan）：有合法 shotlist → 只解机位；否则旧口径（兼容）。
  const shotlistBranch = shotlistRunPlan(shotlistRes);
  const shotlist = shotlistRes.ok ? shotlistRes.shotlist : null;
  const shotlistMode = shotlistBranch.mode === "shotlist";
  const shotlistSig = shotlistMode ? shotlistSignature(shotlist) : "";
  if (shotlistRes.exists && !shotlistRes.ok) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shotlist-invalid", ok: false,
      problems: (shotlistRes.problems || []).slice(0, 8),
      note: `本段的 shotlist.json 形状不合法：${String(shotlistRes.error || "").slice(0, 200)}；按旧口径（分镜师）跑这一段`,
    }).catch(() => {});
  } else if (!shotlistMode) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shotlist-absent",
      note: "本段没有 shotlist（段前镜头设计未跑）：按旧口径由分镜师整场排，机位同样由程序解",
    }).catch(() => {});
  }
  const newSegs = segs.filter((s) => !plannedIdx.has(Number(s.index)));
  const invalidBlocks = [];
  for (const s of segs) {
    const n = Number(s.index);
    if (!plannedIdx.has(n)) continue;
    const block = blockAt(s);
    if (!block) { invalidBlocks.push({ index: n, why: "旧计划缺这一块" }); continue; }
    const sigOld = String(blockSigsDoc[n] || "");
    if (!sigOld) { invalidBlocks.push({ index: n, why: "没有块签名（口径升级）" }); continue; }
    if (blockSignature({ seg: s, block, cameras, slots, modelSig }) !== sigOld) {
      invalidBlocks.push({ index: n, why: "段边界/本块镜头走位/引用机位站位/白模变了" });
      continue;
    }
    // 镜头设计变了（或这一段第一次有 shotlist）→ 这一块要重解机位/重派生；别的块不受影响。
    if (shotlistMode && n === Number(segment) && String(block.shotlistSig || "") !== shotlistSig) {
      invalidBlocks.push({ index: n, why: "镜头设计（shotlist）新增/改动" });
      continue;
    }
    if (String(blockLocksSig[n] || "") !== locksSigFor(n)) {
      invalidBlocks.push({ index: n, why: "导演锁定变了" });
      continue;
    }
    // **只有比计划更新的失效标记才算失效**（否则 `_bounds.json` 会永久留着，每次都把旧块判死）。
    const staleAtMs = staleAt.get(n) || 0;
    if (staleAtMs && !(Number.isFinite(planAtMs) && planAtMs >= staleAtMs + 1000)) {
      invalidBlocks.push({ index: n, why: "剧本源头/段边界更新" });
    }
  }
  // **复用 / 定点重排 / 强制重建的判定收在纯函数里**（planReuseState，见上）：单测可逐条覆盖。
  //   **定点重排入口**（用户 2026-11-06 实障）：本段上次被挡回（或判据刚升级/导演刚改口/人工要求重排）→ 只复查/重写这一块，其余块复用。
  const planState = planReuseState({
    planDoc, segment, segs, rejectInfo, sigStale, gateStale, locksStale, forceScoped, invalidBlocks, newSegs,
  });
  const planFresh = planState.planFresh;
  const canScopedFix = planState.canScopedFix;
  let proposals = planFresh ? planDoc.proposals : [];
  // 有 shotlist 时**跳过评审**（内容已经定了，再评"哪套拍法好"没有对象）：旧评审语也不沿用。
  let review = planFresh && !shotlistMode ? (planDoc.review || null) : null;
  let failed = [];
  let planAt = planFresh ? String(planDoc.at || "") : "";
  let planned = false;
  // shotlist 模式：本段这一块已按定稿镜头设计重写/复用（后面 ④/④-0/④-0.6 不再重复排）。
  let scopedDone = false;
  // 本次**真正重写了哪几块**（null＝整场都重写了；空集合＝一块都没重写，只是复用/复查）。
  //   为什么要区分"空"和 null：复用旧计划时如果把所有块都记成"按当前材料排的"，
  //   后面那些还没按新材料重排的段就会被当成最新，永远不再重排（实测段8被这个坑跳过）。
  let rebuiltIndexes = new Set();

  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "start",
    proposals: count, cameras: camIds, sceneSegments: segs.map((s) => s.index), estSeconds, targetFrames,
    poses: poses.length, occupants, style: style || null, planReused: planFresh && args.replan !== true,
    modelSig, sigVersion: SHOT_PLAN_SIG_VERSION,
  });

  // 【按块校验的结论】（用户 2026-11-11）：每轮如实记"哪些旧块还能用、哪些失效、新增了哪几段"，
  //   否则事后只能看到"又整场重排了"却不知道是哪个块的哪个输入变了。
  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "plan-validity",
    invalidBlocks, newSegments: newSegs.map((s) => s.index),
    reusableBlocks: Math.max(0, plannedIdx.size - invalidBlocks.length),
    note: invalidBlocks.length || newSegs.length
      ? `按块校验：${invalidBlocks.length} 块失效、${newSegs.length} 段新增；其余旧块可复用`
      : "按块校验：旧块全部可复用",
  }).catch(() => {});

  // **为什么没复用**：把判据逐条记下来（用户 2026-11-10：不看日志就不知道又一次整场重排是被什么触发的）。
  if (!planFresh && args.replan !== true) {
    const why = [];
    if (!planDoc) why.push("没有旧计划");
    else if (sigStale) why.push("计划指纹口径升级");
    else if (invalidBlocks.length) why.push(`旧块失效：${invalidBlocks.slice(0, 6).map((b) => `第${b.index}段（${b.why}）`).join("、")}${invalidBlocks.length > 6 ? ` 等 ${invalidBlocks.length} 块` : ""}`);
    if (newSegs.length) why.push(`新增段 ${newSegs.map((s) => s.index).join("、")}`);
    if (upstreamNewer) why.push("上游更新（剧本源头/段边界）");
    if (rejectInfo) why.push(`本段上次被挡（${String(rejectInfo.phase || "?")}）`);
    if (gateStale) why.push("判据版本升级");
    if (locksStale) why.push("导演锁定变了");
    if (forceScoped) why.push("显式要求定点重排");
    if (!Array.isArray(planDoc?.proposals) || !planDoc.proposals.length) why.push("旧计划没有方案");
    else if (!planDoc.proposals.every((pp) => __coversEveryBlockTop(pp, segs))) why.push("旧计划缺块/未覆盖本场每一段");
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "plan-reuse-miss",
      reasons: why,
      invalidBlocks, newSegments: newSegs.map((s) => s.index),
      note: `本段不能复用旧计划：${why.join("；")}（其它段不受本段被挡的影响）`,
    }).catch(() => {});
  }

  // 走位几何检测用的结构化体量已在上面（承载面解析）读过一次：`boxesForBlocking`。
  // **门/入口的坐标**（用户 2026-11-06：「我的场景图明确有门」「拆件工从哪里进来」）：
  //   白模里有门（实测「深绿色门」在 -2,5.1），但走位师只拿到站位、拿不到门在哪 →
  //   从门外进来的人第一帧直接摆在台边，等于没走过门。这里把门洞坐标与"门口内侧站哪"一起给它。
  {
    const doors = boxesForBlocking
      .filter((b) => /(门|门洞|入口|通道口)/.test(String(b?.name || "")))
      .filter((b) => !/门楣/.test(String(b?.name || "")))
      .filter((b) => Array.isArray(b?.center) && b.center.length === 3 && Array.isArray(b?.size) && b.size.length === 3)
      // **按 y 从小到大编号**（＝人沿 +Y 跑时先后经过的顺序）：原文说「左边第二个门」时，模型得有个可数的事实，
      //   不能靠猜（用户 2026-11-13 实障：它把"第二个门"数到了身后，于是让女主整段掉头往回跑）。
      .sort((a, b) => Number(a.center[1]) - Number(b.center[1]));
    if (doors.length) {
      const lines = doors.map((b, idx) => {
        const c = (Array.isArray(b?.center) ? b.center : []).map(Number);
        const s = (Array.isArray(b?.size) ? b.size : []).map(Number);
        if (c.length !== 3 || s.length !== 3) return "";
        const dir = Math.abs(c[1]) >= Math.abs(c[0]) ? [0, -Math.sign(c[1] || 1) * 0.5, 0] : [-Math.sign(c[0] || 1) * 0.5, 0, 0];
        const stand = [Number((c[0] + dir[0]).toFixed(2)), Number((c[1] + dir[1]).toFixed(2)), 0];
        // **两个人一起进门时的两个并排站位**（门宽 1.1m，沿门宽方向各偏 0.55m，净距 1.1m ≥ 要求的 1.0m）：
        //   不给的话模型会把两个人都写成同一个门洞坐标 → 净距 0.00m 被退回（实测连续 4 轮）。
        const lateral = Math.abs(c[1]) >= Math.abs(c[0]) ? [0.55, 0, 0] : [0, 0.55, 0];
        const stand2 = [Number((stand[0] + lateral[0]).toFixed(2)), Number((stand[1] + lateral[1]).toFixed(2)), 0];
        const stand3 = [Number((stand[0] - lateral[0]).toFixed(2)), Number((stand[1] - lateral[1]).toFixed(2)), 0];
        const side = c[0] < -0.2 ? "左侧墙（x<0）" : (c[0] > 0.2 ? "右侧墙（x>0）" : "走廊一端");
        return `- **沿 +Y 方向第 ${idx + 1} 个开口**：${b.name}｜门洞中心 [${c.map((v) => v.toFixed(2)).join(",")}]｜在${side}｜宽 ${s[0].toFixed(2)}m 高 ${s[2].toFixed(2)}m｜**从门外进来的人第一帧站在 [${stand.join(",")}]**（门内侧 0.5m，heading 朝房间里面）`
          + `\n  · **两个人一起进门就并排站这两个点**：[${stand3.join(",")}] 和 [${stand2.join(",")}]（相距 1.1m，别写成同一个坐标）`;
      }).filter(Boolean);
      if (lines.length) {
        baseFacts.push("【门/入口（白模里真实存在的开口）】\n" + lines.join("\n")
          + "\n**规则**：原文写「从门口进来 / 推门进来」的人，走位**第一帧必须在门口坐标**，再往里去；"
          + "已经在屋里的人不要绕门走。没写进门的人不许凭空放到门口。"
          // 数门口径（用户 2026-11-13：把"左边第二个门"数到了身后 → 整段掉头往回跑）：
          + "\n**数门口径**：上面的编号是**按 y 从小到大**（＝人沿 **+Y** 跑时先后经过的顺序）。"
          + "原文说「左边第二个门」这类话，就按**本块的移动方向**从当前位置**往前**数；"
          + "**不许往回数**（往回走就变成掉头了，只有原文明确写了「转身 / 回头 / 跑回去」才允许掉头）。"
          + "\n**推门/开门的站位**：伸手推门时人要站在那扇门**门面外侧 0.6–1.2m**（程序会量：离所有门都超过 1.2m 会被退回重改）；"
          + "不要站在走廊另一侧凭空做「推门」动作。"
          + (doors.length === 1
            ? `\n**方向口径**：门在 y=${Number(doors[0].center[1]).toFixed(1)}（房间 +y 那一头）。`
              + "「远离门口 / 最里面 / 靠里那一面 / 往里躲」＝ **y 更小的一侧**（朝 y 负方向走）；"
              + "「靠门口 / 靠近门口」＝ y 更大的一侧。写坐标前先按这条对一下方向。"
            : ""));
      }
    }
  }

  // ④-s **镜头设计已定稿（shotlist）→ 只写这一段这一块：走位照排，镜头内容直接照抄**（用户 2026-11-16 定）。
  //   跳过并行三套 / 评审 / 拍板选择：内容已经由「镜头设计」定了，程序不替它挑，也不再生成内容/机位。
  if (shotlistMode && (!planFresh || args.replan === true)) {
    const baseForReuse = Array.isArray(planDoc?.proposals) && planDoc.proposals.length
      ? (planDoc.proposals.find((p) => Number(p.index) === Number(planDoc.picked)) || planDoc.proposals[0])
      : null;
    // 旧块只在**没有失效**时复用（段边界/白模/锁定变过的块不能原样搬过来）
    const invalidIdx = new Set(invalidBlocks.map((b) => Number(b.index)));
    const reuseBlocks = new Map((baseForReuse?.blocks || [])
      .filter((b) => !invalidIdx.has(Number(b.index)))
      .map((b) => [Number(b.index), b]));
    // **本场每一段都用自己的定稿镜头设计**（用户 2026-11-18 实障）：没有旧计划可复用时，
    //   以前只有目标段是 fixed、其余段落到"让分镜师重新写镜头内容"的旧口径 →
    //   分镜师顺手写到下一段（`why` 引用了本段之外的句号）→ 越段镜头被程序拒收 → 整场失败，
    //   同一原因连续 3 次、第 6 段被封 30 分钟。内容早就定稿在 segments/<n>/shotlist.json，
    //   这里把每一段都按定稿内容锁住，只让走位师排走位（内容归 agent、程序不替它重写）。
    const fixedShotBlocks = new Map();
    for (const s of segs) {
      const n = Number(s.index);
      if (n === Number(segment)) {
        fixedShotBlocks.set(n, { shots: shotlist.shots, endState: "", signature: shotlistSig });
        continue;
      }
      const res = await readShotlist(ctx.jobId, n).catch(() => ({ ok: false }));
      if (!res.ok) continue; // 这一段还没有定稿镜头设计：不替它编，留给它自己的准备链
      fixedShotBlocks.set(n, {
        shots: res.shotlist.shots,
        endState: "",
        signature: shotlistSignature(res.shotlist),
      });
    }
    const inc = await buildSceneProposal(ctx, {
      scene, segs, anchors, k: 1,
      orientation: "按已定稿的镜头设计（shotlist）：只排走位、解机位，不再生成镜头内容",
      baseFacts, camIds, occupants, slots, boxes: boxesForBlocking, poses, grounds, postures, supportAreas,
      sessionId: `${PREVIS_SHOTS_AGENT}:scene:shotlist:${runTag}`,
      blockingSessionId: `${PREVIS_BLOCKING_AGENT}:scene:shotlist:${runTag}`, blockingPrompt,
      shotsPrompt, reuseBlocks, onlyIndexes: new Set([Number(segment)]), heads,
      fixedShotBlocks, carryIn, connectors,
    });
    if (!inc.ok) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shotlist-fail", ok: false,
        error: inc.error, note: "按 shotlist 排走位失败：如实返回（不改内容、不退回让分镜师重排内容）",
      }).catch(() => {});
      return { ok: false, scene, segment, error: `按镜头设计（shotlist）排这一段失败：${inc.error}`, shotlist };
    }
    proposals = [{ ...inc, index: 1, orientation: "镜头设计已定稿（shotlist）：只解机位" }];
    review = null;
    planAt = nowIso();
    planned = true;
    scopedDone = true;
    // **哪些块是这次新写的**：旧计划里没复用到的段都是这次排的（首次成块＝全部段），
    //   不能只记"目标段"——否则其它新块的锁定签名会留空，下一轮全被判"导演锁定变了"（2026-11-28 实障）。
    const reusedIdx = new Set([...reuseBlocks.keys()]);
    rebuiltIndexes = new Set(segs.map((s) => Number(s.index)).filter((n) => !reusedIdx.has(n)));
    if (!rebuiltIndexes.size) rebuiltIndexes = new Set([Number(segment)]);
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shotlist-blocks",
      shots: shotlist.shots.length, reusedSegments: Math.max(0, segs.length - 1),
      note: `第 ${segment} 段按镜头设计（${shotlist.shots.length} 镜）重写：跳过三套方案与评审，只排走位 + 解机位`,
    }).catch(() => {});
  }

  // ④-0 **增量补段**（用户 2026-10-26："速度接受不了"）：多数情况只是"原文往后多切了一段"——
  //   机位/站位/旧段的边界都没变 → 旧段的块**原样复用**，只给新段问一次分镜+走位。
  //   省掉"每加一段就把整场 3 套方案 × 每块镜头+走位 + 评审重跑一遍"的十几分钟。
  let incrementalDone = false;
  {
    const prevPlanSegs = Array.isArray(planDoc?.segments) ? planDoc.segments : [];
    const newSegIdx = new Set(segs
      .filter((s) => !prevPlanSegs.some((p) => Number(p.index) === Number(s.index)))
      .map((s) => Number(s.index)));
    const prefixOk = prevPlanSegs.length > 0
      && prevPlanSegs.every((p, i) => segs[i]
        && Number(segs[i].index) === Number(p.index)
        && String(segs[i].segId) === String(p.segId)
        && Number(segs[i].startUnit) === Number(p.startUnit)
        && Number(segs[i].endUnit) === Number(p.endUnit))
      // v3：不再要求整场签名相等（新段的新机位/新站位/新锁定会让整场签名必变）；
      //   只要旧块各自的 blockSig 全部有效，就可以沿用旧块、只补新段。
      && invalidBlocks.length === 0;
    const canIncremental = !args.replan && planDoc && prefixOk
      && newSegIdx.size > 0 && newSegIdx.size <= 2
      && Array.isArray(planDoc.proposals) && planDoc.proposals.length;
    if (canIncremental) {
      const baseIdx = planDoc.picked == null ? Number(planDoc.proposals[0].index) : Number(planDoc.picked);
      const baseProp = planDoc.proposals.find((p) => Number(p.index) === baseIdx) || planDoc.proposals[0];
      const reuseBlocks = new Map((baseProp.blocks || []).map((b) => [Number(b.index), b]));
      const inc = await buildSceneProposal(ctx, {
        scene, segs, anchors, k: 1,
        orientation: "沿用整场已拍板的机位与走位，只补新段的镜头（不推翻旧段）",
        baseFacts, camIds, occupants, slots, boxes: boxesForBlocking, poses, grounds, postures, supportAreas,
        sessionId: `${PREVIS_SHOTS_AGENT}:scene:inc:${runTag}`, shotsPrompt,
        blockingSessionId: `${PREVIS_BLOCKING_AGENT}:scene:inc:${runTag}`, blockingPrompt,
        reuseBlocks, onlyIndexes: newSegIdx, heads, carryIn, connectors,
      });
      if (inc.ok) {
        proposals = [{ ...inc, index: 1, orientation: "增量补段（旧段沿用）" }];
        review = planDoc.review || null;
        planAt = nowIso();
        planned = true;
        incrementalDone = true;
        rebuiltIndexes = new Set([...newSegIdx]);
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "incremental-extend",
          newSegments: [...newSegIdx], reused: Math.max(0, segs.length - newSegIdx.size),
          note: "增量补段：旧段的镜头/走位原样复用，只为新段重排并渲预演（不重排整场、不重跑评审）",
        });
      } else {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "incremental-fail",
          error: inc.error, note: "增量补段失败 → 退回整场重排",
        });
      }
    }
  }

  // ④-0.6 **定点重排**（用户 2026-11-06 实障 job-c4dd80）：闸门挡回的通常只是**某一段那一块**
  //   （例：第 1 段 3 镜全是特写），旧口径却要求整场 replan → 17 块全部重写、每次 20 分钟，
  //   而且被挡回的方案从不落盘、每次从零开始（实测连续 9 次、约 3 小时，零产物）。
  //   现在只重写那一段这一块，其余块原样复用，并把它被挡的具体原因直接喂给分镜师。
  if ((!planFresh || args.replan === true) && !incrementalDone && canScopedFix) {
    const baseIdx = Number.isInteger(Number(planDoc.picked)) ? Number(planDoc.picked) : Number(planDoc.proposals[0].index);
    const baseProp = planDoc.proposals.find((p) => Number(p.index) === baseIdx) || planDoc.proposals[0];
    const reuseBlocks = new Map((baseProp.blocks || []).map((b) => [Number(b.index), b]));
    // **先用当前规则重判这一块**（不管上次是"判据升级"还是"被挡回"）：
    //   如果上次被挡的原因其实是判据本身写错了（例：用"最近点"算景别，合格中景被判成特写），
    //   这里会直接判合格、沿用旧块——不白重排一次。
    let needRebuild = true;
    // **渲完是白屏的 / 走位物理做不到的 / 机位解不出的 / 走位几何校验不过的，不许"复查通过"**：
    //   这些都不是复查能变好的，必须重写这一块，否则就是拿同一份计划反复渲/反复判（死循环）。
    const forceRebuild = planState.forceRebuild;
    if (forceRebuild) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "blank-forced-replan",
        rejected: String(rejectInfo?.phase || ""), locksStale,
        note: locksStale
          ? `材料事实或导演锁定改过 → 不复查，按新材料只重写第 ${segment} 段这一段`
          : `上一次这一段被挡回（${String(rejectInfo?.phase || "")}）→ 不复查，直接重写第 ${segment} 段这一块`,
      }).catch(() => {});
    }
    if (!forceRebuild) {
      const existBlock = (Array.isArray(baseProp.blocks) ? baseProp.blocks : []).find((b) => Number(b.index) === Number(segment));
      const sp0 = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
      const boxes0 = solidSpaceBoxes(sp0.ok && Array.isArray(sp0.data?.boxes) ? sp0.data.boxes : []);
      // **机位没解出来的镜不许被"跳过"**：这两条检查（机位重复/画面可读性）都只看有 cameraDef 的镜，
      //   以前缺机位的镜会被直接 continue → 复查判"通过"、下一轮又拿同一份解不出的计划去渲。
      const cameraBad = existBlock && Array.isArray(existBlock.shots)
        ? existBlock.shots.flatMap((s, i) => {
          if (s?.solveError) return [`第 ${i + 1} 镜机位解不出（${s.solveError}）`];
          if (!s?.cameraDef) return [`第 ${i + 1} 镜没有机位（cameraDef 缺）——没解出来，复查不能判通过`];
          return [];
        })
        : [];
      const stillBad = existBlock
        ? [
          ...cameraVarietyIssues({ blocks: [existBlock] }).blocking,
          ...shotLegibilityIssues(existBlock, boxes0, overviewCam),
          ...cameraBad,
        ]
        : ["这一块在旧计划里不存在"];
      if (!stillBad.length) {
        proposals = planDoc.proposals;
        review = planDoc.review || null;
        planAt = String(planDoc.at || "") || nowIso();
        planned = true;
        scopedDone = true;
        needRebuild = false;
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "gate-recheck-pass",
          note: `第 ${segment} 段这一块按当前判据（v${SHOT_GATE_VERSION}）复查通过，沿用旧计划（不重排）`,
        }).catch(() => {});
      }
    }
    const why = locksStale
      ? "-（导演刚改口：见材料里的【导演锁定】，这一段必须按新说法重排，旧的走位不要沿用）"
      : (Array.isArray(rejectInfo?.issues) ? rejectInfo.issues.map((x) => `- ${x}`).join("\n") : "");
    // 同一段原因分别写给两个 agent：镜头问题（lookAt/景别/机位）与**走位问题**（姿势↔承载面/过渡帧）不是一回事，
    //   混在一起写会互相挤占注意力（实测走位师照着镜头要求改，把"站姿在台面上"又写了一遍）。
    const fixNote = "【这一段上一版被程序挡回，必须改掉】\n" + (why || "-（上次没记具体原因）") + "\n"
      + "只重写这一块，其余各段保持原样。硬要求：**只写内容层**（shotSize/subject/subjectAction/content/frames/move/why），"
      + "**不要写任何坐标**（pos/lookAt/lens/cameraDef 都不写，机位由程序解）；"
      + "**除纯反应段外，整段至少一镜中景/全景**，让人看得出他在空间里的位置；"
      + "**连续两镜不许同景别同主体同动作**（那是原地重复）；"
      + "**台词镜必须给近景**（说话人的脸要看得清口型）；"
      + "**`content` 要写清画面里具体能看到什么**（背景的台子/货架/门/纵深），不要写空话。";
    const blockFixNote = "【这一段上一版走位被程序挡回，必须改掉】\n" + (why || "-（上次没记具体原因）") + "\n"
      + "只重写这一块走位，别动镜头。硬要求：**站/走/跑/说话这类姿势的 pos.z 必须是地面 0**"
      + "（站在台面/床面上＝人站在停尸床上）；**上下台/起身来不及演过程就标 `jump: true` 做硬切**"
      + "（渲染会在跳变前一帧压住旧姿势，1 帧内切换，不会飘）；没标 jump 的一帧内躺→站、台面→地面会被退回。"
      + "人不能落在实心体量内部（压在台子/床里）；家具是实心的，「躲在床下」要写成贴着它外侧蹲着。"
      // 追/逃这几条是 2026-11-14 的新口径（真速度 + 横向错开），写进挡回说明里，别让它再按老写法重排一遍。
      + "**追/逃段**：只给一个 1–2 秒的「被拍到爆发」（2.5–3.5 m/s，例 1 秒 3m），其余时间用 `jump: true` 省略、别摊平；"
      + "**两个追兵横向错开 ≥1.1m**（不要都写在同一条 x 上，否则同刻净距 0.8m 会被退回）。";
    const inc = needRebuild ? await buildSceneProposal(ctx, {
      scene, segs, anchors, k: 1,
      orientation: `定点重排：只重写第 ${segment} 段这一块（其余块沿用上一版）`,
      baseFacts, camIds, occupants, slots, boxes: boxesForBlocking, poses, grounds, postures, supportAreas,
      sessionId: `${PREVIS_SHOTS_AGENT}:scene:fix:${runTag}`, shotsPrompt,
      blockingSessionId: `${PREVIS_BLOCKING_AGENT}:scene:fix:${runTag}`, blockingPrompt,
      reuseBlocks, onlyIndexes: new Set([Number(segment)]), heads, fixNote, blockFixNote, carryIn, connectors,
    }) : null;
    if (!needRebuild) {
      // 复查通过，沿用旧计划（上面已赋值）。
    } else if (inc?.ok) {
      proposals = [{ ...inc, index: 1, orientation: "定点重排（只换本段这一块）" }];
      // 旧的"评审"是对上一版方案写的，换过这一块后不再对应 → 不沿用（免得确认包里给人看错评语）。
      review = null;
      planAt = nowIso();
      planned = true;
      scopedDone = true;
      rebuiltIndexes = new Set([Number(segment)]);
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "scoped-refix",
        reused: Math.max(0, segs.length - 1), issues: rejectInfo?.issues || [],
        note: `只重写第 ${segment} 段这一块（其余段沿用上一版），上一版被挡的原因已喂回分镜师`,
      }).catch(() => {});
    } else {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "scoped-refix-fail",
        error: inc.error, note: "定点重排失败 → 退回整场重排",
      }).catch(() => {});
    }
  }

  // ④ 排整场（一次排完、按段分块；每套一个独立会话，块与块在同一会话里按顺序写）。
  if ((!planFresh || args.replan === true) && !incrementalDone && !scopedDone) {
    const tasks = [];
    for (let k = 1; k <= count; k += 1) {
      const orientation = orientations[k - 1] || GENERIC_ORIENTATION;
      tasks.push(buildSceneProposal(ctx, {
        scene, segs, anchors, k, orientation, baseFacts, camIds, occupants, slots, boxes: boxesForBlocking, poses, grounds, postures, supportAreas,
        sessionId: `${PREVIS_SHOTS_AGENT}:scene:${k}:${runTag}`, shotsPrompt,
        blockingSessionId: `${PREVIS_BLOCKING_AGENT}:scene:${k}:${runTag}`, blockingPrompt,
        heads, carryIn, connectors,
      }));
    }
    const results = await Promise.all(tasks);
    proposals = results.filter((r) => r.ok);
    failed = results.filter((r) => !r.ok);
    rebuiltIndexes = null;   // 整场都重写了
    if (!proposals.length) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "fail", ok: false, failed: failed.map((f) => f.error) });
      return { ok: false, scene, segment, error: `没有一套方案产出成功：${failed.map((f) => `第 ${f.index} 套——${f.error}`).join("；")}` };
    }
    // **失败的套也要如实记一笔**（2026-11-08 实障：3 套只活下来 1 套，日志里完全看不出另外两套为什么断——
    //   结果拍板序号对不上、白跑一整轮）。这里把每套的失败原因落进日志，便于事后定位。
    if (failed.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "proposal-fail",
        failed: failed.map((f) => ({ index: f.index, error: String(f.error || "").slice(0, 300) })),
        note: `${failed.length} 套方案没产出（其余照常）：`
          + failed.map((f) => `第 ${f.index} 套：${String(f.error || "").slice(0, 100)}`).join("；"),
      }).catch(() => {});
    }

    // **源头改剧本触发的重排：只让受影响段换新块**（用户 2026-10-25："只是受到影响的下游产物"）。
    //   为什么：整场重排会重新生成每一段的块，没改的段也会跟着换机位/换措辞 → 它的预演/提示词/草稿/正片
    //   全部白重出一遍，还可能引入新的质检问题。这里把"没有被改句子覆盖"的段沿用旧计划的块，只换受影响段。
    if (upstreamNewer && planDoc && staleSegs.size) {
      const prevPickedIdx = planDoc.picked == null ? null : Number(planDoc.picked);
      const prevProposal = (planDoc.proposals || []).find((p) => Number(p?.index) === prevPickedIdx)
        || (planDoc.proposals || [])[0];
      if (prevProposal) {
        for (const p of proposals) {
          p.blocks = (p.blocks || []).map((b) => {
            if (staleSegs.has(Number(b.index))) return b;
            return (prevProposal.blocks || []).find((x) => Number(x.index) === Number(b.index)) || b;
          });
        }
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "source-partial-replan",
          affectedSegments: [...staleSegs].sort((a, b) => a - b),
          note: "上游结构变过（剧本源头/段落边界）：只替换受影响段的块，其余段沿用旧计划（避免同场没改的段白重出）",
        });
      }
    }

    // POV 镜的眼睛位置在**评审之前**就算好（只对自带坐标的镜头：旧数据/已解过的）。
    //   2026-11-16 起评审不看坐标 → 内容层 POV 不在这里造 cameraDef，交给拍板后的机位求解器按走位算眼位。
    for (const p of proposals) {
      p.blocks = (p.blocks || []).map((b) => ({
        ...b,
        shots: (Array.isArray(b.shots) ? b.shots : []).map((s) => (s?.cameraDef ? applyPovCamera(s, heads) : s)),
      }));
    }

    // ⑤ 互相讨论（评审）：把 N 套**匿名并排**（按块）给评审 agent。评审失败**不阻断**。
    //   材料只给**内容层**（用户 2026-11-16）：机位坐标在拍板后才由求解器补，评审不比坐标。
    const reviewFacts = buildSceneReviewMaterials(scene, segs, anchors, cameras, proposals);
    if (lockFact) reviewFacts.push(lockFact);
    const rOut = await askAgent(ctx.jobId, `${PREVIS_SHOTS_REVIEW_AGENT}:${runTag}`, {
      newFacts: reviewFacts, system: buildSystem(reviewPrompt, PREVIS_SHOTS_REVIEW_AGENT),
      settings: ctx.settings, signal: ctx.signal, round: ctx.round,
    });
    if (!rOut.ok) {
      review = { error: rOut.error || "评审调用失败" };
    } else {
      try {
        review = extractJson(rOut.data?.text);
      } catch (error) {
        review = { error: `评审输出不是合法 JSON（${error.message}）` };
      }
    }
    planAt = nowIso();
    planned = true;
  } else {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "plan-reuse", planRel, proposals: proposals.length, picked: planDoc?.picked ?? null });
  }

  // ⑥ 拍板（**人**给 --pick）：给的那套必须在这批方案里（逐字按序号）。
  let picked = null;
  if (shotlistMode) {
    // **镜头设计已定稿 → 没有"选哪套拍法"的问题**（内容只有一份，来自 shotlist）：
    //   直接用那一套；人若硬给 --pick 指定别的序号，如实拒绝（不悄悄换）。
    const only = proposals[0]?.index ?? null;
    if (args.pick != null && args.pick !== "" && Number(args.pick) !== Number(only)) {
      return {
        ok: false, scene, segment, proposals, review,
        error: `本段按已定稿的镜头设计（shotlist）走：只有一套内容（序号 ${only}），不能用 --pick ${args.pick} 换套`,
      };
    }
    picked = only;
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shotlist-pick", picked,
      note: "镜头内容由 shotlist 定稿：不再并行三套/评审/拍板，直接按它解机位",
    }).catch(() => {});
  } else if (args.pick != null && args.pick !== "") {
    const want = Number(args.pick);
    if (!Number.isInteger(want)) return { ok: false, scene, segment, error: `--pick 要一个整数序号（实际「${args.pick}」）`, proposals, review };
    let hit = proposals.find((p) => p.index === want);
    // **只有一套可用时按它拍板**（2026-11-08 实障：三套里两套中途失败，只剩第 2 套 →
    //   按 `--pick 1` 直接报错，白跑 25 分钟、什么都没落盘）。只剩一套时没有"选哪套"的问题。
    if (!hit && proposals.length === 1) {
      hit = proposals[0];
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "pick-fallback",
        note: `指定的第 ${want} 套这次没产出（只有第 ${hit.index} 套可用），按它拍板`,
      }).catch(() => {});
    }
    if (!hit) return { ok: false, scene, segment, error: `--pick ${want} 不在本次方案里（现有：${proposals.map((p) => p.index).join("/")}）`, proposals, review };
    const pickedIndex = hit.index;
    // 拍板不许悄悄绕过评审（用户 2026-10-24）：评审推荐了别的套时必须写明换的理由——
    //   否则会出现"评审说第 2 套把台词镜给了近景、拍板却填第 1 套"（真实事故 job-af5112 第 2 段：
    //   评审 recommended=2，总控 pick=1，成片里台词镜只剩广角）。
    const rec = review && !review.error ? Number(review.recommended) : NaN;
    const why = String(args.reason || "").trim();
    // 评审没给推荐时它会填 -1（哨兵值）——那不是"推荐第 -1 套"，别拿它当换方案的理由。
    if (Number.isInteger(rec) && rec > 0 && rec !== pickedIndex && !why) {
      return {
        ok: false, scene, segment, proposals, review,
        error: `拍板选了第 ${pickedIndex} 套，但评审推荐第 ${rec} 套：要么改成 autoPick:true 照评审推荐，`
          + `要么在 reason 里写清为什么换（用户明确点了序号就写「用户指定第 ${pickedIndex} 套：…」）`,
      };
    }
    picked = pickedIndex;
  } else if (args.autoPick === true) {
    // autoPick（段循环用，用户 2026-10-22 定"准备包要含预演视频"）：**不新增判断**——
    //   只把评审 agent 已经给出的 recommended 拿来用；评审没给推荐（或评审失败）时取第 1 套，
    //   并在日志里如实写明"评审没推荐，程序按第 1 套渲"。确认包里会写明用哪套，人不同意就驳回换。
    const rec = review && !review.error ? Number(review.recommended) : NaN;
    const hit = Number.isInteger(rec) ? proposals.find((p) => p.index === rec) : null;
    picked = hit ? hit.index : proposals[0].index;
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "auto-pick",
      picked, byReview: Boolean(hit), reviewRecommended: Number.isInteger(rec) ? rec : null,
      note: hit ? `准备阶段自动拍板：用评审推荐的第 ${picked} 套渲预演视频（人可在确认包驳回换方案）`
        : `评审没有可用推荐，准备阶段先按第 ${picked} 套渲预演视频（人可在确认包驳回换方案）`,
    });
  }
  // 计划里已经拍过板、本次却没给 pick/autoPick → 沿用上一次拍板的那套（不悄悄换方案）。
  //   **只在本轮复用旧计划时沿用**：`replan:true` 重排出来的是**另一批方案**，序号 2 已经不代表上一轮那套内容，
  //   沿用序号会出现"评审推荐第 1 套、却仍按第 2 套渲"（实测 job-071402 18:47）。
  if (picked == null && !planned && planDoc && Number.isInteger(Number(planDoc.picked))) {
    const keep = Number(planDoc.picked);
    if (proposals.some((p) => p.index === keep)) picked = keep;
  }
  const pickedProposal = picked == null ? null : proposals.find((p) => p.index === picked);
  // ⑥.5 **机位求解**（用户 2026-11-16 定：先定镜头内容、再解机位）：
  //   拍板那套的每一块，凡是没有 cameraDef 的镜头（内容层 schema）→ 按「景别/主体/内容 + 空间几何 + 走位 + 参考方向」
  //   解出 pos/lookAt/lens。旧数据带 cameraDef 的**不重算**（向后兼容）。
  //   解不出的镜头记进 block.bad（带原因），不静默丢；本段全解不出 → 按现有失败路径返回（见下面 solveFail 的处理）。
  let solveFail = { issues: [], allFailed: false, solved: 0, failedHere: 0 };
  // 白模级视觉校验的本段结果（关键帧路径、放宽记录、冲突原因）——会进日志与返回值。
  let verifyOut = {
    checked: 0, failures: [], relaxed: [], legacyWarn: [], stills: [], stillsError: "",
    stillsRetried: 0, stillsBlank: [],
  };
  if (pickedProposal) {
    // **走位点埋在实心体量里 → 确定性推出**（用户 2026-11-19 第 23 段实障）：
    //   「宗馨薇」站在「左侧义体堆-7」内部（x=-1.6，货架占 x∈[-1.7,-0.7]），机位怎么解都是
    //   "主体被脚下的货架挡住 0%"。这里只动**落进实心的那几个 key**：沿最短轴推到体量外 +0.06m。
    //   **站在/躺在体量顶面上的不算埋**（用户 2026-11-28 实障 job-e8a421 第 1 段：她躺在 z=0.9 的解剖台面上，
    //   脚点 z 恰好等于台面顶高，被这条当成"埋在台子里"往 +X 推了 0.46m → 整个人滑到台子外面悬空）。
    //   判据与 hardBlockingIssues ① 同口径：**只有比顶面低 0.15m 以上**才算埋。
    {
      const unstuck = [];
      for (const b of (Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [])) {
        for (const a of (Array.isArray(b?.blocking) ? b.blocking : [])) {
          for (const k of (Array.isArray(a?.keys) ? a.keys : [])) {
            const p = Array.isArray(k?.pos) ? k.pos.map(Number) : null;
            if (!p || !p.every(Number.isFinite)) continue;
            // 脚下点常常正好落在体量底面（z=0 的边界上，会被容差放过）——按**身体中段**再判一次。
            const mid = [p[0], p[1], p[2] + 0.9];
            const hitName = solidAtPoint(p, boxesForBlocking) || solidAtPoint(mid, boxesForBlocking);
            if (!hitName) continue;
            const box = boxesForBlocking.find((x) => String(x?.name || "") === hitName);
            const c = Array.isArray(box?.center) ? box.center.map(Number) : null;
            const s = Array.isArray(box?.size) ? box.size.map(Number) : null;
            if (!c || !s) continue;
            // 点在顶面上/上方（含容差）＝人站在/躺在上面，不是埋进去：不许横推。
            const topZ = c[2] + Math.abs(Number(s[2]) || 0) / 2;
            if (p[2] >= topZ - 0.15) continue;
            let hx = Math.abs(s[0]) / 2;
            let hy = Math.abs(s[1]) / 2;
            const rz = (((Number(box.rotZ) || 0) % 360) + 360) % 360;
            if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
            const pushX = hx - Math.abs(p[0] - c[0]) + 0.06;
            const pushY = hy - Math.abs(p[1] - c[1]) + 0.06;
            if (Math.min(pushX, pushY) <= 0) continue;
            const to = pushX <= pushY
              ? [c[0] + (Math.sign(p[0] - c[0]) || 1) * (hx + 0.06), p[1], p[2]]
              : [p[0], c[1] + (Math.sign(p[1] - c[1]) || 1) * (hy + 0.06), p[2]];
            k.pos = to;
            unstuck.push({ segment: b.index, who: String(a?.occupant || ""), at: k.t, from: p, to, box: hitName });
          }
        }
      }
      if (unstuck.length) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "path-unstuck",
          note: `走位点埋在体量里，已沿最短轴推出 ${unstuck.length} 处（只动这些 key，其余不动）`,
          items: unstuck.slice(0, 6),
        });
      }
    }
    // **反向机位作废重解**（用户 2026-11-29）：参考机位朝向被纠正过（或旧计划里本来就存在"绕到参考图背面"的机位）
    //   → 这些 cameraDef 没有参考依据（出片时只有一张环境参考图），删掉按新的参考方向重解；
    //   不动镜头内容/走位。场景已有**校验过的反向参考图**（allowReverse）时保留。
    if (!allowReverse && overviewCam && Array.isArray(overviewCam.pos) && Array.isArray(overviewCam.lookAt)) {
      const vx = Number(overviewCam.lookAt[0]) - Number(overviewCam.pos[0]);
      const vy = Number(overviewCam.lookAt[1]) - Number(overviewCam.pos[1]);
      const vn = Math.hypot(vx, vy) || 1;
      let cleared = 0;
      for (const b of (Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [])) {
        for (const s of (Array.isArray(b?.shots) ? b.shots : [])) {
          const cd = s?.cameraDef;
          if (!cd || !Array.isArray(cd.pos) || !Array.isArray(cd.lookAt)) continue;
          const dx = Number(cd.lookAt[0]) - Number(cd.pos[0]);
          const dy = Number(cd.lookAt[1]) - Number(cd.pos[1]);
          const dn = Math.hypot(dx, dy);
          if (!(dn > 1e-6)) continue;
          const dot = (dx / dn) * (vx / vn) + (dy / dn) * (vy / vn);
          const deg = (Math.acos(Math.max(-1, Math.min(1, dot))) * 180) / Math.PI;
          if (deg > 95) {
            delete s.cameraDef;
            delete s.cameraSolve;
            delete s.cameraVerify;
            cleared += 1;
          }
        }
      }
      if (cleared) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "camera-reverse-cleared",
          count: cleared,
          note: `有 ${cleared} 个机位与参考图视角反向（>95°）——没有反向参考图，已作废并按参考方向重解`,
        }).catch(() => {});
      }
    }
    const solveIssues = [];
    let solvedCount = 0;
    for (const b of (Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [])) {
      const res = solveBlockCameras(b, {
        spaceBoxes: boxesForBlocking, refCam: overviewCam, heads, aspect: 608 / 352, allowReverse,
      });
      solvedCount += res.solved.length;
      if (res.bad.length) b.bad = [...(Array.isArray(b.bad) ? b.bad : []), ...res.bad];
      for (const x of res.bad) {
        const who = String(x?.shot?.subject || x?.shot?.camera || "(未知)").trim();
        solveIssues.push(`第 ${b.index} 段第 ${(b.shots || []).indexOf(x.shot) + 1} 镜「${who}」：${(x.problems || [])[0] || "机位求解失败"}`);
      }
    }
    const blockForSeg = (Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [])
      .find((b) => Number(b.index) === Number(segment));
    const shotsHere = Array.isArray(blockForSeg?.shots) ? blockForSeg.shots : [];
    const failedHere = shotsHere.filter((s) => s?.solveError).length;
    solveFail = {
      // 本段的失败原因（挡回记录用）；别的段的失败已在各自 block.bad 里，轮到它时自己修。
      issues: solveIssues.filter((x) => x.startsWith(`第 ${segment} 段`)),
      solved: solvedCount,
      failedHere,
      allFailed: shotsHere.length > 0 && failedHere === shotsHere.length,
    };
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "camera-solve",
      picked, solved: solvedCount, failed: solveIssues.length,
      failedThisSegment: failedHere, shotsThisSegment: shotsHere.length,
      note: solveIssues.length
        ? `机位求解：${solvedCount} 镜解出；${solveIssues.length} 镜解不出（原因见 issues，已记进 shots.bad）`
        : `机位求解：${solvedCount} 镜解出（旧数据带 cameraDef 的不重算）`,
      ...(solveIssues.length ? { issues: solveIssues.slice(0, 8) } : {}),
    }).catch(() => {});

    // ⑥.6 **白模级视觉校验**（用户 2026-11-16 定）：机位解出来后逐镜判"拍对没有"。
    //   ① 纯几何判定：主体可见比例 ≥60% / 头脚在画内（全景看头脚）/ 景别达成度（高度占比落在宽容区间）；
    //   ② 不过 → 按求解器的放宽顺序**再解一档**；仍不过 → shot.solveError（派生表进 `bad`）+ 日志 camera-verify-fail；
    //   ③ 本段每一镜渲一张关键帧（复用 framing-review 的 stills 入口），落 segments/<n>/verify/shot-<k>.png。
    //   只查**本段**这一块（别的段轮到它时自己查）。
    if (blockForSeg && shotsHere.length) {
      const vo = await verifySegmentCameras(ctx, {
        scene, key, seg: thisSeg, block: blockForSeg, boxes: boxesForBlocking,
        refCam: overviewCam, heads, occupants, allowReverse,
        withStills: args.render === true || args.verifyFrames === true,
      });
      verifyOut = vo;
      for (const f of vo.failures) {
        const no = shotsHere.indexOf(f.shot) + 1;
        const who = String(f.shot?.subject || f.shot?.camera || "(未知)").trim();
        const reasons = (f.reasons || f.problems || []).join("；");
        solveIssues.push(`第 ${segment} 段第 ${no} 镜「${who}」：视觉校验不过——${reasons}`);
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "camera-verify-fail", ok: false,
          shot: no, subject: who, shotSize: f.shot?.shotSize || "", reasons,
          note: `第 ${segment} 段第 ${no} 镜（${f.shot?.shotSize || "?"}｜${who}）机位按放宽顺序再解一次仍不过：${reasons}`,
        }).catch(() => {});
      }
      const failedAfterVerify = shotsHere.filter((s) => s?.solveError).length;
      solveFail = {
        issues: solveIssues.filter((x) => x.startsWith(`第 ${segment} 段`)),
        solved: solvedCount,
        failedHere: failedAfterVerify,
        allFailed: shotsHere.length > 0 && failedAfterVerify === shotsHere.length,
      };
      const stillFiles = vo.stills.map((x) => x.file);
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "camera-verify",
        checked: vo.checked, relaxed: vo.relaxed.length, failed: vo.failures.length,
        legacyWarn: vo.legacyWarn.length, stills: stillFiles, stillsError: vo.stillsError,
        ...(vo.relaxed.length ? { relaxedShots: vo.relaxed.slice(0, 6) } : {}),
        ...(vo.legacyWarn.length ? { legacyWarnings: vo.legacyWarn.slice(0, 4) } : {}),
        stillsRetried: vo.stillsRetried || 0, stillsBlank: vo.stillsBlank || [],
        note: [
          `视觉校验：本段 ${vo.checked} 镜`,
          vo.relaxed.length ? `${vo.relaxed.length} 镜放宽一档后合格` : "",
          vo.failures.length ? `${vo.failures.length} 镜仍不过（已记冲突，见 camera-verify-fail）` : "",
          vo.legacyWarn.length ? `${vo.legacyWarn.length} 镜是旧数据（只告警不重解）` : "",
          stillFiles.length ? `关键帧 ${stillFiles.length} 张：${stillFiles.join("、")}` : "",
          vo.stillsRetried ? `有 ${vo.stillsRetried} 张纯白关键帧，已同机位重渲一次` : "",
          (vo.stillsBlank || []).length ? `仍有 ${vo.stillsBlank.length} 张纯白（已记 bad）` : "",
          vo.stillsError ? `关键帧渲染失败：${vo.stillsError}` : "",
        ].filter(Boolean).join("；"),
      }).catch(() => {});
    }
  }
  // **只查本段那一块**（用户 2026-11-06 实障 job-c4dd80）：以前拿整场方案去查，第 7 段的问题
  //   会把第 1 段拦住（日志「第 7 段第 1 镜与第 2 镜连续用同一机位」导致第 1 段反复重排整场，
  //   每次 20 分钟、还排不到第 7 段）。别的块等轮到它时自己会被查。
  const thisBlockOnly = pickedProposal
    ? { blocks: (Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [])
      .filter((b) => Number(b.index) === Number(segment)) }
    : null;
  const variety = thisBlockOnly ? cameraVarietyIssues(thisBlockOnly) : { blocking: [], repeated: [] };
  if (variety.repeated.length) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-variety-warn",
      picked, repeated: variety.repeated,
      note: "非连续机位重复：只记提醒，不拦（固定机位/回主镜可能是刻意设计）",
    }).catch(() => {});
  }
  // **被挡回的方案要落盘**（用户 2026-11-06 实障）：以前只在返回值里说"重排"，方案本身丢掉 →
  //   下一次从零排整场（20 分钟），连续 9 次、约 3 小时零产出。现在连同"是哪一段、为什么被挡"一起存，
  //   下一次只重写那一块（见上面 ④-0.6 定点重排）。
  const nextBlockLocksSig = () => {
    const out = {};
    for (const s of segs) {
      const n = Number(s.index);
      const keep = String(blockLocksSig[n] || "");
      // 按段算锁定签名：新段新增锁定不会把旧段判成"锁定变了"。
      // **签名缺失也要补**（用户 2026-11-28 实障 job-89c0a6）：旧计划里第 2–17 段的签名是空串，
      //   每次调用都判"导演锁定变了"→ 一块一块反复重排、重渲（第 1 段预演 18:38 就出完，提示词等到 20:45）。
      //   没重建、但计划里本来就没有签名的块 → 按当前锁定补上；已有签名且没重建的，原样保留（锁真变了仍会失效）。
      out[n] = (!rebuiltIndexes || rebuiltIndexes.has(n) || !keep) ? locksSigFor(n) : keep;
    }
    return out;
  };
  // 按块签名（v3）：从**当前 proposals 里拍板的那套**算；写入计划后，下一次调用按它判"这一块还能不能用"。
  const currentBlockSigs = () => {
    const out = {};
    const p = Array.isArray(proposals) && proposals.length
      ? (proposals.find((x) => Number(x.index) === Number(picked)) || proposals[0]) : null;
    if (!p) return planDoc?.blockSigs || {};
    const blocks = Array.isArray(p.blocks) ? p.blocks : [];
    for (const s of segs) {
      const b = blocks.find((x) => (String(x?.segId || "") && String(x.segId) === String(s.segId || "")) || Number(x?.index) === Number(s.index));
      if (!b) continue;
      out[Number(s.index)] = blockSignature({ seg: s, block: b, cameras, slots, modelSig });
    }
    return out;
  };
  const saveRejected = async (phase, issues) => {
    const rejectedNow = nextRejected(rejectedMap, segment, phase, issues);
    await writeState(ctx.jobId, planRel, {
      scene, at: planAt || nowIso(), signature, sigVersion: SHOT_PLAN_SIG_VERSION,
      gateVersion: SHOT_GATE_VERSION, locksSig: locksSigGlobal, modelSig,
      blockLocksSig: nextBlockLocksSig(),
      blockSigs: currentBlockSigs(),
      segments: segs.map((s) => ({ index: s.index, segId: s.segId, startUnit: s.startUnit, endUnit: s.endUnit, estSeconds: s.estSeconds, title: s.title, scene: s.scene })),
      proposals, review: review || null, picked,
      // **按段记**被挡原因：只挡这一段，别的段照常复用（旧字段保留给旧读端）。
      rejected: rejectedNow,
      rejectedAt: nowIso(), rejectedPhase: phase,
      rejectedSegment: Number(segment), rejectedIssues: issues.slice(0, 8),
    }).catch(() => {});
    // **程序自动记台账**（用户 2026-11-09）：不靠总控记得写；同一类原因用 fingerprint 归并并累加复发次数。
    //   为什么数字要归一成 `#`：`第 6 镜白屏 / 第 7 镜白屏` 是同一类坑，应该合并计数，而不是记成两条。
    for (const one of (Array.isArray(issues) ? issues : []).slice(0, 8)) {
      const text = String(one || "").trim();
      if (!text) continue;
      const fpText = text.replace(/\d+(?:\.\d+)?/g, "#").replace(/\s+/g, " ").trim().slice(0, 140);
      await logIssue(ctx.jobId, {
        kind: "agent",
        what: text.slice(0, 600),
        evidence: `场景「${scene}」第 ${segment} 段｜${phase}`,
        by: "previs:gate",
        scene, segment: Number(segment), phase,
        fingerprint: `previs-gate|${scene}|${Number(segment)}|${phase}|${fpText}`,
      }).catch(() => {});
    }
  };
  // **本段只有部分镜头机位解不出** → 整段按 camera-solve 拒收（用户 2026-11-18 实障）：
  //   以前把解不出的镜**静默剔掉**继续渲，等于这一段中间留个洞（少一镜/时间对不上），
  //   而且拒收记录不落盘 → 下一轮又复用同一份解不出的计划。现在按段落 rejected，原因喂回下一轮。
  if (solveFail.failedHere > 0 && !solveFail.allFailed) {
    const issues = solveFail.issues.length
      ? solveFail.issues
      : [`第 ${segment} 段有 ${solveFail.failedHere} 镜机位解不出（未记录具体原因）`];
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "camera-solve-reject",
      partial: true, failed: solveFail.failedHere, picked, issues: issues.slice(0, 8),
      note: `第 ${segment} 段有 ${solveFail.failedHere} 镜机位解不出：整段拒收（不静默剔镜留洞），下一次只重写这一块`,
    }).catch(() => {});
    await saveRejected("camera-solve", issues);
    return {
      ok: false, scene, segment, proposals, review, picked, cameraSolveIssues: issues,
      error: `第 ${segment} 段有 ${solveFail.failedHere} 镜的机位解不出（${issues.slice(0, 3).join("；")}）——`
        + "程序不改坐标、也不静默剔掉这几镜（那样这一段会少镜/时间对不上）："
        + (shotlistMode
          ? "请补 space.json（房间边界/体量盒）或核对走位后重跑；确实拍不出来的镜，请在 shotlist 里改景别/主体后重跑。"
          : "按内容/景别先调整，或补 space.json（房间边界/体量盒）后重排这一段。"),
    };
  }
  // **本段所有镜头机位都解不出** → 按现有失败路径如实返回（用户 2026-11-16）：
  //   不静默丢整段、不编坐标；原因（哪条几何约束挡住的）已随镜头记进 bad，下一次定点重排会把材料喂回分镜师。
  if (solveFail.allFailed) {
    const issues = solveFail.issues.length ? solveFail.issues : ["本段所有镜头的机位都解不出（space.json/走位信息不足）"];
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "camera-solve-reject",
      picked, issues: issues.slice(0, 8),
    }).catch(() => {});
    await saveRejected("camera-solve-reject", issues);
    return {
      ok: false, scene, segment, proposals, review, cameraSolveIssues: issues,
      error: `第 ${segment} 段所有镜头的机位都解不出（${issues.slice(0, 3).join("；")}）——`
        + (shotlistMode
          // shotlist 定稿：**不许反过来让机位改内容**——如实报冲突，内容/景别再由人决定要不要改。
          ? "本段镜头内容来自已定稿的 shotlist（程序不改内容、不硬编坐标）：请补 space.json（房间边界/体量盒）或核对走位后重跑；"
            + "确实拍不出来的镜，请在 shotlist 里改景别/主体后重跑。"
          : "不改坐标、不硬编：按内容/景别先调整，或补 space.json（房间边界/体量盒）后重排这一段。"),
    };
  }
  // **shotlist 模式不否决内容**（用户 2026-11-16）：镜头内容已定稿，机位/重复问题只如实记日志，
  //   不退回"重排这一段"（退回去也只能改内容——那正是用户不许的）。真拍不对的已在 ⑥.6 记冲突。
  if (variety.blocking.length && args.autoPick === true && !shotlistMode) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-variety-reject",
      picked, issues: variety.blocking,
    }).catch(() => {});
    await saveRejected("shot-variety-reject", variety.blocking);
    return {
      ok: false, scene, segment, proposals, review, varietyIssues: variety.blocking, varietyRepeated: variety.repeated,
      error: `镜头方案里有机位重复（${variety.blocking.slice(0, 4).join("；")}）——连续两镜用同一机位/焦段，中间没有切镜变化。`
        + `下一次会自动只重写第 ${segment} 段这一块（其余段沿用），并把这条原因喂给分镜师；不用整场重排。`,
    };
  }
  if (shotlistMode && variety.blocking.length) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-variety-warn",
      picked, issues: variety.blocking,
      note: "镜头内容已定稿（shotlist）：机位重复只记提醒，不改内容、不退回重排",
    }).catch(() => {});
  }
  // **镜头可读性**（用户 2026-11-06：「大部分不知道在拍什么」）：机位在体量内部 / 画面里没人 / 整段全是特写
  //   → 自动拍板拒收，要求 replan。这三条都是结构事实，不判内容。
  // 注：这一条**只在自动拍板时**生效（人给的 --pick 可能就是要一个很紧的特写，不替他判）。
  //   但下面的「走位物理做不到 / 跨块接不上」**不管谁拍板都拦**（用户 2026-11-07：不能穿物体）。
  if (pickedProposal) {
    const sp = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
    const boxes0 = solidSpaceBoxes(sp.ok && Array.isArray(sp.data?.boxes) ? sp.data.boxes : []);
    const thisBlock = (Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [])
      .find((b) => Number(b.index) === Number(segment));
    const legibility = (args.autoPick === true && thisBlock && !shotlistMode) ? shotLegibilityIssues(thisBlock, boxes0, overviewCam) : [];
    if (legibility.length) {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-legibility-reject",
        picked, issues: legibility,
      }).catch(() => {});
      await saveRejected("shot-legibility-reject", legibility);
      return {
        ok: false, scene, segment, proposals, review, legibilityIssues: legibility,
        error: `镜头画面读不懂（${legibility.slice(0, 4).join("；")}）。`
          + `下一次会自动只重写第 ${segment} 段这一块（其余段沿用），并把这条原因喂给分镜师；不用整场重排。`,
      };
    }
    // **走位连续性硬闸门**（用户 2026-11-06：「一会正着躺一会倒着躺」）：跨块朝向掉头 / 姿态跳变 / 瞬移。
    //   以前只在走位师那一层重试 3 轮，失败就"记一笔继续"——那段预演照样渲出来。
    //   现在这一步也拦：没接上就直接拒收，让走位师重写这一块。
    if (thisBlock) {
      const blocks = Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [];
      // 上一块按**块序相邻**取（拆段后 12-1/12-2；不能拿 index-1）。
      const blockIndexes = blocks.map((b) => Number(b?.index)).filter((x) => Number.isFinite(x)).sort((a, b) => a - b);
      const segAt = blockIndexes.indexOf(Number(segment));
      const prevIndex = segAt > 0 ? blockIndexes[segAt - 1] : null;
      const prevBlock = prevIndex !== null ? blocks.find((b) => Number(b.index) === prevIndex) : null;
      const endPoseOf = (blk) => {
        const out = {};
        for (const a of (Array.isArray(blk?.blocking) ? blk.blocking : [])) {
          const k = (Array.isArray(a?.keys) ? a.keys : [])[(a.keys || []).length - 1];
          if (k) out[a.occupant] = { pos: k.pos, heading: k.heading, action: k.action, anchor: k.anchor ?? null };
        }
        return Object.keys(out).length ? out : null;
      };
      const prevPose = prevBlock ? endPoseOf(prevBlock) : null;
      // **确定性连续性修复先跑**（用户 2026-11-29）：把本块起点接上上一块终点（A12）、保持帧合并（A14）、
      //   换姿势时长（A11）、静止滑步（A8）、一前一后（A5）、原地走（A13）。修不动的仍由下面的连续性/物理闸门如实拒收。
      {
        const ev = await segmentEvidence(ctx.jobId, segment);
        const spaceRes = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
        const prevEnd = {};
        for (const [who, k] of Object.entries(prevPose || {})) {
          if (Array.isArray(k?.pos)) {
            prevEnd[who] = { pos: k.pos.map(Number), anchor: k.anchor && typeof k.anchor === "object" ? { ...k.anchor } : null };
          }
        }
        const rep = repairBlockingPositions(
          thisBlock.blocking || [],
          { boxes: spaceRes.ok ? spaceRes.data : {}, cameras, people: occupants },
          { segment: Number(segment), prevEnd, walkBySegment: { [segment]: ev.walk }, dialogueBySegment: { [segment]: ev.dialogue } },
        );
        if (rep.repaired.length) {
          thisBlock.blocking = rep.block;
          for (const r of rep.repaired) {
            await logEvent(ctx.jobId, {
              type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "positions-repaired",
              actor: r.actor, t: r.t, from: r.from, to: r.to, rule: r.rule, note: r.note || "",
            }).catch(() => {});
          }
        }
      }
      // 躲藏点跨段一致性（用户 2026-11-27 实障：第 8/9/10 段躲的位置各不相同）：
      //   连续两段都在躲（Crouch/Hide/蹲/躲）且本段首帧没标 jump 时，藏身点必须是同一件家具、水平差 ≤0.3m。
      //   原文没写"换地方躲"就不许换——这是结构事实（动作名 + anchor + 坐标），不是内容判断。
      const hideAnchorIssues = [];
      {
        const isHide = (a) => /Crouch|Hide|蹲|躲/i.test(String(a || ""));
        if (prevPose) {
          for (const a of (Array.isArray(thisBlock.blocking) ? thisBlock.blocking : [])) {
            const who = String(a?.occupant || "").trim();
            const prev = prevPose[who];
            const first = (Array.isArray(a?.keys) ? a.keys : [])[0];
            if (!who || !prev || !first) continue;
            if (!isHide(prev.action) || !isHide(first.action)) continue;
            const pa = prev.anchor && typeof prev.anchor === "object" ? prev.anchor : null;
            const ca = first.anchor && typeof first.anchor === "object" ? first.anchor : null;
            const pbox = String(pa?.box || "").trim();
            const cbox = String(ca?.box || "").trim();
            const gap = Array.isArray(prev.pos) && Array.isArray(first.pos)
              ? Math.hypot(Number(first.pos[0]) - Number(prev.pos[0]), Number(first.pos[1]) - Number(prev.pos[1]))
              : 0;
            // 原文明确写了"换地方躲/被拽出来/离开"才允许换；`jump` 不能拿来绕过这条（用户 2026-11-27）。
            const allowMove = /换(个)?地方|挪(个)?位置|被拽|被拖|被拉|出来|离开|爬出/.test(String(first.why || ""));
            if (!allowMove && ((pbox && cbox && pbox !== cbox) || gap > 0.3)) {
              hideAnchorIssues.push(`${who} 的躲藏点与上一段不一致：上一段「${pbox || "未标"}」→ 本段「${cbox || "未标"}」，`
                + `水平差 ${gap.toFixed(2)}m——原文没写换地方躲时，连续段必须用同一个藏身点（同一个 anchor.box + 同一侧/同一 offset）`);
            }
          }
        }
      }
      // 同一场连续段**方向来回**（用户 2026-11-27："一会向前跑、一会又向后跑"）：
      //   两段净位移都 >1.5m 且方向近似相反（cos<-0.5），原文又没有转身/掉头/返回/追逃这类依据 → 拒收。
      const directionIssues = [];
      if (prevBlock && thisBlock) {
        const netOf = (blk, who) => {
          const a = (Array.isArray(blk?.blocking) ? blk.blocking : []).find((x) => String(x?.occupant || "").trim() === who);
          const ks = (Array.isArray(a?.keys) ? a.keys : []).slice().sort((x, y) => Number(x.t) - Number(y.t));
          if (ks.length < 2) return null;
          const p0 = ks[0]?.pos;
          const p1 = ks[ks.length - 1]?.pos;
          if (!Array.isArray(p0) || !Array.isArray(p1)) return null;
          return [Number(p1[0]) - Number(p0[0]), Number(p1[1]) - Number(p0[1])];
        };
        const whyTextOf = (blk) => (Array.isArray(blk?.blocking) ? blk.blocking : [])
          .flatMap((a) => (Array.isArray(a?.keys) ? a.keys : []).map((k) => String(k?.why || "")))
          .join(" ");
        const whyText = `${whyTextOf(prevBlock)} ${whyTextOf(thisBlock)}`;
        const allowTurn = /转身|回头|掉头|返回|往回|折返|拐|绕|追|逃|躲|退/.test(whyText);
        for (const a of (Array.isArray(thisBlock.blocking) ? thisBlock.blocking : [])) {
          const who = String(a?.occupant || "").trim();
          const vPrev = netOf(prevBlock, who);
          const vCur = netOf(thisBlock, who);
          if (!vPrev || !vCur) continue;
          const mPrev = Math.hypot(vPrev[0], vPrev[1]);
          const mCur = Math.hypot(vCur[0], vCur[1]);
          if (mPrev < 2.5 || mCur < 2.5) continue;
          const cos = (vPrev[0] * vCur[0] + vPrev[1] * vCur[1]) / (mPrev * mCur);
          if (cos < -0.8 && !allowTurn) {
            directionIssues.push(`${who} 上一段净位移 (${vPrev[0].toFixed(1)}, ${vPrev[1].toFixed(1)})m，本段却是 (${vCur[0].toFixed(1)}, ${vCur[1].toFixed(1)})m——方向相反且原文没写转身/返回/追逃；同一场里主运动方向必须连续`);
          }
        }
      }
      // 跨场连续（本场第一段、上一场 continuous）：第一帧必须在连通口 1.5m 内、朝向接上一段。
      const crossIssues = (carryIn && Number(segment) === Number(carryIn.toSegment))
        ? crossSceneIssues(thisBlock.blocking || [], carryIn, connectors)
        : [];
      const continuity = [
        ...(prevPose
          ? validateBlockingGeometry(thisBlock.blocking || [], [], { prevPose })
            .filter((s) => /跨块|瞬移|朝向|头脚|姿态/.test(String(s)))
          : []),
        ...hideAnchorIssues,
        ...directionIssues,
        ...crossIssues,
      ];
      if (continuity.length) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "blocking-continuity-reject",
          picked, issues: continuity,
        }).catch(() => {});
        await saveRejected("blocking-continuity-reject", continuity);
        return {
          ok: false, scene, segment, proposals, review, continuityIssues: continuity,
          error: `走位与上一段接不上（${continuity.slice(0, 4).join("；")}）。`
            + `下一次会自动只重写第 ${segment} 段这一块（其余段沿用），并把这条原因喂给分镜师；不用整场重排。`,
        };
      }
      // **物理上做不到的动作**（用户 2026-11-06：「飘起来 / 站在停尸床上 / 一帧从躺变站」）：
      //   走位师内部重试 3 轮后仍留着这种帧时（"保留错误最少的一版"），以前照样往下渲。
      //   这里在拍板后、渲染前再拦一次：只重写这一段这一块，并把具体哪一帧违反了哪条喂回去。
      const spaceForHard = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
      const hardBoxes = solidSpaceBoxes(spaceForHard.ok && Array.isArray(spaceForHard.data?.boxes) ? spaceForHard.data.boxes : []);
      // 切镜点（秒）：jump 只有落在这些点上才是"眼睛看不到过渡"的硬切。
      const cuts = [];
      {
        let acc = 0;
        for (const s of (Array.isArray(thisBlock.shots) ? thisBlock.shots : [])) {
          acc += Number(s?.frames) || 0;
          cuts.push(acc / FPS);
        }
      }
      // **走位嵌墙·落盘前兜底**（用户 2026-11-18 实障 job-a67671 第 7 段）：走位师连续 3 轮仍把人写进墙里，
      //   这一段就会被下面的物理闸门永久拒收。这里在派生镜头表之前做**纯几何**修复（只改 pos，不动动作/朝向/时间），
      //   每个被修的 key 记一条 positions-clamped；推不出去的（房间太窄）保持原样，由 hardBlockingIssues 如实报。
      {
        const fix = clampBlockingToBoxes(thisBlock.blocking || [], hardBoxes);
        if (fix.clamped.length) {
          thisBlock.blocking = fix.actors;
          for (const c of fix.clamped) {
            await logEvent(ctx.jobId, {
              type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "positions-clamped",
              actor: c.actor, t: c.t, from: c.from, to: c.to, box: c.box,
              note: `走位嵌墙：程序把 ${c.actor} t=${c.t}s 从 (${c.from.map((v) => Number(v).toFixed(2)).join(", ")}) 沿最近墙面推到 (${c.to.map((v) => Number(v).toFixed(2)).join(", ")})（原地未动动作/朝向/时间）`,
            }).catch(() => {});
          }
        }
      }
      // **路径穿模·落盘前兜底**（用户 2026-11-19 实障 job-5e46fb 第 11 段）：直线路径真的压过停尸床/货架时，
      //   走位师反复重写也改不动（它只会改坐标，不会插路点）→ 这一段被物理闸门永久拒收。这里做**纯几何**绕行：
      //   只插一个路点、起止点/起止时间/动作/朝向都不动；绕不过去就原样保留，交给下面的闸门如实报错。
      {
        const detour = detourBlockingPaths(thisBlock.blocking || [], hardBoxes);
        if (detour.detours.length) {
          thisBlock.blocking = detour.actors;
          for (const d of detour.detours) {
            await logEvent(ctx.jobId, {
              type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment,
              phase: d.ok ? "path-detoured" : "path-detour-failed",
              actor: d.actor, box: d.box, fromT: d.fromT, toT: d.toT, atT: d.atT, via: d.via, added: d.added,
              reason: d.reason || "",
              note: d.ok
                ? `路径绕行：${d.actor} 在 t=${d.fromT}s→${d.toT}s 直线上压过「${d.box}」，程序在体量外侧插路点 (${d.via.map((v) => Number(v).toFixed(2)).join(", ")})（t=${d.atT}s，多走 ${d.added}m；未动起止点/动作/朝向/起止时间）`
                : `路径绕行失败：${d.actor} 在 t=${d.fromT}s→${d.toT}s 压过「${d.box}」，${d.reason}——原样保留，交给闸门报错`,
            }).catch(() => {});
          }
        }
      }
      // **碰撞体积·落盘前兜底**（用户 2026-11-29）：走位师常把两个人写到同一坐标（白模里叠成一个人）、
      //   或把"走到哪"写成离镜头最近那排。这里在物理闸门之前跑**同一套**确定性修复：
      //   A5 一前一后 / A8 无依据位移拉平 / A10 同向位移合并（只生成一条动作）/ A11 换姿势时长 / A9 对话对视 / A7 绕行补点。
      //   修不动的仍由下面的物理闸门如实拒收（不伪造"已修好"）。
      {
        const ev = await segmentEvidence(ctx.jobId, segment);
        // 上一块（相邻段）的终点：A12 用它把本段起点接上（8/9/10 躲避位置不再跳）。
        const prevEnd = {};
        {
          const blocksP = Array.isArray(pickedProposal?.blocks) ? pickedProposal.blocks : [];
          const posOf = (n) => segs.findIndex((x) => Number(x.index) === Number(n));
          const cur = posOf(segment);
          const prevIndex = cur > 0 ? Number(segs[cur - 1]?.index) : null;
          const prevBlock = prevIndex == null ? null : blocksP.find((b) => Number(b?.index) === prevIndex);
          for (const a of (Array.isArray(prevBlock?.blocking) ? prevBlock.blocking : [])) {
            const who = String(a?.occupant || "").trim();
            const ks = Array.isArray(a?.keys) ? a.keys.filter((k) => Array.isArray(k?.pos)) : [];
            const last = ks[ks.length - 1];
            if (who && last) prevEnd[who] = { pos: last.pos.map(Number), anchor: last.anchor ? { ...last.anchor } : null };
          }
        }
        const rep = repairBlockingPositions(
          thisBlock.blocking || [],
          { boxes: hardBoxes, cameras, people: occupants },
          { segment, walkBySegment: { [segment]: ev.walk }, dialogueBySegment: { [segment]: ev.dialogue }, prevEnd },
        );
        if (rep.repaired.length) {
          thisBlock.blocking = rep.block;
          for (const r of rep.repaired) {
            await logEvent(ctx.jobId, {
              type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "positions-repaired",
              actor: r.actor, t: r.t, from: r.from, to: r.to, rule: r.rule, note: r.note || "",
            }).catch(() => {});
          }
        }
      }
      const hard = [
        // "贴着墙"（身体没进墙、只是甩手余量不足）只是提醒，不算物理上做不到——不进硬闸门。
        ...hardBlockingIssues(thisBlock.blocking || [], hardBoxes, { boundaries: cuts })
          .filter((s) => !/贴着墙/.test(String(s))),
        // 走路**穿过家具**、**超速瞬移**也是物理上做不到的（用户 2026-11-07：「2 秒从门口走到台边，等于凭空出现」）：
        //   走位师改不动时，"保留错误最少的一版"会带着穿模/瞬移直接往下渲，这里一并拦。
        //   注意：**人物贴得近**不在这里拦（那是"舒适余量"），但**真叠在一起**（中心距 < 0.6m，身体互相穿过）要拦；
        //   以前"互相穿过"四个字也命中"穿"字，把并排走 0.95m 直接判死（2026-11-19 第 11 段）。
        ...validateBlockingGeometry(thisBlock.blocking || [], hardBoxes)
          .filter((s) => /路径穿过|叠在一起|超速|瞬移|m\/s/.test(String(s))),
      ];
      if (hard.length) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "blocking-physical-reject",
          picked, issues: hard,
        }).catch(() => {});
        await saveRejected("blocking-physical-reject", hard);
        return {
          ok: false, scene, segment, proposals, review, blockingIssues: hard,
          error: `走位里有物理上做不到的动作（${hard.slice(0, 4).join("；")}）。`
            + `下一次会自动只重写第 ${segment} 段这一块（其余段沿用），并把这条原因喂给走位师；不用整场重排。`,
        };
      }
    }
  }
  const blockOf = (seg) => {
    if (!pickedProposal) return null;
    const blocks = Array.isArray(pickedProposal.blocks) ? pickedProposal.blocks : [];
    return blocks.find((b) => String(b.segId) === String(seg.segId))
      || blocks.find((b) => Number(b.index) === Number(seg.index)) || null;
  };
  // **单镜超过 H3 单条上限（15 秒＝360 帧）→ 确定性拆镜**（用户 2026-11-18 实障）：
  //   以前这里只报"请拆成多个镜头后重排"，可模型每一轮都可能再写一条长镜 → 永远渲不出来。
  //   现在按帧网格在**镜头边界**切开（内容字段原样保留、总帧数守恒），拆完再派生镜头表；
  //   连拆都表达不了（帧数非法）才如实失败。
  let shotSplit = null;
  {
    const segBlock = blockOf(thisSeg);
    if (segBlock && Array.isArray(segBlock.shots)) {
      const sp = splitOverlongShots(segBlock.shots);
      if (!sp.ok) {
        const issues = [sp.error || `第 ${segment} 段有镜头超过 15 秒且无法拆分`];
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-duration-reject",
          ok: false, issues,
        }).catch(() => {});
        await saveRejected("shot-duration", issues);
        return {
          ok: false, scene, segment, proposals, review, picked, issues,
          error: `${issues[0]}——程序不改内容、也不硬塞，请把这一镜拆成多镜后重排这一段。`,
        };
      }
      if (sp.splits.length) {
        segBlock.shots = sp.shots;
        shotSplit = sp.splits;
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-duration-split",
          splits: sp.splits,
          note: `单镜超过 15 秒（${MAX_SHOT_FRAMES} 帧）：按帧上限确定性拆成多镜（内容字段保留、总帧数守恒），切点落在镜头边界`,
        }).catch(() => {});
      }
    }
  }
  const name = safeName(`seg${segment}-${estSeconds}s`, `seg${segment}`);
  const manifestRel = `scene3d/${key}/shots-${segment}.json`;

  // ⑦ 派生：拍板那套 → 本场**每一段**的 `shots-<n>.json`（同一份计划切出来的，跨段连续性就落在这里）。
  //   下游（预演视频 / 出片提示词 / 出片）仍按段读派生表，一行不用改。
  const derived = [];
  if (pickedProposal) {
    // 视锥盘点要用空间体量（space.json 由**用户给的参考图**建模；这里只当几何输入，不当内容判断）。
    const spaceRes = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
    const spaceBoxes = solidSpaceBoxes(spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : []);
    for (const seg of segs) {
      const block = blockOf(seg);
      if (!block) continue;   // 某块没产出：如实跳过（不造一块出来）
      const manifest = deriveSegmentManifest({
        scene, seg, block, camIds, picked, review, planAt, spaceBoxes, heads,
        subjects: actorSubjects(block.blocking),
      });
      const check = validateShotsManifest(manifest, { cameraIds: camIds, requireShots: true });
      if (!check.ok) {
        if (seg.index === segment) {
          await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "fail", ok: false, issues: check.errors });
          return { ok: false, scene, segment, error: `第 ${segment} 段镜头表结构校验未过：${check.errors.join("；")}`, issues: check.errors, proposals, review };
        }
        continue;
      }
      // **内容没变就不重写**（用户 2026-10-25："只是受到影响的下游产物"）：
      //   整场重排会为每一段重新派生 shots-<n>，若这一段的镜头/走位/几何可见逐字没变，
      //   重写只会把 mtime 顶新 → 下游（预演/提示词/草稿/正片）跟着白重出一遍。
      const sameAsPrev = await (async () => {
        const prev = await readState(ctx.jobId, `scene3d/${key}/shots-${seg.index}.json`).catch(() => ({ ok: false }));
        if (!prev.ok) return false;
        // **at/planAt 是每次派生都会刷新的时间戳，不参与“内容变没变”**（用户 2026-11-11 实障：
        //   上次比较只清 planAt，段内 at 每次不同 → sameAsPrev 永远 false → 每次 prepare 都重写全场 shots，
        //   下游提示词/预演/草稿/正片跟着全判旧）。这里递归剔除纯时间戳字段。
        const strip = (v) => (Array.isArray(v)
          ? v.map(strip)
          : (v && typeof v === "object"
            ? Object.fromEntries(Object.entries(v)
              .filter(([k]) => k !== "at" && k !== "planAt")
              .map(([k, x]) => [k, strip(x)]))
            : v));
        const norm = (doc) => JSON.stringify(strip(doc));
        return norm(prev.data) === norm(manifest);
      })();
      if (sameAsPrev) {
        derived.push({ segment: seg.index, shots: block.shots.length, frames: totalFrames(block.shots), blockingActors: (block.blocking || []).length, unchanged: true });
        continue;
      }
      await writeState(ctx.jobId, `scene3d/${key}/shots-${seg.index}.json`, manifest);
      derived.push({ segment: seg.index, shots: block.shots.length, frames: totalFrames(block.shots), blockingActors: (block.blocking || []).length });
    }
  }

  // **镜头重复自检**（B3）：拍板那套整场扫一遍，重复/全固定机位如实记出来（不改镜头）。
  const repetition = pickedProposal ? shotRepetitionWarnings(segs, pickedProposal.blocks || []) : [];
  if (repetition.length) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shots-repetition",
      count: repetition.length, warnings: repetition.slice(0, 12),
      note: "拍板方案的镜头有重复（同机位同焦段/整段固定机位）——如实记，交给评审或人决定要不要重排",
    }).catch(() => {});
  }

  // 整场计划落盘（含拍板序号与派生结果）。没拍板时也落盘：候选只作记录，不动已派生的段表。
  //   被挡记录**按段保留**：这次通过闸门的那一段删掉，别的段的旧挡回记录继续留着（它们各自轮到再修）。
  const keptRejected = { ...rejectedMap };
  if (rebuiltIndexes === null) for (const k of Object.keys(keptRejected)) delete keptRejected[k];
  delete keptRejected[Number(segment)];
  await writeState(ctx.jobId, planRel, {
    scene, at: planAt || nowIso(), signature, sigVersion: SHOT_PLAN_SIG_VERSION,
    gateVersion: SHOT_GATE_VERSION, locksSig: locksSigGlobal, modelSig,
    blockLocksSig: nextBlockLocksSig(),
    blockSigs: currentBlockSigs(),
    segments: segs.map((s) => ({ index: s.index, segId: s.segId, startUnit: s.startUnit, endUnit: s.endUnit, estSeconds: s.estSeconds, title: s.title, scene: s.scene })),
    proposals, review: review || null,
    // `--replan` 是"重新出方案"，旧拍板不能自动沿用（否则文件里写着 picked=1，看起来像已经拍板）；
    //   普通重跑（没重排）才保留旧拍板，避免"看一眼就丢拍板结果"。
    picked: picked == null ? (args.replan === true ? null : (planDoc?.picked ?? null)) : picked,
    style: style || null, derived,
    repetition,
    rejected: keptRejected,
  });

  const thisBlock = blockOf(thisSeg);
  if (!thisBlock) {
    // 没拍板 / 本块没产出：如实返回，不渲（也不覆盖旧的派生表）。
    return {
      ok: true, scene, segment, cameras: camIds, proposals, review, picked,
      shots: [], blocking: [], manifestRel: "", planRel, planAt, failed, render: null,
      keptExisting: picked == null, derived, repetition,
      summary: picked == null
        ? `「${scene}」整场镜头方案已出 ${proposals.length} 套（评审${review && !review.error && Number.isInteger(Number(review.recommended)) ? `推荐第 ${review.recommended} 套` : "没给推荐"}）：还没有拍板，**不渲**。`
        : `拍板用第 ${picked} 套，但第 ${segment} 段那一块没有产出（如实说明，不造）`,
    };
  }
  // **只渲机位解出来的镜头**（用户 2026-11-16）：求解失败的镜头已记进 shots.bad；
  //   部分镜解不出的情况已在上面整段拒收（不静默剔镜），这里是兜底过滤。
  const pickedShots = (Array.isArray(thisBlock.shots) ? thisBlock.shots : []).filter((s) => !s?.solveError);
  const pickedBlocking = Array.isArray(thisBlock.blocking) ? thisBlock.blocking : [];
  // 计划里的镜头本身没有 cast（cast 是派生 shots-<n>.json 时写的）；渲染前按同一规则补上，
  //   渲染器只认这一份 cast（缺 cast 会报错，所以这里不能漏）。
  const pickedShotsWithCast = withShotCast(pickedShots, thisBlock);
  // 整段 cast 并集：一次渲一段的路径（整段兜底渲染 / 参考机位监看）用它，段外登记角色整段隐藏。
  const pickedCast = unionCast(pickedShots, thisBlock);
  const pickedHidden = hiddenByCast(occupants, thisBlock, pickedCast);
  // **预演开始前**跑一遍走位几何校验（藏身点 / 瞬移 / 跨场转移 / 终点出口）。
  //   有问题就明确失败并列出全部问题；不改数据、不静默放过（settings.previs.blockingCheck="warn" 只记录）。
  const blockingGate = await checkBlockingForJob(ctx.jobId, { scene, key, segment });
  // **几何修复必须落盘**（用户 2026-11-24 实障）：以前 A1–A4 只改校验用的内存副本，
  //   日志写"已挪到 (-1.9,1.7)"，盘上/白模/位置图仍是旧坐标 → 人和人叠在一起、人进家具。
  //   只有闸门最终通过时才写回（避免把越修越错的中间态写进产物）；修复是幂等的，修好后再跑不会再改。
  if (blockingGate.ok && Array.isArray(blockingGate.fixedBlocks) && blockingGate.fixedBlocks.length) {
    const fix = blockingGate.fixedBlocks.find((x) => Number(x.segment) === Number(segment));
    const actors = Array.isArray(fix?.block?.blocking) ? fix.block.blocking : null;
    if (actors) {
      // 修复后的走位必须**同时**用于本次渲染（以前只写回 shots-<n>.json，白模仍拿计划里的旧坐标渲）。
      thisBlock.blocking = actors;
      const shotsRelNow = `scene3d/${key}/shots-${segment}.json`;
      const doc = await readState(ctx.jobId, shotsRelNow).catch(() => ({ ok: false }));
      if (doc.ok && doc.data) {
        doc.data.blocking = { ...(doc.data.blocking || {}), actors };
        doc.data.positionRepairedAt = new Date().toISOString();
        await writeState(ctx.jobId, shotsRelNow, doc.data).catch(() => {});
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "positions-persisted",
          note: `走位几何修复已写回 shots-${segment}.json（白模/位置图/预演从此用同一份坐标）`,
        }).catch(() => {});
      }
    }
  }
  if (!blockingGate.ok) {
    // **走位几何校验不过 → 必须落盘"这一段被挡回"**（用户 2026-11-18 实障）：
    //   以前只 return 不写 rejected，下一轮 planFresh 认为计划还好 → 原样复用同一份坏走位，连败 9 次。
    const rawIssues = Array.isArray(blockingGate.issues) ? blockingGate.issues : [];
    const issues = rawIssues.map((x) => (typeof x === "string"
      ? x
      : String(x?.message || x?.code || JSON.stringify(x)))).filter(Boolean);
    if (!issues.length) issues.push(String(blockingGate.error || `第 ${segment} 段走位几何校验未通过`));
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "blocking-check-reject",
      ok: false, issues: issues.slice(0, 8), stats: blockingGate.stats || null,
      note: `走位几何校验未通过（${blockingGate.mode || "fail"}）：这一段已记入 rejected，下一轮强制重写这一块`,
    }).catch(() => {});
    await saveRejected("blocking-check", issues);
    return {
      ok: false, scene, segment, planRel, proposals, review, picked, derived,
      blockingIssues: blockingGate.issues, rejectedPhase: "blocking-check",
      error: blockingGate.error,
    };
  }
  // ⑧ （可选）渲视频：**按镜渲、按段拼**（用户 2026-10-24 定）；ffmpeg 不可用时如实回退整段渲。
  let render = null;
  // 每一段渲出来的镜头片段（按段号存）——最后要把**整场**按顺序拼成一条场景预演视频
  //   （用户 2026-10-25 定：预演的单位是"整个场景"，H3 再按镜/按段去切）。
  const segClips = new Map();
  if (args.render) {
    // 拆镜已在派生镜头表之前完成；这里只做兜底（拆完仍超上限＝帧数非法，如实失败）。
    const badDur = pickedShots
      .map((s, i) => ({ no: i + 1, sec: (Number(s?.frames) || 0) / FPS }))
      .filter((x) => !(x.sec > 0 && x.sec <= 15 + 1e-6));
    if (badDur.length) {
      const detail = badDur.map((x) => `第 ${x.no} 镜 ${x.sec.toFixed(2)} 秒`).join("、");
      return {
        ok: false, scene, segment, planRel, proposals, review, picked,
        error: `${detail} 超过 H3 单条上限 15 秒（按帧上限拆分后仍超，帧数不合法）——如实失败，不硬塞`,
      };
    }
    // 如实提示：这一段里有哪些运镜下游暂时拍不出来（当前闭集内都已实现 → 一般不会触发）。
    const unsupported = [...new Set(pickedShots.map((s) => s.move).filter((m) => !DOWNSTREAM_MOVES.includes(m)))];
    // 后段才出现的物件（space.json 里写了 appearSegment）：比本段晚 → 本段整段隐藏。
    const spaceRes = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
    const hiddenBoxes = (spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [])
      .filter((b) => Number(b?.appearSegment) > segment)
      .map((b) => String(b?.name || "")).filter(Boolean);
    try {
      const clipRes = await ensureShotClips({
        jobId: ctx.jobId, scene, key, seg: thisSeg, block: thisBlock, shots: pickedShotsWithCast,
        occupants, planAtMs: Date.parse(planAt) || 0, size: [608, 352], hiddenBoxes,
      });
      // **固定参考机位全程监看**（附加产物，失败不影响本段）：一段一条，cam-ref 不动、覆盖整段。
      let overviewRel = "";
      try {
        overviewRel = await renderOverviewClip(ctx, {
          scene, key, seg: thisSeg, block: thisBlock, cam: overviewCam,
          cast: pickedCast, hiddenActors: pickedHidden,
        });
        if (overviewRel) {
          await logEvent(ctx.jobId, {
            type: "previs", scene, segment, phase: "overview-done", rel: overviewRel,
            note: "固定参考机位全程监看已出（核对走位用，不是交付镜头）",
          }).catch(() => {});
        }
      } catch (error) {
        await logEvent(ctx.jobId, {
          type: "previs", scene, segment, phase: "overview-fail",
          error: String(error?.message || error).slice(0, 300),
        }).catch(() => {});
      }
      // **渲完的画面自检**（用户 2026-11-06）：计划层的判据再严，也不等于画面里有东西。
      //   这里把真正渲出来的每一镜读一遍像素：纯色帧（标准差<4）超过 25% 就判这一镜是白屏。
      const flatShots = [];
      for (let i = 0; i < clipRes.clips.length; i += 1) {
        const rel = clipRes.clips[i];
        if (!rel) continue;
        try {
          const q = await measureFlatVideo(stateFile(ctx.jobId, rel));
          if (q.flatRatio > 0.25) flatShots.push({ shot: i + 1, pct: Math.round(q.flatRatio * 100), runs: q.flatRuns.slice(0, 2) });
        } catch { /* 量不了不拦：ffmpeg 出问题不该把已经渲好的结果判死 */ }
      }
      if (flatShots.length) {
        const msg = flatShots.map((f) => `第 ${segment} 段第 ${f.shot} 镜 ${f.pct}% 的帧是纯色/白屏（${f.runs.map((r) => `${r.start.toFixed(1)}–${r.end.toFixed(1)}s`).join("、")}）`);
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "blank-clips-reject", flatShots,
        }).catch(() => {});
        // 把这一段标成"被挡回"：下一轮 previs:shots 会只重写这一段（其余段沿用），
        //   并把"哪一镜、哪几秒是白屏"喂给分镜师——不是原样再渲一次。
        await saveRejected("blank-clips-reject", msg).catch(() => {});
        // 旧的本段预演视频要删掉：留着会让下游以为"本段已经有预演视频"而继续用白屏那条。
        await fs.rm(stateFile(ctx.jobId, `scene3d/${key}/video/${name}.mp4`), { force: true }).catch(() => {});
        return {
          ok: false, scene, segment, proposals, review, picked, flatShots,
          error: `${msg.join("；")}。画面里没有人也没有陈设 → 这一段镜头重排（下一次只重写这一段）。`,
        };
      } else {
        const outRel = `scene3d/${key}/video/${name}.mp4`;
        const concat = await concatShotClips({ jobId: ctx.jobId, key, clips: clipRes.clips, outRel, name });
        segClips.set(Number(segment), clipRes.clips);
        render = {
          ok: true, videoRel: outRel, warnings: [],
          blocking: null,
          unsupportedMoves: unsupported,
          shotClips: { count: clipRes.clips.length, rendered: clipRes.rendered, reused: clipRes.reused, hiddenBoxes: hiddenBoxes.length },
          bytes: concat.bytes,
        };
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-clips-done",
          clips: clipRes.clips.length, rendered: clipRes.rendered, reused: clipRes.reused, hiddenBoxes: hiddenBoxes.length,
        }).catch(() => {});
      }
    } catch (clipError) {
      // 回退：整段一条（旧行为）。如实记原因，不假装按镜渲成功。
      // **取消后不许再回退**（用户 2026-11-30：取消后还去跑整段兜底渲染，界面一直"运行中"）。
      if (clipError?.name === "AbortError" || isJobCanceled(ctx.jobId)) {
        throw (clipError?.name === "AbortError"
          ? clipError
          : Object.assign(new Error("已取消"), { name: "AbortError" }));
      }
      // **真原因在子进程 stderr**（`[预演视频] 失败：…`）；execFile 的 message 只有 "Command failed" 前缀，
      //   以前只截 message 300 字 → 真因全丢、事后无法定位（2026-10-27 事故）。这里把 stderr 里那一行也提出来。
      const errText = String(clipError?.err || "");
      const failLine = errText.split("\n").reverse().find((l) => l.includes("[预演视频] 失败")) || "";
      const clipReason = (failLine.replace(/^.*\[预演视频\]\s*失败[：:]\s*/, "").trim()
        || String(clipError?.message || clipError)).slice(0, 300);
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "shot-clips-fallback", ok: false, error: clipReason,
        stderrTail: errText.slice(-800),
        note: "按镜渲/拼接失败 → 回退整段渲染（产物仍是这一段一条 mp4）",
      }).catch(() => {});
      try {
        // 整段兜底：带上"整段 cast 之外的人"（--hide-actors）+ 整段 cast（环境变量），否则回退时全员出现。
        const r = await renderShots(ctx.jobId, scene, stateFile(ctx.jobId, manifestRel), pickedBlocking.length > 0, pickedHidden, pickedCast);
        const vj = await readState(ctx.jobId, `scene3d/${key}/video.json`);
        render = {
          ok: true,
          videoRel: `scene3d/${key}/video/${name}.mp4`,
          warnings: vj.ok && Array.isArray(vj.data?.warnings) ? vj.data.warnings : [],
          blocking: vj.ok ? (vj.data?.blocking || null) : null,
          unsupportedMoves: unsupported,
          stdoutTail: r.stdout.slice(-1200),
          clipFallback: clipReason,
        };
      } catch (error) {
        // 真原因在子进程的 stderr 里（`[预演视频] 失败：…`）；execFile 的 message 只有 Command failed。
        const errText = String(error?.err || "");
        const line = errText.split("\n").reverse().find((l) => l.includes("[预演视频] 失败")) || "";
        const reason = line.replace(/^.*\[预演视频\]\s*失败[：:]\s*/, "").trim() || String(error?.message || error);
        await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "render-fail", ok: false, error: reason, stderrTail: errText.slice(-800) });
        return { ok: false, scene, segment, manifestRel, planRel, proposals, review, picked, error: `拍板已定，但渲视频失败：${reason}` };
      }
    }
  }

  // ⑨ 整场补齐（用户 2026-10-24 定）：预演**不受 H3 时长限制**，同一份镜头计划里其它段的镜头也一并渲好、拼好；
  //   各段准备时直接复用（片段按 plan.at 缓存，计划没变就不再渲）。失败只记录，不影响本段已经渲好的结果。
  if (args.render && args.renderAll !== false) {
    const planAtMs = Date.parse(planAt) || 0;
    const spaceRes = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
    const boxes = spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [];
    for (const seg of segs) {
      if (seg.index === segment) continue;
      if (isJobCanceled(ctx.jobId)) { await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTS_AGENT, scene, phase: "scene-fill-cancelled", note: "已取消：停止整场补齐" }).catch(() => {}); break; }
      const block = blockOf(seg);
      if (!block) continue;
      const hiddenBoxes = boxes.filter((b) => Number(b?.appearSegment) > seg.index).map((b) => String(b?.name || "")).filter(Boolean);
      try {
        const clipRes = await ensureShotClips({
          jobId: ctx.jobId, scene, key, seg, block, shots: withShotCast(block.shots, block),
          occupants, planAtMs, size: [608, 352], hiddenBoxes,
        });
        const segName = safeName(`seg${seg.index}-${seg.estSeconds}s`, `seg${seg.index}`);
        await concatShotClips({
          jobId: ctx.jobId, key, clips: clipRes.clips,
          outRel: `scene3d/${key}/video/${segName}.mp4`, name: segName,
        });
        segClips.set(Number(seg.index), clipRes.clips);
      } catch (error) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment: seg.index, phase: "shot-clips-fallback", ok: false,
          error: String(error?.message || error).slice(0, 300),
          note: "整场补齐时这一段按镜渲/拼接失败（其它段不受影响，这一段准备时会再试）",
        }).catch(() => {});
      }
    }
  }

  // ⑩ **整场一条预演视频**（用户 2026-10-25 定：预演的单位是"整个场景"）：
  //   把各段镜头片段按「段序 → 段内镜序」拼成 `scene3d/<key>/video/scene-previs.mp4`；
  //   H3 出片仍按镜取片段（一镜一条），两者不冲突。缺段时如实标明缺哪几段，不假装整场完整。
  let sceneVideo = null;
  if (args.render) {
    const ordered = [];
    const missingSegments = [];
    for (const s of segs) {
      const clips = segClips.get(Number(s.index));
      if (Array.isArray(clips) && clips.length) ordered.push(...clips);
      else missingSegments.push(Number(s.index));
    }
    if (ordered.length) {
      try {
        const outRel = `scene3d/${key}/video/scene-previs.mp4`;
        const out = await concatShotClips({ jobId: ctx.jobId, key, clips: ordered, outRel, name: `${key}-scene` });
        sceneVideo = { ok: true, videoRel: outRel, clips: ordered.length, missingSegments, bytes: out.bytes };
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, phase: "scene-video-done",
          videoRel: outRel, clips: ordered.length, bytes: out.bytes, missingSegments,
          note: missingSegments.length
            ? `整场预演视频已拼（缺第 ${missingSegments.join("、")} 段：那几段还没渲出来）`
            : "整场预演视频已拼（按段序、段内镜序）",
        }).catch(() => {});
      } catch (error) {
        await logEvent(ctx.jobId, {
          type: "previs", agent: PREVIS_SHOTS_AGENT, scene, phase: "scene-video-fail", ok: false,
          error: String(error?.message || error).slice(0, 300),
        }).catch(() => {});
      }
      // **测试环节：功能记录**（用户 2026-11-05：「测试环节应该单独增加一个模型确认或者功能记录」）：
      //   只在**整场补齐（不缺段）**时触发一次——这就是"3D 预演可用"这个功能点的验收点；
      //   缺段时还只是半成品，不记（也不至于每段准备都烧一次调用）。
      //   记录员只写全局台账（data/_issues.ndjson），不拦流程、不改产物；放在 try 之后，记录失败不算视频失败。
      if (sceneVideo?.ok && !missingSegments.length) {
        const planSeconds = segs.reduce((a, s) => a + (Number(blockOf(s)?.estSeconds) || 0), 0);
        await recordTest(ctx.jobId, {
          feature: "3D 预演整场视频",
          scene,
          facts: [
            `产物：${sceneVideo.videoRel}（${(Number(sceneVideo.bytes || 0) / 1024 / 1024).toFixed(1)}MB）`,
            `段数 ${segs.length}；已拼镜头 ${ordered.length}；镜头表标称合计 ${planSeconds.toFixed(1)}s`,
            `镜头表：${planRel || "-"}${planAt ? ` @ ${planAt}` : ""}`,
            failed.length
              ? `本次渲染失败 ${failed.length} 段：${failed.map((f) => `第 ${f.index} 段 ${String(f.error || "").slice(0, 80)}`).join("；")}`
              : "本次渲染失败 0 段",
          ].join("\n"),
          ctx: { settings: ctx.settings, signal: ctx.signal, round: ctx.round },
          onceKey: `scene-video-${key}`,
        }).catch(() => null);
      }
    }
  }

  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_SHOTS_AGENT, scene, segment, phase: "done", ok: true,
    sceneSegments: segs.map((s) => s.index),
    proposals: proposals.map((p) => ({ index: p.index, blocks: (p.blocks || []).length, shots: (p.blocks || []).reduce((n, b) => n + b.shots.length, 0) })),
    failed: failed.map((f) => ({ index: f.index, error: f.error })),
    reviewRecommended: review && !review.error ? review.recommended : null,
    picked, manifest: manifestRel, plan: planRel, derived, rendered: Boolean(render), elapsedMs, style: style || null,
    // 镜头设计（shotlist）与视觉校验的如实结论：哪段用了定稿镜头设计、放宽了哪几镜、关键帧在哪。
    shotlist: shotlist ? { seg: segment, shots: shotlist.shots.length, signature: shotlistSig } : null,
    cameraVerify: {
      checked: verifyOut.checked, relaxed: verifyOut.relaxed.length, failed: verifyOut.failures.length,
      stills: verifyOut.stills.map((x) => x.file), stillsError: verifyOut.stillsError || "",
    },
    sceneVideo: sceneVideo ? { videoRel: sceneVideo.videoRel, clips: sceneVideo.clips, missingSegments: sceneVideo.missingSegments, bytes: sceneVideo.bytes } : null,
  });

  return {
    ok: true, scene, segment, cameras: camIds, proposals, review, picked, shots: pickedShots,
    blocking: pickedBlocking, manifestRel, planRel, planAt, derived, failed, render, sceneVideo,
    estSeconds, targetFrames, name, style: style || null, repetition, shotSplit,
    shotlist: shotlist ? { shots: shotlist.shots.length, signature: shotlistSig } : null,
    cameraVerify: verifyOut,
  };
}

// [conductor-fix 2026-11-18] 模块级判断：供外层日志分支调用（此前引用了未定义的名字）。
const __blocksOfTop = (p) => (Array.isArray(p?.blocks) ? p.blocks : []);
const __coversAllTop = (p, segs) => (Array.isArray(segs) ? segs : []).every((s) => __blocksOfTop(p).some((b) => (String(b?.segId || '') && String(b.segId) === String(s.segId || '')) || Number(b?.index) === Number(s.index)));
const __coversEveryBlockTop = (p, segs) => __blocksOfTop(p).length > 0 && __coversAllTop(p, segs);
