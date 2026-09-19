// 生图提示词："我们自己写"版（用户定稿 2026-09-13）。
//
// 背景（实测）：生图工作流里原本挂着一个 PromptExpand 节点，把我们的提示词送去**外部 LLM**
// （DeepSeek）扩写成 500 词英文再喂 Krea2 —— 结果把「雾港街道」扩成了"19 世纪码头＋木头船"，
// 画面彻底跑偏，而我们无法控制它写了什么。同时负面节点是一个 ConditioningZeroOut（**等于没有负面**），
// 风格禁区（negativeStyle）从来没进过生图。
//
// 现在的做法：**完全由我们自己拼**，不让任何外部 LLM 改一个字 ——
//   固定开头（Krea2 模板句式，抄自工作流原模板）＋ 内容描述 ＋ 风格块（含"总类"锚点）＋ 硬约束
// 负面提示词也由我们给：合规红线 ＋ 风格总类的反向词 ＋ 风格禁区 ＋ 通用限制词。
//
// 风格"总类"（genre，如 赛博朋克/蒸汽朋克/武侠/末日废土）：既给正向锚点，也给反向词。
// 实测痛点：只写"雾港街道+霓虹"这类细节词，模型会自由发挥成历史港口——总类锚点 + 反向词才拦得住。

// 风格总类 → 正向锚点（拼进正向提示词的英文关键词）
const GENRE_POSITIVE = {
  赛博朋克: "cyberpunk, futuristic industrial city, high-tech low-life, metallic and synthetic surfaces, neon reflections on wet ground, holographic signage",
  蒸汽朋克: "steampunk, brass and copper machinery, riveted metal plates, steam pipes, Victorian-industrial craftsmanship",
  末日废土: "post-apocalyptic wasteland, scavenged machinery, rust and dust, ruined industrial structures",
  武侠: "wuxia, classical Chinese martial arts world, silk and linen robes, ancient wooden architecture",
  仙侠: "xianxia, ethereal Chinese fantasy, flowing robes, misty mountains, jade and bronze ornaments",
  科幻: "science fiction, futuristic technology, clean metallic surfaces, functional lighting",
  现代都市: "contemporary urban realism, present-day city, everyday modern objects",
  中世纪: "medieval European fantasy, stone castles, timber structures, period clothing",
};

// 风格总类 → 必须排除的"跑偏方向"（拼进负面提示词）
const GENRE_NEGATIVE = {
  赛博朋克: "19th century harbor with wooden sailing ships, steam-era machinery, historical costumes, medieval architecture, rustic pastoral scenery",
  蒸汽朋克: "modern smartphones, flat panel displays, neon LED signage, contemporary city",
  末日废土: "lush clean nature, pristine modern city, glossy new products",
  武侠: "modern city, cars, smartphones, industrial machinery",
  仙侠: "modern city, technology, industrial machinery",
  科幻: "medieval architecture, historical costumes, rustic wooden tools",
  现代都市: "medieval architecture, fantasy creatures, futuristic sci-fi machinery",
  中世纪: "modern city, cars, electronics, futuristic machinery",
};

// 合规红线（负面）：血腥/血肉/残肢这类镜头**画得出来也过不了审**，必须从源头拦住。
// 用户定稿（2026-09-13）：义体、机械构件可以；**血肉被拆解**不行。
const COMPLIANCE_NEGATIVE = [
  "gore, blood, blood splatter, raw flesh, exposed muscle or organs, severed human body parts, realistic wounds, corpse close-up",
  "人体残肢、血肉断面、写实内脏、血渍血浆、尸体特写、伤口写实",
  "nudity, sexual content, exposed genitalia",
  "裸露、色情内容",
];

// 通用画质限制词（原工作流模板的必带限制词，照抄）
const QUALITY_NEGATIVE = [
  "text, caption, subtitle, logo, watermark, signature, labels, ui elements",
  "画面文字、字幕、水印、标志、签名",
  "distorted anatomy, extra limbs, extra fingers, deformed hands, malformed face",
  "解剖结构错误、多余肢体、畸形手、脸崩",
  "low resolution, blurry, jpeg artifacts, oversharpened halo, overexposed highlights",
  "低分辨率、糊、过曝、锐化过度的光晕",
];

