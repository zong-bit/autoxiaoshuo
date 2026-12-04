// 视锥盘点（用户 2026-10-25）——**只算几何，不判内容**：
//   按这一镜的机位（`cameraDef`），空间里的体量（`space.json` 的 boxes）有几个会真的出现在画面里、各占多大。
//
// 为什么要：提示词里写「过道两侧各三排台子」，可这一镜是正上方 50mm 特写——几何上就装不进去；
//   以前只能等预演渲出来、人眼发现（用户 2026-10-25：「文字有三排、画面里一排都没有」）。
//   这里在**拍板派生镜头表时算一次**，结果存进 `shots-<n>.json`，下游（写提示词 / 确认包）照抄，不每次重算。
//
// 口径（与 space.json / cameraDef 同一套）：
//   · 坐标 x 右、y 向里、z 上（米）；box = { name, center:[x,y,z], size:[全宽,全深,全高], rotZ }；
//   · 相机 = { pos, lookAt, lens }；传感器按水平 36mm，画幅比按 width/height；
//   · 「可见」＝这个盒子的投影与本帧画面有交集；`pct`＝投影矩形占画面的百分比（粗算，不做遮挡判断）。
//   · **遮挡**是另一件事，见文件末尾 `cameraOcclusionWarnings`（相机→人的射线先撞到谁）。
const SENSOR_W = 36; // mm（水平）

const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
const norm = (a) => { const n = Math.hypot(a[0], a[1], a[2]); return n > 1e-9 ? [a[0] / n, a[1] / n, a[2] / n] : null; };

// 相机基：forward（朝画面里）、right、up。正下方/正上方这类"与世界上方向平行"的机位要换一个参考上向量，否则叉积退化。
function cameraBasis(pos, lookAt) {
  const f = norm(sub(lookAt, pos));
  if (!f) return null;
  let worldUp = [0, 0, 1];
  if (Math.abs(dot(f, worldUp)) > 0.999) worldUp = [0, 1, 0];
  const r = norm(cross(f, worldUp));
  if (!r) return null;
  const u = norm(cross(r, f));
  return { f, r, u };
}

function boxCorners(box) {
  const c = (Array.isArray(box?.center) ? box.center : []).map(Number);
  const s = (Array.isArray(box?.size) ? box.size : []).map(Number);
  if (c.length !== 3 || s.length !== 3 || ![...c, ...s].every(Number.isFinite)) return [];
  const hx = Math.abs(s[0]) / 2; const hy = Math.abs(s[1]) / 2; const hz = Math.abs(s[2]) / 2;
  const a = (Number(box?.rotZ) || 0) * Math.PI / 180;
  const ca = Math.cos(a); const sa = Math.sin(a);
  const out = [];
  for (const dx of [-hx, hx]) for (const dy of [-hy, hy]) for (const dz of [-hz, hz]) {
    // 绕 Z 旋转（与 Blender 里 rotZ 同向）
    out.push([c[0] + dx * ca - dy * sa, c[1] + dx * sa + dy * ca, c[2] + dz]);
  }
  return out;
}

