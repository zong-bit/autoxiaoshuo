// 段内动作（Kimodo）接入：把**走位表 + 建模数据**变成真正能挂到时间轴上的动作库。
// 用户 2026-11-13 定：先把动作接进工作台，再看真实运行中的需求。
//
// 口径：
//   · 动作段落来自本段走位表（shots-<n>.json 的 blocking），距离/时长都取真实数据，不让 LLM 猜；
//   · 生成用 Kimodo 的 root_path 约束（路径点＝走位表的两端坐标），保证速度/落点和剧本一致；
//   · 烘焙成**原地**动作（--in-place）：位移交给走位表那层，两层各管一段，不会互相打架；
//   · 输出动作库 .blend（几十 KB），供预演渲染 append；同时留 manifest.json 记录每段的真实指标；
//   · 任何一段失败都如实记下来，不产出占位文件、不假装成功。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { stateFile, safeName, parseSegIndex } from "./paths.js";
import { readState, writeState } from "./state.js";
import { logEvent } from "./log.js";
import { generateMotion, retargetMotion, qcMotion } from "./motion.js";
import { acquireLocalGpu } from "./localGpu.js";
// 姿势/转换时长：下床（坐/躺 → 蹲/站，且有明显落差）要生成一条真动作，而不是瞬间换姿势。
import { poseOfAction, transitionSeconds } from "./collision.js";

// 走位表里的动作名 → Kimodo 动作类型。只认"位移类"；其余（Idle/Sit/攻击…）不在这里做。
const KIND_BY_ACTION = [
  // 翻滚/翻身下床（用户 2026-11-29）：水平位移可能很小，但有明显的高度变化（台面 0.8m → 地面 0）。
  [/rolloff|翻身下床|翻下床|滚下床|翻下台|滚下台|下床/i, "rolloff"],
  [/sprint|冲刺/i, "run"],
  [/\brun\b|跑步/i, "run"],
  [/jog|慢跑/i, "run"],
  [/walk|行走|走/i, "walk"],
  [/crawl|爬/i, "crawl"],
  [/sneak|潜行/i, "sneak"],
];
const PROMPT = {
  walk: "a person walks forward at a steady pace",
  run: "a person runs forward at full speed",
  crawl: "a person crawls forward on hands and knees",
  sneak: "a person sneaks forward cautiously",
  rolloff: "a person rolls off a high table sideways, lands on both feet on the floor and lowers into a crouch",
};
const SPEED = { walk: 1.3, run: 3.2, crawl: 0.5, sneak: 0.8 };
// 用户 2026-11-13 定：**不做距离拉伸**。这段距离本来就短（刚加速就要减速），
// 硬把位移拉长只会让镜头/构图对不上；真实速度受建模空间大小限制，先按走位表来。

export function motionKindOf(action) {
  const name = String(action || "");
  for (const [re, kind] of KIND_BY_ACTION) if (re.test(name)) return kind;
  return "";
}

function normAction(name) {
  return String(name || "").toLowerCase().replace(/\.\d+$/, "").replace(/_rig$/, "");
}

