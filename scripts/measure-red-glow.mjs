// 场景图像素级检测：内间暗红辉光区域（内间透红光）+ 暗带，交叉验证开口位置
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE).resize(1280, 720, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

// 暗红：r 明显大于 g/b 且亮度低（内间红光）
const isDarkRed = (i) => {
  const r = data[i * ch];
  const g = data[i * ch + 1];
  const b = data[i * ch + 2];
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  return r > g + 12 && r > b + 12 && lum < 75 && lum > 8;
};
const isDark = (i) => 0.299 * data[i * ch] + 0.587 * data[i * ch + 1] + 0.114 * data[i * ch + 2] < 70;

// 上半画面（y 15-65%，开口所在高度带）各列暗红/暗占比
const y0 = Math.floor(H * 0.15);
const y1 = Math.floor(H * 0.65);
const rowsOut = [];
for (let b = 0; b < 20; b++) {
  const xs = Math.floor(W * (b / 20));
  const xe = Math.floor(W * ((b + 1) / 20));
  let red = 0;
  let dark = 0;
  for (let x = xs; x < xe; x++) {
    for (let y = y0; y < y1; y++) {
      const i = y * W + x;
      if (isDarkRed(i)) red++;
      if (isDark(i)) dark++;
    }
  }
  const n = (xe - xs) * (y1 - y0);
  rowsOut.push(`x${b * 5}~${b * 5 + 5}%: 暗红${Math.round((red / n) * 100)}% 暗${Math.round((dark / n) * 100)}%`);
}
console.log("上半画面（y15-65%）各列占比：");
console.log(rowsOut.join("\n"));

// 暗红区域的行分布（在暗红最浓的列带内）
let bestRed = 0;
let bestBand = [0, 0];
for (let b = 0; b < 20; b++) {
  const xs = Math.floor(W * (b / 20));
  const xe = Math.floor(W * ((b + 1) / 20));
  let red = 0;
  for (let x = xs; x < xe; x++) for (let y = y0; y < y1; y++) if (isDarkRed(y * W + x)) red++;
  if (red > bestRed) {
    bestRed = red;
    bestBand = [b * 5, b * 5 + 5];
  }
}
console.log(`\n暗红最浓列带: x ${bestBand[0]}~${bestBand[1]}%`);
const [bx0, bx1] = [Math.floor((bestBand[0] / 100) * W), Math.floor((bestBand[1] / 100) * W)];
console.log("该列带内暗红像素的行分布（5%步长）：");
for (let yb = 0; yb < 100; yb += 5) {
  let red = 0;
  for (let y = Math.floor((yb / 100) * H); y < Math.floor(((yb + 5) / 100) * H); y++) {
    for (let x = bx0; x < bx1; x++) if (isDarkRed(y * W + x)) red++;
  }
  const n = Math.max(1, (bx1 - bx0) * Math.floor(H * 0.05));
  if (red / n > 0.08) console.log(`  y ${yb}~${yb + 5}%: ${Math.round((red / n) * 100)}%`);
}
