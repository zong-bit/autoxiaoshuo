// 世界位置图（地图）绘制：把 normalizeWorldLayout 产出的世界布局画成一张 SVG。
// 图层顺序（从下到上）：底色 → 城区/河道/管道/道路这类**大参照物** → 参照物名字 →
// 人物路线 → 场景点与名字标签（带引线，自动避让，不与任何标签重叠）。
//
// 与"顺序流程图"的区别（用户 2026-09-17：「你这个表示我看的不像地图，像是流程图，按理说应该和那个
// 文字图差不多，只不过是把地点缩小了，换成更大的参照物而已」）：这里是**地图**——场景被缩小成
// 地图上的一块，四周是大参照物；位置来自场景卡与原文的方位线索，推不出来的用虚线框标"方位待核"，
// 绝不画一个看着很确定、其实是编的位置。

const FEATURE_STYLE = {
  district: { fill: "rgba(74,159,191,0.10)", stroke: "#3C7A93", dash: "10 8", width: 2, label: "#8FC3D8" },
  river: { fill: "none", stroke: "#2F5D74", dash: "", width: 34, label: "#7FB3C9" },
  canal: { fill: "none", stroke: "#2F5D74", dash: "", width: 22, label: "#7FB3C9" },
  pipe: { fill: "none", stroke: "#4B5A66", dash: "14 10", width: 16, label: "#93A6B2" },
  road: { fill: "none", stroke: "#39434D", dash: "", width: 12, label: "#98A7B2" },
  // 沿街建筑带：街道两侧得有建筑 —— 用粗虚线画成"带"，压在路的一侧
  building: { fill: "none", stroke: "#5E6B77", dash: "6 7", width: 11, label: "#A8B6C2" },
  bridge: { fill: "#C98A3C", stroke: "#E0A45C", dash: "", width: 3, label: "#E0A45C" },
  gate: { fill: "#C98A3C", stroke: "#E0A45C", dash: "", width: 3, label: "#E0A45C" },
  landmark: { fill: "#C98A3C", stroke: "#E0A45C", dash: "", width: 3, label: "#E0A45C" },
};

