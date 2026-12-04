// 「镜头设计」（previs:shotlist，用户 2026-11-16 定：**先定每段每镜拍什么，再谈机位/白模**）
//
// 为什么要单独一步：以前「分镜」与「机位」混在一次调用里，三套方案并排时实际在比坐标，
//   "这一段要拍什么画面"被压成一句 why。现在把**内容层**单独落成 `segments/<n>/shotlist.json`：
//   景别 / 主体 / 主体在做什么 / 画面里要看到什么 / 切在哪 / 帧数 / 运镜 / 为什么这么拍。
//   **不写任何坐标**——机位由 lib/cameraSolve.js 在拍板后按内容 + 白模空间事实解出（解不出如实报冲突）。
//   这一步在白模之前跑：只需要原文/表演/参考图清单/空间的**文字**事实，不需要 Blender。
//
// 铁律：程序只判**形状**（字段/闭集/帧网格/不许坐标），内容归 agent；坏形状如实拒绝、不猜不补。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, safeName, segmentRel, parseSegIndex, isSegIndex, stateFile } from "./paths.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent } from "./log.js";
import { readState, readTextState, writeState } from "./state.js";
import { agentSkillNotes } from "./skills.js";
import { segmentAnchorFacts } from "./materials.js";
import { getSceneRegistry } from "./positions.js";
import { readSegmentRefs } from "./continuity.js";
import { assertSegmentWritable } from "./segmentLock.js";
import { SHOT_SIZES, normalizeShotSize } from "./cameraSolve.js";

export const PREVIS_SHOTLIST_AGENT = "previs:shotlist";
const PROMPT = path.join(PROMPTS_DIR, "agents", "previs.shotlist.txt");
const FPS = 24;
const MAX_SHOT_SECONDS = 15;
// 运镜闭集：与 previsShots 的下游告警、提示词共用同一套词（这里定义，previsShots 直接引用，避免第二份）。
export const SHOT_MOVES = ["none", "pushin", "pullout", "panleft", "panright"];
// 帧数网格：H3 的 length 是 `17g+5`（与 previsShots.frameGridTarget 同一口径）。
const GRID_G = 17;
const GRID_OFF = 5;

export function shotlistRel(n) {
  return segmentRel(n, "shotlist.json");
}

// 单镜帧数是否落在 17g+5 网格上（正整数、不超过单镜 15 秒）。
export function onFrameGrid(frames, fps = FPS) {
  const f = Number(frames);
  if (!Number.isInteger(f) || f < GRID_OFF) return false;
  if ((f - GRID_OFF) % GRID_G !== 0) return false;
  return f <= MAX_SHOT_SECONDS * fps;
}

const hasCoordKey = (s) => s && typeof s === "object"
  && ["pos", "lookAt", "lens", "cameraDef", "camera"].some((k) => Object.prototype.hasOwnProperty.call(s, k));

