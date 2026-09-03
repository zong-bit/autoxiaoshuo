import sharp from "sharp";
const src = "W:/data/generated/test-affine/char_右顾客.png";
const m = await sharp(src).metadata();
// 缩略图上的真线：263/509/755 (1000宽) → 原图 4798 宽等比
const scale = m.width / 1000;
const panels = [[0, 263], [266, 509], [512, 755], [758, 1000]].map(([a, b]) => [Math.round(a * scale), Math.round(b * scale)]);
for (let i = 0; i < panels.length; i++) {
  const [x0, x1] = panels[i];
  await sharp(src)
    .extract({ left: x0, top: 0, width: x1 - x0, height: m.height })
    .resize({ width: 700 })
    .jpeg({ quality: 85 })
    .toFile(`W:/data/generated/test-affine/diag_customer_panel${i}.jpg`);
  console.log(`panel${i}: x ${x0}-${x1}`);
}
