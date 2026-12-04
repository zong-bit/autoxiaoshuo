// 走位几何校验（**纯函数 + 一层任务读写壳**）。
//
// 为什么单独成文件（用户 2026-11-16 实障）：
//   ① 藏身点错位——原文要求"缩到这张台子的台沿底下一侧"，预演把人放在台子**中段**（[-0.75,-2.3]），
//      旁白却写"货架与解剖台之间的通道内"，渲出来既不像贴台脚、也不像藏在镜头这一侧；
//   ② 死胡同路线——她停在死路尽头只转了朝向，全场唯一的门在入场背后，下一段又直接跨到另一个场景，
//      预演里两个追兵跟着她跑进死胡同。**这类问题靠提示词兜不住**，必须用 space.json 的几何事实判。
//
// 口径：
//   · `checkBlocking()` 是**纯函数**：输入 space.json + shotplan/blocking + 相机定义，输出问题列表；
//     不读盘、不改入参、不依赖场景名/角色名/坐标——所有判断都来自传入的数据。
//   · `repairBlockingPositions()` 也是纯函数：A1–A4 四条**确定性几何**（anchor 与 pos 不一致 /
//     藏身点不在家具靠相机一侧 / 点落在体量投影里 / 蹲伏点不贴边）在判据之前先修一遍；**只改 pos**，
//     动作/朝向/时间/其它字段原样；修不动的保持原样，由原判据如实报错。
//   · `checkBlockingForJob()` 只是把任务数据读进来、调纯函数、写 `previs/blocking-check` 与
//     `previs/positions-repaired` 日志。
//   · 四条规则：A 藏身/蹲伏点、B 瞬移、C 跨场景缺转移、D 终点可达出口。
//   · **C/D 只认"这道边界到底怎么切"**（用户 2026-11-19 追问 18–20 段根因）：transitions.json 里是硬切的边界，
//     剪辑本来就直接切开，不要求上一段末在物理上走到门口（D 跳过）；转移标记写在前一段或后一段都算数。
//     并且只校验"与本段相邻"的两条边界——别的段写错不许把这一段一起卡死。
import fs from "node:fs/promises";
import { logEvent } from "./log.js";
import { loadSettings } from "./settings.js";
import { getSceneRegistry } from "./positions.js";
import { readState, readTextState } from "./state.js";
import { safeName, stateFile } from "./paths.js";
import { roomLimitsOf } from "./previsFrustum.js";
import { splitSentences } from "./sentences.js";
import { segmentSlice } from "./unitStructure.js";
// 碰撞体积（人胶囊 + 家具体量）：路径穿越校验、绕行补点、对话对视都用这一份几何（唯一口径）。
import { buildWorld, pathHits, findWalkPath, facingHeading, isDisplacementAction, poseOfAction, transitionSeconds, WALK_EVIDENCE_RE, DIALOGUE_RE } from "./collision.js";

export const BLOCKING_CHECK_PHASE = "blocking-check";

const DEFAULTS = {
  maxSpeed: 3.5,        // m/s：相邻关键帧的水平位移上限，超过＝瞬移
  hideGapMin: 0.25,     // m：藏身点距家具水平边缘的下限
  hideGapMax: 0.6,      // m：上限
  anchorTol: 0.15,      // m：anchor 解析出的坐标与 pos 的容差
  minCoverHeight: 0.6,  // m：能挡住蹲伏者的家具顶面高度（矮桶/矮凳不算藏身处）
  exitRadius: 1.5,      // m：终点附近找门/通道的半径
  nearBoundary: 1.0,    // m：终点离场景边界多近算"走到头了"
  nearObstacle: 0.6,    // m：终点离家具/障碍多近算"被挡住"
  cameraSideEps: 0.1,   // m：在相机方向上的投影至少这么多才算"靠相机一侧"
  honorJump: true,      // true＝尊重剧本/分镜有意标的 "jump": true（切镜省略过程），不报瞬移
  mode: "fail",         // fail＝有问题直接失败；warn＝只记录
  repair: true,         // true＝判据之前先做 A1–A4 的确定性几何修复（repair:false 关掉，便于对照/测试）
  faceEachOther: false, // false（默认）＝**不替内容改朝向**；只有显式 true 才做 A9 对话对视修复
  // 碰撞体积（用户 2026-11-29）：走路校验的半身宽 / 两端留空 / 绕行补点 / 同向位移关键帧合并。
  walkRadius: 0.2,      // m：走路时肩部允许擦过的余量（小于 BODY_RADIUS 0.25，否则床间 0.8m 通道全判死）
  walkSkip: 0.25,       // m：路径两端各留这么多不判（起点/终点本来就贴着家具）
  pathFix: true,        // true＝被家具挡住的直线走位补绕行中间点（A7）
  mergeWalkKeys: true,  // true＝同一段直走被拆成多个关键帧时合成一个（A10）
};

// 「人半宽 / 身体表面离墙余量」的**同一口径**：与 previsShots.clampBlockingToBoxes、
//   hardBlockingIssues ④、cameraSolve.WALL_MARGIN 一致（本模块不 import previsShots——它会反过来
//   import 本模块，按同一份数值实现推墙，改口径时两边一起改）。
const BODY_HALF = 0.25;   // 米：人半宽
const WALL_GAP = 0.2;     // 米：身体表面离墙内表面的甩手余量（＝WALL_MARGIN）
// **门/窗/门洞不是墙**（用户 2026-11-19 追问 21 段的根因）：以前 `/墙|隔断/` 会把「后墙左侧的木门」也当成墙，
//   推墙逻辑按"整面墙 + 0.5m 净距"把人从 (-0.35) 推到 (0.08)，正好跨过门板——anchor 与藏身距离两条判据同时崩，
//   走位永远过不了。门是薄板、可开合，人本来就贴着门站/躲在门后，不参与"推离墙体"。
const WALL_NAME = /墙|隔断/;
const NOT_WALL = /门|窗|洞|开口/;
// **装饰性体量不是实体**（与 previsShots.DECOR_BOX 同一口径）：雾/烟/尘/半透明盒既不能藏身、也不算障碍。
//   用户 2026-11-19 实障第 20 段：终点被判「距障碍『雾气』0.00m」→ 明明还能往前走，却被当成走到死路尽头。
const DECOR_BOX = /雾|烟|汽|尘|霾|雨幕|光柱|光晕|fog|smoke|mist|haze|vapor/i;
const HIDE_OFFSET = BODY_HALF + WALL_GAP; // 米：藏身点离家具外缘的默认余量（0.45m，落在 A1 的 0.25–0.6 区间内）

const num3 = (v) => Array.isArray(v) && v.length === 3 && v.every((x) => Number.isFinite(Number(x)));

// 结构性体量：墙/地板/天花/门窗/灯——它们不是"可以贴着躲的家具"。
const STRUCTURAL = /地面|地板|天花|顶棚|吊顶|墙|门|门洞|窗|通道|入口|出口|灯|floor|ceiling|wall|door|window|portal|passage|exit/i;
// 门/通道：终点附近要能找到的"可通行出口"。
const PASSABLE = /门|门洞|入口|出口|通道口|楼道口|portal|door|exit|passage|gate/i;

// 体量归一：rotZ 90/270 交换横纵半长（与 previsShots.solidBoxes 同一口径；这里不 import 它，避免把整条预演链拖进来）。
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

function boxesOf(space) {
  const boxes = Array.isArray(space?.boxes) ? space.boxes : (Array.isArray(space?.data?.boxes) ? space.data.boxes : []);
  return boxes.map(normBox).filter(Boolean);
}

// 家具＝非结构件、有一定高度、底面贴地/贴人（排除吊在天花板上的灯这类悬空件）。
function furnitureOf(boxes) {
  return boxes.filter((b) => !STRUCTURAL.test(b.name) && !DECOR_BOX.test(b.name)
    && !(Number(b.raw?.opacity) > 0 && Number(b.raw?.opacity) < 1)
    && b.hz >= 0.1 && (b.c[2] - b.hz) <= 1.2);
}

// 点到一个轴对齐矩形（水平投影）的距离：在内部＝0，外部＝到最近边的欧氏距离。
function rectDistance(p, b) {
  const dx = Math.max(0, Math.abs(p[0] - b.c[0]) - b.hx);
  const dy = Math.max(0, Math.abs(p[1] - b.c[1]) - b.hy);
  return Math.hypot(dx, dy);
}

const insideProjection = (p, b) => Math.abs(p[0] - b.c[0]) < b.hx - 1e-9 && Math.abs(p[1] - b.c[1]) < b.hy - 1e-9;

function nearestCamera(p, cameras) {
  let best = null;
  for (const cam of (Array.isArray(cameras) ? cameras : [])) {
    if (!num3(cam?.pos)) continue;
    const d = Math.hypot(Number(cam.pos[0]) - p[0], Number(cam.pos[1]) - p[1]);
    if (!best || d < best.d) best = { cam, d };
  }
  return best ? best.cam : null;
}

const isHideAction = (action) => /crouch|hide|蹲|躲/i.test(String(action || ""));
// 姿态类别（只做结构归类）：躺 / 坐 / 蹲 / 移动 / 站。
//   为什么要它（用户 2026-12-02 实障）：第 7 段"从台子上下来的过程"整段没有——走位表只有
//   t=0 坐在台面(z=0.8)、t=4.5 蹲在 2.4m 外的地面(z=0)，中间没有任何过渡键；预演按帧线性插值，
//   人物在空中折叠着飘过去，H3 再照抄。程序必须查出来（不能靠"时间差大、速度低"放过）。
const postureOf = (action) => {
  const s = String(action || "").toLowerCase();
  if (/lie|躺|趴|supine|prone/.test(s)) return "lie";
  if (/sit|坐/.test(s)) return "sit";
  if (/crouch|蹲|躲|hide/.test(s)) return "crouch";
  if (/walk|run|sprint|走|跑|move/.test(s)) return "move";
  return "stand";
};
const actorListOf = (block) => {
  const raw = block?.blocking;
  if (Array.isArray(raw)) return raw;
  if (Array.isArray(raw?.actors)) return raw.actors;
  if (Array.isArray(block?.actors)) return block.actors;
  return [];
};

function keysOf(actor) {
  return (Array.isArray(actor?.keys) ? actor.keys : [])
    .filter((k) => num3(k?.pos))
    .map((k) => ({ ...k, pos: k.pos.map(Number), t: Number(k.t) }))
    .sort((a, b) => a.t - b.t);
}

// 选出一份方案里的块（拍板那套；没有 proposals 时兼容 {blocks:[...]} / {blocking:[...]}）。
function blocksOf(plan) {
  if (!plan || typeof plan !== "object") return [];
  const proposals = Array.isArray(plan.proposals) ? plan.proposals : [];
  if (proposals.length) {
    const picked = proposals.find((p) => Number(p?.index) === Number(plan.picked)) || proposals[0];
    return Array.isArray(picked?.blocks) ? picked.blocks : [];
  }
  if (Array.isArray(plan.blocks)) return plan.blocks;
  const raw = plan.blocking;
  if (Array.isArray(raw)) return [{ index: Number(plan.index ?? 1), blocking: raw }];
  if (Array.isArray(raw?.actors)) return [{ index: Number(plan.index ?? 1), blocking: raw }];
  return [];
}

