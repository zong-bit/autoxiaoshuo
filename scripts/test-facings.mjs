// 朝向测试（方案A·转物体）：同一场景、同一正视相机，把门/桌/两人整体绕Y轴转不同角度，
// 生成 7 张白膜 + 一张拼接对比图，供用户指认哪版"面向"最像斜视参考图。
import fs from "node:fs/promises";
import path from "node:path";
import * as THREE from "three";
import sharp from "sharp";
import { floorToWorld } from "../shared/layoutProjection.js";
import {
  buildAnchorGroup,
  buildMannequin,
  poseMannequin,
  anchorTopHeightAt,
} from "../src/three/sceneBuilder.js";

const OUT_DIR = "W:/data/generated/previz-fitted";
const LAYOUT_FILE = "W:/data/generated/previz-multiangle/fitted_layout.json";

const W_CANVAS = 640, H_CANVAS = 360;
const BAR = 44; // 顶部标注条
const CHAR_COLORS = ["#ff3b30", "#007aff", "#34c759", "#ff9500", "#af52de"];
const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();
// 整体旋转角（度）。正负都覆盖，让用户选方向与量级
const ANGLES = [-60, -40, -20, 0, 20, 40, 60];

function buildRoot(layout, rotationY) {
  const root = new THREE.Group();
  root.rotation.y = (rotationY * Math.PI) / 180;
  const anchors = layout.anchors || [];
  (layout.characters || []).forEach((char, index) => {
    const color = CHAR_COLORS[index % CHAR_COLORS.length];
    const group = buildMannequin(color);
    poseMannequin(group, char);
    const world = floorToWorld(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, 0);
    const top = char.h && char.h > 0 ? char.h : anchorTopHeightAt(anchors, world.x, world.z).top;
    group.position.set(world.x, top + 0.55, world.z); // +0.55: mannequin中心在质心高度
    root.add(group);
  });
  anchors.forEach((anchor) => {
    const group = buildAnchorGroup(
      { ...anchor, size: anchor.size ? [Math.abs(anchor.size[0]), anchor.size[1], anchor.size[2]] : undefined },
      { withLabel: false },
    );
    group.traverse((node) => {
      if (node.isMesh && node.material?.transparent && (node.material.opacity ?? 1) < 0.5) node.visible = false;
    });
    const pos = floorToWorld(anchor.floorX ?? anchor.x ?? 50, anchor.floorY ?? anchor.y ?? 50, 0);
    group.position.set(pos.x, 0, pos.z);
    root.add(group);
  });
  return root;
}

function collectTriangles(scene, camera) {
  const triangles = [];
  const vp = new THREE.Vector3();
  scene.updateMatrixWorld(true);
  const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  scene.traverse((node) => {
    if (!node.isMesh) return;
    if (node.visible === false || node.material?.visible === false || node.material?.opacity === 0) return;
    const position = node.geometry.attributes?.position;
    if (!position) return;
    const index = node.geometry.index ? node.geometry.index.array : null;
    const count = index ? index.length : position.count;
    const color = node.material.color ?? new THREE.Color(0x888888);
    const opacity = node.material.transparent ? (node.material.opacity ?? 1) : 1;
    const [baseR, baseG, baseB] = [color.r, color.g, color.b];
    for (let i = 0; i + 2 < count; i += 3) {
      const a = index ? index[i] : i;
      const b = index ? index[i + 1] : i + 1;
      const c = index ? index[i + 2] : i + 2;
      const world = [a, b, c].map((vi) =>
        new THREE.Vector3().fromBufferAttribute(position, vi).applyMatrix4(node.matrixWorld),
      );
      const normal = new THREE.Vector3().subVectors(world[1], world[0]).cross(new THREE.Vector3().subVectors(world[2], world[0]));
      if (normal.lengthSq() === 0) continue;
      normal.normalize();
      if (normal.dot(new THREE.Vector3().subVectors(camera.position, world[0])) < 0) continue;
      const screens = world.map((point) => {
        vp.copy(point).applyMatrix4(viewProj);
        return { x: ((vp.x + 1) / 2) * W_CANVAS, y: ((1 - vp.y) / 2) * H_CANVAS, z: vp.z };
      });
      if (screens.some((point) => point.z < -1 || point.z > 1)) continue;
      const centroid = world[0].clone().add(world[1]).add(world[2]).divideScalar(3);
      const depth = camera.position.distanceTo(centroid);
      const shade = 0.55 + 0.45 * Math.max(0, normal.dot(LIGHT_DIR));
      const fill = "#" + [baseR, baseG, baseB]
        .map((c) => Math.round(Math.min(255, Math.max(0, c * 255 * shade))))
        .map((v) => v.toString(16).padStart(2, "0")).join("");
      triangles.push({ screens, depth, fill, opacity });
    }
  });
  triangles.sort((x, y) => y.depth - x.depth);
  return triangles;
}

