// 搜索能罩住整个 10x10 地板（floor 0-100 全域投影进画面 0-100）的名义机位参数
function makeCam(pos, target, fov) {
  const aspect = 16 / 9;
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const normalize = (v) => { const l = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / l, v[1] / l, v[2] / l]; };
  const zAxis = normalize(sub(pos, target));
  const xAxis = normalize(cross([0, 1, 0], zAxis));
  const yAxis = cross(zAxis, xAxis);
  const F = 1 / Math.tan(((fov * Math.PI) / 180) / 2);
  const G = 10;
  const floorToWorld = (fx, fy, h = 0) => ({ x: (fx / 100) * G - G / 2, y: h, z: G / 2 - (fy / 100) * G });
  const worldToScreen = (w) => {
    const p = [w.x, w.y, w.z];
    const cx = dot(xAxis, p) - dot(xAxis, pos);
    const cy = dot(yAxis, p) - dot(yAxis, pos);
    const cz = dot(zAxis, p) - dot(zAxis, pos);
    const depth = -cz;
    if (depth <= 0.01) return { x: 50, y: 50 };
    const ndcX = (cx * (F / aspect)) / depth;
    const ndcY = (cy * F) / depth;
    return { x: ((ndcX + 1) / 2) * 100, y: ((1 - ndcY) / 2) * 100 };
  };
  return { floorToScreen: (fx, fy, h = 0) => worldToScreen(floorToWorld(fx, fy, h)) };
}

const candidates = [
  { name: "现状(问题机位)", pos: [0, 7, 7], target: [0, 0.6, 0], fov: 42 },
  { name: "候选A 9高10远fov50", pos: [0, 9, 10], target: [0, 1.0, 0], fov: 50 },
  { name: "候选B 8高9远fov52", pos: [0, 8, 9], target: [0, 1.0, 0], fov: 52 },
  { name: "候选C 10高9远fov48", pos: [0, 10, 9], target: [0, 1.0, 0], fov: 48 },
  { name: "候选D 9高9远fov50", pos: [0, 9, 9], target: [0, 1.0, 0], fov: 50 },
  { name: "候选E 8.5高9.5远fov50", pos: [0, 8.5, 9.5], target: [0, 1.0, 0], fov: 50 },
  { name: "候选F 10高10远fov46", pos: [0, 10, 10], target: [0, 1.0, 0], fov: 46 },
];

for (const c of candidates) {
  const cam = makeCam(c.pos, c.target, c.fov);
  const pts = [];
  let maxOver = 0;
  // 全域采样 11x11
  for (let fy = 0; fy <= 100; fy += 10) {
    for (let fx = 0; fx <= 100; fx += 10) {
      const s = cam.floorToScreen(fx, fy, 0);
      const over = Math.max(0, s.x - 100, -s.x, s.y - 100, -s.y);
      maxOver = Math.max(maxOver, over);
    }
  }
  const near = cam.floorToScreen(50, 0, 0);      // 近边中点
  const far = cam.floorToScreen(50, 100, 0);     // 远边中点
  const nearL = cam.floorToScreen(0, 0, 0);      // 近左角
  const nearR = cam.floorToScreen(100, 0, 0);    // 近右角
  const midL = cam.floorToScreen(0, 50, 0);      // 中深左
  const midR = cam.floorToScreen(100, 50, 0);    // 中深右
  const tilt = Math.atan2(c.pos[1] - c.target[1], Math.hypot(c.pos[0] - c.target[0], c.pos[2] - c.target[2])) * 180 / Math.PI;
  console.log(`\n=== ${c.name} (俯角 ${tilt.toFixed(1)}°) 全域最大出画: ${maxOver.toFixed(1)}% ===`);
  console.log(`  近边中点 floorY=0 -> y=${near.y.toFixed(1)}   远边 floorY=100 -> y=${far.y.toFixed(1)}`);
  console.log(`  近边横跨 x=[${nearL.x.toFixed(1)}, ${nearR.x.toFixed(1)}]  中深横跨 x=[${midL.x.toFixed(1)}, ${midR.x.toFixed(1)}]`);
}
