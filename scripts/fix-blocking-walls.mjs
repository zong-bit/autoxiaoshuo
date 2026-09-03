// 修正编辑器 blockingLayout 的墙体锚点：
// 改为「轴对齐位置 + 145/55 绝对朝向」，与家具同基准、门洞紧贴门锚点。
import fs from "node:fs/promises";

const IMAGES = "W:/data/images.json";
const POS_ID = "b3c4165e-8cde-4994-a86d-6c225d571327";

// 与 previz buildRoomWalls 同一房间轴对齐范围（世界坐标，floor→world: x=(fx/100)*10-5, z=5-(fy/100)*10）
const zFront = 0.35, zBack = -4.3, xL = -4.5, xR = 4.8;
const thick = 0.2, wallH = 2.5;
const shutter = { x: -2.25, z: -1.24, w: 2.18, h: 2.35 };
const doorHalf = shutter.w / 2;

const floor = (x, z) => ({
  floorX: Math.round((x + 5) * 100) / 10,
  floorY: Math.round((5 - z) * 100) / 10,
});

const walls = [
  // 后墙(沿145轴铺), 侧墙(沿55轴铺), 间隔断+过梁(沿145轴,门洞在门处)
  { name: "后墙", cx: (xL + xR) / 2, cz: zBack, size: [xR - xL + thick, thick, wallH], rot: 145 },
  { name: "左外墙", cx: xL, cz: (zFront + zBack) / 2, size: [thick, zFront - zBack + thick, wallH], rot: 55 },
  { name: "右外墙", cx: xR, cz: (zFront + zBack) / 2, size: [thick, zFront - zBack + thick, wallH], rot: 55 },
  { name: "内间隔断(左)", cx: (xL + (shutter.x - doorHalf)) / 2, cz: shutter.z, size: [shutter.x - doorHalf - xL, thick, wallH], rot: 145 },
  { name: "内间隔断(右)", cx: ((shutter.x + doorHalf) + xR) / 2, cz: shutter.z, size: [xR - (shutter.x + doorHalf), thick, wallH], rot: 145 },
  { name: "门洞过梁", cx: shutter.x, cz: shutter.z, size: [shutter.w + thick, thick, Math.max(0.15, wallH - shutter.h + 0.05)], rot: 145 },
].map((w) => {
  const f = floor(w.cx, w.cz);
  return { name: w.name, type: "wall", size: w.size, floorX: f.floorX, floorY: f.floorY, rotation: w.rot };
});

const images = JSON.parse(await fs.readFile(IMAGES, "utf8"));
const pos = images.find((i) => i.id === POS_ID);
if (!pos?.blockingLayout) { console.error("找不到位置图"); process.exit(1); }

const oldWalls = new Set(["后墙", "左外墙", "右外墙", "内间隔断(左)", "内间隔断(右)", "门洞过梁", "内间铺板隔墙(左)", "内间铺板隔墙(右)"]);
const kept = (pos.blockingLayout.anchors || []).filter((a) => a.type !== "wall" || !oldWalls.has(a.name));
pos.blockingLayout.anchors = [...kept, ...walls];

await fs.writeFile(IMAGES, JSON.stringify(images, null, 2), "utf8");
console.log("已更新 blockingLayout 墙体:");
for (const w of walls) console.log(`  [wall] ${w.name} rot=${w.rotation} floor(${w.floorX}/${w.floorY}) size=[${w.size}]`);
console.log(`\nanchors 共 ${pos.blockingLayout.anchors.length} 个`);