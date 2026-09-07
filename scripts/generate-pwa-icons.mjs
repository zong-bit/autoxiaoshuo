// 生成 PWA 安装图标（192 / 512 / maskable）。
// 用法：node scripts/generate-pwa-icons.mjs
// 依赖：sharp（项目已装）。生成到 public/icons/，随 vite build 一起进 dist。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const outDir = path.join(__dirname, "..", "public", "icons");
await fs.mkdir(outDir, { recursive: true });

// 场记板图标：青色渐变圆角底 + 白色场记板 + 深色斜纹。贴合「连续剧情工作台」。
// maskable 用同一图形，但把内容缩到中心安全区（四周留白，避免系统裁圆后缺边）。
function svg(maskable) {
  const pad = maskable ? 128 : 0; // maskable 需要内容在中心 60% 安全区内
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 512 512">
  <defs>
    <linearGradient id="g" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0" stop-color="#14b8a6"/>
      <stop offset="1" stop-color="#0b5d57"/>
    </linearGradient>
  </defs>
  <rect width="512" height="512" rx="112" fill="url(#g)"/>
  <g transform="translate(${pad} ${pad}) scale(${(512 - pad * 2) / 512})">
    <rect x="120" y="176" width="272" height="180" rx="16" fill="none" stroke="#ffffff" stroke-width="20"/>
    <rect x="96" y="140" width="320" height="56" rx="12" fill="#ffffff"/>
    <g stroke="#0b5d57" stroke-width="14" stroke-linecap="round">
      <line x1="120" y1="236" x2="392" y2="302"/>
      <line x1="120" y1="280" x2="392" y2="346"/>
    </g>
  </g>
</svg>`;
}

await Promise.all([
  sharp(Buffer.from(svg(false))).png().toFile(path.join(outDir, "icon-192.png")),
  sharp(Buffer.from(svg(false))).resize(512, 512).png().toFile(path.join(outDir, "icon-512.png")),
  sharp(Buffer.from(svg(true))).resize(512, 512).png().toFile(path.join(outDir, "icon-maskable-512.png")),
  sharp(Buffer.from(svg(false))).resize(180, 180).png().toFile(path.join(outDir, "apple-touch-icon.png")),
]);

// 192 尺寸要真的 192，上面的 192 生成是默认 SVG 尺寸（512），这里明确缩一下
await sharp(Buffer.from(svg(false))).resize(192, 192).png().toFile(path.join(outDir, "icon-192.png"));

console.log("PWA icons generated in public/icons/");