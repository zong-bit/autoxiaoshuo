// v7 磨刀人重叠加：左门柱遮挡（用户几何纠错）+ 实色 alpha（半透明修复）
// 几何依据（实测门洞四边形 bl22,66 br36,62 tr35,24 tl24,18）：
//   左柱屏幕高 48% vs 右柱 38% → 左柱更近 → 相机在门的左侧 →
//   屋内人物的遮挡发生在左柱（近柱）；v6 的右柱遮挡要求人物物理嵌进远侧墙（用户指出错误）
// alpha 依据：抠图 36.5% 非零像素 alpha<255（头区 66-75%）→ 贴红底呈半透明幽灵。
import sharp from "sharp";

const OUT = "W:/data/generated/test-affine";
const FUSED = `${OUT}/fused_resized_1787780257670.png`; // v6r2 融合底图（不含磨刀人）
const CUTOUT = `${OUT}/cutout_knifeman.png`;

const meta = await sharp(FUSED).metadata();
const W = meta.width;
const H = meta.height;
console.log(`融合底图 ${W}x${H}`);

const FEET = { x: 24.5, y: 58 }; // 屏幕%：门洞左段、左柱后方（同一深度，横向西移）
const LAYER_H = 755; // 面板总高换算（人物实际约 728px，与 v6 用户认可的体型一致）
const TINT = { r: 0.72, g: 0.42, b: 0.4, or: 22, og: 7, ob: 6 }; // 暗红逆光（v6 浅灰红在暗红房间呈"惨白幽灵"）
const DOOR_QUAD = [[22, 66], [36, 62], [35, 24], [24, 18]]; // bl br tr tl（实测）
const jambLeftX = (y) => 22 + ((66 - y) / 48) * 2; // 左柱屏幕线（近柱=遮挡线）

const clamp255 = (v) => Math.max(0, Math.min(255, Math.round(v)));

// ---------- 1. 实色化 + 暗红 tint ----------
const resized = await sharp(CUTOUT).resize({ height: LAYER_H }).png().toBuffer();
const { data, info } = await sharp(resized).raw().toBuffer({ resolveWithObject: true });
const w = info.width;
const h = info.height;
console.log(`人物层 ${w}x${h}`);

// 二值化（alpha≥160）
let mask = new Uint8Array(w * h);
let binCount = 0;
for (let i = 0; i < w * h; i++) {
  if (data[i * 4 + 3] >= 160) {
    mask[i] = 1;
    binCount++;
  }
}
console.log(`二值化像素 ${binCount}`);

// 5x5 开运算（腐蚀+膨胀）：去 <5px 噪点 + 削掉 2px 混色边
function morph(src, mode) {
  const out = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let v = mode === "erode" ? 1 : 0;
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const yy = y + dy;
          const xx = x + dx;
          const m = yy >= 0 && yy < h && xx >= 0 && xx < w ? src[yy * w + xx] : 0;
          if (mode === "erode") v = v && m;
          else v = v || m;
        }
      }
      out[y * w + x] = v ? 1 : 0;
    }
  }
  return out;
}
mask = morph(morph(mask, "erode"), "dilate");

// 最大连通域：只留人物主体（全面板散布的半透明噪点尘全部丢弃）
{
  const labels = new Int32Array(w * h);
  const queue = new Int32Array(w * h);
  let best = 0;
  let bestSize = 0;
  let next = 1;
  for (let seed = 0; seed < w * h; seed++) {
    if (!mask[seed] || labels[seed]) continue;
    let qh = 0;
    let qt = 0;
    queue[qt++] = seed;
    labels[seed] = next;
    let size = 0;
    while (qh < qt) {
      const p = queue[qh++];
      size++;
      const x = p % w;
      if (x > 0 && mask[p - 1] && !labels[p - 1]) { labels[p - 1] = next; queue[qt++] = p - 1; }
      if (x < w - 1 && mask[p + 1] && !labels[p + 1]) { labels[p + 1] = next; queue[qt++] = p + 1; }
      if (p >= w && mask[p - w] && !labels[p - w]) { labels[p - w] = next; queue[qt++] = p - w; }
      if (p + w < w * h && mask[p + w] && !labels[p + w]) { labels[p + w] = next; queue[qt++] = p + w; }
    }
    if (size > bestSize) {
      bestSize = size;
      best = next;
    }
    next++;
  }
  let kept = 0;
  for (let i = 0; i < w * h; i++) {
    mask[i] = labels[i] === best ? 1 : 0;
    if (mask[i]) kept++;
  }
  console.log(`最大连通域 ${kept}px（丢弃散点 ${(binCount - kept)}px）`);
}

