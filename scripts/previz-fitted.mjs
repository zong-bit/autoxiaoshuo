// 白膜重渲（斜视拟合布局版）：旧「人工确认布局」已作废（用户被弹窗所迫误点）。
// 本脚本用 fit-oblique-scene.mjs 拟合出的 fitted_layout.json：
//   1. 世界坐标里门(卷帘门开口)与拆解台长边平行摆放（用户口述空间关系）；
//   2. 初始机位＝拟合出的场景斜视相机（pos 0.02/2.49/6.66, yaw 0.2°, pitch 10.9°, vfov 37°）
//      ——即「转 3D 空间的初始视角」方案：白膜初始视角直接对齐场景图透视，
//      门洞四角/台面边缘投影应与场景图实测位置逐点吻合；
//   3. 附带 3 个环绕机位全景 + 环绕预演视频（供 H3 运镜参考）；
//   4. 生成「场景图 × 白膜」50/50 叠加对比图，供人工核对空间方位。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as THREE from "three";
import sharp from "sharp";
import { floorToWorld } from "../shared/layoutProjection.js";
import {
  buildAnchorGroup,
  buildMannequin,
  poseMannequin,
  anchorTopHeightAt,
} from "../src/three/sceneBuilder.js";

const execFileAsync = promisify(execFile);
const FFMPEG = "W:/server/bin/ffmpeg.exe";
const OUT_DIR = "W:/data/generated/previz-fitted";
const LAYOUT_FILE =
  process.argv.find((x, i, a) => a[i - 1] === "--layout") ||
  "W:/data/generated/previz-multiangle/fitted_layout.json";
const SCENE_IMAGE = process.argv.find((x, i, a) => a[i - 1] === "--scene") || ""; // 可选的场景原图（叠加对比用）

const CANVAS = { width: 1280, height: 720 };
// 物体整体朝向（绕 Y 轴，度）：从布局 room.slantDeg 读取（任意参考图推导），缺省 35。
// 让门/台/床/卧榻/人偶真正斜向摆放、相互平行，不再与相机正视轴对齐。
let OBJ_SLANT_DEG = 35;
const CHAR_COLORS = ["#ff3b30", "#007aff", "#34c759", "#ff9500", "#af52de"];
const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();
const LIGHT_DIR2 = new THREE.Vector3(-0.5, 0.35, 0.7).normalize();

// 环绕机位绕房间中心转（布局载入后按房间几何设置）
let ORBIT_TARGET = new THREE.Vector3(0, 1.0, 0);

const SHOTS = [
  { name: "front-fitted", label: "初始视角＝场景斜视相机（门∥拆解台，投影对齐场景图）", kind: "fitted" },
  { name: "right35", label: "右前侧全景", azimuth: 35, height: 2.6, distance: 6.5, fov: 42 },
  { name: "right70", label: "右侧横移全景", azimuth: 70, height: 2.2, distance: 7, fov: 42 },
  { name: "left35high", label: "左前高位全景（越过隔墙看内间）", azimuth: -35, height: 4.2, distance: 7, fov: 42 },
  { name: "topdown", label: "俯视平面（验证四面墙四角闭合）", kind: "top" },
  { name: "topzoom", label: "头顶放大人物箭头", kind: "top", zoom: 2.2 },
];
const SHOT_SECONDS = 2.5;

