// 人物位置关系图（用户 2026-10-26 定稿、2026-10-27 修正）：
//   问题：特写/近景里环境被大量遮挡，H3 拿不到"人物到底在空间哪儿、头朝哪"，只能猜
//   → 实测第 2/3 段人物一会第二排、一会第三排，一会头朝里、一会朝外，反复抽帧。
//
// **修正**（用户 2026-10-27「这个人物位置关系图也不对」）：以前是"从现成渲染里挑一张"——
//   挑到的 cam-ref 是从躺着的角色脚边拍的近景，满屏是脚，根本看不出人物在空间哪儿。
//   现在改成：**为这一段现渲一张俯视全景**——
//   · 相机由程序按 room 的体量算（房间中心 + 人物起点做 lookAt，从上方俯视）；
//   · 走位用**本段**的 blocking（起点姿态），角色就出现在他这一段真正所在的位置；
//   · 只渲 1 帧，复用该场景已有白模 .blend（`--reuse-blend`），不重建模、不覆盖 video.json。
//
// 这里只做程序该做的事：算相机、渲一帧、复制成 `segments/<n>/position-map.png`；不合成、不判内容。
import fs from "node:fs/promises";
import path from "node:path";
import { V2_ROOT, PROMPTS_DIR, safeName, stateFile, parseSegIndex } from "./paths.js";
import { readState, writeState } from "./state.js";
import { logEvent } from "./log.js";
import { runChild } from "./jobCancel.js";
import { referenceCameraOf } from "./positions.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
// 这一镜/这一段不该出现的人：与逐镜片段同一份判据（用户 2026-11-08 实障：
//   第 1 段的位置图里站着两个拆件工——白模 .blend 里本来就烘进了全场景三个 slot，
//   位置图渲染时没告诉它"这段只有谁"，那两个人就照默认站位留在画面里）。
//   2026-11-16：判据改成**每镜 cast**（`shots-<段>.json` 的 shot.cast，规则见 previsClips.castForWindow）；
//   位置图只渲首帧，所以取"t=0 时已在场"的人（castAtTime）。
import { castAtTime, hiddenByCast } from "./previsClips.js";
// 本机 GPU 闸门：位置关系图也起 Blender（previs-video.mjs），必须与预演视频/白模渲染串行。
import { withBlenderSlot } from "./localGpu.js";

// 渲染口径版本：改了就重渲（旧的"直接复制一张现成图"的产物全部作废）。
//   v3（用户 2026-10-27）：**用参考图机位**渲，不再用程序另算的俯视机位——
//   H3 拿到的是"和参考图同一视角"的白模图，人物位置/朝向才能和参考图对上。
//   v4（用户 2026-10-27）：参考机位若**悬在体量正上方**（实测悬在最前面那张台上方 0.3m），先沿视线退回再渲。
//   v5（用户 2026-10-29）：机位改读渲染规格 `_spec.json`（注册表会被旧轮次回写）；退让**不许退出房间**
//   （实测退了 0.8m 穿出前墙 → 位置关系图半屏是墙/白）。
//   v6（用户 2026-11-08）：**只留本段在场的人**——白模里烘着全场景 slot，以前没传 `--hide-actors`，
//   第 1 段（只有宗馨薇）的位置图上却站着两个拆件工。
//   v7（用户 2026-11-12）：**空白图检测**——有的机位渲出来是整张白图（3KB PNG），以前照样当参考图喂给出片；
//   现在渲完先算灰度标准差，空白就换程序俯视机位重渲一次，仍空白则**不出图**（不再把白图当参考）。
//   v8（用户 2026-11-16）：判据统一到**每镜 cast**（t=0 已在场的人），并把 cast 传给白模/渲染器。
//   v10（用户 2026-11-29）：参考机位增加**朝向自检**（cam-ref 与参考图相反时镜像纠正）——
//     旧图都是"参考图的反面"（门/后墙在镜头背后），必须整批重渲。
//   v11（用户 2026-12-04）：**机位对不对改由模型看图判断**——渲完先做视觉校验，判为不可用（被墙/门挡住、
//     空镜、方向与参考图相反）就改用整间俯视机位重渲；程序**不再推断"拍反了"并自动翻转** cam-ref。
//     视觉校验不可用时按 cam-ref 原样保留、如实记录（不猜、不换图）。
export const POSMAP_VERSION = 11;
const POSMAP_SIZE = [1024, 576];
const POSMAP_QC_AGENT = "position:qc";
const POSMAP_QC_PROMPT = path.join(PROMPTS_DIR, "agents", "position.qc.txt");

const exists = async (jobId, rel) => fs.access(stateFile(jobId, rel)).then(() => true).catch(() => false);