// 写回 alpha=255/0 + 暗红 tint
let minX = w, maxX = 0, maxY = 0, sumX = 0, nX = 0;
for (let y = 0; y < h; y++) {
  for (let x = 0; x < w; x++) {
    const p = (y * w + x) * 4;
    if (mask[y * w + x]) {
      data[p] = clamp255(data[p] * TINT.r + TINT.or);
      data[p + 1] = clamp255(data[p + 1] * TINT.g + TINT.og);
      data[p + 2] = clamp255(data[p + 2] * TINT.b + TINT.ob);
      data[p + 3] = 255;
      if (x < minX) minX = x;
      if (x > maxX) maxX = x;
      if (y > maxY) maxY = y;
      sumX += x;
      nX++;
    } else {
      data[p + 3] = 0;
    }
  }
}
const maskCenterX = sumX / nX;
console.log(`人物实色 mask: x ${minX}~${maxX} 底行 y=${maxY} 中心x=${maskCenterX.toFixed(0)}`);

// ---------- 2. 摆位：mask 底行=脚、mask 中心横=脚横 ----------
const feetPx = { x: (FEET.x / 100) * W, y: (FEET.y / 100) * H };
const left = Math.round(feetPx.x - maskCenterX);
const top = Math.round(feetPx.y - maxY);
const personPng = await sharp(data, { raw: { width: w, height: h, channels: 4 } }).png().toBuffer();
const personCanvas = await sharp({
  create: { width: W, height: H, channels: 4, background: { r: 0, g: 0, b: 0, alpha: 0 } },
})
  .composite([{ input: personPng, left, top }])
  .png()
  .toBuffer();

// 左缘探出量（应被左柱墙层盖住=左遮挡）
const leftEdgePct = ((left + minX) / W) * 100;
const rightEdgePct = ((left + maxX) / W) * 100;
const overhang = jambLeftX(FEET.y) - leftEdgePct;
console.log(
  `  摆位: 脚(${FEET.x},${FEET.y}) 层x ${leftEdgePct.toFixed(1)}~${rightEdgePct.toFixed(1)}% 左柱线@脚 y${jambLeftX(FEET.y).toFixed(2)}% 左探出 ${Math.max(0, overhang).toFixed(1)}%（墙层回盖=左柱遮挡）`,
);

