// 候选机位可见性测试：渲染多角度白膜关键帧，量化两个人物的可见像素
import fs from "node:fs/promises";
import path from "node:path";
import * as THREE from "three";
import sharp from "sharp";
import { NOMINAL_CAM, projectorFor, floorToWorld } from "../shared/layoutProjection.js";
import { buildAnchorGroup, buildMannequin, poseMannequin, anchorTopHeightAt, charFloor, anchorFloor } from "../src/three/sceneBuilder.js";

const OUT_DIR = "W:/data/generated/previz-multiangle/candidates";
await fs.mkdir(OUT_DIR, { recursive: true });
const JOB_FILE = "W:/data/jobs/e93bda9b/job.json";
const CONFIRMED_IMAGE_ID = "b3c4165e-8cde-4994-a86d-6c225d571327";
const CANVAS = { width: 1280, height: 720 };
const CHAR_COLORS = ["#ff3b30", "#007aff"];

const CANDIDATES = [
  { name: "front", label: "正面全景", kind: "nominal" },
  { name: "right35", label: "右前侧", azimuth: 35, height: 2.6, distance: 6, fov: 42 },
  { name: "right70", label: "右侧横移", azimuth: 70, height: 2.2, distance: 6.5, fov: 42 },
  { name: "right100", label: "右后侧", azimuth: 100, height: 2.4, distance: 6.5, fov: 42 },
  { name: "right20low", label: "右前低位", azimuth: 20, height: 1.6, distance: 5, fov: 42 },
  { name: "doorpeek", label: "门口窥视", kind: "lookAt", pos: [-1.2, 1.6, 2.6], target: [-2.6, 1.1, -0.8], fov: 46 },
  { name: "left35high", label: "左前高位", azimuth: -35, height: 4.2, distance: 6.5, fov: 42 },
  { name: "left70high", label: "左侧高位", azimuth: -70, height: 4.6, distance: 7, fov: 42 },
];

const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();

function makeCamera(shot) {
  const camera = new THREE.PerspectiveCamera(shot.fov || 42, CANVAS.width / CANVAS.height, 0.1, 100);
  if (shot.kind === "nominal") {
    camera.position.set(...NOMINAL_CAM.pos);
    camera.lookAt(...NOMINAL_CAM.lookAt);
  } else if (shot.kind === "lookAt") {
    camera.position.set(...shot.pos);
    camera.lookAt(...shot.target);
  } else {
    const target = new THREE.Vector3(0, 1.0, 0);
    const rad = (shot.azimuth * Math.PI) / 180;
    camera.position.set(target.x + Math.sin(rad) * shot.distance, Math.max(0.45, shot.height), target.z + Math.cos(rad) * shot.distance);
    camera.lookAt(target);
  }
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

const jobRaw = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const imageEntry = (jobRaw.images || []).find((item) => item.id === CONFIRMED_IMAGE_ID);
const layout = imageEntry.blockingLayout;

const scene = new THREE.Scene();
const projector = projectorFor(layout);
(layout.characters || []).forEach((char, index) => {
  const group = buildMannequin(CHAR_COLORS[index % CHAR_COLORS.length]);
  poseMannequin(group, char);
  const h = char.h || 0;
  const world = projector.screenToWorldAtHeight(char.x ?? 50, char.y ?? 50, h) || floorToWorld(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, h);
  const top = char.h && char.h > 0 ? char.h : anchorTopHeightAt(layout.anchors || [], world.x, world.z).top;
  group.position.set(world.x, top, world.z);
  scene.add(group);
});
(layout.anchors || []).forEach((anchor) => {
  const group = buildAnchorGroup(anchor, { withLabel: false });
  group.traverse((node) => {
    if (node.isMesh && node.material?.transparent && (node.material.opacity ?? 1) < 0.5) node.visible = false;
  });
  const floor = anchorFloor(anchor);
  const pos = floorToWorld(floor.x, floor.y, 0);
  group.position.set(pos.x, 0, pos.z);
  scene.add(group);
});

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
    const baseR = color.r, baseG = color.g, baseB = color.b;
    for (let i = 0; i + 2 < count; i += 3) {
      const a = index ? index[i] : i;
      const b = index ? index[i + 1] : i + 1;
      const c = index ? index[i + 2] : i + 2;
      const world = [a, b, c].map((vi) => new THREE.Vector3().fromBufferAttribute(position, vi).applyMatrix4(node.matrixWorld));
      const normal = new THREE.Vector3().subVectors(world[1], world[0]).cross(new THREE.Vector3().subVectors(world[2], world[0]));
      if (normal.lengthSq() === 0) continue;
      normal.normalize();
      if (normal.dot(new THREE.Vector3().subVectors(camera.position, world[0])) < 0) continue;
      const screens = world.map((point) => {
        vp.copy(point).applyMatrix4(viewProj);
        return { x: ((vp.x + 1) / 2) * CANVAS.width, y: ((1 - vp.y) / 2) * CANVAS.height, z: vp.z };
      });
      if (screens.some((point) => point.z < -1 || point.z > 1)) continue;
      const centroid = world[0].clone().add(world[1]).add(world[2]).divideScalar(3);
      const depth = camera.position.distanceTo(centroid);
      const shade = 0.55 + 0.45 * Math.max(0, normal.dot(LIGHT_DIR));
      const fill = "#" + [baseR, baseG, baseB].map((channel) => Math.round(Math.min(255, Math.max(0, channel * 255 * shade)))).map((value) => value.toString(16).padStart(2, "0")).join("");
      triangles.push({ screens, depth, fill, opacity });
    }
  });
  triangles.sort((x, y) => y.depth - x.depth);
  return triangles;
}

