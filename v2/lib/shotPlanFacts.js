// 镜头方案事实（**唯一一份实现**）：把 3D 预演拍板定死的镜头表，翻译成下游 agent 能照写的"纯事实"文本。
//
// 为什么单独成模块（用户 2026-10-22）：「3D 预演那个机位的选择等等还是要最终告诉 H3 的提示词吧，这样机位
//   是不是能统一起来效果会更确定呢？」——预演视频 `segments/<n>/previs…`（H3 里的 `<Video 1>`）是按
//   `scene3d/<场景>/shots-<段>.json` 渲的；H3 的文字提示词如果另写一套机位，就成了"一边看预演、一边按另一套文字拍"。
//   所以镜头表必须由**程序**原样搬给写提示词的环节，并明确"照着写、不许另造"。
//
// 边界（铁律一）：这里只做**结构搬运**（读数、编号、时间码、格式化），不判内容、不替 agent 选机位。
import { readState } from "./state.js";
import { safeName } from "./paths.js";
import { getSceneRegistry } from "./positions.js";
import { visibleLine } from "./previsFrustum.js";

export const FPS = 24;

// 累计帧 ÷ fps → `MM:SS.mmm`（H3 的切点时间码口径）。用**整数毫秒**算，避免浮点进位。
export function timecodeOf(frames, fps = FPS) {
  const rate = Number(fps) || FPS;
  const totalMs = Math.round(((Number(frames) || 0) * 1000) / rate);
  const mm = Math.floor(totalMs / 60000);
  const ss = Math.floor((totalMs % 60000) / 1000);
  const ms = totalMs % 1000;
  return `${String(mm).padStart(2, "0")}:${String(ss).padStart(2, "0")}.${String(ms).padStart(3, "0")}`;
}

// 逐镜镜头表（机位 / 运镜 / 帧数 / 起点时间码 / why + **可直接照抄的机位句**）。
// **每镜自带的 `cameraDef` 优先**（用户 2026-10-25 实障）：新口径下机位是每镜现定的（`s1-cam1` 这种只是标识），
//   注册表里根本没有这些 id；旧写法只查注册表 → 明细成了「焦距 未写｜位置 []」，写提示词的 agent 只能自己编
//   "右前方/轻微推近"——于是文字提示词与预演视频的机位**打架**（用户报障「人物诡异的从右边出来、特写斜着躺」）。
function resolveShotCam(shot, camById) {
  const d = shot?.cameraDef;
  if (d && Array.isArray(d.pos) && d.pos.length === 3 && Array.isArray(d.lookAt) && d.lookAt.length === 3) {
    return { pos: d.pos, lookAt: d.lookAt, lens: d.lens || "", desc: "（每镜自带机位）" };
  }
  return camById.get(String(shot?.camera || "")) || null;
}

// 运镜 → 中文（照抄用；别让 agent 把"固定"写成"推近"）。
export function movePhrase(move, amount) {
  const m = String(move || "none").toLowerCase();
  const amt = amount == null ? "" : `，幅度 ${amount}`;
  if (m === "none" || m === "") return "固定机位（相机不移动）";
  if (/push/.test(m)) return `推近（向目标靠近${amt}）`;
  if (/pull|out/.test(m)) return `拉远（从目标后退${amt}）`;
  if (/pan/.test(m)) return `横移（镜头横向移动${amt}）`;
  if (/track|follow/.test(m)) return `跟随移动${amt ? `（${amt}）` : ""}`;
  if (/tilt/.test(m)) return `俯仰${amt ? `（${amt}）` : ""}`;
  return `${move}${amt}`;
}

// 景别（按焦距的确定性口径；不猜内容）。
function shotSizeOf(lens) {
  const n = Number(lens);
  if (!Number.isFinite(n) || n <= 0) return "景别未写";
  if (n <= 24) return "广角全景";
  if (n <= 35) return "全景";
  if (n <= 50) return "中景";
  if (n <= 85) return "近景";
  return "特写";
}

