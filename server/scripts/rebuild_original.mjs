// 临时：重建期7 切分前的原始 jobs.js（期5/6 完成态）。
// = pre_p7b 的 import 块（去掉 step1 加的 ./job/* 行）+ HEAD 的顶层函数区 + 5 个日志恢复函数（按原位置插入）
// + pre_p7b 的 class 体。重建后交给两个切分脚本重放。用完即删。
import fs from "node:fs";
import { execSync } from "node:child_process";

const HEAD = execSync("git -C e:/autoxiaoshuo show HEAD:server/lib/jobs.js", { maxBuffer: 64 * 1024 * 1024 }).toString("utf8");
const p7b = fs.readFileSync("e:/autoxiaoshuo/server/lib/jobs.js.pre_p7b", "utf8");
const rec = (n) => fs.readFileSync(`e:/autoxiaoshuo/server/scripts/recovered_${n}.txt`, "utf8").replace(/\s+$/, "");

const headLines = HEAD.split("\n");
const headClass = headLines.findIndex((l) => l.startsWith("export class JobManager"));
let headLastImport = -1;
for (let i = 0; i < headClass; i += 1) if (/^import\b/.test(headLines[i])) headLastImport = i;
const headTopFns = headLines.slice(headLastImport + 1, headClass).join("\n").replace(/\s+$/, "");

const p7Lines = p7b.split("\n");
const p7Class = p7Lines.findIndex((l) => l.startsWith("export class JobManager"));
const p7Imports = p7Lines.slice(0, p7Class).filter((l) => !/^import .* from "\.\/job\//.test(l));
const p7ClassBody = p7Lines.slice(p7Class).join("\n");

// —— 按原位置插入恢复函数 ——
function insertBefore(text, anchorDecl, addition) {
  const i = text.indexOf(anchorDecl);
  if (i < 0) throw new Error(`找不到锚点：${anchorDecl}`);
  return text.slice(0, i) + addition + "\n\n" + text.slice(i);
}
let top = headTopFns;
top = insertBefore(top, "function resolveSegmentCharacters(", rec("isGenericCharacterName"));
top = insertBefore(top, "function validateTailFrame(", rec("propCheckBlock") + "\n\n" + rec("transitionCheckBlock"));
// normalizeAppearance/characterImageStale 原在区尾（class 之前）
top = top + "\n\n" + rec("normalizeAppearance") + "\n\n" + rec("characterImageStale");

const rebuilt = p7Imports.join("\n") + "\n" + top + "\n\n" + p7ClassBody;
fs.writeFileSync("e:/autoxiaoshuo/server/lib/jobs.js", rebuilt, "utf8");

// 自检：55 个顶层函数齐全
const names = [...rebuilt.matchAll(/^(?:export )?(?:async )?function (\w+)/gm)].map((m) => m[1]);
const expect = ["isGenericCharacterName", "propCheckBlock", "transitionCheckBlock", "normalizeAppearance", "characterImageStale"];
console.log("顶层函数数：", names.length, "（应为 56）");
for (const n of expect) if (!names.includes(n)) console.log("缺失！", n);
console.log("行数：", rebuilt.split("\n").length, "（应为 ~9069）");
