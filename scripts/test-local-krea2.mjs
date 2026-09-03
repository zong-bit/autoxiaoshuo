import fs from "node:fs/promises";

const BASE = "http://127.0.0.1:8188";
const TEMPLATE = "W:/server/templates/image_role_sheet.json";

const workflow = JSON.parse(await fs.readFile(TEMPLATE, "utf8"));
workflow["309"].inputs.prompt = "一个穿白色T恤的短发年轻东亚男子，站姿全身像，纯灰色摄影棚背景，柔和均匀打光，写实人像，面部清晰，自然神态。";
workflow["307"].inputs.seed = Math.floor(Math.random() * 2 ** 47);

const submit = await fetch(`${BASE}/prompt`, {
  method: "POST",
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ prompt: workflow }),
});
const submitJson = await submit.json();
if (submit.status !== 200) {
  console.error("提交失败:", JSON.stringify(submitJson).slice(0, 2000));
  process.exit(1);
}
const promptId = submitJson.prompt_id;
console.log(`已提交 prompt_id: ${promptId}（krea2 角色表全链路：PromptExpand LLM → KSampler → SeedVR2 超分）`);

const started = Date.now();
const TIMEOUT = 25 * 60 * 1000;
while (Date.now() - started < TIMEOUT) {
  await new Promise((r) => setTimeout(r, 10000));
  const queue = await (await fetch(`${BASE}/queue`)).json();
  const running = queue.queue_running?.length || 0;
  const pending = queue.queue_pending?.length || 0;
  const hist = await (await fetch(`${BASE}/history/${promptId}`)).json();
  const entry = hist[promptId];
  const elapsed = Math.round((Date.now() - started) / 1000);
  if (entry) {
    if (entry.status?.status_str === "error") {
      console.error(`[${elapsed}s] 执行出错:`);
      for (const [nodeId, err] of Object.entries(entry.status.messages || [])) {
        console.error(`  ${nodeId}: ${JSON.stringify(err).slice(0, 600)}`);
      }
      process.exit(1);
    }
    const images = [];
    for (const outputs of Object.values(entry.outputs || {})) {
      for (const img of outputs.images || []) images.push(img.filename);
    }
    console.log(`完成，耗时 ${elapsed}s，输出图片: ${images.join(", ")}`);
    process.exit(0);
  }
  console.log(`[${elapsed}s] 运行中… running=${running} pending=${pending}`);
}
console.error("超时未完成");
process.exit(1);
