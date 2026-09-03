// 数值验证：screenFirst 链路往返一致性（屏幕→floor→渲染投影→屏幕）
import { fitSceneCamera, makeLayoutCam } from "../shared/cameraFit.js";

const aspect = 1.874;
const doorScreen = { bl: [45.2, 66.4], br: [58.9, 66.4], tl: [45.2, 14.5], tr: [58.9, 14.5] };
const horizonY = 48;
const doorWorld = { x: 0, z: 5 - 6.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, horizonY, aspect });
const cam = makeLayoutCam(fit.cam);

console.log("== 往返一致性：屏幕 → floor → 屏幕（应精确还原）==");
const samples = [
  [52, 63],
  [25, 62],
  [72, 58],
  [50, 80],
  [30, 70],
  [70, 75],
];
for (const [sx, sy] of samples) {
  const f = cam.screenToFloor(sx, sy);
  const back = cam.floorToScreen(f.x, f.y);
  const err = Math.max(Math.abs(back.x - sx), Math.abs(back.y - sy));
  console.log(`  (${sx},${sy}) → floor(${f.x},${f.y}) → (${back.x},${back.y})  误差=${err}`);
}

console.log("\n== 深度失真检查：屏幕 y 与 floorY 的映射（平视相机的地板压缩）==");
for (const sy of [55, 60, 65, 70, 75, 80, 85, 90]) {
  const f = cam.screenToFloor(50, sy);
  console.log(`  屏幕(50,${sy}) → floorY=${f.y}`);
}

console.log("\n== 人偶大小检查：1.7m 人在各深度的屏高占比（拟合相机 fov=" + fit.fovDeg + "°）==");
for (const fy of [100, 80, 60, 40, 30, 20]) {
  const foot = cam.floorToScreen(50, fy);
  const head = cam.floorToScreen(50, fy, 1.7);
  const hPct = Math.abs(foot.y - head.y);
  console.log(`  floorY=${fy}（屏幕脚点 y=${foot.y}）: 人高=${hPct.toFixed(0)}% 屏高`);
}
