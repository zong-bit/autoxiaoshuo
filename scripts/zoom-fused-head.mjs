import sharp from "sharp";

const SRC = "W:/data/generated/openingFrame/1787776215413_Work-Fisher_00044_.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
// 融合成片磨刀人头部：H3 估计脚(34,59)，身高约28.5% → 头顶 y≈30.5%
await sharp(SRC)
  .extract({ left: Math.round(W * 0.3), top: Math.round(H * 0.27), width: Math.round(W * 0.09), height: Math.round(H * 0.14) })
  .resize({ width: 1000 })
  .png()
  .toFile("W:/data/generated/test-affine/fused_v3_head.png");
console.log("done", W, H);
