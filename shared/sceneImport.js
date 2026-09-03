// img2scene → 工作台布局 归一化换算（前后端共用，纯函数）。
//
// img2scene 产出：世界坐标（y-up，相机朝 -Z），房间 center(米, x/z) + size(长/宽,米)，
// 物体 bbox/centerFloor/sizeMeters（真实米制）。
// 工作台布局：floor 0-100 百分比 + 10 米虚拟地板（PROJ_GROUND），锚点 size 也用米。
//
// 归一化策略：把房间整体放进 10×10 虚拟地板居中，统一缩放 scale，
// 房间内每面墙/每个物体都按同一变换落到 floor 百分比 —— 比例真实、物体相对关系不变，
// 复用工作台整套相机/朝向/人物基础设施，无需改动存量 floor 逻辑。
import { PROJ_GROUND, worldToFloor } from "./layoutProjection.js";

// 房间外扩保证有站人空间（人不得贴着墙）：墙框留出内缩余量，物体落点据此限位。
export const WALL_INNER_PAD = 0.15;

export function computeSceneTransform(report) {
  const room = report?.room || {};
  const roomL = Number(room.sizeMeters?.[0]) || 10;
  const roomW = Number(room.sizeMeters?.[1]) || 6;
  const cx = Number(room.center?.[0]) || 0;
  const cz = Number(room.center?.[1]) || 0;
  const scale = Math.min(PROJ_GROUND / roomL, PROJ_GROUND / roomW);
  const padX = (PROJ_GROUND - roomL * scale) / 2; // 缩放后剩余留白，均匀铺在两侧居中
  const padZ = (PROJ_GROUND - roomW * scale) / 2;
  return { roomL, roomW, center: [cx, cz], scale, padX, padZ };
}

// 世界坐标（x/z）→ 工作台世界坐标（x/z，y 恒 0，地板平面）
export function sceneWorldToFloor(report, wx, wz) {
  const { roomL, roomW, center, scale, padX } = computeSceneTransform(report);
  // 房间局部坐标（左下角为原点）→ 缩放 → 铺到虚拟地板（居中，左/近端对齐 -5）
  const localX = wx - (center[0] - roomL / 2);
  const localZ = wz - (center[1] - roomW / 2); // 数值越大=越近（世界 z 正侧）
  const wx2 = -PROJ_GROUND / 2 + padX + localX * scale;
  const wz2 = -(roomW * scale) / 2 + localZ * scale;
  return worldToFloor(wx2, wz2);
}

// 米制尺寸 → scale 后的米（用于 anchor.size）
export function sceneMeters(report, value) {
  const { scale } = computeSceneTransform(report);
  return Math.min(9, Math.max(0.15, Number(value) * scale));
}

// 白模 OBJ 的放置参数：把 img2scene 世界坐标 P 映射到工作台虚拟地板世界。
//   world = postTranslate + scale * (P - preTranslate)
// preTranslate 取房间局部左下角 (cx-L/2, 0, cz-W/2)（O 减后世界点正好以房间左下角为原点），
// scale 统一缩放，postTranslate 把缩放后房间铺到 10m 地板居中（与 sceneWorldToFloor 完全一致）。
// 前端用它套 THREE.Group（outer.position=post · outer.scale=scale · root.position=pre），人偶/相机同地板系即可对齐。
export function sceneObjPlacement(report) {
  const { roomL, roomW, center, scale, padX } = computeSceneTransform(report);
  return {
    scale,
    preTranslate: [center[0] - roomL / 2, 0, center[1] - roomW / 2],
    postTranslate: [-PROJ_GROUND / 2 + padX, 0, -(roomW * scale) / 2],
  };
}

// 由 report 生成工作台 anchors（墙 + 物体），含完整 floor/尺寸/旋转。
// 墙体四面板壁 rendered 为 wall，物体按 bbox 尺寸映射为 object/cabinet/table。
export function anchorsFromScene(report, options = {}) {
  const wallMode = options.wallMode ?? "semi";
  if (!report?.room) return { anchors: [], room: null };
  const { roomL, roomW, center, scale, padX, padZ } = computeSceneTransform(report);
  const anchors = [];
  const mkAnchor = (name, wx, wz, [w, d, h], type, rotation = 0) => {
    const f = sceneWorldToFloor(report, wx, wz);
    anchors.push({
      name,
      type,
      x: f.x,
      y: f.y,
      floorX: f.x,
      floorY: f.y,
      size: [sceneMeters(report, w), sceneMeters(report, d), sceneMeters(report, h)],
      rotation,
    });
  };
  // 四面墙：以房间四边中心为锚点，尺寸 = 墙长 × 薄厚 × 墙高
  const wallH = 2.5;
  const thick = 0.2 * scale;
  if (wallMode !== "none") {
    // 南墙（近端）
    mkAnchor("南墙", center[0], center[1] + roomW / 2, [roomL, thick, wallH * scale], "wall", 0);
    // 北墙（远端）
    mkAnchor("北墙", center[0], center[1] - roomW / 2, [roomL, thick, wallH * scale], "wall", 0);
    // 西墙（x 左端）
    mkAnchor("西墙", center[0] - roomL / 2, center[1], [thick, roomW, wallH * scale], "wall", 0);
    // 东墙（x 右端）
    mkAnchor("东墙", center[0] + roomL / 2, center[1], [thick, roomW, wallH * scale], "wall", 0);
  }
  // 物体：bbox 中线下沿贴地，type 按尺寸比例推断
  for (const obj of report.objects || []) {
    const [l, w, h] = obj.sizeMeters || [1, 1, 1];
    const [bx, bz] = obj.centerFloor || obj.bbox?.[0] || [];
    const relH = obj.heightAboveFloor ?? h;
    const type = inferObjectType(l, w, h);
    if (l >= roomL * 0.85 || w >= roomW * 0.85) continue; // 巨型簇=房间残体，丢弃
    mkAnchor(`物体${anchors.length - (wallMode !== "none" ? 4 : 0) + 1}`, bx, bz, [l, w, relH], type);
  }
  return { anchors, room: { roomL, roomW, center, scale, padX, padZ, wallH } };
}

// 物体类型推断：门(高且窄)/柜(高且深)/桌(扁而宽)/床(长而矮)/一般道具
export function inferObjectType(l, w, h) {
  const aspect = l / Math.max(w, 0.01);
  if (h > 1.9 && Math.min(l, w) < 0.8) return "door";
  if (h > 0.9 && (l < 0.8 || w < 0.8)) return "cabinet";
  if (aspect > 2.2 && h < 0.7) return "bed";
  if (h < 0.6 && aspect < 2.2) return "table";
  return "object";
}