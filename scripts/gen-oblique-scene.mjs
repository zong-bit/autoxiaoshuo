// 生成斜构图测试场景图：相机斜对房间，门洞在画面一侧、透视变形明显，地板大面积可见。
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT = "W:/data/generated/test-affine/scene_oblique.png";

// 与既有测试同世界观（义体工坊+内室门洞），但构图明确改为斜视：
// - 相机位于房间斜角而非正面，能同时看到正墙与侧墙（侧墙透视收缩）
// - 门洞开在侧墙或正墙偏侧位置，门框近大远小、透视变形明显（不是正面矩形）
// - 地板可见面积大（人物落位验证需要）
const prompt = [
  "16:9 电影感写实场景图，斜视角定场镜头：相机从房间斜对角拍摄，画面同时可见正墙与侧墙，侧墙向画面深处透视收缩，强烈的两点透视。",
  "场景内容：赛博朋克风格的地下义体改造工坊内景，昏暗暖色灯光。侧墙上开着一扇通往内室的门洞（门高约2米），门洞不在画面正中，位于画面一侧，门框因斜视视角呈现明显的近大远小透视变形（不是正面矩形）。门洞内透出深红色光。",
  "工坊内有金属工作台、挂满工具的洞洞板、玻璃展示柜，沿墙布置，近处的工作台大、远处的压缩变小，透视关系严格一致。",
  "地板为旧混凝土地面，磨损痕迹清晰，画面下三分之一以上都是可见地板。",
  "写实电影质感，空间结构完整，光源与氛围明确，材质细节清晰，16:9。",
  "纯环境场景硬约束：画面中不得出现任何人物、人形躯体、人影、躺卧轮廓、假人模特、义体人形——只画环境、家具、道具与光线；后续人物会单独合成进场景。",
].join("");

const settings = await loadSettings();
console.log("提交场景生成任务（斜构图）...");
const result = await runImageWorkflow({ type: "scene", prompt, settings, label: "斜构图测试场景" });
console.log(`生成完成: ${result.path}`);

import fs from "node:fs/promises";
await fs.mkdir("W:/data/generated/test-affine", { recursive: true });
await fs.copyFile(result.path, OUT);
console.log(`复制到: ${OUT}`);
