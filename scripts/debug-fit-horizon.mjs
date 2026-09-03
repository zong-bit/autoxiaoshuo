// 用实测视平线(24)钉死拟合盆地，检查收敛稳定性
import { fitSceneCamera } from "../shared/cameraFit.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";

const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: 0, width: 1.2, height: 2.05 }; // 门槛放 z=0（布局深度轴中线约定）

for (const [label, aspect, horizonY, floorSy] of [
  ["视平线24+墙脚55", 4798 / 2560, 24, 55],
  ["视平线24+墙脚55 硬编码aspect", 1.874, 24, 55],
  ["无视平线(对照)", 4798 / 2560, null, 55],
]) {
  const fit = fitSceneCamera({
    doorWorld,
    doorScreen,
    horizonY,
    floorEdge: { fx: 80, fy: 100, sy: floorSy },
    aspect,
  });
  const projector = makeProjector(layoutCamSpec({ cam: fit.cam }));
  console.log(`\n===== ${label} =====`);
  console.log(`pitch=${fit.pitchDeg} fov=${fit.fovDeg} camH=${fit.pos[1].toFixed(2)} camZ=${fit.pos[2].toFixed(2)} 门宽=${fit.doorWidth} 偏航=${fit.doorYawDeg} 视平线=${fit.horizonY} cost=${fit.cost}`);
  for (const r of fit.residuals) console.log(`  实测(${r.corner}) 拟合(${r.fitted})`);
  for (const [sx, sy] of [[29, 54], [29, 58], [29, 64]]) {
    const w = projector.screenToWorldAtHeight(sx, sy, 0);
    console.log(`  屏幕(${sx},${sy}) → ${w ? `z=${w.z.toFixed(2)}` : "null"}`);
  }
  const cov = (() => {
    let worst = 0;
    for (let fx = 20; fx <= 80; fx += 15)
      for (let fy = 30; fy <= 90; fy += 15) {
        const p = projector.floorToScreen(fx, fy);
        worst = Math.max(worst, -p.x, p.x - 100, -p.y, p.y - 100, 0);
      }
    return Math.round(worst * 10) / 10;
  })();
  console.log(`  地板核心区最差出画: ${cov}%`);
}
