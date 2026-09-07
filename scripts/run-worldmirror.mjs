// WorldMirror V2 多视图场景重建
// 从视频抽帧，通过 ComfyUI API 调用 VNCCS_WorldMirrorV2_3D 节点
// 用法: node run-worldmirror.mjs <视频或图片目录> <输出目录> [帧数=6] [target_size=518] [splat_upsample_mode=none]
import path from "node:path";
import fs from "node:fs/promises";
import { execSync } from "node:child_process";
import { ComfyClient } from "../server/lib/comfy.js";

const [inputPath, outDir, frameCountStr = "6", targetSizeStr = "518", upsampleMode = "none"] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node run-worldmirror.mjs <视频|图片目录> <输出目录> [帧数=6] [target_size=518] [splat_upsample_mode=none|depth_backproject]");
  process.exit(1);
}

const frameCount = parseInt(frameCountStr);
const targetSize = parseInt(targetSizeStr);
const FFMPEG = "W:/server/bin/ffmpeg.exe";

await fs.mkdir(outDir, { recursive: true });

// WorldMirror 已迁往微软建模环境 8288（H3 的 8188 不做重建）；可用 WORLDMIRROR_COMFY_URL 覆盖
const BASE_URL = process.env.WORLDMIRROR_COMFY_URL || "http://127.0.0.1:8288";
const client = new ComfyClient(BASE_URL);

// 1. 准备输入图像
let imageFiles = [];
const stat = await fs.stat(inputPath).catch(() => null);
if (!stat) {
  console.error(`输入不存在: ${inputPath}`);
  process.exit(1);
}

if (stat.isDirectory()) {
  // 目录：取里面的图片
  const files = await fs.readdir(inputPath);
  imageFiles = files
    .filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f))
    .sort()
    .map(f => path.join(inputPath, f));
  console.log(`[WorldMirror] 从目录读取 ${imageFiles.length} 张图片`);
} else if (/\.(mp4|mov|avi|webm)$/i.test(inputPath)) {
  // 视频：均匀抽帧
  console.log(`[WorldMirror] 从视频抽 ${frameCount} 帧...`);
  const framesDir = path.join(outDir, "_frames");
  await fs.mkdir(framesDir, { recursive: true });
  execSync(
    `"${FFMPEG}" -y -i "${inputPath}" -vf "fps=${frameCount}/6,scale=960:-1" ` +
    `"${framesDir}/frame_%03d.png"`,
    { stdio: "pipe" }
  );
  const files = await fs.readdir(framesDir);
  imageFiles = files
    .filter(f => f.endsWith(".png"))
    .sort()
    .map(f => path.join(framesDir, f));
  console.log(`  抽出 ${imageFiles.length} 帧`);
} else {
  // 单图
  imageFiles = [inputPath];
  console.log(`[WorldMirror] 单图输入`);
}

if (imageFiles.length === 0) {
  console.error("没有找到输入图像");
  process.exit(1);
}

// 2. 上传所有图片到 ComfyUI
console.log(`[WorldMirror] 上传 ${imageFiles.length} 张图片...`);
const uploadedNames = [];
const uploadStamp = Date.now(); // 唯一前缀，避免 ComfyUI 按文件名缓存导致假执行
for (const f of imageFiles) {
  const name = `wm_${uploadStamp}_${path.basename(f)}`;
  await client.uploadImage(f, name);
  uploadedNames.push(name);
}

// 3. 构建工作流
// 节点链：LoadImage(s) -> LoadWorldMirrorV2Model -> WorldMirrorV2_3D -> SavePLY
const workflow = {};
let nodeId = 1;

// 加载图片（多个 LoadImage 节点，最后拼成一个 IMAGE batch）
const loadImageNodes = [];
for (let i = 0; i < uploadedNames.length; i++) {
  const id = String(nodeId++);
  workflow[id] = {
    class_type: "LoadImage",
    inputs: { image: uploadedNames[i] },
  };
  loadImageNodes.push(id);
}

// 如果有多张图，用 ImageBatch 或 Concat 节点拼起来
// 先检查有没有 ImageBatch 节点，没有就用单图
let imagesInput;
if (loadImageNodes.length === 1) {
  imagesInput = [loadImageNodes[0], 0];
} else {
  // 用 ImageBatch 节点拼接（ComfyUI 内置）
  let batchId = loadImageNodes[0];
  for (let i = 1; i < loadImageNodes.length; i++) {
    const newBatchId = String(nodeId++);
    workflow[newBatchId] = {
      class_type: "ImageBatch",
      inputs: {
        image1: [batchId, 0],
        image2: [loadImageNodes[i], 0],
      },
    };
    batchId = newBatchId;
  }
  imagesInput = [batchId, 0];
}

