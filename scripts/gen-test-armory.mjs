// 测试参考图生成器 #3：军械库/武器库（地面真值）
// 特点：东墙入口（non-west/north）、28°斜角、10m×4.5m、竖向隔墙（axis v，把房间分成左右两室）、
//       武器架/中央工作台/弹药箱/行军床 + 守卫(站)/伤员(躺)
// 输出：test_armory_layout.json（地面真值）+ 经 floor-plan-ref 渲染成 test_ref_armory.png
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

const SLANT = 28, L = 10, W = 4.5;
const rad = (SLANT * Math.PI) / 180;
const cos = Math.cos(rad), sin = Math.sin(rad);
const U = { x: cos, z: sin }, V = { x: sin, z: -cos };
const uv = (u, v) => ({ x: u * U.x + v * V.x, z: u * U.z + v * V.z });
const toFloor = (w) => ({ fx: (w.x + 5) * 10, fy: (5 - w.z) * 10 });
const normToUV = (x, y) => ({ u: (x - 0.5) * L, v: (y - 0.5) * W });
const N = (x, y) => toFloor(uv(normToUV(x, y).u, normToUV(x, y).v));
const fl = (x, y) => [+N(x, y).fx.toFixed(2), +N(x, y).fy.toFixed(2)];

const D = (name, type, x, y, len, thick, h, rot) => {
  const [floorX, floorY] = fl(x, y);
  return { name, type, size: [len, thick, h], rotation: rot ?? 0, floorX, floorY };
};

// 东墙分段（east 门沿短轴 y）
const doorPos = 0.3, doorW = 1.6, half = doorW / 2;
const doorV = (doorPos - 0.5) * W;
const eastSeg = (vLo, vHi, label) => {
  const u = L / 2;
  const vMid = (vLo + vHi) / 2;
  const w = uv(u, vMid);
  const f = toFloor(w);
  return { name: label, type: "wall", size: [vHi - vLo, 0.2, 2.5], rotation: 90, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
};
const eastSegs = [];
if (doorV - half - (-W / 2) > 0.3) eastSegs.push(eastSeg(-W / 2, doorV - half, "东墙(下)"));
if (W / 2 - (doorV + half) > 0.3) eastSegs.push(eastSeg(doorV + half, W / 2, "东墙(上)"));
const doorC = toFloor(uv(L / 2, doorV));
const doorAnchor = { name: "东入口门", type: "door", size: [doorW, 0.2, 2.3], rotation: 90, floorX: +doorC.fx.toFixed(2), floorY: +doorC.fy.toFixed(2) };

// 竖向隔墙（axis v）：u=0.62，从 y=0 到 1，开口 [0.38, 0.58]
const partU = (0.62 - 0.5) * L;
const partSeg = (vLo, vHi, label) => {
  const w = uv(partU, (vLo + vHi) / 2);
  const f = toFloor(w);
  return { name: label, type: "wall", size: [vHi - vLo, 0.2, 2.5], rotation: 90, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
};
const openingLo = (0.38 - 0.5) * W, openingHi = (0.58 - 0.5) * W;
const partSegs = [];
if (openingLo - (-W / 2) > 0.3) partSegs.push(partSeg(-W / 2, openingLo, "隔墙(下)"));
if (W / 2 - openingHi > 0.3) partSegs.push(partSeg(openingHi, W / 2, "隔墙(上)"));

const anchors = [
  D("西外墙", "wall", 0, 0.5, W, 0.2, 2.5, 90),
  ...eastSegs,
  doorAnchor,
  D("北外墙", "wall", 0.5, 1, L, 0.2, 2.5, 0),
  D("南外墙", "wall", 0.5, 0, L, 0.2, 2.5, 0),
  ...partSegs,
  D("武器架A", "object", 0.25, 0.75, 2, 0.5, 1.8, 0),
  D("武器架B", "object", 0.28, 0.22, 1.8, 0.5, 1.8, 0),
  D("中央工作台", "table", 0.8, 0.55, 1.7, 0.85, 0.85, 0),
  D("弹药箱", "partsPile", 0.88, 0.85, 0.9, 0.7, 0.6, 0),
  D("行军床", "bed", 0.82, 0.18, 1.6, 0.75, 0.45, 0),
];
const characters = [
  { name: "守卫", pose: "standing", h: 1.7, floorX: fl(0.72, 0.55)[0], floorY: fl(0.72, 0.55)[1], rotation: 0, headDirection: 90, refLabel: "守卫" },
  { name: "伤员", pose: "lying", h: 0.5, floorX: fl(0.82, 0.18)[0], floorY: fl(0.82, 0.18)[1], rotation: 0, headDirection: 270, refLabel: "伤员" },
];
const camP = uv(normToUV(0.88, 0.1).u, normToUV(0.88, 0.1).v);
const camL = uv(normToUV(0.55, 0.5).u, normToUV(0.55, 0.5).v);

const layout = {
  source: "测试参考图的地面真值（手工构造 #3 军械库，仅供生成测试图与比对）",
  room: { slantDeg: SLANT, lengthMeters: L, widthMeters: W },
  cam: { pos: [camP.x, 2.6, camP.z].map((n) => +n.toFixed(3)), lookAt: [camL.x, 1.0, camL.z].map((n) => +n.toFixed(3)), fovDeg: 42 },
  anchors,
  characters,
};
const OUT_LAYOUT = "W:/data/generated/previz-fitted/test_armory_layout.json";
const OUT_PNG = "W:/data/generated/previz-fitted/test_ref_armory.png";
await fs.writeFile(OUT_LAYOUT, JSON.stringify(layout, null, 2), "utf8");
await execFileAsync("node", [path.resolve("W:/scripts/floor-plan-ref.mjs"), "--layout", OUT_LAYOUT, "--out", OUT_PNG]);
console.log("ground truth anchors:");
for (const a of anchors) console.log(`  ${a.name} ${a.type} floor(${a.floorX},${a.floorY}) len${a.size[0]} rot${a.rotation}`);
console.log("characters:", JSON.stringify(characters));
console.log("ref image:", OUT_PNG);
