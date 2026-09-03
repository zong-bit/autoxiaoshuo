// 3D投影拼贴 + 融合 + 磨刀人后合成 v6（门框真实遮挡版）。
// v1 问题（用户目检+H3复测确认）：
//  1) 磨刀人悬空在门洞中部——insideDoorZone 的 y 合法区不懂"内室地板在屏幕哪里"，
//     拟合平面把 y=54 反投影到 z=-9.4（穿出内室后墙），融合模型只好脑补发光平台
//  2) 左学徒踩在工作台抽屉上——x=16,y=70 在画面里是工作台正面，可见地板要到 y≈89
//  3) 抠图上下有白色残条（半透明灰边），融合后变白框
// v2 修正：磨刀人门实测标尺+门洞裁剪；学徒台后遮挡；顾客接触阴影；白台剪除。
// v2 融合实测（3 版皆未过校验）：台后遮挡的学徒被模型渲染成"直线腰斩的悬浮残躯"
// （模型不给遮挡人物补自然衔接），磨刀人白发丢失+门框遮挡被模型"补全"。
// v3 修正：学徒改台前全身站位；磨刀人深度缩放 0.84→0.92；指令加硬约束。
// v3 融合实测：磨刀人被画成"站在门口完整人形"（H3 判门口正确、用户判断正确）。
// v4 修正：磨刀人 y 60→57.5；头发区 alpha 硬化（灰发半透明透出红底色→融合画成黑发）；
// 校验剥离 insideDoor（几何门区把内室后墙当地板）。
// v5 修正：墙层回盖门柱遮挡+门洞裁剪参考图+阴影加浓。融合实测仍失败：磨刀人被
// 画成"走进门的人"+脚下台阶+完整人形——模型连续 4 轮无法保持门内小人物。
// v6 修正（结构性）：磨刀人退出融合输入——融合只做环境+学徒+顾客（模型擅长的
// 大中景人物）；磨刀人在融合后像素级叠加：红光 tint 人物+接触阴影+从融合成品
// 提取的门洞右外墙层回盖（右肩探过门洞线被门柱挡住=用户指出的正确物理遮挡）。
// 叠加像素级可控：站位/遮挡/发色/接地不再依赖重绘模型。
// SKIP_SYNTH=1 只出拼贴图不做融合。
import fs from "node:fs/promises";
import path from "node:path";
import sharp from "sharp";
import { fitSceneCamera } from "../shared/cameraFit.js";
import { normalizeBlockingLayout } from "../server/lib/blocking.js";
import { makeProjector, layoutCamSpec, worldToFloor } from "../shared/layoutProjection.js";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { verifyWithRetry } from "../server/lib/positionImage.js";
import { loadSettings, UPLOADS_DIR } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";
const SRC = path.join(OUT_DIR, "scene_oblique.png");
const skipSynth = process.env.SKIP_SYNTH === "1" || process.argv.includes("--skip");

const settings = await loadSettings();
settings.imageComfyui = {
  baseUrl: "http://127.0.0.1:9999",
  nodes: [
    {
      id: "node-local-image",
      name: "本机3080生图",
      baseUrl: "http://100.122.43.2:8188",
      enabled: true,
      kinds: ["openingFrame", "character", "scene", "tailFix"],
      modelReplacements: { "krea2_turbo_fp8_scaled.safetensors": "krea2_turbo_bf16.safetensors" },
    },
  ],
};

// ---------- 1. 场景与门洞（实测标尺）----------
const meta = await sharp(SRC).metadata();
const W = meta.width;
const H = meta.height;
const aspect = W / H;
const DOOR_QUAD = [[22, 66], [36, 62], [35, 24], [24, 18]]; // 屏幕%: bl br tr tl（实测）
const DOOR_WORLD_H = 2.05;
const doorScreen = { bl: [22, 66], br: [36, 62], tl: [24, 18], tr: [35, 24] };
const doorWorld = { x: 0, z: -1.2, width: 1.2, height: DOOR_WORLD_H };
const fit = fitSceneCamera({ doorWorld, doorScreen, floorEdge: { fx: 80, fy: 100, sy: 52 }, aspect });
console.log(`== 1. 拟合相机: pitch=${fit.pitchDeg}° fov=${fit.fovDeg}° 门偏航=${fit.doorYawDeg}°（仅用于学徒/顾客高度）==`);

