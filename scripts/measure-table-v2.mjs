// 拆解台台面像素检测：不锈钢台面=高亮区域，配合暗红血迹边界。
// 目标：得到台面四沿的屏幕百分比（供斜视相机拟合用）。
import sharp from "sharp";

const SRC = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SRC).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;
const lum = (x, y) => {
  const i = (y * W + x) * ch;
  return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
};

// 台面搜索区：x 30~75%, y 50~92%（中央偏下）。台面=亮金属（lum>110）。
const X0 = Math.round(W * 0.30), X1 = Math.round(W * 0.75);
const Y0 = Math.round(H * 0.50), Y1 = Math.round(H * 0.92);
let minX = 1e9, maxX = -1, minY = 1e9, maxY = -1, cnt = 0;
const rowBright = new Map();
for (let y = Y0; y < Y1; y++) {
  let bright = 0;
  for (let x = X0; x < X1; x++) {
    if (lum(x, y) > 110) {
      bright++;
      cnt++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
  rowBright.set(y, bright);
}
console.log(`亮金属像素: ${cnt}`);
console.log(`包围盒: x ${(minX / W * 100).toFixed(1)}%~${(maxX / W * 100).toFixed(1)}%, y ${(minY / H * 100).toFixed(1)}%~${(maxY / H * 100).toFixed(1)}%`);

// 逐行找亮带（行内亮像素>25 才算台面行，滤掉散点）
console.log("\n== 台面行带（行亮像素数>25）==");
let run = null;
for (let y = Y0; y < Y1; y++) {
  const b = rowBright.get(y) || 0;
  if (b > 25) {
    if (run === null) run = { from: y, to: y };
    else run.to = y;
  } else if (run) {
    console.log(`行带 y ${(run.from / H * 100).toFixed(1)}%~${(run.to / H * 100).toFixed(1)}%`);
    run = null;
  }
}
if (run) console.log(`行带 y ${(run.from / H * 100).toFixed(1)}%~${(run.to / H * 100).toFixed(1)}%`);

// 台面行内左右沿（每行亮像素的最小/最大x的中位数）
const rows = [];
for (let y = Y0; y < Y1; y++) {
  let l = -1, r = -1;
  for (let x = X0; x < X1; x++) {
    if (lum(x, y) > 110) { if (l < 0) l = x; r = x; }
  }
  if (r - l > 60) rows.push({ y, l, r });
}
if (rows.length) {
  const mid = rows[Math.floor(rows.length / 2)];
  const first = rows[0];
  const last = rows[rows.length - 1];
  console.log("\n== 台面左右沿（首行/中行/末行）==");
  for (const [tag, row] of [["首", first], ["中", mid], ["末", last]]) {
    console.log(`${tag}行 y${(row.y / H * 100).toFixed(1)}%: 左沿 ${(row.l / W * 100).toFixed(1)}% 右沿 ${(row.r / W * 100).toFixed(1)}%`);
  }
}

// 右侧卧榻：x 70~100%, y 20~80% 的床架区域（暗色金属框+浅床垫）
const RX0 = Math.round(W * 0.70), RX1 = W - 1;
let rminY = 1e9, rmaxY = -1;
for (let y = Math.round(H * 0.15); y < Math.round(H * 0.85); y++) {
  let mid = 0;
  for (let x = RX0; x < RX1; x += 2) if (lum(x, y) > 60 && lum(x, y) < 180) mid++;
  if (mid > 40) { if (y < rminY) rminY = y; if (y > rmaxY) rmaxY = y; }
}
console.log(`\n右侧中调区（床架）: y ${(rminY / H * 100).toFixed(1)}%~${(rmaxY / H * 100).toFixed(1)}%`);
