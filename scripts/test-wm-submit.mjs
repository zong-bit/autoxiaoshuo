// 只测【提交】：POST WM 工作流并计时，不等待执行
const BASE = "http://127.0.0.1:8188";
// 用 1 张图的最小 WM 工作流测验证/导入是否会卡（验证与帧数无关）
const workflow = {
  "1": { class_type: "LoadImage", inputs: { image: "wm_dummy.png" } },
  "2": { class_type: "VNCCS_LoadWorldMirrorV2Model", inputs: { device: "cuda", precision: "float32" } },
  "3": { class_type: "VNCCS_WorldMirrorV2_3D_Advanced", inputs: {
    model: ["2",0], images: ["1",0], use_gsplat:true, target_size:518, low_vram_mode:false
  } },
  "4": { class_type: "VNCCS_SavePLY", inputs: { ply_data: ["3",0], filename: "wm_test" } },
};
const t0 = Date.now();
const ctrl = new AbortController();
const timer = setTimeout(() => ctrl.abort(), 90000);
try {
  const r = await fetch(`${BASE}/prompt`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ prompt: workflow, client_id: "wm-tester" }),
    signal: ctrl.signal,
  });
  const text = await r.text();
  console.log(`SUBMIT returned in ${Date.now() - t0}ms, http=${r.status}`);
  console.log(text.slice(0, 500));
} catch (e) {
  console.log(`SUBMIT ${e.name==='AbortError'?'TIMEOUT':'ERROR'} after ${Date.now() - t0}ms: ${e.message}`);
} finally {
  clearTimeout(timer);
}