// **姿态转换也要被看见**（用户 2026-11-24）：躺→坐→下床→站 不属于 Kimodo 的位移类动作，
//   以前这类段在 planSegmentMotion 里直接返回空，日志也只写"没有位移类动作"——等于静默跳过。
//   这里把它们单独列出来，如实写进 manifest/日志（由预演姿势库演，不由 Kimodo 生成），不再装作"本段无动作"。
const POSE_WORD = /lie|lying|sit|crouch|kneel|stand|idle|lounge|躺|坐|跪|蹲|站/i;
export function planPoseChanges(blocking, { maxItems = 20 } = {}) {
  const actors = Array.isArray(blocking?.actors) ? blocking.actors
    : (Array.isArray(blocking?.blocking) ? blocking.blocking : []);
  const out = [];
  for (const actor of actors) {
    const name = String(actor?.occupant || "").trim();
    const keys = Array.isArray(actor?.keys) ? actor.keys : [];
    if (!name || keys.length < 2) continue;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const a = normAction(keys[i]?.action);
      const b = normAction(keys[i + 1]?.action);
      if (!a || !b || a === b) continue;
      if (!POSE_WORD.test(a) || !POSE_WORD.test(b)) continue;
      // 位移类动作归 planSegmentMotion 管；这里只收"换姿势"。
      if (motionKindOf(a) || motionKindOf(b)) continue;
      // 坐/躺 → 蹲/站 且明显落差 → 已经由 rolloff 动作库生成真动作，不再算"姿势库插值"。
      const p0 = Array.isArray(keys[i]?.pos) ? keys[i].pos.map(Number) : null;
      const p1 = Array.isArray(keys[i + 1]?.pos) ? keys[i + 1].pos.map(Number) : null;
      if (p0 && p1) {
        const dz = Math.abs((p0[2] || 0) - (p1[2] || 0));
        const pa = poseOfAction(a); const pb = poseOfAction(b);
        if (dz >= 0.3 && transitionSeconds(pa, pb) > 0 && (pa === "lie" || pa === "sit") && (pb === "crouch" || pb === "stand")) continue;
      }
      out.push({
        actor: name, from: a, to: b,
        t0: Number(keys[i]?.t) || 0, t1: Number(keys[i + 1]?.t) || 0,
        note: "Kimodo 只生成位移类动作（walk/run/crawl/sneak）；换姿势由预演姿势库按关键帧插值，不走动作库",
      });
      if (out.length >= maxItems) return out;
    }
  }
  return out;
}

// 走位表 → 动作段落。每段＝两个相邻关键帧之间的一次位移（动作名取起点那个关键帧）。
export function planSegmentMotion(blocking, { fps = 24, minMeters = 0.4, minSeconds = 0.4, maxSpans = 6 } = {}) {
  const actors = Array.isArray(blocking?.actors) ? blocking.actors
    : (Array.isArray(blocking?.blocking) ? blocking.blocking : []);
  const spans = [];
  for (const actor of actors) {
    const name = String(actor?.occupant || "").trim();
    const keys = Array.isArray(actor?.keys) ? actor.keys : [];
    if (!name || keys.length < 2) continue;
    for (let i = 0; i < keys.length - 1; i += 1) {
      const a = keys[i] || {};
      const b = keys[i + 1] || {};
      const p0 = Array.isArray(a.pos) ? a.pos.map(Number) : [];
      const p1 = Array.isArray(b.pos) ? b.pos.map(Number) : [];
      if (p0.length < 2 || p1.length < 2) continue;
      const meters = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
      const dz = Math.abs((Number(p1[2]) || 0) - (Number(p0[2]) || 0));
      const dt = Number(b.t) - Number(a.t);
      let kind = motionKindOf(a.action);
      if (!kind) {
        // **下床/下台**（用户 2026-11-29）：坐/躺 → 蹲/站，且有明显落差（台面 0.8m → 地面 0）。
        //   这属于"换姿势 + 落地"，Kimodo 能按提示词生成一条 3–4 秒的动作；没有 Kimodo 时由姿势库兜底。
        const pa = poseOfAction(a.action);
        const pb = poseOfAction(b.action);
        const need = transitionSeconds(pa, pb);
        const getOff = dz >= 0.3 && need > 0 && (pa === "lie" || pa === "sit") && (pb === "crouch" || pb === "stand");
        if (!getOff) continue;
        kind = "rolloff";
      }
      // 翻身下床这类动作水平位移很小、但有明显落差：按 z 变化放行。
      const vertical = kind === "rolloff" && dz >= 0.3;
      if ((!(meters >= minMeters) && !vertical) || !(dt >= minSeconds)) continue;
      const speed = meters / dt;
      // rolloff（下床/下台）不是"按速度走"，没有常识步速可比：用它自己的位移速度，避免误报"不像走"。
      const nominal = SPEED[kind] || (kind === "rolloff" ? Number(speed.toFixed(3)) || 1.3 : 1.3);
      spans.push({
        actor: name,
        index: spans.length,
        kind,
        from: [p0[0], p0[1], Number(p0[2]) || 0],
        to: [p1[0], p1[1], Number(p1[2]) || 0],
        t0: Number(a.t),
        t1: Number(b.t),
        meters: Number(meters.toFixed(3)),
        // 动作距离＝走位表距离（不拉伸）
        motionMeters: Number(meters.toFixed(3)),
        seconds: Number(dt.toFixed(3)),
        speedMps: Number(speed.toFixed(3)),
        nominalSpeed: nominal,
        // 走位表给的时长和"这个动作应该有的速度"差得远 → 让人看见（不是悄悄改剧本）
        speedDrift: Number((speed / nominal).toFixed(2)),
        action: normAction(a.action),
        why: String(a.why || ""),
        frames: Math.max(2, Math.round(dt * fps)),
      });
    }
  }
  spans.sort((x, y) => x.t0 - y.t0);
  return mergeMotionSpans(spans).slice(0, maxSpans);
}