// **机位句**（可直接照抄进提示词）：相对本场主角站位说"相机在哪一侧、多高、朝哪、什么景别"。
//   用人物 heading 定义前/后/左/右（heading 0＝人物朝 +Y，右＝+X），不依赖房间坐标怎么摆。
//   高度一律按 **pos 与 lookAt 的实际高差 / 俯仰角** 说（用户 2026-10-25 实障）：旧口径只拿 pos.z 与人物脚下比，
//   正上方俯拍会被说成"高度略高于台面"，写出来的提示词与预演视频打架（H3 于是从侧面拍）。
export function cameraPhrase(def, slots) {
  if (!def || !Array.isArray(def.pos) || def.pos.length !== 3) return "";
  const [px, py, pz] = def.pos.map(Number);
  if (![px, py, pz].every(Number.isFinite)) return "";
  const size = shotSizeOf(def.lens);
  const lens = Number(def.lens) ? `${Number(def.lens)}mm` : "焦距未写";
  const host = (Array.isArray(slots) ? slots : []).find((s) => String(s?.occupant || "").trim()) || null;
  if (!host || !Array.isArray(host.pos)) return `相机位置 [${px},${py},${pz}]、${size}（${lens}）`;
  const hx = Number(host.pos[0]); const hy = Number(host.pos[1]); const hz = Number(host.pos[2] || 0);
  const a = (Number(host.heading) || 0) * Math.PI / 180;
  const dx = px - hx; const dy = py - hy;
  const f = dx * Math.sin(a) + dy * Math.cos(a);        // 人物"前方"分量
  const r = dx * Math.cos(a) - dy * Math.sin(a);        // 人物"右手侧"分量
  const dist = Math.hypot(dx, dy);
  const fb = Math.abs(f) < 0.4 ? "" : (f > 0 ? "前" : "后");
  const lr = Math.abs(r) < 0.4 ? "" : (r > 0 ? "右" : "左");
  const side = `${fb}${lr}` ? `${fb}${lr}方` : "同一竖线上";
  // 俯仰：看 pos→lookAt 的实际高差与三维距离（lookAt 缺就退回与人物脚下的高差）。
  const t = Array.isArray(def.lookAt) && def.lookAt.length === 3 ? def.lookAt.map(Number) : null;
  let aim = "";
  if (t && t.every(Number.isFinite)) {
    const dist3 = Math.hypot(px - t[0], py - t[1], pz - t[2]);
    const dz = pz - t[2];
    const el = dist3 > 0 ? Math.asin(Math.max(-1, Math.min(1, dz / dist3))) * 180 / Math.PI : 0;
    const tilt = Math.abs(dz) < 0.15 ? "平视目标" : dz > 0 ? `俯拍（相机比目标高 ${Math.abs(dz).toFixed(1)}m，俯角 ${Math.abs(el).toFixed(0)}°）` : `仰拍（相机比目标低 ${Math.abs(dz).toFixed(1)}m，仰角 ${Math.abs(el).toFixed(0)}°）`;
    aim = `、距目标 ${dist3.toFixed(1)}m、${tilt}`;
  } else {
    const dz = pz - hz;
    const high = dz >= 1.2 ? "明显高于人物" : dz >= 0.3 ? "略高于人物" : dz <= -0.1 ? "低于人物" : "与人同高";
    aim = `、${high}`;
  }
  return `相机在「${String(host.occupant).trim()}」${side}约 ${dist.toFixed(1)}m${aim}，${size}（${lens}）`;
}