// 一镜的可见体量：[{ name, count, pct, near, far }]，按占画面从大到小。
//   **按名字前缀归组**（`停尸床/停尸台-左中` 与 `…-右前` 归成 `停尸床/停尸台 ×6`）：
//   这样"这一镜能看见几张台/几排货架"一眼能读出来，而不是被地面/墙面挤掉（用户 2026-10-25 的诉求就是"几排"）。
//   `near/far`＝这一类里离相机最近/最远的那一件（米）：远处那件投影很小、又暗，生成端最容易把它吞掉
//   （用户 2026-10-25：「会随机少一排，应该是里面那排太暗、太远」）——把距离摆出来，人/评审才好判断这一镜扛不扛得住。
export function shotVisibility(cameraDef, boxes, { width = 608, height = 352, max = 8, minPct = 1 } = {}) {
  const pos = (Array.isArray(cameraDef?.pos) ? cameraDef.pos : []).map(Number);
  const look = (Array.isArray(cameraDef?.lookAt) ? cameraDef.lookAt : []).map(Number);
  const lens = Number(cameraDef?.lens);
  if (pos.length !== 3 || look.length !== 3 || ![...pos, ...look].every(Number.isFinite) || !(lens > 0)) return [];
  const b = cameraBasis(pos, look);
  if (!b) return [];
  const aspect = (Number(width) || 608) / (Number(height) || 352);
  const tanH = (SENSOR_W / 2) / lens;      // 水平半角的正切
  const tanV = tanH / aspect;

  const per = [];
  for (const box of Array.isArray(boxes) ? boxes : []) {
    const corners = boxCorners(box);
    if (!corners.length) continue;
    let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity; let anyFront = false;
    for (const p of corners) {
      const d = sub(p, pos);
      const z = dot(d, b.f);
      if (z <= 0.05) continue;                 // 在相机后面/贴着相机：不算
      anyFront = true;
      const nx = dot(d, b.r) / (z * tanH);
      const ny = dot(d, b.u) / (z * tanV);
      if (nx < minX) minX = nx; if (nx > maxX) maxX = nx;
      if (ny < minY) minY = ny; if (ny > maxY) maxY = ny;
    }
    if (!anyFront) continue;
    if (maxX < -1 || minX > 1 || maxY < -1 || minY > 1) continue;   // 完全在画面外
    const w = (Math.min(maxX, 1) - Math.max(minX, -1)) / 2;          // 画面宽 = 2（NDC）
    const h = (Math.min(maxY, 1) - Math.max(minY, -1)) / 2;
    const pct = Math.round(Math.max(0, w) * Math.max(0, h) * 100);
    if (pct < minPct) continue;
    const c = (Array.isArray(box?.center) ? box.center : []).map(Number);
    const dist = (c.length === 3 && c.every(Number.isFinite)) ? Math.hypot(c[0] - pos[0], c[1] - pos[1], c[2] - pos[2]) : 0;
    per.push({ name: String(box?.name || "").trim() || "(未命名体量)", pct: Math.min(pct, 100), dist });
  }
  const familyOf = (name) => {
    const s = String(name || "").trim();
    const i = s.search(/[-－—]/);
    return (i > 0 ? s.slice(0, i) : s) || "(未命名体量)";
  };
  const groups = new Map();
  for (const x of per) {
    const key = familyOf(x.name);
    const cur = groups.get(key) || { name: key, count: 0, pct: 0, near: Infinity, far: 0 };
    cur.count += 1;
    cur.pct = Math.max(cur.pct, x.pct);
    if (x.dist > 0) { cur.near = Math.min(cur.near, x.dist); cur.far = Math.max(cur.far, x.dist); }
    groups.set(key, cur);
  }
  return [...groups.values()]
    .map((g) => ({
      ...g,
      near: Number.isFinite(g.near) ? Math.round(g.near * 10) / 10 : null,
      far: g.far ? Math.round(g.far * 10) / 10 : null,
    }))
    .sort((a, c) => c.pct - a.pct)
    .slice(0, Math.max(1, Number(max) || 8));
}

// 一行的统一写法（提示词 / 评审 / 确认包共用，免得三处各写一套）：`停尸床/停尸台×8(8%) 最近2.6m/最远13.1m`
export function visibleLine(list) {
  return (Array.isArray(list) ? list : []).map((x) => {
    const dist = Number(x?.count) > 1 && x?.far ? ` 最近${x.near}m/最远${x.far}m` : "";
    return `${x.name}${Number(x?.count) > 1 ? `×${x.count}` : ""}(${x.pct}%)${dist}`;
  }).join("、");
}

// 给提示词/确认包的一行话（没有就返回空串，不编）。同一类体量带"×N"。
export function visiblePhrase(cameraDef, boxes, opts) {
  const list = shotVisibility(cameraDef, boxes, opts);
  if (!list.length) return "";
  return visibleLine(list);
}

