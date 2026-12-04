// 3D 预演流水线（工作台侧）——把 tools/ 下的 CLI 串成总控可调用的工具。
//
// 用户 2026-10-17 的流程（2026-10-21 补：**不做全量前置，谁先用谁先建**）：
//   ① `run_previs_scenes`：**只收**场景图（用户给的直接当建模参考；缺图走 ask_user）→ **人工确认**
//   ② **按段推进顺序**逐场景建模（多轮打磨 + 质控 → 人审）→ 白模图；本段场景建完就出本段，
//      其它场景后台继续建（Blender 在本地、出片在 ComfyUI 节点，两条线互不等待）
//   ③ 逐段排镜头（多方案 → 互评 → 拍板）→ 3D 预演视频
//   ④ 写出片提示词（四段分工）→ call_media 出片
//
// 口径：
//   · 程序只搬结构：调已有 CLI / lib，不替 agent 判断内容；CLI 的失败原样带回。
//   · 场景图确认的**唯一真源**仍是 `scenes-approval.json`（tools/previs-run.mjs 的闸门）；
//     工作台的 `previs_scenes` 闸门被用户通过后，本模块负责把它**同步**成 approved（见 syncApprovalFromGate）。
//   · **场景图两版**（用户 2026-10-17）：`scenes/<场景>/scene.png`＝45° 俯视图，**只给建模**；
//     `images/scene-<场景>-cam<机位>.png`＝机位匹配版，**给视频模型当环境参考**（建模后从白模渲染图生成）。
//     不用 45° 图代替机位匹配版（否则俯视视角会渗进成片）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { V2_ROOT, DATA_DIR, safeName, stateFile, genSceneCamRel, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, writeState } from "./state.js";
import { logEvent } from "./log.js";
import { clientForNode } from "./comfy.js";
import { getSceneRegistry, saveSceneRegistry } from "./positions.js";
import { runPrevisShots as runShotsLib } from "./previsShots.js";
import { runPrevisVideoPrompt, PREVIS_VIDEO_AGENT } from "./previsVideo.js";
import { runPrevisQc } from "./previsQc.js";
import { withStepLock } from "./stepLock.js";
import { raiseGate } from "./gates.js";
import { listUserRefFacts } from "./userRefFacts.js";
import { loadJobSettings } from "./jobSettings.js";
import { resolveTemplatesDir } from "./mediaCore.js";
import { describeLayout, PREVIS_SPEC_VERSION } from "./previs/blenderLocal.js";
// 所有会起 Blender 的子进程（白模渲染工具 previs-run.mjs 等）都走同一道本机闸门（用户 2026-11-12）。
import { withBlenderSlot } from "./localGpu.js";
// 取消任务要**立刻停**（用户 2026-10-26）：建模/场景子进程统一走 runChild（杀进程树）。
import { runChild } from "./jobCancel.js";

const SCENES_SCRIPT = path.join(V2_ROOT, "tools", "previs-scenes.mjs");
const RUN_SCRIPT = path.join(V2_ROOT, "tools", "previs-run.mjs");

// 同场景建模提交单飞（用户 2026-11-11）：并发两次调用只允许一个走到 startTask；
// 后到的排队等前一个提交完，再 findTask 时就能看到 running，直接复用。
const MODEL_SUBMIT_QUEUE = new Map();
async function acquireModelSubmit(key) {
  const prev = MODEL_SUBMIT_QUEUE.get(key) || Promise.resolve();
  let release = () => {};
  const current = new Promise((r) => { release = r; });
  MODEL_SUBMIT_QUEUE.set(key, prev.then(() => current));
  await prev;
  return () => release();
}
const IMAGE_TEMPLATE_FILE = "image_qwen_edit.json";

// 子进程也挂本任务的取消信号（用户 2026-10-26）：取消任务＝立刻杀进程树，不再"日志说停了、底下还在建模"。
function runNode(jobId, script, args, { timeoutMs = 60 * 60 * 1000 } = {}) {
  return runChild(jobId, process.execPath, [script, ...args], {
    timeout: timeoutMs,
    maxBuffer: 64 * 1024 * 1024,
    env: { ...process.env, V2_DATA_DIR: DATA_DIR },
  }).then(
    ({ out, err }) => ({ ok: true, code: 0, stdout: String(out || ""), stderr: String(err || ""), error: "" }),
    (error) => ({
      ok: false, code: error?.code ?? 0,
      stdout: String(error?.out || ""), stderr: String(error?.err || ""),
      error: String(error?.message || error),
    }),
  );
}

const tail = (text, n = 1200) => String(text || "").slice(-n);

async function fileSize(abs) {
  const st = await fs.stat(abs).catch(() => null);
  return st && st.isFile() ? st.size : 0;
}

// 读场景表（只认 scenes 数组）。
async function readScenes(jobId) {
  const res = await readState(jobId, "scenes.json");
  return { ok: res.ok, data: res.ok && res.data && typeof res.data === "object" ? res.data : { scenes: [] }, error: res.error };
}

// 场景图确认 → scenes-approval.json（**唯一真源**）已有 approved 就直接放行；
//   只有在审批表还没 approved 时，才去 gates.json 找用户点过的确认卡并同步进来。
// 为什么必须先看审批表（2026-10-21 实障 job-39d6bf）：用户在画布上直接上传/确认了图，审批表已 approved，
//   但 gates.json 里没有这张卡（本来就没生成过卡）→ 建模被判"闸门没通过"，连续空转 6 轮停下。
async function syncApprovalFromGate(jobId, scene) {
  const approvalRes = await readState(jobId, "scenes-approval.json");
  if (!approvalRes.ok) return { ok: false, error: "没有 scenes-approval.json——先跑 run_previs_scenes 收场景图" };
  const doc = approvalRes.data && typeof approvalRes.data === "object" ? approvalRes.data : { scenes: [] };
  const list = Array.isArray(doc.scenes) ? doc.scenes : [];
  const row = list.find((x) => String(x?.name ?? "").trim() === String(scene).trim());
  if (!row) return { ok: false, error: `场景「${scene}」不在 scenes-approval.json 里` };
  // 审批表已经是 approved（用户在画布/确认卡上点过）→ 直接可建模，不再要求 gates.json 里也有卡。
  if (String(row.status) === "approved" && String(row.image || "").trim()) return { ok: true, changed: false, source: "approval" };

  const gatesRes = await readState(jobId, "gates.json");
  const gates = gatesRes.ok && Array.isArray(gatesRes.data?.gates) ? gatesRes.data.gates : [];
  const approved = gates.some((g) => ["previs_scenes", "scene_image"].includes(String(g?.step))
    && (String(g?.status) === "approved")
    && (!g?.scope || String(g.scope) === "全部场景" || String(g.scope) === String(scene)));
  if (!approved) return { ok: false, error: `场景图还没有确认（scenes-approval.json 里「${scene}」不是 approved，gates.json 里也没有 approved 的确认卡）——请先在产物集上确认这张图` };

  row.status = "approved";
  row.approvedAt = new Date().toISOString();
  row.approvedBy = "工作台 scene_image 闸门";
  doc.at = new Date().toISOString();
  await writeState(jobId, "scenes-approval.json", doc);
  await logEvent(jobId, { type: "previs", phase: "approval-sync", scene, by: "工作台 scene_image 闸门" });
  return { ok: true, changed: true, source: "gate" };
}

