// 采样拼贴图中磨刀人头顶区域像素色（拼贴 = 融合输入，决定模型看到的发色）
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/collage_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
const { data, info } = await sharp(SRC).raw().toBuffer({ resolveWithObject: true });

// v3: 磨刀人脚(34.8,60) 高730px → 头顶 y≈1536-730=806px(31.5%)，头部中心 x≈34.8%
// 头顶往下取 60-140px 的带状区（发顶）
const headTopY = Math.round((60 / 100) * H) - 730;
for (const dy of [20, 45, 70, 95, 120, 145]) {
  const y = headTopY + dy;
  const samples = [];
  for (let x = Math.round((33.0 / 100) * W); x <= Math.round((36.6 / 100) * W); x += 3) {
    const i = (y * info.width + x) * 4;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    const lum = (r + g + b) / 3;
    if (lum > 8) samples.push({ x: (x / W) * 100, r, g, b, lum });
  }
  if (samples.length) {
    const med = samples.slice().sort((a, b) => a.lum - b.lum)[Math.floor(samples.length / 2)];
    const bright = samples.filter((s) => s.lum > 120).length;
    console.log(`头顶+${dy}px (y=${((y / H) * 100).toFixed(1)}%): 中位RGB(${med.r},${med.g},${med.b}) 亮度${med.lum.toFixed(0)} 亮像素占比${((bright / samples.length) * 100).toFixed(0)}%`);
  }
}
