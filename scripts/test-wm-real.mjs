// 真实 24 图 WM 工作流独立提交计时（refine=0 等价）
const BASE = "http://127.0.0.1:8188";
const names = [];
for (let i = 1; i <= 24; i++) names.push(`wm_frame_${String(i).padStart(3, "0")}.png`);

const workflow = {};
let n = 1;
const loadIds = [];
for (const nm of names) {
  const id = String(n++);
  workflow[id] = { class_type: "LoadImage", inputs: { image: nm } };
  loadIds.push(id);
}
let imagesInput;
if (loadIds.length === 1) imagesInput = [loadIds[0], 0];
else {
  let batch = loadIds[0];
  for (let i = 1; i < loadIds.length; i++) {
    const nb = String(n++);
    workflow[nb] = { class_type: "ImageBatch", inputs: { image1: [batch,0], image2: [loadIds[i],0] } };
    batch = nb;
  }
  imagesInput = [batch, 0];
}
const modelNode = String(n++);
workflow[modelNode] = { class_type: "VNCCS_LoadWorldMirrorV2Model", inputs: { device:"cuda", precision:"float32" } };
const reconNode = String(n++);
workflow[reconNode] = { class_type: "VNCCS_WorldMirrorV2_3D_Advanced", inputs: {
  model:[modelNode,0], images:imagesInput, use_gsplat:true, target_size:952, low_vram_mode:false,
  head_frame_chunk_size:1, head_compute_mode:"depth+gs", gs_param_chunk_size:1, transformer_mlp_chunk_size:8192,
  splat_upsample_mode:"depth_backproject", splat_upsample_size:1022, splat_upsample_depth_source:"gs_depth",
  splat_upsample_scale:0.003, splat_upsample_scale_mode:"depth_adaptive", splat_upsample_depth_scale_strength:1.0,
  splat_upsample_depth_scale_max:3.0, splat_upsample_opacity:0.9, splat_upsample_voxel_prune:true,
  splat_upsample_voxel_size:0.0015, splat_upsample_max_points:9000000, splat_upsample_cap_far_bias:1.75
} };
const saveNode = String(n++);
workflow[saveNode] = { class_type:"VNCCS_SavePLY", inputs:{ ply_data:[reconNode,0], filename:"wm_directtest" } };

const t0 = Date.now();
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 100000);
try {
  const r = await fetch(`${BASE}/prompt`, { method:"POST", headers:{"Content-Type":"application/json"}, body: JSON.stringify({prompt:workflow, client_id:"wm-tester2"}), signal: ctrl.signal });
  const text = await r.text();
  console.log(`SUBMIT in ${Date.now()-t0}ms, http=${r.status}`);
  console.log(text.slice(0,400));
} catch (e) {
  console.log(`SUBMIT ${e.name==='AbortError'?'TIMEOUT':'ERROR'} after ${Date.now()-t0}ms: ${e.message.slice(0,200)}`);
} finally { clearTimeout(timer); }