// ① 批量处理场景图 + 人工确认表 + 九宫格。
//    **默认不出图**（用户 2026-10-21：参考图一律由用户提供）：只用用户已给的场景图/已有 45° 图，
//    缺图的场景进 `missing`，由总控去问用户要图。只有用户明确说"你帮我出"时才传 `generate:true`。
export async function runPrevisScenesTool(args = {}, ctx = {}) {
  const jobId = ctx.jobId;
  const allowGenerate = args.generate === true;
  const forceAll = args.all === true || args.forceAll === true;
  const argv = [jobId];
  if (forceAll) argv.push("--all");
  if (!allowGenerate) argv.push("--no-generate");
  const run = await runNode(jobId, SCENES_SCRIPT, argv, { timeoutMs: 6 * 60 * 60 * 1000 });
  if (!run.ok) {
    await logEvent(jobId, { type: "previs", phase: "scenes-fail", error: run.error, stderrTail: tail(run.stderr) });
    return { ok: false, tool: "run_previs_scenes", error: `场景图处理失败：${run.error}`, stderrTail: tail(run.stderr), stdoutTail: tail(run.stdout) };
  }

  const approvalRes = await readState(jobId, "scenes-approval.json");
  const doc = approvalRes.ok && approvalRes.data && typeof approvalRes.data === "object" ? approvalRes.data : { scenes: [] };
  const rows = Array.isArray(doc.scenes) ? doc.scenes : [];
  const scenesRes = await readScenes(jobId);
  const sceneDoc = scenesRes.ok ? scenesRes.data : { scenes: [] };
  const sceneList = Array.isArray(sceneDoc.scenes) ? sceneDoc.scenes : [];

  // 45° 图**只给建模**（scenes-approval.json 里的 scenes/<key>/scene.png）；
  //   **不要**覆盖工作台的 `images/scene-<名>.png`——那张是给出片用的场景图。
  //   出片用的「机位匹配版」在建模后用 run_previs_scene_cam 从白模渲染图生成（见下）。
  const updated = [];
  const warnings = [];
  for (const row of rows) {
    const name = String(row?.name || "").trim();
    const imageRel = String(row?.image || "").trim();
    if (!name || !imageRel) continue;
    const imageAbs = stateFile(jobId, imageRel);
    if (!(await fileSize(imageAbs))) { warnings.push(`场景「${name}」的图不在或为空：${imageRel}`); continue; }
    const entry = sceneList.find((s) => String(s?.name ?? "").trim() === name);
    if (!entry) { warnings.push(`场景「${name}」不在 scenes.json 里（只生成了图）`); continue; }
    // 用户给的场景图 / **总控自己出过的场景图**：都**不写 previs45**（它不是 45° 图）——建模直接用这张图。
    const isSceneImage = String(entry?.image?.file || "").trim() === imageRel;
    if (String(row?.source || "") !== "user" && !isSceneImage) {
      entry.image = { ...(entry.image || {}), previs45: imageRel };
      updated.push({ name, previs45: imageRel });
    }
  }
  if (updated.length) {
    await writeState(jobId, "scenes.json", sceneDoc);
  }

  // 确认卡只给「需要人看一眼的东西」：**用户自己给的场景图不建卡**（用户 2026-10-21：
  //   这个弹窗应该是"找我要图"，不是让我确认自己的图）。只有自动生成的图才建卡等确认。
  //   缺图的场景不建卡（走 missing → ask_user 要图）；全都不缺就不弹任何东西，直接去建模。
  const review = rows.filter((r) => {
    const image = String(r?.image || "").trim();
    if (!image) return false;
    if (String(r?.source || "") === "user") return false;
    return String(r?.status || "") !== "approved";
  });
  const artifacts = review.map((r) => ({
    kind: "image", path: String(r.image), scene: String(r.name || ""),
  }));
  if (review.length && doc.contactSheet) artifacts.push({ kind: "image", path: String(doc.contactSheet), note: "场景图九宫格" });

  // 缺用户图的场景：如实列出（不自动出图，等用户补图）。
  const missing = rows.filter((r) => !String(r?.image || "").trim()).map((r) => ({
    name: String(r?.name || ""),
    reason: String(r?.error || "没有用户提供的场景图"),
  }));

  await logEvent(jobId, {
    type: "previs", phase: "scenes-done", scenes: rows.length, images: artifacts.length,
    updated: updated.map((u) => u.name), warnings, missing: missing.map((m) => m.name),
  });
  return {
    ok: true,
    tool: "run_previs_scenes",
    scenes: rows.map((r) => ({ name: r.name, image: r.image, status: r.status, source: r.source || "", error: r.error || "" })),
    contactSheet: doc.contactSheet || "",
    canonical: updated,
    warnings,
    missing,
    artifacts,
    summary: (() => {
      const gen = rows.filter((r) => !r.skipped && r.source !== "user" && String(r.image || "").trim()).length;
      const user = rows.filter((r) => r.source === "user").length;
      const pending = rows.filter((r) => r.status === "pending").length;
      if (missing.length) {
        return `场景图：用户图复用 ${user} 个，还有 ${missing.length} 个场景没有用户提供的图（${missing.map((m) => m.name).join("、")}）——`
          + `按用户口径**不自动出图**：用 ask_user 一次说清这几张要什么样的图、用在哪，等用户上传后再跑本步`;
      }
      return `场景图处理完成：${allowGenerate ? `新出 ${gen} 张 45° 图、` : ""}用户图复用 ${user} 个、待确认 ${pending} 条——${pending ? "请人工确认后再建模" : "全部已确认，可直接建模"}`;
    })(),
  };
}

// ② 机位匹配版场景图：从白模渲染图 `<render>/<机位>.png` 出一张写实场景图，**给视频模型当环境参考**。
//    为什么不在出 45° 图时一起做：机位是建模后才定的；45° 图只给建模，不能拿来出片（俯视会渗进成片）。
function remoteImageNode(settings) {
  const nodes = Array.isArray(settings?.compute?.nodes) ? settings.compute.nodes : [];
  return nodes.find((n) => n && n.enabled !== false && /100\.114\.128\.1/.test(String(n.baseUrl || ""))) || null;
}

function establishingCamera(cameras, wanted) {
  const list = Array.isArray(cameras) ? cameras.filter((c) => c && c.id) : [];
  if (wanted) return list.find((c) => String(c.id) === String(wanted)) || null;
  return list.find((c) => /^cam-A$/i.test(String(c.id)))
    || list.find((c) => /全景|远景|establish/i.test(String(c.desc || "")))
    || list.slice().sort((a, b) => (Number(a.lens) || 50) - (Number(b.lens) || 50))[0]
    || null;
}

function cameraScenePrompt(entry) {
  const line = (label, value) => {
    const text = String(value ?? "").trim();
    return text ? `${label}：${text}` : "";
  };
  const facts = [
    line("空间结构", entry?.space),
    line("视觉锚点", entry?.visualAnchor),
    line("主导材质", entry?.materials),
    line("光照", entry?.lighting),
    line("色调", entry?.palette),
  ].filter(Boolean).join("\n");
  return [
    "以 <image1> 为原始画布与空间布局依据：保持它的机位高度、视角、地面布局、物体位置与朝向完全不变，只把它重绘成一张干净的写实场景参考图。",
    facts,
    "画面要求：平视/机位视角，空间结构、物体位置关系与 <image1> 一致；不要俯视航拍；材质与光照按上面的场景事实写实呈现；画面里没有人。",
    "严禁出现：任何人物、人影、水印、logo、可读文字/海报文字；不要网格、箭头、标注。",
  ].join("\n");
}

// —— 全局场景库（跨任务复用白模，用户 2026-10-21）——
// 键＝**参考图内容哈希 + 用户备注**（2026-11-11 起不再带场景名、不把自己产出的 space/layout 算进键）：
//   同一张图 → 同一份白模；换名字不再各建一份；换了图/备注就自然不复用（不拿旧模硬套新图）。
// 只存白模相关文件（space/_spec/previs/inventory/layout/render/blend + 该场景的机位注册表），不存会话与轮次归档。
const SCENE_CACHE_ROOT = path.join(DATA_DIR, "_scene3d");
// layout.json 也要一起搬：缺了它，恢复后的空间没有布局，下一次又会判过期重建。
const CACHE_FILES = ["space.json", "layout.json", "_spec.json", "previs.json", "inventory.json"];
// **缓存口径版本**（2026-10-29）：白模/机位的程序口径变了就 +1 → 旧缓存**不再复用**（整场按新口径重建）。
//   v1 隐式（没有 cache.json）：地面/天花可能被长轴校正转反、cam-ref 可能被抬到顶或压到 1.2m。
//   v2：房间框架对账 + 货架端柱按 rotZ 旋转 + 机位夹在房间内且保持模型给的高度。
//   v3（2026-10-30）：墙上门洞的 x 改按"世界沿墙偏移"折算（门左右不再反）；row 配方的挂物随 rotZ 排布
//      （沿纵深的货架不再把 14 个挂物横穿房间）。
const CACHE_VERSION = 3;

async function sceneCacheKey(jobId, scene) {
  const scenesRes = await readState(jobId, "scenes.json").catch(() => ({ ok: false }));
  const entry = scenesRes.ok && Array.isArray(scenesRes.data?.scenes)
    ? scenesRes.data.scenes.find((s) => String(s?.name ?? "").trim() === scene) : null;
  const rel = String(entry?.image?.file || "").trim();
  if (!rel) return "";
  // 主图 + 所有补充局部特写一起进哈希：换了任何一张都算"另一个场景"，不复用旧白模。
  const rels = [
    rel,
    ...(Array.isArray(entry?.image?.extraFiles) ? entry.image.extraFiles.map((x) => String(x?.file || "").trim()).filter(Boolean) : []),
  ];
  try {
    const hash = crypto.createHash("sha1");
    let any = false;
    for (const r of rels) {
      const buf = await fs.readFile(stateFile(jobId, r)).catch(() => null);
      if (!buf) continue;
      any = true;
      hash.update(buf);
    }
    // **缓存键只取输入，不取自己产出的 space/layout**（用户 2026-11-11 定）：
    //   以前把 space/layout 也算进哈希 → 每建一次键就变，永远 miss，同一场景重复建 10+ 次。
    //   现在：参考图（主图+局部特写）内容 + 用户备注；space/layout 只作为产物。
    // **也不再带场景名前缀**：同一张图不管叫「停尸间」还是「停尸场拆解间」，都命中同一份白模，
    //   从根上避免模型给同一场景另起名字、绕开复用。用户备注不同才算不同场景。
    if (!any) return "";
    // **用户备注也要进哈希**（用户 2026-10-23）：备注会改变布局（例「停尸床 3列×3层=9；进深≥16m」）——
    //   只按图哈希会让"同一张图 + 改了备注"仍然命中旧缓存，把刚重做的空间**覆盖回旧白模**（实测发生）。
    try {
      const { refs } = await listUserRefFacts(jobId);
      const name = String(scene || "").trim();
      const notes = (refs || []).filter((r) => String(r.kind || "") === "scene" && String(r.note || "").trim()
        && (String(r.name || "").includes(name) || name.includes(String(r.name || ""))))
        .map((r) => String(r.note).trim()).sort();
      if (notes.length) hash.update(`note:${notes.join("|")}`);
    } catch { /* 读不到备注就不加（与旧行为一致） */ }
    return `img-${hash.digest("hex").slice(0, 16)}`;
  } catch {
    return "";
  }
}

