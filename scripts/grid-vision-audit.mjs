// 场景图叠 5% 网格坐标 → 视觉模型精确读数（网格读数比裸估准得多）
import fs from "node:fs/promises";
import sharp from "sharp";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const SCENE_IMG = "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png";
const GRID_IMG = "W:/data/generated/previz-multiangle/scene_grid.png";

const W = 1280;
const H = 720;
const lines = [];
for (let gx = 5; gx <= 95; gx += 5) {
  const major = gx % 10 === 0;
  lines.push(
    `<line x1="${(gx / 100) * W}" y1="0" x2="${(gx / 100) * W}" y2="${H}" stroke="#ffffff" stroke-opacity="${major ? 0.75 : 0.4}" stroke-width="${major ? 2 : 1}"/>`,
  );
  if (major) lines.push(`<text x="${(gx / 100) * W + 4}" y="26" fill="#00ff66" font-size="22" font-family="monospace" font-weight="bold">${gx}</text>`);
}
for (let gy = 5; gy <= 95; gy += 5) {
  const major = gy % 10 === 0;
  lines.push(
    `<line x1="0" y1="${(gy / 100) * H}" x2="${W}" y2="${(gy / 100) * H}" stroke="#ffffff" stroke-opacity="${major ? 0.75 : 0.4}" stroke-width="${major ? 2 : 1}"/>`,
  );
  if (major) lines.push(`<text x="8" y="${(gy / 100) * H - 6}" fill="#00ff66" font-size="22" font-family="monospace" font-weight="bold">${gy}</text>`);
}
const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">${lines.join("")}</svg>`;
const gridPng = await sharp(Buffer.from(svg)).png().toBuffer();
const base = await sharp(SCENE_IMG).resize(W, H, { fit: "fill" }).png().toBuffer();
await sharp(base).composite([{ input: gridPng }]).png().toFile(GRID_IMG);
console.log(`网格图: ${GRID_IMG}`);

const settings = await loadSettings();
const system = `你是画面测量员。图上叠加了坐标网格：绿色数字是百分比刻度（横向x：左0右100；纵向y：上0下100）。读位置时必须对照网格刻度报数值，只输出 JSON：{"answers": ["答1", ...]}。`;
const user = `对照网格刻度逐题回答（全部用百分比数值）：
1. 通往更暗内间的开口（门洞/入口）的矩形范围：x左=?、x右=?、y上=?、y下=？
2. 开口处或开口后面有没有人形剪影（深色人影）？x范围=?、y范围=?？是全身可见还是半身？他的哪一侧（左/右）被墙挡住？
3. 开口旁边的隔墙/铺板墙：x从?到?、y从?到?？它在开口的左侧还是右侧？
4. 中央金属拆解台台面：x从?到?、y从?到?？近侧前缘y=?、远侧后缘y=？
5. 右侧卧榻：x从?到?、y从?到?？
6. 左前景旧义体零件堆：x从?到?、y从?到?？
7. 这个开口是普通矩形门洞、还是卷帘门/上翻门？开口上沿有没有横梁或墙体？`;

const parsed = await chatJson({ system, user, settings, images: [GRID_IMG] });
const answers = parsed.answers || parsed;
const labels = ["内间开口", "人形剪影", "隔墙", "拆解台", "卧榻", "零件堆", "开口类型"];
(Array.isArray(answers) ? answers : [answers]).forEach((a, i) => console.log(`[${labels[i] ?? i}] ${a}`));
