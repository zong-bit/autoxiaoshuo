import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
// 门洞内部（避开八角框）：x 23.5-35.5, y 19-63
await sharp(SRC)
  .extract({ left: Math.round(W * 0.235), top: Math.round(H * 0.19), width: Math.round(W * 0.12), height: Math.round(H * 0.44) })
  .resize({ width: 1000 })
  .png()
  .toFile("W:/data/generated/test-affine/scene_door_interior.png");
console.log("done");
