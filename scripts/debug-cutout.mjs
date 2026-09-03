// 单独导出磨刀人 back 视图抠图，检查脚下白色地台
import sharp from "sharp";

function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}
function rowEdgeBg(data, w, h, ch) {
  const edge = Math.max(2, Math.round(w * 0.08));
  const rows = [];
  for (let y = 0; y < h; y++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let x = 0; x < edge; x++) { const i = (y * w + x) * ch; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    for (let x = w - edge; x < w; x++) { const i = (y * w + x) * ch; r += data[i]; g += data[i + 1]; b += data[i + 2]; n++; }
    rows.push({ r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) });
  }
  return rows;
}
function foregroundScore(r, g, b, bg) {
  const lum = (r + g + b) / 3;
  const bgLum = (bg.r + bg.g + bg.b) / 3;
  const dLum = Math.abs(lum - bgLum);
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const bgChroma = Math.max(bg.r, bg.g, bg.b) - Math.min(bg.r, bg.g, bg.b);
  return Math.max(dLum, Math.max(0, chroma - bgChroma) * 2);
}
function alphaFromScore(score) {
  if (score <= 34) return 0;
  if (score >= 64) return 255;
  return Math.round(((score - 34) / 30) * 255);
}

const imagePath = "W:/data/generated/test-affine/char_磨刀人.png";
const meta = await sharp(imagePath).metadata();
const W = meta.width, H = meta.height;
// back panel: 用 detectPanels 逻辑太长，直接用上次日志：5 个视图。手动重算 panel 边界（黑线检测）
const THUMB = 1000;
const { data, info } = await sharp(imagePath).resize({ width: THUMB }).removeAlpha().raw().toBuffer({ resolveWithObject: true });
const bgRows = [];
for (let y = 0; y < info.height; y++) {
  const rs = []; for (let x = 0; x < info.width; x += 4) rs.push(data[(y * info.width + x) * 3]);
  const gs = []; for (let x = 0; x < info.width; x += 4) gs.push(data[(y * info.width + x) * 3 + 1]);
  const bs = []; for (let x = 0; x < info.width; x += 4) bs.push(data[(y * info.width + x) * 3 + 2]);
  bgRows.push({ r: median(rs), g: median(gs), b: median(bs) });
}
const darkRatio = new Array(info.width).fill(0);
for (let x = 0; x < info.width; x++) {
  let n = 0;
  for (let y = 0; y < info.height; y++) {
    const i = (y * info.width + x) * 3;
    const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
    const bgLum = (bgRows[y].r + bgRows[y].g + bgRows[y].b) / 3;
    if (bgLum - lum > 55) n++;
  }
  darkRatio[x] = n / info.height;
}
const gaps = []; let start = -1;
for (let x = 0; x <= info.width; x++) {
  const dark = x < info.width && darkRatio[x] > 0.85;
  if (dark && start < 0) start = x;
  if (!dark && start >= 0) { gaps.push([start, x]); start = -1; }
}
function windowAvg(a, from, to) { if (to <= from) return 1; let s = 0; for (let i = from; i < to; i++) s += a[i]; return s / (to - from); }
const realGaps = gaps.filter(([g0, g1]) => Math.max(windowAvg(darkRatio, Math.max(0, g0 - 20), g0), windowAvg(darkRatio, g1, Math.min(info.width, g1 + 20))) < 0.5);
const panels = []; let prev = 0;
for (const [g0, g1] of realGaps) { if (g0 - prev > 40) panels.push([prev, g0]); prev = g1; }
if (info.width - prev > 40) panels.push([prev, info.width]);
console.log("panels(thumb):", JSON.stringify(panels));
const scale = W / info.width;
const lastPanel = panels[panels.length - 1].map((v) => Math.round(v * scale));
console.log("back panel(src px):", JSON.stringify(lastPanel));

// 抠图（与主脚本一致的硬化 alpha）
const region = { left: lastPanel[0], top: 0, width: lastPanel[1] - lastPanel[0], height: H };
const { data: d2, info: i2 } = await sharp(imagePath).extract(region).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
const bg2 = rowEdgeBg(d2, i2.width, i2.height, 4);
const out = Buffer.from(d2);
for (let y = 0; y < i2.height; y++) {
  const bg = bg2[y];
  for (let x = 0; x < i2.width; x++) {
    const p = (y * i2.width + x) * 4;
    out[p + 3] = Math.min(out[p + 3], alphaFromScore(foregroundScore(out[p], out[p + 1], out[p + 2], bg)));
  }
}
// 输出抠图 + 底部 200 行的不透明像素亮度采样
await sharp(out, { raw: { width: i2.width, height: i2.height, channels: 4 } }).png().toFile("W:/data/generated/test-affine/cutout_back_debug.png");
for (let y = i2.height - 1; y > i2.height - 220; y -= 20) {
  const lums = [];
  for (let x = 0; x < i2.width; x++) {
    const p = (y * i2.width + x) * 4;
    if (out[p + 3] > 128) lums.push({ lum: Math.round((out[p] + out[p + 1] + out[p + 2]) / 3), x });
  }
  const med = lums.length ? median(lums.map((v) => v.lum)) : -1;
  console.log(`y=${y}: 不透明像素 ${lums.length}/${i2.width}，中位亮度=${med}`);
}