// ── A④ anchor 解析 ─────────────────────────────────────────────
// anchor 写法（提示词里要求）：
//   { "box": "家具名", "side": "near-camera" | "+x" | "-x" | "+y" | "-y", "offset": 0.35, "along": 0.8 }
// `along` 是沿这条边的切向偏移（相对家具中心，可选；不给就按 pos 反推）。
function anchorSide(side, box, cameras, p) {
  const s = String(side || "").trim().toLowerCase().replace(/\s+/g, "");
  if (!s) return null;
  const cam = /near.?camera|靠相机|近机位|镜头侧|靠近镜头/.test(s) ? nearestCamera(p, cameras) : null;
  if (/near.?camera|靠相机|近机位|镜头侧|靠近镜头/.test(s)) {
    if (!cam) return null;
    const vx = Number(cam.pos[0]) - box.c[0];
    const vy = Number(cam.pos[1]) - box.c[1];
    if (Math.abs(vx) >= Math.abs(vy)) return { axis: "x", dir: Math.sign(vx) || 1, label: "靠相机一侧" };
    return { axis: "y", dir: Math.sign(vy) || 1, label: "靠相机一侧" };
  }
  if (/far.?camera|远机位|背相机/.test(s)) {
    if (!cam) return null;
    const vx = Number(cam.pos[0]) - box.c[0];
    const vy = Number(cam.pos[1]) - box.c[1];
    if (Math.abs(vx) >= Math.abs(vy)) return { axis: "x", dir: -(Math.sign(vx) || 1), label: "背相机一侧" };
    return { axis: "y", dir: -(Math.sign(vy) || 1), label: "背相机一侧" };
  }
  if (/^\+x$|^x\+$|右侧|右边|right/.test(s)) return { axis: "x", dir: 1, label: "+X 侧" };
  if (/^-x$|^x-$|左侧|左边|left/.test(s)) return { axis: "x", dir: -1, label: "-X 侧" };
  if (/^\+y$|^y\+$|后侧|后面|back/.test(s)) return { axis: "y", dir: 1, label: "+Y 侧" };
  if (/^-y$|^y-$|前侧|前面|front/.test(s)) return { axis: "y", dir: -1, label: "-Y 侧" };
  return null;
}

function parseAnchor(anchor, furniture, cameras, p) {
  if (!anchor || typeof anchor !== "object" || Array.isArray(anchor)) {
    return { error: "anchor 不是对象（应写 {box, side, offset, along}）" };
  }
  const boxName = String(anchor.box ?? anchor.furniture ?? anchor.name ?? "").trim();
  if (!boxName) return { error: "anchor 缺 box（相对哪件家具）" };
  let box = furniture.find((b) => b.name === boxName) || null;
  let matchedBy = box ? "exact" : "";
  if (!box) {
    const cands = furniture.filter((b) => b.name.includes(boxName) || boxName.includes(b.name));
    if (cands.length === 1) { box = cands[0]; matchedBy = "fuzzy"; }
    // **整排名字**（模型常写「左侧义体堆」而不是「左侧义体堆-10」）：取离当前站得最近的那一件。
    //   以前直接 find 第一件（义体堆-1）→ 解析点跑到走廊另一头，A1 把人搬到 3m 外，永远判不上。
    else if (cands.length > 1) {
      box = cands.slice().sort((a, b) => rectDistance(p, a) - rectDistance(p, b))[0];
      matchedBy = "nearest-member";
    }
  }
  if (!box) return { error: `anchor 指向的家具「${boxName}」不在 space.json 的家具体量里（没有这件，或它是人物/墙门等结构件）` };
  const side = anchorSide(anchor.side ?? anchor.sideOf ?? anchor.edge, box, cameras, p);
  if (!side) return { error: "anchor 的 side 认不出来（要写 near-camera / +x / -x / +y / -y）" };
  const offset = Number(anchor.offset ?? anchor.gap ?? anchor.distance);
  if (!Number.isFinite(offset) || offset < 0) return { error: "anchor 缺 offset（距家具水平边缘的米数）" };
  const normalHalf = side.axis === "x" ? box.hx : box.hy;
  const tangentHalf = side.axis === "x" ? box.hy : box.hx;
  const tangentC = side.axis === "x" ? box.c[1] : box.c[0];
  const pTangent = side.axis === "x" ? p[1] : p[0];
  const alongRaw = Number(anchor.along ?? anchor.alongEdge ?? anchor.tangent);
  // `along` 可以超出这条边的半长（人站在台脚外侧的角上）；超出后由 A① 的"到边缘距离"兜住，
  //   否则"贴着台脚、但在台子横向范围之外"这种正确位置会被钳到角上、与 pos 差一截。
  let along = Number.isFinite(alongRaw)
    ? alongRaw
    : pTangent - tangentC;
  // **`along` 被写成绝对坐标**（模型实测：anchor 写 `along: 3.35`，正好等于角色当时的 y）：
  //   值远超这件家具的半长、又和当前站位的切向坐标吻合 → 按"绝对坐标"换算成相对偏移。
  let alongAbsolute = false;
  if (Number.isFinite(alongRaw) && Math.abs(alongRaw) > tangentHalf + 0.6
    && Math.abs(alongRaw - pTangent) <= 0.35) {
    along = alongRaw - tangentC;
    alongAbsolute = true;
  }
  const nx = box.c[0] + (side.axis === "x" ? side.dir * (normalHalf + offset) : along);
  const ny = box.c[1] + (side.axis === "y" ? side.dir * (normalHalf + offset) : along);
  return { box, side, offset, along, resolved: [nx, ny], matchedBy, alongAbsolute };
}

// ── 确定性几何修复（A1–A4）────────────────────────────────────
// 用户 2026-11-18 实障：第 10/11 段的走位在四条**纯几何**判据上反复被拒（anchor 与 pos 不一致 /
//   藏身点不在家具靠相机一侧 / 点落在体量投影里 / 蹲伏点不贴边），走位师重试多轮仍改不动 →
//   同一段永远卡在闸门上。这里在跑判据之前先做几何修复：只改 pos，动作/朝向/时间/其它字段一律原样。
//   修不动（没有相机方向、房间太窄推不出墙、anchor 解析失败……）就保持原样，交给原判据如实报错。

// 入参既接受 space.json 的原始 boxes（center/size），也接受已归一的 {c,hx,hy,hz}。
function boxesAny(boxes) {
  if (!Array.isArray(boxes)) return boxesOf(boxes);
  if (boxes.some((b) => Array.isArray(b?.c) && Number.isFinite(Number(b?.hx)))) return boxes;
  return boxes.map(normBox).filter(Boolean);
}

const peopleSetOf = (people) => (people instanceof Set
  ? people
  : new Set((Array.isArray(people) ? people : []).map((v) => String(v || "").trim()).filter(Boolean)));

// 要贴的那件家具（与 checkHidePoint 的 A①② 同一选择口径）：落在谁里面就修谁；否则挑最近的、
//   距离优先落在 hideGap 区间里的那件。
function hideTargetOf(p, furniture, opts) {
  const inside = furniture.find((b) => insideProjection(p, b));
  if (inside) return inside;
  const cover = furniture.filter((b) => (b.c[2] + b.hz) >= opts.minCoverHeight);
  const near = cover
    .map((b) => ({ b, d: rectDistance(p, b) }))
    .filter((x) => x.d > 1e-6)
    .sort((x, y) => x.d - y.d);
  const inRange = near.find((x) => x.d >= opts.hideGapMin && x.d <= opts.hideGapMax);
  return (inRange || near[0])?.b || null;
}

// 把点沿"家具中心 → 相机"的主轴挪到家具外缘 + 余量（切向坐标夹进家具横向范围）。
//   返回 { pos, rule }；点本来就合格返回 null。rule 取第一条不满足的判据名。
function fixHideTowardCamera(p, target, cam, opts) {
  const vx = Number(cam.pos[0]) - target.c[0];
  const vy = Number(cam.pos[1]) - target.c[1];
  const L = Math.hypot(vx, vy);
  if (!(L > 1e-6)) return null;
  const proj = ((p[0] - target.c[0]) * vx + (p[1] - target.c[1]) * vy) / L;
  const gap = rectDistance(p, target);
  const inside = insideProjection(p, target);
  const badGap = !(gap >= opts.hideGapMin && gap <= opts.hideGapMax);
  if (proj > opts.cameraSideEps && !badGap && !inside) return null;
  const rule = inside ? "A3-projection"
    : (proj <= opts.cameraSideEps ? "A2-camera-side" : "A4-hide-gap");
  const offset = Math.min(opts.hideGapMax, Math.max(opts.hideGapMin, HIDE_OFFSET));
  // 主轴（与 parseAnchor 的 near-camera 同一算法）：远相机那根轴的正负方向就是"靠相机一侧"。
  const axis = Math.abs(vx) >= Math.abs(vy) ? 0 : 1;
  const dir = Math.sign(axis === 0 ? vx : vy) || 1;
  const half = axis === 0 ? target.hx : target.hy;
  const tAxis = 1 - axis;
  const tHalf = tAxis === 0 ? target.hx : target.hy;
  const next = p.slice();
  next[axis] = target.c[axis] + dir * (half + offset);
  next[tAxis] = Math.min(Math.max(p[tAxis], target.c[tAxis] - tHalf), target.c[tAxis] + tHalf);
  return { pos: next, rule };
}

// 墙嵌进人：与 previsShots.clampBlockingToBoxes 完全同一套解法——落进墙体（身体表面已进墙）
//   就沿最近的面法线推到墙外，身体表面留 WALL_GAP + clearance，并夹进房间；推不出去返回 null。
// **站/走/呆的 key 不能埋在家具里**（用户 2026-11-29 实障 job-89c0a6 第 10 段：两个拆件工被写到 (-2.5,2.85)，
//   那里是左侧货架/停尸床的占地 → 白模里两人叠成一个人、半个身子陷在体量里）。
//   只在"脚底低于家具顶面"时动手；站在/躺在台面上（z≥顶面）不碰。沿最短轴推出到家具边缘外，且不落进别的实体。
function pushOutOfFootprint(p, b, obstacles, limits, margin = 0.35) {
  const cands = [
    [b.c[0] + b.hx + margin, p[1]],
    [b.c[0] - b.hx - margin, p[1]],
    [p[0], b.c[1] + b.hy + margin],
    [p[0], b.c[1] - b.hy - margin],
  ].map((c) => ({ c, d: Math.hypot(c[0] - p[0], c[1] - p[1]) })).sort((a, b2) => a.d - b2.d);
  for (const { c } of cands) {
    if (limits && (c[0] < limits.xMin + 0.2 || c[0] > limits.xMax - 0.2 || c[1] < limits.yMin + 0.2 || c[1] > limits.yMax - 0.2)) continue;
    if (obstacles.some((o) => o !== b && insideProjection(c, o))) continue;
    return [c[0], c[1], p[2]];
  }
  return null;
}

