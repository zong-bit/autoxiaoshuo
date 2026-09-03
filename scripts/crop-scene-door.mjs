import sharp from "sharp";

const meta = await sharp("W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png").metadata();
console.log("原始尺寸:", meta.width, "x", meta.height);
const { data, info } = await sharp("W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png")
  .resize(1280, 720, { fit: "fill" })
  .raw()
  .toBuffer({ resolveWithObject: true });
// 门洞区域：屏幕 x 28-48%，y 12-62% → 像素 358-614, 86-446
await sharp(data, { raw: { width: info.width, height: info.height, channels: info.channels } })
  .extract({ left: 358, top: 86, width: 256, height: 360 })
  .resize(512, 720)
  .png()
  .toFile("W:/tmp/scene_door_crop.png");
console.log("ok");
