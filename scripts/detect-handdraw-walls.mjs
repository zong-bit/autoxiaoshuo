// 把用户手绘图旋转对齐到水平，做墙体线检测，输出结构
import path from "node:path";
import sharp from "sharp";

const SRC = "W:/data/generated/previz-fitted/user_handdraw_top.png";
const OUT = "W:/data/generated/previz-fitted/hd/";

const bbox = { left: 137, top: 116, width: 740, height: 741 };

// 旋转 -45° 对齐（把斜向房间转正）
for (const deg of [45, -45]) {
  await sharp(SRC)
    .extract(bbox)
    .rotate(deg, { background: "#ffffff" })
    .resize(1600, 1600, { fit: "inside", kernel: "nearest" })
    .toFile(path.join(OUT, `rot${deg > 0 ? "p" : "m"}${Math.abs(deg)}.png`));
}

// 读旋转后图像做逐行列黑色像素统计
async function analyze(file) {
  const { data, info } = await sharp(file).greyscale().raw().toBuffer({ resolveWithObject: true });
  const W = info.width, H = info.height;
  // 行统计：每一行黑色像素数量
  const rows = [];
  for (let y = 0; y < H; y++) {
    let cnt = 0;
    for (let x = 0; x < W; x++) if (data[y * W + x] < 128) cnt++;
    rows.push(cnt);
  }
  const cols = [];
  for (let x = 0; x < W; x++) {
    let cnt = 0;
    for (let y = 0; y < H; y++) if (data[y * W + x] < 128) cnt++;
    cols.push(cnt);
  }
  return { W, H, rows, cols };
}

for (const deg of [45, -45]) {
  const f = path.join(OUT, `rot${deg > 0 ? "p" : "m"}${Math.abs(deg)}.png`);
  const { W, H, rows, cols } = await analyze(f);
  // 找出明显的水平墙线：连续多行、每行黑色像素数高
  const hLines = [];
  for (let y = 0; y < H; y++) {
    if (rows[y] > 150) hLines.push(y);
  }
  // 聚类连续行
  const hClusters = [];
  let s = -1, prev = -2;
  for (const y of hLines) {
    if (s < 0) s = y;
    else if (y - prev > 3) { hClusters.push([s, prev]); s = y; }
    prev = y;
  }
  if (s >= 0) hClusters.push([s, prev]);
  console.log(`=== rot ${deg} deg, W=${W} H=${H} ===`);
  console.log("H墙线(行):", JSON.stringify(hClusters));
  const vClusters = [];
  s = -1; prev = -2;
  for (let x = 0; x < W; x++) {
    if (cols[x] > 120) {
      if (s < 0) s = x;
    } else if (s >= 0) { vClusters.push([s, x - 1]); s = -1; }
  }
  if (s >= 0) vClusters.push([s, W - 1]);
  console.log("V墙线(列):", JSON.stringify(vClusters));
}
