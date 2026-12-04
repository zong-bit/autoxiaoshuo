// 3D 预演 provider：**本地 Blender 白模渲染**（用户 2026-10-14 定"3D 运镜这条路继续走"的第一步）。
//
// 它干的事（**只做结构，不判内容**）：
//   读①「空间白模规格」scene3d/<场景>/space.json（谁/什么在哪个位置、多大、什么颜色——由预演 agent 或人给）
//   读②「人物 × 机位注册表」positions.json（cameras / slots——同一份位置契约，见 positions.js）
//   读③ roles.json（只取身高/体型，用来决定角色方块的尺寸）
//   → 组装 Blender 规格 JSON → 起 Blender（headless）渲每个机位一张白模图
//   → **结构校验**（每张图真的落盘且非空）→ 落 scene3d/<场景>/render/<机位>.png + previs.json 清单。
//
// 铁律（沿用）：程序只搬输入/输出、校验形状、落盘；**"这个场景长什么样、谁站哪"是内容判断**，
//   一律来自 agent 或人，**程序不替它编**。缺料就如实说缺（并指名缺哪一份、怎么补）。
import { execFile } from "node:child_process";
import fs from "node:fs/promises";
import path from "node:path";
import { V2_ROOT, safeName, stateFile } from "../paths.js";
import { readState, writeState } from "../state.js";
import { getSceneRegistry, saveSceneRegistry, slotSupportZ } from "../positions.js";
import { logEvent } from "../log.js";
// 取消任务要**立刻停**（用户 2026-10-26）：Blender 建模也是子进程，取消时杀进程树。
import { runChild, jobSignal } from "../jobCancel.js";
// 本机 GPU 互斥（用户 2026-11-11）：本机 Blender 与本机 ComfyUI 共用一块 GPU，必须串行。
import { acquireLocalGpu } from "../localGpu.js";
import { markResourceWait, clearResourceWait } from "../prepRuntime.js";

const RENDER_TIMEOUT_MS = 10 * 60 * 1000;

// 白模"规格版本"（用户 2026-10-25）：几何/机位口径改了就把版本 +1——
//   旧版白模（previs.json 里没有这个版本或更低）会被判过期、自动重建一次，不用人记得点"重建"。
//   v3（2026-10-25）：躺姿纠偏角修正（Lie_Supine 不再翻 180°，之前渲出来是趴着）+ 整间全景机位改用地面范围。
//   v4（2026-10-28）：货架类家具改成「等比缩放 + 复制拼接」（不再拉伸成一面横墙）。
//   v5（2026-11-03）：躺/趴的角色记下承载面高度（wm_lie_ground_z）+ 台子改成「台面 + 四条腿」配方，
//     于是"从台面滑到地面躲进台底、再爬出来"能真的落到地面那一层（旧白模里这些人永远钉在台面高度）。
//   v6（2026-12-05）：白模光照口径（环境光抬高、太阳改软、主光压低）——旧白模暗部整片看不清、硬阴影吃人；
//     同时站位提示词允许"群体角色按人数给多个槽位"（卸货工二人＝两个槽位）。
export const PREVIS_SPEC_VERSION = 6;

// 下载好的开源模型（Kenney CC0，见 v2/assets/3d/*.glb）。**程序只做"名字→文件"的搬运**：
//   · 人物：按**角色名的稳定散列**挑一个 character-*（同一个角色跨场景永远是同一个模型）；
//   · 建筑/配件：由 agent（或人）在规格里写 `asset`（名字从下面这份清单里选）。
export const ASSETS_DIR = path.join(V2_ROOT, "assets", "3d");

// 角色方块的默认尺寸（米）：宽/深/高。身高能从 roles.json 的 height 里取到数字就用它（取不到＝1.7，如实按默认走）。
const ACTOR_DEFAULT_SIZE = [0.5, 0.5, 1.7];
// **无名配角按名字描述词给默认身高**（用户 2026-11-13 定）：roles.json 里有 height 的仍以它为准。
//   这一镜的两个追兵在 roles.json 里没有条目，「壮硕男人」「高个子女人」都按 1.70 建，等于两个一样高。
const DESCRIPTOR_HEIGHT = [
  [/巨|魁梧|壮硕|壮汉|大汉|肌肉|膀大腰圆/, 1.85],
  [/高个|高大|高挑|瘦高/, 1.78],
  [/矮个|矮小|娇小|小个/, 1.55],
  [/儿童|孩子|少年|少女|童/, 1.55],
];

export function descriptorHeight(name) {
  const n = String(name || "");
  for (const [re, meters] of DESCRIPTOR_HEIGHT) if (re.test(n)) return meters;
  return null;
}
// 角色方块配色（**按槽位顺序取**，程序只做"配色不重样"的结构安排；颜色→角色名的对照会随结果返回，供人核对）。
const ACTOR_COLORS = [
  [0.90, 0.35, 0.30], [0.30, 0.62, 0.90], [0.95, 0.75, 0.25], [0.45, 0.80, 0.45],
  [0.80, 0.45, 0.85], [0.35, 0.80, 0.78], [0.95, 0.55, 0.20], [0.65, 0.65, 0.70],
];

// 找 Blender：① settings.previs.blenderPath ② 环境变量 BLENDER_PATH
//   ③ 自动探测两处：项目根下 Blender/blender-<版本>/blender.exe、v2/tools/blender/blender-<版本>/blender.exe
//   （后者是 tools/install/download-blender.ps1 的默认解压位置）。
export async function resolveBlenderPath(settings = {}) {
  const configured = String(settings?.previs?.blenderPath || process.env.BLENDER_PATH || "").trim();
  if (configured) {
    try { await fs.access(configured); return { ok: true, path: configured, from: "settings.previs.blenderPath" }; }
    catch { return { ok: false, error: `settings.previs.blenderPath 指的路径不存在：${configured}` }; }
  }
  const roots = [path.resolve(V2_ROOT, "..", "Blender"), path.join(V2_ROOT, "tools", "blender")];
  const tried = [];
  for (const root of roots) {
    tried.push(root);
    let entries = [];
    try { entries = await fs.readdir(root); } catch { continue; }
    const dirs = entries.filter((e) => e.toLowerCase().startsWith("blender-")).sort().reverse();
    for (const d of dirs) {
      const exe = path.join(root, d, "blender.exe");
      try { await fs.access(exe); return { ok: true, path: exe, from: `自动探测：${exe}` }; } catch { /* 继续找下一个 */ }
    }
  }
  return { ok: false, error: `没配 blenderPath，且在 ${tried.join(" / ")} 下都没找到 blender.exe（找的是 blender-*/blender.exe）——请在设置里填 previs.blenderPath` };
}

// 清单：assets/3d 下**递归**找所有 .glb，键＝**裸名字**（不带路径、不带后缀）——给 agent 看、也给人看。
// **不要求扁平**：GLB 旁边那层 `Textures/` 是它的贴图（Kenney 包里就是按目录引用贴图的），
//   所以必须让文件留在原包结构里——把 GLB 抠出来单独放，贴图就断了（模型会渲成一片洋红）。
// 同名取**路径排序靠前**的那个（确定性）；扫一次后缓存。
let _assetMapCache = null;
async function assetMap() {
  if (_assetMapCache) return _assetMapCache;
  const map = new Map();
  async function walk(dir) {
    let entries = [];
    try { entries = await fs.readdir(dir, { withFileTypes: true }); } catch { return; }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      const abs = path.join(dir, e.name);
      if (e.isDirectory()) { await walk(abs); continue; }
      if (!e.name.toLowerCase().endsWith(".glb")) continue;
      const id = e.name.slice(0, -4);
      if (!map.has(id)) map.set(id, abs);
    }
  }
  await walk(ASSETS_DIR);
  _assetMapCache = map;
  return map;
}

export async function listAssets() {
  return [...(await assetMap()).keys()].sort();
}

