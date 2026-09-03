// 正面机位参数搜索：让白膜门洞/人偶屏幕位置对齐场景图实测（门x35.5-40.5、台面x45-59/y55-70）
// 同时保持磨刀人遮挡物理（camH=2.6 时视线全部从门洞开口穿过，与 lookAt/fov 无关）
import * as THREE from "three";

const CANVAS = { width: 1280, height: 720 };

function makeCam(camH, lookAtX, fov) {
  const camera = new THREE.PerspectiveCamera(fov, CANVAS.width / CANVAS.height, 0.1, 100);
  camera.position.set(0, camH, 9.5);
  camera.lookAt(lookAtX, 0.6, 0.8);
  camera.updateProjectionMatrix();
  camera.updateMatrixWorld(true);
  camera.matrixWorldInverse.copy(camera.matrixWorld).invert();
  return camera;
}
function proj(camera, x, y, z) {
  const vp = new THREE.Vector4(x, y, z, 1).applyMatrix4(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  return { x: ((vp.x / vp.w + 1) / 2) * 100, y: ((1 - vp.y / vp.w) / 2) * 100 };
}

const rows = [];
for (const lookAtX of [-0.9, -0.7, -0.5, -0.3, -0.1, 0]) {
  for (const fov of [42, 45, 48, 50]) {
    const cam = makeCam(2.6, lookAtX, fov);
    const doorL = proj(cam, -2.18, 0, 1.65);
    const doorR = proj(cam, -1.38, 0, 1.65);
    const man = proj(cam, -2.95, 0, -1.13);
    const manHead = proj(cam, -2.95, 1.41, -1.13);
    const zong = proj(cam, 0.3, 0.85, 2.6);
    const couchL = proj(cam, 4.5, 0.5, 1.8);
    const couchR = proj(cam, 5.5, 0.5, 2.8);
    const doorC = (doorL.x + doorR.x) / 2;
    const score =
      Math.abs(doorC - 38) * 1.0 +
      Math.abs(man.x - 34.5) * 0.5 +
      Math.abs(zong.x - 52) * 0.3 +
      Math.abs(zong.y - 60) * 0.25 +
      (couchR.x > 99 ? 10 : 0) +
      (couchL.x > 88 ? (couchL.x - 88) * 0.8 : 0);
    rows.push({
      lookAtX, fov, score,
      door: `${doorL.x.toFixed(1)}~${doorR.x.toFixed(1)}`,
      doorY: `${proj(cam, -2.18, 2.05, 1.75).y.toFixed(1)}~${doorL.y.toFixed(1)}`,
      man: `(${man.x.toFixed(1)},${man.y.toFixed(1)})`,
      manHead: manHead.y.toFixed(1),
      zong: `(${zong.x.toFixed(1)},${zong.y.toFixed(1)})`,
      couch: `${couchL.x.toFixed(1)}~${Math.min(couchR.x, 999).toFixed(1)}`,
    });
  }
}
rows.sort((a, b) => a.score - b.score);
console.log("lookAtX fov  score | 门洞x | 门洞y | 磨刀人脚 | 头y | 宗馨薇 | 卧榻x");
for (const r of rows.slice(0, 8)) {
  console.log(
    `${String(r.lookAtX).padStart(6)} ${String(r.fov).padStart(3)} ${r.score.toFixed(2).padStart(5)} | ${r.door.padStart(10)} | ${r.doorY.padStart(10)} | ${r.man.padStart(12)} | ${r.manHead.padStart(5)} | ${r.zong.padStart(12)} | ${r.couch}`,
  );
}
console.log("\n目标: 门洞中心38%（场景图35.5~40.5），磨刀人脚x≈34.5（门洞左沿左一点），宗馨薇(52,60)，卧榻不出画");
