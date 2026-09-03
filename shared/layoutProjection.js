// 布局投影：3D 世界（地板）是唯一事实源，画面坐标（screen）由"名义相机"透视投影得到。
//
// 名义相机 = 场景底图的假定拍摄机位（斜视角定场镜头）。3D 编辑器默认相机与它对齐，
// 因此：场景图上家具/门窗在哪，3D 白膜从默认视角看就在哪——"环境图斜着放，3D 也斜着放"。
// 透视特性与照片一致：近处拉伸、深处压缩、远处横向向中心收敛（这正是场景图的几何特征，
// 线性映射做不到，所以 2D 图和 3D 白膜对不上）。
//
// 相机参数经数学验证：地板全域（floor 0-100）投影都在画面 0-100 内（深处/近处/四角均不出画），
// 画面全域反投影都有地面交点（地平线在画面外上方），编辑器拖拽无死区。
//
// 前后端共享同一份实现，保证 2D 标注、3D 白膜、位置图合成提示词描述的永远是同一个空间。

export const PROJ_GROUND = 10;
export const PROJ_MODE = "nominal";

// 名义相机：位置 (0, 8.5, 9.5)，看向地板 (0, 0, 0.8)（floorY≈42），fov 42，16:9。
// 俯角 atan(8.5/8.7)≈44.3° 的定场机位。
// 注意：这只是一个"兜底假定机位"，与每张 AI 生成场景图的真实透视并不对应——
// 每场景真实相机由 shared/cameraFit.js 用场景实测特征（门洞+视平线）拟合，存在 layout.cam。
export const NOMINAL_CAM = {
  pos: [0, 8.5, 9.5],
  lookAt: [0, 0, 0.8],
  fov: 42,
  aspect: 16 / 9,
};

// ── 每场景拟合相机（layout.cam）──────────────────────────────────
// { pos:[x,y,z], pitchDeg, fovDeg, aspect }：cameraFit.fitSceneCamera 的产出。
// pitch=下俯角（0=平视），相机朝 -z（画面深处），无横滚。布局带 cam 时全部投影
// 用它（2D 标注、3D 白膜、编辑器往返、朝向换算共用一个相机 → 2D/3D 对应是数学事实）。
export function layoutCamSpec(layout) {
  const cam = layout?.cam;
  if (!cam || !Array.isArray(cam.pos) || cam.pos.length !== 3) return null;
  const pos = cam.pos.map(Number);
  if (!pos.every(Number.isFinite)) return null;
  const pitch = Number(cam.pitchDeg);
  const fov = Number(cam.fovDeg);
  if (!Number.isFinite(pitch) || pitch < -30 || pitch > 75) return null;
  if (!Number.isFinite(fov) || fov < 20 || fov > 100) return null;
  const aspect = Number(cam.aspect);
  const rad = (pitch * Math.PI) / 180;
  return {
    pos,
    lookAt: [pos[0], pos[1] - Math.sin(rad), pos[2] - Math.cos(rad)],
    fov,
    aspect: Number.isFinite(aspect) && aspect > 0.5 && aspect < 3 ? aspect : 16 / 9,
  };
}

// 相机基（f=前向, r=右向, u=上向）与半画幅（针孔模型）。
// 构造与 three 的 lookAt 完全一致（zAxis=eye-target, xAxis=normalize(cross(up,zAxis)),
// yAxis=cross(zAxis,xAxis)），保证手写投影 == three 渲染管线投影。
function vecSub(a, b) { return [a[0] - b[0], a[1] - b[1], a[2] - b[2]]; }
function vecCross(a, b) {
  return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}
function vecNorm(a) {
  const len = Math.hypot(a[0], a[1], a[2]);
  return [a[0] / len, a[1] / len, a[2] / len];
}