// ── 机位遮挡预检（用户 2026-11-03 定）──────────────────────────────────
// **渲染前**就用盒子算一遍：这个机位到某个人，中间先撞到谁。
// 为什么要：以前只有等 Blender 渲完、射线实测 `visibleRatio` 才知道人被挡（blenderLocal.actorVisibilityWarnings），
//   一轮白模渲染几分钟，挡了就得整轮重来。这里在派生镜头表时先用解析求交算一次，**提前把事实交给模型/人**。
// 只做几何、只报事实，**不改机位**（用户 2026-11-02：「程序只检测、不兜底」）。
// 口径对齐 StoryBlender 的 `_check_focus_objects_in_frame` + CinemaTraj 的遮挡代价：
//   相机→主体打射线，到主体之前先撞几何＝被挡；这里取 3 个采样点（头/胸/腰），按可见比例判。
const OCCLUSION_TOL = 0.05;   // 米：离主体这么近才撞到，算主体自身，不算遮挡
const NEAR_SKIP = 0.2;        // 米：贴着相机的体量不算（机位本来就可能贴着墙/门框）
const MIN_VISIBLE = 0.35;     // 可见采样点比例低于这个才报（≈ Blender 那边的 40% 口径）

// 世界口径的半尺寸（rotZ 90/270 时局部 X/Y 互换，与 space.json 一致）
function worldExtent(box) {
  const c = (Array.isArray(box?.center) ? box.center : []).map(Number);
  const s = (Array.isArray(box?.size) ? box.size : []).map(Number);
  if (c.length !== 3 || s.length !== 3 || ![...c, ...s].every(Number.isFinite)) return null;
  let hx = Math.abs(s[0]) / 2; let hy = Math.abs(s[1]) / 2;
  const rz = (((Number(box?.rotZ) || 0) % 360) + 360) % 360;
  if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
  return { name: String(box?.name || "").trim() || "(未命名体量)", c, h: [hx, hy, Math.abs(s[2]) / 2] };
}

// 射线（单位方向 d）与轴对齐盒的入射距离；不在 [near, far] 内撞到就返回 null。
function rayBoxT(o, d, c, h, near, far) {
  let t0 = near; let t1 = far;
  for (let i = 0; i < 3; i += 1) {
    const lo = c[i] - h[i]; const hi = c[i] + h[i];
    if (Math.abs(d[i]) < 1e-9) {
      if (o[i] < lo || o[i] > hi) return null;
      continue;
    }
    let ta = (lo - o[i]) / d[i]; let tb = (hi - o[i]) / d[i];
    if (ta > tb) { const t = ta; ta = tb; tb = t; }
    if (ta > t0) t0 = ta;
    if (tb < t1) t1 = tb;
    if (t0 > t1) return null;
  }
  return t0 > near && t0 < far ? t0 : null;
}

function insideExtent(p, e, shrink = 0) {
  return Math.abs(p[0] - e.c[0]) <= e.h[0] - shrink
    && Math.abs(p[1] - e.c[1]) <= e.h[1] - shrink
    && Math.abs(p[2] - e.c[2]) <= e.h[2] - shrink;
}

// 点到盒表面的距离（在盒内返回 0）
function surfaceDist(p, e) {
  const dx = Math.max(0, Math.abs(p[0] - e.c[0]) - e.h[0]);
  const dy = Math.max(0, Math.abs(p[1] - e.c[1]) - e.h[1]);
  const dz = Math.max(0, Math.abs(p[2] - e.c[2]) - e.h[2]);
  return Math.hypot(dx, dy, dz);
}

// **实心体量**（可挡人/挡机位的盒子）：地面/天花/顶面这些"平的、整面的"东西不算遮挡物
//   （它们在任何机位下都会"覆盖"整幅画面，算进去只会误报）。
//   门洞/窗洞这类**开口标记**也不算实体：它们是把墙挖开的那一块，见 openingExtents。
const OPENING_RE = /(洞|开口|opening)/i;
function solidExtents(boxes) {
  return (Array.isArray(boxes) ? boxes : [])
    .map(worldExtent)
    .filter((e) => e && !/地面|地板|天花|顶面|ceiling|floor|上人平台/i.test(e.name) && e.h[2] > 0.03)
    .filter((e) => !OPENING_RE.test(e.name));
}

