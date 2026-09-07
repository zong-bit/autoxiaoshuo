// WorldMirror V2 重建 + VNCCS_SplatRefiner 后处理优化
// 从视频抽帧 → WorldMirrorV2_3D_Advanced → SplatRefiner(反向传播修重影/撕裂) → SavePLY
// 用法: node run-worldmirror-refine.mjs <视频|图片目录> <输出目录> [帧数=12] [target_size=952] [upsample=depth_backproject] [refine_iters=100] [refine_lr=0.001]
import path from "node:path";
import fs from "node:fs/promises";
import { execSync } from "node:child_process";
import { ComfyClient } from "../server/lib/comfy.js";

const [inputPath, outDir, frameCountStr = "12", targetSizeStr = "952", upsampleMode = "depth_backproject", refineItersStr = "100", refineLrStr = "0.001"] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node run-worldmirror-refine.mjs <视频|图片目录> <输出目录> [帧数=12] [target_size=952] [upsample=depth_backproject] [refine_iters=100] [refine_lr=0.001]");
  process.exit(1);
}

const frameCount = parseInt(frameCountStr);
const targetSize = parseInt(targetSizeStr);
const refineIters = parseInt(refineItersStr);
const refineLr = parseFloat(refineLrStr);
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
  const files = await fs.readdir(inputPath);
  imageFiles = files
    .filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f))
    .sort()
    .map(f => path.join(inputPath, f));
  console.log(`[WorldMirror] 从目录读取 ${imageFiles.length} 张图片`);
} else if (/\.(mp4|mov|avi|webm)$/i.test(inputPath)) {
  console.log(`[WorldMirror] 从视频抽 ${frameCount} 帧...`);
  const framesDir = path.join(outDir, "_frames");
  await fs.mkdir(framesDir, { recursive: true });
  // 探测视频时长，按实际时长均匀抽帧（fps = frameCount / duration）
  let durSec = 8;
  try {
    const probe = execSync(
      `"${FFMPEG}" -i "${inputPath}" 2>&1`,
      { stdio: "pipe", encoding: "utf8" }
    );
    const durMatch = probe.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (durMatch) {
      durSec = parseInt(durMatch[1]) * 3600 + parseInt(durMatch[2]) * 60 + parseFloat(durMatch[3]);
    }
  } catch (e) {
    const out = (e.stdout || e.stderr || "").toString();
    const durMatch = out.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (durMatch) {
      durSec = parseInt(durMatch[1]) * 3600 + parseInt(durMatch[2]) * 60 + parseFloat(durMatch[3]);
    }
  }
  const fps = Math.max(1, frameCount / Math.max(durSec, 1));
  execSync(
    `"${FFMPEG}" -y -i "${inputPath}" -vf "fps=${fps},scale=960:-1" ` +
    `"${framesDir}/frame_%03d.png"`,
    { stdio: "pipe" }
  );
  const files = await fs.readdir(framesDir);
  imageFiles = files
    .filter(f => f.endsWith(".png"))
    .sort()
    .map(f => path.join(framesDir, f));
  console.log(`  视频时长 ${durSec}s，fps=${fps.toFixed(3)}，抽出 ${imageFiles.length} 帧`);
} else {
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
const uploadStamp = Date.now();
for (const f of imageFiles) {
  const name = `wm_${uploadStamp}_${path.basename(f)}`;
  await client.uploadImage(f, name);
  uploadedNames.push(name);
}

// 3. 构建工作流
const workflow = {};
let nodeId = 1;

const loadImageNodes = [];
for (let i = 0; i < uploadedNames.length; i++) {
  const id = String(nodeId++);
  workflow[id] = {
    class_type: "LoadImage",
    inputs: { image: uploadedNames[i] },
  };
  loadImageNodes.push(id);
}

let imagesInput;
if (loadImageNodes.length === 1) {
  imagesInput = [loadImageNodes[0], 0];
} else {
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

const modelNode = String(nodeId++);
workflow[modelNode] = {
  class_type: "VNCCS_LoadWorldMirrorV2Model",
  inputs: {
    device: "cuda",
    precision: "float32",
  },
};

// 4. WorldMirror V2 3D 重建（Advanced节点）
const reconNode = String(nodeId++);
const reconInputs = {
  model: [modelNode, 0],
  images: imagesInput,
  use_gsplat: true,
  target_size: targetSize,
  low_vram_mode: false,
  head_frame_chunk_size: 1,
  head_compute_mode: "depth+gs",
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

// 5. SplatRefiner 后处理（反向传播优化高斯，修重影/撕裂）
let plySource;
if (refineIters > 0) {
  const refineNode = String(nodeId++);
  workflow[refineNode] = {
    class_type: "VNCCS_SplatRefiner",
    inputs: {
      raw_splats: [reconNode, 5], // raw_splats 输出
      images: imagesInput,
      iterations: refineIters,
      lr: refineLr,
      optimize_means: true,
      optimize_scales: true,
      optimize_opacities: true,
      optimize_colors: true,
      consensus_bonus: 1.0,
      optimize_camera: true,
      geometry_source: "gaussians",
    },
  };
  plySource = [refineNode, 0];
} else {
  console.log(`[WorldMirror] refine=0，跳过 SplatRefiner，直接用重建节点输出0保存PLY`);
  plySource = [reconNode, 0];
}

// 6. 保存 PLY
const savePlyNode = String(nodeId++);
workflow[savePlyNode] = {
  class_type: "VNCCS_SavePLY",
  inputs: {
    ply_data: plySource,
    filename: "worldmirror_scene_refined",
  },
};

// 深度图预览（验证推理节点真的执行了）
const previewNode = String(nodeId++);
workflow[previewNode] = {
  class_type: "PreviewImage",
  inputs: {
    images: [reconNode, 1],
  },
};

console.log(`[WorldMirror] 提交工作流（${imageFiles.length}帧, target_size=${targetSize}, upsample=${upsampleMode}, refine=${refineIters}iter lr=${refineLr}）...`);

const t0 = Date.now();
try {
  const promptId = await client.submit(workflow);
  const history = await client.waitForHistory(promptId, { timeoutMs: 60 * 60 * 1000 });

  const elapsed = Math.round((Date.now() - t0) / 1000);
  console.log(`[WorldMirror] 完成，耗时 ${elapsed}s`);

  const outputDir = path.join(outDir, "output");
  await fs.mkdir(outputDir, { recursive: true });

  console.log("\n[WorldMirror] 输出节点详情:");
  for (const [nid, output] of Object.entries(history.outputs || {})) {
    console.log(`  节点 ${nid}:`, JSON.stringify(output).substring(0, 400));
    if (output.images) {
      for (const img of output.images) {
        const outPath = path.join(outputDir, img.filename || `preview_${nid}.png`);
        await client.downloadFile(img, outPath);
        console.log(`  预览: ${outPath}`);
      }
    }
  }

  console.log(`\n[WorldMirror] 输出目录: ${outputDir}`);
} catch (e) {
  console.error(`[WorldMirror] 失败: ${e.message}`);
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
