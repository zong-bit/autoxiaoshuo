import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/scene.png";
const OUT = "W:/data/generated/test-affine/scene_grid.png";

const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;

const lines = [];
const labels = [];
for (let gx = 0; gx <= 100; gx += 5) {
  const px = Math.round((gx / 100) * W);
  const major = gx % 10 === 0;
  lines.push(`<line x1="${px}" y1="0" x2="${px}" y2="${H}" stroke="#00ffcc" stroke-width="${major ? 3 : 1.5}" opacity="${major ? 0.9 : 0.55}"/>`);
  labels.push(`<text x="${px + 6}" y="60" fill="#00ffcc" font-size="42" font-family="sans-serif" font-weight="bold">${gx}</text>`);
}
for (let gy = 0; gy <= 100; gy += 5) {
  const py = Math.round((gy / 100) * H);
  const major = gy % 10 === 0;
  lines.push(`<line x1="0" y1="${py}" x2="${W}" y2="${py}" stroke="#00ffcc" stroke-width="${major ? 3 : 1.5}" opacity="${major ? 0.9 : 0.55}"/>`);
  labels.push(`<text x="14" y="${py - 10}" fill="#00ffcc" font-size="42" font-family="sans-serif" font-weight="bold">${gy}</text>`);
}

const svg = Buffer.from(
  `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}">${lines.join("")}${labels.join("")}</svg>`,
);
await sharp(SRC).composite([{ input: svg }]).png().toFile(OUT);
console.log(`grid → ${OUT} (${W}x${H})`);
