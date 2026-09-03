// 左学徒脚底接触区 2 倍放大：最终确认接地（H3 探针 vs 目检矛盾仲裁）
import sharp from "sharp";

const SRC = "W:/data/generated/test-affine/final_collage_1787780257670.png";
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;

// 学徒脚位(14,88)，裁 x 8-22%, y 78-95% 再放大 2 倍
const left = Math.round(0.08 * W);
const top = Math.round(0.78 * H);
const width = Math.round(0.14 * W);
const height = Math.round(0.17 * H);
await sharp(SRC)
  .extract({ left, top, width, height })
  .resize({ width: width * 2, height: height * 2, kernel: "nearest" })
  .png()
  .toFile("W:/data/generated/test-affine/v6r2_apprentice_feet_2x.png");
console.log(`v6r2_apprentice_feet_2x.png done (${width}x${height} -> ${width * 2}x${height * 2})`);

// 同时裁一个学徒下半身：膝盖到脚（看小腿与地面的衔接）
await sharp(SRC)
  .extract({ left: Math.round(0.07 * W), top: Math.round(0.65 * H), width: Math.round(0.16 * W), height: Math.round(0.3 * H) })
  .png()
  .toFile("W:/data/generated/test-affine/v6r2_apprentice_lower.png");
console.log("v6r2_apprentice_lower.png done");
