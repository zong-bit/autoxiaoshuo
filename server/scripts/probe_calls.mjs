// 临时：查看日志中 propCheckBlock/transitionCheckBlock 调用点的上下文，确定 validateTailFrame 的集成方式。
import fs from "node:fs";
const L = "C:/Users/selin/AppData/Roaming/Trae CN/logs/20260908T235023/window1/exthost/trae.ai-code-completion/Trae AI Code Client.log";
const s = fs.readFileSync(L, "utf8");
for (const needle of ["propCheckBlock(job", "transitionCheckBlock(job"]) {
  let from = 0;
  let c = 0;
  for (;;) {
    const i = s.indexOf(needle, from);
    if (i < 0) break;
    from = i + 1;
    c += 1;
    console.log(`\n===== ${needle} occurrence ${c} @${i}`);
    console.log(JSON.stringify(s.slice(Math.max(0, i - 500), i + 300)));
  }
}
