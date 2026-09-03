// 多视角还原·v4：用 H3 视频模型生成"内间反向视角"。
// 思路：首帧＝场景底图（真实材质），镜头向后穿门退入内间、视线保持朝向前厅，
// 末帧＝透过门洞看前厅的 keyhole 构图 → 抽帧作为 TRELLIS back 视角。
// 优点：全程继承原场景贴图，无风格漂移（krea2 是想象房间 + 会画摄像机道具）。
// 用法: node scripts/gen-back-view-h3.mjs <场景底图> <输出帧目录>
import path from "node:path";
import fs from "node:fs/promises";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";
import { extractVideoFrame } from "../server/lib/qc.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outDir] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node gen-back-view-h3.mjs <场景底图> <输出帧目录>");
  process.exit(1);
}
await fs.mkdir(outDir, { recursive: true });

const PROMPT = `镜头运动：向画面深处偏左的门洞方向缓慢后退，并轻微向左平移，穿过门洞一直退入后面的内间，全程视线始终保持朝向前厅方向，机位朝向固定不旋转、不摇晃、不推进。
随着镜头退入门洞后方，门洞门框逐渐进入画面四周形成暗色前景边框，画面最后：中央门洞里是明亮的前厅全景——不锈钢拆解台泛冷光、右侧墙上价目牌清晰可见；门框四周是昏暗内间的铁皮墙面、横梁上悬挂的义体手臂与机械部件，门内暗门外亮，形成强烈明暗纵深对比。
画面中始终无人物、无摄像机、无拍摄设备。铁皮墙面锈迹斑驳油污陈旧，写实电影质感。`;

const settings = await loadSettings();
const client = new ComfyClient(settings.comfyui.baseUrl);
console.log(`[h3-back] 视频节点: ${settings.comfyui.baseUrl}`);

const uploaded = await client.uploadImage(
  inputPath,
  `wmback_${Date.now()}${path.extname(inputPath).toLowerCase() || ".png"}`,
);
console.log(`[h3-back] 首帧已上传: ${uploaded.filename}`);

const workflow = await buildWorkflow({
  prompt: PROMPT,
  durationSeconds: 6,
  refs: [{ ...uploaded, label: "场景底图", source: "startFrame" }],
  refVideos: [],
  refAudios: [],
  jobId: null,
  segmentIndex: 0,
  outputBaseName: `wmback_${Date.now()}`,
  quality: "fast",
  aspectRatio: settings.generation?.aspectRatio,
  draftMegapixels: 0.9,
  draftLora: settings.generation?.speedLora,
  draftSteps: settings.generation?.speedSteps,
  saveLatent: false,
});

console.log("[h3-back] 提交 H3 渲染（6 秒 fast 草稿，倒退穿门）…");
const t0 = Date.now();
const promptId = await client.submit(workflow);
const history = await client.waitForHistory(promptId, { timeoutMs: 18 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(outDir, `wmback_video${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`[h3-back] 视频完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s → ${videoPath}`);

const PROBES = [2.5, 3.5, 4.5, 5.2, 5.8];
const frames = [];
for (const ts of PROBES) {
  const framePath = path.join(outDir, `wmback_frame_${String(ts).replace(".", "_")}.jpg`);
  try {
    await extractVideoFrame(videoPath, ts, framePath);
    frames.push({ ts, framePath });
    console.log(`[h3-back] 抽帧 ${ts}s → ${framePath}`);
  } catch (e) {
    console.log(`[h3-back] 抽帧 ${ts}s 失败: ${e.message}`);
  }
}
if (!frames.length) throw new Error("抽帧全部失败");
console.log(`[h3-back] 共 ${frames.length} 帧，目测挑 keyhole 构图（暗框+亮中心）`);
