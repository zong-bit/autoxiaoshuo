// 场景图斜视几何复核：裁剪左区（内间开口）+ 拆解台区域，并对左区做暗区列/行剖面，
// 亲手确认开口四边（不依赖任何"人工确认"标注——那份已被用户作废）。
import sharp from "sharp";

const SRC = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const OUT = "W:/data/generated/previz-multiangle";

const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
console.log(`scene image: ${W}x${H}`);

// 裁剪：左区（含开口）、中区（拆解台）、右上（右侧卧榻）
await sharp(SRC).extract({ left: 0, top: 0, width: Math.round(W * 0.42), height: Math.round(H * 0.78) })
  .png().toFile(`${OUT}/chk_left_zone.png`);
await sharp(SRC).extract({ left: Math.round(W * 0.30), top: Math.round(H * 0.5), width: Math.round(W * 0.45), height: Math.round(H * 0.5) })
  .png().toFile(`${OUT}/chk_table_zone.png`);
await sharp(SRC).extract({ left: Math.round(W * 0.62), top: 0, width: Math.round(W * 0.38), height: Math.round(H * 0.8) })
  .png().toFile(`${OUT}/chk_right_zone.png`);

// 暗区检测（左区）：逐列统计"暗像素占比"，暗=亮度<60
const { data, info } = await sharp(SRC)
  .greyscale()
  .raw()
  .toBuffer({ resolveWithObject: true });
const ch = info.channels;

// 全图按列统计暗占比（找左区开口的左右沿）
const colDark = new Float32Array(W);
const colLum = new Float32Array(W);
for (let x = 0; x < W; x++) {
  let dark = 0;
  let lumSum = 0;
  for (let y = 0; y < H; y++) {
    const v = data[y * info.width * ch + x * ch];
    lumSum += v;
    if (v < 60) dark++;
  }
  colDark[x] = dark / H;
  colLum[x] = lumSum / H;
}
const pct = (x) => ((x / W) * 100).toFixed(1);
console.log("\n== 列暗占比（全高统计, >0.55 视为开口区）==");
let run = null;
for (let x = 0; x < Math.round(W * 0.6); x++) {
  if (colDark[x] > 0.55) {
    if (run === null) run = { from: x, to: x };
    else run.to = x;
  } else if (run) {
    console.log(`暗带 x ${pct(run.from)}% ~ ${pct(run.to)}%  (宽 ${(run.to - run.from)}px)`);
    run = null;
  }
}
if (run) console.log(`暗带 x ${pct(run.from)}% ~ ${pct(run.to)}%`);

// 开口区内部按行统计（x 11~36% 假设区间），找上下沿
const x0 = Math.round(W * 0.13);
const x1 = Math.round(W * 0.33);
const rowDark = new Float32Array(H);
for (let y = 0; y < H; y++) {
  let dark = 0;
  for (let x = x0; x < x1; x++) {
    if (data[y * info.width * ch + x * ch] < 60) dark++;
  }
  rowDark[y] = dark / (x1 - x0);
}
console.log("\n== 行暗占比（x 13~33% 区间内, >0.8 视为开口行）==");
let rrun = null;
for (let y = 0; y < H; y++) {
  if (rowDark[y] > 0.8) {
    if (rrun === null) rrun = { from: y, to: y };
    else rrun.to = y;
  } else if (rrun) {
    console.log(`暗行 y ${((rrun.from / H) * 100).toFixed(1)}% ~ ${((rrun.to / H) * 100).toFixed(1)}%`);
    rrun = null;
  }
}
if (rrun) console.log(`暗行 y ${((rrun.from / H) * 100).toFixed(1)}% ~ ${((rrun.to / H) * 100).toFixed(1)}%`);

console.log("\ncrops saved: chk_left_zone / chk_table_zone / chk_right_zone");
