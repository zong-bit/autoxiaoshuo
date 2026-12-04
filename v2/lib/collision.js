// 白模碰撞体积（用户 2026-11-29 定：「白膜人物要有碰撞体积，家具/墙也要有建筑体积」）。
//
// 为什么单独一份：走位、动作、机位、白模渲染都要按**同一套体积**判断"这里能不能站、这条线能不能走"。
//   以前各处各写一份"盒子 + 半身宽"，口径容易漂（同一张停尸床在走位里是障碍、在白模里不是）。
//
// 口径（与 previsShots.solidBoxes / blockingCheck.normBox 一致）：
//   · space.json 的 boxes：center 是**体量中心**，size 是**全长**；rotZ 90/270 交换水平长短边；
//   · 地面（z≈0）给房间边界；天花板/顶棚/吊顶不参与（人不会撞到头顶的灯）；
//   · 门/门洞/窗/通道是**可穿过的开口**，不算实体（贴着门站、从门里走进来都合法）；
//   · 人是一个**胶囊**：水平半径 + 按姿势的高度（站/坐/蹲/跪/躺）。
//
// 铁律：只做几何事实（能不能站/能不能直线走/绕行折线），不判剧情、不替 agent 选位置。
import fs from "node:fs/promises";
import { readState } from "./state.js";

// 人半宽：与 blockingCheck.BODY_HALF / cameraSolve.WALL_MARGIN 同一口径（0.25m）。
//   走路校验用 0.20m（肩部允许擦过 5cm，不然 0.8m 宽的床间通道会全被判死）。
export const BODY_RADIUS = 0.25;
export const WALK_RADIUS = 0.2;
// 姿势 → 身体高度（米）。走路校验只用站姿；藏身/躺姿不参与"路径穿越"。
export const POSE_HEIGHT = { stand: 1.7, sit: 1.0, crouch: 0.95, kneel: 0.9, lie: 0.55 };

export function poseOfAction(action) {
  const a = String(action || "");
  if (/lie|lying|躺|趴/i.test(a)) return "lie";
  if (/crouch|蹲|藏|hide/i.test(a)) return "crouch";
  if (/kneel|跪/i.test(a)) return "kneel";
  if (/sit|坐/i.test(a)) return "sit";
  return "stand";
}

// 位移类动作（和 motionStage.KIND_BY_ACTION / previsvideo._is_locomotion 同一族词）。
//   只用来判断"这两个关键帧之间是不是在走"，不决定 Kimodo 动作类型。
export const LOCOMOTION_RE = /walk|run|jog|sprint|crawl|sneak|walk_loop|走|跑|爬|潜行|冲刺|迈步|奔向|跑去|冲进|溜走/i;
export const isDisplacementAction = (action) => LOCOMOTION_RE.test(String(action || ""));

// 原文里的"走位依据"（用户 2026-11-29：「走到哪，剧本里面是有的，所以不用猜」）：
//   本段原文没有这些词 → 这一段就不该有水平位移；走位表写了位移就是凭空加的。
export const WALK_EVIDENCE_RE = /进到|入内|步入|走到|走入|走进|走向|进门|出门|进来|进去|出去|过去|过来|上前|后退|退后|转身|跑|冲|追|逃|爬|挪|移到|来到|赶到|迈|跨|溜|撤|扑|闯|钻|绕|靠近|凑近|贴近|绕到|躲到|退到|下床|下台|翻身|滚下|摔下|跳下|落下|起身|站起/;
// 原文里有没有台词（对话朝向只在"有对话"的段里强制，避免把背影戏掰成对视）。
export const DIALOGUE_RE = /(^|\n)[^\n△]{1,20}[：:]/;

// 姿势转换**本身需要多长时间**（秒）。纯白模不会演换姿势，只能按关键帧切换；
//   把"切换窗口"给足，人才不像一秒内从台面跳到地面（用户 2026-11-29：跳变的根本是时长没依据）。
//   数值是常识节拍（坐起 2s / 下台到蹲 3.5s / 蹲起 1.3s），程序按它拉长过渡窗口，不改剧情。
export const POSE_TRANSITION_SECONDS = {
  // 台面↔地面这类"上下台/下床"的过渡必须 >2.5s：预演的物理闸门把 ≤2.5s 的姿势+高度突变判成"飘起来/瞬移"。
  "lie:sit": 2.6,
  "lie:crouch": 3.5,
  "lie:stand": 3.0,
  "lie:kneel": 3.0,
  "sit:crouch": 2.8,
  "sit:stand": 2.6,
  "sit:lie": 2.6,
  "crouch:stand": 1.3,
  "crouch:lie": 3.0,
  "crouch:sit": 2.8,
  "kneel:stand": 1.2,
  "stand:crouch": 1.2,
  "stand:sit": 2.6,
  "stand:lie": 3.0,
};
export function transitionSeconds(fromPose, toPose) {
  return Number(POSE_TRANSITION_SECONDS[`${fromPose}:${toPose}`]) || 0;
}

