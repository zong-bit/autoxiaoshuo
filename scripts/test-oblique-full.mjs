// 斜构图全链路 e2e：拟合相机 → 3D白膜（纯3D视图+俯视空间图+场景叠加）→ Qwen-Edit 成品 → 视觉校验
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout, constrainDoorLayout } from "../server/lib/blocking.js";
import { renderBlockOverlayFile, overlayColorLegend } from "../server/lib/blockingRender.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";
import { runPositionSynthesis } from "../server/lib/positionImage.js";
import { UPLOADS_DIR } from "../server/lib/settings.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";
const SRC = path.join(OUT_DIR, "scene_oblique.png");

const settings = await loadSettings();
settings.imageComfyui = {
  baseUrl: "http://127.0.0.1:9999",
  nodes: [
    {
      id: "node-local-image",
      name: "本机3080生图",
      baseUrl: "http://100.122.43.2:8188",
      enabled: true,
      kinds: ["openingFrame", "character", "scene", "tailFix"],
      modelReplacements: { "krea2_turbo_fp8_scaled.safetensors": "krea2_turbo_bf16.safetensors" },
    },
  ],
};

// ---------- 1. 拟合相机（门四角+墙脚线观测）----------
const meta = await sharp(SRC).metadata();
const aspect = meta.width / meta.height;
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });
console.log(`== 1. 拟合相机: pos=[${fit.pos.map((v) => Math.round(v * 100) / 100)}] pitch=${fit.pitchDeg}° fov=${fit.fovDeg}° 门偏航=${fit.doorYawDeg}° ==`);

// ---------- 2. 布局（屏幕坐标权威 + 门内磨刀人）----------
// 磨刀人 y 不能高于门内合法区上界（y≈50）：拟合相机俯角仅 3.9°，y=40 的脚部反投影
// 落在约 50m 深处（房间外），渲染人偶缩成不可见微粒——这是上一轮磨刀人缺失的根因。
// y=54 会被门内约束钳到 50（世界 z≈-9m），脚 y=50/头 y≈33，正好是门洞深处的小身影。
const rawCharacters = [
  { name: "磨刀人", x: 30, y: 54, pose: "standing", rotation: 0, insideDoor: true },
  { name: "左学徒", x: 16, y: 70, pose: "standing", rotation: 90 },
  { name: "右顾客", x: 65, y: 68, pose: "standing", rotation: 270 },
];
const doorAnchor = { type: "door", name: "内室门", x: 29, y: 64, w: 14, hTop: 18 };
const layout = constrainDoorLayout(
  normalizeBlockingLayout(
    { characters: rawCharacters, anchors: [doorAnchor], cam: fit.cam },
    [],
    { screenFirst: true },
  ),
);
console.log("== 2. 布局（屏幕→世界）==");
for (const c of layout.characters) {
  console.log(`  ${c.name}: 屏幕(${c.x},${c.y}) 世界朝向=${c.floorRotation}°${c.insideDoor ? " [门内]" : ""}`);
}

const projector = makeProjector(layoutCamSpec(layout));

// ---------- 3a. 纯3D白膜视图（暗底，无场景图）----------
const scale = Math.min(1, 1536 / Math.max(meta.width, meta.height));
const cw = Math.max(64, Math.round(meta.width * scale));
const ch = Math.max(64, Math.round(meta.height * scale));
const darkPath = path.join(OUT_DIR, "dark_bg.png");
await sharp({ create: { width: cw, height: ch, channels: 4, background: { r: 16, g: 20, b: 26, alpha: 1 } } })
  .png()
  .toFile(darkPath);
await renderBlockOverlayFile({ layout, sceneImagePath: darkPath, outputPath: path.join(OUT_DIR, "membrane_3d.png") });
console.log(`== 3a. 纯3D白膜视图 → ${OUT_DIR}/membrane_3d.png ==`);