export function makeProjector(spec) {
  const pos = spec.pos;
  const CAM_Z = vecNorm(vecSub(spec.pos, spec.lookAt));
  const CAM_R = vecNorm(vecCross([0, 1, 0], CAM_Z));
  const CAM_U = vecCross(CAM_Z, CAM_R);
  const CAM_F = [-CAM_Z[0], -CAM_Z[1], -CAM_Z[2]];
  const HALF_H = Math.tan(((spec.fov / 2) * Math.PI) / 180);
  const HALF_W = HALF_H * spec.aspect;

  function projectWorld(w) {
    const vx = w.x - pos[0];
    const vy = w.y - pos[1];
    const vz = w.z - pos[2];
    const camZ = vx * CAM_F[0] + vy * CAM_F[1] + vz * CAM_F[2];
    if (camZ <= 0.001) return null;
    const camX = vx * CAM_R[0] + vy * CAM_R[1] + vz * CAM_R[2];
    const camY = vx * CAM_U[0] + vy * CAM_U[1] + vz * CAM_U[2];
    return {
      x: Math.round(Math.min(100, Math.max(0, ((camX / camZ / HALF_W + 1) * 50)))),
      y: Math.round(Math.min(100, Math.max(0, ((1 - camY / camZ / HALF_H) * 50)))),
    };
  }

  function floorToScreen(fx, fy, h = 0) {
    const p = projectWorld(floorToWorld(fx, fy, h));
    return p || { x: 50, y: 0 };
  }

  function screenToFloorAtHeight(sx, sy, h = 0) {
    const ndcX = clampPercent(sx) / 50 - 1;
    const ndcY = 1 - clampPercent(sy) / 50;
    const dirX = ndcX * HALF_W;
    const dirY = ndcY * HALF_H;
    const dirWy = dirY * CAM_U[1] + CAM_F[1];
    const dirWz = dirY * CAM_U[2] + CAM_F[2];
    if (dirWy >= -0.0001) return { x: clampPercent(sx), y: 100 };
    const t = (h - pos[1]) / dirWy;
    if (t <= 0) return { x: clampPercent(sx), y: 100 };
    const px = t * dirX + pos[0];
    const pz = t * dirWz + pos[2];
    const floor = worldToFloor(px, pz);
    return {
      x: Math.round(clampPercent(floor.x)),
      y: Math.round(clampPercent(floor.y)),
    };
  }

  // 屏幕坐标 → 世界坐标（h 高度平面交点），不钳制到布局域：
  // 门内深处/近角的真实反投影在布局地板域外（门后房间等），钳制会让 floor→屏幕往返断链
  // （渲染时人偶跑位）。白膜渲染用它从屏幕坐标直接定人偶世界位置。
  function screenToWorldAtHeight(sx, sy, h = 0) {
    const ndcX = clampPercent(sx) / 50 - 1;
    const ndcY = 1 - clampPercent(sy) / 50;
    const dirX = ndcX * HALF_W;
    const dirY = ndcY * HALF_H;
    const dirWy = dirY * CAM_U[1] + CAM_F[1];
    const dirWz = dirY * CAM_U[2] + CAM_F[2];
    if (dirWy >= -0.0001) return null;
    const t = (h - pos[1]) / dirWy;
    if (t <= 0) return null;
    // yaw=0 模型下 CAM_R=[1,0,0]、CAM_U/F 的 x 分量为 0，世界 x 方向就是 dirX
    return { x: t * dirX + pos[0], y: h, z: t * dirWz + pos[2] };
  }

  // 朝向：把俯视罗盘角投影成该位置的画面朝向角（0=朝画面上方, 90=右, 180=下, 270=左）。
  // 用朝向向量两端点的屏幕投影求角——透视收敛（近处横向拉伸）自动进结果，
  // 不再是"俯视角≈画面角"的恒等近似（恒等只在画面中心附近成立，边缘会错 10°+）。
  function projectRotationAt(fx, fy, floorRotation) {
    const radNorm = ((((floorRotation % 360) + 360) % 360) * Math.PI) / 180;
    const dir = [Math.sin(radNorm), 0, -Math.cos(radNorm)];
    const w0 = floorToWorld(fx, fy, 0);
    const w1 = { x: w0.x + dir[0] * 0.4, y: 0, z: w0.z + dir[2] * 0.4 };
    const p0 = projectWorld(w0);
    const p1 = projectWorld(w1);
    if (!p0 || !p1 || (p1.x === p0.x && p1.y === p0.y)) return floorRotation;
    const dx = p1.x - p0.x;
    const dy = p1.y - p0.y;
    const angle = (Math.atan2(dx, -dy) * 180) / Math.PI;
    return Math.round(((angle % 360) + 360) % 360);
  }

  // 屏幕朝向角 → 世界俯仰朝向角（screenRotation 的逆运算）：
  // 取人物位置与"屏幕朝向前方 6% 处"两点反投影到世界，方向向量 atan2 出世界罗盘角。
  // screenFirst 布局的人物世界朝向用它推导——直接拿屏幕角当世界角在斜视/边缘位置会歪 10°+。
  function screenRotationAt(sx, sy, screenRotation) {
    const rad = ((((screenRotation % 360) + 360) % 360) * Math.PI) / 180;
    const w0 = screenToWorldAtHeight(sx, sy, 0);
    const w1 = screenToWorldAtHeight(
      clampPercent(sx + Math.sin(rad) * 6),
      clampPercent(sy - Math.cos(rad) * 6),
      0,
    );
    if (!w0 || !w1) return Math.round(screenRotation);
    const dx = w1.x - w0.x;
    const dz = w1.z - w0.z;
    if (Math.hypot(dx, dz) < 1e-4) return Math.round(screenRotation);
    const angle = (Math.atan2(dx, -dz) * 180) / Math.PI;
    return Math.round(((angle % 360) + 360) % 360);
  }

  function horizonY() {
    const fl = Math.hypot(CAM_F[0], CAM_F[2]);
    if (fl < 1e-6) return 0;
    const H = [CAM_F[0] / fl, 0, CAM_F[2] / fl];
    const up = H[0] * CAM_U[0] + H[1] * CAM_U[1] + H[2] * CAM_U[2];
    const depth = H[0] * CAM_F[0] + H[1] * CAM_F[1] + H[2] * CAM_F[2];
    const ndcY = up / depth / HALF_H;
    return Math.round((1 - ndcY) * 50 * 10) / 10;
  }

  return {
    spec,
    floorToScreen,
    screenToFloorAtHeight,
    screenToFloor: (sx, sy) => screenToFloorAtHeight(sx, sy, 0),
    screenToWorldAtHeight,
    projectRotationAt,
    screenRotationAt,
    horizonY,
  };
}

