// 生成炼丹房的【真实输入原图】：用工作流真实渲染一张普通室内炼丹场景图，
// 作为 derive-layout 算法的输入（而非程序手画的 2D 平面俯视图）。
// 关键约束：普通室内、无人物、透视/等距感、有墙有丹炉有家具、光线正常。
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { loadSettings } from "../server/lib/settings.js";
import fs from "node:fs/promises";

const OUT = "W:/data/generated/previz-fitted/alchemy_real_ref.png";

// 普通室内炼丹房：符合"原图应该是实际渲染的画面，有透视感、有墙有家具"，
// 且明确无人物（普通室内，避免古装/成人内容与 H3 人物合成需求）。
const prompt = [
  "16:9 电影感写实室内场景图，斜视角定场镜头：相机从房间斜对角拍摄，同时可见正墙与侧墙，侧墙透视收缩，强烈的两点透视；地板可见面积大。",
  "场景内容：一间静谧的古风炼丹房内景，暖黄烛光与冷青月光交织。房间中央一座青铜炼丹炉，炉身有炉火与淡淡青烟；两侧各有一方研钵台上摆着药臼、铜秤、瓷碗；靠墙摆着木质药柜与多层草药架，架上一层层的瓷瓶、晒干的草药；地上一方蒲团。",
  "空间结构完整：四面有墙，一角有门洞（无门扇），门框因斜视视角近大远小、透视变形明显，门洞外是幽暗的走廊。",
  "写实电影质感，光源与氛围明确，材质细节清晰，墙、地板、家具透视关系严格一致，16:9。",
  "纯环境场景硬约束：画面中不得出现任何人物、人形、人影、古装角色、躺卧轮廓、假人——只画房间、家具、丹炉、道具与光线。",
].join("");

const settings = await loadSettings();
console.log("提交炼丹房真实场景图生成任务...");
const result = await runImageWorkflow({ type: "scene", prompt, settings, label: "炼丹房真实原图" });
await fs.mkdir("W:/data/generated/previz-fitted", { recursive: true });
await fs.copyFile(result.path, OUT);
console.log(`炼丹房真实原图 → ${OUT}`);