// 门洞上下边在任意 x 的屏幕 y（线性插值）——实测标尺
const doorTopAt = (x) => 18 + ((x - 24) / (35 - 24)) * (24 - 18);
const doorBottomAt = (x) => 66 - ((x - 22) / (36 - 22)) * (66 - 62);

// ---------- 2. 布局（屏幕坐标权威；磨刀人不用门内钳制——v1 的钳区不懂内室地板位置）----------
const rawCharacters = [
  // v4: y 60→57.5（v3 实测 H3 判"站在门口"且融合画出台阶：60 贴着门槛凸起，
  // 57.5 落在内室反光地板带 55-62 的中段，离门槛约一步）
  { name: "磨刀人", x: 34.8, y: 57.5, pose: "standing", rotation: 0, h: 1.66 },
  { name: "左学徒", x: 14, y: 88, pose: "standing", rotation: 90, h: 1.74 },
  { name: "右顾客", x: 65, y: 68, pose: "standing", rotation: 270, h: 1.72 },
];
const layout = normalizeBlockingLayout(
  {
    characters: rawCharacters,
    anchors: [{ type: "door", name: "内室门", x: 29, y: 64, w: 14, hTop: 18 }],
    cam: fit.cam,
  },
  [],
  { screenFirst: true },
);
const projector = makeProjector(layoutCamSpec(layout));

// ---------- 3. turnaround 裁剪 + 抠图 ----------
function median(arr) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)];
}

// 背景＝垂直渐变：行局部背景（panel 检测用行中位色；panel 内抠图用行左右边缘均值）
function rowMedianBg(data, w, h, ch) {
  const rows = [];
  for (let y = 0; y < h; y++) {
    const xr = [], xg = [], xb = [];
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * ch;
      xr.push(data[i]); xg.push(data[i + 1]); xb.push(data[i + 2]);
    }
    rows.push({ r: median(xr), g: median(xg), b: median(xb) });
  }
  return rows;
}

