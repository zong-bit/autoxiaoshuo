import sharp from "sharp";

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

function rowMedianBg(data, w, h, ch) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const xr = [], xg = [], xb = [];
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * ch;
      xr.push(data[i]); xg.push(data[i + 1]); xb.push(data[i + 2]);
    }
    rows.push({ r: median(xr), g: median(xg), b: median(xb) });
  }
  return rows;
}

const imagePath = "W:/data/generated/test-affine/char_右顾客.png";
const THUMB_W = 1000;
const { data, info } = await sharp(imagePath).resize({ width: THUMB_W }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
const bgRows = rowMedianBg(data, info.width, info.height, info.channels);
const w = info.width, h = info.height;
const darkRatio = new Array(w).fill(0);
for (let x = 0; x < w; x++) {
  let n = 0;
  for (let y = 0; y < h; y++) {
    const i = (y * w + x) * info.channels;
    const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
    const bgLum = (bgRows[y].r + bgRows[y].g + bgRows[y].b) / 3;
    if (bgLum - lum > 55) n++;
  }
  darkRatio[x] = n / h;
}
const gaps = [];
let start = -1;
for (let x = 0; x <= w; x++) {
  const dark = x < w && darkRatio[x] > 0.85;
  if (dark && start < 0) start = x;
  if (!dark && start >= 0) {
    gaps.push([start, x]);
    start = -1;
  }
}
console.log("暗线 gaps:", JSON.stringify(gaps.map(([a, b]) => [a, b, b - a])));
const panels = [];
let prev = 0;
for (const [g0, g1] of gaps) {
  if (g0 - prev > 40) panels.push([prev, g0]);
  prev = g1;
}
if (w - prev > 40) panels.push([prev, w]);
console.log("panels:", JSON.stringify(panels.map(([a, b]) => [a, b, b - a])));
console.log("panel 宽度:", panels.map((p) => p[1] - p[0]).join(", "), "中位:", median(panels.map((p) => p[1] - p[0])));
console.log("darkRatio 采样（每10列）:", Array.from({ length: w / 10 | 0 }, (_, k) => `${k * 10}:${Math.round(darkRatio[k * 10] * 100)}`).join(" "));
