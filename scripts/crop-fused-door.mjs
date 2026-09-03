import sharp from "sharp";

const SRC = process.argv[2] || "W:/data/generated/openingFrame/1787775193820_Work-Fisher_00042_.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
await sharp(SRC)
  .extract({ left: Math.round(W * 0.14), top: Math.round(H * 0.02), width: Math.round(W * 0.34), height: Math.round(H * 0.78) })
  .png()
  .toFile("W:/data/generated/test-affine/fused_door_check.png");
console.log("done", W, H);