async function copySceneDir(srcDir, destDir) {
  await fs.mkdir(destDir, { recursive: true });
  for (const f of CACHE_FILES) {
    await fs.copyFile(path.join(srcDir, f), path.join(destDir, f)).catch(() => {});
  }
  for (const f of await fs.readdir(srcDir).catch(() => [])) {
    if (f.toLowerCase().endsWith(".blend")) {
      await fs.copyFile(path.join(srcDir, f), path.join(destDir, f)).catch(() => {});
    }
  }
  await fs.cp(path.join(srcDir, "render"), path.join(destDir, "render"), { recursive: true, force: true }).catch(() => {});
}

async function restoreSceneCache(jobId, scene, cacheKey) {
  const src = path.join(SCENE_CACHE_ROOT, cacheKey);
  // **口径版本对不上就不复用**（老缓存里的地面/机位是旧程序产出的）。
  const meta = await fs.readFile(path.join(src, "cache.json"), "utf8").then((t) => JSON.parse(t)).catch(() => null);
  if (Number(meta?.version) !== CACHE_VERSION) return false;
  const spaceStat = await fs.stat(path.join(src, "space.json")).catch(() => null);
  const renders = await fs.readdir(path.join(src, "render")).catch(() => []);
  if (!spaceStat?.isFile() || !renders.some((f) => f.toLowerCase().endsWith(".png"))) return false;
  const dest = stateFile(jobId, `scene3d/${safeName(scene, "scene")}`);
  // **本地比缓存新就不恢复**（用户 2026-10-23）：刚重做过空间/白模时，缓存里的旧空间会把新产物覆盖掉。
  const localStat = await fs.stat(path.join(dest, "space.json")).catch(() => null);
  if (localStat?.isFile() && localStat.mtimeMs > spaceStat.mtimeMs + 1000) return false;
  await copySceneDir(src, dest);
  // 机位/站位是单独一份位置契约：跟着白模一起搬过来，否则复用后没有 cameras 还是得重建。
  const regFile = path.join(src, "registry.json");
  try {
    const reg = JSON.parse(await fs.readFile(regFile, "utf8"));
    await saveSceneRegistry(jobId, scene, {
      cameras: Array.isArray(reg?.cameras) ? reg.cameras : [],
      slots: Array.isArray(reg?.slots) ? reg.slots : [],
      space: reg?.space || null,
    });
  } catch {
    // 没 registry.json（老缓存）→ 只复用图，机位仍需重建；如实由上层继续走建模。
  }
  return true;
}

async function saveSceneCache(jobId, scene, cacheKey) {
  const src = stateFile(jobId, `scene3d/${safeName(scene, "scene")}`);
  const dest = path.join(SCENE_CACHE_ROOT, cacheKey);
  await copySceneDir(src, dest);
  const reg = await getSceneRegistry(jobId, scene).catch(() => null);
  if (reg) await fs.writeFile(path.join(dest, "registry.json"), `${JSON.stringify(reg, null, 2)}\n`, "utf8");
  // 版本戳：下次复用时对账（旧口径的缓存不复用）。
  await fs.writeFile(path.join(dest, "cache.json"), `${JSON.stringify({ version: CACHE_VERSION, scene, at: new Date().toISOString() }, null, 2)}\n`, "utf8").catch(() => {});
}

export async function runPrevisSceneCamTool(args = {}, ctx = {}) {
  const jobId = ctx.jobId;
  const scene = String(args.scene || "").trim();
  if (!scene) return { ok: false, tool: "run_previs_scene_cam", error: "缺 scene（要给哪个场景出机位匹配版）" };

  // 用户给了这个场景的图 → **不再生成机位匹配版**（用户 2026-10-21：所有图都由用户提供）。
  //   出片环境参考直接用用户那张（previsVideo.buildRefList 对 source=user 的场景本来就跳过机位匹配版）。
  if (args.generate !== true) {
    const scenesRes = await readScenes(jobId).catch(() => ({ ok: false }));
    const entry = scenesRes.ok && Array.isArray(scenesRes.data?.scenes)
      ? scenesRes.data.scenes.find((s) => String(s?.name ?? "").trim() === scene) : null;
    if (entry && String(entry?.image?.source || "") === "user") {
      await logEvent(jobId, { type: "previs", phase: "scene-cam-skip", scene, note: "用户口径：图由用户提供，不出机位匹配版" });
      return {
        ok: true, tool: "run_previs_scene_cam", scene, skipped: true,
        summary: `「${scene}」按用户口径不出机位匹配版：出片直接用用户给的场景图当环境参考`,
      };
    }
  }

  const node = remoteImageNode(ctx.settings);
  if (!node) return { ok: false, tool: "run_previs_scene_cam", error: "settings.compute.nodes 里没有启用的远端 3080Ti（100.114.128.1:8188）" };

  const reg = await getSceneRegistry(jobId, scene).catch(() => null);
  const cam = establishingCamera(reg?.cameras || [], args.camera);
  if (!cam) return { ok: false, tool: "run_previs_scene_cam", scene, error: "位置注册表里没有可用机位——先跑 run_previs_model" };

  const key = safeName(scene, "scene");
  const renderRel = `scene3d/${key}/render/${String(cam.id)}.png`;
  if (!(await fileSize(stateFile(jobId, renderRel)))) {
    return { ok: false, tool: "run_previs_scene_cam", scene, camera: cam.id, error: `白模渲染图不在：${renderRel}——先跑 run_previs_model` };
  }
  const scenesRes = await readScenes(jobId);
  const sceneDoc = scenesRes.ok ? scenesRes.data : { scenes: [] };
  const entry = (Array.isArray(sceneDoc.scenes) ? sceneDoc.scenes : []).find((s) => String(s?.name ?? "").trim() === scene);
  if (!entry) return { ok: false, tool: "run_previs_scene_cam", scene, error: `scenes.json 里没有「${scene}」` };

  const client = clientForNode({ baseUrl: String(node.baseUrl || "").replace(/\/+$/, ""), maxConcurrency: 1 }, { timeoutMs: 30000 });
  const uploaded = await client.uploadImageFile(stateFile(jobId, renderRel), `previs_cam_${safeName(jobId, "job")}_${safeName(scene, "scene")}_${safeName(cam.id, "cam")}.png`, "input");
  const workflow = JSON.parse(await fs.readFile(path.join(resolveTemplatesDir(ctx.settings), IMAGE_TEMPLATE_FILE), "utf8"));
  workflow["9100"] = { inputs: { image: uploaded.filename }, class_type: "LoadImage", _meta: { title: `机位匹配版底图（${cam.id}）` } };
  workflow["4"].inputs["images.image_1"] = ["9100", 0];
  workflow["4"].inputs.prompt = cameraScenePrompt(entry);
  workflow["4"].inputs.negative_prompt = "人物, 人影, 水印, logo, 文字, 模糊, 变形, 网格, 箭头, 标注, 俯视航拍";
  workflow["4"].inputs.resolution = 1024;
  workflow["5"].inputs.seed = crypto.randomInt(1, 2 ** 48 - 1);
  workflow["5"].inputs.steps = 40;
  workflow["7"].inputs.filename_prefix = `previs_cam_${safeName(jobId, "job")}_${safeName(scene, "scene")}_${safeName(cam.id, "cam")}`;

  const relOut = genSceneCamRel(scene, cam.id);
  const absOut = stateFile(jobId, relOut);
  let timing = null;
  try {
    await client.runExclusive(async () => {
      const id = await client.submit(workflow);
      const waited = await client.waitForHistory(id, { timeoutMs: 40 * 60 * 1000, queueTimeoutMs: 240 * 60 * 1000 });
      timing = waited.timing;
      const images = client.findImages(waited.entry.outputs);
      const file = images.find((f) => f.nodeId === "7") || images[0];
      if (!file) throw new Error("Qwen 2.1 工作流没有返回图片");
      await fs.mkdir(path.dirname(absOut), { recursive: true });
      await client.download(file, absOut);
    }, { jobId });
  } catch (error) {
    await logEvent(jobId, { type: "previs", phase: "scene-cam-fail", scene, camera: cam.id, error: String(error?.message || error) });
    return { ok: false, tool: "run_previs_scene_cam", scene, camera: cam.id, error: `机位匹配版出图失败：${String(error?.message || error)}` };
  }
  const bytes = await fileSize(absOut);
  if (!bytes) return { ok: false, tool: "run_previs_scene_cam", scene, camera: cam.id, error: "产物落盘为空" };

  const isUserScene = String(entry?.image?.source || "") === "user";
  entry.image = {
    ...(entry.image || {}),
    cameras: { ...(entry.image?.cameras || {}), [String(cam.id)]: relOut },
    cameraDefault: String(cam.id),
  };
  // 工作台展示/出片用的场景图＝机位匹配版（用户自己的图不覆盖，保留 source=user）。
  if (!isUserScene) {
    entry.image.file = relOut;
    entry.image.id = `scene-${safeName(scene)}`;
    entry.image.source = entry.image.source || "agent";
    entry.image.kind = entry.image.kind || "场景图";
    entry.image.usage = "机位匹配版场景图：给出片当环境参考（45° 建模图另见 image.previs45）";
  }
  await writeState(jobId, "scenes.json", sceneDoc);
  await logEvent(jobId, { type: "previs", phase: "scene-cam-done", scene, camera: cam.id, file: relOut, bytes, timing });
  return {
    ok: true, tool: "run_previs_scene_cam", scene, camera: cam.id, file: relOut,
    artifacts: [{ kind: "image", path: relOut, scene }],
    summary: `「${scene}」机位匹配版场景图（${cam.id}）→ ${relOut}`,
  };
}

