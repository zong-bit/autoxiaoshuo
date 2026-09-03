// 3D白膜多角度预演（用户指定路线）：把已确认的位置布局渲染成多机位白膜全景，
// 输出 4 个机位关键帧 + 环绕预演视频（供 H3 作为 <Video 1> 运镜参考）+ 各机位
// 人物投影坐标（供 H3 提示词与抽帧校验用）。
// 布局来源：任务 e93bda9b 中人工已确认的「位置关系·黑市义体铺」（宗馨薇+磨刀人A）。
// 渲染实现与 server/lib/blockingRender.js 同源（three 几何 + 手写透视投影出 SVG），
// 相机新增环绕机位（cameraAnim.applyCameraState 同款方位角数学）。
import fs from "node:fs/promises";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as THREE from "three";
import sharp from "sharp";
import { NOMINAL_CAM, projectorFor, floorToWorld } from "../shared/layoutProjection.js";
import {
  buildAnchorGroup,
  buildMannequin,
  poseMannequin,
  anchorTopHeightAt,
  charFloor,
  anchorFloor,
} from "../src/three/sceneBuilder.js";

const execFileAsync = promisify(execFile);
const FFMPEG = "W:/server/bin/ffmpeg.exe";
const OUT_DIR = "W:/data/generated/previz-multiangle";
const JOB_FILE = "W:/data/jobs/e93bda9b/job.json";
const CONFIRMED_IMAGE_ID = "b3c4165e-8cde-4994-a86d-6c225d571327";

const CANVAS = { width: 1280, height: 720 };
const CHAR_COLORS = ["#ff3b30", "#007aff", "#34c759", "#ff9500", "#af52de"];

// 机位方案：镜头1＝正面定场低位机位（约2.6m高、13°俯角）；
// 镜头2-4＝环绕机位（azimuth 绕场景中心，全景景别）。
// 镜头1不能用名义相机（8.5m高44°俯角）：那个高度视线会越过2.4m铺板隔墙直接
// 看到内间磨刀人全身（渲染出来像"站在墙顶上"）。低位机位下，磨刀人（头顶1.41m，
// 换算真人1.75m）到门楣(2.05m)的视线全部从门洞开口内穿过——身体左半被隔墙
// 裁掉、右半从门洞可见，即用户要求的"左侧被挡住"。
// fov=50 + lookAtx=-0.1（search-front-camera.mjs 最优解）：门洞投影34.7~40.6%与
// 场景图实测门洞35.5~40.5%重合，磨刀人脚(34.5,51.4)/头y37.6与人工确认布局(34,37)吻合。
const SHOTS = [
  { name: "front", label: "正面定场（低位：透过门洞看到内间磨刀人，其左侧被隔墙遮挡）", kind: "explicit", pos: [0, 2.6, 9.5], lookAt: [-0.1, 0.6, 0.8], fov: 50 },
  { name: "right35", label: "右前侧全景", azimuth: 35, height: 2.6, distance: 6, fov: 42 },
  { name: "right70", label: "右侧横移全景", azimuth: 70, height: 2.2, distance: 6.5, fov: 42 },
  { name: "left35high", label: "左前高位全景（越过隔墙看到内间）", azimuth: -35, height: 4.2, distance: 6.5, fov: 42 },
];
const SHOT_SECONDS = 2.5;

const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();

