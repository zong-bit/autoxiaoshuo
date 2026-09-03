// 斜视场景相机拟合 v3：v2 残差显示「门宽固定 2.4m」与场景图门洞屏幕宽高比不自洽
// （按 24%×44% 投影反推门宽≈2.1m），且拆解台近沿偏差 -9.8%。
// v3 放宽：门宽/门高/台子中心参与拟合；平行关系（门∥拆解台，rotation 均为 0）仍由构造保证。
// 多起点 Nelder-Mead，取全局最优。屏幕目标沿用 v2 的像素复测值。
import fs from "node:fs/promises";

const OUT = "W:/data/generated/previz-multiangle/fitted_layout.json";

const TABLE = { w: 1.8, d: 1.0, h: 0.85 }; // 长边沿 x（与门平行）；中心 (tcx, tcz) 参与拟合

function project(cam, p) {
  const ψ = (cam.yawDeg * Math.PI) / 180;
  const φ = (cam.pitchDeg * Math.PI) / 180;
  const f = [Math.sin(ψ) * Math.cos(φ), -Math.sin(φ), -Math.cos(ψ) * Math.cos(φ)];
  const r = [Math.cos(ψ), 0, Math.sin(ψ)];
  const u = [Math.sin(ψ) * Math.sin(φ), Math.cos(φ), -Math.cos(ψ) * Math.sin(φ)];
  const o = [p[0] - cam.pos[0], p[1] - cam.pos[1], p[2] - cam.pos[2]];
  const depth = o[0] * f[0] + o[1] * f[1] + o[2] * f[2];
  if (depth <= 0.05) return null;
  const cx = (o[0] * r[0] + o[1] * r[1] + o[2] * r[2]) / depth;
  const cy = (o[0] * u[0] + o[1] * u[1] + o[2] * u[2]) / depth;
  const halfH = Math.tan(((cam.vfovDeg / 2) * Math.PI) / 180);
  const halfW = halfH * (16 / 9);
  return { x: 50 + (50 * cx) / halfW, y: 50 - (50 * cy) / halfH };
}

function nelderMead(cost, x0, iterations = 5000, tolerance = 1e-10) {
  const n = x0.length;
  const scale = x0.map((v) => Math.abs(v) || 1);
  const simplex = [x0.slice()];
  for (let i = 0; i < n; i += 1) {
    const p = x0.slice();
    p[i] += scale[i] * 0.12;
    simplex.push(p);
  }
  let values = simplex.map(cost);
  for (let iter = 0; iter < iterations; iter += 1) {
    const order = simplex.map((_, i) => i).sort((a, b) => values[a] - values[b]);
    const sorted = order.map((i) => simplex[i]);
    const sv = order.map((i) => values[i]);
    if (Math.abs(sv[n] - sv[0]) < tolerance) break;
    const centroid = new Array(n).fill(0);
    for (let i = 0; i < n; i += 1) for (let j = 0; j < n; j += 1) centroid[j] += sorted[i][j];
    for (let j = 0; j < n; j += 1) centroid[j] /= n;
    const worst = sorted[n];
    const refl = centroid.map((c, j) => c + (c - worst[j]));
    const rv = cost(refl);
    if (rv < sv[0]) {
      const exp = centroid.map((c, j) => c + 2 * (c - worst[j]));
      const ev = cost(exp);
      simplex[order[n]] = ev < rv ? exp : refl;
      values[order[n]] = Math.min(ev, rv);
    } else if (rv < sv[n - 1]) {
      simplex[order[n]] = refl;
      values[order[n]] = rv;
    } else {
      const con = centroid.map((c, j) => c + 0.5 * (worst[j] - c));
      const cv = cost(con);
      if (cv < sv[n]) {
        simplex[order[n]] = con;
        values[order[n]] = cv;
      } else {
        for (let i = 1; i <= n; i += 1) {
          for (let j = 0; j < n; j += 1) simplex[order[i]][j] = sorted[0][j] + 0.5 * (sorted[i][j] - sorted[0][j]);
          values[order[i]] = cost(simplex[order[i]]);
        }
      }
    }
  }
  let best = 0;
  for (let i = 1; i <= n; i += 1) if (values[i] < values[best]) best = i;
  return { params: simplex[best].slice(), cost: values[best] };
}

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
// [camX, camH, camZ, yaw, pitch, vfov, doorX, doorZ, doorW, doorH, tableCx, tableCz]
const BOUNDS = [
  [-2.5, 3], [1.6, 3.8], [2.5, 8], [-25, 25], [4, 30], [34.9, 35.1],
  [-4.2, -0.8], [-3, 0.5], [1.9, 2.7], [1.95, 2.35], [-0.8, 0.8], [-0.8, 1.2],
];