export function shotTableFact(shots, cameras, slots = []) {
  const camById = new Map((cameras || []).map((c) => [String(c.id), c]));
  let acc = 0;
  const lines = (shots || []).map((s, i) => {
    const id = String(s?.camera || "");
    const c = resolveShotCam(s, camById) || {};
    const start = i === 0 ? "（第一镜：**不加时间戳**）" : `At ${timecodeOf(acc, FPS)}`;
    const phrase = cameraPhrase({ pos: c.pos, lookAt: c.lookAt, lens: c.lens }, slots);
    const pov = String(s?.pov || "").trim();
    const povTag = pov ? `｜**第一人称 POV（${pov}的视点：只看到自己的手/脚/身体，不出现自己的脸）**` : "";
    const line = `  第 ${i + 1} 镜：camera=${id}（只是标识）${povTag}｜运动＝**${movePhrase(s?.move, s?.amount)}**｜frames=${Number(s?.frames) || 0}（≈${((Number(s?.frames) || 0) / FPS).toFixed(3)}s）｜起点时间码 ${start}｜why: ${String(s?.why || "").trim()}`;
    // **这一镜几何上能看见什么**（用户 2026-10-25，派生镜头表时算一次）：写背景时只写画面里真的有的，
    //   否则就是"文字写三排台子、画面里一排都没有"（H3 会照着文字硬塞，越塞越假）。
    //   字段缺失＝还没盘点（什么都不说）；空数组＝算过了、确实没有体量进画面。
    const hasVis = Array.isArray(s?.visible);
    const vis = !hasVis ? ""
      : `\n      【这一镜几何上能看见的体量（程序按机位算的，×N＝这一类有几个进画面）】${s.visible.length
        ? visibleLine(s.visible)
        : "（一个都没有：这一镜贴近主体或对着空处，背景不要编）"}`;
    // **这一镜谁被挡住**（2026-11-03，渲染前用盒子射线算）：被挡的人不要写成"看得清脸/表情"，
    //   否则生成端会照着文字硬编一张"被挡住却五官清晰"的假画面。
    const occl = Array.isArray(s?.occluded) && s.occluded.length
      ? `\n      【这一镜有人被挡住（程序按机位算的，写动作时按这个事实，别硬写他/她的表情）】${s.occluded.join("；")}`
      : "";
    const detail = `      【必须照抄的机位句】**${phrase || "（这一镜没给机位坐标）"}**`
      + `｜pos [${(c.pos || []).join(",")}]｜lookAt [${(c.lookAt || []).join(",")}]｜${c.lens || "?"}mm${c.desc ? `｜${c.desc}` : ""}${vis}${occl}`;
    acc += Number(s?.frames) || 0;
    return `${line}\n${detail}`;
  });
  return "【逐镜镜头表（**已拍板定死**：几镜、顺序、机位、运镜、帧数都照它写，不许增删；起点时间码**逐字照抄**，别自己累加）】\n"
    + "（标了「第一人称 POV」的镜头：正文写成**第一人称**——只看到**自己的**手/脚/身体，不出现自己的脸、不写相机在哪。）\n"
    + lines.join("\n");
}

// 逐镜时间码（给"表演 / 声线"环节落台词用；第一镜不加时间戳）。
export function shotTimecodeFact(shots) {
  let acc = 0;
  const lines = (shots || []).map((s, i) => {
    const start = i === 0 ? "（第一镜：不加时间戳）" : `At ${timecodeOf(acc, FPS)}`;
    acc += Number(s?.frames) || 0;
    return `  第 ${i + 1} 镜：${start}`;
  });
  return "【逐镜时间码（照抄；第一镜不加）】\n" + lines.join("\n");
}

// 机位表（焦距/位置/朝向/desc）。
export function cameraTableFact(cameras, badCams = []) {
  const lines = (cameras || []).map((c) => `- ${c.id}｜焦距 ${c.lens || "未写"}mm｜位置 [${(c.pos || []).join(",")}]｜朝向 [${(c.lookAt || []).join(",")}]｜${c.desc || ""}`);
  return "【可用机位表（写「机位在哪、朝哪、什么景别」时用它）】\n"
    + (lines.length ? lines.join("\n") : "（位置注册表里没有带坐标的机位——如实用镜头表里的机位 id，不要自己造坐标）")
    + (badCams.length ? `\n（如实记：镜头表里这些机位 id 在机位表里找不到：${badCams.join("、")}——照镜头表写，不要替它改名）` : "");
}

// 走位表（谁、第几秒、走到/站在哪、朝哪、什么动作、依据原文哪句）。
export function blockingFact(blocking) {
  const actors = Array.isArray(blocking) ? blocking : [];
  if (!actors.length) return "【走位表（blocking）】这一版没有给走位表（人物在预演里不移动）——只用【逐镜镜头表】与原文写。";
  return "【走位表（blocking；这一段人在第几秒走到哪、做什么动作）】\n"
    + actors.map((a) => `- 人物「${String(a?.occupant || "").trim()}」：`
      + (Array.isArray(a?.keys) ? a.keys.map((k) => `t=${k.t}s 站在[${(k.pos || []).join(",")}]、朝 ${k.heading}°、动作 ${k.action}（依据原文：${k.why || "未写"}）`).join(" → ") : "（无关键帧）")).join("\n");
}

