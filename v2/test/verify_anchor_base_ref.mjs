// 「开场锚参考图清单：程序只报结构、**不替 agent 挑图、不重排**」验证（纯函数，零提交、无网络）。
//
// 背景（用户 2026-10-10 明确否掉上一版）：
//   事故 job-2e8e6a 段1 的 `frame.json` refs ＝ [生成的俯视布局图(layout), 宗馨薇(character)]，
//   **用户给的场景实拍图没进 refs** → "以 <image1> 为原始画布"用的是俯视图 → 成片只剩影子。
//   我上一版做法是"**程序按表算出底图、补进 refs 并强制排第 1**"——被用户否掉：
//     · 「哪张图当画布」是**内容判断**（换一个场景结论就不同），程序硬编优先级＝程序在做内容创作（违反铁律）；
//     · 程序一旦改 refs 顺序，agent 在 prompt 里写的 `<Picture N>` **立刻全部错位**（把矛盾写进产物）。
//   现口径：**挑哪张、排第几＝agent 的判断**；程序只做**纯结构**的事——检查这份清单里到底**有没有**"底图类"引用
//   （scene/layout/file/transition 之一，按 agent 自己声明的 type 判），没有就**如实报**，交 enrich 重写。
//
// 断言：
//   ① 只有角色（没有底图类）→ ok:false，issue 点明「没有底图」；
//   ② scene+角色 → ok:true；③ layout+角色 → ok:true（layout 也是底图类）；
//   ④ 空清单 → ok:false；⑤ transition / file 也算底图类；
//   ⑥ `buildAnchorPlans` 端到端：事故样本 → **refs 原样不动**（程序绝不重排）、refIssues 为空（有 layout 底图）；
//   ⑦ `buildAnchorPlans`：只给角色 → refIssues 如实留痕（交 enrich 重写）。
import { checkAnchorRefs, buildAnchorPlans } from "../lib/enrich.js";

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const sig = (refs) => refs.map((r) => `${r.type}:${r.name}`).join(" > ");

const SCENE = { name: "电子悬赏屏前（市场）", type: "scene" };
const LAYOUT = { name: "电子悬赏屏前（市场）", type: "layout" };
const ZONG = { name: "宗馨薇", type: "character" };

function main() {
  hr("① 没有底图类引用 → 如实报（程序只报，不替它挑）");
  const r1 = checkAnchorRefs([ZONG]);
  check("①-1 ok:false", r1.ok === false);
  check("①-2 issue 点明「没有底图」", String(r1.issue).includes("没有底图"), r1.issue);

  hr("②/③/⑤ 有底图类引用 → 过");
  check("②-1 scene + 角色 → ok", checkAnchorRefs([SCENE, ZONG]).ok === true);
  check("③-1 layout + 角色 → ok（layout 也是底图类）", checkAnchorRefs([LAYOUT, ZONG]).ok === true);
  check("⑤-1 transition → ok", checkAnchorRefs([{ name: "窄巷→桥洞", type: "transition" }, ZONG]).ok === true);
  check("⑤-2 file（直接文件底图）→ ok", checkAnchorRefs([{ file: "segments/9/frame.png", type: "file" }]).ok === true);

  hr("④ 空清单 → 如实报");
  check("④-1 ok:false", checkAnchorRefs([]).ok === false);

  hr("⑥ 事故样本：程序**不重排**（顺序原样）、且因有 layout 底图而不报错");
  const plans = buildAnchorPlans({
    frame: { prompt: "以 <image1>（位置关系图）为原始画布…", refs: [LAYOUT, ZONG] },
  });
  check("⑥-1 refs 顺序**原样不动**（layout 仍在第 1 —— 那是 agent 的判断，程序不碰）",
    sig(plans.frame?.refs || []) === "layout:电子悬赏屏前（市场） > character:宗馨薇", sig(plans.frame?.refs || []));
  check("⑥-2 refIssues 为空（有底图类引用）", (plans.refIssues || []).length === 0, JSON.stringify(plans.refIssues));

  hr("⑦ 只给角色：refIssues 如实留痕（交 enrich 重写）");
  const p2 = buildAnchorPlans({ frame: { prompt: "…", refs: [ZONG] } });
  check("⑦-1 refIssues 1 条、点明没有底图",
    (p2.refIssues || []).length === 1 && String(p2.refIssues[0]).includes("没有底图"), JSON.stringify(p2.refIssues));
  check("⑦-2 但仍原样落盘（程序不替它补图）", p2.frame?.refs?.length === 1 && p2.frame.refs[0].type === "character");

  console.log(`\n=== 「开场锚参考图：程序只报结构、不挑图不重排」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main();
