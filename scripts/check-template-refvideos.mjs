import fs from "node:fs/promises";
const wf = JSON.parse(await fs.readFile("W:/server/templates/minimax_h3_dual.json", "utf8"));
const hybrid = wf["960"];
console.log("hybrid class:", hybrid.class_type);
console.log("ref_videos keys:", Object.keys(hybrid.inputs).filter((k) => k.startsWith("ref_videos")));
console.log("ref_images keys:", Object.keys(hybrid.inputs).filter((k) => k.startsWith("ref_images")));
console.log("first_frame:", hybrid.inputs.first_frame);
console.log("duration node 143:", wf["143"].inputs.value, "| prompt node 151 len:", String(wf["151"].inputs.value).length);

// 检查本机 ComfyUI 是否有 VHS_LoadVideo
try {
  const res = await fetch("http://127.0.0.1:8188/object_info/VHS_LoadVideo", { signal: AbortSignal.timeout(8000) });
  const info = await res.json();
  const node = info.VHS_LoadVideo;
  console.log("VHS_LoadVideo available ✓, inputs:", Object.keys(node.input.required).join(","));
} catch (e) {
  console.log("VHS_LoadVideo NOT available:", e.message);
}
