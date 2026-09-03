// 核心算法 v3：任意参考图 → LLM 视觉分析 → 程序化构建 3D 空间布局（fitted_layout.json）
//
// 目标：无论输入什么参考图（俯视平面图 / 手绘草图 / 场景透视图），
//   1) LLM 视觉分析 → 归一化空间理解（房间 0..1 坐标：x=长轴西→东，y=短轴南→北）
//   2) 程序化布局构建器 → 生成 fitted_layout.json：
//      四面闭合外墙(仅明确入口才开口) + 内隔墙(带门洞) + 家具 + 人物 + 相机
//   3) 房间几何（斜角/长/宽）从分析推导并写入 layout.room，渲染端读它而非写死 35°
//
// 用法：
//   node derive-layout.mjs <参考图> [--desc "场景描述"] [--out 输出json]
//                            [--no-vision] [--analysis 分析json] [--raw 只打印视觉分析]
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DEFAULT = "W:/data/generated/previz-multiangle/fitted_layout.json";

// ---------- 房间默认常量（分析缺省时兜底，与渲染端一致） ----------
const DEF_SLANT = 35;
const DEF_L = 10;
const DEF_W = 5;
const WALL_H = 2.5;
const THICK = 0.2;

const clamp = (v, lo, hi, fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};
const clamp01 = (v, fallback) => clamp(v, 0, 1, fallback);

// ---------- 1) LLM 视觉分析 ----------
const VISION_SYSTEM = `你是布景空间分析算法。输入一张房间参考图，可能是：俯视平面图、手绘草图、或场景透视图。
无论原图是哪一种，你都要在头脑里把它"摊平"成一张标准俯视图，再按下面的归一化坐标系抽取布局。图上若有中文标签（如"拆解台""磨刀台""床铺""宗馨薇"等），务必读出来用作物体名。

归一化坐标系（铁律）：
- 房间长轴 = x 轴：x=0 是一端墙，x=1 是另一端墙；房间短轴 = y 轴：y=0 是底侧墙，y=1 是顶侧墙。
- 所有 x/y 坐标必须是 0~1 之间的数！绝对不允许负数或大于 1。人物、家具、墙都在房间内部或边界上。
- 房间中心 = (0.5, 0.5)。不要给绝对像素。
- 不管原图里房间是斜着画的还是带空白边距的，都要把"房间本身"撑满整个 0~1 空间：房间的一端墙对齐 x=0，另一端墙对齐 x=1；两侧短墙对齐 y=0 和 y=1。图上空白区域不要纳入坐标，房间外没有物体。

输出格式（铁律，必须严格遵守）：
- 输出【唯一一个】合法 JSON 对象，外层必须同时包含这六个键：room、entrance、interiorWalls、objects、characters、camera。
- interiorWalls、objects、characters 必须是数组（没有就用空数组 []，绝对不能省略或写成对象）。
- 所有键名必须用下面模板里的英文字段名（name/type/x/y/length/width/height/axis/pos/from/to/opening 等），禁止用中文键名（如"精度""高度""位置"），禁止用中文做 type 值。
- 不要输出 Markdown、解释、代码块。不要只回答图上某一个物体——必须输出整张房间的完整布局。

模板（照抄结构，填实际值）：

{
  "room": { "shape": "long|square", "longAxisDeg": 35, "lengthMeters": 10, "widthMeters": 5 },
  "entrance": {
    "present": false,
    "side": "west|east|north|south",
    "pos": 0.18,
    "width": 2.0
  },
  "interiorWalls": [
    { "name": "纵向内隔墙", "axis": "v", "pos": 0.25, "from": 0.0, "to": 1.0, "opening": [0.42, 0.58] }
  ],
  "objects": [
    { "name": "中央拆解台", "type": "table", "x": 0.56, "y": 0.52, "rotDeg": 0, "length": 1.8, "width": 1.0, "height": 0.85 }
  ],
  "characters": [
    { "name": "宗馨薇", "x": 0.56, "y": 0.52, "facing": "east", "pose": "lying" }
  ],
  "camera": { "x": 0.85, "y": 0.08, "lookAtX": 0.56, "lookAtY": 0.5 }
}

字段约定与识别要点：
- room.longAxisDeg：长轴相对画面水平的角度，0~90 之间的正值即可（画面往哪边斜都取正值）。
- entrance：封闭房间一定有人口/门。逐条外墙检查是否有"门"的明确符号：墙线断开形成的缺口、门扇弧线/虚线弧、"门"字标注（如"磁力门""入口""大门"）、进出口箭头、滑动门/双开门/推拉门符号。有就 present=true，并给出 side（在哪面外墙）、pos（门在墙上的位置：west/east 门用沿短轴的 y，north/south 门用沿长轴的 x）、width（1.2~3 米）。只要图上任何位置出现了"门"字标注或门扇符号——即使画在门厅、墙角、隔间里——都说明整间房有人口，present 必须 true，side 取它所在的最近外墙；绝不能因为门画得小/画在角落就 present=false。只有图上完全没有任何门符号、任何"门"字时才 present=false。注意：内隔墙上的门洞/通道缺口不算外墙入口，入口只填在 entrance 这一个字段里。
- 入口 vs 门洞（铁律，务必区分）：整间房最多只有一个"门"——外立面上的真正入口（进出的门扇/缺口），它填在 entrance 里。隔墙/内墙上的通道缺口、门洞、开口（比如分隔墙中间断开的一段）【永远不是门】，只能填在 interiorWalls 那条墙的 opening 字段里。绝对不要把内墙开口当成第二个门填进 entrance 或单独列成一个物体/门。图上画的门扇/门缺口只有一个就只报一个 entrance。
- interiorWalls：任何把房间内部分隔成区域的墙线都要列。竖墙（沿短轴方向，把房间分成左右两区）→ axis:"v"，pos=墙所在的长轴位置 x，from/to=起止的 y。横墙（沿长轴方向，把房间分成上下两区，例如把顶部隔间带与主厅分开的墙）→ axis:"u"，pos=墙所在的短轴位置 y，from/to=起止的 x。分隔上下/左右两区的贯通长墙【必须】填 from:0, to:1（从一端外墙通到另一端外墙，中间绝不留空）。隔间之间的短隔墙才填局部 from/to（比如顶部隔间带里三间床铺之间的短竖墙：from≈0.7, to≈1.0）。
- 判定"是不是墙"的铁律：只有图上明确画出、与其他区域明显区隔的**墙线**才算 interiorWall。家具色块（红台面/棕柜子/青床铺/橙堆）、人物圆点、地面底色分界、家具对齐产生的水平线，【都不是墙】，绝不能当成隔墙列出来。一张正常房间通常只有 0~2 道贯通内隔墙 + 少量隔间短墙。宁可少列，也不要虚构。
- 开口检测（铁律）：一条墙线上只要有任何断开/缺口/通道（墙线不连续、中间断了一小段、或与其他墙交汇处留出空档），就必须在 opening 里填那一段的两个端点（0~1 的数）。例如横墙中段断开一条通道，就 opening:[0.42,0.58]。把房间分成上下/左右两区的那道贯通长墙若有缺口通道，这道墙要 from:0,to:1 并带 opening。只有完全连续、整段实心的墙才不填 opening。宁可多标开口，也不要漏掉图上明显画出的缺口/通道。
- objects 类型与尺寸（给合理米数）：table=拆解台/磨刀台/工作台（约 1.8×1.0×0.85 或 1.4×0.6×0.9）；bed=床铺/卧榻（很矮的薄板，约 1.1×0.45×0.5）；partsPile=零件/杂物堆（约 1.0×0.8×0.6）；object=其它。图上标什么名字就用什么名字，别改名。type 只能用这四种英文值：table / bed / partsPile / object。
- characters：图上的人物圆点/符号。standing=站立，lying=仰躺（通常躺在台面上）。facing 用 east/west/north/south。
- camera：图上有相机/三角标记就填其位置 x/y 和朝向的 lookAtX/lookAtY；没有就填 null。`;

