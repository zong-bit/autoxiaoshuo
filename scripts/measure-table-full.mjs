// 拆解台台面逐行全量扫描：每行找亮金属带的最左/最右有效边界（带噪点过滤）。
import sharp from "sharp";

const SRC = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SRC).greyscale().raw().toBuffer({ resolveWithObject: true });
const W = info.width, H = info.height;

const lum = (x, y) => data[y * W + x];

// 行带：y 50~80%，列 x 22~78%；亮=lum>105；用连续段长度>=15px过滤散点
const Y0 = Math.round(H * 0.50), Y1 = Math.round(H * 0.80);
const X0 = Math.round(W * 0.22), X1 = Math.round(W * 0.78);
const MIN_RUN = 15;

const pct = (x, y) => [+(100 * x / W).toFixed(1), +(100 * y / H).toFixed(1)];

console.log("行(y%): 台面亮带范围 x% (最左~最右, 段数)");
for (let y = Y0; y <= Y1; y += Math.round(H * 0.005)) {
  const runs = [];
  let run = null;
  for (let x = X0; x < X1; x += 1) {
    if (lum(x, y) > 105) {
      if (run === null) run = { from: x, to: x };
      else run.to = x;
    } else if (run) {
      if (run.to - run.from >= MIN_RUN) runs.push({ ...run });
      run = null;
    }
  }
  if (run && run.to - run.from >= MIN_RUN) runs.push({ ...run });
  if (runs.length) {
    const left = runs[0].from, right = runs[runs.length - 1].to;
    const spans = runs.map((r) => `${(100 * r.from / W).toFixed(1)}~${(100 * r.to / W).toFixed(1)}`).join(" ");
    const [ly, ry] = [y].map((v) => (100 * v / H).toFixed(1));
    console.log(`y${ry}%: x ${(100 * left / W).toFixed(1)}~${(100 * right / W).toFixed(1)}  [${spans}]`);
  }
}
