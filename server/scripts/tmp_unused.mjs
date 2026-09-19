// 临时：检查某文件 import 的名字是否在正文（非 import 行）出现
import fs from "node:fs";
const f = process.argv[2];
const src = fs.readFileSync(f, "utf8");
const lines = src.split("\n");
const names = new Map();
for (const m of src.matchAll(/^import\s+(?:\*\s+as\s+(\w+)|(\w+)|\{([^}]+)\})\s+from\s+["']([^"']+)["']/gm)) {
  const spec = m[4];
  if (m[1]) names.set(m[1], spec);
  else if (m[2]) names.set(m[2], spec);
  else for (const p of m[3].split(",")) { const n = p.trim().split(/\s+as\s+/).pop().trim(); if (n) names.set(n, spec); }
}
const bodyOnly = lines.filter((l) => !/^\s*import\s/.test(l)).join("\n");
for (const [n, spec] of names) {
  const uses = (bodyOnly.match(new RegExp("\\b" + n + "\\b", "g")) || []).length;
  if (uses === 0) console.log("UNUSED import:", n, "from", spec);
}
console.log("checked", names.size, "imports in", f);
