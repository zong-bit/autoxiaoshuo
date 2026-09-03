import assert from "node:assert/strict";
import { numericPositionCheck } from "../server/lib/positionImage.js";

const layout = {
  characters: [
    { name: "磨刀人", x: 68, y: 22, floorX: 70, floorY: 85 },
    { name: "女一", x: 35, y: 62, floorX: 30, floorY: 45 },
  ],
};

// 1. 容差内 → 通过
assert.equal(
  numericPositionCheck(layout, [
    { name: "磨刀人", x: 70, y: 18 },
    { name: "女一", x: 40, y: 55 },
  ]).ok,
  true,
  "±12 内应通过",
);

// 2. 磨刀人横向偏 20 点（应在 68 却在 88）→ 不过，feedback 指明左移
const driftX = numericPositionCheck(layout, [
  { name: "磨刀人", x: 88, y: 22 },
  { name: "女一", x: 35, y: 62 },
]);
assert.equal(driftX.ok, false, "横向偏 20 点应不通过");
assert.match(driftX.issues, /磨刀人应在画面约 68% 22% 处，画面实际约 88% 22%/);
assert.match(driftX.feedback, /向画面左移约 20 个百分点/);

// 3. 纵向偏 25 点（应在 62 却在 87，太靠下/太近）→ 不过，指明向深处移
const driftY = numericPositionCheck(layout, [
  { name: "磨刀人", x: 68, y: 22 },
  { name: "女一", x: 35, y: 87 },
]);
assert.equal(driftY.ok, false);
assert.match(driftY.feedback, /向画面深处（上方）移约 25 个百分点/);

// 4. 偏向画面上方（y 偏小）→ 指明向近处（下方）移
const driftYUp = numericPositionCheck(layout, [
  { name: "女一", x: 35, y: 30 },
]);
assert.equal(driftYUp.ok, false);
assert.match(driftYUp.feedback, /向画面近处（下方）移约 32 个百分点/);

// 5. 视觉模型没返回 positions（旧模型/漏字段）→ 跳过数值核对，不误杀
assert.equal(numericPositionCheck(layout, null).ok, true, "无 positions 不判失败");
assert.equal(numericPositionCheck(layout, []).ok, true, "空 positions 不判失败");
assert.equal(numericPositionCheck(null, [{ name: "女一", x: 80, y: 80 }]).ok, true, "无 layout 不判失败");

// 6. 人物名对不上（视觉模型认错人/漏报）→ 只核对能对上的
assert.equal(
  numericPositionCheck(layout, [{ name: "路人甲", x: 5, y: 95 }]).ok,
  true,
  "名单外估计不参与核对",
);

// 7. 非法坐标值 → 跳过
assert.equal(
  numericPositionCheck(layout, [{ name: "磨刀人", x: "abc", y: null }]).ok,
  true,
  "非法数值跳过",
);

// 8. 恰好在容差边界（±12）→ 通过
assert.equal(
  numericPositionCheck(layout, [{ name: "磨刀人", x: 80, y: 34 }]).ok,
  true,
  "边界 ±12 应通过",
);
assert.equal(
  numericPositionCheck(layout, [{ name: "磨刀人", x: 81, y: 22 }]).ok,
  false,
  "超边界 1 点应不通过",
);

console.log("数值级站位核对（numericPositionCheck）8 组用例全部通过");
