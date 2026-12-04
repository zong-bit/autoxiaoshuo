// 机位求解（用户 2026-11-16 定：**先定镜头内容，再解机位**）
//
// 为什么要有（用户的判断）：三套「分镜师」方案并排时，以前实际在比的是 cameraDef 的坐标
//   （pos / lookAt / lens + 焦距 + 运镜），而「这一段要拍什么画面」被压成每镜一句 why —— 本末倒置。
//   现在分镜师**只写内容层**（景别 / 主体 / 主体在做什么 / 画面里要看到什么 / 帧数 / 切点 / 运镜 / 为什么这么拍），
//   坐标由这里按「内容 + 空间几何（space.json）+ 走位（blocking）+ 参考机位方向」解出来。
//   解不出就**如实返回失败原因**（哪条约束挡住的），绝不让模型瞎填坐标。
//
// 复用（不另写一套几何）：房间边界 roomLimitsOf、体量盒 solidAtPoint、盒子射线遮挡 subjectVisibility、
//   点在画面里 pointInFrame —— 全部来自 lib/previsFrustum.js。
//
// 口径（与 space.json / cameraDef 一致）：x＝横向、y＝进深、z＝高度（米）；相机 = { pos, lookAt, lens }。
import { roomLimitsOf, solidAtPoint, subjectVisibility, pointInFrame, occludersBetween } from "./previsFrustum.js";

// 景别闭集（与提示词、与"10 秒段最多 1 个特写"的风格校验同一套词）。
export const SHOT_SIZES = ["特写", "近景", "中景", "全景", "远景"];

const SHOT_SIZE_ALIASES = {
  大特写: "特写", 极特写: "特写", 脸部特写: "特写",
  中近景: "近景", 近中景: "近景",
  中全景: "全景", 大全景: "全景", 中远景: "全景", 广角全景: "全景",
  大远景: "远景",
};

// 模型常写成「中景（膝盖以上）」这类带解释的串：取里面出现的闭集词；别名先归一。
export function normalizeShotSize(value) {
  const s = String(value ?? "").trim();
  if (!s) return "";
  if (SHOT_SIZES.includes(s)) return s;
  if (SHOT_SIZE_ALIASES[s]) return SHOT_SIZE_ALIASES[s];
  for (const [k, v] of Object.entries(SHOT_SIZE_ALIASES)) if (s.includes(k)) return v;
  return SHOT_SIZES.filter((x) => s.includes(x)).sort((a, b) => b.length - a.length)[0] || "";
}

const FPS = 24;
const SENSOR_W = 36;           // mm（水平），与 previsFrustum 同一口径
const DEFAULT_ASPECT = 608 / 352;
const WALL_MARGIN = 0.2;       // 米：机位离房间边界的最小余量（与现有闸门同一口径）
const Z_MARGIN_BOTTOM = 0.35;  // 米：不贴地
const Z_MARGIN_TOP = 0.25;     // 米：不贴天花板
const MIN_VISIBLE = 0.6;       // 主体至少 60% 的采样点可见（3 点里至少 2 点）
const MAX_ANGLE = 45;          // 与参考图视线方向的最大夹角（同向；出片只有一张环境参考图）

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));
const r2 = (v) => Math.round(Number(v) * 100) / 100;

// ── 白模级视觉校验（用户 2026-11-16 定）────────────────────────────────
// 机位解出来 ≠ 拍对了：镜头可能被挡住、主体出了画、或者景别根本不是要的那个。
// 这里把"这一镜拍出来对不对"抽成**纯函数**（只用 previsFrustum 的几何 + 画面尺寸），
// 供 previs:shots 在求解后逐镜判定；判定不过就再放宽一档，仍不过才如实记冲突（绝不放宽阈值蒙过去）。
export const MIN_SUBJECT_VISIBLE = 0.6;   // 主体采样点可见比例下限（与 cameraSolve 的 MIN_VISIBLE 同口径）
// 景别达成度：主体**在画面里的可见高度占比**的宽容区间（下界是主要判据，上界防"近景拍成特写"）。
//   数值口径来自 SIZE_PLAN 反解：特写≈70%、近景≈57%、中景≈72%、全景≈28%、远景≈22%（站姿 1.7m）。
export const SIZE_HEIGHT_BANDS = {
  特写: [0.45, 1],
  近景: [0.32, 1],
  中景: [0.25, 1],
  全景: [0.08, 0.55],
  远景: [0.03, 0.4],
};

// 景别 → 画面里要装下的高度（米）。按主体身高缩放：站姿 1.7m 时
//   特写 0.30m（只有局部）/ 近景 0.85m（胸以上）/ 中景 2.35m（膝盖以上）。
//   全景/远景不按身高，按**房间对角线的 70% / 90%**（"整排台子、门、走廊纵深"要装得下）。
const SIZE_PLAN = {
  特写: { lens: 85, cover: () => 0.30 },
  近景: { lens: 50, cover: (h) => clamp(0.85 * (h / 1.7), 0.55, 1.2) },
  中景: { lens: 35, cover: (h) => clamp(2.35 * (h / 1.7), 1.4, 3.2) },
  全景: { lens: 24, diag: 0.7 },
  远景: { lens: 24, diag: 0.9 },
};

// 画面里要装下的高度 → 相机到指向点该有多远。
//   竖直画幅在距离 d 处 = d * (SENSOR_W / aspect) / lens  ⇒  d = cover * lens * aspect / SENSOR_W。
//   特写/近景/中景：先由景别定"装下多少米"，85/50/35mm 是基准焦段；
//   全景/远景：先由"房间对角线的 70%/90%"定距离（整排台子/门/纵深要装得下），24mm 是基准焦段。
//   焦距最终按**实际**距离反解（被墙挡住退不出去时靠改焦段守住同一个景别）。
export function coverHeightFor(shotSize, bodyHeight, roomDiag, aspect = DEFAULT_ASPECT) {
  const plan = SIZE_PLAN[normalizeShotSize(shotSize)];
  if (!plan) return null;
  if (plan.diag != null) {
    const dist = clamp((Number(roomDiag) || 0) * plan.diag, 1.5, 40);
    return (dist * SENSOR_W) / (plan.lens * (Number(aspect) || DEFAULT_ASPECT));
  }
  return plan.cover(Number(bodyHeight) > 0 ? Number(bodyHeight) : 1.7);
}

