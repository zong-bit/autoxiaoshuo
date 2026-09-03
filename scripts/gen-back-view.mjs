// 多视角还原·第一步：用 qwen 图片编辑（工作台生图链路）生成"内间反向视角"图。
// 教训：qwen 换不了机位——纯文字指令它只会复制/翻转原图（实测结构相关0.9+）。
// 对策：给它 3D 分块渲染图做"结构重绘"（qwen 擅长把结构图上色成照片）。
//   图1＝场景底图（材质/光照基准） 图2＝门洞裁剪（内间陈设） 图3＝3D clay 渲染（目标构图）
// 用法: node scripts/gen-back-view.mjs <场景底图> <门洞裁剪图> <3D渲染图> <输出图>
import path from "node:path";
import fs from "node:fs/promises";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, cropPath, renderPath, outputPath] = process.argv.slice(2);
if (!inputPath || !cropPath || !renderPath || !outputPath) {
  console.error("用法: node gen-back-view.mjs <场景底图> <门洞裁剪图> <3D渲染图> <输出图>");
  process.exit(1);
}

const INSTRUCTION = `把这张3D分块结构渲染图重绘成照片级真实内景：黑市义体改造铺的内间，相机从内间中央透过门洞朝前厅拍摄。
门洞外的前厅明亮（不锈钢拆解台、价目牌），内间昏暗（磨刀工作台、悬挂的义体部件、工业吊灯），形成强烈纵深对比。铁皮墙面、锈迹、油污、破旧工业风。
构图与透视结构必须与原图完全一致，不得增删房间结构。写实电影感，画面中无人物。`;

const settings = await loadSettings();
console.log("[gen-view] 调 qwen 图片编辑重绘（仅渲染图，无照片参考）…");
const result = await runImageWorkflow({
  type: "openingFrame",
  inputPath: renderPath,
  prompt: INSTRUCTION,
  instruction: INSTRUCTION,
  settings,
  label: "内间反向视角",
});
console.log(`[gen-view] 生成完成: ${result.path}`);
await fs.copyFile(result.path, outputPath);
console.log(`[gen-view] 已保存: ${outputPath}`);
