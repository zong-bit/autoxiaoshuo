// 采样 debug 抠图头部区域：alpha 分布与 RGB（判断灰发是否被抠掉/半透明）
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/cutout_back_debug.png";
const img = sharp(SRC);
const meta = await img.metadata();
console.log("cutout", meta.width, meta.height, "channels", meta.channels);
const { data, info } = await img.ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const w = info.width;
const h = info.height;

// 头部区域：顶部 2-14% 高度、中间 30-70% 宽
let stats = { opaque: 0, semi: 0, transparent: 0, lumSum: 0, lumN: 0 };
for (let y = Math.round(h * 0.02); y < Math.round(h * 0.14); y += 2) {
  for (let x = Math.round(w * 0.3); x < Math.round(w * 0.7); x += 2) {
    const i = (y * w + x) * 4;
    const a = data[i + 3];
    if (a > 200) {
      stats.opaque++;
      stats.lumSum += (data[i] + data[i + 1] + data[i + 2]) / 3;
      stats.lumN++;
    } else if (a > 30) stats.semi++;
    else stats.transparent++;
  }
}
console.log(`头部采样: 不透明 ${stats.opaque} 半透明 ${stats.semi} 透明 ${stats.transparent}`);
if (stats.lumN) console.log(`不透明区平均亮度: ${(stats.lumSum / stats.lumN).toFixed(0)}`);

// 逐行 alpha 覆盖率（头部 0-16% 高度）
for (let y = Math.round(h * 0.0); y < Math.round(h * 0.16); y += Math.round(h * 0.01)) {
  let op = 0, semi = 0, n = 0, lum = 0, ln = 0;
  for (let x = 0; x < w; x += 2) {
    const i = (y * w + x) * 4;
    n++;
    if (data[i + 3] > 200) { op++; lum += (data[i] + data[i + 1] + data[i + 2]) / 3; ln++; }
    else if (data[i + 3] > 30) semi++;
  }
  console.log(`y=${((y / h) * 100).toFixed(0)}%: 不透明${((op / n) * 100).toFixed(0)}% 半透明${((semi / n) * 100).toFixed(0)}%${ln ? ` 均亮度${(lum / ln).toFixed(0)}` : ""}`);
}
