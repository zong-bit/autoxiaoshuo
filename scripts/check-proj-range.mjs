import { floorToScreen, screenToFloor, PROJ_MODE } from "../shared/layoutProjection.js";

console.log("当前投影模式:", PROJ_MODE);
console.log("\n--- floorX=50, h=0 时 floorY → 画面y ---");
for (const fy of [0, 5, 10, 15, 20, 30, 50, 70, 90, 100]) {
  const s = floorToScreen(50, fy, 0);
  const flag = s.y > 100 || s.y < 0 || s.x > 100 || s.x < 0 ? "  <-- 出画!" : "";
  console.log(`floorY=${String(fy).padStart(3)} -> screen(${s.x}, ${s.y})${flag}`);
}

console.log("\n--- 画面底边(y=100)对应的地板位置 ---");
const bottom = screenToFloor(50, 100);
console.log(`screen(50,100) -> floor(${bottom?.x}, ${bottom?.y})`);

console.log("\n--- 四个地板角点的投影 ---");
for (const [fx, fy] of [[0, 0], [100, 0], [0, 100], [100, 100], [50, 0], [50, 10]]) {
  const s = floorToScreen(fx, fy, 0);
  const flag = s.y > 100 || s.y < 0 || s.x > 100 || s.x < 0 ? "  <-- 出画!" : "";
  console.log(`floor(${fx},${fy}) -> screen(${s.x}, ${s.y})${flag}`);
}
