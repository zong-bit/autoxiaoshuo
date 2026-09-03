// e2e：3D白膜摆位图 → 图片编辑链路（Qwen-Edit）→ 视觉校验。
// 验证「白膜作为编辑输入底图（人偶→真人替换）」是否真能按站位摆人。
// 对照背景：H3 参考图通道实测会复现白膜内容（泄漏），故白膜只走图片编辑链路。
import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeBlockingLayout, constrainDoorLayout } from "../server/lib/blocking.js";
import { renderBlockOverlayFile, overlayColorLegend } from "../server/lib/blockingRender.js";
import { runPositionSynthesis } from "../server/lib/positionImage.js";
import { UPLOADS_DIR } from "../server/lib/settings.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";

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

// ---------- 1. 布局（与 test-position-h3 同款：门内磨刀人+左学徒+右顾客）----------
const layout = constrainDoorLayout(
  normalizeBlockingLayout({
    characters: [
      { name: "磨刀人", floorX: 50, floorY: 74, floorRotation: 0, pose: "standing", insideDoor: true },
      { name: "左学徒", floorX: 18, floorY: 40, floorRotation: 90, pose: "standing" },
      { name: "右顾客", floorX: 80, floorY: 35, floorRotation: 270, pose: "standing" },
    ],
    anchors: [
      { name: "内门", floorX: 50, floorY: 62, type: "door", size: [1.2, 0.2, 2.05], rotation: 0 },
      { name: "拆解台", floorX: 45, floorY: 45, type: "table", size: [1.8, 1.0, 0.85], rotation: 0 },
    ],
  }),
);
const sharpener = layout.characters[0];
assert.equal(sharpener.y, 30, `磨刀人画面 y 应为 30（内间深处），实际 ${sharpener.y}`);
console.log(`== 1. 布局 OK：磨刀人画面(50,30) 门内合法区；左学徒 x${layout.characters[1].x}；右顾客 x${layout.characters[2].x} ==`);

// ---------- 2. 场景与人物参考图（缓存复制到 UPLOADS_DIR，生产同款寻径）----------
const sceneFilename = `postest3_scene.png`;
const charFilenames = {
  磨刀人: "postest3_char_1.png",
  左学徒: "postest3_char_2.png",
  右顾客: "postest3_char_3.png",
};
await fs.copyFile(path.join(OUT_DIR, "scene.png"), path.join(UPLOADS_DIR, sceneFilename));
for (const [name, file] of Object.entries(charFilenames)) {
  await fs.copyFile(path.join(OUT_DIR, `char_${name}.png`), path.join(UPLOADS_DIR, file));
}
const sceneImage = { label: "黑市义体铺", filename: sceneFilename };
const placedRefs = Object.entries(charFilenames).map(([name, filename]) => ({
  name,
  image: { label: name, filename },
}));
console.log(`== 2. 参考图就位（1场景+3人物 → ${UPLOADS_DIR}）==`);

// ---------- 3. 白膜摆位图（生产同款 renderBlockOverlayFile）----------
const overlayPath = path.join(OUT_DIR, "block_overlay_edit.png");
await renderBlockOverlayFile({ layout, sceneImagePath: path.join(OUT_DIR, "scene.png"), outputPath: overlayPath });
const overlayLegend = overlayColorLegend(layout);
console.log(`== 3. 白膜摆位图: ${overlayPath}（${overlayLegend}）==`);

// ---------- 4. 图片编辑链路合成（生产 runPositionSynthesis，3次视觉反馈重试）----------
const layoutBrief =
  "黑市义体铺：画面深处中央一扇敞开的内门（洞口约在画面 44%-56% 宽、18%-38% 高），门内是红色灯光的内间；拆解台在画面中央。磨刀人在内间最深处的后墙前、他的磨刀工作台旁（画面约50% 30%处）——背朝镜头、面朝后墙低头磨刀，透过门洞看到他深处的身影（人物较小、红色逆光轮廓，与门口的观众有明显远近差）；他不在门口、不站在门洞里、不挡门洞。左学徒站在画面左侧（约30% 52%处），面朝画面右侧的拆解台；右顾客站在画面右侧（约69% 55%处），面朝画面左侧。三个人都完整在画面内。";
const layoutChecks = [
  "画面中活的出场人物有且只有3人：磨刀人、左学徒、右顾客（场景固有的义体/人体模型/假人不计数）",
  "磨刀人必须在内间深处靠后墙的位置（透过门洞看到的深处较小身影），不得站在门口或门洞中央挡住通行",
  "磨刀人背朝镜头（只见背影），面朝内间后墙低头磨刀",
  "左学徒在画面左半边、右顾客在画面右半边，不能左右颠倒",
  "左学徒面朝画面右侧，右顾客面朝画面左侧",
  "画面干净：无字幕、无水印、无任何人偶、几何体、彩色标记或绘制残留",
];
console.log("\n== 4. Qwen-Edit 图片编辑链路（3080，白膜人偶→真人，最多3版）==");
const synthesis = await runPositionSynthesis({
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

console.log("\n===== 产物汇总 =====");
console.log(`[1] 场景底图:     ${path.join(OUT_DIR, "scene.png")}`);
console.log(`[2] 白膜摆位图:   ${overlayPath}`);
console.log(`[3] 合成位置图:   ${synthesis.imagePath}（第 ${synthesis.attempts} 版）`);
console.log(`最终视觉校验: ${synthesis.passed ? "通过" : `未通过——${String(synthesis.verify?.issues || "").slice(0, 400)}`}`);
