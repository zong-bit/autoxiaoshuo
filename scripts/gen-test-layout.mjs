// 测试参考图生成器：从归一化布局手工构造测试图（地面真值）
// 输出：test_clinic_layout.json（布局）+ test_ref_clinic.png（参考图）
import fs from "node:fs/promises";
import sharp from "sharp";

const SLANT = 25, L = 9, W = 4.5;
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
  return { name, type, size: [len, thick, h], rotation: rot, floorX, floorY };
};

const doorPos = 0.6;
const doorW = 1.5, half = doorW / 2;
const doorV = (doorPos - 0.5) * W;
const doorHalf = half / 2;
const splitEast = () => {
  const lo = -W / 2, hi = W / 2;
  const dLo = doorV - doorHalf, dHi = doorV + doorHalf;
  const segs = [];
  if (dLo - lo > 0.3) segs.push(D("东墙(下)", "wall", 1, (lo + dLo / 1) * 0 + 0.5, 0, 0, 0, 0)); // placeholder replaced below
  return segs;
};
// 东墙分段（沿 v）
function eastSeg(vLo, vHi, label) {
  const u = L / 2;
  const vMid = (vLo + vHi) / 2;
  const w = uv(u, vMid);
  const f = toFloor(w);
  return { name: label, type: "wall", size: [vHi - vLo, 0.2, 2.5], rotation: 90, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
}
const doorVLo = doorV - half, doorVHi = doorV + half;
const eastSegs = [];
if (doorVLo - (-W / 2) > 0.3) eastSegs.push(eastSeg(-W / 2, doorVLo, "东墙(下)"));
if (W / 2 - doorVHi > 0.3) eastSegs.push(eastSeg(doorVHi, W / 2, "东墙(上)"));
const doorC = toFloor(uv(L / 2, doorV));
const doorAnchor = { name: "东入口门", type: "door", size: [doorW, 0.2, 2.3], rotation: 90, floorX: +doorC.fx.toFixed(2), floorY: +doorC.fy.toFixed(2) };

const wallC = toFloor(uv((0.3 - 0.5) * L, ((0.35) - 0.5) * W));
const interiorWall = { name: "诊疗隔墙", type: "wall", size: [0.7 * W, 0.2, 2.5], rotation: 90, floorX: +wallC.fx.toFixed(2), floorY: +wallC.fy.toFixed(2) };

const anchors = [
  D("西外墙", "wall", 0, 0.5, W, 0.2, 2.5, 90),
  ...eastSegs,
  doorAnchor,
  D("北外墙", "wall", 0.5, 1, L, 0.2, 2.5, 0),
  D("南外墙", "wall", 0.5, 0, L, 0.2, 2.5, 0),
  interiorWall,
  D("器械台", "table", 0.65, 0.6, 1.6, 0.7, 0.9, 25),
  D("药柜", "object", 0.85, 0.85, 0.8, 0.4, 1.4, 25),
  D("工作台", "table", 0.15, 0.75, 1.4, 0.6, 0.9, 25),
  D("病床1", "bed", 0.48, 0.1, 1.8, 0.8, 0.5, 25),
  D("病床2", "bed", 0.73, 0.1, 1.8, 0.8, 0.5, 25),
];
const charN = (x, y) => fl(x, y);
const characters = [
  { name: "医生", pose: "standing", h: 1.7, floorX: charN(0.18, 0.62)[0], floorY: charN(0.18, 0.62)[1], rotation: 0, headDirection: 90, refLabel: "医生" },
  { name: "患者", pose: "lying", h: 0.5, floorX: charN(0.48, 0.1)[0], floorY: charN(0.48, 0.1)[1], rotation: 0, headDirection: 90, refLabel: "患者" },
];
const camP = uv(normToUV(0.15, 0.2).u, normToUV(0.15, 0.2).v);
const camL = uv(normToUV(0.5, 0.4).u, normToUV(0.5, 0.4).v);

const layout = {
  source: "测试参考图的地面真值（手工构造，仅供生成测试图与比对）",
  room: { slantDeg: SLANT, lengthMeters: L, widthMeters: W },
  cam: { pos: [camP.x, 2.6, camP.z].map((n) => +n.toFixed(3)), lookAt: [camL.x, 1.0, camL.z].map((n) => +n.toFixed(3)), fovDeg: 42 },
  anchors,
  characters,
};
await fs.writeFile("W:/data/generated/previz-fitted/test_clinic_layout.json", JSON.stringify(layout, null, 2), "utf8");
console.log("ground truth anchors:");
for (const a of anchors) console.log(`  ${a.name} ${a.type} floor(${a.floorX},${a.floorY}) len${a.size[0]} rot${a.rotation}`);
console.log("characters:", JSON.stringify(characters));
console.log("cam:", JSON.stringify(layout.cam));