function makeCamera(shot, fittedCam) {
  const camera = new THREE.PerspectiveCamera(
    shot.kind === "fitted" ? fittedCam.fovDeg : shot.fov,
    CANVAS.width / CANVAS.height,
    0.1,
    100,
  );
  if (shot.kind === "fitted") {
    // 机位＝布局 cam（按用户手绘：左下角朝拆解台看）；物体朝向由 OBJ_SLANT_DEG 承载。
    camera.position.set(...fittedCam.pos);
    camera.lookAt(...fittedCam.lookAt);
    camera.fov = fittedCam.fovDeg ?? 42;
    camera.updateProjectionMatrix();
  } else if (shot.kind === "top") {
    // 正上方正交式俯视：以房间中心为基准，高 15 视场 55° 覆盖约 16m×9m
    camera.position.set(ORBIT_TARGET.x, 15, ORBIT_TARGET.z);
    camera.lookAt(ORBIT_TARGET.x, 0, ORBIT_TARGET.z);
    camera.fov = 55;
    if (shot.zoom) camera.zoom = shot.zoom;
    camera.updateProjectionMatrix();
  } else if (shot.kind === "nominal") {
    camera.position.set(...NOMINAL_CAM.pos);
    camera.lookAt(...NOMINAL_CAM.lookAt);
  } else {
    const rad = (shot.azimuth * Math.PI) / 180;
    camera.position.set(
      ORBIT_TARGET.x + Math.sin(rad) * shot.distance,
      Math.max(0.45, shot.height),
      ORBIT_TARGET.z + Math.cos(rad) * shot.distance,
    );
    camera.lookAt(ORBIT_TARGET);
  }
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

// 墙体由 fitted_layout.json 的 type:"wall" 锚点驱动（wall-gen.mjs 按家具包围盒精确生成，
// 四面闭合 + 间隔断 + 门洞过梁，不再硬编码）。墙用半透明材质，内部家具仍可看清。
function buildRoomWalls(scene, layout) {
  const anchors = layout.anchors || [];
  const wallMat = new THREE.MeshLambertMaterial({ color: 0x9aa6b5, transparent: true, opacity: 0.5 });
  for (const a of anchors) {
    if (a.type !== "wall") continue;
    const [len, thick, h] = a.size.map(Number);
    const pos = floorToWorld(a.floorX ?? a.x ?? 50, a.floorY ?? a.y ?? 50, 0);
    const g = new THREE.Group();
    g.position.set(pos.x, 0, pos.z);
    // floor 已是绕房间中心整体旋转 .slantDeg 的斜视坐标；自身朝向直接用锚点 rotation
    // （墙 0=沿房间主轴，90=垂直主轴），不再叠加斜角（否则双重旋转→墙散架）。
    g.rotation.y = ((a.rotation ?? 0) * Math.PI) / 180;
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(len, h, thick), wallMat);
    mesh.position.y = h / 2;
    g.add(mesh);
    scene.add(g);
  }
}

// 人偶头顶朝向箭头：站/坐姿指向正面(local -Z)，躺姿指向头部方向(local +Z)。
// 让 H3 无需猜测人偶面朝——箭头即朝向。亮黄色对灰蓝背景高对比。
const ARROW_COLOR = 0xffe14d;
function addFacingArrow(group, { lying = false } = {}) {
  // 平面大箭头：平铺在人物脚边，从正上俯视指向人物面向（headDirection 由 body 的 -Z 决定）。
  // 站立/落座 → 贴地 y=0.12；躺姿 → 悬在躺台上方 y=0.8，箭头随躺姿仍指 body -Z。
  const mat = new THREE.MeshBasicMaterial({ color: ARROW_COLOR, side: THREE.DoubleSide, depthTest: false });
  const s = new THREE.Shape();
  s.moveTo(0, 0.42);
  s.lineTo(-0.34, 0.12);
  s.lineTo(-0.13, 0.12);
  s.lineTo(-0.13, -0.42);
  s.lineTo(0.13, -0.42);
  s.lineTo(0.13, 0.12);
  s.lineTo(0.34, 0.12);
  s.closePath();
  const mesh = new THREE.Mesh(new THREE.ShapeGeometry(s), mat);
  mesh.userData.kind = "facingArrow";
  mesh.rotation.x = Math.PI / 2; // Shape(XY) 平铺成水平面；尖(+Y)→ 指向 -Z = body 正面
  const arrow = new THREE.Group();
  // 深色底盘垫底：增强在黑色背景/地板上的可辨识度（先 add，箭头 mesh 后 add 画在上层）
  const disc = new THREE.Mesh(
    new THREE.CircleGeometry(0.62, 20),
    new THREE.MeshBasicMaterial({ color: 0x1c1f26, transparent: true, opacity: 0.85, depthTest: false }),
  );
  disc.rotation.x = -Math.PI / 2;
  arrow.add(disc);
  arrow.add(mesh);
  arrow.position.y = lying ? 0.86 : 0.6;
  group.add(arrow);
  return arrow;
}

// 零件堆：成簇的橙色小方块，取代灰色"object"盒，让 H3 一眼看到它的位置
function buildPartsPile(anchor) {
  const group = new THREE.Group();
  const mat = new THREE.MeshLambertMaterial({ color: 0xff7b1c, transparent: true, opacity: 0.95 });
  const [w, d, h] = anchor.size.map(Number);
  const cols = 3;
  const rows = 2;
  for (let c = 0; c < cols; c++) {
    for (let r = 0; r < rows; r++) {
      const s = w / cols;
      const box = new THREE.Mesh(
        new THREE.BoxGeometry(s * 0.85, h * 0.5, d * 0.85),
        mat,
      );
      box.position.set((c - (cols - 1) / 2) * s, h * 0.25 + r * h * 0.32, 0);
      box.rotation.y = ((c + r) % 2) * 0.5;
      group.add(box);
    }
  }
  return group;
}

