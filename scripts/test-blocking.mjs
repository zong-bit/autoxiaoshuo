import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import sharp from "sharp";
import {
  normalizeBlockingLayout,
  blockingFingerprint,
  layoutToText,
  renderAnnotatedBase,
} from "../server/lib/blocking.js";

const layout = normalizeBlockingLayout(
  {
    characters: [
      { name: "女一", x: 30, y: 55, rotation: 90, pose: "坐", depth: "近处", refLabel: "女主参考图" },
      { name: "男一", x: 68, y: 60, rotation: 270, pose: "站", depth: "远处", refLabel: "男主参考图" },
      { name: "女一", x: 50, y: 50 },
    ],
    anchors: [{ name: "红酒杯", x: 50, y: 45 }],
  },
  ["女一", "男一", "路人甲"],
);

assert.equal(layout.characters.length, 2, "重复人物应被去重");
assert.equal(layout.characters[0].pose, "sitting", "中文姿势应归一化");
assert.equal(layout.characters[0].depth, "foreground", "中文深度应归一化");
assert.deepEqual(layout.missing, ["路人甲"], "缺席人物应被列出");

const fingerprint = blockingFingerprint(layout, "scene-1");
assert.match(fingerprint, /^[0-9a-f]{12}$/, "指纹应为12位hex");
assert.equal(blockingFingerprint(layout, "scene-1"), fingerprint, "相同布局指纹应稳定");
assert.notEqual(blockingFingerprint(layout, "scene-2"), fingerprint, "场景图变化指纹应变化");
layout.characters[0].x = 40;
assert.notEqual(blockingFingerprint(layout, "scene-1"), fingerprint, "位置变化指纹应变化");
layout.characters[0].x = 30;

const text = layoutToText(layout);
assert.ok(text.includes("女一"), "文本应包含人物名");
assert.ok(text.includes("坐姿"), "文本应包含坐姿");
assert.ok(text.includes("红酒杯"), "文本应包含参照物");

assert.equal(normalizeBlockingLayout(null), null, "空输入应返回null");
assert.equal(normalizeBlockingLayout({ characters: [] }), null, "空人物列表应返回null");
assert.equal(normalizeBlockingLayout({ characters: [{ name: " " }] }), null, "纯空白名应返回null");

const lyingLayout = normalizeBlockingLayout({
  characters: [
    { name: "女一", x: 46, y: 62, rotation: 270, pose: "lying", headDirection: 270, lyingFace: "up", depth: "midground" },
  ],
  anchors: [{ name: "拆解台", x: 46, y: 70 }],
});
assert.equal(lyingLayout.characters[0].headDirection, 270, "躺姿应保留头向");
assert.equal(lyingLayout.characters[0].lyingFace, "up", "躺姿应保留面向");

const legacyLying = normalizeBlockingLayout({
  characters: [{ name: "女一", x: 46, y: 62, rotation: 90, pose: "lying" }],
});
assert.equal(legacyLying.characters[0].headDirection, 90, "旧数据无头向应沿用rotation");
assert.equal(legacyLying.characters[0].lyingFace, "up", "旧数据无面向应默认仰卧");

const proneLying = normalizeBlockingLayout({
  characters: [{ name: "女一", x: 50, y: 60, pose: "躺", headDirection: 0, lyingFace: "俯卧" }],
});
assert.equal(proneLying.characters[0].lyingFace, "down", "中文面向应归一化为俯卧");

const lyingText = layoutToText(lyingLayout);
assert.ok(lyingText.includes("仰卧"), "躺姿文本应包含仰卧");
assert.ok(lyingText.includes("头朝画面左侧"), "躺姿文本应包含头向");

const standing = normalizeBlockingLayout({
  characters: [{ name: "男一", x: 50, y: 50, rotation: 90, pose: "standing" }],
});
assert.equal(standing.characters[0].headDirection, null, "站姿不应有头向");

const fp1 = blockingFingerprint(lyingLayout, "s1");
lyingLayout.characters[0].lyingFace = "down";
assert.notEqual(blockingFingerprint(lyingLayout, "s1"), fp1, "面向变化指纹应变化");
lyingLayout.characters[0].lyingFace = "up";
lyingLayout.characters[0].headDirection = 180;
assert.notEqual(blockingFingerprint(lyingLayout, "s1"), fp1, "头向变化指纹应变化");
lyingLayout.characters[0].headDirection = 270;

const tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "blocking-"));
const scenePath = path.join(tempDir, "scene.png");
await sharp({
  create: { width: 1280, height: 720, channels: 3, background: { r: 40, g: 60, b: 80 } },
})
  .png()
  .toFile(scenePath);

const outputPath = path.join(tempDir, "annotated.png");
await renderAnnotatedBase({ scenePath, layout, outputPath });
const stats = await fs.stat(outputPath);
assert.ok(stats.size > 1000, "标注底图应生成有效PNG");
const meta = await sharp(outputPath).metadata();
assert.ok(meta.width > 0, "标注底图应可读");

const lyingOutput = path.join(tempDir, "annotated-lying.png");
await renderAnnotatedBase({ scenePath, layout: lyingLayout, outputPath: lyingOutput });
const lyingStats = await fs.stat(lyingOutput);
assert.ok(lyingStats.size > 1000, "躺姿标注底图应生成有效PNG");

await fs.rm(tempDir, { recursive: true, force: true });
console.log("blocking.js 冒烟测试全部通过");