// ---------- 3b. 3D俯视空间图（世界坐标直出）----------
const chars3d = layout.characters.map((c) => {
  const w = projector.screenToWorldAtHeight(c.x, c.y, 0);
  const worldDir = [Math.sin((c.floorRotation * Math.PI) / 180), -Math.cos((c.floorRotation * Math.PI) / 180)];
  return { name: c.name, color: ["#ff3b30", "#007aff", "#34c759"][layout.characters.indexOf(c)], w, dir: worldDir };
});
const S = 40; // px per meter
const X0 = 340; // world x=0 → svg x
const Y0 = 70; // world z=-14 → svg y
const wx = (x) => X0 + x * S;
const wz = (z) => Y0 + (z + 14) * S;
const tw = wx(6) + 80;
const th = wz(13) + 60;
const els = [];
// 网格
for (let gx = -5; gx <= 5; gx += 1) {
  els.push(`<line x1="${wx(gx)}" y1="${wz(-14)}" x2="${wx(gx)}" y2="${wz(13)}" stroke="#2a3a4a" stroke-width="${gx % 5 === 0 ? 2 : 1}"/>`);
}
for (let gz = -14; gz <= 13; gz += 1) {
  els.push(`<line x1="${wx(-6)}" y1="${wz(gz)}" x2="${wx(6)}" y2="${wz(gz)}" stroke="#2a3a4a" stroke-width="${gz % 5 === 0 ? 2 : 1}"/>`);
}
// 主地板域（布局坐标系 10x10）
els.push(`<rect x="${wx(-5)}" y="${wz(-5)}" width="${10 * S}" height="${10 * S}" fill="#1a2733" fill-opacity="0.55" stroke="#4a6a8a" stroke-width="2.5"/>`);
els.push(`<text x="${wx(-5) + 10}" y="${wz(-5) - 10}" fill="#7ab0d8" font-size="30" font-family="sans-serif">布局地板域 10m×10m</text>`);
// 红光内室（门后区域）
els.push(`<rect x="${wx(-5)}" y="${wz(-14)}" width="${10 * S}" height="${(-1.2 + 14) * S}" fill="#3a1015" fill-opacity="0.75" stroke="#7a3040" stroke-width="1.5" stroke-dasharray="10 8"/>`);
els.push(`<text x="${wx(-5) + 10}" y="${wz(-13.5)}" fill="#e08090" font-size="30" font-family="sans-serif">红光内室（门后房间，布局域外）</text>`);
// 门（按拟合朝向）
const dyaw = (fit.doorYawDeg * Math.PI) / 180;
const dw = fit.doorWidth;
const dCx = wx(doorWorld.x);
const dCz = wz(doorWorld.z);
const dlx = dCx - Math.cos(dyaw) * (dw / 2) * S;
const dly = dCz - Math.sin(dyaw) * (dw / 2) * S;
const drx = dCx + Math.cos(dyaw) * (dw / 2) * S;
const dry = dCz + Math.sin(dyaw) * (dw / 2) * S;
els.push(`<line x1="${dlx}" y1="${dly}" x2="${drx}" y2="${dry}" stroke="#ffe600" stroke-width="7"/>`);
els.push(`<text x="${dCx + 14}" y="${dCz - 12}" fill="#ffe600" font-size="30" font-family="sans-serif">门 朝向${fit.doorYawDeg}°</text>`);
// 相机 + 视锥
const camX = wx(fit.pos[0]);
const camZ = wz(fit.pos[2]);
for (const [cx, cz] of [[-5, -5], [5, -5], [-5, 5], [5, 5]]) {
  els.push(`<line x1="${camX}" y1="${camZ}" x2="${wx(cx)}" y2="${wz(cz)}" stroke="#00e5ff" stroke-width="1.5" opacity="0.5"/>`);
}
els.push(`<circle cx="${camX}" cy="${camZ}" r="14" fill="#00e5ff"/><text x="${camX + 20}" y="${camZ + 12}" fill="#00e5ff" font-size="32" font-family="sans-serif" font-weight="bold">相机 H${fit.pos[1]}m 俯${fit.pitchDeg}° fov${fit.fovDeg}°</text>`);
// 人物（世界位置+朝向箭头）
for (const c of chars3d) {
  const px = wx(c.w.x);
  const pz = wz(c.w.z);
  const ax = px + c.dir[0] * 52;
  const az = pz + c.dir[1] * 52;
  els.push(`<circle cx="${px}" cy="${pz}" r="17" fill="${c.color}" fill-opacity="0.9" stroke="#fff" stroke-width="2.5"/>`);
  els.push(`<line x1="${px}" y1="${pz}" x2="${ax}" y2="${az}" stroke="${c.color}" stroke-width="7"/>`);
  els.push(`<polygon points="${ax + c.dir[0] * 18},${az + c.dir[1] * 18} ${ax - c.dir[1] * 10 - c.dir[0] * 6},${az + c.dir[0] * 10 - c.dir[1] * 6} ${ax + c.dir[1] * 10 - c.dir[0] * 6},${az - c.dir[0] * 10 - c.dir[1] * 6}" fill="${c.color}"/>`);
  els.push(`<text x="${px - 60}" y="${pz - 30}" fill="${c.color}" font-size="34" font-family="sans-serif" font-weight="bold">${c.name}</text>`);
  els.push(`<text x="${px - 60}" y="${pz + 42}" fill="#c8d8e8" font-size="24" font-family="sans-serif">z=${c.w.z.toFixed(1)}m</text>`);
}
els.push(`<text x="24" y="46" fill="#e8f0f8" font-size="40" font-family="sans-serif" font-weight="bold">3D 空间布局（俯视）：上=画面深处，下=相机侧</text>`);
const tdSvg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${tw}" height="${th}"><rect width="${tw}" height="${th}" fill="#0d141b"/>${els.join("")}</svg>`);
await sharp(tdSvg).png().toFile(path.join(OUT_DIR, "topdown_3d.png"));
console.log(`== 3b. 3D俯视空间图 → ${OUT_DIR}/topdown_3d.png ==`);

