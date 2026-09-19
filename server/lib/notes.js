const PLOT_MARKERS = [
  /场景分解/,
  /####\s*【镜头/,
  /###\s*镜头\s*\d/,
  /##\s*第[一二三四五六七八九十\d]+幕\s*[：:].*(场景|正文|开始)/,
  /^正文$/,
  /^剧情开始/,
];

export function extractGlobalNotes(story) {
  const lines = String(story || "").split(/\r?\n/);
  let splitAt = -1;
  for (let i = 0; i < lines.length; i += 1) {
    if (PLOT_MARKERS.some((pattern) => pattern.test(lines[i]))) {
      splitAt = i;
      break;
    }
  }
  // 没找到剧情起始标记＝全文都是正文，没有任何"全局说明"。
  // 旧逻辑 splitAt=lines.length 会把整篇小说塞进 notes，下游（A8 分段等）
  // 把原文当"说明"再喂一遍——原文喂两遍、token 翻倍、模型还困惑。
  if (splitAt < 0) return { notes: "", cleanStory: String(story || "").trim() };
  const notes = lines.slice(0, splitAt).join("\n").trim();
  const cleanStory = lines.slice(splitAt).join("\n").trim();
  return {
    notes,
    cleanStory: cleanStory || String(story || "").trim(),
  };
}

// 「通篇运镜主轴」判据：主动运镜词 + 为主轴/为主线/为主。
// 为什么补这条：实测任务 8f7a474e 是全片无人物、无对白的纯环境情节，其
// job.registries.visualBible.cameraLanguage = "垂直拉升运镜为主轴：巷子起幅用固定低角度广角，
// 随后连续向上拉远、穿云推进；上环与天空城用水平环绕或缓推定场，强调层级落差"。
// 这句话已经把整片机位取向写死成"通篇运镜"，但那时只认「自由运镜」等 5 个关键词，而任务
// job.notes 与每段 segment.globalNotes 都是空串 → 判定 freeCamera=false →
// videoPrompts 第 17 条退化成"按固定机位规则执行"、enrichSegments 的 R1 也按固定机位出骨架，
// 第 1 段被写成"单镜＋固定镜头＋固定不动"的 15 秒雨巷空镜，图生视频直接输出一张静止画面。
// 因此：凡是全片镜头语言自己声明了「运镜主轴」的，都应当按自由运镜走。
// 两个词之间允许少量字符间隔（原句里"拉升"与"为主轴"之间就夹着"运镜"两字），
// 但用 [^。；;\n\s] 把间隔限制在同一句内，绝不跨句、也不跨越两份文本的拼接空格。
// 为什么敢放宽到"推进/推近/拉远"这类词：唯一的误判方向是把"以剧情推进为主"这种叙述说法
// 当成自由运镜，而自由运镜的后果只是"不写死机位、由模型按剧情自选"（无害）；
// 反过来漏判的后果是整段静止画面（废片），两个方向的代价完全不对等，故宁可放宽。
const CAMERA_AXIS_MOVES = "拉升|穿云|环绕|横移|跟拍|摇镜|升降|推进|推近|拉远|变焦";
const CAMERA_AXIS_PATTERN = new RegExp(
  `(?:${CAMERA_AXIS_MOVES})[^。；;\\n\\s]{0,6}?(?:为主轴|为主线|为主)`,
);

export function isFreeCameraMode(...texts) {
  const joined = texts.map((text) => String(text || "")).join(" ");
  return (
    /自由运镜|自由机位|不写固定机位|不固定机位|自由镜头/.test(joined) ||
    CAMERA_AXIS_PATTERN.test(joined)
  );
}
