// 生成「干净 2D 俯视平面图」作 H3 主空间参考（替代透视白膜）。
// 数据源：fitted_layout.json（与白膜/编辑器同一份数据，保证三者永远一致）。
// 泛化版：不再写死任何场景/人物/图例——完全按布局数据渲染。
//   - 墙：四面外墙 + 内隔墙（含门洞处的墙缝）全部由 type:"wall" 锚点驱动
//   - 入口：只对真正的入口门锚点（名字含"入口"）画墙缝 + 入口箭头；内隔墙门洞不画任何标记
//   - 家具：按 type 配色（table=红/床=青/零件=橙/其它=灰），名字有语义就优先用
//   - 人物：遍历布局 characters 动态绘制（颜色按序号，圆点 + 朝向箭头 + 名字）
//   - 相机：按布局 cam 绘制
// 输出：floorplan_ref.png
import fs from "node:fs/promises";
import sharp from "sharp";

const LAYOUT_FILE = process.argv.find((x, i, a) => a[i - 1] === "--layout") || "W:/data/generated/previz-multiangle/fitted_layout.json";
const OUT_PNG = process.argv.find((x, i, a) => a[i - 1] === "--out") || "W:/data/generated/previz-fitted/floorplan_ref.png";
const OUT_SVG = OUT_PNG.replace(/\.png$/i, ".svg");

const layout = JSON.parse(await fs.readFile(LAYOUT_FILE, "utf8"));
const SLANT = Number(layout.room?.slantDeg ?? 35);
const L = Number(layout.room?.lengthMeters ?? 10);
const W = Number(layout.room?.widthMeters ?? 5); // 与布局同一份房间尺寸

// ---------- 坐标换算 ----------
const floorToWorld = (fx, fy) => ({
  x: (fx / 100) * 10 - 5,
  z: 5 - (fy / 100) * 10,
});
const rad = (SLANT * Math.PI) / 180;
const cos = Math.cos(rad), sin = Math.sin(rad);
const U = { x: cos, z: sin }, V = { x: sin, z: -cos };
const roomCorner = (u, v) => ({ x: u * U.x + v * V.x, z: u * U.z + v * V.z });
// 物体自身朝向只取锚点 rotation，绝不重复叠加 slantDeg（floor 坐标已含整体旋转）——
// 否则位置已斜 + 朝向再加斜角 = 双重旋转（物体左右倒 / 墙不对齐）
const effRot = (deg) => ((deg ?? 0) * Math.PI) / 180;

// 计算矩形锚点的世界四角（长轴方向 = effRot）
function slabCorners(a) {
  const [len, thick] = a.size.map(Number);
  const c = floorToWorld(a.floorX ?? a.x, a.floorY ?? a.y);
  const t = effRot(a.rotation);
  const dir = { x: Math.cos(t), z: Math.sin(t) };
  const perp = { x: -dir.z, z: dir.x };
  return [
    { x: c.x + dir.x * (len / 2) + perp.x * (thick / 2), z: c.z + dir.z * (len / 2) + perp.z * (thick / 2) },
    { x: c.x + dir.x * (len / 2) - perp.x * (thick / 2), z: c.z + dir.z * (len / 2) - perp.z * (thick / 2) },
    { x: c.x - dir.x * (len / 2) - perp.x * (thick / 2), z: c.z - dir.z * (len / 2) - perp.z * (thick / 2) },
    { x: c.x - dir.x * (len / 2) + perp.x * (thick / 2), z: c.z - dir.z * (len / 2) + perp.z * (thick / 2) },
  ];
}

// ---------- 世界范围（含墙，留边） ----------
let xMin = Infinity, xMax = -Infinity, zMin = Infinity, zMax = -Infinity;
for (const a of layout.anchors) {
  const c = floorToWorld(a.floorX ?? a.x, a.floorY ?? a.y);
  const [len, thick] = a.size.map(Number);
  const r = Math.max(Math.max(len, thick) / 2, 1);
  xMin = Math.min(xMin, c.x - r); xMax = Math.max(xMax, c.x + r);
  zMin = Math.min(zMin, c.z - r); zMax = Math.max(zMax, c.z + r);
}
const M = 1.2;
xMin -= M; xMax += M; zMin -= M; zMax += M;
const Wd = xMax - xMin, H = zMax - zMin;
const SCALE = Math.floor(1000 / Math.max(Wd, H));

