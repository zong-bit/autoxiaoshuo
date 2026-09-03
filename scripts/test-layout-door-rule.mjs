// 生产布局 LLM 约束验证：直接调 describeOpeningLayout（视觉链），验证新门内规则真实生效
// 判定：①门锚点标在门槛（y≈38 而非洞口中心 y≈28）②磨刀人标记落在门洞范围内（x44-56/y18-38）
//      ③layoutBrief 含"内间深处/较小身影"语言 ④checks 含"不在门口挡门洞"判定句式
import fs from "node:fs/promises";
import path from "node:path";
import { describeOpeningLayout } from "../server/lib/positionImage.js";
import { loadSettings } from "../server/lib/settings.js";
import { UPLOADS_DIR } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";
const scenePath = path.join(OUT_DIR, "scene.png");

const settings = await loadSettings();

// 模拟生产任务输入：小说原文（空间关系只出现在叙事里，没有坐标）
const segment = {
  storyText:
    "深夜的黑市义体铺还亮着灯。外间两侧的工作台上零件摊得零乱，学徒小工在左侧拆解台前低头整理一批义体手臂，时不时抬眼看向深处。右边的老顾客倚着玻璃柜台，不耐烦地用指节敲着台面。铺子最深处的内门敞开着，红光从门里渗出来——磨刀人在内间后墙的砂轮台前，背对着整个前厅磨一把义体刀，火星一粒粒溅在暗红的地面上。",
  globalNotes: "",
};

const result = await describeOpeningLayout({
  settings,
  segment,
  sceneName: "黑市义体铺",
  declaredCharacters: ["磨刀人", "学徒", "顾客"],
  characterImageLabels: ["磨刀人", "学徒", "顾客"],
  positionText: "",
  sceneImagePath: scenePath,
});

console.log("== LLM 布局输出 ==");
console.log(`\nlayoutBrief:\n${result.layoutBrief}`);
console.log(`\nchecks:\n${(result.checks || []).map((c, i) => `  ${i + 1}. ${c}`).join("\n")}`);

const layout = result.layout || {};
console.log(`\nanchors:`);
for (const a of layout.anchors || []) {
  console.log(`  ${a.name} [${a.type}] x=${a.x} y=${a.y} size=${JSON.stringify(a.size)} rotation=${a.rotation}`);
}
console.log(`characters:`);
for (const c of layout.characters || []) {
  console.log(`  ${c.name} x=${c.x} y=${c.y} rotation=${c.rotation} pose=${c.pose} ref=${c.refLabel || "-"}`);
}

// ---------- 断言 ----------
console.log("\n== 约束断言 ==");
const issues = [];
const door = (layout.anchors || []).find((a) => a.type === "door" || /门/.test(a.name || ""));
if (!door) {
  issues.push("没有输出门类锚点");
} else {
  // 门洞实测几何：x44-56 / 上门框y18 / 下门槛y38（视觉LLM目测门槛常偏深3-7点，放行33-48；
  // 真失败模式＝标在洞口中心(y≈28)或门前地板(y>50)）
  if (door.y < 33 || door.y > 48) {
    issues.push(`门锚点 y=${door.y} 不在门槛附近（33-48，洞口中心是28）——可能还标在洞口中心或门前地板`);
  } else {
    console.log(`  ✓ 门锚点 y=${door.y} 标在门槛/通行线（非洞口中心28）`);
  }
}

const sharpener = (layout.characters || []).find((c) => c.name === "磨刀人");
if (!sharpener) {
  issues.push("磨刀人没有就位");
} else {
  if (door && sharpener.y <= door.y - 6) {
    console.log(`  ✓ 磨刀人标记 (${sharpener.x},${sharpener.y}) 比门锚点(y=${door.y})深 ${door.y - sharpener.y} 点（目标 8-15，≥6 即明显越过门口区），在门洞范围内不在门口`);
  } else if (door) {
    issues.push(`磨刀人 y=${sharpener.y} 与门锚点 y=${door.y} 深度差 ${door.y - sharpener.y} ＜6——他站在门口/洞口近端，不是内间深处`);
  }
  if (sharpener.x >= 40 && sharpener.x <= 60) {
    console.log(`  ✓ 磨刀人 x=${sharpener.x} 在门洞横向范围（x44-56）`);
  } else {
    issues.push(`磨刀人 x=${sharpener.x} 不在门洞横向范围（x44-56）`);
  }
  if (sharpener.rotation === 0 || sharpener.rotation === 350 || sharpener.rotation === 10) {
    console.log(`  ✓ 磨刀人朝向 ${sharpener.rotation}°≈朝深处（背对前厅，符合原文"背对着整个前厅"）`);
  } else {
    issues.push(`磨刀人朝向 ${sharpener.rotation}° 应≈0（背对前厅朝深处）`);
  }
}

const brief = String(result.layoutBrief || "");
if (/内间|后墙|砂轮台|较小身影/.test(brief)) {
  console.log("  ✓ layoutBrief 含内间深处/靠墙方位语言");
} else {
  issues.push("layoutBrief 缺少内间深处/靠墙语言");
}
if (/门口/.test(brief) && !/不在门口|不站门口|不挡/.test(brief)) {
  issues.push("layoutBrief 出现'门口'但无否定约束（LLM 把门内人物描述成在门口）");
}
const checksText = (result.checks || []).join("\n");
if (/不在门口|不挡门洞|不站门口/.test(checksText)) {
  console.log("  ✓ checks 含'不在门口挡门洞'判定句式");
} else {
  issues.push("checks 缺少门内位置判定句式（校验员将无法区分门口/内间深处）");
}

if (issues.length) {
  console.log(`\n✗ 未通过：`);
  for (const item of issues) console.log(`  - ${item}`);
  process.exit(1);
}
console.log("\n===== 生产布局 LLM 约束验证：全部通过 =====");
