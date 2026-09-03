import sharp from "sharp";
const { data, info } = await sharp("W:/data/generated/previz-multiangle/whitemodel_shot1_front.png").raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height, ch = info.channels;
const bands = {};
for (let y = 0; y < H; y += 20) {
  let count = 0, minX = W, maxX = 0;
  for (let yy = y; yy < Math.min(y + 20, H); yy++) {
    for (let x = 0; x < W; x++) {
      const i = (yy * W + x) * ch;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (r > 170 && g < 100 && b < 100) { count++; if (x < minX) minX = x; if (x > maxX) maxX = x; }
    }
  }
  if (count > 0) console.log(`y ${Math.round((y / H) * 100)}%~${Math.round(((y + 20) / H) * 100)}%: ${count}px, x ${Math.round((minX / W) * 1000) / 10}~${Math.round((maxX / W) * 1000) / 10}%`);
}
