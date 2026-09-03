// v6r2 成品关键区域裁剪：门洞 / 左侧 / 右侧（人工目检接地与遮挡）
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/final_collage_1787780257670.png";
const OUT = "W:/data/generated/test-affine";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
console.log(`成品 ${W}x${H}`);

const crops = {
  v6r2_door: [20, 12, 26, 64], // x0 y0 w h（%）：门洞+磨刀人
  v6r2_left: [0, 30, 45, 70], // 左学徒
  v6r2_right: [45, 30, 55, 70], // 右顾客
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
