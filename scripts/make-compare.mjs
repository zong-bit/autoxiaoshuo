// 合成「参考图 × 算法平面图 × 白膜俯视」三列对比图
import sharp from "sharp";

const args = process.argv.slice(2);
const paths = args.filter((x) => /\.(png|jpe?g|webp|bmp)$/i.test(x)).slice(0, 3);
const labelArgs = args.filter((x) => x.startsWith("label:")).map((x) => x.slice(6));
const labels = labelArgs.length === 3 ? labelArgs : ["参考图（真值）", "算法平面图", "白膜俯视"];
const [userPath, planPath, topPath] = paths;

const cellW = 720;
const bandH = 64;
const totalH = 720 + bandH;
const bg = { r: 18, g: 20, b: 24, alpha: 1 };
const fontfile = "C:/Windows/Fonts/msyh.ttc";

const imgs = [];
for (let i = 0; i < 3; i += 1) {
  const p = paths[i];
  const label = labels[i];
  const resized = await sharp(p)
    .resize(cellW, 720, { fit: "inside" })
    .toBuffer();
  const labelBuf = await sharp({
    text: {
      text: `<span foreground="white" font-family="Microsoft YaHei">${label}</span>`,
      dpi: 72,
      fontfile,
      rgba: true,
    },
  }).png().toBuffer();
  const sheet = await sharp({
    create: { width: cellW, height: totalH, channels: 4, background: bg },
  })
    .composite([
      { input: resized, top: bandH, left: 0 },
      { input: labelBuf, top: 16, left: 16 },
    ])
    .png()
    .toBuffer();
  imgs.push(sheet);
}

const W = cellW * 3;
const canvas = await sharp({
  create: { width: W, height: totalH, channels: 4, background: bg },
})
  .composite(imgs.map((buf, i) => ({ input: buf, left: i * cellW, top: 0 })))
  .png()
  .toFile("W:/data/generated/previz-fitted/compare_v2.png");
console.log("ok", W, totalH);
