import sharp from "sharp";
const SRC = "W:/data/uploads/b3c4165e-8cde-4994-a86d-6c225d571327.png";
const meta = await sharp(SRC).metadata();
console.log("size:", meta.width, meta.height);
// 磨刀人A at screen (34, 37) → crop the upper-left doorway region only
const left = Math.round(meta.width * 0.18);
const top = Math.round(meta.height * 0.12);
const width = Math.round(meta.width * 0.36);
const height = Math.round(meta.height * 0.55);
await sharp(SRC).extract({ left, top, width, height }).png().toFile("W:/data/generated/previz-multiangle/crop_confirmed_knifeman.png");
console.log("cropped", left, top, width, height);
