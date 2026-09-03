// 多视角还原·v3：用 krea2（本机 8188，krea2_turbo T2I）生成"内间反向视角"。
// qwen 编辑实测只会复制/翻转照片参考 → 换 krea2 纯文生图，无照片可抄，
// 提示词按结构渲染的构图语义写死（内间暗、门洞中央、透出亮前厅）。
// 用法: node scripts/gen-back-view-krea2.mjs <输出图> [宽] [高]
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient } from "../server/lib/comfy.js";
import { DATA_DIR } from "../server/lib/settings.js";

const [outputPath, wArg, hArg] = process.argv.slice(2);
if (!outputPath) {
  console.error("用法: node gen-back-view-krea2.mjs <输出图> [宽] [高]");
  process.exit(1);
}
const W = Number(wArg) || 1344;
const H = Number(hArg) || 768;

const PROMPT = `黑市义体改造铺内间的写实电影剧照：观者站在内间中央，视线正对前厅门洞。
画面中央是一个宽大的长方形门洞（深色锈蚀金属门框），透过门洞能看到明亮的前厅——中央一台不锈钢义体拆解台泛着冷光，右侧墙上挂着价目牌，前厅透出冷白色灯光。
门框四周与前景是昏暗的内间本体：贴墙一张磨刀工作台、横梁上悬挂的义体手臂与机械部件、一盏昏黄工业吊灯。
铁皮墙面锈迹斑驳、油污陈旧，破旧工业风；门洞外的亮与内间的暗形成强烈明暗纵深对比。
写实电影质感，固定视角构图，画面中无人物、无任何拍摄设备。`;

const workflow = JSON.parse(await fs.readFile("W:/server/templates/image_role_sheet.json", "utf8"));
// Ampere(3080Ti) 无原生 fp8：fp8_scaled 权重数值模拟出错出纯噪声（旧调试已确认），
// 必须 bf16 权重文件
workflow["317"].inputs.unet_name = "krea2_turbo_bf16.safetensors";
// T2I 直通：PromptExpand(410)/LoRA(411-413)/预览(312)/超分链(401-407) 全部绕开
workflow["311"].inputs.text = PROMPT;
for (const id of ["410", "411", "412", "413", "312", "401", "402", "403", "404", "405", "406", "407"]) delete workflow[id];
workflow["302"].inputs.model = ["317", 0];
workflow["297"].inputs.value = W;
workflow["310"].inputs.value = H;
workflow["307"].inputs.seed = Math.floor(Math.random() * 2 ** 31);

const client = new ComfyClient("http://127.0.0.1:8188");
console.log(`[krea2] 提交 T2I（${W}x${H}，turbo 8 步）…`);
const t0 = Date.now();
const promptId = await client.submit(workflow);
const history = await client.waitForHistory(promptId, { timeoutMs: 12 * 60 * 1000 });
const images = client.findImages(history.outputs);
const file = images.find((i) => i.nodeId === "308") || images[0];
if (!file) throw new Error("krea2 没有返回图片");
const destination = path.join(DATA_DIR, "generated", "krea2", `${Date.now()}_${file.filename}`);
await client.downloadFile(file, destination);
console.log(`[krea2] 完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s`);
await fs.copyFile(destination, outputPath);
console.log(`[krea2] 已保存: ${outputPath}`);