// 回忆 / 闪回 / 梦境类场景：**不能照搬当下时空的题材风格**。
// 用户定稿（2026-09-13）：回忆·出租屋这种场景明显不该继续用赛博朋克（霓虹招牌、湿沥青雨夜）那套。
// 判定用场景名（A4 对回忆场用「回忆·XX」前缀命名，见 chains.js 的换场识别）。
const MEMORY_SCENE_RE = /(回忆|闪回|梦境|梦中|幻觉|往事)/;
export function isMemoryScene(sceneName) {
  return MEMORY_SCENE_RE.test(String(sceneName || ""));
}

// 记忆质感：与主风格区分开的处理（褪色、低饱和、柔焦边缘、颗粒加重、光线弥散）
const MEMORY_TREATMENT =
  "【本场是回忆/闪回，不要照搬当下时空的题材风格】记忆质感：整体低饱和、褪色偏暖或偏灰，边缘柔化、颗粒加重，" +
  "光线弥散柔和（不要现在的硬光与霓虹反光），构图安静、有「想不起来」的朦胧感。";

function pickGenreMap(genre, map) {
  const g = String(genre || "").trim();
  if (!g) return "";
  for (const [key, value] of Object.entries(map)) {
    if (g.includes(key)) return value;
  }
  return "";
}

export function genrePositiveFor(genre) {
  return pickGenreMap(genre, GENRE_POSITIVE);
}

export function genreNegativeFor(genre) {
  return pickGenreMap(genre, GENRE_NEGATIVE);
}

