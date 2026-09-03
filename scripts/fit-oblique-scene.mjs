// 斜视场景相机拟合 v2：场景图是斜视构图，旧布局把门摆在拆解台左前方且全按世界轴对齐。
// 用户空间关系（作废旧"人工确认"布局后由用户口述）：
//   - 门（卷帘门开口）与拆解台长边平行（门面 rotation 0，与台子同向）
//   - 从场景相机看过去，拆解台左沿与门开口右沿在同一视线上（"一条直线/对齐"）
//   - 磨刀人在门内左沿处，左半身被隔墙挡住
// 拟合参数：相机 [x, h, z, yaw, pitch, vfov] + 门位 [x_s, z_s]（平行关系由构造保证）。
// 屏幕目标（亲手像素复测，不再用旧标注）：开口四角 x12~36/y25~69、台面边、人偶落位。
import fs from "node:fs/promises";

const OUT = "W:/data/generated/previz-multiangle/fitted_layout.json";

// ---------- 世界布局（拆解台固定，门参与拟合，其余相对门/台摆放） ----------
const TABLE = { cx: 0, cz: 0.2, w: 1.8, d: 1.0, h: 0.85 }; // 长边沿 x（与门平行）
const SHUTTER = { w: 2.4, h: 2.15 }; // 卷帘门开口（宽2.4m×高2.15m），平面沿 x

// ---------- 相机投影（yaw+pitch 针孔） ----------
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