// **相邻同向位移合成一段动作**（用户 2026-11-29：「白膜预演视频是移动了两次，这不应该」）。
//   走位表里一条直走常被拆成两个关键帧（t=0/2.5/5），每两个关键帧就生成一段 Kimodo 动作 →
//   两段动作在接缝处必然一顿/一跳。这里把"同角色、同动作、首尾相接、中间没有停顿"的相邻段合成一段，
//   路径点/时长/帧数一并相加，后续 Kimodo 只生成一条，白模只播一次。
export function mergeMotionSpans(spans) {
  const list = Array.isArray(spans) ? spans : [];
  const byActor = new Map();
  for (const s of list) {
    const key = String(s?.actor || "");
    if (!byActor.has(key)) byActor.set(key, []);
    byActor.get(key).push(s);
  }
  const out = [];
  for (const group of byActor.values()) {
    group.sort((a, b) => Number(a.t0) - Number(b.t0));
    let cur = null;
    for (const s of group) {
      const joined = cur
        && String(cur.kind) === String(s.kind)
        && String(cur.action) === String(s.action)
        && Math.abs(Number(cur.t1) - Number(s.t0)) < 0.05
        && Math.hypot(Number(cur.to[0]) - Number(s.from[0]), Number(cur.to[1]) - Number(s.from[1])) < 0.05
        && Math.abs((Number(cur.to[2]) || 0) - (Number(s.from[2]) || 0)) < 0.05;
      if (joined) {
        cur.to = s.to;
        cur.t1 = s.t1;
        cur.meters = Number((cur.meters + s.meters).toFixed(3));
        cur.motionMeters = Number((cur.motionMeters + s.motionMeters).toFixed(3));
        cur.seconds = Number((cur.seconds + s.seconds).toFixed(3));
        cur.frames = Number(cur.frames) + Number(s.frames);
        cur.speedMps = Number((cur.meters / Math.max(1e-6, cur.seconds)).toFixed(3));
        cur.speedDrift = Number((cur.speedMps / (cur.nominalSpeed || 1.3)).toFixed(2));
        cur.why = `${cur.why || ""}｜${s.why || ""}`.slice(0, 300);
        continue;
      }
      cur = { ...s };
      out.push(cur);
    }
  }
  out.sort((a, b) => Number(a.t0) - Number(b.t0));
  return out.map((s, i) => ({ ...s, index: i }));
}

function fingerprint(sceneBlendStat, spans) {
  const rows = spans.map((s) => [s.actor, s.kind, s.from, s.to, s.t0, s.t1].join("|"));
  return crypto.createHash("sha1")
    .update(JSON.stringify({ v: 1, blend: sceneBlendStat ? `${sceneBlendStat.size}:${Math.round(sceneBlendStat.mtimeMs)}` : "", rows }))
    .digest("hex").slice(0, 16);
}

// 把一段动作生成 → 重定向 → 落动作库。返回这一段真实指标。
// 两阶段：先把所有段生成完（Kimodo 只启一次），再逐段重定向（Blender 独占 GPU）。
async function buildSpan({ segment, span, dir }) {
  const tag = safeName(`${span.actor}-${span.kind}-${span.index + 1}`, "motion");
  const actionName = `Kimodo_${segment}_${tag}`;
  const motionDir = path.join(dir, tag);
  // 按「动作应有的速度」把路径拉长（不能拉长时就是原距离）——步幅/步频才像真的在跑。
  const dist = Number(span.motionMeters || span.meters) || span.meters;
  const len = span.meters || 1;
  const ux = (span.to[0] - span.from[0]) / len;
  const uy = (span.to[1] - span.from[1]) / len;
  const end = [span.from[0] + ux * dist, span.from[1] + uy * dist];
  const gen = await generateMotion({
    prompt: PROMPT[span.kind] || PROMPT.walk,
    seconds: span.seconds,
    kind: span.kind,
    meters: dist,
    pathPoints: [[span.from[0], span.from[1]], end],
    outDir: motionDir,
    name: tag,
    steps: 25,
  });
  if (!gen.ok) return { ok: false, span, error: gen.error };
  return { ok: true, span, tag, actionName, motionDir, gltf: gen.file };
}

