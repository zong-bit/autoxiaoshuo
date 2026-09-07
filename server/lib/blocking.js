import sharp from "sharp";
import path from "node:path";
import fs from "node:fs/promises";
import crypto from "node:crypto";
import { floorToScreen, screenToFloorAtHeight, projectRotation, depthFromFloorY, migrateLayoutProjection, PROJ_MODE, PROJ_GROUND, projectorFor } from "../../shared/layoutProjection.js";
import { CHARACTER_ACTION_NAMES, actionLabel } from "../../shared/characterActions.js";

const POSE_OPTIONS = ["standing", "lying", "sitting"];
const DEPTH_OPTIONS = ["foreground", "midground", "background"];
const PALETTE = ["#ff3b30", "#007aff", "#34c759", "#ff9500", "#af52de"];
const COLOR_NAMES = ["红色", "蓝色", "绿色", "橙色", "紫色"];

// 动作归一化：只认动作目录里的合法名；躺姿不套动画（3D 用放倒+翻身渲染），坐姿缺省坐待机。
function normalizeAction(value, pose) {
  const raw = String(value || "").trim();
  if (pose === "lying") return null;
  if (CHARACTER_ACTION_NAMES.includes(raw)) return raw;
  if (pose === "sitting") return "Sitting_Idle_Loop";
  return "Idle_Loop";
}

export function markerColorName(index) {
  return COLOR_NAMES[index % COLOR_NAMES.length];
}
const LYING_FACE_OPTIONS = ["up", "down", "left", "right"];

function clampPercent(value, fallback = 50) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(Math.min(100, Math.max(0, num)));
}

function clampRotation(value, fallback = 0) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.round(((num % 360) + 360) % 360);
}

function normalizePose(value) {
  const raw = String(value || "").toLowerCase();
  if (POSE_OPTIONS.includes(raw)) return raw;
  if (/躺|卧/.test(String(value || ""))) return "lying";
  if (/坐/.test(String(value || ""))) return "sitting";
  return "standing";
}

function normalizeDepth(value) {
  const raw = String(value || "").toLowerCase();
  if (DEPTH_OPTIONS.includes(raw)) return raw;
  if (/背景|深处|远/.test(String(value || ""))) return "background";
  if (/前景|近处|近景/.test(String(value || ""))) return "foreground";
  return "midground";
}

function normalizeLyingFace(value) {
  const raw = String(value || "").trim().toLowerCase();
  if (LYING_FACE_OPTIONS.includes(raw)) return raw;
  const text = String(value || "");
  if (/俯|趴|脸朝下|面朝下|prone|face\s*down/.test(text)) return "down";
  if (/侧.*左|左.*侧|脸朝左|left/.test(text)) return "left";
  if (/侧.*右|右.*侧|脸朝右|right/.test(text)) return "right";
  if (/仰|平躺|脸朝上|面朝上|supine|face\s*up|back/.test(text)) return "up";
  return "up";
}