// 加载 WorldMirror V2 模型
const modelNode = String(nodeId++);
workflow[modelNode] = {
  class_type: "VNCCS_LoadWorldMirrorV2Model",
  inputs: {
    device: "cuda",
    precision: "float32", // 3080Ti安培架构，用float32最稳
  },
};

// WorldMirror V2 3D 重建（Advanced节点：low_vram_mode会强制depth_only关掉GS，故手动配低显存参数）
const reconNode = String(nodeId++);
const reconInputs = {
  model: [modelNode, 0],
  images: imagesInput,
  use_gsplat: true, // 输出3DGS splats
  target_size: targetSize,
  low_vram_mode: false, // 不能开！开了会强制depth_only关掉GS
  head_frame_chunk_size: 1, // 手动套用低显存配置
  head_compute_mode: "depth+gs", // 跳过normal/point，保留GS
  gs_param_chunk_size: 1,
  transformer_mlp_chunk_size: 8192,
};
if (upsampleMode === "depth_backproject") {
  reconInputs.splat_upsample_mode = "depth_backproject";
  reconInputs.splat_upsample_size = 1022;
  reconInputs.splat_upsample_depth_source = "gs_depth";
  reconInputs.splat_upsample_scale = 0.003;
  reconInputs.splat_upsample_scale_mode = "depth_adaptive";
  reconInputs.splat_upsample_depth_scale_strength = 1.0;
  reconInputs.splat_upsample_depth_scale_max = 3.0;
  reconInputs.splat_upsample_opacity = 0.9;
  reconInputs.splat_upsample_voxel_prune = true;
  reconInputs.splat_upsample_voxel_size = 0.0015;
  reconInputs.splat_upsample_max_points = 9000000;
  reconInputs.splat_upsample_cap_far_bias = 1.75;
}
workflow[reconNode] = {
  class_type: "VNCCS_WorldMirrorV2_3D_Advanced",
  inputs: reconInputs,
};

// 保存 PLY（点云）
const savePlyNode = String(nodeId++);
workflow[savePlyNode] = {
  class_type: "VNCCS_SavePLY",
  inputs: {
    ply_data: [reconNode, 0],
    filename: "worldmirror_scene",
  },
};

// 深度图预览（验证推理节点真的执行了）
const previewNode = String(nodeId++);
workflow[previewNode] = {
  class_type: "PreviewImage",
  inputs: {
    images: [reconNode, 1], // depth_maps
  },
};

console.log(`[WorldMirror] 提交工作流（${imageFiles.length}帧, target_size=${targetSize}）...`);

const t0 = Date.now();
try {
  const promptId = await client.submit(workflow);
  const history = await client.waitForHistory(promptId, { timeoutMs: 30 * 60 * 1000 });

  const elapsed = Math.round((Date.now() - t0) / 1000);
  console.log(`[WorldMirror] 完成，耗时 ${elapsed}s`);

  // 查找输出的 PLY 文件路径
  const outputDir = path.join(outDir, "output");
  await fs.mkdir(outputDir, { recursive: true });

  // 从 history 中找保存的文件
  let plyPath = null;
  for (const [nid, output] of Object.entries(history.outputs || {})) {
    if (output.gaussians || output.points) {
      console.log(`  节点 ${nid} 有3D输出`);
    }
    if (output.images) {
      // 下载渲染预览图
      for (const img of output.images) {
        const outPath = path.join(outputDir, img.filename || `preview_${nid}.png`);
        await client.downloadFile(img, outPath);
        console.log(`  预览: ${outPath}`);
      }
    }
  }

  // 找 PLY 输出（VNCCS_SavePLY 会返回 STRING filepath）
  console.log("\n[WorldMirror] 输出节点详情:");
  for (const [nid, output] of Object.entries(history.outputs || {})) {
    console.log(`  节点 ${nid}:`, JSON.stringify(output).substring(0, 300));
  }

  console.log(`\n[WorldMirror] 输出目录: ${outputDir}`);
} catch (e) {
  console.error(`[WorldMirror] 失败: ${e.message}`);
  // 尝试获取错误详情
  try {
    const r = await fetch(`${BASE_URL}/history`);
    const hist = await r.json();
    for (const [pid, data] of Object.entries(hist)) {
      if (data.status?.messages) {
        for (const msg of data.status.messages) {
          if (msg[0] === "execution_error") {
            console.error("执行错误:", JSON.stringify(msg[1], null, 2));
          }
        }
      }
    }
  } catch (_) {}
  process.exit(1);
}
