// 「场景表 / 道具表拆两个 agent（内容 / 结构）」验证（纯函数 + 注册表，零提交、无网络）。
//
// 与角色表同一套两步式（用户 2026-10-10 定；审计 P1-4）：
//   ① 内容 agent 只写内容 → ② 结构 agent 映射成内容块 → 程序按字段表装配。
//
// 断言：
//   ① parseScenesPlain / parsePropsPlain 装配出的结构 = 老产物逐字段一致
//      （含 aliases 数组 / image 嵌套 / layout 嵌套 / kind/anchor 枚举 / states / interactive 布尔）；
//   ② 用户已给图 → file 照抄、source 标 user、prompt 留空；
//   ③ 缺「名字」/ 类别或出图取值非法 → 如实抛错；
//   ④ 没有内容块 → 如实抛错；
//   ⑤ 注册表：scenes/props 都声明了 twoStep（提示词文件都真的存在）+ plain 走内容块。
import fs from "node:fs";
import path from "node:path";
import { parseScenesPlain, parsePropsPlain } from "../lib/materials.js";
import { SUB_AGENTS } from "../lib/tools.js";

const V2 = path.resolve(path.dirname(new URL(import.meta.url).pathname.slice(1)), "..");
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

const SCENE_SAMPLE = [
  "@@场景",
  "名字: 电子悬赏屏前",
  "别名: 市场西口",
  "空间: 约40米进深的市场西口，悬赏屏墙在北侧，摊位沿两侧排开，层高约6米",
  "光照: 屏墙冷白斜扫，湿沥青积水反蓝",
  "色彩: 冷蓝主调，暖黄点缀",
  "材质: 湿沥青、旧铁皮、水泥",
  "视觉锚点: 巨型电子悬赏屏冷白光斜扫湿沥青，人群灰蓝剪影，雨棚边沿浇花",
  "底图-用途: 作为该场景所有镜头的环境基准",
  "底图-文件: uploads/工单屏.png",
  "底图-提示词:",
  "底图-编辑指令:",
  "底图-锚图:",
  "布局-用途: 这个空间的布局视角：出入口/屏墙/摊位在哪一侧",
  "布局-提示词: 俯视布局，画面左侧＝巷口，右侧＝悬赏屏墙",
  "@@场景",
  "名字: 巷子",
  "别名:",
  "空间: 又长又窄，约30-40米长、宽1.5-2米，两侧水泥灰墙",
  "光照: 头顶破铁皮锈槽流水，尽头暖黄微光",
  "色彩: 冷蓝",
  "材质: 水泥灰墙、锈铁",
  "视觉锚点: 头顶破铁皮锈槽流水如砍开的管，两侧墙黑斑，尽头桥洞暖黄微光",
  "底图-用途: 作为巷子内所有镜头的环境基准",
  "底图-文件:",
  "底图-提示词: 斜侧45°微俯视角，一条又长又窄的巷子，两侧水泥灰墙",
  "底图-编辑指令:",
  "底图-锚图:",
  "布局-用途:",
  "布局-提示词:",
].join("\n");

const PROP_SAMPLE = [
  "@@道具",
  "名字: 工牌",
  "别名: 刮花名字的工牌",
  "类别: prop",
  "出图: recurring",
  "场景:",
  "归属:",
  "外观: 巴掌大的旧工牌，表面磨花，名字被人刻意刮掉，边缘发白",
  "流转: 宗馨薇随身携带→掏出来想换汤被拒→结尾又攥紧收回口袋",
  "交互: 是",
  "状态: 完整=名字被刮花|破损=边缘开裂",
  "参考图-用途: 跨段复现，出白底单品图固定外观",
  "参考图-文件:",
  "参考图-提示词: 白底单品设定图：旧工牌，表面磨花",
  "@@道具",
  "名字: 右腿义肢",
  "别名:",
  "类别: worn",
  "出图: oneOff",
  "场景:",
  "归属: 宗馨薇",
  "外观: 二手旧义腿，外壳掉漆，膝缝漏一线蓝光",
  "流转:",
  "交互: 是",
  "状态:",
  "参考图-用途: 不出图：穿戴在角色身上，外观归角色参考图承载",
  "参考图-文件:",
  "参考图-提示词:",
].join("\n");

