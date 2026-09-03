import assert from "node:assert";
import fs from "node:fs/promises";
import { normalizeBlockingLayout, layoutToText, blockingFingerprint } from "../server/lib/blocking.js";

const layout = normalizeBlockingLayout({
  characters: [
    { name: "宗馨薇", x: 46, y: 62, pose: "lying", headDirection: 270, lyingFace: "up", h: 0.85 },
    { name: "甲", x: 10, y: 10, height: 1.2 },
    { name: "乙", x: 20, y: 20 },
  ],
  anchors: [
    { name: "金属拆解台", x: 46, y: 70, type: "table", size: [1.8, 1.0, 0.85], rotation: 0 },
    { name: "卷帘门", x: 20, y: 15, type: "door", size: [1.6, 0.2, 2.05], rotation: 90 },
    { name: "旧床", x: 80, y: 55 },
  ],
});

const zong = layout.characters.find((c) => c.name === "宗馨薇");
assert.equal(zong.h, 0.85, "人物 h（离地高度）应保留");
assert.equal(layout.characters.find((c) => c.name === "甲").h, 1.2, "height 别名应识别为 h");
assert.equal(layout.characters.find((c) => c.name === "乙").h, undefined, "地面人物不产出 h 字段");
const hugeH = normalizeBlockingLayout({
  characters: [{ name: "丙", x: 5, y: 5, h: 99 }],
}).characters[0];
assert.equal(hugeH.h, 5, "h 应夹紧到 5 米上限");

const table = layout.anchors.find((a) => a.name === "金属拆解台");
assert.equal(table.type, "table", "锚点 type 应保留");
assert.deepEqual(table.size, [1.8, 1.0, 0.85], "锚点 size 应保留");
assert.equal(table.rotation, 0, "锚点 rotation 应保留");

const door = layout.anchors.find((a) => a.name === "卷帘门");
assert.equal(door.rotation, 90, "卷帘门朝向应保留");

const bed = layout.anchors.find((a) => a.name === "旧床");
assert.equal(bed.type, undefined, "无 type 的旧锚点不应凭空造字段");
assert.equal(bed.size, undefined, "无 size 的旧锚点不应凭空造字段");

const bad = normalizeBlockingLayout({
  characters: [{ name: "甲", x: 10, y: 10 }],
  anchors: [
    { name: "怪东西", x: 10, y: 10, type: "ufo", size: [999, -5, "x"], rotation: "abc" },
    { name: "超大台", x: 20, y: 20, type: "table", size: [999, -5, 3] },
  ],
});
const weird = bad.anchors.find((a) => a.name === "怪东西");
assert.equal(weird.type, "ufo", "未知 type 原样保留由前端兜底");
assert.equal(weird.size, undefined, "含非数字的 size 数组应整组丢弃");
assert.equal(weird.rotation, undefined, "非数字 rotation 应丢弃");
const huge = bad.anchors.find((a) => a.name === "超大台");
assert.deepEqual(huge.size, [10, 0.1, 3], "合法数字的 size 应夹紧到范围");

const fp1 = blockingFingerprint(layout, "s1");
const noElevation = JSON.parse(JSON.stringify(layout));
noElevation.characters.forEach((c) => { delete c.h; });
assert.notEqual(
  blockingFingerprint(noElevation, "s1"),
  fp1,
  "人物离地高度变化应改变指纹（触发重合成）",
);
const noSize = JSON.parse(JSON.stringify(layout));
noSize.anchors.forEach((a) => { delete a.type; delete a.size; delete a.rotation; });
assert.equal(
  blockingFingerprint(noSize, "s1"),
  fp1,
  "锚点形态字段不应影响指纹（只看 name/x/y），避免旧任务无谓重合成",
);

const text = layoutToText(layout);
assert.match(text, /离地约 0\.85 米/, "布局文本应带离地高度");
assert.doesNotMatch(layoutToText(noElevation), /离地约/, "地面人物文本不带离地描述");
assert.match(text, /金属拆解台在画面约 46% 70% 处（约 1.8米宽×1米深×0.85米高）/, "布局文本应带真实尺寸");
assert.doesNotMatch(
  layoutToText(noSize),
  /米宽/,
  "无尺寸锚点文本不带尺寸（旧数据兼容）",
);

const positionSource = await fs.readFile(new URL("../server/lib/positionImage.js", import.meta.url), "utf8");
assert.match(positionSource, /type 从 table/, "LLM 布局提示词应要求锚点 type");
assert.match(positionSource, /size 为 \[宽,深,高\] 米/, "LLM 布局提示词应要求锚点真实尺寸");
assert.match(positionSource, /3D 白膜/, "LLM 布局提示词应说明用途含 3D 渲染");
assert.match(positionSource, /sceneImagePath/, "describeOpeningLayout 应接收场景底图路径（视觉布局链路接线）");
assert.match(positionSource, /场景底图（空景，无人物）/, "应存在以场景底图为事实源的视觉布局提示词");

console.log("锚点 3D 形态回归测试全部通过（type/size/rotation 保留·夹紧·指纹不变·文本带尺寸·LLM 提示词·视觉布局接线）");