function makeCamera(shot) {
  const camera = new THREE.PerspectiveCamera(shot.fov || 42, CANVAS.width / CANVAS.height, 0.1, 100);
  if (shot.kind === "explicit") {
    camera.position.set(...shot.pos);
    camera.lookAt(...shot.lookAt);
  } else if (shot.kind === "nominal") {
    camera.position.set(...NOMINAL_CAM.pos);
    camera.lookAt(...NOMINAL_CAM.lookAt);
  } else {
    const target = new THREE.Vector3(0, 1.0, 0);
    const rad = (shot.azimuth * Math.PI) / 180;
    camera.position.set(
      target.x + Math.sin(rad) * shot.distance,
      Math.max(0.45, shot.height),
      target.z + Math.cos(rad) * shot.distance,
    );
    camera.lookAt(target);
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
    charBases.push({ name: char.name, color, world: { x: world.x, y: top, z: world.z }, group, pose: char.pose });
    scene.add(group);
  });
  (layout.anchors || []).forEach((anchor) => {
    const group = buildAnchorGroup(anchor, { withLabel: false });
    // 门板/玻璃等半透明件（opacity<0.5）在白膜里会让身后人物显半透明——直接隐藏
    group.traverse((node) => {
      if (node.isMesh && node.material?.transparent && (node.material.opacity ?? 1) < 0.5) {
        node.visible = false;
      }
    });
    const floor = anchorFloor(anchor);
    const pos = floorToWorld(floor.x, floor.y, 0);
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

// 地面网格（1m 间隔）投影为 SVG 线，垫在三角面之下——白膜舞台的地面参照。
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

function trianglesToSvg(triangles) {
  const body = triangles
    .map(
      (tri) =>
        `<polygon points="${tri.screens
          .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
          .join(" ")}" fill="${tri.fill}" fill-opacity="${tri.opacity}"/>`,
    )
    .join("");
  return body;
}

async function renderShot(scene, camera) {
  const triangles = collectTriangles(scene, camera);
  const svgInner = gridLinesSvg(camera) + trianglesToSvg(triangles);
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

// 躺卧人偶的可见身体中心：躯干/头/腿/臂的世界包围盒 → 屏幕bbox中心。
// 用可见几何而非原点投影——躺姿人偶原点在脚部/台面高度，比可见身体中心低约5个百分点。
function projectLyingBodyCenter(camera, group) {
  const box = new THREE.Box3();
  const ud = group.userData;
  for (const mesh of [ud.torso, ud.head, ...ud.legs, ...ud.arms]) box.expandByObject(mesh);
  if (box.isEmpty()) return null;
  let minX = 1e9;
  let minY = 1e9;
  let maxX = -1e9;
  let maxY = -1e9;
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
  const totalSeconds = shotFiles.length * SHOT_SECONDS;
  await execFileAsync(
    FFMPEG,
    [
      "-y",
      "-f", "concat",
      "-safe", "0",
      "-i", listPath,
      "-vf", `fps=24,format=yuv420p`,
      "-t", String(totalSeconds),
      "-c:v", "libx264",
      "-crf", "20",
      "-preset", "medium",
      outputPath,
    ],
    { cwd: OUT_DIR },
  );
  return outputPath;
}

// ---------- 主流程 ----------
await fs.mkdir(OUT_DIR, { recursive: true });

const jobRaw = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const imageEntry = (jobRaw.images || []).find((item) => item.id === CONFIRMED_IMAGE_ID);
if (!imageEntry?.blockingLayout) throw new Error("未找到已确认位置图的 blockingLayout");
const layout = imageEntry.blockingLayout;
console.log(`== 1. 已确认布局载入：${imageEntry.label}`);
for (const char of layout.characters || []) {
  console.log(`  人物 ${char.name}: 画面(${char.x},${char.y}) 地板(${char.floorX},${char.floorY}) 姿势=${char.pose}${char.h ? ` 高度${char.h}m` : ""}`);
}
for (const anchor of layout.anchors || []) {
  console.log(`  参照 ${anchor.name}: 地板(${anchor.floorX},${anchor.floorY}) 类型=${anchor.type}`);
}

const { scene, charBases } = buildSceneFromLayout(layout);

console.log(`\n== 2. 渲染 ${SHOTS.length} 个机位白膜关键帧 ==`);
const expected = [];
const shotFiles = [];
for (const [index, shot] of SHOTS.entries()) {
  const camera = makeCamera(shot);
  const buffer = await renderShot(scene, camera);
  const file = path.join(OUT_DIR, `whitemodel_shot${index + 1}_${shot.name}.png`);
  await fs.writeFile(file, buffer);
  shotFiles.push(file);
  const chars = charBases.map((base) => ({
    name: base.name,
    screen:
      base.pose === "lying"
        ? projectLyingBodyCenter(camera, base.group)
        : projectBase(camera, base.world),
  }));
  expected.push({
    shot: index + 1,
    name: shot.name,
    label: shot.label,
    kind: shot.kind,
    azimuth: shot.azimuth ?? 0,
    startSec: index * SHOT_SECONDS,
    endSec: (index + 1) * SHOT_SECONDS,
    midSec: (index + 0.5) * SHOT_SECONDS,
    characters: chars,
  });
  const posText = chars.map((c) => `${c.name}(${c.screen ? `${c.screen.x},${c.screen.y}` : "出画"})`).join(" ");
  console.log(`  镜头${index + 1} ${shot.label} → ${path.basename(file)} | ${posText}`);
}

console.log(`\n== 3. 合成 ${SHOTS.length * SHOT_SECONDS}s 环绕预演视频（每镜静态持握 ${SHOT_SECONDS}s 硬切）==`);
const videoPath = await encodeOrbitVideo(shotFiles, path.join(OUT_DIR, "whitemodel_orbit.mp4"));
const videoSize = (await fs.stat(videoPath)).size;
console.log(`  ${videoPath}（${(videoSize / 1024 / 1024).toFixed(2)} MB）`);

await fs.writeFile(path.join(OUT_DIR, "expected_coords.json"), JSON.stringify({ layout, shots: expected }, null, 2));
console.log(`  expected_coords.json 已写入（各机位人物投影坐标，供 H3 提示词与抽帧校验）`);

console.log("\n===== 产物汇总 =====");
console.log(`[白膜关键帧] ${shotFiles.map((f) => path.basename(f)).join(" / ")}`);
console.log(`[预演视频]   ${videoPath}`);
console.log(`[坐标文件]   ${path.join(OUT_DIR, "expected_coords.json")}`);
