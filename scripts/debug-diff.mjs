// 调试：为什么 diff 扫描找不到差异
import sharp from "sharp";

const FUSED = "W:/data/generated/test-affine/fused_resized_1787780257670.png";
const FINAL = "W:/data/generated/test-affine/final_collage_1787780257670.png";

for (const [label, p] of [["fused", FUSED], ["final", FINAL]]) {
  const { data, info } = await sharp(p).raw().toBuffer({ resolveWithObject: true });
  console.log(`${label}: ${info.width}x${info.height} channels=${info.channels} bufLen=${data.length}`);
  // 采样磨刀人区域中心 (x 35%, y 45%) 周围几个点
  const W = info.width, H = info.height;
  for (const [xP, yP] of [[35, 45], [34, 40], [36, 55], [35, 50], [30, 50]]) {
    const x = Math.round((xP / 100) * W), y = Math.round((yP / 100) * H);
    const i = (y * W + x) * info.channels;
    console.log(`  (${xP},${yP}) rgb=${data[i]},${data[i + 1]},${data[i + 2]} a=${data[i + 3] ?? "-"}`);
  }
}

// 全图差异统计（粗扫，步长4）
const [f, fi] = await Promise.all([
  sharp(FUSED).raw().toBuffer({ resolveWithObject: true }),
  sharp(FINAL).raw().toBuffer({ resolveWithObject: true }),
]);
const W = fi.info.width, H = fi.info.height, CH = fi.info.channels;
let diffCount = 0;
let minX = 999, maxX = -1, minY = 999, maxY = -1;
for (let y = 0; y < H; y += 4) {
  for (let x = 0; x < W; x += 4) {
    const i = (y * W + x) * CH;
    const d = Math.abs(f[i] - fi[i]) + Math.abs(f[i + 1] - fi[i + 1]) + Math.abs(f[i + 2] - fi[i + 2]);
    if (d > 60) {
      diffCount++;
      const xp = (x / W) * 100, yp = (y / H) * 100;
      minX = Math.min(minX, xp); maxX = Math.max(maxX, xp);
      minY = Math.min(minY, yp); maxY = Math.max(maxY, yp);
    }
  }
}
console.log(`\n全图差异像素(步长4): ${diffCount}，范围 x ${minX.toFixed(1)}~${maxX.toFixed(1)}% y ${minY.toFixed(1)}~${maxY.toFixed(1)}%`);
