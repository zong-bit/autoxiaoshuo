// TRELLIS.2 带贴图场景扫描：场景底图 → 低多边形白膜 OBJ + 源图上色 GLB。
// MeshTexturing 节点把源图颜色直接烘焙到网格（顶点 UV + 纹理），"简单上个色"。
// 用法: node scripts/run-trellis-textured.mjs <输入图> <输出前缀> [目标面数] [纹理尺寸]
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);
const COMFY = process.env.TRELLIS_COMFY_URL || "http://127.0.0.1:8288";
const VENV_PY = "E:\\ComfyUI_TRELLIS\\.venv\\Scripts\\python.exe";
const OUT_DIR = "E:/ComfyUI_TRELLIS/ComfyUI/output";
const [imagePath, outBase, targetFacesArg, texSizeArg] = process.argv.slice(2);
if (!imagePath || !outBase) {
  console.error("用法: node run-trellis-textured.mjs <输入图> <输出前缀> [目标面数] [纹理尺寸]");
  process.exit(1);
}
const targetFaces = Number(targetFacesArg) || 15000;
const texSize = Number(texSizeArg) || 2048;

// Trellis2PreProcessImage 对 RGB 图索引 alpha 崩溃——上传前统一转不透明 RGBA。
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

async function uploadImage(file) {
  const data = new FormData();
  const buf = await fs.readFile(file);
  data.append("image", new Blob([buf]), path.basename(file));
  data.append("overwrite", "true");
  const r = await fetch(`${COMFY}/upload/image`, { method: "POST", body: data });
  if (!r.ok) throw new Error(`上传失败: ${r.status}`);
  return (await r.json()).name;
}

function buildPrompt(imageName) {
  return {
    "6": { class_type: "Trellis2LoadImageWithTransparency", inputs: { image: imageName } },
    "194": { class_type: "Trellis2PreProcessImage", inputs: { image: ["6", 2], padding: 10, remove_background: false, max_size: 1024 } },
    "39": { class_type: "Trellis2LoadModel", inputs: { modelname: "visualbruno/TRELLIS.2-4B-FP8", backend: "xformers", device: "cuda", low_vram: true, keep_models_loaded: false, conv_backend: "flex_gemm", sparse_backend: "xformers", use_reconviagen: false } },
    "213": { class_type: "Trellis2ImageCondGenerator", inputs: { pipeline: ["39", 0], image: ["194", 0], max_views: 1 } },
    "214": { class_type: "Trellis2SparseGenerator", inputs: { pipeline: ["213", 2], image_cond: ["213", 0], seed: 12345, sparse_structure_steps: 12, sparse_structure_guidance_strength: 7.5, sparse_structure_guidance_rescale: 0.01, sparse_structure_rescale_t: 5, sparse_structure_sampler: "heun", sparse_structure_resolution: 32, sparse_structure_guidance_interval_start: 0.1, sparse_structure_guidance_interval_end: 1, fill_holes: true, hole_iterations: 1, verbose: false, dino_lock: 1, dino_substeps: 8, hole_fill_algorithm: "flood_fill", dino_foundation_cap: 1, keep_only_shell: true } },
    "215": { class_type: "Trellis2ShapeGenerator", inputs: { pipeline: ["214", 2], image_cond: ["213", 0], coords: ["214", 0], resolution: 512, shape_steps: 12, shape_guidance_strength: 7.5, shape_guidance_rescale: 0.01, shape_rescale_t: 3, shape_sampler: "heun", shape_guidance_interval_start: 0.1, shape_guidance_interval_end: 1, verbose: false, dino_lock: 0, dino_substeps: 9, dino_foundation_cap: 1 } },
    "217": { class_type: "Trellis2DecodeLatents", inputs: { pipeline: ["215", 2], shape_slat: ["215", 0], resolution: ["215", 1], use_tiled_decoder: true } },
    "193": { class_type: "Trellis2FillHolesWithCuMesh", inputs: { mesh: ["217", 0], max_permieters: 0.03 } },
    "161": { class_type: "Trellis2ReconstructMeshWithQuad", inputs: { mesh: ["193", 0], remesh_band: 1, resolution: 1024, remove_floaters: true, remove_inner_faces: true } },
    "218": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: ["161", 0], target_face_num: 500000, method: "Cumesh" } },
    "250": { class_type: "Trellis2FillHolesNicelyWithMeshlib", inputs: { mesh: ["218", 0] } },
    "257": { class_type: "Trellis2SimplifyMesh", inputs: { mesh: ["250", 0], target_face_num: targetFaces, method: "Meshlib" } },
    "264": { class_type: "Trellis2MeshWithVoxelToTrimesh", inputs: { mesh: ["257", 0], reorient_vertices: "90 degrees" } },
    "203": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["264", 0], filename_prefix: "wm_scene", file_format: "obj" } },
    "267": { class_type: "Trellis2Continue", inputs: { input_1: ["264", 0], input_2: ["203", 0] } },
    "261": { class_type: "Trellis2MeshTexturing", inputs: { pipeline: ["217", 2], image: ["194", 0], trimesh: ["267", 0], seed: 12345, texture_steps: 12, texture_guidance_strength: 5, texture_guidance_rescale: 0.05, texture_rescale_t: 3, resolution: 1024, texture_size: texSize, texture_alpha_mode: "OPAQUE", double_side_material: true, texture_guidance_interval_start: 0, texture_guidance_interval_end: 0.99, max_views: 4, bake_on_vertices: false, use_custom_normals: false, mesh_cluster_threshold_cone_half_angle_rad: 60, sampler: "heun", inpainting: "telea", verbose: false, dino_lock: 0, dino_substeps: 4, dino_foundation_cap: 1 } },
    "262": { class_type: "Trellis2ExportMesh", inputs: { trimesh: ["261", 0], filename_prefix: "wm_scene_tex", file_format: "glb" } },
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
    body: JSON.stringify({ prompt, client_id: "workbench-white-membrane" }),
  });
  const j = await r.json();
  if (!r.ok || j.error) throw new Error(`提交失败: ${JSON.stringify(j.error || j)}`);
  return j.prompt_id;
}

