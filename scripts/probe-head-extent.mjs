// 定位磨刀人抠图头部幸存像素的逐行 x 范围（画发块用）
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/cutout_back_debug.png";
const { data, info } = await sharp(SRC).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const w = info.width, h = info.height;

for (let y = Math.round(h * 0.0); y < Math.round(h * 0.18); y += Math.round(h * 0.008)) {
  let minX = -1, maxX = -1, n = 0, lumSum = 0;
  for (let x = 0; x < w; x++) {
    const i = (y * w + x) * 4;
    if (data[i + 3] > 40) {
      if (minX < 0) minX = x;
      maxX = x;
      n++;
      lumSum += (data[i] + data[i + 1] + data[i + 2]) / 3;
    }
  }
  if (n > 3) {
    console.log(`y=${((y / h) * 100).toFixed(1)}%: x ${((minX / w) * 100).toFixed(0)}%-${((maxX / w) * 100).toFixed(0)}% (${n}px) 均亮${(lumSum / n).toFixed(0)}`);
  } else {
    console.log(`y=${((y / h) * 100).toFixed(1)}%: 无`);
  }
}
