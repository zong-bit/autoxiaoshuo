// 位置契约＝「人物 × 机位」注册表（用户 2026-10-10 定）：让所有 agent/模型"用同一个坐标去理解"这一段的空间。
//
// 为什么要有：VLM 想不出三维空间关系；把"谁站哪、机位在哪一侧"写成**结构化契约**后，
//   enrich / 拆分镜 / 合成分镜图 都按 `cam-*` / `slot-*` 的 **id 引用**，而不是各写一段自然语言 —— 位置才对得上。
//
// 口径（沿用铁律）：
//   · 程序只做结构：存 / 读 / 校验形状（id 唯一、坐标是数字三元组…）/ 拼给人看的事实；**不判内容**。
//   · "谁站哪个槽位"＝内容判断：由**人**给（对我说，我用 write_positions 落盘）或 3D 预演 provider 给；程序不替它决定。
//   · 落盘 `positions.json`：{ scenes: [ { scene, space?, cameras:[], slots:[] } ] }（一个场景一条）。
import { readState, writeState } from "./state.js";
import { logEvent } from "./log.js";
import { logIssue } from "./issues.js";
import fs from "node:fs/promises";
import { stateFile, safeName } from "./paths.js";

export const POSITIONS_FILE = "positions.json";

function num3(v) {
  return Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === "number" && Number.isFinite(n));
}

// 结构校验（只判形状，不判内容）：返回 { ok, errors:[...] }。
export function validateSceneRegistry(reg) {
  const errors = [];
  if (!reg || typeof reg !== "object" || Array.isArray(reg)) return { ok: false, errors: ["注册表必须是一个对象"] };
  if (!String(reg.scene || "").trim()) errors.push("缺 scene（场景名）");
  if (reg.space != null && typeof reg.space !== "object") errors.push("space 必须是对象（可留空）");
  const cams = reg.cameras ?? [];
  if (!Array.isArray(cams)) errors.push("cameras 必须是数组");
  const camIds = new Set();
  (Array.isArray(cams) ? cams : []).forEach((c, i) => {
    const id = String(c?.id || "").trim();
    if (!id) errors.push(`cameras[${i}] 缺 id`);
    else if (camIds.has(id)) errors.push(`cameras[${i}] 的 id「${id}」重复`);
    else camIds.add(id);
    if (c?.pos != null && !num3(c.pos)) errors.push(`cameras[${i}]（${id || "?"}）的 pos 必须是 3 个数字 [x,y,z]（不知道就留空/不填）`);
    if (c?.lookAt != null && !num3(c.lookAt)) errors.push(`cameras[${i}]（${id || "?"}）的 lookAt 必须是 3 个数字`);
  });
  const slots = reg.slots ?? [];
  if (!Array.isArray(slots)) errors.push("slots 必须是数组");
  const slotIds = new Set();
  (Array.isArray(slots) ? slots : []).forEach((s, i) => {
    const id = String(s?.id || "").trim();
    if (!id) errors.push(`slots[${i}] 缺 id`);
    else if (slotIds.has(id)) errors.push(`slots[${i}] 的 id「${id}」重复`);
    else slotIds.add(id);
    if (s?.pos != null && !num3(s.pos)) errors.push(`slots[${i}]（${id || "?"}）的 pos 必须是 3 个数字 [x,y,z]（不知道就留空/不填）`);
    // heading＝朝向角（度）：0＝朝 +Y（纵深深处/正对屏）、90＝朝 +X（画面右）、180＝朝 -Y（朝镜头/巷口）、270＝朝 -X（画面左）。
    // 用途：3D 白模把"人形代理"转对方向（见 v2/tools/blender/whitemodel.py 的 _add_person）。不知道朝向就留空。
    if (s?.heading != null && !Number.isFinite(Number(s.heading))) errors.push(`slots[${i}]（${id || "?"}）的 heading 必须是数字（朝向角，单位度；不知道就留空）`);
    if (s?.pose != null && typeof s.pose !== "string") errors.push(`slots[${i}]（${id || "?"}）的 pose 必须是字符串（姿势名，逐字照抄材料里的清单；不用就留空）`);
    // on＝这个人**踩/躺/坐在哪件体量上**（逐字取 space.json 的体量名）。站在地面就不写。
    //   作用：把"角色 ↔ 台子"变成可核对的结构字段，程序据此把 pos 吸到那件体量的顶面/占地内。
    if (s?.on != null && typeof s.on !== "string") errors.push(`slots[${i}]（${id || "?"}）的 on 必须是字符串（体量名，逐字取 space.json；站在地面就不写）`);
  });
  // **空契约不算契约**（2026-10-22 事故 job-13bce9）：机位/站位/空间三者全空的注册表落盘后，
  //   程序照样弹「请确认站位/机位」的人审卡——用户看到的是一张空卡（机位 0 个、站位 0 个）。
  //   结构判据：三者全空 → 拒收，让调用方拿到真实内容再写；拿不到就如实说缺，别写空壳。
  const hasSpace = Boolean(reg.space && typeof reg.space === "object" && Object.keys(reg.space).length);
  if (!(Array.isArray(cams) ? cams.length : 0) && !(Array.isArray(slots) ? slots.length : 0) && !hasSpace) {
    errors.push("这是空契约（机位 0 个、站位 0 个、space 为空）——至少给一个机位或一个站位再写；拿不到就别写、如实说缺");
  }
  return { ok: errors.length === 0, errors };
}

