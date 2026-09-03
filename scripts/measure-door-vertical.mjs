// 场景图门洞纵向范围测量：x 35.5-40.5% 列带内逐行暗像素占比 → 门洞上下沿
// 同时采样门洞左邻（x 28-34%，应为铺板隔墙/墙面）判断该处是否挡住内间
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE).resize(1280, 720, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;
const lum = (i) => 0.299 * data[i * ch] + 0.587 * data[i * ch + 1] + 0.114 * data[i * ch + 2];

console.log("门洞列带 x35.5-40.5% 逐行状态（暗<70 / 红光 r>g,b / 亮>130）：");
let openTop = -1;
let openBottom = -1;
for (let y = 0; y < H; y += 8) {
  let dark = 0;
  let red = 0;
  let bright = 0;
  for (let x = Math.floor(W * 0.355); x < Math.floor(W * 0.405); x++) {
    const i = y * W + x;
    const r = data[i * ch];
    const g = data[i * ch + 1];
    const b = data[i * ch + 2];
    const l = lum(i);
    if (l < 70) dark++;
    if (r > g * 1.3 && r > b * 1.3 && r > 60) red++;
    if (l > 130) bright++;
  }
  const n = Math.floor(W * 0.405) - Math.floor(W * 0.355);
  const pct = Math.round((y / H) * 100);
  const state = dark / n > 0.5 ? "暗" : red / n > 0.3 ? "红光" : bright / n > 0.5 ? "亮" : "中间调";
  if (state === "暗" || state === "红光") {
    if (openTop < 0) openTop = y;
    openBottom = y;
  }
  if (y % 40 === 0) console.log(`  y${pct}%: ${state}（暗${Math.round((dark / n) * 100)}% 红${Math.round((red / n) * 100)}% 亮${Math.round((bright / n) * 100)}%）`);
}
console.log(`\n门洞暗/红开口纵向范围: y ${Math.round((openTop / H) * 100)}% ~ ${Math.round((openBottom / H) * 100)}%`);

// 门洞左邻 x28-34% 各行的颜色（判断墙面/隔板/内间可见性）
console.log("\n门洞左邻 x28-34% 逐段状态：");
for (let y = Math.floor(H * 0.15); y < H; y += Math.floor(H * 0.05)) {
  let rs = 0, gs = 0, bs = 0, n = 0, dark = 0;
  for (let yy = y; yy < Math.min(y + Math.floor(H * 0.05), H); yy += 4) {
    for (let x = Math.floor(W * 0.28); x < Math.floor(W * 0.34); x++) {
      const i = yy * W + x;
      rs += data[i * ch]; gs += data[i * ch + 1]; bs += data[i * ch + 2]; n++;
      if (lum(i) < 70) dark++;
    }
  }
  console.log(`  y${Math.round((y / H) * 100)}~${Math.round(((y + H * 0.05) / H) * 100)}%: RGB(${Math.round(rs / n)},${Math.round(gs / n)},${Math.round(bs / n)}) 暗${Math.round((dark / n) * 100)}%`);
}

// 名义相机预测对照：门顶y39.2 门底y57.1；墙顶y35.6 墙底y57.1
console.log("\n名义相机预测: 门洞 y39.2-57.1%, 隔墙顶 y35.6%");