// ---------- 3c. 白膜叠加场景图（编辑链路输入）----------
const overlayPath = path.join(OUT_DIR, "block_overlay_oblique.png");
await renderBlockOverlayFile({ layout, sceneImagePath: SRC, outputPath: overlayPath });
const overlayLegend = overlayColorLegend(layout);
console.log(`== 3c. 白膜叠加图 → ${overlayPath}（${overlayLegend}）==`);

// ---------- 4. 参考图就位 ----------
const skipSynth = Boolean(process.env.SKIP_SYNTH);
if (!skipSynth) {
  const sceneFilename = "postest4_scene.png";
  const charFilenames = { 磨刀人: "postest4_char_1.png", 左学徒: "postest4_char_2.png", 右顾客: "postest4_char_3.png" };
  await fs.copyFile(SRC, path.join(UPLOADS_DIR, sceneFilename));
  for (const [name, file] of Object.entries(charFilenames)) {
    await fs.copyFile(path.join(OUT_DIR, `char_${name}.png`), path.join(UPLOADS_DIR, file));
  }
  var sceneImage = { label: "黑市义体工坊", filename: sceneFilename };
  var placedRefs = Object.entries(charFilenames).map(([name, filename]) => ({ name, image: { label: name, filename } }));
  console.log("== 4. 参考图就位（1场景+3人物）==");
}

// ---------- 5. Qwen-Edit 成品合成（最多3版视觉反馈重试）----------
// 左学徒 x 必须避开门洞（x22-36）：距相机 6m 的人偶占画面约 62% 高，x=30 会把门洞整个
// 挡死（画家算法红色门内人偶被近处蓝色巨人完全覆盖）——上一轮红人偶"消失"的真正原因。
// 移到 x=16（左侧工作台前）即不再遮挡门洞视线。
const layoutBrief =
  "黑市义体工坊斜视角定场：视线从画面左前伸向右后深处，两点透视。画面左侧偏中（约x 22%-36%、y 18%-66%）是八角形金属门框的门洞，门内是红色灯光的内室。磨刀人在门洞内的内室深处，脚部约画面30% 50%处——透过门洞看到的较小身影，红色逆光勾出轮廓，他背朝镜头、面朝内室更深处低头磨刀；他不在门口、不站在门洞里、不挡门洞。左学徒站在工坊内地板近处左侧工作台前（脚部约画面16% 70%处），面朝画面右侧的工作台。右顾客站在画面右侧中部（画面约65% 68%处），面朝画面左侧。三人都完整在画面内。";
const layoutChecks = [
  "画面中活的出场人物有且只有3人：磨刀人、左学徒、右顾客（场景固有的义体手、假人、模型不计数）",
  "磨刀人必须透过门洞出现在红光内室深处（较小身影、红色逆光轮廓），不得站在门口或门洞中央挡住门洞",
  "磨刀人背朝镜头（只见背影轮廓），面朝内室深处",
  "左学徒在画面左侧近处、右顾客在画面右侧中部，不能左右颠倒",
  "左学徒面朝画面右侧，右顾客面朝画面左侧",
  "画面干净：无字幕、无水印、无任何人偶、几何体、彩色标记或绘制残留",
];
let synthesis = null;
if (!skipSynth) {
  console.log("\n== 5. Qwen-Edit 成品合成（3080，白膜人偶→真人）==");
  synthesis = await runPositionSynthesis({
    settings,
    annotatedPath: null,
    overlayPath,
    overlayLegend,
    sceneImage,
    placedRefs,
    layoutBrief,
    layoutChecks,
    layout,
    visionReady: true,
    onEvent: (message) => console.log(`  ${message}`),
  });
}

console.log("\n===== 产物汇总 =====");
console.log(`[1] 纯3D白膜视图: ${path.join(OUT_DIR, "membrane_3d.png")}`);
console.log(`[2] 3D俯视空间图: ${path.join(OUT_DIR, "topdown_3d.png")}`);
console.log(`[3] 白膜叠加图:   ${overlayPath}`);
if (synthesis) {
  console.log(`[4] 最终成品图:   ${synthesis.imagePath}（第 ${synthesis.attempts} 版）`);
  console.log(`最终视觉校验: ${synthesis.passed ? "通过" : `未通过——${String(synthesis.verify?.issues || "").slice(0, 500)}`}`);
} else {
  console.log("[4] 最终成品图:   SKIP_SYNTH=1 跳过合成，仅渲染3D视图");
}
