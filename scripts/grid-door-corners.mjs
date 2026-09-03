// 在场景图左侧门区叠加细网格（5%一档，含坐标标注）并放大2倍，供视觉读四角。
import sharp from "sharp";

const SRC = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const OUT = "W:/data/generated/previz-multiangle/grid_door_zone.png";

// 裁剪区：x 0~46%，y 12~82%（覆盖门单元+开口+门前地面），2倍放大
const CROP = { left: 0, top: 0.12, width: 0.46, height: 0.70 };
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

const svgGrid = [];
const stepPct = 5;
for (let gx = 0; gx <= 100; gx += stepPct) {
  const x = (gx / 100) * px.width * SCALE;
  const major = gx % 10 === 0;
  svgGrid.push(`<line x1="${x}" y1="0" x2="${x}" y2="${px.height * SCALE}" stroke="${major ? "#ff2d55" : "#ffffff"}" stroke-opacity="${major ? 0.9 : 0.45}" stroke-width="${major ? 2 : 1}"/>`);
  svgGrid.push(`<text x="${x + 4}" y="22" fill="#ffe066" font-size="18" font-family="monospace" font-weight="bold">${gx}</text>`);
}
for (let gy = 0; gy <= 100; gy += stepPct) {
  const y = (gy / 100) * px.height * SCALE;
  const major = gy % 10 === 0;
  svgGrid.push(`<line x1="0" y1="${y}" x2="${px.width * SCALE}" y2="${y}" stroke="${major ? "#ff2d55" : "#ffffff"}" stroke-opacity="${major ? 0.9 : 0.45}" stroke-width="${major ? 2 : 1}"/>`);
  svgGrid.push(`<text x="6" y="${y - 5}" fill="#ffe066" font-size="18" font-family="monospace" font-weight="bold">${gy}</text>`);
}
const svg = `<svg width="${px.width * SCALE}" height="${px.height * SCALE}" xmlns="http://www.w3.org/2000/svg">${svgGrid.join("")}</svg>`;

await sharp(SRC)
  .extract({ left: px.left, top: px.top, width: px.width, height: px.height })
  .resize(px.width * SCALE, px.height * SCALE, { kernel: "nearest" })
  .composite([{ input: Buffer.from(svg), blend: "over" }])
  .png()
  .toFile(OUT);

console.log(`已生成 ${OUT}`);
console.log(`网格坐标系：x=0~100 对应裁剪区水平方向（即原图 x 0~46%），y=0~100 对应裁剪区垂直方向（即原图 y 12~82%）`);
console.log(`换算：原图x% = 裁剪x% × 0.46；原图y% = 12 + 裁剪y% × 0.70`);
