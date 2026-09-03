import sharp from "sharp";

const SRC = "W:/data/generated/openingFrame/1787776215413_Work-Fisher_00044_.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;

// 门洞+磨刀人特写：门洞约 x 20%-38%, y 12%-70%
const doorZoom = { left: Math.round(W * 0.2), top: Math.round(H * 0.12), width: Math.round(W * 0.2), height: Math.round(H * 0.62) };
await sharp(SRC).extract(doorZoom).resize({ width: 1200 }).png().toFile("W:/data/generated/test-affine/v3_knifeman_zoom.png");

// 磨刀人脚部特写：脚位约 x 35%, y 60%，取其下半身
const footZoom = { left: Math.round(W * 0.24), top: Math.round(H * 0.38), width: Math.round(W * 0.22), height: Math.round(H * 0.35) };
await sharp(SRC).extract(footZoom).resize({ width: 1200 }).png().toFile("W:/data/generated/test-affine/v3_knifeman_feet.png");

console.log("done", W, H);
