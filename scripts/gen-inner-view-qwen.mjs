// 多房间方案·内间视图：用 Qwen 图片编辑把原图改成"门洞透明、只保留内间"的图。
// 与之前"换机位"失败不同：这次机位不动，只是移除前厅、内间为主体（重绘任务，编辑模型擅长）。
// 用法: node scripts/gen-inner-view-qwen.mjs <场景底图> <输出图>
import path from "node:path";
import fs from "node:fs/promises";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error("用法: node gen-inner-view-qwen.mjs <场景底图> <输出图>");
  process.exit(1);
}

const INSTRUCTION = `把这张图编辑成"透过门洞看到完整内间"的视角：画面中前景的前厅墙面、门框、不锈钢拆解台全部移除，仿佛门洞扩大成整面开口。
画面主体变为门后的内间场景：以原图门洞里可见的内间陈设为基础（昏暗的工业内间、工作台、悬挂的义体部件、工业吊灯），内间内容向四周自然延续扩展，填满整个画面。
内间风格：铁皮墙面、锈迹、油污、昏暗工业光，写实电影感，画面中无人物。保持与原图一致的透视方向和光照氛围。`;

const settings = await loadSettings();
console.log("[inner-view] 调 Qwen 图片编辑生成内间主视角图…");
const result = await runImageWorkflow({
  type: "openingFrame",
  inputPath,
  prompt: INSTRUCTION,
  instruction: INSTRUCTION,
  settings,
  label: "内间主视角",
});
console.log(`[inner-view] 生成完成: ${result.path}`);
await fs.mkdir(path.dirname(outputPath), { recursive: true });
await fs.copyFile(result.path, outputPath);
console.log(`[inner-view] 已保存: ${outputPath}`);
