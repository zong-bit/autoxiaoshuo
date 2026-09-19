// 临时：列出某 job 文件内 4+ 缩进的闭包 const，帮助找原位分解接缝
import fs from "node:fs";
const f = process.argv[2];
const lines = fs.readFileSync("e:/autoxiaoshuo/server/lib/job/" + f, "utf8").split("\n");
const re = /^(\s{4,})(?:const|let)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\(|function\b|async\s+\()/;
lines.forEach((l, i) => {
  const m = l.match(re);
  if (m) console.log("L" + (i + 1) + " indent=" + m[1].length + "  " + m[2]);
});
console.log("total", lines.length);
