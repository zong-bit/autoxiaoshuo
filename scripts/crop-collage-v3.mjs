import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/collage_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
console.log("src", W, H);

const doorZoom = { left: Math.round(W * 0.18), top: Math.round(H * 0.08), width: Math.round(W * 0.24), height: Math.round(H * 0.66) };
await sharp(SRC).extract(doorZoom).resize({ width: 1100 }).png().toFile("W:/data/generated/test-affine/collage_v3_door.png");
console.log("done");
