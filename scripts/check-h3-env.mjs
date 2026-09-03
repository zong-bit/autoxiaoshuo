import fs from "node:fs/promises";
const s = JSON.parse(await fs.readFile("W:/data/settings.json", "utf8"));
console.log("comfyui:", JSON.stringify(s.comfyui, null, 1));
const gen = s.generation || {};
console.log("quality:", gen.quality, "| speedLora:", gen.speedLora, "| speedSteps:", gen.speedSteps, "| aspect:", gen.aspectRatio);

async function probe(url) {
  try {
    const res = await fetch(`${url}/system_stats`, { signal: AbortSignal.timeout(5000) });
    const text = (await res.text()).slice(0, 260);
    console.log(`OK ${url} → ${text}`);
  } catch (error) {
    console.log(`ERR ${url} → ${error.message}`);
  }
}
await probe("http://127.0.0.1:8188");
await probe("http://100.122.43.2:8188");
await probe("http://127.0.0.1:9999");
