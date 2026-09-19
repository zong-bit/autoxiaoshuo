// 风格圣经（visualBible = A0 的"全片总视觉设计"）的统一渲染。
//
// 单独成模块的原因有二：
//   1) 下游消费者很多（A2 角色 / A3 道具 / A4 场景 / A6 转场 / A9 图片提示词 / A10 视频提示词 /
//      场景底图），渲染逻辑必须只有一份，否则又会出现"转场只取镜头语言、场景底图只取氛围后缀"
//      这种总设计传不下去的情况；
//   2) 放在 agents/style.js 里会和 agents/characters.js 形成循环导入（style 要读角色名、
//      characters 要读风格圣经）。
//
// 用法：LLM 环节注入完整块（本函数）；最终**喂给生图/生视频模型**的提示词文本仍只用
// atmosphereSuffix 这类短句——图/视频模型对长文本不敏感，塞整本设计书反而会稀释重点。
export function visualBibleBlock(bible, { scene = "" } = {}) {
  if (!bible || typeof bible !== "object") return "";
  const lines = [
    // 风格总类（题材锚点）：生图/生视频的正向关键词与负面词都由它派生，必须一起传下去
    bible.genre && `风格总类（题材必须一致）：${bible.genre}`,
    bible.tone && `色调：${bible.tone}`,
    bible.palette && `色彩板：${bible.palette}`,
    bible.lighting && `光线：${bible.lighting}`,
    bible.materials && `材质质感：${bible.materials}`,
    bible.eraTexture && `时代/科技质感：${bible.eraTexture}`,
    bible.cameraLanguage && `镜头语言：${bible.cameraLanguage}`,
    bible.characterStyling && `角色造型总则：${bible.characterStyling}`,
    bible.atmosphereSuffix && `氛围后缀：${bible.atmosphereSuffix}`,
    bible.negativeStyle && `风格禁区：${bible.negativeStyle}`,
  ].filter(Boolean);
  const moods = Array.isArray(bible.locationMoods) ? bible.locationMoods : [];
  const name = String(scene || "").trim();
  if (name) {
    const hit = moods.find((m) => String(m?.scene || "").trim() === name);
    if (hit?.mood) lines.push(`本场景「${name}」氛围基调：${hit.mood}`);
  } else if (moods.length) {
    lines.push(`各地点氛围基调：\n${moods.map((m) => "- " + m.scene + "：" + m.mood).join("\n")}`);
  }
  if (!lines.length) return "";
  return `【全片视觉风格圣经（硬约束，画面必须与此一致；本片所有场景/角色/道具共用这一套基调）】\n${lines.join("\n")}`;
}
