// 内间扩图 v4："裁剪照片修复"框架。
// v1/v2/v3 教训: "扩展画面"指令让 Qwen 构图出"黑暗走廊尽头亮门洞";
// 改用"恢复被裁剪的完整照片"框架——没有门洞构图概念, 且要求画面亮度均匀。
// 用法: node scripts/gen-inner-outpaint-v4.mjs <种子图> <输出图>
import path from "node:path";
import fs from "node:fs/promises";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error("用法: node gen-inner-outpaint-v4.mjs <种子图> <输出图>");
  process.exit(1);
}

const INSTRUCTION = `这张照片的边缘被裁剪掉了，请恢复成完整的原始照片。原始照片是一张在废弃风格金属房间内部拍摄的照片：画面里有铁架床、竖条纹金属墙面、横向木条、水泥地面。恢复时保持相机位置和视角完全不变，只是画幅变大：四周延展出原本就在那里的内容——金属墙面、天花板、地面的自然延续，以及房间里原有的其他陈设（金属桌、铁架床等）。画面整体光照均匀，亮度一致，不要出现门、门框、门洞、卷帘门或任何深色框状结构，不要出现明暗突变。风格、色调与现有画面保持一致。`;

const settings = await loadSettings();
console.log("[outpaint] 调 Qwen 扩图（v4: 裁剪照片修复框架）…");
const result = await runImageWorkflow({
  type: "openingFrame",
  inputPath,
  prompt: INSTRUCTION,
  instruction: INSTRUCTION,
  settings,
  label: "内间扩图",
});
console.log(`[outpaint] 生成完成: ${result.path}`);
await fs.mkdir(path.dirname(outputPath), { recursive: true });
await fs.copyFile(result.path, outputPath);
console.log(`[outpaint] 已保存: ${outputPath}`);
