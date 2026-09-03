// 场景图粗网格颜色地图（20×11 格，每格平均RGB+暗/亮判定）——还原图像结构
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE).resize(1280, 720, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

const COLS = 20;
const ROWS = 12;
console.log("列: x" + Array.from({ length: COLS }, (_, i) => Math.round(((i + 0.5) / COLS) * 100)).join(" ") + "  (百分比)");
for (let r = 0; r < ROWS; r++) {
  const cells = [];
  for (let c = 0; c < COLS; c++) {
    const x0 = Math.floor((c / COLS) * W);
    const x1 = Math.floor(((c + 1) / COLS) * W);
    const y0 = Math.floor((r / ROWS) * H);
    const y1 = Math.floor(((r + 1) / ROWS) * H);
    let rs = 0, gs = 0, bs = 0, n = 0;
    for (let y = y0; y < y1; y += 3) {
      for (let x = x0; x < x1; x += 3) {
        const i = y * W + x;
        rs += data[i * ch]; gs += data[i * ch + 1]; bs += data[i * ch + 2]; n++;
      }
    }
    const R = Math.round(rs / n), G = Math.round(gs / n), B = Math.round(bs / n);
    const lum = 0.299 * R + 0.587 * G + 0.114 * B;
    let tag = "·";
    if (lum < 45) tag = "█"; // 很暗
    else if (lum < 80) tag = "▓"; // 暗
    else if (lum > 150) tag = "○"; // 亮
    else if (lum > 110) tag = "◐"; // 中亮
    const red = R > G * 1.35 && R > B * 1.35;
    if (red) tag = "R";
    cells.push(tag);
  }
  const yPct = Math.round(((r + 0.5) / ROWS) * 100);
  console.log(`y${String(yPct).padStart(3)}%: ${cells.join(" ")}`);
}
console.log("\n图例: █很暗 ▓暗 ·中间 ◐中亮 ○亮 R红调");
