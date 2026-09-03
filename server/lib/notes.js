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
  let splitAt = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    if (PLOT_MARKERS.some((pattern) => pattern.test(lines[i]))) {
      splitAt = i;
      break;
    }
  }
  const notes = lines.slice(0, splitAt).join("\n").trim();
  const cleanStory = lines.slice(splitAt).join("\n").trim();
  return {
    notes,
    cleanStory: cleanStory || String(story || "").trim(),
  };
}

export function isFreeCameraMode(...texts) {
  return /自由运镜|自由机位|不写固定机位|不固定机位|自由镜头/.test(
    texts.map((text) => String(text || "")).join(" "),
  );
}
