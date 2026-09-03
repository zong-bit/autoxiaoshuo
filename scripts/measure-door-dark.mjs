// 场景底图左上深处（内间入口）暗开口区域测量：
// 内间"光线更暗、铺板半隔"——找上半画面左侧的暗竖带，估门洞实际横向范围
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE)
  .resize(1280, 720, { fit: "fill" })
  .raw()
  .toBuffer({ resolveWithObject: true });

const W = info.width;
const H = info.height;
const ch = info.channels;

// 亮度图
const lum = (i) => 0.299 * data[i * ch] + 0.587 * data[i * ch + 1] + 0.114 * data[i * ch + 2];

// 内间开口：上半画面（y 18-58%）且 x 20-55% 区域内找暗带
const y0 = Math.floor(H * 0.18);
const y1 = Math.floor(H * 0.58);
const x0 = Math.floor(W * 0.15);
const x1 = Math.floor(W * 0.6);

const colDark = [];
for (let x = x0; x < x1; x++) {
  let dark = 0;
  for (let y = y0; y < y1; y++) {
    if (lum(y * W + x) < 70) dark++;
  }
  colDark.push({ x, ratio: dark / (y1 - y0) });
}

console.log("上半画面 y18-58% 各列暗像素占比（x%:ratio）：");
for (let b = 0; b < 10; b++) {
  const seg = colDark.slice(Math.floor((b * colDark.length) / 10), Math.floor(((b + 1) * colDark.length) / 10));
  const avg = seg.reduce((a, c) => a + c.ratio, 0) / seg.length;
  const xPct = Math.round(((x0 + (b / 10) * (x1 - x0)) / W) * 100);
  console.log(`  x~${xPct}%: ${avg.toFixed(2)}`);
}

// 连续暗带（ratio>0.35）作为门洞候选
let runs = [];
let start = -1;
for (const c of colDark) {
  const hot = c.ratio > 0.35;
  if (hot && start < 0) start = c.x;
  if (!hot && start >= 0) {
    runs.push([start, c.x - 1]);
    start = -1;
  }
}
if (start >= 0) runs.push([start, colDark[colDark.length - 1].x]);
runs = runs.filter((r) => r[1] - r[0] > 25);
const pct = (v) => Math.round((v / W) * 1000) / 10;
for (const [s, e] of runs) {
  console.log(`暗竖带: x ${pct(s)}% ~ ${pct(e)}%（宽 ${pct(e - s + 1)}%）`);
}

// 门洞区域内每行的暗宽度（找开口上下沿：行内暗像素跨度）
if (runs.length) {
  const [s, e] = runs[0];
  let top = -1;
  let bottom = -1;
  for (let y = 0; y < H; y++) {
    let dark = 0;
    for (let x = s; x <= e; x++) if (lum(y * W + x) < 70) dark++;
    const ratio = dark / (e - s + 1);
    if (ratio > 0.5) {
      if (top < 0) top = y;
      bottom = y;
    }
  }
  if (top >= 0) {
    console.log(`门洞暗区行范围: y ${Math.round((top / H) * 100)}% ~ ${Math.round((bottom / H) * 100)}%`);
    console.log(`磨刀人屏幕位置(32,37)横向${32 >= pct(s) && 32 <= pct(e) ? "在" : "不在"}该暗带内`);
  }
}
