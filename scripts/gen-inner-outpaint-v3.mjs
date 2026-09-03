// 内间扩图 v3：矩形种子图（无暗边门框线索）→ Qwen-Edit 扩图。
// v1 教训: 提示词写"透过门洞看到的一角" → Qwen 在正中画门框
// v2 教训: 多边形种子图的暗色不规则边缘仍是门框线索, 提示词救不了
// v3 策略: 矩形种子(正常照片) + "已在房间内、禁止任何门类结构" 提示词
// 用法: node scripts/gen-inner-outpaint-v3.mjs <种子图> <输出图>
import path from "node:path";
import fs from "node:fs/promises";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";

const [inputPath, outputPath] = process.argv.slice(2);
if (!inputPath || !outputPath) {
  console.error("用法: node gen-inner-outpaint-v3.mjs <种子图> <输出图>");
  process.exit(1);
}

const INSTRUCTION = `扩展这幅画面。当前画面是一张在金属房间内部拍摄的照片一角：画面里有铁架床、竖条纹金属墙面和横向木条。请把视野扩大：想象相机后退到房间中央、换上广角镜头拍摄，画面向四周自然延展出完整的房间内部——左右两侧的金属波纹墙面、上方天花板、脚下地面，以及房间更深处的内容全部自然延续。画面中绝对不能出现门、门框、门洞、卷帘门或任何深色框状结构；也不要出现拆解台、价格牌、锅具、手铐等不属于这个房间的杂物。现有画面中的物件位置保持不动，风格、光照与现有画面保持一致。`;

const settings = await loadSettings();
console.log("[outpaint] 调 Qwen 扩图（v3: 矩形种子）…");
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