function renderFrame(root, camera) {
  const triangles = collectTriangles(root, camera);
  const svgInner = triangles
    .map((tri) => `<polygon points="${tri.screens.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="${tri.fill}" fill-opacity="${tri.opacity}"/>`)
    .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W_CANVAS}" height="${H_CANVAS}" viewBox="0 0 ${W_CANVAS} ${H_CANVAS}"><rect width="${W_CANVAS}" height="${H_CANVAS}" fill="#14181d"/>${svgInner}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function makeCamera(fittedCam) {
  const camera = new THREE.PerspectiveCamera(fittedCam.fovDeg, W_CANVAS / H_CANVAS, 0.1, 100);
  camera.position.set(fittedCam.pos[0], fittedCam.pos[1] * 0.94, fittedCam.pos[2]);
  camera.lookAt(fittedCam.pos[0], 1.0, 0.2); // 正视前方、无偏航
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

async function label(buffer, text) {
  const svg = Buffer.from(
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W_CANVAS}" height="${BAR}">
       <rect width="${W_CANVAS}" height="${BAR}" fill="#0b0e12"/>
       <text x="12" y="29" font-family="Consolas" font-size="22" font-weight="bold" fill="#ffe07a">${text}</text>
     </svg>`,
  );
  return sharp(buffer).resize(W_CANVAS, H_CANVAS).composite([{ input: svg, top: H_CANVAS - BAR, left: 0 }]).png().toBuffer();
}

await fs.mkdir(OUT_DIR, { recursive: true });
const layout = JSON.parse(await fs.readFile(LAYOUT_FILE, "utf8"));
const fittedCam = layout.cam;
const camera = makeCamera(fittedCam);
console.log(`相机: pos(${fittedCam.pos.join(",")}) fov=${fittedCam.fovDeg}° lookAt(0.0,1.0,0.2)（正视、无偏航）`);

const frames = [];
for (const angle of ANGLES) {
  const root = buildRoot(layout, angle);
  const buf = await renderFrame(root, camera);
  const lbl = `整体 Y 轴旋转 ${angle > 0 ? "+" : ""}${angle}°`;
  const labeled = await label(buf, lbl);
  const file = path.join(OUT_DIR, `facing_test_${String(angle).replace("-", "m").replace("+", "p")}.png`);
  await fs.writeFile(file, labeled);
  frames.push({ angle, labeled });
  console.log(`  ${angle}° → ${path.basename(file)}`);
}

// 拼接对比图：上排角（负→0），下排（正）
const COLS = 4;
const cellW = W_CANVAS, cellH = H_CANVAS;
const upper = frames.filter((f) => f.angle <= 0).sort((a, b) => a.angle - b.angle);
const lower = frames.filter((f) => f.angle > 0).sort((a, b) => a.angle - b.angle);
const rows = [upper, lower].filter((r) => r.length);
const outW = 0, outH = 0;
const canvasBuffers = [];
for (const [ri, row] of rows.entries()) {
  for (let ci = 0; ci < COLS; ci++) {
    const frame = row[ci];
    canvasBuffers.push({
      input: frame ? frame.labeled : await label(await sharp({ create: { width: cellW, height: cellH, channels: 4, background: "#14181d" } }).png().toBuffer(), "—"),
      top: ri * cellH, left: ci * cellW,
    });
  }
}
await sharp({ create: { width: COLS * cellW, height: rows.length * cellH, channels: 4, background: "#1a1e24" } })
  .composite(canvasBuffers)
  .png()
  .toFile(path.join(OUT_DIR, "facing_test_grid.png"));
console.log(`\n对比图: ${path.join(OUT_DIR, "facing_test_grid.png")}`);