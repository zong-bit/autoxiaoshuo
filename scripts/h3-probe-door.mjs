// H3 定向追问：门洞区域细节（发色/遮挡/落脚点/服装），只发门洞裁剪图
import fs from "node:fs/promises";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings, UPLOADS_DIR } from "../server/lib/settings.js";
import path from "node:path";

const settings = await loadSettings();

const probeFile = "probe_door_v3.png";
await fs.copyFile("W:/data/generated/test-affine/v3_door.png", path.join(UPLOADS_DIR, probeFile));

const system = `你是画面细节检查员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}，每题答案必须从给定选项中选一个并可补充一句观察。`;
const user = `这张图是"黑市义体工坊"定场画面的门洞区域裁剪（八角形金属门框+红色内室）。逐题回答：
1. 门内那个背对镜头的人，头发是什么颜色？选项：A纯黑 B深色但明显带灰白 C花白/灰白为主 D光头或看不清
2. 这个人的右肩右臂有没有被门框右柱遮挡？选项：A完全可见没有遮挡 B右缘贴着门柱、有部分被挡 C大半身体在门柱后面
3. 这个人双脚踩在哪里？选项：A门口的凸起门槛上 B内室的红光地板上 C台阶或平台上 D悬空
4. 这个人穿的围裙/工装主色？选项：A深色（黑/深棕/军绿） B浅色（灰/米白） C红色 D看不清
5. 这张图里有几个活人？选项：数字`;

const parsed = await chatJson({ system, user, settings, images: [path.join(UPLOADS_DIR, probeFile)] });
console.log(JSON.stringify(parsed, null, 2));
