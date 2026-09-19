// 世界位置图（用户 2026-09-17 定稿）：「还是应该出一个地图来参考的吧？……标记上每个场景图在地图上
// 的位置，人物是怎么移动的……不然我怕有些场景设计的，压根就不可能连上」。
//
// 与 sceneMap.js（顺序流程图）的分工：
//   · sceneMap.js 画的是"人物按什么顺序走过哪些地方"（拓扑正确，但看着像流程图）；
//   · 本文件画的是**地图**：把每个场景缩小成地图上的一小块，四周是更大的参照物
//     （城区、主街、河道、桥洞、管道层……），位置按场景卡与原文的方向线索落位。
//
// "位置准确"的口径（必须诚实）：
//   位置只有两个来源，不许凭空编——① 场景卡的空间描述（`space`：面积/层高/门窗朝向/被什么围着）；
//   ② 原文里的方向与地标线索（"向西""拐进巷子""穿过桥洞""城另一头"）。两者都推不出方位的场景，
//   标 confidence=low（图上用虚线边框 + "方位待核"标出来），并放在它相邻场景的附近——宁可标"待核"，
//   也不能画一个看起来很确定、其实是编的位置（那会让人对空间关系产生错误信任）。
import { chatJson } from "../llm.js";

// 世界布局的结构版本。改了提示词/字段就 +1：sceneMap.js 会据此把旧数据与旧图作废重出，
// 避免"代码改了、数据和图还是老的"（实测踩过：世界地图有"已存在就跳过"）。
export const WORLD_LAYOUT_VERSION = 2;

// 系统提示词（字节级静态：动态素材一律放 user 尾部——与全项目同一条缓存纪律）
const WORLD_SYSTEM = `你是电影美术组的场景规划师。给你一部片子用到的全部场景卡、叙事顺序与原文，你要推断出这些场景在同一个世界里**怎么摆、怎么连、四周有什么**，建成一张能直接拿去搭三维场景的城市地图。只输出 JSON。

规则：
1. **原文已经写明的空间关系是硬约束，一个字都不许改**。先把原文里所有关于方向、相邻、通路的说法抽出来，逐条写进 evidence（注明它约束了哪些场景）。落位与连路时必须与这些约束一致；原文没写到的地方才允许推断，推断出来的按第 6 条标 confidence。
2. 落位只依据三样东西：① 场景卡的空间描述（面积/层高/门窗朝向/被什么围着/在哪个区）；② 原文方向线索（"向西""拐进巷子""穿过桥洞""城另一头""下到管道"）；③ 参照物自身的走向（路是往哪延伸的、桥跨在哪条水面上）。每条位置都要在 basis 里写清依据。
3. 坐标系：画布左上角为 (0,0)，右下角为 (1,1)，x 向右、y 向下。所有坐标都用 0—1 的小数。
4. **先铺大参照物，再放场景**。features 按下面种类给全：
   - district：影片所在的城区/片区轮廓（要有 x/y/w/h）
   - road：街道/主路（要有 points 走向，并在 note 里写明它通向哪）
   - river / canal / pipe：水体、河道、管道这类线性空间（要有 points）
   - building：**沿街建筑带**——街道两侧得有建筑，注明它在路的哪一侧（note 写"主路北侧一排矮楼"）
   - bridge：**桥**——桥不是孤立的一个点，它是一条通路：note 里要写清**桥上通向哪里、桥下通向哪里**
   - gate / landmark：其他关键节点
5. **links：场景之间的通路要一条条写清楚**——从哪个场景、经过什么（门/巷子/洞口/管道/桥洞）、朝哪个方向、到哪个场景。走向必须有，不许只写"两处相连"。原文写过这条通路的，basis 里引用原文；没写过的写"推断"。
6. confidence：high＝场景卡或原文明确写了方位/相邻关系；mid＝能推出大致区域但方向不确定；low＝推不出来。**推不出来就填 low，不要硬编。**
7. 同一栋建筑里的不同房间要挨在一起（相距 0.05—0.09）；不同街区之间要隔开（0.15 以上）；顺着剧情推进的地点要沿参照物排布、铺开占满画布主要范围，相邻场景间距不小于 0.05——挤成一团会让地图失去参考价值。
8. 只输出 JSON，不要解释。

JSON 结构：
{
  "region": "雾港·西区（雨夜）",
  "evidence": [
    { "text": "原文：宗馨薇钻出卷帘门，雾雨扑面，身后是追兵", "constrains": ["拆解铺台面", "拆解铺门口街道"], "relation": "拆解铺的卷帘门直通门前街道，门外就是雾雨中的街面" }
  ],
  "features": [
    { "kind": "district", "name": "西区旧城", "x": 0.06, "y": 0.08, "w": 0.52, "h": 0.62, "note": "义体铺与窄巷所在" },
    { "kind": "road", "name": "临街主路", "points": [[0.03, 0.52], [0.42, 0.46], [0.78, 0.38]], "note": "自西向东穿过旧城，向东接桥洞方向" },
    { "kind": "building", "name": "主路北侧矮楼群", "points": [[0.05, 0.50], [0.70, 0.40]], "note": "临街主路北侧一排两层矮楼，底层是拆解铺等门面" },
    { "kind": "river", "name": "雾江支流", "points": [[0.0, 0.86], [0.5, 0.8], [1.0, 0.9]], "note": "自西向东" },
    { "kind": "bridge", "name": "北口石桥", "x": 0.62, "y": 0.62, "note": "桥面南北向跨过雾江支流，北接主路、南接对岸街区；桥洞下是可通行空间" }
  ],
  "links": [
    { "from": "拆解铺台面", "to": "拆解铺门口街道", "via": "北墙卷帘门", "direction": "北", "kind": "door", "basis": "原文：钻出卷帘门" }
  ],
  "places": [
    { "name": "拆解铺台面", "x": 0.18, "y": 0.3, "confidence": "high", "basis": "场景卡：临街卷帘门通向外街，铺内钢制拆解台" }
  ]
}`;