function targets(params) {
  const [camX, camH, camZ, yaw, pitch, vfov, xs, zs, dw, dh, tcx, tcz] = params;
  const cam = { pos: [camX, camH, camZ], yawDeg: yaw, pitchDeg: pitch, vfovDeg: vfov };
  const T = [];
  const w2 = dw / 2;
  // 卷帘门开口四角（重）
  T.push([[xs - w2, dh, zs], 12, 25, 3]);
  T.push([[xs + w2, dh, zs], 36, 25, 3]);
  T.push([[xs + w2, 0, zs], 36, 69, 3]);
  T.push([[xs - w2, 0, zs], 12, 69, 3]);
  // 拆解台台面（近沿加权：v2 中偏差最大）
  const { w, d, h } = TABLE;
  T.push([[tcx, h, tcz], 50, 63.5, 2]);
  T.push([[tcx, h, tcz - d / 2], 50, 58, 1]);
  T.push([[tcx, h, tcz + d / 2], 50, 71.5, 1.5]);
  T.push([[tcx - w / 2, h, tcz], 40.5, 65, 1.5]);
  // 磨刀人脚（门开口左沿内侧，半身遮挡位）
  T.push([[xs - w2 - 0.25, 0, zs - 0.7], 15, 62, 1]);
  // 卧榻/零件堆不参与拟合（其世界坐标是猜测值）——拟合后用反投影解算
  return { cam, T };
}

function costOf(params) {
  for (let i = 0; i < params.length; i += 1) {
    if (params[i] < BOUNDS[i][0] - 1e-6 || params[i] > BOUNDS[i][1] + 1e-6) return 1e9;
  }
  const { cam, T } = targets(params);
  let sum = 0;
  for (const [wp, tx, ty, wgt] of T) {
    const p = project(cam, wp);
    if (!p) return 1e9;
    sum += wgt * ((p.x - tx) ** 2 + (p.y - ty) ** 2);
  }
  return sum;
}

const INITS = [
  [0.3, 2.6, 4.9, 0, 15, 35, -2.2, -1.0, 2.4, 2.15, 0, 0.2],
  [0.0, 2.5, 5.8, 2, 12, 35, -2.3, -1.1, 2.1, 2.15, 0, 0.5],
  [0.3, 2.8, 6.6, 0, 18, 35, -2.4, -1.2, 2.4, 2.15, 0, 0.8],
  [0.0, 2.2, 4.2, -3, 14, 35, -2.0, -0.9, 2.2, 2.1, 0.2, 0.4],
  [0.5, 3.0, 7.5, 5, 20, 35, -2.6, -1.4, 2.6, 2.3, -0.2, 0.9],
  [0.0, 2.4, 5.0, 0, 11, 35, -2.35, -1.12, 2.1, 2.15, 0, 0.2],
];
let bestFit = null;
for (const [i, init] of INITS.entries()) {
  const r = nelderMead(costOf, init);
  const ok = r.cost < 1e8;
  console.log(`起点${i + 1}: cost=${ok ? r.cost.toFixed(2) : "越界"}`);
  if (ok && (!bestFit || r.cost < bestFit.cost)) bestFit = r;
}
const params = bestFit.params.map((v, i) => clamp(v, BOUNDS[i][0], BOUNDS[i][1]));
const [camX, camH, camZ, yaw, pitch, vfov, xs, zs, dw, dh, tcx, tcz] = params;

console.log("\n== 拟合结果（v3）==");
console.log(`cost=${bestFit.cost.toFixed(2)}`);
console.log(`相机: pos(${camX.toFixed(2)}, ${camH.toFixed(2)}, ${camZ.toFixed(2)}) yaw=${yaw.toFixed(1)}° pitch=${pitch.toFixed(1)}° vfov=${vfov.toFixed(1)}°`);
console.log(`门(卷帘门): 中心(${xs.toFixed(2)}, ${zs.toFixed(2)}) 宽${dw.toFixed(2)}m 高${dh.toFixed(2)}m`);
console.log(`拆解台: 中心(${tcx.toFixed(2)}, ${tcz.toFixed(2)}) ${TABLE.w}×${TABLE.d}×${TABLE.h}m（长边沿x，与门平行）`);

const { cam, T } = targets(params);
console.log("\n== 逐目标残差 ==");
for (const [wp, tx, ty, wgt] of T) {
  const p = project(cam, wp);
  const tag = `(${wp.map((v) => v.toFixed(1)).join(",")})`;
  console.log(`  ${tag} → 屏幕(${p.x.toFixed(1)},${p.y.toFixed(1)}) 目标(${tx},${ty}) Δ(${(p.x - tx).toFixed(1)},${(p.y - ty).toFixed(1)}) w${wgt}`);
}

// 用户口述对齐关系自检：拆解台左沿与门开口右沿是否近似同一视线（投影x差）
const leftEdge = project(cam, [tcx - TABLE.w / 2, TABLE.h, tcz]);
const doorRightTop = project(cam, [xs + dw / 2, dh, zs]);
console.log(`\n对齐自检: 台左沿屏幕x=${leftEdge.x.toFixed(1)} 门右沿屏幕x=${doorRightTop.x.toFixed(1)}（差${(leftEdge.x - doorRightTop.x).toFixed(1)}%）`);

const worldToFloor = (wx, wz) => ({ x: +(((wx + 5) / 10) * 100).toFixed(1), y: +(((5 - wz) / 10) * 100).toFixed(1) });

