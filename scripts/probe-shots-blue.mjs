import sharp from "sharp";
for (const name of ["whitemodel_shot1_front.png", "whitemodel_shot2_left35.png", "whitemodel_shot3_right35.png", "whitemodel_shot4_left70.png"]) {
  const { data, info } = await sharp(`W:/data/generated/previz-multiangle/${name}`).raw().toBuffer({ resolveWithObject: true });
  const W = info.width;
  const H = info.height;
  const ch = info.channels;
  let minX = W, maxX = 0, minY = H, maxY = 0, count = 0;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * ch;
      const r = data[i], g = data[i + 1], b = data[i + 2];
      if (b > 90 && b > r * 1.8 && b > g * 1.6 && r < 120) {
        count++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  const pct = (v, m) => Math.round((v / m) * 1000) / 10;
  console.log(`${name}: blue ${count}px, x ${pct(minX, W)}%~${pct(maxX, W)}%, y ${pct(minY, H)}%~${pct(maxY, H)}%`);
}