// 每个场景的"原文线索"：取该场景**首次出现**那一段的原文（截断），
// 它是"往哪走/在什么旁边"这类方向信息的唯一来源（场景卡只写空间，不写相对位置）。
function sceneExcerpts(job) {
  const seen = new Set();
  const lines = [];
  for (const segment of job.segments || []) {
    const scene = String(segment?.scene || "").trim();
    if (!scene || seen.has(scene)) continue;
    seen.add(scene);
    const text = String(segment.storyText || segment.summary || "").replace(/\s+/g, " ").slice(0, 320);
    lines.push(`【${scene}】首次出现的原文：${text || "（无原文）"}`);
  }
  return lines.join("\n");
}

function sceneCardLines(job) {
  return (job.registries?.sceneRegistry?.scenes || [])
    .map((card) => {
      const name = String(card?.name || "").trim();
      if (!name) return "";
      return [
        `- ${name}`,
        card.space ? `  空间：${String(card.space).slice(0, 260)}` : "",
        card.visualAnchor ? `  锚点：${String(card.visualAnchor).slice(0, 160)}` : "",
      ]
        .filter(Boolean)
        .join("\n");
    })
    .filter(Boolean)
    .join("\n");
}

// 原文里"带方位/通路"的句子：这是场景之间怎么连的**唯一硬证据**（场景卡只写空间，不写相对位置）。
// 用户口径（2026-09-17）：「在原文中没有表述的可以靠猜，但是已经有表述的就不行了」——
// 所以这些话要原样喂进去，让模型照办，而不是让它自己想象一套关系。
const DIRECTION_HINTS =
  /(向东|向西|向南|向北|往东|往西|往南|往北|朝东|朝西|朝南|朝北|拐进|拐过|绕|穿过|穿出|翻过|爬出|钻进|下到|上到|尽头|另一头|对面|旁边|隔壁|楼下|楼上|沿着|顺着|往里|往回|回头|远处|前方|身后|出口|入口|走出|走进|出门|门口|街对面|巷子|巷口|管道|桥下|桥上|洞口)/;

function directionSentences(job) {
  const out = [];
  const seen = new Set();
  for (const segment of job.segments || []) {
    const text = String(segment.storyText || "").replace(/\s+/g, " ");
    if (!text) continue;
    const scene = String(segment.scene || "").trim();
    for (const raw of text.split(/(?<=[。！？!?；;])/)) {
      const sentence = raw.trim();
      if (sentence.length < 6 || sentence.length > 140) continue;
      if (!DIRECTION_HINTS.test(sentence)) continue;
      if (seen.has(sentence)) continue;
      seen.add(sentence);
      out.push(scene ? `〔${scene}〕${sentence}` : sentence);
      if (out.length >= 40) return out.join("\n");
    }
  }
  return out.join("\n");
}

