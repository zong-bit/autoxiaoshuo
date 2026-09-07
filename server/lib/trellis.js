// TRELLIS.2 3D 资产管线：场景单图 → 白膜+烘焙贴图；人物角色表 → 四视图多视图重建。
// 封装 scripts/run-trellis-scene.mjs / run-trellis-character.mjs / split-role-sheet.py。
// 架构：工作台只在 4080 上跑；TRELLIS ComfyUI 在 3080Ti（--listen 0.0.0.0:8288，Tailscale 可达）。
// 脚本在 4080 本地执行，直连远程 ComfyUI 提交工作流，产物经 ComfyUI /view API 下载回本地
// data/generated/——不依赖扫 TRELLIS 机的本地输出目录，3080Ti 上无需跑任何额外进程。
// settings.trellis.baseUrl = TRELLIS ComfyUI 地址（4080 上填 3080Ti 的 Tailscale IP:8288）。
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import sharp from "sharp";
import { DATA_DIR } from "./settings.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execFileP = promisify(execFile);
const ROOT = path.resolve(__dirname, "../..");
// E:\ComfyUI_TRELLIS 仅存在于 3080Ti；不存在时回退系统 python（4080 的 img2scene python 带全套依赖）。
const PY_3080 = "E:\\ComfyUI_TRELLIS\\.venv\\Scripts\\python.exe";
const SCENE_SCRIPT = path.join(ROOT, "scripts/run-trellis-scene.mjs");
const CHAR_SCRIPT = path.join(ROOT, "scripts/run-trellis-character.mjs");
const MV_SCRIPT = path.join(ROOT, "scripts/run-trellis-multiview.mjs");
const RIG_SCRIPT = path.join(ROOT, "scripts/rig-character.mjs");
const SPLIT_SCRIPT = path.join(ROOT, "scripts/split-role-sheet.py");
const GEN_DIR = path.join(ROOT, "data/generated");
const SCENE_DIR = path.join(GEN_DIR, "trellis_scene");
const CHAR_DIR = path.join(GEN_DIR, "trellis_character");
const MV_DIR = path.join(GEN_DIR, "trellis_multiview");
const RIG_DIR = path.join(GEN_DIR, "trellis_rig");
const CHAR_VIEWS_DIR = path.join(GEN_DIR, "trellis_character_views");

async function ensureDir(d) {
  await fs.mkdir(d, { recursive: true });
}

