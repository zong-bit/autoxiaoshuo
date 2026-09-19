// 场景地图冒烟测试：拓扑现算（场景顺序 + 人物移动路线）＋ 程序化 SVG 简图 ＋ 给 A6 的文字版。
// 运行：node scripts/smoke_scene_map.mjs
// 用户 2026-09-17 定稿："还是应该出一个地图来参考的吧？……标记上每个场景图在地图上的位置，
// 人物是怎么移动的……不然我怕有些场景设计的，压根就不可能连上。"
import { buildSceneMap, renderSceneMapSvg, sceneMapBrief, sceneMapImagePrompt } from "../lib/job/sceneMap.js";
import { buildWorldLayout, normalizeWorldLayout, worldMapBrief, worldMapUser } from "../lib/job/sceneMapWorld.js";
import { renderWorldMapSvg } from "../lib/job/sceneMapWorldPaint.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { failed += 1; console.error(`FAIL  ${name}`); }
}

const seg = (scene, extra = {}) => ({
  scene,
  openingSpace: scene,
  closingSpace: scene,
  spacesInSegment: [scene],
  prevSceneVisible: true,
  continueFrom: "previous",
  ...extra,
});
const job = (segments, scenes = []) => ({
  segments,
  registries: { sceneRegistry: { scenes: scenes.map((name) => ({ name, space: `${name}的空间一句话` })) } },
});

// —— 顺序＝场景首次出现的叙事顺序 ——
let map = buildSceneMap(job([seg("拆解铺台面"), seg("拆解铺台面"), seg("门口街道"), seg("下水道")]));
check("节点顺序＝场景首次出现的叙事顺序",
  map.nodes.map((n) => n.name).join(",") === "拆解铺台面,门口街道,下水道");
check("节点带序号与场景卡的空间一句话（取不到就留空，不编造）", (() => {
  const withCard = buildSceneMap(job([seg("拆解铺台面")], ["拆解铺台面"]));
  const withoutCard = buildSceneMap(job([seg("拆解铺台面")]));
  return withCard.nodes[0].order === 0
    && withCard.nodes[0].space === "拆解铺台面的空间一句话"
    && withoutCard.nodes[0].space === "";
})());

// —— 路线＝按段序的人物移动（去重；段内往返会留下"出去"和"回来"两条）——
map = buildSceneMap(job([
  seg("拆解铺台面"),
  seg("拆解铺台面"),
  // 段内往返：开场拆解铺台面 → 闪回出租屋 → 又回拆解铺台面
  {
    scene: "回忆·出租屋",
    openingSpace: "拆解铺台面",
    closingSpace: "拆解铺台面",
    spacesInSegment: ["拆解铺台面", "回忆·出租屋", "拆解铺台面"],
    prevSceneVisible: true,
    continueFrom: "previous",
  },
  seg("拆解铺台面"),
  seg("门口街道"),
]));
check("移动路线：段内往返留下「出去」与「回来」两条边",
  map.routes.map((r) => `${r.from}→${r.to}`).join(",") === "拆解铺台面→回忆·出租屋,回忆·出租屋→拆解铺台面,拆解铺台面→门口街道");
check("移动路线：同一段路不重复记（来回走两遍只留两条有向边）",
  buildSceneMap(job([seg("甲"), seg("乙"), seg("甲"), seg("乙")])).routes.map((r) => `${r.from}→${r.to}`).join(",")
  === "甲→乙,乙→甲");
check("移动路线：硬启动新场景也算一次移动（上一段结束场景 → 本段开场场景）", (() => {
  const m = buildSceneMap(job([
    seg("拆解铺台面"),
    {
      scene: "下水道深处",
      openingSpace: "下水道深处",
      closingSpace: "下水道深处",
      spacesInSegment: ["下水道深处"],
      prevSceneVisible: false,
      continueFrom: "hardCut",
    },
  ]));
  return m.routes.length === 1 && m.routes[0].from === "拆解铺台面" && m.routes[0].to === "下水道深处";
})());

