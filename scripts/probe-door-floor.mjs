// 采样场景图门洞内部区域：按行统计像素亮度/红色度，找内室地板与后墙的分界
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
const { data, info } = await sharp(SRC).raw().toBuffer({ resolveWithObject: true });

const inQuad = (x, y) => {
  // 门洞四边形 bl(22,66) br(36,62) tr(35,24) tl(24,18)，用左右边线性插值
  const px = (x / 100) * W;
  const py = (y / 100) * H;
  if (py < ((18 + (24 - 18)) * H) / 100 / 1) { /* noop */ }
  // 左边: tl(24,18)→bl(22,66)；右边: tr(35,24)→br(36,62)
  const t = (y - 18) / (66 - 18);
  const lx = 24 + t * (22 - 24);
  const rightT = (y - 24) / (62 - 24);
  const rx = 35 + rightT * (36 - 35);
  return px >= (lx / 100) * W && px <= (rx / 100) * W && y >= 18 && y <= 66;
};

for (let y = 20; y <= 64; y += 2) {
  const t = (y - 18) / (66 - 18);
  const lx = 24 + t * (22 - 24);
  const rt = (y - 24) / (62 - 24);
  const rx = 35 + rt * (36 - 35);
  const x0 = Math.round((lx + 0.5) * W / 100);
  const x1 = Math.round((rx - 0.5) * W / 100);
  let n = 0, rSum = 0, lumSum = 0;
  for (let x = x0; x <= x1; x += 4) {
    const i = (Math.round((y / 100) * H) * info.width + x) * 4;
    if (i + 2 >= data.length) continue;
    const r = data[i], g = data[i + 1], b = data[i + 2];
    rSum += r;
    lumSum += (r + g + b) / 3;
    n++;
  }
  if (n) console.log(`y=${y}%: 均R=${(rSum / n).toFixed(0)} 均亮度=${(lumSum / n).toFixed(0)} 采样${n}`);
}
