// 人物四视图 → TRELLIS 官方多视图管线 → 低面数白膜 OBJ + 烘焙贴图 GLB。
// 工作流参数照抄官方 example_workflows/MeshWithTexturing_MultiView.json。
// 机器无关：产物经远程 ComfyUI /view API 下载（同 run-trellis-scene.mjs），4080/3080Ti 都能跑。
// 用法: node scripts/run-trellis-character.mjs <front> <left> <back> <right> <输出前缀> [目标面数=8000] [贴图=2048] [身高m=1.75]
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { transformGlbFile, analyzeCharacterTransform, glbVertices } from "./glb-transform.mjs";

const execFileP = promisify(execFile);
const COMFY = process.env.TRELLIS_COMFY_URL || "http://127.0.0.1:8288";
const VENV_PY = "E:\\ComfyUI_TRELLIS\\.venv\\Scripts\\python.exe";
const [frontPath, leftPath, backPath, rightPath, outBase, facesArg, texArg, heightArg] = process.argv.slice(2);
if (!frontPath || !leftPath || !backPath || !rightPath || !outBase) {
  console.error("用法: node run-trellis-character.mjs <front> <left> <back> <right> <输出前缀> [面数=8000] [贴图=2048] [身高m=1.75]");
  process.exit(1);
}
const targetFaces = Number(facesArg) || 8000;
const texSize = Number(texArg) || 2048;
const bodyHeight = Number(heightArg) || 1.75;

async function ensureRgba(file) {
  const buf = await fs.readFile(file);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (pngSig.equals(buf.subarray(0, 8)) && (buf[25] & 0x04) === 0x04) return file;
  const tmp = path.join(os.tmpdir(), `trellis_char_rgba_${Date.now()}.png`);
  await execFileP(VENV_PY, ["-c", "from PIL import Image; import sys; Image.open(sys.argv[1]).convert('RGBA').save(sys.argv[2])", file, tmp]);
  return tmp;
}

async function uploadImage(file) {
  const data = new FormData();
  const buf = await fs.readFile(file);
  data.append("image", new Blob([buf]), path.basename(file));
  data.append("overwrite", "true");
  const r = await fetch(`${COMFY}/upload/image`, { method: "POST", body: data });
  if (!r.ok) throw new Error(`上传失败: ${r.status}`);
  return (await r.json()).name;
}