function buildSceneFromLayout(layout) {
  const scene = new THREE.Scene();
  const charBases = [];
  buildRoomWalls(scene, layout);
  const anchors = layout.anchors || [];
  (layout.characters || []).forEach((char, index) => {
    const color = CHAR_COLORS[index % CHAR_COLORS.length];
    const group = buildMannequin(color);
    // 朝向直接由 poseMannequin 承担：站/坐 rotation.y = -floorRotation（sceneBuilder 271 行）。
    // floorRotation 取 headDirection 原值：rotation.y = -head → 正面向量(-sin(-head),-cos(-head))
    // = (sin head, cos head) → 指向 head 罗盘角（北=0 东=90 南=180 西=270）。无需取反。
    poseMannequin(group, { ...char, floorRotation: char.headDirection ?? char.floorRotation ?? char.rotation ?? 0 });
    addFacingArrow(group, { lying: char.pose === "lying" });
    // 拟合布局的 floor 坐标本身就是世界坐标（PROJ_GROUND=10 同一坐标系），不走投影器
    const world = floorToWorld(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, 0);
    const top =
      char.h === 0 ? 0 : char.h && char.h > 0 ? char.h : anchorTopHeightAt(anchors, world.x, world.z).top;
    group.position.set(world.x, top, world.z);
    console.log(`   [人物] ${char.name}: floor(${char.floorX},${char.floorY}) → world y=${top}（0=贴地）`);
    // 打印箭头世界朝向：body 局部正面 -Z，经 R_y(rY) 旋转后 = (-sin rY, -cos rY)；罗盘角 0=北(-Z) 90=东(+X) 180=南(+Z) 270=西(-X)
    const rY = group.rotation.y;
    const fzv = { x: -Math.sin(rY), z: -Math.cos(rY) };
    // 罗盘角：0=北(-Z)…北为 -fzv.z（fzv.z 负=朝北）取正值 → atan2(x, -z)
    const compass = ((Math.atan2(fzv.x, -fzv.z) * 180) / Math.PI + 360) % 360;
    console.log(`    ↳ ${char.name} 箭头head=${char.headDirection}° → 世界罗盘=${compass.toFixed(0)}°（0=北/-Z 90=东 180=南 270=西）`);
    // 直达验证：递归找 facingArrow mesh，算其尖端世界坐标（局部 (0,y,-d) 的 0.42 前缘）
    const tipWorld = (() => {
      const hits = [];
      group.traverse((o) => o.userData && o.userData.kind === "facingArrow" && hits.push(o));
      if (!hits[0]) return null;
      const m = hits[0]; // 局部尖在 (0,0,-0.42)，已 rotation.x=PI/2 → 局部 +Y 变 -Z 尖端
      const v = new THREE.Vector3(0, 0, -0.42).applyEuler(m.rotation).applyMatrix4(group.matrixWorld);
      return { x: v.x.toFixed(2), z: v.z.toFixed(2) };
    })();
    console.log(`      ✅ 箭头几何${tipWorld ? `存在于场景，尖端世界(x=${tipWorld.x}, z=${tipWorld.z})` : "缺失！"}`);
    charBases.push({ name: char.name, color, world: { x: world.x, y: top, z: world.z }, group, pose: char.pose });
    scene.add(group);
  });
  anchors.forEach((anchor) => {
    if (anchor.type === "wall") return; // 墙体已由 buildRoomWalls 半透明渲染
    if (anchor.type === "door" && !String(anchor.name || "").includes("入口")) return; // 内隔墙门洞只留墙缝，不渲染门板（杜绝"多余的门"）
    let group;
    if (anchor.type === "object") {
      group = buildPartsPile(anchor); // 零件堆用醒目橙色簇
    } else {
      group = buildAnchorGroup(
        { ...anchor, size: anchor.size ? [Math.abs(anchor.size[0]), anchor.size[1], anchor.size[2]] : undefined },
        { withLabel: process.argv.includes("--labels") },
      );
      // 门板等半透明件在白膜里会让身后人物显半透明——隐藏
      group.traverse((node) => {
        if (node.isMesh && node.material?.transparent && (node.material.opacity ?? 1) < 0.5) {
          node.visible = false;
        }
      });
    }
    const pos = floorToWorld(anchor.floorX ?? anchor.x ?? 50, anchor.floorY ?? anchor.y ?? 50, 0);
    group.position.set(pos.x, 0, pos.z);
    group.rotation.y = ((anchor.rotation ?? 0) * Math.PI) / 180; // 物体自身朝向相对房间主轴；斜向已由 floor 承载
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
        return { x: ((vp.x + 1) / 2) * CANVAS.width, y: ((1 - vp.y) / 2) * CANVAS.height, z: vp.z };
      });
      if (screens.some((point) => point.z < -1 || point.z > 1)) continue;
      const centroid = world[0].clone().add(world[1]).add(world[2]).divideScalar(3);
      const depth = camera.position.distanceTo(centroid);
      // 双光源 + 环境光抬底：保证颜色始终可辨识（色弱友好），不再整体压暗发灰
      const l1 = Math.max(0, normal.dot(LIGHT_DIR));
      const l2 = Math.max(0, normal.dot(LIGHT_DIR2));
      const shade = 0.72 + 0.14 * l1 + 0.14 * l2;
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

async function renderShot(scene, camera) {
  const triangles = collectTriangles(scene, camera);
  const svgInner =
    triangles
      .map(
        (tri) =>
          `<polygon points="${tri.screens
            .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
            .join(" ")}" fill="${tri.fill}" fill-opacity="${tri.opacity}"/>`,
      )
      .join("");
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CANVAS.width}" height="${CANVAS.height}" viewBox="0 0 ${CANVAS.width} ${CANVAS.height}"><rect width="${CANVAS.width}" height="${CANVAS.height}" fill="#14181d"/>${svgInner}</svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

function projectBase(camera, world) {
  const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
  const v = new THREE.Vector3(world.x, world.y, world.z).applyMatrix4(viewProj);
  if (v.z <= -1 || v.z >= 1) return null;
  return {
    x: Math.round(((v.x + 1) / 2) * 1000) / 10,
    y: Math.round(((1 - v.y) / 2) * 1000) / 10,
  };
}

function projectLyingBodyCenter(camera, group) {
  const box = new THREE.Box3();
  const ud = group.userData;
  for (const mesh of [ud.torso, ud.head, ...ud.legs, ...ud.arms]) box.expandByObject(mesh);
  if (box.isEmpty()) return null;
  let minX = 1e9, minY = 1e9, maxX = -1e9, maxY = -1e9;
  for (const cx of [box.min.x, box.max.x]) {
    for (const cy of [box.min.y, box.max.y]) {
      for (const cz of [box.min.z, box.max.z]) {
        const p = projectBase(camera, { x: cx, y: cy, z: cz });
        if (p) {
          minX = Math.min(minX, p.x);
          minY = Math.min(minY, p.y);
          maxX = Math.max(maxX, p.x);
          maxY = Math.max(maxY, p.y);
        }
      }
    }
  }
  if (maxX < minX) return null;
  return { x: Math.round(((minX + maxX) / 2) * 10) / 10, y: Math.round(((minY + maxY) / 2) * 10) / 10 };
}

async function encodeOrbitVideo(shotFiles, outputPath) {
  const listPath = path.join(OUT_DIR, "ffconcat.txt");
  const lines = ["ffconcat version 1.0"];
  for (const file of shotFiles) {
    lines.push(`file '${path.resolve(file).replaceAll("\\", "/")}'`);
    lines.push(`duration ${SHOT_SECONDS}`);
  }
  lines.push(`file '${path.resolve(shotFiles[shotFiles.length - 1]).replaceAll("\\", "/")}'`);
  await fs.writeFile(listPath, lines.join("\n"), "utf8");
  await execFileAsync(
    FFMPEG,
    [
      "-y", "-f", "concat", "-safe", "0", "-i", listPath,
      "-vf", "fps=24,format=yuv420p",
      "-t", String(shotFiles.length * SHOT_SECONDS),
      "-c:v", "libx264", "-crf", "20", "-preset", "medium",
      outputPath,
    ],
    { cwd: OUT_DIR },
  );
  return outputPath;
}

// ---------- 主流程 ----------
await fs.mkdir(OUT_DIR, { recursive: true });
const layout = JSON.parse(await fs.readFile(LAYOUT_FILE, "utf8"));
const fittedCam = layout.cam;
OBJ_SLANT_DEG = Number(layout.room?.slantDeg ?? 35); // 物体整体斜向角从布局推导
ORBIT_TARGET = new THREE.Vector3(Number(layout.shutter?.x ?? 0), 1.0, Number(layout.shutter?.z ?? 0)); // 房间中心
console.log(`== 1. 拟合布局载入（${LAYOUT_FILE}）`);
console.log(`  房间斜角 ${OBJ_SLANT_DEG}° 长${layout.room?.lengthMeters}m 宽${layout.room?.widthMeters}m`);
console.log(`  相机: pos(${fittedCam.pos.join(", ")}) vfov=${fittedCam.fovDeg}°`);
for (const char of layout.characters || []) {
  const w = floorToWorld(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, 0);
  console.log(`  人物 ${char.name}: 世界(${w.x.toFixed(2)}, ${w.z.toFixed(2)}) 姿势=${char.pose}`);
}

const { scene, charBases } = buildSceneFromLayout(layout);

console.log(`\n== 2. 渲染 ${SHOTS.length} 个机位白膜关键帧 ==`);
const shotFiles = [];
const expected = [];
for (const [index, shot] of SHOTS.entries()) {
  const camera = makeCamera(shot, fittedCam);
  const buffer = await renderShot(scene, camera);
  const file = path.join(OUT_DIR, `whitemodel_shot${index + 1}_${shot.name}.png`);
  await fs.writeFile(file, buffer);
  shotFiles.push(file);
  const chars = charBases.map((base) => ({
    name: base.name,
    screen: base.pose === "lying" ? projectLyingBodyCenter(camera, base.group) : projectBase(camera, base.world),
  }));
  expected.push({
    shot: index + 1,
    name: shot.name,
    label: shot.label,
    startSec: index * SHOT_SECONDS,
    endSec: (index + 1) * SHOT_SECONDS,
    characters: chars,
  });
  const posText = chars.map((c) => `${c.name}(${c.screen ? `${c.screen.x},${c.screen.y}` : "出画"})`).join(" ");
  console.log(`  镜头${index + 1} ${shot.label} → ${path.basename(file)} | ${posText}`);
}

// ---- 拟合相机自检：关键世界点经 three 相机投影（目标点仅对原场景图有意义，泛化时只报投影位置） ----
console.log(`\n== 3. 拟合相机投影自检 ==`);
const checkCamera = makeCamera(SHOTS[0], fittedCam);
const S = layout.shutter;
const tableAnchor = layout.anchors.find((a) => a.name === "中央拆解台") || layout.anchors.find((a) => a.type === "table");
const CHECKS = [
  ["房间中心", { x: S.x, y: 1.2, z: S.z }],
];
if (tableAnchor) {
  const tw = floorToWorld(tableAnchor.floorX ?? tableAnchor.x, tableAnchor.floorY ?? tableAnchor.y, 0);
  const [, , tH] = tableAnchor.size;
  CHECKS.push(["台面中心", { x: tw.x, y: tH, z: tw.z }]);
}
for (const [label, wp] of CHECKS) {
  const p = projectBase(checkCamera, wp);
  console.log(`  ${label}: 投影(${p ? `${p.x},${p.y}` : "出画"})`);
}

// ---- 场景图 × 白膜 叠加对比图（仅当提供 --scene 原图时） ----
let overlayPath = "";
if (SCENE_IMAGE) {
  console.log(`\n== 4. 场景图 × 白膜叠加对比 ==`);
  const frontFile = shotFiles[0];
  const sceneBase = await sharp(SCENE_IMAGE).resize(CANVAS.width, CANVAS.height).png().toBuffer();
  const wmRaw = await sharp(frontFile).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  for (let i = 3; i < wmRaw.data.length; i += 4) wmRaw.data[i] = Math.round(wmRaw.data[i] * 0.55);
  const wmSemi = await sharp(wmRaw.data, { raw: wmRaw.info }).png().toBuffer();
  overlayPath = path.join(OUT_DIR, "overlay_front_compare.png");
  await sharp(sceneBase).composite([{ input: wmSemi }]).png().toFile(overlayPath);
  console.log(`  ${overlayPath}（白膜 55% 半透明叠在场景图上）`);
}

console.log(`\n== 5. 合成 ${SHOTS.length * SHOT_SECONDS}s 环绕预演视频 ==`);
const videoPath = await encodeOrbitVideo(shotFiles, path.join(OUT_DIR, "whitemodel_orbit.mp4"));
const videoSize = (await fs.stat(videoPath)).size;
console.log(`  ${videoPath}（${(videoSize / 1024 / 1024).toFixed(2)} MB）`);

await fs.writeFile(
  path.join(OUT_DIR, "expected_coords.json"),
  JSON.stringify({ layout, cam: fittedCam, shots: expected }, null, 2),
);

console.log("\n===== 产物汇总 =====");
console.log(`[叠加对比] ${SCENE_IMAGE ? overlayPath : "未提供 --scene，跳过"}`);
console.log(`[白膜关键帧] ${shotFiles.map((f) => path.basename(f)).join(" / ")}`);
console.log(`[预演视频]   ${videoPath}`);
console.log(`[坐标文件]   ${path.join(OUT_DIR, "expected_coords.json")}`);
