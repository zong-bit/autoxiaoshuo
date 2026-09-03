import sharp from "sharp";

const imagePath = "W:/data/generated/test-affine/char_磨刀人.png";
const THUMB_W = 1000;
const { data, info } = await sharp(imagePath).resize({ width: THUMB_W }).removeAlpha().raw().toBuffer({ resolveWithObject: true });

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
const w = info.width, h = info.height, ch = info.channels;
const pts = [[2, 2], [w - 3, 2], [2, h - 3], [w - 3, h - 3], [Math.floor(w / 2), 2], [Math.floor(w / 2), h - 3]];
const rs = [], gs = [], bs = [];
for (const [px, py] of pts) {
  const i = (py * w + px) * ch;
  rs.push(data[i]); gs.push(data[i + 1]); bs.push(data[i + 2]);
}
const bg = { r: median(rs), g: median(gs), b: median(bs) };
console.log(`图 ${w}x${h} 背景估计: rgb(${bg.r},${bg.g},${bg.b})`);

function score(r, g, b) {
  const lum = (r + g + b) / 3;
  const dLum = Math.abs(lum - (bg.r + bg.g + bg.b) / 3);
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const bgChroma = Math.max(bg.r, bg.g, bg.b) - Math.min(bg.r, bg.g, bg.b);
  return Math.max(dLum, Math.max(0, chroma - bgChroma) * 2);
}

// 逐行背景色（渐变检测）：每行中位色 vs 全局背景
const rowBg = [];
for (let y = 0; y < h; y += 20) {
  const rs2 = [], gs2 = [], bs2 = [];
  for (let x = 0; x < w; x += 10) {
    const i = (y * w + x) * ch;
    rs2.push(data[i]); gs2.push(data[i + 1]); bs2.push(data[i + 2]);
  }
  rowBg.push({ y, r: median(rs2), g: median(gs2), b: median(bs2) });
}
console.log("行中位色（每20行）首/中/尾:", rowBg[0], rowBg[Math.floor(rowBg.length / 2)], rowBg[rowBg.length - 1]);

const counts = new Array(w).fill(0);
const countsSoft = new Array(w).fill(0);
for (let x = 0; x < w; x++) {
  let n = 0, nSoft = 0;
  for (let y = 0; y < h; y++) {
    const i = (y * w + x) * ch;
    const s = score(data[i], data[i + 1], data[i + 2]);
    if (s > 30) n++;
    if (s > 10) nSoft++;
  }
  counts[x] = n;
  countsSoft[x] = nSoft;
}
// 打印每50列的计数样本 + 最小若干值
const sample = [];
for (let x = 0; x < w; x += 25) sample.push(`${x}:${counts[x]}/${countsSoft[x]}`);
console.log("列计数样本（x:硬/软）:", sample.join(" "));
const sorted = [...counts].sort((a, b) => a - b);
console.log("硬计数最小10个:", sorted.slice(0, 10).join(","));
console.log(`硬计数中位数: ${sorted[Math.floor(w / 2)]}`);
