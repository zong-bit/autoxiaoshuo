// 端到端验证：屏幕坐标(权威) → screenFirst 反投影 floor → 拟合相机渲染白膜人偶
// → 人偶脚点应踩回原屏幕坐标。输出叠加了期望位置十字标记的对照图。
import sharp from "sharp";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout } from "../server/lib/blocking.js";
import { renderBlockOverlayFile } from "../server/lib/blockingRender.js";

const SRC = "W:/data/generated/test-affine/scene.png";
const OUT_DIR = "W:/data/generated/test-affine";

const meta = await sharp(SRC).metadata();
const aspect = meta.width / meta.height;

const doorScreen = {
  bl: [45.2, 66.4],
  br: [58.9, 66.4],
  tl: [45.2, 14.5],
  tr: [58.9, 14.5],
};
const horizonY = 48;
const doorWorld = { x: 0, z: 5 - 6.2, width: 1.2, height: 2.05 };

const fit = fitSceneCamera({ doorWorld, doorScreen, horizonY, aspect });
console.log(`拟合相机: pos=[${fit.pos.map((v) => Math.round(v * 100) / 100)}] pitch=${fit.pitchDeg}° fov=${fit.fovDeg}°`);

// 屏幕坐标是权威（生产链路：视觉LLM从场景图读位置）
const rawScreenCharacters = [
  { name: "磨刀人", x: 52, y: 63, pose: "standing", rotation: 0 },
  { name: "左学徒", x: 25, y: 62, pose: "standing", rotation: 90 },
  { name: "右顾客", x: 72, y: 58, pose: "standing", rotation: 270 },
];

const layout = normalizeBlockingLayout(
  {
    characters: rawScreenCharacters,
    anchors: [],
    cam: fit.cam,
  },
  [],
  { screenFirst: true }
);

console.log("\n== screenFirst 反投影（屏幕 → floor）==");
for (const c of layout.characters) {
  console.log(`  ${c.name}: 屏幕(${c.x},${c.y}) → floor(${c.floorX},${c.floorY})`);
}

await renderBlockOverlayFile({
  layout,
  sceneImagePath: SRC,
  outputPath: `${OUT_DIR}/blocking_fitted.png`,
});
console.log(`\n白膜渲染 → ${OUT_DIR}/blocking_fitted.png`);

// 在渲染图上画期望脚点十字（青色）+ 实际屏幕坐标圆圈，肉眼对比
const W = 1536;
const H = Math.round((W / meta.width) * meta.height);
const px = (v) => (v / 100) * W;
const py = (v) => (v / 100) * H;
const marks = rawScreenCharacters
  .map(
    (c) =>
      `<g stroke="#00e5ff" stroke-width="6"><line x1="${px(c.x) - 28}" y1="${py(c.y)}" x2="${px(c.x) + 28}" y2="${py(c.y)}"/><line x1="${px(c.x)}" y1="${py(c.y) - 28}" x2="${px(c.x)}" y2="${py(c.y) + 28}"/></g><circle cx="${px(c.x)}" cy="${py(c.y)}" r="40" fill="none" stroke="#00e5ff" stroke-width="5"/><text x="${px(c.x) + 48}" y="${py(c.y) - 8}" fill="#00e5ff" font-size="34" font-family="sans-serif">期望·${c.name}</text>`
  )
  .join("");
const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${marks}</svg>`);
await sharp(`${OUT_DIR}/blocking_fitted.png`)
  .resize(W, H, { fit: "fill" })
  .composite([{ input: svg }])
  .png()
  .toFile(`${OUT_DIR}/blocking_fitted_check.png`);
console.log(`对照图(青十字=期望脚点) → ${OUT_DIR}/blocking_fitted_check.png`);
