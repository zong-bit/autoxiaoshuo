// 原文里的「创作说明 / 作者说明 / 改编说明」不是剧情：**分析时一律跳过**。
//
// 为什么要有（用户 2026-10-22）：「我直接整段复制应该是没有影响的吧，包括那个创作说明」——
//   整段复制时文末常带着作者自己的说明；里面的引号会被台词核对当成"原文台词"，
//   里面的意图/补充会被事件表当成"原文事实"，一路污染到剧本与提示词。
//
// 口径（纯结构，不解读内容）：
//   · 只认**标题行**（`## 创作说明` 这类），不按正文里的"说明"二字乱切；
//   · 只有标题出现在全文**后半段**（≥50%）才截断——说明写在开头时不切，避免把剧情切掉；
//   · 原文文件本身**不动**（用户能看见自己贴的全文），只影响事件表/台词核对/上下文这些分析输入。
const NOTE_HEADING = /^#{1,4}[ \t]*(创作说明|作者说明|改编说明|创作备注|作者备注|附注)[ \t]*$/m;

export function stripAuthorNotes(text) {
  const raw = String(text || "");
  const m = NOTE_HEADING.exec(raw);
  if (!m) return raw;
  if (raw.length && m.index / raw.length < 0.5) return raw; // 说明在开头 → 不切
  return raw.slice(0, m.index).trimEnd();
}

export function hasAuthorNotes(text) {
  return NOTE_HEADING.test(String(text || ""));
}
