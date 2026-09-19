// 临时：检测期7搬移遗漏——原 jobs.js 顶层 const/let 常量，现在被某 job/*.js 正文使用，
// 但该文件既没 import 也没本地定义（自由变量 → 运行时 ReferenceError）。
import fs from "node:fs";
import path from "node:path";

const LIB = "e:/autoxiaoshuo/server/lib";
const DIR = path.join(LIB, "job");
const PRE = path.join(LIB, "jobs.js.pre_p7");

// 1) 原 jobs.js 顶层 const/let 名字（非函数）
const preSrc = fs.readFileSync(PRE, "utf8");
const TOP = new Set();
for (const m of preSrc.matchAll(/^(?:const|let)\s+([A-Za-z_$][\w$]*)/gm)) TOP.add(m[1]);
// 排除：顶层 const 名字其实是函数的情况（const x = (...) =>）无下划线小写多；这里保留全部，后面按使用判定

const files = fs.readdirSync(DIR).filter((f) => f.endsWith(".js"));
const parsed = {};
for (const f of files) {
  const src = fs.readFileSync(path.join(DIR, f), "utf8");
  const lines = src.split("\n");
  const imported = new Set();
  const defined = new Set();
  const exported = new Set();
  for (const m of src.matchAll(/^import\s+(?:\*\s+as\s+(\w+)|(\w+)|\{([^}]+)\})\s+from/gm)) {
    if (m[1]) imported.add(m[1]);
    else if (m[2]) imported.add(m[2]);
    else for (const p of m[3].split(",")) { const n = p.trim().split(/\s+as\s+/).pop().trim(); if (n) imported.add(n); }
  }
  for (const m of src.matchAll(/^(?:export\s+)?(?:const|let|var|function|class)\s+([A-Za-z_$][\w$]*)/gm)) { defined.add(m[1]); if (m[0].startsWith("export")) exported.add(m[1]); }
  for (const m of src.matchAll(/^(?:export\s+)?const\s*\{([^}]+)\}/gm)) for (const p of m[1].split(",")) { const n = p.trim().split(/\s*:\s*/).pop().trim(); if (n) defined.add(n); }
  parsed[f] = { src, lines, imported, defined, exported };
}

// 2) 对每个 TOP 常量：谁 export 它、谁正文用但没 import/define
const problems = [];
for (const n of TOP) {
  const re = new RegExp("\\b" + n + "\\b", "g");
  const exporters = files.filter((f) => parsed[f].exported.has(n));
  const definers = files.filter((f) => parsed[f].defined.has(n));
  for (const f of files) {
    const { src, imported, defined } = parsed[f];
    // 统计正文出现次数（排除 import 行、定义行）
    const bodyLines = src.split("\n").filter((l) => !/^\s*import\s/.test(l) && !new RegExp("^\\s*(?:export\\s+)?(?:const|let|var|function|class)\\s+" + n + "\\b").test(l) && !new RegExp("^\\s*(?:export\\s+)?const\\s*\\{[^}]*\\b" + n + "\\b").test(l));
    const uses = bodyLines.filter((l) => re.test(l)).length;
    if (!uses) continue;
    if (defined.has(n)) continue; // 本地定义，OK
    if (imported.has(n)) continue; // 已 import，OK
    problems.push(`${f}: 使用 ${n} ${uses} 次但未 import/定义  [exporters=${exporters.join(",") || "无"}]`);
  }
}
console.log("TOP 常量数:", TOP.size);
console.log(problems.length ? problems.join("\n") : "无自由变量遗漏");