const num3 = (v) => Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(Number(x)));

function normBox(raw) {
  const c = Array.isArray(raw?.center) ? raw.center.map(Number) : null;
  const s = Array.isArray(raw?.size) ? raw.size.map(Number) : null;
  if (!c || !s || c.length !== 3 || s.length !== 3) return null;
  if (!c.every(Number.isFinite) || !s.every(Number.isFinite)) return null;
  let hx = Math.abs(s[0]) / 2;
  let hy = Math.abs(s[1]) / 2;
  const rz = (((Number(raw.rotZ) || 0) % 360) + 360) % 360;
  if (rz === 90 || rz === 270) { const t = hx; hx = hy; hy = t; }
  return {
    name: String(raw?.name || ""),
    c,
    hx,
    hy,
    hz: Math.abs(s[2]) / 2,
    raw,
  };
}

// space.json → 碰撞世界（纯函数）。
export function buildWorld(spaceDoc) {
  const boxes = Array.isArray(spaceDoc?.boxes) ? spaceDoc.boxes
    : (Array.isArray(spaceDoc?.data?.boxes) ? spaceDoc.data.boxes : []);
  const solids = [];
  let bounds = null;
  for (const raw of boxes) {
    const b = normBox(raw);
    if (!b) continue;
    const name = b.name;
    if (/天花|顶棚|吊顶|屋顶/i.test(name)) continue;
    if (/雾|烟|汽|尘|霾|雨幕|光柱|光晕|fog|smoke|mist|haze|vapor/i.test(name)) continue;
    if (Number(b.raw?.opacity) > 0 && Number(b.raw?.opacity) < 1) continue;
    if (/地面|地板|地坪|地面/i.test(name)) {
      if (!bounds) {
        bounds = {
          xMin: b.c[0] - b.hx, xMax: b.c[0] + b.hx,
          yMin: b.c[1] - b.hy, yMax: b.c[1] + b.hy,
          z: b.c[2] + b.hz,
        };
      }
      continue;
    }
    const kind = /门|门洞|窗|入口|出口|通道|portal|door|window|gate/i.test(name) ? "door"
      : (/墙|隔断/i.test(name) ? "wall" : "solid");
    solids.push({
      name, kind,
      x0: b.c[0] - b.hx, x1: b.c[0] + b.hx,
      y0: b.c[1] - b.hy, y1: b.c[1] + b.hy,
      z0: b.c[2] - b.hz, z1: b.c[2] + b.hz,
    });
  }
  return { bounds, solids };
}

export async function worldOfJob(jobId, key) {
  const res = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  if (!res.ok) return { ok: false, error: `读不到 scene3d/${key}/space.json` };
  return { ok: true, world: buildWorld(res.data), space: res.data };
}

// 点是否落在实体里（胶囊：水平半径 + 姿势高度；门/开口不算实体）。
export function hitAt(world, p, { radius = BODY_RADIUS, pose = "stand" } = {}) {
  if (!world || !num3(p)) return null;
  const h = POSE_HEIGHT[pose] || POSE_HEIGHT.stand;
  const x = Number(p[0]); const y = Number(p[1]); const z = Number(p[2]) || 0;
  for (const s of world.solids || []) {
    if (s.kind === "door") continue;
    // 垂直方向不重叠：脚在地面、头在吊灯下面 → 不算撞
    if (z + h <= s.z0 + 0.02) continue;
    if (z >= s.z1 - 0.02) continue;
    if (x > s.x0 - radius && x < s.x1 + radius && y > s.y0 - radius && y < s.y1 + radius) return s;
  }
  return null;
}

// 一段直线能不能走（沿路每 step 米采样）。skip＝两端各留多少米不判（起点/终点本来就贴着家具）。
export function pathHits(world, a, b, { radius = WALK_RADIUS, pose = "stand", step = 0.1, skip = 0.25 } = {}) {
  if (!world || !num3(a) || !num3(b)) return [];
  const dx = b[0] - a[0]; const dy = b[1] - a[1];
  const len = Math.hypot(dx, dy);
  if (!(len > skip * 2 + 0.05)) return [];
  const hits = [];
  const seen = new Set();
  for (let d = skip; d <= len - skip + 1e-9; d += step) {
    const u = d / len;
    const p = [a[0] + dx * u, a[1] + dy * u, a[2] + (b[2] - a[2]) * u];
    const s = hitAt(world, p, { radius, pose });
    if (s && !seen.has(s.name)) { seen.add(s.name); hits.push({ at: Number(d.toFixed(2)), name: s.name }); }
  }
  return hits;
}

