import assert from "node:assert";
import { buildPositionPrompt } from "../server/lib/positionImage.js";

const layout = {
  characters: [
    { name: "宗馨薇", x: 46, y: 62, rotation: 0, pose: "lying", headDirection: 90, lyingFace: "up", depth: "midground", refLabel: "宗馨薇" },
  ],
  anchors: [{ name: "拆解台", x: 46, y: 70 }],
};
const placedRefs = [
  { name: "宗馨薇", image: { label: "宗馨薇", filename: "a.png" } },
];
const sceneImage = { label: "黑市义体铺内", filename: "s.png" };

const annotated = buildPositionPrompt({ annotated: true, sceneImage, placedRefs, layoutBrief: "宗馨薇仰卧在拆解台", layout });
assert.match(annotated, /俯视人形轮廓/, "标注版提示词应描述新人形标记");
assert.match(annotated, /圆头一端是头部所在方向/, "应说明圆头端=头方向");
assert.match(annotated, /橙色小标记指示面部朝向/, "应说明橙色面标");
assert.doesNotMatch(annotated, /标记是椭圆\+箭头|实心圆端＝头部所在端/, "不得残留旧标记定义描述");
assert.match(annotated, /无关的活人形象[^。]*成品中必须移除/, "应要求清理底图无关活人");
assert.match(annotated, /义体\/人体模型\/假人\/尸体等静物道具[^。]*保持原样/, "义体等场景固有道具不得误删");
assert.match(annotated, /活的出场人物有且仅有 1 个/, "人数硬约束应在");
assert.match(annotated, /红色标记＝宗馨薇|标记＝宗馨薇/, "颜色绑定应在");

const noAnnotated = buildPositionPrompt({ annotated: false, sceneImage, placedRefs, layoutBrief: "x", layout });
assert.doesNotMatch(noAnnotated, /俯视人形轮廓/, "无标注版不应描述标记");
assert.match(noAnnotated, /无关的活人形象[^。]*成品中必须移除/, "无标注版也应清理底图无关活人");

console.log("位置图合成提示词回归测试全部通过（人形标记描述/底图清理/颜色绑定/旧描述清除）");