// —— 路线来源兜底：A13 的字段还没生成时（地图工序排在 A13 之前）退回叙事骨架的地点序列 ——
check("路线兜底：分段还没有场景边界字段时，按叙事骨架的地点序列连路线", (() => {
  const m = buildSceneMap({
    segments: [{ scene: "甲" }, { scene: "甲" }, { scene: "乙" }],
    registries: {
      sceneRegistry: { scenes: [{ name: "甲", space: "甲的空间" }] },
      narrativeSkeleton: {
        chapters: [{ location: "甲" }, { location: "乙" }, { location: "丙" }],
      },
    },
  });
  return m.nodes.map((n) => n.name).join(",") === "甲,乙,丙"
    && m.routes.map((r) => `${r.from}→${r.to}`).join(",") === "甲→乙,乙→丙";
})());

// —— 简图：方块 + 箭头 + 场景名 + 标题 ——
const svg = renderSceneMapSvg(map);
check("简图：是 SVG、带画布尺寸与标题",
  svg.startsWith("<svg") && /width="\d+"/.test(svg) && svg.includes("场景地图"));
check("简图：每个场景一个方块（方块的场景名逐字落图）",
  map.nodes.every((node) => svg.includes(`>${node.name}<`)));
check("简图：有向边用带箭头的连线画出来（marker-end 存在）",
  svg.includes('marker-end="url(#arrow-') && svg.includes('<marker id="arrow-'));
check("简图：空地图不崩（没有场景时仍返回合法 SVG）",
  renderSceneMapSvg(buildSceneMap({ segments: [] })).startsWith("<svg"));
