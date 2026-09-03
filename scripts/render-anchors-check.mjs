// 验证脚本 v2：程序化生成「房间围合墙体」锚点——
// 复用 previz buildRoomWalls 的完整世界几何，整组绕房间中心旋转斜向角，
// 转成编辑器 floor 坐标 + 单锚点 rotation。用编辑器同套渲染器 buildAnchorGroup
// 出图（正视 + 俯瞰两种相机）验证围合是否成形。
import fs from "node:fs/promises";
import path from "node:path";
import * as THREE from "three";
import sharp from "sharp";
import { floorToWorld } from "../shared/layoutProjection.js";
import { buildAnchorGroup } from "../src/three/sceneBuilder.js";

const OUT = "W:/data/generated/previz-fitted/anchor_check";
const CANVAS = { width: 1280, height: 720 };

// ---- 以家具主轴(145/55)搭房间：所有几何在(145轴向u, 55轴向v)的拟合坐标系里算，
// 卷帘门(P)作为门洞参考点，房间围合包围全部家具。----
const SLANT = 35; // 编辑器本身不加整体斜仰，这里只用于把「墙×家具」对齐到同一斜仰(与家具rt重叠由下方数值保证)
const WALL_H = 2.5;
const THICK = 0.2;

// 145°/55° 主轴方向向量（世界 x,z）
const ULEN = { x: Math.cos((145 * Math.PI) / 180), z: Math.sin((145 * Math.PI) / 180) }; // (-.819,.574)
const VLEN = { x: Math.cos((55 * Math.PI) / 180), z: Math.sin((55 * Math.PI) / 180) };   // (.574,.819)
const DOOR_P = { x: -2.25, z: -1.24 }; // 卷帘门在世界坐标的位置=shutter.x/z

// 把世界点转成拟合坐标(u,v), u沿145轴向(隔墙方向), v沿55轴向(纵深方向)
function toUV(x, z) {
  const rx = (x - DOOR_P.x) * ULEN.x + (z - DOOR_P.z) * ULEN.z;
  const rz = (x - DOOR_P.x) * VLEN.x + (z - DOOR_P.z) * VLEN.z;
  return { u: rx, v: rz };
}
function toWorld(u, v) {
  return {
    x: DOOR_P.x + u * ULEN.x + v * VLEN.x,
    z: DOOR_P.z + u * ULEN.z + v * VLEN.z,
  };
}

// 世界点 → floor 坐标
function floorOf(x, z) {
  return { floorX: Math.round((x + 5) * 10 * 10) / 10, floorY: Math.round((5 - z) * 10 * 10) / 10 };
}

// 由家具占用求房间包围盒（在拟合坐标系里，留边距），然后生成墙体锚点
function buildWallAnchors(occPoints) {
  const pts = occPoints.map(([x, z]) => toUV(x, z));
  let uMin = Infinity, uMax = -Infinity, vMin = Infinity, vMax = -Infinity;
  for (const p of pts) {
    uMin = Math.min(uMin, p.u); uMax = Math.max(uMax, p.u);
    vMin = Math.min(vMin, p.v); vMax = Math.max(vMax, p.v);
  }
  const Mg = 0.9; // 边距(米)
  const uL = uMin - Mg, uR = uMax + Mg, vB = vMin - Mg, vF = vMax + Mg; // B=内间深, F=前厅/门口
  const doorHalf = 1.09; // 卷帘门半宽 2.18/2

  const anchors = [];
  const mk = (name, u, v, lenU, lenV, rot, h = WALL_H) => {
    const w = toWorld(u, v);
    const floor = floorOf(w.x, w.z);
    anchors.push({ name, type: "wall", size: [lenU, lenV, h], floorX: floor.floorX, floorY: floor.floorY, rotation: rot });
  };
  // 后墙(沿u, 在v=vB): 长度沿u → rotation 145
  mk("后墙", (uL + uR) / 2, vB, uR - uL, THICK, 145);
  // 左右外墙(沿v, 在 u=uL/uR): 长度沿v → rotation 55
  mk("左外墙", uL, (vB + vF) / 2, THICK, vF - vB, 55);
  mk("右外墙", uR, (vB + vF) / 2, THICK, vF - vB, 55);
  // 内间隔断(沿u, 在 v=0 门洞处), 门洞留白在 u≈0
  mk("内间隔断(左)", (uL + 0 - doorHalf) / 2, 0, 0 - doorHalf - uL, THICK, 145);
  mk("内间隔断(右)", (0 + doorHalf + uR) / 2, 0, uR - (0 + doorHalf), THICK, 145);
  // 门洞过梁
  mk("门洞过梁", 0, 0, doorHalf * 2 + THICK, THICK, 145, 0.2);
  return anchors;
}

function makeScene(anchors) {
  const scene = new THREE.Scene();
  anchors.forEach((anchor) => {
    try {
      const group = buildAnchorGroup(anchor, { withLabel: false });
      const w = floorToWorld(anchor.floorX ?? anchor.x ?? 50, anchor.floorY ?? anchor.y ?? 50, 0);
      group.position.set(w.x, 0, w.z);
      if (anchor.rotation != null) group.rotation.y = (anchor.rotation * Math.PI) / 180;
      scene.add(group);
    } catch (e) {
      console.error(`  skip ${anchor.name}/${anchor.type}: ${e.message}`);
    }
  });
  return scene;
}

