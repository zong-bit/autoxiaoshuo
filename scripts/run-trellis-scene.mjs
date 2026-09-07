// TRELLIS.2 场景扫描运行器：场景底图 → 低多边形 3D 白膜 OBJ。
// 走远程 TRELLIS ComfyUI（ComfyUI-Trellis2 封装微软 TRELLIS.2-4B-FP8，跑在 3080Ti，--listen 0.0.0.0:8288）。
// 机器无关：上传/提交/查历史走 HTTP，产物经 ComfyUI /view API 下载到本地 outBase——
// 不读 TRELLIS 机的本地输出目录，4080/3080Ti 上都能跑。
// 用法: node scripts/run-trellis-scene.mjs <输入图> <输出前缀> [目标面数]
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { transformGlbFile, analyzeSceneTransform, glbVertices, smoothNormalsGlbFile } from "./glb-transform.mjs";

const execFileP = promisify(execFile);
const COMFY = process.env.TRELLIS_COMFY_URL || "http://127.0.0.1:8288";
const VENV_PY = "E:\\ComfyUI_TRELLIS\\.venv\\Scripts\\python.exe";
const [imagePath, outBase, targetFacesArg] = process.argv.slice(2);
if (!imagePath || !outBase) {
  console.error("用法: node run-trellis-scene.mjs <输入图> <输出前缀> [目标面数]");
  process.exit(1);
}
const targetFaces = Number(targetFacesArg) || 15000;
// TRELLIS_NO_FILL=1: 挖空输入变体——保留门洞等大贯通孔, 跳过稀疏/网格两级填洞节点
// TRELLIS_NO_FILL=2: 混合模式——稀疏阶段不填洞+跳过大洞填平(Meshlib), 但保留小洞填平(CuMesh, 周长≤1%不会封门洞), 修复碎片化
// TRELLIS_NO_FILL=3: 室内模式——完全禁填洞+保留内部结构+不禁浮动物体, 适用于店铺/房间等有门洞/内部家具的场景
// 注：原始默认(0) fill_holes=true flood_fill 会把门洞/窗口等大贯通孔封死，keep_only_shell=true 会丢掉内部结构
const FILL_MODE = process.env.TRELLIS_NO_FILL || "2"; // 室内场景默认 HYBRID
const NO_FILL = FILL_MODE === "1" || FILL_MODE === "3";
const HYBRID = FILL_MODE === "2";

// Trellis2PreProcessImage 有个硬 bug：RGB 图（无第 4 通道）直接索引 alpha 崩溃。
// 上传前统一用 venv PIL 转成不透明 RGBA 规避。
async function ensureRgba(file) {
  const buf = await fs.readFile(file);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (pngSig.equals(buf.subarray(0, 8)) && (buf[25] & 0x04) === 0x04) return file;
  const tmp = path.join(os.tmpdir(), `trellis_rgba_${Date.now()}.png`);
  await execFileP(VENV_PY, [
    "-c",
    "from PIL import Image; import sys; Image.open(sys.argv[1]).convert('RGBA').save(sys.argv[2])",
    file,
    tmp,
  ]);
  return tmp;
}