export function distanceForShotSize(shotSize, bodyHeight, roomDiag, aspect = DEFAULT_ASPECT) {
  const plan = SIZE_PLAN[normalizeShotSize(shotSize)];
  if (!plan) return null;
  const asp = Number(aspect) || DEFAULT_ASPECT;
  if (plan.diag != null) return clamp((Number(roomDiag) || 0) * plan.diag, 1.5, 40);
  const cover = plan.cover(Number(bodyHeight) > 0 ? Number(bodyHeight) : 1.7);
  if (!(cover > 0)) return null;
  return clamp((cover * plan.lens * asp) / SENSOR_W, 0.4, 60);
}

// 走位表里某个人在 t 秒的位置/朝向/动作（关键帧线性插值）。
export function poseAt(blocking, name, t) {
  const who = String(name || "").trim();
  if (!who) return null;
  const actor = (Array.isArray(blocking) ? blocking : [])
    .find((a) => String(a?.occupant || "").trim() === who);
  const ks = (Array.isArray(actor?.keys) ? actor.keys : [])
    .filter((k) => Array.isArray(k?.pos) && k.pos.length === 3)
    .map((k) => ({
      t: Number(k.t) || 0,
      pos: k.pos.map(Number),
      heading: Number(k.heading) || 0,
      action: String(k.action || ""),
    }))
    .sort((a, b) => a.t - b.t);
  if (!ks.length) return null;
  const tt = Number(t) || 0;
  if (tt <= ks[0].t) return ks[0];
  for (let i = 1; i < ks.length; i += 1) {
    if (tt <= ks[i].t) {
      const p0 = ks[i - 1];
      const p1 = ks[i];
      const span = Math.max(1e-6, p1.t - p0.t);
      const r = clamp((tt - p0.t) / span, 0, 1);
      // heading/action 取"目标关键帧"的（动作在关键帧上跳变，不做角度插值以免绕圈）。
      return {
        t: tt,
        pos: [0, 1, 2].map((j) => p0.pos[j] + (p1.pos[j] - p0.pos[j]) * r),
        heading: p1.heading,
        action: p1.action,
      };
    }
  }
  return ks[ks.length - 1];
}

const LYING = /lie|lying|supine|prone|躺|卧/i;
const LOW = /sit|crouch|kneel|蹲|跪|坐/i;

// 主体在**这一镜起始时刻**的位置与身高（走位优先 → 站位/头坐标 → 场内地标 → 场景中心）。
//   返回 { name, source, pos(脚下/承载面中心), head, chest, feet, height, lying } 或 null。
export function resolveSubject({ subject, blocking, heads, boxes, t = 0 } = {}) {
  const name = String(subject || "").trim();
  if (name) {
    // ① 走位是权威（人在这一段里会走、会躺下、会躲起来）。
    const k = poseAt(blocking, name, t);
    if (k) {
      const lying = LYING.test(k.action);
      const height = lying ? 0.5 : (LOW.test(k.action) ? 1.05 : 1.7);
      const hd = (k.heading || 0) * Math.PI / 180;
      const headEnd = [k.pos[0] + Math.sin(hd) * 0.85, k.pos[1] + Math.cos(hd) * 0.85, k.pos[2] + 0.25];
      const feetEnd = [k.pos[0] - Math.sin(hd) * 0.85, k.pos[1] - Math.cos(hd) * 0.85, k.pos[2] + 0.12];
      return {
        name, source: "blocking", pos: k.pos.map(Number), action: k.action, height, lying,
        head: lying ? headEnd : [k.pos[0], k.pos[1], k.pos[2] + height - 0.06],
        chest: lying ? [k.pos[0], k.pos[1], k.pos[2] + 0.2] : [k.pos[0], k.pos[1], k.pos[2] + height * 0.62],
        feet: lying ? feetEnd : [k.pos[0], k.pos[1], k.pos[2]],
      };
    }
    // ② 站位表/头坐标（buildHeadFacts 算好的头顶、脚那端）。
    const h = heads && typeof heads.get === "function"
      ? heads.get(name)
      : (heads && typeof heads === "object" ? heads[name] : null);
    if (h && Array.isArray(h.at) && h.at.length === 3) {
      const lying = h.lying === true;
      const at = h.at.map(Number);
      const feet = Array.isArray(h.feet) && h.feet.length === 3
        ? h.feet.map(Number)
        : [at[0], at[1], Math.max(0, at[2] - 1.7)];
      const height = lying ? 0.5 : clamp(at[2] - feet[2], 0.6, 2.2);
      return {
        name, source: "slot", action: "", height, lying,
        pos: lying ? [at[0], at[1], Math.max(feet[2], 0)] : feet,
        head: at,
        chest: lying ? [at[0], at[1], at[2] + 0.2] : [feet[0], feet[1], feet[2] + height * 0.62],
        feet,
      };
    }
    // ③ 场内地标（空镜拍一件家具：用它的顶面中心当主体）。
    const list = Array.isArray(boxes) ? boxes : [];
    const box = list.find((b) => String(b?.name || "").trim() === name)
      || list.find((b) => {
        const n = String(b?.name || "").trim();
        return n && name && (n.startsWith(name) || name.startsWith(n));
      })
      // 主体写的是"不带前缀的短名"（实障：镜头写「木门」，体量叫「后墙左侧的木门」）：
      //   最后再按"包含"兜一次；单字不兜（"门"会撞上任意一扇门）。
      || list.find((b) => {
        const n = String(b?.name || "").trim();
        return name.length >= 2 && n.includes(name);
      });
    if (box) {
      const c = (Array.isArray(box.center) ? box.center : []).map(Number);
      const s = (Array.isArray(box.size) ? box.size : []).map(Number);
      if (c.length === 3 && s.length === 3 && [...c, ...s].every(Number.isFinite)) {
        const hz = Math.abs(s[2]) / 2;
        const top = c[2] + hz;
        const height = clamp(Math.abs(s[2]), 0.3, 2.5);
        return {
          name, source: "box", action: "静物", height, lying: false,
          pos: [c[0], c[1], top],
          head: [c[0], c[1], top],
          chest: [c[0], c[1], c[2]],
          feet: [c[0], c[1], c[2] - hz],
        };
      }
    }
    return null;
  }
  // ④ 场景中心（没有主体名时的兜底：不编人，按房间中央取景）。
  const room = roomLimitsOf(boxes);
  if (!room) return null;
  const c = [(room.xMin + room.xMax) / 2, (room.yMin + room.yMax) / 2, room.zMin];
  return {
    name: "(场景中心)", source: "scene-center", action: "", height: 1.7, lying: false,
    pos: c, head: [c[0], c[1], c[2] + 1.64], chest: [c[0], c[1], c[2] + 1.05], feet: c,
  };
}

