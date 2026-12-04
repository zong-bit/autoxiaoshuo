// 资产集（**全局素材库**：跨任务、独立存在，唯一一份实现）＋ 任务「参考图」视图（只读）。
//
// 一、资产集（素材库）：每张素材一个目录 `v2/data/_assets/<assetId>/`（原图 + meta.json）。
//     **与任务目录平级、互不隶属**——素材不属于任何任务；它只是"用户自己的图库"，
//     用途是新建任务时一次性多选（以及平时管理素材）。字段见 meta.json 的 buildMeta。
//     · **收两类文件**：图片（kind=character/scene/prop/transition/other）与**音频参考**
//       （kind=audio，wav/mp3/flac/m4a/aac/ogg/opus；无宽高）——用户 2026-10-07 要求「资产集里也放个音频的参考集」。
//     · 任务引用素材：新建任务时把选中的素材 id 交给服务端，由 attachLibraryAssetsToJob 把文件
//       **复制**进该任务 uploads/（任务自包含、可复现；任务删了素材仍在）。引用记录写 uploads/_library-refs.json。
//     · 音频参考走 **copyAssetIntoJobUploads**（逐条、最多 3 条、不写 _library-refs.json）→ 落 jobSettings.audioRefs。
//     · 素材被哪些任务引用：扫各任务 uploads/_library-refs.json（usedBy）。
//
// 二、任务「参考图」（**不是**资产集）：listJobAssets = 某任务 uploads/（上传 + 引用的素材副本）
//     + 各表 image 引用的图（agent 产出的定妆图/场景图/道具图/转场图）。只读、条目都带 jobId。
//
// 三、收纳进库 collectJobAssets：任务产出的参考图**显式**复制进素材库（去重，绝不自动偷偷塞）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR, ASSETS_DIR, OLD_DATA_DIR, jobDir, stateFile, safeName, parseSegIndex, isSegIndex } from "./paths.js";
import { TABLES, refsListOf } from "./tables.js";
import { readState } from "./state.js";

// 图片类扩展名（与 server.js / httpUtil.js 的 MEDIA_TYPES 图片白名单一致）。
const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;
// 音频类扩展名（用户 2026-10-07：资产集要能放"音频参考"——人声固定用的参考音频）。
export const AUDIO_EXT = /\.(wav|mp3|flac|m4a|aac|ogg|opus)$/i;
// 素材类型闭集（character/scene/prop/transition 与 TABLES 同源；另加 audio（音频参考）与 other）。meta.json 字段名＝kind。
// 注：2026-10-08 曾把「角色表」当 cast 素材收进来；后撤掉——角色表是**任务集里的整体文本**（presets.js 的 castSheet），
// 不该混在"全局图/音素材库"里（否则任务里看不见它被引用，且"素材"混进两种东西）。所以这里**只收图片与音频**。
export const ASSET_KINDS = ["character", "scene", "prop", "transition", "audio", "other"];
const KIND_LABELS = { character: "角色", scene: "场景", prop: "道具", transition: "转场", audio: "音频", other: "其它" };
// 任务「参考图」条目的中文类型（与素材库的 kind 标签分开：这里强调"是哪类参考图"）。
const TASK_LABELS = { character: "角色定妆图", scene: "场景底图", prop: "道具单品图", transition: "转场图", other: "其它", upload: "用户上传素材" };
// 可"收纳进库"的任务参考图类型。
const COLLECTABLE = ["character", "scene", "prop", "transition"];
const META_FILE = "meta.json";

function label(kind) { return KIND_LABELS[kind] || kind || KIND_LABELS.other; }
function safeKind(v) {
  const k = String(v ?? "").trim().toLowerCase();
  return ASSET_KINDS.includes(k) ? k : "other";
}
// kind 给的是否合法（PATCH 用它：非法值如实报错，不静默改成 other）。
function isKind(v) { return ASSET_KINDS.includes(String(v ?? "").trim().toLowerCase()); }

