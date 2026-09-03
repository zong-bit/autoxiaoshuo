// 端到端视觉验证：新线性映射下"磨刀人放得到最里面 + 左右不反"
// 流程：3080 生成新场景底图（带内门）→ normalizeBlockingLayout（floor 权威）→ 画标注底图
//       → 画俯视平面图（3D 摆位对照）→ 3080 合成位置图 → 视觉模型校验人物位置
import fs from "node:fs/promises";
import path from "node:path";
import assert from "node:assert/strict";
import sharp from "sharp";
import { runImageWorkflow } from "../server/lib/imageWorkflows.js";
import { normalizeBlockingLayout, renderAnnotatedBase, layoutToText, layoutToFloorText, markerColorName } from "../server/lib/blocking.js";
import { floorToScreen } from "../shared/layoutProjection.js";
import { verifyPositionImage } from "../server/lib/positionImage.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/test-affine";
const PALETTE = ["#ff3b30", "#007aff", "#34c759"];

await fs.mkdir(OUT_DIR, { recursive: true });

const base = await loadSettings();
// 测试只走本机 3080 生图节点：primary baseUrl 故意不可达，迫使 pickImageNode
// 跳过无 modelReplacements 的 primary、选中带 fp8→bf16 替换的 3080 节点
// （fp8 权重在 Ampere 3080 上模拟运算会输出噪点图）
base.imageComfyui = {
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

// ---------- 1. 布局数据（floor 坐标权威，走生产 normalizeBlockingLayout）----------
const layout = normalizeBlockingLayout({
  characters: [
    // floorY=82 → 画面 y=18：内门门洞里（门 y=28 的更深一侧），人形完整在画内不被截头
    // floorRotation=0 → 朝画面深处＝背朝镜头（在内间工作台前磨刀，叙事合理）
    { name: "磨刀人", floorX: 52, floorY: 82, floorRotation: 0, pose: "standing" },
    { name: "左学徒", floorX: 18, floorY: 40, floorRotation: 90, pose: "standing" },
    { name: "右顾客", floorX: 80, floorY: 35, floorRotation: 270, pose: "standing" },
  ],
  anchors: [
    { name: "内门", floorX: 50, floorY: 72, type: "door", size: [1.2, 0.2, 2.05], rotation: 0 },
    { name: "拆解台", floorX: 45, floorY: 45, type: "table", size: [1.8, 1.0, 0.85], rotation: 0 },
  ],
});

console.log("== 1. 投影断言（新线性映射）==");
const sharpener = layout.characters[0];
const door = layout.anchors[0];
const leftAppr = layout.characters[1];
const rightCust = layout.characters[2];
// 磨刀人 floorY=82 → 画面 y=18：门洞里（旧透视投影在最深处会被弹回/出画）
assert.equal(sharpener.x, 52);
assert.equal(sharpener.y, 18, `磨刀人画面 y 应为 18（门洞内），实际 ${sharpener.y}`);
assert.ok(sharpener.y < layout.anchors[0].y, `磨刀人(y=${sharpener.y}) 应在内门(y=${door.y})的更深一侧`);
assert.ok(sharpener.depth === "background", `磨刀人 depth 应为 background，实际 ${sharpener.depth}`);
// 左右不反：左学徒在画面左半、右顾客在画面右半
assert.ok(leftAppr.x < 40, `左学徒画面 x 应 <40，实际 ${leftAppr.x}`);
assert.ok(rightCust.x > 60, `右顾客画面 x 应 >60，实际 ${rightCust.x}`);
console.log(`  ✓ 磨刀人 floor(52,82) → 画面(52,18)：内门门洞里（门y=${door.y}的更深侧），depth=${sharpener.depth}`);
console.log(`  ✓ 左学徒 画面x=${leftAppr.x}（左半）／右顾客 画面x=${rightCust.x}（右半）：左右不反`);
console.log(`  ✓ 朝向：磨刀人${sharpener.rotation}°(朝深处=背朝镜头) 左学徒${leftAppr.rotation}°(朝右) 右顾客${rightCust.rotation}°(朝左)`);

// ---------- 2. 生成新场景底图（3080），已有缓存则复用 ----------
console.log("\n== 2. 生成新场景底图（本机3080，Krea2 + SeedVR2 超分）==");
const cachedScene = path.join(OUT_DIR, "scene.png");
let scenePath;
if (await fs.stat(cachedScene).then(() => true).catch(() => false)) {
  scenePath = cachedScene;
  console.log(`  复用已缓存场景底图: ${scenePath}`);
} else {
  const sceneResult = await runImageWorkflow({
    type: "scene",
    prompt:
      "深夜黑市义体维修铺内景，仓库改造的铺面：前景玻璃柜台里陈列着义体手臂与机械零件，中央一张金属拆解台散落工具零件，画面深处一扇半开的内门通向昏暗的内间、门内透出暗红灯光，墙面挂满工具与电线，暖色霓虹灯带，电影感广角定场镜头，写实摄影风格，无人物空场景",
    settings: base,
    label: "测试场景底图",
  });
  await fs.copyFile(sceneResult.path, cachedScene);
  scenePath = cachedScene;
  console.log(`  场景底图: ${sceneResult.path}`);
}

// ---------- 3. 画标注底图（生产链路 minimal 版 + 带名字版）----------
console.log("\n== 3. 画站位标注底图（走生产 renderAnnotatedBase）==");
const annotatedPath = path.join(OUT_DIR, "annotated_minimal.png");
const labeledPath = path.join(OUT_DIR, "annotated_labeled.png");
await renderAnnotatedBase({ scenePath, layout, outputPath: annotatedPath, minimal: true });
await renderAnnotatedBase({ scenePath, layout, outputPath: labeledPath, minimal: false });
console.log(`  标注底图(生产minimal): ${annotatedPath}`);
console.log(`  标注底图(带名字): ${labeledPath}`);

// ---------- 4. 画俯视平面图（3D 白膜摆位对照图）----------
console.log("\n== 4. 画俯视平面图（floor 坐标＝3D 白膜摆位）==");
const floorPlanPath = path.join(OUT_DIR, "floorplan.png");
{
  const size = 820;
  const pad = 110;
  const span = size - pad * 2;
  const px = (fx) => pad + (fx / 100) * span;
  const py = (fy) => pad + ((100 - fy) / 100) * span; // 俯视：上=深处
  const parts = [];
  parts.push(`<rect x="${pad}" y="${pad}" width="${span}" height="${span}" fill="#2a2f36" stroke="#8899aa" stroke-width="3" />`);
  for (let g = 25; g < 100; g += 25) {
    parts.push(`<line x1="${px(g)}" y1="${pad}" x2="${px(g)}" y2="${pad + span}" stroke="#3a4149" stroke-width="1" />`);
    parts.push(`<line x1="${pad}" y1="${py(g)}" x2="${pad + span}" y2="${py(g)}" stroke="#3a4149" stroke-width="1" />`);
  }
  // 内门（y=72 深处横条）
  parts.push(`<rect x="${px(38)}" y="${py(72) - 9}" width="${px(62) - px(38)}" height="18" fill="#e8e2d0" stroke="#000" stroke-width="2" rx="4" />`);
  // 拆解台（y=45 中央）
  parts.push(`<rect x="${px(36)}" y="${py(45) - 22}" width="${px(54) - px(36)}" height="44" fill="#5a6470" stroke="#1c2228" stroke-width="3" rx="6" />`);
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  const label = (text, x, y, fill, fs = 26) =>
    `<text x="${x}" y="${y}" font-size="${fs}" fill="${fill}" font-family="Microsoft YaHei, sans-serif" font-weight="bold" text-anchor="middle" stroke="#000" stroke-width="5" paint-order="stroke">${esc(text)}</text>`;
  parts.push(label("内门", px(50), py(72) - 22, "#e8e2d0"));
  parts.push(label("拆解台", px(45), py(45) + 9, "#cfd6de", 22));
  for (const [i, c] of layout.characters.entries()) {
    const color = PALETTE[i % PALETTE.length];
    const cx = px(c.floorX);
    const cy = py(c.floorY);
    const rad = ((c.floorRotation ?? c.rotation) * Math.PI) / 180;
    const dx = Math.sin(rad);
    const dy = -Math.cos(rad);
    parts.push(`<circle cx="${cx}" cy="${cy}" r="20" fill="${color}" fill-opacity="0.9" stroke="#000" stroke-width="3" />`);
    parts.push(`<line x1="${cx}" y1="${cy}" x2="${cx + dx * 52}" y2="${cy + dy * 52}" stroke="${color}" stroke-width="10" stroke-linecap="round" />`);
    parts.push(`<polygon points="${cx + dx * 66},${cy + dy * 66} ${cx + dx * 40 + Math.cos(rad) * 13},${cy + dy * 40 + Math.sin(rad) * 13} ${cx + dx * 40 - Math.cos(rad) * 13},${cy + dy * 40 - Math.sin(rad) * 13}" fill="${color}" stroke="#000" stroke-width="2" />`);
    parts.push(label(c.name, cx, cy + 64, color));
  }
  parts.push(label("↑ 画面深处（画面上方）", size / 2, 56, "#9fb2c4", 28));
  parts.push(label("↓ 画面近处（观众侧）", size / 2, size - 44, "#9fb2c4", 28));
  parts.push(label("画面左", 44, size / 2, "#9fb2c4", 26));
  parts.push(label("画面右", size - 44, size / 2, "#9fb2c4", 26));
  parts.push(label("俯视平面图＝3D 白膜摆位（floor 坐标）", size / 2, 22, "#e0e6ec", 30));
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}">${parts.join("\n")}</svg>`;
  await sharp(Buffer.from(svg)).png().toFile(floorPlanPath);
}
console.log(`  俯视平面图: ${floorPlanPath}`);

