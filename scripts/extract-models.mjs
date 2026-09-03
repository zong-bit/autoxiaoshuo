import fs from "node:fs";
import path from "node:path";

const dir = "W:/server/templates";
const found = new Set();
for (const file of fs.readdirSync(dir)) {
  if (!file.endsWith(".json")) continue;
  const text = fs.readFileSync(path.join(dir, file), "utf8");
  for (const match of text.matchAll(/"(unet_name|lora_name|ckpt_name|vae_name|model_name|clip_name|model_path)":\s*"([^"]+)"/g)) {
    found.add(`${file} | ${match[1]}: ${match[2]}`);
  }
}
console.log([...found].sort().join("\n"));
