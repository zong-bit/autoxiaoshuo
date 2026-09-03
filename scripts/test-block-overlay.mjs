import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import sharp from "sharp";
import { renderBlockOverlayFile, overlayColorLegend } from "../server/lib/blockingRender.js";
import { buildPositionPrompt } from "../server/lib/positionImage.js";

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "block-overlay-"));
const scenePath = path.join(tmpDir, "scene.png");
await sharp({
  create: { width: 1600, height: 900, channels: 3, background: { r: 90, g: 80, b: 70 } },
})
  .png()
  .toFile(scenePath);

const layout = {
  characters: [
    { name: "男一", x: 30, y: 78, floorX: 30, floorY: 22, floorRotation: 0, rotation: 0, pose: "standing", h: 0 },
    { name: "女一", x: 68, y: 34, floorX: 68, floorY: 66, floorRotation: 180, rotation: 180, pose: "standing", h: 0, insideDoor: true },
  ],
  anchors: [
    { name: "内间门", type: "door", x: 70, y: 70, w: 22, hTop: 22, floorX: 70, floorY: 30 },
    { name: "工作台", type: "table", x: 30, y: 70, floorX: 30, floorY: 30 },
  ],
};

const outPath = path.join(tmpDir, "block_overlay.png");
await renderBlockOverlayFile({ layout, sceneImagePath: scenePath, outputPath: outPath });
const meta = await sharp(outPath).metadata();
assert.equal(meta.format, "png", "输出应为PNG");
assert.ok(Math.abs(meta.width / meta.height - 1600 / 900) < 0.01, `画布应保持场景宽高比（实际 ${meta.width}x${meta.height}）`);
assert.ok(meta.width <= 1536, "长边应压到1536以内");
assert.ok((await fs.stat(outPath)).size > 20_000, "白膜摆位图不应是空图");

// 编辑底图模式：场景不暗化（左上角空白区域亮度应接近原场景）
const { data } = await sharp(outPath).raw().toBuffer({ resolveWithObject: true });
const sample = (x, y) => {
  const i = (y * meta.width + x) * 3;
  return (data[i] + data[i + 1] + data[i + 2]) / 3;
};
const corner = sample(30, 30);
assert.ok(corner > 75, `编辑底图场景不应暗化（左上采样亮度 ${corner.toFixed(1)}，源场景约 80）`);

const legend = overlayColorLegend(layout);
assert.match(legend, /红色人偶＝男一/, "图例应含红=男一");
assert.match(legend, /蓝色人偶＝女一/, "图例应含蓝=女一");
assert.equal(overlayColorLegend({ characters: [] }), "", "空布局图例应为空串");

const placedRefs = [
  { name: "男一", image: { label: "男一", filename: "a.png" } },
  { name: "女一", image: { label: "女一", filename: "b.png" } },
];
const sceneImage = { label: "义体铺内", filename: "s.png" };

// overlay 模式：人偶→真人替换语义
const overlayPrompt = buildPositionPrompt({
  annotated: false,
  overlay: true,
  overlayLegend: legend,
  sceneImage,
  placedRefs,
  layoutBrief: "男一在工作台前，女一在内间门里",
  layout,
});
assert.match(overlayPrompt, /第1张图是3D白膜站位示意图/, "应声明第1张图是白膜示意图");
assert.match(overlayPrompt, /把每个彩色人偶替换成真实人物/, "应指示人偶→真人替换");
assert.match(overlayPrompt, /红色人偶＝男一；蓝色人偶＝女一/, "颜色绑定应为人偶措辞");
assert.match(overlayPrompt, /严禁出现任何人偶、几何体、网格线或绘制标记/, "应禁止白膜元素残留");
assert.match(overlayPrompt, /第2张图＝男一；第3张图＝女一/, "人物参考编号从第2张起");
assert.doesNotMatch(overlayPrompt, /俯视人形轮廓简图/, "overlay 模式不应带 2D 俯视标记文案");

// 2D 标注模式不受影响
const annotatedPrompt = buildPositionPrompt({
  annotated: true,
  sceneImage,
  placedRefs,
  layoutBrief: "x",
  layout,
});
assert.match(annotatedPrompt, /俯视人形轮廓简图/, "2D 标注模式文案保留");
assert.match(annotatedPrompt, /红色标记＝男一/, "2D 标注颜色绑定为标记措辞");
assert.doesNotMatch(annotatedPrompt, /3D白膜站位示意图/, "2D 标注模式不应有白膜文案");

// 纯文字模式
const plainPrompt = buildPositionPrompt({ annotated: false, sceneImage, placedRefs, layoutBrief: "x", layout });
assert.doesNotMatch(plainPrompt, /站位标记颜色与人物对应/, "无底图不带颜色绑定");

console.log(`白膜渲染+图片编辑链路提示词测试通过：${meta.width}x${meta.height}，场景未暗化`);
await fs.rm(tmpDir, { recursive: true, force: true });
