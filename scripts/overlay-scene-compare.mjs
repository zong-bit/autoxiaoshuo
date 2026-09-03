// 场景图×白膜叠加对比：白膜三角面以透明底叠到场景照片上 + 场景实测门框虚线 + 布局标记点，
// 直观检验白膜空间对应关系；同时打印数值审计（各锚点投影 vs 场景标注）。
// 用法:
//   node overlay-scene-compare.mjs current <out.png>
//   node overlay-scene-compare.mjs fitted <layout.json> <out.png>
import fs from "node:fs/promises";
import * as THREE from "three";
import sharp from "sharp";
import { projectorFor, floorToWorld } from "../shared/layoutProjection.js";
import { buildAnchorGroup, buildMannequin, poseMannequin, anchorTopHeightAt } from "../src/three/sceneBuilder.js";

const CANVAS = { width: 1280, height: 720 };
const SCENE_IMG = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const JOB_FILE = "W:/data/jobs/e93bda9b/job.json";
const CONFIRMED_IMAGE_ID = "b3c4165e-8cde-4994-a86d-6c225d571327";
const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();
const CHAR_COLORS = ["#ff3b30", "#007aff", "#34c759", "#ff9500"];

// 场景实测（人已确认标注 + 暗带像素测量）
const MEASURED = { door: { left: 35.5, right: 40.5, top: 39.2, bottom: 57.1 } };

