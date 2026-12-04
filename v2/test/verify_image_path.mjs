// 「生成图路径口径」回归（真事故 job-097ea4，用户 2026-10-12 报障）：
//   症状①：场景「分租楼窄巷（岔路口）」的图**一直加载不出来**；
//   症状②：改图/重出之后界面**还是旧图**（"改图改不动"）。
// 根因：
//   ① **两套名字→文件名映射**——落盘用 safeName（全角括号 → `_`），闸门卡/场景表却拿**原始名**拼路径
//      （`images/scene-分租楼窄巷（岔路口）.png`）→ 与真实文件 `…_岔路口_.png` 对不上 → /media 404。
//   ② **缓存钥匙**——图是**覆盖重出**（同名同路径、内容变了），客户端按 URL 缓存 → 永远显示旧图。
// 两道锁（本测试）：
//   ① 唯一口径：生成图路径只能由 paths.genImageRel/genImageId 产出；lib/ 不许再有"拿原始名裸拼"。
//   ② 旧卡片宽容：读取端精确路径不存在时，按**逐段 safeName** 兜底（修历史上已写坏的数据）。
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { genImageRel, genImageId, safeNameRelPath } from "../lib/paths.js";
import { resolveExistingFile } from "../lib/mediaRoutes.js";

const LIB_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "lib");
let pass = 0; let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ✅ ${name}`); } else { fail += 1; console.log(`  ❌ ${name}${detail ? `  —— ${detail}` : ""}`); }
};

const NAME = "分租楼窄巷（岔路口）";

console.log("① 唯一口径：safeName 化的落盘路径");
check("genImageRel 把全角括号换成下划线", genImageRel("scene", NAME) === "images/scene-分租楼窄巷_岔路口_.png", genImageRel("scene", NAME));
check("genImageRel 空格也安全（空格 → _）", genImageRel("scene", "老桥 断桥洞下") === "images/scene-老桥_断桥洞下.png", genImageRel("scene", "老桥 断桥洞下"));
check("genImageId 与 genImageRel 同源", genImageRel("character", "高个赏金猎人") === `images/${genImageId("character", "高个赏金猎人")}.png`);
check("safeNameRelPath（闸门卡旧路径）与 genImageRel 同一口径",
  safeNameRelPath(`images/scene-${NAME}.png`) === genImageRel("scene", NAME), safeNameRelPath(`images/scene-${NAME}.png`));

console.log("② 无漂移：lib/ 里不许再「拿原始名裸拼」生成图路径");
const files = (await fs.readdir(LIB_DIR)).filter((f) => f.endsWith(".js"));
const bad = [];
for (const f of files) {
  if (f === "paths.js") continue; // 唯一口径在这，允许拼
  const src = await fs.readFile(path.join(LIB_DIR, f), "utf8");
  if (/images\/scene-\$\{/.test(src)) bad.push(`${f}（images/scene-\${…}）`);
  if (/`images\/\$\{[A-Za-z.]+\}-\$\{/.test(src)) bad.push(`${f}（images/\${type}-\${…}）`);
}
check("lib/ 无裸拼生成图路径（只有 paths.js 定义口径）", bad.length === 0, bad.join("、"));

console.log("③ 旧卡片宽容：精确路径不存在 → 按逐段 safeName 兜底读到");
const tmp = await fs.mkdtemp(path.join(os.tmpdir(), "v2-imgpath-"));
try {
  await fs.mkdir(path.join(tmp, "images"), { recursive: true });
  const real = path.join(tmp, "images", "scene-分租楼窄巷_岔路口_.png");
  await fs.writeFile(real, "x");
  const exact = await resolveExistingFile(tmp, "images/scene-分租楼窄巷_岔路口_.png");
  check("精确路径命中（alt=false）", exact.abs === real && exact.alt === false, JSON.stringify(exact));
  const fb = await resolveExistingFile(tmp, `images/scene-${NAME}.png`);
  check("旧卡片路径（全角括号）→ 兜底命中真实文件（alt=true）", fb.abs === real && fb.alt === true, JSON.stringify(fb));
  const miss = await resolveExistingFile(tmp, `images/scene-${NAME}.jpg`);
  check("两种都不存在 → 如实返回空（不造路径）", miss.abs === "", JSON.stringify(miss));
  const esc = await resolveExistingFile(tmp, "../../../etc/passwd");
  check("兜底也不许越界（根目录外一律拒绝）", esc.abs === "", JSON.stringify(esc));
} finally {
  await fs.rm(tmp, { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 生成图路径口径：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