// 朝向口径（与 previsvideo.py 一致：0=+Y、90=+X、180=-Y、270=-X）。
export function facingHeading(from, to) {
  const h = Math.atan2(Number(to[0]) - Number(from[0]), Number(to[1]) - Number(from[1])) * 180 / Math.PI;
  return Number(((h + 360) % 360).toFixed(1));
}

// 在房间里找一条**绕开实体**的折线（0.2m 网格 BFS，8 邻接；不许斜穿墙角）。
//   返回 [a, ...中间点, b]（中间点已简化到 ≤ maxPoints 个）或 null（走不通/没有地面边界）。
export function findWalkPath(world, a, b, { radius = WALK_RADIUS, step = 0.2, maxPoints = 3 } = {}) {
  if (!world?.bounds || !num3(a) || !num3(b)) return null;
  const bd = world.bounds;
  const xMin = bd.xMin + radius + 0.05; const xMax = bd.xMax - radius - 0.05;
  const yMin = bd.yMin + radius + 0.05; const yMax = bd.yMax - radius - 0.05;
  if (!(xMax > xMin) || !(yMax > yMin)) return null;
  const nx = Math.max(2, Math.ceil((xMax - xMin) / step) + 1);
  const ny = Math.max(2, Math.ceil((yMax - yMin) / step) + 1);
  const idx = (ix, iy) => iy * nx + ix;
  const cellX = (ix) => xMin + (ix * (xMax - xMin)) / (nx - 1);
  const cellY = (iy) => yMin + (iy * (yMax - yMin)) / (ny - 1);
  const freeCache = new Map();
  const free = (ix, iy) => {
    if (ix < 0 || iy < 0 || ix >= nx || iy >= ny) return false;
    const k = idx(ix, iy);
    if (freeCache.has(k)) return freeCache.get(k);
    const x = cellX(ix); const y = cellY(iy);
    let ok = true;
    for (const s of world.solids || []) {
      if (s.kind === "door") continue;
      if (!(s.z0 <= 0.1 && s.z1 >= 0.4)) continue;   // 只算"脚这一层"的障碍（吊灯/高处货架不算）
      if (x > s.x0 - radius && x < s.x1 + radius && y > s.y0 - radius && y < s.y1 + radius) { ok = false; break; }
    }
    freeCache.set(k, ok);
    return ok;
  };
  const nearestFree = (p) => {
    const ix0 = Math.round(((Number(p[0]) - xMin) / (xMax - xMin)) * (nx - 1));
    const iy0 = Math.round(((Number(p[1]) - yMin) / (yMax - yMin)) * (ny - 1));
    if (free(ix0, iy0)) return [ix0, iy0];
    for (let r = 1; r <= 6; r += 1) {
      for (let dx = -r; dx <= r; dx += 1) {
        for (let dy = -r; dy <= r; dy += 1) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          if (free(ix0 + dx, iy0 + dy)) return [ix0 + dx, iy0 + dy];
        }
      }
    }
    return null;
  };
  const start = nearestFree(a);
  const goal = nearestFree(b);
  if (!start || !goal) return null;
  const prev = new Int32Array(nx * ny).fill(-1);
  const seen = new Uint8Array(nx * ny);
  const queue = [idx(start[0], start[1])];
  seen[queue[0]] = 1;
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [1, 1], [1, -1], [-1, 1], [-1, -1]];
  let found = false;
  for (let qi = 0; qi < queue.length && !found; qi += 1) {
    const cur = queue[qi];
    const cx = cur % nx; const cy = Math.floor(cur / nx);
    for (const [dx, dy] of dirs) {
      const ix = cx + dx; const iy = cy + dy;
      if (!free(ix, iy)) continue;
      // 斜走不许切角
      if (dx && dy && (!free(cx + dx, cy) || !free(cx, cy + dy))) continue;
      const k = idx(ix, iy);
      if (seen[k]) continue;
      seen[k] = 1; prev[k] = cur;
      if (ix === goal[0] && iy === goal[1]) { found = true; break; }
      queue.push(k);
    }
  }
  if (!found) return null;
  const cells = [];
  for (let k = idx(goal[0], goal[1]); k >= 0; k = prev[k]) {
    cells.push([k % nx, Math.floor(k / nx)]);
    if (prev[k] === -1) break;
  }
  cells.reverse();
  const pts = cells.map(([ix, iy]) => [cellX(ix), cellY(iy)]);
  // 简化：先去掉共线的中间点，再按最多 maxPoints 个均匀抽稀；抽稀后的每段都要重新验一遍能走。
  const simp = [];
  for (let i = 0; i < pts.length; i += 1) {
    const p = pts[i];
    if (i === 0 || i === pts.length - 1) { simp.push(p); continue; }
    const a0 = simp[simp.length - 1]; const b0 = pts[i + 1];
    const cross = Math.abs((b0[0] - a0[0]) * (p[1] - a0[1]) - (b0[1] - a0[1]) * (p[0] - a0[0]));
    const base = Math.hypot(b0[0] - a0[0], b0[1] - a0[1]) || 1;
    if (cross / base > 0.05) simp.push(p);
  }
  const pick = (list) => {
    if (list.length <= maxPoints + 2) return list;
    const out = [list[0]];
    for (let i = 1; i <= maxPoints; i += 1) {
      out.push(list[Math.round((i * (list.length - 1)) / (maxPoints + 1))]);
    }
    out.push(list[list.length - 1]);
    return out;
  };
  const simplify = (list) => {
    const out = pick(list);
    for (let i = 0; i < out.length - 1; i += 1) {
      if (pathHits(world, [out[i][0], out[i][1], 0], [out[i + 1][0], out[i + 1][1], 0], { radius, skip: 0 }).length) return null;
    }
    return out;
  };
  const simple = simplify(simp) || simplify(pts.map((p) => p));
  if (!simple) return null;
  const path = [[Number(a[0]), Number(a[1])], ...simple.slice(1, -1), [Number(b[0]), Number(b[1])]];
  // 去掉与端点重合的点
  return path.filter((p, i) => i === 0 || i === path.length - 1
    || Math.hypot(p[0] - path[0][0], p[1] - path[0][1]) > 0.15
    && Math.hypot(p[0] - path[path.length - 1][0], p[1] - path[path.length - 1][1]) > 0.15);
}

