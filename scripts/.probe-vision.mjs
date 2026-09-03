import fs from "node:fs";
import sharp from "sharp";

const settings = JSON.parse(fs.readFileSync("W:/data/settings.json", "utf8"));
const imgPath = process.argv[2] || "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";

const buffer = await sharp(imgPath)
  .rotate()
  .resize({ width: 1280, height: 1280, fit: "inside", withoutEnlargement: true })
  .jpeg({ quality: 85 })
  .toBuffer();

const body = {
  model: settings.llm.model,
  temperature: 0.2,
  max_tokens: 600,
  stream: false,
  messages: [
    {
      role: "user",
      content: [
        { type: "text", text: "请仔细看这张图片并回答：1）图里有没有门或门洞？在画面的什么位置（用百分比坐标，x从左到右0-100，y从上到下0-100）？2）画面左下角和右下角各有什么东西？3）图里有没有悬挂的牌子？在哪个位置？只根据图片本身回答，不要猜测。" },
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
console.log("HTTP", res.status);
const json = await res.json();
const content = json?.choices?.[0]?.message?.content;
console.log(typeof content === "string" ? content.slice(0, 1200) : JSON.stringify(content)?.slice(0, 1200));
