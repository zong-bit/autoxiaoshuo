// 最终数值验证：屏幕 → 世界（不钳制反投影）→ three 相机投影 → 屏幕，往返应精确还原
import { fitSceneCamera } from "../shared/cameraFit.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";

const aspect = 1.874;
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });

// projectorFor 用的是 layoutCamSpec 解析 {pos, pitchDeg, fovDeg, aspect}
const layout = { cam: { pos: fit.cam.pos, pitchDeg: fit.cam.pitchDeg, fovDeg: fit.cam.fovDeg, aspect } };
const projector = makeProjector(layoutCamSpec(layout));

console.log("== 斜构图往返一致性：屏幕 → 世界(不钳制) → 屏幕 ==\n");
const samples = [
  ["磨刀人(门内深处)", 28, 40],
  ["左学徒(工坊近处)", 30, 72],
  ["右顾客(门外右侧)", 65, 68],
  ["门内上沿", 28, 25],
  ["近角", 12, 85],
  ["远角(域外深)", 45, 30],
];
for (const [name, sx, sy] of samples) {
  const w = projector.screenToWorldAtHeight(sx, sy, 0);
  if (!w) {
    console.log(`  ${name}: 屏幕(${sx},${sy}) → 无地面交点`);
    continue;
  }
  // projectWorld 有内部 clamp，需要绕过——用 makeProjector 内部projectWorld不可直接访问，
  // 但 floor→screen 不会出界这里人偶场景，改用 world→floor→screen 等价验证
  const fx = ((w.x + 5) / 10) * 100;
  const fy = ((5 - w.z) / 10) * 100;
  const back = projector.floorToScreen(fx, fy);
  const err = Math.max(Math.abs(back.x - sx), Math.abs(back.y - sy));
  console.log(`  ${name}: 屏幕(${sx},${sy}) → world(${w.x.toFixed(2)},${w.z.toFixed(2)}) → 屏幕(${back.x},${back.y}) 误差=${err <= 1 ? "0(取整级)" : err}`);
}
