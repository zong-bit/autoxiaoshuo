// 临时：从 Trae AI 补全日志提取丢失函数体。日志行里函数文本位于一个 JSON 字符串值内，
// 正确做法：定位包含目标声明的 JSON 字符串（从声明处向前找 `:"` 起始、向后找未转义收尾引号），
// 再 JSON.parse 还原（自动处理 \\n 与 \n 的双重转义歧义）。用完即删。
import fs from "node:fs";

const LOGS = [
  "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260908T235023/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log",
  "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260907T175715/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log",
  "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260907T135538/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log",
];
const NAMES = ["isGenericCharacterName", "propCheckBlock", "transitionCheckBlock", "normalizeAppearance", "characterImageStale"];

function extractStringsContaining(s, needle) {
  const out = [];
  let from = 0;
  for (;;) {
    const i = s.indexOf(needle, from);
    if (i < 0) break;
    from = i + 1;
    // 向前找字符串起始引号：最近的 `"` 且其前一个非空白字符是 `:`
    let start = -1;
    for (let j = i; j > Math.max(0, i - 200000); j -= 1) {
      if (s[j] === '"') {
        let k = j - 1;
        while (k >= 0 && /\s/.test(s[k])) k -= 1;
        if (k >= 0 && s[k] === ":") { start = j; break; }
      }
    }
    if (start < 0) continue;
    // 向后找未转义收尾引号
    let end = -1;
    for (let j = i; j < s.length; j += 1) {
      if (s[j] === '"') {
        let back = 0;
        let k = j - 1;
        while (k >= 0 && s[k] === "\\") { back += 1; k -= 1; }
        if (back % 2 === 0) { end = j; break; }
      }
    }
    if (end < 0) continue;
    try {
      const decoded = JSON.parse(s.slice(start, end + 1));
      if (decoded.includes(needle)) out.push(decoded);
    } catch { /* 跳过非 JSON 片段 */ }
  }
  return out;
}

// 从解码文本里切出单个函数：声明行起，到其后第一个"列0 的 }"结束（顶层函数闭合在列0）
function sliceFunction(text, name) {
  const key = `function ${name}(`;
  const i = text.indexOf(key);
  if (i < 0) return null;
  const body = text.slice(i);
  const m = body.match(/[\s\S]*?\n\}/);
  if (!m) return null;
  return m[0];
}

const results = {};
for (const log of LOGS) {
  let s;
  try { s = fs.readFileSync(log, "utf8"); } catch { continue; }
  for (const n of NAMES) {
    if (results[n]) continue;
    const key = `function ${n}(`;
    for (const decoded of extractStringsContaining(s, key)) {
      const fn = sliceFunction(decoded, n);
      if (fn) { results[n] = fn; break; }
    }
  }
}
for (const n of NAMES) {
  if (results[n]) {
    fs.writeFileSync(`e:/autoxiaoshuo/server/scripts/recovered_${n}.txt`, results[n] + "\n", "utf8");
    console.log(`OK ${n} (${results[n].split("\n").length} 行)`);
  } else console.log(`MISS ${n}`);
}