function pushOutOfWalls(p, walls, limits) {
  const inWall = (q, w) => Math.abs(q[0] - w.c[0]) <= w.hx + BODY_HALF + WALL_GAP
    && Math.abs(q[1] - w.c[1]) <= w.hy + BODY_HALF + WALL_GAP
    && q[2] >= w.c[2] - w.hz - 0.3 && q[2] <= w.c[2] + w.hz + 0.3;
  const inRoom = (x, y) => !limits
    || (x >= limits.xMin && x <= limits.xMax && y >= limits.yMin && y <= limits.yMax);
  const clampRoom = (x, y) => (limits
    ? [Math.min(Math.max(x, limits.xMin), limits.xMax), Math.min(Math.max(y, limits.yMin), limits.yMax)]
    : [x, y]);
  if (!walls.length || !walls.some((w) => inWall(p, w))) return null;
  let q = p.slice();
  let moved = false;
  // 一面墙一面墙地解（角落会同时贴两面）：最多 4 遍，避免来回推。
  for (let pass = 0; pass < 4; pass += 1) {
    const w = walls.find((x) => inWall(q, x));
    if (!w) break;
    const lx = w.hx + BODY_HALF + WALL_GAP + 0.05;
    const ly = w.hy + BODY_HALF + WALL_GAP + 0.05;
    const cands = [
      [w.c[0] + lx, q[1]], [w.c[0] - lx, q[1]],
      [q[0], w.c[1] + ly], [q[0], w.c[1] - ly],
    ].map(([x, y]) => clampRoom(x, y))
      .map(([x, y]) => ({ x, y, d: Math.hypot(x - q[0], y - q[1]) }))
      .sort((a, b) => a.d - b.d);
    // 只接受"推完真的出了这面墙、且仍在房间里"的方向；一个都没有 ＝ 房间太窄 → 不修。
    const pick = cands.find((c) => inRoom(c.x, c.y)
      && !walls.some((x) => inWall([c.x, c.y, q[2]], x)));
    if (!pick) break;
    q = [pick.x, pick.y, q[2]];
    moved = true;
  }
  if (!moved || walls.some((w) => inWall(q, w))) return null;
  return q;
}

// **anchor 指向的点必须站得下人**（用户 2026-11-19 追问 21 段根因）：
//   「near-camera」是按"离它最近的机位在哪边"推出来的；长房间里机位在远端，就会把"靠镜头一侧"推成家具的**端头**——
//   而两排义体堆之间只有 0.4m，站不下人（实测：解析点 (-1.2,2.75) 正好落在「左侧义体堆-9」内部，A1 把人搬进体量里）。
//   这里按"原 side → 其余四个方向"依次试，取第一个不落在实体（墙/门/家具）里的点；只换 side，offset/along 不变。
//   全都不行就返回 null，由 A3 如实报"这侧站不下"（不硬造坐标）。
const HIDE_OBSTACLE = (b) => !/地面|地板|天花|顶棚|吊顶/.test(String(b?.name || ""));
// 给定落点反推一个**能精确解析回这个点**的 anchor（A12 把人的位置接回上一段终点后，anchor 要跟着改）。
//   offset 允许 < hideGapMin：这是**继承来的**位置（上一段已经这么站），不是走位师新写的。
function anchorResolvingTo(p, furniture, opts) {
  const near = furniture
    .filter((b) => (b.c[2] + b.hz) >= opts.minCoverHeight && !insideProjection(p, b))
    .map((b) => ({ b, d: rectDistance(p, b) }))
    .filter((x) => x.d > 1e-6)
    .sort((a, b) => a.d - b.d);
  const pick = near[0];
  if (!pick) return null;
  const b = pick.b;
  const dx = Number(p[0]) - b.c[0];
  const dy = Number(p[1]) - b.c[1];
  const alongX = Math.abs(dx) >= Math.abs(dy);
  const side = alongX ? (dx >= 0 ? "+x" : "-x") : (dy >= 0 ? "+y" : "-y");
  const along = alongX ? Number(p[1]) - b.c[1] : Number(p[0]) - b.c[0];
  return { box: b.name, side, offset: Number(pick.d.toFixed(3)), along: Number(along.toFixed(3)) };
}
function freeAnchorPoint(anchor, furniture, cameras, p, obstacles) {
  const first = String(anchor?.side ?? anchor?.sideOf ?? anchor?.edge ?? "").trim() || "near-camera";
  const order = [...new Set([first, "near-camera", "+x", "-x", "+y", "-y"])];
  for (const side of order) {
    const parsed = parseAnchor({ ...anchor, side }, furniture, cameras, p);
    if (!parsed || parsed.error) continue;
    const q = parsed.resolved;
    if (!obstacles.some((b) => insideProjection(q, b))) return { point: q, side };
  }
  return null;
}

/**
 * 纯函数：A1–A4 的确定性几何修复。**只改 pos**，返回修好的副本 + 修复记账。
 * @param {object|Array} block { blocking:[{occupant,keys}] } / { actors:[...] } / 角色数组
 * @param {{boxes?:Array|object, cameras?:Array, people?:Set|Array}} env
 * @param {object} options 覆盖 DEFAULTS（hideGapMin/hideGapMax/anchorTol/minCoverHeight ...）
 * @returns {{block:object|Array, repaired:Array<{actor:string,t:number,from:number[],to:number[],rule:string}>}}
 */
