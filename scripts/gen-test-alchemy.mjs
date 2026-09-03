// 测试参考图生成器 #4：炼丹房/药剂房（地面真值）——最终"全新图"泛化测试
// 特点：南墙入口（第四个方向，此前未测过）、15°斜角、9m×4m、
//       横向隔墙（axis u，把顶部药材库与主厅分开，带中段开口）、
//       丹炉/研钵台/药柜/草药架/蒲团 + 炼丹师(站)/学徒(站)
// 输出：test_alchemy_layout.json（地面真值）+ 经 floor-plan-ref 渲染成 test_ref_alchemy.png
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import path from "node:path";

const execFileAsync = promisify(execFile);

const SLANT = 15, L = 9, W = 4;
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

// 南墙分段（south 门沿长轴 u）
const doorPos = 0.7, doorW = 1.5, half = doorW / 2;
const doorU = (doorPos - 0.5) * L;
const southSeg = (uLo, uHi, label) => {
  const v = -W / 2;
  const uMid = (uLo + uHi) / 2;
  const w = uv(uMid, v);
  const f = toFloor(w);
  return { name: label, type: "wall", size: [uHi - uLo, 0.2, 2.5], rotation: 0, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
};
const southSegs = [];
if (doorU - half - (-L / 2) > 0.3) southSegs.push(southSeg(-L / 2, doorU - half, "南墙(西)"));
if (L / 2 - (doorU + half) > 0.3) southSegs.push(southSeg(doorU + half, L / 2, "南墙(东)"));
const doorC = toFloor(uv(doorU, -W / 2));
const doorAnchor = { name: "南入口门", type: "door", size: [doorW, 0.2, 2.3], rotation: 0, floorX: +doorC.fx.toFixed(2), floorY: +doorC.fy.toFixed(2) };

// 横向隔墙（axis u）：v 固定 y=0.62，从 x=0 到 1，开口 [0.38, 0.55]
const partV = (0.62 - 0.5) * W;
const partSeg = (uLo, uHi, label) => {
  const w = uv((uLo + uHi) / 2, partV);
  const f = toFloor(w);
  return { name: label, type: "wall", size: [uHi - uLo, 0.2, 2.5], rotation: 0, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
};
const opLo = (0.38 - 0.5) * L, opHi = (0.55 - 0.5) * L;
const partSegs = [];
if (opLo - (-L / 2) > 0.3) partSegs.push(partSeg(-L / 2, opLo, "药材隔墙(左)"));
if (L / 2 - opHi > 0.3) partSegs.push(partSeg(opHi, L / 2, "药材隔墙(右)"));

const anchors = [
  D("西外墙", "wall", 0, 0.5, W, 0.2, 2.5, 90),
  D("东外墙", "wall", 1, 0.5, W, 0.2, 2.5, 90),
  D("北外墙", "wall", 0.5, 1, L, 0.2, 2.5, 0),
  ...southSegs,
  doorAnchor,
  ...partSegs,
  D("丹炉", "table", 0.55, 0.32, 1.4, 1.2, 0.9, 0),
  D("研钵台", "table", 0.3, 0.3, 1.2, 0.6, 0.8, 0),
  D("药柜", "object", 0.18, 0.8, 1.5, 0.45, 1.9, 0),
  D("草药架", "object", 0.82, 0.8, 1.6, 0.4, 1.9, 0),
  D("蒲团", "object", 0.78, 0.28, 0.6, 0.6, 0.25, 0),
];
const characters = [
  { name: "炼丹师", pose: "standing", h: 1.7, floorX: fl(0.55, 0.42)[0], floorY: fl(0.55, 0.42)[1], rotation: 0, headDirection: 0, refLabel: "炼丹师" },
  { name: "学徒", pose: "standing", h: 1.7, floorX: fl(0.3, 0.42)[0], floorY: fl(0.3, 0.42)[1], rotation: 0, headDirection: 270, refLabel: "学徒" },
];
const camP = uv(normToUV(0.1, 0.08).u, normToUV(0.1, 0.08).v);
const camL = uv(normToUV(0.5, 0.32).u, normToUV(0.5, 0.32).v);

const layout = {
  source: "测试参考图的地面真值（手工构造 #4 炼丹房，仅供生成测试图与比对）",
  room: { slantDeg: SLANT, lengthMeters: L, widthMeters: W },
  cam: { pos: [camP.x, 2.6, camP.z].map((n) => +n.toFixed(3)), lookAt: [camL.x, 1.0, camL.z].map((n) => +n.toFixed(3)), fovDeg: 42 },
  anchors,
  characters,
};
const OUT_LAYOUT = "W:/data/generated/previz-fitted/test_alchemy_layout.json";
const OUT_PNG = "W:/data/generated/previz-fitted/test_ref_alchemy.png";
await fs.writeFile(OUT_LAYOUT, JSON.stringify(layout, null, 2), "utf8");
await execFileAsync("node", [path.resolve("W:/scripts/floor-plan-ref.mjs"), "--layout", OUT_LAYOUT, "--out", OUT_PNG]);
console.log("ground truth anchors:");
for (const a of anchors) console.log(`  ${a.name} ${a.type} floor(${a.floorX},${a.floorY}) len${a.size[0]} rot${a.rotation}`);
console.log("characters:", JSON.stringify(characters));
console.log("ref image:", OUT_PNG);