// 白模是否真的齐了（用户 2026-11-11）：看**产物**，不看任务状态。
//   任务记录可能被误标 interrupted，但 blend/渲染/机位/space 已经落盘 → 直接复用，不再重跑。
async function modelArtifactsReady(jobId, scene) {
  const key = safeName(scene, "scene");
  const spaceStat = await fs.stat(stateFile(jobId, `scene3d/${key}/space.json`)).catch(() => null);
  if (!spaceStat?.isFile()) return false;
  const blendStat = await fs.stat(stateFile(jobId, `scene3d/${key}/${key}-白模.blend`)).catch(() => null);
  if (!blendStat?.isFile()) return false;
  const renders = await fs.readdir(stateFile(jobId, `scene3d/${key}/render`)).catch(() => []);
  if (!renders.some((f) => f.toLowerCase().endsWith(".png"))) return false;
  const reg = await getSceneRegistry(jobId, scene).catch(() => null);
  return Array.isArray(reg?.cameras) && reg.cameras.some((c) => Array.isArray(c?.pos) && c.pos.length === 3);
}

// 白模是否已经"比建模前置 JSON 新"（用户 2026-11-16）：.blend 在、比 space/layout/inventory/previs 都新，
//   且产物齐（space + blend + 渲染图 + 机位）→ 说明这一份就是按当前前置 JSON 建的，不必再起一次 Blender。
//   返回 { ok:true } 或 { ok:false, reason }（reason 只用于日志，不参与判断内容）。
async function modelBlendUpToDate(jobId, scene) {
  const key = safeName(scene, "scene");
  const blendStat = await fs.stat(stateFile(jobId, `scene3d/${key}/${key}-白模.blend`)).catch(() => null);
  if (!blendStat?.isFile()) return { ok: false, reason: "no-blend" };
  for (const name of ["space.json", "layout.json", "inventory.json", "previs.json"]) {
    const rel = `scene3d/${key}/${name}`;
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    if (st?.isFile() && st.mtimeMs > blendStat.mtimeMs) return { ok: false, reason: "deps-newer", dep: rel };
  }
  if (!(await modelArtifactsReady(jobId, scene))) return { ok: false, reason: "artifacts-incomplete" };
  return { ok: true };
}

