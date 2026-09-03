// 修正落位的投影诊断：候选脚位 → 世界坐标 → 头部投影 → 屏幕框，并输出门洞四边形
import sharp from "sharp";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout } from "../server/lib/blocking.js";
import { makeProjector, layoutCamSpec, worldToFloor } from "../shared/layoutProjection.js";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const meta = await sharp(SRC).metadata();
const aspect = meta.width / meta.height;
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });
console.log(`相机: pos=[${fit.pos.map((v) => v.toFixed(2))}] pitch=${fit.pitchDeg}° fov=${fit.fovDeg}°`);
console.log(`图: ${meta.width}x${meta.height}`);

// 不带门内标记（绕开 clamp），直接用屏幕坐标
const layout = normalizeBlockingLayout(
  {
    characters: [
      { name: "磨刀人", x: 25, y: 58, pose: "standing", rotation: 0, h: 1.66 },
      { name: "左学徒", x: 16, y: 90, pose: "standing", rotation: 90, h: 1.74 },
      { name: "右顾客", x: 65, y: 68, pose: "standing", rotation: 270, h: 1.72 },
    ],
    anchors: [{ type: "door", name: "内室门", x: 29, y: 64, w: 14, hTop: 18 }],
    cam: fit.cam,
  },
  [],
  { screenFirst: true },
);
const projector = makeProjector(layoutCamSpec(layout));

const doorQuad = [
  doorScreen.bl, doorScreen.br, doorScreen.tr, doorScreen.tl,
];
console.log("门洞四边形(屏幕%):", JSON.stringify(doorQuad));

// 门洞各深度上的左右边界（线性插值，用于放脚校验）
function doorEdgesAtY(y) {
  const lerp = (p0, p1, t) => p0 + (p1 - p0) * t;
  // 左边: bl(22,66) -> tl(24,18)
  const tl0 = (66 - y) / (66 - 18);
  const xl = lerp(22, 24, tl0);
  // 右边: br(36,62) -> tr(35,24)
  const tr0 = (62 - y) / (62 - 24);
  const xr = lerp(36, 35, tr0);
  return { xl, xr };
}

for (const c of layout.characters) {
  const foot = projector.screenToWorldAtHeight(c.x, c.y, 0);
  const fl = foot ? worldToFloor(foot.x, foot.z) : null;
  const head = fl ? projector.floorToScreen(fl.x, fl.y, c.h) : null;
  if (!foot || !head) {
    console.log(`${c.name}: 反投影失败`);
    continue;
  }
  const footYpx = Math.round((c.y / 100) * meta.height);
  const headYpx = Math.round((head.y / 100) * meta.height);
  const pxH = footYpx - headYpx;
  console.log(
    `${c.name}: 脚屏(${c.x},${c.y}) → 世界(x=${foot.x.toFixed(2)}, z=${foot.z.toFixed(2)}) → 头屏y=${head.y.toFixed(1)}% → 高${pxH}px(${((pxH / meta.height) * 100).toFixed(1)}%) 头x=${head.x.toFixed(1)}%`,
  );
  if (c.name === "磨刀人") {
    const { xl, xr } = doorEdgesAtY(c.y);
    console.log(`  门洞在y=${c.y}%处边界: x ${xl.toFixed(1)}-${xr.toFixed(1)}%（脚x=${c.x}）`);
    // 身体宽度估计: 身高×0.42
    const wPct = ((pxH / meta.height) * 100) * 0.42;
    console.log(`  估算身宽≈${wPct.toFixed(1)}%，x范围 ${(c.x - wPct / 2).toFixed(1)}-${(c.x + wPct / 2).toFixed(1)}%`);
  }
}

// 拟合地板在几个x上的屏显范围（诊断平面与视觉地板的偏差）
console.log("\n拟合地板采样（各x的最远可见地板y）:");
for (const sx of [10, 16, 25, 35, 50, 65, 80]) {
  // 沿屏幕列找地板最远点：把 y 从 30→100 扫，找第一个能反投影到合理z（|z|<30）的
  let farY = null;
  for (let y = 30; y <= 100; y += 1) {
    const w = projector.screenToWorldAtHeight(sx, y, 0);
    if (w && Math.abs(w.z) < 30) { farY = y; break; }
  }
  console.log(`  x=${sx}%: 拟合地板最远可见y=${farY}（视觉参照: 左侧工作台遮挡到y≈89，右侧墙体线y≈45-52）`);
}