// 反投影：屏幕%(sx,sy) + 已知高度 y_w → 世界(x,z)。用于卧榻/零件堆定位（屏幕目标来自场景图实测）
function unproject(cam, sx, sy, yW) {
  const ψ = (cam.yawDeg * Math.PI) / 180;
  const φ = (cam.pitchDeg * Math.PI) / 180;
  const f = [Math.sin(ψ) * Math.cos(φ), -Math.sin(φ), -Math.cos(ψ) * Math.cos(φ)];
  const r = [Math.cos(ψ), 0, Math.sin(ψ)];
  const u = [Math.sin(ψ) * Math.sin(φ), Math.cos(φ), -Math.cos(ψ) * Math.sin(φ)];
  const halfH = Math.tan(((cam.vfovDeg / 2) * Math.PI) / 180);
  const halfW = halfH * (16 / 9);
  const cx = ((sx - 50) / 50) * halfW;
  const cy = ((50 - sy) / 50) * halfH;
  const d = [f[0] + r[0] * cx + u[0] * cy, f[1] + r[1] * cx + u[1] * cy, f[2] + r[2] * cx + u[2] * cy];
  const t = (yW - cam.pos[1]) / d[1];
  if (t <= 0) return null;
  return { x: cam.pos[0] + t * d[0], z: cam.pos[2] + t * d[2] };
}
const bedPos = unproject(cam, 82, 50, 0.25);
const pilePos = unproject(cam, 27, 80, 0.3);
console.log(`\n反投影定位: 卧榻(${bedPos.x.toFixed(2)}, ${bedPos.z.toFixed(2)}) 零件堆(${pilePos.x.toFixed(2)}, ${pilePos.z.toFixed(2)})`);

// 右隔墙止于 x=-0.4（内间只包住门+磨刀区；原 +4 会挡住主间右侧卧榻视线）
const RIGHT_WALL_END = -0.4;
const anchors = [
  { name: "中央拆解台", type: "table", size: [TABLE.w, TABLE.d, TABLE.h], rotation: 0, ...worldToFloor(tcx, tcz) },
  { name: "内间卷帘门开口", type: "door", size: [+dw.toFixed(2), 0.2, +dh.toFixed(2)], rotation: 0, ...worldToFloor(xs, zs) },
  { name: "内间铺板隔墙(左)", type: "wall", size: [Math.abs(-5 - (xs - dw / 2)).toFixed(2), 0.2, 2.4], rotation: 0, ...worldToFloor((-5 + (xs - dw / 2)) / 2, zs) },
  { name: "内间铺板隔墙(右)", type: "wall", size: [Math.abs(RIGHT_WALL_END - (xs + dw / 2)).toFixed(2), 0.2, 2.4], rotation: 0, ...worldToFloor((xs + dw / 2 + RIGHT_WALL_END) / 2, zs) },
  { name: "内间磨刀台", type: "table", size: [1.2, 0.6, 0.9], rotation: 0, ...worldToFloor(xs - 1.7, zs - 1.3) },
  { name: "内间铁床", type: "bed", size: [2, 1, 0.5], rotation: 0, ...worldToFloor(xs + 0.5, zs - 1.6) },
  { name: "右侧卧榻", type: "bed", size: [2, 1, 0.5], rotation: 0, ...worldToFloor(bedPos.x, bedPos.z) },
  { name: "左前景旧义体零件堆", type: "object", size: [1.2, 0.8, 0.6], rotation: 0, ...worldToFloor(pilePos.x, pilePos.z) },
];
const characters = [
  { name: "宗馨薇", pose: "lying", h: TABLE.h, floorX: worldToFloor(tcx, tcz).x, floorY: worldToFloor(tcx, tcz).y, rotation: 0, lyingFace: "up", refLabel: "宗馨薇" },
  { name: "磨刀人A", pose: "standing", floorX: worldToFloor(xs - dw / 2 - 0.25, zs - 0.7).x, floorY: worldToFloor(xs - dw / 2 - 0.25, zs - 0.7).y, rotation: 180, refLabel: "磨刀人A" },
];
const fitted = {
  source: "用户口述空间关系 + 场景图像素复测拟合 v4（门宽/门高/台心拟合；卧榻/零件堆反投影；旧blockingLayout已作废）",
  cam: {
    pos: [+camX.toFixed(3), +camH.toFixed(3), +camZ.toFixed(3)],
    yawDeg: +yaw.toFixed(2),
    pitchDeg: +pitch.toFixed(2),
    fovDeg: +vfov.toFixed(2),
    aspect: 16 / 9,
    lookAt: [
      +(camX + Math.sin((yaw * Math.PI) / 180) * 5).toFixed(3),
      +(camH - Math.tan((pitch * Math.PI) / 180) * 5).toFixed(3),
      +(camZ - Math.cos((yaw * Math.PI) / 180) * 5).toFixed(3),
    ],
  },
  shutter: { x: +xs.toFixed(2), z: +zs.toFixed(2), w: +dw.toFixed(2), h: +dh.toFixed(2) },
  anchors,
  characters,
};
await fs.writeFile(OUT, JSON.stringify(fitted, null, 2));
console.log(`\n已写入 ${OUT}`);
