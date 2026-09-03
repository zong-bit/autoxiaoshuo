// 精测两个拟合约束源：
// A) 卷帘门开口四角（暗区边缘，按行扫左右沿 → 得梯形四角）
// B) 拆解台台面（亮金属带，行扫描）
import sharp from "sharp";

const SRC = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SRC).raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height, ch = info.channels;
const lum = (x, y) => {
  const i = (y * W + x) * ch;
  return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
};
const px = (v, total) => +(v / total * 100).toFixed(1);

// ---- A) 卷帘门开口：区域 x 6~42%, y 18~75%。行内暗段（连续暗>30px）----
console.log("== 卷帘门开口（行扫描暗段）==");
const X0 = Math.round(W * 0.06), X1 = Math.round(W * 0.42);
const Y0 = Math.round(H * 0.18), Y1 = Math.round(H * 0.75);
const edgeRows = [];
for (let y = Y0; y < Y1; y += 4) {
  let run = null, best = null;
  for (let x = X0; x < X1; x++) {
    if (lum(x, y) < 62) {
      if (run === null) run = { from: x, to: x };
      else run.to = x;
    } else if (run) {
      if (!best || run.to - run.from > best.to - best.from) best = { ...run };
      run = null;
    }
  }
  if (run && (!best || run.to - run.from > best.to - best.from)) best = { ...run };
  if (best && best.to - best.from > 40) edgeRows.push({ y, l: best.from, r: best.to, w: best.to - best.from });
}
for (const r of [edgeRows[0], edgeRows[Math.floor(edgeRows.length * 0.25)], edgeRows[Math.floor(edgeRows.length * 0.5)], edgeRows[Math.floor(edgeRows.length * 0.75)], edgeRows[edgeRows.length - 1]]) {
  if (r) console.log(`y${px(r.y, H)}%: 左沿 x${px(r.l, W)}% 右沿 x${px(r.r, W)}% (宽${r.w}px)`);
}
console.log(`开口行范围: y${px(edgeRows[0].y, H)}% ~ y${px(edgeRows[edgeRows.length - 1].y, H)}%`);

// ---- B) 拆解台：区域 x 30~75%, y 35~88%。行亮带（亮段连续、宽度>100px）----
console.log("\n== 拆解台台面（行扫描亮金属带）==");
const TX0 = Math.round(W * 0.30), TX1 = Math.round(W * 0.75);
const TY0 = Math.round(H * 0.35), TY1 = Math.round(H * 0.88);
const tRows = [];
for (let y = TY0; y < TY1; y += 3) {
  let run = null, best = null;
  for (let x = TX0; x < TX1; x++) {
    if (lum(x, y) > 112) {
      if (run === null) run = { from: x, to: x };
      else run.to = x;
    } else if (run) {
      if (!best || run.to - run.from > best.to - best.from) best = { ...run };
      run = null;
    }
  }
  if (run && (!best || run.to - run.from > best.to - best.from)) best = { ...run };
  if (best && best.to - best.from > 100) tRows.push({ y, l: best.from, r: best.to });
}
if (tRows.length) {
  const mid = tRows[Math.floor(tRows.length / 2)];
  for (const [tag, r] of [["顶", tRows[0]], ["中", mid], ["底", tRows[tRows.length - 1]]]) {
    console.log(`${tag}行 y${px(r.y, H)}%: 左 x${px(r.l, W)}% 右 x${px(r.r, W)}%`);
  }
  const cx = (tRows[0].l + tRows[0].r + tRows[tRows.length - 1].l + tRows[tRows.length - 1].r) / 4;
  console.log(`台面中心约 x${px(cx, W)}%, 行带 y${px(tRows[0].y, H)}%~${px(tRows[tRows.length - 1].y, H)}%`);
} else console.log("未检出亮金属带");
