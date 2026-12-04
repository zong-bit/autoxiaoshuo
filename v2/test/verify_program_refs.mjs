// 程序产物参考图绑定（2026-12-04 用户实障：第 1 段白膜位置参考图在 refs 里、提示词却没引用）。
import { bindProgramRefsInPrompt, isProgramRef } from "../lib/programRefs.js";

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`PASS  ${name}  ${detail}`); }
  else { fail += 1; console.log(`FAIL  ${name}  ${detail}`); }
};

const refs = [
  { file: "uploads/仓库.png" },
  { file: "uploads/宗馨薇-骨架义体.png" },
  { file: "uploads/监工.png" },
  { file: "segments/1/position-map.png" },
];
const prompt = [
  "subject_definitions：<Subject 1>是仓库，参考 <Picture 1>",
  "summary：<Subject 1>里站着 <Subject 2>",
  "retention_analysis：<Picture 1>：fully_preserved —— 场景",
  "<Picture 2>：fully_preserved —— 角色",
  "<Picture 3>：fully_preserved —— 角色",
  "<Video 1>：fully_preserved —— 预演",
  "detailed_description：正文",
].join("\n");

check("认得位置关系图", isProgramRef("segments/1/position-map.png") === true);
check("认得开场锚/分镜图", isProgramRef("segments/12.1/frame.png") && isProgramRef("segments/12/storyboard-3.png"));
check("不把用户图当程序产物", isProgramRef("uploads/仓库.png") === false);

const out = bindProgramRefsInPrompt(prompt, refs);
check("缺 <Picture 4> → 补一条", out.added.length === 1 && out.added[0].index === 4, JSON.stringify(out.added));
const lines = out.text.split("\n");
const retIdx = lines.findIndex((l) => l.startsWith("retention_analysis"));
const detailIdx = lines.findIndex((l) => l.startsWith("detailed_description"));
check("补在 retention_analysis 末尾、detailed_description 之前", retIdx >= 0 && detailIdx > retIdx && lines[detailIdx - 1].startsWith("<Picture 4>："), lines[detailIdx - 1] || "(空)");
check("补的是位置关系图用途", /人物位置关系图/.test(out.text) && /只取位置关系/.test(out.text));

const again = bindProgramRefsInPrompt(out.text, refs);
check("已有 <Picture 4> → 幂等不重复", again.added.length === 0 && again.text === out.text);

const noMapRefs = refs.slice(0, 3);
const noMap = bindProgramRefsInPrompt(prompt, noMapRefs);
check("没有程序产物参考图 → 不动", noMap.added.length === 0 && noMap.text === prompt);

console.log(`\n=== 程序产物参考图验证：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