function makeCamera(spec) {
  const camera = new THREE.PerspectiveCamera(spec.fov, CANVAS.width / CANVAS.height, 0.1, 100);
  camera.position.set(...spec.pos);
  if (spec.lookAt) {
    camera.lookAt(...spec.lookAt);
  } else {
    const rad = ((spec.pitchDeg || 0) * Math.PI) / 180;
    camera.lookAt(spec.pos[0], spec.pos[1] - Math.sin(rad), spec.pos[2] - Math.cos(rad));
  }
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

function buildSceneFromLayout(layout) {
  const scene = new THREE.Scene();
  const anchors = layout.anchors || [];
  const projector = projectorFor(layout);
  const charBases = [];
  (layout.characters || []).forEach((char, index) => {
    const color = CHAR_COLORS[index % CHAR_COLORS.length];
    const group = buildMannequin(color);
    poseMannequin(group, char);
    const h = char.h || 0;
    const world =
      projector.screenToWorldAtHeight(char.x ?? 50, char.y ?? 50, h) ||
      floorToWorld(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, h);
    const top = char.h && char.h > 0 ? char.h : anchorTopHeightAt(anchors, world.x, world.z).top;
    group.position.set(world.x, top, world.z);
    charBases.push({ name: char.name, world: { x: world.x, y: top, z: world.z }, group });
    scene.add(group);
  });
  (layout.anchors || []).forEach((anchor) => {
    const group = buildAnchorGroup(anchor, { withLabel: false });
    group.traverse((node) => {
      if (node.isMesh && node.material?.transparent && (node.material.opacity ?? 1) < 0.5) {
        node.visible = false;
      }
    });
    const fx = anchor.floorX ?? anchor.x ?? 50;
    const fy = anchor.floorY ?? anchor.y ?? 50;
    const pos = floorToWorld(fx, fy, 0);
    group.position.set(pos.x, 0, pos.z);
    scene.add(group);
  });
  return { scene, charBases };
}

function collectTriangles(scene, camera) {
  const triangles = [];
  const vp = new THREE.Vector3();
  scene.updateMatrixWorld(true);
  const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  scene.traverse((node) => {
    if (!node.isMesh) return;
    if (node.visible === false || node.material?.visible === false || node.material?.opacity === 0) return;
    const geometry = node.geometry;
    const position = geometry.attributes?.position;
    if (!position) return;
    const index = geometry.index ? geometry.index.array : null;
    const count = index ? index.length : position.count;
    const color = node.material.color ?? new THREE.Color(0x888888);
    const opacity = node.material.transparent ? (node.material.opacity ?? 1) : 1;
    const baseR = color.r;
    const baseG = color.g;
    const baseB = color.b;
    for (let i = 0; i + 2 < count; i += 3) {
      const a = index ? index[i] : i;
      const b = index ? index[i + 1] : i + 1;
      const c = index ? index[i + 2] : i + 2;
      const world = [a, b, c].map((vi) =>
        new THREE.Vector3().fromBufferAttribute(position, vi).applyMatrix4(node.matrixWorld),
      );
      const normal = new THREE.Vector3()
        .subVectors(world[1], world[0])
        .cross(new THREE.Vector3().subVectors(world[2], world[0]));
      if (normal.lengthSq() === 0) continue;
      normal.normalize();
      if (normal.dot(new THREE.Vector3().subVectors(camera.position, world[0])) < 0) continue;
      const screens = world.map((point) => {
        vp.copy(point).applyMatrix4(viewProj);
        return {
          x: ((vp.x + 1) / 2) * CANVAS.width,
          y: ((1 - vp.y) / 2) * CANVAS.height,
          z: vp.z,
        };
      });
      if (screens.some((point) => point.z < -1 || point.z > 1)) continue;
      const centroid = world[0].clone().add(world[1]).add(world[2]).divideScalar(3);
      const depth = camera.position.distanceTo(centroid);
      const shade = 0.55 + 0.45 * Math.max(0, normal.dot(LIGHT_DIR));
      const fill =
        "#" +
        [baseR, baseG, baseB]
          .map((channel) => Math.round(Math.min(255, Math.max(0, channel * 255 * shade))))
          .map((value) => value.toString(16).padStart(2, "0"))
          .join("");
      triangles.push({ screens, depth, fill, opacity });
    }
  });
  triangles.sort((x, y) => y.depth - x.depth);
  return triangles;
}

function projPoint(camera, x, y, z) {
  const vp = new THREE.Vector4(x, y, z, 1).applyMatrix4(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  if (vp.w <= 0) return null;
  return { x: Math.round(((vp.x / vp.w + 1) / 2) * 1000) / 10, y: Math.round(((1 - vp.y / vp.w) / 2) * 1000) / 10 };
}

const mode = process.argv[2];
let layout;
let camSpec;
let out;
if (mode === "current") {
  out = process.argv[3];
  const jobRaw = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
  const imageEntry = (jobRaw.images || []).find((item) => item.id === CONFIRMED_IMAGE_ID);
  layout = imageEntry.blockingLayout;
  camSpec = { pos: [0, 2.6, 9.5], lookAt: [-0.1, 0.6, 0.8], fov: 50 };
} else if (mode === "fitted") {
  out = process.argv[4];
  layout = JSON.parse(await fs.readFile(process.argv[3], "utf8"));
  const cam = layout.cam;
  camSpec = { pos: cam.pos, pitchDeg: cam.pitchDeg, fov: cam.fovDeg };
} else {
  throw new Error("用法: node overlay-scene-compare.mjs current <out.png> | fitted <layout.json> <out.png>");
}

const camera = makeCamera(camSpec);
const { scene, charBases } = buildSceneFromLayout(layout);
const triangles = collectTriangles(scene, camera);
const wmSvg = triangles
  .map(
    (tri) =>
      `<polygon points="${tri.screens.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="${tri.fill}" fill-opacity="${Math.min(0.85, tri.opacity)}" stroke="#ffffff" stroke-opacity="0.5" stroke-width="1"/>`,
  )
  .join("");

const px = (x) => ((x / 100) * CANVAS.width).toFixed(1);
const py = (y) => ((y / 100) * CANVAS.height).toFixed(1);
const marks = [];
const door = MEASURED.door;
marks.push(
  `<rect x="${px(door.left)}" y="${py(door.top)}" width="${(((door.right - door.left) / 100) * CANVAS.width).toFixed(1)}" height="${(((door.bottom - door.top) / 100) * CANVAS.height).toFixed(1)}" fill="none" stroke="#ff00d4" stroke-width="4" stroke-dasharray="12 7"/>`,
);
for (const anchor of layout.anchors || []) {
  marks.push(`<circle cx="${px(anchor.x)}" cy="${py(anchor.y)}" r="8" fill="#ffe14d" fill-opacity="0.95" stroke="#000" stroke-width="2"/>`);
}
for (const [i, char] of (layout.characters || []).entries()) {
  marks.push(
    `<circle cx="${px(char.x)}" cy="${py(char.y)}" r="11" fill="none" stroke="${CHAR_COLORS[i % CHAR_COLORS.length]}" stroke-width="4"/>`,
  );
}

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS.width}" height="${CANVAS.height}" viewBox="0 0 ${CANVAS.width} ${CANVAS.height}">${wmSvg}${marks.join("")}</svg>`;
const wmPng = await sharp(Buffer.from(svg)).png().toBuffer();
const base = await sharp(SCENE_IMG).resize(CANVAS.width, CANVAS.height, { fit: "fill" }).png().toBuffer();
await sharp(base).composite([{ input: wmPng }]).png().toFile(out);
console.log(`叠加图已生成: ${out}`);

// ── 数值审计 ──
console.log(`\n== 数值审计（mode=${mode}，相机 ${JSON.stringify(camSpec)}）==`);
const doorAnchor = (layout.anchors || []).find((a) => a.name === "内间入口");
if (doorAnchor) {
  const center = floorToWorld(doorAnchor.floorX, doorAnchor.floorY);
  const w = (doorAnchor.size?.[0] ?? 1) / 2;
  const h = doorAnchor.size?.[2] ?? 2.05;
  const corners = {
    左柱底: projPoint(camera, center.x - w, 0, center.z),
    右柱底: projPoint(camera, center.x + w, 0, center.z),
    左柱顶: projPoint(camera, center.x - w, h, center.z),
    右柱顶: projPoint(camera, center.x + w, h, center.z),
  };
  console.log(
    `门洞投影: ${JSON.stringify(corners)}\n场景实测: 左底(${door.left},${door.bottom}) 右底(${door.right},${door.bottom}) 左顶(${door.left},${door.top}) 右顶(${door.right},${door.top})`,
  );
}
for (const [i, base2] of charBases.entries()) {
  const char = layout.characters[i];
  const headY = projPoint(camera, base2.world.x, base2.world.y + 1.41, base2.world.z);
  const feet = projPoint(camera, base2.world.x, base2.world.y, base2.world.z);
  console.log(
    `${base2.name}: 白膜投影 头(${headY ? `${headY.x},${headY.y}` : "出画"}) 脚(${feet ? `${feet.x},${feet.y}` : "出画"}) | 场景标注 (${char.x},${char.y})`,
  );
}
for (const anchor of layout.anchors || []) {
  const p = projPoint(camera, floorToWorld(anchor.floorX, anchor.floorY).x, 0, floorToWorld(anchor.floorX, anchor.floorY).z);
  console.log(`${anchor.name}: 白膜投影 (${p ? `${p.x},${p.y}` : "出画"}) | 场景标注 (${anchor.x},${anchor.y})`);
}
