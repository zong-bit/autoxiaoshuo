// 校验：黑市义体铺场景（视觉反读 layoutV2）在新旧名义机位下的投影对照
import { floorToScreen, screenToFloorAtHeight, floorToWorld, NOMINAL_CAM, PROJ_GROUND } from "../shared/layoutProjection.js";

const visionRead = [
  { name: "磨刀人A(站)", sx: 24, sy: 45, h: 0 },
  { name: "宗馨薇(躺台上)", sx: 52, sy: 58, h: 0.85 },
  { name: "拆解台", sx: 52, sy: 64, h: 0 },
  { name: "内间入口(门)", sx: 24, sy: 52, h: 0 },
  { name: "右侧卧榻", sx: 78, sy: 58, h: 0 },
  { name: "中间卧榻", sx: 56, sy: 50, h: 0 },
  { name: "价目牌(壁挂)", sx: 85, sy: 22, h: 0 },
  { name: "左前义体零件堆", sx: 12, sy: 68, h: 0 },
];

console.log("== 反投影：画面坐标 -> 俯视坐标（含越界标记） ==");
for (const item of visionRead) {
  const f = screenToFloorAtHeight(item.sx, item.sy, item.h);
  const raw = screenToFloorRaw(item.sx, item.sy, item.h);
  const flag = raw.x < 0 || raw.x > 100 || raw.y < 0 || raw.y > 100 ? "  <-- 越界被钳制!" : "";
  console.log(
    `${item.name.padEnd(12)} screen(${item.sx},${item.sy}) -> floor(${f.x},${f.y})${flag}`,
  );
}

function screenToFloorRaw(sx, sy, h = 0) {
  // 与 shared 实现一致，但不钳制，用于观察真实落点
  const { xAxis, yAxis, zAxis } = camBasisLocal();
  const F = 1 / Math.tan(((NOMINAL_CAM.fov * Math.PI) / 180) / 2);
  const ndcX = (sx / 100) * 2 - 1;
  const ndcY = 1 - (sy / 100) * 2;
  const cam = [ndcX * (NOMINAL_CAM.aspect / F), ndcY / F, -1];
  const dir = [
    xAxis[0] * cam[0] + yAxis[0] * cam[1] + zAxis[0] * cam[2],
    xAxis[1] * cam[0] + yAxis[1] * cam[1] + zAxis[1] * cam[2],
    xAxis[2] * cam[0] + yAxis[2] * cam[1] + zAxis[2] * cam[2],
  ];
  if (dir[1] >= -0.0001) return { x: NaN, y: NaN };
  const t = (h - NOMINAL_CAM.pos[1]) / dir[1];
  const wx = NOMINAL_CAM.pos[0] + dir[0] * t;
  const wz = NOMINAL_CAM.pos[2] + dir[2] * t;
  return { x: ((wx + PROJ_GROUND / 2) / PROJ_GROUND) * 100, y: ((PROJ_GROUND / 2 - wz) / PROJ_GROUND) * 100 };
}

function camBasisLocal() {
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const norm = (v) => { const l = Math.hypot(...v) || 1; return v.map((n) => n / l); };
  const zAxis = norm(sub(NOMINAL_CAM.pos, NOMINAL_CAM.lookAt));
  const xAxis = norm(cross([0, 1, 0], zAxis));
  const yAxis = cross(zAxis, xAxis);
  return { xAxis, yAxis, zAxis };
}

console.log("\n== 地板覆盖范围（各深度行的画面横跨） ==");
for (const fy of [100, 90, 75, 50, 25, 0]) {
  const left = floorToScreen(0, fy);
  const mid = floorToScreen(50, fy);
  const right = floorToScreen(100, fy);
  console.log(`floorY=${String(fy).padStart(3)} -> 画面 y=${String(mid.y).padStart(3)} | x 覆盖 ${left.x} ~ ${right.x}`);
}

console.log("\n== 往返一致性 ==");
for (const [fx, fy] of [[6, 64], [50, 50], [90, 20], [24, 45]]) {
  const s = floorToScreen(fx, fy);
  const back = screenToFloorAtHeight(s.x, s.y);
  console.log(`floor(${fx},${fy}) -> screen(${s.x},${s.y}) -> floor(${back.x},${back.y})`);
}
