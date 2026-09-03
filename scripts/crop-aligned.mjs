// 在旋转对齐图(rotm45)上按区域裁剪精读
import path from "node:path";
import sharp from "sharp";

const OUT = "W:/data/generated/previz-fitted/hd/";
const SRC = path.join(OUT, "rotm45.png"); // 1600x1600, 房间水平
const img = sharp(SRC);
const m = await img.metadata();
console.log("size", m.width, m.height);

// 分块 4x4
const W = m.width, H = m.height, N = 4;
const tw = Math.floor(W / N), th = Math.floor(H / N);
for (let gy = 0; gy < N; gy++) {
  for (let gx = 0; gx < N; gx++) {
    await img.clone()
      .extract({ left: gx * tw, top: gy * th, width: gx === N-1 ? W-gx*tw : tw, height: gy === N-1 ? H-gy*th : th })
      .resize(tw*3, th*3, { kernel: "nearest" })
      .toFile(path.join(OUT, `al_${gy}_${gx}.png`));
  }
}
console.log("4x4 tiles done");