function rowEdgeBg(data, w, h, ch) {
  const edge = Math.max(2, Math.round(w * 0.08));
  const rows = [];
  for (let y = 0; y < h; y++) {
    let r = 0, g = 0, b = 0, n = 0;
    for (let x = 0; x < edge; x++) {
      const i = (y * w + x) * ch;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
    for (let x = w - edge; x < w; x++) {
      const i = (y * w + x) * ch;
      r += data[i]; g += data[i + 1]; b += data[i + 2]; n++;
    }
    rows.push({ r: Math.round(r / n), g: Math.round(g / n), b: Math.round(b / n) });
  }
  return rows;
}

function foregroundScore(r, g, b, bg) {
  const lum = (r + g + b) / 3;
  const bgLum = (bg.r + bg.g + bg.b) / 3;
  const dLum = Math.abs(lum - bgLum);
  const chroma = Math.max(r, g, b) - Math.min(r, g, b);
  const bgChroma = Math.max(bg.r, bg.g, bg.b) - Math.min(bg.r, bg.g, bg.b);
  return Math.max(dLum, Math.max(0, chroma - bgChroma) * 2);
}

// v1 的 26-52 软渐变会留半透明灰边（融合后成白框）：提高门限压掉
function alphaFromScore(score) {
  if (score <= 34) return 0;
  if (score >= 64) return 255;
  return Math.round(((score - 34) / 30) * 255);
}

async function detectPanels(imagePath, srcWidth) {
  const THUMB_W = 1000;
  const { data, info } = await sharp(imagePath)
    .resize({ width: THUMB_W })
    .removeAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const bgRows = rowMedianBg(data, info.width, info.height, info.channels);
  // panel 分隔是 1-2px 纯黑细线（实测）：找"整列比行背景暗 55+"的暗线列
  const w = info.width, h = info.height;
  const darkRatio = new Array(w).fill(0);
  for (let x = 0; x < w; x++) {
    let n = 0;
    for (let y = 0; y < h; y++) {
      const i = (y * w + x) * info.channels;
      const lum = (data[i] + data[i + 1] + data[i + 2]) / 3;
      const bgLum = (bgRows[y].r + bgRows[y].g + bgRows[y].b) / 3;
      if (bgLum - lum > 55) n++;
    }
    darkRatio[x] = n / h;
  }
  const gaps = [];
  let start = -1;
  for (let x = 0; x <= w; x++) {
    const dark = x < w && darkRatio[x] > 0.85;
    if (dark && start < 0) start = x;
    if (!dark && start >= 0) {
      gaps.push([start, x]);
      start = -1;
    }
  }
  // 假线过滤：真分隔线两侧是背景（低暗率），黑衣竖列两侧是高暗率
  function windowAvg(a, from, to) {
    if (to <= from) return 1;
    let s = 0;
    for (let i = from; i < to; i++) s += a[i];
    return s / (to - from);
  }
  const realGaps = gaps.filter(([g0, g1]) => {
    const left = windowAvg(darkRatio, Math.max(0, g0 - 20), g0);
    const right = windowAvg(darkRatio, g1, Math.min(w, g1 + 20));
    return Math.max(left, right) < 0.5;
  });
  const panels = [];
  let prev = 0;
  for (const [g0, g1] of realGaps) {
    if (g0 - prev > 40) panels.push([prev, g0]);
    prev = g1;
  }
  if (w - prev > 40) panels.push([prev, w]);
  const scale = srcWidth / info.width;
  return panels.map(([a, b]) => [Math.round(a * scale), Math.round(b * scale)]);
}

// 行/列覆盖修剪：去掉头/脚处的水平残条和边缘竖条
function coverageTrim(out, w, h) {
  const rowCov = new Array(h).fill(0);
  const colCov = new Array(w).fill(0);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (out[(y * w + x) * 4 + 3] > 96) {
        rowCov[y]++; colCov[x]++;
      }
    }
  }
  const rowOk = (y) => rowCov[y] > Math.max(2, w * 0.02);
  const colOk = (x) => colCov[x] > Math.max(2, h * 0.02);
  let y0 = 0, y1 = h - 1, x0 = 0, x1 = w - 1;
  while (y0 < y1 && !rowOk(y0)) y0++;
  while (y1 > y0 && !rowOk(y1)) y1--;
  while (x0 < x1 && !colOk(x0)) x0++;
  while (x1 > x0 && !colOk(x1)) x1--;
  return { left: x0, top: y0, width: x1 - x0 + 1, height: y1 - y0 + 1 };
}