// ---------- Nelder-Mead ----------
function nelderMead(cost, x0, iterations = 6000, tolerance = 1e-9) {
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
const BOUNDS = [
  [-2.5, 3], // camX
  [1.6, 3.6], // camH
  [2.5, 8], // camZ
  [-25, 25], // yawDeg
  [4, 30], // pitchDeg
  [35, 58], // vfovDeg
  [-4.2, -0.8], // 门中心 x_s
  [-3, 0.5], // 门中心 z_s
];

// ---------- 拟合目标（屏幕%）：[世界点, 目标x, 目标y, 权重] ----------
function targets(params) {
  const [camX, camH, camZ, yaw, pitch, vfov, xs, zs] = params;
  const cam = { pos: [camX, camH, camZ], yawDeg: yaw, pitchDeg: pitch, vfovDeg: vfov };
  const T = [];
  const w2 = 1.2; // 门半宽
  // 卷帘门开口四角（重）
  T.push([[xs - w2, SHUTTER.h, zs], 12, 25, 3]);
  T.push([[xs + w2, SHUTTER.h, zs], 36, 25, 3]);
  T.push([[xs + w2, 0, zs], 36, 69, 3]);
  T.push([[xs - w2, 0, zs], 12, 69, 3]);
  // 拆解台台面（中心/远沿/近沿/左沿）
  const { cx, cz, w, d, h } = TABLE;
  T.push([[cx, h, cz], 50, 63.5, 2]);
  T.push([[cx, h, cz - d / 2], 50, 58, 1]);
  T.push([[cx, h, cz + d / 2], 50, 71.5, 1]);
  T.push([[cx - w / 2, h, cz], 40.5, 65, 1]);
  // 磨刀人脚（门开口左沿内侧，半身遮挡位）
  T.push([[xs - 1.45, 0, zs - 0.7], 15, 62, 1]);
  // 右侧卧榻中心
  T.push([[2.0, 0.25, 1.5], 82, 50, 0.5]);
  // 左前景零件堆
  T.push([[-1.15, 0.3, 0.8], 27, 80, 0.5]);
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

const INIT = [0.3, 2.6, 4.9, 0, 15, 44, -2.2, -1.0];
const { params, cost } = nelderMead(costOf, INIT);
const [camX, camH, camZ, yaw, pitch, vfov, xs, zs] = params.map((v, i) => clamp(v, BOUNDS[i][0], BOUNDS[i][1]));

console.log("== 拟合结果 ==");
console.log(`cost=${cost.toFixed(2)} (加权屏幕百分比平方和)`);
console.log(`相机: pos(${camX.toFixed(2)}, ${camH.toFixed(2)}, ${camZ.toFixed(2)}) yaw=${yaw.toFixed(1)}° pitch=${pitch.toFixed(1)}° vfov=${vfov.toFixed(1)}°`);
console.log(`门(卷帘门)中心: (${xs.toFixed(2)}, ${zs.toFixed(2)}) 宽${SHUTTER.w}m 高${SHUTTER.h}m`);

// 逐项残差报告
const { cam, T } = targets(params);
console.log("\n== 逐目标残差 ==");
for (const [wp, tx, ty, wgt] of T) {
  const p = project(cam, wp);
  const tag = `(${wp.map((v) => v.toFixed(1)).join(",")})`;
  console.log(`  ${tag} → 屏幕(${p.x.toFixed(1)},${p.y.toFixed(1)}) 目标(${tx},${ty}) Δ(${(p.x - tx).toFixed(1)},${(p.y - ty).toFixed(1)}) w${wgt}`);
}

// ---------- 导出修正布局（白膜用） ----------
const worldToFloor = (wx, wz) => ({ x: +(((wx + 5) / 10) * 100).toFixed(1), y: +(((5 - wz) / 10) * 100).toFixed(1) });
const anchors = [
  { name: "中央拆解台", type: "table", size: [1.8, 1, 0.85], rotation: 0, ...worldToFloor(TABLE.cx, TABLE.cz) },
  { name: "内间卷帘门开口", type: "door", size: [SHUTTER.w, 0.2, SHUTTER.h], rotation: 0, ...worldToFloor(xs, zs) },
  { name: "内间铺板隔墙(左)", type: "wall", size: [ +((-5 - (xs - 1.2))).toFixed(2), 0.2, 2.4 ], rotation: 0, ...worldToFloor(( -5 + (xs - 1.2)) / 2, zs) },
  { name: "内间铺板隔墙(右)", type: "wall", size: [ +(4 - (xs + 1.2)).toFixed(2), 0.2, 2.4 ], rotation: 0, ...worldToFloor((xs + 1.2 + 4) / 2, zs) },
  { name: "内间磨刀台", type: "table", size: [1.2, 0.6, 0.9], rotation: 0, ...worldToFloor(xs - 1.7, zs - 1.3) },
  { name: "内间铁床", type: "bed", size: [2, 1, 0.5], rotation: 90, ...worldToFloor(xs + 0.5, zs - 1.6) },
  { name: "右侧卧榻", type: "bed", size: [2, 1, 0.5], rotation: 90, ...worldToFloor(2.0, 1.5) },
  { name: "左前景旧义体零件堆", type: "object", size: [1.2, 0.8, 0.6], rotation: 0, ...worldToFloor(-1.15, 0.8) },
];
const characters = [
  { name: "宗馨薇", pose: "lying", h: 0.85, floorX: worldToFloor(TABLE.cx, TABLE.cz).x, floorY: worldToFloor(TABLE.cx, TABLE.cz).y, rotation: 0, lyingFace: "up", refLabel: "宗馨薇" },
  { name: "磨刀人A", pose: "standing", floorX: worldToFloor(xs - 1.45, zs - 0.7).x, floorY: worldToFloor(xs - 1.45, zs - 0.7).y, rotation: 0, refLabel: "磨刀人A" },
];
const fitted = {
  source: "用户口述空间关系 + 场景图像素复测拟合（旧blockingLayout已作废）",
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
  shutter: { x: +xs.toFixed(2), z: +zs.toFixed(2), w: SHUTTER.w, h: SHUTTER.h },
  anchors,
  characters,
};
await fs.writeFile(OUT, JSON.stringify(fitted, null, 2));
console.log(`\n已写入 ${OUT}`);
