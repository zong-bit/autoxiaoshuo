// 裁剪门开口附近的 4 个小区域为 PNG，供量化检测门洞实际四角。
// 判据说明：斜视构图下，竖直门框柱会投影成屏幕斜线（但竖直世界线在 roll=0 下仍竖直），
// 而门楣（水平世界线）会投影成斜线（两端 y 不等）——“斜视/正视”由此判断。
// 这里输出局部阈值二值图 + 网格，定位门楣亮边与门框竖亮边的实际像素位置。
import fs from "node:fs/promises";
import sharp from "sharp";

const SRC = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const OUT = "W:/data/generated/previz-fitted";
const { data, info } = await sharp(SRC).raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height, ch = info.channels;
const lum = (x, y) => {
  const i = (y * W + x) * ch;
  return 0.299 * data[i] + 0.587 * data[i + 1] + 0.114 * data[i + 2];
};
const crop = (leftPct, topPct, wpct, hpct) => ({
  left: Math.round(W * leftPct), top: Math.round(H * topPct),
  width: Math.round(W * wpct), height: Math.round(H * hpct),
});

// 竖向亮边检测：在给定开区间，对每行求局部最亮列；并统计该列随 y 的漂移（斜视证据）
function verticalEdge(region, label, dofWidth, dir) {
  // dir: 'left' 在区域左半找最亮列, 'right' 在右半找最亮列
  const seg = region; // start/end in percent
  for (let y = Math.round(H * seg.top); y < Math.round(H * seg.bottom); y += 2) {
    let x0 = Math.round(W * seg.left), x1 = Math.round(W * seg.right);
    let bestX = x0, bestV = -1;
    for (let x = x0; x < x1; x++) {
      const v = lum(x, y);
      if (v > bestV) { bestV = v; bestX = x; }
    }
    if (bestV > 90) {
      console.log(`${label} y${(y / H * 100).toFixed(1)}%: 最亮列 x${(bestX / W * 100).toFixed(1)}% (lum${bestV.toFixed(0)})`);
    }
  }
}

// 门楣：横向亮带检测（门开口上沿，一行内局部最亮的横向段）
function lintel(region) {
  // 返回每行并排的最亮横向段的范围
  const ys = [];
  for (let y = Math.round(H * region.top); y < Math.round(H * region.bottom); y += 2) {
    let bestW = -1, bestL = 0, bestR = 0;
    for (let x = Math.round(W * region.left); x < Math.round(W * region.right) - 30; x += 3) {
      // 窗口 30px 平均亮度
      let s = 0;
      for (let k = 0; k < 30; k++) s += lum(x + k, y);
      if (s > bestW) { bestW = s; bestL = x; bestR = x + 30; }
    }
    if (bestW > 30 * 90) ys.push({ y, l: bestL, r: bestR });
  }
  return ys;
}

console.log("== 门楣横向亮带（每行最亮的30px窗口，判断是否水平/斜）==");
const lint = lintel({ left: 0.10, right: 0.40, top: 0.22, bottom: 0.40 });
for (const [i, r] of lint.entries()) {
  if (i % 3 === 0 || i === lint.length - 1) {
    console.log(`y${(r.y / H * 100).toFixed(1)}%: 亮段 x${(r.l / W * 100).toFixed(1)}%~${(r.r / W * 100).toFixed(1)}%`);
  }
}
if (lint.length > 1) {
  const top = lint[0], bot = lint[lint.length - 1];
  // 用亮段中点在相邻行的漂移判断斜度
  console.log(`门楣亮带 y${(top.y / H * 100).toFixed(1)}% ~ y${(bot.y / H * 100).toFixed(1)}%`);
}

console.log("\n== 门框竖向亮边（左柱）==");
verticalEdge({ left: 0.10, right: 0.20, top: 0.28, bottom: 0.72 }, "左门柱", 1, "left");
console.log("\n== 门框竖向亮边（右柱）==");
verticalEdge({ left: 0.32, right: 0.42, top: 0.28, bottom: 0.72 }, "右门柱", 1, "right");

await fs.mkdir(OUT, { recursive: true });