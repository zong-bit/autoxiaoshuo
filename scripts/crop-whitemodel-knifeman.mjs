import sharp from "sharp";
const SRC = "W:/data/generated/previz-multiangle/whitemodel_shot1_front.png";
const out = await sharp(SRC)
  .extract({ left: 330, top: 130, width: 330, height: 330 })
  .resize(660)
  .png()
  .toFile("W:/data/generated/previz-multiangle/crop_knifeman_front.png");
console.log("saved", out.width, out.height);
