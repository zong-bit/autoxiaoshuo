// 地点层：把场景卡的自然语言空间描述，变成**能直接搭起来的房间几何**（米制）。
//
// 为什么要有这一层（用户 2026-09-17）：地图（世界层）只定"场景在哪、彼此怎么连"，
// 到了 3D 还得知道"这个房间多大、门在哪面墙、台子摆哪" —— 这些恰恰都写在场景卡的 space 里
// （实测本片场景卡：「约15m长×8m宽，层高约4米。画面左侧一扇2.1m高液压卷帘门……卷帘门右前方
// 约3m处一道低矮铁栅（高0.8m，宽1.2m）」），所以交给模型读一遍、程序钳成合法几何。
//
// 坐标约定（与客户端 3D 一致）：房间中心为地面原点，+X 向东、+Z 向南、+Y 向上，单位米。
// 门洞朝向必须与《场景地图·世界位置》里的通路方向一致 —— 地图说"往北出门"，门就得开在北墙。
import { chatJson } from "../llm.js";

// 结构版本：改了字段/提示词就 +1，调用方据此把旧数据作废重出
export const SCENE_LAYOUT_VERSION = 1;

const LAYOUT_SYSTEM = `你是电影美术组的置景师。把每个场景的空间描述变成**能直接搭出来的房间几何**，单位米。只输出 JSON。

坐标约定：房间中心为地面原点，+X 向东、+Z 向南、+Y 向上。房间是矩形（width＝东西向、depth＝南北向）。

规则：
1. 只依据场景卡的空间描述与原文片段 —— 尺寸、层高、门窗、大件道具基本都写在里面；没写到的按同类空间的常识补，并在该场景的 inferred 标 true。
2. 尺寸要像真的：室内 3—15 米见方、层高 2.4—4.5 米；街道/窄巷/桥洞这类带状空间可以 6—40 米长、2—8 米宽。写的是"墙面局部"这种片段时，按它实际占据的空间给房间尺寸（例如"约5m×3m墙面局部、层高2.8m"就建一个 5×3×2.8 的小空间）。
3. openings（门/洞/卷帘门/栅口/井盖）：side 取 north/south/east/west；offset 是**沿那面墙方向离墙中心的距离**（米，正值＝朝向该墙的东端或南端）；width/height 按描述给。**朝向必须与给定的场景通路一致**：若本场景通往某场景是"北"向，那这扇门就开在 north 墙；对面那个场景的对应门开在它自己的 south 墙。
4. props 只列**影响走位与遮挡**的东西：台子、床、货架、铁架、垃圾堆、桥墩、车辆、井盖、雨棚。x/z 是它中心相对房间中心的位置（米），w/d/h 是它的尺寸。场景里提到的**人物不算 props**。
5. 场景卡写到的锚点物件（血渍、断围巾、广告牌这类贴面细节）不要当 props，它们不挡路。
6. 只输出 JSON，不要解释。

JSON 结构：
{
  "rooms": [
    {
      "name": "拆解铺台面",
      "width": 4.5,
      "depth": 6.0,
      "height": 3.0,
      "inferred": false,
      "openings": [
        { "side": "north", "offset": -1.2, "width": 1.6, "height": 2.2, "kind": "door", "note": "液压卷帘门（半敞）" }
      ],
      "props": [
        { "name": "拆解台", "x": 0, "z": 0.8, "w": 2.4, "d": 1.1, "h": 0.9 },
        { "name": "铁架", "x": -1.6, "z": -1.8, "w": 1.0, "d": 0.9, "h": 1.2 }
      ]
    }
  ]
}`;

