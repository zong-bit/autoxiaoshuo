// v6r2 脚部/门柱交界特写裁剪：人工逐项核对 H3 探针的两个疑点
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/final_collage_1787780257670.png";
const OUT = "W:/data/generated/test-affine";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
console.log(`成品 ${W}x${H}`);

const crops = {
  // 左学徒脚部特写：脚(14,88)，靴子+地面接触区
  v6r2_apprentice_feet: [6, 78, 18, 14], // x0 y0 w h（%）
  // 左学徒全身缩窄：完整看接地
  v6r2_apprentice_full: [4, 24, 22, 70],
  // 磨刀人右缘与门柱交界：x 33-41% y 30-62%
  v6r2_knifeman_pillar: [32, 28, 10, 36],
  // 磨刀人全身：站位居中看遮挡
  v6r2_knifeman_full: [28, 24, 12, 40],
  // 右顾客脚部：确认接地
  v6r2_customer_feet: [56, 58, 18, 14],
};
for (const [name, [x0, y0, w, h]] of Object.entries(crops)) {
  await sharp(SRC)
    .extract({
      left: Math.round((x0 / 100) * W),
      top: Math.round((y0 / 100) * H),
      width: Math.round((w / 100) * W),
      height: Math.round((h / 100) * H),
    })
    .png()
    .toFile(`${OUT}/${name}.png`);
  console.log(`${name}.png done`);
}
