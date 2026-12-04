// **分镜图（成片版）合成**：白模定构造 + 原环境图定外观 + 角色图定人 → 交给 ComfyUI（Qwen-Image-2.1 图生图）。
//
// 三张图各管一件事（顺序＝喂进去的顺序，**第 1 张是底图，Qwen 的构图以它为准**）：
//   ① 白模分镜图（`scene3d/<场景>/render/<机位>.png`）——**构图/机位/物体位置/人物位置姿态，全按它**；
//   ② 场景环境图（`space.json` 的 `sourceImage`）——**材质/灯光/天气/色调按它**；
//   ③ 出场角色的参考图（`roles.json` 的 `image.file`，只附**本场景真出场的**角色；没图就如实跳过）。
//
// 用法：node tools/previs-storyboard.mjs <jobId> "<场景名>" [机位 id …]   # 不给机位就全出
// 产物：scene3d/<场景>/storyboard/<机位>.png
import fs from "node:fs/promises";
import { loadSettings } from "../lib/settings.js";
import { readState } from "../lib/state.js";
import { runEdit } from "../lib/mediaEdit.js";
import { getSceneRegistry } from "../lib/positions.js";
import { safeName, stateFile } from "../lib/paths.js";

// 三张图的分工（用户 2026-10-15 定稿）：
//   · 第 1 张白模 = **机位**（这台机位拍到什么、每样东西在画面哪儿/多大）；**它就是画布**；
//   · 第 2 张原图 = **场景本体**（摊位/多格悬赏屏/楼/招牌/垃圾桶/雨夜灯光＝场景里的东西，要画进成品）；
//   · 第 3 张起角色图 = 把人换成对应角色。
// **出图提示词不手写**（用户 2026-10-15 骂过两版）：这是**扩散模型**，不吃【第 1 张＝…】【不许混】这种规则条款，
//   也不该由我们猜词——这里只写**一句人话短指令**，交给 ComfyUI 的 MultiImageCaptionEdit 按
//   `Qwen-image2.1 I2I扩写` 这条 rule 反推/扩写成真正的 I2I 提示词（用户自己在 ComfyUI 里跑通的就是这条路）。
//   那条 rule 里写死了"以某张为画布 ⇒ 画布的机位/构图/未指定内容保持不变"——这是手写提示词压不住的东西。
const INSTRUCTION = [
  "图1是同机位的深度图，机位、视角、空间结构与前后关系按图1；",
  "请生成一张新画面：把图2那个雨夜市场的实景按图1的空间结构铺满整个画面",
  "（摊位、多格悬赏屏、楼、招牌、灯光、雨都要，地面与四周按图2延伸，不要留深度图里的黑色空区）；",
  "画面里人物的样子按图3、图4替换成对应角色，位置与图1一致。",
].join("");

const [, , jobId, scene, ...camArgs] = process.argv;
if (!jobId || !scene) {
  console.error('用法：node tools/previs-storyboard.mjs <jobId> "<场景名>" [机位 id …]');
  process.exit(2);
}

const key = safeName(scene, "scene");
const spaceRes = await readState(jobId, `scene3d/${key}/space.json`);
if (!spaceRes.ok) {
  console.error(`[分镜图] 缺 scene3d/${key}/space.json——先跑 tools/previs-run.mjs 出白模分镜图`);
  process.exit(1);
}
const manifest = await readState(jobId, `scene3d/${key}/previs.json`);
const renders = manifest.ok && Array.isArray(manifest.data?.renders) ? manifest.data.renders : [];
if (!renders.length) {
  console.error("[分镜图] previs.json 里没有白模机位图——先跑 tools/previs-run.mjs");
  process.exit(1);
}
const want = camArgs.filter(Boolean);
const targets = want.length ? renders.filter((r) => want.includes(String(r.id))) : renders;
if (!targets.length) {
  console.error(`[分镜图] 没匹配到机位：要的是 ${want.join("/")}，清单里是 ${renders.map((r) => r.id).join("/")}`);
  process.exit(1);
}

// 本场景**真出场**的角色（站位表里有人），逐个去 roles.json 找参考图；没图就如实说、不硬塞。
const reg = await getSceneRegistry(jobId, scene);
const occupants = [...new Set((reg?.slots || []).map((s) => String(s?.occupant || "").trim()).filter(Boolean))];
const rolesRes = await readState(jobId, "roles.json");
const chars = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
const charRefs = [];
for (const name of occupants) {
  const role = chars.find((c) => String(c?.name || "").trim() === name) || null;
  const file = String(role?.image?.file || "").trim();
  if (!file) { console.log(`[分镜图] 角色「${name}」没有参考图 → 跳过（这次合成里那个人只按白模位置摆）`); continue; }
  try { await fs.access(stateFile(jobId, file)); charRefs.push({ rel: file, label: `角色参考图：${name}` }); }
  catch { console.log(`[分镜图] 角色「${name}」的参考图 ${file} 不在 → 跳过`); }
}

const envRel = String(spaceRes.data?.sourceImage || "").trim();
let envOk = false;
if (envRel) { try { await fs.access(stateFile(jobId, envRel)); envOk = true; } catch { envOk = false; } }
if (envRel && !envOk) console.log(`[分镜图] 环境图 ${envRel} 不在 → 这次只按白模出（风格会弱很多）`);

console.log(`[分镜图] 任务=${jobId} 场景=${scene} 机位=${targets.map((t) => t.id).join("/")}`);
console.log(`[分镜图] 环境图：${envOk ? envRel : "（没有）"}；角色图：${charRefs.length ? charRefs.map((r) => r.label).join(" / ") : "（没有）"}`);

const settings = await loadSettings();
let okCount = 0;
for (const r of targets) {
  // 底图（画布）：优先用**同机位的深度图**（前后关系是灰阶，锁机位比"一层平灰"的白模强得多；用户 2026-10-15 提）；
  //   没有深度图就退回白模图（老产物照样能跑）。
  const canvas = r.depth
    ? { rel: r.depth, label: "深度图（底图：机位/构图/前后关系按它）" }
    : { rel: r.rel, label: "白模分镜图（底图：构图/机位/位置按它）" };
  const refs = [canvas];
  if (envOk) refs.push({ rel: envRel, label: "场景环境参考（场景内容/材质/灯光/天气/色调）" });
  refs.push(...charRefs);
  const outRel = `scene3d/${key}/storyboard/${r.id}.png`;
  console.log(`[分镜图] ${r.id} …（底图 ${canvas.rel}${r.depth ? "＝深度图" : "＝白模图"}，共喂 ${refs.length} 张）`);
  const out = await runEdit({ jobId, outRel, prompt: INSTRUCTION, refs, settings, mode: "caption" });
  if (!out.ok) { console.error(`[分镜图] ${r.id} 失败：${out.error}`); continue; }
  okCount += 1;
  console.log(`[分镜图] ${r.id} 完成 → ${outRel}（${(Number(out.bytes) / 1024).toFixed(0)} KB）`);
  // 把**反推出来的、实际出图用的那一段词**打出来（人要能核"到底拿什么词出的图"）。
  if (out.caption) console.log(`[分镜图] ${r.id} 实际出图的提示词：${out.caption}`);
}
console.log(`[分镜图] 共 ${okCount}/${targets.length} 张；产物在 scene3d/${key}/storyboard/`);
if (!okCount) process.exit(1);
