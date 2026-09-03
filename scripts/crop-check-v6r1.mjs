// v6 r1 成品门洞裁剪目检：磨刀人叠加（tint+遮挡）效果
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/final_collage_1787780050908.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
console.log(`成品 ${W}x${H}`);
await sharp(SRC)
  .extract({
    left: Math.round(0.18 * W),
    top: Math.round(0.1 * H),
    width: Math.round(0.3 * W),
    height: Math.round(0.65 * H),
  })
  .png()
  .toFile("W:/data/generated/test-affine/v6r1_door.png");
console.log("v6r1_door.png done");
