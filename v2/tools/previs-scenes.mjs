// 批量出「场景图」并生成**人工确认闸门**（用户 2026-10-17）。
//
// 它干的事（只在隔离链路里跑，不改工作台流程）：
//   ① 遍历 `scenes.json` 的每个场景 → 用 Qwen 2.1（远端 ComfyUI）按该场景的
//      `visualAnchor / materials / space` 出一张 **45° 俯视场景图**（无人、无水印、无文字）→ `scenes/<key>/scene.png`；
//   ② 落 `scenes-approval.json`（每条：场景名、图路径、状态 pending）；
//   ③ 用 ffmpeg 拼一张 **3×3 九宫格** `scenes-contact-sheet.png`，让人一眼看完；
//   ④ 带 `--approve` 时**不生成图**，只把 pending 置为 approved（模拟人确认，日志如实写）。
//
// 闸门：后续 3D 建模（tools/previs-run.mjs）会读 `scenes-approval.json`；
//   **未 approved 的场景一律拒绝执行**并如实报错——这是"场景图必须人看过"的卡点。
//
// 用法：
//   node tools/previs-scenes.mjs <jobId>                 # 批量出图（已存在 scene.png 的跳过）
//   node tools/previs-scenes.mjs <jobId> --no-generate   # **不出图**：只收用户图/已有图，缺的记 missing（工作台默认）
//   node tools/previs-scenes.mjs <jobId> --all           # 强制重出所有场景（覆盖并重新置为 pending）
//   node tools/previs-scenes.mjs <jobId> --approve       # 把 pending 置为 approved（模拟人确认）
//
// 口径（用户 2026-10-21）：参考图一律由用户提供。工作台调用时默认带 `--no-generate`，
//   没有用户图的场景**如实列进审批表的 missing**，由总控去问用户要图；**不自动生成**。
//   只有用户明确说"你帮我出"时，才由总包传 `generate:true`（不带 --no-generate）。
//
// 说明：ComfyUI **只用远端 3080Ti**（settings.compute.nodes 里启用的 100.114.128.1:8188）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { V2_ROOT, safeName, stateFile } from "../lib/paths.js";
import { loadSettings } from "../lib/settings.js";
import { readState, writeState } from "../lib/state.js";
import { clientForNode } from "../lib/comfy.js";
import { logEvent } from "../lib/log.js";

const IMAGE_TEMPLATE = path.join(V2_ROOT, "templates", "image_qwen_edit.json");
// 图像生成超时：单张 40 分钟（与工作台图片档同口径），排队 240 分钟（与 generation.queueTimeoutMinutes 同口径）。
const IMAGE_TIMEOUT_MS = 40 * 60 * 1000;
const QUEUE_TIMEOUT_MS = 240 * 60 * 1000;
const FFMPEG = path.resolve(V2_ROOT, "..", "server", "bin", "ffmpeg.exe");

function usage() {
  console.error("用法：node tools/previs-scenes.mjs <jobId> [--no-generate] [--all] [--approve]");
}

const argv = process.argv.slice(2);
const jobId = argv[0];
if (!jobId || jobId.startsWith("--")) { usage(); process.exit(2); }
const forceAll = argv.includes("--all");
const approveOnly = argv.includes("--approve");
const noGenerate = argv.includes("--no-generate");
for (const a of argv.slice(1)) {
  if (a !== "--all" && a !== "--approve" && a !== "--no-generate") { console.error(`[场景图] 不认识的参数：${a}`); usage(); process.exit(2); }
}

// 远端地址：只认 settings.compute.nodes 里**启用**的 3080Ti；找不到就如实失败（不偷偷回退到本机）。
function remoteBase(settings) {
  const nodes = Array.isArray(settings?.compute?.nodes) ? settings.compute.nodes : [];
  const hit = nodes.find((n) => n && n.enabled !== false && /100\.114\.128\.1/.test(String(n.baseUrl || "")));
  return String(hit?.baseUrl || "").replace(/\/+$/, "");
}

