// 采样 turnaround back 视图头部区域的实际头发颜色
import sharp from "sharp";

const IMG = "W:/data/generated/test-affine/turnaround_back_head.png";
const { data, info } = await sharp(IMG).removeAlpha().raw().toBuffer({ resolveWithObject: true });
console.log(`turnaround_back_head ${info.width}x${info.height}`);
const px = (xPct, yPct) => {
  const x = Math.round((xPct / 100) * info.width);
  const y = Math.round((yPct / 100) * info.height);
  const p = (y * info.width + x) * 3;
  return [data[p], data[p + 1], data[p + 2]];
};

console.log("\n-- 头部区域亮度网格（x 20-80%, y 5-35%）--");
for (let y = 5; y <= 35; y += 3) {
  const row = [];
  for (let x = 25; x <= 75; x += 5) {
    const [r, g, b] = px(x, y);
    const lum = Math.round((r + g + b) / 3);
    row.push(`${x},${y}:${lum}`);
  }
  console.log(row.join(" "));
}

console.log("\n-- 顶部 3 行的全宽亮度分布（找头发顶与背景分界）--");
for (let y = 2; y <= 14; y += 2) {
  let bright = 0;
  let dark = 0;
  let mid = 0;
  for (let x = 0; x < 100; x += 1) {
    const [r, g, b] = px(x, y);
    const lum = (r + g + b) / 3;
    if (lum > 150) bright++;
    else if (lum < 60) dark++;
    else mid++;
  }
  console.log(`y=${y}% 亮(>150)=${bright} 中=${mid} 暗(<60)=${dark}`);
}
