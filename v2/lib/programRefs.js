// 程序产物参考图（位置关系图 / 开场锚 / 分镜图）的**唯一口径**：
//   · 它们是程序自己生成、追加到 segments/<n>/refs.json 的 `type:"file"` 条目，选图师（enrich:refs）的清单里没有；
//   · 2026-12-04 用户实障：第 1 段的白膜位置参考图被 enrich 重跑覆盖掉，提示词里也没有对应的 <Picture N>。
// 这里只做两件结构事：① 认出哪些条目是程序产物；② 提示词没绑定时，在 retention_analysis 末尾补一行绑定
//   （不写剧情内容，只加「这张图是什么/怎么用」的图片绑定行）。

const PROGRAM_REF_RE = /^segments\/[^/]+\/(position-map\.png|frame\.png|storyboard(?:-\d+)?\.png)$/i;

export function isProgramRef(file) {
  return PROGRAM_REF_RE.test(String(file || "").replace(/\\/g, "/"));
}

function lineFor(added) {
  const file = String(added.file || "");
  if (/\/position-map\.png$/i.test(file)) {
    return `<Picture ${added.index}>：fully_preserved —— 人物位置关系图（人物在场景中的位置与朝向按这张白模位置关系图执行；只取位置关系，不取白模的材质、颜色与灯光）。`;
  }
  if (/\/frame\.png$/i.test(file)) {
    return `<Picture ${added.index}>：fully_preserved —— 初始帧（本段开场构图与起始动作按这张程序生成的初始帧执行）。`;
  }
  return `<Picture ${added.index}>：fully_preserved —— ${added.name || "分镜图"}（按这张程序生成的分镜参考图执行）。`;
}

/**
 * 提示词里缺少程序产物参考图的 <Picture N> 绑定时，在 retention_analysis 末尾补一行。
 * @param {string} promptText
 * @param {Array<{file?:string, rel?:string, name?:string, label?:string}>} refs 与 refs.json **同顺序**的可用参考图
 * @returns {{text:string, added:Array<{index:number,file:string,name:string}>}}
 */
export function bindProgramRefsInPrompt(promptText, refs) {
  const text = String(promptText || "");
  const list = Array.isArray(refs) ? refs : [];
  const added = [];
  for (let i = 0; i < list.length; i += 1) {
    const file = String(list[i]?.file || list[i]?.rel || "").replace(/\\/g, "/");
    if (!isProgramRef(file)) continue;
    const index = i + 1;
    // 只认**这张图自己的编号**：<Picture 4> 就是第 4 张，不能用别的编号凑。
    if (new RegExp(`<Picture\\s*${index}\\s*>`).test(text)) continue;
    added.push({ index, file, name: String(list[i]?.name || list[i]?.label || "") });
  }
  if (!added.length) return { text, added };
  const lines = text.split(/\r?\n/);
  const newLines = added.map(lineFor);
  const start = lines.findIndex((line) => /^\s*retention_analysis\s*[：:]/.test(line));
  if (start < 0) {
    lines.push(...newLines);
  } else {
    // 找 retention_analysis 的下一节（H3 六段里以 `xxx：` 开头的那一行），插在它前面。
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      if (/^\s*[a-z_]+\s*[：:]/.test(lines[i])) { end = i; break; }
    }
    // 插在节末最后一个非空行之后，避免把空行挤到新行和下一节之间。
    while (end > start + 1 && !String(lines[end - 1] || "").trim()) end -= 1;
    lines.splice(end, 0, ...newLines);
  }
  return { text: lines.join("\n"), added };
}