function safeName(name) {
  const s = String(name || "").replace(/[^\w\u4e00-\u9fa5-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "asset";
}

// /media 静态服务 maxAge=1h：GLB 归一化重写后同路径会被浏览器旧缓存盖住（"小盒子"
// 复现主因之一）。URL 带文件 mtime 版本号——文件一变 URL 就变，强制取新。
async function mediaUrl(filePath) {
  const rel = path.relative(path.join(ROOT, "data"), filePath);
  if (!rel || rel.startsWith("..")) return null;
  let v = "";
  try {
    v = `?v=${(await fs.stat(filePath)).mtimeMs}`;
  } catch {}
  return "/media/" + rel.split(path.sep).join("/") + v;
}

async function resolvePy() {
  if (process.env.TRELLIS_PY) return process.env.TRELLIS_PY;
  try {
    await fs.access(PY_3080);
    return PY_3080;
  } catch {
    return "python";
  }
}

function comfyEnv(comfyUrl) {
  return {
    ...process.env,
    TRELLIS_COMFY_URL: comfyUrl || process.env.TRELLIS_COMFY_URL || "http://127.0.0.1:8288",
  };
}

// 空闲管理：TRELLIS ComfyUI(8288) 空闲 15min 自动 /free 释放显存、60min 自动关闭（trellis-watchdog.py）。
// 这里在提交前确保 8288 可达：不可达则调 watchdog(8299) /start 自动拉起，避免用户手动开。
async function ensureTrellisUp(comfyUrl) {
  const base = comfyUrl || process.env.TRELLIS_COMFY_URL || "http://127.0.0.1:8288";
  try {
    const r = await fetch(`${base}/system_stats`, { signal: AbortSignal.timeout(4000) });
    if (r.ok) return;
  } catch {}
  const ctrl = base.replace(/:\d+$/, ":8299");
  let err = `TRELLIS ComfyUI 不可达(${base})`;
  try {
    const r = await fetch(`${ctrl}/start`, { method: "POST", signal: AbortSignal.timeout(200000) });
    const j = await r.json();
    if (j && j.ok) return;
    err = (j && j.error) || err;
  } catch (e) {
    err += `，watchdog 自动启动失败: ${e.message}`;
  }
  throw new Error(err);
}

// Trellis2PreProcessImage 对 RGB 图（无第 4 通道）直接索引 alpha 会崩；上送前统一转不透明 RGBA。
// 用服务端 sharp（两台机器都有）转换，runner 内的 venv 转换只作兜底，机器无关。
async function ensureRgbaPng(file) {
  const buf = await fs.readFile(file);
  const pngSig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  if (pngSig.equals(buf.subarray(0, 8)) && (buf[25] & 0x04) === 0x04) return file;
  // 临时文件名必须进程内并发唯一：Promise.all 四视图并发调用时 Date.now() 会撞名，
  // 两个 sharp 流写同一文件互相覆盖导致损坏（libpng read error），上传后 ComfyUI 解析出空图崩溃。
  const tmp = path.join(os.tmpdir(), `trellis_rgba_${Date.now()}_${process.pid}_${Math.random().toString(36).slice(2, 8)}.png`);
  await sharp(buf).ensureAlpha().png().toFile(tmp);
  return tmp;
}

// 场景：单图 → 白膜 OBJ(地板归一化) + 烘焙贴图 GLB
export async function runTrellisScene(imagePath, options = {}) {
  if (!imagePath) throw new Error("缺少 imagePath");
  await fs.access(imagePath);
  await ensureDir(SCENE_DIR);
  const base = path.join(SCENE_DIR, safeName(options.name || path.basename(imagePath).replace(/\.[^.]+$/, "")));
  const outBase = `${base}_${Date.now()}`;
  const faces = Number(options.targetFaces) || 15000;
  const rgbaPath = await ensureRgbaPng(imagePath);
  await ensureTrellisUp(options.comfyUrl);
  const { stdout } = await execFileP("node", [SCENE_SCRIPT, rgbaPath, outBase, String(faces)], {
    timeout: options.timeout || 30 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
    env: comfyEnv(options.comfyUrl),
  });
  const objPath = outBase + ".obj";
  const glbPath = outBase + "_tex.glb";
  await fs.access(objPath);
  await fs.access(glbPath);
  return { objPath, glbPath, stdout: stdout.slice(-3000), kind: "scene" };
}

// 场景白膜（带缓存，主流程用）：同一张场景图只重建一次，产物按图名落盘复用。
// 返回可直接挂到白膜确认门的 whiteMembrane 数据（glbUrl 优先，objUrl 兜底显示）。
export async function ensureTrellisScene(imagePath, options = {}) {
  if (!imagePath) throw new Error("缺少 imagePath");
  await fs.access(imagePath);
  await ensureDir(SCENE_DIR);
  const key = safeName(options.name || path.basename(imagePath).replace(/\.[^.]+$/, ""));
  const base = path.join(SCENE_DIR, key);
  const objPath = base + ".obj";
  const glbPath = base + "_tex.glb";
  const metaPath = base + "_tex.json";
  let cached = false;
  try {
    await fs.access(glbPath);
    await fs.access(metaPath);
    cached = true;
  } catch {
    cached = false;
  }
  if (!cached) {
    const faces = Number(options.targetFaces) || 15000;
    const rgbaPath = await ensureRgbaPng(imagePath);
    // 与 runTrellisScene 一致：提交前确保 8288 可达（不可达则 watchdog 自动拉起），
    // 否则 8288 空闲被关后主流程会直接卡在脚本 waitComfy 报"不可达"。
    await ensureTrellisUp(options.comfyUrl);
    await execFileP("node", [SCENE_SCRIPT, rgbaPath, base, String(faces)], {
      timeout: options.timeout || 30 * 60 * 1000,
      maxBuffer: 16 * 1024 * 1024,
      env: comfyEnv(options.comfyUrl),
    });
  }
  await fs.access(glbPath);
  await fs.access(objPath);
  let meta = {};
  try {
    meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
  } catch {}
  return {
    glbPath,
    objPath,
    glbUrl: await mediaUrl(glbPath),
    objUrl: await mediaUrl(objPath),
    cached,
    meta,
    kind: "scene",
  };
}

// 人物：角色表(单张多视图)自动切割 → 四视图多视图重建 → 低面数白膜 + 贴图
export async function runTrellisCharacter(input, options = {}) {
  const faces = Number(options.targetFaces) || 8000;
  const height = Number(options.height) || 1.75;
  let views;
  if (input.views && input.views.length === 4) {
    views = await Promise.all(input.views.map((v) => ensureRgbaPng(v)));
  } else if (input.roleSheetPath) {
    await fs.access(input.roleSheetPath);
    await ensureDir(CHAR_VIEWS_DIR);
    const viewsDir = path.join(CHAR_VIEWS_DIR, `${safeName(options.name || path.basename(input.roleSheetPath, path.extname(input.roleSheetPath)))}_${Date.now()}`);
    const py = await resolvePy();
    const { stdout } = await execFileP(py, [SPLIT_SCRIPT, input.roleSheetPath, viewsDir, String(Number(options.viewCount) || 4)], {
      timeout: 5 * 60 * 1000,
      maxBuffer: 8 * 1024 * 1024,
    });
    views = ["view_1.png", "view_2.png", "view_3.png", "view_4.png"].map((f) => path.join(viewsDir, f));
    for (const v of views) await fs.access(v);
    // 角色表实际结构（生成模板行为，已验证 3 张）：view_1=面部特写、view_2=全身正面、
    // view_3=全身侧面（面朝画面右＝右视图）、view_4=全身背面。面部特写与全身视图比例
    // 冲突——直接当 front 会把几何撑成"宽臀窄肩"畸形（fisher_v1 实测），必须丢弃；
    // 左视图缺失→右视图水平镜像近似（人物左右近似对称，低面数只要轮廓）。
    const frontView = views[1];
    const rightView = views[2];
    const backView = views[3];
    const leftMirrorPath = path.join(viewsDir, "view_left_mirror.png");
    await sharp(rightView).flop().png().toFile(leftMirrorPath);
    views = [frontView, leftMirrorPath, backView, rightView];
    // 切割产物可能是 RGB PNG（无 alpha 通道），上送前统一 sharp 转 RGBA（机器无关，
    // 脚本内 venv 兜底转换仅在 3080Ti 本地跑时可用）。
    views = await Promise.all(views.map((v) => ensureRgbaPng(v)));
    var splitLog = stdout;
  } else {
    throw new Error("需要 roleSheetPath 或 views(4张图路径)");
  }
  await ensureDir(CHAR_DIR);
  const base = options.fixedBase || path.join(CHAR_DIR, `${safeName(options.name || "character")}_${Date.now()}`);
  await ensureTrellisUp(options.comfyUrl);
  const { stdout } = await execFileP("node", [CHAR_SCRIPT, views[0], views[1], views[2], views[3], base, String(faces), String(Number(options.textureSize) || 2048), String(height)], {
    timeout: options.timeout || 30 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
    env: comfyEnv(options.comfyUrl),
  });
  const objPath = base + ".obj";
  const glbPath = base + "_tex.glb";
  await fs.access(objPath);
  await fs.access(glbPath);
  return { objPath, glbPath, views, stdout: stdout.slice(-3000), splitLog, kind: "character" };
}

// 人物白膜（带缓存，白膜确认门用）：同一张角色表只重建一次，产物按角色名落盘复用。
// 返回 { glbUrl, heightMeters, cached, meta }，供确认卡直接加载替换胶囊人偶。
export async function ensureTrellisCharacter(roleSheetPath, options = {}) {
  if (!roleSheetPath) throw new Error("缺少 roleSheetPath");
  await fs.access(roleSheetPath);
  await ensureDir(CHAR_DIR);
  const key = safeName(options.name || path.basename(roleSheetPath, path.extname(roleSheetPath)));
  const base = path.join(CHAR_DIR, key);
  const objPath = base + ".obj";
  const glbPath = base + "_tex.glb";
  const metaPath = base + "_tex.json";
  let cached = false;
  try {
    await fs.access(glbPath);
    await fs.access(metaPath);
    cached = true;
  } catch {
    cached = false;
  }
  if (!cached) {
    await runTrellisCharacter({ roleSheetPath }, { ...options, name: null, fixedBase: base });
  }
  await fs.access(glbPath);
  let meta = {};
  try {
    meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
  } catch {}
  return {
    glbPath,
    objPath,
    glbUrl: await mediaUrl(glbPath),
    objUrl: await mediaUrl(objPath),
    cached,
    meta,
    kind: "character",
  };
}

// 房间：双视角(前/后)联合重建 → 白膜 OBJ + 烘焙贴图 GLB（层高归一，含内间）
export async function runTrellisMultiview(frontPath, backPath, options = {}) {
  if (!frontPath || !backPath) throw new Error("缺少 frontPath/backPath");
  await fs.access(frontPath);
  await fs.access(backPath);
  await ensureDir(MV_DIR);
  const base = path.join(MV_DIR, safeName(options.name || "room"));
  const outBase = options.fixedBase || `${base}_${Date.now()}`;
  const faces = Number(options.targetFaces) || 15000;
  const texSize = Number(options.textureSize) || 2048;
  const frontRgba = await ensureRgbaPng(frontPath);
  const backRgba = await ensureRgbaPng(backPath);
  await ensureTrellisUp(options.comfyUrl);
  const { stdout } = await execFileP("node", [MV_SCRIPT, frontRgba, backRgba, outBase, String(faces), String(texSize)], {
    timeout: options.timeout || 30 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
    env: comfyEnv(options.comfyUrl),
  });
  const objPath = outBase + ".obj";
  const glbPath = outBase + "_tex.glb";
  await fs.access(objPath);
  await fs.access(glbPath);
  return { objPath, glbPath, stdout: stdout.slice(-3000), kind: "multiview" };
}

// 房间白膜（带缓存）：同一组双视角只重建一次，产物按名落盘复用。
export async function ensureTrellisMultiview(frontPath, backPath, options = {}) {
  if (!frontPath || !backPath) throw new Error("缺少 frontPath/backPath");
  await fs.access(frontPath);
  await fs.access(backPath);
  await ensureDir(MV_DIR);
  const key = safeName(options.name || "room");
  const base = path.join(MV_DIR, key);
  const objPath = base + ".obj";
  const glbPath = base + "_tex.glb";
  const metaPath = base + "_tex.json";
  let cached = false;
  try {
    await fs.access(glbPath);
    await fs.access(metaPath);
    cached = true;
  } catch {
    cached = false;
  }
  if (!cached) {
    await runTrellisMultiview(frontPath, backPath, { ...options, name: null, fixedBase: base });
  }
  await fs.access(glbPath);
  await fs.access(objPath);
  let meta = {};
  try {
    meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
  } catch {}
  return {
    glbPath,
    objPath,
    glbUrl: await mediaUrl(glbPath),
    objUrl: await mediaUrl(objPath),
    cached,
    meta,
    kind: "multiview",
  };
}

// 人物动作绑定：静态角色 GLB + Quaternius 动作库(53骨骼+46动画) → 带骨骼+动画的 GLB。
// 依赖 Blender 便携版(W:\Blender) 与动作库(W:\data\pose_library)，均在 4080 本地；
// 通过 scripts/rig-character.mjs 无头调用 Blender 做权重转移绑定。
export async function runCharacterRig(inputGlb, options = {}) {
  if (!inputGlb) throw new Error("缺少 inputGlb");
  await fs.access(inputGlb);
  await ensureDir(RIG_DIR);
  const base = path.join(RIG_DIR, safeName(options.name || path.basename(inputGlb).replace(/\.[^.]+$/, "")));
  const outGlb = options.fixedBase ? `${options.fixedBase}_rig.glb` : `${base}_${Date.now()}_rig.glb`;
  const height = Number(options.height) || 1.75;
  const { stdout } = await execFileP("node", [RIG_SCRIPT, inputGlb, outGlb, String(height)], {
    timeout: options.timeout || 20 * 60 * 1000,
    maxBuffer: 16 * 1024 * 1024,
  });
  await fs.access(outGlb);
  return { glbPath: outGlb, stdout: stdout.slice(-3000), kind: "rig" };
}

// 人物动作绑定（带缓存）：同一角色 GLB 只绑定一次，产物按名落盘复用。
export async function ensureCharacterRig(inputGlb, options = {}) {
  if (!inputGlb) throw new Error("缺少 inputGlb");
  await fs.access(inputGlb);
  await ensureDir(RIG_DIR);
  const key = safeName(options.name || path.basename(inputGlb).replace(/\.[^.]+$/, ""));
  const base = path.join(RIG_DIR, key);
  const glbPath = base + "_rig.glb";
  let cached = false;
  try {
    await fs.access(glbPath);
    cached = true;
  } catch {
    cached = false;
  }
  if (!cached) {
    await runCharacterRig(inputGlb, { ...options, name: null, fixedBase: base });
  }
  await fs.access(glbPath);
  return { glbPath, glbUrl: await mediaUrl(glbPath), cached, kind: "rig" };
}

async function listDir(d, kind) {
  let entries;
  try {
    entries = await fs.readdir(d, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const e of entries) {
    if (!e.isFile() || !/\.glb$/i.test(e.name)) continue;
    const base = e.name.replace(/\.glb$/i, "");
    const glbPath = path.join(d, e.name);
    const st = await fs.stat(glbPath);
    const metaPath = path.join(d, base.replace(/_tex$/, "") + "_tex.json");
    let meta = {};
    try {
      meta = JSON.parse(await fs.readFile(metaPath, "utf8"));
    } catch {}
    out.push({
      ...meta,
      kind,
      name: base.replace(/_tex$/, ""),
      glb: e.name,
      glbUrl: await mediaUrl(glbPath),
      objUrl: meta.objUrl ? `/media/${path.relative(path.join(ROOT, "data"), path.join(d, meta.objUrl)).split("\\").join("/")}` : null,
      createdAt: st.mtimeMs,
    });
  }
  out.sort((a, b) => b.createdAt - a.createdAt);
  return out;
}

export async function listTrellisModels() {
  return [...(await listDir(SCENE_DIR, "scene")), ...(await listDir(CHAR_DIR, "character")), ...(await listDir(MV_DIR, "multiview"))];
}

// ---- 图库图片 ↔ TRELLIS 3D 资产关联（参考图卡片 3D 标记用）----
// 缓存键规则与生成路径一致：角色＝图库 label（人物名，jobs 按名匹配参考图），
// 场景＝上传文件名 stem（generateSceneWhiteMembrane 用 filename 无后缀作 name）。

export function trellisAssetBase(image) {
  if (!image) return null;
  if (image.kind === "character") {
    const label = String(image.label || "").trim();
    if (!label) return null;
    return { dir: CHAR_DIR, key: safeName(label), kind: "character" };
  }
  if (image.kind === "scene") {
    const stem = path.parse(String(image.filename || "")).name;
    if (!stem) return null;
    return { dir: SCENE_DIR, key: safeName(stem), kind: "scene" };
  }
  return null;
}

async function trellisAssetPaths(image) {
  const base = trellisAssetBase(image);
  if (!base) return null;
  return {
    ...base,
    objPath: path.join(base.dir, base.key + ".obj"),
    glbPath: path.join(base.dir, base.key + "_tex.glb"),
    metaPath: path.join(base.dir, base.key + "_tex.json"),
  };
}

export async function findTrellisAssetForImage(image) {
  const p = await trellisAssetPaths(image);
  if (!p) return null;
  try {
    await fs.access(p.glbPath);
  } catch {
    return null;
  }
  let meta = {};
  try {
    meta = JSON.parse(await fs.readFile(p.metaPath, "utf8"));
  } catch {}
  return {
    imageId: image.id,
    key: p.key,
    kind: p.kind,
    glbUrl: await mediaUrl(p.glbPath),
    objUrl: await mediaUrl(p.objPath),
    meta,
  };
}

export async function listImageTrellisAssets(images) {
  const map = {};
  for (const image of Array.isArray(images) ? images : []) {
    const asset = await findTrellisAssetForImage(image);
    if (asset) map[image.id] = asset;
  }
  return map;
}

export async function deleteTrellisAsset({ key, kind }) {
  const clean = safeName(key);
  const dir = kind === "character" ? CHAR_DIR : kind === "scene" ? SCENE_DIR : null;
  if (!dir) throw new Error("未知资产类型（需 character 或 scene）");
  const files = [clean + ".obj", clean + "_tex.glb", clean + "_tex.json"];
  const removed = [];
  for (const f of files) {
    try {
      await fs.unlink(path.join(dir, f));
      removed.push(f);
    } catch {}
  }
  if (!removed.length) throw new Error(`未找到 3D 资产「${clean}」的缓存文件`);
  return { removed };
}

// 资产集归档用：该图片对应的存在于磁盘的 3D 资产文件（obj/glb/json）绝对路径列表。
export async function trellisAssetFilesForImage(image) {
  const p = await trellisAssetPaths(image);
  if (!p) return [];
  const files = [];
  for (const f of [p.objPath, p.glbPath, p.metaPath]) {
    try {
      await fs.access(f);
      files.push(f);
    } catch {}
  }
  return files;
}
