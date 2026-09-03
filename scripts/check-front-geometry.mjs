// 正面机位几何审计：隔墙/门洞/磨刀人偶的屏幕投影关系 + 视线遮挡分析
import fs from "node:fs/promises";
import * as THREE from "three";
import { NOMINAL_CAM } from "../shared/layoutProjection.js";

const CANVAS = { width: 1280, height: 720 };
const job = JSON.parse(await fs.readFile("W:/data/jobs/e93bda9b/job.json", "utf8"));
const layout = job.images.find((i) => i.id === "b3c4165e-8cde-4994-a86d-6c225d571327").blockingLayout;

const camera = new THREE.PerspectiveCamera(NOMINAL_CAM.fov, CANVAS.width / CANVAS.height, 0.1, 100);
camera.position.set(...NOMINAL_CAM.pos);
camera.lookAt(...NOMINAL_CAM.lookAt);
camera.updateProjectionMatrix();
camera.updateMatrixWorld(true);
camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);

// floorToWorld: floor 0-100 → world（与 shared/layoutProjection.js 同源）
const fx2w = (fx) => -5 + (fx / 100) * 10;
const fy2w = (fy) => 5 - (fy / 100) * 10;

function proj(x, y, z) {
  const v = new THREE.Vector3(x, y, z).applyMatrix4(viewProj);
  if (v.z <= -1 || v.z >= 1) return null;
  return { x: +(((v.x + 1) / 2) * 100).toFixed(1), y: +(((1 - v.y) / 2) * 100).toFixed(2) };
}

console.log("== 锚点屏幕投影（正面名义机位）==");
for (const a of layout.anchors) {
  const [w, d, h] = a.size;
  const cx = fx2w(a.floorX);
  const cz = fy2w(a.floorY);
  const halfW = a.rotation === 90 ? d / 2 : w / 2;
  const halfD = a.rotation === 90 ? w / 2 : d / 2;
  const corners = [
    ["左上", cx - halfW, h, cz],
    ["右上", cx + halfW, h, cz],
    ["左下", cx - halfW, 0, cz],
    ["右下", cx + halfW, 0, cz],
  ];
  console.log(`  ${a.name} (${a.type}):`);
  for (const [label, x, y, z] of corners) {
    const p = proj(x, y, z);
    console.log(`    ${label} → ${p ? `(${p.x}%, ${p.y}%)` : "出画"}`);
  }
}

// 磨刀人：脚部地板(20.5,61.3)，身高1.75，身体宽约0.45
const man = layout.characters.find((c) => c.name === "磨刀人A");
const mx = fx2w(man.floorX);
const mz = fy2w(man.floorY);
console.log(`\n== 磨刀人A ==`);
console.log(`  世界坐标: x=${mx.toFixed(2)}, z=${mz.toFixed(2)}`);
console.log(`  头顶(1.75m): ${JSON.stringify(proj(mx, 1.75, mz))}`);
console.log(`  脚(0m): ${JSON.stringify(proj(mx, 0, mz))}`);
console.log(`  左肩(-0.2, 1.5): ${JSON.stringify(proj(mx - 0.2, 1.5, mz))}`);
console.log(`  右肩(+0.2, 1.5): ${JSON.stringify(proj(mx + 0.2, 1.5, mz))}`);

// 隔墙几何
const wall = layout.anchors.find((a) => a.name === "内间铺板隔墙");
const [ww, , wh] = wall.size;
const wx = fx2w(wall.floorX);
const wz = fy2w(wall.floorY);
const wallL = wx - ww / 2;
const wallR = wx + ww / 2;
console.log(`\n== 遮挡判定（视线 vs 隔墙 x∈[${wallL.toFixed(2)}, ${wallR.toFixed(2)}] y∈[0, ${wh}] z=${wz}）==`);
const camPos = NOMINAL_CAM.pos;
const t = (camPos[2] - wz) / (camPos[2] - mz);
for (const [label, h] of [["头顶", 1.75], ["眼", 1.6], ["胸", 1.2], ["腰", 0.9], ["膝", 0.45], ["脚", 0.05]]) {
  for (const [side, dx] of [["左半", -0.18], ["中线", 0], ["右半", +0.18]]) {
    const px = mx + dx;
    const crossX = camPos[0] + (px - camPos[0]) * t;
    const crossY = camPos[1] + (h - camPos[1]) * t;
    const hitWall = crossX >= wallL && crossX <= wallR && crossY <= wh;
    if (side === "中线") console.log(`  ${label}(${h}m) x=${px.toFixed(2)}: 过墙面于(${crossX.toFixed(2)}, ${crossY.toFixed(2)}) → ${hitWall ? "被墙挡" : "可见"}`);
    else if (hitWall) console.log(`    ${label}(${h}m) x=${px.toFixed(2)} → 被墙挡`);
  }
}
