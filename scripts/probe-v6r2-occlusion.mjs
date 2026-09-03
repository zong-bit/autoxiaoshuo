// 像素级验证：磨刀人门柱遮挡边界
// 原理：fused_resized 是融合中间品（门洞空、无磨刀人），final 在其上叠加了
// 磨刀人图层+接触阴影+墙层回盖。墙层回盖区域像素=fused_resized 原像素（diff=0），
// 所以 final-vs-fused 的差异像素 = 磨刀人可见部分+阴影，其右边界即门柱遮挡线。
import sharp from "sharp";

const FUSED = "W:/data/generated/test-affine/fused_resized_1787780257670.png";
const FINAL = "W:/data/generated/test-affine/final_collage_1787780257670.png";

const [f, fi, metaF, metaI] = await Promise.all([
  sharp(FUSED).raw().toBuffer(),
  sharp(FINAL).raw().toBuffer(),
  sharp(FUSED).metadata(),
  sharp(FINAL).metadata(),
]);
const W = metaI.width;
const H = metaI.height;
const CF = metaF.channels;
const CI = metaI.channels;
console.log(`尺寸 ${W}x${H}，通道 fused=${CF} final=${CI}`);
const px = (buf, ch, x, y) => {
  const i = (y * W + x) * ch;
  return [buf[i], buf[i + 1], buf[i + 2]];
};

// 差异像素扫描（磨刀人区 x 28-44%, y 25-65%）
const y0 = Math.round(0.25 * H);
const y1 = Math.round(0.65 * H);
const x0 = Math.round(0.28 * W);
const x1 = Math.round(0.44 * W);

// 门洞右缘线：br(36,62) → tr(35,24) 线性
const doorRightAt = (yPct) => 36 + ((yPct - 62) / 38) * (35 - 36);

// 按 5% 高度分带统计
const bands = {};
for (let y = y0; y < y1; y++) {
  const yPct = (y / H) * 100;
  const band = Math.floor(yPct / 5) * 5;
  for (let x = x0; x < x1; x++) {
    const [fr, fg, fb] = px(f, CF, x, y);
    const [ir, ig, ib] = px(fi, CI, x, y);
    const diff = Math.abs(fr - ir) + Math.abs(fg - ig) + Math.abs(fb - ib);
    if (diff > 60) {
      const xPct = (x / W) * 100;
      if (!bands[band]) bands[band] = { minX: 999, maxX: -1, count: 0 };
      const b = bands[band];
      b.minX = Math.min(b.minX, xPct);
      b.maxX = Math.max(b.maxX, xPct);
      b.count++;
    }
  }
}

// 抽样验证：磨刀人躯干中心点必须有差异
const [sx, sy] = [Math.round(0.345 * W), Math.round(0.42 * H)];
const fs = px(f, CF, sx, sy);
const is = px(fi, CI, sx, sy);
console.log(`抽样(34.5,42)%: fused rgb=${fs} final rgb=${is} diff=${Math.abs(fs[0] - is[0]) + Math.abs(fs[1] - is[1]) + Math.abs(fs[2] - is[2])}`);

console.log("\n高度带 | 差异像素x范围 | 像素数 | 门洞右缘线 | 判定");
let occludedBands = 0;
let visibleBands = 0;
for (const band of Object.keys(bands).map(Number).sort((a, b) => a - b)) {
  const b = bands[band];
  if (b.count < 50) continue; // 忽略噪点带
  const doorR = doorRightAt(band + 2.5);
  const beyond = b.maxX - doorR;
  const verdict = beyond < 0.4 ? "右缘止于门洞线内(被门柱遮挡)" : `探出门洞线 ${beyond.toFixed(1)}%`;
  if (beyond < 0.4) occludedBands++; else visibleBands++;
  console.log(
    `y ${band}-${band + 5}% | x ${b.minX.toFixed(1)} ~ ${b.maxX.toFixed(1)}% | ${b.count}px | 门线${doorR.toFixed(1)}% | ${verdict}`,
  );
}
console.log(
  `\n结论：${occludedBands} 个高度带被门柱遮挡，${visibleBands} 个带探出门洞线。${
    visibleBands === 0 ? "✅ 磨刀人右缘整体被门框遮挡，符合『站在屋内被门框挡住』" : "⚠️ 有区域探出门洞线"
  }`,
);