export function worldMapUser(job) {
  const order = [];
  for (const segment of job.segments || []) {
    const scene = String(segment?.scene || "").trim();
    if (scene && !order.includes(scene)) order.push(scene);
  }
  return [
    `【本次要落位的场景（按它们在片子里第一次出现的顺序）】`,
    order.map((name, index) => `${index + 1}. ${name}`).join("\n"),
    `【场景卡（空间描述是位置推断的第一依据）】`,
    sceneCardLines(job) || "（没有场景卡）",
    `【原文里的方向与通路句子（**硬约束**：这些关系不许改，落位与连路必须与它们一致）】`,
    directionSentences(job) || "（原文里没有明确的方向线索，可自行推断并标 confidence）",
    `【各场景首次出现的原文（补充上下文）】`,
    sceneExcerpts(job) || "（无原文）",
    [
      `【要求】`,
      `1. 先把上面「方向与通路句子」里的空间关系逐条抽进 evidence（哪句话约束了哪几个场景、定下了什么关系），落位与连路必须与之一致；`,
      `2. 给每个场景一个 0—1 的坐标点，同一建筑内的房间挨在一起，不同街区之间拉开；`,
      `3. 先铺参照物再放场景：城区轮廓、主路（写清通向哪）、**沿街建筑带（街道两侧要有建筑）**、河道/管道、**桥（写明桥上、桥下各通向哪里）**；`,
      `4. links 把场景之间的通路一条条写清：经过什么（门/巷子/洞口/管道/桥洞）、朝哪个方向、到哪个场景；`,
      `5. 只输出 JSON。`,
    ].join("\n"),
  ].join("\n\n");
}

// 喂给 LLM 的文字版（A6 转场设计用）：把坐标翻译成**方位词 + 距离感**，而不是丢一串数字——
// 转场设计真正需要判断的是"这两个地方在空间上到底连不连得上"，用坐标只会让它瞎猜。
// 依据（basis）一并带上，让它知道这个位置是怎么来的、可信度多少（confidence=low 的会标出来）。
const DIRECTION_TEXT = (dx, dy) => {
  const angle = (Math.atan2(dy, dx) * 180) / Math.PI; // y 轴向下：正角度＝偏南
  if (angle >= -22.5 && angle < 22.5) return "正东";
  if (angle >= 22.5 && angle < 67.5) return "东南";
  if (angle >= 67.5 && angle < 112.5) return "正南";
  if (angle >= 112.5 && angle < 157.5) return "西南";
  if (angle >= 157.5 || angle < -157.5) return "正西";
  if (angle >= -157.5 && angle < -112.5) return "西北";
  if (angle >= -112.5 && angle < -67.5) return "正北";
  return "东北";
};
const DISTANCE_TEXT = (distance) => {
  if (distance < 0.08) return "紧挨着（同一处建筑/同一段路）";
  if (distance < 0.2) return "同一片街区";
  if (distance < 0.4) return "隔着几街";
  return "很远（跨城区）";
};

export function worldMapBrief(world, map) {
  const places = Array.isArray(world?.places) ? world.places : [];
  if (!places.length) return "";
  const byName = new Map(places.map((place) => [place.name, place]));
  const features = (Array.isArray(world.features) ? world.features : [])
    .map((feature) => `${feature.name}（${feature.kind}）`)
    .join("、");
  const routes = (Array.isArray(map?.routes) ? map.routes : [])
    .map((route) => {
      const from = byName.get(route.from);
      const to = byName.get(route.to);
      if (!from || !to) return "";
      const dx = to.x - from.x;
      const dy = to.y - from.y;
      const distance = Math.hypot(dx, dy);
      const lowNote = [from, to].some((place) => place.confidence === "low") ? "（方位待核）" : "";
      return `- ${from.name} → ${to.name}：${DIRECTION_TEXT(dx, dy)}方向、${DISTANCE_TEXT(distance)}${lowNote}`;
    })
    .filter(Boolean);
  const low = places.filter((place) => place.confidence === "low").map((place) => place.name);
  // 场景之间的通路：换场到底成不成立，靠的是这个（不是靠"场景名变了"）
  const links = (Array.isArray(world?.links) ? world.links : []).map((link) => {
    const via = link.via ? `经「${link.via}」` : "";
    const direction = link.direction ? `${link.direction}向` : "";
    const source = /原文/.test(String(link.basis || "")) ? "（原文已写明）" : "（推断）";
    return `- ${link.from} ↔ ${link.to}：${via}${direction}连通${source}`;
  });
  const evidenceLines = (Array.isArray(world?.evidence) ? world.evidence : []).map((item) => {
    const who = item.constrains?.length ? `〔${item.constrains.join("、")}〕` : "";
    return `- ${who}${item.relation || item.text}`;
  });
  return [
    "【场景在世界里的相对位置（美术组按场景卡与原文方位推断，用来核对转场在空间上是否成立）】",
    world?.region ? `所在区域：${world.region}` : "",
    features ? `大参照物：${features}` : "",
    evidenceLines.length
      ? `原文已定的空间关系（**硬约束，转场设计不得违背**）：\n${evidenceLines.join("\n")}`
      : "",
    links.length ? `场景之间的通路（走向已定）：\n${links.join("\n")}` : "",
    routes.length ? `人物移动的空间关系：\n${routes.join("\n")}` : "",
    low.length ? `方位待核（这几处推不出方位，不要据此判定"连不上"）：${low.join("、")}` : "",
    "衔接要求：转场只发生在**空间上真的连得上的**两个场景之间（同一建筑、同一段路/巷/管道，或由参照物直接相连）。" +
      "若两处在图上隔着好几条街、中间又没有任何参照物相连，不要硬编一条衔接，改用硬切并在 reason 里写明理由。",
  ]
    .filter(Boolean)
    .join("\n");
}
// 调用模型产出世界布局（失败返回 null，由调用方降级：地图画不出来就退回顺序流程视图）
export async function buildWorldLayout({ job, settings, signal = null }) {
  try {
    const raw = await chatJson({
      system: WORLD_SYSTEM,
      user: worldMapUser(job),
      settings,
      images: [],
      signal,
    });
    return normalizeWorldLayout(raw, job);
  } catch {
    return null;
  }
}

