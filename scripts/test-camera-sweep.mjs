// 病根判定：门高锚点错了，还是场景图透视本身不自洽？
// 扫描不同门高（门宽自由拟合），看 fov / 相机高度 / 地板覆盖如何变化。
import { fitSceneCamera, makeLayoutCam, projectWorld, floorToWorld } from "../shared/cameraFit.js";

const aspect = 1.874;

const doorScreen = {
  bl: [45.2, 66.4],
  br: [58.9, 66.4],
  tl: [45.2, 14.5],
  tr: [58.9, 14.5],
};
const horizonY = 48;
const doorWorldBase = { x: 0, z: 5 - 6.2, width: 1.2 };

function floorCoverage(cam) {
  let worst = { off: 0, at: null };
  for (let fx = 0; fx <= 100; fx += 5) {
    for (let fy = 5; fy <= 95; fy += 5) {
      const w = floorToWorld(fx, fy, 0);
      const p = projectWorld(cam, w);
      const off = Math.max(-p.x, p.x - 100, -p.y, p.y - 100, 0);
      if (off > worst.off) worst = { off: Math.round(off * 10) / 10, at: [fx, fy] };
    }
  }
  return worst;
}

console.log("门高扫描（约束同：门四角 + 视平线48）\n");
console.log("门高    fov    pitch   camH    camZ    拟合门宽  残差    地板最差出画(@位置)");
for (const h of [2.05, 2.2, 2.4, 2.6, 2.8, 3.0, 3.3]) {
  const fit = fitSceneCamera({
    doorWorld: { ...doorWorldBase, height: h },
    doorScreen,
    horizonY,
    aspect,
  });
  const cov = floorCoverage(fit.cam);
  console.log(
    `${h.toFixed(2)}m  ${fit.fovDeg.toFixed(1)}°   ${fit.pitchDeg.toFixed(1)}°    ${fit.pos[1].toFixed(2)}    ${fit.pos[2].toFixed(2)}    ${fit.doorWidth.toFixed(2)}    ${fit.cost.toFixed(1)}    ${cov.off.toFixed(1)}% @(${cov.at})`
  );
}

// 反向实验：固定"合理定场机位"（高、俯视、宽fov），看门四角投影 vs 实测差多少
console.log("\n反向验证：若真实机位是俯视定场镜头，门应投影成什么样？");
const testCams = [
  { name: "名义(高8.5俯44fov42)", pos: [0, 8.5, 9.5], pitchDeg: 44.3, fovDeg: 42, aspect },
  { name: "中庸(高3.5俯20fov35)", pos: [0, 3.5, 12], pitchDeg: 20, fovDeg: 35, aspect },
  { name: "真人视(高1.6俯6fov40)", pos: [0, 1.6, 10], pitchDeg: 6, fovDeg: 40, aspect },
];
for (const cam of testCams) {
  const w = 1.2;
  const x = 0;
  const z = -1.2;
  const h = 2.05;
  const corners = [
    ["bl", { x: x - w / 2, y: 0, z }],
    ["br", { x: x + w / 2, y: 0, z }],
    ["tl", { x: x - w / 2, y: h, z }],
    ["tr", { x: x + w / 2, y: h, z }],
  ];
  const parts = corners.map(([k, world]) => {
    const p = projectWorld(cam, world);
    return `${k}(${Math.round(p.x * 10) / 10},${Math.round(p.y * 10) / 10})`;
  });
  console.log(`  ${cam.name}: ${parts.join(" ")}  ← 实测 bl(45.2,66.4) br(58.9,66.4) tl(45.2,14.5) tr(58.9,14.5)`);
}