function normalize(data) {
  const scenes = Array.isArray(data?.scenes) ? data.scenes.filter((s) => s && typeof s === "object") : [];
  return scenes.map((s) => ({
    scene: String(s.scene || ""),
    space: s.space && typeof s.space === "object" ? s.space : null,
    cameras: Array.isArray(s.cameras) ? s.cameras.map((c) => ({
      id: String(c?.id || ""),
      pos: num3(c?.pos) ? c.pos : null,
      lookAt: num3(c?.lookAt) ? c.lookAt : null,
      lens: String(c?.lens || ""),
      desc: String(c?.desc || ""),
    })) : [],
    slots: Array.isArray(s.slots) ? s.slots.map((s2) => ({
      id: String(s2?.id || ""),
      pos: num3(s2?.pos) ? s2.pos : null,
      facing: String(s2?.facing || ""),
      heading: Number.isFinite(Number(s2?.heading)) ? Number(s2.heading) : null,
      // pose＝这个人在这一场的**姿势**（名字逐字取自姿势库清单，如 Sitting_Idle_Loop；不写＝用模型自带 idle）。
      pose: s2?.pose == null ? "" : String(s2.pose).trim(),
      on: s2?.on == null ? "" : String(s2.on).trim(),
      occupant: s2?.occupant == null ? null : String(s2.occupant),
    })) : [],
  }));
}

// **承载面高度按 `on` 那件体量的顶面解析**（用户 2026-11-06 实障 job-49e157）。
//   站位写了 `on: "不锈钢解剖台"`，但 `pos.z` 写的是 0（地面）——所有下游都照 `pos.z` 放人：
//   白模把人放进了台子内部（台面 0–0.85m），走位也把 z 写成 0，于是俯拍台面的镜头整帧都是同一块表面，
//   八段预演里一半是"白屏"。台面/床面这类**实心体量**上的人，承载面就是它的顶面，不能按 `pos.z` 猜。
//   找不到那件体量就如实退回 `pos.z`（不编一个高度）。
export function slotSupportZ(slot, boxes) {
  const z0 = Number(slot?.pos?.[2]);
  const base = Number.isFinite(z0) ? z0 : 0;
  const on = String(slot?.on || "").trim();
  if (!on) return base;
  const hit = (Array.isArray(boxes) ? boxes : []).find((b) => {
    if (!b || !Array.isArray(b.center) || !Array.isArray(b.size)) return false;
    const n = String(b.name || "").trim();
    return Boolean(n) && (n === on || n.includes(on) || on.includes(n));
  });
  if (!hit) return base;
  const top = Number(hit.center[2]) + Math.abs(Number(hit.size[2])) / 2;
  return Number.isFinite(top) ? Math.max(base, top) : base;
}

export async function listPositions(jobId) {
  const res = await readState(jobId, POSITIONS_FILE);
  return { ok: true, exists: res.ok, scenes: res.ok ? normalize(res.data) : [] };
}

export async function getSceneRegistry(jobId, scene) {
  const { scenes } = await listPositions(jobId);
  return scenes.find((s) => s.scene === String(scene || "")) || null;
}

// **参考机位（只读，不自动改方向）**（用户 2026-12-04 定）：
//   以前这里用清单语义推断「cam-ref 拍反了」，并自动沿 lookAt 镜像 180°（2026-11-29 为修停尸间反面问题）。
//   实测它会翻到墙外/门后：job-1dd604 第 1 段翻转后落在左侧推拉门外，位置图整面白墙、看不到任何演员。
//   「机位对不对」是**看图才能判**的事 → **彻底去掉自动翻转**：cam-ref 按渲染规格原样返回；
//   位置图渲完由模型视觉校验，判不可用就改用整间俯视机位（见 positionMap.js）；预演也按原机位。

export async function referenceCameraOf(jobId, scene) {
  const key = safeName(String(scene || ""), "scene");
  if (!key) return null;
  const specRes = await readState(jobId, `scene3d/${key}/_spec.json`).catch(() => ({ ok: false }));
  const specCams = specRes.ok && Array.isArray(specRes.data?.cameras) ? specRes.data.cameras : [];
  let cams = specCams;
  if (!cams.length) {
    const reg = await getSceneRegistry(jobId, scene).catch(() => null);
    cams = Array.isArray(reg?.cameras) ? reg.cameras : [];
  }
  const pick = cams.find((c) => String(c?.id) === "cam-ref") || cams.find((c) => /ref/i.test(String(c?.id || "")));
  if (!pick || !num3(pick.pos) || !num3(pick.lookAt)) return null;
  return {
    id: String(pick.id || "cam-ref"),
    pos: pick.pos.map(Number),
    lookAt: pick.lookAt.map(Number),
    lens: Number(pick.lens) || 24,
  };
}

