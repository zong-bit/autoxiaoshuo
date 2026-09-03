import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/collage_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
// 磨刀人头部：脚(34.8,57.5) 高730 → 头顶 y≈742px(29%)，头带 y 29-35%，x 33-37%
await sharp(SRC)
  .extract({ left: Math.round(W * 0.325), top: Math.round(H * 0.28), width: Math.round(W * 0.05), height: Math.round(H * 0.08) })
  .resize({ width: 900 })
  .png()
  .toFile("W:/data/generated/test-affine/v4_head_check.png");
// 脚部：y 55-62%, x 32-38%
await sharp(SRC)
  .extract({ left: Math.round(W * 0.3), top: Math.round(H * 0.53), width: Math.round(W * 0.1), height: Math.round(H * 0.1) })
  .resize({ width: 900 })
  .png()
  .toFile("W:/data/generated/test-affine/v4_feet_check.png");
console.log("done");
