// 测试参考图生成器 #2：藏书室/书斋场景（地面真值）
// 特点：北墙入口（非西/东）、20°斜角、8m×5m、带开口的水平隔墙、书架/书桌/卧榻/盆栽
// 输出：test_study_layout.json（地面真值）+ 经 floor-plan-ref 渲染成 test_ref_study.png
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

const SLANT = 20, L = 8, W = 5;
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

// 北墙分段（north/south 门沿长轴 x）
const doorPos = 0.3, doorW = 1.5, half = doorW / 2;
const doorU = (doorPos - 0.5) * L;
const northSeg = (uLo, uHi, label) => {
  const v = W / 2;
  const uMid = (uLo + uHi) / 2;
  const w = uv(uMid, v);
  const f = toFloor(w);
  return { name: label, type: "wall", size: [uHi - uLo, 0.2, 2.5], rotation: 0, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
};
const northSegs = [];
if (doorU - half - (-L / 2) > 0.3) northSegs.push(northSeg(-L / 2, doorU - half, "北墙(西)"));
if (L / 2 - (doorU + half) > 0.3) northSegs.push(northSeg(doorU + half, L / 2, "北墙(东)"));
const doorC = toFloor(uv(doorU, W / 2));
const doorAnchor = { name: "北入口门", type: "door", size: [doorW, 0.2, 2.3], rotation: 0, floorX: +doorC.fx.toFixed(2), floorY: +doorC.fy.toFixed(2) };

// 水平隔墙（书架墙）：v=0.7，从 x=0.15 到 0.85，中间开口 [0.45,0.55]
const partV = (0.7 - 0.5) * W;
const partWallSeg = (uLo, uHi, label) => {
  const w = uv((uLo + uHi) / 2, partV);
  const f = toFloor(w);
  return { name: label, type: "wall", size: [uHi - uLo, 0.2, 2.5], rotation: 0, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
};
const openingLo = (0.45 - 0.5) * L, openingHi = (0.55 - 0.5) * L;
const partSegs = [];
if (openingLo - (0.15 - 0.5) * L > 0.3) partSegs.push(partWallSeg((0.15 - 0.5) * L, openingLo, "书架隔墙(左)"));
if ((0.85 - 0.5) * L - openingHi > 0.3) partSegs.push(partWallSeg(openingHi, (0.85 - 0.5) * L, "书架隔墙(右)"));

const anchors = [
  D("西外墙", "wall", 0, 0.5, W, 0.2, 2.5, 90),
  D("东外墙", "wall", 1, 0.5, W, 0.2, 2.5, 90),
  ...northSegs,
  doorAnchor,
  D("南外墙", "wall", 0.5, 0, L, 0.2, 2.5, 0),
  ...partSegs,
  D("书桌", "table", 0.5, 0.4, 1.6, 0.8, 0.8, 0),
  D("书架A", "object", 0.2, 0.85, 1.6, 0.4, 1.9, 0),
  D("书架B", "object", 0.75, 0.85, 1.8, 0.4, 1.9, 0),
  D("卧榻", "bed", 0.2, 0.18, 1.6, 0.7, 0.45, 0),
  D("盆栽", "object", 0.85, 0.2, 0.4, 0.4, 0.9, 0),
];
const characters = [
  { name: "书吏", pose: "standing", h: 1.7, floorX: fl(0.42, 0.5)[0], floorY: fl(0.42, 0.5)[1], rotation: 0, headDirection: 90, refLabel: "书吏" },
  { name: "客人", pose: "lying", h: 0.5, floorX: fl(0.2, 0.18)[0], floorY: fl(0.2, 0.18)[1], rotation: 0, headDirection: 90, refLabel: "客人" },
];
const camP = uv(normToUV(0.15, 0.12).u, normToUV(0.15, 0.12).v);
const camL = uv(normToUV(0.5, 0.4).u, normToUV(0.5, 0.4).v);

const layout = {
  source: "测试参考图的地面真值（手工构造 #2 藏书室，仅供生成测试图与比对）",
  room: { slantDeg: SLANT, lengthMeters: L, widthMeters: W },
  cam: { pos: [camP.x, 2.6, camP.z].map((n) => +n.toFixed(3)), lookAt: [camL.x, 1.0, camL.z].map((n) => +n.toFixed(3)), fovDeg: 42 },
  anchors,
  characters,
};
const OUT_LAYOUT = "W:/data/generated/previz-fitted/test_study_layout.json";
const OUT_PNG = "W:/data/generated/previz-fitted/test_ref_study.png";
await fs.writeFile(OUT_LAYOUT, JSON.stringify(layout, null, 2), "utf8");
await execFileAsync("node", [path.resolve("W:/scripts/floor-plan-ref.mjs"), "--layout", OUT_LAYOUT, "--out", OUT_PNG]);
console.log("ground truth anchors:");
for (const a of anchors) console.log(`  ${a.name} ${a.type} floor(${a.floorX},${a.floorY}) len${a.size[0]} rot${a.rotation}`);
console.log("characters:", JSON.stringify(characters));
console.log("ref image:", OUT_PNG);
