// 采样名义相机预测的拆解台顶面区域（x45-59%, y58-68%）与周边，判断台面实际位置
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE).resize(1280, 720, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

const region = (name, x0, x1, y0, y1) => {
  let rs = 0;
  let gs = 0;
  let bs = 0;
  let n = 0;
  let bright = 0;
  let lowsat = 0;
  for (let y = Math.floor(H * y0); y < Math.floor(H * y1); y++) {
    for (let x = Math.floor(W * x0); x < Math.floor(W * x1); x++) {
      const i = y * W + x;
      const r = data[i * ch];
      const g = data[i * ch + 1];
      const b = data[i * ch + 2];
      rs += r;
      gs += g;
      bs += b;
      n++;
      const lum = 0.299 * r + 0.587 * g + 0.114 * b;
      const sat = Math.max(r, g, b) - Math.min(r, g, b);
      if (lum > 130) bright++;
      if (sat < 40) lowsat++;
    }
  }
  console.log(
    `${name}: RGB(${Math.round(rs / n)},${Math.round(gs / n)},${Math.round(bs / n)}) 亮度高${Math.round((bright / n) * 100)}% 低饱和${Math.round((lowsat / n) * 100)}%`,
  );
};

region("预测台面(x45-59,y58-68)", 0.45, 0.59, 0.58, 0.68);
region("预测台面上方(y50-58)", 0.45, 0.59, 0.5, 0.58);
region("预测台面下方(y68-76)", 0.45, 0.59, 0.68, 0.76);
region("中央全段(y40-90)", 0.4, 0.65, 0.4, 0.9);

// 逐行亮度剖面（x 45-59% 平均）找台面横带
console.log("\n行亮度剖面（x45-59%平均亮度，5%步长）：");
for (let y0 = 0.35; y0 < 0.95; y0 += 0.05) {
  let sum = 0;
  let n = 0;
  for (let y = Math.floor(H * y0); y < Math.floor(H * (y0 + 0.05)); y++) {
    for (let x = Math.floor(W * 0.45); x < Math.floor(W * 0.59); x++) {
      const i = y * W + x;
      sum += 0.299 * data[i * ch] + 0.587 * data[i * ch + 1] + 0.114 * data[i * ch + 2];
      n++;
    }
  }
  console.log(`  y ${Math.round(y0 * 100)}~${Math.round((y0 + 0.05) * 100)}%: ${Math.round(sum / n)}`);
}
