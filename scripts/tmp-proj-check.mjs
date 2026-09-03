import * as THREE from "three";

const W = 1280;
const H = 720;
const cam = new THREE.PerspectiveCamera(50, W / H, 0.1, 100);
cam.position.set(0, 2.6, 9.5);
cam.lookAt(-0.1, 0.6, 0.8);
cam.updateProjectionMatrix();
cam.updateMatrixWorld(true);
cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
const vp = new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse);
const p = (x, y, z) => {
  const v = new THREE.Vector4(x, y, z, 1).applyMatrix4(vp);
  return `(${((v.x / v.w + 1) / 2 * 100).toFixed(1)}, ${((1 - v.y / v.w) / 2 * 100).toFixed(1)})`;
};

console.log("台面顶面0.85m四角: 近左" + p(-0.6, 0.85, 2.6) + " 近右" + p(1.2, 0.85, 2.6) + " 远左" + p(-0.6, 0.85, 3.6) + " 远右" + p(1.2, 0.85, 3.6));
const rad = (112 * Math.PI) / 180;
const hx = 0.3 + Math.cos(rad) * 1.65;
const hz = 2.6 - Math.sin(rad) * 1.65;
console.log("宗馨薇脚:", p(0.3, 0.85, 2.6), " 头(沿112°方向1.65m):", p(hx, 0.85, hz));
console.log("磨刀人头(-2.95,1.41,-1.13):", p(-2.95, 1.41, -1.13), " 脚:", p(-2.95, 0, -1.13));
console.log("门洞左柱顶(-2.18,2.05,1.65):", p(-2.18, 2.05, 1.65), " 左柱底:", p(-2.18, 0, 1.65), " 右柱底(-1.38,0,1.65):", p(-1.38, 0, 1.65));
console.log("隔墙右沿顶(-2.18,2.4,1.75):", p(-2.18, 2.4, 1.75), " 底:", p(-2.18, 0, 1.75));
