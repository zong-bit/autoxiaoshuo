// 斜构图场景相机拟合验证：门四角（近/远侧门柱）+ 门偏航角自由拟合
// 输出：拟合参数 + 门柱残差 + 对照叠加图（拟合投影 vs 实测）
import sharp from "sharp";
import { fitSceneCamera, makeLayoutCam } from "../shared/cameraFit.js";
import { floorToScreen as nominalFloorToScreen } from "../shared/layoutProjection.js";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const OUT = "W:/data/generated/test-affine/scene_oblique_fit.png";

const meta = await sharp(SRC).metadata();
const aspect = meta.width / meta.height;

// 网格精读：近侧门柱底(22,66) 远侧门柱底(36,62) 近侧柱顶(24,18) 远侧柱顶(35,24)
const doorScreen = {
  bl: [22, 66],
  br: [36, 62],
  tl: [24, 18],
  tr: [35, 24],
};

// 布局已知门：锚点中心 floor(50,62) → world(0,-1.2)，标准门高 2.05m
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };

// 视平线不给（视觉读墙脚≠视平线不可靠），门四角独立定 pitch
// 地板边缘观测：远处墙脚线 y≈52%（画面右端），对应布局深处地板右段
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });
console.log("== 斜构图拟合相机 ==");
console.log(`  pos=[${fit.pos.map((v) => Math.round(v * 100) / 100)}] pitch=${fit.pitchDeg}° fov=${fit.fovDeg}° aspect=${aspect.toFixed(3)}`);
console.log(`  拟合门宽=${fit.doorWidth}m 门偏航=${fit.doorYawDeg}° 视平线y=${fit.horizonY} 残差=${fit.cost}`);
for (const r of fit.residuals) {
  console.log(`  角点: 实测(${r.corner}) 拟合(${r.fitted})`);
}

const cam = makeLayoutCam(fit.cam);
console.log("\n== 投影对照（名义 vs 拟合）==");
const probes = [
  ["门槛中心 floor(50,62)", 50, 62],
  ["门内深处 floor(50,70)", 50, 70],
  ["工坊中景 floor(30,50)", 30, 50],
  ["右侧工作台 floor(75,45)", 75, 45],
  ["近景地板 floor(50,15)", 50, 15],
];
for (const [name, fx, fy] of probes) {
  const nom = nominalFloorToScreen(fx, fy);
  const p = cam.floorToScreen(fx, fy);
  console.log(`  ${name}: 名义(${nom.x},${nom.y}) → 拟合(${p.x},${p.y})`);
}

console.log("\n== 人高检查（1.7m 人各深度屏高占比）==");
for (const fy of [70, 50, 30, 15]) {
  const foot = cam.floorToScreen(50, fy);
  const head = cam.floorToScreen(50, fy, 1.7);
  console.log(`  floorY=${fy}: 脚(${foot.x},${foot.y}) 人高=${Math.abs(foot.y - head.y)}% 屏高`);
}

// ---------- 对照叠加图 ----------
const W = meta.width;
const H = meta.height;
const px = (v) => (v / 100) * W;
const py = (v) => (v / 100) * H;
const shapes = [];

// 实测门柱连线（黄）：近柱、远柱、顶横梁、门槛
shapes.push(`<line x1="${px(22)}" y1="${py(66)}" x2="${px(24)}" y2="${py(18)}" stroke="#ffe600" stroke-width="8"/>`);
shapes.push(`<line x1="${px(36)}" y1="${py(62)}" x2="${px(35)}" y2="${py(24)}" stroke="#ffe600" stroke-width="8"/>`);
shapes.push(`<line x1="${px(24)}" y1="${py(18)}" x2="${px(35)}" y2="${py(24)}" stroke="#ffe600" stroke-width="8"/>`);
shapes.push(`<line x1="${px(22)}" y1="${py(66)}" x2="${px(36)}" y2="${py(62)}" stroke="#ffe600" stroke-width="8"/>`);
shapes.push(`<text x="${px(20)}" y="${py(14)}" fill="#ffe600" font-size="60" font-family="sans-serif">实测门框</text>`);

// 拟合投影门柱（青）
const fitCorners = fit.residuals.map((r) => r.fitted);
shapes.push(`<line x1="${px(fitCorners[0][0])}" y1="${py(fitCorners[0][1])}" x2="${px(fitCorners[2][0])}" y2="${py(fitCorners[2][1])}" stroke="#00e5ff" stroke-width="8" stroke-dasharray="20 14"/>`);
shapes.push(`<line x1="${px(fitCorners[1][0])}" y1="${py(fitCorners[1][1])}" x2="${px(fitCorners[3][0])}" y2="${py(fitCorners[3][1])}" stroke="#00e5ff" stroke-width="8" stroke-dasharray="20 14"/>`);
shapes.push(`<line x1="${px(fitCorners[2][0])}" y1="${py(fitCorners[2][1])}" x2="${px(fitCorners[3][0])}" y2="${py(fitCorners[3][1])}" stroke="#00e5ff" stroke-width="8" stroke-dasharray="20 14"/>`);
shapes.push(`<line x1="${px(fitCorners[0][0])}" y1="${py(fitCorners[0][1])}" x2="${px(fitCorners[1][0])}" y2="${py(fitCorners[1][1])}" stroke="#00e5ff" stroke-width="8" stroke-dasharray="20 14"/>`);

// 拟合视平线（洋红横线）
shapes.push(`<line x1="0" y1="${py(fit.horizonY)}" x2="${W}" y2="${py(fit.horizonY)}" stroke="#ff40d0" stroke-width="5" opacity="0.8"/>`);
shapes.push(`<text x="${px(70)}" y="${py(fit.horizonY) - 20}" fill="#ff40d0" font-size="56" font-family="sans-serif">拟合视平线 ${fit.horizonY}%</text>`);

// 人物脚点（青点）+ 名义对照（红点）
const chars = [
  { name: "磨刀人(门内深处)", fx: 50, fy: 70 },
  { name: "左学徒(工坊)", fx: 30, fy: 50 },
  { name: "右顾客(门外)", fx: 78, fy: 45 },
];
for (const c of chars) {
  const nom = nominalFloorToScreen(c.fx, c.fy);
  const p = cam.floorToScreen(c.fx, c.fy);
  shapes.push(`<circle cx="${px(nom.x)}" cy="${py(nom.y)}" r="28" fill="none" stroke="#ff3b30" stroke-width="8"/><text x="${px(nom.x) + 34}" y="${py(nom.y) - 12}" fill="#ff3b30" font-size="52" font-family="sans-serif">名义·${c.name}</text>`);
  shapes.push(`<circle cx="${px(p.x)}" cy="${py(p.y)}" r="28" fill="none" stroke="#00e5ff" stroke-width="8"/><text x="${px(p.x) + 34}" y="${py(p.y) + 46}" fill="#00e5ff" font-size="52" font-family="sans-serif">拟合·${c.name}</text>`);
  const head = cam.floorToScreen(c.fx, c.fy, 1.7);
  shapes.push(`<line x1="${px(p.x)}" y1="${py(p.y)}" x2="${px(head.x)}" y2="${py(head.y)}" stroke="#00e5ff" stroke-width="8" opacity="0.75"/>`);
}

const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${shapes.join("")}</svg>`);
await sharp(SRC).composite([{ input: svg }]).png().toFile(OUT);
console.log(`\n对照叠加图 → ${OUT}`);
