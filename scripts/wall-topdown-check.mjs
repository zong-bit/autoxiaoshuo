// 正上方正交投影：验证四面墙四角闭合、门嵌墙、间隔断位置。
// 用 fitted_layout.json 的真实锚点数据，软件渲染（SVG→sharp），无透视畸变。
import fs from "node:fs/promises";
import * as THREE from "three";
import sharp from "sharp";
import { floorToWorld } from "../shared/layoutProjection.js";

const LAYOUT_FILE = "W:/data/generated/previz-multiangle/fitted_layout.json";
const OUT = "W:/data/generated/previz-fitted/topdown_ortho.png";
const W = 1280;
const H = 900;
const OBJ_SLANT_DEG = 35;
const LIGHT_DIR = new THREE.Vector3(0, 1, 0.2).normalize();

const layout = JSON.parse(await fs.readFile(LAYOUT_FILE, "utf8"));

const scene = new THREE.Scene();
scene.add(new THREE.AmbientLight(0xffffff, 1));

const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(20, 20),
  new THREE.MeshLambertMaterial({ color: 0x232830 }),
);
ground.rotation.x = -Math.PI / 2;
scene.add(ground);

// 墙（半透明灰蓝）
const wallMat = new THREE.MeshLambertMaterial({ color: 0x9aa6b5, transparent: true, opacity: 0.85 });
for (const a of layout.anchors || []) {
  if (a.type !== "wall") continue;
  const [len, thick, h] = a.size.map(Number);
  const pos = floorToWorld(a.floorX ?? a.x ?? 50, a.floorY ?? a.y ?? 50, 0);
  const g = new THREE.Group();
  g.position.set(pos.x, 0, pos.z);
  g.rotation.y = (((a.rotation ?? 0) + OBJ_SLANT_DEG) * Math.PI) / 180;
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(len, h, thick), wallMat);
  mesh.position.y = h / 2;
  g.add(mesh);
  scene.add(g);
}

// 家具俯视轮廓（绿色实心）
for (const a of layout.anchors || []) {
  if (a.type === "wall" || a.type === "door") continue;
  const [w, , d] = a.size.map(Number);
  const pos = floorToWorld(a.floorX ?? a.x ?? 50, a.floorY ?? a.y ?? 50, 0);
  const g = new THREE.Group();
  g.position.set(pos.x, 0.03, pos.z);
  g.rotation.y = (((a.rotation ?? 0) + OBJ_SLANT_DEG) * Math.PI) / 180;
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(w, 0.06, d),
    new THREE.MeshLambertMaterial({ color: 0x5ee07a, transparent: true, opacity: 0.75 }),
  );
  mesh.position.y = 0.03;
  g.add(mesh);
  scene.add(g);
}

// 卷帘门锚点（橙色高亮条）
const door = layout.anchors.find((a) => a.type === "door");
if (door) {
  const [w, , h] = door.size.map(Number);
  const pos = floorToWorld(door.floorX ?? door.x ?? 50, door.floorY ?? door.y ?? 50, 0);
  const g = new THREE.Group();
  g.position.set(pos.x, 0.05, pos.z);
  g.rotation.y = (((door.rotation ?? 0) + OBJ_SLANT_DEG) * Math.PI) / 180;
  const mesh = new THREE.Mesh(
    new THREE.BoxGeometry(w, 0.1, 0.12),
    new THREE.MeshLambertMaterial({ color: 0xff9500 }),
  );
  mesh.position.y = 0.05;
  g.add(mesh);
  scene.add(g);
}

// 人物（圆点）
const charColors = ["#ff3b30", "#007aff"];
(layout.characters || []).forEach((c, i) => {
  const pos = floorToWorld(c.floorX ?? c.x ?? 50, c.floorY ?? c.y ?? 50, 0);
  const mesh = new THREE.Mesh(
    new THREE.CircleGeometry(0.24, 16),
    new THREE.MeshLambertMaterial({ color: charColors[i % 2] }),
  );
  mesh.rotation.x = -Math.PI / 2;
  mesh.position.set(pos.x, 0.08, pos.z);
  scene.add(mesh);
});

// 房间范围（由墙锚点 floor 范围推算）
let fxMin = Infinity, fxMax = -Infinity, fyMin = Infinity, fyMax = -Infinity;
for (const a of layout.anchors || []) {
  if (a.type !== "wall") continue;
  const fx = Number(a.floorX ?? a.x ?? 50);
  const fy = Number(a.floorY ?? a.y ?? 50);
  fxMin = Math.min(fxMin, fx); fxMax = Math.max(fxMax, fx);
  fyMin = Math.min(fyMin, fy); fyMax = Math.max(fyMax, fy);
}
const toWx = (fx) => (fx / 100) * 10 - 5;
const toWz = (fy) => 5 - (fy / 100) * 10;
const cx = toWx((fxMin + fxMax) / 2);
const cz = toWz((fyMin + fyMax) / 2);
const spanX = toWx(fxMax) - toWx(fxMin);
const spanZ = toWz(fyMin) - toWz(fyMax);

const orthoHalfH = (spanZ / 2) * 1.12;
const orthoHalfW = (spanX / 2) * 1.12;
const camera = new THREE.OrthographicCamera(-orthoHalfW, orthoHalfW, orthoHalfH, -orthoHalfH, 0.1, 100);
camera.position.set(cx, 30, cz);
camera.lookAt(cx, 0, cz);
camera.updateProjectionMatrix();
camera.updateMatrixWorld(true);
camera.matrixWorldInverse.copy(camera.matrixWorld).invert();

// 软件三角形收集（同 previz-fitted.mjs）
function collectTriangles() {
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
      const normal = new THREE.Vector3()
        .subVectors(world[1], world[0])
        .cross(new THREE.Vector3().subVectors(world[2], world[0]));
      if (normal.lengthSq() === 0) continue;
      normal.normalize();
      if (normal.dot(new THREE.Vector3().subVectors(camera.position, world[0])) < 0) continue;
      const screens = world.map((point) => {
        vp.copy(point).applyMatrix4(viewProj);
        return { x: ((vp.x + 1) / 2) * W, y: ((1 - vp.y) / 2) * H, z: vp.z };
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

const triangles = collectTriangles();
const svgInner = triangles
  .map(
    (tri) =>
      `<polygon points="${tri.screens
        .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
        .join(" ")}" fill="${tri.fill}" fill-opacity="${tri.opacity}"/>`,
  )
  .join("");
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}"><rect width="${W}" height="${H}" fill="#14181d"/>${svgInner}</svg>`;
await sharp(Buffer.from(svg)).png().toFile(OUT);
console.log(`顶视正交平面图: ${OUT}`);
console.log(`房间范围 x[${toWx(fxMin).toFixed(2)},${toWx(fxMax).toFixed(2)}] z[${toWz(fyMax).toFixed(2)},${toWz(fyMin).toFixed(2)}] 中心(${cx.toFixed(2)},${cz.toFixed(2)})`);
