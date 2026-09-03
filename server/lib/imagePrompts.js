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
