// 数值核实：拟合相机下门的世界投影、视平线、地板带
import { fitSceneCamera } from "../shared/cameraFit.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";

const aspect = 1.874;
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });
const projector = makeProjector(layoutCamSpec({ cam: fit.cam }));

console.log("fit 残差角点:");
for (const r of fit.residuals) console.log(`  实测(${r.corner}) 拟合(${r.fitted})`);

console.log("\nprojector 视平线:", projector.horizonY());
console.log("cameraFit 视平线:", fit.horizonY);

console.log("\n== 世界门投影（z=-1.2, 门宽 1.1m, 偏航 -21.5°）==");
const dyaw = (fit.doorYawDeg * Math.PI) / 180;
const dw = fit.doorWidth;
const dx = (dw / 2) * Math.cos(dyaw);
const dz = (dw / 2) * Math.sin(dyaw);
for (const [k, wx, wy] of [
  ["近柱底", 0 - dx, 0],
  ["远柱底", 0 + dx, 0],
  ["近柱顶", 0 - dx, 2.05],
  ["远柱顶", 0 + dx, 2.05],
]) {
  const p = projector.floorToScreen(((wx + 5) / 10) * 100, ((5 - (fit.doorWorld_z ?? -1.2)) / 10) * 100, wy);
  console.log(`  ${k} world(${wx.toFixed(2)},${wy}) → 屏幕(${p.x},${p.y})`);
}

console.log("\n== 屏幕反投影（沿门洞竖直中线 x=29）==");
for (const sy of [66, 64, 62, 60, 58, 56, 54, 52, 50, 46, 40]) {
  const w = projector.screenToWorldAtHeight(29, sy, 0);
  console.log(`  屏幕(29,${sy}) → world z=${w ? w.z.toFixed(2) : "null"}  x=${w ? w.x.toFixed(2) : "-"}`);
}

console.log("\n== 地板各深度投影 y（画面中轴 x=50）==");
for (const wz of [5, 3, 1, -1.2, -3, -5, -8, -12]) {
  const fy = ((5 - wz) / 10) * 100;
  const p = projector.floorToScreen(50, Math.min(100, fy));
  console.log(`  world z=${wz} (floorY=${Math.min(100, Math.round(fy))}) → 屏幕 y=${p.y}`);
}