function buildVisionUser(desc) {
  const context = desc
    ? `\n\n场景背景（供你理解用途，不代表图中实际画了什么，以图为准）：${desc}`
    : "";
  return `请分析这张房间参考图，按系统约定输出归一化空间布局 JSON。${context}`;
}

// ---------- 2) 程序化布局构建器 ----------
function buildLayout(analysis) {
  const a = analysis && typeof analysis === "object" ? analysis : {};
  const room = a.room || {};
  const entrance = a.entrance || {};
  const interiorWalls = Array.isArray(a.interiorWalls) ? a.interiorWalls : [];
  const objects = Array.isArray(a.objects) ? a.objects : [];
  const chars = Array.isArray(a.characters) ? a.characters : [];
  const cam = a.camera || null;

  // 房间几何：优先用分析推导，缺省兜底 35°/10m/5m
  const SLANT = clamp(room.longAxisDeg, 0, 90, DEF_SLANT);
  const L = clamp(room.lengthMeters, 3, 30, DEF_L);
  const W = clamp(room.widthMeters, 2, 15, DEF_W);

  // floor 坐标 = 房间端正视图（轴对齐）下，物体以其自身轴摆放的世界坐标。
  // 铁律：布局坐标【不做任何整体斜角旋转】。斜视是"相机机位"的事，不是房间/物体的几何属性——
  // line 若把整间房旋 slantDeg，房间本身 + 所有物体/墙/人物会一起歪，就是"摆完又转45°、房间也转"的根因。
  // 因此这里 uv 恒为恒等（u→x, v→z），渲染端按 floor 摆位、按 anchor.rotation 定物体自身朝向，
  // 绝不叠加斜角 → 无双重旋转，房间始终端正。斜视角若要，交给相机（cam）表达。
  const rad = 0;
  const cos = Math.cos(rad), sin = Math.sin(rad);
  const uv = (u, v) => ({
    x: u * cos - v * sin,
    z: u * sin + v * cos,
  });
  const toFloor = (w) => ({ fx: (w.x + 5) * 10, fy: (5 - w.z) * 10 });
  const normToUV = (x, y) => ({ u: (x - 0.5) * L, v: (y - 0.5) * W });
  const D = (name, type, u, v, len, thick, h, rot) => {
    const w = uv(u, v);
    const f = toFloor(w);
    return { name, type, size: [len, thick, h], rotation: rot ?? 0, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
  };

  const anchors = [];

  // ---- 四面外墙（恒定闭合；仅明确入口的那一侧开口） ----
  const present = entrance.present === true;
  const side = String(entrance.side || "").toLowerCase();
  const doorW = clamp(entrance.width, 1.2, 3, 2.0);
  const half = doorW / 2;
  const doorV = (clamp01(entrance.pos, 0.5) - 0.5) * W; // west/east 门：沿短轴
  const doorU = (clamp01(entrance.pos, 0.5) - 0.5) * L; // north/south 门：沿长轴

  const whole = (name, type, u, v, len, rot) =>
    anchors.push(D(name, type, u, v, len, THICK, WALL_H, rot));
  // west/east 端墙沿 v 方向；north/south 长墙沿 u 方向
  const splitWE = (atU, prefix) => {
    const lo = -W / 2, hi = W / 2;
    const dLo = doorV - half, dHi = doorV + half;
    if (dLo - lo > 0.3) anchors.push(D(`${prefix}墙(下)`, "wall", atU, (lo + dLo) / 2, dLo - lo, THICK, WALL_H, 90));
    if (hi - dHi > 0.3) anchors.push(D(`${prefix}墙(上)`, "wall", atU, (dHi + hi) / 2, hi - dHi, THICK, WALL_H, 90));
    anchors.push(D(`${prefix}入口门`, "door", atU, doorV, doorW, THICK, 2.3, 90));
  };
  const splitNS = (atV, prefix) => {
    const lo = -L / 2, hi = L / 2;
    const dLo = doorU - half, dHi = doorU + half;
    if (dLo - lo > 0.3) anchors.push(D(`${prefix}墙(西)`, "wall", (lo + dLo) / 2, atV, dLo - lo, THICK, WALL_H, 0));
    if (hi - dHi > 0.3) anchors.push(D(`${prefix}墙(东)`, "wall", (dHi + hi) / 2, atV, hi - dHi, THICK, WALL_H, 0));
    anchors.push(D(`${prefix}入口门`, "door", doorU, atV, doorW, THICK, 2.3, 0));
  };
  if (present && side === "west") splitWE(-L / 2, "西"); else whole("西外墙", "wall", -L / 2, 0, W, 90);
  if (present && side === "east") splitWE(L / 2, "东"); else whole("东外墙", "wall", L / 2, 0, W, 90);
  if (present && side === "north") splitNS(W / 2, "北"); else whole("北外墙", "wall", 0, W / 2, L, 0);
  if (present && side === "south") splitNS(-W / 2, "南"); else whole("南外墙", "wall", 0, -W / 2, L, 0);

  // ---- 内隔墙（横/竖，带开口则分段+门洞） ----
  const buildInteriorWall = (iw) => {
    const axis = String(iw.axis || "v").toLowerCase();
    const pos = clamp01(iw.pos, 0.25);
    const from = clamp01(iw.from, 0);
    const to = clamp01(iw.to, 1);
    const hasOpening = Array.isArray(iw.opening) && iw.opening.length >= 2;
    // 只有图上明确画出门洞/开口才开缝；否则整段实心真墙（杜绝"莫名多了一个门"）
    let opLo, opHi;
    if (hasOpening) {
      opLo = clamp01(iw.opening[0], 0.4);
      opHi = clamp01(iw.opening[1], 0.6);
    }
    const label = iw.name || "内隔墙";
    // 内隔墙开口＝墙体中间留缝（两段墙之间空出缺口），绝不生成"门"锚点——门只有外立面的真正入口。
    // 这样成片/白膜/平面图里不会出现"莫名多出来的门"，只会看到一条带门洞的连续隔墙。
    if (axis === "u") {
      // 横墙：固定 v，沿 u 延伸
      const vFixed = (pos - 0.5) * W;
      const uFrom = (from - 0.5) * L, uTo = (to - 0.5) * L;
      if (opLo != null) {
        const lo = (opLo - 0.5) * L, hi = (opHi - 0.5) * L;
        if (lo - uFrom > 0.3) anchors.push(D(`${label}(左)`, "wall", (uFrom + lo) / 2, vFixed, lo - uFrom, THICK, WALL_H, 0));
        if (uTo - hi > 0.3) anchors.push(D(`${label}(右)`, "wall", (hi + uTo) / 2, vFixed, uTo - hi, THICK, WALL_H, 0));
      } else {
        anchors.push(D(label, "wall", (uFrom + uTo) / 2, vFixed, uTo - uFrom, THICK, WALL_H, 0));
      }
    } else {
      // 竖墙：固定 u，沿 v 延伸
      const uFixed = (pos - 0.5) * L;
      const vFrom = (from - 0.5) * W, vTo = (to - 0.5) * W;
      if (opLo != null) {
        const lo = (opLo - 0.5) * W, hi = (opHi - 0.5) * W;
        if (lo - vFrom > 0.3) anchors.push(D(`${label}(下)`, "wall", uFixed, (vFrom + lo) / 2, lo - vFrom, THICK, WALL_H, 90));
        if (vTo - hi > 0.3) anchors.push(D(`${label}(上)`, "wall", uFixed, (hi + vTo) / 2, vTo - hi, THICK, WALL_H, 90));
      } else {
        anchors.push(D(label, "wall", uFixed, (vFrom + vTo) / 2, vTo - vFrom, THICK, WALL_H, 90));
      }
    }
  };
  for (const iw of interiorWalls) buildInteriorWall(iw);

  // ---- 家具/台面/床铺/堆放物 ----
  const TYPE_STYLE = {
    table: { type: "table", h: 0.85 },
    bed: { type: "bed", h: 0.5 },
    partsPile: { type: "object", h: 0.6 },
    object: { type: "object", h: 0.6 },
  };
  for (const o of objects) {
    const { u, v } = normToUV(clamp01(o.x, 0.5), clamp01(o.y, 0.5));
    const style = TYPE_STYLE[String(o.type || "").toLowerCase()] || TYPE_STYLE.object;
    const len = clamp(o.length, 0.4, 3, 1.4);
    const thick = clamp(o.width, 0.2, 2, 0.6);
    const h = clamp(o.height, 0.2, 2.5, style.h);
    const rot = clamp(o.rotDeg, -180, 180, 0);
    anchors.push(D(String(o.name || "物件"), style.type, u, v, len, thick, h, rot));
  }

  // ---- 人物 ----
  const characters = [];
  for (const c of chars) {
    const { u, v } = normToUV(clamp01(c.x, 0.5), clamp01(c.y, 0.5));
    const name = String(c.name || "人物");
    const pose = String(c.pose || "standing").toLowerCase();
    const facing = String(c.facing || "east").toLowerCase();
    const faceMap = { east: 0, 东: 0, west: 180, 西: 180, north: 90, 北: 90, south: 270, 南: 270 };
    const facingDeg = Number.isFinite(Number(facing)) ? Number(facing) : (faceMap[facing] ?? 0);
    characters.push({
      name,
      pose: pose === "lying" ? "lying" : "standing",
      h: 0, // 人物脚底在地面（render 端 y=0=贴地）；躺姿同贴台面，禁止抬高悬浮
      floorX: +toFloor(uv(u, v)).fx.toFixed(2),
      floorY: +toFloor(uv(u, v)).fy.toFixed(2),
      rotation: 0,
      headDirection: facingDeg,
      refLabel: name,
    });
  }

  // ---- 相机（默认：右下角望房间中央偏东） ----
  let camPos, camLook;
  if (cam) {
    const { u: cu, v: cv } = normToUV(clamp01(cam.x, 0.82), clamp01(cam.y, 0.08));
    const { u: lu, v: lv } = normToUV(clamp01(cam.lookAtX, 0.55), clamp01(cam.lookAtY, 0.5));
    camPos = [...Object.values(uv(cu, cv)), 2.6].map((n) => +n.toFixed(3));
    camLook = [...Object.values(uv(lu, lv)), 1.0].map((n) => +n.toFixed(3));
  } else {
    const { u: cu, v: cv } = normToUV(0.82, 0.08);
    const { u: lu, v: lv } = normToUV(0.55, 0.5);
    camPos = [...Object.values(uv(cu, cv)), 2.6].map((n) => +n.toFixed(3));
    camLook = [...Object.values(uv(lu, lv)), 1.0].map((n) => +n.toFixed(3));
  }

  return {
    source: `算法自动推导（${new Date().toISOString()}）：参考图 → LLM 视觉分析 → 程序化构建`,
    // 布局坐标恒为轴对齐正视图 → 输出 slantDeg 一律 0，杜绝渲染端再据此旋转整间房
    room: { slantDeg: 0, lengthMeters: +L.toFixed(1), widthMeters: +W.toFixed(1) },
    cam: { pos: camPos, lookAt: camLook, fovDeg: 42 },
    shutter: { x: +uv(0, 0).x.toFixed(2), z: +uv(0, 0).z.toFixed(2), w: 2.0, h: 2.2 },
    anchors,
    characters,
  };
}

// ---------- 2.5) 分析结果清洗（对 LLM 噪声的容错层） ----------
const TYPE_DIM = {
  table: [1.8, 1.0, 0.85],
  bed: [1.1, 0.45, 0.5],
  partsPile: [1.0, 0.8, 0.6],
  object: [0.6, 0.4, 0.6],
};
const WALL_SIDES = ["west", "east", "north", "south"];

function normalizeType(raw) {
  const t = String(raw || "object").toLowerCase().replace(/[\s_-]/g, "");
  if (t === "table" || t === "工作台" || t === "拆解台" || t === "磨刀台" || t === "台") return "table";
  if (t === "bed" || t === "床" || t === "床铺" || t === "卧榻") return "bed";
  if (t === "partspile" || t === "零件堆" || t === "杂物堆" || t === "pile") return "partsPile";
  return "object";
}

function sanitizeAnalysis(a) {
  if (!a || typeof a !== "object") return null;
  const room = a.room && typeof a.room === "object" ? a.room : {};
  const rawAngle = Number(room.longAxisDeg);
  const angle = Number.isFinite(rawAngle) ? ((Math.round(rawAngle) % 90) + 90) % 90 : 35;

  const ent = a.entrance && typeof a.entrance === "object" ? a.entrance : {};
  const side = String(ent.side || "").toLowerCase();
  const presentFlag = ent.present === true || ent.present === "true" || ent.present === "yes";
  const explicitlyNo = ent.present === false || ent.present === "false" || ent.present === "no";
  // 模型明确说"没有门"（present:false）时绝不强行加门——避免"莫名多了一个门"。
  // 仅当模型漏写 present（undefined）却给了合法外墙 side + 位置时，才推断有人口。
  const hasEntrance =
    !explicitlyNo &&
    WALL_SIDES.includes(side) &&
    (presentFlag || (ent.present == null && ent.pos != null && ent.pos !== ""));
  const entranceOk = hasEntrance;

  // 内隔墙：映射 + 去重合并（同轴同位置的墙合并成一段，贯通长墙归一为通到两端）
  const rawWalls = (Array.isArray(a.interiorWalls) ? a.interiorWalls : [])
    .map((w) => {
      if (!w || typeof w !== "object") return null;
      const axis = String(w.axis || "v").toLowerCase() === "u" ? "u" : "v";
      let from = clamp01(w.from, 0);
      let to = clamp01(w.to, 1);
      if (from > to) [from, to] = [to, from]; // 归一化起止顺序，避免负长度墙
      let opening =
        Array.isArray(w.opening) && w.opening.length >= 2
          ? [clamp01(w.opening[0], 0.4), clamp01(w.opening[1], 0.6)].sort((p, q) => p - q)
          : undefined;
      // 开口覆盖墙身绝大部分（模型常把 from/to 误抄进 opening）→ 判定为实心墙，杜绝"中间缺一段墙"
      if (opening && to - from > 0.01 && opening[1] - opening[0] > 0.5 * (to - from)) {
        opening = undefined;
      }
      return { name: String(w.name || "内隔墙"), axis, pos: clamp01(w.pos, 0.25), from, to, ...(opening ? { opening } : {}) };
    })
    .filter(Boolean);

  // 去重合并：相同轴、位置相近（±0.1）的墙并入一条（代表位置取跨度更大的一条；span 取并集，开口保留任一段已有的）
  const usedWall = new Array(rawWalls.length).fill(false);
  const interiorWalls = [];
  for (let i = 0; i < rawWalls.length; i += 1) {
    if (usedWall[i]) continue;
    usedWall[i] = true;
    const cluster = [rawWalls[i]];
    for (let j = i + 1; j < rawWalls.length; j += 1) {
      if (usedWall[j]) continue;
      if (rawWalls[j].axis === rawWalls[i].axis && Math.abs(rawWalls[j].pos - rawWalls[i].pos) <= 0.1) {
        usedWall[j] = true;
        cluster.push(rawWalls[j]);
      }
    }
    const wide = cluster.slice().sort((x, y) => y.to - y.from - (x.to - x.from))[0];
    const axis = cluster[0].axis;
    let from = Math.min(...cluster.map((w) => w.from));
    let to = Math.max(...cluster.map((w) => w.to));
    let opening = cluster.map((w) => w.opening).find(Boolean);
    // 把房间分成上下/左右两区的长墙（span 覆盖大部分房间）归一为通到两端外墙，杜绝"中间缺一段墙"。
    // 横墙(分隔上下)更常见于把顶部隔间带与主厅分开：span>0.4 即视为通长；竖墙(分隔左右)要更长才通长。
    const spanThreshold = axis === "u" ? 0.4 : 0.6;
    if (to - from > spanThreshold) {
      from = 0;
      to = 1;
    }
    // 通长化后开口占比过大 → 判定为模型误填，改回实心墙
    if (opening && to - from > 0.01 && opening[1] - opening[0] > 0.5 * (to - from)) {
      opening = undefined;
    }
    interiorWalls.push({
      name: cluster.map((w) => w.name).find((n) => n && n !== "内隔墙") || wide.name,
      axis,
      pos: wide.pos,
      from,
      to,
      ...(opening ? { opening } : {}),
    });
  }

  const objects = (Array.isArray(a.objects) ? a.objects : [])
    .map((o) => {
      if (!o || typeof o !== "object") return null;
      const type = normalizeType(o.type);
      const d = TYPE_DIM[type] || TYPE_DIM.object;
      // 用户铁律：所有物件沿房间斜向主轴平行摆放。视觉模型的旋转读数噪声大（常误读 28/45/90），
      // 一律归 0（与主轴平行），特殊朝向（如拆解台与门垂直）由用户在编辑器手动微调。
      const rot = 0;
      let length = clamp(o.length, 0.4, 3, d[0]);
      let width = clamp(o.width, 0.2, 2, d[1]);
      // 长边优先沿主轴：模型给"宽>长"时互换，保证物件长轴与房间主轴一致
      if (length < width) [length, width] = [width, length];
      // 物体中心必须内缩在房间边界内（0.05~0.95），否则靠墙物体中心落在墙线上会穿墙
      return {
        name: String(o.name || "物件"),
        type,
        x: clamp(o.x, 0.05, 0.95, 0.5),
        y: clamp(o.y, 0.05, 0.95, 0.5),
        rotDeg: rot,
        length,
        width,
        height: clamp(o.height, 0.2, 2.5, d[2]),
      };
    })
    .filter(Boolean);

  const characters = (Array.isArray(a.characters) ? a.characters : [])
    .map((c) => {
      if (!c || typeof c !== "object") return null;
      return {
        name: String(c.name || "人物"),
        x: clamp(c.x, 0.05, 0.95, 0.5),
        y: clamp(c.y, 0.05, 0.95, 0.5),
        facing: c.facing,
        pose: String(c.pose || "standing").toLowerCase() === "lying" ? "lying" : "standing",
      };
    })
    .filter(Boolean);

  const cam = a.camera && typeof a.camera === "object"
    ? {
        x: clamp01(a.camera.x, 0.85),
        y: clamp01(a.camera.y, 0.08),
        lookAtX: clamp01(a.camera.lookAtX, 0.55),
        lookAtY: clamp01(a.camera.lookAtY, 0.5),
      }
    : null;

  return {
    room: {
      shape: String(room.shape || "long"),
      longAxisDeg: angle,
      lengthMeters: clamp(room.lengthMeters, 3, 30, 10),
      widthMeters: clamp(room.widthMeters, 2, 15, 5),
    },
    entrance: {
      present: entranceOk,
      side: entranceOk ? side : "",
      pos: clamp01(ent.pos, 0.5),
      width: clamp(ent.width, 1.2, 3, 2.0),
    },
    interiorWalls,
    objects,
    characters,
    camera: cam,
  };
}

// ---------- 2.6) 结构校验（决定是否需要重试；返回 null=合法，字符串=错误原因） ----------
function validateAnalysis(a) {
  if (!a || typeof a !== "object" || Array.isArray(a)) return "输出不是 JSON 对象";
  if (!a.room || typeof a.room !== "object") return "缺少 room 对象";
  if (typeof a.room.longAxisDeg === "undefined") return "room.longAxisDeg 缺失";
  if (!Array.isArray(a.interiorWalls)) return "interiorWalls 必须是数组（可为空 []）";
  if (!Array.isArray(a.objects)) return "objects 必须是数组（可为空 []）";
  if (!Array.isArray(a.characters)) return "characters 必须是数组（可为空 []）";
  for (const o of a.objects) {
    if (!o || typeof o !== "object") return "objects 里有非法项";
    if (typeof o.x !== "number" || typeof o.y !== "number") return "objects 项缺少 x/y 数值坐标";
    if (o.x < 0 || o.x > 1 || o.y < 0 || o.y > 1) return "objects 坐标必须在 0~1 之间";
  }
  for (const w of a.interiorWalls) {
    if (!w || typeof w !== "object") return "interiorWalls 里有非法项";
    if (w.axis !== "u" && w.axis !== "v") return "interiorWalls 的 axis 必须是 u 或 v";
    if (typeof w.pos !== "number" || w.pos < 0 || w.pos > 1) return "interiorWalls 的 pos 必须是 0~1";
  }
  return null;
}

// ---------- 2.7) 分析失败重试：带 schema 反馈再问，最多 MAX_VISION_ATTEMPTS 次 ----------
const MAX_VISION_ATTEMPTS = 3;
const MAX_BUSY_RETRIES = 3;
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// oMLX 服务端忙（409 busy / 显存 preflight 告警）时等一会再试，不直接把整个分析搞挂
async function chatJsonWithBusyRetry(payload) {
  for (let i = 1; i <= MAX_BUSY_RETRIES; i += 1) {
    try {
      return await chatJson(payload);
    } catch (error) {
      const msg = String(error?.message || "");
      if (/busy|unload|prefill|memory guard|Memory Guard|peak would require/i.test(msg)) {
        console.warn(`[1/3] LLM 服务忙/显存紧张（${msg.slice(0, 120)}），第 ${i} 次等待 15s 后重试`);
        await sleep(15000);
        continue;
      }
      throw error;
    }
  }
  throw new Error("LLM 服务持续繁忙/显存不足，已放弃本次视觉分析");
}
async function visionAnalyzeWithRetry(refImage, desc, rawOnly) {
  let analysis = null;
  let lastError = "";
  for (let attempt = 1; attempt <= MAX_VISION_ATTEMPTS; attempt += 1) {
    const settings = await loadSettings();
    const feedback =
      attempt === 1
        ? ""
        : `\n\n你上一次输出未通过校验（${lastError}）。必须重新输出【完整】的六个键：room、entrance、interiorWalls、objects、characters、camera；interiorWalls/objects/characters 必须是数组；所有键名用英文字段名，禁止中文键名；所有坐标（room 的角度/尺寸、entrance 的 pos、interiorWalls 的 pos/from/to、objects 的 x/y、characters 的 x/y、camera 的 x/y/lookAtX/lookAtY）必须全部落在 0~1 之间，绝不能出现负数或大于 1 的数。`;
    const result = await chatJsonWithBusyRetry({
      system: VISION_SYSTEM,
      user: buildVisionUser(desc) + feedback,
      // 视觉分析是"读结构"，用较低温度让每次输出更确定，避免同图不同结果
      settings: { ...settings, llm: { ...settings.llm, temperature: 0.3 } },
      maxTokens: 8192,
      images: [refImage],
    });
    if (rawOnly) {
      analysis = result;
      break;
    }
    const err = validateAnalysis(result);
    if (!err) {
      analysis = result;
      console.log(`[1/3] 视觉分析通过校验（第 ${attempt} 次）`);
      break;
    }
    lastError = err;
    console.warn(`[1/3] 第 ${attempt} 次视觉分析未通过校验: ${err}；重试…`);
    if (attempt === MAX_VISION_ATTEMPTS) {
      console.warn("[1/3] 视觉分析多次失败，使用中性兜底（仅房间几何，不虚构墙体/门/家具）");
      analysis = null;
    }
  }
  return analysis;
}

// ---------- 2.8) 中性兜底：只有房间几何，绝不虚构旧场景结构 ----------
const NEUTRAL_FALLBACK = {
  room: { shape: "long", longAxisDeg: 35, lengthMeters: 10, widthMeters: 5 },
  entrance: { present: false, side: "", pos: 0.5, width: 2.0 },
  interiorWalls: [],
  objects: [],
  characters: [],
  camera: null,
};

// ---------- 2.9) 多轮采样合并（ensemble）：同一参考图跑 N 次视觉分析，投票消除单次噪声 ----------
function mid(vals, fallback) {
  const nums = vals.filter((v) => Number.isFinite(Number(v))).map(Number);
  if (!nums.length) return fallback;
  nums.sort((a, b) => a - b);
  return nums[Math.floor(nums.length / 2)];
}
function nameTypeHint(name) {
  if (/床|榻/.test(name)) return "bed";
  if (/台|桌|案/.test(name)) return "table";
  if (/堆|零件|杂物/.test(name)) return "partsPile";
  return null;
}

function mergeWalls(allWalls) {
  // 第一阶段：同一道横墙被 LLM 误分割成多条（视觉墙段 → 功能墙）。横墙(axis u,
  // 分隔上下区)若多条都是通长横墙，即使 pos 读数有抖动也应合并成一条，取 pos 中点 + span 并集，
  // 避免渲染时几根全长横墙叠在一起。竖墙(pubric)保留多段（代表真实隔间边界，如顶部床铺隔间的短竖墙）。
  const uWalls = allWalls
    .map((w, i) => ({ w, i }))
    .filter(({ w }) => w && typeof w === "object" && String(w.axis).toLowerCase() === "u");
  const usedU = new Set();
  for (const entry of uWalls) {
    if (usedU.has(entry.i)) continue;
    const eSpan = Math.max(0, Number(entry.w.to ?? 1) - Number(entry.w.from ?? 0));
    // 仅当基准墙是通长横墙(span≥0.5)才触发合并；短横墙(局部隔间)保持独立
    if (eSpan < 0.5) { continue; }
    const cluster = [{ ...entry.w, __i: entry.i }];
    usedU.add(entry.i);
    for (const other of uWalls) {
      if (usedU.has(other.i)) continue;
      if (Math.abs(Number(other.w.pos) - Number(entry.w.pos)) <= 0.25) {
        const oSpan = Math.max(0, Number(other.w.to ?? 1) - Number(other.w.from ?? 0));
        if (oSpan >= 0.5) {
          usedU.add(other.i);
          cluster.push({ ...other.w, __i: other.i });
        }
      }
    }
    if (cluster.length > 1) {
      // 合成一条：pos 取中点；span 取并集后通长化；开口取任一段已有
      const pos = mid(cluster.map((c) => c.pos), 0.25);
      let from = Math.min(...cluster.map((c) => c.from ?? 0));
      let to = Math.max(...cluster.map((c) => c.to ?? 1));
      if (to - from > 0.4) { from = 0; to = 1; }
      let opening = cluster.map((c) => c.opening).find((o) => Array.isArray(o) && o.length >= 2);
      if (opening && (opening[1] - opening[0]) > 0.5 * (to - from)) opening = undefined;
      const nameCounts = {};
      for (const c of cluster) { const n = String(c.name || "内隔墙"); nameCounts[n] = (nameCounts[n] || 0) + 1; }
      const name = Object.entries(nameCounts).sort((a, b) => b[1] - a[1])[0][0];
      allWalls[entry.i] = { name, axis: "u", pos, from, to, ...(opening ? { opening } : {}) };
      // 打标已合并的其它片段为 null，第二阶段跳过
      for (const c of cluster) if (c.__i !== entry.i) allWalls[c.__i] = null;
    }
  }

  const used = new Array(allWalls.length).fill(false);
  const out = [];
  for (let i = 0; i < allWalls.length; i += 1) {
    if (used[i]) continue;
    const base = allWalls[i];
    if (!base || typeof base !== "object") { used[i] = true; continue; }
    used[i] = true;
    const cluster = [base];
    for (let j = i + 1; j < allWalls.length; j += 1) {
      if (used[j]) continue;
      const w = allWalls[j];
      if (!w || typeof w !== "object") continue;
      if (String(w.axis).toLowerCase() === String(base.axis).toLowerCase() && Math.abs(Number(w.pos) - Number(base.pos)) <= 0.1) {
        used[j] = true;
        cluster.push(w);
      }
    }
    const axis = String(base.axis).toLowerCase() === "u" ? "u" : "v";
    let from = Math.min(...cluster.map((w) => clamp01(w.from, 0)));
    let to = Math.max(...cluster.map((w) => clamp01(w.to, 1)));
    if (from > to) [from, to] = [to, from];
    let opening = cluster.map((w) => w.opening).find((o) => Array.isArray(o) && o.length >= 2);
    if (opening && (opening[1] - opening[0]) > 0.5 * (to - from)) opening = undefined;
    const nameCounts = {};
    for (const w of cluster) { const n = String(w.name || "内隔墙"); nameCounts[n] = (nameCounts[n] || 0) + 1; }
    const name = Object.entries(nameCounts).sort((a, b) => b[1] - a[1])[0][0];
    out.push({
      name,
      axis,
      pos: mid(cluster.map((w) => w.pos), 0.25),
      from,
      to,
      ...(opening ? { opening } : {}),
    });
  }
  return out;
}

function mergeObjects(allObjs) {
  const used = new Array(allObjs.length).fill(false);
  const out = [];
  for (let i = 0; i < allObjs.length; i += 1) {
    if (used[i]) continue;
    const base = allObjs[i];
    if (!base || typeof base !== "object") { used[i] = true; continue; }
    used[i] = true;
    const cluster = [base];
    for (let j = i + 1; j < allObjs.length; j += 1) {
      if (used[j]) continue;
      const o = allObjs[j];
      if (!o || typeof o !== "object") continue;
      // 同物体跨采样位置有抖动，聚类半径放宽到 0.15，避免同一物体被拆成两份
      if (Math.abs(Number(o.x) - Number(base.x)) <= 0.15 && Math.abs(Number(o.y) - Number(base.y)) <= 0.15) {
        used[j] = true;
        cluster.push(o);
      }
    }
    const nameCounts = {};
    for (const o of cluster) { const n = String(o.name || "物件"); nameCounts[n] = (nameCounts[n] || 0) + 1; }
    const name = Object.entries(nameCounts).sort((a, b) => b[1] - a[1])[0][0];
    // 类型投票：type 众数优先，其次用名字提示（如名字含"床"则视为床铺）
    const typeCounts = {};
    for (const o of cluster) {
      const t = normalizeType(o.type) || nameTypeHint(o.name) || "object";
      typeCounts[t] = (typeCounts[t] || 0) + 1;
    }
    let type = Object.entries(typeCounts).sort((a, b) => b[1] - a[1])[0][0];
    const hint = nameTypeHint(name);
    if (hint && type !== "table" && typeCounts[type] <= typeCounts[hint]) type = hint;
    out.push({
      name,
      type,
      x: mid(cluster.map((o) => o.x), 0.5),
      y: mid(cluster.map((o) => o.y), 0.5),
      rotDeg: mid(cluster.map((o) => o.rotDeg), 0),
      length: mid(cluster.map((o) => o.length), 1.4),
      width: mid(cluster.map((o) => o.width), 0.6),
      height: mid(cluster.map((o) => o.height), 0.85),
    });
  }
  return out;
}

function mergeCharacters(allChars) {
  const seen = new Map();
  const out = [];
  for (const c of allChars) {
    if (!c || typeof c !== "object") continue;
    const name = String(c.name || "人物");
    const x = Number.isFinite(Number(c.x)) ? Number(c.x) : 0.5;
    const y = Number.isFinite(Number(c.y)) ? Number(c.y) : 0.5;
    // 同一人物跨采样位置抖动，按位置就近合并；同名人物（如"磨刀人"被多采样重复输出）即使略远也合并
    let matched = null;
    for (const [key, item] of seen) {
      const sameName = String(item.name) === name;
      const sameNear = Math.abs(item.x - x) <= 0.3 && Math.abs(item.y - y) <= 0.3;
      const posNear = Math.abs(item.x - x) <= 0.15 && Math.abs(item.y - y) <= 0.15;
      if ((sameName && sameNear) || (!sameName && posNear)) { matched = key; break; }
    }
    if (matched) {
      const prev = seen.get(matched);
      prev.x = mid([prev.x, x], prev.x);
      prev.y = mid([prev.y, y], prev.y);
      if (c.facing != null && c.facing !== "") prev.facing = c.facing;
      continue;
    }
    const item = { name, x, y, facing: c.facing, pose: c.pose };
    seen.set(`${name}@${x.toFixed(3)},${y.toFixed(3)}`, item);
    out.push(item);
  }
  return out;
}

function mergeAnalyses(list) {
  const valid = list.filter(Boolean);
  if (!valid.length) return null;
  if (valid.length === 1) return valid[0];

  const room = {
    shape: String(valid[0]?.room?.shape || "long"),
    longAxisDeg: mid(valid.map((a) => a.room?.longAxisDeg), 35),
    lengthMeters: mid(valid.map((a) => a.room?.lengthMeters), 10),
    widthMeters: mid(valid.map((a) => a.room?.widthMeters), 5),
  };

  const entList = valid.map((a) => a.entrance || {}).filter((e) => typeof e === "object");
  const presentCount = entList.filter((e) => e.present === true || e.present === "true").length;
  const sideVotes = {};
  for (const e of entList) {
    const s = String(e.side || "").toLowerCase();
    if (["west", "east", "north", "south"].includes(s)) sideVotes[s] = (sideVotes[s] || 0) + 1;
  }
  const maxSideVote = Object.values(sideVotes).length ? Math.max(...Object.values(sideVotes)) : 0;
  // 任一采样明确有人口，或 ≥2 个采样投同一外墙侧面 → 认为有人口（单一入口，不会多门）。
  // 解决手绘图/草图里 LLM 看到"门"却不敢置 present:true（磁力门/滑动门常画在角落被误读）。
  const present = presentCount >= 1 || maxSideVote >= 2;
  const side = present && Object.keys(sideVotes).length ? Object.entries(sideVotes).sort((a, b) => b[1] - a[1])[0][0] : "";
  const entrance = {
    present,
    side,
    pos: mid(entList.map((e) => e.pos), 0.5),
    width: mid(entList.map((e) => e.width), 2.0),
  };

  const allWalls = [];
  const allObjs = [];
  const allChars = [];
  for (const a of valid) {
    for (const w of Array.isArray(a.interiorWalls) ? a.interiorWalls : []) allWalls.push(w);
    for (const o of Array.isArray(a.objects) ? a.objects : []) allObjs.push(o);
    for (const c of Array.isArray(a.characters) ? a.characters : []) allChars.push(c);
  }

  const cams = valid.map((a) => a.camera).filter(Boolean);
  const camera = cams.length
    ? {
        x: mid(cams.map((c) => c.x), 0.85),
        y: mid(cams.map((c) => c.y), 0.08),
        lookAtX: mid(cams.map((c) => c.lookAtX), 0.55),
        lookAtY: mid(cams.map((c) => c.lookAtY), 0.5),
      }
    : null;

  return { room, entrance, interiorWalls: mergeWalls(allWalls), objects: mergeObjects(allObjs), characters: mergeCharacters(allChars), camera };
}

// ---------- CLI ----------
const args = process.argv.slice(2);
const refImage = args.find((x) => !x.startsWith("--") && /\.(png|jpe?g|webp|bmp)$/i.test(x));
const argVal = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : "";
};
const descArg = argVal("--desc");
const outArg = argVal("--out") || OUT_DEFAULT;
const analysisArg = argVal("--analysis");
const samplesArg = Math.max(1, Number(argVal("--samples")) || 1);
const rawOnly = args.includes("--raw");
const actorsArg = argVal("--actors"); // 语义人物："炼丹师:青铜丹炉:south|学徒:右侧矮桌:west"

