// 名义相机与场景图契合度独立测试：拆解台顶面投影 vs 场景图中实测亮面位置
// 拆解台：world 中心(0.3, z=3.1)，顶面 y=0.85，1.8×1.0m —— 与场景图无关的独立对照物
import sharp from "sharp";
import * as THREE from "three";

const cam = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 100);
cam.position.set(0, 8.5, 9.5);
cam.lookAt(0, 0, 0.8);
cam.updateProjectionMatrix();
cam.updateMatrixWorld(true);
const project = (x, y, z) => {
  const v = new THREE.Vector3(x, y, z).project(cam);
  return { x: Math.round(((v.x + 1) / 2) * 1000) / 10, y: Math.round(((1 - v.y) / 2) * 1000) / 10 };
};

const cx = 0.3;
const cz = 3.1;
const hw = 0.9;
const hd = 0.5;
const top = 0.85;
console.log("== 名义相机下拆解台顶面投影（屏幕%）==");
console.log("前左", project(cx - hw, top, cz + hd), "前右", project(cx + hw, top, cz + hd));
console.log("后左", project(cx - hw, top, cz - hd), "后右", project(cx + hw, top, cz - hd));
console.log("台脚落地前左", project(cx - hw, 0, cz + hd), "前右", project(cx + hw, 0, cz + hd));

// 场景图中拆解台检测：中央区亮金属面（高亮度、低饱和的水平区域）
const SCENE = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const { data, info } = await sharp(SCENE).resize(1280, 720, { fit: "fill" }).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

// 亮金属：亮度高、RGB差异小（灰白反光）
let minX = W;
let maxX = 0;
let minY = H;
let maxY = 0;
let count = 0;
for (let y = Math.floor(H * 0.4); y < H; y++) {
  for (let x = Math.floor(W * 0.3); x < Math.floor(W * 0.75); x++) {
    const i = y * W + x;
    const r = data[i * ch];
    const g = data[i * ch + 1];
    const b = data[i * ch + 2];
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    const sat = Math.max(r, g, b) - Math.min(r, g, b);
    if (lum > 110 && sat < 45) {
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
}
const pct = (v, total) => Math.round((v / total) * 1000) / 10;
console.log(`\n== 场景图中央亮金属区实测（屏幕%）==`);
console.log(
  `x ${pct(minX, W)}~${pct(maxX, W)}（宽${pct(maxX - minX, W)}%），y ${pct(minY, H)}~${pct(maxY, H)}（高${pct(maxY - minY, H)}%），${count} 像素`,
);