// 给材料用：本场"门口/各排家具"的几何事实（哪一件离门最近、每件离门多远）。
//   只汇总 space.json 里已有的体量；不猜房间语义。
export function doorAndFurnitureFacts(spaceDoc, { limit = 24 } = {}) {
  const world = buildWorld(spaceDoc);
  const door = (world.solids || []).find((s) => s.kind === "door" && !/门楣/.test(s.name)) || null;
  const rows = (world.solids || [])
    .filter((s) => s.kind === "solid" && !/灯/i.test(s.name)
      && (s.y1 - s.y0) >= 0.2 && (s.x1 - s.x0) >= 0.2
      && (s.y1 - s.y0) * (s.x1 - s.x0) >= 0.25)
    .map((s) => {
      const cx = (s.x0 + s.x1) / 2; const cy = (s.y0 + s.y1) / 2;
      const d = door ? Math.hypot(cx - (door.x0 + door.x1) / 2, cy - (door.y0 + door.y1) / 2) : null;
      return { name: s.name, cx, cy, top: s.z1, d };
    });
  if (!rows.length) return "";
  rows.sort((x, y) => (x.d ?? 1e9) - (y.d ?? 1e9));
  const doorText = door
    ? `门口中心 (x,y)=(${((door.x0 + door.x1) / 2).toFixed(2)},${((door.y0 + door.y1) / 2).toFixed(2)})`
    : "（space.json 里没有门/入口体量）";
  const lines = rows.slice(0, limit).map((r) => `- ${r.name}：中心 (${r.cx.toFixed(2)},${r.cy.toFixed(2)})｜顶面 ${r.top.toFixed(2)}m${r.d != null ? `｜离门 ${r.d.toFixed(2)}m` : ""}`);
  return `【门口与家具的几何距离（程序按碰撞体积算的事实）】${doorText}；离门最近的是「${rows[0].name}」。\n`
    + lines.join("\n")
    + "\n原文说「门口最近的那张/那排」就逐字用上面离门最近的那一件；说「最里面/靠哪面墙」按坐标挑，别挑离镜头近的。";
}

export async function doorAndFurnitureFactText(jobId, key) {
  const res = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  if (!res.ok) return "";
  return doorAndFurnitureFacts(res.data);
}

// 供测试/脚本：读 space.json 直接建世界。
export async function worldFromFile(absPath) {
  const doc = JSON.parse(await fs.readFile(absPath, "utf8"));
  return buildWorld(doc);
}