// ---------- 3. 接触阴影（裁进门洞） ----------
async function clipToDoorAperture(layerBuf) {
  const pts = DOOR_QUAD.map(([x, y]) => `${Math.round((x / 100) * W)},${Math.round((y / 100) * H)}`).join(" ");
  const maskPng = await sharp(
    Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><polygon points="${pts}" fill="white"/></svg>`),
  )
    .png()
    .toBuffer();
  return sharp(layerBuf).composite([{ input: maskPng, blend: "dest-in" }]).png().toBuffer();
}
const shadowSvg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><defs><radialGradient id="g"><stop offset="0" stop-color="#30060a" stop-opacity="0.6"/><stop offset="0.6" stop-color="#30060a" stop-opacity="0.36"/><stop offset="1" stop-color="#30060a" stop-opacity="0"/></radialGradient></defs><ellipse cx="${Math.round((FEET.x / 100) * W)}" cy="${Math.round(((FEET.y + 0.4) / 100) * H)}" rx="${Math.round((2.0 / 100) * W)}" ry="${Math.round((0.55 / 100) * H)}" fill="url(#g)"/></svg>`;
const shadow = await clipToDoorAperture(await sharp(Buffer.from(shadowSvg)).png().toBuffer());

// ---------- 4. 左墙层回盖（从融合底图提取，零接缝） ----------
// 左柱屏幕线 bl(22,66)→tl(24,18) 两端外延：y=0 → x=24.75；y=100 → x=20.58
const wallPts = [[0, 0], [24.75, 0], [24, 18], [22, 66], [20.58, 100], [0, 100]]
  .map(([x, y]) => `${Math.round((x / 100) * W)},${Math.round((y / 100) * H)}`)
  .join(" ");
const wallMask = await sharp(
  Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}"><polygon points="${wallPts}" fill="white"/></svg>`),
)
  .png()
  .toBuffer();
const wallOverlay = await sharp(FUSED)
  .ensureAlpha()
  .composite([{ input: wallMask, blend: "dest-in" }])
  .png()
  .toBuffer();

// ---------- 5. 合成 ----------
const finalPath = `${OUT}/final_v7_knifeman_left.png`;
await sharp(FUSED)
  .composite([{ input: shadow }, { input: personCanvas }, { input: wallOverlay }])
  .png()
  .toFile(finalPath);
console.log(`  合成完成 → ${finalPath}`);

// ---------- 6. 像素验证：可见左缘应止于左柱线；实色面积应≈mask ----------
const fb = await sharp(FUSED).raw().toBuffer();
const fin = await sharp(finalPath).raw().toBuffer();
const bands = {};
for (let y = Math.round(0.26 * H); y < Math.round(0.62 * H); y++) {
  const yPct = (y / H) * 100;
  const band = Math.floor(yPct / 5) * 5;
  for (let x = Math.round(0.18 * W); x < Math.round(0.34 * W); x++) {
    const i = (y * W + x) * 3;
    const d = Math.abs(fb[i] - fin[i]) + Math.abs(fb[i + 1] - fin[i + 1]) + Math.abs(fb[i + 2] - fin[i + 2]);
    if (d > 60) {
      if (!bands[band]) bands[band] = { minX: 999, maxX: -1, count: 0 };
      const b = bands[band];
      const xp = (x / W) * 100;
      b.minX = Math.min(b.minX, xp);
      b.maxX = Math.max(b.maxX, xp);
      b.count++;
    }
  }
}
console.log("\n高度带 | 可见x范围 | 像素数 | 左柱线 | 判定");
let ok = 0;
let bad = 0;
for (const band of Object.keys(bands).map(Number).sort((a, b) => a - b)) {
  const b = bands[band];
  if (b.count < 50) continue;
  const line = jambLeftX(band + 2.5);
  const dev = b.minX - line;
  const verdict = Math.abs(dev) < 0.5 ? "左缘贴左柱线(被左柱遮挡)" : `左缘偏离柱线 ${dev.toFixed(2)}%`;
  if (Math.abs(dev) < 0.5) ok++; else bad++;
  console.log(`y ${band}-${band + 5}% | x ${b.minX.toFixed(2)} ~ ${b.maxX.toFixed(2)}% | ${b.count}px | 柱线${line.toFixed(2)}% | ${verdict}`);
}
console.log(`\n遮挡验证：${ok} 带贴线 / ${bad} 带偏离`);

// ---------- 7. 裁剪目检图 ----------
const crops = {
  v7_door: [16, 12, 28, 62], // 门洞全景（含左柱遮挡）
  v7_knifeman_zoom: [19, 24, 12, 40], // 磨刀人特写
};
for (const [name, [x0, y0, cw, ch]] of Object.entries(crops)) {
  await sharp(finalPath)
    .extract({
      left: Math.round((x0 / 100) * W),
      top: Math.round((y0 / 100) * H),
      width: Math.round((cw / 100) * W),
      height: Math.round((ch / 100) * H),
    })
    .png()
    .toFile(`${OUT}/${name}.png`);
  console.log(`${name}.png done`);
}