const SX = (wx) => (wx - xMin) * SCALE;
const SZ = (wz) => (wz - zMin) * SCALE;
const poly = (pts) => pts.map((p) => `${SX(p.x).toFixed(1)},${SZ(p.z).toFixed(1)}`).join(" ");

const CW = Math.ceil(Wd * SCALE) + 260, CH = Math.ceil(H * SCALE) + 260;
const OX = 120, OY = 90;

const el = [];
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

// ---------- 房间地面（由房间四角拼出闭合矩形） ----------
const floorPoly = [
  roomCorner(-L / 2, -W / 2),
  roomCorner(-L / 2, W / 2),
  roomCorner(L / 2, W / 2),
  roomCorner(L / 2, -W / 2),
];
el.push(`<polygon points="${poly(floorPoly)}" fill="#eef2f7" stroke="none"/>`);

// ---------- 墙（slab 矩形；含隔断，门洞由墙段之间的缝自然留出） ----------
const WALLS = layout.anchors.filter((a) => a.type === "wall");
for (const a of WALLS) {
  const pts = slabCorners(a);
  el.push(`<polygon points="${poly(pts)}" fill="#94a3b8" stroke="#334155" stroke-width="2"/>`);
}

// ---------- 入口标记（只有名字含"入口"的真外门才画：墙缝已由墙体留出，这里加箭头+标签） ----------
function entranceMark(cx, cz, rw) {
  const x = SX(cx), y = SZ(cz);
  const dir = { x: U.x, z: U.z }; // 箭头朝房间内部（沿长轴正方向）
  const ex = x + dir.x * rw * SCALE * 1.1;
  const ey = y + dir.z * rw * SCALE * 1.1;
  el.push(`<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="#059669" stroke-width="3.5" stroke-linecap="round"/>`);
  const hx = 12, hy = 10;
  const nx = -dir.z, ny = dir.x;
  el.push(`<polygon points="${(ex).toFixed(1)},${(ey).toFixed(1)} ${(ex + nx * hx - dir.x * hy).toFixed(1)},${(ey + ny * hx - dir.z * hy).toFixed(1)} ${(ex - nx * hx - dir.x * hy).toFixed(1)},${(ey - ny * hx - dir.z * hy).toFixed(1)}" fill="#059669"/>`);
  el.push(`<text x="${x.toFixed(1)}" y="${(y + rw * SCALE * 0.6 + 26).toFixed(1)}" text-anchor="middle" font-size="16" font-family="Microsoft YaHei, sans-serif" fill="#047857" font-weight="bold">入口</text>`);
}
for (const a of layout.anchors) {
  if (a.type !== "door") continue;
  if (!a.name.includes("入口")) continue; // 内隔墙门洞不画标记，只留墙缝
  const c = floorToWorld(a.floorX ?? a.x, a.floorY ?? a.y);
  entranceMark(c.x, c.z, 1.0);
}

// ---------- 家具色块（按类型；名字含"零件/杂物"→橙色堆） ----------
function slab(a, fill, stroke, label, fs = 13) {
  const pts = slabCorners(a);
  el.push(`<polygon points="${poly(pts)}" fill="${fill}" stroke="${stroke}" stroke-width="2.5" opacity="0.88"/>`);
  const c = floorToWorld(a.floorX ?? a.x, a.floorY ?? a.y);
  if (label) {
    el.push(`<text x="${SX(c.x).toFixed(1)}" y="${(SZ(c.z) + 5).toFixed(1)}" text-anchor="middle" font-size="${fs}" font-family="Microsoft YaHei, sans-serif" fill="#ffffff" font-weight="bold">${esc(label)}</text>`);
  }
}
const TYPE_STYLE = {
  table: { fill: "#ef4444", stroke: "#b91c1c", fs: 15 },
  bed: { fill: "#93c5fd", stroke: "#1e40af", fs: 12 },
  object: { fill: "#b45309", stroke: "#92400e", fs: 11 }, // 家具/柜子用棕褐色，与灰色墙体明确区分
};
const usedLegend = new Set();
for (const a of layout.anchors) {
  if (a.type === "wall" || a.type === "door") continue;
  const isPile = a.type === "object" && /零件|杂物|parts|pile/i.test(a.name);
  const isBed = a.type === "bed";
  const st = TYPE_STYLE[a.type] || TYPE_STYLE.object;
  let label = a.name;
  if (isPile) {
    slab(a, "#f97316", "#c2410c", label.includes("堆") ? label : `${label}堆`, 13);
    usedLegend.add("orange");
    continue;
  }
  slab(a, st.fill, st.stroke, label, st.fs);
  usedLegend.add(a.type === "table" ? "red" : a.type === "bed" ? "blue" : "brown");
}

