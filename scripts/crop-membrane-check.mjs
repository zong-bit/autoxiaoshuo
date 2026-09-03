// 裁纯3D白膜图的中左区域，核实红人偶是否渲染
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/membrane_3d.png";
const meta = await sharp(SRC).metadata();
console.log(`膜图: ${meta.width}x${meta.height}`);

// 磨刀人期望屏幕(28,40)，裁 x 10-50%, y 20-65%
const left = Math.round(meta.width * 0.08);
const width = Math.round(meta.width * 0.45);
const top = Math.round(meta.height * 0.15);
const height = Math.round(meta.height * 0.55);

await sharp(SRC)
  .extract({ left, top, width, height })
  .resize(1500, null)
  .png()
  .toFile("W:/data/generated/test-affine/membrane_crop.png");
console.log("裁剪 → W:/data/generated/test-affine/membrane_crop.png");
