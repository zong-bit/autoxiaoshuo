import fs from "node:fs";
import path from "node:path";

const dir = "W:/server/templates";
const LOADER_KINDS = {
  UNETLoader: ["unet_name", "diffusion_models"],
  VAELoader: ["vae_name", "vae"],
  CLIPLoader: ["clip_name", "text_encoders"],
  CheckpointLoaderSimple: ["ckpt_name", "checkpoints"],
  LoraLoaderModelOnly: ["lora_name", "loras"],
  LoraLoader: ["lora_name", "loras"],
  unCLIPCheckpointLoader: ["ckpt_name", "checkpoints"],
};

for (const file of fs.readdirSync(dir).sort()) {
  if (!file.endsWith(".json")) continue;
  const text = fs.readFileSync(path.join(dir, file), "utf8");
  let workflow = null;
  try {
    workflow = JSON.parse(text);
  } catch {
    console.log(`=== ${file} (非JSON或API格式) ===`);
    continue;
  }
  const rows = [];
  const walk = (nodes) => {
    for (const node of Object.values(nodes || {})) {
      if (!node || typeof node !== "object" || !node.class_type) continue;
      const kind = LOADER_KINDS[node.class_type];
      if (!kind) continue;
      const value = node.inputs?.[kind[0]];
      if (value) rows.push(`${node.class_type} → ${kind[1]}/${value}`);
    }
  };
  walk(workflow);
  console.log(`=== ${file} ===`);
  console.log(rows.length ? rows.sort().map((r) => `  ${r}`).join("\n") : "  （无模型加载节点）");
}