// 风格块：总类锚点 + 色调/色彩板/光照/材质/氛围后缀（全部来自风格圣经，逐字用）。
// 回忆/闪回场景特殊处理：**不注入当下时空的总类锚点与全局色调色彩板**（那会把"回忆·出租屋"画成霓虹雨夜），
// 改为记忆质感 + 该场景卡自己的光照色彩（A4 已写进 baseImagePrompt）。
export function composeStyleBlock(bible, { sceneName = "" } = {}) {
  const b = bible || {};
  const genre = String(b.genre || "").trim();
  if (isMemoryScene(sceneName)) {
    return [
      MEMORY_TREATMENT,
      b.materials ? `【材质语言（沿用世界观）】${b.materials}` : "",
      b.atmosphereSuffix ? `【氛围后缀（记忆版）】${b.atmosphereSuffix}，但按记忆质感降低对比与锐度` : "",
      "【本场风格以场景卡自己的光照/色彩为准，不要强加霓虹、全息招牌、雨夜湿沥青这类当下题材元素】",
    ]
      .filter(Boolean)
      .join("\n");
  }
  const anchor = genrePositiveFor(genre);
  return [
    genre ? `【风格总类】${genre}` : "",
    anchor ? `【总类锚点（必须体现）】${anchor}` : "",
    b.tone ? `【整体色调】${b.tone}` : "",
    b.palette ? `【色彩板】${b.palette}` : "",
    b.lighting ? `【光照】${b.lighting}` : "",
    b.materials ? `【材质】${b.materials}` : "",
    b.atmosphereSuffix ? `【氛围后缀（必须体现在画面质感上）】${b.atmosphereSuffix}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

// 回忆/闪回场景要排除的"当下题材元素"（不排除世界观的材质，只排除时空错位的东西）
const MEMORY_NEGATIVE =
  "neon signage, holographic billboards, wet asphalt rainy street, saturated neon color scheme, 霓虹招牌、全息广告、雨夜湿沥青街道、高饱和霓虹配色";

// 负面提示词：合规红线 + 总类反向词 + 风格禁区 + 通用限制词（去重后拼成一行）
export function buildNegativePrompt(bible, { sceneName = "" } = {}) {
  const b = bible || {};
  const genre = String(b.genre || "").trim();
  const memory = isMemoryScene(sceneName);
  const items = [
    ...COMPLIANCE_NEGATIVE,
    // 回忆场景：不套用"当下题材"的反向词（那是给现实时空用的），改排除现在时空的标志性元素
    memory ? MEMORY_NEGATIVE : genreNegativeFor(genre),
    b.negativeStyle ? String(b.negativeStyle).trim() : "",
    ...QUALITY_NEGATIVE,
  ].filter(Boolean);
  return [...new Set(items)].join("；");
}

// 场景底图：Krea2 句式骨架（抄自原工作流模板的「#Krea2需求转Prompt」）＋ 我们的内容 ＋ 风格块
export function composeSceneImagePrompt({ basePrompt, bible, sceneName = "", demandExtra = "" }) {
  const head =
    "Create a photorealistic cinematic environment still featuring " +
    `${sceneName || "the scene"}. The composition uses a wide establishing view of the empty location. ` +
    "The visual style is cinematic live-action film still. ";
  const tail = [
    String(basePrompt || "").trim(),
    composeStyleBlock(bible, { sceneName }),
    demandExtra ? `【本图必须明确包含】${demandExtra}` : "",
    "【硬约束】人群是环境的一部分，**按剧情来、不是必须有人**：剧情里这个场景本来有的人——路人、群众、店内客人、街边摊贩、远景行人这类——照常画进去，别为了画面干净把他们抹掉；剧情里本来没人的场景（深夜空巷、封闭密室、无人管道）就保持没人，不要硬塞人群。若有人群：一律中远景、自然分布、不摆拍、不给面部特写或正面肖像、不占满画面、不遮挡空间结构与主要家具。同时禁止：残缺肢体、无主躯体、漂浮人影、躺卧轮廓、假人模特这类畸形。",
  ]
    .filter(Boolean)
    .join("\n");
  return `${head}\n${tail}`;
}

// 角色参考图：**四视图**（固定开头句逐字照抄原工作流的「#Krea2角色四视图Prompt」模板，不得改动），
// 再补四视图一致性要求 + 角色描述 + 风格块。四视图是下游位置图/首帧合成挑参考图的前提。
export const CHARACTER_SHEET_HEADER =
  "Adopt a side-by-side split-screen composition of a character concept design sheet, with the frame strictly divided from left to right into four independent panels: the first panel is a refined close-up portrait of the character's face, the second panel is a front-view full-body standing pose, the third panel is a side-view full-body standing pose, and the fourth panel is a back-view full-body standing pose with the back clearly visible.";

const CHARACTER_SHEET_CONSISTENCY =
  "All four panels show the SAME character with the same outfit, same hairstyle, same color palette and consistent proportions; equal-width panels with clear separation; clean neutral light-grey studio background that does not compete with the subject; the back design must be clearly readable in the fourth panel; no text, no logo, no watermark, no labels, no distorted anatomy, no extra limbs, no inconsistent clothing between panels, no cropped head or feet, no clutter, no low-resolution artifacts.";

export function composeCharacterImagePrompt({ basePrompt, bible, characterName = "" }) {
  return [
    CHARACTER_SHEET_HEADER,
    CHARACTER_SHEET_CONSISTENCY,
    characterName ? `【角色】${characterName}` : "",
    String(basePrompt || "").trim(),
    composeStyleBlock(bible),
    "【硬约束】四视图必须像同一个人的同一套造型；画面里不要出现文字、标牌、水印。",
  ]
    .filter(Boolean)
    .join("\n");
}

// 道具设定图：白底单品、多角度。
// 为什么**不注入风格圣经**（2026-09-15 改）：道具图是"参考用的设定图"，不是最终画面。
// 原来这里走 composeStyleBlock(完整风格圣经)，等于一边要求"纯白背景、只有道具本体、不得出现环境"，
// 一边又要求"必须体现赛博朋克总类锚点、霓虹氛围、雨夜湿沥青色调"——模型只能两边凑，
// 结果白底图上糊满霓虹光晕、湿地面、招牌残影之类的杂音（用户报"道具图生成的不行，杂音太多"）。
// 道具的风格由下游视频提示词在真实场景里套；设定图必须干净中性，才不会被当成画面内容带进成片。
export function composePropImagePrompt({ basePrompt, bible, propName = "" }) {
  const head =
    "Create a clean product design sheet featuring " +
    `${propName || "the prop"} shown from multiple angles (front, side, and a detail close-up). ` +
    "The visual style is a neutral studio product still. ";
  return [
    head,
    String(basePrompt || "").trim(),
    "【布光与背景】中性均匀棚拍布光，纯白无缝背景，只有非常淡的接触阴影；不要任何环境元素、氛围光效、霓虹、雨雾、招牌、地面或墙面。",
    "【硬约束】白底单品设定图：画面中只有该道具本体，不得出现人物、手、环境背景、文字或标牌。",
  ]
    .filter(Boolean)
    .join("\n");
}