// ---------- 5+6. 合成位置图 + 视觉校验（带反馈重试，同生产 runPositionSynthesis）----------
console.log("\n== 5. 合成位置图（本机3080，Qwen-Edit 图片编辑链路，视觉反馈重试）==");
const layoutBrief =
  "黑市义体铺：画面深处有一扇半开的内门（约画面50% 28%处），门里是昏暗内间；拆解台在画面中央。磨刀人站在内门里面（画面约52% 18%处，门洞里，全身可见），他背朝镜头、面朝内间更深处的工作台低头磨刀（观众只看到他的背影和侧脸轮廓）；左学徒站在画面左侧（约18% 60%处，面朝画面右侧的拆解台）；右顾客站在画面右侧（约80% 65%处，面朝画面左侧）。三个人的全身都必须完整在画面内，不得被画面边缘截断。";
const layoutChecks = [
  "画面中活的出场人物有且只有3人：磨刀人、左学徒、右顾客（场景固有的义体/人体模型/假人不计数）",
  "磨刀人必须站在画面最深处——内门里面（内间），不是门外的铺面区",
  "磨刀人背朝镜头（观众只看到背影），面朝内间更深处低头磨刀",
  "左学徒在画面左半边、右顾客在画面右半边，不能左右颠倒",
  "左学徒面朝画面右侧，右顾客面朝画面左侧",
  "成品不得残留任何彩色标记、箭头、文字",
];
const basePrompt = [
  "电影感写实合成画面：以第1张图为场景底图，生成一张交代人物站位与空间布局的定场画面。",
  "【最重要】第1张图上叠加的纯色小人图形＝各人物的站位指示（俯视人形轮廓简图）：每个人形代表一个人物占位——圆头一端是头部所在方向、四肢线条表示手和脚；头部的橙色小标记指示面部朝向（楔形箭头指向＝面朝方向）。看懂后把每个人形图形替换成真实人物：人物身体完全覆盖人形的位置，头在圆头一端，面部朝向与橙色标记一致，姿势（站/坐/躺）与人形姿态一致。第1张图上的每个人形都必须被替换成真人，一个都不能遗漏。",
  `站位标记颜色与人物对应：${layout.characters.map((item, idx) => `${markerColorName(idx)}标记＝${item.name}`).join("；")}。`,
  "人物设定：磨刀人是穿深色工装围裙、戴老花镜的老年亚裔男性，在门内间磨刀；左学徒是穿灰色短袖的年轻男性学徒，在柜台边整理零件；右顾客是穿深棕色皮夹克的中年男性顾客，站在右侧等候。",
  "人物数量硬约束：画面中活的出场人物有且仅有 3 个（磨刀人、左学徒、右顾客），每个角色只出现一次；严禁出现任何其他活人、路人、顾客、旁观者或背景剪影里的额外活人。场景底图里本来就有的义体/人体模型/假人等静物道具不算人物、保持原样。",
  `空间布局与人物就位（严格按以下布局摆放，不得自由发挥）：${layoutBrief}。`,
  `结构化站位（与第1张图标记一一对应）：${layoutToText(layout)}。`,
  "第1张图的环境布局、家具道具、门窗位置、光线色调保持一致，人物放入场景中对应位置，不得移动或删除场景内已有大型物件。",
  "构图要求：中景或更宽，所有人物的相对位置和朝向清晰可辨，至少一个环境参照物可辨识；人物视线不看向镜头，落在互动对象或事件方向。",
  "成品必须是干净的写实画面：不得残留任何站位标记（彩色圆圈、椭圆、长圆条、箭头、虚线框、人名文字、坐标）；禁止文字、字幕、水印、Logo。",
].join("");