// ② 建模（白模渲染）。建模前把工作台闸门的 approved 同步给 scenes-approval.json。
export async function runPrevisModelTool(args = {}, ctx = {}) {
  const jobId = ctx.jobId;
  const scene = String(args.scene || "").trim();
  if (!scene) return { ok: false, tool: "run_previs_model", error: "缺 scene（要给哪个场景建模）" };
  // 本次建模耗时（只用于 model-done 事件里的 耗时 字段）。
  const startedMs = Date.now();
  // —— 异步建模（用户 2026-10-24 定：长步骤不能把总控卡住）——
  //   async:true → 提交后台任务立刻返回；后台里跑的是同一个同步实现（不复制逻辑）。
  if (args.async === true) {
    const releaseSubmit = await acquireModelSubmit(`${jobId}|${scene}`);
    try {
    const { findTask, startTask, listTasks } = await import("./background.js");
    const last = await findTask(jobId, { kind: "previs:model", scene });
    if (last?.status === "running") {
      // **同场景单飞**（用户 2026-11-16）：已有心跳新鲜的同场景建模 → 本次提交跳过并留痕。
      await logEvent(jobId, {
        type: "previs", phase: "model-skip", scene, reason: "already-running", taskId: last.id,
        heartbeatAt: String(last.heartbeatAt || ""),
        note: "同场景已有一条建模在跑（心跳新鲜）：本次提交跳过，不重复起 Blender",
      }).catch(() => {});
      return {
        ok: true, tool: "run_previs_model", scene, taskId: last.id, status: "running", waiting: true,
        skipped: true, reason: "already-running",
        summary: `「${scene}」建模已在后台跑（${last.id}）：先做别的，完成后再回来 prepare`,
      };
    }
    // **白模已按当前前置 JSON 建好 → 跳过**（用户 2026-11-16）：
    //   .blend 比 space/layout/inventory/previs 都新、渲染图与机位齐 → 再起一次 Blender 只会重复劳动。
    //   放在"串行排队"之前：本来就是"不用建"，不该因为别的场景在建模就排进队列。
    //   （last 是 done 时走下面的"已完成→复用"，保留原口径与文案。）
    if (args.rebuild !== true && last?.status !== "done") {
      const up = await modelBlendUpToDate(jobId, scene);
      if (up.ok) {
        const key = safeName(scene, "scene");
        await logEvent(jobId, {
          type: "previs", phase: "model-skip", scene, reason: "up-to-date",
          blend: `scene3d/${key}/${key}-白模.blend`,
          note: "白模已按当前前置 JSON 建好（blend 比 space/layout/inventory/previs 都新，渲染图与机位齐）：跳过建模",
        }).catch(() => {});
        return {
          ok: true, tool: "run_previs_model", scene, status: "done", reused: true, skipped: true, reason: "up-to-date",
          summary: `「${scene}」白模已是最新（比前置 JSON 新、产物齐）：跳过，不再起 Blender；要重做请带 rebuild:true`,
        };
      }
    }
    // **白模串行（用户 2026-11-11 明确）**：同一时刻只建**一个**场景，建完才去下一个。
    //   以前允许 2 个场景同时拆解（两个推理端各一路），实测变成"所有场景一起在建"，
    //   而真正卡出片的是当前段/第一段——先把一个建完，再按段号往后建。
    //   达到上限就如实说"排在哪条后面"，由下一轮 prepare 再来。
    const MODEL_PARALLEL = 1;
    if (last?.status !== "done" || args.rebuild === true) {
      const runningAll = await listTasks(jobId, { kind: "previs:model", status: "running" });
      if (runningAll.length >= MODEL_PARALLEL) {
        const runningElse = runningAll.find((t) => String(t?.meta?.scene || "") !== scene) || runningAll[0];
        return {
          ok: true, tool: "run_previs_model", scene, status: "queued", waiting: true,
          queuedBehind: runningElse?.id || "", queuedScene: String(runningElse?.meta?.scene || ""),
          summary: `已有 ${runningAll.length} 个场景在建白模（上限 ${MODEL_PARALLEL}）：本场景排队——那批结束后的下一轮 prepare 再起`,
        };
      }
    }
    if (last?.status === "done" && args.rebuild !== true) {
      if (await modelArtifactsReady(jobId, scene)) {
        return {
          ok: true, tool: "run_previs_model", scene, taskId: last.id, status: "done", reused: true,
          summary: `「${scene}」后台建模已完成：${last.summary || "产物已就绪"}（要**重做**请带 rebuild:true 重新调用，会新提交一条建模任务）`,
        };
      }
      await logEvent(jobId, {
        type: "previs", phase: "model-artifacts-missing", scene, taskId: last.id,
        note: "任务记录是 done，但 blend/渲染/机位/space 不齐：按未完成处理，重新提交一次（不是无限重试）",
      }).catch(() => {});
    }
    // **rebuild:true 必须真的重跑**（用户 2026-10-25 实障：说"重新建模"却每次都被这条"已完成→复用"挡掉，
    //   总控只能看到 ok:true、磁盘毫无变化，最后只能自己删文件/改任务记录，越弄越乱）。
    //   所以 rebuild 时**不看**那条 done 记录，直接新提交一条后台任务。
    if (last?.status === "done" && args.rebuild === true) {
      await logEvent(jobId, { type: "previs", phase: "model-rebuild", scene, previousTask: last.id, note: "用户要求重建：不沿用已完成的那条后台任务，重新提交" });
    }
    // **被重启打断 ≠ 建模失败**（用户 2026-11-08 实障：每次重启后都得人工带 `retry:true`，
    //   总控还在日志里反复"排查为什么总在同一个地方断"）。interrupted 自动重新提交一次；
    //   真正跑挂（failed）仍然要显式 retry，避免在同一个坏输入上无限重试。
    if (last && String(last.status) === "interrupted" && args.retry !== true) {
      // **先看产物**：任务被误标 interrupted 时，blend/渲染/机位可能早就齐了 → 直接复用，别再撞一次。
      if (await modelArtifactsReady(jobId, scene)) {
        await logEvent(jobId, {
          type: "previs", phase: "model-reused-after-interrupt", scene, previousTask: last.id,
          note: "任务状态是 interrupted，但白模产物已齐：直接复用，不再重新提交",
        }).catch(() => {});
        return {
          ok: true, tool: "run_previs_model", scene, taskId: last.id, status: "done", reused: true,
          summary: `「${scene}」白模产物已齐（任务记录虽被标 interrupted，但 blend/渲染/机位都在）：直接复用，不重跑`,
        };
      }
      await logEvent(jobId, {
        type: "previs", phase: "model-auto-retry", scene, previousTask: last.id,
        note: "上一次建模是被服务重启/进程退出打断的，且产物不齐：自动重新提交一次",
      }).catch(() => {});
    }
    if (last && String(last.status) === "failed" && args.retry !== true) {
      return {
        ok: false, tool: "run_previs_model", scene, taskId: last.id,
        error: `上一次后台建模${last.status}：${last.error || "（无说明）"}——要重试请传 async:true 且 retry:true`,
      };
    }
    // **提交前再核一次**（用户 2026-11-16）：跨进程/并发时前面几行可能读到的是旧快照；
    //   只要同场景还有一条心跳新鲜的建模任务，就合并到那一条，绝不提交第二条。
    const again = await findTask(jobId, { kind: "previs:model", scene });
    if (again?.status === "running") {
      await logEvent(jobId, {
        type: "previs", phase: "model-skip", scene, reason: "already-running", taskId: again.id,
        heartbeatAt: String(again.heartbeatAt || ""),
        note: "提交前复核：同场景建模已在跑（心跳新鲜），本次合并到那一条，不再新提交",
      }).catch(() => {});
      return {
        ok: true, tool: "run_previs_model", scene, taskId: again.id, status: "running", waiting: true,
        skipped: true, reason: "already-running",
        summary: `「${scene}」建模已在后台跑（${again.id}）：本次提交合并到那一条`,
      };
    }
    const id = await startTask(jobId, {
      kind: "previs:model", label: `3D 白模建模「${scene}」`, meta: { scene },
    }, () => runPrevisModelTool({ ...args, async: false, retry: false }, ctx));
    await logEvent(jobId, {
      type: "previs", phase: "model-start", scene, taskId: id, mode: "async",
      previousTask: last?.id || "", retry: args.retry === true, rebuild: args.rebuild === true,
      note: "建模已提交后台任务（Blender 串行队列）",
    }).catch(() => {});
    // 提交完成就放锁（后面 nudgeNextScenes 可能再调本工具建别的场景，不能占着本场景的锁）。
    releaseSubmit();
    // **顺手把后面几段要用的场景也排上**（用户 2026-11-08）：总控有时直接调本工具（不走 prepare），
    //   所以这段预排在**提交入口**做，两条路都能覆盖。上限 2 个场景并行、Blender 本机仍串行。
    //   动态 import 避免 cycle ↔ previsPipeline 的静态循环依赖。
    const { nudgeNextScenes } = await import("./cycle.js").catch(() => ({}));
    if (typeof nudgeNextScenes === "function") await nudgeNextScenes(jobId, 0).catch(() => {});
    return {
      ok: true, tool: "run_previs_model", scene, taskId: id, status: "running", waiting: true,
      summary: `「${scene}」建模已提交后台（${id}）：先去干别的，完成后再回来 prepare 本段`,
    };
    } finally {
      releaseSubmit();
    }
  }
  const sync = await syncApprovalFromGate(jobId, scene);
  if (!sync.ok) {
    // 如实记一条：否则总控只拿到 ok:false，日志里看不到"为什么"，只能原样重试到熔断（2026-10-21 实障）。
    await logEvent(jobId, { type: "previs", phase: "model-blocked", scene, error: sync.error });
    return { ok: false, tool: "run_previs_model", scene, error: sync.error };
  }

  // **同步建白模时也顺手排一个别的场景**（用户 2026-11-08「mac 端空闲就去建后面的场景」）：
  //   同步路径不产生后台任务，所以上面那段"提交入口"的预排覆盖不到它——这里补一次，只排 1 个。
  //   本场景自己排除掉（它正在这里同步建）。LLM 拆解并行、Blender 那一步仍由本机锁串行。
  {
    const { nudgeNextScenes } = await import("./cycle.js").catch(() => ({}));
    if (typeof nudgeNextScenes === "function") {
      await nudgeNextScenes(jobId, 0, { exclude: [scene], max: 1 }).catch(() => {});
    }
  }

  // 【复用护栏】白模属于**场景**，不属于段：同一场景只建一次，后续段直接 run_previs_shots。
  //   blend + 机位渲染图 + 带坐标机位都在 → **直接复用**，不重跑预演 agent / Blender；
  //   确实要重建时才传 rebuild:true（用户明确要求重做）。
  const key = safeName(scene, "scene");

  // 跨任务复用（用户 2026-10-21）：同一场景 + 同一张参考图 → 直接从全局场景库恢复，省算力和时间。
  //   放在"读本地产物"之前：恢复完，下面那套本地复用护栏会自然命中（blend/渲染图/机位都在）。
  // **用户可在建任务时关掉复用**（2026-11-11）：关了就不读全局缓存，本任务按当前输入重建一次。
  const jobSet = await loadJobSettings(jobId).catch(() => ({ settings: {} }));
  const reuseScenes = jobSet.settings?.reuseScenes !== false;
  const cacheKey = reuseScenes ? await sceneCacheKey(jobId, scene).catch(() => "") : "";
  if (!reuseScenes) {
    await logEvent(jobId, { type: "previs", phase: "model-reuse-disabled", scene, note: "任务级设置关闭了场景复用：本任务按当前输入重建（只建一次）" }).catch(() => {});
  }
  if (cacheKey && args.rebuild !== true) {
    const restored = await restoreSceneCache(jobId, scene, cacheKey).catch(() => false);
    if (restored) {
      await logEvent(jobId, { type: "previs", phase: "model-restored", scene, cacheKey, note: "全局场景库命中：复用已建白模（同图同场景）" });
    }
  }

  const renderDir = `scene3d/${key}/render`;
  const blendRel = `scene3d/${key}/${key}-白模.blend`;
  const existingEntries = await fs.readdir(stateFile(jobId, renderDir)).catch(() => []);
  const existingRenders = existingEntries
    .filter((f) => f.toLowerCase().endsWith(".png") && !f.includes("-depth"))
    .map((f) => `${renderDir}/${f}`);
  const reg = await getSceneRegistry(jobId, scene).catch(() => null);
  const hasCameras = Array.isArray(reg?.cameras) && reg.cameras.some((c) => Array.isArray(c?.pos) && c.pos.length === 3);
  const blendStat = await fs.stat(stateFile(jobId, blendRel)).catch(() => null);
  const blendBytesExisting = blendStat?.isFile() ? blendStat.size : 0;
  // 白模比场景图旧 → 视为过期：自动重建（不拿旧模型硬复用）。场景图来源：审批表 → scenes.json（previs45 / image.file）。
  // 2026-10-18：同一场景的**补充参考图**（局部近景）也参与建模；它们更新了同样要重建。
  let sourceImageRel = "";
  const sourceRels = [];
  const scenesRes = await readState(jobId, "scenes.json").catch(() => ({ ok: false }));
  const sceneEntry = scenesRes.ok && Array.isArray(scenesRes.data?.scenes)
    ? scenesRes.data.scenes.find((s) => String(s?.name ?? "").trim() === scene) : null;
  const approvalRes = await readState(jobId, "scenes-approval.json").catch(() => ({ ok: false }));
  if (approvalRes.ok) {
    const row = (Array.isArray(approvalRes.data?.scenes) ? approvalRes.data.scenes : [])
      .find((x) => String(x?.name ?? "").trim() === scene);
    sourceImageRel = String(row?.image || "").trim();
  }
  if (!sourceImageRel) sourceImageRel = String(sceneEntry?.image?.previs45 || sceneEntry?.image?.file || "").trim();
  if (sourceImageRel) sourceRels.push(sourceImageRel);
  for (const extra of (Array.isArray(sceneEntry?.image?.extraFiles) ? sceneEntry.image.extraFiles : [])) {
    const rel = String(extra?.file || "").trim();
    if (rel) sourceRels.push(rel);
  }
  let sourceMtime = 0;
  for (const rel of sourceRels) {
    const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
    if (st?.isFile()) sourceMtime = Math.max(sourceMtime, st.mtimeMs);
  }
  const stale = Boolean(sourceMtime && blendStat?.isFile() && sourceMtime > blendStat.mtimeMs);
  // **空间规格比白模新 → 也算过期**（用户 2026-10-23）：重跑过 previs:space（布局/进深变了）就必须重建，
  //   否则上面那条"blend + 渲染图都在就复用"会拿旧布局的白模糊弄过去。
  const spaceStatLocal = await fs.stat(stateFile(jobId, `scene3d/${key}/space.json`)).catch(() => null);
  // **布局改过也算空间过期**（用户 2026-11-09 实障）：布局步后来才把货架 rotZ 改成 90/270（贴墙纵向），
  //   但 space.json 还是旧的 rotZ=0、6m 长边落在 X 轴 → 白模里货架整排横穿房间。
  //   旧护栏只比 space.json 与 blend：space 比 blend 旧 → 判"不过期"直接复用，把新布局丢掉。这里把 layout.json 也比上。
  const layoutStatLocal = await fs.stat(stateFile(jobId, `scene3d/${key}/layout.json`)).catch(() => null);
  const newerThanBlend = (st) => Boolean(st?.isFile() && blendStat?.isFile() && st.mtimeMs > blendStat.mtimeMs);
  const spaceStale = newerThanBlend(spaceStatLocal) || newerThanBlend(layoutStatLocal);
  // **位置契约（站位/机位）改过 → 白模算过期**（用户 2026-10-25 实障："改也改过来了，重渲还是一样"）：
  //   旧护栏只看 blend/渲染图/机位是否齐全 → 直接"复用"，改动静默失效（而且 positions.json 是**全局**一个文件，
  //   按 mtime 比会把"别的场景改站位"也判成本场景过期）。所以按**本场景 slots 的签名**比：
  //   previs.json 里存着上次渲染用的 `slotsSig`，与现在的不一致 → 重建一次。
  const previsResEarly = await readState(jobId, `scene3d/${key}/previs.json`).catch(() => ({ ok: false }));
  const specVersionOld = Number(previsResEarly.ok ? previsResEarly.data?.specVersion : 0) || 0;
  const specStale = specVersionOld < PREVIS_SPEC_VERSION;
  const regNowSlots = await getSceneRegistry(jobId, scene).then((r) => (Array.isArray(r?.slots) ? r.slots : [])).catch(() => []);
  const slotsSigNow = JSON.stringify(regNowSlots);
  const slotsSigOld = String(previsResEarly.ok ? previsResEarly.data?.slotsSig || "" : "");
  const posStale = Boolean(slotsSigOld) && slotsSigNow !== slotsSigOld;
  if (args.rebuild !== true && !specStale && blendBytesExisting && existingRenders.length && hasCameras && !stale && !spaceStale && !posStale) {
    const previsRes = previsResEarly;
    const previs = previsRes.ok ? previsRes.data : null;
    // 复用也要给人看**空间结构**（用户 2026-10-23）：白模不再重渲时，确认卡上仍要把"房间多大、东西怎么排"补上，
    //   否则人只能靠肉眼在图上猜长宽与行列。只刷说明文字，不动卡片状态与已有决定。
    const spaceResReuse = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
    const reuseLayout = describeLayout(spaceResReuse.ok ? spaceResReuse.data?.boxes : []);
    if (args.silent !== true) {
      await raiseGate(jobId, {
        step: "previs_model",
        scope: scene,
        artifacts: existingRenders.map((p) => ({ kind: "image", path: p, scene })),
        explain: `3D 白模「${scene}」已建好（${existingRenders.length} 个机位图），直接复用。请人看白模图确认（通过 / 让模型改 / 驳回）。`
          + (reuseLayout ? `\n\n【空间结构（程序按 space.json 统计）】\n${reuseLayout}` : ""),
        refreshExplain: true,
      }).catch(() => {});
    }
    await logEvent(jobId, { type: "previs", phase: "model-reused", scene, renders: existingRenders, blend: blendRel, note: "白模已存在：直接复用，不重建" });
    return {
      ok: true, tool: "run_previs_model", scene, reused: true,
      renders: existingRenders, blend: blendRel,
      layout: reuseLayout,
      warnings: Array.isArray(previs?.warnings) ? previs.warnings : [],
      summary: `「${scene}」已有白模（${existingRenders.length} 个机位图），直接复用；要重建才传 rebuild:true`,
      artifacts: existingRenders.map((p) => ({ kind: "image", path: p, scene })),
    };
  }

  if (stale) {
    await logEvent(jobId, { type: "previs", phase: "model-stale", scene, sourceImage: sourceImageRel, note: "场景图比白模新：自动重建（不拿旧模型硬复用）" });
  }
  if (specStale) {
    await logEvent(jobId, { type: "previs", phase: "model-spec-stale", scene, from: specVersionOld, to: PREVIS_SPEC_VERSION, note: "白模规格版本过期（机位/人形口径变过）：自动重建一次" });
  }
  if (posStale) {
    await logEvent(jobId, { type: "previs", phase: "model-pos-stale", scene, note: "位置契约（站位/机位）比白模新：自动重建一次（不沿用旧图）" });
  }
  // **默认 3 轮：粗模 → 朝向 → 精修**（2026-10-30 恢复用户口径「粗模/朝向/精修/复检」）。
  //   之前的默认 1 轮会把 phaseOf 直接短路成"单轮"，粗模/朝向/精修一个都不跑——实障：8 张床 + 台子前移 2.3m
  //   就是这么来的（没有人负责"对齐行列"）。
  //   复检在本函数末尾（质控 + 只核对老问题），不在 previs-run 里。
  const rounds = Math.max(1, Math.min(8, Number(args.rounds) || 3));
  // 上一次的质控结论不能带进这一次的第一轮（那是上一版白模的问题，可能会改错方向）；
  //   只有"质控 → 补做"这条路径才会在补做前把新结论写进 qc.json，由 buildFacts 喂给 agent。
  await fs.rm(stateFile(jobId, `scene3d/${key}/qc.json`), { force: true }).catch(() => {});
  // 建模开始（用户 2026-11-16）：前置 JSON 已就绪，这里才真正起 Blender。
  await logEvent(jobId, {
    type: "previs", phase: "model-start", scene, mode: "sync", rounds, blend: blendRel,
    note: "前置 JSON（space/layout/inventory/spec）已就绪：开始起 Blender 建白模",
  }).catch(() => {});
  const run = await withBlenderSlot(() => runNode(jobId, RUN_SCRIPT, [jobId, scene, "--rounds", String(rounds)], { timeoutMs: 4 * 60 * 60 * 1000 }), { jobId });
  // **exit 3 ＝ 本轮拆解失败、但沿用了上一轮的合格产物**（previs-run.mjs 刻意用 3 区分"未重建"）。
  //   白模是可用的 → 不算任务失败，但必须把"未重建 + 原因"如实当警告带出去
  //   （用户 2026-11-08 实障 job-bbadf3：第 3 轮漏件走了这条，任务却被判 failed 卡住）。
  let reuseWarning = "";
  if (!run.ok && Number(run.code) === 3) {
    const why = String(run.stderr || "").split("\n").map((s) => s.trim())
      .find((s) => /失败原因/.test(s)) || "";
    reuseWarning = `本轮空间拆解失败、**沿用上一轮白模（未重建）**：${why || "原因见建模输出"}`;
    await logEvent(jobId, {
      type: "previs", phase: "model-reuse-prior", scene, exitCode: 3, reason: why,
      note: "空间拆解这一轮失败：沿用上一轮合格产物（_spec + 白模图），不算任务失败；原因已带出为警告",
    });
  } else if (!run.ok) {
    await logEvent(jobId, { type: "previs", phase: "model-fail", scene, error: run.error, stderrTail: tail(run.stderr) });
    return { ok: false, tool: "run_previs_model", scene, error: `建模失败：${run.error}`, stderrTail: tail(run.stderr), stdoutTail: tail(run.stdout) };
  }
  // 建好就存进全局场景库：下一个任务用同一张图时直接复用，不再重跑 6 轮。
  if (cacheKey) await saveSceneCache(jobId, scene, cacheKey).catch(() => {});

  const entries = await fs.readdir(stateFile(jobId, renderDir)).catch(() => []);
  const renders = entries.filter((f) => f.toLowerCase().endsWith(".png") && !f.includes("-depth")).map((f) => `${renderDir}/${f}`);
  const blendBytes = await fileSize(stateFile(jobId, blendRel));
  const previsRes = await readState(jobId, `scene3d/${key}/previs.json`);
  const previs = previsRes.ok ? previsRes.data : null;
  const artifacts = renders.map((p) => ({ kind: "image", path: p, scene }));

  // —— 质控 → 最多补一次 6 轮 → **无论有没有问题都交人审**（用户 2026-10-21 定）——
  //   为什么最多只补一次：实测"质检一次只报一个问题、次次不通过"会把流程拖死；
  //   所以质控提示词要求**一次把问题列全**，这里只给它一个补做循环，然后停在人审卡片上，由人决定继续还是收工。
  let qcResult = null;
  let polishNote = "";
  let layoutSummary = "";
  if (args.qc !== false) {
    const qcPath = `scene3d/${key}/qc.json`;
    const spacePath = `scene3d/${key}/space.json`;
    const saveQc = async (q) => { if (q?.ok) await writeState(jobId, qcPath, { scene, at: q.at || new Date().toISOString(), score: q.score, issues: q.issues }); };
    qcResult = await runPrevisQc(jobId, scene, ctx).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    await saveQc(qcResult);
    const needPolish = qcResult?.ok && Number(qcResult.score) < 70 && Array.isArray(qcResult.issues) && qcResult.issues.length > 0;
    if (needPolish) {
      const before = await readState(jobId, spacePath).catch(() => ({ ok: false }));
      const beforeCanon = before.ok ? JSON.stringify(before.data) : "";
      await logEvent(jobId, { type: "previs", phase: "qc-polish", scene, score: qcResult.score, issues: qcResult.issues.length });
      const run2 = await withBlenderSlot(() => runNode(jobId, RUN_SCRIPT, [jobId, scene, "--rounds", "1"], { timeoutMs: 4 * 60 * 60 * 1000 }), { jobId });
      if (!run2.ok) {
        await logEvent(jobId, { type: "previs", phase: "qc-polish-fail", scene, error: run2.error, stderrTail: tail(run2.stderr).slice(-600) });
        polishNote = "补做轮失败，白模仍是上一版";
      } else {
        // **"改没改"要能被看见**（2026-10-30 实障：补做轮跑完 space.json 一个字段没变，流程却当成"已按质控意见补做"）。
        //   这里逐字节比对补做前后的 space.json：一样＝模型没照质控改，把 QC 原文升级成警告交给人/总控。
        const after = await readState(jobId, spacePath).catch(() => ({ ok: false }));
        const afterCanon = after.ok ? JSON.stringify(after.data) : "";
        const changed = Boolean(beforeCanon && afterCanon && beforeCanon !== afterCanon);
        if (!changed) {
          await logEvent(jobId, {
            type: "previs", phase: "qc-fix-nochange", scene, ok: false,
            score: qcResult.score, issues: qcResult.issues,
            error: "补做轮跑完，space.json 与补做前逐字节相同——模型没有照质控意见改",
          });
          polishNote = `补做轮**没有改动**（space.json 原样）；质控 ${qcResult.issues.length} 条问题仍在：`
            + qcResult.issues.slice(0, 3).map((x) => String(x?.item || x?.fix || "")).filter(Boolean).join("；");
        }
        // **复检只核对老问题**（用户 2026-10-30：一轮只冒一个新问题 ⇒ 永远不通过）。
        const qc2 = await runPrevisQc(jobId, scene, ctx, { prevIssues: qcResult.issues }).catch(() => null);
        if (qc2?.ok) {
          const resolved = Math.max(0, qcResult.issues.length - (qc2.issues?.length || 0));
          qcResult = qc2;
          await saveQc(qc2);
          if (!polishNote) polishNote = "";
          polishNote = (polishNote ? `${polishNote}；` : "") + `复检：上一轮问题已解决 ${resolved} 条，仍未解决 ${qc2.issues?.length || 0} 条（**不新增问题**）`;
          await logEvent(jobId, { type: "previs", phase: "qc-recheck", scene, resolved, remaining: qc2.issues?.length || 0, score: qc2.score });
        }
        if (cacheKey) await saveSceneCache(jobId, scene, cacheKey).catch(() => {});
      }
    }
    // 人审卡片：质控结论（分 + 问题条数）写进说明，产物是这批白模图。**不看质控脸色，一律弹卡**。
    //   silent:true（段循环的准备阶段）＝照样质控/补做，但**不单独弹卡**——人只在"本段准备确认"那一张卡上
    //   一起看预演视频与机位（用户 2026-10-22 定：一段只有两个确认点）。
    const reviewEntries = await fs.readdir(stateFile(jobId, renderDir)).catch(() => []);
    const reviewRenders = reviewEntries
      .filter((f) => f.toLowerCase().endsWith(".png") && !f.includes("-depth"))
      .map((f) => `${renderDir}/${f}`);
    // **空间结构摘要**（用户 2026-10-23）：白模卡上除了图，还要给人看"房间多大、东西怎么排的"，
    //   否则只能靠肉眼在图里猜长宽与行列。程序按 space.json 的 boxes 统计，不判内容。
    const spaceResForLayout = await readState(jobId, `scene3d/${key}/space.json`).catch(() => ({ ok: false }));
    layoutSummary = describeLayout(spaceResForLayout.ok ? spaceResForLayout.data?.boxes : []);
    if (args.silent !== true) {
      const explain = (qcResult?.ok
        ? `3D 白模「${scene}」质检相似度 ${qcResult.score}/100${qcResult.issues?.length ? `，仍未解决 ${qcResult.issues.length} 条（明细见 scene3d/${key}/qc.json）` : "，未发现阻塞问题"}。请人看白模图确认（通过 / 让模型改 / 驳回）。`
        : `3D 白模「${scene}」质检没跑出结论（${qcResult?.error || "未知原因"}），图已出，请人看白模图确认。`)
        + (polishNote ? `\n\n【补做 / 复检】${polishNote}` : "")
        + (layoutSummary ? `\n\n【空间结构（程序按 space.json 统计）】\n${layoutSummary}` : "");
      await raiseGate(jobId, {
        step: "previs_model",
        scope: scene,
        artifacts: reviewRenders.map((p) => ({ kind: "image", path: p, scene })),
        explain,
      }).catch(() => {});
    } else {
      await logEvent(jobId, {
        type: "previs", phase: "model-silent", scene,
        renders: reviewRenders.length, qc: qcResult?.ok ? qcResult.score : null,
        note: "段循环准备阶段：白模不放单独确认卡（合并到本段准备确认包里）",
      }).catch(() => {});
    }
  }

  await logEvent(jobId, { type: "previs", phase: "model-done", scene, rounds, renders, blend: blendRel, durationMs: Date.now() - startedMs, warningCount: (previs?.warnings || []).length, qc: qcResult?.ok ? { score: qcResult.score, issues: qcResult.issues.length } : null });
  return {
    ok: true, tool: "run_previs_model", scene, rounds,
    renders, blend: blendBytes ? blendRel : "",
    layout: layoutSummary,
    warnings: [...(Array.isArray(previs?.warnings) ? previs.warnings : []), ...(reuseWarning ? [reuseWarning] : [])],
    qc: qcResult?.ok ? { score: qcResult.score, issues: qcResult.issues } : null,
    polish: polishNote || "",
    summary: `「${scene}」白模已出（${rounds} 轮：粗模/朝向/精修，${renders.length} 个机位图；warnings ${(previs?.warnings || []).length} 条${qcResult?.ok ? `；质检 ${qcResult.score} 分` : ""}${polishNote ? `；${polishNote}` : ""}），已建人审卡片`,
    artifacts,
    stdoutTail: tail(run.stdout),
  };
}

