// 外间扩图：拿门洞右缘硬裁剪图做种子，让 Qwen-Edit 向外扩图补全完整前厅。
// 与内间流程对称：裁剪 → 扩图 → TRELLIS。种子左缘=门框右缘，向左扩出的自然是门洞+左侧墙。
// 用法: node scripts/gen-outer-outpaint.mjs <前厅硬裁剪图> <输出图>
import path from "node:path";
import fs from "node:fs/promises";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error("用法: node gen-outer-outpaint.mjs <前厅硬裁剪图> <输出图>");
  process.exit(1);
}

const INSTRUCTION = `扩展这幅画面。当前是透过门洞右侧看到的前厅一角，请把视野扩大：仿佛换上广角镜头，画面向四周延展出完整的前厅空间——画面左侧出现通往内间的门洞（保持昏暗的开口、门框上方有半卷起的卷帘门）、左右两侧的墙面、上方天花板、脚下地面、以及前厅里的陈设（拆解台等），全部自然延续，风格、光照与氛围和现有画面保持一致。现有画面中的物件位置保持不动，只向外扩展。`;

const settings = await loadSettings();
console.log("[outpaint] 调 Qwen 扩图生成前厅完整视角…");
const result = await runImageWorkflow({
  type: "openingFrame",
  inputPath,
  prompt: INSTRUCTION,
  instruction: INSTRUCTION,
  settings,
  label: "外间扩图",
});
console.log(`[outpaint] 生成完成: ${result.path}`);
await fs.mkdir(path.dirname(outputPath), { recursive: true });
await fs.copyFile(result.path, outputPath);
console.log(`[outpaint] 已保存: ${outputPath}`);