// **唯一入口**：本段是否已有 3D 预演拍板的镜头表；有就返回给"写 H3 提示词"的环节当权威镜头方案。
//   返回 { ok, text, shots, totalFrames, file }；没有（还没跑预演镜头表）→ { ok:false, text:"" }（缺＝不推，不报错）。
export async function previsShotPlanFact(jobId, scene, segment) {
  const key = safeName(scene, "scene");
  const rel = `scene3d/${key}/shots-${segment}.json`;
  const shotsRes = await readState(jobId, rel).catch(() => ({ ok: false }));
  const data = shotsRes.ok ? shotsRes.data : null;
  const file = rel;
  // 说明（2026-10-26）：以前这里会回退去读渲视频时落的 `video/_shots.json`。逐镜并发渲之后，
  //   那份文件按**运行名**分开（`_shots-<名>.json`，每份只含一镜）且渲完即删——拿它当整段镜头表会误导，
  //   所以这里不再回退：没有 shots-<段>.json 就如实返回"没有"（缺＝不推，不报错）。
  const shots = Array.isArray(data?.shots) ? data.shots : [];
  if (!shots.length) return { ok: false, text: "", file: rel };
  let cameras = [];
  let slots = [];
  try {
    const reg = await getSceneRegistry(jobId, scene);
    cameras = (reg?.cameras || []).filter((c) => Array.isArray(c.pos) && c.pos.length === 3);
    slots = Array.isArray(reg?.slots) ? reg.slots : [];
  } catch { cameras = []; slots = []; }
  const blocking = Array.isArray(data?.blocking?.actors) ? data.blocking.actors : [];
  const totalFrames = shots.reduce((sum, s) => sum + (Number(s?.frames) || 0), 0);
  const text = [
    "【本段镜头方案（**唯一来源＝3D 预演实际渲染用的镜头表**；H3 的 `<Video 1>` 就是按它渲的）】",
    `（来源：${file}）`,
    shotTableFact(shots, cameras, slots),
    shotTimecodeFact(shots),
    blockingFact(blocking),
    `【时长 / 镜数】共 ${shots.length} 镜、合计 ${totalFrames} 帧（${FPS}fps ≈ ${(totalFrames / FPS).toFixed(2)}s）。`,
    "**写法（硬要求）**：`[Shot N]` 的镜数、镜序、每个镜头的机位（相机在哪、朝哪）、景别、运镜、切点**一律照上表写**，"
      + "不许增删镜头、不许另造运镜；正文**不写** `cam-*` 机位 id 与世界坐标（要写成可拍的自然语言：相机在什么位置、朝什么方向、什么景别）。"
      + "文字机位与 `<Video 1>` 必须是同一套——否则视频模型会一边看预演、一边按另一套文字拍。",
    // **这句是 2026-10-25 实障的教训**：旧版镜头表只给 id（注册表里没有 `s1-cam1`）→ 写提示词的 agent 自己编
    //   "右前方中景/轻微推近"，与预演的"正后方全景 + 固定"打架，草稿里的人从右边冒出来、特写还是斜的。
    "**每镜的机位/运动必须逐字用上表那句【必须照抄的机位句】与【运动】写**（可以补画面内容，但"
      + "「相机在哪一侧、多高、什么景别、动还是不动」**一个字都不许改**）；"
      + "**不要**写「画面中心偏右」「从右侧入画」这类构图/走位偏好——人物在哪、动不动以【走位表】为准。",
    "**POV 镜（镜头表里标了「第一人称 POV」的那几镜）**：正文必须写成**第一人称**——只看到**自己的**手/脚/身体/伤口，"
      + "**不要**写自己的脸、不要写「相机在哪」；台词、动作仍按原文与走位表。",
    // 背景口径（用户 2026-10-25）：镜头表里给了每镜"几何上能看见的体量"，背景只能写画面里真的有的；
    //   要保住的背景不在这份清单里 → 这是机位的问题（该加一镜去交代），不是文字的问题。
    "**背景只写【这一镜几何上能看见的体量】里出现的那些**；不在清单里的东西别写进这一镜的可见空间"
      + "（清单是空的就写「这一镜贴近主体/对着空处」，别编背景）。剧本要求必须交代的背景不在这份清单里＝这一镜的机位交代不了它，"
      + "如实说明并建议补一个能看见它的镜头——**不要**靠加文字硬塞。",
    // 反过来：几何上**看得见**的背景必须写进正文（用户 2026-10-25 实障）：预演里明明有八张台，
    //   正文只写「不锈钢停尸台」，H3 就按一张台画，三排全没了。×N（N≥2）的那些就是这一镜的背景，要写数量与排布。
    "**看得见的背景要点名**：清单里带 `×N`（N≥2）的那几类，就是这一镜的背景，正文要把它们的**数量与排布**写出来"
      + "（例如「中间过道两侧各三排、共八九张台，最远那排也完整入画」），不能只写「几张台」或干脆省略——"
      + "省略了 H3 就会按最小数量画，预演里有的背景会凭空消失。",
  ].join("\n");
  return { ok: true, text, shots: shots.length, totalFrames, file };
}