// 归一化：坐标钳到 0—1、场景白名单对齐（只认场景卡/分段里真实存在的名字，模型多写的一律丢掉）、
// confidence 缺省 mid。**不做"整齐化"**——位置是模型的判断，程序只保证它落在画布内、名字对得上。
export function normalizeWorldLayout(raw, job) {
  const known = new Set();
  for (const card of job?.registries?.sceneRegistry?.scenes || []) {
    const name = String(card?.name || "").trim();
    if (name) known.add(name);
  }
  for (const segment of job?.segments || []) {
    const name = String(segment?.scene || "").trim();
    if (name) known.add(name);
  }
  const clamp01 = (value, fallback) => {
    const num = Number(value);
    if (!Number.isFinite(num)) return fallback;
    return Math.min(0.98, Math.max(0.02, num));
  };
  const points = (list) =>
    (Array.isArray(list) ? list : [])
      .map((point) => (Array.isArray(point) ? [clamp01(point[0], 0), clamp01(point[1], 0)] : null))
      .filter(Boolean);
  const features = (Array.isArray(raw?.features) ? raw.features : [])
    .map((feature) => {
      const kind = String(feature?.kind || "").trim();
      const name = String(feature?.name || "").trim();
      if (!kind || !name) return null;
      const entry = { kind, name, note: String(feature?.note || "").trim().slice(0, 120) };
      if (Array.isArray(feature?.points) && feature.points.length >= 2) {
        entry.points = points(feature.points);
      }
      if (Number.isFinite(Number(feature?.x)) && Number.isFinite(Number(feature?.y))) {
        entry.x = clamp01(feature.x, 0.5);
        entry.y = clamp01(feature.y, 0.5);
        entry.w = clamp01(feature.w, 0.16);
        entry.h = clamp01(feature.h, 0.16);
      }
      if (!entry.points?.length && entry.x === undefined) return null;
      return entry;
    })
    .filter(Boolean);
  const places = (Array.isArray(raw?.places) ? raw.places : [])
    .map((place) => {
      const name = String(place?.name || "").trim();
      if (!name || (known.size && !known.has(name))) return null;
      const confidence = ["high", "mid", "low"].includes(String(place?.confidence || "").trim())
        ? String(place.confidence).trim()
        : "mid";
      return {
        name,
        x: clamp01(place?.x, 0.5),
        y: clamp01(place?.y, 0.5),
        confidence,
        basis: String(place?.basis || "").trim().slice(0, 160),
      };
    })
    .filter(Boolean);

  // 场景之间的通路（谁是通往谁的、经过什么、朝哪走）：3D 摆场景连接的依据
  const links = (Array.isArray(raw?.links) ? raw.links : [])
    .map((link) => {
      const from = String(link?.from || "").trim();
      const to = String(link?.to || "").trim();
      if (!from || !to || from === to) return null;
      if (known.size && (!known.has(from) || !known.has(to))) return null;
      return {
        from,
        to,
        via: String(link?.via || "").trim().slice(0, 40),
        direction: String(link?.direction || "").trim().slice(0, 12),
        kind: String(link?.kind || "").trim().slice(0, 20),
        basis: String(link?.basis || "").trim().slice(0, 120),
      };
    })
    .filter(Boolean);

  // 原文已定的空间关系（硬约束留痕）：摆位与连路必须与之一致，出问题时可回查是哪句话定的
  const evidence = (Array.isArray(raw?.evidence) ? raw.evidence : [])
    .map((item) => {
      const text = String(item?.text || "").trim().slice(0, 200);
      const relation = String(item?.relation || "").trim().slice(0, 200);
      if (!text && !relation) return null;
      const constrains = (Array.isArray(item?.constrains) ? item.constrains : [])
        .map((name) => String(name || "").trim())
        .filter((name) => name && (!known.size || known.has(name)))
        .slice(0, 6);
      return { text, relation, constrains };
    })
    .filter(Boolean);

  if (!places.length) return null;
  return {
    version: WORLD_LAYOUT_VERSION,
    region: String(raw?.region || "").trim().slice(0, 60),
    features,
    places,
    links,
    evidence,
  };
}
