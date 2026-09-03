import sharp from "sharp";
const IMG = "W:/data/generated/previz-multiangle/whitemodel_shot1_front.png";
const { data, info } = await sharp(IMG).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

function classify(r, g, b) {
  if (b > 90 && b > r * 1.8 && b > g * 1.6 && r < 120) return "blue_knifeman"; // #007aff
  if (r > 200 && g < 90 && b < 90) return "red_zong"; // #ff3b30
  const lum = (r + g + b) / 3;
  // wall 0x5d6673=(93,102,115) shaded 0.55-1.0 → r 51-93 g 56-102 b 63-115
  if (Math.abs(b - r) > 8 && b > r && g > r && b >= 60 && b <= 118 && r >= 45 && r <= 96 && g <= 104 && b - r <= 25 && lum < 110) return "wall";
  // door 0xa8967c=(168,150,124) → warm tan
  if (r > 120 && r < 185 && g > 105 && g < 166 && b > 80 && b < 140 && r - b > 25 && r - g > 8) return "door";
  // bed 0x7d8aa8=(125,138,168) → blue-gray
  if (b > 130 && b < 176 && g > 105 && g < 150 && r > 85 && r < 130 && b - r > 30 && lum < 165) return "bed";
  return null;
}

const boxes = {};
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    const i = (y * W + x) * ch;
    const kind = classify(data[i], data[i + 1], data[i + 2]);
    if (!kind) continue;
    const box = (boxes[kind] ||= { minX: W, maxX: 0, minY: H, maxY: 0, count: 0 });
    box.count++;
    if (x < box.minX) box.minX = x;
    if (x > box.maxX) box.maxX = x;
    if (y < box.minY) box.minY = y;
    if (y > box.maxY) box.maxY = y;
  }
}
const pct = (v) => Math.round((v / W) * 1000) / 10;
const pctY = (v) => Math.round((v / H) * 1000) / 10;
for (const [kind, box] of Object.entries(boxes)) {
  console.log(
    `${kind}: x ${pct(box.minX)}%~${pct(box.maxX)}%, y ${pctY(box.minY)}%~${pctY(box.maxY)}%, ${box.count} px`,
  );
}
