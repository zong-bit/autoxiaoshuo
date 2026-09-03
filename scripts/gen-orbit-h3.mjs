// H3 360°环绕视频生成：以场景中心物体为锚点，摄像机水平环绕一周
// 抽取均匀分布的帧作为 TRELLIS MultViews 的多视图输入
// 用法: node gen-orbit-h3.mjs <场景底图> <输出目录>
import path from "node:path";
import fs from "node:fs/promises";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outDir] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node gen-orbit-h3.mjs <场景底图> <输出目录>");
  process.exit(1);
}
await fs.mkdir(outDir, { recursive: true });

const PROMPT = `镜头运动：摄像机以画面深处偏左的那扇门洞为中心锚点，沿水平方向缓慢匀速环绕360度一周，保持恒定的环绕半径和机位高度，视线始终对准门洞，不上下俯仰、不前进后退、不摇晃。
环绕过程依次经过：起点站在前厅看向门洞正面（能看到不锈钢拆解台、两侧铁床、门洞入口）→ 向左环绕穿过左墙，从侧面看墙体厚度与门洞剖面 → 继续环绕到墙的背面，从内间一侧看向门洞背面（能看到昏暗铁皮隔间、磨刀工作台、悬挂的义体手臂、工业吊灯）→ 向右环绕穿过右墙回到前厅一侧，形成完整的一周。
门洞是贯穿全程的视觉锚点，门框形状和位置始终保持不变。墙体和隔板在摄像机移动时如同不存在，内外空间的所有物体都保持固定位置，只有摄像机在环绕移动。
铁皮墙面锈迹斑驳、油污陈旧，昏黄工业吊灯照明，破旧工业风，写实电影质感。
画面中始终无人物、无任何拍摄设备、无文字水印。`;

const settings = await loadSettings();
const client = new ComfyClient(settings.comfyui.baseUrl);
console.log(`[h3-orbit] 视频节点: ${settings.comfyui.baseUrl}`);
const uploaded = await client.uploadImage(
  inputPath,
  `wmorbit_${Date.now()}${path.extname(inputPath).toLowerCase() || ".png"}`,
);

const workflow = await buildWorkflow({
  prompt: PROMPT,
  durationSeconds: 8,
  refs: [{ ...uploaded, label: "场景底图", source: "startFrame" }],
  refVideos: [],
  refAudios: [],
  jobId: null,
  segmentIndex: 0,
  outputBaseName: `wmorbit_${Date.now()}`,
  quality: "fast",
  aspectRatio: settings.generation?.aspectRatio,
  draftMegapixels: 0.9,
  draftLora: settings.generation?.speedLora,
  draftSteps: settings.generation?.speedSteps,
  saveLatent: false,
});

console.log("[h3-orbit] 提交 H3 渲染（8秒，360°环绕）…");
const t0 = Date.now();
const promptId = await client.submit(workflow);
const history = await client.waitForHistory(promptId, { timeoutMs: 20 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(outDir, "orbit.mp4");
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`[h3-orbit] 视频完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s → ${videoPath}`);
