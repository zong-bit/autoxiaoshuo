import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import sharp from "sharp";
import { renderAnnotatedBase, markerColorName } from "../server/lib/blocking.js";

const layout = {
  characters: [
    { name: "宗馨薇", x: 46, y: 62, rotation: 180, pose: "lying", headDirection: 180, lyingFace: "up", depth: "midground" },
  ],
  anchors: [
    { name: "金属拆解台面", x: 46, y: 70 },
    { name: "车间背景墙", x: 50, y: 12 },
  ],
};

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "annot-"));
const scenePath = path.join(tempDir, "scene.png");
await sharp({ create: { width: 1280, height: 720, channels: 3, background: { r: 40, g: 60, b: 80 } } })
  .png()
  .toFile(scenePath);

const full = path.join(tempDir, "full.png");
await renderAnnotatedBase({ scenePath, layout, outputPath: full });
const minimal = path.join(tempDir, "minimal.png");
await renderAnnotatedBase({ scenePath, layout, outputPath: minimal, minimal: true });

assert.ok(await fs.stat(full), "完整标注应渲染成功");
assert.ok(await fs.stat(minimal), "最小标注应渲染成功");

const { data: fullData } = await sharp(full).raw().toBuffer({ resolveWithObject: true });
const { data: minData } = await sharp(minimal).raw().toBuffer({ resolveWithObject: true });
const redCount = (data) => {
  let count = 0;
  for (let i = 0; i < data.length; i += 3) {
    if (data[i] > 180 && data[i + 1] < 110 && data[i + 2] < 110) count += 1;
  }
  return count;
};
const whiteCount = (data) => {
  let count = 0;
  for (let i = 0; i < data.length; i += 3) {
    if (data[i] > 200 && data[i + 1] > 200 && data[i + 2] > 200) count += 1;
  }
  return count;
};

assert.ok(redCount(minData) > 500, "最小标注仍应保留人物胶囊标记（红色）");
assert.equal(whiteCount(minData), 0, "最小标注不应有任何白色像素（无参照物虚线框/文字/头字标签）");
assert.ok(whiteCount(fullData) > 500, "完整标注应包含白色文字与虚线框");

assert.equal(markerColorName(0), "红色");
assert.equal(markerColorName(1), "蓝色");
assert.equal(markerColorName(5), "红色");

console.log("位置图标注 minimal 模式回归测试全部通过");