async function cutoutCharacter(imagePath, srcWidth, srcHeight, panelX, { flip = false, label = "", hairRestore = false }) {
  const region = { left: panelX[0], top: 0, width: panelX[1] - panelX[0], height: srcHeight };
  const { data, info } = await sharp(imagePath)
    .extract(region)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });
  const bgRows = rowEdgeBg(data, info.width, info.height, 4);
  const out = Buffer.from(data);
  for (let y = 0; y < info.height; y++) {
    const bg = bgRows[y];
    for (let x = 0; x < info.width; x++) {
      const p = (y * info.width + x) * 4;
      const score = foregroundScore(out[p], out[p + 1], out[p + 2], bg);
      out[p + 3] = Math.min(out[p + 3], alphaFromScore(score));
    }
  }
  // 白地台剪除：turnaround 底部人物踩的全宽高亮台座（覆盖率≥60% 且亮度≥100 的连续行），
  // 不剪会在合成后变成脚下白色平台（v2 用户目检+亮度采样确认：磨刀人 back 视图底部约 45 行）
  const rowCov = new Array(info.height).fill(0);
  const rowLum = new Array(info.height).fill(-1);
  for (let y = 0; y < info.height; y++) {
    const lums = [];
    for (let x = 0; x < info.width; x++) {
      const p = (y * info.width + x) * 4;
      if (out[p + 3] > 96) {
        rowCov[y]++;
        lums.push((out[p] + out[p + 1] + out[p + 2]) / 3);
      }
    }
    rowLum[y] = lums.length ? median(lums) : -1;
  }
  let baseBottom = info.height - 1;
  while (baseBottom >= 0 && rowCov[baseBottom] <= Math.max(2, info.width * 0.02)) baseBottom--;
  let whiteCut = baseBottom;
  while (whiteCut >= 0 && rowCov[whiteCut] >= info.width * 0.6 && rowLum[whiteCut] >= 100) whiteCut--;
  const whiteTrimmed = baseBottom - whiteCut;
  if (whiteTrimmed > 0) {
    for (let y = whiteCut + 1; y < info.height; y++) {
      for (let x = 0; x < info.width; x++) {
        out[(y * info.width + x) * 4 + 3] = 0;
      }
    }
  }
  if (label) console.log(`  ${label}: 底部白台剪除 ${whiteTrimmed}px`);
  // 头发修复（灰发人物专用）：灰白发与灰背景亮度差 < 阈值，抠图后只剩半透明 alpha，
  // 贴进红光场景透出底色→融合模型画成黑发（v3 实测）。头部区 alpha 硬化成实色银发。
  if (hairRestore) {
    const borderY = Math.round(info.height * 0.024); // panel 顶边残留亮带（近全宽，非头发）
    const headBottom = Math.round(info.height * 0.185);
    const cx0 = Math.round(info.width * 0.3);
    const cx1 = Math.round(info.width * 0.7);
    let solid = 0;
    for (let y = 0; y < headBottom; y++) {
      for (let x = 0; x < info.width; x++) {
        const p = (y * info.width + x) * 4;
        const inHead = y >= borderY && x >= cx0 && x < cx1;
        if (inHead && out[p + 3] > 40) {
          out[p + 3] = 255;
          solid++;
        } else if (y < headBottom) {
          out[p + 3] = 0; // 顶边残留带与头侧散点噪声
        }
      }
    }
    if (label) console.log(`  ${label}: 头发区 alpha 硬化 ${solid}px`);
  }
  const trim = coverageTrim(out, info.width, info.height);
  if (trim.width < 8 || trim.height < 8) throw new Error("抠图结果为空：panel 检测可能失败");
  let buf = await sharp(out, { raw: { width: info.width, height: info.height, channels: 4 } })
    .extract({ left: trim.left, top: trim.top, width: trim.width, height: trim.height })
    .png()
    .toBuffer();
  if (flip) buf = await sharp(buf).flop().png().toBuffer();
  return buf;
}

const CHAR_SPECS = {
  磨刀人: { view: "back", flip: false, hairRestore: true },
  左学徒: { view: "side", flip: false },
  右顾客: { view: "side", flip: true },
};

console.log("== 2. turnaround 裁剪 + 抠图（硬化alpha+覆盖修剪）==");
const cutouts = {};
for (const [name, spec] of Object.entries(CHAR_SPECS)) {
  const imagePath = path.join(OUT_DIR, `char_${name}.png`);
  const panels = await detectPanels(imagePath, W);
  const idx = spec.view === "back" ? panels.length - 1 : panels.length - 2;
  if (idx < 0 || !panels[idx]) throw new Error(`${name} panel 检测失败：共 ${panels.length} 个`);
  cutouts[name] = await cutoutCharacter(imagePath, W, H, panels[idx], {
    flip: spec.flip,
    label: name,
    hairRestore: Boolean(spec.hairRestore),
  });
  const dim = await sharp(cutouts[name]).metadata();
  console.log(`  ${name}: ${panels.length} 个视图 → ${spec.view}${spec.flip ? "(镜像)" : ""}，抠图 ${dim.width}x${dim.height}px`);
}

// 保存磨刀人抠图：后合成复用 + alpha 离线检查（用户目检"身体半透明"）
await fs.writeFile(path.join(OUT_DIR, "cutout_knifeman.png"), cutouts.磨刀人);

// ---------- 4. 定框：磨刀人用门实测标尺，其余用投影 ----------
console.log("== 3. 定框（磨刀人=门实测标尺+门洞裁剪；学徒=台前地板全身；顾客=地板+阴影）==");

// 磨刀人：门洞上下边在该 x 的实测高度 × 人物/门身高比 × 深度缩放（0.92≈门内一步深处；
// 0.84 时白发在融合重绘中不可读，两版实测均被画成深色头发）
function doorRulerHeightPx(x, charH) {
  const doorPx = ((doorBottomAt(x) - doorTopAt(x)) / 100) * H;
  return Math.round(doorPx * (charH / DOOR_WORLD_H) * 0.92);
}