async function waitComfy(timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${COMFY}/system_stats`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("TRELLIS ComfyUI 不可达");
}

async function uploadImage(file) {
  const data = new FormData();
  const buf = await fs.readFile(file);
  data.append("image", new Blob([buf]), path.basename(file));
  data.append("overwrite", "true");
  const r = await fetch(`${COMFY}/upload/image`, { method: "POST", body: data });
  if (!r.ok) throw new Error(`上传失败: ${r.status}`);
  const j = await r.json();
  return j.name;
}

function buildPrompt(imageName, targetFaces, runId) {
  const wf = {
    "6": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: imageName } },
    "194": { class_type: "Trellis2PreProcessImage", inputs: { image: ["6", 2], padding: 10, remove_background: false, max_size: 1024 } },
    "39": { class_type: "Trellis2LoadModel", inputs: { modelname: "visualbruno/TRELLIS.2-4B-FP8", backend: "xformers", device: "cuda", low_vram: true, keep_models_loaded: false, conv_backend: "flex_gemm", sparse_backend: "xformers", use_reconviagen: false } },
    "213": { class_type: "Trellis2ImageCondGenerator", inputs: { pipeline: ["39", 0], image: ["194", 0], max_views: 1 } },
    "214": { class_type: "Trellis2SparseGenerator", inputs: { pipeline: ["213", 2], image_cond: ["213", 0], seed: 12345, sparse_structure_steps: 12, sparse_structure_guidance_strength: 7.5, sparse_structure_guidance_rescale: 0.01, sparse_structure_rescale_t: 5, sparse_structure_sampler: "heun", sparse_structure_resolution: 32, sparse_structure_guidance_interval_start: 0.1, sparse_structure_guidance_interval_end: 1, fill_holes: FILL_MODE === "0", hole_iterations: 1, verbose: false, dino_lock: 1, dino_substeps: 8, hole_fill_algorithm: "flood_fill", dino_foundation_cap: 1, keep_only_shell: false } },
    "215": { class_type: "Trellis2ShapeGenerator", inputs: { pipeline: ["214", 2], image_cond: ["213", 0], coords: ["214", 0], resolution: 1024, shape_steps: 12, shape_guidance_strength: 7.5, shape_guidance_rescale: 0.01, shape_rescale_t: 3, shape_sampler: "heun", shape_guidance_interval_start: 0.1, shape_guidance_interval_end: 1, verbose: false, dino_lock: 0, dino_substeps: 9, dino_foundation_cap: 1 } },
    "241": { class_type: "Trellis2TexSlatGenerator", inputs: { pipeline: ["215", 2], image_cond: ["213", 0], shape_slat: ["215", 0], resolution: 1024, texture_steps: 12, texture_guidance_strength: 5, texture_guidance_rescale: 0.05, texture_rescale_t: 3, texture_sampler: "heun", texture_guidance_interval_start: 0, texture_guidance_interval_end: 0.9, verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1 } },
    "217": { class_type: "Trellis2DecodeLatents", inputs: { pipeline: ["241", 1], shape_slat: ["215", 0], texture_slat: ["241", 0], resolution: ["215", 1], use_tiled_decoder: true } },
    "193": { class_type: "Trellis2FillHolesWithCuMesh", inputs: { mesh: ["217", 0], max_permieters: FILL_MODE === "2" ? 0.01 : 0.03 } },
    "161": { class_type: "Trellis2ReconstructMeshWithQuad", inputs: { mesh: (FILL_MODE === "1" || FILL_MODE === "3") ? ["217", 0] : ["193", 0], remesh_band: 1, resolution: 1024, remove_floaters: false, remove_inner_faces: false } },
    "218": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: ["161", 0], target_face_num: 500000, method: "Cumesh" } },
    "250": { class_type: "Trellis2FillHolesNicelyWithMeshlib", inputs: { mesh: ["218", 0] } },
    "260": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: NO_FILL || HYBRID ? ["218", 0] : ["250", 0], target_face_num: targetFaces, method: "Meshlib" } },
    "202": { class_type: "Trellis2MeshWithVoxelToTrimesh", inputs: { mesh: ["260", 0], reorient_vertices: "90 degrees" } },
    "203": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["202", 0], filename_prefix: `${runId}/mesh/obj`, file_format: "obj" } },
    "245": { class_type: "Trellis2UnWrapAndRasterizer", inputs: { mesh: ["260", 0], bvh: ["217", 1], mesh_cluster_threshold_cone_half_angle_rad: 60, mesh_cluster_refine_iterations: 0, mesh_cluster_global_iterations: 1, mesh_cluster_smooth_strength: 1, texture_size: 2048, texture_alpha_mode: "OPAQUE", double_side_material: true, bake_on_vertices: false, use_custom_normals: false, inpainting: "telea", reorient_vertices: "90 degrees" } },
    "246": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["245", 0], filename_prefix: `${runId}/tex/glb`, file_format: "glb" } },
  };
  return wf;
}

async function runPrompt(prompt) {
  const r = await fetch(`${COMFY}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, client_id: "workbench-white-membrane" }),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`提交失败: ${JSON.stringify(j.error || j)}`);
  return j.prompt_id;
}

