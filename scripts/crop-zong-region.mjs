import sharp from "sharp";
const SRC = "W:/data/generated/previz-multiangle/whitemodel_shot1_front.png";
await sharp(SRC).extract({ left: 380, top: 140, width: 400, height: 320 }).resize(800).png().toFile("W:/data/generated/previz-multiangle/crop_zong_table.png");
console.log("saved crop_zong_table.png");
