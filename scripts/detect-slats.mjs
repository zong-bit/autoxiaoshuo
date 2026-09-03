// 检测左侧区域是否有卷帘门水平板条纹理：x 12-36 区域行亮度剖面找周期性条纹
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE).resize(1280, 720, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

for (const [x0p, x1p, label] of [
  [12, 36, "宽暗区(x12-36)"],
  [35, 41, "窄深带(x35-41)"],
]) {
  const x0 = Math.floor((x0p / 100) * W);
  const x1 = Math.floor((x1p / 100) * W);
  const profile = [];
  for (let y = Math.floor(H * 0.18); y < Math.floor(H * 0.66); y++) {
    let sum = 0;
    let n = 0;
    for (let x = x0; x < x1; x++) {
      const i = y * W + x;
      sum += 0.299 * data[i * ch] + 0.587 * data[i * ch + 1] + 0.114 * data[i * ch + 2];
      n++;
    }
    profile.push({ y: Math.round((y / H) * 1000) / 10, lum: Math.round(sum / n) });
  }
  // 一维差分找峰谷周期
  let flips = 0;
  let prevDir = 0;
  const minLum = Math.min(...profile.map((p) => p.lum));
  const maxLum = Math.max(...profile.map((p) => p.lum));
  for (let k = 1; k < profile.length; k++) {
    const d = profile[k].lum - profile[k - 1].lum;
    const dir = d > 0.8 ? 1 : d < -0.8 ? -1 : 0;
    if (dir !== 0 && prevDir !== 0 && dir !== prevDir) flips++;
    if (dir !== 0) prevDir = dir;
  }
  console.log(`${label}: 亮度范围 ${minLum}~${maxLum}，行剖面起伏次数 ${flips}（周期条纹≈高起伏，平墙≈低起伏）`);
  console.log(
    "  亮度剖面(每4行):",
    profile
      .filter((_, idx) => idx % 4 === 0)
      .map((p) => `y${p.y}:${p.lum}`)
      .join(" "),
  );
}
