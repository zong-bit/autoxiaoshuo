import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/collage_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;

// 磨刀人头部特写：脚(35,60) 高730px → 头顶约 y=31%，头带 x 33-37%
const headZoom = { left: Math.round(W * 0.31), top: Math.round(H * 0.28), width: Math.round(W * 0.08), height: Math.round(H * 0.16) };
await sharp(SRC).extract(headZoom).resize({ width: 900 }).png().toFile("W:/data/generated/test-affine/collage_v3_knifeman_head.png");
console.log("done");
