// H3 定向追问：v6r2 融合成品三个人物的接地状态 + 磨刀人门框遮挡（用户目检"左侧两个角色半空飘着"+ 磨刀人应被门框挡住）
import fs from "node:fs/promises";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings, UPLOADS_DIR } from "../server/lib/settings.js";
import path from "node:path";

const settings = await loadSettings();

const probeFile = "probe_grounding_v6r2.png";
const doorFile = "probe_grounding_v6r2_door.png";
await fs.copyFile(
  "W:/data/generated/test-affine/final_collage_1787780257670.png",
  path.join(UPLOADS_DIR, probeFile),
);
await fs.copyFile(
  "W:/data/generated/test-affine/v6r2_door.png",
  path.join(UPLOADS_DIR, doorFile),
);

const system = `你是画面细节检查员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}，每题答案必须从给定选项中选一个并可补充一句观察。`;

const user = `第1张图是"黑市义体工坊斜视角"定场画面成品全图，第2张图是同一画面门洞区域的放大裁剪。画面里有三个人物：左侧工作台旁的灰衣年轻男人（左学徒）、门洞红光里的背影人物（磨刀人）、右侧深色皮夹克男人（右顾客）。逐题回答：
1. 左学徒（左侧灰衣年轻男人）的双脚踩在哪里？选项：A踩在工作台前的地板上、落地很实 B脚部离地悬空或漂浮 C踩在工作台/抽屉/家具上 D脚下有台阶或平台 E看不清
2. 左学徒脚下有没有接触阴影（脚底与地面之间的暗色阴影）？选项：A有明显阴影 B完全没有 C模糊难辨
3. 磨刀人（门洞红光里的背影人物）的双脚踩在哪里？选项：A内室的红光地板上 B门口凸起的门槛或台阶上 C某个平台或发光板上 D悬空漂浮 E看不清
4. 磨刀人的身体与门框右柱（门洞右侧的柱子）是什么关系？选项：A身体完整可见、与门柱无重叠 B右缘贴着门柱、部分身体被柱子挡住 C大半个身体在柱子后面 D看不清
5. 右顾客（右侧皮夹克男人）的双脚踩在哪里？选项：A踩在地板上落地很实 B脚部离地悬空 C踩在家具上 D看不清
6. 整体判断：这张图里有没有人物看起来悬空、漂浮或没有踩在地面上？选项：A没有，都踩实了 B有，是左学徒 C有，是磨刀人 D有，是右顾客 E有多个`;

const parsed = await chatJson({ system, user, settings, images: [path.join(UPLOADS_DIR, probeFile)] });
console.log(JSON.stringify(parsed, null, 2));
