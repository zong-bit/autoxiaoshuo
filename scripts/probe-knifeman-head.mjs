// 探查磨刀人抠图头部：alpha/亮度/行背景 —— 修正二值化阈值用
import sharp from "sharp";

const CUTOUT = "W:/data/generated/test-affine/cutout_knifeman.png";
const { data, info } = await sharp(CUTOUT).raw().toBuffer({ resolveWithObject: true });
const w = info.width;
const h = info.height;
const ch = info.channels;
console.log(`抠图 ${w}x${h} ch=${ch}`);

const rowEdgeBg = (y) => {
  const edge = Math.max(2, Math.round(w * 0.08));
  let r = 0, g = 0, b = 0, n = 0;
  for (const x of [...Array(edge).keys(), ...Array(edge).keys().map((i) => w - 1 - i)]) {
    const i = (y * w + x) * ch;
    r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
  }
  return { r: r / n, g: g / n, b: b / n };
};

// 每 100 行统计：alpha>0 数、alpha>=160 数、alpha 40-159 数、前景最大亮度、行背景亮度
console.log("行段 | a>0 | a>=160 | 40<=a<160 | 前景max亮度 | 行bg亮度");
for (let y = 0; y < h; y += 100) {
  let a0 = 0, a160 = 0, a40 = 0, maxLum = 0;
  for (let yy = y; yy < Math.min(y + 100, h); yy++) {
    for (let x = 0; x < w; x++) {
      const p = (yy * w + x) * ch;
      const a = data[p + 3];
      if (a > 0) {
        a0++;
        const lum = (data[p] + data[p + 1] + data[p + 2]) / 3;
        if (lum > maxLum) maxLum = lum;
      }
      if (a >= 160) a160++;
      else if (a >= 40) a40++;
    }
  }
  const bg = rowEdgeBg(y);
  console.log(
    `${String(y).padStart(4)}-${String(y + 99).padStart(4)} | ${a0} | ${a160} | ${a40} | ${maxLum.toFixed(0)} | ${((bg.r + bg.g + bg.b) / 3).toFixed(0)}`,
  );
}

// 头部区域细查（找最宽覆盖行的 x 范围 + alpha 分布）
let bestY = 0, bestCov = 0;
for (let y = 0; y < 600; y++) {
  let cov = 0;
  for (let x = 0; x < w; x++) if (data[(y * w + x) * ch + 3] > 40) cov++;
  if (cov > bestCov) { bestCov = cov; bestY = y; }
}
console.log(`\n头部最宽覆盖行 y=${bestY} 宽度=${bestCov}`);
const y = bestY;
const xs = [];
for (let x = 0; x < w; x++) {
  const p = (y * w + x) * ch;
  if (data[p + 3] > 0) xs.push({ x, a: data[p + 3], lum: ((data[p] + data[p + 1] + data[p + 2]) / 3).toFixed(0) });
}
console.log(`该行 alpha>0 像素 ${xs.length} 个，x范围 ${xs[0]?.x}~${xs[xs.length - 1]?.x}`);
console.log("采样(每5个):", xs.filter((_, i) => i % 5 === 0).map((s) => `x${s.x}:a${s.a},l${s.lum}`).join(" | "));
