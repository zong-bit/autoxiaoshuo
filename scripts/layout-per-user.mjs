// 按用户手绘俯视图重建布局 v2：严格对齐手绘图（旋转对齐后为横长条房间）。
// 手绘图结构：西侧入口(门+磨刀台+磨刀人守门)；顶墙一排 3 个床铺隔间(西→东：
//   内间床铺 / 外间床铺 / 外间床铺，隔间之间有竖向隔断墙，条带前有横墙)；
//   中央拆解台(宗馨薇仰躺)；拆解台右侧零件堆；相机在右下角朝西北看拆解台。
// 输出：fitted_layout.json（唯一数据源，供平面图/白膜/3D编辑器/H3 共用）。
import fs from "node:fs/promises";

const OUT = "W:/data/generated/previz-multiangle/fitted_layout.json";
const SLANT = 35;

// 房间局部坐标系：u=长轴(35°)，v=短轴(垂直于u，指向画面右上/NE)
const U = { x: Math.cos((SLANT * Math.PI) / 180), z: Math.sin((SLANT * Math.PI) / 180) }; // (0.819,0.574)
const V = { x: Math.sin((SLANT * Math.PI) / 180), z: -Math.cos((SLANT * Math.PI) / 180) }; // (0.574,-0.819)
const L = 10, W = 5; // 长 10m 宽 5m（约2:1 长条）
const uv = (u, v) => ({ x: u * U.x + v * V.x, z: u * U.z + v * V.z });
const toFloor = (w) => ({ fx: (w.x + 5) * 10, fy: (5 - w.z) * 10 });
const D = (name, type, u, v, len, thick, h, rot) => {
  const w = uv(u, v);
  const f = toFloor(w);
  return { name, type, size: [len, thick, h], rotation: rot ?? 0, floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) };
};

const anchors = [];

// ---------- 四面外墙 ----------
// 入口门在西侧(左墙)下部 v=-1.6，门宽 2.0；门上方短墙补到顶角
const DOOR_V = -1.6, DOOR_HALF = 1.0;
const segC = (DOOR_V + DOOR_HALF + 2.5) / 2, segL = 2.5 - (DOOR_V + DOOR_HALF);
anchors.push(D("入口门(西侧)", "door", -L / 2, DOOR_V, 2.0, 0.2, 2.3, 0));
anchors.push(D("左上短墙", "wall", -L / 2, segC, segL, 0.2, 2.6, 90));
anchors.push(D("右下短墙", "wall", L / 2, 0, W, 0.2, 2.6, 90));
anchors.push(D("左长墙", "wall", 0, -W / 2, L, 0.2, 2.6, 0));
anchors.push(D("右长墙", "wall", 0, W / 2, L, 0.2, 2.6, 0));

// ---------- 门边工作区：磨刀台 + 磨刀人（西侧入口内侧，贴左墙） ----------
anchors.push(D("磨刀台", "table", -4.4, -1.2, 1.4, 0.6, 0.9, 0));
anchors.push(D("磨刀台边刀架", "object", -4.6, -1.2, 0.6, 0.3, 0.8, 0));

// ---------- 顶墙三级床铺隔间带（沿北墙一排；西→东：内间/外间/外间） ----------
// 对齐手绘：三个床铺并排贴顶墙，内间床铺在最西，两个外间床铺向东依次排开；
// 床铺之间各有一条竖向隔断墙，条带前沿有横墙封住隔间带。
const BED_V = 2.2;
anchors.push(D("内间床铺", "bed", -3.6, BED_V, 1.1, 0.45, 0.5, 0));
anchors.push(D("外间床铺(中)", "bed", -2.2, BED_V, 1.1, 0.45, 0.5, 0));
anchors.push(D("外间床铺", "bed", -0.8, BED_V, 1.1, 0.45, 0.5, 0));
anchors.push(D("床铺隔断(西)", "wall", -2.9, 2.2, 0.65, 0.2, 2.5, 90));
anchors.push(D("床铺隔断(东)", "wall", -1.5, 2.2, 0.65, 0.2, 2.5, 90));
anchors.push(D("床铺条带前墙", "wall", -2.2, 1.85, 3.9, 0.2, 2.5, 0));

// ---------- 中央大空间：拆解台 + 宗馨薇 + 零件堆 ----------
anchors.push(D("中央拆解台", "table", 0.4, 0.1, 1.8, 1.0, 0.85, 0));
anchors.push(D("拆解台端零件堆", "object", 1.5, 0.4, 1.0, 0.8, 0.6, 0));

// ---------- 人物 ----------
const chars = [
  {
    name: "宗馨薇",
    pose: "lying",
    h: 0.85,
    ...(() => { const w = uv(0.4, 0.1); const f = toFloor(w); return { floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) }; })(),
    rotation: 0,
    headDirection: 90,
    lyingFace: "up",
    refLabel: "宗馨薇",
  },
  {
    name: "磨刀人A",
    pose: "standing",
    ...(() => { const w = uv(-4.0, -0.7); const f = toFloor(w); return { floorX: +f.fx.toFixed(2), floorY: +f.fy.toFixed(2) }; })(),
    rotation: 0,
    floorRotation: 35,
    refLabel: "磨刀人A",
  },
];

// 入口门 = 唯一门洞（供 previz 投影自检/编辑器参考）
const doorW = uv(-L / 2, DOOR_V);
const layout = {
  source: "按用户手绘俯视图重建 v2（横长条房间：西侧入口+磨刀区，顶墙一排三级床铺隔间，中央拆解台+宗馨薇，右下方相机朝西北）",
  cam: { pos: [...Object.values(uv(2.2, -2.2)), 2.6].map((v) => +v.toFixed(3)), lookAt: [...Object.values(uv(0.3, 0.2)), 1.0].map((v) => +v.toFixed(3)), fovDeg: 42 },
  shutter: { x: +doorW.x.toFixed(2), z: +doorW.z.toFixed(2), w: 2.0, h: 2.3 },
  anchors,
  characters: chars,
};

await fs.writeFile(OUT, JSON.stringify(layout, null, 2), "utf8");
console.log(`已写入 ${OUT}`);
console.log("锚点数:", anchors.length, "人物:", chars.length);
for (const a of anchors) console.log(`  ${a.name} floor(${a.floorX},${a.floorY}) len${a.size[0]} rot${a.rotation} type=${a.type}`);
for (const c of chars) console.log(`  人物 ${c.name} floor(${c.floorX},${c.floorY})`);
