// 将用户手绘参考图裁成 3x3 网格，便于逐区查看
import fs from "node:fs/promises";
import sharp from "sharp";

const SRC = "W:/data/generated/previz-fitted/user_sketch_big.png";
const OUT_DIR = "W:/data/generated/previz-fitted/crop_grid";

const img = sharp(SRC);
const meta = await img.metadata();
console.log("orig size:", meta.width, "x", meta.height);

await fs.mkdir(OUT_DIR, { recursive: true });
const W = meta.width, H = meta.height;
const CW = Math.floor(W / 3), CH = Math.floor(H / 3);
for (let r = 0; r < 3; r++) {
  for (let c = 0; c < 3; c++) {
    const out = `${OUT_DIR}/c${c}_r${r}.png`;
    await img.clone()
      .extract({ left: c * CW, top: r * CH, width: CW, height: CH })
      .resize({ width: 1400 })
      .toFile(out);
    console.log("saved", out);
  }
}
// 整图放大
await img.clone().resize({ width: 2200 }).toFile(`${OUT_DIR}/full.png`);
console.log("saved full");
