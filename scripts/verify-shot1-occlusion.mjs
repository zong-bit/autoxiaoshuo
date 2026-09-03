// 定量验证正面白膜（低位机位）：蓝衣人偶（磨刀人A）可见像素范围 vs 门洞/隔墙屏幕位置
import sharp from "sharp";
import * as THREE from "three";

const CANVAS = { width: 1280, height: 720 };
const CAM = { pos: [0, 2.6, 9.5], lookAt: [0, 0.6, 0.8], fov: 42 };

const camera = new THREE.PerspectiveCamera(CAM.fov, CANVAS.width / CANVAS.height, 0.1, 100);
camera.position.set(...CAM.pos);
camera.lookAt(...CAM.lookAt);
camera.updateProjectionMatrix();
camera.updateMatrixWorld(true);
camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
const viewProj = new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
const proj = (x, y, z) => {
  const v = new THREE.Vector3(x, y, z).applyMatrix4(viewProj);
  return { x: +(((v.x + 1) / 2) * 100).toFixed(1), y: +(((1 - v.y) / 2) * 100).toFixed(1) };
};

console.log("== 新机位下关键几何投影 ==");
console.log("  门洞左柱: 底", JSON.stringify(proj(-2.18, 0, 1.6)), "顶", JSON.stringify(proj(-2.18, 2.05, 1.8)));
console.log("  门洞右柱: 底", JSON.stringify(proj(-1.38, 0, 1.6)), "顶", JSON.stringify(proj(-1.38, 2.05, 1.8)));
console.log("  隔墙右沿(=门洞左沿): 顶", JSON.stringify(proj(-2.18, 2.4, 1.7)), "底", JSON.stringify(proj(-2.18, 0, 1.7)));
console.log("  磨刀人头顶(1.41m):", JSON.stringify(proj(-2.95, 1.41, -1.13)));
console.log("  磨刀人脚(0m):", JSON.stringify(proj(-2.95, 0, -1.13)));
console.log("  磨刀人左肩(-2.95-0.3,1.0):", JSON.stringify(proj(-3.25, 1.0, -1.13)));
console.log("  磨刀人右肩(-2.95+0.3,1.0):", JSON.stringify(proj(-2.65, 1.0, -1.13)));

const IMG = "W:/data/generated/previz-multiangle/whitemodel_shot1_front.png";
const { data, info } = await sharp(IMG).raw().toBuffer({ resolveWithObject: true });
const W = info.width;
const H = info.height;
const ch = info.channels;

const isBlue = (i) => {
  const r = data[i * ch];
  const g = data[i * ch + 1];
  const b = data[i * ch + 2];
  return b > 90 && b > r * 1.8 && b > g * 1.6 && r < 120;
};

let minX = W, maxX = 0, minY = H, maxY = 0, count = 0;
for (let y = 0; y < H; y++) {
  for (let x = 0; x < W; x++) {
    if (isBlue(y * W + x)) {
      count++;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y < minY) minY = y;
      if (y > maxY) maxY = y;
    }
  }
}
const pct = (v) => Math.round((v / W) * 1000) / 10;
const pctY = (v) => Math.round((v / H) * 1000) / 10;
console.log(`\n== 蓝衣人偶可见像素 ==`);
console.log(`  ${count} 个（x ${pct(minX)}%~${pct(maxX)}%，y ${pctY(minY)}%~${pctY(maxY)}%）`);
console.log(`  可见宽度 ${pct(maxX - minX + 1)}%（人偶完整投影宽约3.1%→约${count > 0 ? Math.round((pct(maxX - minX + 1) / 3.1) * 100) : 0}%可见）`);