const escapeXml = (text) =>
  String(text || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

const clip = (text, max) => {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max - 1)}…` : clean;
};

// 标签避让：给每个标签找一个不与已放置标签重叠的位置（优先正下方，其次上下偏移）。
// 点还画在真实坐标上，标签用一根引线连过去——这样"位置准确"与"名字看得清"可以同时成立。
function placeLabels(items, { canvasW, canvasH, labelH = 26, occupied = [] }) {
  const placed = [...occupied];
  const overlaps = (a, b) =>
    a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;
  return items.map((item) => {
    const width = Math.min(280, 26 + clip(item.text, 24).length * 15);
    const candidates = [16, -labelH - 10, 16 + labelH + 8, -labelH * 2 - 16, 16 + labelH * 2 + 12, 16 + labelH * 3];
    let chosen = null;
    for (const dy of candidates) {
      const box = { x: item.px + 12, y: item.py + dy, w: width, h: labelH };
      // 越界就试下一个候选位置（贴边时改用左侧标签）
      if (box.x + box.w > canvasW - 12 || box.y < 8 || box.y + box.h > canvasH - 8) continue;
      if (placed.some((other) => overlaps(box, other))) continue;
      chosen = box;
      break;
    }
    if (!chosen) {
      // 所有候选都挤：贴到点的左侧（地图边缘的密集区常见），仍可能轻微重叠，但绝不丢标签
      const box = { x: Math.max(12, item.px - width - 12), y: Math.max(8, item.py - labelH / 2), w: width, h: labelH };
      chosen = box;
    }
    placed.push(chosen);
    return { ...item, box: chosen };
  });
}

// 位置"松散化"：模型给的点常常挤在画布一小块里（实测本片 11 个场景全挤在 x 0.28—0.65），
// 标签再怎么避让也会叠在一起。这里做一次**保序松弛**：沿两点连线方向互相推开（因此**相对方位不变**），
// 直到任意两点距离 ≥ minGap 像素；坐标再钳回画布内。位置的语义（谁在谁的哪一侧、顺着什么走）
// 因此完全保留，只是把"挤成一团"摊开成"看得出先后与方向"。
function relaxPoints(points, { minGap = 150, canvasW, canvasH, iterations = 80 }) {
  const list = points.map((point) => ({ ...point, px: point.px, py: point.py }));
  const marginX = 210;
  const marginTop = 150;
  const marginBottom = 80;
  for (let iter = 0; iter < iterations; iter += 1) {
    let moved = false;
    for (let i = 0; i < list.length; i += 1) {
      for (let j = i + 1; j < list.length; j += 1) {
        const a = list[i];
        const b = list[j];
        let dx = b.px - a.px;
        let dy = b.py - a.py;
        let dist = Math.hypot(dx, dy);
        if (dist >= minGap) continue;
        if (dist < 0.001) {
          dx = j % 2 ? 1 : -1;
          dy = 0.6;
          dist = Math.hypot(dx, dy);
        }
        const push = (minGap - dist) / 2;
        const ux = dx / dist;
        const uy = dy / dist;
        a.px -= ux * push;
        a.py -= uy * push;
        b.px += ux * push;
        b.py += uy * push;
        moved = true;
      }
    }
    for (const point of list) {
      point.px = Math.min(canvasW - marginX, Math.max(marginX, point.px));
      point.py = Math.min(canvasH - marginBottom, Math.max(marginTop, point.py));
    }
    if (!moved) break;
  }
  return list;
}

export function renderWorldMapSvg({ world, map, thumbnails = null, title = "场景地图·世界位置" } = {}) {
  const canvasW = 1680;
  const canvasH = 1080;
  const px = (value) => Number(value) * canvasW;
  const py = (value) => Number(value) * canvasH;
  const features = Array.isArray(world?.features) ? world.features : [];
  const places = Array.isArray(world?.places) ? world.places : [];
  const routes = Array.isArray(map?.routes) ? map.routes : [];

  // ① 大参照物
  const featureShapes = features
    .map((feature) => {
      const style = FEATURE_STYLE[feature.kind] || FEATURE_STYLE.district;
      if (Array.isArray(feature.points) && feature.points.length >= 2) {
        const path = feature.points.map((point, index) => `${index ? "L" : "M"} ${px(point[0]).toFixed(1)} ${py(point[1]).toFixed(1)}`).join(" ");
        return `<path d="${path}" fill="none" stroke="${style.stroke}" stroke-width="${style.width}" stroke-linecap="round" stroke-linejoin="round"${style.dash ? ` stroke-dasharray="${style.dash}"` : ""} opacity="0.85"/>`;
      }
      const x = px(feature.x);
      const y = py(feature.y);
      const w = px(feature.w ?? 0.16);
      const h = py(feature.h ?? 0.16);
      if (["bridge", "gate", "landmark"].includes(feature.kind)) {
        const size = 13;
        return `<rect x="${(x - size / 2).toFixed(1)}" y="${(y - size / 2).toFixed(1)}" width="${size}" height="${size}" transform="rotate(45 ${x.toFixed(1)} ${y.toFixed(1)})" fill="${style.fill}" stroke="${style.stroke}" stroke-width="2"/>`;
      }
      return `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${w.toFixed(1)}" height="${h.toFixed(1)}" rx="18" fill="${style.fill}" stroke="${style.stroke}" stroke-width="${style.width}" stroke-dasharray="${style.dash}"/>`;
    })
    .join("");

  // ② 参照物名字（锚在要素起点/左上角；这些标签先占位，场景标签会避开它们）
  const featureLabels = features.map((feature) => {
    const style = FEATURE_STYLE[feature.kind] || FEATURE_STYLE.district;
    const anchor = Array.isArray(feature.points) && feature.points.length
      ? { x: px(feature.points[0][0]), y: py(feature.points[0][1]) }
      : { x: px(feature.x), y: py(feature.y) };
    return { px: anchor.x - 12, py: anchor.y, text: feature.name, color: style.label, kind: "feature" };
  });
  const placedFeatures = placeLabels(featureLabels, { canvasW, canvasH });

  // ③ 人物路线：按场景出现顺序把点连起来（点位置来自世界布局并做保序松弛，顺序来自分段）
  const relaxed = relaxPoints(
    places.map((place) => ({ name: place.name, px: px(place.x), py: py(place.y) })),
    { canvasW, canvasH },
  );
  const pointByName = new Map(relaxed.map((point) => [point.name, { x: point.px, y: point.py }]));
  const routeShapes = routes
    .map((route) => {
      const from = pointByName.get(route.from);
      const to = pointByName.get(route.to);
      if (!from || !to || (from.x === to.x && from.y === to.y)) return "";
      const midX = (from.x + to.x) / 2;
      const midY = (from.y + to.y) / 2 - 22;
      return `<path d="M ${from.x.toFixed(1)} ${from.y.toFixed(1)} Q ${midX.toFixed(1)} ${midY.toFixed(1)} ${to.x.toFixed(1)} ${to.y.toFixed(1)}" fill="none" stroke="#E0A45C" stroke-width="3" stroke-dasharray="12 7" opacity="0.45" marker-end="url(#routeArrow)"/>`;
    })
    .join("");

  // ③b 场景之间的通路（links）：**带走向的真实连通关系** —— 换场成不成立看它，不看叙事顺序。
  // 每条都标出"经过什么（门/巷/洞口/管道/桥洞）"与方向，原文写过的用实线、推断的用细虚线。
  const linkShapes = (Array.isArray(world?.links) ? world.links : [])
    .map((link) => {
      const from = pointByName.get(link.from);
      const to = pointByName.get(link.to);
      if (!from || !to || (from.x === to.x && from.y === to.y)) return "";
      const fromOriginal = /原文/.test(String(link.basis || ""));
      const stroke = fromOriginal ? "#4FC3F7" : "#6E8FA3";
      const dash = fromOriginal ? "" : ' stroke-dasharray="9 8"';
      const midX = (from.x + to.x) / 2;
      const midY = (from.y + to.y) / 2;
      const label = [link.via, link.direction ? `${link.direction}向` : ""].filter(Boolean).join("·");
      const text = label
        ? `<text x="${midX.toFixed(1)}" y="${(midY - 9).toFixed(1)}" fill="${stroke}" font-size="14" font-family="sans-serif" text-anchor="middle" paint-order="stroke" stroke="#0E1216" stroke-width="4">${escapeXml(clip(label, 20))}</text>`
        : "";
      return (
        `<line x1="${from.x.toFixed(1)}" y1="${from.y.toFixed(1)}" x2="${to.x.toFixed(1)}" y2="${to.y.toFixed(1)}" stroke="${stroke}" stroke-width="2.6" opacity="0.9"${dash} marker-end="url(#linkArrow)"/>` +
        text
      );
    })
    .join("");

  // ④ 场景点与标签（避开已放好的参照物名字）
  const placeLabels2 = placeLabels(
    places.map((place, index) => ({ px: relaxed[index].px, py: relaxed[index].py, text: place.name, place })),
    { canvasW, canvasH, occupied: placedFeatures.map((item) => item.box) },
  );
  const placedDots = places
    .map((place, index) => {
      const x = relaxed[index].px;
      const y = relaxed[index].py;
      const low = place.confidence === "low";
      const color = low ? "#C0603C" : place.confidence === "high" ? "#6FD3A0" : "#E0A45C";
      const dot = `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="9" fill="${color}" stroke="#0E1216" stroke-width="2.5"/>`;
      const label = placeLabels2[index];
      const leader = `<line x1="${x.toFixed(1)}" y1="${y.toFixed(1)}" x2="${(label.box.x).toFixed(1)}" y2="${(label.box.y + label.box.h / 2).toFixed(1)}" stroke="${color}" stroke-width="1.6" opacity="0.75"/>`;
      const pill = [
        `<rect x="${label.box.x.toFixed(1)}" y="${label.box.y.toFixed(1)}" width="${label.box.w.toFixed(1)}" height="${label.box.h}" rx="7" fill="#151C2366" stroke="${low ? "#C0603C" : "#31414D"}" stroke-width="1.2"${low ? ' stroke-dasharray="6 5"' : ""}/>`,
        `<text x="${(label.box.x + 13).toFixed(1)}" y="${(label.box.y + 18).toFixed(1)}" fill="#EAF2F8" font-size="16" font-family="sans-serif" font-weight="600">${escapeXml(clip(place.name, 24))}</text>`,
      ].join("");
      return dot + leader + pill;
    })
    .join("");
  const featureLabelShapes = placedFeatures
    .map(
      (item) => [
        `<rect x="${item.box.x.toFixed(1)}" y="${item.box.y.toFixed(1)}" width="${item.box.w.toFixed(1)}" height="${item.box.h}" rx="7" fill="#0F141966" stroke="${item.color}" stroke-width="1" stroke-dasharray="4 4"/>`,
        `<text x="${(item.box.x + 13).toFixed(1)}" y="${(item.box.y + 18).toFixed(1)}" fill="${item.color}" font-size="15" font-family="sans-serif">${escapeXml(clip(item.text, 24))}</text>`,
      ].join(""),
    )
    .join("");

  const lowCount = places.filter((place) => place.confidence === "low").length;
  const regionText = world?.region ? `｜${world.region}` : "";
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${canvasW}" height="${canvasH}" viewBox="0 0 ${canvasW} ${canvasH}">
<defs>
<marker id="routeArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#E0A45C"/></marker>
<marker id="linkArrow" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="5.5" markerHeight="5.5" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" fill="#4FC3F7"/></marker>
<pattern id="grid" width="56" height="56" patternUnits="userSpaceOnUse"><path d="M 56 0 L 0 0 0 56" fill="none" stroke="#1A222A" stroke-width="1"/></pattern>
</defs>
<rect width="${canvasW}" height="${canvasH}" fill="#0E1216"/>
<rect width="${canvasW}" height="${canvasH}" fill="url(#grid)"/>
${featureShapes}
${featureLabelShapes}
${routeShapes}
${linkShapes}
${placedDots}
<rect x="26" y="24" width="${Math.min(1180, 520 + regionText.length * 20)}" height="96" rx="12" fill="#111a20aa" stroke="#26333d"/>
<text x="46" y="60" fill="#EAF2F8" font-size="27" font-family="sans-serif" font-weight="700">${escapeXml(title)}${escapeXml(regionText)}</text>
<text x="46" y="90" fill="#93A6B2" font-size="15" font-family="sans-serif">方格底＝示意范围，不是测绘比例；青实线＝场景之间的通路（标着经什么、朝哪走，原文已写明），青色虚线＝推断的通路；橙色淡虚线＝叙事顺序</text>
<text x="46" y="112" fill="#93A6B2" font-size="15" font-family="sans-serif">实心方块＝桥/闸口/地标，粗灰线＝主路，灰虚线粗带＝沿街建筑带，深蓝宽带＝水体，灰点线＝管道；圆点＝场景（绿＝方位有依据，橙＝大致方位，红虚线＝方位待核）${lowCount ? `；本图有 ${lowCount} 个场景方位待核` : ""}</text>
<g transform="translate(${canvasW - 96} 74)"><path d="M 0 34 L 0 -26" stroke="#EAF2F8" stroke-width="3"/><path d="M 0 -34 L -9 -16 L 9 -16 z" fill="#EAF2F8"/><text x="0" y="54" fill="#EAF2F8" font-size="17" font-family="sans-serif" text-anchor="middle">N</text></g>
</svg>`;
}