// **开口**（门洞/窗洞）：space.json 里墙是一整块实体盒，开口另做一个小盒标出位置。
//   检查遮挡时"从开口里穿过去"不算被墙挡住（实障：站在门外的角色，室内每个机位都被
//   「出口门墙」判成可见 0%——因为墙盒没挖洞）。只认名字，不做任何场景特判。
function openingExtents(boxes) {
  return (Array.isArray(boxes) ? boxes : [])
    .map(worldExtent)
    .filter((e) => e && OPENING_RE.test(e.name));
}

// 某个点是否落在一个实心体量内部（返回体量名；不在任何体量里返回 null）。
//   机位求解（lib/cameraSolve.js）用它做硬约束：机位不许埋进家具/墙里。
export function solidAtPoint(point, boxes) {
  const p = (Array.isArray(point) ? point : []).map(Number);
  if (p.length !== 3 || !p.every(Number.isFinite)) return null;
  for (const e of solidExtents(boxes)) {
    if (insideExtent(p, e, -0.02)) return e.name;
  }
  return null;
}

// **机位到主体有几个采样点没被挡**（纯盒子射线；与 cameraOcclusionWarnings 同一套口径）。
//   subject：{ name, pos:[x,y,z] 脚下（或躺着的承载面）中心, height }。
//   返回 { ratio: 0..1, blockers: [{ name, count }] }——求解器用它判"机位到主体连线不被遮挡"。
export function subjectVisibility(cameraDef, subject, boxes, { samples = [0.95, 0.75, 0.5] } = {}) {
  const pos = (Array.isArray(cameraDef?.pos) ? cameraDef.pos : []).map(Number);
  const base = (Array.isArray(subject?.pos) ? subject.pos : []).map(Number);
  if (pos.length !== 3 || !pos.every(Number.isFinite)) return { ratio: 0, blockers: [] };
  if (base.length !== 3 || !base.every(Number.isFinite)) return { ratio: 0, blockers: [] };
  const hgt = Number(subject?.height) > 0 ? Number(subject.height) : 1.7;
  // **主体自己不算遮挡**（用户 2026-11-19 实障）：space.json 里若把人物名也做成了盒子，
  //   从机位打到主体身上的射线会先撞进"主体自己的体量"→ 可见 0%，整段机位全被判死。
  const selfName = String(subject?.name || "").trim();
  const solids = solidExtents(boxes).filter((e) => !selfName || e.name !== selfName);
  const openings = openingExtents(boxes);
  const pts = samples.map((f) => [base[0], base[1], base[2] + hgt * f]);
  let vis = 0;
  const blockers = new Map();
  for (const p of pts) {
    const raw = sub(p, pos);
    const len = Math.hypot(raw[0], raw[1], raw[2]);
    if (!(len > NEAR_SKIP + OCCLUSION_TOL)) { vis += 1; continue; }
    const d = [raw[0] / len, raw[1] / len, raw[2] / len];
    // 撞到的体量按距离排；命中点落在门洞/窗洞里就跳过去（墙盒没挖洞，射线仍会撞上）。
    const hits = [];
    for (const e of solids) {
      const t = rayBoxT(pos, d, e.c, e.h, NEAR_SKIP, len - OCCLUSION_TOL);
      if (t != null) hits.push({ t, name: e.name });
    }
    hits.sort((a, b) => a.t - b.t);
    let hit = null;
    for (const h of hits) {
      const at = [pos[0] + d[0] * h.t, pos[1] + d[1] * h.t, pos[2] + d[2] * h.t];
      if (openings.some((o) => insideExtent(at, o, -0.02))) continue;
      hit = h;
      break;
    }
    if (!hit) vis += 1;
    else blockers.set(hit.name, (blockers.get(hit.name) || 0) + 1);
  }
  return {
    ratio: pts.length ? vis / pts.length : 0,
    blockers: [...blockers.entries()].sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count })),
  };
}