async function exists(abs) {
  const st = await fs.stat(abs).catch(() => null);
  return Boolean(st && st.isFile() && st.size > 0);
}

// 没有底图时的中性画布（1024×576）：让 Qwen 的 image_1 有画布可依，等价于文生图。
async function ensureBlankCanvas(jobId) {
  const rel = "scenes/_blank-canvas.png";
  const abs = stateFile(jobId, rel);
  if (await exists(abs)) return { rel, abs, created: false };
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await new Promise((resolve, reject) => {
    execFile(FFMPEG, ["-y", "-f", "lavfi", "-i", "color=c=0x808080:s=1024x576:r=1", "-frames:v", "1", abs],
      { timeout: 60000, windowsHide: true }, (error) => (error ? reject(new Error(`生成空白画布失败：${error.message}`)) : resolve()));
  });
  return { rel, abs, created: true };
}

// 场景图提示词：只搬 scene 条目里的事实（space/visualAnchor/materials/lighting/palette），不替它编内容。
function scenePrompt(entry) {
  const line = (label, value) => {
    const text = String(value ?? "").trim();
    return text ? `${label}：${text}` : "";
  };
  const facts = [
    line("空间结构", entry.space),
    line("视觉锚点", entry.visualAnchor),
    line("主导材质", entry.materials),
    line("光照", entry.lighting),
    line("色调", entry.palette),
  ].filter(Boolean).join("\n");
  return [
    "以 <image1> 为原始画布与布局依据：保持它的 45 度俯视机位、地面布局、物体位置与朝向完全不变，只把它重绘成一张干净的写实场景参考图。",
    facts,
    "画面要求：45 度俯视航拍视角，能看全地面布局与每件物体的位置关系；物体之间清晰分明、互不遮挡，结构可辨，适合作为搭建 3D 白模的场景参考图。",
    "严禁出现：任何人物、人影、水印、logo、可读文字/海报文字；不要大面积顶棚遮挡；不要网格、箭头、标注。",
  ].join("\n");
}

