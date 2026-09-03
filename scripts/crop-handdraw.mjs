// 精读用户手绘俯视图：分块放大，标注每块的坐标范围
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";

const SRC = "W:/data/generated/previz-fitted/user_handdraw_top.png";
const OUT = "W:/data/generated/previz-fitted/hd/";
await fs.mkdir(OUT, { recursive: true });

const img = sharp(SRC);
const meta = await img.metadata();
const W = meta.width;
const H = meta.height;
console.log("size", W, H);

// 内容包围盒（二值化后找非白像素范围）
const { data, info } = await sharp(SRC)
  .greyscale()
  .raw()
  .toBuffer({ resolveWithObject: true });

let minX = W, minY = H, maxX = -1, maxY = -1;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const v = data[y * info.width + x];
    if (v < 245) {
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
}
console.log("bbox", { minX, minY, maxX, maxY, bw: maxX - minX, bh: maxY - minY });

// 带边距裁剪
const pad = 8;
const cx0 = Math.max(0, minX - pad), cy0 = Math.max(0, minY - pad);
const cw = Math.min(W - cx0, maxX - minX + pad * 2);
const ch = Math.min(H - cy0, maxY - minY + pad * 2);
await sharp(SRC).extract({ left: cx0, top: cy0, width: cw, height: ch }).toFile(path.join(OUT, "0_bbox.png"));
console.log("bbox crop saved", cw, ch);

// 2x2 / 3x3 网格放大裁剪
const GRID = 3;
const tileW = Math.floor(cw / GRID);
const tileH = Math.floor(ch / GRID);
for (let gy = 0; gy < GRID; gy++) {
  for (let gx = 0; gx < GRID; gx++) {
    const l = cx0 + gx * tileW;
    const t = cy0 + gy * tileH;
    const tw = gx === GRID - 1 ? cw - gx * tileW : tileW;
    const th = gy === GRID - 1 ? ch - gy * tileH : tileH;
    await sharp(SRC)
      .extract({ left: l, top: t, width: tw, height: th })
      .resize(tw * 3, th * 3, { kernel: "nearest" })
      .toFile(path.join(OUT, `grid_${gy}_${gx}.png`));
  }
}
console.log("grid tiles done");
