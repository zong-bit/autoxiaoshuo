// 服务端 3D 白膜渲染：把布局（floor 坐标=事实源）渲染成与场景图同机位的白膜摆位图，
// 作为图片编辑链路的输入底图——编辑模型把彩色人偶替换成真实人物，人偶在画面里的
// 位置（门里门外、墙前后、家具上的遮挡关系）就是人物的落位。
// 注意：不能作为 H3 视频参考图传（实测模型会把人偶/暗化内容复现进成品）。
//
// 实现约定：node 端无 GPU/DOM，用 three 的几何与矩阵做顶点变换，手写透视投影出 SVG
// （画家算法排序 + 平面 lambert 明暗），再用 sharp 叠加到场景图上输出 PNG。
// 相机 = shared/layoutProjection 的名义相机（与场景底图同机位），白膜与场景图逐点对齐。

import * as THREE from "three";
import sharp from "sharp";
import fs from "node:fs/promises";
import path from "node:path";
import { NOMINAL_CAM, floorToWorld, layoutCamSpec, projectorFor } from "../../shared/layoutProjection.js";
import {
  buildAnchorGroup,
  buildMannequin,
  poseMannequin,
  anchorTopHeightAt,
} from "../../src/three/sceneBuilder.js";

const CHAR_COLORS = ["#ff3b30", "#007aff", "#34c759", "#ff9500", "#af52de"];
const COLOR_NAMES = ["红", "蓝", "绿", "橙", "紫"];

// 人偶颜色与人物名对应关系（写入提示词，让 H3 知道哪个颜色的人偶是谁）。
export function overlayColorLegend(layout) {
  const chars = (layout?.characters || []).filter((item) => item?.name);
  if (!chars.length) return "";
  return chars
    .map((char, index) => `${COLOR_NAMES[index % COLOR_NAMES.length]}色人偶＝${char.name}`)
    .join("，");
}

// 白膜渲染相机＝布局相机：布局带 layout.cam（每场景校准拟合）时用之，
// 与该场景底图的真实透视一致；没有时退回名义相机（兜底假定机位）。
function buildCamera(layout) {
  const spec = layoutCamSpec(layout) || NOMINAL_CAM;
  const camera = new THREE.PerspectiveCamera(spec.fov, spec.aspect, 0.1, 100);
  camera.position.set(...spec.pos);
  camera.lookAt(...spec.lookAt);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}

function buildSceneFromLayout(layout) {
  // 只画人偶，不画锚点几何：场景图自带真实家具，叠加半透明几何体会被编辑模型当成
  // 画面内容保留（实测拆解台变成白色纸片）。家具高度仍从布局锚点数据计算（供坐/躺摆姿）。
  // 不放地面网格：编辑底图要求透出真实场景地板。
  const scene = new THREE.Scene();
  const anchors = layout.anchors || [];
  const projector = projectorFor(layout);

  (layout.characters || []).forEach((char, index) => {
    const color = CHAR_COLORS[index % CHAR_COLORS.length];
    const group = buildMannequin(color);
    poseMannequin(group, char);
    // 人偶世界位置＝屏幕坐标直接反投影（不钳制）：floor 坐标在 screenFirst 链路里
    // 是被钳到布局域的派生值（门内深处反解在域外），用它定位会让渲染跑位
    // （屏幕→floor(clamp)→渲染 ≠ 原屏幕）。屏幕坐标才是权威，从它直解世界坐标，
    // three 相机投影自然把人偶落回屏幕原位——2D/3D 对应不经过 clamp，往返不断链。
    const h = char.h || 0;
    const world =
      projector.screenToWorldAtHeight(char.x ?? 50, char.y ?? 50, h) ||
      floorToWorld(char.floorX ?? char.x ?? 50, char.floorY ?? char.y ?? 50, h);
    const top = char.h && char.h > 0 ? char.h : anchorTopHeightAt(anchors, world.x, world.z).top;
    group.position.set(world.x, top, world.z);
    group.traverse((node) => {
      if (node.isMesh) {
        node.userData.charIndex = index;
        node.userData.insideDoor = Boolean(char.insideDoor);
      }
    });
    scene.add(group);
  });
  return scene;
}

const LIGHT_DIR = new THREE.Vector3(0.45, 0.8, 0.4).normalize();

function collectTriangles(scene, camera, canvas) {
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
      // 名义相机（16:9）出归一化屏幕坐标，再按场景图宽高拉伸到画布——
      // 与 2D 坐标系（x%×宽、y%×高）逐点一致，非 16:9 场景也不错位。
      const screens = world.map((point) => {
        vp.copy(point).applyMatrix4(viewProj);
        return {
          x: ((vp.x + 1) / 2) * canvas.width,
          y: ((1 - vp.y) / 2) * canvas.height,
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

function trianglesToSvg(triangles, canvas) {
  const body = triangles
    .map(
      (tri) =>
        `<polygon points="${tri.screens
          .map((point) => `${point.x.toFixed(1)},${point.y.toFixed(1)}`)
          .join(" ")}" fill="${tri.fill}" fill-opacity="${tri.opacity}"/>`,
    )
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${canvas.width}" height="${canvas.height}" viewBox="0 0 ${canvas.width} ${canvas.height}">${body}</svg>`;
}

// 画布尺寸＝场景图原生宽高（长边压到 1536 控制上传体积），保证白膜与场景图逐点对齐、不裁剪。
async function canvasForScene(sceneImagePath) {
  if (!sceneImagePath) return { width: 1280, height: 720 };
  try {
    const meta = await sharp(sceneImagePath).metadata();
    if (!meta.width || !meta.height) return { width: 1280, height: 720 };
    const scale = Math.min(1, 1536 / Math.max(meta.width, meta.height));
    return {
      width: Math.max(64, Math.round(meta.width * scale)),
      height: Math.max(64, Math.round(meta.height * scale)),
    };
  } catch {
    return { width: 1280, height: 720 };
  }
}

// 渲染白膜站位图：与场景图同机位的立体人偶摆位图，作为图片编辑链路的输入底图——
// 编辑模型把人偶替换成真实人物（人偶位置＝人物落位）。场景不暗化（底图即最终画面，
// 模型只需换人，不重打光）。返回 PNG buffer。
export async function renderBlockOverlay({ layout, sceneImagePath }) {
  const camera = buildCamera(layout);
  const scene = buildSceneFromLayout(layout);
  const canvas = await canvasForScene(sceneImagePath);
  const triangles = collectTriangles(scene, camera, canvas);
  const svg = trianglesToSvg(triangles, canvas);
  const whiteMembrane = await sharp(Buffer.from(svg)).png().toBuffer();
  const base = sceneImagePath
    ? await sharp(sceneImagePath)
        .resize(canvas.width, canvas.height, { fit: "fill" })
        .png()
        .toBuffer()
    : await sharp({
        create: { width: canvas.width, height: canvas.height, channels: 4, background: { r: 18, g: 22, b: 28, alpha: 1 } },
      })
      .png()
      .toBuffer();
  return sharp(base)
    .composite([{ input: whiteMembrane, blend: "over" }])
    .png()
    .toBuffer();
}

// 写入临时文件并返回路径（供上传到渲染节点）。
export async function renderBlockOverlayFile({ layout, sceneImagePath, outputPath }) {
  const buffer = await renderBlockOverlay({ layout, sceneImagePath });
  await fs.mkdir(path.dirname(outputPath), { recursive: true });
  await fs.writeFile(outputPath, buffer);
  return outputPath;
}