// 单张出图：上传底图 → 提交统一模板 → 等排队/生成 → 下载到 scenes/<key>/scene.png。
async function generateSceneImage({ jobId, client, baseUrl, entry, blank }) {
  const key = safeName(entry.name, "scene");
  const relOut = `scenes/${key}/scene.png`;
  const absOut = stateFile(jobId, relOut);
  // 底图优先级：上一轮的 45° 图（image.previs45）→ scenes 表里的 image.file（用户图/旧底图）。
  // 为什么不直接用 image.file 重跑：建模后会把它换成「机位匹配版」（平视），拿平视图再出 45° 会跑偏。
  const baseRel = String(entry?.image?.previs45 || entry?.image?.file || "").trim();
  let baseAbs = baseRel ? stateFile(jobId, baseRel) : "";
  let baseSource = baseRel || "";
  if (!baseAbs || !(await exists(baseAbs))) {
    baseAbs = blank.abs;
    baseSource = blank.rel;
  }
  const startedAt = Date.now();
  const uploaded = await client.uploadImageFile(baseAbs, `previs_scene_${safeName(key, "scene")}_base.png`, "input");

  const workflow = JSON.parse(await fs.readFile(IMAGE_TEMPLATE, "utf8"));
  const loadId = "9100";
  workflow[loadId] = { inputs: { image: uploaded.filename }, class_type: "LoadImage", _meta: { title: "场景底图（45°）" } };
  workflow["4"].inputs["images.image_1"] = [loadId, 0];
  workflow["4"].inputs.prompt = scenePrompt(entry);
  workflow["4"].inputs.negative_prompt = "人物, 人影, 水印, logo, 文字, 模糊, 变形, 网格, 箭头, 标注, 大面积遮挡";
  workflow["4"].inputs.resolution = 1024;
  workflow["5"].inputs.seed = crypto.randomInt(1, 2 ** 48 - 1);
  workflow["5"].inputs.steps = 40;
  workflow["7"].inputs.filename_prefix = `previs_scene_${safeName(jobId, "job")}_${safeName(key, "scene")}`;

  const result = await client.runExclusive(async () => {
    const id = await client.submit(workflow);
    const waited = await client.waitForHistory(id, {
      timeoutMs: IMAGE_TIMEOUT_MS,
      queueTimeoutMs: QUEUE_TIMEOUT_MS,
      onPhase: (p) => {
        if (p?.phase === "pending") console.log(`[场景图]   「${entry.name}」已进入节点队列：排队中…`);
        if (p?.phase === "running") console.log(`[场景图]   「${entry.name}」排队结束、开始生成${p?.queueMs ? `（排队 ${Math.round(p.queueMs / 1000)} 秒）` : ""}…`);
      },
    });
    const images = client.findImages(waited.entry.outputs);
    const file = images.find((f) => f.nodeId === "7") || images[0];
    if (!file) throw new Error("Qwen 2.1 工作流没有返回图片");
    await fs.mkdir(path.dirname(absOut), { recursive: true });
    await client.download(file, absOut);
    return { id, timing: waited.timing };
  });

  const stat = await fs.stat(absOut);
  if (!stat.size) throw new Error(`产物落盘但为空：${relOut}`);
  const elapsedMs = Date.now() - startedAt;
  await logEvent(jobId, {
    type: "previs_scenes", phase: "image-done", scene: entry.name, key, baseUrl,
    base: baseSource, image: relOut, bytes: stat.size, promptId: result.id,
    queueMs: result.timing?.queueMs ?? 0, generationMs: result.timing?.generationMs ?? 0,
    totalMs: result.timing?.totalMs ?? elapsedMs,
  });
  console.log(`[场景图]   「${entry.name}」→ ${relOut}（${(stat.size / 1024 / 1024).toFixed(2)} MB；排队 ${Math.round((result.timing?.queueMs || 0) / 1000)} 秒 / 生成 ${Math.round((result.timing?.generationMs || 0) / 1000)} 秒）`);
  return {
    ok: true, rel: relOut, abs: absOut, base: baseSource, bytes: stat.size,
    queueMs: result.timing?.queueMs || 0, generationMs: result.timing?.generationMs || 0,
    totalMs: result.timing?.totalMs || elapsedMs,
  };
}

