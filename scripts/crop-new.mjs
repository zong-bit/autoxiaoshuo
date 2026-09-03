import sharp from "sharp";
const DIR = "W:/data/generated/test-affine";
const m = await sharp(`${DIR}/collage_oblique.png`).metadata();
const W = m.width, H = m.height;
const crops = [
  { name: "new_door.png", region: { left: Math.round(W * 0.18), top: Math.round(H * 0.05), width: Math.round(W * 0.26), height: Math.round(H * 0.72) } },
  { name: "new_left.png", region: { left: 0, top: Math.round(H * 0.15), width: Math.round(W * 0.34), height: Math.round(H * 0.85) } },
  { name: "new_right.png", region: { left: Math.round(W * 0.48), top: Math.round(H * 0.2), width: Math.round(W * 0.46), height: Math.round(H * 0.8) } },
];
for (const c of crops) {
  await sharp(`${DIR}/collage_oblique.png`).extract(c.region).resize({ width: 1000 }).png().toFile(`${DIR}/${c.name}`);
}
console.log("done", W, H);
