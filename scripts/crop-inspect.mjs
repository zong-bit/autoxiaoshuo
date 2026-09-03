import sharp from "sharp";
const DIR = "W:/data/generated/test-affine";
const targets = [
  { src: "final_collage_1787770265295.png", tag: "final" },
  { src: "collage_oblique.png", tag: "collage" },
  { src: "scene_oblique.png", tag: "scene" },
];
for (const t of targets) {
  const m = await sharp(`${DIR}/${t.src}`).metadata();
  const W = m.width, H = m.height;
  console.log(`${t.tag}: ${W}x${H}`);
  const crops = [
    { name: `${t.tag}_door.png`, region: { left: Math.round(W * 0.14), top: Math.round(H * 0.02), width: Math.round(W * 0.30), height: Math.round(H * 0.75) } },
    { name: `${t.tag}_left.png`, region: { left: 0, top: Math.round(H * 0.25), width: Math.round(W * 0.36), height: Math.round(H * 0.75) } },
    { name: `${t.tag}_right.png`, region: { left: Math.round(W * 0.44), top: Math.round(H * 0.25), width: Math.round(W * 0.5), height: Math.round(H * 0.75) } },
  ];
  for (const c of crops) {
    await sharp(`${DIR}/${t.src}`).extract(c.region).resize({ width: 1000 }).png().toFile(`${DIR}/${c.name}`);
  }
}