async function retargetSpan({ jobId, span, tag, actionName, motionDir, gltf, sceneBlend, fps }) {
  const actionBlend = path.join(motionDir, `${tag}.blend`);
  const rt = await retargetMotion({
    jobId,
    sceneBlend,
    gltfs: [gltf],
    outDir: motionDir,
    actor: span.actor,
    inPlace: true,
    outAction: actionName,
    actionBlend,
    fps,
    // 朝向的 90° 校正全部放在预演层（按路径方向 + 姿势库的正面口径）；动作库这边不再自己补，
    //   否则 Kimodo 段和姿势库段会差 90°，同一镜里两个人的朝向对不上。
    objectYaw: 0,
  });
  if (!rt.ok) return { ok: false, span, error: rt.error };
  const qc = qcMotion(rt);
  return {
    ok: true,
    actor: span.actor,
    index: span.index,
    kind: span.kind,
    t0: span.t0,
    t1: span.t1,
    frames: rt.frames,
    duration: rt.duration_s,
    // 起手站姿时长：预演切片时把这一段让给坐/躺的姿势库动作（否则先站起来再滚）。
    headSeconds: Number(rt.head_seconds) || 0,
    // 预演按走位表距离移动（不拉伸）
    meters: Number(span.motionMeters || span.meters),
    blockingMeters: span.meters,
    // 原地动作没有根位移（speed_mps 恒为 0），速度要按米数/动作真实时长算。
    speedMps: rt.duration_s > 0 ? Number((Number(span.motionMeters || span.meters) / rt.duration_s).toFixed(3)) : 0,
    nominalSpeed: span.nominalSpeed,
    speedDrift: span.speedDrift,
    action: actionName,
    gltf,
    actionBlend,
    footMinZ: rt.foot_min_z,
    kneeNegative: rt.knee_negative,
    xRange: rt.x_range,
    qc,
    note: span.speedDrift < 0.6 || span.speedDrift > 1.6
      ? `走位表给的速度 ${span.speedMps} m/s 与「${span.kind}」的常识速度 ${span.nominalSpeed} m/s 差 ${Math.round((span.speedDrift - 1) * 100)}%——动作会按剧本时长做完，但看着不像${span.kind === "run" ? "跑" : "走"}`
      : "",
  };
}

// 读本段已生成的动作库（预演渲染要按时间窗挂上去）。
export async function readSegmentMotion(jobId, key, segment) {
  const res = await readState(jobId, `scene3d/${key}/motion/seg-${Number(segment)}/manifest.json`).catch(() => ({ ok: false }));
  const items = res.ok && Array.isArray(res.data?.items) ? res.data.items : [];
  return items.filter((x) => x?.ok === true && x.action && x.actionBlend);
}

