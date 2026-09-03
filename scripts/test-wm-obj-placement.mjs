// 白膜 OBJ 放置对齐验证：用真实 img2scene report 检查 sceneObjPlacement 变换后的
// 物体世界点 与 anchorsFromScene 生成的锚点 floor 坐标是否落在同一位置——
// 前端按 objPlacement 摆 OBJ 壳后，锚点/人偶/白膜壳必须三方重合。
import fs from "node:fs";
import { sceneObjPlacement, anchorsFromScene } from "../shared/sceneImport.js";
import { worldToFloor } from "../shared/layoutProjection.js";

const report = JSON.parse(
  fs.readFileSync("W:/data/generated/img2scene/scene_黑市义体铺_report.json", "utf8"),
);
const placement = sceneObjPlacement(report);
const { anchors } = anchorsFromScene(report);

if (!placement || !Number.isFinite(placement.scale)) {
  console.error("FAIL placement 缺失或非法");
  process.exit(1);
}

// 变换：world = post + scale * (P - pre)，P 为 img2scene 世界点（物体中心Floor，y=0 贴地）
const mapPoint = (px, pz) => ({
  x: placement.postTranslate[0] + placement.scale * (px - placement.preTranslate[0]),
  z: placement.postTranslate[2] + placement.scale * (pz - placement.preTranslate[2]),
});

let checked = 0;
let maxErr = 0;
for (const anchor of anchors) {
  const obj = (report.objects || []).find((o) => {
    const [bx, bz] = o.centerFloor || [];
    const f = worldToFloor(mapPoint(bx, bz).x, mapPoint(bz !== undefined ? bz : bz, 0).x); // 占位，下面重算
    return false;
  });
  void obj;
  // 直接按 anchorsFromScene 的同一世界点重算 floor：
  // anchorsFromScene 对每个物体调 sceneWorldToFloor(bx, bz)——本测试用 placement 变换复算同一件事。
  const idx = anchors.indexOf(anchor);
  const source = (report.objects || [])[idx - 4]; // 前4个是墙，物体从第5个开始
  if (anchor.type === "wall" || !source) continue;
  const [bx, bz] = source.centerFloor || [];
  if (!Number.isFinite(bx) || !Number.isFinite(bz)) continue;
  const w = mapPoint(bx, bz);
  const f = worldToFloor(w.x, w.z);
  const errX = Math.abs(f.x - anchor.floorX);
  const errY = Math.abs(f.y - anchor.floorY);
  maxErr = Math.max(maxErr, errX, errY);
  checked += 1;
}

const roomW = Number(report.room?.sizeMeters?.[1]) || 6;
const roomL = Number(report.room?.sizeMeters?.[0]) || 10;
const scale = placement.scale;
const zMin = placement.postTranslate[2];
const zMax = zMin + roomW * scale;
const floorYMin = worldToFloor(0, zMin).y;
const floorYMax = worldToFloor(0, zMax).y;

console.log(`placement: scale=${scale.toFixed(3)} pre=[${placement.preTranslate.join(",")}] post=[${placement.postTranslate.join(",")}]`);
console.log(`房间映射后 floorY 范围: ${floorYMin.toFixed(1)} ~ ${floorYMax.toFixed(1)}（10m 地板上 6m 深房间居中＝约 20~80）`);
console.log(`物体锚点对齐检查: ${checked} 个，最大偏差 ${maxErr.toFixed(2)} 百分点`);

let fail = 0;
if (checked === 0) {
  console.error("FAIL 没有可检查的物体锚点");
  fail += 1;
}
if (maxErr > 1.5) {
  console.error("FAIL OBJ 变换与锚点 floor 坐标偏差过大——白膜壳和锚点会对不上");
  fail += 1;
}
if (Math.abs(floorYMin - 80) > 1.5 || Math.abs(floorYMax - 20) > 1.5) {
  console.error(`FAIL 房间未居中铺到地板（期望 floorY 20~80）`);
  fail += 1;
}

// Block3DEditor 层级变换回归：THREE 给出 world = grp.position + grp.scale × (root.position + P)，
// 因此 root.position 必须取 −pre。若误取 +pre，房间中心会落到地板外（x≈−10/z≈−22，雾终点外），
// 视口表现为"白膜消失"。
const roomCenter = [Number(report.room?.center?.[0]) || 0, Number(report.room?.center?.[1]) || 0];
const threeApply = (rootX, rootZ) => ({
  x: placement.postTranslate[0] + placement.scale * (rootX + roomCenter[0]),
  z: placement.postTranslate[2] + placement.scale * (rootZ + roomCenter[1]),
});
const good = threeApply(-placement.preTranslate[0], -placement.preTranslate[2]);
const bad = threeApply(placement.preTranslate[0], placement.preTranslate[2]);
const inFloor = (w) => w.x >= -5.2 && w.x <= 5.2 && w.z >= -5.2 && w.z <= 5.2;
if (!inFloor(good)) {
  console.error(`FAIL 取 −pre 后房间中心仍不在地板内：x=${good.x.toFixed(2)} z=${good.z.toFixed(2)}`);
  fail += 1;
}
if (inFloor(bad)) {
  console.error(`FAIL 取 +pre 竟然还在地板内（符号回归断言失效）：x=${bad.x.toFixed(2)} z=${bad.z.toFixed(2)}`);
  fail += 1;
} else {
  console.log(`符号回归: −pre 房间中心=(${good.x.toFixed(2)}, ${good.z.toFixed(2)}) 地板内 ✓；+pre=(${bad.x.toFixed(2)}, ${bad.z.toFixed(2)}) 地板外（旧bug复现断言）`);
}
console.log(fail ? `\n${fail} 项失败` : "\n全部通过");
process.exit(fail ? 1 : 0);
