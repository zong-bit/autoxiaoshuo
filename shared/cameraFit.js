// 场景相机拟合：把"布局已知的世界几何（门洞）+ 场景图实测屏幕位置"拟合成该场景的真实相机。
// 相机模型与 layoutProjection 一致（针孔、yaw=0 朝 -z、roll=0、俯仰 pitch），但参数逐场景拟合：
//   [camX, camH(高度), camZ(距场景中心的水平距离), pitch(下俯角°), fov(垂直视场°)]
// 拟合完成后 2D 标注 / 3D 白膜 / 提示词坐标全部用同一相机 → 对应关系是数学事实，不是名义猜测。
//
// 约束源：门洞四角（世界坐标由布局锚点确定）+ 视平线（平行线消失点高度，只约束 pitch×fov）。

export const PROJ_GROUND = 10;

export function floorToWorld(fx, fy, h = 0) {
  return {
    x: (fx / 100) * PROJ_GROUND - PROJ_GROUND / 2,
    y: h,
    z: PROJ_GROUND / 2 - (fy / 100) * PROJ_GROUND,
  };
}

export function worldToFloor(wx, wz) {
  return {
    x: ((wx + PROJ_GROUND / 2) / PROJ_GROUND) * 100,
    y: ((PROJ_GROUND / 2 - wz) / PROJ_GROUND) * 100,
  };
}

function camBasis(pitchDeg) {
  const p = (pitchDeg * Math.PI) / 180;
  // 前向（朝 -z 且下俯）、右向、上向，与 three lookAt 约定同构
  const f = [0, -Math.sin(p), -Math.cos(p)];
  const r = [1, 0, 0];
  const u = [0, Math.cos(p), -Math.sin(p)];
  return { f, r, u };
}

export function projectWorld(cam, point) {
  const { f, r, u } = camBasis(cam.pitchDeg);
  const vx = point.x - cam.pos[0];
  const vy = point.y - cam.pos[1];
  const vz = point.z - cam.pos[2];
  const depth = vx * f[0] + vy * f[1] + vz * f[2];
  if (depth <= 0.001) return { x: 50, y: 0, behind: true };
  const px = (vx * r[0] + vy * r[1] + vz * r[2]) / depth;
  const py = (vx * u[0] + vy * u[1] + vz * u[2]) / depth;
  const halfH = Math.tan(((cam.fovDeg / 2) * Math.PI) / 180);
  const halfW = halfH * cam.aspect;
  const ndcX = px / halfW;
  const ndcY = py / halfH;
  return { x: (ndcX + 1) * 50, y: (1 - ndcY) * 50 };
}

export function horizonScreenY(cam) {
  const halfH = Math.tan(((cam.fovDeg / 2) * Math.PI) / 180);
  const ndcY = Math.tan((cam.pitchDeg * Math.PI) / 180) / halfH;
  return (1 - ndcY) * 50;
}

// 画面百分比 → 地板坐标：视线与高度 h 水平面求交（与 layoutProjection.screenToFloorAtHeight 同构）
export function screenToFloorAtHeightCam(cam, sx, sy, h = 0) {
  const { f, r, u } = camBasis(cam.pitchDeg);
  const halfH = Math.tan(((cam.fovDeg / 2) * Math.PI) / 180);
  const halfW = halfH * cam.aspect;
  const ndcX = sx / 50 - 1;
  const ndcY = 1 - sy / 50;
  const dirX = ndcX * halfW;
  const dirY = ndcY * halfH;
  const dir = [
    dirX * r[0] + dirY * u[0] + f[0],
    dirX * r[1] + dirY * u[1] + f[1],
    dirX * r[2] + dirY * u[2] + f[2],
  ];
  if (dir[1] >= -0.0001) return { x: sx, y: 100 };
  const t = (h - cam.pos[1]) / dir[1];
  if (t <= 0) return { x: sx, y: 100 };
  const floor = worldToFloor(cam.pos[0] + t * dir[0], cam.pos[2] + t * dir[2]);
  return {
    x: Math.min(100, Math.max(0, floor.x)),
    y: Math.min(100, Math.max(0, floor.y)),
  };
}