let synthResult = null;
let verify = { ok: false, issues: "", feedback: "" };
const maxAttempts = 3;
for (let attempt = 1; attempt <= maxAttempts; attempt++) {
  const feedback = String(verify.feedback || "").trim();
  const prompt = [basePrompt, feedback ? `上一版合成存在的问题（本版必须修正）：${feedback}` : ""]
    .filter(Boolean)
    .join("");
  synthResult = await runImageWorkflow({
    type: "openingFrame",
    prompt,
    inputPath: annotatedPath,
    settings: base,
    label: `仿射映射测试位置图 v${attempt}`,
  });
  console.log(`  第 ${attempt} 版位置图: ${synthResult.path}`);
  verify = await verifyPositionImage({
    settings: base,
    imagePath: synthResult.path,
    layoutBrief,
    layoutChecks,
    sceneImage: null,
    placedRefs: [],
    characters: layout.characters.map((item) => item.name),
  });
  console.log(`  第 ${attempt} 版校验: ${verify.ok ? "通过" : `未通过——${verify.issues}`}`);
  if (verify.ok) break;
}

console.log("\n===== 产物汇总（按顺序对照看）=====");
console.log(`[1] 场景底图:        ${scenePath}`);
console.log(`[2] 标注底图(带名字): ${labeledPath}`);
console.log(`[3] 俯视平面图:       ${floorPlanPath}`);
console.log(`[4] 合成位置图:       ${synthResult.path}`);
console.log(`最终视觉校验: ${verify.ok ? "通过" : `未通过——${verify.issues}`}`);
console.log(`\n俯视坐标描述（运镜规划输入）:\n${layoutToFloorText(layout)}`);