let analysis = null;
if (analysisArg) {
  analysis = JSON.parse(await fs.readFile(analysisArg, "utf8"));
  console.log("[1/3] 使用注入的分析 JSON:", analysisArg);
} else if (refImage) {
  console.log(`[1/3] LLM 视觉分析参考图: ${refImage}`);
  if (samplesArg > 1) {
    const samples = [];
    for (let i = 1; i <= samplesArg; i += 1) {
      console.log(`[1/3] 采样 ${i}/${samplesArg}…`);
      const r = await visionAnalyzeWithRetry(refImage, descArg, false);
      if (r) samples.push(r);
    }
    if (samples.length) {
      analysis = mergeAnalyses(samples);
      console.log(`[1/3] ${samples.length} 份采样已合并（room/entrance 投票、墙/物体按位置聚类）`);
    } else {
      analysis = null;
    }
  } else {
    analysis = await visionAnalyzeWithRetry(refImage, descArg, rawOnly);
  }
  if (rawOnly) {
    await fs.writeFile("W:/data/generated/previz-fitted/vision_analysis.json", JSON.stringify(analysis, null, 2), "utf8");
    console.log("已保存原始视觉分析到 vision_analysis.json");
    process.exit(0);
  }
  console.log("[1/3] 视觉分析返回:", JSON.stringify(analysis).slice(0, 2000));
} else {
  console.log("[1/3] 无参考图，使用中性兜底布局");
}