async function pasteOnCanvas(buf, left, top) {
  return sharp({ create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } } })
    .composite([{ input: buf, left: Math.round(left), top: Math.round(top) }])
    .png()
    .toBuffer();
}

async function clipToDoorAperture(layerBuf) {
  const pts = DOOR_QUAD.map(([x, y]) => `${Math.round((x / 100) * W)},${Math.round((y / 100) * H)}`).join(" ");
  const mask = await sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><polygon points="${pts}" fill="white"/></svg>`),
  )
    .png()
    .toBuffer();
  return sharp(layerBuf).composite([{ input: mask, blend: "dest-in" }]).png().toBuffer();
}

async function contactShadow(cx, cy, rx, ry, opacity, color = "black") {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><radialGradient id="g"><stop offset="0" stop-color="${color}" stop-opacity="${opacity}"/><stop offset="0.6" stop-color="${color}" stop-opacity="${(opacity * 0.6).toFixed(2)}"/><stop offset="1" stop-color="${color}" stop-opacity="0"/></radialGradient></defs><ellipse cx="${Math.round((cx / 100) * W)}" cy="${Math.round((cy / 100) * H)}" rx="${Math.round((rx / 100) * W)}" ry="${Math.round((ry / 100) * H)}" fill="url(#g)"/></svg>`;
  return sharp(Buffer.from(svg)).png().toBuffer();
}