// **相机→主体之间"挡住的体量"名单**（选择性透视 / 穿墙镜头用）。
//   用户 2026-11-19：电影里的"穿墙/剖面/透视"是合法表现手法，3D 预演可以把挡在前面的墙临时藏掉。
//   这里只算**几何上挡在机位与主体之间**的那些体量（名字去重，排除主体自己/地面天花/雾），
//   交给渲染端按镜隐藏；不是"随便藏一大堆"。
export function occludersBetween(cameraDef, subject, boxes, { samples = [0.95, 0.75, 0.5] } = {}) {
  const pos = (Array.isArray(cameraDef?.pos) ? cameraDef.pos : []).map(Number);
  const base = (Array.isArray(subject?.pos) ? subject.pos : []).map(Number);
  if (pos.length !== 3 || !pos.every(Number.isFinite)) return [];
  if (base.length !== 3 || !base.every(Number.isFinite)) return [];
  const hgt = Number(subject?.height) > 0 ? Number(subject.height) : 1.7;
  const selfName = String(subject?.name || "").trim();
  const solids = solidExtents(boxes).filter((e) => !selfName || e.name !== selfName);
  const openings = openingExtents(boxes);
  const names = new Set();
  for (const f of samples) {
    const p = [base[0], base[1], base[2] + hgt * f];
    const raw = sub(p, pos);
    const len = Math.hypot(raw[0], raw[1], raw[2]);
    if (!(len > NEAR_SKIP + OCCLUSION_TOL)) continue;
    const d = [raw[0] / len, raw[1] / len, raw[2] / len];
    for (const e of solids) {
      const t = rayBoxT(pos, d, e.c, e.h, NEAR_SKIP, len - OCCLUSION_TOL);
      if (t == null) continue;
      const at = [pos[0] + d[0] * t, pos[1] + d[1] * t, pos[2] + d[2] * t];
      if (openings.some((o) => insideExtent(at, o, -0.02))) continue;   // 从门洞里过去的不算挡
      names.add(e.name);
    }
  }
  return [...names];
}

// 某个点在**这一镜的画面里**吗（NDC 归一化后 ±margin 以内）。
//   margin=0.95 表示"稳稳在画幅内"；1.0 就是贴边。求解器用它核"主体在视锥内"。
export function pointInFrame(cameraDef, point, { width = 608, height = 352, margin = 0.95 } = {}) {
  const pos = (Array.isArray(cameraDef?.pos) ? cameraDef.pos : []).map(Number);
  const look = (Array.isArray(cameraDef?.lookAt) ? cameraDef.lookAt : []).map(Number);
  const lens = Number(cameraDef?.lens);
  const p = (Array.isArray(point) ? point : []).map(Number);
  if (pos.length !== 3 || look.length !== 3 || p.length !== 3) return { in: false, nx: 0, ny: 0, z: 0 };
  if (![...pos, ...look, ...p].every(Number.isFinite) || !(lens > 0)) return { in: false, nx: 0, ny: 0, z: 0 };
  const b = cameraBasis(pos, look);
  if (!b) return { in: false, nx: 0, ny: 0, z: 0 };
  const d = sub(p, pos);
  const z = dot(d, b.f);
  if (z <= 0.05) return { in: false, nx: 0, ny: 0, z };
  const aspect = (Number(width) || 608) / (Number(height) || 352);
  const tanH = (SENSOR_W / 2) / lens;
  const tanV = tanH / aspect;
  const nx = dot(d, b.r) / (z * tanH);
  const ny = dot(d, b.u) / (z * tanV);
  return { in: Math.abs(nx) <= margin && Math.abs(ny) <= margin, nx, ny, z };
}