// **人物模型池**：assets/3d/people/ 下的 .glb（真实比例的人形）。人物**优先用它**——
//   没有才退回 Kenney 的方块人（character-*），再没有才用参数化人形代理。
export async function listPeople() {
  let entries = [];
  try { entries = await fs.readdir(path.join(ASSETS_DIR, "people"), { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => !e.isDirectory() && e.name.toLowerCase().endsWith(".glb"))
    .map((e) => e.name.slice(0, -4)).sort();
}

// 名字 → 绝对路径。**只认裸名字**（不许带路径/后缀，防越权），文件不在就返回 null（调用方如实退回参数化体量）。
export async function resolveAssetPath(id) {
  const clean = String(id || "").trim().replace(/\.glb$/i, "");
  if (!clean || /[\\/]/.test(clean)) return null;
  return (await assetMap()).get(clean) || null;
}

// 机位几何自检（**纯几何，不判内容**）：机位是不是落在某个实体里、视线是不是被实体挡了。
//   命中就**如实记一条**（渲染出来会是黑图/被挡的废图），让人或 agent 去改机位——程序不替它改。
//   **判据分两档**（为什么这么分，见下方注释）：
//     ① 有 Blender 侧结论（payload.cameraChecks）时，用它——那是**真实射线**检测的准答案；
//     ② 老 Blender/老产物没有 cameraChecks 时，才退回 AABB 近似（规格 center/size 当实心盒），文案注明"（近似判定）"。
function boxHalf(b) {
  const s = Array.isArray(b?.size) ? b.size : [1, 1, 1];
  const h = [Math.abs(Number(s[0]) || 0) / 2, Math.abs(Number(s[1]) || 0) / 2, Math.abs(Number(s[2]) || 0) / 2];
  const rz = ((Number(b?.rotZ) || 0) % 360 + 360) % 360;
  return rz === 90 || rz === 270 ? [h[1], h[0], h[2]] : h;   // 转 90°/270°：X/Y 两个半长互换
}

function insideBox(p, b, margin = 0.05) {
  const c = Array.isArray(b?.center) ? b.center : [0, 0, 0];
  const h = boxHalf(b);
  return [0, 1, 2].every((i) => Math.abs(Number(p[i]) - Number(c[i])) <= h[i] - margin);
}

// 线段 p→q 是否先撞上盒子（slab 法；返回撞到的盒子名或 null）。**仅用于老产物的回退近似**。
// `includeAll=true`：圆柱也按外接方盒参与（预演全景机位选点用——吊灯正是圆柱，漏掉它会把机位放进灯罩里）。
function firstHit(p, q, boxes, includeAll = false) {
  const d = [q[0] - p[0], q[1] - p[1], q[2] - p[2]];
  let best = null;
  let bestT = Infinity;
  for (const b of boxes) {
    if (!includeAll && String(b?.shape || "box") !== "box") continue;       // 圆柱不参与（近似成方盒会误报）
    const c = Array.isArray(b?.center) ? b.center : [0, 0, 0];
    const h = boxHalf(b);
    let t0 = 0.02, t1 = 0.98;                                // 掐掉两端（起点/终点本身贴着不算）
    let hit = true;
    for (let i = 0; i < 3; i += 1) {
      if (Math.abs(d[i]) < 1e-9) {
        if (Math.abs(p[i] - Number(c[i])) > h[i]) { hit = false; break; }
        continue;
      }
      let a = (Number(c[i]) - h[i] - p[i]) / d[i];
      let z = (Number(c[i]) + h[i] - p[i]) / d[i];
      if (a > z) { const t = a; a = z; z = t; }
      t0 = Math.max(t0, a); t1 = Math.min(t1, z);
      if (t0 > t1) { hit = false; break; }
    }
    if (hit && t0 < bestT) { bestT = t0; best = String(b?.name || "box"); }
  }
  return best;
}

// 「空间尺度」自检（用户 2026-10-23：「这轮建模空间深度明显不够，有没有办法解决」）：
//   只做结构判断（尺寸/范围），不判内容；命中就如实报，下一轮 previs:space / previs:model 会带着这几条去改。
//   三条：① 机位落在已建空间之外（画面里前段全是空的 → 纵深显得不够）；② 体量尺寸异常（某轴 >4m，多半轴写错）；
//         ③ 空间净尺寸过小（宽/深 <3m → 广角看着又浅又挤）。
const BUILDING_LIKE = /(墙|楼|地面|地板|天花|吊顶|顶棚|屋顶|建筑|厂房|走廊|通道|街|路|巷|桥|隧道)/;
// **建筑类要按"名字结尾"判**：名字里带"墙"字不代表它是墙（例："左侧**墙边**摆满断肢的金属架"是家具）。
//   以前用 BUILDING_LIKE 一刀切 → 这种家具被当成建筑跳过，朝向/越界检查全都不管它（用户 2026-10-23 实障）。
const BUILDING_ROOT = /(墙|楼|地面|地板|天花|吊顶|顶棚|屋顶)([-_—]?(左|右|中|前|后|内|外|段|面|\d)+)?$/;
// 有"正面"的家具（架子/柜子/箱子）——贴墙时正面必须朝室内；床/台/桶这类不分正反，不在此列。
const FRONTED = /(架|柜|箱)([-_—]?\d+)?$/;
export function spaceWarnings(boxes, cameras) {
  const warnings = [];
  const list = Array.isArray(boxes) ? boxes : [];
  const floor = list.find((b) => /(地面|地板|floor)/i.test(String(b?.name || "")));
  const spanOf = (b, axis) => {
    const c = Number(b?.center?.[axis]);
    const s = Number(b?.size?.[axis]);
    return Number.isFinite(c) && Number.isFinite(s) ? [c - s / 2, c + s / 2] : null;
  };
  const floorX = floor ? spanOf(floor, 0) : null;
  const floorY = floor ? spanOf(floor, 1) : null;
  // 这一场可能有**多块地面**（主房间 + 走廊/侧室）：判"体量在不在室内"按所有地面的并集，
  //   否则走廊里的东西会被误报成"摆到房间外"（2026-10-28 实障：13 件走廊体量全被报）。
  const floorRects = list
    .filter((b) => {
      const name = String(b?.name || "");
      const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      if (!s || !c || s.length !== 3 || c.length !== 3 || ![...s, ...c].every(Number.isFinite)) return false;
      // 名字像地面，**或**结构上就是一块薄地板（厚 ≤0.2m、贴地 z≈0、面积 ≥1㎡）——侧室/走廊不一定叫"地面"。
      const slab = Math.abs(s[2]) <= 0.2 && Math.abs(c[2]) <= 0.3 && Math.abs(s[0]) >= 1 && Math.abs(s[1]) >= 1;
      return /(地面|地板|地坪|floor)/i.test(name) || slab;
    })
    .map((b) => ({ x: spanOf(b, 0), y: spanOf(b, 1) }))
    .filter((r) => r.x && r.y);
  if (floorX && floorY) {
    const w = floorX[1] - floorX[0];
    const d = floorY[1] - floorY[0];
    if (w < 3 || d < 3) {
      warnings.push(`已建空间净尺寸 ${w.toFixed(1)}m×${d.toFixed(1)}m ——**偏小**（宽/深都该按参考图的透视估，别按"能站下一个人"估）；广角机位会显得又浅又挤，按参考图放大地面与墙距后重渲`);
    }
    // 机位是否在空间里：只看水平范围（相机常抬高一点，不按高度判）。多个机位不在 → 合成一条，别刷屏。
    const outside = [];
    for (const c of (Array.isArray(cameras) ? cameras : [])) {
      const p = Array.isArray(c?.pos) ? c.pos.map(Number) : null;
      if (!p || p.length !== 3 || !p.every(Number.isFinite)) continue;
      const margin = 0.3;
      if (p[0] < floorX[0] - margin || p[0] > floorX[1] + margin || p[1] < floorY[0] - margin || p[1] > floorY[1] + margin) {
        outside.push({ id: String(c.id || "?"), pos: [p[0], p[1]] });
      }
    }
    if (outside.length) {
      warnings.push(`${outside.length === (Array.isArray(cameras) ? cameras.length : outside.length) ? "**所有机位**" : `机位 ${outside.map((o) => `「${o.id}」`).join("、")}`}`
        + `在**已建空间之外**（地面范围 X ${floorX[0].toFixed(1)}~${floorX[1].toFixed(1)}、Y ${floorY[0].toFixed(1)}~${floorY[1].toFixed(1)}；`
        + outside.map((o) => `${o.id} 在 [${o.pos[0]},${o.pos[1]}]`).join("；")
        + `）——画面里前段全是空场，**纵深会显得不够**；把机位挪进房间（或按参考图把空间补足到机位以外）`);
    }
    // 体量**落在房间外**（用户 2026-10-23：「义体架横到墙外去了」）：中心离地面范围 >0.5m 就报——
    //   家具再"左右不分"，也不该跑到墙外面去；这一条只比坐标。
    const outsideBoxes = [];
    for (const b of list) {
      const name = String(b?.name || "?");
      if (BUILDING_ROOT.test(name)) continue;          // 墙/地面/天花本来就贴着边界
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      if (!c || c.length !== 3 || !c.every(Number.isFinite)) continue;
      const dx = Math.max(0, floorX[0] - c[0], c[0] - floorX[1]);
      const dy = Math.max(0, floorY[0] - c[1], c[1] - floorY[1]);
      const onAnyFloor = floorRects.some((r) => c[0] >= r.x[0] - 0.5 && c[0] <= r.x[1] + 0.5 && c[1] >= r.y[0] - 0.5 && c[1] <= r.y[1] + 0.5);
      if (!onAnyFloor && Math.max(dx, dy) > 0.5) outsideBoxes.push(`「${name}」在 [${c[0]},${c[1]}]`);
    }
    if (outsideBoxes.length) {
      warnings.push(`有 ${outsideBoxes.length} 件体量**落在房间地面范围之外**（地面 X ${floorX[0].toFixed(1)}~${floorX[1].toFixed(1)}、Y ${floorY[0].toFixed(1)}~${floorY[1].toFixed(1)}）：`
        + `${outsideBoxes.slice(0, 5).join("；")}${outsideBoxes.length > 5 ? ` 等 ${outsideBoxes.length} 件` : ""}——`
        + `贴墙的家具要贴在墙**内侧**（留 0.5m 以内），别摆到墙外面去`);
    }
  }
  // 机位**景别覆盖**（用户 2026-10-24：「最基本的说话权给特写这个都没有吗？」）：
  //   机位表里没有近景/特写（≥50mm），排镜头时**给不出台词镜**——只能拿广角糊过去，或者为了凑近而越轴。
  //   程序只按 lens 数判（不判内容）：缺哪一档就如实报一条，下一轮空间轮去补机位。
  {
    const lensOf = (c) => Number(String(c?.lens ?? "").replace(/[^\d.]/g, ""));
    const cams = (Array.isArray(cameras) ? cameras : []).map((c) => ({ id: String(c?.id || "?"), lens: lensOf(c) }))
      .filter((c) => Number.isFinite(c.lens) && c.lens > 0);
    if (cams.length) {
      const near = cams.filter((c) => c.lens >= 50);
      const wide = cams.filter((c) => c.lens <= 35);
      if (!near.length) {
        warnings.push(`机位表里**没有近景/特写机位**（现有 ${cams.map((c) => `${c.id} ${c.lens}mm`).join("、")}）——`
          + `有台词/有情绪外化的段落拿不出近景，只能让广角去拍说话的人。补一台 **50–85mm**、\`lookAt\` 指向主表演位（人躺/坐/站的那一处）的机位`);
      }
      if (!wide.length) {
        warnings.push(`机位表里**没有全景/建立镜头**（现有 ${cams.map((c) => `${c.id} ${c.lens}mm`).join("、")}）——`
          + `段落没有交代空间的机位。补一台 **24–35mm** 的全景机位`);
      }
    }
  }
  // 体量尺寸异常：**只查"普通盒子"**（有 preset 的配方阵列 / 有 asset 的模型，size 是封装/缩放口径，不能按"某轴大"判错）。
  //   典型错误：普通盒子把"长"写到 Z、把"高"写到 Y —— 一堵 8m 高的灯板就会挡死机位、比例全错。
  for (const b of list) {
    const name = String(b?.name || "?");
    if (BUILDING_LIKE.test(name)) continue;
    if (String(b?.preset || "").trim() || String(b?.asset || "").trim()) continue;
    const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
    if (!s || s.length !== 3 || !s.every(Number.isFinite)) continue;
    const big = s.findIndex((v) => Math.abs(v) > 4);
    if (big >= 0) {
      warnings.push(`体量「${name}」尺寸 [${s.map((v) => Number(v).toFixed(2)).join(",")}] **异常**（第 ${"XYZ"[big]} 轴 ${Math.abs(s[big]).toFixed(1)}m）——`
        + `size 的顺序是 [X宽, Y进深, Z高]，多半轴写错了（灯/桌/器械不会有 4m 以上的单轴）；照参考图重估后重渲，否则它会挡住机位、也会让空间看着不对`);
    }
  }
  // 同类体量**尺寸不一致**（用户 2026-10-23：「停尸床应该是一样大小的，确认窗口里大小不一致」）：
  //   按"去掉方位后缀（-左前/-中后/…/-1）"的名字归组，同一组 ≥3 件、且有轴的尺寸互差 >15% 就报一条。
  //   程序只比数，不判内容；墙/地面/楼这类分段体量不参与（它们本来就该长短不一）。
  {
    const groups = new Map();
    for (const b of list) {
      const name = String(b?.name || "").trim();
      if (!name || BUILDING_LIKE.test(name) || String(b?.preset || "").trim()) continue;
      const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
      if (!s || s.length !== 3 || !s.every(Number.isFinite)) continue;
      const base = name.replace(/[-_—]?(左|右|中|前|后|内|外|上|下|一二三四五六七八九十|\d)+(?=$|[-_—])/gu, "").replace(/[-_—]+$/, "").trim() || name;
      if (!groups.has(base)) groups.set(base, []);
      // 比的是**世界尺寸**（rotZ 90/270 会把 X/Y 换过来，boxHalf 已经折好）。
      const hb = boxHalf(b);
      groups.get(base).push({ name, size: [hb[0] * 2, hb[1] * 2, hb[2] * 2], center: Array.isArray(b?.center) ? b.center.map(Number) : null });
    }
    for (const [base, arr] of groups) {
      if (arr.length < 3) continue;
      const axes = [0, 1, 2].filter((i) => {
        const vals = arr.map((x) => Math.abs(x.size[i]));
        const min = Math.min(...vals);
        const max = Math.max(...vals);
        return min > 0.05 && max / min > 1.15;
      });
      if (!axes.length) continue;
      const sample = arr.slice(0, 4).map((x) => `${x.name}${JSON.stringify(x.size)}`).join("、");
      warnings.push(`同类体量「${base}」有 ${arr.length} 件，但 **${axes.map((i) => "XYZ"[i]).join("/")} 轴的尺寸不一致**（${sample}${arr.length > 4 ? "…" : ""}）——`
        + `同一批家具/陈设应当同尺寸，按其中一件的真实尺寸统一（只改 size，不要改位置）`);
    }
    // 同类体量**首尾相接 → 连成一条长台**，以及**行列网格缺位**（用户 2026-10-29：「3×3 停尸床怎么变成两条长板」）。
    //   只比几何：① 同组 ≥3 件、沿跨度轴相邻两件间隙 <0.2m → 会连成一条；② 同组 ≥6 件、中心能归成 nx 列 × ny 行、
    //   件数 < nx·ny → 网格缺位。命中就如实报，下一轮复核按这条去改（程序不替它摆）。
    for (const [base, arr] of groups) {
      if (arr.length < 3) continue;
      const cs = arr.filter((x) => Array.isArray(x.center) && x.center.length === 3 && x.center.every(Number.isFinite))
        .map((x) => ({ ...x, cx: x.center[0], cy: x.center[1] }));
      if (cs.length < 3) continue;
      // ① 相接：按**两个轴**的 AABB 间隙判——两件在两轴上的间隙都 <0.2m（即贴住/叠住）才算"连成一条"。
      //   只沿一根跨度轴排会导致同列的三件被判成"间隙 -0.8m"（它们 X 相同、Y 才是排布方向）。
      const touching = [];
      for (let i = 0; i < cs.length; i += 1) {
        for (let j = i + 1; j < cs.length; j += 1) {
          const a2 = cs[i];
          const b2 = cs[j];
          const gapX = Math.abs(a2.cx - b2.cx) - a2.size[0] / 2 - b2.size[0] / 2;
          const gapY = Math.abs(a2.cy - b2.cy) - a2.size[1] / 2 - b2.size[1] / 2;
          if (gapX < 0.2 && gapY < 0.2) {
            const along = gapX >= gapY ? "X" : "Y";
            touching.push(`${a2.name}↔${b2.name} 沿${along}间隙 ${Math.max(gapX, gapY).toFixed(2)}m`);
          }
        }
      }
      if (touching.length) {
        warnings.push(`同类体量「${base}」有 ${touching.length} 处**首尾相接**（${touching.slice(0, 4).join("；")}${touching.length > 4 ? "…" : ""}）`
          + `——渲出来会连成一条长台/一面长板，不是 ${arr.length} 件独立家具；按参考图拉开行距（两件之间留 ≥0.4m）`);
      }
      if (arr.length >= 6) {
        const uniq = (vals) => {
          const out = [];
          for (const v of [...vals].sort((a, b) => a - b)) {
            if (!out.length || Math.abs(v - out[out.length - 1]) > 0.3) out.push(v);
          }
          return out;
        };
        const xs = uniq(cs.map((x) => x.cx));
        const ys = uniq(cs.map((x) => x.cy));
        const nx = xs.length;
        const ny = ys.length;
        if (nx >= 2 && ny >= 2 && cs.length < nx * ny && cs.length >= nx * ny * 0.6) {
          // **别的类体量占住的格子不算缺**（实测 job-1ea7f1：3×3 停尸床的"中前"格放的是不锈钢解剖台，
          //   只按同名件数就去报"少 1 件"，是假报）。占格要够大（占地 ≥0.8m），小桶/小件不算。
          const missing = [];
          for (const cx of xs) {
            for (const cy of ys) {
              if (cs.some((p) => Math.abs(p.cx - cx) <= 0.35 && Math.abs(p.cy - cy) <= 0.35)) continue;
              const occupied = list.some((b) => {
                if (!b || arr.some((o) => String(o?.name || "") === String(b?.name || ""))) return false;
                const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
                const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
                if (!c || !s || !c.every(Number.isFinite) || !s.every(Number.isFinite)) return false;
                if (Math.max(s[0], s[1]) < 0.8) return false;
                return Math.abs(c[0] - cx) <= 0.9 && Math.abs(c[1] - cy) <= 0.9;
              });
              if (!occupied) missing.push([cx, cy]);
            }
          }
          if (missing.length) {
            warnings.push(`同类体量「${base}」按位置可归成 **${nx} 列 × ${ny} 行**，但只放了 ${cs.length} 件`
              + `（空着 ${missing.length} 格）——按参考图把缺的那一格补齐，或说明它本来就不是网格`);
          }
        }
      }
    }
  }
  // 不同类的**地面家具互相重叠**（用户 2026-10-29：解剖台和停尸床摆在同一格、床里套着台子）。
  //   只比几何：两件都不是建筑类、z 中心 <1.5m（地面家具）、X/Y 重叠 >0.3m 且 Z 也重叠 → 如实报。
  {
    const low = [];
    for (const b of list) {
      const name = String(b?.name || "");
      if (!name || BUILDING_LIKE.test(name)) continue;
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
      if (!c || !s || c.length !== 3 || s.length !== 3 || ![...c, ...s].every(Number.isFinite)) continue;
      if (c[2] >= 1.5) continue;                 // 吊灯/挂件不参与
      low.push({ name, c, h: boxHalf(b) });
    }
    const overlaps = [];
    for (let i = 0; i < low.length; i += 1) {
      for (let j = i + 1; j < low.length; j += 1) {
        const a = low[i];
        const b = low[j];
        const ox = a.h[0] + b.h[0] - Math.abs(a.c[0] - b.c[0]);
        const oy = a.h[1] + b.h[1] - Math.abs(a.c[1] - b.c[1]);
        const oz = a.h[2] + b.h[2] - Math.abs(a.c[2] - b.c[2]);
        if (ox > 0.3 && oy > 0.3 && oz > 0.1) overlaps.push(`「${a.name}」×「${b.name}」重叠 ${ox.toFixed(1)}×${oy.toFixed(1)}m`);
      }
    }
    if (overlaps.length) {
      warnings.push(`${overlaps.length} 处**不同物件摆在同一块地方**（${overlaps.slice(0, 4).join("；")}${overlaps.length > 4 ? "…" : ""}）`
        + `——同一格只能留一件，按参考图把其中一件挪开（不要靠改尺寸硬塞）`);
    }
  }
  // 贴墙家具的**朝向**（用户 2026-10-23：「货架都横着放了，其实应该跟停尸床一个方向」）：
  //   只看有正面的真模型（asset + 名字以架/柜/箱结尾），且它贴着某面墙；rotZ 口径与人物一致（0=朝 +Y、90=朝 +X）。
  //   贴墙的架子正面要朝**室内**（左墙 90、右墙 270、后墙 180、前墙 0）；正面朝外 → 渲染出来只能看见背板。
  //   程序只按几何算"正面有没有指向屋里"，不猜这面架子该不该贴墙。
  if (floorX && floorY) {
    const badFace = [];
    for (const b of list) {
      const name = String(b?.name || "?");
      if (!FRONTED.test(name) || !String(b?.asset || "").trim()) continue;
      const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      if (!s || s.length !== 3 || !c || c.length !== 3) continue;
      if (![...s, ...c].every(Number.isFinite)) continue;
      const hb = boxHalf(b);          // 世界半尺寸（rotZ 90/270 已折好）
      // 四面墙的"贴墙间隙"：取最小的那面当作它靠的墙（角落会同时贴两面，取更近的）。
      const gaps = [
        { gap: c[0] - hb[0] - floorX[0], n: [1, 0], side: "左墙" },
        { gap: floorX[1] - c[0] - hb[0], n: [-1, 0], side: "右墙" },
        { gap: c[1] - hb[1] - floorY[0], n: [0, 1], side: "前墙" },
        { gap: floorY[1] - c[1] - hb[1], n: [0, -1], side: "后墙" },
      ].sort((a, b2) => a.gap - b2.gap);
      if (!(gaps[0].gap <= 0.8)) continue;
      const rz = (((Number(b?.rotZ) || 0) % 360) + 360) % 360;
      const rad = (rz * Math.PI) / 180;
      const fx = Math.sin(rad);
      const fy = Math.cos(rad);
      const dot = fx * gaps[0].n[0] + fy * gaps[0].n[1];
      if (dot >= 0.5) continue;      // 正面确实朝屋里
      const want = { "左墙": 90, "右墙": 270, "后墙": 180, "前墙": 0 }[gaps[0].side];
      badFace.push(`「${name}」贴${gaps[0].side}、rotZ=${rz}，正面没朝屋里（应 rotZ=${want}）`);
    }
    if (badFace.length) {
      warnings.push(`贴墙家具**正面朝墙/侧向**：${badFace.join("；")}——rotZ 口径 0=朝 +Y、90=朝 +X、180=朝 -Y、270=朝 -X；`
        + `按上面的建议值改 rotZ，否则画面里只能看到背板`);
    }
    // 贴墙的**长条体量**必须与墙平行（用户 2026-10-23：「左边那列货架还是横着的」）：
    //   货架 / 断肢列 / 挂杆这类东西贴在左/右墙时，长轴应当是**纵深 Y**；贴后/前墙时应当是**左右 X**。
    //   程序只比几何（长宽比 ≥1.8 才算"长条"），写反了就如实报一句。
    const crosswise = [];
    for (const b of list) {
      const name = String(b?.name || "?");
      if (BUILDING_ROOT.test(name)) continue;
      // **只判"贴墙的家具"**（架/柜/箱）：床/台/桶虽然也是长条，但它们不是贴着墙摆的，
      //   拿"最近的边"去判会把"床离前墙 0.5m"误报成"床贴前墙、长轴横过来了"（2026-10-29 实测）。
      if (!/(架|柜|箱|shelf|rack|cabinet)/i.test(name)) continue;
      // `row` 的 size[0] 是"这一排的长度"（沿 axis 摆），不是 X 向宽度 → 不参与这条判断。
      if (String(b?.preset || "").trim() === "row") continue;
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      if (!c || c.length !== 3 || !c.every(Number.isFinite)) continue;
      // **只判这间房地面范围内的贴墙体量**：走廊/隔壁区域本来就在地面范围之外，
      //   拿这间房的地面边界去判"贴哪面墙"必然判错（实测：走廊金属门全被误报成"横过来了"）。
      const inFloor = c[0] >= floorX[0] - 0.5 && c[0] <= floorX[1] + 0.5
        && c[1] >= floorY[0] - 0.5 && c[1] <= floorY[1] + 0.5;
      if (!inFloor) continue;
      const hb = boxHalf(b);
      const longX = hb[0] / Math.max(1e-4, hb[1]) >= 1.8;
      const longY = hb[1] / Math.max(1e-4, hb[0]) >= 1.8;
      if (!longX && !longY) continue;
      // **按"中心离哪面墙近"选边**（不能按"哪条边最近"：左墙上的长货架尾端离后墙只有 0.1m，
      //   会被误判成"贴后墙"→ 再要求长轴沿 X → 假报"横过来了"）。
      const sides = [
        { d: Math.abs(c[0] - floorX[0]), edge: c[0] - hb[0] - floorX[0], side: "左墙", parallel: "Y" },
        { d: Math.abs(c[0] - floorX[1]), edge: floorX[1] - c[0] - hb[0], side: "右墙", parallel: "Y" },
        { d: Math.abs(c[1] - floorY[0]), edge: c[1] - hb[1] - floorY[0], side: "前墙", parallel: "X" },
        { d: Math.abs(c[1] - floorY[1]), edge: floorY[1] - c[1] - hb[1], side: "后墙", parallel: "X" },
      ].sort((a, b2) => a.d - b2.d)[0];
      if (!(sides.edge <= 0.8)) continue;
      const wrong = (sides.parallel === "Y" && longX) || (sides.parallel === "X" && longY);
      if (!wrong) continue;
      crosswise.push(`「${name}」贴${sides.side}，但长轴是${longX ? "左右 X" : "纵深 Y"}向（应该沿墙、平行于${sides.parallel}）`);
    }
    if (crosswise.length) {
      warnings.push(`贴墙的长条体量**横过来了**：${crosswise.slice(0, 6).join("；")}${crosswise.length > 6 ? ` 等 ${crosswise.length} 件` : ""}——`
        + `贴着左右墙的要沿纵深排（size 写成 [厚, 长, 高]），贴着前后墙的要沿左右排`);
    }
  }
  // 成组的**小件阵列不能伸出它所在的那件家具**（用户 2026-10-23：「断肢已经超出了货架的范围」）：
  //   只查 `array`（一格格的陈设/货品）——`row` 是"一整排灯/杆"，本来就跨很长，不在此列；
  //   取**平面重叠面积最大的那件实体家具**（无 preset、非建筑）当承载物，超出 0.15m 就报；找不到承载物就不判。
  {
    const over = [];
    const span = (b) => {
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      if (!c || c.length !== 3 || !c.every(Number.isFinite)) return null;
      const hb = boxHalf(b);
      return { x: [c[0] - hb[0], c[0] + hb[0]], y: [c[1] - hb[1], c[1] + hb[1]], z: [c[2] - hb[2], c[2] + hb[2]] };
    };
    for (const b of list) {
      if (String(b?.preset || "").trim() !== "array") continue;
      const A = span(b);
      if (!A) continue;
      let best = null;
      let bestArea = 0;
      for (const o of list) {
        if (o === b || String(o?.preset || "").trim()) continue;
        if (BUILDING_ROOT.test(String(o?.name || ""))) continue;
        const S = span(o);
        if (!S) continue;
        const ox = Math.min(A.x[1], S.x[1]) - Math.max(A.x[0], S.x[0]);
        const oy = Math.min(A.y[1], S.y[1]) - Math.max(A.y[0], S.y[0]);
        const oz = Math.min(A.z[1], S.z[1]) - Math.max(A.z[0], S.z[0]);
        if (ox <= 0.05 || oy <= 0.05 || oz <= 0.0) continue;
        if (ox * oy > bestArea) { bestArea = ox * oy; best = S; }
      }
      if (!best) continue;
      const overX = Math.max(0, best.x[0] - A.x[0], A.x[1] - best.x[1]);
      const overY = Math.max(0, best.y[0] - A.y[0], A.y[1] - best.y[1]);
      if (overX > 0.15 || overY > 0.15) {
        over.push(`「${String(b.name)}」超出承载它的家具 ${Math.max(overX, overY).toFixed(2)}m（家具范围 X ${best.x[0].toFixed(1)}~${best.x[1].toFixed(1)}、Y ${best.y[0].toFixed(1)}~${best.y[1].toFixed(1)}）`);
      }
    }
    if (over.length) {
      warnings.push(`成组的陈设**伸出了它所在的家具**：${over.slice(0, 5).join("；")}${over.length > 5 ? ` 等 ${over.length} 件` : ""}——`
        + `架子/台上的东西要落在它的格位里（长度别超过格位、厚度别超过家具厚度），否则会像"悬空挂""糊在过道上"`);
    }
  }
  // ① **格位件数不一致**（用户 2026-11-05 实障：参考图 3 列 × 3 ＝ 9 张，其中前排中间那张没盖布；
  //    模型排成 9 张盖布 + 1 张"解剖台" = 10 件，中列变成 4 件）。
  //    为什么**不按名字分组**：模型把同一格位上"没盖布的那张"命名成了「解剖台」，名字上不是一族，
  //    但它和图里其它台子**占地尺寸、高度几乎一样**，在几何上就是同一排的同一格位。
  //    判据（纯结构）：占地尺寸相近（同签名）、≥6 件、按 X 聚成 ≥3 列时，各列件数必须相同；差一件就报。
  {
    const sig = (b) => {
      const s = Array.isArray(b?.size) ? b.size.map(Number) : null;
      if (!s || s.length !== 3 || !s.every(Number.isFinite)) return null;
      const sx = Math.abs(s[0]); const sy = Math.abs(s[1]); const sz = Math.abs(s[2]);
      if (sx * sy < 0.4 || sz > 2.2) return null;          // 太小的杂物 / 太高的柜体不算"台位"
      return `${Math.round(sx * 2) / 2}x${Math.round(sy * 2) / 2}`;
    };
    const groups = new Map();
    for (const b of list) {
      if (BUILDING_ROOT.test(String(b?.name || ""))) continue;
      if (String(b?.preset || "").trim()) continue;
      const s = sig(b);
      const c = Array.isArray(b?.center) ? b.center.map(Number) : null;
      if (!s || !c || c.length !== 3 || !c.every(Number.isFinite)) continue;
      if (!groups.has(s)) groups.set(s, []);
      groups.get(s).push({ name: String(b?.name || ""), x: c[0] });
    }
    for (const [s, items] of groups) {
      if (items.length < 6) continue;
      const cols = new Map();
      for (const it of items) {
        const k = Math.round(it.x * 2) / 2;
        if (!cols.has(k)) cols.set(k, []);
        cols.get(k).push(it.name);
      }
      if (cols.size < 3) continue;
      const counts = [...cols.values()].map((v) => v.length);
      if (Math.max(...counts) - Math.min(...counts) < 1) continue;
      const detail = [...cols.entries()].sort((a, b) => a[0] - b[0])
        .map(([x, names]) => `x≈${x} 有 ${names.length} 件（${names.slice(0, 4).join("、")}${names.length > 4 ? "…" : ""}）`);
      warnings.push(`同类台位（占地 ${s}m）**各列件数不一致**：${detail.join("；")}`
        + `——同一排的列件数应当相同。若参考图里某张只是"没盖布"，它**仍然是同一列的那一件**，不许再另算一件`);
    }
  }
  // ② **临床/仓储陈设套了居家家具模型**（用户 2026-11-05：停尸床渲成带床垫的居家床、货架渲成木书架）。
  //    纯名字规则，不做视觉判断：名字是停尸/医疗/仓储物件，asset 却是 bed/bookcase/sofa 这一族 → 白模一定像卧室。
  {
    const CLINICAL = /(停尸床|解剖台|手术台|病床|器械|义体架|置物架|货架|药柜|推车)/;
    const HOME_ASSET = /^(bed|bedDouble|bedSingle|bunkBed|loungeChair|chair|sofa|tableCoffee|bookcase|kitchen|bathroom|toilet|nightstand|drawer)/i;
    const seen = new Map();
    for (const b of list) {
      const nm = String(b?.name || "");
      const raw = String(b?.asset || "").replace(/\\/g, "/");
      const id = raw.split("/").pop().replace(/\.glb$/i, "");
      if (!nm || !id || !CLINICAL.test(nm) || !HOME_ASSET.test(id)) continue;
      const key = `${id}`;
      if (!seen.has(key)) seen.set(key, []);
      seen.get(key).push(nm);
    }
    for (const [id, names] of seen) {
      warnings.push(`**临床/仓储陈设套了居家家具模型** asset="${id}"：${names.slice(0, 6).join("、")}${names.length > 6 ? ` 等 ${names.length} 件` : ""}`
        + `——渲出来会是带床垫/木色的民用家具；改用盒子或 table/shelf 配方 + 冷色（不锈钢灰/白布白）`);
    }
  }
  return warnings;
}

// 空间结构摘要（**程序按 boxes 算出来的人话**，用户 2026-10-23：「拆解了但没有空间结构——长宽多少、东西怎么排列」）：
//   只做几何统计（净尺寸/长轴方向/行列位置），不判内容；给确认卡与总控看，便于人核"摆得对不对"。
export function describeLayout(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  if (!list.length) return "";
  // **世界尺寸**（2026-11-05 实障）：rotZ=90/270 会把盒子的局部 X/Y 换向——左/右墙就写成
  //   size [12,0.25,3] + rotZ:90（实际世界尺寸是 0.25×12）。以前这里直接读 size，净宽被算成 -4.0m、
  //   长轴也判反（用户在白模质检里看到的"宽 -4.0m"就是这么来的）。
  const worldSize = (b) => {
    const s = Array.isArray(b?.size) ? b.size.map(Number) : [];
    if (s.length !== 3) return s;
    const rz = Number(b?.rotZ) || 0;
    const quarter = Math.abs((((rz % 180) + 180) % 180)) === 90;
    return quarter ? [s[1], s[0], s[2]] : s;
  };
  const spanOf = (b, ax) => {
    const c = Number(b?.center?.[ax]);
    const s = Number(worldSize(b)[ax]);
    return Number.isFinite(c) && Number.isFinite(s) ? [c - s / 2, c + s / 2] : null;
  };
  const centerOf = (b, ax) => (Number.isFinite(Number(b?.center?.[ax])) ? Number(b.center[ax]) : NaN);
  const floor = list.find((b) => /(地面|地板|floor)/i.test(String(b?.name ?? "")));
  const fx = floor ? spanOf(floor, 0) : null;
  const fy = floor ? spanOf(floor, 1) : null;
  const ceil = list.find((b) => /(天花|吊顶|顶棚)/.test(String(b?.name ?? "")));
  const tops = list.map((b) => spanOf(b, 2)).filter(Boolean).map((s) => s[1]);
  const netH = ceil ? centerOf(ceil, 2) : Math.max(0, ...tops);
  const lines = [];
  // 净尺寸优先用**墙体**算（地面盒子常比房间大一圈：实测写成"宽 22m"是地面外沿，不是房间净宽）。
  const wallL = list.find((b) => /墙/.test(String(b?.name ?? "")) && /左/.test(String(b?.name ?? "")));
  const wallR = list.find((b) => /墙/.test(String(b?.name ?? "")) && /右/.test(String(b?.name ?? "")));
  const wallB = list.find((b) => /墙/.test(String(b?.name ?? "")) && /后/.test(String(b?.name ?? "")));
  const inner = (b, ax, sign) => {
    const c = centerOf(b, ax); const s = Number(worldSize(b)[ax]);
    if (!Number.isFinite(c) || !Number.isFinite(s)) return NaN;
    return c + sign * s / 2;
  };
  const wL = inner(wallL, 0, 1); const wR = inner(wallR, 0, -1);
  const wB = inner(wallB, 1, -1);
  const widthM = Number.isFinite(wL) && Number.isFinite(wR) ? wR - wL : (fx ? fx[1] - fx[0] : NaN);
  const depthM = Number.isFinite(wB) && fy ? wB - fy[0] : (fy ? fy[1] - fy[0] : NaN);
  if (Number.isFinite(widthM) && Number.isFinite(depthM)) {
    lines.push(`- 房间净尺寸：宽 ${widthM.toFixed(1)}m × 进深 ${depthM.toFixed(1)}m × 净高 ${Number(netH || 0).toFixed(1)}m`);
  } else if (fx && fy) {
    lines.push(`- 房间净尺寸：宽 ${(fx[1] - fx[0]).toFixed(1)}m × 进深 ${(fy[1] - fy[0]).toFixed(1)}m × 净高 ${Number(netH || 0).toFixed(1)}m`);
  }
  // 按"去掉方位后缀"的名字归组（…-左前 / …-左中 / …-右后 → 同一类），只列 ≥2 件的。
  const groups = new Map();
  for (const b of list) {
    const name = String(b?.name ?? "").trim();
    if (!name) continue;
    const base = name.replace(/[-_—]?(左|右|中|前|后|内|外|上|下|一|二|三|四|五|六|七|八|九|十|\d)+$/u, "").trim() || name;
    if (!groups.has(base)) groups.set(base, []);
    groups.get(base).push(b);
  }
  for (const [base, arr] of [...groups.entries()].filter(([, a]) => a.length >= 2).slice(0, 8)) {
    const sz = worldSize(arr[0]);
    const longAxis = sz.length === 3 && Math.abs(sz[0]) >= Math.abs(sz[1]) ? "沿 X（左右）" : "沿 Y（纵深）";
    const ys = [...new Set(arr.map((b) => centerOf(b, 1)).filter(Number.isFinite).map((v) => v.toFixed(1)))].sort((a, b) => a - b);
    const xs = [...new Set(arr.map((b) => centerOf(b, 0)).filter(Number.isFinite).map((v) => v.toFixed(1)))].sort((a, b) => a - b);
    lines.push(`- ${base}：${arr.length} 个，长轴${longAxis}；纵深位置 ${ys.join(" / ") || "?"}；横向位置 ${xs.join(" / ") || "?"}`);
  }
  // **单件也要列**（用户 2026-11-05 报障）：只列 ≥2 件的组，会把"唯一一件关键陈设"整条漏掉——
  //   实测停尸场拆解间：8 张盖布床都列了，唯一那张不锈钢解剖台（单件）没进质检清单，于是质检永远不核对它。
  //   这里补列"非建筑结构、最大边 ≥0.5m"的单件（最多 8 条）；墙/地面/天花/门/窗这类结构件不列（上面已按净尺寸带过）。
  const STRUCTURAL = /(地面|地板|天花|吊顶|顶棚|墙面|墙体|墙$|门洞|门框|门$|窗|台阶|楼梯)/;
  const singles = [...groups.entries()]
    .filter(([, a]) => a.length === 1)
    .map(([base, [b]]) => {
      const sz = worldSize(b);
      const longest = sz.length === 3 ? Math.max(...sz) : 0;
      return { base, b, sz, longest };
    })
    .filter((x) => Number.isFinite(x.longest) && x.longest >= 0.5 && !STRUCTURAL.test(x.base))
    .slice(0, 8);
  for (const x of singles) {
    const longAxis = x.sz.length === 3 && Math.abs(x.sz[0]) >= Math.abs(x.sz[1]) ? "沿 X（左右）" : "沿 Y（纵深）";
    const cx = centerOf(x.b, 0); const cy = centerOf(x.b, 1); const cz = centerOf(x.b, 2);
    const pos = `x=${Number.isFinite(cx) ? cx.toFixed(1) : "?"} y=${Number.isFinite(cy) ? cy.toFixed(1) : "?"} z=${Number.isFinite(cz) ? cz.toFixed(2) : "?"}`;
    lines.push(`- ${x.base}：1 个，长轴${longAxis}；位置 ${pos}；尺寸 ${x.sz.map((n) => Number(n).toFixed(2)).join("×")}m（只有一件，也要照参考图核对）`);
  }
  return lines.join("\n");
}

// 机位自检：把 Blender 真实射线结论翻成人能懂的告警（为什么优先用它：
//   用户 2026-10-16「机位这个必须要准确…如果被后面的物体挡住，这个肯定是不行的」——
//   JS 侧只能拿规格 center/size 当实心盒，asset（遮阳伞）/门洞会被误判；Blender 侧是对**真实网格**发射线）。
//   返回：warning 字符串数组（空数组＝没有命中任何一条）。
export function cameraWarnings(cameras, boxes, cameraChecks) {
  const warnings = [];
  const checks = Array.isArray(cameraChecks) ? cameraChecks : [];
  if (checks.length) {
    // ① Blender 真实射线结论。
    for (const c of checks) {
      if (!c) continue;
      const id = String(c.id || "?");
      // 看向未建模区域（2026-10-21）：不挡不黑也要报——视频模型会照着空白瞎编。
      //   **只陈述事实 + 两种改法**，不判室内外、也不强求补参考图（用户 2026-10-21 二次定稿：
      //   「别让我补图」——补建/改机位/要不要挂辅助环境图，由总控按当轮事实决定）。
      const ur = Number(c.unmodeledRatio);
      if (Number.isFinite(ur) && ur > 0.25) {
        warnings.push(`机位「${id}」有 ${Math.round(ur * 100)}% 的水平视野**看向未建模区域**（Blender 射线实测）——视频模型会照着空白瞎编；可以补建那一侧环境、把机位转回已建空间，或（场景确实需要时）挂一张辅助环境图当视频参考`);
      }
      if (c.ok) continue;
      const insideBy = String(c.insideBy || "");
      const blockedBy = String(c.blockedBy || "");
      if (insideBy) {
        warnings.push(`机位「${id}」落在实体「${insideBy}」**内部**（Blender 射线实测）——渲出来会是黑的，得把机位挪到空间里`);
      }
      if (blockedBy && blockedBy !== insideBy) {
        const hit = Number.isFinite(Number(c.hitDistance)) ? `${Number(c.hitDistance).toFixed(1)}m` : "?";
        const tgt = Number.isFinite(Number(c.targetDistance)) ? `${Number(c.targetDistance).toFixed(1)}m` : "?";
        warnings.push(`机位「${id}」的视线**被「${blockedBy}」挡住**（Blender 射线实测：命中距离 ${hit} < 到目标 ${tgt} − 容差）——画面里看不到你要拍的主体，得换机位或换角度`);
      }
      // **结果兜底**（2026-10-16 加）：Blender 渲完把图读回来量过——几乎整幅同一个颜色（空白/被糊满）。
      //   为什么不能只靠几何（射线/落体内）：实测院子 cam-C 就是几何推不出来的那种（机位到目标 0.93m、
      //   整幅被一个平面糊满，但不在实体内、首命中又是"目标自己"），只有"直接看结果图"才兜得住。
      if (c.blank) {
        warnings.push(`机位「${id}」渲出来是**空白/整幅一色**（Blender 读回渲染图实测）——多半是机位落在实体内、或被一个面糊满，画面里没有可看的东西，得换机位/退远/换角度`);
      }
    }
    return warnings;
  }
  // ② 回退：老 Blender/老产物没有 cameraChecks → 用 AABB 近似（文案注明"（近似判定）"，别让人误当准的）。
  for (const c of cameras || []) {
    for (const b of boxes || []) {
      if (insideBox(c.pos, b)) { warnings.push(`机位「${c.id}」落在盒子「${b.name}」**内部**（近似判定）——渲出来会是黑的，得把机位挪到空间里`); break; }
    }
    if (Array.isArray(c.lookAt)) {
      const hit = firstHit(c.pos, c.lookAt, (boxes || []).filter((b) => !insideBox(c.pos, b)));
      if (hit) warnings.push(`机位「${c.id}」的视线**被盒子「${hit}」挡住**（近似判定）——画面里看不到你要拍的主体，得换机位或换角度`);
    }
  }
  return warnings;
}

// 门洞/窗洞自检（用户 2026-10-21 最担心的那条："该是门的地方需要空出来，结果一面墙挡在那"）：
//   wall 配方保证这面墙自己不会把洞封上；这一条兜住**别的东西**（楼体附属几何、多摆的墙板）压在洞口里。
//   只陈述事实（哪个墙的第几个洞、被谁堵、重叠多大），改不改由 agent/人定。
export function doorwayWarnings(checks) {
  const out = [];
  for (const c of Array.isArray(checks) ? checks : []) {
    if (!c) continue;
    const kind = String(c.type || "") === "door" ? "门洞" : "窗洞";
    const ov = Array.isArray(c.overlap) ? c.overlap.join("×") : "";
    out.push(`墙「${c.wall}」的第 ${c.index} 个${kind}**被「${c.blockedBy}」堵住了**（Blender 实测：这块几何压进洞口 ${ov}m）——该空出来的地方必须真的空着，把它挪开或删掉`);
  }
  return out;
}

// **姿势库**（Quaternius「通用动作库」，46 个动作；文件里自带一个可被这些动作驱动的素模 Mannequin）。
//   站位里给了 `pose` 就用它——**素模能摆姿势**（站着/坐着/蹲着/走着…），比只有自带 idle 的成品模型合适。
//   清单是**结构事实**（程序只列名字），"该给谁摆什么"由 agent/人定。
export const POSE_LIBRARY = path.resolve(V2_ROOT, "..", "data", "pose_library",
  "gltf-universal-animation-library-main", "glTF", "AnimationLibrary_Godot_Standard.gltf");

// **躺姿校正档案**（用户 2026-10-25：「之前不是调整过一次人物模型躺姿的问题吗，调整后的数据你也没有保存啊」）：
//   放倒角 / 长轴纠偏角 / 收臂外偏 / 贴面高度百分位 这些**调定过的数**落在这一份 JSON 里，
//   每次渲白模都读它（whitemodel.py `--lie-fix`）——不再每次从零推导，人也可以直接改它微调。
//   档案缺某个姿势时，Blender 侧按默认口径摆一次并把结果写回（和 PREVIS_SPEC_VERSION 同思路：缺就生成一次）。
export const LIE_FIX_FILE = path.resolve(V2_ROOT, "..", "data", "pose_library", "lie-fix.json");

let _poseCache = null;
export async function listPoses() {
  if (_poseCache) return _poseCache;
  try {
    const raw = await fs.readFile(POSE_LIBRARY, "utf8");
    const g = JSON.parse(raw);
    _poseCache = (g.animations || []).map((a) => String(a?.name || "")).filter(Boolean);
  } catch {
    _poseCache = [];
  }
  return _poseCache;
}

// **程序自带姿态**（用户 2026-10-23）：动作库里只有站/坐/蹲/走/跑，没有"躺/趴"，可剧情里躺着说话很常见。
//   实测 job-c9aafe：原文「仰面躺在不锈钢台面上」，姿势库没有躺姿 → 预演 agent 把宗馨薇**站在台前地面**
//   （`space.json` 自己写着"站位仍在台前地面作可核位"），第二段又拿 `Sitting` 冒充躺 →
//   预演视频里人是站/坐的，正文却写躺着 → 视频模型每段自己猜躺的朝向（两段都成同一张躺着特写、朝向还不一致）。
//   这里的实现：**把人形整体放倒、背面贴到站位给的承载面高度**（不依赖动作库）；朝头方向仍由 heading 定。
//   `Lie_Supine`＝仰躺（面朝上）、`Lie_Prone`＝趴（面朝下）。本段里**保持不动**（预演视频不播"倒下"过程）。
export const LYING_POSES = ["Lie_Supine", "Lie_Prone"];
// `Sit_Legs_Straight`（用户 2026-11-08）＝**坐在台面/地面上、双腿伸直平放**（"和坐在地上一个效果"）。
//   动作库只有 `Sitting_*`＝坐椅子（大腿水平、小腿垂下、脚悬空），没有"坐在台面上两腿平摊"这一种；
//   这条由 whitemodel 在骨架上现摆现烘（以坐姿为底掰直小腿、整体沉到座面），**不是**动作库里的名字。
export const PROGRAM_POSES = [...LYING_POSES, "Sit_Legs_Straight"];
const LYING_SET = new Set(LYING_POSES.map((p) => p.toLowerCase()));
export function isLyingPose(pose) {
  return LYING_SET.has(String(pose || "").trim().toLowerCase());
}
// 给 agent 的**完整姿势清单**＝动作库 + 程序自带姿态（走位表的 action 只能逐字取这份清单）。
export async function listAllPoses() {
  return [...(await listPoses()), ...PROGRAM_POSES];
}

// 角色名 → 模型下标：稳定散列（同一个角色**跨场景**永远拿到同一个模型，不会一部戏换张脸）。
function stableIndex(str, n) {
  if (n <= 0) return -1;
  let h = 0;
  for (const ch of String(str || "")) h = (h * 31 + ch.codePointAt(0)) % 100000007;
  return h % n;
}

// ───────── 身高规范化（**只做确定性替换**，不靠 AI 猜）─────────
// 为什么必须做（用户 2026-10-17）：「一百三十左右」这种写法程序本该认得，不该退回默认 1.7m——
//   这类"看得懂但没解析"的规则活正是程序该干的。但**拿不准就绝不转**：宁可走 warning，也不要把 103/130 猜错。
const HEIGHT_CN_DIGITS = { 零: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
// 中文数字（只支持身高语境里的 0–199）：一百三十 / 一百三 / 一百零三 / 三十五 / 十五 …
// 规则写死："一百三"＝130（口语省略十位），"一百零三"＝103（有"零"就是补位）。
function chineseHeightInt(text) {
  const s = String(text || "").replace(/两/g, "二");
  if (!s || /[^零一二三四五六七八九十百]/.test(s)) return null;
  let total = 0;
  let pending = null;
  let afterZero = false;
  for (const ch of s) {
    if (ch === "零") { afterZero = true; pending = null; continue; }
    if (ch in HEIGHT_CN_DIGITS) { pending = HEIGHT_CN_DIGITS[ch]; continue; }
    if (ch === "十") { total += (pending == null ? 1 : pending) * 10; pending = null; continue; }
    if (ch === "百") { total += (pending == null ? 1 : pending) * 100; pending = null; continue; }
    return null;
  }
  if (pending != null) {
    // 末尾裸数字：百位后没写"十"且也没写"零" → 口语的十位（一百三＝130）；否则就是个位（一百零三＝103、一百三十五＝135）
    if (total >= 100 && !s.includes("十") && !afterZero) total += pending * 10;
    else total += pending;
  }
  return total > 0 ? total : null;
}

// 身高文本 → 厘米（确定性）。返回 { ok, cm, meters, reason }；拿不准时 ok:false（调用方记 warning）。
export function normalizeHeightCm(raw) {
  let text = String(raw ?? "")
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xFEE0)) // 全角数字
    .replace(/\s+/g, "")
    .replace(/[，,。；;、]/g, "");
  if (!text) return { ok: false, cm: null, meters: null, reason: "height 为空" };
  text = text
    .replace(/^身高[:：]?/, "")
    .replace(/^(大约|大概|约|差不多|大致|将近|近|有)/, "");
  if (/(左右|上下)$/.test(text)) text = text.replace(/(左右|上下)$/, "");   // "左右/上下"是同一个数的近似说法，可确定性取这个数
  // 只要出现这些词就说明**数值本身不确定**——不转，交给 warning（不猜）。
  if (/[几多来余]|出头|不到|不足|超过/.test(text)) {
    return { ok: false, cm: null, meters: null, reason: `含不确定词（${text}）` };
  }

  const plausible = (cm) => Number.isFinite(cm) && cm >= 60 && cm <= 250;

  // ① 带单位：168cm / 1.68m / 170厘米 / 1米68
  let m = text.match(/^(\d+(?:\.\d+)?)(?:cm|厘米|公分)$/i);
  if (m) {
    const cm = Number(m[1]);
    return plausible(cm) ? { ok: true, cm, meters: cm / 100 } : { ok: false, cm: null, meters: null, reason: `数值不落在 60–250cm` };
  }
  m = text.match(/^(\d+(?:\.\d+)?)(?:m|米)$/i);
  if (m) {
    const cm = Number(m[1]) * 100;
    return plausible(cm) ? { ok: true, cm, meters: cm / 100 } : { ok: false, cm: null, meters: null, reason: `数值不落在 0.6–2.5m` };
  }
  m = text.match(/^(\d+)(?:m|米)(\d{1,2})$/i);
  if (m) {
    // "1米68"：后面的数字按厘米补足；"1米3"这种一位数按"十厘米"理解（＝1.30m）
    const cm = Number(m[1]) * 100 + (m[2].length === 1 ? Number(m[2]) * 10 : Number(m[2]));
    return plausible(cm) ? { ok: true, cm, meters: cm / 100 } : { ok: false, cm: null, meters: null, reason: `数值不落在 60–250cm` };
  }
  // ② 裸数字：>3 当厘米（170），否则当米（1.7）
  m = text.match(/^(\d+(?:\.\d+)?)$/);
  if (m) {
    const n = Number(m[1]);
    const cm = n > 3 ? n : n * 100;
    return plausible(cm) ? { ok: true, cm, meters: cm / 100 } : { ok: false, cm: null, meters: null, reason: `数值不落在合理身高范围` };
  }

  // ③ 中文：一米三 / 一米六五 / 一米零三
  m = text.match(/^([一二两三四五六七八九])米([零一二三四五六七八九]{0,2})$/);
  if (m) {
    const base = HEIGHT_CN_DIGITS[m[1]] * 100;
    const rest = m[2];
    let cm = base;
    if (rest.length === 1) cm += HEIGHT_CN_DIGITS[rest] * 10;            // 一米三 → 1.30m
    else if (rest.length === 2) {
      cm += rest[0] === "零"
        ? HEIGHT_CN_DIGITS[rest[1]]                                      // 一米零三 → 1.03m
        : HEIGHT_CN_DIGITS[rest[0]] * 10 + HEIGHT_CN_DIGITS[rest[1]];    // 一米六五 → 1.65m
    }
    return plausible(cm) ? { ok: true, cm, meters: cm / 100 } : { ok: false, cm: null, meters: null, reason: `数值不落在 60–250cm` };
  }

  // ④ 中文：一百三十 / 一百三 / 一百零三 / 一百六十五（无单位，按厘米）
  m = text.match(/^([零一二两三四五六七八九十百]{1,6})$/);
  if (m) {
    const cm = chineseHeightInt(m[1]);
    return plausible(cm)
      ? { ok: true, cm, meters: cm / 100 }
      : { ok: false, cm: null, meters: null, reason: `中文数字解析不出合理身高（${m[1]}）` };
  }

  return { ok: false, cm: null, meters: null, reason: "不认识的身高写法" };
}

// 从 roles.json 取身高（米）：能确定性规范化就用；取不到返回 null + **一条如实 warning**（不再静默回落默认值）。
export function actorHeight(role) {
  const name = String(role?.name || "?").trim();
  const raw = String(role?.height ?? "").trim();
  const norm = normalizeHeightCm(raw);
  if (!norm.ok) {
    return { meters: null, warning: `角色「${name}」没读到身高（height="${raw || "(空)"}"）→ 按默认 ${ACTOR_DEFAULT_SIZE[2]}m 建` };
  }
  return { meters: norm.meters, warning: null };
}

// 组装 Blender 规格（**纯搬运**；导出供测试直接核"搬运没走样"）。
export async function buildSpec(jobId, scene) {
  const key = safeName(scene, "scene");
  const spaceRes = await readState(jobId, `scene3d/${key}/space.json`);
  if (!spaceRes.ok) {
    return { ok: false, error: `没有空间白模规格 scene3d/${key}/space.json——先让预演 agent 把「${scene}」的空间拆成白模规格（或由人给），再渲。` };
  }
  const boxes = Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [];
  if (!boxes.length) return { ok: false, error: `space.json 里没有 boxes（没有任何空间体，渲不出东西）` };

  const reg = await getSceneRegistry(jobId, scene);
  const cameras = (reg?.cameras || []).filter((c) => Array.isArray(c.pos) && c.pos.length === 3);
  const slots = (reg?.slots || []).filter((s) => Array.isArray(s.pos) && s.pos.length === 3);
  if (!cameras.length) {
    return { ok: false, error: `位置注册表里「${scene}」没有带坐标的机位（cameras）——先在预演/站位这一步定机位（谁站哪、机位在哪一侧），再渲。` };
  }

  const rolesRes = await readState(jobId, "roles.json");
  const roles = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
  const charAssets = (await listAssets()).filter((id) => /^character-/.test(id));   // 退路：Kenney 方块人
  const peopleAssets = await listPeople();                                          // 优先：真实比例人形
  const pool = peopleAssets.length ? peopleAssets : charAssets;
  const poseLibOk = await fs.access(POSE_LIBRARY).then(() => true).catch(() => false);
  const actors = [];
  const legend = {};
  const warnings = [];
  const usedPick = new Set();                          // 本场景已经用掉的模型：避免两个角色长一样
  for (let i = 0; i < slots.length; i += 1) {
    const s = slots[i];
    const who = String(s.occupant || "").trim();
    if (!who) continue;                                 // 空槽位不画人（只画空间）
    const role = roles.find((r) => String(r?.name || "").trim() === who) || null;
    let height = actorHeight(role);
    if (height.warning) warnings.push(height.warning);   // 读不到身高：如实记一条（不静默用默认值顶掉）
    if (!height.meters && !String(role?.height || "").trim()) {
      const guess = descriptorHeight(who);
      if (guess) {
        height = { meters: guess, warning: null };
        warnings.push(`角色「${who}」在角色设定里没有身高 → 按名字描述词取 ${guess}m（预设，可在角色设定里改）`);
      }
    }
    const h = height.meters;
    const size = h ? [ACTOR_DEFAULT_SIZE[0], ACTOR_DEFAULT_SIZE[1], h] : ACTOR_DEFAULT_SIZE.slice();
    const color = ACTOR_COLORS[i % ACTOR_COLORS.length];
    // 站位给了 `pose` → 用**姿势库里的素模**（能摆 46 种姿势：站/坐/蹲/走/抽烟…），并按角色配色刷一遍；
    //   没给 pose → 还是用现成的成品模型（自带 idle，站得自然）。
    const wantPose = String(s.pose || "").trim();
    const lying = isLyingPose(wantPose);
    // **承载面高度**（用户 2026-10-23）：pos[2] 是这个人"踩/躺"在哪个面上（地面 0；台面就写台面高度）。
    //   以前一律按站姿把脚放到 z=0，于是"躺在台面上的人"被放到了台前地面（job-c9aafe）。
    //   **`on` 优先于 pos.z**：站位写「躺在解剖台上」而 pos.z=0（地面）时，照 pos.z 放人＝把人塞进台子内部，
    //   俯拍台面的镜头整帧纯色（2026-11-06 job-49e157 实障）。承载面取那件体量的顶面。
    const onZ = slotSupportZ(s, boxes);
    const groundZ = onZ;
    if (Number.isFinite(Number(s.pos[2])) && Math.abs(onZ - Number(s.pos[2])) > 0.05) {
      warnings.push(`站位「${s.id}」（${who}）写的是站在/躺在「${String(s.on || "").trim()}」上，但 pos.z=${Number(s.pos[2])}；已把承载面按体量顶面取到 ${onZ}m（否则人会陷进体量里）`);
    }
    let pick = "";
    let pose = "";
    let forceTint = false;
    if (wantPose && poseLibOk) {
      pick = "mannequin-poses";     // 名字只用于 legend 展示；真正落给 Blender 的是下面的绝对路径
      pose = wantPose;
      forceTint = true;
    } else {
      if (wantPose && !poseLibOk) warnings.push(`站位「${s.id}」要姿势「${wantPose}」，但姿势库文件不在（${POSE_LIBRARY}）→ 这个人退回成品模型 + 自带 idle`);
      if (pool.length) {
        let k = stableIndex(who, pool.length);
        for (let step = 0; step < pool.length && usedPick.has(pool[k]) && usedPick.size < pool.length; step += 1) {
          k = (k + 1) % pool.length;
        }
        pick = pool[k];
        usedPick.add(pick);
      }
    }
    // **躺/趴的人也用人形素模**（用户 2026-10-25 报障：「人形怎么是用方块做的」）：
    //   姿势库在 → 用素模（真实人形）+ 姿势名 + `lie:true`，仰面由 whitemodel 的放倒/滚转校正保证；
    //   姿势库不在（或这个站位没给躺姿名）→ 才退回参数化代理（方块），并在 warnings 里如实记一条。
    const usePoseLib = Boolean(pose && poseLibOk);
    const asset = lying
      ? (usePoseLib ? POSE_LIBRARY : null)
      : (pose ? POSE_LIBRARY : (pick ? await resolveAssetPath(pick) : null));
    if (lying && !usePoseLib) {
      warnings.push(`站位「${s.id}」（${who}）要躺/趴，但没有可用的姿势库（${POSE_LIBRARY}）或没给躺姿名 → 这个人只能用参数化方块代理`);
    }
    actors.push({
      name: who, slot: s.id,
      // 站/坐/蹲：老口径不变（脚落在承载面上）；躺/趴：center 只用于"人物可见性采样"，高度取身体厚度中心
      //   （真正贴面在 Blender 里按实测包围盒落，见 whitemodel._place_asset）。
      center: [s.pos[0], s.pos[1], lying ? groundZ + 0.18 : groundZ + size[2] / 2],
      groundZ,
      size, facing: String(s.facing || ""), rotZ: Number(s.heading) || 0, color,
      ...(lying ? { lie: true } : {}),
      ...(pose ? { pose, forceTint } : {}),
      ...(lying ? { forceTint } : {}),
      ...(asset ? { asset } : {}),
    });
    legend[s.id] = {
      occupant: who, color,
      asset: lying
        ? (usePoseLib ? `姿势库素模（${pose}）+ 躺姿校正（data/pose_library/lie-fix.json）` : "（参数化躺姿代理：仰面/头脚方向确定）")
        : (pick || "（没有人物模型，用参数化代理）"),
      ...(pose ? { pose } : {}), ...(lying ? { lie: true } : {}),
    };
  }

  // 空间体：agent 写了 `asset` 就用下载的模型（建筑/伞棚…）；名字对不上或没写 → 退回参数化体量（并如实记一条）。
  const boxesOut = [];
  // **人物不要既当 actor 又当体量**（2026-11-03 实障 job-c47d50 停尸场外走廊）：
  //   space.json 里模型给站位角色各写了一个"近似体量"方块（名字就叫「宗馨薇」…），
  //   buildSpec 又按站位生成了 actor 模型 → 同一个位置渲出"人 + 一个立方体"，看起来像重复判定。
  //   规则：体量名与 actor 名逐字相同 → 该体量不建（人物由 actor 承载，位置一致）。
  const actorNames = new Set(actors.map((a) => String(a.name || "").trim()).filter(Boolean));
  const shadowedByActor = [];
  for (const b of boxes) {
    const boxName = String(b?.name || "").trim();
    if (boxName && actorNames.has(boxName)) {
      shadowedByActor.push(boxName);
      continue;
    }
    const want = String(b?.asset || "").trim();
    const abs = want ? await resolveAssetPath(want) : null;
    if (want && !abs) warnings.push(`boxes「${String(b?.name || "?")}」的 asset「${want}」不在 assets/3d 里 → 该体量按参数化白模出`);
    // 圆柱写成"大直径 + 极薄高" → 其实是**一块大圆盘**（想建横杆/线缆时最容易这么错），如实记一条。
    const sz = Array.isArray(b?.size) ? b.size.map(Number) : [];
    if (String(b?.shape || "box") === "cylinder" && sz.length === 3 && Number.isFinite(sz[0]) && Number.isFinite(sz[2])
        && sz[0] > 1 && sz[0] > sz[2] * 10) {
      warnings.push(`boxes「${String(b?.name || "?")}」是圆柱但 size=[${sz.join(",")}]（直径 ${sz[0]}m、高 ${sz[2]}m）——那其实是**一块大圆盘**；横杆/线缆要用细方盒或 rotX:90 放倒`);
    }
    // **形状配方**（preset）：形状怎么拼是**程序**的事，"这里有什么/在哪/多大/几格"才是 agent 的判断——
    //   所以配方名与配方参数必须原样透传给 Blender，丢了它白模就退回占位方块（实测：屏墙渲成一整块灰板）。
    const preset = String(b?.preset || "").trim();
    // **size 是局部口径（长 × 厚），rotZ 只决定朝向**：Blender 先按 size 造体量、再绕 Z 转。
    //   这里必须**原样透传**——再按 rotZ 折一次轴就是双重旋转（实测 2026-10-29：左右墙被转成横贯房间的墙、
    //   货架层板伸进过道，看着像"第二排多了一面墙"）。
    const size = Array.isArray(b?.size) && b.size.length === 3 && b.size.every((v) => Number.isFinite(Number(v)))
      ? b.size.map(Number)
      : [1, 1, 1];
    boxesOut.push({
      name: String(b?.name || "box"), center: b?.center || [0, 0, 0], size,
      color: b?.color || null, shape: String(b?.shape || "box"),
      rotX: Number(b?.rotX) || 0, rotZ: Number(b?.rotZ) || 0, emit: Number(b?.emit) || 0,
      // **可动件**（2026-11-03 用户定：白模不能只有静物，神似就靠动作）：
      //   `pivot`＝世界坐标的合页/转轴点，`spin`＝[{t:秒, deg:度}] 绕世界 Z 轴转。原样透传给 Blender，
      //   漏传就等于把门焊死（静帧也看不出来"这门能开"）。
      ...(Array.isArray(b?.pivot) && b.pivot.length === 3 && b.pivot.every((v) => Number.isFinite(Number(v)))
        ? { pivot: b.pivot.map(Number) } : {}),
      ...(Array.isArray(b?.spin) && b.spin.length
        ? { spin: b.spin.map((k) => ({ t: Number(k?.t) || 0, deg: Number(k?.deg) || 0 })) } : {}),
      ...(preset ? {
        preset,
        cols: Number(b?.cols) || 0, rows: Number(b?.rows) || 0,
        crates: b?.crates == null ? null : Number(b.crates), count: Number(b?.count) || 0,
        screenColor: b?.screenColor || null, clothColor: b?.clothColor || null, itemSize: b?.itemSize || null,
        // itemColor：`row` 配方里每个挂物/立物的颜色（灯盘、挂肉、货架上的货）——**漏传就退回默认的暖褐色**，
        //   实测（job-d24963）agent 写的是冷白/蓝的灯盘，渲出来却成了一排"木鼓"。
        itemColor: b?.itemColor || null,
        // 组合原语（frame/array/row/stack/panel）的参数量也**原样透传**（丢了就退回默认值，白模就不是 agent/人想要的那个形状）。
        layers: Number(b?.layers) || 0, gap: Number(b?.gap) || 0, protrude: Number(b?.protrude) || 0,
        inset: Number(b?.inset) || 0, face: Number(b?.face) || 0,
        bar: Number(b?.bar) || 0, axis: b?.axis || null, orient: b?.orient || null,
        memberColor: b?.memberColor || null,
        // **wall 配方的门洞/窗洞**：这是"该是门的地方必须空着"的唯一依据——
        //   漏传就等于把墙当成一整块实心盒子砌死（实测 2026-10-21 job-0d54a2：门口被自家外墙封死，
        //   Blender 射线从门洞正中打出去命中「主楼外墙·墙段1」@0.45m）。**必须原样透传，不许省**。
        ...(Array.isArray(b?.openings) ? { openings: b.openings } : {}),
        ...(b?.trim == null ? {} : { trim: Number(b.trim) }),
        ...(b?.trimColor ? { trimColor: b.trimColor } : {}),
        // backing 是布尔：只在**显式为 false** 时透传 false；其余（含没写）一律不传 ⇒ Blender 侧取默认（要底板），
        //   这样"没写"与"写 true"语义一致，不改变默认行为。
        backing: b?.backing === false ? false : undefined,
      } : {}),
      // **有 openings 就必须透传**（2026-11-03 实障）：以前它只写在 preset 分支里，
      //   模型给一面"没写 preset 的普通墙"开门洞时，openings 在 JS 这一层就被丢了——
      //   Blender 收到的是实心墙，门洞根本不存在（停尸场拆解间就是这样）。
      ...(Array.isArray(b?.openings) && b.openings.length ? { openings: b.openings } : {}),
      ...(abs ? { asset: abs } : {}),
      ...(Array.isArray(b?.assetTint) ? { assetTint: b.assetTint } : {}),
    });
  }

// 已建体量的整体包围盒（给"整间全景"检查机位算位置用；只读已落盘规格，不做内容判断）。
function boxBounds(boxes) {
  let minX = Infinity; let maxX = -Infinity; let minY = Infinity; let maxY = -Infinity; let maxZ = -Infinity;
  for (const b of Array.isArray(boxes) ? boxes : []) {
    const c = b?.center; const s = b?.size;
    if (!Array.isArray(c) || !Array.isArray(s)) continue;
    const n = [c[0], c[1], c[2], s[0], s[1], s[2]].map(Number);
    if (!n.every(Number.isFinite)) continue;
    minX = Math.min(minX, n[0] - n[3] / 2); maxX = Math.max(maxX, n[0] + n[3] / 2);
    minY = Math.min(minY, n[1] - n[4] / 2); maxY = Math.max(maxY, n[1] + n[4] / 2);
    maxZ = Math.max(maxZ, n[2] + n[5] / 2);
  }
  return Number.isFinite(minX) ? { minX, maxX, minY, maxY, maxZ } : null;
}

// **检查机位必须有一台"整间全景"**（用户 2026-10-25 报障：三个机位都看不全环境，3 排停尸床只看到 1 排）：
//   程序按**地面范围**算一台"室内角、贴顶棚、16mm 广角俯看"，保证整间地面都在画面里。
//   这是**结构问题**（算出能看全的机位），不是内容判断——分镜该用哪台照旧由模型定。
//   为什么不用整体包围盒（2026-10-25 实测 job-071402）：包围盒把外廊墙/室外附属体量也算进来，
//   机位落到了房间外 [-17.5, 0.5] → 视线被墙挡住、人物完全看不见，等于白加一台。
function floorBounds(boxes) {
  const floor = (Array.isArray(boxes) ? boxes : []).find((b) => /地面|地板|地坪|floor/i.test(String(b?.name || "")));
  if (!floor) return null;
  const n = [floor?.center?.[0], floor?.center?.[1], floor?.size?.[0], floor?.size?.[1]].map(Number);
  if (!n.every(Number.isFinite)) return null;
  return { minX: n[0] - n[2] / 2, maxX: n[0] + n[2] / 2, minY: n[1] - n[3] / 2, maxY: n[1] + n[3] / 2 };
}

// 房间可用体积（机位夹取用）：水平用**地面范围**；顶部优先"天花底"，没建天花就用**墙顶**，再退包围盒。
//   实测 2026-10-29 job-1ea7f1：这场没建天花 → 覆盖搜索把 cam-ref 抬到 z=3.5（净高只有 3m，机位跑到天花板上面），
//   渲出来是"从屋顶往下看一排巨大的白床"。机位绝不能出房间。
function roomVolume(boxes) {
  const list = Array.isArray(boxes) ? boxes : [];
  const f = floorBounds(boxes);
  const ceil = list.find((b) => /天花|顶棚|屋顶|吊顶|ceiling/i.test(String(b?.name || "")));
  const ceilBottom = ceil && Array.isArray(ceil.center) && Array.isArray(ceil.size)
    ? Number(ceil.center[2]) - Math.abs(Number(ceil.size[2])) / 2 : NaN;
  const wallTop = Math.max(0, ...list
    .filter((b) => /墙|wall/i.test(String(b?.name || "")) && Array.isArray(b?.center) && Array.isArray(b?.size))
    .map((b) => Number(b.center[2]) + Math.abs(Number(b.size[2])) / 2)
    .filter((v) => Number.isFinite(v)));
  const bnd = boxBounds(boxes);
  const top = Number.isFinite(ceilBottom) ? ceilBottom : (wallTop > 0 ? wallTop : (bnd ? bnd.maxZ : Infinity));
  if (!f) return Number.isFinite(top) ? { minX: -Infinity, maxX: Infinity, minY: -Infinity, maxY: Infinity, top } : null;
  return { ...f, top };
}

// ── 机位覆盖自检（纯几何，2026-10-28）──
// 事故 job-d28414：3×3 停尸床建对了、参考图也是 3×3，但 cam-ref 站在近端门口、24mm、俯角只有 -3.3°，
//   最近一排离机位 1.4m，落在画面下沿之外 → 白模的"参考视角"直接略过第一排，后面机位/走位全跟着错。
// 这里把体量中心投到画面，要求 ≥90% 在框内；不达标就按「抬高机位 / 加大俯角 / 换广角」搜索第一个达标组合。
function lensTan(lens) {
  const f = Number(String(lens ?? "").replace(/[^\d.]/g, "")) || 24;
  return 18 / f;                       // 36mm 全画幅：半宽 = 18mm
}
function frameCoverage(cam, boxes) {
  const pos = Array.isArray(cam?.pos) ? cam.pos.map(Number) : null;
  const target = Array.isArray(cam?.lookAt) ? cam.lookAt.map(Number) : null;
  if (!pos || !target || !pos.every(Number.isFinite) || !target.every(Number.isFinite)) return 1;
  let fx = target[0] - pos[0], fy = target[1] - pos[1], fz = target[2] - pos[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  // right = fwd × up(0,0,1) 归一化；up = right × fwd
  let rx = fy * 1 - fz * 0, ry = fz * 0 - fx * 1, rz = 0;
  const rl = Math.hypot(rx, ry, rz) || 1;
  rx /= rl; ry /= rl; rz /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  const tanH = lensTan(cam?.lens);
  const tanV = tanH * (9 / 16);
  const pts = (Array.isArray(boxes) ? boxes : []).filter((b) => {
    const n = String(b?.name || "");
    if (/地面|地板|地坪|天花|顶棚|屋顶|吊顶|^墙|墙面|墙壁|floor|ceiling/i.test(n)) return false;
    if (!Array.isArray(b?.center) || b.center.length !== 3 || !b.center.every((v) => Number.isFinite(Number(v)))) return false;
    // **吊在顶上的灯具/吊挂件不算"参考视角要核的布局"**：它们会把覆盖率往上抬，逼着机位越抬越高
    //   （实测 job-1ea7f1：12 盏顶灯把 1.5m 平视的覆盖率压到 50%，程序只好把机位抬到 2.6m）。
    //   参考视角要核的是"几排台子、过道、两侧货架"——贴地/家具这类才算。
    if (Number(b.center[2]) > 2.2) return false;
    return true;
  });
  if (!pts.length) return 1;
  let inside = 0;
  for (const b of pts) {
    const dx = Number(b.center[0]) - pos[0];
    const dy = Number(b.center[1]) - pos[1];
    const dz = Number(b.center[2]) - pos[2];
    const z = dx * fx + dy * fy + dz * fz;
    if (z < 0.25) continue;                       // 在机位背后
    const x = (dx * rx + dy * ry + dz * rz) / z / tanH;
    const y = (dx * ux + dy * uy + dz * uz) / z / tanV;
    if (Math.abs(x) <= 0.95 && Math.abs(y) <= 0.95) inside += 1;
  }
  return inside / pts.length;
}

function refineRefCamera(camOut, boxes) {
  const ref = camOut.find((c) => String(c?.id || "") === "cam-ref");
  if (!ref || !Array.isArray(ref.pos) || !Array.isArray(ref.lookAt)) return null;
  // **先把机位夹回房间里**（用户 2026-10-29：机位跑到天花板上面 → 渲出来是"从屋顶往下看一排大白床"）。
  //   夹取用程序算的房间体积（地面范围 + 天花底/墙顶），不从"有没建天花"赌。
  const room = roomVolume(boxes);
  const clampPos = (p) => {
    const out = p.map(Number);
    if (room && Number.isFinite(room.minX)) {
      out[0] = Math.min(Math.max(out[0], room.minX + 0.35), room.maxX - 0.35);
      out[1] = Math.min(Math.max(out[1], room.minY + 0.35), room.maxY - 0.35);
    }
    if (Number.isFinite(room?.top)) out[2] = Math.min(out[2], room.top - 0.3);
    out[2] = Math.max(out[2], 1.0);
    return out;
  };
  const before = frameCoverage(ref, boxes);
  const base = { pos: clampPos(ref.pos), look: ref.lookAt.map(Number), lens: String(ref.lens ?? "") };
  const clamped = Math.hypot(base.pos[0] - Number(ref.pos[0]), base.pos[1] - Number(ref.pos[1]), base.pos[2] - Number(ref.pos[2])) > 0.01;
  // **不许再"抬到顶"，也不许往下压**（用户 2026-10-29：「这是参考图机位吗？这也太低了吧」）：
  //   参考机位是模型**照着参考图**给的高度（通常 1.5–1.8m 平视）——程序只允许在**原高度**上换更广的焦段/微调俯角；
  //   只有覆盖率低到 70% 以下（近排基本看不见）才允许**小幅抬高**（最多 +0.8m，且不穿顶棚）。
  const lensNum = Number(String(base.lens).replace(/[^\d.]/g, "")) || 24;
  // 焦段只往"更广"走（24→20→16），**最低 16mm**：实测 job-679c76 为了"覆盖更多体量"一路降到 8mm，
  //   渲出来是鱼眼贴地，参考视角只剩一只脚（用户 2026-11-06 报障）。参考图是平视广角，16mm 已经够广。
  const lensOpts = [...new Set([lensNum, lensNum - 4, lensNum - 8, 16].map((v) => Math.max(16, v)))];
  // 机位最高只能到"天花底/墙顶"下方（没有天花也要有上限，否则会穿出屋顶）。
  const maxZ = Number.isFinite(room?.top) ? room.top - 0.3 : Infinity;
  // 夹取后的机位也要算一次覆盖率（相机挪进房间后画面会变）。
  const baseCam = { id: ref.id, pos: base.pos, lookAt: base.look, lens: base.lens };
  const baseCov = frameCoverage(baseCam, boxes);
  const evalAt = (z) => {
    let bestAtZ = null;
    // 俯角只允许小幅微调（±0.4m），且视线落点**不低于 0.8m**——不许再把镜头压到地面去换覆盖率。
    for (const tdz of [0, -0.2, -0.4, 0.2]) {
      for (const lens of lensOpts) {
        const cand = {
          id: ref.id,
          pos: [base.pos[0], base.pos[1], z],
          lookAt: [base.look[0], base.look[1], Math.max(0.8, base.look[2] + tdz)],
          lens: String(lens),
        };
        const cov = frameCoverage(cand, boxes);
        const cost = Math.abs(tdz) + Math.abs(lens - lensNum) / 10;
        if (!bestAtZ || cov > bestAtZ.cov + 1e-6 || (Math.abs(cov - bestAtZ.cov) < 1e-6 && cost < bestAtZ.cost)) {
          bestAtZ = { cov, pos: cand.pos, look: cand.lookAt, lens: cand.lens, cost };
        }
      }
    }
    return bestAtZ;
  };
  // 先在**原高度**找最好的焦段/俯角；只有覆盖率 <70% 才小幅抬高。
  let best = evalAt(base.pos[2]) || { cov: baseCov, pos: base.pos, look: base.look, lens: base.lens, cost: 0 };
  if (best.cov < 0.7) {
    for (const dz of [0.2, 0.4, 0.6, 0.8]) {
      const z = Math.min(base.pos[2] + dz, maxZ);
      if (!(z > base.pos[2] + 0.01)) break;
      const cand = evalAt(z);
      if (cand && cand.cov > best.cov + 0.02) best = { ...cand, lifted: Number(dz.toFixed(2)) };
    }
  }
  const moved = Math.abs(best.pos[2] - base.pos[2]) > 0.01
    || String(best.lens) !== String(base.lens)
    || Math.abs(best.look[2] - base.look[2]) > 0.01;
  if (!moved && !clamped) return { before, after: baseCov, changed: false };
  ref.pos = best.pos;
  ref.lookAt = best.look;
  ref.lens = best.lens;
  const why = `在**原机位高度** ${best.pos[2].toFixed(2)}m 上换到能覆盖 ${(best.cov * 100).toFixed(0)}% 的焦段/俯角`
    + (best.lifted ? `（覆盖太低，抬高了 ${best.lifted}m）` : "（不抬机位）");
  ref.desc = `${ref.desc || ""}（程序修正：原机位只覆盖 ${(before * 100).toFixed(0)}% 的体量、把最近一排拍出画面；`
    + `${why}${clamped ? "，并把机位夹回房间内" : ""}）`.trim();
  return { before, after: best.cov, changed: true, clamped, pos: ref.pos, lookAt: ref.lookAt, lens: ref.lens };
}

function ensureOverviewCamera(camOut, boxes) {
  if (!Array.isArray(camOut) || camOut.some((c) => String(c?.id) === "cam-over")) return camOut;
  const bnd = boxBounds(boxes);
  if (!bnd) return camOut;
  // 水平范围优先用地面（人真正活动的那块）；地面没写/太小才退回包围盒。
  const f = floorBounds(boxes);
  const hb = f && (f.maxX - f.minX) >= 2 && (f.maxY - f.minY) >= 2 ? f : bnd;
  const cx = (hb.minX + hb.maxX) / 2;
  const cy = (hb.minY + hb.maxY) / 2;
  // 顶棚底：有"天花板/顶棚"这一类体量就用它，没写就用最高体量的顶。
  const ceil = (Array.isArray(boxes) ? boxes : []).find((b) => /天花|顶棚|屋顶|ceiling/i.test(String(b?.name || "")));
  const ceilBottom = ceil && Array.isArray(ceil.center) && Array.isArray(ceil.size)
    ? Number(ceil.center[2]) - Number(ceil.size[2]) / 2
    : bnd.maxZ;
  // 机位高度取"顶棚底往下 0.9m"——**低于吊灯**（这类手术灯/吊灯底部常在顶棚下 0.4–0.6m）：
  //   贴着顶棚（-0.35m）放会和吊灯同一高度，灯罩会糊掉半幅画面（实测 job-c47d50 cam-over 左半边全是灯盘）。
  const z = Math.max(1.8, (Number.isFinite(ceilBottom) ? ceilBottom : bnd.maxZ) - 0.9);
  // 全景机位**不许落在实体里、视线也不许被实体挡住**（2026-11-03 实障 job-c47d50：原来固定取室内一角，
  //   这个场景左上角正好在「手术无影灯」灯罩内 → 渲出一张全黑图，还连带报"三个人完全被挡"）。
  //   做法（纯几何）：在地面范围内按网格试位（先贴边、再往里挪），取第一个不在实体里、到中心视线不被挡的点；
  //   全都不行才退回原来那个角点（如实写着）。
  // 视线目标抬到 **1.0m**（不是 0.6）：0.6m 正好在台面高度（0.75）以下——射线会"命中中心那张台子"，
  //   于是每个候选位都被判"被挡"、退回原来的角点。1.0m 仍在吊灯（2.5m）之下，俯看整间不受影响。
  const lookAt = [cx, cy, 1.0];
  const solids = Array.isArray(boxes) ? boxes : [];
  const clearAt = (p) => !solids.some((b) => insideBox(p, b, 0.05)) && !firstHit(p, lookAt, solids, true);
  const inset = 1.2;
  let px = Math.min(Math.max(hb.minX + inset, hb.minX + 0.1), hb.maxX - 0.1);
  let py = Math.min(Math.max(hb.minY + inset, hb.minY + 0.1), hb.maxY - 0.1);
  const fractions = [0.15, 0.3, 0.5, 0.7, 0.85];
  for (const fx of fractions) {
    let found = false;
    for (const fy of fractions) {
      const x = hb.minX + (hb.maxX - hb.minX) * fx;
      const y = hb.minY + (hb.maxY - hb.minY) * fy;
      if (clearAt([x, y, z])) { px = x; py = y; found = true; break; }
    }
    if (found) break;
  }
  camOut.push({
    id: "cam-over",
    pos: [px, py, z],
    lookAt,
    lens: 16,
    desc: "整间全景（程序按地面范围算：室内无遮挡处、贴顶棚、16mm 广角俯看，用于核对整间布局/排数）",
  });
  return camOut;
}

  const camOut = ensureOverviewCamera(
    cameras.map((c) => ({ id: c.id, pos: c.pos, lookAt: c.lookAt || null, lens: c.lens || "", desc: c.desc || "" })),
    boxesOut,
  );
  // 参考视角覆盖自检：cam-ref 把"最近一排"拍出画面时，程序按覆盖搜索修正（纯几何），并如实记一条。
  const refFix = refineRefCamera(camOut, boxesOut);
  if (refFix?.changed) {
    await logEvent(jobId, {
      type: "previs", phase: "cam-ref-refined", scene,
      before: Number(refFix.before.toFixed(2)), after: Number(refFix.after.toFixed(2)),
      pos: refFix.pos, lookAt: refFix.lookAt, lens: refFix.lens,
      note: `参考视角覆盖不足（${(refFix.before * 100).toFixed(0)}% 的体量在画面内）→ 程序按"抬高机位/加大俯角/换广角"修正到 ${(refFix.after * 100).toFixed(0)}%（不改朝向、不换房间）`,
    }).catch(() => {});
    // 修正后的机位要**回写位置注册表**：人物位置关系图（positionMap）用的是 cam-ref，不回写它就还在用旧机位。
    const regCur = await getSceneRegistry(jobId, scene).catch(() => null);
    if (regCur && Array.isArray(regCur.cameras)) {
      const cams = regCur.cameras.map((c) => (String(c?.id || "") === "cam-ref"
        ? { ...c, pos: refFix.pos, lookAt: refFix.lookAt, lens: refFix.lens,
          desc: `${c.desc || ""}（程序按覆盖修正）` }
        : c));
      await saveSceneRegistry(jobId, scene, { cameras: cams, slots: regCur.slots || [], space: regCur.space || null }).catch(() => {});
    }
  }

  // 机位几何自检**不在这里做**：JS 侧只有规格 center/size（asset 的大空盒、frame 的中空都会误报），
  //   改成等 Blender 渲染时用真实射线检测、由 runBlenderLocal 按 payload.cameraChecks 出告警（见 cameraWarnings）。
  //   这里只保留"角色站位落在盒子里"这条粗判（它比的是规格中心/覆盖面，仍是有效的粗筛，先记着）。

  // 人**嵌在盒子里**（被体量包住）→ 如实记一条：用户一眼就能看出"这人怎么嵌在方块里"。
  //   判据（2026-10-23 修）：拿**人的身体竖向范围**去和盒子的竖向范围求交——不是"脚印在盒子投影里"就算嵌。
  //   以前忽略了承载面高度 → "躺在台面上（台面 0.8）"也会被判成嵌进台里，agent 只能把 z 抬到 1.0，
  //   结果人悬空 0.2m（QC 实测"粉色躯体悬空漂浮"）。现在站在地面上的人体范围 [0, 身高]、躺在台面上的 [台面, 台面+厚度]，
  //   只有真正和盒子的 [底, 顶] 相交才报。
  for (const a of actors) {
    const h = Number(a.size?.[2]) || 1.7;
    const contactZ = Number.isFinite(Number(a.groundZ)) ? Number(a.groundZ) : 0;   // 落脚/躺下的承载面高度
    const lying = a.lie === true;
    const bodyLo = contactZ + (lying ? 0.02 : 0.05);
    const bodyHi = contactZ + (lying ? 0.45 : h);
    // 坐着的人本来就"落在沙发/凳子/床上"，这是对的，不是嵌进体量（2026-10-21 修假报）。
    const sitting = /sitting|sit|crouch/i.test(String(a.pose || ""));
    for (const b of boxesOut) {
      const c = Array.isArray(b.center) ? b.center : [0, 0, 0];
      const hb = boxHalf(b);
      const inFootprint = Math.abs(a.center[0] - Number(c[0])) <= hb[0] && Math.abs(a.center[1] - Number(c[1])) <= hb[1];
      const topZ = Number(c[2]) + hb[2];
      const bottomZ = Number(c[2]) - hb[2];
      if (!inFootprint || topZ <= 0.15) continue;
      if (!(bodyLo < topZ - 0.05 && bodyHi > bottomZ + 0.05)) continue;    // 竖向不重叠 → 站在上面/旁边，正常
      const seat = /沙发|凳|椅|床|长椅|seat|sofa|bench|chair|bed|lounge/i.test(String(b.name || ""));
      if (sitting && seat) continue;
      warnings.push(`角色「${a.name}」的站位**落在盒子「${b.name}」里面**（人会嵌在那个体量里）——要么把站位挪出来，要么把那块体量挪开/删掉`);
      break;
    }
  }

  if (shadowedByActor.length) {
    warnings.push(`有 ${shadowedByActor.length} 个「人物体量」与站位角色同名（${shadowedByActor.slice(0, 4).join("、")}${shadowedByActor.length > 4 ? "…" : ""}）——`
      + `已按人物模型处理、不再额外建方块；space.json 里不需要再给角色写近似体量`);
  }

  return {
    ok: true,
    spec: {
      scene,
      boxes: boxesOut,
      actors,
      cameras: camOut,
      render: { width: 1600, height: 900 },
    },
    legend,
    warnings,
    // **原始世界尺寸的体量**（space.json 原文）：spec.boxes 已按 rotZ 折成局部口径给 Blender，
    //   再拿它去跑 spaceWarnings/boxHalf 会被"二次换轴"，把沿墙的货架误报成"横过来了"（2026-10-28 实障）。
    worldBoxes: boxes,
    // 这次渲染用的**位置契约原文签名**（写进 previs.json；下次建模时比对——站位/机位改过就该重建，
    //   不能因为"blend 和渲染图都在"就复用旧图。用户 2026-10-25：「改也改过来了，重渲还是一样」）。
    slotsSig: JSON.stringify(Array.isArray(reg?.slots) ? reg.slots : []),
  };
}

// 跑一次白模渲染。返回 { ok, scene, renders:[{id, rel, bytes, desc}], legend, note } 或如实失败。
// 人物可见性（Blender 射线实测）：完全被挡 / 大部分被挡都要如实报。
// 为什么（用户 2026-10-21）：「人物完全被场景挡住的情况就直接给我这种肯定是不行的」——
//   原来的机位自检只测"机位到 lookAt 有没有被挡"，人物被墙/柱子挡住时它不会报。
export function actorVisibilityWarnings(actorChecks) {
  const list = Array.isArray(actorChecks) ? actorChecks : [];
  const out = [];
  for (const c of list) {
    const ratio = Number(c?.visibleRatio);
    if (!Number.isFinite(ratio)) continue;
    const who = String(c?.actor || "").trim();
    const cam = String(c?.camera || "").trim();
    const by = String(c?.blockedBy || "").trim();
    if (!who || !cam) continue;
    if (ratio <= 0.01) {
      out.push(`机位「${cam}」里角色「${who}」**完全被场景挡住**${by ? `（挡它的是「${by}」）` : ""}——人物在画面里根本看不见，必须改机位 / 挪人物 / 挪开挡住它的体量`);
    } else if (ratio < 0.4) {
      out.push(`机位「${cam}」里角色「${who}」**大部分被挡住**（只有 ${Math.round(ratio * 100)}% 的采样点可见${by ? `，主要被「${by}」挡` : ""}）——换机位或挪开前景`);
    }
  }
  return out;
}

// **本机 Blender 渲染锁**（用户 2026-11-08）：白模拆解可以两个场景并行（两个推理端各一路），
//   但**本机 Blender 一次只渲一个**——两个 Blender 同时跑会把彼此都拖慢（2026-11-05 实测两条都变慢）。
//   这里只做排队：后到的等前一个渲完再起，别的什么都不改。
let BLENDER_TAIL = Promise.resolve();
async function withBlenderLock(fn) {
  const prev = BLENDER_TAIL;
  let release = () => {};
  BLENDER_TAIL = new Promise((resolve) => { release = resolve; });
  await prev;
  try { return await fn(); } finally { release(); }
}

export async function runBlenderLocal(jobId, { scene } = {}, ctx = {}) {
  const name = String(scene || "").trim();
  if (!name) return { ok: false, tool: "run_previs", provider: "blender-local", error: "缺 scene（要给哪个场景做 3D 预演）" };
  const blender = await resolveBlenderPath(ctx.settings || {});
  if (!blender.ok) return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: blender.error };

  const built = await buildSpec(jobId, name);
  if (!built.ok) return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: built.error };

  const key = safeName(name, "scene");
  const specRel = `scene3d/${key}/_spec.json`;
  const outDir = stateFile(jobId, `scene3d/${key}/render`);
  await writeState(jobId, specRel, built.spec);
  await fs.mkdir(outDir, { recursive: true });

  const script = path.join(V2_ROOT, "tools", "blender", "whitemodel.py");
  const specAbs = stateFile(jobId, specRel);
  // **顺手存一份 .blend**（用户 2026-10-23 实查）：previs:model 的"白模已存在就复用"护栏靠的就是这个文件，
  //   而以前从来没传第三个参数 → .blend 永远不存在 → 复用分支永远不命中，每次都要重跑 6 轮。
  //   存下来还方便人直接用 Blender 打开转着看（贴图已打包）。
  const blendAbs = stateFile(jobId, `scene3d/${key}/${key}-白模.blend`);
  // 躺姿校正档案先建好目录（Blender 侧会读它、缺条目时写回；目录不在就写不进去）。
  await fs.mkdir(path.dirname(LIE_FIX_FILE), { recursive: true });
  await logEvent(jobId, { type: "previs", provider: "blender-local", scene: name, phase: "render-start", blender: blender.path, spec: specRel, cameras: built.spec.cameras.length, actors: built.spec.actors.length, lieFix: LIE_FIX_FILE });

  let stdout = "";
  let stderr = "";
  try {
    const res = await withBlenderLock(async () => {
      // **本机 GPU 闸门**（用户 2026-11-11）：本机 ComfyUI 正在出片/出图时先等它，
      //   避免 Blender 和 ComfyUI 同时抢一块 GPU（两个都可能跑不完甚至崩）。
      const waitStart = Date.now();
      // 排队期间被取消/暂停 → 不再起 Blender（signal 取消时 acquire 返回 null）。
      markResourceWait("blender");   // 等 GPU / 渲白模期间让出 LLM 槽位（2026-11-20 资源分层）
      const releaseGpu = await acquireLocalGpu("blender", { signal: jobSignal(jobId), jobId });
      if (!releaseGpu) { clearResourceWait(); throw new Error("任务已取消/暂停：Blender 没有启动（等本机 GPU 期间被叫停）"); }
      const waitedMs = Date.now() - waitStart;
      if (waitedMs > 3000) {
        await logEvent(jobId, {
          type: "previs", provider: "blender-local", scene: name, phase: "gpu-waited", waitedMs,
          note: `等本机 ComfyUI 渲完才开始 Blender（本机 GPU 互斥，等了 ${Math.round(waitedMs / 1000)} 秒）`,
        }).catch(() => {});
      }
      try {
        return await runChild(jobId, blender.path, ["--background", "--factory-startup", "--python", script, "--", specAbs, outDir, blendAbs, "--lie-fix", LIE_FIX_FILE],
          { timeout: RENDER_TIMEOUT_MS, maxBuffer: 32 * 1024 * 1024 });
      } finally {
        releaseGpu?.();
        clearResourceWait();
      }
    });
    stdout = String(res.out || "");
    stderr = String(res.err || "");
  } catch (error) {
    await logEvent(jobId, { type: "previs", provider: "blender-local", scene: name, phase: "fail", ok: false, error: String(error?.message || error), stderr: String(error?.err || "").slice(-2000) });
    return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: `Blender 渲染失败：${String(error?.message || error)}`, stderrTail: String(error?.err || "").slice(-800) };
  }

  const line = stdout.split("\n").reverse().find((l) => l.includes("__WHITEMODEL__"));
  if (!line) {
    await logEvent(jobId, { type: "previs", provider: "blender-local", scene: name, phase: "fail", ok: false, error: "Blender 没返回结果行", stdoutTail: stdout.slice(-2000), stderrTail: stderr.slice(-2000) });
    return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: "Blender 跑完了但没返回结果（看日志里的 stdout/stderr 尾巴）" };
  }
  let payload = null;
  try { payload = JSON.parse(line.slice(line.indexOf("__WHITEMODEL__") + "__WHITEMODEL__".length).trim()); }
  catch (error) { return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: `Blender 结果行解析失败：${String(error?.message || error)}` }; }
  if (!payload?.ok) return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: `Blender 侧失败：${String(payload?.error || "未知")}` };

  // 人物模型**没导入成功**（文件坏了/格式不对）→ 如实记一条：那角色其实是参数化代理顶上来的，
  //   不记的话人只会觉得"怎么又变成方块人/怪东西了"，查不出原因。
  const placedNames = new Set((payload.assets || []).map((a) => a.name));
  for (const a of built.spec.actors) {
    if (a.asset && !placedNames.has(a.name)) {
      built.warnings.push(`角色「${a.name}」的模型**没能导入**（${path.basename(a.asset)}）→ 退回参数化代理`);
    }
  }
  // 形状配方认不出**如实记一条**（退回占位方块，不静默）：配方名要照程序支持的那几个写。
  for (const p of payload.unknownPresets || []) {
    built.warnings.push(`认不出的形状配方「${p}」→ 该体量退回占位方块（配方名要照支持的写：原语 frame / array / row / stack / panel / wall，别名 screen-wall / stall / hanging-row / rollup-door / ac-unit / sofa）`);
  }
  // 机位几何自检：**优先用 Blender 侧真实射线结论**（payload.cameraChecks）；只有老 Blender/老产物没有它，
  //   才回退到 AABB 近似（文案带"（近似判定）"）。这样"被后面的物体挡住吗"是准的，不再把遮阳伞/门洞误报。
  for (const w of cameraWarnings(built.spec.cameras, built.worldBoxes || built.spec.boxes, payload.cameraChecks)) built.warnings.push(w);
  // 空间尺度（结构）：机位在空间外 / 体量尺寸轴写错 / 房间过小——用户 2026-10-23「空间深度明显不够」的兜底。
  //   **用 worldBoxes**（spec.boxes 的 size 已按 rotZ 换过轴，再判一次会二次换轴）。
  for (const w of spaceWarnings(built.worldBoxes || built.spec.boxes, built.spec.cameras)) built.warnings.push(w);
  // 人物可见性（同一次 Blender 射线实测）：完全被挡＝人物在画面里看不见，必须改。
  for (const w of actorVisibilityWarnings(payload.actorChecks)) built.warnings.push(w);
  // 门洞/窗洞被堵（Blender 实测：洞口体积里压进了别的几何）——用户 2026-10-21 点名的头号问题。
  for (const w of doorwayWarnings(payload.doorwayChecks)) built.warnings.push(w);

  // **结构校验**：每张图必须真的落盘且非空（不看内容——内容由闸门给人看）。
  const renders = [];
  for (const r of payload.renders || []) {
    const rel = `scene3d/${key}/render/${r.id}.png`;
    try {
      const st = await fs.stat(stateFile(jobId, rel));
      if (!st.size) return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: `${rel} 是空文件` };
      const entry = { id: r.id, rel, bytes: st.size, desc: String(r.desc || "") };
      // 同机位的**深度图**（给"合成成片分镜图"当结构条件用）：有就记上，没有就如实不记（不假装有）。
      const depthRel = `scene3d/${key}/render/${r.id}-depth.png`;
      try {
        const dst = await fs.stat(stateFile(jobId, depthRel));
        if (dst.size) entry.depth = depthRel;
      } catch { /* 这一版没出深度图（老产物/被关掉）→ 下游退回用白模图当底图 */ }
      renders.push(entry);
    } catch {
      return { ok: false, tool: "run_previs", provider: "blender-local", scene: name, error: `Blender 说渲了 ${r.id}，但文件没落盘：${rel}` };
    }
  }
  const manifest = { scene: name, provider: "blender-local", specVersion: PREVIS_SPEC_VERSION, at: new Date().toISOString(), cameras: built.spec.cameras.length, actors: built.spec.actors, legend: built.legend, assets: payload.assets || [], poses: payload.poses || [], lieFixes: payload.lieFixes || [], slotsSig: built.slotsSig || "", warnings: built.warnings || [], cameraChecks: payload.cameraChecks || [], renders };
  await writeState(jobId, `scene3d/${key}/previs.json`, manifest);
  // 躺姿校正有变化（第一次推 / 人改过）→ 记一条：说明这次按档案摆、并把新参数写回了哪份文件。
  if (Array.isArray(payload.lieFixWritten) && payload.lieFixWritten.length) {
    await logEvent(jobId, { type: "previs", provider: "blender-local", scene: name, phase: "lie-fix-saved", poses: payload.lieFixWritten, file: payload.lieFixFile || LIE_FIX_FILE, lieFixes: payload.lieFixes || [], note: "躺姿校正参数已落盘（放倒角/长轴纠偏/收臂/贴面高度），下次渲直接复用" });
  }
  await logEvent(jobId, { type: "previs", provider: "blender-local", scene: name, phase: "done", ok: true, renders: renders.map((r) => r.rel), legend: built.legend, assets: payload.assets || [], warnings: built.warnings || [] });
  return {
    ok: true, tool: "run_previs", provider: "blender-local", scene: name, renders, legend: built.legend,
    assets: payload.assets || [], warnings: built.warnings || [],
    manifest: `scene3d/${key}/previs.json`,
    note: "白模图已出：请**给人确认**（谁站哪、机位在哪一侧对不对），确认后再拆段内镜头。",
  };
}