// **形状校验**（纯函数；只判形状，不判内容）：
//   shots[].no/frames/shotSize/subject/subjectAction/content/cutAt/move/why 必写；
//   shotSize 只认闭集；frames 必须在 17g+5 网格、单镜 ≤15s；move 只认闭集；**任何坐标字段都拒收**。
//   有任何一条不合法 → ok:false（整份拒绝，不猜不补）。
//   总帧数与段目标帧数的偏差只记 warning（结构事实），不因此拒收——分镜该给几镜是内容判断。
export function validateShotlist(raw, { seg = null, durationSeconds = 0, targetFrames = 0 } = {}) {
  const problems = [];
  const list = Array.isArray(raw?.shots) ? raw.shots : null;
  if (!list || !list.length) {
    return {
      ok: false,
      shotlist: null,
      problems: ["shots 不是非空数组（程序按固定形状校验：{ shots: [ { no, frames, shotSize, subject, subjectAction, content, cutAt, move, why } ] }）"],
      warnings: [],
    };
  }
  const shots = [];
  list.forEach((s, i) => {
    const at = `第 ${i + 1} 个镜头`;
    const bad = [];
    const no = Number(s?.no);
    const frames = Number(s?.frames);
    const shotSize = normalizeShotSize(s?.shotSize);
    const subject = String(s?.subject ?? "").trim();
    const subjectAction = String(s?.subjectAction ?? "").trim();
    const content = String(s?.content ?? "").trim();
    const cutAt = String(s?.cutAt ?? "").trim();
    const move = String(s?.move ?? "").trim().toLowerCase();
    const why = String(s?.why ?? "").trim();
    if (!Number.isInteger(no) || no < 1) bad.push(`no 必须是 ≥1 的整数（实际「${s?.no ?? ""}」）`);
    else if (no !== i + 1) bad.push(`no 必须按顺序连续（第 ${i + 1} 个应为 ${i + 1}，实际 ${no}）`);
    if (!onFrameGrid(frames)) {
      bad.push(`frames=${s?.frames ?? ""} 不在 H3 帧网格 17g+5 上（单镜 ≤${MAX_SHOT_SECONDS} 秒；例 22/39/56/73/90/107/124/141/158/175…）`);
    }
    if (!shotSize) bad.push(`shotSize「${s?.shotSize ?? ""}」不在闭集（只能是 ${SHOT_SIZES.join(" / ")}）`);
    if (!subject) bad.push("缺 subject（这一镜拍谁 / 拍哪件东西）");
    if (!subjectAction) bad.push("缺 subjectAction（主体在这一镜里正在做什么 / 朝哪）");
    if (!content) bad.push("缺 content（画面里要看到什么）");
    if (!cutAt) bad.push("缺 cutAt（切点：切在哪一刻）");
    if (!why) bad.push("缺 why（为什么这么拍，要能对上原文某一句）");
    if (!SHOT_MOVES.includes(move)) bad.push(`move「${s?.move ?? ""}」不在闭集（${SHOT_MOVES.join(" / ")}）`);
    if (hasCoordKey(s)) bad.push("不许写坐标（pos / lookAt / lens / cameraDef / camera 都不写，机位由程序解）");
    if (bad.length) {
      problems.push(...bad.map((x) => `${at}：${x}`));
      return;
    }
    const out = { no, frames, shotSize, subject, subjectAction, content, cutAt, move, why };
    if (move === "pushin" || move === "pullout") {
      out.amount = Math.max(0, Math.min(0.3, Number(s?.amount ?? 0.12) || 0));
    }
    shots.push(out);
  });
  if (problems.length) return { ok: false, shotlist: null, problems, warnings: [] };
  const warnings = [];
  const total = shots.reduce((n, s) => n + s.frames, 0);
  const want = Number(targetFrames) || 0;
  if (want > 0 && Math.abs(total - want) > Math.max(GRID_G, want * 0.3)) {
    warnings.push(`本段镜头合计 ${total} 帧，目标约 ${want} 帧（偏差 >30%；只记事实，不拒收）`);
  }
  const dur = Number(durationSeconds) || 0;
  if (dur > 0 && total > 0 && Math.abs(total / FPS - dur) > Math.max(2, dur * 0.4)) {
    warnings.push(`本段镜头合计 ${(total / FPS).toFixed(1)} 秒，段时长 ${dur} 秒（偏差较大；只记事实）`);
  }
  return {
    ok: true,
    shotlist: { seg: seg == null ? null : Number(seg), shots },
    problems: [],
    warnings,
  };
}

// 读 `segments/<n>/shotlist.json`（**读端唯一口径**）：文件不在＝{ok:false, exists:false}；
//   在但形状不合法＝{ok:false, exists:true, problems}（调用方按"没有 shotlist"走旧口径，并如实记日志）。
export async function readShotlist(jobId, n) {
  const rel = shotlistRel(n);
  const res = await readState(jobId, rel).catch(() => ({ ok: false }));
  if (!res.ok) return { ok: false, exists: false, rel, error: "还没有 shotlist.json（镜头设计未跑）" };
  const problems = [];
  if (res.data?.seg != null && Number(res.data.seg) !== Number(n)) {
    problems.push(`文件里的 seg=${res.data.seg} 与请求的第 ${n} 段不一致`);
  }
  const v = validateShotlist(res.data, { seg: n });
  if (problems.length || !v.ok) {
    return { ok: false, exists: true, rel, problems: [...problems, ...(v.problems || [])], error: [...problems, ...(v.problems || [])].join("；") };
  }
  return {
    ok: true, exists: true, rel,
    shotlist: {
      seg: Number(res.data?.seg) || Number(n),
      scene: String(res.data?.scene || ""),
      shots: v.shotlist.shots,
    },
    warnings: v.warnings,
  };
}

