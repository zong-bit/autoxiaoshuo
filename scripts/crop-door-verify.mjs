// 裁剪渲染图门洞区域，确认磨刀人红人偶是否落位门内
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/blocking_oblique.png";
const meta = await sharp(SRC).metadata();
console.log(`渲染图: ${meta.width}x${meta.height}`);

// 门洞屏幕区 x 18-40, y 10-70（含红人偶期望位置 28,40）
const left = Math.round(meta.width * 0.14);
const width = Math.round(meta.width * 0.32);
const top = Math.round(meta.height * 0.05);
const height = Math.round(meta.height * 0.7);

await sharp(SRC)
  .extract({ left, top, width, height })
  .resize(1400, null)
  .png()
  .toFile("W:/data/generated/test-affine/door_verify_crop.png");
console.log(`门区放大 → W:/data/generated/test-affine/door_verify_crop.png`);
console.log(`区域对应屏幕: x 14-46%, y 5-75%`);