// ---------- Nelder-Mead（无依赖小型优化器） ----------
function nelderMead(cost, x0, { iterations = 4000, tolerance = 1e-7 } = {}) {
  const n = x0.length;
  const scale = x0.map((v) => Math.abs(v) || 1);
  const simplex = [x0.slice()];
  for (let i = 0; i < n; i += 1) {
    const point = x0.slice();
    point[i] += scale[i] * 0.12;
    simplex.push(point);
  }
  let values = simplex.map(cost);
  for (let iter = 0; iter < iterations; iter += 1) {
    const order = simplex.map((_, i) => i).sort((a, b) => values[a] - values[b]);
    const sorted = order.map((i) => simplex[i]);
    const sortedValues = order.map((i) => values[i]);
    if (Math.abs(sortedValues[n] - sortedValues[0]) < tolerance) break;
    const centroid = new Array(n).fill(0);
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) centroid[j] += sorted[i][j];
    }
    for (let j = 0; j < n; j += 1) centroid[j] /= n;
    const worst = sorted[n];
    const reflect = centroid.map((c, j) => c + (c - worst[j]));
    const reflectValue = cost(reflect);
    if (reflectValue < sortedValues[0]) {
      const expand = centroid.map((c, j) => c + 2 * (c - worst[j]));
      const expandValue = cost(expand);
      simplex[order[n]] = expandValue < reflectValue ? expand : reflect;
      values[order[n]] = Math.min(expandValue, reflectValue);
    } else if (reflectValue < sortedValues[n - 1]) {
      simplex[order[n]] = reflect;
      values[order[n]] = reflectValue;
    } else {
      const contract = centroid.map((c, j) => c + 0.5 * (worst[j] - c));
      const contractValue = cost(contract);
      if (contractValue < sortedValues[n]) {
        simplex[order[n]] = contract;
        values[order[n]] = contractValue;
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

const PARAM_BOUNDS = [
  [-6, 6], // camX
  [0.4, 12], // camH
  [5, 40], // camZ（下限5：相机离门太近是退化解——鱼眼贴门拍出的是门角贴合但地板全出画的荒谬相机）
  [-10, 60], // pitchDeg
  [25, 70], // fovDeg（上限70：常规镜头视场，>70 的鱼眼不是定场机位）
  [0.7, 1.4], // doorW（门宽：标准单人门 0.8-1.1m，工业门上限 1.4m；门宽与偏航强耦合 w·sin(yaw)=柱深差，不约束会拟出"超宽门+极端偏航"的退化解）
  [-80, 80], // doorYaw（门面偏航角°：斜构图下门不正对相机，门在布局里的朝向由拟合给出）
];

function paramsToCam(params, aspect) {
  return {
    pos: [params[0], params[1], params[2]],
    pitchDeg: params[3],
    fovDeg: params[4],
    aspect,
  };
}

// 拟合入口：门洞世界几何（布局锚点）+ 实测屏幕四角 + 视平线 → 相机
// 门高是唯一硬尺寸锚（标准门高），门宽/门朝向参与拟合吸收场景画的偏差；门位置用布局锚点。
// bl/br 是近侧/远侧门柱底（斜构图下两者 y 不同），tl/tr 对应柱顶。
export function fitSceneCamera({
  doorWorld, // { x, z, width, height } width 为初值；x/z 为门中心
  doorScreen, // { bl:[x,y], br:[x,y], tl:[x,y], tr:[x,y] } 近侧柱底/远侧柱底/近侧柱顶/远侧柱顶（屏幕百分比）
  horizonY = null, // 视平线 y（可选）
  floorEdge = null, // { fx, fy, sy }：远处墙脚等地板边缘观测——深处地板线钉死 pitch×camH×fov 组合（可选）
  aspect,
  initial = null,
}) {
  const { x, z, height } = doorWorld;
  const width0 = doorWorld.width || 1.2;
  const cost = (params) => {
    for (let i = 0; i < params.length; i += 1) {
      if (params[i] < PARAM_BOUNDS[i][0] || params[i] > PARAM_BOUNDS[i][1]) return 1e9;
    }
    const cam = paramsToCam(params, aspect);
    const w = params[5];
    const a = (params[6] * Math.PI) / 180;
    const dx = (w / 2) * Math.cos(a);
    const dz = (w / 2) * Math.sin(a);
    const corners = [
      { world: { x: x - dx, y: 0, z: z - dz }, screen: doorScreen.bl },
      { world: { x: x + dx, y: 0, z: z + dz }, screen: doorScreen.br },
      { world: { x: x - dx, y: height, z: z - dz }, screen: doorScreen.tl },
      { world: { x: x + dx, y: height, z: z + dz }, screen: doorScreen.tr },
    ];
    let error = 0;
    for (const c of corners) {
      const p = projectWorld(cam, c.world);
      error += (p.x - c.screen[0]) ** 2 + (p.y - c.screen[1]) ** 2;
    }
    // 地板核心区覆盖正则：人物活动区（floor 20-80 × 30-90）投影严重出画 = 相机退化解
    // （贴门鱼眼/极端偏航都能贴住门角但把地板扔出画）。容忍 8% 内的边缘出画（门角是硬观测优先）。
    for (let fx = 20; fx <= 80; fx += 15) {
      for (let fy = 30; fy <= 90; fy += 15) {
        const p = projectWorld(cam, floorToWorld(fx, fy, 0));
        const off = Math.max(-p.x, p.x - 100, -p.y, p.y - 100, 0);
        if (off > 8) error += 0.5 * off * off;
      }
    }
    if (floorEdge && Number.isFinite(Number(floorEdge.sy))) {
      const p = projectWorld(cam, floorToWorld(floorEdge.fx ?? 80, floorEdge.fy ?? 100, 0));
      error += (p.y - floorEdge.sy) ** 2;
    }
    if (horizonY != null) {
      error += 4 * (horizonScreenY(cam) - horizonY) ** 2;
    }
    return error;
  };
  // 多起点拟合：斜构图的代价地形多峰（"近平视+正视门"与"俯视+斜门"都是局部极小），
  // 单起点易收敛到错误盆地。对 pitch/yaw/camH/fov 网格采样起点，各跑一次取全局最优。
  const starts = [];
  for (const pitch of [-2, 4, 10, 18, 28]) {
    for (const yaw of [-60, -40, -25, -12, 0, 12, 25, 40, 60]) {
      for (const camH of [0.8, 2.5, 5]) {
        starts.push([0, camH, 9, pitch, 40, width0, yaw]);
      }
    }
  }
  starts.push([0, 0.8, 9, 1, 45, width0, 0]);
  let best = null;
  for (const x0 of starts) {
    const r = nelderMead(cost, x0);
    if (!best || r.cost < best.cost) best = r;
  }
  const result = best;
  const cam = paramsToCam(result.params, aspect);
  const w = result.params[5];
  const a = (result.params[6] * Math.PI) / 180;
  const dx = (w / 2) * Math.cos(a);
  const dz = (w / 2) * Math.sin(a);
  const corners = [
    { world: { x: x - dx, y: 0, z: z - dz }, screen: doorScreen.bl },
    { world: { x: x + dx, y: 0, z: z + dz }, screen: doorScreen.br },
    { world: { x: x - dx, y: height, z: z - dz }, screen: doorScreen.tl },
    { world: { x: x + dx, y: height, z: z + dz }, screen: doorScreen.tr },
  ];
  const residuals = corners.map((c) => {
    const p = projectWorld(cam, c.world);
    return { corner: c.screen, fitted: [Math.round(p.x * 10) / 10, Math.round(p.y * 10) / 10] };
  });
  return {
    cam,
    pos: cam.pos,
    pitchDeg: Math.round(cam.pitchDeg * 10) / 10,
    fovDeg: Math.round(cam.fovDeg * 10) / 10,
    aspect,
    doorWidth: Math.round(w * 100) / 100,
    doorYawDeg: Math.round(result.params[6] * 10) / 10,
    horizonY: Math.round(horizonScreenY(cam) * 10) / 10,
    cost: Math.round(result.cost * 1000) / 1000,
    residuals,
  };
}

// 拟合相机的地板→屏幕投影（floor 百分比坐标）
export function makeLayoutCam(cam) {
  return {
    cam,
    floorToScreen(fx, fy, h = 0) {
      const p = projectWorld(cam, floorToWorld(fx, fy, h));
      return {
        x: Math.round(Math.min(100, Math.max(0, p.x))),
        y: Math.round(Math.min(100, Math.max(0, p.y))),
      };
    },
    screenToFloorAtHeight(sx, sy, h = 0) {
      const p = screenToFloorAtHeightCam(cam, sx, sy, h);
      return { x: Math.round(p.x), y: Math.round(p.y) };
    },
    screenToFloor(sx, sy) {
      return this.screenToFloorAtHeight(sx, sy, 0);
    },
  };
}
