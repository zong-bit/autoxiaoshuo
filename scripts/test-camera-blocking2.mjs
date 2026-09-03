// 斜构图端到端验证：screenFirst 布局（含门锚点+门内磨刀人）→ 拟合相机渲染白膜
// 剧情摆位：磨刀人=门内最深处(insideDoor)，左学徒=工坊内地板，右顾客=门外右侧
import sharp from "sharp";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout, constrainDoorLayout } from "../server/lib/blocking.js";
import { renderBlockOverlayFile } from "../server/lib/blockingRender.js";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const OUT_DIR = "W:/data/generated/test-affine";

const meta = await sharp(SRC).metadata();
const aspect = meta.width / meta.height;

const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });
console.log(`拟合相机: pos=[${fit.pos.map((v) => Math.round(v * 100) / 100)}] pitch=${fit.pitchDeg}° fov=${fit.fovDeg}° 门偏航=${fit.doorYawDeg}°`);

// 门锚点（视觉读数，屏幕坐标权威）：门槛中心(29,64)、洞宽14%、洞顶18
const doorAnchor = {
  type: "door",
  name: "内室门",
  x: 29,
  y: 64,
  w: 14,
  hTop: 18,
};

// 剧情摆位（屏幕坐标，视觉LLM从场景图读出的权威值）
const rawScreenCharacters = [
  { name: "磨刀人", x: 28, y: 40, pose: "standing", rotation: 200, insideDoor: true }, // 门内深处合法区(y≈23-52)
  { name: "左学徒", x: 30, y: 72, pose: "standing", rotation: 90 }, // 工坊内近处地板
  { name: "右顾客", x: 65, y: 68, pose: "standing", rotation: 250 }, // 门外右侧工作台旁
];

const layout = constrainDoorLayout(
  normalizeBlockingLayout(
    {
      characters: rawScreenCharacters,
      anchors: [doorAnchor],
      cam: fit.cam,
    },
    [],
    { screenFirst: true }
  )
);

console.log("\n== screenFirst 反投影（屏幕 → floor）==");
for (const c of layout.characters) {
  const door = c.insideDoor ? " [门内]" : "";
  console.log(`  ${c.name}: 屏幕(${c.x},${c.y}) → floor(${c.floorX},${c.floorY})${door}`);
}
if (layout.doorConstrained) console.log(`  门内钳制: ${layout.doorConstrained.join("；")}`);

await renderBlockOverlayFile({
  layout,
  sceneImagePath: SRC,
  outputPath: `${OUT_DIR}/blocking_oblique.png`,
});
console.log(`\n白膜渲染 → ${OUT_DIR}/blocking_oblique.png`);

// 期望脚点十字 + 门洞实测框叠加
const W = 1536;
const H = Math.round((W / meta.width) * meta.height);
const px = (v) => (v / 100) * W;
const py = (v) => (v / 100) * H;
const marks = [];
// 实测门框（黄）
marks.push(`<line x1="${px(22)}" y1="${py(66)}" x2="${px(24)}" y2="${py(18)}" stroke="#ffe600" stroke-width="8"/>`);
marks.push(`<line x1="${px(36)}" y1="${py(62)}" x2="${px(35)}" y2="${py(24)}" stroke="#ffe600" stroke-width="8"/>`);
marks.push(`<line x1="${px(24)}" y1="${py(18)}" x2="${px(35)}" y2="${py(24)}" stroke="#ffe600" stroke-width="8"/>`);
marks.push(`<line x1="${px(22)}" y1="${py(66)}" x2="${px(36)}" y2="${py(62)}" stroke="#ffe600" stroke-width="8"/>`);
for (const c of layout.characters) {
  marks.push(
    `<g stroke="#00e5ff" stroke-width="7"><line x1="${px(c.x) - 30}" y1="${py(c.y)}" x2="${px(c.x) + 30}" y2="${py(c.y)}"/><line x1="${px(c.x)}" y1="${py(c.y) - 30}" x2="${px(c.x)}" y2="${py(c.y) + 30}"/></g><text x="${px(c.x) + 40}" y="${py(c.y) - 10}" fill="#00e5ff" font-size="36" font-family="sans-serif">期望·${c.name}${c.insideDoor ? "(门内)" : ""}</text>`
  );
}
const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${marks.join("")}</svg>`);
await sharp(`${OUT_DIR}/blocking_oblique.png`)
  .resize(W, H, { fit: "fill" })
  .composite([{ input: svg }])
  .png()
  .toFile(`${OUT_DIR}/blocking_oblique_check.png`);
console.log(`对照图(黄=实测门框, 青十字=期望脚点) → ${OUT_DIR}/blocking_oblique_check.png`);
