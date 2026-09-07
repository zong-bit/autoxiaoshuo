// WorldMirror V2 重建 → GaussianSplatToMesh(连片mesh+颜色KNN渐变) → Hy3DExportMesh 导出GLB
// 用法: node run-worldmirror-mesh.mjs <视频|图片目录> <输出目录> [帧数=24] [target_size=952] [method=poisson_like] [max_points=200000] [resolution=256] [color_knn=5]
import path from "node:path";
import fs from "node:fs/promises";
import { execSync } from "node:child_process";
import { ComfyClient } from "../server/lib/comfy.js";

const [inputPath, outDir, frameCountStr = "24", targetSizeStr = "952",
  method = "poisson_like", maxPointsStr = "200000", resolutionStr = "256", colorKnnStr = "5"] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node run-worldmirror-mesh.mjs <视频|图片目录> <输出目录> [帧数=24] [target_size=952] [method=poisson_like] [max_points] [resolution] [color_knn]");
  process.exit(1);
}
const frameCount = parseInt(frameCountStr);
const targetSize = parseInt(targetSizeStr);
const maxPoints = parseInt(maxPointsStr);
const resolution = parseInt(resolutionStr);
const colorKnn = parseInt(colorKnnStr);
const FFMPEG = "W:/server/bin/ffmpeg.exe";

await fs.mkdir(outDir, { recursive: true });

const BASE_URL = process.env.WORLDMIRROR_COMFY_URL || "http://127.0.0.1:8288";
const client = new ComfyClient(BASE_URL);

// 1. 准备输入图像
let imageFiles = [];
const stat = await fs.stat(inputPath).catch(() => null);
if (!stat) { console.error(`输入不存在: ${inputPath}`); process.exit(1); }

if (stat.isDirectory()) {
  const files = await fs.readdir(inputPath);
  imageFiles = files.filter(f => /\.(png|jpg|jpeg|webp)$/i.test(f)).sort().map(f => path.join(inputPath, f));
  console.log(`[WorldMirror] 从目录读取 ${imageFiles.length} 张图片`);
} else if (/\.(mp4|mov|avi|webm)$/i.test(inputPath)) {
  console.log(`[WorldMirror] 从视频抽 ${frameCount} 帧...`);
  const framesDir = path.join(outDir, "_frames");
  await fs.mkdir(framesDir, { recursive: true });
  let durSec = 8;
  try {
    const probe = execSync(`"${FFMPEG}" -i "${inputPath}" 2>&1`, { stdio: "pipe", encoding: "utf8" });
    const m = probe.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (m) durSec = parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]);
  } catch (e) {
    const out = (e.stdout || e.stderr || "").toString();
    const m = out.match(/Duration:\s*(\d+):(\d+):(\d+\.?\d*)/);
    if (m) durSec = parseInt(m[1]) * 3600 + parseInt(m[2]) * 60 + parseFloat(m[3]);
  }
  const fps = Math.max(1, frameCount / Math.max(durSec, 1));
  execSync(`"${FFMPEG}" -y -i "${inputPath}" -vf "fps=${fps},scale=960:-1" "${framesDir}/frame_%03d.png"`, { stdio: "pipe" });
  const files = await fs.readdir(framesDir);
  imageFiles = files.filter(f => f.endsWith(".png")).sort().map(f => path.join(framesDir, f));
  console.log(`  视频时长 ${durSec}s，fps=${fps.toFixed(3)}，抽出 ${imageFiles.length} 帧`);
} else {
  imageFiles = [inputPath];
  console.log(`[WorldMirror] 单图输入`);
}
if (imageFiles.length === 0) { console.error("没有找到输入图像"); process.exit(1); }

// 2. 上传图片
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
  workflow[id] = { class_type: "LoadImage", inputs: { image: uploadedNames[i] } };
  loadImageNodes.push(id);
}
let imagesInput;
if (loadImageNodes.length === 1) {
  imagesInput = [loadImageNodes[0], 0];
} else {
  let batchId = loadImageNodes[0];
  for (let i = 1; i < loadImageNodes.length; i++) {
    const newBatchId = String(nodeId++);
    workflow[newBatchId] = { class_type: "ImageBatch", inputs: { image1: [batchId, 0], image2: [loadImageNodes[i], 0] } };
    batchId = newBatchId;
  }
  imagesInput = [batchId, 0];
}

