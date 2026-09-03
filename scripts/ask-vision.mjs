import fs from "node:fs";
import sharp from "sharp";

const settings = JSON.parse(fs.readFileSync("W:/data/settings.json", "utf8"));
const imgPath = process.argv[2];
const prompt = process.argv[3];
if (!imgPath || !prompt) {
  console.error("用法: node ask-vision.mjs <图片路径> <提问>");
  process.exit(1);
}

const buffer = await sharp(imgPath)
  .rotate()
  .resize({ width: 1400, height: 1400, fit: "inside", withoutEnlargement: true })
  .jpeg({ quality: 85 })
  .toBuffer();

const body = {
  model: settings.llm.model,
  temperature: 0.2,
  max_tokens: 900,
  stream: false,
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: prompt },
        { type: "image_url", image_url: { url: `data:image/jpeg;base64,${buffer.toString("base64")}` } },
      ],
    },
  ],
};

const res = await fetch(`${settings.llm.baseUrl.replace(/\/+$/, "")}/chat/completions`, {
  method: "POST",
  headers: { "Content-Type": "application/json", Authorization: `Bearer ${settings.llm.apiKey}` },
  body: JSON.stringify(body),
});
if (!res.ok) {
  console.error("HTTP", res.status, (await res.text()).slice(0, 300));
  process.exit(1);
}
const json = await res.json();
const content = json?.choices?.[0]?.message?.content;
console.log(typeof content === "string" ? content : JSON.stringify(content));