function buildPrompt(frontName, leftName, backName, rightName, runId) {
  return {
    "1": { class_type: "Trellis2LoadModel", inputs: { modelname: "visualbruno/TRELLIS.2-4B-FP8", backend: "xformers", device: "cuda", low_vram: true, keep_models_loaded: false, conv_backend: "flex_gemm", sparse_backend: "xformers", use_reconviagen: false } },
    "2": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: frontName } },
    "3": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: leftName } },
    "30": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: backName } },
    "31": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: rightName } },
    // 人物是 RGB 不透明图 → remove_background: true 用 rembg 抠人物（PreProcessImage 会按 alpha bbox 居中方形裁剪）
    "4": { class_type: "Trellis2PreProcessImage", inputs: { image: ["2", 2], padding: 10, remove_background: true, max_size: 1024 } },
    "5": { class_type: "Trellis2PreProcessImage", inputs: { image: ["3", 2], padding: 10, remove_background: true, max_size: 1024 } },
    "32": { class_type: "Trellis2PreProcessImage", inputs: { image: ["30", 2], padding: 10, remove_background: true, max_size: 1024 } },
    "33": { class_type: "Trellis2PreProcessImage", inputs: { image: ["31", 2], padding: 10, remove_background: true, max_size: 1024 } },
    "6": { class_type: "Trellis2ImageCondMultiViewGenerator", inputs: { pipeline: ["1", 0], front_image: ["4", 0], left_image: ["5", 0], back_image: ["32", 0], right_image: ["33", 0] } },
    // 以下参数 = 官方 MeshWithTexturing_MultiView.json 原值
    "21": { class_type: "Trellis2SparseMultiViewGenerator", inputs: { pipeline: ["6", 3], image_conds: ["6", 0], views_list: ["6", 2], seed: 12345, sparse_structure_steps: 12, sparse_structure_guidance_strength: 7.5, sparse_structure_guidance_rescale: 0.01, sparse_structure_rescale_t: 5, sparse_structure_sampler: "heun", sparse_structure_resolution: 32, sparse_structure_guidance_interval_start: 0.1, sparse_structure_guidance_interval_end: 1, fill_holes: true, hole_iterations: 1, verbose: false, dino_lock: 1, dino_substeps: 8, hole_fill_algorithm: "flood_fill", dino_foundation_cap: 1, keep_only_shell: true, front_axis: "z", blend_temperature: 1 } },
    "19": { class_type: "Trellis2ShapeMultiViewGenerator", inputs: { pipeline: ["21", 3], image_conds: ["6", 0], views_list: ["21", 2], coords: ["21", 0], resolution: 1024, shape_steps: 12, shape_guidance_strength: 7.5, shape_guidance_rescale: 0.01, shape_rescale_t: 3, shape_sampler: "heun", shape_guidance_interval_start: 0.1, shape_guidance_interval_end: 1, verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1, front_axis: "z", blend_temperature: 1 } },
    "20": { class_type: "Trellis2ShapeCascadeMultiViewGenerator", inputs: { pipeline: ["19", 3], image_conds: ["6", 1], views_list: ["19", 2], shape_slat: ["19", 0], from_resolution: ["19", 1], to_resolution: 1024, sparse_structure_resolution: ["21", 1], max_num_tokens: 999999, shape_steps: 12, shape_guidance_strength: 7.5, shape_guidance_rescale: 0.01, shape_rescale_t: 3, shape_sampler: "heun", shape_guidance_interval_start: 0.1, shape_guidance_interval_end: 1, verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1, front_axis: "z", blend_temperature: 1 } },
    "24": { class_type: "Trellis2TexSlatMultiViewGenerator", inputs: { pipeline: ["20", 3], image_conds: ["6", 1], views_list: ["20", 2], shape_slat: ["20", 0], resolution: 1024, texture_steps: 12, texture_guidance_strength: 5, texture_guidance_rescale: 0.05, texture_rescale_t: 3, texture_sampler: "heun", texture_guidance_interval_start: 0, texture_guidance_interval_end: 0.9, verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1, front_axis: "z", blend_temperature: 1 } },
    "10": { class_type: "Trellis2DecodeLatents", inputs: { pipeline: ["24", 2], shape_slat: ["20", 0], texture_slat: ["24", 0], resolution: ["20", 1], use_tiled_decoder: true } },
    "11": { class_type: "Trellis2FillHolesWithCuMesh", inputs: { mesh: ["10", 0], max_permieters: 0.03 } },
    "12": { class_type: "Trellis2ReconstructMeshWithQuad", inputs: { mesh: ["11", 0], remesh_band: 1, resolution: 1024, remove_floaters: true, remove_inner_faces: true } },
    "13": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: ["12", 0], target_face_num: 500000, method: "Cumesh" } },
    "14": { class_type: "Trellis2FillHolesNicelyWithMeshlib", inputs: { mesh: ["13", 0] } },
    "15": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: ["14", 0], target_face_num: targetFaces, method: "Meshlib" } },
    "16": { class_type: "Trellis2MeshWithVoxelToTrimesh", inputs: { mesh: ["15", 0], reorient_vertices: "90 degrees" } },
    "27": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["16", 0], filename_prefix: `${runId}/mesh/obj`, file_format: "obj" } },
    "25": { class_type: "Trellis2UnWrapAndRasterizer", inputs: { mesh: ["15", 0], bvh: ["10", 1], mesh_cluster_threshold_cone_half_angle_rad: 60, mesh_cluster_refine_iterations: 0, mesh_cluster_global_iterations: 1, mesh_cluster_smooth_strength: 1, texture_size: texSize, texture_alpha_mode: "OPAQUE", double_side_material: true, bake_on_vertices: false, use_custom_normals: false, inpainting: "telea", reorient_vertices: "90 degrees" } },
    "17": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["25", 0], filename_prefix: `${runId}/tex/glb`, file_format: "glb" } },
  };
}

async function waitComfy(timeoutMs = 180000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const r = await fetch(`${COMFY}/system_stats`, { signal: AbortSignal.timeout(4000) });
      if (r.ok) return;
    } catch {}
    await new Promise((r) => setTimeout(r, 3000));
  }
  throw new Error("TRELLIS ComfyUI 不可达");
}