// —— 上传落名（唯一一份实现，server.js 也 import 这个）——
export function safeUploadName(rawName) {
  const base = path.basename(String(rawName || "").replace(/\\/g, "/"));
  let name = safeName(base, "upload").replace(/^\.+/, "");
  if (!name || name === "." || name === "..") name = "upload";
  return name;
}

// 在 dir 内找一个不重名的文件名（同名自动加 -1/-2…）。
export async function uniqueWriteName(dir, name) {
  const ext = path.extname(name);
  const stem = name.slice(0, name.length - ext.length) || "upload";
  let candidate = name;
  for (let i = 1; i < 1000; i += 1) {
    if (!(await fs.access(path.join(dir, candidate)).then(() => true).catch(() => false))) return candidate;
    candidate = `${stem}-${i}${ext}`;
  }
  return `${stem}-${Date.now()}${ext}`;
}

// —— 从图片字节里读宽高（PNG/JPEG/GIF/WebP）；读不出就如实给 0，不猜。 ——
function imageSize(buf) {
  if (!buf || buf.length < 24) return { width: 0, height: 0 };
  // PNG：89 'PNG'，IHDR 宽高在偏移 16/20（大端）
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) {
    return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  }
  // GIF：'GIF87a'/'GIF89a'，逻辑屏宽高在 6/8（小端 16 位）
  if (buf.slice(0, 3).toString("latin1") === "GIF") {
    return { width: buf.readUInt16LE(6), height: buf.readUInt16LE(8) };
  }
  // WebP：RIFF....WEBP + 子块
  if (buf.length >= 30 && buf.slice(0, 4).toString("latin1") === "RIFF" && buf.slice(8, 12).toString("latin1") === "WEBP") {
    const fourcc = buf.slice(12, 16).toString("latin1");
    if (fourcc === "VP8X") {
      const w = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
      const h = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
      return { width: w, height: h };
    }
    if (fourcc === "VP8 ") return { width: buf.readUInt16LE(26) & 0x3fff, height: buf.readUInt16LE(28) & 0x3fff };
    if (fourcc === "VP8L") {
      const b = buf.readUInt32LE(21);
      return { width: (b & 0x3fff) + 1, height: ((b >> 14) & 0x3fff) + 1 };
    }
  }
  // JPEG：0xFFD8 起，扫 SOFn 段
  if (buf[0] === 0xff && buf[1] === 0xd8) {
    let i = 2;
    while (i + 9 < buf.length) {
      if (buf[i] !== 0xff) { i += 1; continue; }
      const marker = buf[i + 1];
      if (marker === 0xd8 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) { i += 2; continue; }
      const len = buf.readUInt16BE(i + 2);
      if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
        return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
      }
      i += 2 + len;
    }
  }
  return { width: 0, height: 0 };
}

// —— 目录/meta 读写（每张素材一个目录，唯一一份实现）——
function assetDir(id) { return path.join(ASSETS_DIR, safeName(id, "asset")); }
function metaPath(id) { return path.join(assetDir(id), META_FILE); }

