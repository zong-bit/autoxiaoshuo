// 期7 辅助分析（用完即删）：顶层函数（class 之前）之间的调用依赖图 + 各自用到的 import 名。
import fs from "node:fs";

const src = fs.readFileSync("e:/autoxiaoshuo/server/lib/jobs.js", "utf8");
const lines = src.split("\n");
const classStart = lines.findIndex((l) => l.startsWith("export class JobManager"));

// 顶层 import 绑定名
const imported = new Set();
for (const m of src.matchAll(/^import\s+(?:\*\s+as\s+(\w+)|\{([^}]+)\}|(\w+))\s+from/gm)) {
  if (m[1]) imported.add(m[1]);
  else if (m[3]) imported.add(m[3]);
  else for (const p of m[2].split(",")) { const n = p.trim().split(/\s+as\s+/).pop().trim(); if (n) imported.add(n); }
}

// 顶层函数边界：0 缩进的 function 声明
const fns = [];
for (let i = 0; i < classStart; i += 1) {
  const m = lines[i].match(/^(?:export )?(?:async )?function (\w+)/);
  if (m) fns.push({ name: m[1], start: i });
}
for (let k = 0; k < fns.length; k += 1) {
  const start = fns[k].start;
  // 结束＝下一个 function 的起始行（含其上方注释会一起带走，这里用下一个 function 行）
  const end = k + 1 < fns.length ? fns[k + 1].start : classStart;
  fns[k].end = end;
  fns[k].body = lines.slice(start, end).join("\n");
}
const fnNames = new Set(fns.map((f) => f.name));

for (const f of fns) {
  f.calls = [...new Set([...f.body.matchAll(/\b(\w+)\s*\(/g)].map((m) => m[1]).filter((n) => fnNames.has(n) && n !== f.name))];
  f.importsUsed = [...imported].filter((n) => new RegExp(`\\b${n}\\b`).test(f.body));
}

console.log("name\tlines\tcallsTopFn\timportsUsed");
for (const f of fns) {
  console.log(`${f.name}\t${f.end - f.start}\t[${f.calls.join(",")}]\t[${f.importsUsed.join(",")}]`);
}
