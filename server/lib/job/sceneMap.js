// 场景地图（用户 2026-09-17 定稿）：出一张"空间结构参考"，用来核对**这些场景到底连不连得上**。
// 用户原话：「我想了一下，还是应该出一个地图来参考的吧？这个就可以是简图那种方块标注来表示了，
// 标记上每个场景图在地图上的位置，人物是怎么移动的，这样是不是好很多，或者就是一个高空中的
// 俯瞰的斜视图，不然我怕有些场景设计的，压根就不可能连上。」
//
// 两步走（用户定：「用简图作为结构参考图喂给图片生成一张地图看看效果」）：
//   ① **程序化简图**：方块 = 场景，箭头 = 人物移动方向（按段序连），零算力、拓扑准确、可迭代；
//   ② 把这张简图当**结构参考图**喂生图，出一张好看的地图看效果（失败只告警，不阻断流水线）。
// 为什么不做写实俯瞰斜视当"权威"：模型对空间拓扑经常瞎编，用错的图去核对等于误导；
// 拓扑关系只有程序算得准，所以简图是准的、生图只是"看效果"。
//
// 这份拓扑同时要喂给 A6 转场设计（它此前只拿到每个场景的空间/锚点/光照文本，看不到相对位置，
// 于是设计出来的转场可能是"两个根本连不上的地方之间的衔接"）。
import path from "node:path";
import fs from "node:fs/promises";
import { addImage } from "../store.js";
import { JOBS_DIR } from "../settings.js";
import { runImageWorkflow } from "../imageWorkflows.js";
import { closingSceneOf, spacesOfSegment } from "./chains.js";
import { buildWorldLayout, WORLD_LAYOUT_VERSION } from "./sceneMapWorld.js";
import { renderWorldMapSvg } from "./sceneMapWorldPaint.js";

// 场景注册表里取场景卡的展示用信息（空间一句话 + 主色），取不到就留空——绝不编造。
function sceneCardOf(job, name) {
  return (job.registries?.sceneRegistry?.scenes || []).find(
    (card) => String(card?.name || "").trim() === String(name || "").trim(),
  );
}

// 从分段数据现算拓扑（不落盘、不缓存）：顺序＝场景首次出现的叙事顺序，路线＝按段序的人物移动。
// 之所以现算：段一重切、场景边界四字段一变，地图就得跟着变；存一份快照必然过期。
export function buildSceneMap(job) {
  const segments = Array.isArray(job?.segments) ? job.segments : [];
  const nodes = [];
  const seen = new Set();
  const addNode = (name, segmentIndex) => {
    const clean = String(name || "").trim();
    if (!clean || seen.has(clean)) return;
    seen.add(clean);
    const card = sceneCardOf(job, clean);
    nodes.push({
      name: clean,
      order: nodes.length,
      firstSegmentIndex: segmentIndex,
      space: String(card?.space || "").slice(0, 60),
    });
  };
  const routes = [];
  const routeSeen = new Set();
  const pushRoute = (from, to, segmentIndex) => {
    if (!from || !to || from === to) return;
    const key = `${from}→${to}`;
    if (routeSeen.has(key)) return;
    routeSeen.add(key);
    routes.push({ from, to, segmentIndex });
  };
  let last = "";
  // 路线来源：优先按分段走（A13 的场景边界四字段能反映"段内往返"这种细节）；
  // 字段还没生成时（地图工序 P1 排在 A13 之前跑）退回**叙事骨架的地点序列**——
  // 那是"人物怎么走"最粗、也最可靠的一份依据，总比画一张没有路线的空地图强。
  const hasSegmentBounds = segments.some(
    (segment) => Array.isArray(segment?.spacesInSegment) && segment.spacesInSegment.length,
  );
  if (!hasSegmentBounds) {
    for (const [index, chapter] of (job?.registries?.narrativeSkeleton?.chapters || []).entries()) {
      const name = String(chapter?.location || "").trim();
      if (!name) continue;
      addNode(name, index);
      pushRoute(last, name, index);
      last = name;
    }
    return { nodes, routes };
  }
  segments.forEach((segment, index) => {
    const spaces = spacesOfSegment(segment);
    for (const name of spaces) addNode(name, index);
    // 逐处推进：段内换了场景（回忆闪回、出去又回来）也要留下"出去"和"回来"两条边——
    // 只取本段的首尾会把这些段内的移动整段吃掉（用户要的正是"人物是怎么移动的"）。
    let cursor = last;
    for (const name of spaces) {
      pushRoute(cursor, name, index);
      cursor = name;
    }
    if (cursor) last = cursor;
  });
  // 只出现在"上一段结束场景"里的节点（本段没演到）也补进地图：人物路线会经过它
  for (const segment of segments) {
    const closing = closingSceneOf(segment);
    if (closing) addNode(closing, segment.index ?? 0);
  }
  return { nodes, routes };
}

