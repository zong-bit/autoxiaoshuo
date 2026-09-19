// 临时：全盘扫描 Trae 数据目录，找包含丢失函数体的文件（含二进制 SQLite）。用完即删。
import fs from "node:fs";
import path from "node:path";

const NEEDLES = ["transitionCheckBlock", "characterImageStale", "isGenericCharacterName"];
const ROOTS = [
  "C:/Users/selin/AppData/Roaming/Trae CN",
  "C:/Users/selin/.trae-cn",
];
const hits = [];
function walk(dir, depth) {
  if (depth > 8) return;
  let ents;
  try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of ents) {
    const p = path.join(dir, e.name);
    try {
      if (e.isDirectory()) { walk(p, depth + 1); continue; }
      if (!e.isFile()) continue;
      const st = fs.statSync(p);
      if (st.size < 1024 || st.size > 400 * 1024 * 1024) continue;
      const fd = fs.openSync(p, "r");
      const buf = Buffer.alloc(Math.min(st.size, 200 * 1024 * 1024));
      fs.readSync(fd, buf, 0, buf.length, 0);
      fs.closeSync(fd);
      const s = buf.toString("latin1");
      if (NEEDLES.every((n) => s.includes(n))) hits.push(p);
    } catch {}
  }
}
for (const r of ROOTS) walk(r, 0);
console.log(hits.length ? hits.join("\n") : "NO HITS");
