// H3 360°环绕视频生成：以门洞为锚点环绕，穿墙展示内间
// 直接连本机ComfyUI 127.0.0.1:8188
// 用法: node gen-orbit-h3-local.mjs <场景底图> <输出目录>
import path from "node:path";
import fs from "node:fs/promises";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";

const [inputPath, outDir] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node gen-orbit-h3-local.mjs <场景底图> <输出目录>");
  process.exit(1);
}
await fs.mkdir(outDir, { recursive: true });

const PROMPT = `起始画面：与参考图完全一致的前厅视角，画面深处偏左有一个门洞。
镜头运动：摄像机沿着门洞前方的横向方向平行移动，视线始终正对门洞，门洞始终位于画面中央。摄像机从画面右侧向左侧平稳匀速横移，全程高度不变、距离不变、不旋转。
场景中只有一个门洞，是前厅与内间之间唯一的通道。环境中画面未直接展示的部分，是当前场景的自然延续——门后有完整的内间空间，墙两侧有更多空间，与已见部分风格统一、布局合理。
横移过程中，门洞门框是恒定的视觉参照，门框的形状、大小、材质保持一致。随着视角变化，可以依次看到前厅的左右两侧、门洞内部的纵深、以及门后内间的更多内容。
整体风格：破旧工业风，波纹铁皮墙面锈迹斑驳、油污陈旧，昏黄工业吊灯照明，写实电影质感。
画面中始终无人物、无任何拍摄设备、无文字水印。`;

const BASE_URL = "http://127.0.0.1:8188";
const client = new ComfyClient(BASE_URL);
console.log(`[h3-orbit] ComfyUI: ${BASE_URL}`);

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
  aspectRatio: "16:9",
  draftMegapixels: 0.9,
  draftLora: null,
  draftSteps: null,
  saveLatent: false,
});

console.log("[h3-orbit] 提交 H3 渲染（8秒，360°门洞环绕）…");
const t0 = Date.now();
const promptId = await client.submit(workflow);
const history = await client.waitForHistory(promptId, { timeoutMs: 20 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(outDir, "orbit.mp4");
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`[h3-orbit] 完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s → ${videoPath}`);