export function repairBlockingPositions(block, { boxes = [], cameras = [], people = [] } = {}, options = {}) {
  const opts = { ...DEFAULTS, ...(options && typeof options === "object" ? options : {}) };
  const list = boxesAny(boxes);
  const rawBoxes = Array.isArray(boxes) ? boxes : (Array.isArray(boxes?.boxes) ? boxes.boxes : []);
  const walls = list.filter((b) => WALL_NAME.test(b.name) && !NOT_WALL.test(b.name));
  const limits = roomLimitsOf(rawBoxes);
  const peopleSet = peopleSetOf(people);
  const furniture = furnitureOf(list).filter((b) => !peopleSet.has(b.name));
  // 藏身点不能落进去的实体（墙/门/家具；地面天花不算"占位"）
  const hideObstacles = list.filter((b) => HIDE_OBSTACLE(b) && !DECOR_BOX.test(b.name) && !peopleSet.has(b.name)
    && !(Number(b.raw?.opacity) > 0 && Number(b.raw?.opacity) < 1));
  const cams = Array.isArray(cameras) ? cameras : [];
  const repaired = [];
  const src = Array.isArray(block) ? block : actorListOf(block);
  const actors = src.map((a) => {
    if (!Array.isArray(a?.keys)) return a;
    const who = String(a?.occupant || "").trim();
    const keys = a.keys.map((k) => {
      if (!k || !num3(k?.pos)) return k;
      const from = k.pos.map(Number);
      let next = from.slice();
      let rule = "";
      let nextAnchor = null;
      if (isHideAction(k.action)) {
        // A1：anchor 是显式契约——解析成功就以它为准（只换 xy，z 不动）；解析失败不修。
        const parsed = k.anchor == null ? null : parseAnchor(k.anchor, furniture, cams, next);
        const parsedOk = Boolean(parsed && !parsed.error);
        if (parsedOk
          && Math.hypot(parsed.resolved[0] - next[0], parsed.resolved[1] - next[1]) > opts.anchorTol) {
          // anchor 这一侧若站不下人（落在别的墙体/家具里），换一侧再解——见 freeAnchorPoint。
          const free = freeAnchorPoint(k.anchor, furniture, cams, next, hideObstacles);
          const origSide = String(k.anchor.side ?? k.anchor.sideOf ?? k.anchor.edge ?? "").trim();
          // 程序替他补上的两件事也写回 anchor（否则下一次解析又回到错的那件/那种算法）：
          //   ① 只写了整排名字 → 补成具体那一件；② along 写成了绝对坐标 → 换成相对偏移。
          const anchorFix = {};
          if (parsed.matchedBy && parsed.matchedBy !== "exact") anchorFix.box = parsed.box.name;
          if (parsed.alongAbsolute) anchorFix.along = parsed.along;
          if (Object.keys(anchorFix).length) nextAnchor = { ...k.anchor, ...anchorFix };
          if (free) {
            next = [free.point[0], free.point[1], next[2]];
            if (free.side !== origSide) {
              nextAnchor = { ...(nextAnchor || k.anchor), side: free.side };
              rule = "A1-anchor-side";
            } else rule = Object.keys(anchorFix).length ? "A1-anchor-fix" : "A1-anchor";
          }
        }
        // A2/A3/A4：只有 anchor 没解析出来时才按"靠相机一侧 + 外缘余量"挪；
        //   anchor 成立时改了会立刻变成 A1 不一致（anchor 自己的侧/距离写错属于走位内容问题）。
        if (!parsedOk) {
          const target = hideTargetOf(next, furniture, opts);
          const cam = nearestCamera(next, cams);
          if (target && cam) {
            const fixed = fixHideTowardCamera(next, target, cam, opts);
            if (fixed) { next = fixed.pos; rule = fixed.rule; }
          }
        }
      }
      // 墙嵌进人：所有 key 都推（与 clampBlockingToBoxes 同一口径）；推不动就保持原样。
      const pushed = pushOutOfWalls(next, walls, limits);
      if (pushed) { next = pushed; if (!rule) rule = "A3-wall-push"; }
      // A6：不是藏身/蹲伏的 key（站、走、待机）**不能埋在家具占地里**——脚底低于家具顶面就是埋在体量里。
      //   只沿最短轴推到家具边缘外；推不出去就保持原样，由原判据如实报。
      if (!isHideAction(k.action)) {
        const buried = furniture.find((f) => insideProjection([next[0], next[1]], f)
          && next[2] < (Number(f.c[2]) + Number(f.hz)) - 0.05);
        if (buried) {
          const g = pushOutOfFootprint(next, buried, hideObstacles, limits);
          if (g) { next = g; rule = rule ? `${rule}+A6` : "A6-furniture-push"; }
        }
      }
      const moved = next[0] !== from[0] || next[1] !== from[1];
      if (!moved && !nextAnchor) return k;
      if (moved) repaired.push({ actor: who, t: Number(k.t), from, to: next.slice(), rule });
      return { ...k, pos: next, ...(nextAnchor ? { anchor: nextAnchor } : {}) };
    });
    return { ...a, keys };
  });
  // **A8：原文没有走位依据 → 不许凭空位移**（用户 2026-11-29：「走到哪，这个在剧本里面应该是有的，所以不用猜」）。
  //   判据只看结构：本段原文切片里有没有走位动词（WALK_EVIDENCE_RE）。没有 → 这一段的人本来就在原地，
  //   把水平位移拉平到最后那个关键帧的位置，并把位移动作改成待机（否则白模会原地踏步）。
  //   带 anchor 的关键帧跳过（anchor 是显式契约，由 A1 负责）；整段没有原文时也不动（不擅自改）。
  const walkBySegment = opts.walkBySegment && typeof opts.walkBySegment === "object" ? opts.walkBySegment : null;
  const segNo = Number(opts.segment) || 0;
  const prevEnd = opts.prevEnd && typeof opts.prevEnd === "object" ? opts.prevEnd : null;
  // **A8：没有走路依据的"滑步"要拉平**（用户 2026-11-29：「走到哪，这个在剧本里面应该是有的，所以不用猜」）。
  //   判据只看结构，不判剧情：
  //     · 只在**同一高度**上的水平位移才可能是"走"（上下台/躺→站有 z 变化，交给 A11 按时长演）；
  //     · 这个人整段**没有任何走路动作**（全是 Crouch/Idle/Sit…）→ 他不可能走，水平位移一律拉平；
  //     · 写了走路动作、但本段原文**没有走位依据** → 也是凭空加的，拉平并把动作改成待机。
  //   拉平目标优先取**上一段的终点**（A12 连续性），没有就取本段最后一帧。
  for (const actor of actors) {
    if (!Array.isArray(actor?.keys)) continue;
    const who = String(actor?.occupant || "").trim();
    const ks = actor.keys.filter((k) => num3(k?.pos)).sort((a, b) => Number(a.t) - Number(b.t));
    if (ks.length < 2) continue;
    let slid = false;
    for (let i = 0; i < ks.length - 1; i += 1) {
      const a = ks[i]; const b = ks[i + 1];
      const horiz = Math.hypot(Number(b.pos[0]) - Number(a.pos[0]), Number(b.pos[1]) - Number(a.pos[1]));
      const dz = Math.abs((Number(b.pos[2]) || 0) - (Number(a.pos[2]) || 0));
      if (horiz >= 0.35 && dz < 0.2) { slid = true; break; }
    }
    if (!slid) continue;
    const hasLoco = ks.some((k) => isDisplacementAction(k.action));
    const noWalkText = Boolean(walkBySegment && segNo && walkBySegment[segNo] === false);
    if (hasLoco && !noWalkText) continue;              // 真在走 + 原文有依据 → 合法
    const carried = Array.isArray(prevEnd?.[who]?.pos) ? prevEnd[who].pos : null;
    const last = ks[ks.length - 1];
    const target = carried ? [Number(carried[0]), Number(carried[1])] : [Number(last.pos[0]), Number(last.pos[1])];
    for (const k of actor.keys) {
      if (!num3(k?.pos)) continue;
      const from = k.pos.map(Number);
      const to = [target[0], target[1], from[2]];
      if (isDisplacementAction(k.action)) k.action = "Idle_Loop";
      k.pos = to;
      // 带 anchor 的 key 也要跟着挪（整个人是静止的）；anchor 按新落点反推，并标 continuity。
      if (k.anchor) {
        const fixed = anchorResolvingTo(k.pos, furniture, opts);
        if (fixed) { k.anchor = fixed; k.continuity = true; } else delete k.anchor;
      }
      if (from[0] !== to[0] || from[1] !== to[1]) {
        repaired.push({
          actor: who, t: Number(k.t), from, to, rule: "A8-walk-not-in-script",
          note: hasLoco ? "本段原文没有走位依据" : "这个人整段没有走路动作（滑步）",
        });
      }
    }
  }
  // **A12：块与块之间不许瞬移**（用户 2026-11-29：「第 8/9/10 段白模躲避位置跳」）。
  //   同一场相邻两段：上一段的终点就是这一段的起点。接不上（>0.3m）时：
  //     · 本段原文**没有走位依据** → 整段回到上一段终点（人本来就在那，不该凭空挪地方）；
  //     · 有走位依据 → 只把起点接上（后续路径保留，由 A7 保证不穿模）。
  //   挪动过 key 的 anchor 一并重算（否则 A1 会拿旧 anchor 把它拉回去）。
  if (prevEnd && Object.keys(prevEnd).length) {
    for (const actor of actors) {
      if (!Array.isArray(actor?.keys)) continue;
      const who = String(actor?.occupant || "").trim();
      const end = prevEnd[who];
      const endPos = Array.isArray(end?.pos) ? end.pos : (Array.isArray(end) ? end : null);
      if (!Array.isArray(endPos) || !Number.isFinite(Number(endPos[0])) || !Number.isFinite(Number(endPos[1]))) continue;
      const ks = actor.keys.filter((k) => num3(k?.pos)).sort((a, b) => Number(a.t) - Number(b.t));
      if (!ks.length) continue;
      const first = ks[0];
      const gap = Math.hypot(Number(first.pos[0]) - Number(endPos[0]), Number(first.pos[1]) - Number(endPos[1]));
      if (gap <= 0.3) continue;
      // **这个人本块有没有"走"**：动作里没有任何位移类（全是蹲/坐/待机）→ 他整块都是静止的，
      //   接不上就该整块回到上一块终点（原文里"逃出去"这类词是台词，不代表这一块真的在走）。
      const hasLoco = ks.some((k) => isDisplacementAction(k.action));
      const noWalk = !hasLoco || Boolean(walkBySegment && segNo && walkBySegment[segNo] === false);
      const targets = noWalk ? ks : [first];
      for (const k of targets) {
        const from = k.pos.map(Number);
        k.pos = [Number(endPos[0]), Number(endPos[1]), from[2]];
        // anchor 按**新落点反推**（必须能精确解析回来）；整段继承的 key 标 continuity，供 A1/A2 放行。
        const fixedAnchor = anchorResolvingTo(k.pos, furniture, opts);
        if (fixedAnchor) k.anchor = fixedAnchor;
        else delete k.anchor;
        k.continuity = true;
        repaired.push({
          actor: who, t: Number(k.t), from, to: k.pos.slice(), rule: "A12-continuity",
          note: noWalk ? "本段没有走位依据 → 回到上一段终点" : "起点接上一段终点",
        });
      }
    }
  }
  // **A5：角色间最小间距**（用户 2026-11-24 实障）：A1 按 anchor 算点时不感知其他角色，
  //   两个角色 anchor 相同就必然落到同一个坐标（第 17 段两人被一起推到 (-1.9,1.7)）。
  //   这里做一次纯几何去重合：同一时刻两人距离 < MIN_SEP 就把后来者沿"远离对方"方向推开；
  //   推开方向落进实体就换 90°，都不行就保持原样（交给原判据如实报）。
  //   **优先沿行进方向一前一后**（用户 2026-11-29 第 10 段：两个拆件工完全重叠，白模里只剩一个人）：
  //   先试"退到对方身后 0.75m"，再试"站到前面"，最后才并排。
  const MIN_SEP = BODY_HALF * 2 + 0.05;   // 0.55m：明显重合才动手，避免把"并排说话"也推开
  const moveDirOf = (actor) => {
    const ks = Array.isArray(actor?.keys) ? actor.keys : [];
    const first = ks.find((x) => num3(x?.pos));
    const last = [...ks].reverse().find((x) => num3(x?.pos));
    if (!first || !last || first === last) return null;
    const dx = Number(last.pos[0]) - Number(first.pos[0]);
    const dy = Number(last.pos[1]) - Number(first.pos[1]);
    const n = Math.hypot(dx, dy);
    return n > 0.2 ? [dx / n, dy / n] : null;
  };
  const posAtTime = (actor, t) => {
    const ks = Array.isArray(actor?.keys) ? actor.keys : [];
    if (!ks.length) return null;
    let a = ks[0]; let b = ks[ks.length - 1];
    for (let i = 0; i < ks.length - 1; i += 1) {
      if (Number(ks[i].t) <= t && Number(ks[i + 1].t) >= t) { a = ks[i]; b = ks[i + 1]; break; }
    }
    if (!num3(a?.pos)) return null;
    const ta = Number(a.t); const tb = Number(b?.t);
    if (!num3(b?.pos) || !(tb > ta)) return [Number(a.pos[0]), Number(a.pos[1])];
    const u = Math.min(1, Math.max(0, (t - ta) / (tb - ta)));
    return [Number(a.pos[0]) + (Number(b.pos[0]) - Number(a.pos[0])) * u,
      Number(a.pos[1]) + (Number(b.pos[1]) - Number(a.pos[1])) * u];
  };
  const orderIdx = new Map(actors.map((a, i) => [a, i]));
  // A5 在 A7 补点**之后**再跑一遍（补出来的绕行点可能又让两人重叠）。
  const separateActors = () => {
  for (const actor of actors) {
    if (!Array.isArray(actor?.keys)) continue;
    const who = String(actor?.occupant || "").trim();
    for (const key of actor.keys) {
      if (!num3(key?.pos)) continue;
      for (const other of actors) {
        if (other === actor) continue;
        // 一前一后：**只挪后声明的那个**（通常走位表先写主角/领头的，后面是跟随者），前面的保持不动。
        if ((orderIdx.get(actor) ?? 0) < (orderIdx.get(other) ?? 0)) continue;
        const q = posAtTime(other, Number(key.t));
        if (!q) continue;
        const p = [Number(key.pos[0]), Number(key.pos[1])];
        const d = Math.hypot(p[0] - q[0], p[1] - q[1]);
        if (d >= MIN_SEP) continue;
        const ux = d > 1e-6 ? (p[0] - q[0]) / d : 1;
        const uy = d > 1e-6 ? (p[1] - q[1]) / d : 0;
        const dir = moveDirOf(other) || moveDirOf(actor);
        const side = dir ? [-dir[1], dir[0]] : [-uy, ux];
        const cands = dir
          ? [
            [q[0] - dir[0] * 0.75, q[1] - dir[1] * 0.75],   // 退到对方身后半步（一前一后）
            [q[0] + dir[0] * 0.75, q[1] + dir[1] * 0.75],   // 或走到对方前面
            [q[0] + side[0] * 0.7, q[1] + side[1] * 0.7],
            [q[0] - side[0] * 0.7, q[1] - side[1] * 0.7],
            [q[0] + ux * MIN_SEP, q[1] + uy * MIN_SEP],
            [q[0] - uy * MIN_SEP, q[1] + ux * MIN_SEP],
            [q[0] + uy * MIN_SEP, q[1] - ux * MIN_SEP],
          ]
          : [
            [q[0] + ux * MIN_SEP, q[1] + uy * MIN_SEP],
            [q[0] - uy * MIN_SEP, q[1] + ux * MIN_SEP],
            [q[0] + uy * MIN_SEP, q[1] - ux * MIN_SEP],
          ];
        const pick = cands.find((c) => !hideObstacles.some((b) => insideProjection(c, b))
          && (!limits || (c[0] >= limits.xMin && c[0] <= limits.xMax && c[1] >= limits.yMin && c[1] <= limits.yMax)));
        if (!pick) continue;
        const from = key.pos.map(Number);
        key.pos = [pick[0], pick[1], Number(key.pos[2])];
        repaired.push({ actor: who, t: Number(key.t), from, to: key.pos.slice(), rule: "A5-overlap" });
      }
    }
  }
  };
  // **A10：同一段直走被拆成多个关键帧 → 合成一个**（用户 2026-11-29：「白膜预演视频是移动了两次，这不应该」）。
  //   两个关键帧之间是一段 Kimodo 动作；连着几个同向、同动作、同速的关键帧会被生成成**几段**动作，
  //   拼起来在接缝处必然一顿/一跳。这里只合并"同一条直线、同速"的中间点（拐弯的留给 A7 补点，停一下的不动）。
  if (opts.mergeWalkKeys !== false) {
    for (const actor of actors) {
      if (!Array.isArray(actor?.keys) || actor.keys.length < 3) continue;
      let changed = true;
      while (changed) {
        changed = false;
        const ks = [...actor.keys].sort((a, b) => Number(a.t) - Number(b.t));
        for (let i = 1; i < ks.length - 1; i += 1) {
          const a = ks[i - 1]; const b = ks[i]; const c = ks[i + 1];
          if (!num3(a?.pos) || !num3(b?.pos) || !num3(c?.pos)) continue;
          if (a.anchor || b.anchor || c.anchor) continue;
          // a→b 必须是同一段位移动作；b 是这条直线上的中间点，c 可以是"停下"（Idle）的终点。
          if (!isDisplacementAction(a.action) || !isDisplacementAction(b.action)) continue;
          if (String(a.action) !== String(b.action)) continue;
          const v1 = [b.pos[0] - a.pos[0], b.pos[1] - a.pos[1]];
          const v2 = [c.pos[0] - a.pos[0], c.pos[1] - a.pos[1]];
          const l1 = Math.hypot(v1[0], v1[1]);
          const l2 = Math.hypot(v2[0], v2[1]);
          if (!(l1 > 0.05) || !(l2 > l1 + 0.05)) continue;
          // b 必须落在 a→c 的直线上（拐弯的留给 A7；停在原地的（l2≈l1）不算中途点）
          const cross = Math.abs(v1[0] * v2[1] - v1[1] * v2[0]) / (l1 * l2);
          if (cross > 0.08) continue;
          const s1 = l1 / Math.max(1e-6, Number(b.t) - Number(a.t));
          const s2 = (l2 - l1) / Math.max(1e-6, Number(c.t) - Number(b.t));
          if (Math.abs(s1 - s2) > Math.max(0.2, 0.25 * Math.max(s1, s2))) continue;  // 中途停顿/变速
          actor.keys = actor.keys.filter((x) => x !== b);
          repaired.push({
            actor: String(actor?.occupant || ""), t: Number(b.t), from: b.pos.map(Number), to: b.pos.map(Number),
            rule: "A10-merge-walk-keys",
          });
          changed = true;
          break;
        }
      }
    }
  }
  // **A7：走位不能穿过家具/墙**（用户 2026-11-07「走位不能穿过物体」+ 2026-11-29 碰撞体积）。
  //   直线两点之间若在家具高度上被体量挡住 → 用同一份碰撞体积找绕行折线，把中间点补成关键帧。
  //   补的点时间按路径长度等比（速度不变），朝向按下一段方向；两端不判（起点/终点本来就贴着家具）。
  if (opts.pathFix !== false) {
    const world = buildWorld({ boxes: rawBoxes });
    for (const actor of actors) {
      if (!Array.isArray(actor?.keys) || actor.keys.length < 2) continue;
      const ks = [...actor.keys].sort((a, b) => Number(a.t) - Number(b.t));
      const out = [];
      for (let i = 0; i < ks.length; i += 1) {
        const a = ks[i]; const b = ks[i + 1];
        out.push(a);
        if (!b || !num3(a?.pos) || !num3(b?.pos)) continue;
        if (!isDisplacementAction(a.action) && !isDisplacementAction(b.action)) continue;
        if (a.jump === true || b.jump === true) continue;
        if (Math.hypot(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1]) < 0.5) continue;
        const hits = pathHits(world, a.pos, b.pos, { radius: opts.walkRadius, skip: opts.walkSkip });
        if (!hits.length) continue;
        const path = findWalkPath(world, a.pos, b.pos, { radius: opts.walkRadius });
        if (!path || path.length < 3) continue;
        const cum = [0];
        let total = 0;
        for (let j = 1; j < path.length; j += 1) {
          total += Math.hypot(path[j][0] - path[j - 1][0], path[j][1] - path[j - 1][1]);
          cum.push(total);
        }
        if (!(total > 0)) continue;
        // **补点不能把配速顶超上限**：绕行比直线长，时间不变就会变成"瞬移"。
        //   超了就不补（留给走位几何校验如实报"这条直线被家具挡住"），绝不靠补点掩盖。
        const dt = Number(b.t) - Number(a.t);
        const maxSpeed = Number(opts.maxSpeed) || 3.5;
        const tooFast = !(dt > 0) || total / dt > maxSpeed * 1.02;
        if (tooFast) continue;
        for (let j = 1; j < path.length - 1; j += 1) {
          const u = cum[j] / total;
          const t = Math.round((Number(a.t) + (Number(b.t) - Number(a.t)) * u) * 1000) / 1000;
          const z = Number(a.pos[2]) + (Number(b.pos[2]) - Number(a.pos[2])) * u;
          const p = [Number(path[j][0].toFixed(3)), Number(path[j][1].toFixed(3)), Number(z.toFixed(3))];
          out.push({
            t, pos: p, heading: facingHeading(path[j], path[j + 1]), action: a.action,
            why: "路径绕行（程序按碰撞体积补的中间点）", via: "A7",
          });
          repaired.push({
            actor: String(actor?.occupant || ""), t, from: a.pos.map(Number), to: p,
            rule: "A7-path-waypoint", blockedBy: hits.map((h) => h.name),
          });
        }
      }
      actor.keys = out;
    }
  }
  // **A13：原地走路 → 待机**（用户 2026-11-29：白模里"走路但不动"就是原地踏步）。
  //   走位表把"进门"写成了 Walk_Loop，但前后两帧是同一个位置（人已经停在门口了）——
  //   这不是走路，是站在原地演。只改动作名，不动位置/时间。
  {
    for (const actor of actors) {
      if (!Array.isArray(actor?.keys)) continue;
      const ks = [...actor.keys].filter((k) => num3(k?.pos)).sort((a, b) => Number(a.t) - Number(b.t));
      for (let i = 0; i < ks.length; i += 1) {
        const k = ks[i];
        if (!isDisplacementAction(k.action)) continue;
        const next = ks[i + 1]; const prev = ks[i - 1];
        const dNext = next ? Math.hypot(Number(next.pos[0]) - Number(k.pos[0]), Number(next.pos[1]) - Number(k.pos[1])) : 0;
        const dPrev = prev ? Math.hypot(Number(k.pos[0]) - Number(prev.pos[0]), Number(k.pos[1]) - Number(prev.pos[1])) : 0;
        if (dNext >= 0.2 || dPrev >= 0.2) continue;
        k.action = "Idle_Loop";
        repaired.push({
          actor: String(actor?.occupant || ""), t: Number(k.t), from: k.pos.map(Number), to: k.pos.map(Number),
          rule: "A13-walk-in-place", note: "前后两帧同一位置，走路动作改成待机",
        });
      }
    }
  }
  // A7 补完点后再做一次去重合（否则两条绕行路线会给出同一组中间点 → 两人叠在一起）。
  separateActors();
  // **A9：对话时两人朝向对上**——**默认关闭**（用户 2026-12-03 明确否掉）：
  //   朝向是表演/导演决策，程序不得强制"对话必须对视"——背对说话、边干活边对身后说话都是合法表演；
  //   程序只负责把 blocking 给的 heading 正确渲出来，不替内容改朝向。
  //   保留实现但必须显式 `faceEachOther:true` 才启用（默认 false，见 DEFAULTS）。
  //   口径与 previsvideo.py 一致：0=+Y、90=+X、180=-Y、270=-X。
  const dialogueBySegment = opts.dialogueBySegment && typeof opts.dialogueBySegment === "object" ? opts.dialogueBySegment : null;
  if (opts.faceEachOther === true && dialogueBySegment && segNo && dialogueBySegment[segNo] === true) {
    const still = [];
    for (const actor of actors) {
      if (!Array.isArray(actor?.keys)) continue;
      const ks = [...actor.keys].sort((a, b) => Number(a.t) - Number(b.t));
      for (let i = 0; i < ks.length; i += 1) {
        const k = ks[i];
        if (!num3(k?.pos) || isDisplacementAction(k.action) || k.jump === true) continue;
        const prev = ks[i - 1]; const next = ks[i + 1];
        const samePrev = !prev || !num3(prev.pos) || Math.hypot(k.pos[0] - prev.pos[0], k.pos[1] - prev.pos[1]) < 0.05;
        const sameNext = !next || !num3(next.pos) || Math.hypot(k.pos[0] - next.pos[0], k.pos[1] - next.pos[1]) < 0.05;
        if (samePrev && sameNext) still.push({ actor, key: k });
      }
    }
    for (let i = 0; i < still.length; i += 1) {
      for (let j = i + 1; j < still.length; j += 1) {
        const A = still[i]; const B = still[j];
        if (A.actor === B.actor) continue;
        const d = Math.hypot(A.key.pos[0] - B.key.pos[0], A.key.pos[1] - B.key.pos[1]);
        if (d < 0.3 || d > 2.2) continue;
        for (const [who, other] of [[A, B], [B, A]]) {
          const h = facingHeading(who.key.pos, other.key.pos);
          const old = Number(who.key.heading);
          if (Number.isFinite(old) && Math.abs(((old - h + 540) % 360) - 180) < 5) continue;
          who.key.heading = h;
          repaired.push({
            actor: String(who.actor?.occupant || ""), t: Number(who.key.t),
            from: who.key.pos.map(Number), to: who.key.pos.map(Number),
            rule: "A9-face-each-other", fromHeading: Number.isFinite(old) ? old : null, toHeading: h,
          });
        }
      }
    }
  }
  // **A14：连续同姿势、同位置的"保持帧"合并**（用户 2026-11-29）。
  //   三个 sit 关键帧都在同一位置只是"保持"，会把后面的"坐→蹲"过渡挤进 1.2 秒（物理上做不完，
  //   预演闸门会判"缺过渡帧"）。这里只保留每段保持的第一帧；动作/位置任一变化就停。
  if (opts.mergeHolds !== false) {
    for (const actor of actors) {
      if (!Array.isArray(actor?.keys)) continue;
      const ks = [...actor.keys].filter((k) => num3(k?.pos)).sort((a, b) => Number(a.t) - Number(b.t));
      const drop = new Set();
      for (let i = 1; i < ks.length; i += 1) {
        const a = ks[i - 1]; const b = ks[i];
        if (a.anchor || b.anchor) continue;
        if (String(a.action) !== String(b.action)) continue;
        // 朝向变了＝原地转身（有戏），不能当"保持帧"丢掉。
        if (Math.abs(((Number(b.heading) - Number(a.heading) + 540) % 360) - 180) > 5) continue;
        if (Math.hypot(Number(b.pos[0]) - Number(a.pos[0]), Number(b.pos[1]) - Number(a.pos[1])) > 0.02) continue;
        if (Math.abs((Number(b.pos[2]) || 0) - (Number(a.pos[2]) || 0)) > 0.02) continue;
        drop.add(b);
      }
      if (!drop.size) continue;
      actor.keys = actor.keys.filter((k) => !drop.has(k));
      for (const k of drop) {
        repaired.push({
          actor: String(actor?.occupant || ""), t: Number(k.t), from: k.pos.map(Number), to: k.pos.map(Number),
          rule: "A14-hold-merge", note: "同一姿势/位置的保持帧合并（给过渡动作腾时间）",
        });
      }
    }
  }
  // **A11：换姿势的过渡窗口按动作本身给足**（用户 2026-11-29：纯白模猜不出动作多长 → 跳变）。
  //   相邻两帧姿势变了（坐→蹲、躺→坐…）而间隔比"这个动作应有的时长"短 → 把**起点提前**（终点不动，
  //   保持与台词/切点的同步），最多提前到上一帧之后 0.1s；前面没空间就保持原样（不硬挤、不越界）。
  if (opts.poseTiming !== false) {
    for (const actor of actors) {
      if (!Array.isArray(actor?.keys)) continue;
      const ks = [...actor.keys].sort((a, b) => Number(a.t) - Number(b.t));
      for (let i = 1; i < ks.length; i += 1) {
        const a = ks[i - 1]; const b = ks[i];
        if (!num3(a?.pos) || !num3(b?.pos)) continue;
        const pa = poseOfAction(a.action); const pb = poseOfAction(b.action);
        if (pa === pb) continue;
        const need = transitionSeconds(pa, pb);
        if (!(need > 0)) continue;
        const dt = Number(b.t) - Number(a.t);
        if (dt >= need - 1e-6) continue;
        const earliest = i >= 2 ? Number(ks[i - 2].t) + 0.1 : 0;
        const fromT = Number(a.t);
        const nextT = Math.max(earliest, fromT - (need - dt));
        if (nextT >= fromT - 1e-6) continue;
        a.t = Math.round(nextT * 1000) / 1000;
        // 把"这次换姿势需要多久"写进走位表（schema：fromPose/toPose/seconds/motion），
        //   下游（预演/动作库）不用再猜一遍。
        a.fromPose = pa;
        a.toPose = pb;
        a.seconds = Number(need.toFixed(2));
        a.motion = "pose";
        repaired.push({
          actor: String(actor?.occupant || ""), t: a.t, from: a.pos.map(Number), to: a.pos.map(Number),
          rule: "A11-pose-duration", note: `${pa}→${pb} 需要 ${need}s，起点由 ${fromT}s 提前到 ${a.t}s`,
        });
      }
    }
  }
  if (Array.isArray(block)) return { block: actors, repaired };
  const out = { ...block };
  if (Array.isArray(block?.blocking)) out.blocking = actors;
  else if (Array.isArray(block?.blocking?.actors)) out.blocking = { ...block.blocking, actors };
  else out.actors = actors;
  return { block: out, repaired };
}

