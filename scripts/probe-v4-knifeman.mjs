// v4 拼贴探针：磨刀人头发实色验证 / 头顶残留矩形定位 / 门洞裁剪现状
import sharp from "sharp";

const COLLAGE = "W:/data/generated/test-affine/collage_oblique.png";
const SRC = "W:/data/generated/test-affine/scene_oblique.png";

const cMeta = await sharp(COLLAGE).metadata();
const W = cMeta.width;
const H = cMeta.height;
console.log(`拼贴图 ${W}x${H}`);

const [collageRaw, srcRaw] = await Promise.all([
  sharp(COLLAGE).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
  sharp(SRC).removeAlpha().raw().toBuffer({ resolveWithObject: true }),
]);
const C = collageRaw.data;
const S = srcRaw.data;
const cw = collageRaw.info.width;
const sw = srcRaw.info.width;
const px = (buf, w, xPct, yPct) => {
  const x = Math.round((xPct / 100) * w);
  const y = Math.round((yPct / 100) * H);
  const p = (y * w + x) * 3;
  return [buf[p], buf[p + 1], buf[p + 2]];
};

// 人物头顶估算 top = 57.5 - 28.66 ≈ 28.8%
console.log("\n-- A. 头顶上方 26-30%（找 hairRestore 残留亮带）--");
for (let y = 26.0; y <= 30.0; y += 0.5) {
  let bright = 0;
  const samples = [];
  for (let x = 30; x <= 40; x += 0.5) {
    const [r, g, b] = px(C, cw, x, y);
    const lum = (r + g + b) / 3;
    if (lum > 150) bright++;
    if (x === 34 || x === 36) samples.push(`(${x},${y})=rgb(${r},${g},${b})`);
  }
  const ratio = ((bright / 21) * 100).toFixed(0);
  console.log(`y=${y.toFixed(1)}% 亮像素占比=${ratio}% ${samples.join(" ")}`);
}

console.log("\n-- B. 头发区采样 y 30-36%, x 32-38（硬化后应为浅灰白发色）--");
for (let y = 30; y <= 36; y += 1) {
  const row = [];
  for (let x = 32; x <= 38; x += 1) {
    const [r, g, b] = px(C, cw, x, y);
    row.push(`${x}:${Math.round((r + g + b) / 3)}`);
  }
  console.log(`y=${y}% 平均亮度 → ${row.join(" ")}`);
}

console.log("\n-- C. 门洞右缘遮挡现状（拼贴 vs 原场景差异的右边界）--");
const doorRightAt = (y) => 36 + ((y - 62) / 38) * 1; // br(36,62)→tr(35,24) 线性
let personRight = -1;
let personLeft = 999;
for (let y = 30; y <= 56; y += 0.5) {
  for (let x = 28; x <= 42; x += 0.1) {
    const [cr, cg, cb] = px(C, cw, x, y);
    const [sr, sg, sb] = px(S, sw, x, y);
    const diff = Math.abs(cr - sr) + Math.abs(cg - sg) + Math.abs(cb - sb);
    if (diff > 90) {
      if (x > personRight) personRight = x;
      if (x < personLeft) personLeft = x;
    }
  }
}
console.log(`人物像素范围 x: ${personLeft.toFixed(1)}% ~ ${personRight.toFixed(1)}%`);
console.log(`门洞右边缘（y=57.5 处）≈ ${doorRightAt(57.5).toFixed(2)}%`);
console.log(
  personRight > doorRightAt(57.5) + 0.3
    ? `人物右缘探出门洞 ${(personRight - doorRightAt(57.5)).toFixed(1)}% —— 未被裁剪（墙层方案生效中）`
    : `人物右缘止于门洞边缘（差异边界 ${personRight.toFixed(1)}%）—— 当前是 dest-in 硬裁剪，无探出`,
);

console.log("\n-- D. 门洞右边缘附近差异带定位（y=40 一行横向扫描）--");
const yScan = 40;
let diffs = [];
for (let x = 33; x <= 39; x += 0.1) {
  const [cr, cg, cb] = px(C, cw, x, yScan);
  const [sr, sg, sb] = px(S, sw, x, yScan);
  const diff = Math.abs(cr - sr) + Math.abs(cg - sg) + Math.abs(cb - sb);
  diffs.push([x, diff]);
}
const marks = diffs.filter(([x, d]) => d > 90).map(([x]) => x.toFixed(1));
console.log(`y=40% 差异像素 x 位置: ${marks.join(", ") || "无"}`);
console.log(`门洞右边缘 y=40 处 = ${doorRightAt(40).toFixed(2)}%`);
