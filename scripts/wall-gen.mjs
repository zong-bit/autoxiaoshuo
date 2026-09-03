// 精确生成「四面完整闭合墙 + 内间隔断 + 门洞过梁 + 前厅店门」锚点。
// 方法：以门洞中心为旋转参考点，把家具包围盒(轴对齐)的矩形房间绕门洞斜转 35°，
// 四个角自然闭合；门洞固定在参考点 => 门永远嵌在墙上门洞里。
// 输出两套编码：
//   fitted 格式(previz):  rotation = 0(沿35°轴)/90(沿125°轴)，previz 渲染时 +35°
//   blocking 格式(编辑器): rotation = 145(35°互补)/55(125°互补)，sceneBuilder 内部 180-rotation
import fs from "node:fs/promises";

const FITTED = "W:/data/generated/previz-multiangle/fitted_layout.json";
const IMAGES = "W:/data/images.json";
const POS_ID = "b3c4165e-8cde-4994-a86d-6c225d571327";

const SLANT = 35;
const THICK = 0.2;
const WALL_H = 2.5;
const DOOR_W = 2.2; // 前厅店门开口宽

const fitted = JSON.parse(await fs.readFile(FITTED, "utf8"));
const P = { x: fitted.shutter.x, z: fitted.shutter.z }; // 门洞中心=内间隔断卷帘门
const innerDoorHalf = fitted.shutter.w / 2;

// 家具+人物占用（世界坐标 + 半尺寸）
const occ = [];
const add = (fx, fy, hx, hz) => {
  occ.push({ wx: (fx / 100) * 10 - 5, wz: 5 - (fy / 100) * 10, hx, hz });
};
for (const a of fitted.anchors || []) {
  if (a.type === "wall") continue; // 墙是派生数据，不得再计入包围盒（否则自引用越跑越大）
  const [w, , d] = a.size.map(Number);
  add(a.floorX ?? a.x, a.floorY ?? a.y, w / 2, d / 2);
}
for (const c of fitted.characters || []) add(c.floorX ?? c.x, c.floorY ?? c.y, 0.35, 0.3);

// 斜向包围盒：在「35°主轴 u / 125°副轴 v」坐标系里求家具+人物的投影范围，
// 再外扩 M，得到斜向房间。这样斜墙必然包住所有家具（旧法"轴对齐盒绕门旋转"会让角落家具跑出墙外）。
const rad = (SLANT * Math.PI) / 180, c = Math.cos(rad), s = Math.sin(rad);
const U = { x: Math.cos(rad), z: Math.sin(rad) };   // 35° 主轴
const V = { x: -Math.sin(rad), z: Math.cos(rad) };  // 125° 副轴
const proj = (p) => ({ u: p.wx * U.x + p.wz * U.z, v: p.wx * V.x + p.wz * V.z });
let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
for (const o of occ) {
  for (const [dx, dz] of [[-o.hx, -o.hz], [o.hx, -o.hz], [-o.hx, o.hz], [o.hx, o.hz]]) {
    const p = proj({ wx: o.wx + dx, wz: o.wz + dz });
    uMin = Math.min(uMin, p.u); uMax = Math.max(uMax, p.u);
    vMin = Math.min(vMin, p.v); vMax = Math.max(vMax, p.v);
  }
}
const M = 0.9;
uMin -= M; uMax += M; vMin -= M; vMax += M;
const uC = (uMin + uMax) / 2, vC = (vMin + vMax) / 2;
const uv2world = (u, v) => ({ x: u * U.x + v * V.x, z: u * U.z + v * V.z });
console.log(`斜向房间: u[${uMin.toFixed(2)}, ${uMax.toFixed(2)}] v[${vMin.toFixed(2)}, ${vMax.toFixed(2)}] (长${(uMax - uMin).toFixed(2)}m 宽${(vMax - vMin).toFixed(2)}m)`);

// 旋转绕门洞中心（保留旧语义：以门洞 P 为房间参考原点，只是不在这里用它生成角落）
const rot = (x, z) => {
  const dx = x - P.x, dz = z - P.z;
  return { x: P.x + dx * c - dz * s, z: P.z + dx * s + dz * c };
};

const walls = []; // {name, wx, wz, len, deg, h}
const addWall = (name, cx, cz, len, deg, h = WALL_H) => {
  walls.push({ name, wx: cx, wz: cz, len, deg, h });
};