// 内容指纹（计划复用用）：shotlist 的**内容层**变了才需要重解机位/重派生。
export function shotlistSignature(shotlist) {
  const shots = Array.isArray(shotlist?.shots) ? shotlist.shots : [];
  return shots.map((s) => [
    Number(s?.frames) || 0, String(s?.shotSize || ""), String(s?.subject || ""),
    String(s?.subjectAction || ""), String(s?.content || ""), String(s?.cutAt || ""),
    String(s?.move || ""), s?.amount == null ? "" : Number(s.amount), String(s?.why || ""),
  ].join("|")).join("||");
}

// 空间的**文字事实**（不含坐标）：体量清单 + 尺寸 + 房间口径。
//   为什么要：镜头设计要判断"这一镜装不装得下整排台子/门/纵深"，但不需要知道机位/坐标。
function spaceTextFacts(spaceDoc, layoutDoc) {
  const pick = (doc) => (Array.isArray(doc?.boxes) ? doc.boxes : []);
  const all = [...pick(layoutDoc), ...pick(spaceDoc)];
  const seen = new Set();
  const lines = [];
  for (const b of all) {
    const name = String(b?.name || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const size = Array.isArray(b?.size) ? b.size.map(Number) : [];
    const dims = size.length === 3 && size.every(Number.isFinite)
      ? `｜约 ${size[0].toFixed(1)}×${size[1].toFixed(1)}×${size[2].toFixed(1)}m（宽×深×高）`
      : "";
    lines.push(`- ${name}${dims}`);
    if (lines.length >= 40) break;
  }
  const note = String(layoutDoc?.note || spaceDoc?.note || "").trim();
  if (!lines.length && !note) return "";
  return "【本场空间事实（文字口径；只用来判断这一镜装得下什么，**不含机位坐标**）】\n"
    + (note ? `房间口径：${note}\n` : "")
    + (lines.length ? lines.join("\n") : "")
    + "\n提示：全景/远景才装得下「整排台子、门、通道纵深」；中景只带得到身后一小片；特写只有局部。";
}

async function buildFacts(ctx, { seg, n, scene, key }) {
  const facts = [];
  const anchor = await segmentAnchorFacts(ctx.jobId, n);
  if (!anchor.ok) return { ok: false, error: anchor.error };
  facts.push(...anchor.facts);
  // 表演方案（已定稿）：镜头设计要贴着"这一段人怎么演"切镜。
  const acting = await readTextState(ctx.jobId, segmentRel(n, "acting.md")).catch(() => ({ ok: false }));
  if (acting.ok && String(acting.text || "").trim()) {
    facts.push(`【本段表演方案（已定稿；照它切镜，不要改表演）】\n${String(acting.text).trim()}`);
  } else {
    facts.push("【本段表演方案】还没有（按原文的动作与停顿分镜即可）。");
  }
  // 参考图清单（文字；图上没有的东西不要安排进画面）。
  const refs = await readSegmentRefs(ctx.jobId, n).catch(() => ({ ok: false, refs: [] }));
  if (refs.ok && refs.refs.length) {
    facts.push("【本段参考图清单（文字）】\n" + refs.refs.map((r) => `- ${r?.name || "?"}（${r?.type || "?"}）${r?.usage ? `：${r.usage}` : ""}`).join("\n")
      + "\n图上没有的东西不要安排进画面（当成画外）。");
  }
  // 空间文字事实（space.json / layout.json；**不读白模、不给坐标**）。
  const spaceDoc = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  const layoutDoc = await readState(ctx.jobId, `scene3d/${key}/layout.json`).catch(() => ({ ok: false }));
  const spaceText = spaceTextFacts(spaceDoc.ok ? spaceDoc.data : null, layoutDoc.ok ? layoutDoc.data : null);
  spaceText && facts.push(spaceText);
  if (!spaceText) facts.push("【本场空间事实】还没有空间清单（白模/布局未出）：按剧情写，别编具体陈设。");
  // 可用角色名（逐字用；机位求解要靠它在这段走位/站位里找到这个人）。
  const reg = await getSceneRegistry(ctx.jobId, scene).catch(() => null);
  const occupants = (reg?.slots || []).map((s) => String(s.occupant || "").trim()).filter(Boolean);
  if (occupants.length) {
    facts.push(`【可用角色名（subject 逐字用这里面的名字）】${[...new Set(occupants)].join("、")}`);
  }
  // 逐镜目标帧数锚（本段时长 → 17g+5）。
  const estSeconds = Number(seg.estSeconds) || 0;
  const want = Math.max(0, Math.round((estSeconds * FPS - GRID_OFF) / GRID_G)) * GRID_G + GRID_OFF;
  facts.push(`【本段】第 ${n} 段｜场景「${scene}」｜原文第 ${seg.startUnit}–${seg.endUnit} 句｜约 ${estSeconds} 秒 ≈ ${want} 帧`
    + "\n**只写这一段**：镜头不许跨到下一段；所有镜头合计帧数尽量贴近这个目标（每镜帧数必须在 17g+5 网格上）。");
  facts.push("【格式】只输出 JSON：{\"shots\":[{\"no\":1,\"frames\":72,\"shotSize\":\"中景\",\"subject\":\"…\",\"subjectAction\":\"…\",\"content\":\"…\",\"cutAt\":\"…\",\"move\":\"none\",\"why\":\"…\"}]}（不要解释、不要代码块、不要任何坐标）");
  return { ok: true, facts, estSeconds, targetFrames: want };
}

// 整场镜头设计（用户 2026-11-29）：「镜头设计不该一段一段单独设计，应该整场戏连续设计，然后拆分」。
//   一次调用覆盖本场所有「缺/旧」的段：程序把每段的锚/原文/表演/参考图/帧数目标拼成一份材料，
//   agent 输出 {"segments":[{seg,shots}]}，程序**逐段**校验形状后分别落 segments/<n>/shotlist.json。
//   失败如实返回（调用方回退到按段设计），不静默、不造内容。
export async function runSceneShotlist(args = {}, ctx) {
  const scene = String(args.scene || "").trim();
  if (!scene) {
    const error = "整场镜头设计需要 scene（场景名）";
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, ok: false, error });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, error };
  }
  const key = safeName(scene, "scene");
  const segsRes = await readState(ctx.jobId, "segments.json").catch(() => ({ ok: false }));
  const all = segsRes.ok && Array.isArray(segsRes.data?.segments) ? segsRes.data.segments : [];
  const inScene = all
    .filter((s) => String(s?.scene || "").trim() === scene && isSegIndex(parseSegIndex(s.index)))
    .sort((a, b) => Number(a.startUnit) - Number(b.startUnit));

  // 只设计"缺/旧"的段（有合法且新鲜的 shotlist 直接复用；已人工锁定的段不重写）。
  //   `args.segments`（数组）＝显式指定要重设计的段（人工复核/验证用），不再看新旧。
  const forced = Array.isArray(args.segments) ? args.segments.map(Number).filter(Number.isFinite) : null;
  const targets = [];
  for (const seg of inScene) {
    const n = parseSegIndex(seg.index);
    const acted = await readTextState(ctx.jobId, segmentRel(n, "acting.md")).catch(() => ({ ok: false }));
    if (!acted.ok || !String(acted.text || "").trim()) continue;   // 表演还没做，等下一轮
    if (forced) {
      if (forced.includes(Number(n))) targets.push(seg);
      continue;
    }
    const prev = await readShotlist(ctx.jobId, n);
    let stale = !prev.ok;
    if (!stale) {
      const st = await fs.stat(stateFile(ctx.jobId, shotlistRel(n))).catch(() => null);
      const bnd = await fs.stat(stateFile(ctx.jobId, segmentRel(n, "_bounds.json"))).catch(() => null);
      if (st && bnd && bnd.mtimeMs > st.mtimeMs + 1000) stale = true;
      const est = Number(seg.estSeconds) || 0;
      const frames = (prev.shotlist?.shots || []).reduce((s, x) => s + (Number(x?.frames) || 0), 0);
      if (est && frames && Math.abs(frames / FPS - est) > 1.5) stale = true;
    }
    if (stale) targets.push(seg);
  }
  if (!targets.length) {
    return { ok: true, scene, designed: 0, skipped: inScene.length, note: "本场没有缺/旧的镜头设计（都复用了）" };
  }

  const facts = [];
  // 空间事实/角色名只给一次（整场共用）。
  const spaceDoc = await readState(ctx.jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  const layoutDoc = await readState(ctx.jobId, `scene3d/${key}/layout.json`).catch(() => ({ ok: false }));
  const spaceText = spaceTextFacts(spaceDoc.ok ? spaceDoc.data : null, layoutDoc.ok ? layoutDoc.data : null);
  if (spaceText) facts.push(spaceText);
  const reg = await getSceneRegistry(ctx.jobId, scene).catch(() => null);
  const occupants = (reg?.slots || []).map((s) => String(s.occupant || "").trim()).filter(Boolean);
  if (occupants.length) facts.push(`【可用角色名（subject 逐字用这里面的名字）】${[...new Set(occupants)].join("、")}`);

  for (const seg of targets) {
    const n = parseSegIndex(seg.index);
    const anchor = await segmentAnchorFacts(ctx.jobId, n);
    if (!anchor.ok) {
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, ok: false, error: anchor.error });
      continue;
    }
    const acting = await readTextState(ctx.jobId, segmentRel(n, "acting.md")).catch(() => ({ ok: false }));
    const refs = await readSegmentRefs(ctx.jobId, n).catch(() => ({ ok: false, refs: [] }));
    const est = Number(seg.estSeconds) || 0;
    const want = Math.max(0, Math.round((est * FPS - GRID_OFF) / GRID_G)) * GRID_G + GRID_OFF;
    facts.push([
      `\n===== 第 ${n} 段｜原文第 ${seg.startUnit}–${seg.endUnit} 句｜约 ${est} 秒 ≈ ${want} 帧 =====`,
      anchor.anchor,
      anchor.facts.slice(1).join("\n"),
      `【第 ${n} 段表演方案（已定稿；照它切镜）】\n${String(acting.text || "").trim() || "（还没有表演方案：按原文分镜）"}`,
      refs.ok && refs.refs.length
        ? `【第 ${n} 段参考图清单】${refs.refs.map((r) => `${r?.name || "?"}（${r?.type || "?"}）`).join("、")}`
        : "",
    ].filter(Boolean).join("\n"));
  }
  facts.push([
    "【整场模式（重要）】这是**同一场戏的连续设计**：按段序一次排完，不要每段重新建立空间。",
    "· 只有**本场第一次进入的那一段**用全景/远景交代空间；后面的段直接从人物状态/正在发生的事切入。",
    "· 段与段之间保持**轴线、人物在画面哪一侧、景别节奏**的连续；上一段已经演过的动作，下一段不许再拍一遍。",
    "· 每一段只拍**它自己的原文**，镜头不许跨到下一段。",
    "· 每段镜头合计尽量贴近该段【目标帧数】；每镜帧数必须在 17g+5 网格上（22/39/56/73/90/107/124/141/158/175…）。",
    "【输出格式】只输出 JSON：{\"segments\":[{\"seg\":段号,\"shots\":[{\"no\":1,\"frames\":73,\"shotSize\":\"中景\",\"subject\":\"…\",\"subjectAction\":\"…\",\"content\":\"…\",\"cutAt\":\"…\",\"move\":\"none\",\"why\":\"…\"}]}]}",
    `必须覆盖这些段：${targets.map((s) => parseSegIndex(s.index)).join("、")}。不要解释、不要代码块、不要任何坐标。`,
  ].join("\n"));

  let prompt;
  try {
    prompt = await fs.readFile(PROMPT, "utf8");
  } catch (error) {
    const msg = `镜头设计提示词读取失败：${String(error?.message || error)}`;
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, scene, ok: false, error: msg });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, scene, error: msg };
  }
  const system = [prompt,
    "【本次是整场模式】同一次输出里给多段镜头设计；每段的 shots 规则、字段、帧网格与单段模式完全一致，按段拆分输出。",
    agentSkillNotes(PREVIS_SHOTLIST_AGENT)].filter(Boolean).join("\n\n");
  const runTag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  let lastError = "";
  let rawSegs = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const out = await askAgent(ctx.jobId, `${PREVIS_SHOTLIST_AGENT}:scene:${runTag}:${attempt}`, {
      newFacts: [...facts, ...(lastError ? [`【上一次被程序拒收，原因如下；按它改正后重交整份 JSON】\n${lastError}`] : [])],
      system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: [],
    });
    if (!out.ok) {
      lastError = `调用失败：${out.error || "未知原因"}`;
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, scene, attempt, phase: "call-fail", ok: false, error: out.error });
      continue;
    }
    let raw = null;
    try {
      raw = extractJson(String(out.data?.text || "").trim());
    } catch (error) {
      lastError = `输出不是合法 JSON：${error.message}`;
      continue;
    }
    const list = Array.isArray(raw?.segments) ? raw.segments : (Array.isArray(raw?.shots) && targets.length === 1 ? [{ seg: parseSegIndex(targets[0].index), shots: raw.shots }] : null);
    if (!list) { lastError = "输出缺少 segments 数组（整场模式要求 {\"segments\":[{\"seg\":段号,\"shots\":[...]}]}）"; continue; }
    rawSegs = list;
    break;
  }
  if (!rawSegs) {
    const error = `整场镜头设计没有产出合法 JSON：${lastError || "两次都没成功"}`;
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, scene, ok: false, error });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, scene, error, fallback: "按段设计" };
  }

  const written = [];
  const problems = [];
  for (const seg of targets) {
    const n = parseSegIndex(seg.index);
    const entry = rawSegs.find((x) => Number(x?.seg) === Number(n) || Number(x?.index) === Number(n));
    if (!entry) { problems.push(`第 ${n} 段：整场输出里没有这一段`); continue; }
    const est = Number(seg.estSeconds) || 0;
    const want = Math.max(0, Math.round((est * FPS - GRID_OFF) / GRID_G)) * GRID_G + GRID_OFF;
    const v = validateShotlist(entry, { seg: n, durationSeconds: est, targetFrames: want });
    if (!v.ok) { problems.push(`第 ${n} 段：${v.problems.join("；")}`); continue; }
    const lock = await assertSegmentWritable(ctx.jobId, n, { what: "本段镜头设计" });
    if (!lock.ok) { problems.push(`第 ${n} 段：${lock.error}`); continue; }
    await writeState(ctx.jobId, shotlistRel(n), { seg: n, scene, shots: v.shotlist.shots });
    written.push({ seg: n, shots: v.shotlist.shots.length, frames: v.shotlist.shots.reduce((a, s) => a + s.frames, 0), warnings: v.warnings });
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, phase: "done", ok: true,
      file: shotlistRel(n), shots: v.shotlist.shots.length, frames: written[written.length - 1].frames,
      note: `整场镜头设计已落盘：第 ${n} 段 ${v.shotlist.shots.length} 镜（同一次设计覆盖 ${targets.length} 段）`,
    }).catch(() => {});
  }
  const ok = problems.length === 0;
  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_SHOTLIST_AGENT, scene, phase: ok ? "scene-done" : "scene-partial", ok,
    designed: written.map((w) => `${w.seg}(${w.shots}镜)`), problems: problems.slice(0, 8),
    note: ok ? `整场镜头设计完成：${written.length} 段` : `整场镜头设计只写入 ${written.length} 段，其余按段重试`,
  }).catch(() => {});
  return {
    ok, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, scene,
    designed: written, problems,
    ...(ok ? {} : { error: problems.join("；"), fallback: "按段设计" }),
  };
}

