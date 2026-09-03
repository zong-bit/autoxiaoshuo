import sharp from "sharp";

await sharp("W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png")
  .extract({ left: 0, top: 0, width: 900, height: 620 })
  .resize(640, 441)
  .png()
  .toFile("W:/tmp/scene_left_crop.png");
console.log("ok");
