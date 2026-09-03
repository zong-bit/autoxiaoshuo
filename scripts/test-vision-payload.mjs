import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const settings = JSON.parse(await fs.readFile("W:/data/settings.json", "utf8"));
const key = settings.llm.vision.apiKey || settings.llm.apiKey;

const VISION_IMAGE_RAW_LIMIT = 1.5 * 1024 * 1024;
const VISION_IMAGE_MAX_EDGE = 1600;

async function readVisionImage(imagePath) {
  const stat = await fs.stat(imagePath);
  if (stat.size <= VISION_IMAGE_RAW_LIMIT) {
    return { buffer: await fs.readFile(imagePath), mime: "image/png" };
  }
  const buffer = await sharp(imagePath)
    .rotate()
    .resize({ width: VISION_IMAGE_MAX_EDGE, height: VISION_IMAGE_MAX_EDGE, fit: "inside", withoutEnlargement: true })
    .flatten({ background: "#ffffff" })
    .jpeg({ quality: 85 })
    .toBuffer();
  return { buffer, mime: "image/jpeg" };
}

const files = (await fs.readdir("W:/data/uploads"))
  .filter((name) => name.endsWith(".png"))
  .map((name) => path.join("W:/data/uploads", name));
const big = [];
for (const file of files) {
  const stat = await fs.stat(file);
  if (stat.size > 10 * 1024 * 1024) big.push({ file, size: stat.size });
  if (big.length >= 4) break;
}
big.sort((a, b) => b.size - a.size);
console.log(`选 ${big.length} 张大图：`);
for (const item of big) console.log(`  ${path.basename(item.file)} ${(item.size / 1048576).toFixed(1)}MB`);

const content = [{ type: "text", text: "第1张图里有几个人？只回答数字。" }];
let totalBase64 = 0;
for (const item of big) {
  const { buffer, mime } = await readVisionImage(item.file);
  const b64 = buffer.toString("base64");
  totalBase64 += b64.length;
  console.log(`  压缩后 ${path.basename(item.file)}: ${(buffer.length / 1024).toFixed(0)}KB ${mime}`);
  content.push({ type: "image_url", image_url: { url: `data:${mime};base64,${b64}` } });
}
console.log(`base64 总负载: ${(totalBase64 / 1048576).toFixed(1)}MB（修复前 86MB+）`);

const body = JSON.stringify({
  model: "deepseek-v4-flash-vision-exp",
  messages: [{ role: "user", content }],
  max_tokens: 200,
  stream: false,
});

const res = await fetch("https://api.deepseek.com/chat/completions", {
  method: "POST",
  headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
  body,
});
console.log(`HTTP ${res.status}`);
const json = await res.json();
if (json.choices?.[0]?.message?.content) {
  console.log(`回复: ${json.choices[0].message.content.slice(0, 100)}`);
} else {
  console.log(`响应: ${JSON.stringify(json).slice(0, 300)}`);
}
