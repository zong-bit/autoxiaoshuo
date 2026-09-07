// 多视角还原·第二步：front(原场景图) + back(qwen生成的内间反向视角) 双图联合重建，
// 输出含内间的白膜 OBJ + 源图烘焙贴图 GLB。
// 用法: node scripts/run-trellis-multiview.mjs <前视角图> <后视角图> <输出前缀> [目标面数] [纹理尺寸]
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const COMFY = process.env.TRELLIS_COMFY_URL || "http://127.0.0.1:8288";
const VENV_PY = "E:\\ComfyUI_TRELLIS\\.venv\\Scripts\\python.exe";
const OUT_DIR = "E:/ComfyUI_TRELLIS/ComfyUI/output";
const [frontPath, backPath, outBase, targetFacesArg, texSizeArg, fillHolesArg, keepShellArg, blendTempArg] = process.argv.slice(2);
if (!frontPath || !backPath || !outBase) {
  console.error("用法: node run-trellis-multiview.mjs <前视角图> <后视角图> <输出前缀> [目标面数] [纹理尺寸] [fill_holes] [keep_only_shell] [blend_temperature]");
  process.exit(1);
}
const targetFaces = Number(targetFacesArg) || 15000;
const texSize = Number(texSizeArg) || 2048;
// 室内双房间场景必须 fill_holes=false: binary_fill_holes 会把内间空腔填实(内间变浮雕的根因)
const fillHoles = fillHolesArg !== undefined ? fillHolesArg === "true" : false;
const keepShell = keepShellArg !== undefined ? keepShellArg === "true" : false;
const blendTemp = blendTempArg !== undefined ? Number(blendTempArg) : 1;

