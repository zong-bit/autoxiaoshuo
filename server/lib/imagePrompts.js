const PROP_WORDS = [
  ["剑", "利剑"],
  ["刀", "长刀"],
  ["枪", "手枪"],
  ["杯", "茶杯"],
  ["书", "书本"],
  ["手机", "手机"],
  ["伞", "雨伞"],
  ["车", "汽车"],
  ["项链", "项链"],
  ["戒指", "戒指"],
];

function detectCharacters(text) {
  const names = [];
  if (/女主|女主角|她/.test(text)) names.push("女主");
  if (/男主|男主角|他/.test(text)) names.push("男主");
  if (/女配|女二/.test(text)) names.push("女配");
  if (/男配|男二/.test(text)) names.push("男配");
  return names.length ? names : ["主要人物"];
}

function detectProps(text) {
  const found = [];
  for (const [word, name] of PROP_WORDS) {
    if (text.includes(word)) found.push(name);
  }
  return [...new Set(found)];
}

export function fallbackImagePrompts(segment, mode = "文戏") {
  const text = segment.storyText || segment.summary || "";
  const prompts = [];
  const scenePrompt = [
    "16:9 电影感写实场景图",
    "自然光影、清晰构图、高细节材质",
    `画面内容：${segment.summary || "本段发生的场景"}`,
    mode === "武戏" ? "预留打斗空间，背景简洁可读" : "人物与场景保持连续一致",
    "构图要求：相机从房间斜对角拍摄，画面同时可见正墙与侧墙，侧墙向画面深处透视收缩，强烈的两点透视，画面下三分之一以上是可见地板",
  ].join("，");
  prompts.push({
    type: "scene",
    name: "场景",
    needsGeneration: true,
    reason: "演示占位：没有可用参考图时按需生成场景基准图",
    prompt: scenePrompt,
  });

  for (const character of detectCharacters(text)) {
    prompts.push({
      type: "character",
      name: character,
      needsGeneration: true,
      reason: "演示占位：没有可用参考图时按需生成角色设定图",
      prompt: `${character}正面高清角色设定图，全身或半身，服装、发型、身材、表情、光线清晰，16:9 电影感写实风格，适合作为视频参考图。`,
    });
  }

  for (const prop of detectProps(text)) {
    prompts.push({
      type: "prop",
      name: prop,
      needsGeneration: true,
      reason: "演示占位：没有可用参考图时按需生成道具参考图",
      prompt: `${prop}高清道具参考图，干净背景，材质细节清晰，透视准确，光线与场景一致，16:9 写实风格。`,
    });
  }

  return prompts;
}

// 参考图 id 的唯一闸门：模型给的 imageIds 落库前、以及按它编 <Picture N> 之前都从这里过一道。
// 两件事都做：①保序去重（模型会把同一组参考图整块再列一遍）②丢掉图片库里根本不存在的 id
// （id 不像台词那样可以随手编——它必须是库里某张图的 id，编造出来的只会让那张参考图静默消失）。
// 为什么必须收口（实测任务 13b10f2c 的 job.json，不是推测）：
// ①整块重复——第 21 段「数安保看北口次数」的 imageIds 有 31 个，去重后只有 23 个；尾部
//   [… fe26b5ff, b0ca41a5, 79cc72bc, a353b093, 1a3be80c, fe03345f, 79cc72bc, a353b093, 1a3be80c]
//   把同一组「过渡图/位置图/角色图」又列了一到两遍，第 19 段也重复了一张位置关系图；
//   该任务的 5 个 job.json 备份里，before-seg1-reset 版 0 处重复 → before-sound-redo 版 9 处，
//   说明这 9 处是某一轮 A13 重跑时被模型一次写进来的（写入点 enrichment 的 raw.imageIds）。
// ②凭空编造——同一任务 31 段里有 10 段含库里没有的 id（共 12 个），且明显是照抄真图 id 改出来的：
//   fe03345f-0971-4ae1-8af6-c9a269a5820c（真图 fe26b5ff-1e71-4ae1-8af6-c9a269a5820c）、
//   62bb835f-1fbf-47a6-b067-677ec45ef930（真图 b2bb835f-…）、79cc41a5-95a3（段位都没补全）、
//   85c1b2e0-4f7a-4d39-b6ac-e5c1b2e0（纯编造）。渲染时找不到文件，等于这一段少一张参考图。
// 顺序即 <Picture N> 的编号顺序（读点见 job/scenePrompt.js 与 job/lifecycle.js 的 segmentPublic），
// 所以只删重复项与非法项、绝不重排：保住模型给的先后关系（先角色后场景这类语义顺序是它定的）。
// 没有可核对的图片清单时只去重、不判非法——手里没有事实就别猜哪些 id 是编的。
export function normalizeImageIds(rawIds, images) {
  const known = new Set(
    (Array.isArray(images) ? images : [])
      .map((image) => String(image?.id ?? "").trim())
      .filter(Boolean),
  );
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(rawIds) ? rawIds : []) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    if (known.size && !known.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

export function normalizeImagePrompts(rawPrompts, segment, mode) {
  if (!Array.isArray(rawPrompts) || !rawPrompts.length) {
    return fallbackImagePrompts(segment, mode);
  }
  const allowedTypes = new Set(["scene", "character", "prop", "grid", "other"]);
  return rawPrompts
    .filter((item) => item && (item.prompt || item.description))
    .map((item) => ({
      type: allowedTypes.has(item.type) ? item.type : "other",
      name: String(item.name || item.role || "参考图"),
      prompt: String(item.prompt || item.description || ""),
      needsGeneration:
        typeof item.needsGeneration === "boolean" ? item.needsGeneration : undefined,
      reason: String(item.reason || ""),
    }))
    .filter((item) => item.prompt.trim());
}