// 图片"是不是空白"的结构判据：缩成 64×36 灰度，算标准差；< 2（0~255）就当作整片纯色（白图/黑图）。
async function imageStdDev(jobId, abs) {
  const tmp = path.join(V2_ROOT, "tmp", `posmap-gray-${process.pid}-${Date.now()}.raw`);
  await fs.mkdir(path.dirname(tmp), { recursive: true }).catch(() => {});
  try {
    await runChild(jobId, "ffmpeg", ["-y", "-v", "error", "-i", abs, "-vf", "scale=64:36,format=gray", "-f", "rawvideo", tmp], { timeout: 60000 });
    const buf = await fs.readFile(tmp).catch(() => null);
    if (!buf || buf.length < 256) return null;
    let sum = 0, sum2 = 0;
    for (const v of buf) { sum += v; sum2 += v * v; }
    const mean = sum / buf.length;
    return Math.sqrt(Math.max(0, sum2 / buf.length - mean * mean));
  } catch {
    return null;
  } finally {
    await fs.rm(tmp, { force: true }).catch(() => {});
  }
}

function boundsOf(boxes) {
  const list = Array.isArray(boxes) ? boxes.filter((b) => Array.isArray(b?.center) && Array.isArray(b?.size)) : [];
  if (!list.length) return null;
  let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (const b of list) {
    const [cx, cy, cz] = b.center.map(Number);
    const [sx, sy, sz] = b.size.map(Number);
    minX = Math.min(minX, cx - sx / 2); maxX = Math.max(maxX, cx + sx / 2);
    minY = Math.min(minY, cy - sy / 2); maxY = Math.max(maxY, cy + sy / 2);
    maxZ = Math.max(maxZ, cz + sz / 2);
  }
  return { minX, maxX, minY, maxY, maxZ, cx: (minX + maxX) / 2, cy: (minY + maxY) / 2, W: maxX - minX, D: maxY - minY };
}

// 本段起点的人在哪（用 blocking 的第一帧作 lookAt；没有就退回房间中心）。
function actorFocus(block) {
  const actors = Array.isArray(block?.actors) ? block.actors : [];
  const pts = [];
  for (const a of actors) {
    const k = Array.isArray(a?.keys) && a.keys.length ? a.keys[0] : null;
    if (k && Array.isArray(k.pos)) pts.push([Number(k.pos[0]), Number(k.pos[1])]);
  }
  if (!pts.length) return null;
  return [pts.reduce((n, p) => n + p[0], 0) / pts.length, pts.reduce((n, p) => n + p[1], 0) / pts.length];
}

// 顶层俯视机位（程序算，不是内容判断）：从房间前方上方看下去，视线落在"房间中心与本段人物起点之间"，
//   这样整间房和人都在画面里，不会半屏是空背景。
function overviewCamera(bounds, focus) {
  const { minY, maxZ, D, cx, cy } = bounds;
  const [fx, fy] = focus || [cx, cy];
  const lift = Math.max(3, D * 0.55);
  const pull = Math.max(1.5, D * 0.25);
  return {
    pos: [cx, Math.min(minY - pull, fy - 1), Math.min(maxZ + lift, maxZ + 9)],
    lookAt: [(fx + cx) / 2, (fy + cy) / 2, 0.3],
    lens: 26,
  };
}

// 从体量名里挑出"挡视线/糊画面"的顶面与灯具：俯视时看不到天花板，顶灯只会变成一片白块。
function ceilingBoxNames(boxes) {
  return (Array.isArray(boxes) ? boxes : [])
    .map((b) => String(b?.name || ""))
    .filter((n) => /天花板|吊顶|顶棚|ceiling|无影灯|吊灯/i.test(n));
}

