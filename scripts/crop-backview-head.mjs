import sharp from "sharp";

// 磨刀人turnaround 5视图：最右是back视图。裁其头部+放大
const SRC = "W:/data/generated/test-affine/char_磨刀人.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
console.log("turnaround", W, H);
// back 视图 = 最右侧 1/5 区域；头部在其上部 ~8%-25% 高度
const bw = Math.round(W / 5);
const bx = W - bw;
await sharp(SRC)
  .extract({ left: Math.round(bx + bw * 0.15), top: Math.round(H * 0.05), width: Math.round(bw * 0.7), height: Math.round(H * 0.25) })
  .resize({ width: 700 })
  .png()
  .toFile("W:/data/generated/test-affine/turnaround_back_head.png");
console.log("done");