// —— 排版硬约束（第一版就是在这里翻车的：文字溢出框外、箭头横穿方块）——
check("排版：每行文字都在方块宽度之内（长说明被换行/截断，不溢出）", (() => {
  const texts = [...svg.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
  // 标题与两行图例是横跨整幅图的长句，不进这条断言
  const body = texts.filter(
    (line) => line !== "场景地图·人物移动路线" && !line.startsWith("方块＝") && !line.startsWith("橙色箭头＝"),
  );
  return body.length > 0 && body.every((line) => line.length <= 26 && !/\n/.test(line));
})());
check("排版：过长的空间说明被换行 + 末行省略号（不会原样塞进一行溢出去）", (() => {
  const longSpace = "约30㎡狭长义体维修车间，层高2.8米，正对入口一张1.9m×0.75m钢制拆解台，台面中央留出平躺空位，两侧固定束带扣，右侧墙面挂发黄价目牌";
  const svg2 = renderSceneMapSvg(
    buildSceneMap(job([seg("甲"), seg("乙")], ["甲"])),
    { thumbnails: new Map() },
  );
  const one = renderSceneMapSvg(
    { nodes: [{ name: "甲", space: longSpace }], routes: [] },
    { thumbnails: null },
  );
  const lines = [...one.matchAll(/<text[^>]*>([^<]*)<\/text>/g)].map((m) => m[1]);
  const spaceLines = lines.filter(
    (line) =>
      line !== "甲" &&
      !line.startsWith("#") &&
      !line.startsWith("方块＝") &&
      !line.startsWith("橙色箭头＝") &&
      line !== "场景地图·人物移动路线",
  );
  return spaceLines.length >= 2
    && spaceLines.every((line) => line.length <= 24)
    && spaceLines[spaceLines.length - 1].endsWith("…")
    && svg2.startsWith("<svg");
})());
check("排版：跨行连线走「下方→横移→下方」折线，横段落在行间空白带（不穿方块）", (() => {
  // 图例断言：折线形如 M sx y V midY H ex V ty
  const polys = [...svg.matchAll(/<path d="M ([\d.]+) ([\d.]+) V ([\d.]+) H ([\d.]+) V ([\d.]+)"/g)];
  if (!polys.length) return false;
  return polys.every((m) => Number(m[3]) > Number(m[2]) && Number(m[5]) > Number(m[3]));
})());
check("排版：方块够宽放下换行后的说明（不会被裁成半句话）",
  renderSceneMapSvg(buildSceneMap(job([
    seg("一个名字很长的测试场景"),
    seg("乙"),
  ], ["一个名字很长的测试场景"])), { thumbnails: new Map() }).includes("一个名字很长的测试场景"));

// —— 给 A6 的文字版：场景清单 + 移动路线 + "连不上就别硬编衔接"的要求 ——
const brief = sceneMapBrief(map);
check("文字版：列出场景清单与移动路线",
  brief.includes("场景空间清单") && brief.includes("拆解铺台面") && brief.includes("拆解铺台面→回忆·出租屋"));
check("文字版：要求转场只发生在真的连得上的场景之间（连不上就硬切并写明理由）",
  brief.includes("连得上") && brief.includes("硬切") && brief.includes("reason"));
check("文字版：空地图返回空串（不往提示词里塞空块）", sceneMapBrief({ nodes: [], routes: [] }) === "");
check("生图提示词：把简图的方块与箭头当结构约束、要求保留场景名",
  sceneMapImagePrompt(map).includes("拆解铺台面") && sceneMapImagePrompt(map).includes("箭头"));

// —— 世界位置图（地图）：布局归一 + 方位文字 + 绘制 ——
const worldJob = {
  // 带上场景边界字段＝走"按分段推路线"这条正式路径（缺字段时会退回叙事骨架）
  segments: [
    { scene: "拆解铺台面", openingSpace: "拆解铺台面", closingSpace: "拆解铺台面", spacesInSegment: ["拆解铺台面"] },
    { scene: "拆解铺门口街道", openingSpace: "拆解铺门口街道", closingSpace: "拆解铺门口街道", spacesInSegment: ["拆解铺门口街道"] },
    { scene: "下水道深处", openingSpace: "下水道深处", closingSpace: "下水道深处", spacesInSegment: ["下水道深处"] },
  ],
  registries: { sceneRegistry: { scenes: [{ name: "拆解铺台面" }, { name: "拆解铺门口街道" }] } },
};
const world = normalizeWorldLayout(
  {
    region: "雾港·西区",
    features: [
      { kind: "district", name: "西区旧城", x: 0.06, y: 0.08, w: 0.5, h: 0.6 },
      { kind: "road", name: "临街主路", points: [[0.03, 0.52], [0.78, 0.38]] },
      { kind: "road", name: "" },
      { kind: "bridge", name: "桥洞", x: 5, y: -3 },
    ],
    places: [
      { name: "拆解铺台面", x: 0.2, y: 0.5, confidence: "high", basis: "场景卡：卷帘门通向外街" },
      { name: "拆解铺门口街道", x: 0.3, y: 0.52 },
      { name: "不存在的场景", x: 0.9, y: 0.9 },
      { name: "", x: 0.1, y: 0.1 },
    ],
  },
  worldJob,
);
check("世界布局：只认片子里真实存在的场景名（模型多写的一律丢掉）",
  world.places.length === 2
  && world.places.every((place) => worldJob.segments.some((segment) => segment.scene === place.name)));
check("世界布局：坐标钳在画布内（模型给 5 / -3 这种越界值也不飞到画布外）",
  world.features.find((feature) => feature.name === "桥洞").x <= 0.98
  && world.features.find((feature) => feature.name === "桥洞").y >= 0.02);
check("世界布局：confidence 缺省 mid、非法值也归 mid", world.places[1].confidence === "mid");
check("世界布局：没有名字/既无线也无面的参照物被丢掉", world.features.length === 3);
check("世界布局：一个场景都给不出来时返回 null（调用方据此降级）",
  normalizeWorldLayout({ places: [] }, worldJob) === null);
const worldSvg = renderWorldMapSvg({ world, map: buildSceneMap(worldJob) });
check("世界位置图：参照物名字与场景名字都落图（且带指北针与图例）",
  worldSvg.includes("西区旧城") && worldSvg.includes("临街主路")
  && worldSvg.includes("拆解铺台面") && worldSvg.includes(">N<")
  && worldSvg.includes("叙事顺序"));
// 沿街建筑带与"带走向的场景通路"必须真的画出来（用户口径：街道两边得有建筑、桥得有个走向）
check("世界位置图：沿街建筑带会被画出来（建筑带样式）",
  (() => {
    const svg = renderWorldMapSvg({
      world: {
        region: "X",
        features: [
          { kind: "building", name: "主路北侧矮楼群", points: [[0.1, 0.5], [0.7, 0.4]], note: "" },
        ],
        places: [{ name: "拆解铺台面", x: 0.2, y: 0.3, confidence: "high", basis: "" }],
        links: [],
        evidence: [],
      },
      map: { nodes: [], routes: [] },
    });
    return svg.includes("主路北侧矮楼群") && svg.includes("沿街建筑带");
  })());
check("世界位置图：场景之间的通路带方向箭头与「经什么」（原文已写明的画实线）",
  (() => {
    const svg = renderWorldMapSvg({
      world: {
        region: "X",
        features: [],
        places: [
          { name: "拆解铺台面", x: 0.2, y: 0.3, confidence: "high", basis: "" },
          { name: "拆解铺门口街道", x: 0.34, y: 0.28, confidence: "high", basis: "" },
        ],
        links: [
          {
            from: "拆解铺台面",
            to: "拆解铺门口街道",
            via: "北墙卷帘门",
            direction: "北",
            kind: "door",
            basis: "原文：钻出卷帘门",
          },
        ],
        evidence: [],
      },
      map: { nodes: [], routes: [] },
    });
    return (
      svg.includes("url(#linkArrow)") &&
      svg.includes("北墙卷帘门") &&
      svg.includes("北向") &&
      !svg.includes('stroke-dasharray="9 8"')
    );
  })());
check("世界位置图：方位没依据的场景用红虚线标出来（不许画成看起来很确定）", (() => {
  const unsure = renderWorldMapSvg({
    world: { region: "", features: [], places: [{ name: "拆解铺台面", x: 0.5, y: 0.5, confidence: "low", basis: "" }] },
    map: { nodes: [{ name: "拆解铺台面" }], routes: [] },
  });
  return unsure.includes('stroke-dasharray="6 5"') && unsure.includes("方位待核");
})());
check("世界位置图：点位做过最小间距摊开（挤成一团的点会被推开，相对方位不变）", (() => {
  const crowded = renderWorldMapSvg({
    world: {
      region: "",
      features: [],
      places: [
        { name: "拆解铺台面", x: 0.30, y: 0.50, confidence: "high", basis: "" },
        { name: "拆解铺门口街道", x: 0.31, y: 0.51, confidence: "high", basis: "" },
        { name: "街边墙根洞口", x: 0.32, y: 0.50, confidence: "high", basis: "" },
      ],
    },
    map: { nodes: [{ name: "拆解铺台面" }], routes: [] },
  });
  // 三个点被摊开后，圆心 x 不应再几乎重合（每个点一个 circle，r=9）
  const xs = [...crowded.matchAll(/<circle cx="([\d.]+)"/g)].map((m) => Number(m[1]));
  return xs.length === 3 && Math.max(...xs) - Math.min(...xs) > 100;
})());
check("世界布局的文字版：坐标翻译成方位词与距离感（不给模型丢坐标）", (() => {
  const brief = worldMapBrief(world, buildSceneMap(worldJob));
  return brief.includes("正东") && (brief.includes("紧挨着") || brief.includes("同一片街区"))
    && brief.includes("大参照物") && brief.includes("硬切")
    && !/\d\.\d\d/.test(brief);
})());
check("世界布局的文字版：方位待核的场景会被点名（免得模型据此误判「连不上」）", (() => {
  const brief = worldMapBrief(
    { region: "", features: [], places: [{ name: "拆解铺台面", x: 0.5, y: 0.5, confidence: "low", basis: "" }] },
    { nodes: [], routes: [] },
  );
  return brief.includes("方位待核") && brief.includes("拆解铺台面");
})());

// ---- 场景之间的通路（links）与原文硬约束（evidence）：整章 3D 地图的依据 ----
check("世界布局：场景之间的通路会被归一（经过什么、朝哪走、依据原文还是推断）", (() => {
  const layout = normalizeWorldLayout(
    {
      region: "雾港·西区",
      features: [],
      places: [
        { name: "拆解铺台面", x: 0.2, y: 0.3 },
        { name: "拆解铺门口街道", x: 0.24, y: 0.22 },
      ],
      links: [
        {
          from: "拆解铺台面",
          to: "拆解铺门口街道",
          via: "北墙卷帘门",
          direction: "北",
          kind: "door",
          basis: "原文：钻出卷帘门",
        },
        { from: "拆解铺台面", to: "不存在的场景", via: "门", direction: "北", basis: "原文" },
        { from: "拆解铺台面", to: "拆解铺台面", via: "自环", direction: "北", basis: "原文" },
      ],
      evidence: [
        { text: "原文：钻出卷帘门，雾雨扑面", constrains: ["拆解铺台面", "乱写的名字"], relation: "铺内卷帘门直通门前街道" },
        { text: "", relation: "" },
      ],
    },
    worldJob,
  );
  return (
    layout.links.length === 1 &&
    layout.links[0].via === "北墙卷帘门" &&
    layout.links[0].direction === "北" &&
    layout.evidence.length === 1 &&
    layout.evidence[0].constrains.length === 1 &&
    layout.evidence[0].constrains[0] === "拆解铺台面"
  );
})());

check("世界布局的文字版：通路与原文硬约束都要带给 A6（转场不许违背原文）", (() => {
  const brief = worldMapBrief(
    {
      region: "雾港·西区",
      features: [],
      places: [
        { name: "拆解铺台面", x: 0.2, y: 0.3, confidence: "high", basis: "" },
        { name: "拆解铺门口街道", x: 0.24, y: 0.22, confidence: "high", basis: "" },
      ],
      links: [
        {
          from: "拆解铺台面",
          to: "拆解铺门口街道",
          via: "北墙卷帘门",
          direction: "北",
          kind: "door",
          basis: "原文：钻出卷帘门",
        },
      ],
      evidence: [{ text: "原文：钻出卷帘门", relation: "铺内卷帘门直通门前街道", constrains: ["拆解铺台面"] }],
    },
    { nodes: [], routes: [] },
  );
  return (
    brief.includes("场景之间的通路") &&
    brief.includes("北墙卷帘门") &&
    brief.includes("原文已写明") &&
    brief.includes("原文已定的空间关系")
  );
})());

check("原文方向句子的抽取：带方位的句子被挑出来，流水句不进来", (() => {
  const user = worldMapUser({
    segments: [
      {
        scene: "拆解铺台面",
        storyText: "她睁开眼。铁台上的灯管闪了两下。宗馨薇钻出卷帘门，雾雨扑面而来，身后脚步声越来越近。",
      },
      { scene: "街边墙根洞口", storyText: "她贴着墙根向西挪，拐进巷子尽头一处破洞口。" },
    ],
    registries: { sceneRegistry: { scenes: [] } },
  });
  // 只看「方向与通路句子」那一段：带方位的要进来，纯描写（灯管闪了两下）不能进来
  const section = user.slice(
    user.indexOf("方向与通路句子"),
    user.indexOf("各场景首次出现的原文"),
  );
  return (
    section.includes("钻出卷帘门") &&
    section.includes("向西") &&
    section.includes("硬约束") &&
    !section.includes("灯管闪了两下")
  );
})());

if (failed) {
  console.error(`\n${failed} 项失败`);
  process.exit(1);
}
console.log("\n场景地图冒烟通过");