function gridLinesSvg(camera) {
  const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const project = (x, z) => {
    const v = new THREE.Vector3(x, 0.005, z).applyMatrix4(viewProj);
    if (v.z <= -1 || v.z >= 1) return null;
    return { x: ((v.x + 1) / 2) * CANVAS.width, y: ((1 - v.y) / 2) * CANVAS.height };
  };
  const lines = [];
  for (let i = -5; i <= 5; i += 1) {
    const major = i % 5 === 0;
    const pts = [];
    for (let t = -5; t <= 5; t += 0.5) {
      const p = project(i, t);
      if (p) pts.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
    }
    if (pts.length > 1) lines.push(`<polyline points="${pts.join(" ")}" fill="none" stroke="#3a4450" stroke-width="${major ? 1.6 : 0.8}"/>`);
    const pts2 = [];
    for (let t = -5; t <= 5; t += 0.5) {
      const p = project(t, i);
      if (p) pts2.push(`${p.x.toFixed(1)},${p.y.toFixed(1)}`);
    }
    if (pts2.length > 1) lines.push(`<polyline points="${pts2.join(" ")}" fill="none" stroke="#3a4450" stroke-width="${major ? 1.6 : 0.8}"/>`);
  }
  return lines.join("");
}

async function renderShot(camera) {
  const triangles = collectTriangles(scene, camera);
  const body = triangles.map((tri) => `<polygon points="${tri.screens.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="${tri.fill}" fill-opacity="${tri.opacity}"/>`).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS.width}" height="${CANVAS.height}" viewBox="0 0 ${CANVAS.width} ${CANVAS.height}"><rect width="${CANVAS.width}" height="${CANVAS.height}" fill="#14181d"/>${gridLinesSvg(camera)}${body}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

for (const shot of CANDIDATES) {
  const camera = makeCamera(shot);
  const buffer = await renderShot(camera);
  const file = path.join(OUT_DIR, `cand_${shot.name}.png`);
  await fs.writeFile(file, buffer);
  const { data, info } = await sharp(file).raw().toBuffer({ resolveWithObject: true });
  let redCount = 0, blueCount = 0;
  let rMinX = 1e9, rMaxX = -1, bMinX = 1e9, bMaxX = -1;
  let bMinY = 1e9, bMaxY = -1, rMinY = 1e9, rMaxY = -1;
  for (let y = 0; y < info.height; y++) {
    for (let x = 0; x < info.width; x++) {
      const i = (y * info.width + x) * info.channels;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r > 170 && g < 100 && b < 100) { redCount++; if (x < rMinX) rMinX = x; if (x > rMaxX) rMaxX = x; if (y < rMinY) rMinY = y; if (y > rMaxY) rMaxY = y; }
      if (b > 90 && b > r * 1.8 && b > g * 1.6 && r < 120) { blueCount++; if (x < bMinX) bMinX = x; if (x > bMaxX) bMaxX = x; if (y < bMinY) bMinY = y; if (y > bMaxY) bMaxY = y; }
    }
  }
  const px = (v, m) => (v === 1e9 || v === -1) ? "-" : Math.round((v / m) * 1000) / 10;
  console.log(`${shot.name.padEnd(12)} 红宗馨薇:${String(redCount).padStart(5)}px (x ${px(rMinX, info.width)}~${px(rMaxX, info.width)}%, y ${px(rMinY, info.height)}~${px(rMaxY, info.height)}%) | 蓝磨刀人:${String(blueCount).padStart(5)}px (x ${px(bMinX, info.width)}~${px(bMaxX, info.width)}%, y ${px(bMinY, info.height)}~${px(bMaxY, info.height)}%)`);
}
