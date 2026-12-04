// 「角色表拆两个 agent（内容 / 结构）」验证（纯函数 + 注册表，零提交、无网络）。
//
// 用户 2026-10-10 定：一个环节拆成**两个 agent**——
//   ① 内容 agent（`roles:content`）：只写**内容**（自然语言，不写字段名/JSON），落**单独一份文件** `content/roles.md`；
//   ② 结构 agent（`roles:struct`）：只做**结构**（把那份内容**原样**映射成内容块）。
//   程序只做最机械的：块顺序→数组顺序、小标题→字段、`|`→数组、`是/否`→布尔、`参考图-*`→image 嵌套。
//
// 断言：
//   ① `parseRolesPlain` 装配出的结构 = 老 roles.json 逐字段一致（含 aliases 数组 / voiceOnly 布尔 / image 嵌套）；
//   ② 缺「名字」→ 如实抛错（不补默认值）；
//   ③ 没有 `@@角色` 块 → 如实抛错；
//   ④ 注册表：`SUB_AGENTS.roles` 声明了 twoStep（两个提示词文件都真的存在）+ `plain:"roles"`（走内容块、不是 JSON）。
import fs from "node:fs";
import path from "node:path";
import { parseRolesPlain } from "../lib/materials.js";
import { SUB_AGENTS } from "../lib/tools.js";

const V2 = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)), "..");
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

const SAMPLE = [
  "@@角色",
  "名字: 宗馨薇",
  "别名: 半大小女孩|阿萤",
  "外观: 二十多岁女性，短发，灰蓝左眼，面部黑色旧面具，颈部以下骨架义体外露",
  "着装: 湿透贴背的灰外套",
  "年龄: 二十多岁",
  "身高: 约1.68米",
  "体型: 偏瘦",
  "仅声音: 否",
  "参考图-用途: 全片凡出现宗馨薇都引用此图，锁住面具/义体/灰外套的一致性",
  "参考图-提示词:",
  "@@角色",
  "名字: 观澜",
  "别名: 脑海里那声音",
  "外观: 无实体形象，仅声音出场",
  "着装:",
  "年龄: 40岁",
  "身高:",
  "体型:",
  "仅声音: 是",
  "参考图-用途: 仅声音出场，不出参考图",
  "参考图-提示词:",
].join("\n");

function main() {
  hr("① 内容块 → 老 roles.json 结构（逐字段）");
  const out = parseRolesPlain(SAMPLE);
  check("①-1 两个角色、顺序照块顺序",
    out.characters.length === 2 && out.characters[0].name === "宗馨薇" && out.characters[1].name === "观澜",
    JSON.stringify(out.characters.map((c) => c.name)));
  check("①-2 别名 `|` → 数组", JSON.stringify(out.characters[0].aliases) === JSON.stringify(["半大小女孩", "阿萤"]), JSON.stringify(out.characters[0].aliases));
  check("①-3 「仅声音: 是」→ voiceOnly=true（观澜）", out.characters[1].voiceOnly === true);
  check("①-4 「仅声音: 否」→ voiceOnly=false", out.characters[0].voiceOnly === false);
  check("①-5 `参考图-*` → image 嵌套（usage 进去了）",
    out.characters[0].image?.kind === "角色参考图" && out.characters[0].image.usage.includes("锁住面具"), JSON.stringify(out.characters[0].image));
  check("①-6 用户已给图的角色：参考图-提示词 留空（不当成新出图）", out.characters[0].image.prompt === "");
  check("①-7 其它字段逐字搬过来", out.characters[0].appearanceAnchor.includes("骨架义体") && out.characters[1].age === "40岁");

  hr("② 缺「名字」→ 如实抛错（不补默认值）");
  let threw = "";
  try { parseRolesPlain("@@角色\n外观: 一个没有名字的人"); } catch (e) { threw = e.message; }
  check("②-1 抛错且点明缺名字", threw.includes("缺少「名字」"), threw);

  hr("③ 没有内容块 → 如实抛错");
  let threw3 = "";
  try { parseRolesPlain("这里只有一段自由文字，没有任何块"); } catch (e) { threw3 = e.message; }
  check("③-1 抛错且点明没有 @@角色", threw3.includes("@@角色"), threw3);

  hr("④ 注册表：两个 agent 已声明、提示词文件真的存在");
  const spec = SUB_AGENTS.roles || {};
  check("④-1 plain:\"roles\"（解析走内容块）", spec.plain === "roles", String(spec.plain));
  check("④-2 声明了 twoStep", Boolean(spec.twoStep?.contentPrompt && spec.twoStep?.structPrompt), JSON.stringify(spec.twoStep));
  for (const [k, rel] of [["内容步", spec.twoStep?.contentPrompt], ["结构步", spec.twoStep?.structPrompt]]) {
    const p = rel ? path.join(V2, "prompts", rel) : "";
    check(`④-3 ${k}提示词文件存在（${rel}）`, Boolean(rel) && fs.existsSync(p), p);
  }

  console.log(`\n=== 「角色表拆两个 agent」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main();
