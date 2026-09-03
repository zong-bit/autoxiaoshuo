import { requiredVideoModels } from "../server/lib/workflow.js";
import { ComfyClient } from "../server/lib/comfy.js";

const required = await requiredVideoModels({});
console.log("required models:", JSON.stringify(required, null, 2));

const expected = {
  unet: ["minimax_h3_hybrid_fl2va_ref2va_b25-49-int8.safetensors"],
  vae: ["minimax_h3_audio_vae_fp32.safetensors", "minimax_h3_video_vae_fp16.safetensors"],
  clip: ["qwen3vl_32b_minimax_h3_nvfp4_awq.safetensors"],
  lora: [
    "MysticXXX_MMH3-V1.safetensors",
    "minimax_h3_turbo_v4_step600_ema_pruned_comfyui.safetensors",
    "wushu_spatial_physics_v2_1000_pruned.safetensors",
  ],
};
let pass = true;
for (const kind of Object.keys(expected)) {
  const got = [...required[kind]].sort();
  const want = [...expected[kind]].sort();
  if (JSON.stringify(got) !== JSON.stringify(want)) {
    console.error(`FAIL ${kind}: got ${got} want ${want}`);
    pass = false;
  }
}

console.log(pass ? "ALL PASS" : "FAILED");
process.exit(pass ? 0 : 1);
