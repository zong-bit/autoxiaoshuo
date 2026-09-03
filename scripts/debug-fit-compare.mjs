// 并排对照：两个 aspect 值的拟合结果（确定性复现）
import { fitSceneCamera } from "../shared/cameraFit.js";
import { makeProjector, layoutCamSpec } from "../shared/layoutProjection.js";

const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: 2.05 };

for (const [label, aspect] of [["hardcoded 1.874", 1.874], ["exact 4798/2560", 4798 / 2560]]) {
  const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });
  console.log(`\n===== aspect ${label} (${aspect}) =====`);
  console.log(`pitch=${fit.pitchDeg} fov=${fit.fovDeg} camH=${fit.pos[1].toFixed(3)} camZ=${fit.pos[2].toFixed(3)} camX=${fit.pos[0].toFixed(3)}`);
  console.log(`门宽=${fit.doorWidth} 偏航=${fit.doorYawDeg} 视平线=${fit.horizonY} cost=${fit.cost}`);
  for (const r of fit.residuals) console.log(`  实测(${r.corner}) 拟合(${r.fitted})`);
  const projector = makeProjector(layoutCamSpec({ cam: fit.cam }));
  console.log(`projector.horizonY=${projector.horizonY()}`);
  for (const [sx, sy] of [[28, 40], [29, 40], [29, 58], [29, 64]]) {
    const w = projector.screenToWorldAtHeight(sx, sy, 0);
    console.log(`  屏幕(${sx},${sy}) → ${w ? `z=${w.z.toFixed(2)} x=${w.x.toFixed(2)}` : "null"}`);
  }
}