function sceneCardLines(job) {
  return (job.registries?.sceneRegistry?.scenes || [])
    .map((card) => {
      const name = String(card?.name || "").trim();
      if (!name) return "";
      const lines = [
        `【${name}】`,
        card.space ? `  空间：${String(card.space).slice(0, 700)}` : "  （空间描述缺失）",
      ];
      return lines.filter(Boolean).join("\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

// 该场景的第一段原文（补空间细节用）
function sceneExcerptLines(job) {
  const seen = new Set();
  const out = [];
  for (const segment of job.segments || []) {
    const scene = String(segment?.scene || "").trim();
    if (!scene || seen.has(scene)) continue;
    seen.add(scene);
    const text = String(segment.storyText || segment.summary || "").replace(/\s+/g, " ").slice(0, 400);
    if (text) out.push(`【${scene}】${text}`);
  }
  return out.join("\n");
}

// 场景通路（来自世界布局）：决定门开在哪面墙
function linkLines(job) {
  const world = job.sceneMapWorld || {};
  const lines = (Array.isArray(world.links) ? world.links : []).map(
    (link) => `- ${link.from} → ${link.to}：经「${link.via || "未知通路"}」，${link.direction || "方向未定"}向`,
  );
  return lines.join("\n");
}

export function sceneLayoutUser(job) {
  return [
    `【场景卡（几何的第一依据：尺寸、层高、门窗、大件道具都在里面）】`,
    sceneCardLines(job) || "（没有场景卡）",
    `【场景之间的通路（决定门开在哪面墙）】`,
    linkLines(job) || "（无通路信息，按场景卡描述自行判断门的位置）",
    `【各场景的原文片段（补充空间细节）】`,
    sceneExcerptLines(job) || "（无原文）",
    `【要求】每个场景给出一间房：width/depth/height（米）、openings（门/洞，朝向与上面通路一致）、props（挡路的家具道具）。只输出 JSON。`,
  ].join("\n\n");
}

const clamp = (value, min, max, fallback) => {
  const num = Number(value);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, num));
};

const SIDES = ["north", "south", "east", "west"];

export function normalizeSceneLayouts(raw, job) {
  const known = new Set();
  for (const card of job?.registries?.sceneRegistry?.scenes || []) {
    const name = String(card?.name || "").trim();
    if (name) known.add(name);
  }
  for (const segment of job?.segments || []) {
    const name = String(segment?.scene || "").trim();
    if (name) known.add(name);
  }

  const rooms = (Array.isArray(raw?.rooms) ? raw.rooms : [])
    .map((room) => {
      const name = String(room?.name || "").trim();
      if (!name || (known.size && !known.has(name))) return null;
      const width = clamp(room?.width, 2, 40, 6);
      const depth = clamp(room?.depth, 2, 40, 6);
      const height = clamp(room?.height, 2.2, 6, 3);

      const openings = (Array.isArray(room?.openings) ? room.openings : [])
        .map((opening) => {
          const side = String(opening?.side || "").trim().toLowerCase();
          if (!SIDES.includes(side)) return null;
          const alongHalf = (side === "north" || side === "south" ? width : depth) / 2;
          const doorWidth = clamp(opening?.width, 0.4, 8, 1.2);
          const limit = Math.max(0, alongHalf - doorWidth / 2);
          return {
            side,
            offset: clamp(opening?.offset, -limit, limit, 0),
            width: doorWidth,
            height: clamp(opening?.height, 0.5, 5, 2.1),
            kind: String(opening?.kind || "door").trim().slice(0, 16),
            note: String(opening?.note || "").trim().slice(0, 60),
          };
        })
        .filter(Boolean)
        .slice(0, 6);

      const props = (Array.isArray(room?.props) ? room.props : [])
        .map((prop) => {
          const propName = String(prop?.name || "").trim();
          if (!propName) return null;
          const w = clamp(prop?.w, 0.2, 20, 1);
          const d = clamp(prop?.d, 0.2, 20, 1);
          return {
            name: propName.slice(0, 24),
            x: clamp(prop?.x, -(width / 2), width / 2, 0),
            z: clamp(prop?.z, -(depth / 2), depth / 2, 0),
            w,
            d,
            h: clamp(prop?.h, 0.1, 6, 0.8),
          };
        })
        .filter(Boolean)
        .slice(0, 12);

      return { name, width, depth, height, openings, props, inferred: room?.inferred === true };
    })
    .filter(Boolean);

  if (!rooms.length) return null;
  return { version: SCENE_LAYOUT_VERSION, rooms };
}

export async function buildSceneLayouts({ job, settings, signal = null }) {
  try {
    const raw = await chatJson({
      system: LAYOUT_SYSTEM,
      user: sceneLayoutUser(job),
      settings,
      images: [],
      signal,
    });
    return normalizeSceneLayouts(raw, job);
  } catch {
    return null;
  }
}

/// 场景名 → 房间几何（客户端 3D 与走位都要用）
export function sceneLayoutMap(layouts) {
  const map = new Map();
  for (const room of layouts?.rooms || []) map.set(room.name, room);
  return map;
}

/// 幂等入口：没有 / 结构过期 / 空 → 重新生成并落盘；失败只告警（3D 预演是旁路，不阻断流水线）
export async function ensureSceneLayouts(job, { addEvent = null } = {}) {
  const existing = job.sceneLayouts || null;
  const stale =
    (Number(existing?.version || 0) > 0 && Number(existing.version) !== SCENE_LAYOUT_VERSION) ||
    !Array.isArray(existing?.rooms) ||
    existing.rooms.length === 0;
  if (!stale) return existing;
  const layouts = await buildSceneLayouts({ job, settings: job.settings || {} });
  if (!layouts) {
    addEvent?.(job, "warning", "房间几何生成失败（3D 预演会退回到按场景卡粗估）");
    return existing;
  }
  job.sceneLayouts = layouts;
  const inferred = layouts.rooms.filter((room) => room.inferred).length;
  addEvent?.(
    job,
    "status",
    `房间几何已生成：${layouts.rooms.length} 个场景（尺寸/层高/门洞/家具）${inferred ? `，其中 ${inferred} 个含推测尺寸` : ""}`,
  );
  return layouts;
}
