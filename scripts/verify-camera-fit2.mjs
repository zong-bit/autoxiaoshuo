// 场景图拆解台精确定位：中央区最大连通亮块（顶面）的包围盒
import sharp from "sharp";

const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE).resize(1280, 720, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

const isBright = (x, y) => {
  const i = y * W + x;
  const r = data[i * ch];
  const g = data[i * ch + 1];
  const b = data[i * ch + 2];
  const lum = 0.299 * r + 0.587 * g + 0.114 * b;
  const sat = Math.max(r, g, b) - Math.min(r, g, b);
  return lum > 130 && sat < 40;
};

// BFS 最大连通域（限中央区）
const seen = new Uint8Array(W * H);
let best = null;
for (let y = Math.floor(H * 0.4); y < H; y++) {
  for (let x = Math.floor(W * 0.3); x < Math.floor(W * 0.8); x++) {
    const i = y * W + x;
    if (seen[i] || !isBright(x, y)) continue;
    const queue = [i];
    seen[i] = 1;
    let minX = x;
    let maxX = x;
    let minY = y;
    let maxY = y;
    let n = 0;
    while (queue.length) {
      const j = queue.pop();
      const jx = j % W;
      const jy = Math.floor(j / W);
      n++;
      if (jx < minX) minX = jx;
      if (jx > maxX) maxX = jx;
      if (jy < minY) minY = jy;
      if (jy > maxY) maxY = jy;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = jx + dx;
        const ny = jy + dy;
        if (nx < Math.floor(W * 0.28) || nx >= Math.floor(W * 0.82) || ny < Math.floor(H * 0.35) || ny >= H) continue;
        const k = ny * W + nx;
        if (!seen[k] && isBright(nx, ny)) {
          seen[k] = 1;
          queue.push(k);
        }
      }
    }
    if (!best || n > best.n) best = { n, minX, maxX, minY, maxY };
  }
}
const pct = (v, total) => Math.round((v / total) * 1000) / 10;
console.log(
  `最大亮连通域: x ${pct(best.minX, W)}~${pct(best.maxX, W)}（宽${pct(best.maxX - best.minX, W)}%），y ${pct(best.minY, H)}~${pct(best.maxY, H)}（高${pct(best.maxY - best.minY, H)}%），${best.n} 像素`,
);
console.log("名义相机投影拆解台顶面: x 45.4~59.2，y 58.2~68.4；台脚 y 75.1");
