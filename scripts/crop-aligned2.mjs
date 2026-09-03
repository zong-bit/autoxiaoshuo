// 找旋转图内容包围盒并重新分块
import path from "node:path";
import sharp from "sharp";

const OUT = "W:/data/generated/previz-fitted/hd/";
for (const name of ["rotm45.png", "rotp45.png"]) {
  const SRC = path.join(OUT, name);
  const { data, info } = await sharp(SRC).greyscale().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  let minX = W, minY = H, maxX = -1, maxY = -1;
  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      if (data[y * W + x] < 245) {
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }
  console.log(name, "bbox", { minX, minY, maxX, maxY, bw: maxX-minX, bh: maxY-minY });
  const pad = 6;
  const l = Math.max(0, minX - pad), t = Math.max(0, minY - pad);
  const w = Math.min(W - l, maxX - minX + pad*2), h = Math.min(H - t, maxY - minY + pad*2);
  await sharp(SRC).extract({ left: l, top: t, width: w, height: h }).toFile(path.join(OUT, `${name.replace('.png','')}_bbox.png`));
  // 3x3 分块
  const N = 3;
  const tw = Math.floor(w / N), th = Math.floor(h / N);
  for (let gy = 0; gy < N; gy++) for (let gx = 0; gx < N; gx++) {
    const lx = l + gx*tw, ty = t + gy*th;
    const cw = gx===N-1 ? w-gx*tw : tw, ch = gy===N-1 ? h-gy*th : th;
    await sharp(SRC).extract({ left: lx, top: ty, width: cw, height: ch })
      .resize(cw*3, ch*3, { kernel: "nearest" })
      .toFile(path.join(OUT, `${name.replace('.png','')}_t${gy}${gx}.png`));
  }
}
console.log("done");