// ---------- 人物圆点 + 朝向箭头（遍历布局，动态） ----------
const CHAR_COLORS = ["#dc2626", "#2563eb", "#16a34a", "#d97706", "#7c3aed"];
function charMark(ch, index) {
  const c = floorToWorld(ch.floorX ?? ch.x, ch.floorY ?? ch.y);
  const x = SX(c.x), y = SZ(c.z);
  const lying = ch.pose === "lying";
  const color = CHAR_COLORS[index % CHAR_COLORS.length];
  // 躺卧：沿头部朝向拉长的椭圆条，与站立的圆点视觉差异极大，方便 LLM 正确读姿势
  if (lying) {
    const deg = Number(ch.headDirection ?? ch.facingDeg ?? 0);
    const a = (deg * Math.PI) / 180;
    const dx = Math.cos(a), dz = -Math.sin(a);
    const len = 1.5 * SCALE, wid = 0.55 * SCALE;
    const nx = -dz, ny = dx;
    const pts = [
      [x + dx * len / 2 + nx * wid / 2, y + dz * len / 2 + ny * wid / 2],
      [x + dx * len / 2 - nx * wid / 2, y + dz * len / 2 - ny * wid / 2],
      [x - dx * len / 2 - nx * wid / 2, y - dz * len / 2 - ny * wid / 2],
      [x - dx * len / 2 + nx * wid / 2, y - dz * len / 2 + ny * wid / 2],
    ].map((p) => `${p[0].toFixed(1)},${p[1].toFixed(1)}`).join(" ");
    el.push(`<polygon points="${pts}" fill="${color}" stroke="#ffffff" stroke-width="3"/>`);
  } else {
    const r = 0.42 * SCALE;
    el.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${r.toFixed(1)}" fill="${color}" stroke="#ffffff" stroke-width="3"/>`);
  }
  // 朝向：headDirection 是度数，0=east,90=north,180=west,270=south；屏幕与世界 z 同向
  const deg = Number(ch.headDirection ?? ch.facingDeg ?? 0);
  const dir = { x: Math.cos((deg * Math.PI) / 180), z: -Math.sin((deg * Math.PI) / 180) };
  const arrowLen = 1.3;
  const ex = x + dir.x * arrowLen * SCALE;
  const ey = y + dir.z * arrowLen * SCALE;
  el.push(`<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${ex.toFixed(1)}" y2="${ey.toFixed(1)}" stroke="#0f172a" stroke-width="4" stroke-linecap="round"/>`);
  const hx = 11, hy = 10;
  const nx = -dir.z, ny = dir.x;
  el.push(`<polygon points="${(ex).toFixed(1)},${(ey).toFixed(1)} ${(ex + nx * hx - dir.x * hy).toFixed(1)},${(ey + ny * hx - dir.z * hy).toFixed(1)} ${(ex - nx * hx - dir.x * hy).toFixed(1)},${(ey - ny * hx - dir.z * hy).toFixed(1)}" fill="#0f172a"/>`);
  const lx = x + dir.x * (arrowLen * SCALE + 40);
  const ly = y + dir.z * (arrowLen * SCALE + 40);
  el.push(`<text x="${lx.toFixed(1)}" y="${(ly + 5).toFixed(1)}" text-anchor="middle" font-size="15" font-family="Microsoft YaHei, sans-serif" fill="#0f172a" font-weight="bold">${esc(ch.name)}${lying ? "（仰躺）" : ""}</text>`);
}
(layout.characters || []).forEach(charMark);