// ── A 藏身/蹲伏点 ─────────────────────────────────────────────
function checkHidePoint({ scene, segment, title, actor, key, boxes, cameras, opts, sceneLabel, people }) {
  const issues = [];
  const who = String(actor?.occupant || "").trim();
  const p = [key.pos[0], key.pos[1]];
  const where = `${sceneLabel}第 ${segment} 段${title ? `「${title}」` : ""}：角色「${who}」的 key t=${Number(key.t).toFixed(2)}s 蹲伏/藏身点 (${p[0].toFixed(2)}, ${p[1].toFixed(2)})`;
  // 人物在 space.json 里也有同名占位体量——那不是"可以贴着躲的家具"（否则会报"贴在人身上"）。
  const furniture = furnitureOf(boxes).filter((b) => !people.has(b.name));

  // A④ anchor：有就必须与 pos 一致；没有就明确报"缺 anchor"（藏身点靠语义文字兜不住）。
  const anchor = key.anchor;
  let parsed = null;
  if (anchor == null) {
    issues.push({ code: "A4", message: `${where} **缺少 anchor**——必须写清相对哪件家具、哪一侧、距边缘多少米（{box, side, offset, along}），程序要按它核对 pos` });
  } else {
    parsed = parseAnchor(anchor, furniture, cameras, p);
    if (parsed.error) {
      issues.push({ code: "A4", message: `${where} 的 anchor 不可用：${parsed.error}` });
      parsed = null;
    } else {
      const gap = Math.hypot(parsed.resolved[0] - p[0], parsed.resolved[1] - p[1]);
      if (gap > opts.anchorTol) {
        issues.push({ code: "A4", message: `${where} 与 anchor 不一致：anchor 解析到 (${parsed.resolved[0].toFixed(2)}, ${parsed.resolved[1].toFixed(2)})，与实际 pos 差 ${gap.toFixed(2)}m（容差 ${opts.anchorTol}m）——要让 anchor 和 pos 说的是同一个点` });
      }
      // A⑤ anchor 指的家具必须就是 relations 里点名的那一件（用户 2026-12-02 实障 job-fc7b90 第 7/13 段：
      //   relations 写"蹲在不锈钢解剖台靠镜头一侧台脚下"，anchor 却给了「盖着白布的停尸床-左前」——
      //   anchor 与 pos 自洽（程序放行），人却躲到了 2.4m 外的另一张床旁边，成片位置全错）。
      const anchorBox = String(anchor.box ?? anchor.furniture ?? anchor.name ?? "").trim();
      const mentioned = furniture.filter((f) => String(actor?.relations || "").includes(f.name)).map((f) => f.name);
      if (mentioned.length && anchorBox && !mentioned.includes(anchorBox)) {
        issues.push({ code: "A5", message: `${where} 的 anchor 指向「${anchorBox}」，但 relations 写的是「${mentioned.join("、")}」——**躲错家具**；anchor.box 必须与 relations 里点名的家具一致` });
      }
    }
  }

  // A③ 不能落在任何家具的水平投影内部。
  const inside = furniture.filter((b) => insideProjection(p, b));
  if (inside.length) {
    issues.push({ code: "A3", message: `${where} 落在家具「${inside.map((b) => b.name).join("、")}」的水平投影内部——蹲在体量里/台子中段，预演里会穿模或只剩半个身子，要挪到家具靠外的一侧` });
  }

  // A①② 选"要贴的那件家具"：anchor 指谁就用谁；否则在能挡住蹲伏者的家具里挑最近且距离在区间内的。
  let target = parsed?.box || null;
  let gap = target ? rectDistance(p, target) : null;
  if (!target) {
    const cover = furniture.filter((b) => (b.c[2] + b.hz) >= opts.minCoverHeight && !inside.includes(b));
    const near = cover
      .map((b) => ({ b, d: rectDistance(p, b) }))
      .filter((x) => x.d > 1e-6)
      .sort((x, y) => x.d - y.d);
    const inRange = near.find((x) => x.d >= opts.hideGapMin && x.d <= opts.hideGapMax);
    const chosen = inRange || near[0] || null;
    target = chosen?.b || null;
    gap = chosen ? chosen.d : null;
  }
  if (!target) {
    issues.push({ code: "A1", message: `${where} 附近没有任何家具可贴——藏身点必须贴着一件家具（货架/台子/床等）的边缘，不能悬在空地中间` });
  } else if (!(gap >= opts.hideGapMin && gap <= opts.hideGapMax) && key.continuity !== true) {
    issues.push({ code: "A1", message: `${where} 距家具「${target.name}」的水平边缘 ${gap.toFixed(2)}m（要求 ${opts.hideGapMin}–${opts.hideGapMax}m）——太远藏不住 / 太近会嵌进体量，按这件家具的边缘重给距离` });
  }

  // A② 必须在"靠相机一侧"：用相机位置与家具中心的连线判断。
  //   **继承来的位置（continuity）不判这一条**：它是上一段已经站定、且用户/镜头已经认可的位置，
  //   程序不再用"哪台机位最近"把它挪到另一边（多机位时这个语义本来就不稳定）。
  if (target && key.continuity !== true) {
    const cam = nearestCamera(p, cameras);
    if (!cam) {
      issues.push({ code: "A2", message: `${where} **找不到相机定义（cameras 为空或没有 pos）**，无法判断它是否在家具靠相机的一侧` });
    } else {
      const vx = Number(cam.pos[0]) - target.c[0];
      const vy = Number(cam.pos[1]) - target.c[1];
      const L = Math.hypot(vx, vy);
      if (!(L > 1e-6)) {
        issues.push({ code: "A2", message: `${where} 的相机正好在家具中心上，无法判断朝向——请给一个能看出"这一侧/那一侧"的机位` });
      } else {
        const proj = ((p[0] - target.c[0]) * vx + (p[1] - target.c[1]) * vy) / L;
        // **只在"明确躲到家具背面"时才拦**（用户 2026-11-29）：多机位场景里"靠哪台机位"本来就不唯一，
        //   站在家具侧面（投影≈0）从预演机位照样看得见；以前连侧面都判死，第 8 段的躲避点反复被拒。
        if (proj < -0.25) {
          issues.push({ code: "A2", message: `${where} 在家具「${target.name}」的**背面**（相机方向投影 ${proj.toFixed(2)}m）：相机在 (${Number(cam.pos[0]).toFixed(2)}, ${Number(cam.pos[1]).toFixed(2)})，家具中心 (${target.c[0].toFixed(2)}, ${target.c[1].toFixed(2)})——应贴在能看到的那一侧，别躲到背光面` });
        }
      }
    }
  }
  return issues;
}