function makeCamera(kind) {
  const camera = new THREE.PerspectiveCamera(kind === "top" ? 45 : 38, CANVAS.width / CANVAS.height, 0.1, 100);
  if (kind === "top") {
    camera.position.set(0.6, 11.5, 0.8);
    camera.lookAt(0, 0, -1.8);
  } else {
    camera.position.set(3.4, 3.2, 7.2);
    camera.lookAt(0.1, 1.1, -1.8);
  }
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

function renderScene(scene, camera) {
  const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();
  const triangles = [];
  const vp = new THREE.Vector3();
  scene.updateMatrixWorld(true);
  const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  scene.traverse((node) => {
    if (!node.isMesh) return;
    if (node.visible === false || node.material?.opacity === 0) return;
    const position = node.geometry.attributes?.position;
    if (!position) return;
    const index = node.geometry.index ? node.geometry.index.array : null;
    const count = index ? index.length : position.count;
    const color = node.material.color ?? new THREE.Color(0x888888);
    const opacity = node.material.transparent ? node.material.opacity : 1;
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
        return { x: ((vp.x + 1) / 2) * CANVAS.width, y: ((1 - vp.y) / 2) * CANVAS.height, z: vp.z };
      });
      if (screens.some((p) => p.z < -1 || p.z > 1)) continue;
      const centroid = world[0].clone().add(world[1]).add(world[2]).divideScalar(3);
      const depth = camera.position.distanceTo(centroid);
      const shade = 0.55 + 0.45 * Math.max(0, normal.dot(LIGHT_DIR));
      const fill = "#" + [color.r, color.g, color.b]
        .map((ch) => Math.round(Math.min(255, Math.max(0, ch * 255 * shade))))
        .map((v) => v.toString(16).padStart(2, "0")).join("");
      triangles.push({ screens, depth, fill, opacity });
    }
  });
  triangles.sort((a, b) => b.depth - a.depth);
  const inner = triangles.map((tri) =>
    `<polygon points="${tri.screens.map((p) => `${p.x.toFixed(1)},${p.y.toFixed(1)}`).join(" ")}" fill="${tri.fill}" fill-opacity="${tri.opacity}"/>`,
  ).join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS.width}" height="${CANVAS.height}" viewBox="0 0 ${CANVAS.width} ${CANVAS.height}"><rect width="${CANVAS.width}" height="${CANVAS.height}" fill="#14181d"/>${inner}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// ------- main -------
await fs.mkdir(OUT, { recursive: true });
const images = JSON.parse(await fs.readFile("W:/data/images.json", "utf8"));
const pos = images.find((i) => i.id === "b3c4165e-8cde-4994-a86d-6c225d571327");
const layout = pos?.blockingLayout || {};

// 直接渲染 blockingLayout 当前全部锚点（墙+家具）+ 人物，模拟编辑器视角
const allAnchors = [...(layout.anchors || []), ...(layout.characters || []).map((c) => ({
  name: c.name, type: "person", floorX: c.floorX, floorY: c.floorY, rotation: c.rotation ?? c.floorRotation ?? 0,
}))];
const scene = makeScene(allAnchors);
await fs.writeFile(path.join(OUT, "editor_current_3v.png"), await renderScene(scene, makeCamera("3v")));
await fs.writeFile(path.join(OUT, "editor_current_top.png"), await renderScene(scene, makeCamera("top")));
console.log("编辑器 blockingLayout 当前渲染: editor_current_3v / editor_current_top");

// 采集全部家具+人物作为房间包围盒占用点（世界坐标）
const occ = [];
const addOcc = (fx, fy) => occ.push([(fx / 100) * 10 - 5, 5 - (fy / 100) * 10]);
for (const a of layout.anchors || []) addOcc(a.floorX ?? a.x ?? 50, a.floorY ?? a.y ?? 50);
for (const c of layout.characters || []) addOcc(c.floorX ?? c.x ?? 50, c.floorY ?? c.y ?? 50);

const walls = buildWallAnchors(occ);
for (const a of walls) console.log(`  [wall] ${a.name} rot=${a.rotation} floor(${a.floorX}/${a.floorY}) size=[${a.size}]`);
await fs.writeFile(path.join(OUT, "room_walls_anchors.json"), JSON.stringify(walls, null, 2), "utf8");

// 只渲染墙体（两个视角）
const sceneWalls = makeScene(walls);
await fs.writeFile(path.join(OUT, "walls_3v.png"), await renderScene(sceneWalls, makeCamera("3v")));
await fs.writeFile(path.join(OUT, "walls_top.png"), await renderScene(sceneWalls, makeCamera("top")));

// 墙体 + 现有家具一起（模拟编辑器最终效果）
const existing = (layout.anchors || []).filter((a) => a.type !== "wall");
const combo = [...walls, ...existing, ...layout.characters || []];
const sceneCombo = makeScene(combo);
await fs.writeFile(path.join(OUT, "combo_3v.png"), await renderScene(sceneCombo, makeCamera("3v")));
await fs.writeFile(path.join(OUT, "combo_top.png"), await renderScene(sceneCombo, makeCamera("top")));

console.log("\n渲染完成:");
console.log(`  walls_3v / walls_top / combo_3v / combo_top → ${OUT}`);

// --apply: 将生成的全部墙体写入 images.json 该位置图的 blockingLayout（替换旧隔墙）
if (process.argv.includes("--apply")) {
  const oldWalls = new Set(["内间铺板隔墙(左)", "内间铺板隔墙(右)"]);
  const kept = (layout.anchors || []).filter((a) => a.type !== "wall" || !oldWalls.has(a.name));
  const merged = [...kept, ...walls];
  pos.blockingLayout.anchors = merged;
  await fs.writeFile("W:/data/images.json", JSON.stringify(images, null, 2), "utf8");
  console.log(`\n[Applied] 已写入 ${images.length} 项图片元数据，anchors=${merged.length} 个`);
}