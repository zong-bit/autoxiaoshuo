// 空间基准事实（**唯一一份实现**）：把位置契约里的**坐标**算成"在这个机位下，谁在画面左/中/右、谁在前景"，
// 作为写 H3 提示词时的空间锚。
//
// 为什么要有（用户 2026-10-22：「3D 预演的和草稿不是一个站位啊，是不是提示词描述的问题」）：
//   3D 预演是按 positions.json 的**绝对坐标**渲的（老孙 x=-1.2 左沙发、宗馨薇 x=+1.2 右沙发、
//   男人 x=-0.5 通道中央）。而提示词过去只拿到"机位 desc 文字"，正文常用
//   「相机在 <Subject 2> 的右前方」这种**相对某个人的方位**——模型很容易理解成另一个人/另一侧，
//   于是成片里的人物关系与预演对不上。
//   这里由**程序**做纯几何：机位坐标 × 站位坐标 → 画面方位（左/中/右、前景/背景），
//   让 agent 有一份可照抄的空间事实，不用自己推方位。
//
// 边界：只做几何换算与格式化，不判内容、不改剧情；画面左右是坐标算出来的**结构事实**。
import { getSceneRegistry } from "./positions.js";
import { readState } from "./state.js";
import { safeName } from "./paths.js";

const CENTER_METERS = 0.4; // 横向偏差小于它＝画面中央（人宽约 0.6m，取 0.4m 作阈值）
const FOREGROUND_GAP = 1.5; // 与最近的人差 1.5m 以上才算"明显更近/更远"（同一排沙发不算前后景）

const norm2 = (x, y) => {
  const len = Math.hypot(x, y) || 1;
  return { x: x / len, y: y / len };
};

// 单机的画面方位（纯 2D：x＝左右，y＝纵深；z 忽略）。
//   相机在 P、朝 lookAt；right = forward 绕 z 轴顺时针 90°（世界 +x 在朝 +y 时是画面右）。
export function screenSideOf(camera, slot) {
  if (!Array.isArray(camera?.pos) || !Array.isArray(camera?.lookAt) || !Array.isArray(slot?.pos)) return null;
  const f = norm2(camera.lookAt[0] - camera.pos[0], camera.lookAt[1] - camera.pos[1]);
  const r = { x: f.y, y: -f.x };
  const v = { x: slot.pos[0] - camera.pos[0], y: slot.pos[1] - camera.pos[1] };
  const lateral = v.x * r.x + v.y * r.y; // +＝画面右
  const depth = v.x * f.x + v.y * f.y; // 越大＝离机位越远
  const side = lateral > CENTER_METERS ? "画面右" : lateral < -CENTER_METERS ? "画面左" : "画面中央";
  return { side, lateral: Math.round(lateral * 10) / 10, depth: Math.round(depth * 10) / 10 };
}

// 一个机位下所有人的画面关系（含前景/背景标注）。
export function shotSpaceLines(camera, slots) {
  const items = [];
  for (const s of slots || []) {
    const side = screenSideOf(camera, s);
    if (!side) continue;
    items.push({ occupant: String(s?.occupant || "").trim() || s?.id || "（空位）", id: s?.id || "", facing: String(s?.facing || "").trim(), ...side });
  }
  if (!items.length) return [];
  const byDepth = [...items].sort((a, b) => a.depth - b.depth);
  const nearest = byDepth[0];
  const farthest = byDepth[byDepth.length - 1];
  return items.map((it) => {
    const tags = [it.side];
    if (byDepth.length > 1 && it === nearest && farthest.depth - nearest.depth >= FOREGROUND_GAP) tags.push("离机位最近／前景");
    if (byDepth.length > 1 && it === farthest && farthest.depth - nearest.depth >= FOREGROUND_GAP) tags.push("最远／背景");
    return `${it.occupant}＝${tags.join("、")}${it.facing ? `（朝向：${it.facing}）` : ""}`;
  });
}

// 本场景的**空间基准**事实文本（给 enrich / 预演提示词共用）。
export async function spatialBaseFact(jobId, scene) {
  const reg = await getSceneRegistry(jobId, scene).catch(() => null);
  const cameras = (reg?.cameras || []).filter((c) => Array.isArray(c?.pos) && Array.isArray(c?.lookAt));
  const slots = (reg?.slots || []).filter((s) => Array.isArray(s?.pos));
  if (!cameras.length || !slots.length) return { ok: false, text: "" };
  const slotLines = slots.map((s) => `- ${s.occupant || s.id}：位置 [${s.pos.join(",")}]${String(s.facing || "").trim() ? `、朝向「${s.facing}」` : ""}${s.pose ? `、姿态 ${s.pose}` : ""}`);
  // 场地物件（白模空间体，来自 scene3d/<场景>/space.json 的 boxes）：给每个机位排出"从远到近的画面方位"。
  //   为什么需要（用户 2026-10-22「特写的场景一部分被覆盖了，就是正后面那个部分」）：
  //   只给"人物在画面左/右"不够——特写里人物**正后方是什么**（墙/门框/走廊）决定背景，写错就会被模型糊掉/贴错。
  const spaceRes = await readState(jobId, `scene3d/${safeName(scene, "scene")}/space.json`).catch(() => ({ ok: false }));
  const boxes = spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [];
  const boxLines = cameras.map((c) => {
    const items = boxes
      .filter((b) => b && Array.isArray(b.center) && String(b.name || "").trim() && !/^地面$/.test(String(b.name).trim()))
      .map((b) => ({ name: String(b.name).trim(), ...screenSideOf(c, { pos: b.center }) }))
      .filter((b) => b && b.side)
      .sort((a, b) => b.depth - a.depth)
      .slice(0, 6);
    return items.length
      ? `- ${c.id} 的背景物件（从远到近）：${items.map((b) => `${b.name}＝${b.side}`).join("；")}`
      : "";
  }).filter(Boolean);
  const camLines = cameras.map((c) => {
    const parts = shotSpaceLines(c, slots);
    return `- ${c.id}（${c.lens || "?"}mm，位置 [${c.pos.join(",")}]）→ ${parts.length ? parts.join("；") : "（算不出画面关系）"}`;
  });
  const text = [
    "【空间基准（**程序按位置契约坐标算的几何事实**：机位/站位/画面左右，正文必须与它一致）】",
    `站位（世界坐标；场地纵深方向＝y 越大越靠里）：\n${slotLines.join("\n")}`,
    `各机位看到的画面关系：\n${camLines.join("\n")}`,
    ...(boxLines.length ? [`各机位的背景物件（从远到近；**特写/近景里人物正后方写这里的物件**）：\n${boxLines.join("\n")}`] : []),
    "**写法（硬要求）**：① 不要写「相机在 <Subject N> 的右侧/左侧」这类**相对某个人**的方位——模型会理解错；"
      + "要写成「机位在院子一侧偏右/偏左，朝门洞方向拍；画面左边是…、画面中间是…、画面右边是…」。"
      + "② 三个人的画面左右/前后关系**照上面每个机位那一行写**，不许自己换位置、换朝向、换谁在谁前。"
      + "③ **每个镜头都要写清画框里看得见的背景物件**（尤其特写/近景：人物正后方是什么，照【背景物件】那一行写）——"
      + "**禁止**只写「背景虚化」「背景是雨幕」这类笼统说法；环境参考图只提供材质/光源/结构，**不是**整块贴图。"
      + "④ 预演视频（`<Video 1>`）就是按这套空间渲的：正文与它对不上，成片就会和预演站位不一致。",
  ].join("\n\n");
  return { ok: true, text, cameras: cameras.length, slots: slots.length };
}