async function waitHistory(promptId, timeoutMs = 900000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${COMFY}/history/${promptId}`);
    const hist = await r.json();
    const entry = hist[promptId];
    if (entry) {
      if (entry.status?.status_str === "error") {
        const msgs = (entry.status.messages || []).map((m) => JSON.stringify(m)).join("; ");
        throw new Error(`执行出错: ${msgs}`);
      }
      return entry;
    }
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw new Error("执行超时");
}

// 产物经 ComfyUI /view API 下载（机器无关：脚本可跑在任一台能访问 ComfyUI 的机器上，
// 不需要扫 TRELLIS 机的本地输出目录）。文件名可预测：ExportMesh 用唯一子目录 runId/mesh|tex，
// get_save_image_path 对新目录 counter 恒为 1 → obj_00001_.obj / glb_00001_.glb。
async function downloadFromComfy(subfolder, filename, dst) {
  const url = `${COMFY}/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=output`;
  const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`下载失败 HTTP ${r.status}: ${filename} (subfolder=${subfolder})`);
  const buf = Buffer.from(await r.arrayBuffer());
  await fs.mkdir(path.dirname(dst), { recursive: true });
  await fs.writeFile(dst, buf);
  return dst;
}

// 地板归一化：TRELLIS 网格在自己的坐标系（尺度≈单位立方、原点任意）。
// 1) 地板＝y 最低 8% 顶点的中位高度；2) x/z 中心＝地板顶点质心；
// 3) scale＝地板 xz 范围最长边 → 10m（PROJ_GROUND，与工作台地板系一致）；
// 4) y：地板贴 0，墙高按同尺度缩放。直接烘进顶点写 OBJ（前端 objPlacement＝恒等）。
async function normalizeObj(srcPath, dstPath, groundSpan = 10) {
  const text = await fs.readFile(srcPath, "utf8");
  const verts = [];
  const lines = text.split("\n");
  const otherLines = [];
  for (const line of lines) {
    if (line.startsWith("v ")) {
      const p = line.trim().split(/\s+/);
      verts.push([Number(p[1]), Number(p[2]), Number(p[3])]);
    } else if (line.startsWith("vt ") || line.startsWith("vn ") || line.startsWith("f ") || line.startsWith("o ") || line.startsWith("g ")) {
      otherLines.push(line);
    }
  }
  if (!verts.length) throw new Error("OBJ 无顶点");
  const t = analyzeSceneTransform(verts, groundSpan);
  const out = [];
  const r3 = (n) => Math.round(n * 1000) / 1000;
  for (const v of verts) {
    out.push(`v ${r3((v[0] - t.center[0]) * t.scale)} ${r3((v[1] - t.center[1]) * t.scale)} ${r3((v[2] - t.center[2]) * t.scale)}`);
  }
  const total = [...out, ...otherLines].join("\n") + "\n";
  await fs.mkdir(path.dirname(dstPath), { recursive: true });
  await fs.writeFile(dstPath, total, "utf8");
  return {
    vertices: verts.length,
    faces: otherLines.filter((l) => l.startsWith("f ")).length,
    floorY: Math.round(t.center[1] * 1000) / 1000,
    scale: Math.round(t.scale * 1000) / 1000,
    spanMeters: t.spanMeters,
    heightMeters: t.heightMeters,
  };
}

console.log("[trellis] 等待 ComfyUI…");
await waitComfy();
console.log("[trellis] 上传场景图…");
const rgbaPath = await ensureRgba(imagePath);
const imageName = await uploadImage(rgbaPath);
console.log(`[trellis] 已上传: ${imageName}`);
const runId = `wm_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const prompt = buildPrompt(imageName, targetFaces, runId);
console.log(`[trellis] 提交工作流（目标 ${targetFaces} 面 + 2048 贴图）…`);
const promptId = await runPrompt(prompt);
console.log(`[trellis] prompt_id=${promptId}，生成中…`);
await waitHistory(promptId);
const objPath = outBase.endsWith(".obj") ? outBase : outBase + ".obj";
const glbPath = outBase.endsWith(".glb") ? outBase : outBase + "_tex.glb";
console.log("[trellis] 经 ComfyUI /view API 下载导出产物…");
await downloadFromComfy(`${runId}/mesh`, "obj_00001_.obj", objPath);
await downloadFromComfy(`${runId}/tex`, "glb_00001_.glb", glbPath);
const stats = await normalizeObj(objPath, objPath);
// GLB 同一变换烘焙：TRELLIS 导出是原生坐标（≈单位立方），前端按恒等加载，
// 不归一就是"1 米小盒子泡在人偶脚边"。变换与 OBJ 完全一致（同 floorY/scale/质心）。
{
  const t = analyzeSceneTransform(glbVertices(await fs.readFile(glbPath)), 10);
  await transformGlbFile(glbPath, t.center, t.scale);
  // 就地补写平滑法线（面板/桌面等平坦表面不再呈破碎颗粒），产线直接产出"整平"GLB
  await smoothNormalsGlbFile(glbPath);
  console.log(`[trellis] GLB 已烘焙归一化＋平滑法线：span=${t.spanMeters}m height=${t.heightMeters}m`);
}
await fs.writeFile(outBase + "_tex.json", JSON.stringify({ objUrl: path.basename(objPath), glbUrl: path.basename(glbPath), ...stats }, null, 2), "utf8");
console.log(`[trellis] 归一化完成 → ${objPath} / ${glbPath}`);
console.log(JSON.stringify(stats, null, 2));