// **房间可放机的范围**（地面 + 吊顶算出来的盒子）：镜头自检与"给分镜师的硬事实"共用一份口径
//   （免得提示词里的高度上限与闸门里的上限对不上——实测模型写到 z=2.80，闸门按吊顶 2.9−0.15 判"在房间外"而挡回）。
//   机位求解（cameraSolve）也用它把候选机位夹进房间，不另写一套。
export function roomLimitsOf(spaceBoxes) {
  const list = Array.isArray(spaceBoxes) ? spaceBoxes : [];
  const axisSpan = (b, ax) => {
    const c = Number(b?.center?.[ax]);
    const s = Number(b?.size?.[ax]);
    return Number.isFinite(c) && Number.isFinite(s) ? [c - s / 2, c + s / 2] : null;
  };
  let floor = null;
  for (const b of list) {
    const xs = axisSpan(b, 0); const ys = axisSpan(b, 1); const zs = axisSpan(b, 2);
    if (!xs || !ys || !zs) continue;
    const slab = zs[1] - zs[0] <= 0.2 && Math.abs(zs[0]) <= 0.3;
    if (!(/(地面|地板|地坪)/.test(String(b?.name || "")) || slab)) continue;
    const area = (xs[1] - xs[0]) * (ys[1] - ys[0]);
    if (!floor || area > floor.area) floor = { xs, ys, zs, area };
  }
  if (!floor) return null;
  const ceil = list.find((b) => /(天花|吊顶|顶棚|屋顶)/.test(String(b?.name || "")));
  const cz = ceil ? axisSpan(ceil, 2) : null;
  return {
    xMin: floor.xs[0], xMax: floor.xs[1], yMin: floor.ys[0], yMax: floor.ys[1],
    zMin: floor.zs[1],
    // 没有吊顶就按 3m 净高兜底（普通室内空间的上限；不是内容判断，只是防"飞到天上凑距离"）。
    zMax: cz ? cz[0] : floor.zs[1] + 3,
  };
}

// subjects：[{ name/occupant, pos:[x,y,z], height }]；pos 是脚下（或躺着的承载面）中心，height 是人形高度。
// 返回**给人看的事实行**（空数组＝这一镜没算出遮挡）。只报"大部分被挡/完全被挡"，不报轻微擦边。
export function cameraOcclusionWarnings(cameraDef, boxes, subjects, { maxReport = 6 } = {}) {
  const pos = (Array.isArray(cameraDef?.pos) ? cameraDef.pos : []).map(Number);
  if (pos.length !== 3 || !pos.every(Number.isFinite)) return [];
  const cam = String(cameraDef?.id || cameraDef?.name || "?");
  const solids = solidExtents(boxes);
  const out = [];
  // ① 机位自己：插进体量 / 贴在体量上（这两种渲出来是全黑或大片黑边）
  for (const e of solids) {
    if (insideExtent(pos, e, -0.02)) {
      out.push(`机位「${cam}」的 pos [${pos.join(", ")}] **落在「${e.name}」内部**——这一镜会全黑/被切掉，必须把机位挪出体量（或换一面墙）`);
      break;
    }
  }
  if (!out.length) {
    const near = solids.map((e) => ({ e, d: surfaceDist(pos, e) })).filter((x) => x.d < 0.2).sort((a, b) => a.d - b.d)[0];
    if (near) out.push(`机位「${cam}」离「${near.e.name}」只有 ${near.d.toFixed(2)}m——贴着体量拍，镜头/近裁面容易穿帮，建议挪开或缩短焦距`);
  }
  // ② 每个主体：相机→头/胸/腰三个点，看中间先撞到谁
  for (const s of Array.isArray(subjects) ? subjects : []) {
    const who = String(s?.name || s?.occupant || "").trim();
    if (!who) continue;
    const vis = subjectVisibility(cameraDef, { ...s, name: who }, boxes);
    if (vis.ratio < MIN_VISIBLE) {
      const by = vis.blockers.slice(0, 2)
        .map((x) => `「${x.name}」挡了 ${x.count}/3 个采样点`).join("、");
      out.push(`机位「${cam}」里角色「${who}」**只有 ${Math.round(vis.ratio * 100)}% 的采样点可见**${by ? `（${by}）` : ""}——先改机位/挪人，别等渲完才发现`);
    }
  }
  return out.slice(0, Math.max(1, Number(maxReport) || 6));
}