const modelNode = String(nodeId++);
workflow[modelNode] = { class_type: "VNCCS_LoadWorldMirrorV2Model", inputs: { device: "cuda", precision: "float32" } };

// 重建节点（不接 SplatRefiner 避免 OOM；SplatRefiner对连片贡献小）
const reconNode = String(nodeId++);
workflow[reconNode] = {
  class_type: "VNCCS_WorldMirrorV2_3D_Advanced",
  inputs: {
    model: [modelNode, 0],
    images: imagesInput,
    use_gsplat: true,
    target_size: targetSize,
    low_vram_mode: false,
    head_frame_chunk_size: 1,
    head_compute_mode: "depth+gs",
    gs_param_chunk_size: 1,
    transformer_mlp_chunk_size: 8192,
    splat_upsample_mode: "depth_backproject",
    splat_upsample_size: 1022,
    splat_upsample_depth_source: "gs_depth",
    splat_upsample_scale: 0.003,
    splat_upsample_scale_mode: "depth_adaptive",
    splat_upsample_depth_scale_strength: 1.0,
    splat_upsample_depth_scale_max: 3.0,
    splat_upsample_opacity: 0.9,
    splat_upsample_voxel_prune: true,
    splat_upsample_voxel_size: 0.0015,
    splat_upsample_max_points: 9000000,
    splat_upsample_cap_far_bias: 1.75,
  },
};

// GaussianSplatToMesh：连片mesh + 颜色KNN渐变
const meshNode = String(nodeId++);
workflow[meshNode] = {
  class_type: "GaussianSplatToMesh",
  inputs: {
    ply_data: [reconNode, 0], // ply_data 输出
    method: method,
    alpha: 3.0,
    resolution: resolution,
    max_points: maxPoints,
    remove_outliers: true,
    outlier_std_ratio: 2.0,
    density_filter: true,
    density_percentile: 5.0,
    color_knn: colorKnn,
    smooth_sigma: 1.5,
  },
};

// 导出mesh
const outerStamp = Date.now();
const exportNode = String(nodeId++);
workflow[exportNode] = {
  class_type: "Hy3DExportMesh",
  inputs: {
    trimesh: [meshNode, 0],
    filename_prefix: `wm_mesh_${outerStamp}`,
    file_format: "glb",
    save_file: true,
  },
};

// 保存原始PLY点云（对照）
const savePlyNode = String(nodeId++);
workflow[savePlyNode] = {
  class_type: "VNCCS_SavePLY",
  inputs: { ply_data: [reconNode, 0], filename: "wm_scene_raw" },
};

// 深度/法向预览（验证推理真执行）
const previewNode = String(nodeId++);
workflow[previewNode] = { class_type: "PreviewImage", inputs: { images: [reconNode, 1] } };

console.log(`[WorldMirror] 提交工作流（${imageFiles.length}帧, target=${targetSize}, mesh=${method} res=${resolution} pts=${maxPoints} knn=${colorKnn}）...`);

const t0 = Date.now();
try {
  const promptId = await client.submit(workflow);
  const history = await client.waitForHistory(promptId, { timeoutMs: 60 * 60 * 1000 });
  const elapsed = Math.round((Date.now() - t0) / 1000);
  console.log(`[WorldMirror] 完成，耗时 ${elapsed}s`);

  const outputDir = path.join(outDir, "output");
  await fs.mkdir(outputDir, { recursive: true });

  // 导出mesh路径（本机8288=E盘，直接本地拷贝）
  let glbSaved = null;
  for (const [nid, output] of Object.entries(history.outputs || {})) {
    console.log(`  节点 ${nid}:`, JSON.stringify(output).substring(0, 600));
    if (output.images) {
      for (const img of output.images) {
        const outPath = path.join(outputDir, img.filename || `preview_${nid}.png`);
        await client.downloadFile(img, outPath);
        console.log(`  预览: ${outPath}`);
      }
    }
    if (output.glb_path) {
      const src = output.glb_path;
      // glb_path 可能是全路径或相对路径
      const abs = src.includes(":") ? src : path.resolve(src);
      glbSaved = path.join(outputDir, path.basename(abs));
      try { await fs.copyFile(abs, glbSaved); console.log(`  导出GLB: ${glbSaved}`); }
      catch (e) { console.error(`  导出GLB复制失败: ${e.message}`); }
    }
  }
  console.log(`\n[WorldMirror] 输出目录: ${outputDir}`);
  if (glbSaved) console.log(`[WorldMirror] GLB: ${glbSaved}`);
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