const lenU = uMax - uMin, lenV = vMax - vMin;
// 后墙/前墙（35°轴，位于 v=vMin/vMax）
const frontMidU = uC; // 前厅店门开口中心 = 前墙 u 中心
const segL = lenU / 2 - DOOR_W / 2;
const backC = uv2world(uC, vMin);
addWall("后墙", backC.x, backC.z, lenU, 35);
// 前墙分两段（店门开口在中间）
const fl = uv2world(uC, vMax); // 店门开口中心 = 前墙 u 中心（过梁中心即门洞中心）
const fL = uv2world((uMin + (uC - DOOR_W / 2)) / 2, vMax);
const fR = uv2world(((uC + DOOR_W / 2) + uMax) / 2, vMax);
addWall("前墙店门(左)", fL.x, fL.z, segL, 35);
addWall("前墙店门(右)", fR.x, fR.z, segL, 35);
addWall("前厅店门过梁", fl.x, fl.z, DOOR_W + THICK, 35, Math.max(0.15, WALL_H - 2.1));
// 左/右外墙（125°轴，位于 u=uMin/uMax）
const leftC = uv2world(uMin, vC), rightC = uv2world(uMax, vC);
addWall("左外墙", leftC.x, leftC.z, lenV, 125);
addWall("右外墙", rightC.x, rightC.z, lenV, 125);
// 内间隔断（卷帘门在 P，门洞半宽 innerDoorHalf），35°轴，位于 v = P.v
const pv = P.x * V.x + P.z * V.z;
const pu = P.x * U.x + P.z * U.z;
const partL = uv2world((uMin + (pu - innerDoorHalf)) / 2, pv);
const partR = uv2world(((pu + innerDoorHalf) + uMax) / 2, pv);
addWall("内间隔断(左)", partL.x, partL.z, pu - innerDoorHalf - uMin, 35);
addWall("内间隔断(右)", partR.x, partR.z, uMax - (pu + innerDoorHalf), 35);
// 门洞过梁
addWall("门洞过梁", P.x, P.z, fitted.shutter.w + THICK, 35, Math.max(0.15, WALL_H - fitted.shutter.h + 0.05));

const floor = (x, z) => ({
  floorX: Math.round((x + 5) * 100) / 10,
  floorY: Math.round((5 - z) * 100) / 10,
});

// 组装两套格式
const fittedWalls = [];
const blockingWalls = [];
for (const w of walls) {
  const f = floor(w.wx, w.wz);
  // fitted: size [len, thick, h], rotation 0/90（previz 渲染 +35）
  const fittedRot = w.deg === 35 ? 0 : 90;
  fittedWalls.push({ name: w.name, type: "wall", size: [Math.round(w.len * 100) / 100, THICK, w.h], floorX: f.floorX, floorY: f.floorY, rotation: fittedRot });
  // blocking: size 同, rotation = 互补角(145/55)
  const blockRot = w.deg === 35 ? 145 : 55;
  blockingWalls.push({ name: w.name, type: "wall", size: [Math.round(w.len * 100) / 100, THICK, w.h], floorX: f.floorX, floorY: f.floorY, rotation: blockRot });
}

console.log("\n生成的墙（世界坐标 + fitted/blocking 编码）:");
for (let i = 0; i < walls.length; i++) {
  const w = walls[i];
  console.log(`  ${w.name}: center(${w.wx.toFixed(2)},${w.wz.toFixed(2)}) len=${w.len.toFixed(2)}m deg=${w.deg}°  fitted rot=${fittedWalls[i].rotation} floor(${fittedWalls[i].floorX}/${fittedWalls[i].floorY})  block rot=${blockingWalls[i].rotation}`);
}

// 验证：门洞过梁应精确落在门锚点上；四面墙四角应两两重合
const doorAnchor = fitted.anchors.find((a) => a.name === "内间卷帘门开口");
const dxf = doorAnchor.floorX ?? doorAnchor.x, dyf = doorAnchor.floorY ?? doorAnchor.y;
console.log(`  门锚点: floor(${dxf}/${dyf}) = world(${((dxf / 100) * 10 - 5).toFixed(2)}, ${(5 - (dyf / 100) * 10).toFixed(2)})`);
const lintel = blockingWalls.find((w) => w.name === "门洞过梁");
console.log(`  门洞过梁: floor(${lintel.floorX}/${lintel.floorY}) => 与门锚点 ${lintel.floorX === dxf && lintel.floorY === dyf ? "重合 ✓" : "不重合 ✗"}`);
// 四角（斜向房间四角，应两两闭合）
const corners = [
  uv2world(uMin, vMin), uv2world(uMax, vMin), uv2world(uMax, vMax), uv2world(uMin, vMax),
].map((p) => `(${p.x.toFixed(2)},${p.z.toFixed(2)})`);
console.log(`  四角: ${corners.join("  ")}`);

// 应用
const writeFitted = process.argv.includes("--fitted");
const writeBlocking = process.argv.includes("--blocking");
if (writeFitted) {
  const oldWalls = new Set(fitted.anchors.filter((a) => a.type === "wall").map((a) => a.name));
  const kept = fitted.anchors.filter((a) => a.type !== "wall" || !oldWalls.has(a.name));
  fitted.anchors = [...kept, ...fittedWalls];
  await fs.writeFile(FITTED, JSON.stringify(fitted, null, 2), "utf8");
  console.log(`\n[Applied] fitted_layout.json anchors=${fitted.anchors.length} 个`);
}
if (writeBlocking) {
  const images = JSON.parse(await fs.readFile(IMAGES, "utf8"));
  const pos = images.find((i) => i.id === POS_ID);
  const oldWallNames = new Set(["后墙", "左外墙", "右外墙", "内间隔断(左)", "内间隔断(右)", "门洞过梁", "内间铺板隔墙(左)", "内间铺板隔墙(右)", "前墙店门(左)", "前墙店门(右)", "前厅店门过梁"]);
  const kept = (pos.blockingLayout.anchors || []).filter((a) => a.type !== "wall" || !oldWallNames.has(a.name));
  pos.blockingLayout.anchors = [...kept, ...blockingWalls];
  await fs.writeFile(IMAGES, JSON.stringify(images, null, 2), "utf8");
  console.log(`\n[Applied] images.json blockingLayout anchors=${pos.blockingLayout.anchors.length} 个`);
}
console.log("\n(加 --fitted / --blocking 落盘)");