// 喂给 LLM 的文字版拓扑（A6 转场设计用）：每个场景一行 + 移动路线一行。
export function sceneMapBrief(map) {
  const nodes = Array.isArray(map?.nodes) ? map.nodes : [];
  if (!nodes.length) return "";
  const lines = nodes.map(
    (node, index) => `${index + 1}. ${node.name}${node.space ? `（${node.space}）` : ""}`,
  );
  const routes = (Array.isArray(map?.routes) ? map.routes : [])
    .map((route) => `${route.from}→${route.to}`)
    .join("、");
  return [
    "【场景空间清单与人物移动顺序（按叙事顺序列出，用来核对两个场景在空间上是否连得上）】",
    lines.join("\n"),
    routes ? `人物移动路线：${routes}` : "",
    "衔接要求：转场必须发生在**空间上真的连得上**的两个场景之间（相邻、包含或同一区域内可达）；" +
      "若两个场景在地图顺序上离得很远、中间又没有任何交代，不要硬编一条衔接，改用硬切并在 reason 里写明理由。",
  ].filter(Boolean).join("\n");
}

// 程序化 SVG 简图：方块铺格（一行 2 个）＋ 沿"路线顺序"连线（不穿框）＋ 场景名与空间说明。
// 排版上的三条硬要求（实测第一版全踩了）：
//   ① **文字必须自己换行、超长截断**：直接把场景卡的 space 塞进去会溢出框外、压到隔壁方块上；
//   ② **箭头不许穿框**：蛇形布局（一行左→右、下一行右→左）会让跨行连线斜穿整行；
//      这里改成行内水平直连、跨行走"下方→横移→下方"的折线（横段走在行间空白带里），
//      跨度大或往回走的连线一律绕**画布外侧通道**；
//   ③ **拓扑优先于好看**：深底高对比、字要能读清（颜色不吃风格圣经的主色）。
export function renderSceneMapSvg(map, { title = "场景地图·人物移动路线", thumbnails = null } = {}) {
  const nodes = Array.isArray(map?.nodes) ? map.nodes : [];
  const routes = Array.isArray(map?.routes) ? map.routes : [];
  const perRow = 2;
  const thumbW = 176;
  const thumbH = 124;
  const hasThumbs = thumbnails instanceof Map && thumbnails.size > 0;
  const boxW = hasThumbs ? 560 : 430;
  const boxH = hasThumbs ? 168 : 156;
  const gapX = 120;
  const gapY = 128;
  const padX = 60;
  const padTop = 150;
  const padBottom = 70;
  const rows = Math.max(1, Math.ceil(nodes.length / perRow));
  const width = padX * 2 + perRow * boxW + (perRow - 1) * gapX;
  const height = padTop + rows * boxH + (rows - 1) * gapY + padBottom;
  const posOf = (index) => {
    const row = Math.floor(index / perRow);
    const col = index % perRow;
    return { x: padX + col * (boxW + gapX), y: padTop + row * (boxH + gapY), row, col };
  };
  const indexByName = new Map(nodes.map((node, index) => [node.name, index]));
  const esc = (text) =>
    String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  // 按字符数换行（中文等宽近似）：超过 maxLines 就在末行加省略号——绝不溢出方块。
  const wrap = (text, maxChars, maxLines) => {
    const clean = String(text || "").replace(/\s+/g, " ").trim();
    if (!clean) return [];
    const lines = [];
    for (let i = 0; i < clean.length && lines.length < maxLines; i += maxChars) {
      lines.push(clean.slice(i, i + maxChars));
    }
    if (clean.length > maxChars * maxLines) {
      lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, Math.max(0, maxChars - 1))}…`;
    }
    return lines;
  };
  const arrows = [];
  routes.forEach((route) => {
    const fromIndex = indexByName.get(route.from);
    const toIndex = indexByName.get(route.to);
    if (fromIndex === undefined || toIndex === undefined || fromIndex === toIndex) return;
    const from = posOf(fromIndex);
    const to = posOf(toIndex);
    const arrowHead = `<marker id="arrow-${arrows.length}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#E0A45C"/></marker>`;
    const stroke = 'stroke="#E0A45C" stroke-width="3" fill="none" marker-end="url(#arrow-HEAD)"';
    // 行内相邻：水平直连（不穿任何方块）
    if (from.row === to.row && Math.abs(from.col - to.col) === 1) {
      const left = from.col < to.col ? from : to;
      const right = from.col < to.col ? to : from;
      const y = left.y + boxH / 2;
      const x1 = from.col < to.col ? left.x + boxW : left.x;
      const x2 = from.col < to.col ? right.x - 8 : right.x + boxW + 8;
      arrows.push(
        arrowHead +
          `<path d="M ${x1} ${y} H ${x2}" ${stroke.replace("arrow-HEAD", `arrow-${arrows.length}`)}/>`,
      );
      return;
    }
    // 相邻行的首尾衔接：下 → 横（走行间空白带）→ 下
    if (from.row + 1 === to.row) {
      const midY = from.y + boxH + gapY / 2;
      const sx = from.x + boxW / 2;
      const ex = to.x + boxW / 2;
      arrows.push(
        arrowHead +
          `<path d="M ${sx} ${from.y + boxH} V ${midY} H ${ex} V ${to.y - 8}" ${stroke.replace("arrow-HEAD", `arrow-${arrows.length}`)}/>`,
      );
      return;
    }
    // 跨多行 / 往回走 / 同格回环：绕画布外侧通道，绝不穿框
    const toRight = to.x + boxW / 2 >= width / 2;
    const gutterX = toRight ? width - 22 : 22;
    const sx = toRight ? from.x + boxW : from.x;
    const ex = toRight ? to.x + boxW : to.x;
    const sy = from.y + boxH / 2;
    const ey = to.y + boxH / 2;
    arrows.push(
      arrowHead +
        `<path d="M ${sx} ${sy} H ${gutterX} V ${ey} H ${ex + (toRight ? 8 : -8)}" ${stroke.replace("arrow-HEAD", `arrow-${arrows.length}`)}/>`,
    );
  });
  const boxes = nodes
    .map((node, index) => {
      const { x, y } = posOf(index);
      const thumb = hasThumbs ? thumbnails.get(node.name) || "" : "";
      const textWidth = thumb ? boxW - thumbW - 40 : boxW - 36;
      const nameLines = wrap(node.name, thumb ? 10 : 12, 2);
      // 说明按 24 字/行：方块内宽 430-36=394px，15px 中文约 15px 宽 → 26 字就贴边了（留 2 字余量）
      const spaceLines = wrap(node.space, thumb ? 15 : 24, thumb ? 3 : 2);
      const texts = [
        ...nameLines.map(
          (line, i) =>
            `<text x="${x + 18}" y="${y + 40 + i * 26}" fill="#EAF2F8" font-size="21" font-family="sans-serif" font-weight="600">${esc(line)}</text>`,
        ),
        ...spaceLines.map(
          (line, i) =>
            `<text x="${x + 18}" y="${y + 44 + nameLines.length * 26 + i * 22}" fill="#8FA3B0" font-size="15" font-family="sans-serif">${esc(line)}</text>`,
        ),
        `<text x="${x + Math.max(60, textWidth)}" y="${y + boxH - 14}" fill="#4A9FBF" font-size="15" font-family="sans-serif">#${index + 1}</text>`,
      ].join("");
      // 面板里的缩略图＝该场景的**已生成场景图**（不额外烧算力，也保证"这张图就是那个场景"）；
      // 取不到就留空——绝不拿别的场景图顶替（那会误导空间判断）。
      const thumbBlock = thumb
        ? [
            `<clipPath id="thumb-${index}"><rect x="${x + boxW - thumbW - 16}" y="${y + 22}" width="${thumbW}" height="${thumbH}" rx="8"/></clipPath>`,
            `<image x="${x + boxW - thumbW - 16}" y="${y + 22}" width="${thumbW}" height="${thumbH}" clip-path="url(#thumb-${index})" preserveAspectRatio="xMidYMid slice" href="${thumb}" xlink:href="${thumb}"/>`,
            `<rect x="${x + boxW - thumbW - 16}" y="${y + 22}" width="${thumbW}" height="${thumbH}" rx="8" fill="none" stroke="#2C3A46" stroke-width="1.5"/>`,
          ].join("")
        : "";
      return [
        `<rect x="${x}" y="${y}" width="${boxW}" height="${boxH}" rx="12" fill="#1B232C" stroke="#4A9FBF" stroke-width="2"/>`,
        thumbBlock,
        texts,
      ].join("");
    })
    .join("");
  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}">
