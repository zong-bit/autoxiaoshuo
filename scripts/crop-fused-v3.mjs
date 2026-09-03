import sharp from "sharp";

const SRC = process.argv[2] || "W:/data/generated/openingFrame/1787776215413_Work-Fisher_00044_.png";
const OUT = process.argv[3] || "W:/data/generated/test-affine";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
console.log("src", W, H);

const crops = [
  { name: "v3_door.png", region: { left: Math.round(W * 0.16), top: Math.round(H * 0.0), width: Math.round(W * 0.32), height: Math.round(H * 0.8) } },
  { name: "v3_left.png", region: { left: 0, top: Math.round(H * 0.1), width: Math.round(W * 0.4), height: Math.round(H * 0.9) } },
  { name: "v3_right.png", region: { left: Math.round(W * 0.55), top: Math.round(H * 0.15), width: Math.round(W * 0.45), height: Math.round(H * 0.85) } },
];
for (const c of crops) {
  await sharp(SRC).extract(c.region).png().toFile(`${OUT}/${c.name}`);
  console.log("crop", c.name);
}
