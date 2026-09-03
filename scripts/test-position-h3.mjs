// 端到端视觉验证（draftFrame/H3 链路＝生产 positionMode:'draftFrame' 的真实路径）：
// 场景图+人物参考图 → buildPositionFramePrompt → H3 视频模型渲染 5s 定场 → 抽帧 → 视觉校验
// 验证点：磨刀人在内门里面、双脚落地（不悬浮）、背朝镜头；左右不反
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";
import { extractVideoFrame } from "../server/lib/qc.js";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { normalizeBlockingLayout, constrainDoorLayout } from "../server/lib/blocking.js";
import { buildPositionFramePrompt, verifyPositionImage } from "../server/lib/positionImage.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";
const VIDEO_BASE = "http://100.122.43.2:8188"; // 3080 = 生产视频主节点（settings.comfyui.baseUrl）

await fs.mkdir(OUT_DIR, { recursive: true });

const settings = await loadSettings();
// 人物参考图走本机 3080 生图节点（primary 不可达迫使选中带 fp8→bf16 替换的节点）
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

// ---------- 1. 布局（floor 坐标权威；磨刀人背朝镜头 floorRotation=0）----------
// 名义相机投影：磨刀人 floor(50,74) → 画面(50,30)；内门 floor(50,62) → 门槛 y=37，
// 3D 尺寸 1.2×2.05m 推导门洞矩形 x[47,53] y[19,37]，(50,30) 落门内合法区（y21-31）
const layout = constrainDoorLayout(
  normalizeBlockingLayout({
    characters: [
      // floorRotation=0 → 朝画面深处＝背朝镜头（在内间后墙的磨刀工作台前工作）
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

console.log("== 1. 投影断言（名义相机透视）==");
const sharpener = layout.characters[0];
const door = layout.anchors[0];
const leftAppr = layout.characters[1];
const rightCust = layout.characters[2];
assert.equal(sharpener.x, 50);
assert.equal(sharpener.y, 30, `磨刀人画面 y 应为 30（内间深处），实际 ${sharpener.y}`);
assert.ok(sharpener.y < door.y, `磨刀人(y=${sharpener.y}) 应比门门槛(y=${door.y})更深处`);
assert.ok(
  sharpener.floorY - door.floorY >= 8 && sharpener.floorY - door.floorY <= 15,
  `门内纵深差应为 8-15，实际 ${sharpener.floorY - door.floorY}`,
);
assert.ok(sharpener.y >= 19, `磨刀人标记 y=${sharpener.y} 不得越过门楣（y=19）——必须在门洞范围内`);
assert.ok(sharpener.depth === "background", `磨刀人 depth 应为 background，实际 ${sharpener.depth}`);
assert.ok(leftAppr.x < 40, `左学徒画面 x 应 <40，实际 ${leftAppr.x}`);
assert.ok(rightCust.x > 60, `右顾客画面 x 应 >60，实际 ${rightCust.x}`);
assert.ok(door.w >= 3 && door.hTop < sharpener.y, `门洞矩形应已由 3D 尺寸推导（w=${door.w} hTop=${door.hTop}）`);
console.log(`  ✓ 磨刀人 floor(50,74) → 画面(50,30)：门内合法区（门洞 x[47,53] y[19,37] 推导自 1.2×2.05m 门框）`);
console.log(`  ✓ 左学徒 画面x=${leftAppr.x}（左半）／右顾客 画面x=${rightCust.x}（右半）：左右不反`);
console.log(`  ✓ 朝向：磨刀人${sharpener.rotation}°(朝深处=背朝镜头) 左学徒${leftAppr.rotation}°(朝右) 右顾客${rightCust.rotation}°(朝左)`);

// ---------- 2. 场景底图（缓存复用）----------
const scenePath = path.join(OUT_DIR, "scene.png");
if (!(await fs.stat(scenePath).then(() => true).catch(() => false))) {
  console.log("缺少缓存场景底图（先跑 test-position-affine.mjs 生成）");
  process.exit(1);
}
console.log(`\n== 2. 场景底图（复用）: ${scenePath} ==`);

// ---------- 3. 人物参考图（生产 ensureMissingAssets 同款 character 工作流，缓存复用）----------
console.log("\n== 3. 人物参考图（3080 character 工作流）==");
const charSpecs = [
  {
    name: "磨刀人",
    file: "char_磨刀人.png",
    prompt:
      "一位60岁左右的亚裔老年男性磨刀匠，花白短发，戴老式圆形老花镜，穿深灰色工装围裙与深棕色旧布衫，站姿全身像，纯灰色摄影棚背景，柔和均匀打光，写实人像，面部清晰，自然神态。",
  },
  {
    name: "左学徒",
    file: "char_左学徒.png",
    prompt:
      "一位20岁左右的年轻亚裔男性学徒，黑色短发，穿灰色短袖工作服与深色长裤，站姿全身像，纯灰色摄影棚背景，柔和均匀打光，写实人像，面部清晰，自然神态。",
  },
  {
    name: "右顾客",
    file: "char_右顾客.png",
    prompt:
      "一位45岁左右的亚裔中年男性顾客，短黑发微鬓角，穿深棕色皮夹克与深色休闲裤，站姿全身像，纯灰色摄影棚背景，柔和均匀打光，写实人像，面部清晰，自然神态。",
  },
];
for (const spec of charSpecs) {
  const dest = path.join(OUT_DIR, spec.file);
  if (await fs.stat(dest).then(() => true).catch(() => false)) {
    console.log(`  复用: ${dest}`);
    continue;
  }
  const result = await runImageWorkflow({ type: "character", prompt: spec.prompt, settings, label: spec.name });
  await fs.copyFile(result.path, dest);
  console.log(`  生成: ${dest}`);
}

// ---------- 4. H3 定场草稿（生产 synthesizePositionViaDraft 同款链路）----------
// 白膜图不作为 H3 参考图（实测泄漏：模型会把人偶/暗化内容复现进成品画面，
// 见 pos_h3_frame_*.jpg 归档）——H3 位置靠文字坐标+门洞几何约束+数值校验闭环。
console.log("\n== 4. H3 视频定场草稿（3080 视频节点，固定机位 5s）==");
const layoutBrief =
  "黑市义体铺：画面深处中央一扇敞开的内门（洞口约在画面 44%-56% 宽、18%-38% 高），门内是红色灯光的内间；拆解台在画面中央。磨刀人在内间最深处的后墙前、他的磨刀工作台旁（画面约50% 30%处）——背朝镜头、面朝后墙低头磨刀，透过门洞看到他深处的身影（人物较小、红色逆光轮廓，与门口的观众有明显远近差）；他不在门口、不站在门洞里、不挡门洞。左学徒站在画面左侧（约30% 52%处），面朝画面右侧的拆解台；右顾客站在画面右侧（约69% 55%处），面朝画面左侧。三个人都完整在画面内。";
const layoutChecks = [
  "画面中活的出场人物有且只有3人：磨刀人、左学徒、右顾客（场景固有的义体/人体模型/假人不计数）",
  "磨刀人必须在内间深处靠后墙的位置（透过门洞看到的深处较小身影），不得站在门口或门洞中央挡住通行",
  "磨刀人背朝镜头（只见背影），面朝内间后墙低头磨刀",
  "左学徒在画面左半边、右顾客在画面右半边，不能左右颠倒",
  "左学徒面朝画面右侧，右顾客面朝画面左侧",
  "画面干净：无字幕、无水印、无任何绘制标记或文字标注",
];

// 生产 buildPositionFramePrompt：placedRefs 驱动人物数量硬约束与参考图绑定文案
const placedRefs = charSpecs.map((spec) => ({ name: spec.name, image: { filename: spec.file } }));
const prompt = buildPositionFramePrompt({
  sceneImage: { filename: "scene.png" },
  placedRefs,
  layoutBrief,
  layout,
});

const client = new ComfyClient(VIDEO_BASE);
const refs = [
  { path: scenePath, label: "场景：黑市义体铺", source: "positionScene" },
  ...charSpecs.map((spec) => ({ path: path.join(OUT_DIR, spec.file), label: `人物：${spec.name}`, source: "positionChar" })),
];
const uploadedRefs = [];
for (const ref of refs) {
  const uploaded = await client.uploadImage(ref.path, `postest${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase() || ".png"}`);
  uploadedRefs.push({ ...ref, ...uploaded });
}
console.log(`  已上传 ${uploadedRefs.length} 张参考图（1场景+3人物），渲染 5s 定场草稿…`);

const workflow = await buildWorkflow({
  prompt,
  durationSeconds: 5,
  refs: uploadedRefs,
  refVideos: [],
  refAudios: [],
  jobId: "test-h3",
  segmentIndex: 0,
  outputBaseName: `postest_${Date.now()}`,
  quality: "fast",
  aspectRatio: settings.generation.aspectRatio,
  draftMegapixels: 0.9,
  draftLora: settings.generation.speedLora,
  draftSteps: settings.generation.speedSteps,
  saveLatent: false,
});
const promptId = await client.submit(workflow);
const started = Date.now();
const history = await client.waitForHistory(promptId, { timeoutMs: 20 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 定场草稿没有返回视频文件");
const videoPath = path.join(OUT_DIR, `pos_h3_${Date.now()}${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`  草稿视频: ${videoPath}（耗时 ${Math.round((Date.now() - started) / 1000)}s）`);

// ---------- 5. 抽帧 + 视觉校验（生产 probeTimestamps 同款）----------
console.log("\n== 5. 抽帧 + 视觉校验（1.2s/2.4s/3.6s）==");
let bestFrame = null;
for (const [frameIdx, timestamp] of [1.2, 2.4, 3.6].entries()) {
  const framePath = path.join(OUT_DIR, `pos_h3_frame_${frameIdx + 1}.jpg`);
  try {
    await extractVideoFrame(videoPath, timestamp, framePath);
  } catch {
    continue;
  }
  const verify = await verifyPositionImage({
    settings,
    imagePath: framePath,
    layoutBrief,
    layoutChecks,
    layout,
    sceneImage: null,
    placedRefs: [],
    characters: layout.characters.map((item) => item.name),
  });
  console.log(`  候选帧 ${frameIdx + 1}（${timestamp}s）校验: ${verify.ok ? "通过" : `未通过——${String(verify.issues || "").slice(0, 300)}`}`);
  if (verify.ok) {
    bestFrame = { path: framePath, verify };
    break;
  }
  if (!bestFrame || String(bestFrame.verify.issues || "").length < String(verify.issues || "").length) {
    bestFrame = { path: framePath, verify };
  }
}
if (!bestFrame) throw new Error("抽帧失败：没有可用候选帧");

console.log("\n===== 产物汇总 =====");
console.log(`[1] 场景底图:     ${scenePath}`);
for (const spec of charSpecs) console.log(`    人物参考:     ${path.join(OUT_DIR, spec.file)}`);
console.log(`[2] H3 草稿视频:  ${videoPath}`);
console.log(`[3] 位置图(抽帧): ${bestFrame.path}`);
console.log(`最终视觉校验: ${bestFrame.verify.ok ? "通过" : `未通过——${bestFrame.verify.issues}`}`);