// PreProcessImage 对纯 RGB 崩（索引 alpha）——统一转 RGBA
async function ensureRgba(file) {
  const buf = await fs.readFile(file);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (pngSig.equals(buf.subarray(0, 8)) && (buf[25] & 0x04) === 0x04) return file;
  const tmp = path.join(os.tmpdir(), `trellis_mv_rgba_${Date.now()}.png`);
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

function buildPrompt(frontName, backName) {
  return {
    "1": { class_type: "Trellis2LoadModel", inputs: { modelname: "visualbruno/TRELLIS.2-4B-FP8", backend: "xformers", device: "cuda", low_vram: true, keep_models_loaded: false, conv_backend: "flex_gemm", sparse_backend: "xformers", use_reconviagen: false } },
    "2": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: frontName } },
    "3": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: backName } },
    "4": { class_type: "Trellis2PreProcessImage", inputs: { image: ["2", 2], padding: 10, remove_background: false, max_size: 1024 } },
    "5": { class_type: "Trellis2PreProcessImage", inputs: { image: ["3", 2], padding: 10, remove_background: false, max_size: 1024 } },
    "6": { class_type: "Trellis2ImageCondMultiViewGenerator", inputs: { pipeline: ["1", 0], front_image: ["4", 0], back_image: ["5", 0] } },
    "21": { class_type: "Trellis2SparseMultiViewGenerator", inputs: { pipeline: ["6", 3], image_conds: ["6", 0], views_list: ["6", 2], seed: 12345, sparse_structure_steps: 12, sparse_structure_guidance_strength: 7.5, sparse_structure_guidance_rescale: 0.01, sparse_structure_rescale_t: 5, sparse_structure_sampler: "heun", sparse_structure_resolution: 32, sparse_structure_guidance_interval_start: 0.1, sparse_structure_guidance_interval_end: 1, fill_holes: fillHoles, hole_iterations: 1, verbose: false, dino_lock: 0, dino_substeps: 8, hole_fill_algorithm: "flood_fill", dino_foundation_cap: 1, keep_only_shell: keepShell, front_axis: "z", blend_temperature: blendTemp } },
    "19": { class_type: "Trellis2ShapeMultiViewGenerator", inputs: { pipeline: ["21", 3], image_conds: ["6", 0], views_list: ["21", 2], coords: ["21", 0], resolution: 1024, shape_steps: 12, shape_guidance_strength: 7.5, shape_guidance_rescale: 0.01, shape_rescale_t: 3, shape_sampler: "heun", shape_guidance_interval_start: 0.1, shape_guidance_interval_end: 1, verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1, front_axis: "z", blend_temperature: blendTemp } },
    "20": { class_type: "Trellis2ShapeCascadeMultiViewGenerator", inputs: { pipeline: ["19", 3], image_conds: ["6", 1], views_list: ["19", 2], shape_slat: ["19", 0], from_resolution: ["19", 1], to_resolution: 1024, sparse_structure_resolution: ["21", 1], max_num_tokens: 999999, shape_steps: 12, shape_guidance_strength: 7.5, shape_guidance_rescale: 0.01, shape_rescale_t: 3, shape_sampler: "heun", shape_guidance_interval_start: 0.1, shape_guidance_interval_end: 1, verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1, front_axis: "z", blend_temperature: blendTemp } },
    "24": { class_type: "Trellis2TexSlatMultiViewGenerator", inputs: { pipeline: ["20", 3], image_conds: ["6", 1], views_list: ["20", 2], shape_slat: ["20", 0], resolution: 1024, texture_steps: 12, texture_guidance_strength: 5, texture_guidance_rescale: 0.05, texture_rescale_t: 3, texture_sampler: "heun", texture_guidance_interval_start: 0, texture_guidance_interval_end: 0.9, verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1, front_axis: "z", blend_temperature: blendTemp } },
    "10": { class_type: "Trellis2DecodeLatents", inputs: { pipeline: ["24", 2], shape_slat: ["20", 0], texture_slat: ["24", 0], resolution: ["20", 1], use_tiled_decoder: true } },
    "11": { class_type: "Trellis2FillHolesWithCuMesh", inputs: { mesh: ["10", 0], max_permieters: 0.03 } },
    "12": { class_type: "Trellis2ReconstructMeshWithQuad", inputs: { mesh: ["11", 0], remesh_band: 1, resolution: 1024, remove_floaters: true, remove_inner_faces: true } },
    "13": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: ["12", 0], target_face_num: 500000, method: "Cumesh" } },
    "14": { class_type: "Trellis2FillHolesNicelyWithMeshlib", inputs: { mesh: ["13", 0] } },
    "15": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: ["14", 0], target_face_num: targetFaces, method: "Meshlib" } },
    "25": { class_type: "Trellis2UnWrapAndRasterizer", inputs: { mesh: ["15", 0], bvh: ["10", 1], mesh_cluster_threshold_cone_half_angle_rad: 60, mesh_cluster_refine_iterations: 0, mesh_cluster_global_iterations: 1, mesh_cluster_smooth_strength: 1, texture_size: texSize, texture_alpha_mode: "OPAQUE", double_side_material: true, bake_on_vertices: false, use_custom_normals: false, inpainting: "telea", reorient_vertices: "90 degrees" } },
    "17": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["25", 0], filename_prefix: "wmmv_scene", file_format: "glb" } },
    "16": { class_type: "Trellis2MeshWithVoxelToTrimesh", inputs: { mesh: ["15", 0], reorient_vertices: "90 degrees" } },
    "27": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["16", 0], filename_prefix: "wmmv_scene", file_format: "obj" } },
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
    body: JSON.stringify({ prompt, client_id: "workbench-white-membrane-mv" }),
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

async function findExportsOnDisk(submittedAt) {
  const found = { obj: [], glb: [] };
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const d of entries) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) { await walk(full); continue; }
      if (!/^wmmv_scene/.test(d.name)) continue;
      const st = await fs.stat(full);
      if (st.mtimeMs < submittedAt - 2000) continue;
      if (/\.obj$/i.test(d.name)) found.obj.push({ fullpath: full, mtime: st.mtimeMs });
      if (/\.glb$/i.test(d.name)) found.glb.push({ fullpath: full, mtime: st.mtimeMs });
    }
  };
  await walk(OUT_DIR);
  found.obj.sort((a, b) => b.mtime - a.mtime);
  found.glb.sort((a, b) => b.mtime - a.mtime);
  return found;
}