export function normalizeBlockingLayout(raw, knownCharacters = [], options = {}) {
  if (!raw || typeof raw !== "object") return null;
  // screenFirst：布局由视觉 LLM 从场景底图读出，画面坐标（x/y）是权威——
  // 底图里的门窗/桌台在哪，标记就落在哪，俯视坐标由反投影推导，保证 2D 标注、3D 白膜与底图三方一致。
  // 默认（false）：俯视坐标是唯一事实源（旧约定），画面坐标由投影重算。
  // 投影用哪台相机：布局带 layout.cam（场景校准拟合产物）用它，否则名义相机兜底——
  // 2D/3D 对应关系随校准自动生效。
  const screenFirst = Boolean(options.screenFirst);
  const proj = projectorFor(raw);
  const rawCharacters = Array.isArray(raw.characters) ? raw.characters : [];
  if (!rawCharacters.length) return null;
  const seen = new Set();
  const characters = [];
  for (const item of rawCharacters.slice(0, 6)) {
    const name = String(item?.name || item?.character || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    const pose = normalizePose(item?.pose);
    const action = normalizeAction(item?.action, pose);
    const rotation = clampRotation(item?.rotation ?? item?.facing);
    const lying = pose === "lying";
    const headDirectionRaw = item?.headDirection ?? item?.headDir ?? item?.head;
    // 躺姿：headDirection 缺省时沿用 rotation 当作头向（旧数据唯一合理推断），面向默认仰卧。
    const headDirection = lying
      ? clampRotation(headDirectionRaw ?? rotation)
      : null;
    const lyingFace = lying ? normalizeLyingFace(item?.lyingFace ?? item?.faceUp) : null;
    const hRaw = Number(item?.h ?? item?.height);
    const h = Number.isFinite(hRaw) ? Math.min(5, Math.max(0, hRaw)) : 0;
    let floorX;
    let floorY;
    let screenX;
    let screenY;
    let hasFloor = true;
    if (screenFirst) {
      screenX = clampPercent(item?.x);
      screenY = clampPercent(item?.y);
      const derived = proj.screenToFloorAtHeight(screenX, screenY, h);
      floorX = derived ? derived.x : clampPercent(item?.x);
      floorY = derived ? derived.y : 100 - screenY;
    } else {
      // 俯视坐标是唯一事实源：LLM 给了显式 floor 坐标时，画面坐标经相机透视投影重算
      // （布局带校准相机时用校准相机——3D 白膜与场景图同机位，画面位置＝场景图上的真实视觉位置），
      // 保证 2D 标注、3D 白膜、运镜预演描述的是同一个空间。旧数据无 floor 时反推兜底、画面坐标保持原值。
      hasFloor = Number.isFinite(Number(item?.floorX)) || Number.isFinite(Number(item?.floorY));
      floorX = clampPercent(item?.floorX ?? item?.x);
      floorY = clampPercent(item?.floorY ?? (100 - clampPercent(item?.y)));
      const projected = hasFloor ? proj.floorToScreen(floorX, floorY, h) : null;
      screenX = projected ? projected.x : clampPercent(item?.x);
      screenY = projected ? projected.y : clampPercent(item?.y);
    }
    // screenFirst：屏幕朝向是权威，世界朝向由反投影推导（斜视/画面边缘处屏幕角≠世界角）；
    // 显式给了 floorRotation 的（编辑器往返数据）直接用。
    const floorRotation = screenFirst
      ? Number.isFinite(Number(item?.floorRotation))
        ? clampRotation(item.floorRotation)
        : proj.screenRotationAt(screenX, screenY, rotation)
      : clampRotation(item?.floorRotation ?? rotation);
    const insideDoorRaw = item?.insideDoor;
    const insideDoor = insideDoorRaw === true || insideDoorRaw === "true" || insideDoorRaw === 1;
    characters.push({
      name,
      x: screenX,
      y: screenY,
      floorX,
      floorY,
      rotation: screenFirst ? rotation : hasFloor ? proj.projectRotationAt(floorX, floorY, floorRotation) : projectRotation(floorRotation),
      floorRotation,
      pose,
      depth: screenFirst || hasFloor ? depthFromFloorY(floorY) : normalizeDepth(item?.depth),
      refLabel: String(item?.refLabel || "").trim(),
      headDirection,
      ...(action ? { action } : {}),
      ...(lying ? { floorHeadDirection: clampRotation(item?.floorHeadDirection ?? headDirection) } : {}),
      lyingFace,
      ...(h > 0 ? { h: Math.round(h * 100) / 100 } : {}),
      ...(insideDoor ? { insideDoor: true } : {}),
      // 人物几何属性（视觉LLM从人物参考图切出，供3D人偶按真实轮廓/朝向渲染）。
      // silhouette：humanoid 占位轮廓（shoulderWidth/bodyWidth/headHeight/bodyHeight 均为0-1比率）；
      // facing：人物面朝三维向量（yaw 度）。两者都不进 blockingFingerprint，改朝/改轮廓不触发重合成。
      ...(item?.silhouette ? { silhouette: item.silhouette } : {}),
      ...(Number.isFinite(Number(item?.facing?.yaw))
        ? { facing: { yaw: clampRotation(item.facing.yaw) } }
        : {}),
    });
  }
  if (!characters.length) return null;
  const missing = knownCharacters.filter((name) => !seen.has(name));
  const anchors = (Array.isArray(raw.anchors) ? raw.anchors : [])
    .map((item) => {
      const name = String(item?.name || "").trim();
      if (!name) return null;
      let anchorFloorX;
      let anchorFloorY;
      let anchorX;
      let anchorY;
      if (screenFirst) {
        anchorX = clampPercent(item?.x);
        anchorY = clampPercent(item?.y);
        const derived = proj.screenToFloorAtHeight(anchorX, anchorY, 0);
        anchorFloorX = derived ? derived.x : anchorX;
        anchorFloorY = derived ? derived.y : 100 - anchorY;
      } else {
        const anchorHasFloor =
          Number.isFinite(Number(item?.floorX)) || Number.isFinite(Number(item?.floorY));
        anchorFloorX = clampPercent(item?.floorX ?? item?.x);
        anchorFloorY = clampPercent(item?.floorY ?? (100 - clampPercent(item?.y)));
        const anchorProjected = anchorHasFloor ? proj.floorToScreen(anchorFloorX, anchorFloorY) : null;
        anchorX = anchorProjected ? anchorProjected.x : clampPercent(item?.x);
        anchorY = anchorProjected ? anchorProjected.y : clampPercent(item?.y);
      }
      const anchor = {
        name,
        x: anchorX,
        y: anchorY,
        floorX: anchorFloorX,
        floorY: anchorFloorY,
      };
      const type = String(item?.type || "").trim();
      if (type) anchor.type = type;
      if (
        Array.isArray(item?.size) &&
        item.size.length === 3 &&
        item.size.every((value) => Number.isFinite(Number(value)))
      ) {
        anchor.size = item.size.map((value) => Math.min(10, Math.max(0.1, Number(value))));
      }
      if (item?.rotation != null && Number.isFinite(Number(item.rotation))) {
        anchor.rotation = ((Number(item.rotation) % 360) + 360) % 360;
      }
      // 门洞矩形（画面百分比）：x/y=门槛线（下沿中心），w=洞口宽，hTop=上沿。
      // 有这三个值，"人在不在门里"就是坐标落在矩形内的几何判定，不再靠视觉模型猜。
      const isDoor = type === "door" || /门/.test(name);
      const doorW = Number(item?.w ?? item?.doorW);
      const doorHTop = Number(item?.hTop ?? item?.doorHTop);
      if (isDoor && Number.isFinite(doorW) && Number.isFinite(doorHTop)) {
        anchor.w = Math.min(60, Math.max(3, doorW));
        anchor.hTop = Math.min(95, Math.max(0, doorHTop));
      } else if (isDoor) {
        // 兜底推导：视觉模型没输出 w/hTop 时，用 3D 门框尺寸经相机投影出矩形，
        // 门几何不降级为语义猜测——门里门外保持确定性判定。
        const rect = deriveDoorRectFromSize(anchorFloorX, anchorFloorY, anchorY, anchor.size, anchor.rotation ?? 0, proj);
        if (rect) {
          anchor.w = rect.w;
          anchor.hTop = rect.hTop;
        }
      }
      return anchor;
    })
    .filter(Boolean)
    // 上限 32：img2scene 真实锚点常态 20~31 个（墙+家具），白膜确认门往返不能把它们截丢；
    // LLM 推断路径本就 ≤8 个不受影响。
    .slice(0, 32);
  const camSpec = raw.cam ? raw.cam : null;
  return { characters, anchors, missing, proj: PROJ_MODE, ...(camSpec ? { cam: camSpec } : {}) };
}

export function blockingFingerprint(layout, sceneImageId) {
  if (!layout || !Array.isArray(layout.characters)) return null;
  const parts = [
    String(sceneImageId || ""),
    ...layout.characters.map((item) =>
      [item.name, item.x, item.y, item.floorX ?? item.x, item.floorY ?? item.y, item.rotation, item.floorRotation ?? item.rotation, item.pose, item.depth, item.refLabel, item.headDirection, item.floorHeadDirection ?? item.headDirection, item.lyingFace, item.h || 0, item.insideDoor ? 1 : 0].join("|"),
    ),
    ...(layout.anchors || []).map((item) =>
      // 锚点只取位置参与指纹：type/size/rotation 是 3D 白膜形态字段，不影响 2D 成图内容，变化不应触发位置图重合成
      [item.name, item.x, item.y, item.floorX ?? item.x, item.floorY ?? item.y].join("|"),
    ),
  ];
  return crypto.createHash("md5").update(parts.join(";;")).digest("hex").slice(0, 12);
}

// ── 门洞几何（确定性判定，替代视觉模型"猜"）────────────────────────
// 3D 门框尺寸（宽×深×高，米）→ 画面门洞矩形：门宽轴两端点与门楣高度经布局相机投影。
// 罗盘角 F 的朝向向量＝(sinF, 0, -cosF)，门宽轴＝垂直于朝向的水平轴 (cosF, 0, sinF)；
// floor 坐标里 1 米＝100/PROJ_GROUND 个百分点，世界 Z 增大 → floorY 减小。
function deriveDoorRectFromSize(fx, fy, screenBottomY, size, rotation, proj) {
  if (!Array.isArray(size) || size.length < 3) return null;
  const projector = proj || projectorFor(null);
  const [wM, , hM] = size;
  if (!(wM > 0.1) || !(hM > 0.1)) return null;
  const halfPct = (wM / 2) * (100 / PROJ_GROUND);
  const rad = (rotation * Math.PI) / 180;
  const dx = halfPct * Math.cos(rad);
  const dy = halfPct * Math.sin(rad);
  const a = projector.floorToScreen(fx - dx, fy + dy, 0);
  const b = projector.floorToScreen(fx + dx, fy - dy, 0);
  const top = projector.floorToScreen(fx, fy, hM);
  const w = Math.abs(b.x - a.x);
  const hTop = Math.min(top.y, screenBottomY - 3);
  if (!(w >= 3 && w <= 60) || !(hTop >= 0 && hTop <= 95)) return null;
  return { w: Math.round(w), hTop: Math.round(hTop) };
}

// 门锚点：x/y＝门槛线（门洞下沿中心），w＝洞口画面宽度百分比，hTop＝门洞上沿 y。
// 门洞矩形 = [x-w/2, x+w/2] × [hTop, y]。缺 w/hTop 的旧门锚点返回 null，降级为语义判定。
export function doorBounds(anchor) {
  if (!anchor) return null;
  const type = String(anchor.type || "");
  if (type !== "door" && !/门/.test(String(anchor.name || ""))) return null;
  const x = Number(anchor.x);
  const y = Number(anchor.y);
  const w = Number(anchor.w);
  const hTop = Number(anchor.hTop);
  if (![x, y, w, hTop].every(Number.isFinite)) return null;
  if (w < 3 || w > 60 || y - hTop < 3 || y > 100 || hTop < 0) return null;
  return { x0: x - w / 2, x1: x + w / 2, y0: hTop, y1: y };
}

// 门内人物合法区：门洞矩形内偏深处侧。洞口下沿往上 30% 高度是"门口"禁区
// （站在那＝挡门洞，不是门内），上沿往下 10% 避开门楣。
export function insideDoorZone(bounds) {
  const h = bounds.y1 - bounds.y0;
  return {
    x0: bounds.x0 + Math.max(1, (bounds.x1 - bounds.x0) * 0.08),
    x1: bounds.x1 - Math.max(1, (bounds.x1 - bounds.x0) * 0.08),
    y0: bounds.y0 + h * 0.1,
    y1: bounds.y1 - h * 0.3,
  };
}

// 画面坐标点落在门洞矩形内（含门口禁区）→ 视觉上"在门里"；
// 落在合法区 → "内间深处"达标。判定纯几何，无需理解画面。
export function classifyDoorPosition(point, bounds) {
  const inRect =
    point.x >= bounds.x0 && point.x <= bounds.x1 && point.y >= bounds.y0 && point.y <= bounds.y1;
  if (!inRect) return "outside";
  const zone = insideDoorZone(bounds);
  const inZone = point.x >= zone.x0 && point.x <= zone.x1 && point.y >= zone.y0 && point.y <= zone.y1;
  return inZone ? "inside" : "at-doorway";
}

// 找人物的门洞：多门时取矩形离人物最近的。
export function nearestDoor(layout, point) {
  const doors = (layout?.anchors || []).map(doorBounds).filter(Boolean);
  if (!doors.length) return null;
  return doors.reduce((best, bounds) => {
    const dx = Math.max(bounds.x0 - point.x, 0, point.x - bounds.x1);
    const dy = Math.max(bounds.y0 - point.y, 0, point.y - bounds.y1);
    if (!best) return { bounds, dist: Math.hypot(dx, dy) };
    return Math.hypot(dx, dy) < best.dist ? { bounds, dist: Math.hypot(dx, dy) } : best;
  }, null)?.bounds || null;
}

// 门内人物坐标几何约束：越界的钳进门内合法区（画面坐标权威，floor 同步反解）。
// 应用在布局归一化之后（生成路径与人工编辑保存路径都走），保证 H3 拿到的坐标
// 一定落在门洞里——"站门口/门外"从源头写不进去。
export function constrainDoorLayout(layout) {
  if (!layout || !Array.isArray(layout.characters) || !layout.characters.length) return layout;
  if (!(layout.anchors || []).some((anchor) => doorBounds(anchor))) return layout;
  const proj = projectorFor(layout);
  const changed = [];
  const characters = layout.characters.map((char) => {
    if (!char.insideDoor) return char;
    const bounds = nearestDoor(layout, char);
    if (!bounds) return char;
    const zone = insideDoorZone(bounds);
    const fx = Math.round(Math.min(zone.x1, Math.max(zone.x0, char.x)));
    const fy = Math.round(Math.min(zone.y1, Math.max(zone.y0, char.y)));
    if (fx === char.x && fy === char.y) return char;
    changed.push(`${char.name} ${Math.round(char.x)}%,${Math.round(char.y)}%→${fx}%,${fy}%`);
    const floor = proj.screenToFloorAtHeight(fx, fy, char.h || 0);
    return { ...char, x: fx, y: fy, floorX: floor.x, floorY: floor.y };
  });
  return { ...layout, characters, ...(changed.length ? { doorConstrained: changed } : {}) };
}

function poseLabel(pose) {
  if (pose === "lying") return "躺";
  if (pose === "sitting") return "坐";
  return "站";
}

function depthLabel(depth) {
  if (depth === "background") return "深处";
  if (depth === "foreground") return "近处";
  return "中景";
}

function directionLabel(rotation) {
  const dirs = ["朝向画面正上方", "朝向画面右上", "朝向画面右侧", "朝向画面右下", "朝向画面正下方", "朝向画面左下", "朝向画面左侧", "朝向画面左上"];
  return dirs[Math.round((rotation % 360) / 45) % 8];
}

function oppositeDirectionLabel(rotation) {
  return directionLabel((rotation + 180) % 360);
}

export function lyingFaceLabel(lyingFace) {
  if (lyingFace === "down") return "俯卧（趴着，脸朝下贴台面，镜头看不到她的脸）";
  if (lyingFace === "left") return "左侧躺（脸朝画面左侧，镜头看到侧脸）";
  if (lyingFace === "right") return "右侧躺（脸朝画面右侧，镜头看到侧脸）";
  return "仰卧（平躺，脸朝上正对镜头方向，可看到面部）";
}

export function layoutToText(layout) {
  if (!layout || !Array.isArray(layout.characters) || !layout.characters.length) return "";
  const lines = layout.characters.map((item, index) => {
    const sceneArea = `${depthLabel(item.depth)}${item.x < 40 ? "偏左" : item.x > 60 ? "偏右" : "居中"}${item.y < 40 ? "上" : item.y > 60 ? "下" : "中部"}（画面约 ${item.x}% ${item.y}% 处）`;
    let orientation;
    if (item.pose === "lying") {
      const headDir = directionLabel(item.headDirection ?? item.rotation).replace("朝向画面", "头朝画面");
      const footDir = oppositeDirectionLabel(item.headDirection ?? item.rotation).replace("朝向画面", "脚朝画面");
      orientation = `${lyingFaceLabel(item.lyingFace)}，${headDir}，${footDir}`;
    } else {
      orientation = directionLabel(item.rotation);
    }
    const elevation =
      item.h && item.h > 0.05
        ? `，位于离地约 ${item.h} 米处（如台面/床面上）`
        : "";
    const actionText = item.action ? `，动作：${actionLabel(item.action)}` : "";
    const doorText = item.insideDoor
      ? (() => {
          const bounds = nearestDoor(layout, item);
          if (!bounds) return "";
          const zone = insideDoorZone(bounds);
          return `，在门洞（x${Math.round(bounds.x0)}-${Math.round(bounds.x1)}%、y${Math.round(bounds.y0)}-${Math.round(bounds.y1)}%）内偏深处侧——人物必须画在门洞开口里靠深处（脚部坐标落在 x${Math.round(zone.x0)}-${Math.round(zone.x1)}%、y${Math.round(zone.y0)}-${Math.round(zone.y1)}% 区域），是透过门洞看到的较小身影，不得站在洞口近端挡门洞`;
        })()
      : "";
    return `${index + 1}. ${item.name}：${poseLabel(item.pose)}姿，${sceneArea}${doorText}，${orientation}${elevation}${actionText}${item.refLabel ? `，对应参考图「${item.refLabel}」` : ""}`;
  });
  const anchorLines = (layout.anchors || []).map((item) => {
    const sizeText =
      Array.isArray(item.size) && item.size.length === 3
        ? `（约 ${item.size[0]}米宽×${item.size[1]}米深×${item.size[2]}米高）`
        : "";
    return `${item.name}在画面约 ${item.x}% ${item.y}% 处${sizeText}`;
  });
  return [lines.join("；"), anchorLines.length ? `参照物：${anchorLines.join("；")}` : ""]
    .filter(Boolean)
    .join("。");
}

function floorDirectionLabel(rotation) {
  const dirs = ["朝画面深处", "朝深处偏右", "朝画面右侧", "朝近处偏右", "朝画面近处（观众侧）", "朝近处偏左", "朝画面左侧", "朝深处偏左"];
  return dirs[Math.round((rotation % 360) / 45) % 8];
}

export function layoutToFloorText(rawLayout) {
  // 旧投影存量布局先迁移到名义相机透视（以画面坐标为锚反投影俯视坐标），
  // 否则运镜规划拿到的俯视描述与已生成位置图的画面内容对不上。
  const layout = migrateLayoutProjection(rawLayout);
  if (!layout || !Array.isArray(layout.characters) || !layout.characters.length) return "";
  const header = "俯视平面图（上=画面深处，下=画面近处/观众侧，左=画面左，右=画面右；坐标为平面百分比，x 从左到右、y 从近处到深处）";
  const lines = layout.characters.map((item, index) => {
    const fx = item.floorX ?? item.x;
    const fy = item.floorY ?? item.y;
    const area = `平面 x${fx}% y${fy}%（${fx < 40 ? "左" : fx > 60 ? "右" : "中"}${fy < 40 ? "·近处" : fy > 60 ? "·深处" : "·中部"}）`;
    let orientation;
    if (item.pose === "lying") {
      const headDir = floorDirectionLabel(item.floorHeadDirection ?? item.headDirection ?? item.rotation);
      const footDir = floorDirectionLabel(((item.floorHeadDirection ?? item.headDirection ?? item.rotation) + 180) % 360);
      orientation = `躺姿，头${headDir}，脚${footDir}`;
    } else {
      orientation = `${poseLabel(item.pose)}姿，${floorDirectionLabel(item.floorRotation ?? item.rotation)}`;
    }
    const elevation = item.h && item.h > 0.05 ? `，离地 ${item.h} 米（在家具上）` : "";
    return `${index + 1}. ${item.name}：${area}，${orientation}${elevation}`;
  });
  const anchorLines = (layout.anchors || []).map((item) => {
    const fx = item.floorX ?? item.x;
    const fy = item.floorY ?? item.y;
    const sizeText =
      Array.isArray(item.size) && item.size.length === 3
        ? `，尺寸 ${item.size[0]}×${item.size[1]}×${item.size[2]}米`
        : "";
    const rotText = item.rotation != null ? `，正面${floorDirectionLabel(item.rotation)}` : "";
    return `${item.name}（${item.type || "家具"}）位于平面 x${fx}% y${fy}%${sizeText}${rotText}`;
  });
  return [header, `人物：${lines.join("；")}`, anchorLines.length ? `参照物：${anchorLines.join("；")}` : ""]
    .filter(Boolean)
    .join("\n");
}

async function svgTextForSharp(text, x, y, fontSize, fill) {
  const escaped = String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  return `<text x="${x}" y="${y}" font-size="${fontSize}" fill="${fill}" font-family="sans-serif" font-weight="bold" text-anchor="middle" stroke="#000000" stroke-width="${Math.max(2, fontSize / 12)}" paint-order="stroke">${escaped}</text>`;
}

export async function renderAnnotatedBase({ scenePath, layout, outputPath, minimal = false }) {
  const base = sharp(scenePath);
  const meta = await base.metadata();
  const width = Math.min(meta.width || 1280, 1920);
  const height = Math.round((width / (meta.width || 16)) * (meta.height || 9));
  const parts = [];
  const markerRadius = Math.round(width * 0.028);
  const fontSize = Math.round(width * 0.022);

  if (!minimal) {
    for (const item of layout.anchors || []) {
      const cx = Math.round((item.x / 100) * width);
      const cy = Math.round((item.y / 100) * height);
      const rectW = Math.round(width * 0.06);
      const rectH = Math.round(width * 0.014);
      parts.push(
        `<rect x="${cx - rectW / 2}" y="${cy - rectH / 2}" width="${rectW}" height="${rectH}" fill="none" stroke="#ffffff" stroke-width="${Math.max(2, width / 640)}" stroke-dasharray="${Math.round(width / 160)},${Math.round(width / 240)}" rx="${Math.round(rectH / 4)}" />`,
      );
      parts.push(await svgTextForSharp(item.name, cx, cy - rectH / 2 - fontSize * 0.4, fontSize, "#ffffff"));
    }
  }

  for (const [index, item] of layout.characters.entries()) {
    const color = PALETTE[index % PALETTE.length];
    const cx = Math.round((item.x / 100) * width);
    const cy = Math.round((item.y / 100) * height);
    const r = Math.max(9, Math.round(markerRadius * 0.78));
    const facingDeg = item.pose === "lying" ? (item.headDirection ?? item.rotation) : item.rotation;
    const rad = (facingDeg * Math.PI) / 180;
    const fx = Math.sin(rad);
    const fy = -Math.cos(rad);
    const px = Math.cos(rad);
    const py = Math.sin(rad);
    const P = (d, s = 0) => [
      Math.round(cx + fx * d + px * s),
      Math.round(cy + fy * d + py * s),
    ];
    const shoulderW = r * 1.7;
    const legOff = r * 0.52;
    const outline = Math.max(2, Math.round(width / 720));
    const line = (a, b, strokeW, opacity) => {
      const [x1, y1] = a;
      const [x2, y2] = b;
      return `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="${color}" stroke-width="${Math.round(strokeW)}" stroke-linecap="round" stroke-opacity="${opacity}" />`;
    };
    const dot = (a, radius, opacity = 0.85) => {
      const [x, y] = a;
      return `<circle cx="${x}" cy="${y}" r="${Math.round(radius)}" fill="${color}" fill-opacity="${opacity}" stroke="${color}" stroke-width="${outline}" />`;
    };
    const isLying = item.pose === "lying";
    const isSitting = item.pose === "sitting";

    parts.push(line(P(r * 0.8, -shoulderW), P(r * 0.8, shoulderW), r * 0.6, 0.95));
    parts.push(line(P(r * 0.8), P(-r * 1.5), r * 1.35, 0.5));
    parts.push(dot(P(r * 0.8, -shoulderW * 1.12), r * 0.34));
    parts.push(dot(P(r * 0.8, shoulderW * 1.12), r * 0.34));

    const hipD = isSitting ? -r * 1.2 : -r * 1.5;
    if (isSitting) {
      const footD = r * 0.6;
      parts.push(line(P(hipD, -legOff), P(footD, -legOff * 1.5), r * 0.5, 0.8));
      parts.push(line(P(hipD, legOff), P(footD, legOff * 1.5), r * 0.5, 0.8));
      parts.push(dot(P(footD + r * 0.3, -legOff * 1.6), r * 0.3));
      parts.push(dot(P(footD + r * 0.3, legOff * 1.6), r * 0.3));
    } else {
      const legEnd = isLying ? -r * 2.7 : -r * 2.6;
      parts.push(line(P(hipD, -legOff), P(legEnd, -legOff), r * 0.5, 0.8));
      parts.push(line(P(hipD, legOff), P(legEnd, legOff), r * 0.5, 0.8));
      parts.push(dot(P(legEnd - r * 0.1, -legOff), r * 0.3));
      parts.push(dot(P(legEnd - r * 0.1, legOff), r * 0.3));
    }

    const headC = P(r * 1.9);
    parts.push(
      `<circle cx="${headC[0]}" cy="${headC[1]}" r="${Math.round(r * 0.8)}" fill="${color}" fill-opacity="0.85" stroke="${color}" stroke-width="${outline * 2}" />`,
    );

    const amber = "#ff9500";
    if (isLying) {
      const face = item.lyingFace || "up";
      if (face === "up") {
        parts.push(
          `<circle cx="${headC[0]}" cy="${headC[1]}" r="${Math.round(r * 0.42)}" fill="${amber}" stroke="#1c1c1e" stroke-width="${outline}" />`,
        );
      } else if (face === "down") {
        parts.push(
          `<path d="M ${headC[0] - Math.round(r * 0.5)} ${headC[1] + Math.round(r * 0.3)} q ${Math.round(r * 0.5)} ${Math.round(r * 0.55)} ${Math.round(r * 1.0)} 0" stroke="#1c1c1e" stroke-width="${Math.max(2, Math.round(r * 0.18))}" fill="none" stroke-linecap="round" />`,
        );
      } else {
        const side = face === "left" ? -1 : 1;
        const tip = [headC[0] + Math.round(px * side * r * 1.05), headC[1] + Math.round(py * side * r * 1.05)];
        const b1 = [headC[0] + Math.round(px * side * r * 0.3 + fx * r * 0.42), headC[1] + Math.round(py * side * r * 0.3 + fy * r * 0.42)];
        const b2 = [headC[0] + Math.round(px * side * r * 0.3 - fx * r * 0.42), headC[1] + Math.round(py * side * r * 0.3 - fy * r * 0.42)];
        parts.push(
          `<polygon points="${tip[0]},${tip[1]} ${b1[0]},${b1[1]} ${b2[0]},${b2[1]}" fill="${amber}" stroke="#1c1c1e" stroke-width="${outline}" />`,
        );
      }
    } else {
      const tip = [headC[0] + Math.round(fx * r * 0.92), headC[1] + Math.round(fy * r * 0.92)];
      const b1 = [headC[0] + Math.round(px * r * 0.42), headC[1] + Math.round(py * r * 0.42)];
      const b2 = [headC[0] - Math.round(px * r * 0.42), headC[1] - Math.round(py * r * 0.42)];
      parts.push(
        `<polygon points="${tip[0]},${tip[1]} ${b1[0]},${b1[1]} ${b2[0]},${b2[1]}" fill="${amber}" stroke="#1c1c1e" stroke-width="${outline}" />`,
      );
    }

    if (!minimal) {
      const faceTag = isLying
        ? item.lyingFace === "down"
          ? "俯卧"
          : item.lyingFace === "left"
            ? "侧躺·脸朝左"
            : item.lyingFace === "right"
              ? "侧躺·脸朝右"
              : "仰卧"
        : "";
      const labelY = headC[1] + Math.round(r * 2.4);
      parts.push(
        await svgTextForSharp(item.name, cx, labelY, fontSize + Math.round(width / 240), color),
      );
      if (faceTag) {
        parts.push(await svgTextForSharp(faceTag, headC[0], headC[1] - Math.round(r * 1.35), Math.round(fontSize * 0.85), "#ffffff"));
      }
    }
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${parts.join("\n")}</svg>`;
  await sharp(scenePath)
    .resize(width, height, { fit: "cover" })
    .composite([{ input: Buffer.from(svg), top: 0, left: 0 }])
    .png()
    .toFile(outputPath);
  return outputPath;
}

export async function ensureTempDir(dir) {
  await fs.mkdir(dir, { recursive: true });
  return dir;
}

export function tempAnnotatedPath(dir, fingerprint) {
  return path.join(dir, `annotated_${fingerprint || Date.now()}.png`);
}