// 内容里的**构图词** → 与参考图同向基础上的水平偏移角（度）。
//   "同向"是默认（沿参考图看过去的方向）；只有明确要过肩/侧面/斜侧时才偏 15–45°。
export function compositionOffsetDeg(shot) {
  const txt = `${shot?.content || ""} ${shot?.subjectAction || ""} ${shot?.why || ""}`;
  if (/过肩|越肩/i.test(txt)) return { deg: 25, tag: "过肩" };
  if (/侧后|斜后/i.test(txt)) return { deg: 35, tag: "侧后" };
  if (/侧面|侧脸|侧向|侧身|侧拍/i.test(txt)) return { deg: 40, tag: "侧面" };
  if (/斜侧|斜向|斜着/i.test(txt)) return { deg: 20, tag: "斜侧" };
  if (/正对|正面|平视/i.test(txt)) return { deg: 0, tag: "正对" };
  return { deg: 0, tag: "同向" };
}

function horizontalDir(refCam) {
  const p = Array.isArray(refCam?.pos) ? refCam.pos.map(Number) : null;
  const l = Array.isArray(refCam?.lookAt) ? refCam.lookAt.map(Number) : null;
  if (!p || !l || p.length !== 3 || l.length !== 3) return null;
  if (![...p, ...l].every(Number.isFinite)) return null;
  const dx = l[0] - p[0];
  const dy = l[1] - p[1];
  const n = Math.hypot(dx, dy);
  if (!(n > 1e-6)) return null;
  return [dx / n, dy / n];
}

function rotate2(d, deg) {
  const a = (Number(deg) || 0) * Math.PI / 180;
  const ca = Math.cos(a);
  const sa = Math.sin(a);
  return [d[0] * ca - d[1] * sa, d[0] * sa + d[1] * ca];
}

function cameraZFor(size, subj, room, dist) {
  const lo = room.zMin + Z_MARGIN_BOTTOM;
  const hi = room.zMax - Z_MARGIN_TOP;
  const safeLo = Math.min(lo, (room.zMin + room.zMax) / 2 - 0.05);
  const safeHi = Math.max(hi, (room.zMin + room.zMax) / 2 + 0.05);
  let z;
  if (subj.lying) {
    // 仰面朝上的人：特写/近景必须从上方压下去（俯角 <25° 只剩头顶/后脑勺）。
    if (size === "特写") z = subj.head[2] + Math.max(0.75, dist * 0.7);
    else if (size === "近景") z = subj.head[2] + Math.max(0.5, dist * 0.45);
    else z = Math.max(1.2, subj.chest[2] + 0.9);
  } else if (size === "特写") z = subj.head[2] - 0.02;    // ≈ 眼高
  else if (size === "近景") z = subj.head[2] - 0.05;
  else if (size === "中景") z = subj.chest[2] + 0.15;     // ≈ 胸口
  else z = 1.7;                                          // 全景/远景：人眼高度
  return clamp(z, safeLo, safeHi);
}

function aimPointFor(size, subj) {
  if (size === "特写" || size === "近景") return subj.head;
  if (size === "中景") return subj.chest;
  // 全景/远景：取身体中段，让人物整体落在画面中间。
  return subj.lying ? subj.chest : [subj.pos[0], subj.pos[1], subj.feet[2] + subj.height * 0.55];
}

function fail(reason) {
  return { ok: false, reason };
}

