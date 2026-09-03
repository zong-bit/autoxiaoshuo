// 裁俯视图顶部红光内室区域，核实磨刀人标记
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/topdown_3d.png";
const meta = await sharp(SRC).metadata();
console.log(`俯视图: ${meta.width}x${meta.height}`);

await sharp(SRC)
  .extract({ left: 0, top: 0, width: Math.round(meta.width * 0.55), height: Math.round(meta.height * 0.3) })
  .resize(1500, null)
  .png()
  .toFile("W:/data/generated/test-affine/topdown_crop.png");
console.log("裁剪 → W:/data/generated/test-affine/topdown_crop.png");
