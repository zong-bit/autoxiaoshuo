// 场景相机拟合验证：实测门洞四角+视平线 → 拟合相机 → 渲染对照叠加图（名义 vs 拟合）
import sharp from "sharp";
import { fitSceneCamera, makeLayoutCam } from "../shared/cameraFit.js";
import { floorToScreen as nominalFloorToScreen } from "../shared/layoutProjection.js";

const SRC = "W:/data/generated/test-affine/scene.png";
const OUT_DIR = "W:/data/generated/test-affine";

const meta = await sharp(SRC).metadata();
const aspect = meta.width / meta.height;

// 场景图实测（door_crop.png 放大精读：门洞开口，不含墙壁/门框装饰）
const doorScreen = {
  bl: [45.2, 66.4],
  br: [58.9, 66.4],
  tl: [45.2, 14.5],
  tr: [58.9, 14.5],
};
const horizonY = 48;

// 布局已知门：锚点 floor(50,62)、宽1.2m、高2.05m
const doorWorld = { x: 0, z: 5 - 6.2, width: 1.2, height: 2.05 };

const fit = fitSceneCamera({ doorWorld, doorScreen, horizonY, aspect });
console.log("== 拟合相机 ==");
console.log(`  pos=[${fit.pos.map((v) => Math.round(v * 100) / 100)}] pitch=${fit.pitchDeg}° fov=${fit.fovDeg}° aspect=${aspect.toFixed(3)}`);
console.log(`  视平线拟合 y=${fit.horizonY}（实测 48）  残差平方和=${fit.cost}`);
for (const r of fit.residuals) {
  console.log(`  角点: 实测(${r.corner}) 拟合(${r.fitted})`);
}

const layoutCam = makeLayoutCam(fit.cam);
const chars = [
  { name: "磨刀人", fx: 50, fy: 74 },
  { name: "左学徒", fx: 18, fy: 40 },
  { name: "右顾客", fx: 80, fy: 35 },
];

console.log("\n== 投影对照（人物脚点）==");
for (const c of chars) {
  const nom = nominalFloorToScreen(c.fx, c.fy);
  const fitP = layoutCam.floorToScreen(c.fx, c.fy);
  console.log(`  ${c.name} floor(${c.fx},${c.fy}): 名义(${nom.x},${nom.y}) → 拟合(${fitP.x},${fitP.y})`);
}
console.log(`  门槛 floor(50,62): 名义(${nominalFloorToScreen(50, 62).x},${nominalFloorToScreen(50, 62).y}) → 拟合(${layoutCam.floorToScreen(50, 62).x},${layoutCam.floorToScreen(50, 62).y})，实测(50,62)`);
console.log(`  近景地板 floor(50,10): 拟合(${layoutCam.floorToScreen(50, 10).x},${layoutCam.floorToScreen(50, 10).y})`);

// ---------- 对照叠加图：名义(红) vs 拟合(青)，附门框实测矩形(黄) ----------
const W = meta.width;
const H = meta.height;
const px = (v) => (v / 100) * W;
const py = (v) => (v / 100) * H;

const shapes = [];
// 实测门框（黄）
shapes.push(`<rect x="${px(42)}" y="${py(18)}" width="${px(58) - px(42)}" height="${py(62) - py(18)}" fill="none" stroke="#ffe600" stroke-width="6" stroke-dasharray="18 12"/>`);
shapes.push(`<text x="${px(60)}" y="${py(16)}" fill="#ffe600" font-size="40" font-family="sans-serif">实测门框</text>`);

for (const c of chars) {
  const nom = nominalFloorToScreen(c.fx, c.fy);
  const fitP = layoutCam.floorToScreen(c.fx, c.fy);
  shapes.push(`<circle cx="${px(nom.x)}" cy="${py(nom.y)}" r="26" fill="none" stroke="#ff3b30" stroke-width="8"/><text x="${px(nom.x) + 30}" y="${py(nom.y) - 10}" fill="#ff3b30" font-size="38" font-family="sans-serif">名义·${c.name}</text>`);
  shapes.push(`<circle cx="${px(fitP.x)}" cy="${py(fitP.y)}" r="26" fill="none" stroke="#00e5ff" stroke-width="8"/><text x="${px(fitP.x) + 30}" y="${py(fitP.y) + 40}" fill="#00e5ff" font-size="38" font-family="sans-serif">拟合·${c.name}</text>`);
  // 站立人高参照线（拟合相机下 1.7m 人头顶投影）
  const head = layoutCam.floorToScreen(c.fx, c.fy, 1.7);
  shapes.push(`<line x1="${px(fitP.x)}" y1="${py(fitP.y)}" x2="${px(head.x)}" y2="${py(head.y)}" stroke="#00e5ff" stroke-width="8" opacity="0.75"/>`);
}

const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${shapes.join("")}</svg>`);
await sharp(SRC).composite([{ input: svg }]).png().toFile(`${OUT_DIR}/calib_proof.png`);
console.log(`\n对照叠加图 → ${OUT_DIR}/calib_proof.png`);