// ---------- 相机标记（按布局 cam 位置与朝向） ----------
if (layout.cam) {
  const cp = { x: layout.cam.pos[0], y: 0, z: layout.cam.pos[2] };
  const look = { x: layout.cam.lookAt[0], z: layout.cam.lookAt[2] };
  const cx = SX(cp.x), cy = SZ(cp.z);
  const dx = look.x - cp.x, dz = look.z - cp.z;
  const len = Math.hypot(dx, dz) || 1;
  const dir = { x: dx / len, z: dz / len };
  const s = 26;
  const tip = { x: cx + dir.x * s, y: cy + dir.z * s };
  const bx = -dir.z, by = dir.x;
  el.push(`<polygon points="${(cx + dir.x * 8).toFixed(1)},${(cy + dir.z * 8).toFixed(1)} ${(cx + bx * s * 0.7 + dir.x * 8).toFixed(1)},${(cy + by * s * 0.7 + dir.z * 8).toFixed(1)} ${(cx - bx * s * 0.7 + dir.x * 8).toFixed(1)},${(cy - by * s * 0.7 + dir.z * 8).toFixed(1)}" fill="#7c3aed" stroke="#5b21b6" stroke-width="2.5"/>`);
  el.push(`<circle cx="${tip.x.toFixed(1)}" cy="${tip.y.toFixed(1)}" r="4" fill="#7c3aed"/>`);
  el.push(`<text x="${cx.toFixed(1)}" y="${(cy + s + 22).toFixed(1)}" text-anchor="middle" font-size="14" font-family="Microsoft YaHei, sans-serif" fill="#5b21b6" font-weight="bold">相机位置</text>`);
}

// ---------- 图例（右上角，按实际出现的元素生成） ----------
const lgx = CW - 250, lgy = 26;
const lg = (label, fill, stroke, y) => {
  el.push(`<rect x="${lgx}" y="${lgy + y}" width="18" height="18" fill="${fill}" stroke="${stroke}" stroke-width="2" rx="3"/>`);
  el.push(`<text x="${lgx + 26}" y="${lgy + y + 14}" font-size="14" font-family="Microsoft YaHei, sans-serif" fill="#334155">${esc(label)}</text>`);
};
const legendRows = [];
if (usedLegend.has("red")) legendRows.push(["台面/工作台", "#ef4444", "#b91c1c"]);
if (usedLegend.has("blue")) legendRows.push(["床铺/卧榻", "#93c5fd", "#1e40af"]);
if (usedLegend.has("orange")) legendRows.push(["零件/杂物堆", "#f97316", "#c2410c"]);
if (usedLegend.has("brown")) legendRows.push(["家具/柜子/其它", "#b45309", "#92400e"]);
legendRows.push(["墙体（外墙+内隔墙）", "#94a3b8", "#334155"]);
legendRows.push(["相机位置", "#7c3aed", "#5b21b6"]);
el.push(`<rect x="${lgx - 12}" y="${lgy - 14}" width="235" height="${20 + legendRows.length * 24}" fill="#ffffff" stroke="#cbd5e1" stroke-width="1.5" rx="6"/>`);
legendRows.forEach(([label, fill, stroke], i) => lg(label, fill, stroke, i * 24));

// ---------- 顶部说明条（泛化：只说明房间斜角和数据源） ----------
el.push(`<text x="${CW / 2}" y="20" text-anchor="middle" font-size="16" font-family="Microsoft YaHei, sans-serif" fill="#334155" font-weight="bold">俯视平面图（由布局数据生成：墙体/入口/家具/人物/相机）</text>`);
el.push(`<text x="${CW / 2}" y="44" text-anchor="middle" font-size="13" font-family="Microsoft YaHei, sans-serif" fill="#64748b">房间斜角 ${SLANT}°，长 ${L}m × 宽 ${W}m；整组物件沿斜向主轴平行摆放</text>`);

const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${CW}" height="${CH}" viewBox="0 0 ${CW} ${CH}">
<rect width="${CW}" height="${CH}" fill="#ffffff"/>
<g transform="translate(${OX},${OY})">
${el.join("\n")}
</g>
</svg>`;

await fs.writeFile(OUT_SVG, svg, "utf8");
await sharp(Buffer.from(svg)).png().toFile(OUT_PNG);
console.log(`已生成平面图: ${OUT_PNG} (${CW}x${CH})`);
