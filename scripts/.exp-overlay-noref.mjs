// 对照实验：白膜输入 + 零人物参考图（身份靠文字）——隔离"人物四视图参考图把输出带偏"假设。
// 成功基线（今日下午12次生产/测试运行）：2D标注底图 + 零参考图 → 场景合成图。
// 失败配置（本会话3次）：白膜底图 + 3张人物四视图 → 输出变成人物参考页。
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeBlockingLayout, constrainDoorLayout } from "../server/lib/blocking.js";
import { renderBlockOverlayFile } from "../server/lib/blockingRender.js";
import { buildPositionPrompt } from "../server/lib/positionImage.js";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { verifyPositionImage } from "../server/lib/positionImage.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";

const settings = await loadSettings();
settings.imageComfyui = {
  baseUrl: "http://127.0.0.1:9999",
  nodes: [
    {
      id: "node-local-image",
      name: "本机3080生图",
      baseUrl: "http://100.122.43.2:8188",
      enabled: true,
      kinds: ["openingFrame", "character", "scene", "tailFix"],
      modelReplacements: { "krea2_turbo_fp8_scaled.safetensors": "krea2_turbo_bf16.safetensors" },
    },
  ],
};

const layout = constrainDoorLayout(
  normalizeBlockingLayout({
    characters: [
      { name: "磨刀人", floorX: 50, floorY: 74, floorRotation: 0, pose: "standing", insideDoor: true },
      { name: "左学徒", floorX: 18, floorY: 40, floorRotation: 90, pose: "standing" },
      { name: "右顾客", floorX: 80, floorY: 35, floorRotation: 270, pose: "standing" },
    ],
    anchors: [
      { name: "内门", floorX: 50, floorY: 62, type: "door", size: [1.2, 0.2, 2.05], rotation: 0 },
      { name: "拆解台", floorX: 45, floorY: 45, type: "table", size: [1.8, 1.0, 0.85], rotation: 0 },
    ],
  }),
);

const overlayPath = path.join(OUT_DIR, "block_overlay_edit.png");
await renderBlockOverlayFile({ layout, sceneImagePath: path.join(OUT_DIR, "scene.png"), outputPath: overlayPath });
console.log(`白膜底图: ${overlayPath}`);

// 人物身份走文字（成功链路同款），placedRefs 只给名字不给图（数量约束+颜色绑定保留）
const placedRefs = [
  { name: "磨刀人", image: null },
  { name: "左学徒", image: null },
  { name: "右顾客", image: null },
];
const layoutBrief =
  "黑市义体铺：画面深处中央一扇敞开的内门（洞口约在画面 44%-56% 宽、18%-38% 高），门内是红色灯光的内间；拆解台在画面中央。磨刀人在内间最深处的后墙前、他的磨刀工作台旁（画面约50% 30%处）——背朝镜头、面朝后墙低头磨刀，透过门洞看到他深处的身影（人物较小、红色逆光轮廓，与门口的观众有明显远近差）；他不在门口、不站在门洞里、不挡门洞。左学徒站在画面左侧（约30% 52%处），面朝画面右侧的拆解台；右顾客站在画面右侧（约69% 55%处），面朝画面左侧。三个人都完整在画面内。";
const charDescriptions =
  "人物设定：磨刀人是穿深灰色工装围裙与深棕色旧布衫、戴老式圆形老花镜、花白短发的60岁亚裔老年男性；左学徒是穿灰色短袖工作服与深色长裤、黑色短发的20岁亚裔年轻男性；右顾客是穿深棕色皮夹克与深色休闲裤、短黑发微鬓角的45岁亚裔中年男性。";
const basePrompt = buildPositionPrompt({
  annotated: false,
  overlay: true,
  overlayLegend: "红色人偶＝磨刀人，蓝色人偶＝左学徒，绿色人偶＝右顾客",
  sceneImage: { label: "黑市义体铺", filename: "scene.png" },
  placedRefs,
  layoutBrief,
  layout,
});

const instruction =
  "第1张参考图是3D白膜站位示意图：场景上叠加的彩色立体人偶＝各人物的站位指示（人偶位置即人物站位，面部橙色标记指向即面朝方向，人偶姿态即姿势），半透明几何体是门框/家具等空间参照。把每个彩色人偶替换成真实人物：双脚落在人偶脚下位置，身体朝向和姿势与人偶一致；人偶在门洞里＝人物在内间深处（较小身影）。场景环境、家具、门窗、光线与第1张图其余部分保持一致。成品图必须彻底清除所有人偶、几何体与绘制标记，输出干净的写实画面。";

const result = await runImageWorkflow({
  type: "openingFrame",
  prompt: [basePrompt, charDescriptions].join(""),
  instruction,
  inputPath: overlayPath,
  refPaths: [],
  settings,
  label: "白膜零参考对照",
});
console.log(`输出: ${result.path}`);

const verify = await verifyPositionImage({
  settings,
  imagePath: result.path,
  layoutBrief,
  layoutChecks: [
    "画面中活的出场人物有且只有3人：磨刀人、左学徒、右顾客（场景固有的义体/人体模型/假人不计数）",
    "磨刀人必须在内间深处靠后墙的位置（透过门洞看到的深处较小身影），不得站在门口或门洞中央挡住通行",
    "磨刀人背朝镜头（只见背影），面朝内间后墙低头磨刀",
    "左学徒在画面左半边、右顾客在画面右半边，不能左右颠倒",
    "左学徒面朝画面右侧，右顾客面朝画面左侧",
    "画面干净：无字幕、无水印、无任何人偶、几何体、彩色标记或绘制残留",
  ],
  layout,
  sceneImage: null,
  placedRefs: [],
  characters: layout.characters.map((item) => item.name),
});
console.log(`视觉校验: ${verify.ok ? "通过" : `未通过——${String(verify.issues || "").slice(0, 400)}`}`);
