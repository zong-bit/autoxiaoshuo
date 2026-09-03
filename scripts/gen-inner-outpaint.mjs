// 内间扩图 v2：拿门洞裁剪图做种子，让 Qwen-Edit 向外扩图补全完整内间。
// v1 教训：提示词里写"透过门洞看到的一角"导致 Qwen 在画面正中画出门框+混入前厅道具。
// v2 策略：把种子描述为"已经站在房间内部的视角"，黑色裁剪边明确说明为非实体，
//         并显式禁止一切门/门框/卷帘门结构与前厅道具。
// 用法: node scripts/gen-inner-outpaint.mjs <门洞裁剪图> <输出图>
import path from "node:path";
import fs from "node:fs/promises";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error("用法: node gen-inner-outpaint.mjs <门洞裁剪图> <输出图>");
  process.exit(1);
}

const INSTRUCTION = `扩展这幅画面。当前画面是站在金属房间内部拍摄的一角：画面里有铁架床、桌子和竖条纹金属墙面。画面四周的不规则黑色边缘只是裁剪痕迹，不是任何实体，也不是门或门框。请把视野扩大：想象相机后退到房间中央、换上广角镜头拍摄，画面向四周自然延展出完整的房间内部——左右两侧的金属波纹墙面、上方天花板、脚下地面，以及房间更深处的内容全部自然延续。画面中绝对不能出现门、门框、门洞、卷帘门或任何深色框状结构，也不能出现房间以外的其他空间。不要出现拆解台、价格牌、锅具、手铐等不属于这个房间的杂物。现有画面中的物件位置保持不动，风格、光照与现有画面保持一致。`;

const settings = await loadSettings();
console.log("[outpaint] 调 Qwen 扩图生成内间完整视角（v2提示词）…");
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
