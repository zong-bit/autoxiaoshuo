import sharp from "sharp";

for (const n of ["01", "03", "06", "09"]) {
  await sharp(`W:/data/generated/h3-wmorbit-result/frame_${n}.png`)
    .extract({ left: 0, top: 0, width: 300, height: 400 })
    .png()
    .toFile(`W:/data/generated/h3-wmorbit-result/crop_door_${n}.png`);
}
console.log("done");
