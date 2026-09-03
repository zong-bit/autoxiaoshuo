// 给斜构图场景叠加百分比网格 + 左侧标尺，供精读门洞坐标
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/scene_oblique.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;

const lines = [];
for (let x = 0; x <= 100; x += 5) {
  const major = x % 10 === 0;
  lines.push(`<line x1="${(x / 100) * W}" y1="0" x2="${(x / 100) * W}" y2="${H}" stroke="${major ? "#00ff88" : "#00ff88"}" stroke-width="${major ? 4 : 2}" opacity="${major ? 0.9 : 0.45}"/>`);
  if (major) {
    lines.push(`<text x="${(x / 100) * W + 12}" y="70" fill="#00ff88" font-size="52" font-family="sans-serif" font-weight="bold">${x}</text>`);
    lines.push(`<text x="${(x / 100) * W + 12}" y="${H - 20}" fill="#00ff88" font-size="52" font-family="sans-serif" font-weight="bold">${x}</text>`);
  }
}
for (let y = 0; y <= 100; y += 5) {
  const major = y % 10 === 0;
  lines.push(`<line x1="0" y1="${(y / 100) * H}" x2="${W}" y2="${(y / 100) * H}" stroke="#00ff88" stroke-width="${major ? 4 : 2}" opacity="${major ? 0.9 : 0.45}"/>`);
  if (major) {
    lines.push(`<text x="20" y="${(y / 100) * H - 12}" fill="#00ff88" font-size="52" font-family="sans-serif" font-weight="bold">${y}</text>`);
    lines.push(`<text x="${W - 90}" y="${(y / 100) * H - 12}" fill="#00ff88" font-size="52" font-family="sans-serif" font-weight="bold">${y}</text>`);
  }
}

const svg = Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${lines.join("")}</svg>`);
await sharp(SRC).composite([{ input: svg }]).png().toFile("W:/data/generated/test-affine/scene_oblique_grid.png");
console.log(`网格图 → W:/data/generated/test-affine/scene_oblique_grid.png`);
