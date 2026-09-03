// 对已生成的拼贴融合成品单独跑视觉校验（不重新融合）
import path from "node:path";
import fs from "node:fs/promises";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout, constrainDoorLayout } from "../server/lib/blocking.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";
import { verifyWithRetry } from "../server/lib/positionImage.js";
import { loadSettings, UPLOADS_DIR } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";
const SRC = path.join(OUT_DIR, "scene_oblique.png");
const FINAL = process.argv[2] || path.join(OUT_DIR, "final_collage_1787768539146.png");

const settings = await loadSettings();

const aspect = 1824 / 1024; // scene_oblique 实测宽高比（下面会用 sharp 重读）
const sharp = (await import("sharp")).default;
const meta = await sharp(SRC).metadata();
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect: meta.width / meta.height });
const rawCharacters = [
  { name: "磨刀人", x: 30, y: 54, pose: "standing", rotation: 0, insideDoor: true },
  { name: "左学徒", x: 16, y: 70, pose: "standing", rotation: 90 },
  { name: "右顾客", x: 65, y: 68, pose: "standing", rotation: 270 },
];
const doorAnchor = { type: "door", name: "内室门", x: 29, y: 64, w: 14, hTop: 18 };
const layout = constrainDoorLayout(
  normalizeBlockingLayout({ characters: rawCharacters, anchors: [doorAnchor], cam: fit.cam }, [], { screenFirst: true }),
);
const projector = makeProjector(layoutCamSpec(layout));
console.log(`布局: ${layout.characters.map((c) => `${c.name}(${c.x},${c.y})`).join(" ")}`);

const sceneFilename = "postest4_scene.png";
const charFilenames = { 磨刀人: "postest4_char_1.png", 左学徒: "postest4_char_2.png", 右顾客: "postest4_char_3.png" };
await fs.copyFile(SRC, path.join(UPLOADS_DIR, sceneFilename));
for (const [name, file] of Object.entries(charFilenames)) {
  await fs.copyFile(path.join(OUT_DIR, `char_${name}.png`), path.join(UPLOADS_DIR, file));
}

const layoutBrief =
  "黑市义体工坊斜视角定场：视线从画面左前伸向右后深处，两点透视。画面左侧偏中（约x 22%-36%、y 18%-66%）是八角形金属门框的门洞，门内是红色灯光的内室。磨刀人在门洞内的内室深处，脚部约画面30% 50%处——透过门洞看到的较小身影，红色逆光勾出轮廓，他背朝镜头；他不在门口、不挡门洞。左学徒站在工坊内地板近处左侧工作台前（脚部约画面16% 70%处），面朝画面右侧。右顾客站在画面右侧中部（画面约65% 68%处），面朝画面左侧。三人都完整在画面内。";
const layoutChecks = [
  "活体出场人物为3人（磨刀人、左学徒、右顾客），不多不少；场景固有的义体/假人/机械躯体等静物道具不算人物",
  "三个人的身体都完整入画：从头到脚全身可见，任何人物不得缺失头部或被截断下肢（半身人＝不通过）",
  "磨刀人在内室门洞里的深处（透过门洞看到的较小身影，带红色轮廓光），不在门口、不站门洞里、不挡门洞",
  "左学徒在工坊内地板近处左侧工作台前，面朝画面右侧",
  "右顾客在画面右侧中部，面朝画面左侧",
];

console.log(`校验对象: ${FINAL}`);
const verify = await verifyWithRetry(
  {
    settings,
    imagePath: FINAL,
    layoutBrief,
    layoutChecks,
    layout,
    sceneImage: { label: "黑市义体工坊", filename: sceneFilename },
    placedRefs: Object.entries(charFilenames).map(([name, filename]) => ({ name, image: { label: name, filename } })),
    characters: layout.characters.map((item) => item.name),
  },
  { onEvent: (m) => console.log(`  ${m}`) },
);
console.log(`\n校验结果: ${verify.ok ? "✅ 通过" : "❌ 未通过"}`);
console.log(`issues: ${verify.issues}`);
console.log(`feedback: ${String(verify.feedback).slice(0, 400)}`);
