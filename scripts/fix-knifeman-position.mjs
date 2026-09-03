// 修正已确认布局：磨刀人A移到门洞可视开口左沿视线上（半身被左侧铺板/门框遮挡），
// 内间入口门锚点收窄到可视开口并补 w/hTop，新增内间铺板隔墙锚点（白膜遮挡用）。
// 依据：场景图实测可视开口 world x -2.17~-1.40（z=1.7 门平面），磨刀人深度 z=-1.13，
// 左沿视线在该深度处为 world x -2.96 —— 人偶中心放 -2.95 即左右各半被挡/可见。
import fs from "node:fs/promises";
import * as THREE from "three";
import { projectorFor, worldToFloor } from "../shared/layoutProjection.js";

const JOB_FILE = "W:/data/jobs/e93bda9b/job.json";
const IMAGE_ID = "b3c4165e-8cde-4994-a86d-6c225d571327";

const jobRaw = JSON.parse(await fs.readFile(JOB_FILE, "utf8"));
const imageEntry = (jobRaw.images || []).find((item) => item.id === IMAGE_ID);
const layout = imageEntry.blockingLayout;

const cam = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);
cam.position.set(0, 8.5, 9.5);
cam.lookAt(0, 0, 0.8);
cam.updateProjectionMatrix();
cam.updateMatrixWorld(true);
const project = (x, y, z) => {
  const v = new THREE.Vector3(x, y, z).project(cam);
  return { x: Math.round(((v.x + 1) / 2) * 1000) / 10, y: Math.round(((1 - v.y) / 2) * 1000) / 10 };
};

// ── 1. 磨刀人A 新位置：world (-2.95, -1.13) ──
const MAN = { x: -2.95, z: -1.13 };
const manScreen = project(MAN.x, 0, MAN.z);
const manFloor = worldToFloor(MAN.x, MAN.z);
const man = layout.characters.find((c) => c.name === "磨刀人A");
const oldX = man.x;
const oldY = man.y;
man.x = manScreen.x;
man.y = manScreen.y;
man.floorX = Math.round(manFloor.x * 10) / 10;
man.floorY = Math.round(manFloor.y * 10) / 10;
console.log(`磨刀人A: 屏幕(${oldX},${oldY})→(${man.x},${man.y})，地板(${manFloor.x.toFixed(1)},${manFloor.y.toFixed(1)})，world(${MAN.x},${MAN.z})`);

// ── 2. 门锚点收窄到可视开口：world 中心 -1.78，宽0.8m ──
const DOOR = { cx: -1.78, z: 1.7, w: 0.8, h: 2.05 };
const doorScreen = project(DOOR.cx, 0, DOOR.z);
const doorLeft = project(DOOR.cx - DOOR.w / 2, 0, DOOR.z);
const doorRight = project(DOOR.cx + DOOR.w / 2, 0, DOOR.z);
const doorTop = project(DOOR.cx, DOOR.h, DOOR.z);
const doorFloor = worldToFloor(DOOR.cx, DOOR.z);
const door = layout.anchors.find((a) => a.name === "内间入口");
door.x = doorScreen.x;
door.y = doorScreen.y;
door.floorX = Math.round(doorFloor.x * 10) / 10;
door.floorY = Math.round(doorFloor.y * 10) / 10;
door.size = [DOOR.w, 0.2, DOOR.h];
door.w = Math.round((doorRight.x - doorLeft.x) * 10) / 10;
door.hTop = doorTop.y;
console.log(
  `门锚点: 门槛中心屏幕(${door.x},${door.y})，开口宽${door.w}%（${doorLeft.x}~${doorRight.x}），hTop=${door.hTop}，地板(${door.floorX},${door.floorY})`,
);

// ── 3. 新增内间铺板隔墙：world x -6.0~-2.18（右沿贴门框左柱），z=1.7，高2.4m ──
const WALL = { x0: -6.0, x1: -2.18, z: 1.7, h: 2.4, d: 0.2 };
const wallCx = (WALL.x0 + WALL.x1) / 2;
const wallScreen = project(wallCx, 0, WALL.z);
const wallFloor = worldToFloor(wallCx, WALL.z);
if (!layout.anchors.some((a) => a.name === "内间铺板隔墙")) {
  layout.anchors.push({
    name: "内间铺板隔墙",
    x: wallScreen.x,
    y: wallScreen.y,
    floorX: Math.round(wallFloor.x * 10) / 10,
    floorY: Math.round(wallFloor.y * 10) / 10,
    type: "wall",
    size: [Math.round((WALL.x1 - WALL.x0) * 100) / 100, WALL.d, WALL.h],
    rotation: 0,
  });
}
console.log(`隔墙: world ${WALL.x0}~${WALL.x1}（z=${WALL.z}），中心地板(${wallFloor.x.toFixed(1)},${wallFloor.y.toFixed(1)})，屏幕(${wallScreen.x},${wallScreen.y})`);

// ── 4. 抽查投影一致性：门内人物视野核对 ──
const p = projectorFor(layout);
const verify = p.screenToWorldAtHeight(man.x, man.y, 0);
console.log(`回验: screenToWorldAtHeight(${man.x},${man.y}) → world(${verify.x.toFixed(2)}, ${verify.z.toFixed(2)})（目标 ${MAN.x}, ${MAN.z}）`);

await fs.copyFile(JOB_FILE, JOB_FILE + ".bak-knifeman-fix");
imageEntry.blockingLayout = layout;
await fs.writeFile(JOB_FILE, JSON.stringify(jobRaw, null, 2), "utf8");
console.log("job.json 已更新（备份: job.json.bak-knifeman-fix）");
