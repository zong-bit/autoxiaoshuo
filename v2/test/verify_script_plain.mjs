// 验证 script 纯内容契约（parseScriptPlain）与 SCRIPT_PLAIN_FORMAT 注入。
// 口径：模型只写 @@场 / @@行 内容块，程序装配成与老 JSON 逐字段一致的 { scenes:[...] }。
import { parseScriptPlain, SCRIPT_PLAIN_FORMAT } from "../lib/materials.js";

let pass = 0, fail = 0;
const ok = (name, cond, detail = "") => {
  if (cond) { pass += 1; }
  else { fail += 1; console.error(`  ✗ ${name}${detail ? " —— " + detail : ""}`); }
};

// ① 基本：一场 + 动作行 + 对白行
{
  const text = `@@场
地点: 门厅
时间: 夜
内外: 内
@@行 动作
△ 甲推门进来，抖落伞上的雨水。
@@行 对白
说话人: 乙
模式: speech
提示: （起身）
正文: 你终于来了。`;
  const r = parseScriptPlain(text);
  ok("①-1 一场", r.scenes.length === 1);
  ok("①-2 地点", r.scenes[0].location === "门厅");
  ok("①-3 时间", r.scenes[0].timeOfDay === "夜");
  ok("①-4 内外", r.scenes[0].intExt === "内");
  ok("①-5 两行", r.scenes[0].beats.length === 2);
  ok("①-6 动作 kind", r.scenes[0].beats[0].kind === "action");
  ok("①-7 动作 text", r.scenes[0].beats[0].text === "△ 甲推门进来，抖落伞上的雨水。");
  ok("①-8 对白 kind", r.scenes[0].beats[1].kind === "dialogue");
  ok("①-9 对白 speaker", r.scenes[0].beats[1].speaker === "乙");
  ok("①-10 对白 mode", r.scenes[0].beats[1].mode === "speech");
  ok("①-11 对白 parenthetical", r.scenes[0].beats[1].parenthetical === "（起身）");
  ok("①-12 对白 text", r.scenes[0].beats[1].text === "你终于来了。");
}

// ② 多场
{
  const text = `@@场
地点: 巷子
时间: 深夜
内外: 外
@@行 动作
△ 她贴着墙根往外挪。
@@场
地点: 市场
时间: 黄昏
内外: 外
@@行 动作
△ 她混进人群。`;
  const r = parseScriptPlain(text);
  ok("②-1 两场", r.scenes.length === 2);
  ok("②-2 第一场地点", r.scenes[0].location === "巷子");
  ok("②-3 第二场地点", r.scenes[1].location === "市场");
  ok("②-4 第二场时间", r.scenes[1].timeOfDay === "黄昏");
}

// ③ 只有动作行（原文没台词）
{
  const text = `@@场
地点: 屋顶
时间: 凌晨
内外: 外
@@行 动作
△ 他蹲在边沿，低头看下面。`;
  const r = parseScriptPlain(text);
  ok("③-1 一场一行", r.scenes.length === 1 && r.scenes[0].beats.length === 1);
  ok("③-2 动作行", r.scenes[0].beats[0].kind === "action");
}

// ④ 多行动作正文
{
  const text = `@@场
地点: 室内
时间: 夜
内外: 内
@@行 动作
△ 甲走到窗前，
拉开窗帘，
往外看了一眼。`;
  const r = parseScriptPlain(text);
  ok("④-1 多行动作", r.scenes[0].beats[0].text.includes("拉开窗帘"));
  ok("④-2 动作含三行", r.scenes[0].beats[0].text.split("\n").length === 3);
}

// ⑤ 缺地点 → 抛错
{
  let err = null;
  try { parseScriptPlain("@@场\n时间: 夜\n内外: 内\n@@行 动作\n△ test"); }
  catch (e) { err = e.message; }
  ok("⑤ 缺地点抛错", err && err.includes("地点"));
}

// ⑥ 缺说话人 → 抛错
{
  let err = null;
  try { parseScriptPlain("@@场\n地点: x\n时间: 夜\n内外: 内\n@@行 对白\n模式: speech\n正文: hi"); }
  catch (e) { err = e.message; }
  ok("⑥ 缺说话人抛错", err && err.includes("说话人"));
}

// ⑦ 空文本 → 抛错
{
  let err = null;
  try { parseScriptPlain(""); } catch (e) { err = e.message; }
  ok("⑦ 空文本抛错", err && err.includes("@@场"));
}

// ⑧ JSON 兜底（parseScriptPlain 抛错时 tools.js 会兜底 JSON）
{
  let err = null;
  try { parseScriptPlain('{"scenes":[]}'); } catch (e) { err = e.message; }
  ok("⑧ JSON 文本不被纯内容解析（抛错兜底）", err);
}

// ⑨ 模型开场白在 @@场 之前（忽略）
{
  const text = `好的，我来写剧本。
@@场
地点: 门厅
时间: 夜
内外: 内
@@行 动作
△ 开门。`;
  const r = parseScriptPlain(text);
  ok("⑨ 开场白被忽略", r.scenes.length === 1 && r.scenes[0].location === "门厅");
}

// ⑩ SCRIPT_PLAIN_FORMAT 非空且含关键标记
{
  ok("⑩-1 格式非空", SCRIPT_PLAIN_FORMAT.length > 0);
  ok("⑩-2 含 @@场", SCRIPT_PLAIN_FORMAT.includes("@@场"));
  ok("⑩-3 含 @@行", SCRIPT_PLAIN_FORMAT.includes("@@行"));
  ok("⑩-4 含纯内容口径", SCRIPT_PLAIN_FORMAT.includes("纯内容"));
  ok("⑩-5 禁 JSON", SCRIPT_PLAIN_FORMAT.includes("不要写 JSON"));
}

console.log(`\nparseScriptPlain：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
