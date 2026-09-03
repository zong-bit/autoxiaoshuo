// 裁剪斜构图场景的门洞区域放大，供精确读坐标
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const meta = await sharp(SRC).metadata();
console.log(`原图: ${meta.width}x${meta.height} aspect=${(meta.width / meta.height).toFixed(3)}`);

// 描述说门洞在中偏左。裁左侧 0-55%、垂直 10-90% 区域放大
const left = Math.round(meta.width * 0.05);
const width = Math.round(meta.width * 0.5);
const top = Math.round(meta.height * 0.1);
const height = Math.round(meta.height * 0.8);

await sharp(SRC)
  .extract({ left, top, width, height })
  .resize(1600, null)
  .png()
  .toFile("W:/data/generated/test-affine/door_crop_oblique.png");
console.log(`门区裁剪 → W:/data/generated/test-affine/door_crop_oblique.png`);
console.log(`裁剪区域对应原图百分比: x ${((left / meta.width) * 100).toFixed(1)}-${(((left + width) / meta.width) * 100).toFixed(1)}%, y ${((top / meta.height) * 100).toFixed(1)}-${(((top + height) / meta.height) * 100).toFixed(1)}%`);