// 相机"悬在体量正上方"的修正（用户 2026-10-27 报障「把这个角度当成参考图角度」）：
//   实测 job-80e440：`cam-ref` 在 [0,-4.5,1.6]，而最前面那张台子的 footprint 是 y∈[-4.8,-2.8]、台面高 0.7
//   —— 相机正好**悬在台子/人脚的正上方 0.3m**，渲出来满屏是脚，根本不是参考图那个"通道口往外看"的视点。
//   这里只做结构：相机若悬在某个体量的 footprint 之内（且在它顶面以上），就沿视线反方向退出去 + 留 0.35m 余量。
function clearanceAdjust(cam, boxes) {
  const pos = cam.pos.slice();
  const [lx, ly, lz] = cam.lookAt;
  let dx = lx - pos[0], dy = ly - pos[1], dz = lz - pos[2];
  const len = Math.hypot(dx, dy, dz) || 1;
  dx /= len; dy /= len; dz /= len;
  const solid = (Array.isArray(boxes) ? boxes : []).filter((b) => Array.isArray(b?.center) && Array.isArray(b?.size));
  // **房间边界**（地面占地）：退让不许把机位退到墙外（实测 2026-10-29 job-1ea7f1：
  //   cam-ref 在 y=-3.5，被"悬在体量上方"的规则沿视线退了 0.8m 到 y=-4.24，直接穿出前墙 → 渲出来半屏是墙/白）。
  const floor = solid.find((b) => /地面|地板|地坪|floor/i.test(String(b?.name || "")));
  // **兜底：白模里没有"地面"这块体量时，用全屋体量的内接范围当房间边界**
  //   （用户 2026-11-06：这座停尸场只有四面墙、没有地面块，机位被退到 y=-5.09，直接穿出前墙 → 位置图全白）。
  const fb = floor ? (() => {
    const [cx, cy] = floor.center.map(Number);
    const [sx, sy] = floor.size.map(Number);
    return { minX: cx - sx / 2, maxX: cx + sx / 2, minY: cy - sy / 2, maxY: cy + sy / 2 };
  })() : (() => {
    const bb = boundsOf(solid);
    if (!bb) return null;
    const m = 0.45; // 墙厚 0.3 + 余量
    return { minX: bb.minX + m, maxX: bb.maxX - m, minY: bb.minY + m, maxY: bb.maxY - m };
  })();
  const insideRoom = (p) => !fb || (p[0] > fb.minX + 0.1 && p[0] < fb.maxX - 0.1 && p[1] > fb.minY + 0.1 && p[1] < fb.maxY - 0.1);
  let moved = 0;
  for (let step = 0; step < 40; step += 1) {
    const [x, y, z] = pos;
    const hovering = solid.find((b) => {
      const [cx, cy, cz] = b.center.map(Number);
      const [sx, sy, sz] = b.size.map(Number);
      const top = cz + sz / 2;
      return Math.abs(x - cx) <= sx / 2 + 0.2 && Math.abs(y - cy) <= sy / 2 + 0.2 && z >= top - 0.05;
    });
    if (!hovering) break;
    // 沿视线反方向退 0.1m（保持高度不变：只是把机位拉回参考视点该在的位置）。
    const nx = pos[0] - dx * 0.1;
    const ny = pos[1] - dy * 0.1;
    // 退到墙外就停在墙内侧（宁可留一点重叠，也不能把机位放到房间外）。
    if (!insideRoom([nx, ny, pos[2]])) break;
    pos[0] = nx; pos[1] = ny;
    moved += 0.1;
  }
  if (!moved) return { cam, movedM: 0 };
  return { cam: { ...cam, pos }, movedM: Number(moved.toFixed(2)) };
}

// 参考图机位（用户 2026-10-27 定）：位置关系图必须和用户给的参考图**同一视角**，
//   H3 才能把"参考图里的空间"和"人现在在哪"对上；程序另算的俯视机位视角不一致，会误导。
//   **优先读渲染规格 `_spec.json`**（它就是白模实际用的那台机位）：位置注册表 positions.json 会被总控/旧轮次回写，
//   实测 2026-10-29 job-1ea7f1：注册表里还躺着上一版的 cam-ref（z=2.6/10mm），而实际渲染已是 1.8m/12mm。
//   **cam-ref 原样使用**（2026-12-04）：程序不再推断"拍反了"并自动镜像——对不对由模型看图判断。
async function referenceCamera(jobId, scene) {
  return referenceCameraOf(jobId, scene).catch(() => null);
}

// 场景参考图（主图 + 辅助环境图，最多 3 张）：视觉校验时让人看清"参考图本来是哪一面"。
async function sceneRefImages(jobId, scene) {
  const scenesRes = await readState(jobId, "scenes.json").catch(() => ({ ok: false }));
  const entry = scenesRes.ok && Array.isArray(scenesRes.data?.scenes)
    ? scenesRes.data.scenes.find((s) => String(s?.name ?? "").trim() === String(scene || "").trim()) : null;
  const rels = [String(entry?.image?.file || "").trim(),
    ...(Array.isArray(entry?.image?.extraFiles) ? entry.image.extraFiles.map((x) => String(x?.file || "").trim()) : [])]
    .filter(Boolean).slice(0, 3);
  const abs = [];
  for (const rel of rels) {
    const file = stateFile(jobId, rel);
    const ok = await fs.stat(file).then((st) => st.isFile()).catch(() => false);
    if (ok) abs.push(file);
  }
  return abs;
}

// **只提醒、不行动**（用户 2026-12-04 定）：清单里标「画面正后方/尽头」的物件若多数落在 cam-ref 背后，
//   只把这件事写成一条**给模型看的提醒**（"这台机位可能拍的是参考图的反面，请重点核对"）；
//   程序**不镜像、不挪机位、不换机位**——判不判、怎么改，全由模型的视觉校验决定。
async function farBehindHint(jobId, scene, cam) {
  if (!cam || !Array.isArray(cam.pos) || !Array.isArray(cam.lookAt)) return "";
  const key = safeName(String(scene || ""), "scene");
  if (!key) return "";
  const [spaceRes, invRes] = await Promise.all([
    readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false })),
    readState(jobId, `scene3d/${key}/inventory.json`).catch(() => ({ ok: false })),
  ]);
  const boxes = spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [];
  const items = invRes.ok && Array.isArray(invRes.data?.items) ? invRes.data.items : [];
  const farNames = items
    .filter((it) => /正后方|尽头|最里|深处|远处/.test(String(it?.where || "")))
    .map((it) => String(it?.name || "").trim()).filter(Boolean);
  const farBoxes = boxes.filter((b) => {
    const name = String(b?.name || "");
    if (!name || !Array.isArray(b?.center)) return false;
    if (/后墙|尽头/.test(name)) return true;
    return farNames.some((n) => name.includes(n) || n.includes(name));
  });
  if (!farBoxes.length) return "";
  const dx = Number(cam.lookAt[0]) - Number(cam.pos[0]);
  const dy = Number(cam.lookAt[1]) - Number(cam.pos[1]);
  const n = Math.hypot(dx, dy) || 1;
  let behind = 0;
  for (const b of farBoxes) {
    const vx = Number(b.center[0]) - Number(cam.pos[0]);
    const vy = Number(b.center[1]) - Number(cam.pos[1]);
    if ((vx * dx + vy * dy) / n <= 0) behind += 1;
  }
  if (behind / farBoxes.length < 0.6) return "";
  return `【提醒（只作核对线索，不代表结论）】清单里标为「画面正后方/尽头」的 ${farBoxes.length} 件物件中，`
    + `有 ${behind} 件落在参考机位「${String(cam.id || "cam-ref")}」的视线背后——这台机位可能拍的是参考图的反面。`
    + "请重点核对位置图里这些「尽头物件」是不是在镜头前方；若不是，判不可用。";
}

