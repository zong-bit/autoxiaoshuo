// 场景底图中内间门洞（暗红光区域）的范围测量：确认磨刀人屏幕位置(32,37)是否落在门洞内
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE)
  .resize(1280, 720, { fit: "fill" })
  .raw()
  .toBuffer({ resolveWithObject: true });

const W = info.width;
const H = info.height;

// 红光像素：R 明显高于 G/B（暗红光门洞特征）
const redMask = new Uint8Array(W * H);
for (let i = 0; i < W * H; i++) {
  const r = data[i * info.channels];
  const g = data[i * info.channels + 1];
  const b = data[i * info.channels + 2];
  redMask[i] = r > 60 && r > g * 1.6 && r > b * 1.6 ? 1 : 0;
}

// 按列统计红光密度（门洞应在左半区形成高密度竖带）
const colDensity = new Array(W).fill(0);
for (let x = 0; x < W; x++) {
  let count = 0;
  for (let y = 0; y < H; y++) count += redMask[y * W + x];
  colDensity[x] = count / H;
}

// 找左侧 60% 区域内的连续高密度带（密度>0.12）
let bestStart = -1;
let bestEnd = -1;
let runStart = -1;
for (let x = 0; x < Math.floor(W * 0.6); x++) {
  const hot = colDensity[x] > 0.12;
  if (hot && runStart < 0) runStart = x;
  if ((!hot || x === Math.floor(W * 0.6) - 1) && runStart >= 0) {
    const runEnd = hot ? x : x - 1;
    const width = runEnd - runStart + 1;
    if (width > 30 && (bestStart < 0 || width > bestEnd - bestStart + 1)) {
      bestStart = runStart;
      bestEnd = runEnd;
    }
    runStart = -1;
  }
}

if (bestStart < 0) {
  console.log("未找到显著红光竖带，输出各列密度峰值区域：");
  const peaks = [];
  for (let x = 0; x < W; x += 10) peaks.push(`${Math.round((x / W) * 100)}%:${colDensity.slice(x, x + 10).reduce((a, b) => Math.max(a, b), 0).toFixed(2)}`);
  console.log(peaks.join(" "));
} else {
  const pct = (v) => Math.round((v / W) * 1000) / 10;
  console.log(`红光门洞竖带（列密度>0.12）：x ${pct(bestStart)}% ~ ${pct(bestEnd)}%（宽 ${pct(bestEnd - bestStart + 1)}%）`);
  // 该竖带内的红光行范围（门洞上下沿）
  let minY = H;
  let maxY = 0;
  for (let y = 0; y < H; y++) {
    for (let x = bestStart; x <= bestEnd; x++) {
      if (redMask[y * W + x]) {
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
        break;
      }
    }
  }
  console.log(`门洞红光行范围：y ${Math.round((minY / H) * 100)}% ~ ${Math.round((maxY / H) * 100)}%`);
  console.log(`磨刀人屏幕位置(32,37)${32 >= pct(bestStart) && 32 <= pct(bestEnd) ? "在" : "不在"}门洞横向范围内`);
}

// 输出左半区列密度分布（5%一档），供目视判断
const buckets = [];
for (let b = 0; b < 12; b++) {
  let sum = 0;
  let n = 0;
  for (let x = Math.floor((W * b) / 12); x < Math.floor((W * (b + 1)) / 12); x++) {
    sum += colDensity[x];
    n++;
  }
  buckets.push(`${Math.round((b / 12) * 100)}-${Math.round(((b + 1) / 12) * 100)}%: ${(sum / n).toFixed(2)}`);
}
console.log("列红光密度分布：", buckets.join(" | "));
