const BASE = "http://127.0.0.1:8188";

const wf = {
  "1": {
    class_type: "CheckpointLoaderSimple",
    inputs: { ckpt_name: "Qwen-Rapid-AIO-NSFW-v21.safetensors" },
  },
  "2": {
    class_type: "LoraLoaderModelOnly",
    inputs: { lora_name: "Qwen-Image-Edit-F2P.safetensors", strength_model: 0.8, model: ["1", 0] },
  },
  "3": {
    class_type: "QwenImageIntegratedKSampler",
    inputs: {
      model: ["2", 0],
      clip: ["1", 1],
      vae: ["1", 2],
      positive_prompt: "a single red cube on a white background, studio lighting, test image",
      negative_prompt: "",
      generation_mode: "文生图 text-to-image",
      batch_size: 1,
      width: 512,
      height: 512,
      seed: 42,
      steps: 4,
      cfg: 1.0,
      sampler_name: "euler",
      scheduler: "simple",
      denoise: 1.0,
    },
  },
  "4": {
    class_type: "SaveImage",
    inputs: { filename_prefix: "localimg_smoke_test", images: ["3", 0] },
  },
};

const res = await fetch(`${BASE}/prompt`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: wf }),
});
const json = await res.json();
console.log(res.status === 200 ? `已提交 prompt_id: ${json.prompt_id}` : `提交失败: ${JSON.stringify(json).slice(0, 400)}`);
if (json.node_errors) console.log("节点错误:", JSON.stringify(json.node_errors).slice(0, 400));
