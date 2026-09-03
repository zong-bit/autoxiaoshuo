import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/collage_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
await sharp(SRC)
  .extract({ left: Math.round(W * 0.325), top: Math.round(H * 0.305), width: Math.round(W * 0.045), height: Math.round(H * 0.07) })
  .resize({ width: 800 })
  .png()
  .toFile("W:/data/generated/test-affine/collage_head_tight.png");
console.log("done");