// 跑本段动作：读走位表 → 逐段生成/重定向 → 写 manifest。非拦路步骤，失败只记录。
export async function runSegmentMotion({ jobId, scene, segment, force = false, fps = 24, maxSpans = 6 } = {}) {
  const sceneName = String(scene || "").trim();
  const n = parseSegIndex(segment);
  if (!jobId || !sceneName || !Number.isFinite(n)) return { ok: false, error: "需要 jobId / scene / segment" };
  const key = safeName(sceneName, "scene");
  const shotsRel = `scene3d/${key}/shots-${n}.json`;
  const shots = await readState(jobId, shotsRel).catch(() => ({ ok: false }));
  if (!shots.ok) return { ok: false, error: `没有走位表：${shotsRel}` };
  const blocking = shots.data?.blocking || {};
  const spans = planSegmentMotion(blocking, { fps, maxSpans });
  // 姿态转换单独记账：不生成 Kimodo 动作，但必须让调用方/日志看见"这一段确实有动作变化"。
  const poseChanges = planPoseChanges(blocking);
  if (!spans.length) {
    if (poseChanges.length) {
      await logEvent(jobId, {
        type: "motion", phase: "pose-only", segment: n, scene: sceneName,
        count: poseChanges.length, changes: poseChanges.slice(0, 8),
        note: `本段有 ${poseChanges.length} 处姿态转换（${poseChanges.slice(0, 4).map((p) => `${p.actor}:${p.from}→${p.to}`).join("、")}）——Kimodo 不做换姿势，由预演姿势库按关键帧演`,
      }).catch(() => {});
      return {
        ok: true, cached: false, spans: [], poseChanges,
        note: `本段没有位移类动作，但有 ${poseChanges.length} 处姿态转换（由预演姿势库处理，不走 Kimodo）`,
      };
    }
    return { ok: true, cached: false, spans: [], note: "本段走位表里没有位移类动作（walk/run/crawl/sneak），也没有姿态转换" };
  }

  const sceneBlend = stateFile(jobId, `scene3d/${key}/${key}-白模.blend`);
  const blendStat = await fs.stat(sceneBlend).catch(() => null);
  if (!blendStat) return { ok: false, error: `没有白模：scene3d/${key}/${key}-白模.blend` };

  const dirRel = `scene3d/${key}/motion/seg-${n}`;
  const dir = stateFile(jobId, dirRel);
  const manifestRel = `${dirRel}/manifest.json`;
  const fp = fingerprint(blendStat, spans);
  const old = await readState(jobId, manifestRel).catch(() => ({ ok: false }));
  // **失败不许缓存成成功**（2026-11-24 实障：9 个 manifest 全是 ok:0，仍被指纹判成 cached 成功，
  //   后面永远不重试）。只有"至少有 1 条真正成功"才走缓存；全失败必须重跑。
  const oldItems = old.ok && Array.isArray(old.data?.items) ? old.data.items : [];
  const cachedOk = oldItems.some((x) => x?.ok === true);
  if (!force && old.ok && old.data?.fingerprint === fp && cachedOk) {
    return { ok: true, cached: true, spans: oldItems, manifest: manifestRel };
  }

  await fs.mkdir(dir, { recursive: true });

  // ① 生成：整段只启一次 Kimodo（占 "motion" 槽，和 Blender/ComfyUI 互斥但不触发"卸 Kimodo"）
  const gens = [];
  const release = await acquireLocalGpu("motion", { jobId });
  try {
    for (const span of spans) {
      try {
        gens.push(await buildSpan({ segment: n, span, dir }));
      } catch (error) {
        gens.push({ ok: false, span, error: String(error?.message || error) });
      }
    }
  } finally {
    release?.();
  }

  // ② 重定向：每段一次 Blender（内部会走 GPU 闸门，必要时先把 Kimodo 请走）
  const items = [];
  for (const gen of gens) {
    let item;
    try {
      item = gen.ok
        ? await retargetSpan({ ...gen, jobId, sceneBlend, fps })
        : { ok: false, actor: gen.span.actor, index: gen.span.index, kind: gen.span.kind, error: gen.error };
    } catch (error) {
      item = { ok: false, actor: gen.span.actor, index: gen.span.index, kind: gen.span.kind, error: String(error?.message || error) };
    }
    items.push(item);
    await logEvent(jobId, {
      type: "motion", phase: "span", segment: n, scene: sceneName,
      actor: item.actor, kind: item.kind, ok: item.ok === true,
      meters: item.meters, seconds: gen.span.seconds, speedMps: item.speedMps,
      action: item.action || "", error: item.error || "", note: item.note || "",
    }).catch(() => {});
  }

  const okCount = items.filter((x) => x.ok).length;
  await writeState(jobId, manifestRel, {
    scene: sceneName, segment: n, at: new Date().toISOString(), fps,
    fingerprint: fp, spans: spans.length, ok: okCount, items, poseChanges,
  });
  return { ok: okCount > 0, cached: false, spans: items, manifest: manifestRel, failed: items.length - okCount };
}
