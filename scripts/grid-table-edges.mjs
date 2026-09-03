// 拆解台区域：Sobel边缘图 + 网格，绕开内容审查读取台面几何。
import sharp from "sharp";

const SRC = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const OUT = "W:/data/generated/previz-multiangle/grid_table_edges.png";

const CROP = { left: 0.28, top: 0.44, width: 0.50, height: 0.44 };
const SCALE = 2;

const img = sharp(SRC);
const meta = await img.metadata();
const W = meta.width, H = meta.height;
const px = {
  left: Math.round(CROP.left * W),
  top: Math.round(CROP.top * H),
  width: Math.round(CROP.width * W),
  height: Math.round(CROP.height * H),
};

const edgeBuf = await sharp(SRC)
  .extract({ left: px.left, top: px.top, width: px.width, height: px.height })
  .greyscale()
  .convolve({
    width: 3, height: 3,
    kernel: [-1, 0, 1, -2, 0, 2, -1, 0, 1],
  })
  .linear(2.2, 0)
  .png()
  .toBuffer();

const svgGrid = [];
for (let gx = 0; gx <= 100; gx += 5) {
  const x = (gx / 100) * px.width * SCALE;
  const major = gx % 10 === 0;
  svgGrid.push(`<line x1="${x}" y1="0" x2="${x}" y2="${px.height * SCALE}" stroke="${major ? "#ff2d55" : "#ffffff"}" stroke-opacity="${major ? 0.85 : 0.4}" stroke-width="${major ? 2 : 1}"/>`);
  svgGrid.push(`<text x="${x + 4}" y="20" fill="#ffe066" font-size="16" font-family="monospace" font-weight="bold">${gx}</text>`);
}
for (let gy = 0; gy <= 100; gy += 5) {
  const y = (gy / 100) * px.height * SCALE;
  const major = gy % 10 === 0;
  svgGrid.push(`<line x1="0" y1="${y}" x2="${px.width * SCALE}" y2="${y}" stroke="${major ? "#ff2d55" : "#ffffff"}" stroke-opacity="${major ? 0.85 : 0.4}" stroke-width="${major ? 2 : 1}"/>`);
  svgGrid.push(`<text x="5" y="${y - 4}" fill="#ffe066" font-size="16" font-family="monospace" font-weight="bold">${gy}</text>`);
}
const svg = `<svg width="${px.width * SCALE}" height="${px.height * SCALE}" xmlns="http://www.w3.org/2000/svg">${svgGrid.join("")}</svg>`;

await sharp(edgeBuf)
  .resize(px.width * SCALE, px.height * SCALE, { kernel: "nearest" })
  .composite([{ input: Buffer.from(svg), blend: "over" }])
  .png()
  .toFile(OUT);

console.log(`已生成 ${OUT}`);
console.log(`换算：原图x% = 28 + 裁剪x% × 0.50；原图y% = 44 + 裁剪y% × 0.44`);
