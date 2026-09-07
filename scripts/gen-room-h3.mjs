// H3 单房间内运镜视频生成：镜头在房间内缓慢前进+轻微平移，覆盖整个房间
// 适合 WorldMirror 单房间重建（无门洞、不穿墙）
// 用法: node gen-room-h3.mjs <场景底图> <输出目录>
import path from "node:path";
import fs from "node:fs/promises";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";

const [inputPath, outDir] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node gen-room-h3.mjs <场景底图> <输出目录>");
  process.exit(1);
}
await fs.mkdir(outDir, { recursive: true });

const PROMPT = `起始画面：与参考图完全一致的单房间卧室视角。
镜头运动：摄像机从当前机位出发，缓慢匀速向房间深处前进，前进过程中轻微向左平移再向右平移，视线始终朝前、机位平稳、高度不变、不旋转不摇晃。前进一小段后停下。
随着镜头前进和平移，依次展示房间的左右两侧墙面、深处的窗户与窗帘、地面与天花板，覆盖整个房间的空间布局。
房间是单房间卧室，没有门洞、没有通往其他房间的通道，画面中始终是同一个连续空间。
整体风格：温馨少女卧室，米白浅粉原木色调，粉色床品、毛绒玩具、白色蕾丝纱帐、木质书桌、云朵台灯，日式小清新，柔和自然光，写实电影质感。
画面中始终无人物、无任何拍摄设备、无文字水印。`;

const BASE_URL = "http://127.0.0.1:8188";
const client = new ComfyClient(BASE_URL);
console.log(`[h3-room] ComfyUI: ${BASE_URL}`);

const uploaded = await client.uploadImage(
  inputPath,
  `wmroom_${Date.now()}${path.extname(inputPath).toLowerCase() || ".png"}`,
);

const workflow = await buildWorkflow({
  prompt: PROMPT,
  durationSeconds: 8,
  refs: [{ ...uploaded, label: "场景底图", source: "startFrame" }],
  refVideos: [],
  refAudios: [],
  jobId: null,
  segmentIndex: 0,
  outputBaseName: `wmroom_${Date.now()}`,
  quality: "fast",
  aspectRatio: "16:9",
  draftMegapixels: 0.9,
  // 正确的 H3 加速 LoRA：官方 8 步 turbo LoRA + 对应 8 步采样（旧模板 turbo_v4/wushu 链是给别的工作流用的）
  draftLora: "minimax_h3_fl2v_turbo_8step_v1.0_comfyui_bf16.safetensors",
  draftSteps: 8,
  saveLatent: false,
});

console.log("[h3-room] 提交 H3 渲染（8秒，单房间内运镜）…");
const t0 = Date.now();
const promptId = await client.submit(workflow);
const history = await client.waitForHistory(promptId, { timeoutMs: 20 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(outDir, "room.mp4");
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`[h3-room] 完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s → ${videoPath}`);
