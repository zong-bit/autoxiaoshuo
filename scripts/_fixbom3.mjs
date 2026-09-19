// 临时：给 stop-workbench.ps1 补 UTF-8 BOM 并自检（用完即删）
import fs from "node:fs";

const p = "e:/autoxiaoshuo/scripts/stop-workbench.ps1";
let s = fs.readFileSync(p, "utf8");
if (s.charCodeAt(0) === 0xfeff) s = s.slice(1);
fs.writeFileSync(p, "\uFEFF" + s, "utf8");

const back = fs.readFileSync(p, "utf8");
console.log("有BOM:", back.charCodeAt(0) === 0xfeff);
console.log("旧式正斜杠匹配残留:", /\*server\/index\.js\*/.test(back));
console.log("新式匹配存在:", /\*server\*index\.js\*/.test(back));
