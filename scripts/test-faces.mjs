// 人偶朝向罗盘测试：门/桌不动（正视 0°，罗盘角0=朝深处/-Z，180=朝镜头/+Z，90=朝右，270=朝左）。
// 上排=磨刀人朝向(0/90/180/270)，宗馨薇头朝向固定180(头朝镜头)；
// 下排=宗馨薇头朝向(0/90/180/270)，磨刀人朝向固定180(面朝镜头)。
// 用于让用户一眼指认：参考图里磨刀人/宗馨薇各自该朝哪个方向。
import fs from "node:fs/promises";
import path from "node:path";
import * as THREE from "three";
import sharp from "sharp";
import { floorToWorld } from "../shared/layoutProjection.js";
import { buildAnchorGroup, buildMannequin, poseMannequin, anchorTopHeightAt } from "../src/three/sceneBuilder.js";

const OUT_DIR = "W:/data/generated/previz-fitted";
const LAYOUT_FILE = "W:/data/generated/previz-multiangle/fitted_layout.json";
const W_C = 460, H_C = 360, BAR = 40;
const CHAR_COLORS = ["#ff3b30", "#007aff"];
const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();

function buildScene(layout, overrides) {
  const scene = new THREE.Group();
  const anchors = layout.anchors || [];
  (layout.characters || []).forEach((char, index) => {
    const ov = overrides?.[char.name] || {};
    const group = buildMannequin(CHAR_COLORS[index % CHAR_COLORS.length]);
    poseMannequin(group, { ...char, rotation: ov.rotation ?? char.rotation ?? 0 });
    const world = floorToWorld(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, 0);
    const top = char.h && char.h > 0 ? char.h : anchorTopHeightAt(anchors, world.x, world.z).top;
    group.position.set(world.x, top, world.z);
    scene.add(group);
  });
  anchors.forEach((anchor) => {
    const g = buildAnchorGroup({ ...anchor, size: anchor.size ? [Math.abs(anchor.size[0]), anchor.size[1], anchor.size[2]] : undefined }, { withLabel: false });
    g.traverse((n) => { if (n.isMesh && n.material?.transparent && (n.material.opacity ?? 1) < 0.5) n.visible = false; });
    const p = floorToWorld(anchor.floorX ?? anchor.x ?? 50, anchor.floorY ?? anchor.y ?? 50, 0);
    g.position.set(p.x, 0, p.z);
    scene.add(g);
  });
  return scene;
}

function collectTriangles(scene, camera) {
  const t = []; const vp = new THREE.Vector3();
  scene.updateMatrixWorld(true);
  const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  scene.traverse((n) => {
    if (!n.isMesh || n.visible === false || n.material?.visible === false || n.material?.opacity === 0) return;
    const pos = n.geometry.attributes?.position; if (!pos) return;
    const idx = n.geometry.index ? n.geometry.index.array : null;
    const count = idx ? idx.length : pos.count;
    const matColor = n.material.color ?? new THREE.Color(0x888888);
    const opacity = n.material.transparent ? (n.material.opacity ?? 1) : 1;
    const [R, G, B] = [matColor.r, matColor.g, matColor.b];
    for (let i = 0; i + 2 < count; i += 3) {
      const a = idx ? idx[i] : i, b = idx ? idx[i + 1] : i + 1, c = idx ? idx[i + 2] : i + 2;
      const world = [a, b, c].map((vi) => new THREE.Vector3().fromBufferAttribute(pos, vi).applyMatrix4(n.matrixWorld));
      const nml = new THREE.Vector3().subVectors(world[1], world[0]).cross(new THREE.Vector3().subVectors(world[2], world[0]));
      if (nml.lengthSq() === 0) continue; nml.normalize();
      if (nml.dot(new THREE.Vector3().subVectors(camera.position, world[0])) < 0) continue;
      const sc = world.map((pt) => { vp.copy(pt).applyMatrix4(viewProj); return { x: ((vp.x + 1) / 2) * W_C, y: ((1 - vp.y) / 2) * H_C, z: vp.z }; });
      if (sc.some((s) => s.z < -1 || s.z > 1)) continue;
      const cen = world[0].clone().add(world[1]).add(world[2]).divideScalar(3);
      const sh = 0.55 + 0.45 * Math.max(0, nml.dot(LIGHT_DIR));
      const fill = "#" + [R, G, B].map((ch) => Math.round(Math.min(255, ch * 255 * sh)).toString(16).padStart(2, "0")).join("");
      t.push({ sc, depth: camera.position.distanceTo(cen), fill, opacity });
    }
  });
  t.sort((x, y) => y.depth - x.depth);
  return t;
}

function render(scene, camera) {
  const tris = collectTriangles(scene, camera);
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W_C}" height="${H_C}" viewBox="0 0 ${W_C} ${H_C}"><rect width="${W_C}" height="${H_C}" fill="#14181d"/>${tris.map((tr) => `<polygon points="${tr.sc.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="${tr.fill}" fill-opacity="${tr.opacity}"/>`).join("")}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

async function label(buf, text) {
  const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W_C}" height="${BAR}"><rect width="${W_C}" height="${BAR}" fill="#0b0e12"/><text x="10" y="27" font-family="Consolas" font-size="19" font-weight="bold" fill="#ffe07a">${text}</text></svg>`);
  return sharp(buf).resize(W_C, H_C).composite([{ input: svg, top: H_C - BAR, left: 0 }]).png().toBuffer();
}

const compass = { 0: "朝深处", 90: "朝右", 180: "朝镜头", 270: "朝左" };
await fs.mkdir(OUT_DIR, { recursive: true });
const layout = JSON.parse(await fs.readFile(LAYOUT_FILE, "utf8"));
const camera = new THREE.PerspectiveCamera(52, W_C / H_C, 0.1, 100);
camera.position.set(-0.1, 3.5, 8.2);
camera.lookAt(-0.1, 1.0, 0.2);
camera.updateProjectionMatrix(); camera.updateMatrixWorld(true); camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

const cells = [];
// 上排：磨刀人 4 向（宗馨薇土 头朝镜头=180）
for (const f of [0, 90, 180, 270]) {
  const s = buildScene(layout, { 磨刀人A: { rotation: f }, 宗馨薇: { rotation: 180 } });
  cells.push(await label(await render(s, camera), `磨刀人朝 ${f}°(${compass[f]})`));
}
// 下排：宗馨薇头 4 向（磨刀人面朝镜头=180）
for (const f of [0, 90, 180, 270]) {
  const s = buildScene(layout, { 磨刀人A: { rotation: 180 }, 宗馨薇: { rotation: f } });
  cells.push(await label(await render(s, camera), `宗馨薇头朝 ${f}°(${compass[f]})`));
}

const COLS = 4, cellW = W_C, cellH = H_C;
const compositeFor = [];
for (let i = 0; i < cells.length; i++) compositeFor.push({ input: cells[i], top: Math.floor(i / COLS) * cellH, left: (i % COLS) * cellW });
const gridPath = path.join(OUT_DIR, "facing_compass.png");
await sharp({ create: { width: COLS * cellW, height: 2 * cellH, channels: 4, background: "#171b21" } }).composite(compositeFor).png().toFile(gridPath);
console.log(`网格: ${gridPath}`);
for (let i = 0; i < cells.length; i++) {
  await fs.writeFile(path.join(OUT_DIR, `facing_compass_${i}.png`), cells[i]);
}
console.log("单格亦已导出 0..7");