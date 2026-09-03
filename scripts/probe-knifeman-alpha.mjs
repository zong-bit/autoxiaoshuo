// 磨刀人抠图 alpha 量化：确认"身体半透明"根源（软 alpha 区域）
import sharp from "sharp";

const CUTOUT = "W:/data/generated/test-affine/cutout_knifeman.png";

// 按成品同尺寸缩放（高 755px）
const resized = await sharp(CUTOUT).resize({ height: 755 }).png().toBuffer();
const { data, info } = await sharp(resized).raw().toBuffer({ resolveWithObject: true });
const w = info.width;
const h = info.height;
console.log(`缩放后 ${w}x${h} channels=${info.channels}`);

const buckets = { "0": 0, "1-95": 0, "96-159": 0, "160-224": 0, "225-254": 0, "255": 0 };
let nonZero = 0;
let semi = 0;
for (let i = 3; i < data.length; i += 4) {
  const a = data[i];
  if (a === 0) buckets["0"]++;
  else if (a <= 95) buckets["1-95"]++;
  else if (a <= 159) buckets["96-159"]++;
  else if (a <= 224) buckets["160-224"]++;
  else if (a <= 254) buckets["225-254"]++;
  else buckets["255"]++;
  if (a > 0) {
    nonZero++;
    if (a < 255) semi++;
  }
}
console.log("alpha 分布:", JSON.stringify(buckets));
console.log(
  `非零像素 ${nonZero}，其中半透明(alpha<255) ${semi} = ${(semi / nonZero * 100).toFixed(1)}%`,
);

// 半透明像素的空间分布（按行高度分带）
const bands = new Array(10).fill(0);
const bandTotals = new Array(10).fill(0);
for (let y = 0; y < h; y++) {
  const band = Math.min(9, Math.floor((y / h) * 10));
  for (let x = 0; x < w; x++) {
    const a = data[(y * w + x) * 4 + 3];
    if (a > 0) {
      bandTotals[band]++;
      if (a < 255) bands[band]++;
    }
  }
}
console.log("身体高度带(头顶→脚) 半透明占比:");
bands.forEach((b, i) => {
  if (bandTotals[i] > 0)
    console.log(`  带${i} (y ${(i * 10)}-${(i + 1) * 10}%): ${b}/${bandTotals[i]} = ${(b / bandTotals[i] * 100).toFixed(1)}%`);
});

// 躯干中心采样（y=40-60%带的中央列）看典型 alpha 值
const midX = Math.round(w / 2);
for (const yPct of [15, 30, 45, 60, 75, 90]) {
  const y = Math.round((yPct / 100) * h);
  const samples = [];
  for (let dx = -3; dx <= 3; dx++) {
    const x = midX + dx;
    if (x >= 0 && x < w) samples.push(data[(y * w + x) * 4 + 3]);
  }
  console.log(`y=${yPct}% 中列 alpha: [${samples.join(",")}]`);
}