// 保存/更新某个场景的注册表（按场景名 upsert）。**先校验**，不通过如实返回错误、不落盘。
// **姿势锁定（用户 2026-11-09）在这里兜底**：positions.json 是唯一一份位置契约，写入口不止"排位"一个
//   （空间步、复核修、白模重建前的补丁都会写）——只锁排位会漏（实测 22:24 复核的 fixed 路径又把
//   `Lie_Supine` 写回 `Crouch_Idle_Loop`，白模按蹲姿重建，关系图里人半截陷进停尸台）。
//   口径：上一版是**躺/坐/跪**这类承载面姿势时，默认**不许**在别的姿势之间来回改；要改必须显式
//   `allowPoseChange:true`（只给"人工/总控明确改姿势"的入口用）。
const LYING_POSE = /lie|lying|supine|prone|sleep|躺/i;
const SEATED_POSE = /sit|sitting|kneel|坐|跪/i;

export async function saveSceneRegistry(jobId, scene, { cameras = [], slots = [], space = null, allowPoseChange = false } = {}) {
  const sceneName = String(scene || "").trim();
  const { scenes } = await listPositions(jobId);
  const idx = scenes.findIndex((s) => s.scene === sceneName);
  const prevSlots = idx >= 0 && Array.isArray(scenes[idx].slots) ? scenes[idx].slots : [];
  const poseLocks = [];
  const finalSlots = (Array.isArray(slots) ? slots : []).map((s) => {
    if (allowPoseChange) return s;
    const old = prevSlots.find((o) => String(o?.id) === String(s?.id));
    const oldPose = String(old?.pose || "").trim();
    const newPose = String(s?.pose || "").trim();
    if (!oldPose || !newPose || oldPose === newPose) return s;
    const oldSpecial = LYING_POSE.test(oldPose) || SEATED_POSE.test(oldPose);
    const sameKind = (LYING_POSE.test(newPose) && LYING_POSE.test(oldPose))
      || (SEATED_POSE.test(newPose) && SEATED_POSE.test(oldPose));
    if (!oldSpecial || sameKind) return s;
    poseLocks.push({ id: String(s?.id || ""), occupant: String(s?.occupant || ""), oldPose, newPose });
    return { ...s, pose: oldPose, poseLockedFrom: newPose };
  });
  const reg = { scene: sceneName, space: space && typeof space === "object" ? space : null, cameras, slots: finalSlots };
  const v = validateSceneRegistry(reg);
  if (!v.ok) return { ok: false, errors: v.errors };
  const next = scenes.slice();
  if (idx < 0) next.push(reg); else next[idx] = reg;
  await writeState(jobId, POSITIONS_FILE, { scenes: next });
  if (poseLocks.length) {
    await logEvent(jobId, {
      type: "previs", scene: sceneName, phase: "pose-regression", locked: poseLocks,
      note: `写位置表时拦下 ${poseLocks.length} 个"躺/坐→站/蹲"的姿势回归：已保留上一版姿势（要真改请显式 allowPoseChange）`,
    }).catch(() => {});
    // 同时进问题台账（复发计数），别只在日志里。
    for (const r of poseLocks) {
      await logIssue(jobId, {
        kind: "agent",
        what: `位置表写入：站位「${r.id}${r.occupant ? `·${r.occupant}` : ""}」的姿势被改成「${r.newPose}」，程序保留上一版「${r.oldPose}」（姿势锁定）`,
        evidence: `场景「${sceneName}」：写入口不是排位（空间/复核/补丁）也会改写姿势；白模按错误姿势重建会让躺/坐动作缺失`,
        by: "positions:lock", scene: sceneName, phase: "pose-regression",
        fingerprint: `pose-regression|${sceneName}|${r.id}|${r.oldPose}->${r.newPose}`,
      }).catch(() => {});
    }
  }
  return { ok: true, registry: reg, poseLocks };
}

// 一行摘要（给人看，也进闸门 explain）：场景「X」：机位 N 个（cam-A 从巷口往桥洞看…）；站位 M 个（slot-1 主角甲 朝桥洞…）。
export function registrySummary(reg) {
  if (!reg) return "";
  const cams = (reg.cameras || []).map((c) => `${c.id}${c.desc ? ` ${c.desc}` : ""}`).slice(0, 6).join("；");
  const slots = (reg.slots || []).map((s) => `${s.id}${s.occupant ? ` ${s.occupant}` : "（空）"}${s.facing ? ` ${s.facing}` : ""}`).slice(0, 8).join("；");
  return `场景「${reg.scene}」：机位 ${(reg.cameras || []).length} 个${cams ? `（${cams}）` : ""}；站位 ${(reg.slots || []).length} 个${slots ? `（${slots}）` : ""}`;
}

// 给总控的事实文本：当前已有哪些场景的站位/机位契约（让它知道现状，别重复问）。
export async function positionsFactText(jobId) {
  const { scenes } = await listPositions(jobId);
  if (!scenes.length) return "";
  return "【位置契约（人物×机位注册表，程序只存结构）】\n" + scenes.map((s) => `- ${registrySummary(s)}`).join("\n");
}
