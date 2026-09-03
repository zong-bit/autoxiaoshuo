// 复现 topdown chars3d 构造，找磨刀人标记缺失原因
import sharp from "sharp";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout, constrainDoorLayout } from "../server/lib/blocking.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const meta = await sharp(SRC).metadata();
const aspect = meta.width / meta.height;
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });

const rawCharacters = [
  { name: "磨刀人", x: 28, y: 40, pose: "standing", rotation: 0, insideDoor: true },
  { name: "左学徒", x: 30, y: 72, pose: "standing", rotation: 90 },
  { name: "右顾客", x: 65, y: 68, pose: "standing", rotation: 270 },
];
const doorAnchor = { type: "door", name: "内室门", x: 29, y: 64, w: 14, hTop: 18 };
const layout = constrainDoorLayout(
  normalizeBlockingLayout({ characters: rawCharacters, anchors: [doorAnchor], cam: fit.cam }, [], { screenFirst: true }),
);

console.log("fit.cam =", JSON.stringify(fit.cam));
console.log("layout.cam =", JSON.stringify(layout.cam));

const projector = makeProjector(layoutCamSpec(layout));
console.log("\nprojector spec =", JSON.stringify(projector.spec));

for (const c of layout.characters) {
  const w = projector.screenToWorldAtHeight(c.x, c.y, 0);
  console.log(`\n${c.name}: 屏幕(${c.x},${c.y}) floorRot=${c.floorRotation}`);
  console.log(`  w =`, w ? `{x:${w.x.toFixed(3)}, z:${w.z.toFixed(3)}}` : "null");
}
