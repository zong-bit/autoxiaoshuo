import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/cutout_back_debug.png";
const meta = await sharp(SRC).metadata();
await sharp(SRC)
  .extract({ left: 0, top: 0, width: meta.width, height: Math.round(meta.height * 0.2) })
  .resize({ width: 700 })
  .png()
  .toFile("W:/data/generated/test-affine/cutout_top_view.png");
console.log("done", meta.width, meta.height);