// **第一人称 POV**：程序把相机放到这个人的眼位，看向内容里写的那一处（手/脚/身体）。
function solvePov(shot, { subj, size }) {
  if (!subj) return fail(`第一人称找不到「${String(shot?.pov || "").trim()}」的眼位（走位/站位里没有这个人）`);
  const txt = `${shot?.content || ""} ${shot?.subjectAction || ""} ${shot?.why || ""}`;
  let look;
  if (/脚|鞋|地面/.test(txt)) look = subj.feet;
  else if (/手|掌|指/.test(txt)) look = [subj.chest[0], subj.chest[1], subj.chest[2] + 0.1];
  else if (/身体|胸|伤|腿|腹/.test(txt)) look = subj.chest;
  else look = subj.lying ? subj.chest : subj.feet;
  const at = subj.head;
  const dx = look[0] - at[0];
  const dy = look[1] - at[1];
  const dz = look[2] - at[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  // 与 applyPovCamera 同一口径：站着沿视线前移 0.12m、眼高下移 0.08m；躺着往上抬 0.18m，避免相机落在头颅里。
  const pos = subj.lying
    ? [at[0] + (dx / len) * 0.05, at[1] + (dy / len) * 0.05, at[2] + 0.18]
    : [at[0] + (dx / len) * 0.12, at[1] + (dy / len) * 0.12, at[2] - 0.08];
  return {
    ok: true,
    cameraDef: { pos: pos.map(r2), lookAt: look.map(r2), lens: 24 },
    shotSize: size || "近景",
    pov: true,
    subject: subj.name,
    subjectSource: subj.source,
    relax: "第一人称",
    notes: ["POV：相机按眼位放，看向内容里写的那一处"],
  };
}

// 单个候选机位的硬校验（房间内 / 不落体量 / 主体不被挡 / 主体在视锥内 / 与参考图同向）。
//   边界比较留 EPS 容差：机位是先被 clamp 到 `room.xMax - WALL_MARGIN` 再取两位小数的，
//   取整后可能比浮点算出来的同一个边界大 1e-16（实障：亮城第 33/34 段 42/52 个候选被判"房间外"）。
const BOUND_EPS = 1e-6;
function checkCandidate(def, { room, boxes, subj, size, refDir, allowOutside = false, xray = false }) {
  const pos = def.pos;
  if (!allowOutside && !(pos[0] >= room.xMin + WALL_MARGIN - BOUND_EPS && pos[0] <= room.xMax - WALL_MARGIN + BOUND_EPS
    && pos[1] >= room.yMin + WALL_MARGIN - BOUND_EPS && pos[1] <= room.yMax - WALL_MARGIN + BOUND_EPS
    && pos[2] >= room.zMin + Z_MARGIN_BOTTOM - BOUND_EPS && pos[2] <= room.zMax - Z_MARGIN_TOP + BOUND_EPS)) {
    return { ok: false, kind: "room", why: "在房间边界之外" };
  }
  // 穿墙/剖面镜头：机位允许在墙外、允许落在实体里——把这个实体和挡在中间的体量一起"按镜隐藏"。
  const insideName = solidAtPoint(pos, boxes);
  if (insideName && !xray) return { ok: false, kind: "solid", why: `机位落在「${insideName}」内部` };
  const vis = subjectVisibility(def, { name: subj.name, pos: subj.pos, height: subj.height }, boxes);
  let hide = [];
  if (vis.ratio < MIN_VISIBLE) {
    if (!xray) {
      const top = vis.blockers[0];
      return {
        ok: false, kind: "occluded",
        why: `主体被${top ? `「${top.name}」` : "体量"}挡住（可见 ${Math.round(vis.ratio * 100)}%）`,
      };
    }
    // 选择性透视：把相机→主体之间挡住的体量列成隐藏名单（机位埋进去的那件也算）。
    hide = occludersBetween(def, { name: subj.name, pos: subj.pos, height: subj.height }, boxes);
    if (insideName && !hide.includes(insideName)) hide.push(insideName);
    if (!hide.length) {
      const top = vis.blockers[0];
      return { ok: false, kind: "occluded", why: `主体被${top ? `「${top.name}」` : "体量"}挡住（可见 ${Math.round(vis.ratio * 100)}%）` };
    }
  } else if (xray && insideName) {
    hide = [insideName];
  }
  const headIn = pointInFrame(def, subj.head, { margin: 0.95 });
  if (!headIn.in) return { ok: false, kind: "frame", why: "主体头部不在画面里" };
  if (size === "全景" || size === "远景") {
    const feetIn = pointInFrame(def, subj.feet, { margin: 1 });
    if (!feetIn.in) return { ok: false, kind: "frame", why: "全身没有都进画面" };
  }
  // 与参考图同向（求解器只在 ±45° 内旋转，这里再核一次，防止夹边界后方向被意外带偏）。
  if (refDir) {
    const d = [def.lookAt[0] - def.pos[0], def.lookAt[1] - def.pos[1]];
    const n = Math.hypot(d[0], d[1]);
    if (n > 1e-6) {
      const dot = (d[0] / n) * refDir[0] + (d[1] / n) * refDir[1];
      const deg = Math.acos(clamp(dot, -1, 1)) * 180 / Math.PI;
      if (deg > MAX_ANGLE + 10) return { ok: false, kind: "direction", why: `与参考图视点夹角 ${Math.round(deg)}°（>${MAX_ANGLE}°）` };
    }
  }
  return { ok: true, visible: hide.length ? 1 : vis.ratio, hide };
}

// **单镜机位求解**（纯函数）。
//   shot：内容层镜头（shotSize/subject/subjectAction/content/move/why/pov）
//   ctx：{ spaceBoxes, refCam, heads, blocking, startSec, aspect, room }
//   opts.skipOk：跳过前 N 个"几何上已通过"的候选，继续往后试（视觉校验不过时用它放宽一档）。
//   返回 { ok:true, cameraDef, shotSize, distance, lens, relax, subject... } 或 { ok:false, reason }。
export function solveCamera(shot, ctx = {}, opts = {}) {
  const skipOk = Math.max(0, Number(opts.skipOk) || 0);
  // **反向视角只允许在"有反向参考图"时使用**（用户 2026-11-29）：出片只有一张环境参考图，
  //   绕到图的背面拍，画面里的墙/门/货架全是参考图没有的那一面，模型只能瞎编。
  //   默认 false：参考图那一侧放不下就如实失败/降档，绝不自动绕到反面。
  const allowReverse = opts.allowReverse === true;
  const boxes = Array.isArray(ctx.spaceBoxes) ? ctx.spaceBoxes : [];
  const room = ctx.room && Number.isFinite(Number(ctx.room.xMin)) ? ctx.room : roomLimitsOf(boxes);
  const aspect = Number(ctx.aspect) > 0 ? Number(ctx.aspect) : DEFAULT_ASPECT;
  const blocking = Array.isArray(ctx.blocking) ? ctx.blocking : [];
  const startSec = Number(ctx.startSec) || 0;
  const size = normalizeShotSize(shot?.shotSize);
  const subjectName = String(shot?.subject || "").trim();
  const povName = String(shot?.pov || "").trim();

  if (povName) {
    const subj = resolveSubject({ subject: povName, blocking, heads: ctx.heads, boxes, t: startSec });
    return solvePov(shot, { subj, size });
  }
  if (!size) return fail(`缺 shotSize（只能是 ${SHOT_SIZES.join(" / ")}）——没法定景别，也就解不出机位`);
  let subj = resolveSubject({ subject: subjectName, blocking, heads: ctx.heads, boxes, t: startSec });
  let subjectPart = "";
  // **身体局部的主体**（`宗馨薇的手` / `宗馨薇的脸`）：镜头设计里特写手、脸是正常的，
  //   但站位表里只有"人"、没有"手"这个 occupant。以前直接判"找不到主体"→ 整镜被丢
  //   （用户 2026-11-17 实障：3 镜里有一镜写「宗馨薇的手」，bad 里堆了 531 条同样的错）。
  //   这里解析成"人 + 部位"：机位仍按人算，取景中心抬到部位高度，并按局部的小主体定景别。
  if (!subj) {
    const m = subjectName.match(/^(.+?)(?:的|·)(手|手指|指尖|脸|面|头|眼睛|眼|嘴|脖子|肩|肩头|胸|背|腰|腿|膝盖|脚|脚踝)$/);
    if (m) {
      const base = resolveSubject({ subject: m[1], blocking, heads: ctx.heads, boxes, t: startSec });
      if (base) { subj = base; subjectPart = m[2]; }
    }
  }
  if (!subj) return fail(`找不到主体「${subjectName || "(空)"}」（本段走位、站位表、场内地标里都没有这个名字）`);
  // 部位高度（相对脚下）：特写手/脸时把取景中心抬到那里，并把"主体"收缩成一小块（半径约 9cm）。
  const PART_Z = { 手: 1.0, 手指: 1.02, 指尖: 1.02, 脸: 1.55, 面: 1.55, 头: 1.62, 眼睛: 1.58, 眼: 1.58, 嘴: 1.5, 脖子: 1.48, 肩: 1.36, 肩头: 1.36, 胸: 1.25, 背: 1.15, 腰: 0.98, 腿: 0.55, 膝盖: 0.45, 脚: 0.12, 脚踝: 0.18 };
  if (subjectPart && PART_Z[subjectPart] != null && Array.isArray(subj.pos)) {
    const z = (Number(subj.pos[2]) || 0) + PART_Z[subjectPart];
    const center = [Number(subj.pos[0]), Number(subj.pos[1]), z];
    subj = { ...subj, head: [center[0], center[1], z + 0.09], feet: [center[0], center[1], z - 0.09], height: 0.18, center, subjectPart };
  }
  if (!room) return fail("space.json 里没有地面/吊顶，算不出房间边界——机位无处可放");

  const diag = Math.hypot(room.xMax - room.xMin, room.yMax - room.yMin);
  const cover = coverHeightFor(size, subj.height, diag);
  const plan = SIZE_PLAN[size];
  const baseDist = distanceForShotSize(size, subj.height, diag, aspect);
  if (!(baseDist > 0) || !(cover > 0)) return fail(`景别「${size}」算不出距离`);

  const refDir = horizontalDir(ctx.refCam);
  const baseDir = refDir || [0, 1, 0];
  const aim = aimPointFor(size, subj);
  const prefer = compositionOffsetDeg(shot);
  const baseZ = cameraZFor(size, subj, room, baseDist);
  // **穿墙 / 剖面 / 选择性透视**（用户 2026-11-19）：镜头可以放在墙外、甚至墙体里，挡在前面的墙/家具按镜隐藏。
  //   这是电影里本来就有的表现手法；以前的求解器"机位必须在房间内、不许落在体量里"直接把它判死了。
  const wantXray = shot?.xray === true
    || /穿墙|剖面|透视|cutaway|xray/i.test(String(shot?.cameraTechnique || ""));

  // **放宽顺序**（用户定）：换同向的左右偏 15° → 后退 20% → 抬高 0.3m；仍不行再加大角度。
  const steps = [
    { angleDeg: prefer.deg, distMul: 1, up: 0, tag: "基准" },
    { angleDeg: prefer.deg + 15, distMul: 1, up: 0, tag: "右偏 15°" },
    { angleDeg: prefer.deg - 15, distMul: 1, up: 0, tag: "左偏 15°" },
    { angleDeg: prefer.deg, distMul: 1.2, up: 0, tag: "后退 20%" },
    { angleDeg: prefer.deg, distMul: 1, up: 0.3, tag: "抬高 0.3m" },
    { angleDeg: prefer.deg + 15, distMul: 1.2, up: 0, tag: "右偏 15° + 后退" },
    { angleDeg: prefer.deg - 15, distMul: 1.2, up: 0, tag: "左偏 15° + 后退" },
    { angleDeg: prefer.deg + 30, distMul: 1, up: 0, tag: "右偏 30°" },
    { angleDeg: prefer.deg - 30, distMul: 1, up: 0, tag: "左偏 30°" },
    { angleDeg: prefer.deg + 45, distMul: 1, up: 0, tag: "右偏 45°" },
    { angleDeg: prefer.deg - 45, distMul: 1, up: 0, tag: "左偏 45°" },
    { angleDeg: prefer.deg + 15, distMul: 1, up: 0.3, tag: "右偏 15° + 抬高" },
    { angleDeg: prefer.deg - 15, distMul: 1, up: 0.3, tag: "左偏 15° + 抬高" },
    { angleDeg: prefer.deg + 30, distMul: 1.2, up: 0.3, tag: "右偏 30° + 后退 + 抬高" },
    { angleDeg: prefer.deg - 30, distMul: 1.2, up: 0.3, tag: "左偏 30° + 后退 + 抬高" },
    { angleDeg: prefer.deg, distMul: 0.85, up: 0, tag: "前进 15%" },
  ];

  const tried = [];
  let passed = 0;
  const tryStep = (step, enforceRef = true) => {
    const dir = rotate2(baseDir, step.angleDeg);
    const d0 = baseDist * step.distMul;
    const raw = [aim[0] - dir[0] * d0, aim[1] - dir[1] * d0, baseZ + step.up];
    // 夹进房间（扣 0.2m 余量）：宁可机位离人近一点，也不许出房间/飞到天花板上面。
    //   穿墙/剖面镜头例外：机位可以留在墙外（不许夹回来，否则拍不到"从墙外看进去"的构图）。
    const pos = wantXray
      ? [raw[0], raw[1], Math.max(room.zMin + 0.05, raw[2])]
      : [
        clamp(raw[0], room.xMin + WALL_MARGIN, room.xMax - WALL_MARGIN),
        clamp(raw[1], room.yMin + WALL_MARGIN, room.yMax - WALL_MARGIN),
        clamp(raw[2], room.zMin + Z_MARGIN_BOTTOM, room.zMax - Z_MARGIN_TOP),
      ];
    const dAct = Math.hypot(pos[0] - aim[0], pos[1] - aim[1], pos[2] - aim[2]);
    if (!(dAct > 0.2)) { tried.push({ ...step, why: "机位与主体几乎重合" }); return null; }
    // 焦距按**实际**距离反解：被墙挡住退不出去时，靠改焦段守住同一个景别（10–300）。
    const lens = clamp((SENSOR_W * dAct) / (cover * aspect), 10, 300);
    // 校验用**未取整**的坐标（取整只用于最终 cameraDef）：否则 clamp 到边界再取两位小数，
    //   可能反过来比边界大一点点，被自己的边界校验判成"房间外"（亮城第 33/34 段的实障）。
    const def = { pos, lookAt: aim, lens };
    const chk = checkCandidate(def, {
      room, boxes, subj, size, refDir: enforceRef ? refDir : null,
      allowOutside: wantXray, xray: wantXray,
    });
    if (!chk.ok) { tried.push({ ...step, why: chk.why, kind: chk.kind }); return null; }
    // 视觉校验不过 → 调用方要"再放宽一档"：跳过前 skipOk 个几何可行的候选。
    if (passed < skipOk) {
      passed += 1;
      tried.push({ ...step, why: "视觉校验不过，按放宽顺序换下一档", kind: "verify" });
      return null;
    }
    return {
      ok: true,
      cameraDef: { pos: pos.map(r2), lookAt: aim.map(r2), lens: r2(lens) },
      shotSize: size,
      subject: subj.name,
      subjectSource: subj.source,
      distance: r2(dAct),
      lens: def.lens,
      angleDeg: step.angleDeg,
      relax: step.tag,
      visible: r2(chk.visible),
      ...(chk.hide && chk.hide.length ? { xray: { hide: chk.hide } } : {}),
      notes: [
        `景别 ${size} → 画面装下 ${r2(cover)}m（${plan.lens}mm 基准）`,
        `与参考图同向基础上偏 ${step.angleDeg}°（${step.tag}）`,
        ...(chk.hide && chk.hide.length ? [`穿墙/剖面：本镜隐藏「${chk.hide.join("、")}」`] : []),
      ],
    };
  };
  for (const step of steps) {
    const r = tryStep(step);
    if (r) return r;
  }
  // **全向兜底**（用户 2026-11-19 实障）：参考图那一侧被墙/货架挡住时（第 33/34 段「出口门墙」、
  //   第 23 段「左侧义体堆」），±45° 的 16 个候选全在同一侧，必然全灭。这里绕主体整圈再找一轮：
  //   只放宽**方位**，不动景别/主体/内容；结果里标注"全向兜底"（确认包里能看出来）。
  //   **默认不许绕到参考图背面**（用户 2026-11-29）：只有场景已有**校验过的反向参考图**（ref-reverse）
  //   时才允许（allowReverse）；否则宁可让这一镜失败/降档，也不产出"没有参考依据的那一面"。
  if (allowReverse) {
    for (let deg = 0; deg < 360; deg += 30) {
      for (const mul of [1, 1.35, 0.8]) {
        const r = tryStep({ angleDeg: deg, distMul: mul, up: 0, tag: `全向兜底 ${deg}°` }, false);
        if (r) return r;
      }
    }
  }

  // 全部候选都过不了：把**哪条约束挡住**如实写清（按出现次数归并）。
  const byKind = new Map();
  for (const t of tried) {
    const k = t.kind || "其它";
    if (!byKind.has(k)) byKind.set(k, []);
    byKind.get(k).push(t.why);
  }
  const label = { room: "机位放不进房间", solid: "机位落进体量", occluded: "主体被遮挡", frame: "主体不在视锥内", direction: "方向与参考图相反", verify: "放宽后仍没有候选", 其它: "几何不成立" };
  const parts = [...byKind.entries()]
    .sort((a, b) => b[1].length - a[1].length)
    .map(([k, list]) => `${label[k] || label.其它}×${list.length}（${list[0]}）`);
  return fail(`试了 ${tried.length} 个候选机位都不成立：${parts.join("；") || "未知几何原因"}`);
}

// 主体在画面里的**最大跨度**（高度/宽度取大，0..1）。
//   躺/趴的人身体是横着的：全景/远景按"竖向高度占比"判会只剩 1%（于是被降档成中景，
//   用户 2026-11-29 实障「第 1 段没有全景位置关系」）。宽景别对躺姿改用这个口径。
export function frameExtentPct(cameraDef, subject, { width = 608, height = 352 } = {}) {
  if (!cameraDef || !subject?.head || !subject?.feet) return null;
  const h = pointInFrame(cameraDef, subject.head, { width, height, margin: Infinity });
  const f = pointInFrame(cameraDef, subject.feet, { width, height, margin: Infinity });
  if (!(h.z > 0.05) || !(f.z > 0.05)) return null;
  return Math.round(Math.max(Math.abs(h.ny - f.ny), Math.abs(h.nx - f.nx)) * 500) / 1000;
}

// 主体在画面里的**可见高度占比**（0..1，已裁到画幅内）：
//   head/feet 投影到 NDC，取 [min,max] 与 [-1,1] 的交集 ÷ 2。量不出来（身体在机位后面）返回 null。
export function frameHeightPct(cameraDef, subject, { width = 608, height = 352 } = {}) {
  if (!cameraDef || !subject?.head || !subject?.feet) return null;
  const h = pointInFrame(cameraDef, subject.head, { width, height, margin: Infinity });
  const f = pointInFrame(cameraDef, subject.feet, { width, height, margin: Infinity });
  if (!(h.z > 0.05) || !(f.z > 0.05)) return null;
  const top = Math.min(1, Math.max(h.ny, f.ny));
  const bot = Math.max(-1, Math.min(h.ny, f.ny));
  if (!(top > bot)) return 0;
  return Math.round(((top - bot) / 2) * 1000) / 1000;
}

// **单镜视觉判定**（纯函数，不读文件、不渲图）：这一镜拍出来对不对？
//   · 主体可见比例 ≥ MIN_SUBJECT_VISIBLE（被挡/不在画面）
//   · 头部在画内（所有景别）；全景/远景还要求脚在画内（全身进画面）
//   · 景别达成度：主体可见高度占比落在 SIZE_HEIGHT_BANDS 的宽容区间；另核"画面装下多少米"与景别目标。
//   返回 { ok, reasons:[中文原因], facts:{...} }；reasons 是给人/日志看的具体是哪条不过。
export function verifyShotCamera(cameraDef, { shotSize, subject, boxes = [], room = null, width = 608, height = 352 } = {}) {
  const empty = { ok: false, reasons: [], facts: {} };
  if (!cameraDef || !Array.isArray(cameraDef.pos) || !Array.isArray(cameraDef.lookAt) || !(Number(cameraDef.lens) > 0)) {
    return { ...empty, reasons: ["没有可校验的机位（cameraDef 缺失）"] };
  }
  const size = normalizeShotSize(shotSize);
  if (!size) return { ...empty, reasons: [`缺 shotSize（只能是 ${SHOT_SIZES.join(" / ")}）`] };
  if (!subject || !Array.isArray(subject.pos) || !Array.isArray(subject.head) || !Array.isArray(subject.feet)) {
    return { ...empty, reasons: ["找不到主体（走位/站位/地标里没有这个名字）"] };
  }
  const reasons = [];
  const vis = subjectVisibility(cameraDef, { name: subject.name, pos: subject.pos, height: subject.height }, boxes);
  if (vis.ratio < MIN_SUBJECT_VISIBLE) {
    const b = vis.blockers[0];
    reasons.push(`主体被挡：可见 ${Math.round(vis.ratio * 100)}%（要求 ≥${Math.round(MIN_SUBJECT_VISIBLE * 100)}%）${b ? `，「${b.name}」挡了 ${b.count}/3 个采样点` : ""}`);
  }
  const headIn = pointInFrame(cameraDef, subject.head, { width, height, margin: 1 });
  if (!headIn.in) reasons.push("主体不在画面里：头部出画");
  const wide = size === "全景" || size === "远景";
  const feetIn = pointInFrame(cameraDef, subject.feet, { width, height, margin: 1 });
  if (wide && !feetIn.in) reasons.push("主体不在画面里：全景/远景要求头脚都在画内，脚出画");

  const pct = wide && subject.lying
    ? (frameExtentPct(cameraDef, subject, { width, height }) ?? frameHeightPct(cameraDef, subject, { width, height }))
    : frameHeightPct(cameraDef, subject, { width, height });
  const band = SIZE_HEIGHT_BANDS[size];
  if (band && pct != null && (pct < band[0] || pct > band[1])) {
    reasons.push(`景别不对：主体占画面${wide && subject.lying ? "跨度" : "高度"} ${Math.round(pct * 100)}%，${size}应在 ${Math.round(band[0] * 100)}–${Math.round(band[1] * 100)}%`);
  }

  // 画面在主体处**装下多少米**（焦距被墙夹住时的兜底判据）：与景别目标值比，宽容 0.5–2.2 倍。
  const rm = room && Number.isFinite(Number(room.xMin)) ? room : roomLimitsOf(boxes);
  const diag = rm ? Math.hypot(rm.xMax - rm.xMin, rm.yMax - rm.yMin) : 0;
  const target = coverHeightFor(size, subject.height, diag);
  const frameH = Number(height) || 352;
  const frameW = Number(width) || 608;
  const tanV = ((SENSOR_W / 2) / Number(cameraDef.lens)) / (frameW / frameH);
  const aim = (size === "特写" || size === "近景") ? subject.head
    : (size === "中景" ? (subject.chest || subject.head) : [subject.pos[0], subject.pos[1], subject.pos[2] + (Number(subject.height) || 1.7) * 0.55]);
  const dist = Math.hypot(cameraDef.pos[0] - aim[0], cameraDef.pos[1] - aim[1], cameraDef.pos[2] - aim[2]);
  const actual = 2 * tanV * dist;
  const ratio = target > 0 ? actual / target : 1;
  if (target > 0 && (ratio < 0.5 || ratio > 2.2)) {
    reasons.push(`景别偏差过大：画面装下约 ${r2(actual)}m，${size}目标约 ${r2(target)}m`);
  }
  return {
    ok: reasons.length === 0,
    reasons,
    facts: {
      size, visibility: r2(vis.ratio), blockers: vis.blockers.slice(0, 3),
      headIn: headIn.in, feetIn: feetIn.in, heightPct: pct,
      band: band ? band.map((x) => r2(x)) : null,
      cover: { actual: r2(actual), target: r2(target) },
    },
  };
}

// **景别降档链**（用户 2026-11-19：「放不下的应该自动降档，不要针对某一段特化」）：
//   空间里放不下这一镜要的景别时（实障第 18 段：走廊只有 0.9m 可退，全景要 6.1m），
//   自动降一档重解（全景→中景→近景，最多两档）；**只在"装不下"时降**，
//   被挡/出画/房间外这些不是"景别太大"的问题，降档只会变成糊弄。
//   降档结果写进 `sizeDowngrade`（镜头表/确认包能看见），不是静默改内容。
const SIZE_DOWN = { 远景: "全景", 全景: "中景", 中景: "近景", 近景: "特写", 特写: "" };
export function sizeDowngradeChain(size, maxSteps = 2) {
  const out = [size];
  let cur = size;
  for (let i = 0; i < maxSteps; i += 1) {
    cur = SIZE_DOWN[cur] || "";
    if (!cur) break;
    out.push(cur);
  }
  return out;
}

// **解机位 + 视觉校验**（纯函数）：解出来 → 判定；不过 → 按放宽顺序再解一档（skipOk=1）；
//   **仍"装不下"→ 自动降一档景别再解**；仍不过 → 返回 ok:false（原因写清是哪条），由调用方如实记冲突（不许反过来改内容）。
//   opts.verify 可注入判据（测试用）；opts.maxTries 默认 2＝"基准 + 放宽一次"；opts.allowDowngrade=false 关掉降档。
export function solveVerifiedCamera(shot, ctx = {}, {
  maxTries = 2, verify = verifyShotCamera, width = 608, height = 352, allowDowngrade = true, allowReverse = false,
} = {}) {
  const boxes = Array.isArray(ctx.spaceBoxes) ? ctx.spaceBoxes : [];
  const room = ctx.room && Number.isFinite(Number(ctx.room.xMin)) ? ctx.room : roomLimitsOf(boxes);
  const blocking = Array.isArray(ctx.blocking) ? ctx.blocking : [];
  const startSec = Number(ctx.startSec) || 0;
  const requested = normalizeShotSize(shot?.shotSize);
  if (!requested) {
    return { ok: false, reason: `缺 shotSize（只能是 ${SHOT_SIZES.join(" / ")}）`, tries: [] };
  }
  const subjectName = String(shot?.pov || shot?.subject || "").trim();
  const subj = resolveSubject({ subject: subjectName, blocking, heads: ctx.heads, boxes, t: startSec });
  const limit = Math.max(1, Number(maxTries) || 1);
  const chain = allowDowngrade ? sizeDowngradeChain(requested) : [requested];
  const tries = [];
  for (let sidx = 0; sidx < chain.length; sidx += 1) {
    const size = chain[sidx];
    const shotAtSize = size === requested ? shot : { ...shot, shotSize: size };
    const started = tries.length;
    let framedProblem = false;   // 这一档里有"几何可行但装不下"的候选 → 允许降档
    for (let i = 0; i < limit; i += 1) {
      const res = solveCamera(shotAtSize, ctx, { skipOk: i, allowReverse });
      if (!res.ok) {
        // 第一档就连几何可行的机位都没有：不是"景别太大"，不降档，如实报。
        if (started === 0 && !tries.length) return { ok: false, reason: res.reason, tries };
        break;
      }
      // 第一人称（POV）不按景别判"主体占比"：它拍的是自己的手/脚，视角是内容的一部分。
      // 穿墙/剖面镜头：把"本镜要隐藏的体量"从校验用的盒子里去掉——校验的是"藏掉之后画面对不对"。
      const hide = Array.isArray(res.xray?.hide) ? res.xray.hide : [];
      const boxesForVerify = hide.length
        ? boxes.filter((b) => !hide.includes(String(b?.name || "").trim()))
        : boxes;
      const verdict = res.pov || !subj || !size
        ? { ok: true, reasons: [], facts: { skipped: res.pov ? "第一人称" : "无需校验" } }
        : verify(res.cameraDef, { shotSize: size, subject: subj, boxes: boxesForVerify, room, width, height });
      tries.push({ relax: res.relax, size, angleDeg: res.angleDeg, distance: res.distance, lens: res.lens, cameraDef: res.cameraDef, verify: verdict });
      if (verdict.ok) {
        return {
          ...res, verify: verdict, tries, triesCount: i + 1, relaxed: i > 0,
          sizeDowngrade: sidx > 0 ? { from: requested, to: size } : null,
        };
      }
      framedProblem = framedProblem || (verdict.reasons || []).some((r) => /景别|装下/.test(String(r)));
    }
    if (!framedProblem) break;   // 被挡/出画/房间外：降档解决不了，别糊弄
  }
  const last = tries[tries.length - 1];
  const why = last?.verify?.reasons?.length ? last.verify.reasons.join("；") : "没有候选机位";
  const downgraded = chain.length > 1 && tries.some((x) => x.size !== requested);
  return {
    ok: false,
    reason: `机位解出来但视觉校验不过（已按放宽顺序试 ${tries.length} 档${downgraded ? `，景别已从「${requested}」降到「${chain[chain.length - 1]}」仍放不下` : ""}）：${why}`,
    verify: last?.verify || null,
    // 最后一档的机位也带回去：关键帧仍可渲一张"冲突画面"给人看（它**不进**镜头表，仅供核对）。
    cameraDef: last?.cameraDef || null,
    tries,
  };
}

// 一批镜头（一段）求解：已带 cameraDef 的（旧数据）不重算。
//   block.shots 会被就地补上 cameraDef / shotSize / cameraSolve；失败的写进 bad（带原因），不静默丢。
export function solveBlockCameras(block, { spaceBoxes = [], refCam = null, heads = null, aspect = DEFAULT_ASPECT, allowReverse = false } = {}) {
  const shots = Array.isArray(block?.shots) ? block.shots : [];
  const blocking = Array.isArray(block?.blocking) ? block.blocking : [];
  const bad = [];
  const solved = [];
  let acc = 0;
  shots.forEach((shot, i) => {
    const startSec = acc / FPS;
    acc += Number(shot?.frames) || 0;
    if (shot?.cameraDef) return;                       // 旧数据带 cameraDef：不重算
    const res = solveCamera(shot, { spaceBoxes, refCam, heads, blocking, startSec, aspect }, { allowReverse });
    if (res.ok) {
      shot.cameraDef = res.cameraDef;
      shot.shotSize = res.shotSize;
      // 穿墙/剖面：这一镜要临时隐藏的体量（渲染端按镜隐藏；不是整段都藏）。
      if (res.xray) shot.xray = res.xray; else delete shot.xray;
      shot.cameraSolve = {
        distance: res.distance, lens: res.lens, angleDeg: res.angleDeg,
        relax: res.relax, subject: res.subject, subjectSource: res.subjectSource,
        ...(res.pov ? { pov: true } : {}),
        ...(res.xray ? { xray: res.xray } : {}),
      };
      solved.push({ no: i + 1, camera: shot.camera, ...shot.cameraSolve });
    } else {
      shot.cameraDef = undefined;
      shot.solveError = res.reason;
      bad.push({ shot, problems: [`机位求解失败：${res.reason}`] });
    }
  });
  return { solved, bad, allFailed: shots.length > 0 && solved.length === 0 };
}