// 3×3 九宫格拼图：每格 640×360；只放有图的格子，空格保持深灰底。
async function makeContactSheet(jobId, entries) {
  const list = entries.filter((e) => e?.image && e?.abs);
  if (!list.length) return { ok: false, error: "没有可拼的图（本批一张都没出）" };
  const relOut = "scenes-contact-sheet.png";
  const absOut = stateFile(jobId, relOut);
  const run = (args) => new Promise((resolve, reject) => {
    execFile(FFMPEG, args, { timeout: 120000, maxBuffer: 16 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => (error ? reject(Object.assign(error, { stderr })) : resolve({ stdout, stderr })));
  });
  const withText = (text) => [
    "scale=600:320:force_original_aspect_ratio=decrease",
    "pad=640:360:(ow-iw)/2:(oh-ih)/2:color=0x1a1a1a",
    `drawtext=fontfile='C\\:/Windows/Fonts/msyh.ttc':text='${String(text).replace(/[:'\\]/g, " ")}':x=12:y=12:fontsize=22:fontcolor=0xdddddd`,
  ].join(",");
  const build = (useText) => {
    const args = ["-y", "-f", "lavfi", "-i", "color=c=0x101010:s=1920x1080:r=1"];
    for (const item of list) args.push("-i", item.abs);
    const parts = [];
    list.forEach((item, i) => {
      const label = `${i + 1}. ${item.name}`;
      parts.push(`[${i + 1}:v]${useText ? withText(label) : "scale=600:320:force_original_aspect_ratio=decrease,pad=640:360:(ow-iw)/2:(oh-ih)/2:color=0x1a1a1a"}[g${i}]`);
    });
    let last = "0:v";
    list.forEach((item, i) => {
      const x = (i % 3) * 640;
      const y = Math.floor(i / 3) * 360;
      parts.push(`[${last}][g${i}]overlay=${x}:${y}[o${i}]`);
      last = `o${i}`;
    });
    args.push("-filter_complex", parts.join(";"), "-map", `[${last}]`, "-frames:v", "1", absOut);
    return args;
  };
  let lastError = "";
  for (const useText of [true, false]) {
    try {
      await run(build(useText));
      const st = await fs.stat(absOut);
      if (!st.size) throw new Error("拼图为空文件");
      await logEvent(jobId, { type: "previs_scenes", phase: "contact-sheet", file: relOut, bytes: st.size, labels: useText });
      return { ok: true, rel: relOut, abs: absOut, bytes: st.size, labels: useText };
    } catch (error) {
      lastError = String(error?.stderr || error?.message || error).slice(-600);
      if (useText) console.log("[场景图] 带标签拼图失败，改为不写字再试一次…");
    }
  }
  return { ok: false, error: `拼图失败：${lastError}` };
}

// 读/写审批表：已有 approved 的条目保持 approved（重跑不倒退）；新图或 --all 重出的置回 pending。
async function readApproval(jobId) {
  const res = await readState(jobId, "scenes-approval.json");
  return res.ok && res.data && typeof res.data === "object" ? res.data : null;
}

const settings = await loadSettings();
const baseUrl = remoteBase(settings);
// --no-generate 时不会调 ComfyUI：没有远端节点也照常收图/出审批表（不再因节点不可用而整步失败）。
if (!baseUrl && !noGenerate) {
  console.error("[场景图] settings.compute.nodes 里没有启用的远端 3080Ti（100.114.128.1:8188）——本脚本按要求**只用远端**，已停。");
  process.exit(1);
}

const scenesRes = await readState(jobId, "scenes.json");
if (!scenesRes.ok) {
  console.error(`[场景图] 读不到 scenes.json：${scenesRes.error}`);
  process.exit(1);
}
const scenes = Array.isArray(scenesRes.data?.scenes) ? scenesRes.data.scenes : [];
if (!scenes.length) {
  console.error("[场景图] scenes.json 里没有场景。");
  process.exit(1);
}

if (approveOnly) {
  const doc = (await readApproval(jobId)) || { job: jobId, at: new Date().toISOString(), scenes: [] };
  const list = Array.isArray(doc.scenes) ? doc.scenes : [];
  let changed = 0;
  for (const item of list) {
    if (String(item?.status || "") !== "approved") {
      item.status = "approved";
      item.approvedAt = new Date().toISOString();
      item.approvedBy = "--approve（模拟人确认）";
      changed += 1;
      console.log(`[场景图] 「${item.name}」pending → approved（由 --approve 置为 approved）`);
    }
  }
  doc.at = new Date().toISOString();
  doc.approvedAt = changed ? new Date().toISOString() : (doc.approvedAt || "");
  await writeState(jobId, "scenes-approval.json", doc);
  await logEvent(jobId, { type: "previs_scenes", phase: "approve", changed, total: list.length, by: "--approve（模拟人确认）" });
  console.log(`[场景图] 审批表 → scenes-approval.json（本次 approved ${changed} 条 / 共 ${list.length} 条；由 --approve 置为 approved）`);
  process.exit(0);
}

console.log(`[场景图] 任务=${jobId} 场景=${scenes.length} 个 远端=${baseUrl || "(不出图)"}${forceAll ? " --all（强制重出）" : ""}${noGenerate ? " --no-generate（只收用户图，不自动出图）" : ""}`);
const client = noGenerate ? null : clientForNode({ baseUrl, maxConcurrency: 1 }, { timeoutMs: 30000 });
const blank = noGenerate ? { rel: "", abs: "", created: false } : await ensureBlankCanvas(jobId);
if (blank.created) console.log(`[场景图] 已生成中性画布备用：${blank.rel}（场景没有底图时用）`);

const old = await readApproval(jobId);
const oldMap = new Map((Array.isArray(old?.scenes) ? old.scenes : []).map((x) => [String(x?.name || ""), x]));
const results = [];
let failed = 0;
for (const entry of scenes) {
  const name = String(entry?.name || "").trim();
  if (!name) { console.log("[场景图] ⚠ 跳过一条没有 name 的场景条目"); continue; }
  const key = safeName(name, "scene");
  const relOut = `scenes/${key}/scene.png`;
  const absOut = stateFile(jobId, relOut);
  const prev = oldMap.get(name);
  // 用户已经给了这个场景的图 → **不再跑 45° 重绘**（用户 2026-10-17：给过的场景不要重复出图）。
  //   直接以用户图为建模参考（previsSpace 本来就优先看 scenes.json 的 image.file），审批表记为 approved。
  const userImage = String(entry?.image?.file || "").trim();
  const isUserImage = String(entry?.image?.source || "") === "user" && Boolean(userImage);
  if (isUserImage && (!forceAll || noGenerate)) {
    const absUser = stateFile(jobId, userImage);
    if (await exists(absUser)) {
      console.log(`[场景图] 「${name}」用用户给的场景图，跳过 45° 重绘：${userImage}`);
      results.push({ name, key, image: userImage, abs: absUser, status: "approved", base: userImage, source: "user", skipped: true });
      continue;
    }
  }
  const has = await exists(absOut);
  if (has && (!forceAll || noGenerate)) {
    console.log(`[场景图] 「${name}」已有 ${relOut}，跳过（--all 可强制重出）`);
    results.push({ name, key, image: relOut, abs: absOut, status: prev?.status === "approved" ? "approved" : "pending", base: prev?.base || "", skipped: true });
    continue;
  }
  // **总控/程序自己出过的场景图也算"有图"**（用户 2026-11-19 实障）：她按用户授权用 call_media 出了
  //   `images/scene-<名>.png`，但旧代码只认 `source:"user"` → 审批表一直记 missing → 白模一直等图，
  //   于是"有时候问、有时候不问、出了图也没用"。现在：只要文件真在盘上，就按"已有图、待人工确认"收下
  //   （不自动 approve：场景图仍要走确认卡；同一张图之前已 approved 的保持 approved）。
  {
    // ① scenes.json 里登记的图（用户图或程序出的图）；② 兜底：表没回写、但约定路径上已经有图
    //    （`call_media(kind:image, type:scene)` 的产物 `images/scene-<名>.png`，与 lib/paths.genImageRel 同一口径）。
    const genRel = `images/scene-${safeName(name, "scene")}.png`;
    const listed = String(entry?.image?.file || "").trim();
    const anyRel = listed || (await exists(stateFile(jobId, genRel)) ? genRel : "");
    const absAny = anyRel ? stateFile(jobId, anyRel) : "";
    if (absAny && await exists(absAny) && (!forceAll || noGenerate)) {
      const sameAsPrev = Boolean(prev && String(prev.image || "") === anyRel);
      console.log(`[场景图] 「${name}」已有场景图 ${anyRel}（来源=${String(entry?.image?.source || "generated") || "generated"}），跳过重出`);
      results.push({
        name, key, image: anyRel, abs: absAny,
        status: sameAsPrev && prev?.status === "approved" ? "approved" : "pending",
        base: anyRel,
        source: String(entry?.image?.source || "generated") || "generated",
        skipped: true,
      });
      continue;
    }
  }
  // 不出图模式：没有用户图/已有图 → 如实记 missing（交给总控去问用户要图），绝不自己生成。
  if (noGenerate) {
    console.log(`[场景图] 「${name}」没有用户提供的场景图 → 记 missing（按口径不自动出图）`);
    await logEvent(jobId, { type: "previs_scenes", phase: "missing-user-image", scene: name });
    results.push({
      name, key, image: "", abs: "", status: "pending", base: "", missing: true,
      error: "没有用户提供的场景图（按用户口径不自动出图）",
    });
    continue;
  }
  console.log(`[场景图] ① 出图：「${name}」（底图=${String(entry?.image?.file || "").trim() || "无→中性画布"}）…`);
  try {
    const r = await generateSceneImage({ jobId, client, baseUrl, entry, blank });
    results.push({ name, key, image: r.rel, abs: r.abs, status: "pending", base: r.base, generatedAt: new Date().toISOString(), bytes: r.bytes, queueMs: r.queueMs, generationMs: r.generationMs, totalMs: r.totalMs });
  } catch (error) {
    failed += 1;
    const message = String(error?.message || error);
    console.error(`[场景图] ✗ 「${name}」失败：${message}`);
    await logEvent(jobId, { type: "previs_scenes", phase: "image-fail", scene: name, baseUrl, error: message });
    // 失败的条目也如实记进审批表（状态 pending、图路径为空）——不许假装有图。
    results.push({ name, key, image: "", abs: "", status: "pending", base: String(entry?.image?.file || "").trim(), error: message });
  }
}

// 审批表：只写真实存在的图；失败条目保留 status=pending + error。
const approval = {
  job: jobId,
  at: new Date().toISOString(),
  note: "场景图人工确认表：status=approved 才允许进入 3D 建模（gate 在 tools/previs-run.mjs）。",
  contactSheet: "scenes-contact-sheet.png",
  scenes: results.map((r) => ({
    name: r.name,
    key: r.key,
    image: r.image,
    status: r.status,
    ...(r.base ? { baseImage: r.base } : {}),
    ...(r.generatedAt ? { generatedAt: r.generatedAt } : {}),
    ...(r.error ? { error: r.error } : {}),
    ...(r.missing ? { missing: true } : {}),
    ...(r.source ? { source: r.source } : {}),
    ...(r.skipped ? { skipped: true } : {}),
    ...(r.status === "approved" ? { approvedAt: oldMap.get(r.name)?.approvedAt || "", approvedBy: oldMap.get(r.name)?.approvedBy || "" } : { approvedAt: "", approvedBy: "" }),
    ...(r.source === "user" ? { approvedAt: new Date().toISOString(), approvedBy: "user-image（用户已给图，自动通过）" } : {}),
  })),
};
await writeState(jobId, "scenes-approval.json", approval);
console.log(`[场景图] ② 审批表 → scenes-approval.json（${approval.scenes.filter((x) => x.image).length} 条有图 / ${approval.scenes.length} 条）`);

// 拼图只放真实存在的图。
const sheet = await makeContactSheet(jobId, results.filter((r) => r.abs));
if (sheet.ok) {
  console.log(`[场景图] ③ 九宫格拼图 → ${sheet.rel}（${(sheet.bytes / 1024).toFixed(0)} KB${sheet.labels ? "，带场景名标签" : ""}）`);
} else {
  console.error(`[场景图] ③ 九宫格拼图失败：${sheet.error}`);
}
await writeState(jobId, "scenes-approval.json", { ...approval, contactSheet: sheet.ok ? sheet.rel : "" });

if (failed) {
  console.error(`[场景图] 完成：成功 ${results.length - failed} 个 / 失败 ${failed} 个（失败原因见上）`);
  process.exit(1);
}
const generatedCount = results.filter((r) => !r.skipped && !r.missing).length;
const userReusedCount = results.filter((r) => r.source === "user").length;
const missingCount = results.filter((r) => r.missing).length;
const pendingCount = results.filter((r) => r.status === "pending").length;
console.log(`[场景图] 完成：${results.length} 个场景（新出 ${generatedCount}、用户图复用 ${userReusedCount}、缺用户图 ${missingCount}、待确认 ${pendingCount}）——${missingCount ? "缺图的场景请让用户补图（未出不自动生成）" : (pendingCount ? "请人看拼图/单图后跑 `--approve`（未 approved 时建模会被拒）" : "全部已确认，可直接建模")}。`);
process.exit(0);