async function computeFloorStats(objPath, heightAnchor = 3.4) {
  const text = await fs.readFile(objPath, "utf8");
  const verts = [];
  for (const line of text.split("\n")) {
    if (!line.startsWith("v ")) continue;
    const p = line.trim().split(/\s+/);
    verts.push([Number(p[1]), Number(p[2]), Number(p[3])]);
  }
  if (!verts.length) throw new Error("OBJ 无顶点");
  const ys = verts.map((v) => v[1]).sort((a, b) => a - b);
  const floorY = ys[Math.floor(ys.length * 0.08)];
  const floorPts = verts.filter((v) => Math.abs(v[1] - floorY) < 0.05);
  const cx = floorPts.reduce((s, v) => s + v[0], 0) / (floorPts.length || 1);
  const cz = floorPts.reduce((s, v) => s + v[2], 0) / (floorPts.length || 1);
  const spanX = Math.max(...floorPts.map((v) => v[0])) - Math.min(...floorPts.map((v) => v[0]));
  const spanZ = Math.max(...floorPts.map((v) => v[2])) - Math.min(...floorPts.map((v) => v[2]));
  const span = Math.max(spanX, spanZ, 0.001);
  // 以真实层高为锚点缩放（默认 3.4m），而非假设地面跨度
  const scale = heightAnchor / Math.max(ys[ys.length - 1] - floorY, 0.001);
  return {
    scale,
    center: [cx, floorY, cz],
    stats: {
      vertices: verts.length,
      faces: text.split("\n").filter((l) => l.startsWith("f ")).length,
      floorY: Math.round(floorY * 1000) / 1000,
      scale: Math.round(scale * 1000) / 1000,
      spanMeters: Math.round(span * scale * 100) / 100,
      heightMeters: Math.round((ys[ys.length - 1] - floorY) * scale * 100) / 100,
    },
  };
}

async function bakeObj(srcPath, dstPath, scale, center) {
  const text = await fs.readFile(srcPath, "utf8");
  const out = [];
  const r3 = (n) => Math.round(n * 1000) / 1000;
  for (const line of text.split("\n")) {
    if (line.startsWith("v ")) {
      const p = line.trim().split(/\s+/);
      out.push(`v ${r3((Number(p[1]) - center[0]) * scale)} ${r3((Number(p[2]) - center[1]) * scale)} ${r3((Number(p[3]) - center[2]) * scale)}`);
    } else {
      out.push(line);
    }
  }
  await fs.mkdir(path.dirname(dstPath), { recursive: true });
  await fs.writeFile(dstPath, out.join("\n") + "\n", "utf8");
}

console.log("[trellis-mv] 等待 ComfyUI…");
await waitComfy();
console.log("[trellis-mv] 上传双视角图…");
const front = await uploadImage(await ensureRgba(frontPath));
const back = await uploadImage(await ensureRgba(backPath));
console.log(`[trellis-mv] front: ${front} / back: ${back}`);
const prompt = buildPrompt(front, back);
console.log(`[trellis-mv] 提交多视角工作流（${targetFaces} 面 + ${texSize} 贴图）…`);
const promptId = await runPrompt(prompt);
const submittedAt = Date.now();
console.log(`[trellis-mv] prompt_id=${promptId}，生成中…`);
await waitHistory(promptId);
const found = await findExportsOnDisk(submittedAt);
if (!found.obj.length || !found.glb.length) {
  throw new Error(`导出不完整: obj=${found.obj.length} glb=${found.glb.length}`);
}
console.log(`[trellis-mv] 白膜: ${found.obj[0].fullpath}`);
console.log(`[trellis-mv] 贴图: ${found.glb[0].fullpath}`);

const { scale, center, stats } = await computeFloorStats(found.obj[0].fullpath);
const objOut = outBase.endsWith(".obj") ? outBase : outBase + ".obj";
await bakeObj(found.obj[0].fullpath, objOut, scale, center);
const glbOut = (outBase.endsWith(".glb") ? outBase : outBase + "_tex.glb");
// GLB 是归一化模型，必须与 OBJ 同用 scale/center 缩放到实际尺寸
await execFileP(VENV_PY, ["W:/scripts/scale-glb.py", found.glb[0].fullpath, glbOut, ...center, String(scale)]);
await fs.writeFile(outBase + "_tex.json", JSON.stringify({ objUrl: path.basename(objOut), glbUrl: path.basename(glbOut), transform: { scale, center }, multiView: true, ...stats }, null, 2), "utf8");
console.log(`[trellis-mv] 完成 → ${objOut} / ${glbOut}`);
console.log(JSON.stringify(stats, null, 2));