// ②-b 单独改站位（用户 2026-10-25：「工作台没有办法单独修改人物朝向的问题，现在是整体重做」）。
//   口径：**只改点名的字段**（朝向 heading / 姿势 pose / 位置 pos / 朝向说明 facing），
//   其它字段原样保留；改完默认**只重渲白模**（`previs-run.mjs --no-agent`：不动体量、不跑 agent、不重排机位）。
//   这样"把某人转个方向/换成躺姿"是一分钟内的事，不用整场重做。
//   为什么不做成"重跑 run_previs_space"：那会把 agent 重新拉进来重排体量——正是用户说的"整体重做"。
export async function patchPrevisSlotsTool(args = {}, ctx = {}) {
  const jobId = ctx.jobId;
  const scene = String(args.scene || "").trim();
  if (!scene) return { ok: false, tool: "patch_previs_slots", error: "缺 scene（改哪个场景的站位）" };
  const patches = Array.isArray(args.slots) ? args.slots : [];
  if (!patches.length) {
    return { ok: false, tool: "patch_previs_slots", error: "缺 slots（[{id, heading?/pose?/facing?/pos?}]；只改给出的字段）" };
  }
  const reg = await getSceneRegistry(jobId, scene);
  if (!reg) return { ok: false, tool: "patch_previs_slots", scene, error: `位置契约里没有场景「${scene}」——先建模/定站位` };
  const slots = (reg.slots || []).map((s) => ({ ...s }));
  if (!slots.length) return { ok: false, tool: "patch_previs_slots", scene, error: `场景「${scene}」没有站位（slots）可改` };
  const ids = slots.map((s) => String(s.id || "")).filter(Boolean);
  const changed = [];
  for (const p of patches) {
    const id = String(p?.id || "").trim();
    const idx = slots.findIndex((s) => String(s.id) === id);
    if (idx < 0) {
      return { ok: false, tool: "patch_previs_slots", scene, error: `位置契约里没有站位「${id || "(空)"}」（现有：${ids.join("、") || "无"}）` };
    }
    const next = { ...slots[idx] };
    const fields = [];
    if (p.heading != null) {
      if (!Number.isFinite(Number(p.heading))) return { ok: false, tool: "patch_previs_slots", scene, error: `站位「${id}」的 heading 必须是数字（度；0=朝 +Y、90=朝 +X、180=朝 -Y、270=朝 -X）` };
      next.heading = Number(p.heading);
      fields.push("heading");
    }
    if (p.pos != null) {
      const pos = Array.isArray(p.pos) ? p.pos.map(Number) : null;
      if (!pos || pos.length !== 3 || !pos.every(Number.isFinite)) return { ok: false, tool: "patch_previs_slots", scene, error: `站位「${id}」的 pos 必须是 3 个数字 [x,y,z]` };
      next.pos = pos;
      fields.push("pos");
    }
    if (p.pose != null) { next.pose = String(p.pose).trim(); fields.push("pose"); }
    if (p.facing != null) { next.facing = String(p.facing).trim(); fields.push("facing"); }
    if (!fields.length) return { ok: false, tool: "patch_previs_slots", scene, error: `站位「${id}」没给要改的字段（heading / pose / facing / pos）` };
    slots[idx] = next;
    changed.push({ id, fields, heading: next.heading ?? null, pose: next.pose || "", facing: next.facing || "" });
  }
  // **人工/总控显式改姿势**：这条入口明确允许改 pose（其它写入口默认走姿势锁定，见 positions.js）。
  const saved = await saveSceneRegistry(jobId, scene, { cameras: reg.cameras || [], slots, space: reg.space || null, allowPoseChange: true });
  if (!saved.ok) return { ok: false, tool: "patch_previs_slots", scene, error: `位置契约结构校验未通过：${saved.errors.join("；")}` };
  await logEvent(jobId, { type: "previs", phase: "slots-patched", scene, changed, note: "只改站位字段（朝向/姿势/位置），体量与机位没动" });

  // 默认立刻重渲白模（只渲染这一条路：--no-agent）。
  let renders = [];
  let renderError = "";
  if (args.render !== false) {
    const run = await withBlenderSlot(() => runNode(jobId, RUN_SCRIPT, [jobId, scene, "--no-agent"], { timeoutMs: 15 * 60 * 1000 }), { jobId });
    if (!run.ok) {
      renderError = `改动已落盘，但重渲失败：${run.error || "未知错误"}`;
      await logEvent(jobId, { type: "previs", phase: "slots-render-fail", scene, error: renderError, stderrTail: tail(run.stderr) });
    } else {
      const key = safeName(scene, "scene");
      const previsRes = await readState(jobId, `scene3d/${key}/previs.json`).catch(() => ({ ok: false }));
      renders = (previsRes.ok && Array.isArray(previsRes.data?.renders) ? previsRes.data.renders : []).map((r) => r.rel || r);
      await logEvent(jobId, { type: "previs", phase: "slots-rerendered", scene, renders, note: "改完站位已只重渲白模（没重做体量/机位）" });
    }
  }
  return {
    ok: !renderError,
    tool: "patch_previs_slots", scene,
    changed, renders,
    ...(renderError ? { error: renderError } : {}),
    summary: `「${scene}」已改 ${changed.map((c) => `${c.id}（${c.fields.join("/")}${c.heading != null ? ` heading=${c.heading}` : ""}${c.pose ? ` ${c.pose}` : ""}）`).join("、")}`
      + (args.render === false ? "；按要求没重渲" : renderError ? "；重渲失败" : `；已只重渲白模（${renders.length} 张图）`),
    note: "要再看图就打开 scene3d/<场景>/render/；这里没有重跑 agent、没有改体量与机位。",
  };
}


