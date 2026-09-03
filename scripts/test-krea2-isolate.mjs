import fs from "node:fs/promises";

const BASE = "http://127.0.0.1:8188";
const TEMPLATE = "W:/server/templates/image_role_sheet.json";
const variant = process.argv[2] || "nolora"; // nolora | withlora | bf16 | fp8e4m3 | plain | eulernoshift

const workflow = JSON.parse(await fs.readFile(TEMPLATE, "utf8"));

// 权重精度变体：bf16 显式上抛 / fp8_e4m3fn 显式声明
if (variant === "bf16") workflow["317"].inputs.weight_dtype = "bf16";
if (variant === "fp8e4m3") workflow["317"].inputs.weight_dtype = "fp8_e4m3fn";
// 换用全精度 bf16 权重文件（Ampere 无原生 fp8，模拟路径数值错误出噪声）
if (variant === "bf16model") {
  workflow["317"].inputs.unet_name = "krea2_turbo_bf16.safetensors";
  workflow["317"].inputs.weight_dtype = "default";
}

// plain：去掉 ModelSamplingAuraFlow + euler/normal，检验 sigma 调度
if (variant === "plain") {
  workflow["307"].inputs.model = ["317", 0];
  workflow["307"].inputs.sampler_name = "euler";
  workflow["307"].inputs.scheduler = "normal";
  workflow["307"].inputs.steps = 20;
  workflow["307"].inputs.cfg = 1;
  delete workflow["302"];
  delete workflow["412"];
}
// eulernoshift：保留 AuraFlow shift，仅换采样器
if (variant === "eulernoshift") {
  workflow["307"].inputs.sampler_name = "euler";
  workflow["307"].inputs.scheduler = "simple";
}

// 绕过 PromptExpand：直接注入提示词文本
workflow["311"].inputs.text =
  "一个穿白色T恤的短发年轻东亚男子，站姿全身像，纯灰色摄影棚背景，柔和均匀打光，写实人像，面部清晰，自然神态。";

// 小尺寸加速 + 固定种子便于对比
workflow["297"].inputs.value = 1024;
workflow["310"].inputs.value = 1024;
workflow["307"].inputs.seed = 42;

if (variant === "nolora") {
  // 绕过 LoRA：ModelSamplingAuraFlow 直接接 UNETLoader
  workflow["302"].inputs.model = ["317", 0];
  delete workflow["412"];
}

// 删除 PromptExpand / PreviewAny / SeedVR2 超分链
for (const id of ["410", "312", "401", "402", "403", "404", "405", "406", "407"]) delete workflow[id];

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
console.log(`[${variant}] 已提交 prompt_id: ${promptId}`);

const started = Date.now();
const TIMEOUT = 15 * 60 * 1000;
while (Date.now() - started < TIMEOUT) {
  await new Promise((r) => setTimeout(r, 5000));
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
    console.log(`[${variant}] 完成，耗时 ${elapsed}s，输出图片: ${images.join(", ")}`);
    process.exit(0);
  }
  console.log(`[${elapsed}s] 运行中…`);
}
console.error("超时未完成");
process.exit(1);