async function readMeta(id) {
  try {
    const data = JSON.parse(await fs.readFile(metaPath(id), "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error; // meta 坏了就抛（如实），不静默当没有
  }
}

function buildMeta({ id, name, kind, note, filename, width, height, bytes, sourceJobId, legacyId = null, createdAt }) {
  const now = new Date().toISOString();
  return {
    id,
    name: String(name || "").trim() || id,
    kind: safeKind(kind),
    note: String(note || "").trim(),
    filename,
    width: Number(width) || 0,
    height: Number(height) || 0,
    bytes: Number(bytes) || 0,
    createdAt: createdAt || now,
    updatedAt: now,
    sourceJobId: sourceJobId || null, // 从哪来的（可空）；**不隶属**那个任务
    ...(legacyId ? { legacyId } : {}),
  };
}

async function writeMeta(meta) {
  const dir = assetDir(meta.id);
  await fs.mkdir(dir, { recursive: true });
  // 临时名**唯一**（pid+时间戳，同 state.js/settings.js）：防并发写同一素材时互抢固定 .tmp 名。
  const tmp = `${metaPath(meta.id)}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  await fs.rename(tmp, metaPath(meta.id));
}

// 读取时实时补 ready/bytes/kindLabel（不落盘），bytes 以磁盘真实大小为准（文件不在＝0/ready:false）。
async function withBytes(entry) {
  let bytes = 0;
  let ready = false;
  try {
    const stat = await fs.stat(path.join(assetDir(entry.id), entry.filename));
    bytes = stat.size;
    ready = stat.isFile();
  } catch { ready = false; }
  // file：与 filename 同值（客户端契约用 file；老接口一直叫 filename，两个都给，避免二次改）
  return { ...entry, kindLabel: label(entry.kind), ready, bytes, file: entry.filename };
}

// 扫各任务的引用记录：assetId → [jobId...]（素材被哪些任务引用）。
async function scanUsedBy() {
  const map = new Map();
  let ids = [];
  try {
    ids = (await fs.readdir(DATA_DIR, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch { return map; }
  for (const id of ids) {
    if (id === "_assets" || id === "_presets") continue; // 素材库/任务集本身不是任务
    let text;
    try { text = await fs.readFile(path.join(jobDir(id), "uploads", "_library-refs.json"), "utf8"); } catch { continue; }
    let refs = [];
    try { refs = JSON.parse(text)?.refs || []; } catch { continue; }
    for (const r of refs) {
      const aid = String(r?.assetId || "");
      if (!aid) continue;
      if (!map.has(aid)) map.set(aid, []);
      const list = map.get(aid);
      if (!list.includes(id)) list.push(id);
    }
  }
  return map;
}

// —— 资产集：列表（?kind= 过滤、?limit= 截断）——
export async function listAssets({ kind = "", limit = 500 } = {}) {
  let dirs = [];
  try {
    dirs = (await fs.readdir(ASSETS_DIR, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, dir: ASSETS_DIR, count: 0, total: 0, limit, truncated: false, items: [] };
    throw error;
  }
  const items = [];
  for (const id of dirs) {
    const meta = await readMeta(id);
    if (!meta) continue; // 没有 meta.json 的目录不算素材（不猜、不硬算）
    items.push(await withBytes(meta));
  }
  items.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  const filtered = kind ? items.filter((a) => a.kind === safeKind(kind)) : items;
  const cap = Math.max(1, Math.min(5000, Number(limit) || 500));
  const capped = filtered.slice(0, cap);
  const usedBy = await scanUsedBy();
  for (const it of capped) it.usedBy = usedBy.get(it.id) || [];
  return { ok: true, dir: ASSETS_DIR, count: capped.length, total: filtered.length, limit: cap, truncated: filtered.length > cap, items: capped };
}

// —— 资产集：入库（multipart 的 file parts → 每张一个目录 + meta.json）——
// files: [{filename, body}]；meta: {name,kind,note}；sourceJobId 由调用方给（可空）。
export async function addAssets({ files = [], meta = {}, sourceJobId = null, legacyId = null } = {}) {
  await fs.mkdir(ASSETS_DIR, { recursive: true });
  const added = [];
  const skipped = [];
  for (const f of files) {
    const original = String(f.filename || "").trim();
    if (!f.body?.length) { skipped.push({ name: original, reason: "空文件" }); continue; }
    const ext = path.extname(original).toLowerCase();
    // 只收两类：图片（png/jpg/webp/gif）与音频（wav/mp3/flac/m4a/aac/ogg/opus，kind=audio 的"音频参考"）。
    // 其余一律**如实跳过**（不装作收下）——尤其是文本类（.md/.txt）：那是**任务集里的角色表**，不走素材库。
    const isImage = IMAGE_EXT.test(ext);
    const isAudio = AUDIO_EXT.test(ext);
    if (!isImage && !isAudio) {
      skipped.push({ name: original, reason: `不是图片、也不是音频（素材库只收图片 png/jpg/jpeg/webp/gif 与音频 wav/mp3/flac/m4a/aac/ogg/opus，实际 ${ext || "无扩展名"}）` });
      continue;
    }
    const id = `asset-${crypto.randomBytes(4).toString("hex")}`;
    const filename = safeUploadName(original);
    await fs.mkdir(assetDir(id), { recursive: true });
    await fs.writeFile(path.join(assetDir(id), filename), f.body);
    const dim = isImage ? imageSize(f.body) : { width: 0, height: 0 }; // 音频没有宽高，如实给 0（不猜）
    const stem = path.basename(original, ext) || id;
    const entry = buildMeta({
      id, name: String(meta.name || "").trim() || stem,
      // 音频按识别结果落 kind（上传音频不必让调用方再传 kind=audio）
      kind: isAudio ? (meta.kind || "audio") : meta.kind,
      note: meta.note,
      filename, width: dim.width, height: dim.height, bytes: f.body.length, sourceJobId, legacyId,
    });
    await writeMeta(entry);
    added.push(await withBytes(entry));
  }
  return { ok: true, count: added.length, added, skipped };
}

// —— 资产集：改名 / 改类型 / 改用途备注（PATCH）——
export async function patchAsset(id, patch = {}) {
  const meta = await readMeta(id);
  if (!meta) return { ok: false, missing: true, error: `素材库里没有这个 id：${id}` };
  const next = { ...meta };
  const changed = {};
  if (patch.name !== undefined) {
    const name = String(patch.name).trim();
    if (!name) return { ok: false, error: "name 不能为空（要改就改成非空字符串）" };
    if (name !== next.name) changed.name = { from: next.name, to: name };
    next.name = name;
  }
  if (patch.kind !== undefined) {
    if (!isKind(patch.kind)) return { ok: false, error: `kind 非法：${patch.kind}（只允许 ${ASSET_KINDS.join("/")}）` };
    const kind = safeKind(patch.kind);
    if (kind !== next.kind) changed.kind = { from: next.kind, to: kind };
    next.kind = kind;
  }
  if (patch.note !== undefined) {
    const note = String(patch.note).trim();
    if (note !== next.note) changed.note = { from: next.note, to: note };
    next.note = note;
  }
  if (Object.keys(changed).length === 0) {
    return { ok: true, unchanged: true, asset: await withBytes(next), changed, note: "没有任何字段变化（未写盘）" };
  }
  next.updatedAt = new Date().toISOString();
  await writeMeta(next);
  return { ok: true, changed, asset: await withBytes(next) };
}

// —— 资产集：删除（**直接删除、不归档、不可恢复** —— 用户明确要求不再保留历史归档）——
// 直接删 v2/data/_assets/<id>/ 整目录。删失败**如实报错**（不假装删了）。
export async function deleteAsset(id) {
  const meta = await readMeta(id);
  if (!meta) return { ok: false, missing: true, error: `素材库里没有这个 id：${id}` };
  try {
    await fs.rm(assetDir(id), { recursive: true, force: true });
  } catch (error) {
    return { ok: false, error: `删除失败（素材仍在）：${String(error?.message || error)}` };
  }
  return { ok: true, asset: meta, deleted: true, direct: true, recoverable: false };
}

// 按 id 取素材文件的**安全**绝对路径（只允许 v2/data/_assets 之内的文件）。
export async function resolveAssetFile(id) {
  const meta = await readMeta(id);
  if (!meta) return { status: 404, error: `素材库里没有这个 id：${id}` };
  const abs = path.resolve(assetDir(id), String(meta.filename || ""));
  const root = path.resolve(ASSETS_DIR);
  if (abs === root || !abs.startsWith(root + path.sep)) return { status: 403, error: "路径越界：素材文件必须在 v2/data/_assets 之内" };
  const stat = await fs.stat(abs).catch(() => null);
  if (!stat || !stat.isFile()) return { status: 404, error: `素材文件不在了：${meta.filename}` };
  return { ok: true, abs, entry: await withBytes(meta), bytes: stat.size };
}

// —— 任务 ← 资产集：把选中的素材**复制**进任务 uploads/，并写下引用记录 ——
// append=true：**给已有任务补图**（用户 2026-12-03：总控让补人物图，得有地方从资产集挂图）——
//   保留原记录、按 assetId 去重，只追加新条目；append=false（新建任务）保持原来的整份重写。
export async function attachLibraryAssetsToJob(jobId, assetIds = [], { append = false } = {}) {
  const uploadsDir = path.join(jobDir(jobId), "uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  const prev = append ? await readJobLibraryRefs(jobId) : { refs: [], missing: [] };
  const already = new Set((prev.refs || []).map((r) => String(r?.assetId || "")).filter(Boolean));
  const refs = [];
  const skipped = [];
  const missing = [];
  for (const raw of assetIds) {
    const id = String(raw || "").trim();
    if (!id) continue;
    if (already.has(id)) { skipped.push({ assetId: id, reason: "该素材已经在本任务里了（未重复复制）" }); continue; }
    const meta = await readMeta(id);
    if (!meta) { missing.push(id); continue; }
    const src = path.join(assetDir(id), String(meta.filename || ""));
    if (!(await fs.access(src).then(() => true).catch(() => false))) { missing.push(id); continue; }
    const ext = path.extname(meta.filename);
    const desired = safeUploadName(`${meta.name || meta.originalName || meta.id}${ext}`);
    const name = await uniqueWriteName(uploadsDir, desired);
    await fs.copyFile(src, path.join(uploadsDir, name));
    const stat = await fs.stat(path.join(uploadsDir, name)).catch(() => ({ size: 0 }));
    // note（用途备注）必须一起带进引用记录：userRefFacts 会把它当「用户备注」列给模型，
    //   场景布局（previsSpace.sceneUserNote）也把它当**硬事实**（例「3列×3层=9 张」）——
    //   2026-12-03 实障：这里漏了 note，导致资产的用途备注在新建任务后全部丢失。
    refs.push({
      assetId: meta.id, name: meta.name, kind: meta.kind, kindLabel: label(meta.kind),
      note: String(meta.note || ""), file: `uploads/${name}`, bytes: stat.size,
    });
  }
  const allMissing = [...new Set([...(prev.missing || []).map((m) => (typeof m === "string" ? m : m?.assetId)).filter(Boolean), ...missing])];
  const allRefs = append ? [...(prev.refs || []), ...refs] : refs;
  await fs.writeFile(path.join(uploadsDir, "_library-refs.json"),
    `${JSON.stringify({
      jobId, at: new Date().toISOString(),
      note: append
        ? "本任务参考图——新建时从资产集选中/运行中从资产集补入 → 复制进 uploads/（是素材的副本；任务删了素材仍在）"
        : "本任务参考图——新建时从资产集选中 → 复制进 uploads/（是素材的副本；任务删了素材仍在）",
      refs: allRefs, missing: allMissing,
    }, null, 2)}\n`, "utf8");
  return { refs, skipped, missing, allRefs };
}

// —— 任务 ← 资产集的**单个音频**素材：复制进 uploads/ 并返回落名（**不写** _library-refs.json）——
// 为什么单独一份：音频参考**不是"参考图"**（userRefFacts 只列图片）；混进 _library-refs 会被当成
// "引用的素材副本不在 uploads/ 里"的**假缺失**。用途：新建任务时 jobSettings.audioRefs 指向它
// （出片时 media.js 会自动上传并挂到 H3 的 ref_audios 做人声固定）。
export async function copyAssetIntoJobUploads(jobId, assetId) {
  const id = String(assetId || "").trim();
  if (!id) return { ok: false, error: "没有给素材 id" };
  const meta = await readMeta(id);
  if (!meta) return { ok: false, missing: true, error: `素材库里没有这个 id：${id}` };
  const src = path.join(assetDir(id), String(meta.filename || ""));
  if (!(await fs.access(src).then(() => true).catch(() => false))) return { ok: false, missing: true, error: `素材文件不在了：${meta.filename}` };
  const uploadsDir = path.join(jobDir(jobId), "uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  const ext = path.extname(meta.filename);
  const desired = safeUploadName(`${meta.name || meta.id}${ext}`);
  const name = await uniqueWriteName(uploadsDir, desired);
  await fs.copyFile(src, path.join(uploadsDir, name));
  const stat = await fs.stat(path.join(uploadsDir, name)).catch(() => ({ size: 0 }));
  return { ok: true, name, file: `uploads/${name}`, assetId: meta.id, assetName: meta.name, kind: meta.kind, bytes: stat.size };
}

// 读某任务的素材引用记录（没有就如实空）。
export async function readJobLibraryRefs(jobId) {
  try {
    const text = await fs.readFile(path.join(jobDir(jobId), "uploads", "_library-refs.json"), "utf8");
    const data = JSON.parse(text);
    return { refs: Array.isArray(data?.refs) ? data.refs : [], missing: Array.isArray(data?.missing) ? data.missing : [], at: data?.at || "" };
  } catch {
    return { refs: [], missing: [], at: "" };
  }
}

// —— 任务「参考图」视图：uploads/（上传 + 引用的素材副本）+ 各表 image 引用的图（agent 产出）——
async function statBytes(jobId, rel) {
  if (!rel) return 0;
  try { return (await fs.stat(stateFile(jobId, rel))).size; } catch { return 0; }
}

function entryOf({ type, name, owner = "", usage = "", imageId = "", file = "", ready = false, bytes = 0, note = "", jobId, origin = "agent", referencedBy = [] }) {
  const typeLabel = TASK_LABELS[type] || label(type);
  return { type, typeLabel, name, owner, usage, imageId, file, ready, bytes, note, jobId, origin, referencedBy };
}

// 扫各段的 refs.json：文件路径 / (type+name) → 被哪些段引用（供"这张图被哪些段引用"如实展示）。
// 只做结构：读 refs.json 的 refs 数组，按 file 与 type:name 建索引；读不到就当空（不假装有引用）。
async function scanSegmentRefs(jobId) {
  const byFile = new Map();
  const byNameType = new Map();
  const dir = path.join(jobDir(jobId), "segments");
  let segDirs = [];
  try { segDirs = (await fs.readdir(dir, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return { byFile, byNameType }; }
  for (const segName of segDirs) {
    const seg = parseSegIndex(segName);
    if (!isSegIndex(seg)) continue;
    const res = await readState(jobId, `segments/${segName}/refs.json`);
    const refs = refsListOf(res.ok ? res.data : null);
    for (const ref of refs) {
      if (!ref || typeof ref !== "object") continue;
      const file = String(ref.file || "").trim();
      if (file) {
        if (!byFile.has(file)) byFile.set(file, []);
        if (!byFile.get(file).includes(seg)) byFile.get(file).push(seg);
      }
      const key = `${String(ref.type || "")}:${String(ref.name || "").trim()}`;
      if (!byNameType.has(key)) byNameType.set(key, []);
      if (!byNameType.get(key).includes(seg)) byNameType.get(key).push(seg);
    }
  }
  for (const list of [...byFile.values(), ...byNameType.values()]) list.sort((a, b) => a - b);
  return { byFile, byNameType };
}

export async function listJobAssets(jobId) {
  const items = [];
  const missingTables = [];
  const segmentRefs = await scanSegmentRefs(jobId);
  // 三张表 + 转场表：逐条取 image.id/file/usage（表缺＝如实记 missing，不假装空）。
  for (const [type, table] of Object.entries(TABLES)) {
    const res = await readState(jobId, table.file);
    if (!res.ok) { missingTables.push({ type, file: table.file, error: res.error }); continue; }
    const list = Array.isArray(res.data?.[table.key]) ? res.data[table.key] : [];
    for (const raw of list) {
      const item = raw && typeof raw === "object" ? raw : {};
      const name = String(item.name ?? "").trim();
      if (!name) continue;
      const image = item.image && typeof item.image === "object" ? item.image : {};
      const file = String(image.file ?? "").trim();
      const ready = Boolean(file) && await fs.access(stateFile(jobId, file)).then(() => true).catch(() => false);
      // 来源：image.source==="user" → 用户提供；否则 agent 生成。被哪些段引用：按 file 或 type:name 如实对应。
      const origin = String(image.source ?? "").trim() === "user" ? "user" : "agent";
      const referencedBy = (file && segmentRefs.byFile.get(file)) || segmentRefs.byNameType.get(`${type}:${name}`) || [];
      const kind = String(item.kind ?? "").trim();
      const note = type === "prop" && kind && kind !== "prop"
        ? `kind=${kind}（${kind === "worn" ? "穿戴在角色身上，按约定不出单品图" : "场景陈设，按约定不出单品图"}）`
        : "";
      items.push(entryOf({
        type, name, owner: String(item.owner ?? "").trim(), usage: String(image.usage ?? "").trim(),
        imageId: String(image.id ?? "").trim(), file, ready,
        bytes: ready ? await statBytes(jobId, file) : 0, note, jobId, origin, referencedBy,
      }));
    }
  }
  // uploads/：只列图片文件（其它类型不属"参考图"展示范围）。这些一律是**用户提供**（origin=user）。
  const uploadsDir = path.join(jobDir(jobId), "uploads");
  let uploadNames = [];
  try { uploadNames = await fs.readdir(uploadsDir); } catch { uploadNames = []; }
  const libRefs = await readJobLibraryRefs(jobId);
  const refByFile = new Map(libRefs.refs.map((r) => [String(r.file || "").split("/").pop(), r]));
  for (const name of uploadNames.filter((n) => IMAGE_EXT.test(n)).sort()) {
    const rel = `uploads/${name}`;
    const ref = refByFile.get(name);
    items.push(entryOf({
      type: "upload", name, usage: ref ? `从资产集引用（${ref.name}）` : "用户上传（供 agent 判断用途）", file: rel,
      ready: true, bytes: await statBytes(jobId, rel), jobId, origin: "user",
      referencedBy: segmentRefs.byFile.get(rel) || [],
      note: ref ? `素材 id=${ref.assetId}` : "",
    }));
  }
  return { ok: true, jobId, count: items.length, items, missingTables, libraryRefs: libRefs.refs, libraryRefsMissing: libRefs.missing };
}

// 按 id 解析素材引用（供「任务集详情」用；**唯一一份**素材读取口径）：存在的给完整信息，
// **不存在的如实给 exists:false**（名字留空 → 界面照实标"素材已删除"，不静默忽略）。
export async function resolveAssetRefs(ids = []) {
  const out = [];
  for (const raw of ids) {
    const id = String(raw || "").trim();
    if (!id) continue;
    const meta = await readMeta(id);
    if (!meta) {
      out.push({ id, exists: false, name: "", kind: "", kindLabel: "", filename: "", width: 0, height: 0, bytes: 0, ready: false });
      continue;
    }
    const entry = await withBytes(meta);
    out.push({
      id: entry.id, exists: true, name: entry.name, kind: entry.kind, kindLabel: entry.kindLabel,
      filename: entry.filename, width: entry.width, height: entry.height, bytes: entry.bytes, ready: entry.ready,
    });
  }
  return out;
}

// 在素材库里按 sourceJobId+filename 找已收纳过的条目（去重）。
async function findBySource(jobId, file) {
  let dirs = [];
  try { dirs = (await fs.readdir(ASSETS_DIR, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch { return null; }
  for (const id of dirs) {
    const meta = await readMeta(id).catch(() => null);
    if (meta && meta.sourceJobId === jobId && meta.filename === file) return meta;
  }
  return null;
}

// —— 显式收纳：任务产出的参考图复制进素材库（去重，绝不自动偷偷塞）——
// files：可选的文件路径列表（相对任务根）——只收这几张（用户挑的）；不传＝收全部合格条目。
export async function collectJobAssets(jobId, files = null) {
  const job = await listJobAssets(jobId);
  const wanted = Array.isArray(files) ? [...new Set(files.map((f) => String(f || "").trim()).filter(Boolean))] : null;
  const eligible = job.items.filter((it) => it.ready && it.file);
  const candidates = eligible.filter((it) => COLLECTABLE.includes(it.type) && (!wanted || wanted.includes(it.file)));
  const added = [];
  const skipped = [];
  // 点名要收、但不在可收纳范围/文件不在的，如实说清（不静默丢掉）
  if (wanted) {
    for (const file of wanted) {
      if (candidates.some((it) => it.file === file)) continue;
      const hit = job.items.find((it) => it.file === file);
      skipped.push({
        name: hit?.name || path.basename(file),
        kind: hit?.type || "",
        reason: !hit ? "本任务里没有这个文件"
          : !hit.ready ? "文件还没就绪"
          : `不在可收纳范围（只收 ${COLLECTABLE.join("/")} 这几类参考图）`,
      });
    }
  }
  for (const it of candidates) {
    const already = await findBySource(jobId, it.file);
    if (already) { skipped.push({ name: it.name, kind: it.type, reason: `已收纳过（${already.id}）` }); continue; }
    const abs = stateFile(jobId, it.file);
    let body;
    try { body = await fs.readFile(abs); } catch (error) { skipped.push({ name: it.name, kind: it.type, reason: `读不到文件：${String(error?.message || error)}` }); continue; }
    const res = await addAssets({
      files: [{ filename: path.basename(it.file), body }],
      meta: { kind: it.type, name: it.name, note: `由任务 ${jobId} 收纳：${it.usage || "（未标注用途）"}` },
      sourceJobId: jobId,
    });
    added.push(...res.added);
    skipped.push(...res.skipped.map((s) => ({ name: s.name, kind: it.type, reason: s.reason })));
  }
  return { ok: true, jobId, candidateCount: candidates.length, added, skipped };
}

// —— 只读导入旧仓库图库（data/images.json + data/uploads/）作为素材库初值 ——
// 铁律：来源文件**只读**，绝不改写旧仓库；幂等（按 legacyId 去重）。
export async function importLegacyLibrary() {
  let list;
  try {
    list = JSON.parse(await fs.readFile(path.join(OLD_DATA_DIR, "images.json"), "utf8"));
  } catch (error) {
    return { ok: true, skippedAll: true, imported: 0, already: 0, missingFiles: 0, reason: `旧图库读不到或不存在：${String(error?.message || error)}` };
  }
  const entries = Array.isArray(list) ? list : [];
  // 已导入的 legacyId 集合
  const known = new Set();
  let dirs = [];
  try { dirs = (await fs.readdir(ASSETS_DIR, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name); } catch { /* 首次 */ }
  for (const id of dirs) {
    const meta = await readMeta(id).catch(() => null);
    if (meta?.legacyId) known.add(String(meta.legacyId));
  }
  const imported = [];
  let already = 0;
  const missing = [];
  for (const e of entries) {
    const legacyId = String(e?.id || "");
    const file = String(e?.filename || "");
    if (!legacyId || !file) continue;
    if (known.has(legacyId)) { already += 1; continue; }
    let body;
    try { body = await fs.readFile(path.join(OLD_DATA_DIR, "uploads", path.basename(file))); } catch { missing.push(file); continue; }
    const name = String(e?.label || e?.originalName || "").trim() || path.basename(file);
    const note = String(e?.describe?.summary || "").trim();
    const res = await addAssets({
      files: [{ filename: path.basename(file), body }],
      meta: { kind: e?.kind, name, note: note ? `旧图库导入：${note}` : "旧图库导入" },
      sourceJobId: null,
      legacyId,
    });
    imported.push(...res.added);
  }
  return { ok: true, source: path.join(OLD_DATA_DIR, "images.json"), total: entries.length, imported: imported.length, already, missingFiles: missing.length, missing: missing.slice(0, 20), items: imported };
}