export async function runPrevisShotsTool(args = {}, ctx = {}) {
  const scene = String(args.scene || "").trim();
  const segment = parseSegIndex(args.segment);
  if (!scene || !isSegIndex(segment)) {
    return { ok: false, tool: "run_previs_shots", error: "需要 scene 与 segment（段号，如 12 / 12-1）" };
  }
  // 同一场同一段不许并发排镜（用户 2026-10-25）：重排要花十几分钟，撞上就是两批方案互相当"最新"。
  const lock = await withStepLock(ctx.jobId, `previs:shots:${scene}:${segment}`, () => runShotsLib({
    scene, segment,
    proposals: args.proposals,
    style: args.style,
    pick: args.pick,
    // 拍板理由：`pick` 与评审推荐不一致时**必填**（lib/previsShots 会拒绝）。程序只透传，不解释。
    reason: args.reason,
    autoPick: args.autoPick === true,
    // 重排整场（计划指纹没变时默认复用；要强制重排才传 replan:true）
    replan: args.replan === true,
    // **只重排这一段**（不整场重排）：验证/人工改一段时用，等价于"被挡回后只重写这一块"。
    scoped: args.scoped === true,
    // 没拍板就不渲（与 lib/previsShots 的口径一致）；显式 render:true 但没 pick 时也如实报错。
    //   autoPick（段循环的准备阶段）等于"由评审推荐来拍板"，所以要渲。
    render: args.render === true || (args.render !== false && (args.pick != null || args.autoPick === true)),
  }, ctx), { label: `排镜头（${scene}·第 ${segment} 段）` });
  if (!lock.acquired) return { ok: false, tool: "run_previs_shots", scene, segment, error: lock.error };
  const out = lock.result;
  if (!out.ok) return { ok: false, tool: "run_previs_shots", scene, segment, error: out.error || "排镜头失败", ...out };
  const videoRel = String(out.videoRel || out.render?.videoRel || out.render?.file || "").trim();
  const warnings = [
    ...(Array.isArray(out.warnings) ? out.warnings : []),
    ...(Array.isArray(out.render?.warnings) ? out.render.warnings : []),
    ...(Array.isArray(out.render?.unsupportedMoves) && out.render.unsupportedMoves.length
      ? [`下游未实现的运镜：${out.render.unsupportedMoves.join("、")}（Blender 会按固定镜头出）`] : []),
  ];
  const artifacts = videoRel ? [{ kind: "video", path: videoRel, scene, segment }] : [];
  await logEvent(ctx.jobId, { type: "previs", phase: "shots-done", scene, segment, videoRel, plan: out.planRel || "", warnings });
  const planBit = out.planRel ? `整场镜头计划 → ${out.planRel}（${Array.isArray(out.derived) ? out.derived.length : 0} 段已派生）` : "";
  return {
    ...out, ok: true, tool: "run_previs_shots", scene, segment, videoRel, warnings, artifacts,
    summary: videoRel
      ? `第 ${segment} 段镜头表已拍板，3D 预演视频 → ${videoRel}${planBit ? `；${planBit}` : ""}`
      : (planBit || `第 ${segment} 段镜头方案已出（未渲视频；给 pick 才会渲）`),
  };
}