// 位置图的**模型视觉校验**（用户 2026-12-04）：机位到底对不对，由模型看渲染图和参考图判断，
//   程序不再用几何关系猜。只返回"能不能用 + 理由"，不改内容、不编坐标。
async function verifyPositionMap(jobId, { segment, scene, cast, camera = null, mapAbs, settings = null, signal = null, round = null } = {}) {
  const system = await fs.readFile(POSMAP_QC_PROMPT, "utf8").catch(() => "");
  if (!String(system).trim()) return { ok: false, skipped: true, error: "读不到 prompts/agents/position.qc.txt" };
  const refAbs = await sceneRefImages(jobId, scene).catch(() => []);
  const hint = await farBehindHint(jobId, scene, camera).catch(() => "");
  const facts = [
    `【本段】第 ${segment} 段；场景「${scene}」`,
    `【本段应出场的人】${cast.length ? cast.join("、") : "（走位表里没有点名）"}`,
    refAbs.length
      ? `【图片顺序】前 ${refAbs.length} 张是场景参考图；最后 1 张是本段人物位置关系图的白模渲染。`
      : "【图片顺序】只有最后 1 张：本段人物位置关系图的白模渲染（这次没有场景参考图）。",
    hint,
    "请判断这张位置图能不能用（人是否可见、是否被墙/门/家具挡住、方向是否与参考图相反）。只输出 JSON。",
  ].filter(Boolean).join("\n");
  let out = null;
  try {
    out = await askAgent(jobId, POSMAP_QC_AGENT, {
      newFacts: [facts], system, settings, signal, round,
      images: [...refAbs, mapAbs],
    });
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
  if (!out?.ok) return { ok: false, error: String(out?.error || "视觉校验调用失败") };
  let data = null;
  try {
    data = extractJson(out.data?.text || "");
  } catch (error) {
    return { ok: false, error: `视觉校验输出不是合法 JSON：${String(error?.message || error)}` };
  }
  return {
    ok: true,
    usable: data?.usable === true,
    reason: String(data?.reason || "").trim(),
    action: String(data?.action || "").trim(),
  };
}

// 人物是否在画面里（纯几何投影，**不做内容判断**）：位置关系图的唯一用途就是"让人看见人在空间哪儿"，
//   所以"人必须在框里"是它的结构底线（实测 2026-10-29：机位退到墙外，人根本不在画面，却照样出图）。
function projectPoint(cam, p) {
  const pos = cam.pos.map(Number);
  const t = cam.lookAt.map(Number);
  let fx = t[0] - pos[0], fy = t[1] - pos[1], fz = t[2] - pos[2];
  const fl = Math.hypot(fx, fy, fz) || 1;
  fx /= fl; fy /= fl; fz /= fl;
  let rx = fy, ry = -fx, rz = 0;
  const rl = Math.hypot(rx, ry) || 1;
  rx /= rl; ry /= rl;
  const ux = ry * fz - rz * fy, uy = rz * fx - rx * fz, uz = rx * fy - ry * fx;
  const tanH = 18 / (Number(cam.lens) || 24);
  const tanV = tanH * (9 / 16);
  const dx = p[0] - pos[0], dy = p[1] - pos[1], dz = p[2] - pos[2];
  const z = dx * fx + dy * fy + dz * fz;
  if (z < 0.2) return { inFrame: false, z, nx: 9, ny: 9 };
  const nx = (dx * rx + dy * ry + dz * rz) / z / tanH;
  const ny = (dx * ux + dy * uy + dz * uz) / z / tanV;
  return { inFrame: Math.abs(nx) <= 0.92 && Math.abs(ny) <= 0.92, z, nx, ny };
}

function firstActorPoint(block) {
  const actors = Array.isArray(block?.actors) ? block.actors : [];
  for (const a of actors) {
    const k = Array.isArray(a?.keys) && a.keys.length ? a.keys[0] : null;
    if (k && Array.isArray(k.pos) && k.pos.length === 3) {
      return [Number(k.pos[0]), Number(k.pos[1]), Number(k.pos[2]) + 0.8];
    }
  }
  return null;
}

// 位置图签名：**段身份 + 场景规格 + 每人首帧走位**（用户 2026-11-24）。
//   以前只有"走位首帧"，而 1–4 段首帧恰好完全一样 → 四段共用一张图，看着像"每段位置没变"；
//   白模重建后（_spec 变了）签名也不变 → 旧图继续被复用，位置图和当前场景不是一套。
function sigOf(block, { segment = 0, specStamp = "" } = {}) {
  const actors = Array.isArray(block?.actors) ? block.actors : [];
  const rows = actors.map((a) => {
    const k = Array.isArray(a?.keys) && a.keys.length ? a.keys[0] : {};
    return `${a?.occupant}:${(k.pos || []).map((v) => Number(v).toFixed(2)).join(",")}:${k.heading}:${k.action}`;
  });
  return `seg${Number(segment) || 0}|spec:${String(specStamp || "")}|${rows.join("|")}`;
}

// 这个场景里一共烘进了哪些人（白模 .blend 的默认站位）：优先读渲染规格 `_spec.json` 的 actors，
//   没有就退回 positions.json 的 slots。用来算"本段不该出现的人"。
async function sceneOccupants(jobId, scene) {
  const key = safeName(String(scene || ""), "scene");
  const specRes = await readState(jobId, `scene3d/${key}/_spec.json`).catch(() => ({ ok: false }));
  const specActors = specRes.ok && Array.isArray(specRes.data?.actors) ? specRes.data.actors : [];
  const fromSpec = specActors.map((a) => String(a?.occupant || a?.name || "").trim()).filter(Boolean);
  if (fromSpec.length) return [...new Set(fromSpec)];
  const posRes = await readState(jobId, "positions.json").catch(() => ({ ok: false }));
  const row = posRes.ok && Array.isArray(posRes.data?.scenes)
    ? posRes.data.scenes.find((s) => String(s?.scene || "").trim() === String(scene || "").trim())
    : null;
  return [...new Set((Array.isArray(row?.slots) ? row.slots : []).map((s) => String(s?.occupant || "").trim()).filter(Boolean))];
}

// 给第 segment 段准备"人物位置关系图"（同口径已有就复用）。
// 返回 { ok, rel, reused, camera, error }。
// renderOverride / judgeOverride **只给测试注入**（默认 null＝走真实 Blender 渲染与模型视觉校验）：
//   用来验证"模型说不可用 → 程序真的换机位重渲、盘上的图真的变了"，不需要 GPU/LLM。
export async function ensurePositionMap(jobId, segment, {
  scene = "", force = false, settings = null, signal = null, round = null,
  renderOverride = null, judgeOverride = null,
} = {}) {
  const n = parseSegIndex(segment);
  const key = safeName(String(scene || ""), "scene");
  if (!key) return { ok: false, skipped: true, error: "没有场景名，生成不了人物位置关系图" };
  const outRel = `segments/${n}/position-map.png`;
  const metaRel = `segments/${n}/position-map.json`;

  const shotsRes = await readState(jobId, `scene3d/${key}/shots-${n}.json`).catch(() => ({ ok: false }));
  const block = shotsRes.ok && shotsRes.data?.blocking && typeof shotsRes.data.blocking === "object"
    ? { fps: 24, durationSeconds: Number(shotsRes.data.estSeconds) || 4, actors: Array.isArray(shotsRes.data.blocking.actors) ? shotsRes.data.blocking.actors : [] }
    : null;
  const sig = sigOf(block, {
    segment: n,
    // 白模规格变了（重建/打补丁）→ 旧位置图必须重渲，不能继续复用一张"旧场景里的站位"。
    specStamp: await fs.stat(stateFile(jobId, `scene3d/${key}/_spec.json`))
      .then((st) => String(Math.round(st.mtimeMs))).catch(() => ""),
  });

  const meta = await readState(jobId, metaRel).catch(() => ({ ok: false }));
  if (!force && (await exists(jobId, outRel))
    && meta.ok && Number(meta.data?.version) === POSMAP_VERSION && String(meta.data?.sig || "") === sig) {
    return { ok: true, rel: outRel, reused: true, camera: meta.data?.camera || null };
  }

  // 没镜头表/没走位 → 退回到"挑一张现成白模图"（至少给 H3 一张空间图，不卡流程）。
  const previsRes = await readState(jobId, `scene3d/${key}/previs.json`).catch(() => ({ ok: false }));
  const renders = previsRes.ok && Array.isArray(previsRes.data?.renders) ? previsRes.data.renders : [];
  if (!block || !block.actors.length) {
    // **不许拿"含本段之外人物"的场景全景图冒充位置图**（用户 2026-11-25 实障 job-34fbad：
    //   走位为空 → 回退复制场景白模图 → 那张图默认站着场景全部 slot 人物，拆件工就出现在只有宗馨薇的段里）。
    //   走位为空时先核对这张图干不干净：场景白模里有人物、且不在本段 cast 里 → 如实不给图。
    const occupants = await sceneOccupants(jobId, scene).catch(() => []);
    const shotsDoc = shotsRes.ok ? shotsRes.data : null;
    const cast = new Set((Array.isArray(shotsDoc?.shots) ? shotsDoc.shots : [])
      .flatMap((s) => (Array.isArray(s?.cast) ? s.cast : []))
      .map((c) => String(c || "").trim()).filter(Boolean));
    if (!cast.size) {
      const segRes = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
      const seg = segRes.ok && Array.isArray(segRes.data?.segments)
        ? segRes.data.segments.find((x) => Number(x.index) === n) : null;
      for (const c of (Array.isArray(seg?.characters) ? seg.characters : [])) {
        const v = String(c || "").trim();
        if (v) cast.add(v);
      }
    }
    const strangers = occupants.filter((o) => !cast.has(o));
    if (cast.size && strangers.length) {
      await logEvent(jobId, {
        type: "position-map", segment: n, scene, ok: false, skipped: true,
        strangers, cast: [...cast],
        note: `没有本段走位，且场景白模里还摆着本段之外的角色（${strangers.join("、")}）——不生成位置图，避免把不相干的人喂给视频模型`,
      }).catch(() => {});
      return {
        ok: false, skipped: true,
        error: `第 ${n} 段还没有走位表，场景白模里还摆着本段之外的角色（${strangers.join("、")}）——不生成位置图`,
      };
    }
    const list = renders.filter((r) => String(r?.rel || "").trim() && !/depth/i.test(String(r?.id || "")));
    const pick = list.find((r) => /over|pano|wide|全景|俯/i.test(String(r?.id || ""))) || list.find((r) => /ref/i.test(String(r?.id || ""))) || list[0];
    if (!pick) return { ok: false, skipped: true, error: `「${scene}」还没有白模渲染图——先跑白模（previs:space）` };
    await fs.mkdir(stateFile(jobId, `segments/${n}`), { recursive: true }).catch(() => {});
    await fs.copyFile(stateFile(jobId, String(pick.rel)), stateFile(jobId, outRel));
    await writeState(jobId, metaRel, { version: POSMAP_VERSION, sig, camera: String(pick.id || ""), fallback: true, at: new Date().toISOString() }).catch(() => {});
    await logEvent(jobId, { type: "position-map", segment: n, scene, ok: true, file: outRel, camera: String(pick.id || ""), fallback: true, note: "没有本段走位：先给一张该场景白模图兜底" }).catch(() => {});
    return { ok: true, rel: outRel, reused: false, fallback: true, camera: String(pick.id || "") };
  }

  const spaceRes = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
  const boxes = spaceRes.ok && Array.isArray(spaceRes.data?.boxes) ? spaceRes.data.boxes : [];
  const bounds = boundsOf(boxes);
  if (!bounds) return { ok: false, skipped: true, error: `「${scene}」没有 space.json 体量——先跑白模（previs:space）` };

  // 优先用**参考图机位**（和用户给的参考图同一视角）；场景没有 ref 机位才退回程序算的俯视机位。
  //   参考机位若"悬在某个体量正上方"（实测就是悬在台子/人脚上方），先沿视线退出去再渲。
  const refCamRaw = await referenceCamera(jobId, scene);
  const refAdjust = refCamRaw
    ? clearanceAdjust({ pos: refCamRaw.pos, lookAt: refCamRaw.lookAt, lens: refCamRaw.lens }, boxes)
    : null;
  // 参考机位如果是**超广角朝地面**（实测 cam-ref：lens 8、lookAt z=0.075 正对地面），
  //   位置图只会渲出一片地面/一只脚，不是"人在空间哪儿"（用户 2026-11-06 报障）。
  //   这种机位不适合作位置图 → 只对位置图退回俯视机位（参考机位本身不动）。
  const refUnusable = Boolean(refCamRaw)
    && (Number(refCamRaw.lens) < 14 || Number(refCamRaw.lookAt?.[2] ?? 1) < 0.5);
  const cam = refCamRaw && !refUnusable
    ? refAdjust.cam
    : overviewCamera(bounds, actorFocus(block));
  const cameraId = refCamRaw && !refUnusable ? refCamRaw.id : "pos-over";
  const adjustedM = refAdjust?.movedM || 0;
  // **结构质检：本段人物必须在画面里**（位置关系图就是给 H3 看"人在空间哪儿"的；人不在框里＝白渲）。
  //   不在 → 只把 lookAt 对准人物（不动机位、不换房间），并如实记一条。
  const actorPt = firstActorPoint(block);
  let reframed = false;
  let actorInFrame = true;
  if (actorPt) {
    const proj = projectPoint(cam, actorPt);
    actorInFrame = proj.inFrame;
    if (!proj.inFrame) {
      cam.lookAt = [actorPt[0], actorPt[1], actorPt[2] - 0.2];
      reframed = true;
      actorInFrame = projectPoint(cam, actorPt).inFrame;
      await logEvent(jobId, {
        type: "position-map", segment: n, scene, phase: "reframe", ok: actorInFrame,
        note: `原参考机位框不到本段人物（画面坐标 ${proj.nx.toFixed(2)}, ${proj.ny.toFixed(2)}）→ 把 lookAt 对准人物（只改朝向，不动机位）`,
      }).catch(() => {});
    }
  }
  const tmpName = `posmap-seg${n}`;
  const script = path.join(V2_ROOT, "tools", "previs-video.mjs");
  // **本段不在场的人藏掉**（v6，用户 2026-11-08 报障「第 1 段的位置图里站着两个拆件工」）：
  //   白模 .blend 是按**全场景 slot** 烘的，不显式藏，没被这一段排到的人会留在默认站位上。
  //   判据与逐镜片段一致（唯一实现 previsClips.castForWindow）：位置图只渲首帧 → 取 t=0 已在场的人。
  const occupants = await sceneOccupants(jobId, scene);
  const cast = castAtTime(block.actors, 0);
  const hiddenActors = hiddenByCast(occupants, block, cast);

  // 渲一次 + 抽一帧 + 判空白；每次用独立临时名（避免复用上一次的 mp4/规格）。
  const realRenderOnce = async (camDef, camId, hideBoxes, tag) => {
    const name = `${tmpName}-${tag}`;
    const tmpRelHere = `scene3d/${key}/video/_clips/_spec-${name}.json`;
    const spec = {
      name, width: POSMAP_SIZE[0], height: POSMAP_SIZE[1], fps: 24,
      shots: [{ camera: camId, frames: 1, move: "none", cameraDef: camDef }],
      blocking: block,
    };
    await fs.mkdir(path.dirname(stateFile(jobId, tmpRelHere)), { recursive: true }).catch(() => {});
    await fs.writeFile(stateFile(jobId, tmpRelHere), `${JSON.stringify(spec, null, 2)}\n`, "utf8");
    const args = [script, jobId, scene, "--shots", stateFile(jobId, tmpRelHere), "--blocking", stateFile(jobId, tmpRelHere),
      "--reuse-blend", "--no-manifest", "--size", `${POSMAP_SIZE[0]}x${POSMAP_SIZE[1]}`];
    if (hideBoxes.length) args.push("--hide-boxes", hideBoxes.join(","));
    if (hiddenActors.length) args.push("--hide-actors", hiddenActors.join(","));
    const mp4Abs = stateFile(jobId, `scene3d/${key}/video/${name}.mp4`);
    // cast 传给 Blender 走环境变量（previs-video.mjs 只转发固定参数）：whitemodel/previsvideo 按它建人/显隐。
    const env = cast.length ? { ...process.env, PREVIS_CAST: cast.join(",") } : undefined;
    try {
      await withBlenderSlot(() => runChild(jobId, process.execPath, args, { timeout: 10 * 60 * 1000, maxBuffer: 32 * 1024 * 1024, ...(env ? { env } : {}) }), { jobId });
      const st = await fs.stat(mp4Abs).catch(() => null);
      if (!st?.isFile() || !st.size) throw new Error(`没渲出 ${name}.mp4`);
      await fs.mkdir(stateFile(jobId, `segments/${n}`), { recursive: true }).catch(() => {});
      // 抽第 1 帧当参考图（只留 PNG，mp4 是临时的）。
      await runChild(jobId, "ffmpeg", ["-y", "-loglevel", "error", "-i", mp4Abs, "-frames:v", "1", stateFile(jobId, outRel)], { timeout: 120 * 1000 });
      const png = await fs.stat(stateFile(jobId, outRel)).catch(() => null);
      if (!png?.isFile() || !png.size) throw new Error("抽帧后没有 position-map.png");
      const stddev = await imageStdDev(jobId, stateFile(jobId, outRel));
      return { bytes: png.size, stddev };
    } finally {
      await fs.rm(mp4Abs, { force: true }).catch(() => {});
      await fs.rm(stateFile(jobId, tmpRelHere), { force: true }).catch(() => {});
    }
  };

  try {
    const renderOnce = typeof renderOverride === "function" ? renderOverride : realRenderOnce;
    let usedCam = cam;
    let usedId = cameraId;
    let usedHide = refCamRaw && !refUnusable ? [] : ceilingBoxNames(boxes);
    let out = await renderOnce(usedCam, usedId, usedHide, "a");
    let blank = out.stddev != null && out.stddev < 2;
    if (blank && usedId !== "pos-over") {
      await logEvent(jobId, {
        type: "position-map", segment: n, scene, phase: "blank-retry", ok: false, stddev: out.stddev,
        note: `参考图机位渲出来是空白（灰度标准差 ${Number(out.stddev).toFixed(2)}）→ 改用程序俯视机位重渲一次`,
      }).catch(() => {});
      usedCam = overviewCamera(bounds, actorFocus(block));
      usedId = "pos-over";
      usedHide = ceilingBoxNames(boxes);
      out = await renderOnce(usedCam, usedId, usedHide, "b");
      blank = out.stddev != null && out.stddev < 2;
    }
    if (blank) {
      await fs.rm(stateFile(jobId, outRel), { force: true }).catch(() => {});
      throw new Error(`位置关系图渲出来是空白（灰度标准差 ${Number(out.stddev).toFixed(2)}）：机位/场景问题，不拿白图当参考图`);
    }

    // —— 模型视觉校验（用户 2026-12-04）：机位对不对由模型看渲染图 + 参考图判断，程序不再用几何关系猜。
    //   判为不可用：改用整间俯视机位重渲（cam-ref 不做任何自动翻转/位移）。
    //   视觉校验本身不可用（模型/端点失败）：不猜、不换图，按 cam-ref 原样保留并如实记录。
    let vision = null;
    let visionNote = "";
    const overviewCandidate = { camDef: overviewCamera(bounds, actorFocus(block)), id: "pos-over", hide: ceilingBoxNames(boxes), tag: "o" };
    // 换候选机位重渲；返回是否非空白（空白不抛，交给上层决定是否再换俯视机位）。
    const renderCandidate = async (c) => {
      usedCam = c.camDef; usedId = c.id; usedHide = c.hide;
      out = await renderOnce(usedCam, usedId, usedHide, c.tag);
      blank = out.stddev != null && out.stddev < 2;
      return !blank;
    };
    const judge = typeof judgeOverride === "function"
      ? async () => judgeOverride({ segment: n, scene, cast, cameraId: usedId })
      : async () => verifyPositionMap(jobId, {
        segment: n, scene, cast, camera: usedCam, mapAbs: stateFile(jobId, outRel), settings, signal, round,
      }).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    const logVision = async (phase, v) => {
      await logEvent(jobId, {
        type: "position-map", segment: n, scene, phase, camera: usedId,
        usable: v?.usable, reason: v?.reason || "", error: v?.ok ? "" : String(v?.error || ""),
      }).catch(() => {});
    };

    vision = await judge();
    await logVision("vision", vision);
    if (!vision.ok) {
      // 视觉校验本身没跑成：**不猜、不换图**，按 cam-ref 原样保留并如实记录（交给人工/下一轮）。
      visionNote = `视觉校验未执行（${String(vision.error || "未知原因")}）：保留当前参考机位`;
      await logVision("vision-skip", vision);
    } else if (!vision.usable && usedId !== "pos-over") {
      const okOver = await renderCandidate(overviewCandidate);
      if (!okOver) throw new Error(`整间俯视机位也渲成空白（灰度标准差 ${Number(out.stddev).toFixed(2)}）`);
      visionNote = `视觉校验判位置图不可用（${vision.reason || "人/方向不可读"}）→ 已改用整间俯视机位`;
      await logVision("vision-overview", { ok: true, usable: true, reason: visionNote });
    } else if (!vision.usable) {
      // 已经在俯视机位：没有更多候选，如实记录模型仍不满意（不阻塞流程）。
      visionNote = `模型仍判位置图不理想（${vision.reason || "人/方向不可读"}）；已使用整间俯视机位`;
    }

    await writeState(jobId, metaRel, {
      version: POSMAP_VERSION, sig, camera: usedCam, cameraId: usedId, adjustedM, reframed, actorInFrame,
      actors: (block.actors || []).map((a) => a?.occupant), cast, hiddenActors, stddev: out.stddev,
      vision: vision?.ok ? { usable: vision.usable, reason: vision.reason } : { ok: false, error: String(vision?.error || "") },
      visionNote, at: new Date().toISOString(),
    }).catch(() => {});
    await logEvent(jobId, {
      type: "position-map", segment: n, scene, ok: true, file: outRel, camera: usedId, cameraDef: usedCam,
      adjustedM, reframed, actorInFrame, bytes: out.bytes, stddev: out.stddev,
      vision: vision?.ok ? { usable: vision.usable, reason: vision.reason } : { ok: false, error: String(vision?.error || "") },
      visionNote,
      actors: (block.actors || []).map((a) => a?.occupant),
      hiddenActors,
      note: `人物位置关系图＝按本段走位现渲的一帧白模图（${usedId === "pos-over" ? "俯视机位" : "参考图机位，与参考图同视角"}；在场 ${(block.actors || []).map((a) => a?.occupant).filter(Boolean).join("、") || "无"}${hiddenActors.length ? `；藏掉不在场的 ${hiddenActors.join("、")}` : ""}${adjustedM && usedId === cameraId ? `；机位悬在体量上方，已沿视线退回 ${adjustedM}m` : ""}${usedId === "pos-over" && !visionNote ? "；参考机位渲成空白，已改用俯视机位" : ""}${visionNote ? `；${visionNote}` : ""}）`,
    }).catch(() => {});
    return { ok: true, rel: outRel, reused: false, camera: usedId, cameraDef: usedCam, adjustedM, bytes: out.bytes, vision, visionNote };
  } catch (error) {
    const message = String(error?.message || error);
    await logEvent(jobId, { type: "position-map", segment: n, scene, ok: false, error: message.slice(0, 300) }).catch(() => {});
    return { ok: false, error: `位置关系图渲不出来：${message}` };
  }
}
