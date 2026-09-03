import sharp from "sharp";
for (const n of ["磨刀人", "左学徒", "右顾客"]) {
  const m = await sharp(`W:/data/generated/test-affine/char_${n}.png`).metadata();
  console.log(n, `${m.width}x${m.height}`);
  await sharp(`W:/data/generated/test-affine/char_${n}.png`)
    .resize({ width: 1600 })
    .jpeg({ quality: 82 })
    .toFile(`W:/data/generated/test-affine/char_${n}_view.jpg`);
}