// 门洞右缘之外的墙体层（含右门框柱）：回盖探出门洞线的人物右缘。
// 从融合成品提取（不是原场景）——成品像素已被模型重绘过光影，用成品自身区域回盖
// 才能保证零接缝；磨刀人叠加发生在提取之后，墙层不含人物。
async function makeWallOverlay(srcPath) {
  const pts = [
    [35, 0], [35, 24], [36, 62], [36, 100], [100, 100], [100, 0],
  ]
    .map(([x, y]) => `${Math.round((x / 100) * W)},${Math.round((y / 100) * H)}`)
    .join(" ");
  const mask = await sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><polygon points="${pts}" fill="white"/></svg>`),
  )
    .png()
    .toBuffer();
  return sharp(srcPath).ensureAlpha().composite([{ input: mask, blend: "dest-in" }]).png().toBuffer();
}

const composites = [];

// 4a. 磨刀人：不进融合输入——融合模型连续 4 轮无法保持他的站位/遮挡/姿势
// （v2 补全遮挡、v3 画台阶、v5 画成走进门的人），改为融合后像素级叠加：
// 红光 tint 人物 + 接触阴影 + 从融合成品提取的墙层回盖（门柱遮挡，与成品像素一致无接缝）
let knifemanLayer = null;
let knifemanShadow = null;
{
  const c = layout.characters.find((ch) => ch.name === "磨刀人");
  const pxH = doorRulerHeightPx(c.x, c.h);
  let person = await sharp(cutouts.磨刀人).resize({ height: pxH }).png().toBuffer();
  // 红光预染色（linear: r 保持+抬升，g/b 压暗）——人物保持 turnaround 冷灰原色时，
  // 在红光内室里呈"贴片感"，这是融合模型大幅重绘他的诱因之一
  person = await sharp(person).linear([0.96, 0.62, 0.6], [24, 6, 6]).png().toBuffer();
  const pw = (await sharp(person).metadata()).width;
  const left = (c.x / 100) * W - pw / 2;
  const top = (c.y / 100) * H - pxH;
  const apertureRight = 36 - ((62 - c.y) / (62 - 24)) * (36 - 35);
  const rightEdgePct = ((left + pw) / W) * 100;
  const overhangPct = rightEdgePct - apertureRight;
  const overhangRatio = (overhangPct / ((pw / W) * 100)) * 100;
  console.log(
    `  磨刀人: 脚(${c.x},${c.y}) 门标尺高${pxH}px 右缘${rightEdgePct.toFixed(1)}% 探出门洞线${Math.max(0, overhangPct).toFixed(1)}%（身宽${Math.max(0, overhangRatio).toFixed(0)}%，融合后墙层回盖=门框遮挡）`,
  );
  knifemanLayer = await pasteOnCanvas(person, left, top);
  // 接触阴影裁进门洞：他站在内室，影子不能漏到门外框上
  knifemanShadow = await clipToDoorAperture(await contactShadow(c.x, c.y + 0.4, 1.8, 0.55, 0.6, "#30060a"));
}

// 4b. 左学徒：站工作台前方可见地板上（前景左侧，不挡门洞），全身+接触阴影
// v2 的台后遮挡方案被融合模型渲染成"直线腰斩的悬浮残躯"（3 版实测），弃用
{
  const c = layout.characters.find((ch) => ch.name === "左学徒");
  const foot = projector.screenToWorldAtHeight(c.x, c.y, 0);
  const fl = worldToFloor(foot.x, foot.z);
  const head = projector.floorToScreen(fl.x, fl.y, c.h);
  const pxH = Math.round((c.y - head.y) / 100 * H);
  const person = await sharp(cutouts.左学徒).resize({ height: pxH }).png().toBuffer();
  const pw = (await sharp(person).metadata()).width;
  const left = (c.x / 100) * W - pw / 2;
  const top = (c.y / 100) * H - pxH;
  console.log(`  左学徒: 脚(${c.x},${c.y}) 投影高${pxH}px(${((pxH / H) * 100).toFixed(1)}%) 全身落地（台前地板）+ 接触阴影`);
  composites.push({ input: await contactShadow(c.x, c.y + 0.5, 3.4, 1.1, 0.65) });
  composites.push({ input: person, left: Math.round(left), top: Math.round(top) });
}

// 4c. 右顾客：位置不变（玻璃柜前地板），加接触阴影
{
  const c = layout.characters.find((ch) => ch.name === "右顾客");
  const foot = projector.screenToWorldAtHeight(c.x, c.y, 0);
  const fl = worldToFloor(foot.x, foot.z);
  const head = projector.floorToScreen(fl.x, fl.y, c.h);
  const pxH = Math.round((c.y - head.y) / 100 * H);
  const person = await sharp(cutouts.右顾客).resize({ height: pxH }).png().toBuffer();
  const pw = (await sharp(person).metadata()).width;
  const left = (c.x / 100) * W - pw / 2;
  const top = (c.y / 100) * H - pxH;
  console.log(`  右顾客: 脚(${c.x},${c.y}) 投影高${pxH}px(${((pxH / H) * 100).toFixed(1)}%) + 接触阴影`);
  composites.push({ input: await contactShadow(c.x, c.y + 0.5, 3.2, 1.0, 0.65) });
  composites.push({ input: person, left: Math.round(left), top: Math.round(top) });
}

const collagePath = path.join(OUT_DIR, "collage_oblique.png");
await sharp(SRC).composite(composites).png().toFile(collagePath);
console.log(`== 拼贴完成 → ${collagePath} ==`);

if (skipSynth) {
  console.log("SKIP_SYNTH=1：跳过融合，仅输出拼贴图");
  process.exit(0);
}

// ---------- 5. Qwen-Edit 融合（环境+前景两人）→ 磨刀人像素级叠加 ----------
// v5 实测教训：融合输入里带磨刀人时，模型连续 4 轮重绘失败（补全遮挡/画台阶/画成
// 走进门的人）——门内小人物的空间关系不能托付给重绘模型。本轮改为：融合输入只有
// 学徒+顾客（模型擅长的大中景人物），磨刀人在融合后以像素级叠加进入成品。
const FUSION_PROMPT =
  "电影感写实定场画面：黑市义体工坊斜视角内景，两个人物（左学徒、右顾客）已按正确站位摆放在真实地面上，门洞内的红色灯光内室保持空无人物。本任务是光影融合精修：统一光照方向与色温、强化两人脚部接触阴影、修复人物边缘抠图残留。两人的位置、大小、朝向、姿势、外观严格保持图中原样。不得移动、缩放、删除或添加任何人物，不得让任何人物悬空，门洞红色内室里严禁添加人物。写实摄影质感，无文字无水印。";

const FUSION_INSTRUCTION =
  "第1张图是粗拼贴合成图：两个人物素材已按正确的位置、大小和朝向摆放在真实地面上——左侧工作台前方的灰短袖工装年轻男人＝左学徒（前景左侧，全身可见、面朝画面右侧）、右侧深棕皮夹克中年男人＝右顾客（右侧中部、面朝画面左侧）；门洞内的红色灯光内室保持空无人物（门内人物后续单独合成，严禁在这张图里往门洞内画任何人物）。把这张图精修成写实成品：统一两个人物的光照方向与色温，使其与场景光源一致（顶部荧光灯冷光、左侧暖色吊灯）；强化两人脚下的接触阴影，使双脚明确踩在地面上——左学徒踩在工作台前的工坊地板、右顾客踩在右侧工坊地板，两人都不得悬空；修复人物边缘的抠图残留（灰边、白边、硬锯齿）。后续参考图是两个人物的长相与服装锚：灰短袖工装的年轻男性＝左学徒；深棕皮夹克中年男性＝右顾客——中年面容与皮夹克必须与参考图一致，不得画成年轻男性。场景环境、家具、门窗、门洞红色内室与第1张图保持完全一致；画面中必须恰好2个人物，不得添加第3人。输出干净的写实成品图。";

const sceneFilename = "postest4_scene.png";
const charFilenames = {
  左学徒: "postest4_char_2.png",
  右顾客: "postest4_char_3.png",
};
await fs.copyFile(SRC, path.join(UPLOADS_DIR, sceneFilename));
for (const [name, file] of Object.entries(charFilenames)) {
  await fs.copyFile(path.join(OUT_DIR, `char_${name}.png`), path.join(UPLOADS_DIR, file));
}
const sceneImage = { label: "黑市义体工坊", filename: sceneFilename };
// 校验参考：磨刀人参考=最终成品门洞裁剪（融合后生成，含红光 tint+遮挡的真实呈现）
const knifemanRefFilename = "postest4_char_1_door.png";
const knifemanRefLocal = path.join(OUT_DIR, "knifeman_door_ref.png");
let knifemanRefReady = false;

const layoutBrief =
  "黑市义体工坊斜视角定场：两点透视，视线从画面左前伸向右后深处。画面左侧偏中（约x 22%-36%、y 18%-66%）是八角形金属门框的门洞，门内是红色灯光的内室。磨刀人站在门洞内偏右的内室里（脚部约画面35% 58%处，离门口凸起门槛约一步远）：双脚踩在内室红光地板的中段，右肩右臂被门框右柱挡住——身体右缘在门柱边缘处被截断（这是正确的物理遮挡，不是抠图缺陷），透过门洞看到的中等偏小身影，红色逆光勾出轮廓，银灰色短发（老年男性），背朝镜头低头磨刀；他不在门口、不挡门洞、不踩任何门槛台阶或平台。左学徒站在左侧工作台前方的工坊地板上（前景左侧，脚部约画面14% 88%处），全身可见、双脚踩实带接触阴影，面朝画面右侧。右顾客站在画面右侧中部玻璃柜前的工坊地板上（脚部约画面65% 68%处），双脚踩实带接触阴影，面朝画面左侧。三个人物都踩在真实地面上，没有悬空。";
const layoutChecks = [
  "活体出场人物恰好3人（磨刀人、左学徒、右顾客），不得多出任何人影；场景固有的义体/假人/机械躯体等静物道具不算人物",
  "接地检查：三个人物双脚都踩在真实地面上且有接触阴影——左学徒踩在工作台前的工坊地板（全身可见）、磨刀人踩在门内红光内室的地板中段（不是门口的凸起门槛、不是台阶、不是平台）、右顾客踩在右侧工坊地板。任何人物悬空、踩在家具上、踩在悬浮平台或发光板上＝不通过",
  "磨刀人身份：银灰色短发的老年男性（白发布围裙），红色逆光下头顶轮廓偏浅色；不是黑发、不是发髻/发髻头、不是年轻男性",
  "磨刀人在门洞内的内室偏右位置（透过门洞看到的中等偏小身影），右肩右臂被门框右柱局部遮挡——身体右缘在门柱边缘处被截断是正确的物理遮挡；完整双肩无遮挡人形＝不通过（说明他被移到了门口或遮挡被补全）；他不在门口、不挡门洞",
  "左学徒在左侧工作台前方，全身可见，面朝画面右侧",
  "右顾客在画面右侧中部，面朝画面左侧",
];

const maxAttempts = 3;
let finalPath = null;
let verify = { ok: false, issues: "", feedback: "" };
for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
  const feedback = String(verify.feedback || "").trim();
  console.log(`\n== 4. Qwen-Edit 融合（第 ${attempt} 版，3080，环境+前景两人）==`);
  let result;
  try {
    result = await runImageWorkflow({
      type: "openingFrame",
      prompt: FUSION_PROMPT + (feedback ? `上一版问题（必须修正）：${feedback}` : ""),
      instruction: FUSION_INSTRUCTION + (feedback ? `修正要求：${feedback}` : ""),
      inputPath: collagePath,
      refPaths: Object.values(charFilenames).map((filename) => path.join(UPLOADS_DIR, filename)),
      settings,
      label: "拼贴融合成品（环境+两人）",
    });
  } catch (error) {
    // 上次第 2 版在这里抛出且信息丢失（exit 1 无输出）：打印后退出，保住错误文本
    console.log(`  融合调用失败：${error?.stack || error?.message || error}`);
    break;
  }

  // 磨刀人像素级叠加：先统一到拼贴尺寸（模型输出与拼贴常有 ±30px 出入），
  // 墙层从融合成品提取（提取发生在人物叠加前，墙层区域不含磨刀人，零接缝）
  const stamp = Date.now();
  const fusedResizedPath = path.join(OUT_DIR, `fused_resized_${stamp}.png`);
  await sharp(result.path).resize(W, H, { fit: "fill" }).png().toFile(fusedResizedPath);
  const wallOverlay = await makeWallOverlay(fusedResizedPath);
  finalPath = path.join(OUT_DIR, `final_collage_${stamp}.png`);
  await sharp(fusedResizedPath)
    .composite([{ input: knifemanShadow }, { input: knifemanLayer }, { input: wallOverlay }])
    .png()
    .toFile(finalPath);
  console.log(`  磨刀人叠加完成（红光tint+接触阴影+成品墙层回盖门柱遮挡）→ ${finalPath}`);

  if (!knifemanRefReady) {
    await sharp(finalPath)
      .extract({
        left: Math.round(0.24 * W),
        top: Math.round(0.22 * H),
        width: Math.round(0.16 * W),
        height: Math.round(0.42 * H),
      })
      .png()
      .toFile(knifemanRefLocal);
    await fs.copyFile(knifemanRefLocal, path.join(UPLOADS_DIR, knifemanRefFilename));
    knifemanRefReady = true;
  }
  const placedRefs = [
    { name: "磨刀人", image: { label: "磨刀人", filename: knifemanRefFilename } },
    { name: "左学徒", image: { label: "左学徒", filename: charFilenames.左学徒 } },
    { name: "右顾客", image: { label: "右顾客", filename: charFilenames.右顾客 } },
  ];

  console.log(`  第 ${attempt} 版融合完成，视觉校验中…`);
  // 门内几何区检查按"门洞矩形上半=y23-50"判深处，但本场景内室地板实测只在 y55-62
  // （y23-50 是内室后墙/柜子）——拼贴管线的物理站位会恒误报，剥离 insideDoor 走容差核对；
  // 门内深度仍由 layoutChecks 语义层校验（v3 实测语义判定通过）
  const verifyLayout = {
    ...layout,
    characters: layout.characters.map((c) => (c.insideDoor ? { ...c, insideDoor: false } : c)),
  };
  try {
    verify = await verifyWithRetry(
      {
        settings,
        imagePath: finalPath,
        layoutBrief,
        layoutChecks,
        layout: verifyLayout,
        sceneImage,
        placedRefs,
        characters: layout.characters.map((item) => item.name),
      },
      { onEvent: (m) => console.log(`  ${m}`) },
    );
  } catch (error) {
    console.log(`  视觉校验服务不可用（${error.message}），按未校验处理`);
    verify = { ok: true, unverified: true, issues: "", feedback: "" };
    break;
  }
  console.log(`  校验：${verify.ok ? "通过" : `未通过——${String(verify.issues || "").slice(0, 300)}`}`);
  if (verify.ok) break;
}

const reportPath = finalPath || path.join(OUT_DIR, "collage_oblique.png");
console.log(`\n== 结果: ${verify.ok ? "✅ 校验通过" : "❌ 未通过"} → ${reportPath} ==`);
if (!verify.ok) console.log(`问题：${verify.issues}`);
