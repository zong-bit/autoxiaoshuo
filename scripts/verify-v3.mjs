// 对 v3 融合成品（00044）单独跑视觉校验，复现 compose 内嵌校验、拿到结构化结论
import path from "node:path";
import fs from "node:fs/promises";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout } from "../server/lib/blocking.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";
import { verifyWithRetry } from "../server/lib/positionImage.js";
import { loadSettings, UPLOADS_DIR } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";
const SRC = path.join(OUT_DIR, "scene_oblique.png");
const FINAL = process.argv[2] || "W:/data/generated/openingFrame/1787776215413_Work-Fisher_00044_.png";

const settings = await loadSettings();

const sharp = (await import("sharp")).default;
const meta = await sharp(SRC).metadata();
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect: meta.width / meta.height });
const rawCharacters = [
  { name: "磨刀人", x: 34.8, y: 60, pose: "standing", rotation: 0, h: 1.66, insideDoor: true },
  { name: "左学徒", x: 14, y: 88, pose: "standing", rotation: 90, h: 1.74 },
  { name: "右顾客", x: 65, y: 68, pose: "standing", rotation: 270, h: 1.72 },
];
const doorAnchor = { type: "door", name: "内室门", x: 29, y: 64, w: 14, hTop: 18 };
const layout = normalizeBlockingLayout(
  { characters: rawCharacters, anchors: [doorAnchor], cam: fit.cam },
  [],
  { screenFirst: true },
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
  "黑市义体工坊斜视角定场：两点透视，视线从画面左前伸向右后深处。画面左侧偏中（约x 22%-36%、y 18%-66%）是八角形金属门框的门洞，门内是红色灯光的内室。磨刀人站在门洞偏右的内室里（脚部约画面35% 60%处）：双脚踩在内室红光地板上，身体右缘被门框挡住一小部分，透过门洞看到的中等偏小身影，红色逆光勾出轮廓，花白头发，背朝镜头低头磨刀；他不在门口、不挡门洞、不踩任何平台。左学徒站在左侧工作台前方的工坊地板上（前景左侧，脚部约画面14% 88%处），全身可见、双脚踩实带接触阴影，面朝画面右侧。右顾客站在画面右侧中部玻璃柜前的工坊地板上（脚部约画面65% 68%处，双脚踩实带接触阴影），面朝画面左侧。三个人物都踩在真实地面上，没有悬空。";
const layoutChecks = [
  "活体出场人物恰好3人（磨刀人、左学徒、右顾客），不得多出任何人影；场景固有的义体/假人/机械躯体等静物道具不算人物",
  "接地检查：三个人物双脚都踩在真实地面上且有接触阴影——左学徒踩在工作台前的工坊地板（全身可见）、磨刀人踩在门内红光内室的地板（不是门槛）、右顾客踩在右侧工坊地板。任何人物悬空、踩在家具上、踩在悬浮平台或发光板上＝不通过",
  "磨刀人在门洞内的内室偏右位置（透过门洞看到的中等偏小身影，花白头发，红色轮廓光），身体右缘被门框局部遮挡；他不在门口、不挡门洞、不是黑发年轻人",
  "左学徒在左侧工作台前方，全身可见，面朝画面右侧",
  "右顾客在画面右侧中部，面朝画面左侧",
];

console.log(`校验对象: ${FINAL}`);
try {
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
} catch (error) {
  console.log(`\n校验异常（复现崩溃）: ${error?.stack || error?.message || error}`);
}
