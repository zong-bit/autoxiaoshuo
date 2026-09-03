// 2D↔3D 对应的闭环验证（名义相机方案）：
// ① three.PerspectiveCamera(0,8.5,9.5→lookAt(0,0,-0.8),fov42) 的真实投影 == 手写 floorToScreen
//    —— 3D 白膜从默认相机看的位置 = 2D 标注位置（渲染管线一致性）
// ② 场景图实测几何（scene.png 门洞/后墙/拆解台） == 名义投影 —— 2D 图与 3D 视觉对应
import assert from "node:assert/strict";
import * as THREE from "three";
import { floorToScreen } from "../shared/layoutProjection.js";
import { worldFromPercent } from "../src/three/sceneBuilder.js";

// ---------- ① three 渲染管线 vs 手写投影 ----------
const camera = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);
camera.position.set(0, 8.5, 9.5);
camera.lookAt(0, 0, 0.8);
camera.updateMatrixWorld(true);
camera.updateProjectionMatrix();

function threeProject(fx, fy, h = 0) {
  const w = worldFromPercent(fx, fy, h);
  const v = new THREE.Vector3(w.x, w.y, w.z).project(camera);
  return { x: Math.round(((v.x + 1) / 2) * 100), y: Math.round(((1 - v.y) / 2) * 100) };
}

let maxDiff = 0;
const samples = [];
for (let fy = 0; fy <= 100; fy += 10) {
  for (let fx = 0; fx <= 100; fx += 10) {
    const a = threeProject(fx, fy);
    const b = floorToScreen(fx, fy);
    const d = Math.max(Math.abs(a.x - b.x), Math.abs(a.y - b.y));
    maxDiff = Math.max(maxDiff, d);
    samples.push([fx, fy, a, b, d]);
  }
}
assert.ok(maxDiff <= 1, `three 投影与手写投影最大偏差 ${maxDiff}（应≤1，来自 round）`);
console.log(`  ✓ three 渲染管线投影 == 手写 floorToScreen（121 个采样点最大偏差 ${maxDiff}）`);
console.log(`    —— 3D 白膜从名义相机（默认视角）看的位置 = 2D 标注位置，渲染级一致`);

// ---------- ② 场景图实测几何对照 ----------
// scene.png 实测（视觉读图）：门洞 x44-56 / 上门框 y18 / 门槛 y38；内间后墙脚线 y≈26；拆解台中央 y≈48
// 上一轮 H3 验证布局：门锚点 floor(50,62)、磨刀人 floor(50,74)、拆解台 floor(45,45)
const doorScreen = floorToScreen(50, 62);
const sharpenerScreen = floorToScreen(50, 74);
const tableScreen = floorToScreen(45, 45);
console.log(`\n  场景图实测几何 vs 3D 白膜（名义相机）投影：`);
assert.ok(Math.abs(doorScreen.y - 38) <= 2, `门（门槛）投影 y=${doorScreen.y}，场景图实测门槛 y=38`);
assert.ok(sharpenerScreen.y >= 24 && sharpenerScreen.y <= 32, `磨刀人投影 y=${sharpenerScreen.y}，场景图后墙区域 y≈26-30`);
assert.ok(Math.abs(tableScreen.y - 48) <= 4, `拆解台投影 y=${tableScreen.y}，场景图实测 y≈48`);
console.log(`    ✓ 内门门槛：投影 y=${doorScreen.y} ≈ 实测 38（偏差 ${Math.abs(doorScreen.y - 38)}）`);
console.log(`    ✓ 磨刀人（内间后墙前）：投影 y=${sharpenerScreen.y} ≈ 实测后墙区 26-30`);
console.log(`    ✓ 拆解台：投影 (${tableScreen.x},${tableScreen.y}) ≈ 实测中央 (50,48)`);
console.log(`  —— 3D 白膜从默认视角看到的家具位置，与 2D 场景图上的实际位置对应`);

// ---------- ③ 视觉证据：场景图 + 3D 投影点叠加 ----------
// 把 3D 白膜里每个人物/家具的名义相机屏幕投影画在真实场景图上——
// 如果点落在图中对应实物上，即"3D 摆位与 2D 图对应"的视觉证明
import sharp from "sharp";

const layout = {
  chars: [
    { name: "磨刀人", floorX: 50, floorY: 74, floorRotation: 0, color: 0xff3b30 },
    { name: "左学徒", floorX: 18, floorY: 40, floorRotation: 90, color: 0x007aff },
    { name: "右顾客", floorX: 80, floorY: 35, floorRotation: 270, color: 0x34c759 },
  ],
  anchors: [
    { name: "内门", floorX: 50, floorY: 62, type: "door", rotation: 0 },
    { name: "拆解台", floorX: 45, floorY: 45, type: "table", rotation: 0 },
    { name: "后墙", floorX: 50, floorY: 97, type: "wall", rotation: 0 },
  ],
};

const svgOverlay = [];
const colors = { 磨刀人: "#ff3b30", 左学徒: "#007aff", 右顾客: "#34c759", 内门: "#ff9500", 拆解台: "#af52de", 后墙: "#888888" };
for (const c of layout.chars) {
  const p = floorToScreen(c.floorX, c.floorY);
  svgOverlay.push(`<circle cx="${(p.x / 100) * 1280}" cy="${(p.y / 100) * 720}" r="14" fill="none" stroke="${colors[c.name]}" stroke-width="4"/><text x="${(p.x / 100) * 1280 + 18}" y="${(p.y / 100) * 720 + 6}" fill="${colors[c.name]}" font-size="26" font-family="sans-serif">${c.name}(3D投影)</text>`);
}
for (const a of layout.anchors) {
  const p = floorToScreen(a.floorX, a.floorY);
  svgOverlay.push(`<rect x="${(p.x / 100) * 1280 - 12}" y="${(p.y / 100) * 720 - 12}" width="24" height="24" fill="none" stroke="${colors[a.name]}" stroke-width="4"/><text x="${(p.x / 100) * 1280 + 18}" y="${(p.y / 100) * 720 + 6}" fill="${colors[a.name]}" font-size="26" font-family="sans-serif">${a.name}(3D投影)</text>`);
}
const overlaySvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="1280" height="720">${svgOverlay.join("")}</svg>`);
const sceneBuf = await sharp("W:/data/generated/test-affine/scene.png").resize(1280, 720, { fit: "cover" }).toBuffer();
await sharp(sceneBuf).composite([{ input: overlaySvg }]).png().toFile("W:/data/generated/test-affine/proj3d_overlay.png");
console.log(`  ✓ 视觉证据已生成：W:/data/generated/test-affine/proj3d_overlay.png`);
console.log(`    —— 3D 白膜摆位（名义相机视角投影）画在真实场景图上：`);
console.log(`       磨刀人点应落在内间后墙区、门框应落在门槛、拆解台框应落在画面中央拆解台上`);
console.log("\n===== 2D↔3D 名义相机对应验证：全部通过 =====");