// ── B 瞬移 ────────────────────────────────────────────────────
function checkTeleport({ sceneLabel, segment, title, actor, keys, opts }) {
  const issues = [];
  const who = String(actor?.occupant || "").trim();
  for (let i = 1; i < keys.length; i += 1) {
    const a = keys[i - 1];
    const b = keys[i];
    // `jump:true` 是剧本/分镜**有意**的硬切（省略过程）；默认只抓"没标 jump 的大跳"（honorJump:false 可关掉）。
    if (opts.honorJump !== false && b.jump === true) continue;
    const dt = b.t - a.t;
    if (!(dt > 0)) continue;
    const d = Math.hypot(b.pos[0] - a.pos[0], b.pos[1] - a.pos[1]);
    const speed = d / dt;
    // 留浮点容差：4.2m / 1.2s 正好等于上限 3.5，二进制算出来是 3.5000000000000004，以前会被判"瞬移"。
    if (speed > opts.maxSpeed + 1e-6) {
      issues.push({ code: "B", message: `${sceneLabel}第 ${segment} 段${title ? `「${title}」` : ""}：角色「${who}」t=${a.t.toFixed(2)}s→${b.t.toFixed(2)}s 水平位移 ${d.toFixed(2)}m / ${dt.toFixed(2)}s＝${speed.toFixed(1)} m/s（上限 ${opts.maxSpeed} m/s）——**瞬移**；中间补移动帧，或者这是切镜省略就标 "jump": true 并写明原因` });
    }
    // **B2：姿态/高度变化必须有过程键**（用户 2026-12-02 实障：第 7 段"从台子上下来"整个过程没有，
    //   预演里人从台面飘到 2.4m 外的地面、姿态在空中扭曲）。判据只看结构：
    //   · 相邻两键 z 变化 > 0.15m（台面↔地面）→ 必须在这两键之间再给一个过渡键（撑台/转身/落地）；
    //   · 涉及躺/坐/蹲的姿态改变（站起、坐下、蹲下、爬出）→ 同样必须有过渡键；
    //   · "jump": true 只能省略**水平移动**，不能拿来盖住上下台/起身（所以这条不看 jump）。
    const pa = postureOf(a.action);
    const pb = postureOf(b.action);
    const dz = Math.abs(b.pos[2] - a.pos[2]);
    const physical = new Set(["lie", "sit", "crouch"]);
    const needsProcess = dz > 0.15 || (pa !== pb && (physical.has(pa) || physical.has(pb)));
    // 走位表自己声明了"这一键是 pose 过渡"（motion:"pose" + seconds 覆盖整段间隔）→ 渲染端会生成过渡动作，
    //   不算漏过程（这是 repair 的 A11 写法，motionStage.planPoseChanges 会按它生成下台/起身动画）。
    const declaredPose = String(a.motion || "") === "pose"
      && Number(a.seconds) > 0
      && Number(a.seconds) >= dt - 0.2;
    // 只抓"大时间差里没有任何过程"的那类：短时间（≤1.5s）的姿态切换是可演的下台/起身动作，不拦。
    if (needsProcess && dt > 1.5 && !declaredPose) {
      issues.push({
        code: "B2",
        message: `${sceneLabel}第 ${segment} 段${title ? `「${title}」` : ""}：角色「${who}」t=${a.t.toFixed(2)}s→${b.t.toFixed(2)}s 从「${a.action || "?"}」(z=${a.pos[2].toFixed(2)}) 直接到「${b.action || "?"}」(z=${b.pos[2].toFixed(2)})——**中间没有任何过程键**（下台/起身/落地/蹲下必须有过渡帧）；"jump": true 不能用来省略上下台或起身`,
      });
    }
  }
  return issues;
}