// ④ 写出片提示词（四段分工 + 组装）。
export async function runPrevisPromptTool(args = {}, ctx = {}) {
  const scene = String(args.scene || "").trim();
  const segment = parseSegIndex(args.segment);
  if (!scene || !isSegIndex(segment)) {
    return { ok: false, tool: "run_previs_prompt", error: "需要 scene 与 segment（段号，如 12 / 12-1）" };
  }
  let camera = String(args.camera || "").trim();
  if (!camera) {
    const reg = await getSceneRegistry(ctx.jobId, scene).catch(() => null);
    camera = establishingCamera(reg?.cameras || [], "")?.id || "";
  }
  // 同一场同一段不许并发写提示词（用户 2026-10-25）：要跑 4 个 agent，撞上就是两份文字互相当"最新"。
  const lock = await withStepLock(ctx.jobId, `previs:video:${scene}:${segment}`, () => runPrevisVideoPrompt({ scene, segment, shots: args.shots, camera }, ctx), { label: `写提示词（${scene}·第 ${segment} 段）` });
  if (!lock.acquired) return { ok: false, tool: "run_previs_prompt", scene, segment, error: lock.error };
  const out = lock.result;
  if (!out.ok) return { ok: false, tool: "run_previs_prompt", scene, segment, error: out.error || "写提示词失败", ...out };
  // 参考图清单必须与提示词里的 <Picture N> **同序**：新提示词由 previsVideo 按「场景 → 角色」生成，
  //   所以这里用它的 refs 原样重写 refs.json（直接文件引用），避免 enrich 的旧顺序把编号喂错。
  //   **逐项没变就不写**（用户 2026-10-27「内容没变别重写、别顶 mtime」）：refs.json 的 mtime 是下游
  //   「提示词/质检/出片是否过期」的上游之一，反复重写同一份内容会让它们全部误判为新。
  const refs = (Array.isArray(out.refs) ? out.refs : [])
    .map((r, i) => ({
      type: "file",
      name: String(r.label || `参考图 ${i + 1}`),
      file: String(r.rel || ""),
      usage: `出片参考图 ${i + 1}（与提示词 <Picture ${i + 1}> 对应）`,
    }))
    .filter((r) => r.file);
  if (refs.length) {
    const cur = await readState(ctx.jobId, `segments/${segment}/refs.json`).catch(() => ({ ok: false }));
    const curRefs = cur.ok && Array.isArray(cur.data?.refs) ? cur.data.refs : [];
    const same = JSON.stringify(curRefs) === JSON.stringify(refs);
    if (!same) {
      await writeState(ctx.jobId, `segments/${segment}/refs.json`, { refs });
    } else {
      await logEvent(ctx.jobId, {
        type: "previs", agent: PREVIS_VIDEO_AGENT, scene, segment, phase: "refs-unchanged",
        note: "参考图清单与提示词编号逐项一致（内容没变）→ 不重写 refs.json",
      }).catch(() => {});
    }
  }
  return { ...out, ok: true, tool: "run_previs_prompt", scene, segment, refs, summary: `第 ${segment} 段出片提示词已落盘 → ${out.promptRel}（参考图 ${refs.length} 张，编号已对齐）` };
}

// 人工确认（命令行/测试用）：把 pending 全部置 approved。
export async function approvePrevisScenesTool(args = {}, ctx = {}) {
  const jobId = ctx.jobId;
  const run = await runNode(jobId, SCENES_SCRIPT, [jobId, "--approve"], { timeoutMs: 10 * 60 * 1000 });
  if (!run.ok) {
    return { ok: false, tool: "approve_previs_scenes", error: `确认失败：${run.error}`, stderrTail: tail(run.stderr) };
  }
  return { ok: true, tool: "approve_previs_scenes", summary: "场景图审批表已置为 approved（软件模拟；正式流程走工作台 scene_image 闸门）", stdoutTail: tail(run.stdout) };
}