<rect width="${width}" height="${height}" fill="#11161C"/>
${arrows.join("")}
<text x="${padX}" y="60" fill="#EAF2F8" font-size="28" font-family="sans-serif" font-weight="700">${esc(title)}</text>
<text x="${padX}" y="96" fill="#8FA3B0" font-size="16" font-family="sans-serif">方块＝场景（#N 是它在片中第一次出现的顺序），方块下方的灰字＝场景卡里的空间说明</text>
<text x="${padX}" y="122" fill="#E0A45C" font-size="16" font-family="sans-serif">橙色箭头＝人物在场景之间的移动顺序（沿箭头读下来就是人物走过的路线）</text>
${boxes}
</svg>`;
}

// 生图提示词：把简图的方块/箭头当结构约束，让模型画一张"电影感的地形俯瞰图"看效果。
// 两条硬要求（实测第一版被环境细节糊掉了）：
//   ① 方块必须保持**干净的深色面板**，方块上的场景名要**清晰可读**、不被建筑/光影盖住；
//   ② 连线只画**一条平滑的发光路径**，不要画成锯齿状的一大团。
export function sceneMapImagePrompt(map) {
  const nodes = (Array.isArray(map?.nodes) ? map.nodes : [])
    .map((node, index) => `${index + 1}. ${node.name}`)
    .join("；");
  return [
    `电影级俯瞰地形示意图（雾港城市夜景，湿冷霓虹）。`,
    `按给定结构简图布局：${nodes ? `依次画出这些地点：${nodes}；` : ""}每个地点做成一块**干净的深色信息面板**（半透明深蓝底、细亮边），`,
    `面板内部只放这个地点的环境缩略透视（低对比、退到背景）+ 场景名标题文字，标题要**清晰锐利、完整可读**，不得被建筑、光斑或烟雾遮挡、拉伸或扭曲；`,
    `面板之间用真实的通路连接（街道、巷口、桥洞、管道口），并沿简图的箭头方向画**一条平滑连续的发光动线**，表示人物从上一个地点走到下一个地点的路线（细、连续、不要锯齿、不要分叉成一大团）；`,
    `整体是一张能一眼看清"哪里连哪里、人怎么走"的地形信息图，不是海报、不要人物特写、不要花哨排版。`,
  ].join("");
}

// 每个场景的缩略图（嵌进简图面板）：直接用**这个任务已经生成好的场景图**缩小成 data URI，
// 不额外烧算力，也保证"面板里的画面就是那个场景"。
// 取不到（场景图还没补全）就跳过——绝不用别的场景图顶替，那会让人误判空间关系。
async function sceneThumbnails(job, { width = 176, height = 124 } = {}) {
  const sharp = (await import("sharp")).default;
  const out = new Map();
  for (const node of buildSceneMap(job).nodes) {
    const image = (job.images || []).find(
      (item) => String(item?.kind || "") === "scene" && String(item?.label || "").trim() === node.name,
    );
    if (!image?.filename) continue;
    try {
      const buffer = await sharp(path.join(UPLOADS_DIR, image.filename))
        .resize({ width, height, fit: "cover" })
        .png()
        .toBuffer();
      out.set(node.name, `data:image/png;base64,${buffer.toString("base64")}`);
    } catch {
      // 单张缩略图失败不影响整张地图（留空框）
    }
  }
  return out;
}

// 生成三张图并入图库（都不进段参考图清单，用户定："先看看效果"）：
//   ①场景地图·顺序图（程序 SVG → PNG：面板 = 场景名 + 空间说明 + 该场景的实拍参考图缩略；拓扑与文字由程序保证准确）
//   ②场景地图·世界位置（**地图**：场景缩小成地图上的点，四周是城区/主路/河道/桥洞这类大参照物，
//     位置由模型按场景卡与原文方位线索推断，方位没依据的标"方位待核"）
//   ③场景地图·生成（把顺序图当结构参考图喂生图；**文字必然会被画花**，只当氛围参考看效果）
export async function ensureSceneMap(job, { addEvent = null } = {}) {
  const report = (type, message) => {
    if (typeof addEvent === "function") addEvent(job, type, message);
  };
  const map = buildSceneMap(job);
  if (!map.nodes.length) return null;
  const sharp = (await import("sharp")).default;
  const dir = path.join(JOBS_DIR, job.id, "map");
  await fs.mkdir(dir, { recursive: true });
  // ③ 世界位置图（**地图**，用户 2026-09-17：「应该是地图，把地点缩小了换成更大的参照物」）：
  //    LLM 按场景卡 + 原文方位线索推断每个场景在世界里的相对位置 → 程序画成城市地图。
  //    布局算一次就落盘复用（`job.sceneMapWorld`），失败只告警（地图是参考，不阻断流水线）。
  //    **必须放在顺序图的"已存在就跳过"之前**：顺序图早就在图库里了，否则这张地图永远不会生成。
  const worldExisting = (job.images || []).find(
    (image) => String(image?.kind || "") === "sceneMap" && String(image?.label || "") === "场景地图·世界位置",
  );
  // 旧结构作废：世界布局升级过字段（连接/走向/原文约束）之后，老数据既画不出通路、
  // 也不能给 3D 用 —— 判据看结构特征，不看"图在不在"（实测踩过：改了提示词，图和数据一直没刷新）
  const staleWorld = job.sceneMapWorld || null;
  const worldStale =
    (Number(staleWorld?.version || 0) > 0 && Number(staleWorld.version) !== WORLD_LAYOUT_VERSION) ||
    !Array.isArray(staleWorld?.links) ||
    !Array.isArray(staleWorld?.evidence);
  if (!worldExisting || worldStale) {
    try {
      if (worldStale && worldExisting) {
        // 旧图一并撤掉，免得图库里留着一张与新数据对不上的地图
        job.images = (job.images || []).filter(
          (image) =>
            !(String(image?.kind || "") === "sceneMap" &&
              String(image?.label || "") === "场景地图·世界位置"),
        );
      }
      const world =
        worldStale || !job.sceneMapWorld?.places?.length
          ? await buildWorldLayout({ job, settings: job.settings || {} })
          : job.sceneMapWorld;
      if (world?.places?.length) {
        job.sceneMapWorld = world;
        const worldPng = path.join(dir, "world_map.png");
        await sharp(Buffer.from(renderWorldMapSvg({ world, map }))).png().toFile(worldPng);
        const worldImage = await addImage({
          filePath: worldPng,
          originalName: `world_map_${Date.now()}.png`,
          label: "场景地图·世界位置",
          kind: "sceneMap",
          source: "generated",
        });
        job.images = [...(job.images || []), worldImage];
        const lowCount = world.places.filter((place) => place.confidence === "low").length;
        report(
          "scene_map",
          `场景世界位置图已生成（${world.places.length} 个场景落在同一张地图上${lowCount ? `，其中 ${lowCount} 个方位待核` : ""}）`,
          { image: worldImage },
        );
      } else {
        report("warning", "场景世界位置图跳过：模型没能给出可用的位置布局（顺序图仍可用）");
      }
    } catch (error) {
      report("warning", `场景世界位置图生成失败（顺序图仍可用）：${String(error?.message || error).slice(0, 160)}`);
    }
  }
  const existing = (job.images || []).find(
    (image) =>
      String(image?.kind || "") === "sceneMap" &&
      ["场景地图·顺序图", "场景地图·简图"].includes(String(image?.label || "")),
  );
  if (existing) return map;
  const svgPath = path.join(dir, "scene_map.svg");
  const pngPath = path.join(dir, "scene_map.png");
  // 面板里嵌每个场景**已生成好的场景图**缩略（取不到就留空框）——地图因此既有画面又保证名字准确
  const thumbnails = await sceneThumbnails(job).catch(() => new Map());
  const svg = renderSceneMapSvg(map, { thumbnails });
  await fs.writeFile(svgPath, svg, "utf8");
  // SVG → PNG 靠 sharp（项目已依赖）：ComfyUI 与客户端都只吃位图
  await sharp(Buffer.from(svg)).png().toFile(pngPath).catch(async (error) => {
    report("warning", `场景地图简图转 PNG 失败（保留 SVG）：${String(error?.message || error).slice(0, 160)}`);
    await fs.copyFile(svgPath, pngPath);
  });
  const image = await addImage({
    filePath: pngPath,
    originalName: `scene_map_${Date.now()}.png`,
    label: "场景地图·顺序图",
    kind: "sceneMap",
    source: "generated",
  });
  job.images = [...(job.images || []), image];
  report(
    "scene_map",
    `场景顺序图已生成（${map.nodes.length} 个场景、${map.routes.length} 段移动路线），可在参考图面板查看`,
    { image },
  );
  // ② 生图版：把简图当结构参考图（openingFrame 模板支持"底图 + 多张参考图"）
  if (job.settings?.generation?.sceneMapImage === false) return map;
  try {
    const result = await runImageWorkflow({
      type: "openingFrame",
      prompt: sceneMapImagePrompt(map),
      instruction:
        "第1张参考图是一张结构简图：方块是地点、方块上的文字是地点名、方块之间的箭头是人物移动方向。" +
        "请严格按它的拓扑布局画一张电影感的地形俯瞰图——每个方块替换成该地点的环境（建筑/街巷/管道口），" +
        "方块之间的箭头替换成真实的通路与人物动线，并保留每个地点名作为清晰文字标注。" +
        "不要改变方块的相对位置与箭头的连接关系；不要出现人物特写或海报排版。",
      inputPath: pngPath,
      refPaths: [],
      settings: job.settings,
      label: "场景地图",
    });
    const generated = await addImage({
      filePath: result.path,
      originalName: `scene_map_image_${Date.now()}.png`,
      label: "场景地图·生成",
      kind: "sceneMap",
      source: "generated",
      extra: { promptUsed: sceneMapImagePrompt(map) },
    });
    job.images = [...(job.images || []), generated];
    report("scene_map", "场景地图（生成版）已出图，可与简图对照看效果", { image: generated });
  } catch (error) {
    report("warning", `场景地图生图失败（简图仍可用）：${String(error?.message || error).slice(0, 200)}`);
  }
  return map;
}