// ── C/D 跨场景 ────────────────────────────────────────────────
function hasTransition(block, plan, prevScene, nextScene) {
  const direct = block?.transition ?? block?.sceneTransition ?? block?.transfer;
  if (direct === true) return true;
  if (typeof direct === "string" && direct.trim()) return true;
  if (direct && typeof direct === "object" && Object.keys(direct).length) return true;
  const list = Array.isArray(plan?.transitions) ? plan.transitions : [];
  return list.some((x) => {
    if (!x) return false;
    if (x === true) return true;
    if (typeof x === "string") return x.trim().length > 0;
    const from = String(x.fromScene ?? x.from ?? "").trim();
    const to = String(x.toScene ?? x.to ?? "").trim();
    const at = Number(x.atSegment ?? x.segment ?? NaN);
    return (!from || from === String(prevScene)) && (!to || to === String(nextScene))
      && (!Number.isFinite(at) || at === Number(block?.index));
  });
}

// 门/通道候选：名字像门的体量 + 墙上的 door 洞口（洞口按 longAxis 换算到世界坐标）。
function exitsOf(boxes) {
  const out = [];
  for (const b of boxes) {
    if (PASSABLE.test(b.name) && !/门楣|门框|窗/i.test(b.name)) {
      out.push({ name: b.name, c: b.c, hx: b.hx, hy: b.hy, point: false });
    }
    const raw = b.raw;
    const openings = Array.isArray(raw?.openings) ? raw.openings : [];
    for (const op of openings) {
      if (String(op?.type || "").toLowerCase() !== "door" && !/门|door/i.test(String(op?.type || ""))) continue;
      const along = Number(op?.x);
      if (!Number.isFinite(along)) continue;
      const longAxis = String(raw?.longAxis || (b.hx >= b.hy ? "x" : "y")).toLowerCase();
      const px = longAxis === "y" ? b.c[0] : b.c[0] + along;
      const py = longAxis === "y" ? b.c[1] + along : b.c[1];
      out.push({ name: `${b.name}的门洞`, c: [px, py, b.c[2]], hx: 0, hy: 0, point: true });
    }
  }
  return out;
}

function nearestExit(p, boxes) {
  let best = null;
  for (const e of exitsOf(boxes)) {
    const d = e.point
      ? Math.hypot(p[0] - e.c[0], p[1] - e.c[1])
      : rectDistance(p, e);
    if (!best || d < best.d) best = { name: e.name, d };
  }
  return best;
}

// 终点是不是已经走到"场景边界/障碍附近"（只有这种终点才必须挨着门）。
function nearBoundaryOrObstacle(p, boxes, opts, people = new Set()) {
  const floor = boxes.find((b) => /地面|地板|floor/i.test(b.name));
  let best = null;
  if (floor) {
    const edge = Math.min(floor.hx - Math.abs(p[0] - floor.c[0]), floor.hy - Math.abs(p[1] - floor.c[1]));
    if (edge <= opts.nearBoundary) {
      best = { kind: "场景边界", name: "", d: Math.max(0, edge) };
    }
  }
  for (const b of boxes) {
    if (b === floor || STRUCTURAL.test(b.name) || DECOR_BOX.test(b.name) || people.has(b.name)) continue;
    if (Number(b.raw?.opacity) > 0 && Number(b.raw?.opacity) < 1) continue;
    const d = rectDistance(p, b);
    if (d <= opts.nearObstacle && (!best || d < best.d)) best = { kind: "障碍", name: b.name, d };
  }
  return best;
}

// 边界查表（transitions.json 的权威条目）：先按段号，再按场景名。
function boundaryOf(list, prevIndex, nextIndex, prevScene, nextScene) {
  const arr = Array.isArray(list) ? list : [];
  return arr.find((b) => Number(b?.fromSegment) === Number(prevIndex) && Number(b?.toSegment) === Number(nextIndex))
    || arr.find((b) => String(b?.fromScene ?? "") === String(prevScene) && String(b?.toScene ?? "") === String(nextScene))
    || null;
}

// 返回"每个跨场角色一项"：{fromIndex,toIndex,issues:[...]}（供统计通过/失败项数；一个角色可能同时踩 C 和 D）。
function checkCrossScene({ scenes, opts }) {
  const items = [];
  const flat = [];
  for (const s of scenes) {
    const blocks = blocksOf(s.plan);
    const segs = Array.isArray(s.plan?.segments) ? s.plan.segments : [];
    const boxes = boxesOf(s.space);
    const people = new Set();
    for (const block of blocks) for (const a of actorListOf(block)) {
      const who = String(a?.occupant || "").trim();
      if (who) people.add(who);
    }
    for (const block of blocks) {
      const meta = segs.find((x) => Number(x.index) === Number(block?.index)) || {};
      flat.push({
        scene: String(s.scene || ""),
        index: Number(block?.index ?? meta.index ?? 0),
        title: String(meta.title || ""),
        block,
        plan: s.plan,
        boxes,
        people,
      });
    }
  }
  flat.sort((a, b) => a.index - b.index);
  for (let i = 1; i < flat.length; i += 1) {
    const prev = flat[i - 1];
    const next = flat[i];
    if (!prev.scene || !next.scene || prev.scene === next.scene) continue;
    const prevActors = new Map(actorListOf(prev.block).map((a) => [String(a?.occupant || "").trim(), a]));
    for (const actor of actorListOf(next.block)) {
      const who = String(actor?.occupant || "").trim();
      if (!who || !prevActors.has(who)) continue;
      const prevKeys = keysOf(prevActors.get(who));
      const nextKeys = keysOf(actor);
      if (!prevKeys.length || !nextKeys.length) continue;
      const tail = prevKeys[prevKeys.length - 1];
      const head = nextKeys[0];
      const where = `第 ${prev.index} 段（${prev.scene}）→ 第 ${next.index} 段（${next.scene}），角色「${who}」：尾 key t=${tail.t.toFixed(2)}s (${tail.pos[0].toFixed(2)}, ${tail.pos[1].toFixed(2)}) / 首 key t=${head.t.toFixed(2)}s (${head.pos[0].toFixed(2)}, ${head.pos[1].toFixed(2)})`;
      const issues = [];
      // **转移标记可以写在前一段、也可以写在后一段**（用户 2026-11-19 追问 18/19/20 的根因）：
      //   提示词要求"本块结束时人要离开当前场景 → 本块带 transition"（写在**前一段**），
      //   而这里以前只查 `next.block`——17 段写了 `via: 绿色门` 也永远被判"缺转移事件"，18/19/20 因此全灭。
      //   另外 transitions.json 里本来就有这道边界的转场设计（权威条目），它也是"有转场"的证据。
      const boundary = boundaryOf(opts.boundaries, prev.index, next.index, prev.scene, next.scene);
      if (!hasTransition(next.block, next.plan, prev.scene, next.scene)
        && !hasTransition(prev.block, prev.plan, prev.scene, next.scene)
        && !boundary) {
        issues.push({ code: "C", message: `**跨场景缺转移事件**：${where} 分属两个场景，但这一段没有 transition 标记——必须写清她怎么从「${prev.scene}」到「${next.scene}」（走哪扇门/哪条通道），否则预演里就是凭空瞬移` });
      }
      // **硬切边界不要求"走到门口"**：剪辑本来就是切开，演员不需要在上一段末物理走到门上。
      //   以前把每个换场都当连续镜头，于是"跑到走廊深处/死路"和"必须停在门口"互相打架——
      //   18/19/20 反复重写既要把人往深处追、又要停在门口，最后写出"追兵倒着跑/两人叠在一起"。
      //   连续性边界（非硬切）仍然保留 D。
      const hardCut = boundary ? /硬切|跳切/.test(String(boundary.technique || "")) : false;
      if (!hardCut) {
        const near = nearBoundaryOrObstacle(tail.pos, prev.boxes, opts, prev.people);
        if (near) {
          const exit = nearestExit(tail.pos, prev.boxes);
          if (!exit || exit.d > opts.exitRadius) {
            const nearText = near.kind === "场景边界" ? `距场景边界 ${near.d.toFixed(2)}m` : `距障碍「${near.name}」${near.d.toFixed(2)}m`;
            const exitText = exit ? `最近的门/通道「${exit.name}」在 ${exit.d.toFixed(2)}m` : "space.json 里没有任何门/通道体量";
            issues.push({ code: "D", message: `**终点不是可通行出口**：${where}，终点${nearText}（已经走到头），但 ${opts.exitRadius}m 内没有门/通道（${exitText}）——下一段换了场景，她却停在死路尽头；先把终点走到门口再跨场，或者在数据里给她一条真实可通行的出口` });
          }
        }
      }
      items.push({ issues, fromIndex: Number(prev.index), toIndex: Number(next.index) });
    }
  }
  return items;
}

function toSceneInputs(input) {
  if (!input || typeof input !== "object") return [];
  if (Array.isArray(input)) return input.filter((x) => x && typeof x === "object");
  if (Array.isArray(input.scenes)) return input.scenes.filter((x) => x && typeof x === "object");
  return [input];
}

/**
 * 纯函数：输入 space.json + shotplan/blocking + 相机定义，输出问题列表。
 * @param {{space?:object, plan?:object, cameras?:Array, scene?:string}|Array|{scenes:Array}} input
 * @param {object} options 覆盖 DEFAULTS（maxSpeed / hideGapMin / hideGapMax / anchorTol / exitRadius / repair ...）
 * @returns {{ok:boolean, issues:Array, stats:{checked:number,passed:number,failed:number}, repairs:Array}} repairs 是修复记账（判据跑在修复后的副本上）
 */