export const NOMINAL_PROJECTOR = makeProjector(NOMINAL_CAM);

export function projectorFor(layout) {
  const spec = layoutCamSpec(layout);
  return spec ? makeProjector(spec) : NOMINAL_PROJECTOR;
}

function clampPercent(value, fallback = 50) {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(100, Math.max(0, num));
}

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

// ── 兼容导出：未带 layout.cam 的旧调用路径继续走名义相机（行为不变）。
// 新代码应使用 projectorFor(layout) 拿到投影器对象（布局带 cam 时自动用每场景拟合相机）。
export function floorToScreen(fx, fy, h = 0) {
  return NOMINAL_PROJECTOR.floorToScreen(fx, fy, h);
}

export function screenToFloorAtHeight(sx, sy, h = 0) {
  return NOMINAL_PROJECTOR.screenToFloorAtHeight(sx, sy, h);
}

export function screenToFloor(sx, sy) {
  return NOMINAL_PROJECTOR.screenToFloorAtHeight(sx, sy, 0);
}

// 朝向：无相机上下文时的兜底＝恒等（0=朝深处≈画面上方，90=朝右，180=朝近处，270=朝左）。
// 布局带 cam 时请用 projectorFor(layout).projectRotationAt(fx, fy, rotation) 精确换算。
export function projectRotation(floorRotation) {
  return floorRotation;
}

export function depthFromFloorY(floorY) {
  if (floorY < 34) return "foreground";
  if (floorY < 67) return "midground";
  return "background";
}

function migrateEntry(item) {
  if (!item || typeof item !== "object") return item;
  const next = { ...item };
  const hasScreenX = Number.isFinite(Number(item.x));
  const hasScreenY = Number.isFinite(Number(item.y));
  // 躺在家具上的人物（h>0）标记画在台面高度：反投影/回投都用同一高度，往返才不漂移
  const hRaw = Number(item?.h);
  const h = Number.isFinite(hRaw) ? Math.min(5, Math.max(0, hRaw)) : 0;
  // 旧映射（透视 v1 / affine）数据以画面坐标为锚重推俯视坐标：
  // 图面标记位置不动（已确认位置图的图面内容不变），3D 摆位按名义相机反投影归一——
  // 深度/横向经过透视换算后，3D 默认视角下的视觉位置与图面一致。
  if (hasScreenX && hasScreenY) {
    const derived = screenToFloorAtHeight(item.x, item.y, h);
    next.floorX = derived.x;
    next.floorY = derived.y;
  } else {
    if (Number.isFinite(Number(next.floorX))) next.floorX = Math.round(clampPercent(next.floorX));
    if (Number.isFinite(Number(next.floorY))) next.floorY = Math.round(clampPercent(next.floorY));
  }
  if (Number.isFinite(Number(next.floorX)) && Number.isFinite(Number(next.floorY))) {
    const projected = floorToScreen(next.floorX, next.floorY, h);
    next.x = projected.x;
    next.y = projected.y;
  }
  return next;
}

// 旧投影存量布局迁移（幂等，新管线数据带 proj="nominal" 标记直接跳过）：
// 以画面坐标为锚重推俯视坐标，保证已确认位置图的图面内容与 2D/3D 标注在新映射下依旧一致。
export function migrateLayoutProjection(layout) {
  if (!layout || typeof layout !== "object" || Array.isArray(layout)) return layout;
  if (layout.proj === PROJ_MODE) return layout;
  return {
    ...layout,
    characters: Array.isArray(layout.characters) ? layout.characters.map(migrateEntry) : layout.characters,
    anchors: Array.isArray(layout.anchors) ? layout.anchors.map(migrateEntry) : layout.anchors,
    proj: PROJ_MODE,
  };
}