// 执行「镜头设计」：agent 只写内容 → 程序校验形状 → 落 `segments/<n>/shotlist.json`。
//   失败如实返回 ok:false（内容链不因此中断，下一轮会重试）。
export async function runShotlist(args = {}, ctx) {
  const n = parseSegIndex(args.segment ?? args.index);
  // 整场模式（用户 2026-11-29）：只给 scene、不给 segment → 一次设计本场所有缺/旧的段再拆分。
  if (!isSegIndex(n) && String(args.scene || "").trim()) {
    return runSceneShotlist(args, ctx);
  }
  if (!isSegIndex(n)) {
    const error = `镜头设计需要 segment（段号，如 12 / 12-1）；实际 ${args.segment ?? args.index}`;
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, ok: false, error });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, error, note: "程序不代跑、不造结果" };
  }
  const segsRes = await readState(ctx.jobId, "segments.json").catch(() => ({ ok: false }));
  const segs = segsRes.ok && Array.isArray(segsRes.data?.segments) ? segsRes.data.segments : [];
  const seg = segs.find((s) => Number(s.index) === n);
  if (!seg) {
    const error = `segments.json 里没有第 ${n} 段（现有 ${segs.map((s) => s.index).join("、") || "无"}）`;
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, ok: false, error });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, segment: n, error };
  }
  const scene = String(args.scene || seg.scene || "").trim();
  const built = await buildFacts(ctx, { seg, n, scene, key: safeName(scene, "scene") });
  if (!built.ok) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, ok: false, error: built.error });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, segment: n, scene, error: built.error };
  }
  let prompt;
  try {
    prompt = await fs.readFile(PROMPT, "utf8");
  } catch (error) {
    const msg = `镜头设计提示词读取失败：${String(error?.message || error)}`;
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, ok: false, error: msg });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, segment: n, error: msg };
  }
  const system = [prompt, agentSkillNotes(PREVIS_SHOTLIST_AGENT)].filter(Boolean).join("\n\n");
  const runTag = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  let lastError = "";
  let validated = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const facts = [...built.facts];
    if (lastError) {
      facts.push(`【上一次被程序拒收，原因如下；按它改正后重交整份 JSON（内容不变）】\n${lastError}`);
    }
    const out = await askAgent(ctx.jobId, `${PREVIS_SHOTLIST_AGENT}:${runTag}:${attempt}`, {
      newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: [],
    });
    if (!out.ok) {
      lastError = `调用失败：${out.error || "未知原因"}`;
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, attempt, phase: "call-fail", ok: false, error: out.error });
      continue;
    }
    const text = String(out.data?.text || "").trim();
    let raw = null;
    try {
      raw = extractJson(text);
    } catch (error) {
      lastError = `输出不是合法 JSON：${error.message}`;
      await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, attempt, phase: "json-retry", ok: false, error: lastError });
      continue;
    }
    const v = validateShotlist(raw, { seg: n, durationSeconds: built.estSeconds, targetFrames: built.targetFrames });
    if (!v.ok) {
      lastError = v.problems.join("；");
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, attempt, phase: "shape-retry", ok: false,
        problems: v.problems.slice(0, 10),
      });
      continue;
    }
    validated = v;
    break;
  }
  if (!validated) {
    const error = `镜头设计没有产出合法 shotlist：${lastError || "两次都没成功"}`;
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, ok: false, error });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, segment: n, scene, error, note: "内容链不因此中断（下一轮会重试）" };
  }
  // 段确认锁：本段已由人通过确认卡 → 不许被重写（与 acting 同一口径）。
  const lock = await assertSegmentWritable(ctx.jobId, n, { what: "本段镜头设计" });
  if (!lock.ok) {
    await logEvent(ctx.jobId, { type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, phase: "segment-locked", ok: false, error: lock.error });
    return { ok: false, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, segment: n, error: lock.error };
  }
  const rel = shotlistRel(n);
  await writeState(ctx.jobId, rel, { seg: n, scene, shots: validated.shotlist.shots });
  if (validated.warnings.length) {
    await logEvent(ctx.jobId, {
      type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, phase: "warn",
      warnings: validated.warnings,
      note: "镜头设计形状合法，但帧数/时长偏差较大（只记事实，不拦）",
    }).catch(() => {});
  }
  await logEvent(ctx.jobId, {
    type: "previs", agent: PREVIS_SHOTLIST_AGENT, segment: n, scene, phase: "done", ok: true,
    file: rel, shots: validated.shotlist.shots.length,
    frames: validated.shotlist.shots.reduce((a, s) => a + s.frames, 0),
    note: `镜头设计已落盘：第 ${n} 段 ${validated.shotlist.shots.length} 镜（只写内容，无坐标）`,
  });
  return {
    ok: true, tool: "call_agent", role: PREVIS_SHOTLIST_AGENT, segment: n, scene, file: rel,
    shots: validated.shotlist.shots.length, warnings: validated.warnings,
    summary: `第 ${n} 段镜头设计已落盘（${validated.shotlist.shots.length} 镜）→ ${rel}`,
  };
}