// 视觉失败或结构不完整 → 中性兜底（仅房间几何，不虚构旧场景）
if (!analysis || typeof analysis !== "object") {
  console.warn("[1/3] 视觉分析结果不可用，使用中性兜底布局（仅房间几何）");
  analysis = NEUTRAL_FALLBACK;
} else if (validateAnalysis(analysis) && !analysisArg) {
  console.warn("[1/3] 注入分析不合法，使用中性兜底布局");
  analysis = NEUTRAL_FALLBACK;
}

// 清洗：钳制坐标、按类型回填合理尺寸、归一化角度，容忍 LLM 噪声
const cleaned = sanitizeAnalysis(analysis);
if (cleaned) {
  analysis = cleaned;
  console.log("[1/3] 清洗后:", JSON.stringify(analysis).slice(0, 1500));
}

console.log("[2/3] 程序化构建 3D 布局…");
const layout = buildLayout(analysis);

// ---- 语义人物：交给 LLM 按原文语义判断角色位置 / 朝向 / 姿态 ----
// actorsArg = 原文中的人物+动作描述（可含复杂语义，如"背对主角""面朝天花板躺在台子上"）
// LLM 结合已构建的场景台面清单，输出每个角色的 floorX/floorY/headDirection/pose。
async function applyActors(layout, actorsArg, actorsPrompt) {
  if (!actorsArg) return;
  const source = actorsArg.length > 200 ? actorsArg.slice(0, 200) + "…" : actorsArg;
  const anchors = (layout.anchors || [])
    .filter((a) => !/墙|门/.test(a.name))
    .map((a) => `${a.name}@floor(${a.floorX},${a.floorY}) size[${a.size[0]}×${a.size[2]}]`)
    .join("\n");
  const prompt = `场景中有这些台面/物件（floorX/floorY 是 0~100 的相对坐标，X=东西 50=正中，Y=南北 50=正中，fy 越大越靠南）：
${anchors}

原文片段（人物与动作语义）：
「${source}」

请把原文中出现的每个人物落到场景中合理的位置，判断其姿态与朝向。只输出【唯一一个】JSON 数组，禁止解释。每个元素：
{"name":"人物名","pose":"standing|sitting|lying","floorX":0..100,"floorY":0..100,"headDirection":0..360}
- headDirection 是人物脸朝向的罗盘角：0=朝北(画面深处/-Z)，90=朝东，180=朝南，270=朝西。
- 站立/落座要在地面上合理位置；需"躺在"台面上时 pose=lying 且 floorX/floorY 取该台面中心。
- 若原文有"背对X""面朝X"等关系，按空间关系推断朝向。
- 没提到的人不要虚构；没有可判断的位置就放场景中央附近但与台面错开。`;
  const settings = await loadSettings();
  const result = await chatJsonWithBusyRetry({
    system:
      "你是布景排演调度。根据场景台面清单和原文动作语义，为每个出场人物定位置、姿态与朝向。只输出 JSON 数组，不要任何额外文字。",
    user: prompt + (actorsPrompt ? `\n额外的排演提示：${actorsPrompt}` : ""),
    settings: { ...settings, llm: { ...settings.llm, temperature: 0.3 } },
    maxTokens: 4096,
  });
  const arr = Array.isArray(result) ? result : result && typeof result === "object" && result.name ? [result] : [];
  if (arr.length === 0) console.warn(`  [actors] LLM 未返回可用人物：`, JSON.stringify(result).slice(0, 500));
  for (const c of arr) {
    if (!c || !c.name) continue;
    const pose = c.pose === "sitting" ? "sitting" : c.pose === "lying" ? "lying" : "standing";
    layout.characters.push({
      name: String(c.name),
      pose,
      h: 0, // 脚底贴地（render 端 y=0）
      floorX: +Number(c.floorX ?? 50).toFixed(2),
      floorY: +Number(c.floorY ?? 50).toFixed(2),
      rotation: 0,
      headDirection: +Number(c.headDirection ?? 0).toFixed(0) % 360,
    });
  }
  console.log(`  [actors] LLM 语义排演产出 ${arr.length} 人`);
}
await applyActors(layout, actorsArg);

await fs.mkdir(path.dirname(outArg), { recursive: true });
await fs.writeFile(outArg, JSON.stringify(layout, null, 2), "utf8");
console.log(`[3/3] 已写入 ${outArg}`);
console.log(`房间: 斜角${layout.room.slantDeg}° 长${layout.room.lengthMeters}m 宽${layout.room.widthMeters}m`);
console.log(`锚点=${layout.anchors.length}（墙+家具+门洞） 人物=${layout.characters.length}`);
for (const a of layout.anchors) console.log(`  ${a.name} type=${a.type} floor(${a.floorX},${a.floorY}) len${a.size[0]} rot${a.rotation}`);
for (const c of layout.characters) console.log(`  人物 ${c.name} floor(${c.floorX},${c.floorY}) pose=${c.pose} head=${c.headDirection}`);
console.log(`相机 pos=${JSON.stringify(layout.cam.pos)} lookAt=${JSON.stringify(layout.cam.lookAt)}`);