async function runPrompt(prompt) {
  const r = await fetch(`${COMFY}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt, client_id: "workbench-character-mv" }),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`提交失败: ${JSON.stringify(j.error || j)}`);
  return j.prompt_id;
}

async function waitHistory(promptId, timeoutMs = 1800000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const r = await fetch(`${COMFY}/history/${promptId}`);
    const hist = await r.json();
    const entry = hist[promptId];
    if (entry) {
      if (entry.status?.status_str === "error") {
        const msgs = (entry.status.messages || []).map((m) => JSON.stringify(m)).join("; ");
        throw new Error(`执行出错: ${msgs.slice(0, 2000)}`);
      }
      return entry;
    }
    await new Promise((res) => setTimeout(res, 4000));
  }
  throw new Error("执行超时");
}

// 产物经 ComfyUI /view API 下载（机器无关，见 run-trellis-scene.mjs 同名函数说明）。
async function downloadFromComfy(subfolder, filename, dst) {
  const url = `${COMFY}/view?filename=${encodeURIComponent(filename)}&subfolder=${encodeURIComponent(subfolder)}&type=output`;
  const r = await fetch(url, { signal: AbortSignal.timeout(120000) });
  if (!r.ok) throw new Error(`下载失败 HTTP ${r.status}: ${filename} (subfolder=${subfolder})`);
  const buf = Buffer.from(await r.arrayBuffer());
  await fs.mkdir(path.dirname(dst), { recursive: true });
  await fs.writeFile(dst, buf);
  return dst;
}

// 人物归一化: 总高 → bodyHeight 米, 脚底 y=0, xz 用全身 bbox 中心
async function normalizeObj(srcPath, dstPath) {
  const text = await fs.readFile(srcPath, "utf8");
  const verts = [];
  const otherLines = [];
  for (const line of text.split("\n")) {
    if (line.startsWith("v ")) {
      const p = line.trim().split(/\s+/);
      verts.push([Number(p[1]), Number(p[2]), Number(p[3])]);
    } else if (/^(vt|vn|f|o|g|s) /.test(line) || line === "") {
      otherLines.push(line);
    }
  }
  if (!verts.length) throw new Error("OBJ 无顶点");
  const xs = verts.map((v) => v[0]), ys = verts.map((v) => v[1]), zs = verts.map((v) => v[2]);
  const yMin = Math.min(...ys), yMax = Math.max(...ys);
  const scale = bodyHeight / (yMax - yMin);
  const cx = (Math.min(...xs) + Math.max(...xs)) / 2;
  const cz = (Math.min(...zs) + Math.max(...zs)) / 2;
  const r3 = (n) => Math.round(n * 1000) / 1000;
  const out = [];
  for (const v of verts) out.push(`v ${r3((v[0] - cx) * scale)} ${r3((v[1] - yMin) * scale)} ${r3((v[2] - cz) * scale)}`);
  await fs.mkdir(path.dirname(dstPath), { recursive: true });
  await fs.writeFile(dstPath, [...out, ...otherLines].join("\n") + "\n", "utf8");
  return {
    heightMeters: bodyHeight,
    shoulderWidth: r3((Math.max(...xs) - Math.min(...xs)) * scale),
    depth: r3((Math.max(...zs) - Math.min(...zs)) * scale),
    vertices: verts.length,
    faces: otherLines.filter((l) => l.startsWith("f ")).length,
  };
}

console.log("[trellis-char] 等待 ComfyUI…");
await waitComfy();
console.log("[trellis-char] 上传四视图…");
const front = await uploadImage(await ensureRgba(frontPath));
const left = await uploadImage(await ensureRgba(leftPath));
const back = await uploadImage(await ensureRgba(backPath));
const right = await uploadImage(await ensureRgba(rightPath));
console.log(`[trellis-char] front=${front} left=${left} back=${back} right=${right}`);
const runId = `wm_char_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
const prompt = buildPrompt(front, left, back, right, runId);
console.log(`[trellis-char] 提交官方多视图工作流（${targetFaces} 面 + ${texSize} 贴图, 身高 ${bodyHeight}m）…`);
const promptId = await runPrompt(prompt);
console.log(`[trellis-char] prompt_id=${promptId}，生成中…`);
await waitHistory(promptId);
const objOut = outBase.endsWith(".obj") ? outBase : outBase + ".obj";
const glbOut = outBase.endsWith(".glb") ? outBase : outBase + "_tex.glb";
console.log("[trellis-char] 经 ComfyUI /view API 下载导出产物…");
await downloadFromComfy(`${runId}/mesh`, "obj_00001_.obj", objOut);
await downloadFromComfy(`${runId}/tex`, "glb_00001_.glb", glbOut);
const stats = await normalizeObj(objOut, objOut);
// GLB 同一变换烘焙（与 OBJ 同 bbox 居中+身高归一），前端恒等加载即 1.75m 立于地板。
{
  const t = analyzeCharacterTransform(glbVertices(await fs.readFile(glbOut)), bodyHeight);
  await transformGlbFile(glbOut, t.center, t.scale);
  console.log(`[trellis-char] GLB 已烘焙身高归一化：${bodyHeight}m`);
}
await fs.writeFile(outBase + "_tex.json", JSON.stringify({ objUrl: path.basename(objOut), glbUrl: path.basename(glbOut), ...stats }, null, 2), "utf8");
console.log(`[trellis-char] 完成 → ${objOut} / ${glbOut}`);
console.log(JSON.stringify(stats, null, 2));
