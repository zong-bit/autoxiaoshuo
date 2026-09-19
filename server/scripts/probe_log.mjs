// 临时：检查 AICC 日志里解码字符串是否含完整顶层函数区（Phase6 版）。用完即删。
import fs from "node:fs";

const L = "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260908T235023/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log";
const s = fs.readFileSync(L, "utf8");

function decodeStringsAt(needle) {
  const out = [];
  let from = 0;
  for (;;) {
    const i = s.indexOf(needle, from);
    if (i < 0) break;
    from = i + 1;
    let start = -1;
    for (let j = i; j > Math.max(0, i - 400000); j -= 1) {
      if (s[j] === '"') {
        let k = j - 1;
        while (k >= 0 && /\s/.test(s[k])) k -= 1;
        if (k >= 0 && s[k] === ":") { start = j; break; }
      }
    }
    if (start < 0) continue;
    let end = -1;
    for (let j = i; j < s.length; j += 1) {
      if (s[j] === '"') {
        let b = 0;
        let k = j - 1;
        while (k >= 0 && s[k] === "\\") { b += 1; k -= 1; }
        if (b % 2 === 0) { end = j; break; }
      }
    }
    if (end < 0) continue;
    try {
      const d = JSON.parse(s.slice(start, end + 1));
      if (d.includes(needle)) out.push(d);
    } catch { /* skip */ }
  }
  return out;
}

const strs = decodeStringsAt("function sleep(");
let best = null;
for (const d of strs) if (!best || d.length > best.length) best = d;
if (best) {
  console.log("longest decoded string length:", best.length);
  for (const probe of ["function sleep(", "function characterImageStale(", "function validateTailFrame(", "export class JobManager", "function normalizeAppearance("]) {
    console.log(probe, "->", best.includes(probe));
  }
  console.log("top-level fn count:", [...best.matchAll(/^(?:async )?function /gm)].length);
} else {
  console.log("no decoded string with sleep");
}