function main() {
  hr("① 场景内容块 → 老 scenes.json 结构（逐字段）");
  const sOut = parseScenesPlain(SCENE_SAMPLE);
  check("①-1 两个场景、顺序照块顺序",
    sOut.scenes.length === 2 && sOut.scenes[0].name === "电子悬赏屏前" && sOut.scenes[1].name === "巷子",
    JSON.stringify(sOut.scenes.map((s) => s.name)));
  check("①-2 别名 `|` → 数组", JSON.stringify(sOut.scenes[0].aliases) === JSON.stringify(["市场西口"]));
  check("①-3 用户已给图：file 照抄、source=user、prompt 留空",
    sOut.scenes[0].image.file === "uploads/工单屏.png" && sOut.scenes[0].image.source === "user" && sOut.scenes[0].image.prompt === "",
    JSON.stringify(sOut.scenes[0].image));
  check("①-4 无用户图：prompt 保留、source 空",
    sOut.scenes[1].image.prompt.includes("斜侧45°") && sOut.scenes[1].image.source === "",
    JSON.stringify(sOut.scenes[1].image));
  check("①-5 布局图：有内容 → layout 嵌套", sOut.scenes[0].layout?.prompt.includes("俯视布局"), JSON.stringify(sOut.scenes[0].layout));
  check("①-6 布局图：全空 → 省略 layout 字段", sOut.scenes[1].layout === undefined, String(sOut.scenes[1].layout));

  hr("② 道具内容块 → 老 props.json 结构（逐字段）");
  const pOut = parsePropsPlain(PROP_SAMPLE);
  check("②-1 两件道具、顺序照块顺序",
    pOut.props.length === 2 && pOut.props[0].name === "工牌" && pOut.props[1].name === "右腿义肢",
    JSON.stringify(pOut.props.map((p) => p.name)));
  check("②-2 kind/anchor 枚举照抄", pOut.props[0].kind === "prop" && pOut.props[0].anchor === "recurring" && pOut.props[1].kind === "worn" && pOut.props[1].anchor === "oneOff");
  check("②-3 worn 的归属、prop 的归属空", pOut.props[1].owner === "宗馨薇" && pOut.props[0].owner === "");
  check("②-4 interactive 布尔", pOut.props[0].interactive === true);
  check("②-5 states `名称=描述` → 对象数组",
    pOut.props[0].states.length === 2 && pOut.props[0].states[0].name === "完整" && pOut.props[0].states[0].desc === "名字被刮花",
    JSON.stringify(pOut.props[0].states));
  check("②-6 prop+recurring → image.id 生成、prompt 保留",
    pOut.props[0].image.id === "prop-工牌" && pOut.props[0].image.prompt.includes("白底"),
    JSON.stringify(pOut.props[0].image));
  check("②-7 worn+oneOff → image.id 空、prompt 空", pOut.props[1].image.id === "" && pOut.props[1].image.prompt === "");
  check("②-8 skipped 恒为空数组（内容块不承载）", Array.isArray(pOut.skipped) && pOut.skipped.length === 0);

  hr("③ 缺「名字」/ 枚举非法 → 如实抛错");
  let t1 = ""; try { parseScenesPlain("@@场景\n空间: 一个没有名字的地方"); } catch (e) { t1 = e.message; }
  check("③-1 场景缺名字抛错", t1.includes("缺少「名字」"), t1);
  let t2 = ""; try { parsePropsPlain("@@道具\n名字: 某物\n类别: 不存在的类\n出图: recurring"); } catch (e) { t2 = e.message; }
  check("③-2 道具类别非法抛错", t2.includes("类别"), t2);
  let t3 = ""; try { parsePropsPlain("@@道具\n名字: 某物\n类别: prop\n出图: 也许"); } catch (e) { t3 = e.message; }
  check("③-3 道具出图非法抛错", t3.includes("出图"), t3);

  hr("④ 没有内容块 → 如实抛错");
  let t4 = ""; try { parseScenesPlain("这里只有一段自由文字"); } catch (e) { t4 = e.message; }
  check("④-1 场景无块抛错", t4.includes("@@场景"), t4);
  let t5 = ""; try { parsePropsPlain("这里只有一段自由文字"); } catch (e) { t5 = e.message; }
  check("④-2 道具无块抛错", t5.includes("@@道具"), t5);

  hr("⑤ 注册表：两个 agent 已声明、提示词文件真的存在");
  for (const role of ["scenes", "props"]) {
    const spec = SUB_AGENTS[role] || {};
    check(`⑤-1 ${role} plain 走内容块`, spec.plain === role, String(spec.plain));
    check(`⑤-2 ${role} 声明了 twoStep（含 plainFormat）`,
      Boolean(spec.twoStep?.contentPrompt && spec.twoStep?.structPrompt && spec.twoStep?.plainFormat), JSON.stringify(Object.keys(spec.twoStep || {})));
    for (const [k, rel] of [["内容步", spec.twoStep?.contentPrompt], ["结构步", spec.twoStep?.structPrompt]]) {
      const p = rel ? path.join(V2, "prompts", rel) : "";
      check(`⑤-3 ${role} ${k}提示词文件存在（${rel}）`, Boolean(rel) && fs.existsSync(p), p);
    }
  }

  console.log(`\n=== 「场景/道具表拆两个 agent」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main();
