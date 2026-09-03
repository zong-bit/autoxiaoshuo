// 磨刀人与内间入口门框的世界坐标关系核对（用户指出应左侧门框遮挡）
import fs from "node:fs/promises";
import * as THREE from "three";
import { projectorFor, floorToWorld, NOMINAL_CAM } from "../shared/layoutProjection.js";

const jobRaw = JSON.parse(await fs.readFile("W:/data/jobs/e93bda9b/job.json", "utf8"));
const imageEntry = (jobRaw.images || []).find((item) => item.id === "b3c4165e-8cde-4994-a86d-6c225d571327");
const L = imageEntry.blockingLayout;
const p = projectorFor(L);

const man = L.characters.find((c) => c.name === "磨刀人A");
const door = L.anchors.find((a) => a.name === "内间入口");

const manW = p.screenToWorldAtHeight(man.x, man.y, 0);
const doorBase = floorToWorld(door.floorX, door.floorY, 0);
const doorHalf = (door.size?.[0] || 1.2) / 2;

console.log("名义相机 pos:", NOMINAL_CAM.pos, "lookAt:", NOMINAL_CAM.lookAt);
console.log("磨刀人 world:", { x: +manW.x.toFixed(2), z: +manW.z.toFixed(2) });
console.log("门框中心 world:", { x: +doorBase.x.toFixed(2), z: +doorBase.z.toFixed(2) });
console.log(`门洞 x 范围: ${(doorBase.x - doorHalf).toFixed(2)} ~ ${(doorBase.x + doorHalf).toFixed(2)}`);
console.log(
  `磨刀人偏移门中心: ${+(manW.x - doorBase.x).toFixed(2)}m；`,
  manW.x < doorBase.x - doorHalf
    ? "在门洞左沿之外（左侧门柱挡住他画面左侧）"
    : manW.x > doorBase.x + doorHalf
      ? "在门洞右沿之外（右侧门柱遮挡）"
      : "在门洞开口范围内",
);
console.log(`磨刀人比门框深 ${(manW.z - doorBase.z).toFixed(2)}m（正=更深入内间）`);

const cam = new THREE.PerspectiveCamera(NOMINAL_CAM.fov || 42, 1280 / 720, 0.1, 100);
cam.position.set(...NOMINAL_CAM.pos);
cam.lookAt(...NOMINAL_CAM.lookAt);
cam.updateProjectionMatrix();
cam.updateMatrixWorld(true);
const project = (x, h, z) => {
  const v = new THREE.Vector3(x, h, z).project(cam);
  return { x: Math.round(((v.x + 1) / 2) * 1000) / 10, y: Math.round(((1 - v.y) / 2) * 1000) / 10 };
};
console.log(
  "门洞左沿屏幕:",
  project(doorBase.x - doorHalf, 0.8, doorBase.z),
  "右沿屏幕:",
  project(doorBase.x + doorHalf, 0.8, doorBase.z),
  "磨刀人胸口屏幕:",
  project(manW.x, 1.4, manW.z),
  "磨刀人头顶屏幕:",
  project(manW.x, 1.75, manW.z),
);