async function waitHistory(promptId, timeoutMs = 1200000) {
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
    await new Promise((res) => setTimeout(res, 3000));
  }
  throw new Error("执行超时");
}

// ExportMesh 不回写 history——扫输出目录里提交后新生成的文件
async function findExportsOnDisk(submittedAt, outDir = OUT_DIR) {
  const found = { obj: [], glb: [] };
  const walk = async (dir) => {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    for (const d of entries) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) { await walk(full); continue; }
      if (!/^wm_scene/.test(d.name)) continue;
      const st = await fs.stat(full);
      if (st.mtimeMs < submittedAt - 2000) continue;
      if (/\.obj$/i.test(d.name)) found.obj.push({ fullpath: full, mtime: st.mtimeMs });
      if (/\.glb$/i.test(d.name)) found.glb.push({ fullpath: full, mtime: st.mtimeMs });
    }
  };
  await walk(outDir);
  found.obj.sort((a, b) => b.mtime - a.mtime);
  found.glb.sort((a, b) => b.mtime - a.mtime);
  return found;
}

// 地板归一化：地板＝y 最低 8% 顶点中位高度；x/z 中心＝地板顶点质心；
// scale＝地板 xz 最长边 → 10m。OBJ 直接烘焙重写；GLB 存变换侧车（查看端应用）。
async function computeFloorStats(objPath, groundSpan = 10) {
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
  const scale = groundSpan / span;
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

console.log("[trellis-tex] 等待 ComfyUI…");
await waitComfy();
console.log("[trellis-tex] 上传场景图…");
const rgbaPath = await ensureRgba(imagePath);
const imageName = await uploadImage(rgbaPath);
console.log(`[trellis-tex] 已上传: ${imageName}`);
const prompt = buildPrompt(imageName);
console.log(`[trellis-tex] 提交工作流（${targetFaces} 面 + ${texSize} 贴图）…`);
const promptId = await runPrompt(prompt);
const submittedAt = Date.now();
console.log(`[trellis-tex] prompt_id=${promptId}，生成中…`);
await waitHistory(promptId);
const found = await findExportsOnDisk(submittedAt);
if (!found.obj.length || !found.glb.length) {
  throw new Error(`导出不完整: obj=${found.obj.length} glb=${found.glb.length}`);
}
console.log(`[trellis-tex] 白膜: ${found.obj[0].fullpath}`);
console.log(`[trellis-tex] 贴图: ${found.glb[0].fullpath}`);

const { scale, center, stats } = await computeFloorStats(found.obj[0].fullpath);
const objOut = (outBase.endsWith(".obj") ? outBase : outBase + ".obj");
await bakeObj(found.obj[0].fullpath, objOut, scale, center);
const glbOut = (outBase.endsWith(".glb") ? outBase : outBase + "_tex.glb");
await fs.copyFile(found.glb[0].fullpath, glbOut);
// GLB 变换侧车：world = scale×(P − center)
const sidecar = {
  objUrl: path.basename(objOut),
  glbUrl: path.basename(glbOut),
  transform: { scale, center },
  ...stats,
};
await fs.writeFile(outBase + "_tex.json", JSON.stringify(sidecar, null, 2), "utf8");
console.log(`[trellis-tex] 完成 → ${objOut} / ${glbOut}`);
console.log(JSON.stringify(stats, null, 2));
