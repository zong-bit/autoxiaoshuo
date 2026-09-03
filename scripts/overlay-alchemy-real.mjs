// 炼丹房原图 × 白膜 50/50 叠加：用布局自身 cam（拟合机位）渲染白膜三角面，
// 半透明叠到真实原图上，直观核对柜/丹炉/矮桌/门洞空间对应关系。
// 用法: node overlay-alchemy-real.mjs
import fs from "node:fs/promises";
import path from "node:path";
import * as THREE from "three";
import sharp from "sharp";
import { floorToWorld } from "../shared/layoutProjection.js";
import { buildAnchorGroup } from "../src/three/sceneBuilder.js";

const HERE = path.resolve("W:/scripts");
const LAYOUT_FILE = "W:/data/generated/previz-fitted/algo_alchemy_real.json";
const SCENE_IMG = "W:/data/generated/previz-fitted/alchemy_real_ref.png";
const OUT = "W:/data/generated/previz-fitted/alchemy_real_overlay.png";
const CANVAS = { width: 1280, height: 720 };
const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();
const LIGHT_DIR2 = new THREE.Vector3(-0.5, 0.35, 0.7).normalize();

const layout = JSON.parse(await fs.readFile(LAYOUT_FILE, "utf8"));
const cam = layout.cam;
const camera = new THREE.PerspectiveCamera(cam.fovDeg, CANVAS.width / CANVAS.height, 0.1, 100);
camera.position.set(...cam.pos);
camera.lookAt((cam.lookAt || [0, 0, 1])[0], (cam.lookAt || [0, 0, 1])[1], (cam.lookAt || [0, 0, 1])[2]);
camera.updateProjectionMatrix();
camera.updateMatrixWorld(true);
camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

const scene = new THREE.Scene();
for (const a of layout.anchors || []) {
  try {
    const g = buildAnchorGroup(a, { withLabel: false });
    g.traverse((n) => n.isMesh && n.material?.transparent && (n.material.opacity ?? 1) < 0.5 && (n.visible = false));
    const p = floorToWorld(a.floorX ?? a.x ?? 50, a.floorY ?? a.y ?? 50, 0);
    g.position.set(p.x, 0, p.z);
    g.rotation.y = ((a.rotation ?? 0) * Math.PI) / 180;
    scene.add(g);
  } catch (e) {
    console.error("skip", a.name, e.message);
  }
}

scene.updateMatrixWorld(true);
const vp = new THREE.Vector3();
const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
const tris = [];
scene.traverse((node) => {
  if (!node.isMesh || node.visible === false || node.material?.opacity === 0) return;
  const position = node.geometry.attributes?.position;
  if (!position) return;
  const index = node.geometry.index ? node.geometry.index.array : null;
  const count = index ? index.length : position.count;
  const color = node.material.color ?? new THREE.Color(0x888888);
  const opacity = node.material.transparent ? (node.material.opacity ?? 1) : 1;
  for (let i = 0; i + 2 < count; i += 3) {
    const ai = index ? index[i] : i;
    const bi = index ? index[i + 1] : i + 1;
    const ci = index ? index[i + 2] : i + 2;
    const wx = [ai, bi, ci].map((vi) => new THREE.Vector3().fromBufferAttribute(position, vi).applyMatrix4(node.matrixWorld));
    const normal = new THREE.Vector3().subVectors(wx[1], wx[0]).cross(new THREE.Vector3().subVectors(wx[2], wx[0]));
    if (normal.lengthSq() === 0) continue;
    normal.normalize();
    if (normal.dot(new THREE.Vector3().subVectors(camera.position, wx[0])) < 0) continue;
    const sc = wx.map((pt) => {
      const q = vp.copy(pt).applyMatrix4(viewProj);
      return { x: ((q.x + 1) / 2) * CANVAS.width, y: ((1 - q.y) / 2) * CANVAS.height, z: q.z };
    });
    if (sc.some((p) => p.z < -1 || p.z > 1)) continue;
    const cent = wx[0].clone().add(wx[1]).add(wx[2]).divideScalar(3);
    const depth = camera.position.distanceTo(cent);
    const l1 = Math.max(0, normal.dot(LIGHT_DIR));
    const l2 = Math.max(0, normal.dot(LIGHT_DIR2));
    const shade = 0.72 + 0.14 * l1 + 0.14 * l2;
    const fill = "#" + [color.r, color.g, color.b].map((c) => Math.round(Math.min(255, Math.max(0, c * 255 * shade))).toString(16).padStart(2, "0")).join("");
    tris.push({ sc, depth, fill, opacity });
  }
});
tris.sort((a, b) => b.depth - a.depth);
const wmSvg = tris.map((t) => `<polygon points="${t.sc.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="${t.fill}" fill-opacity="${Math.min(0.75, t.opacity)}"/>`).join("");
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS.width}" height="${CANVAS.height}">${wmSvg}</svg>`;
const wmPng = await sharp(Buffer.from(svg)).png().toBuffer();
const base = await sharp(SCENE_IMG).resize(CANVAS.width, CANVAS.height, { fit: "fill" }).png().toBuffer();
await sharp(base).composite([{ input: wmPng }]).png().toFile(OUT);
console.log(`叠加图已生成: ${OUT}`);