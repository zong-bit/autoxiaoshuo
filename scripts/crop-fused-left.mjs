import sharp from "sharp";

const SRC = "W:/data/generated/openingFrame/1787775618939_Work-Fisher_00043_.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
await sharp(SRC)
  .extract({ left: 0, top: Math.round(H * 0.1), width: Math.round(W * 0.45), height: Math.round(H * 0.9) })
  .png()
  .toFile("W:/data/generated/test-affine/fused_left_check.png");
console.log("done", W, H);
