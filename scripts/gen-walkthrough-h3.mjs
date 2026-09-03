// walkthrough 生成：H3 前进穿门视频（修正方向：门在画面深处，前进才进内间）。
// 视频本身不是终点——它是给前馈多视图重建（VGGT/WorldMirror）的输入：
// 帧间有时序重叠 → 配准有依据 → 前厅+门洞+内间重建为一个连贯场景。
// 用法: node scripts/gen-walkthrough-h3.mjs <场景底图> <输出目录>
import path from "node:path";
import fs from "node:fs/promises";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outDir] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node gen-walkthrough-h3.mjs <场景底图> <输出目录>");
  process.exit(1);
}
await fs.mkdir(outDir, { recursive: true });

const PROMPT = `镜头运动：从当前机位出发，向画面深处偏左的门洞方向匀速缓慢前进，穿过门洞进入后面的内间，再前进一小段后停下，全程视线朝前、机位平稳、不旋转不摇晃。
穿过门洞后画面逐渐展示内间本体：昏暗的铁皮小隔间、贴墙的磨刀工作台、横梁上悬挂的义体手臂与机械部件、昏黄工业吊灯。
门洞外的画面起点是前厅：不锈钢拆解台、右侧墙价目牌、两侧铁床。
铁皮墙面锈迹斑驳、油污陈旧，破旧工业风，写实电影质感。画面中始终无人物、无任何拍摄设备。`;

const settings = await loadSettings();
const client = new ComfyClient(settings.comfyui.baseUrl);
console.log(`[h3-walk] 视频节点: ${settings.comfyui.baseUrl}`);
const uploaded = await client.uploadImage(
  inputPath,
  `wmwalk_${Date.now()}${path.extname(inputPath).toLowerCase() || ".png"}`,
);

const workflow = await buildWorkflow({
  prompt: PROMPT,
  durationSeconds: 6,
  refs: [{ ...uploaded, label: "场景底图", source: "startFrame" }],
  refVideos: [],
  refAudios: [],
  jobId: null,
  segmentIndex: 0,
  outputBaseName: `wmwalk_${Date.now()}`,
  quality: "fast",
  aspectRatio: settings.generation?.aspectRatio,
  draftMegapixels: 0.9,
  draftLora: settings.generation?.speedLora,
  draftSteps: settings.generation?.speedSteps,
  saveLatent: false,
});

console.log("[h3-walk] 提交 H3 渲染（6 秒，前进穿门）…");
const t0 = Date.now();
const promptId = await client.submit(workflow);
const history = await client.waitForHistory(promptId, { timeoutMs: 18 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(outDir, "walkthrough.mp4");
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`[h3-walk] 视频完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s → ${videoPath}`);