export function checkBlocking(input, options = {}) {
  const opts = { ...DEFAULTS, ...(options && typeof options === "object" ? options : {}) };
  const only = Number(opts.onlySegment) || 0;
  const scenes = toSceneInputs(input);
  const issues = [];
  const stats = { checked: 0, passed: 0, failed: 0 };
  const repairs = [];
  // 修复后的整块走位（由调用方决定是否落盘：只有校验最终通过时才写，避免把"越修越错"的中间态写进产物）。
  const fixedBlocks = [];
  const record = (items) => {
    stats.checked += 1;
    if (items.length) { stats.failed += 1; issues.push(...items); } else stats.passed += 1;
  };

  for (const s of scenes) {
    const scene = String(s.scene || s.plan?.scene || s.space?.scene || "").trim();
    // `focusScene`：只对"正在准备的那一场"跑 A/B；C/D 仍然扫全部场景（跨场问题本来就在边界上）。
    //   不传就扫全部（自验/离线检查用）。
    if (opts.focusScene && scene && scene !== String(opts.focusScene).trim()) continue;
    const sceneLabel = scene ? `场景「${scene}」` : "";
    const boxes = boxesOf(s.space);
    const cameras = Array.isArray(s.cameras) ? s.cameras : [];
    const blocks = blocksOf(s.plan);
    const segs = Array.isArray(s.plan?.segments) ? s.plan.segments : [];
    // 人物占位体量（space.json 里与 occupant 同名的那一条）不算家具/障碍。
    const people = new Set();
    for (const block of blocks) for (const a of actorListOf(block)) {
      const who = String(a?.occupant || "").trim();
      if (who) people.add(who);
    }
    // 块与块的接续（A12）：按段序算"上一块的终点"，只接**相邻段**（断场/跳段不接）。
    const carryByBlock = new Map();
    {
      const segPos = (n) => segs.findIndex((x) => Number(x.index) === Number(n));
      const ordered = [...blocks].sort((a, b) => {
        const pa = segPos(a?.index); const pb = segPos(b?.index);
        return (pa < 0 ? 1e9 : pa) - (pb < 0 ? 1e9 : pb);
      });
      let carry = {};
      let prevPos = null;
      for (const blk of ordered) {
        const pos = segPos(blk?.index);
        if (prevPos == null || pos !== prevPos + 1) carry = {};
        carryByBlock.set(blk, { ...carry });
        for (const a of actorListOf(blk)) {
          const who = String(a?.occupant || "").trim();
          const ks = Array.isArray(a?.keys) ? a.keys : [];
          const last = [...ks].reverse().find((k) => num3(k?.pos));
          if (who && last) carry[who] = { pos: last.pos.map(Number).slice(0, 3), anchor: last.anchor ? { ...last.anchor } : null };
        }
        prevPos = pos;
      }
    }
    for (const block of blocks) {
      const seg = segs.find((x) => Number(x.index) === Number(block?.index)) || {};
      const segment = Number(block?.index ?? seg.index ?? 0);
      // **只校验正在准备的那一段**（用户 2026-11-17 实障：第 10 段的走位错误把第 1 段的预演一起卡死）。
      //   段级校验只看本段；整场体检（自验/离线）不传 onlySegment，照旧全扫。
      if (only > 0 && segment !== only) continue;
      const title = String(seg.title || "");
      // **先修复、再跑原判据**（用户 2026-11-18 实障：第 10/11 段在四条确定性几何上反复被拒）：
      //   能挪的 key 在内存副本上挪好再判；挪不动的保持原样，由下面的原判据照旧如实报错。
      let work = block;
      if (opts.repair !== false) {
        const fixed = repairBlockingPositions(block, { boxes: s.space, cameras, people }, { ...opts, segment, prevEnd: carryByBlock.get(block) || {} });
        if (fixed.repaired.length) {
          work = fixed.block;
          // **修复结果要能被调用方落盘**（用户 2026-11-24）：以前只改内存副本，
          //   日志说"已挪到 X"，盘上/渲染用的还是旧坐标，白模和位置图继续错。
          fixedBlocks.push({ scene, segment, block: work });
          for (const r of fixed.repaired) repairs.push({ ...r, scene, segment });
        }
      }
      for (const actor of actorListOf(work)) {
        const keys = keysOf(actor);
        for (const key of keys) {
          if (isHideAction(key.action)) {
            record(checkHidePoint({ scene, segment, title, actor, key, boxes, cameras, opts, sceneLabel, people }));
          }
        }
        if (keys.length >= 2) record(checkTeleport({ sceneLabel, segment, title, actor, keys, opts }));
      }
    }
  }
  if (scenes.length > 1) {
    // **跨场问题只算"与本段相邻"的两条边界**（用户 2026-11-19 追问 18/19/20 的根因）：
    //   以前 C/D 扫全场，18 段准备时把 20→21、28→29、32→33 的问题全算进来 —— 别的段写错，
    //   这一段就永远过不了，形成"一段坏、全线死"的传播。现在只查 prev=本段 或 next=本段。
    for (const item of checkCrossScene({ scenes, opts })) {
      if (only > 0 && Number(item.fromIndex) !== only && Number(item.toIndex) !== only) continue;
      record(item.issues);
    }
  }

  return { ok: issues.length === 0, issues, stats, repairs, fixedBlocks };
}

// 设置开关：默认 fail；settings.previs.blockingCheck = "warn" 降级为只记录。
export function resolveBlockingMode(value) {
  const v = String(value ?? "").trim().toLowerCase();
  return v === "warn" ? "warn" : "fail";
}

function gateError(result) {
  const lines = result.issues.map((x) => `- ${x.message}`);
  return `走位几何校验未通过（${result.stats.failed}/${result.stats.checked} 项失败，共 ${result.issues.length} 条问题）：\n${lines.join("\n")}`;
}

// 场景目录名解析（与 previsShots.resolveSceneKey 同口径；本模块不 import 它，避免循环依赖）。
async function resolveSceneKey(jobId, scene) {
  const exact = safeName(scene, "scene");
  const hasSpace = async (k) => (await readState(jobId, `scene3d/${k}/space.json`).catch(() => ({ ok: false }))).ok;
  if (await hasSpace(exact)) return exact;
  const norm = (v) => String(v || "").replace(/[\\/／_\-—\s]/g, "").toLowerCase();
  const target = norm(scene);
  if (!target) return exact;
  const dirs = await fs.readdir(stateFile(jobId, "scene3d")).catch(() => []);
  let best = "";
  for (const d of dirs) {
    const dn = norm(d);
    if (!dn || !(target.includes(dn) || dn.includes(target))) continue;
    if (dn.length <= norm(best).length) continue;
    if (await hasSpace(d)) best = d;
  }
  return best || exact;
}

// 本段原文的"有没有走位依据 / 有没有台词"（结构事实；供走位落盘前的确定性修复用）。
export async function segmentEvidence(jobId, segment) {
  const n = Number(segment) || 0;
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const segs = res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
  const seg = segs.find((s) => Number(s.index) === n);
  const story = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
  const units = story.ok ? splitSentences(story.text) : [];
  const text = seg && units.length ? segmentSlice(units, Number(seg.startUnit), Number(seg.endUnit)).text : "";
  return {
    walk: text ? WALK_EVIDENCE_RE.test(text) : true,
    dialogue: text ? DIALOGUE_RE.test(text) : false,
  };
}

/**
 * 任务壳：读本任务全部场景的 space.json / shotplan.json / 机位 → 修复 → 跑校验 → 写 logEvent。
 * 只在预演开始前调用；修复只作用在**本次校验的内存副本**上（不写盘、不改调用方数据），
 *   修复记账以 `positions-repaired` 日志逐条落盘（段号/角色/时间/原坐标→新坐标/规则名）。
 * @param {string} jobId
 * @param {{scene?:string, key?:string, plan?:object, segment?:number, repair?:boolean}} args repair=false 可关掉修复（只跑原判据）
 * @returns {Promise<{ok:boolean, mode:string, issues:Array, stats:object, repairs:Array, error?:string}>}
 *   ok=false 表示按 fail 模式应当中止（warn 模式永远 ok=true，但 issues/stats 照实返回）。
 */
export async function checkBlockingForJob(jobId, { scene = "", key = "", plan = null, segment = 0, repair = true } = {}) {
  const settings = await loadSettings().catch(() => ({}));
  const previs = settings?.previs || {};
  const mode = resolveBlockingMode(previs.blockingCheck);
  // 速度上限可配：settings.previs.blockingMaxSpeed（不填就用 3.5 m/s）。
  const maxSpeed = Number(previs.blockingMaxSpeed);
  const overrides = Number.isFinite(maxSpeed) && maxSpeed > 0 ? { maxSpeed } : {};

  const segRes = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  // 转场设计（transitions.json）是"这道边界到底怎么切"的**权威**：有硬切就说明不需要最后一个关键帧走到门口。
  const txRes = await readState(jobId, "transitions.json").catch(() => ({ ok: false }));
  const boundaries = txRes.ok && Array.isArray(txRes.data?.transitions) ? txRes.data.transitions : [];
  const order = [];
  const add = (name) => {
    const n = String(name || "").trim();
    if (n && !order.includes(n)) order.push(n);
  };
  const segs = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments.slice() : [];
  segs.sort((a, b) => Number(a.index) - Number(b.index));
  for (const s of segs) add(s?.scene);
  add(scene);

  const inputs = [];
  for (const name of order) {
    const sceneKey = (scene && name === scene && key) ? key : await resolveSceneKey(jobId, name);
    const spaceRes = await readState(jobId, `scene3d/${sceneKey}/space.json`).catch(() => ({ ok: false }));
    if (!spaceRes.ok) continue;
    let planDoc = null;
    if (scene && name === scene && plan) planDoc = plan;
    else {
      const planRes = await readState(jobId, `scene3d/${sceneKey}/shotplan.json`).catch(() => ({ ok: false }));
      planDoc = planRes.ok ? planRes.data : null;
    }
    if (!planDoc) continue;
    let cameras = [];
    try {
      const reg = await getSceneRegistry(jobId, name);
      cameras = Array.isArray(reg?.cameras) ? reg.cameras : [];
    } catch { /* 没有机位表就按空处理：A② 会如实报"无法判断" */ }
    inputs.push({ scene: name, space: spaceRes.data, plan: planDoc, cameras });
  }

  // **原文依据**（用户 2026-11-29）：本段原文有没有"走位动词"、有没有台词。
  //   A8 只在"原文没有走位依据"时拉平凭空位移；A9 只在"原文有台词"时强制对话对视。
  //   没有原文（story.txt 缺失/区间为空）时一律不判，避免程序替内容做主。
  const storyRes = await readTextState(jobId, "story.txt").catch(() => ({ ok: false }));
  const units = storyRes.ok ? splitSentences(storyRes.text) : [];
  const walkBySegment = {};
  const dialogueBySegment = {};
  for (const s of segs) {
    const n = Number(s.index);
    if (!Number.isFinite(n)) continue;
    const text = units.length ? segmentSlice(units, Number(s.startUnit), Number(s.endUnit)).text : "";
    walkBySegment[n] = text ? WALK_EVIDENCE_RE.test(text) : true;
    dialogueBySegment[n] = text ? DIALOGUE_RE.test(text) : false;
  }

  const result = checkBlocking({ scenes: inputs }, {
    ...overrides, mode, repair, focusScene: scene, onlySegment: Number(segment) || 0, boundaries,
    walkBySegment, dialogueBySegment,
  });
  // 修复过的每一处都单记一条：段号、角色、时间、原坐标→新坐标、规则名（便于事后核对"程序动了什么"）。
  const fmt = (p) => (Array.isArray(p) ? p.map((v) => Number(v).toFixed(2)).join(", ") : "");
  for (const r of result.repairs) {
    await logEvent(jobId, {
      type: "previs",
      phase: "positions-repaired",
      scene: r.scene || String(scene || ""),
      segment: Number(r.segment) || 0,
      actor: r.actor,
      t: r.t,
      from: r.from,
      to: r.to,
      rule: r.rule,
      note: `走位几何修复（${r.rule}）：${r.actor} t=${r.t}s 从 (${fmt(r.from)}) 挪到 (${fmt(r.to)})`
        + (r.fromHeading != null || r.toHeading != null ? `；朝向 ${r.fromHeading ?? "?"}°→${r.toHeading ?? "?"}°` : "")
        + (r.rule === "A8-walk-not-in-script" ? "；原文本段没有走位依据，位移已拉平" : "")
        + (r.rule === "A7-path-waypoint" ? `；原直线被 ${(r.blockedBy || []).join("、") || "体量"} 挡住，补了绕行点` : "")
        + (r.note ? `；${r.note}` : ""),
    });
  }
  await logEvent(jobId, {
    type: "previs",
    phase: BLOCKING_CHECK_PHASE,
    scene: String(scene || ""),
    segment: Number(segment) || 0,
    mode,
    repair,
    checked: result.stats.checked,
    passed: result.stats.passed,
    failed: result.stats.failed,
    repaired: result.repairs.length,
    boundaries: boundaries.length,
    hardCuts: boundaries.filter((b) => /硬切|跳切/.test(String(b?.technique || ""))).length,
    issues: result.issues.map((x) => x.message).slice(0, 20),
  });
  const ok = result.ok || mode === "warn";
  return { ...result, mode, ok, ...(ok || result.ok ? {} : { error: gateError(result) }) };
}
