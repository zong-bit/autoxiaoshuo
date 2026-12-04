// 任务集（预设）：把「原文 ＋ 参考图 id（＋起始时间等选项）」存成一个**可复用的一套**（唯一一份实现）。
//
// 定位：**独立于任务**，与资产集（`v2/data/_assets/`）**同级**——`v2/data/_presets/<presetId>/`（meta.json + story.txt）。
//   · 原文存 `story.txt` 文本文件（**与任务目录同口径**，meta.json 不内嵌大文本）。
//   · meta.json 字段：id / name / storyStartTime / assetIds[] / audioAssetIds[] / castSheet / notes / createdAt / updatedAt / lastUsedAt / useCount。
//   · `castSheet`＝**用户角色表**（2026-10-08 用户定；**整体文本、原样存、不解析**）。
//     ⚠ 两种"名字"别混：「任务集名/来源」（如《第二章》）≠「表里的角色名」（如「观澜」）——
//       角色表是**一份整体文本**；**表里每一行才是一个角色名**。它专放「原文给不出、只有作者知道」的信息
//       （性别呈现/年龄段/声线），避免出片把男声角色配成女声（实测事故：原文没写观澜性别 → 出片女声）。
//     为什么挂在**任务集**而不放资产集：角色表是"这套原文的设定"，跟「原文＋图 id」一起复用、一起带出才合；
//       资产集是"全局图/音素材库"，把文本设定挂那里会让"素材"混进两种东西，而且**任务里看不见它被引用**
//       （用户原话："我没看到任务里面有任何引用的地方"）。所以 2026-10-08 把资产集那条 cast 素材路**整块撤掉**，
//       唯一一份实现＝本字段（原样存/原样给/如实说有没有，程序不解析表里字段、不改用户的字）。
//   · **引用不拷贝**：任务集只记 `assetIds`（指向资产集里的素材）；新建任务时才由既有
//     `assets.js:attachLibraryAssetsToJob` 把图**复制**进该任务 `uploads/`（不新写一份装配逻辑）。
//   · `audioAssetIds`＝**音频参考**（资产集里 kind=audio 的素材，最多 AUDIO_MAX=3 条）：用户 2026-10-07 要求
//     「音频参考和任务集放一起」+「这个工作流支持3个」。
//     新建任务时逐条由 `assets.js:copyAssetIntoJobUploads` 复制进 uploads/ 并写 `jobSettings.audioRefs`（人声固定）。
//   · 兼容：早期单值字段 `audioAssetId`（字符串）读取时并入本数组（当时的真实数据，不是默认值）。
//   · 素材被删后：任务集里的 id 仍留着，读取时如实标 `exists:false`（不静默忽略、不假装还在）。
//   · 删除任务集＝**直接删、不归档、不可恢复**（与任务/素材口径一致）；删除任务集**不影响素材库与已有任务**。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { PRESETS_DIR, safeName } from "./paths.js";
import { resolveAssetRefs } from "./assets.js";
import { AUDIO_MAX } from "./jobSettings.js";

const META_FILE = "meta.json";
const STORY_FILE = "story.txt";
// id 风格与 `job-`/`asset-` 一致：`preset-<hex>`。**只接受这一形态**（非法 id 直接拒绝，防路径穿越）。
export function isValidPresetId(id) {
  return /^preset-[0-9a-f]{4,}$/.test(String(id ?? ""));
}

function presetDir(id) { return path.join(PRESETS_DIR, safeName(id, "preset")); }
function metaPath(id) { return path.join(presetDir(id), META_FILE); }
function storyPath(id) { return path.join(presetDir(id), STORY_FILE); }

// assetIds 归一：去空、转字符串、**保序去重**（同一张图不重复记）。
function normalizeIds(list) {
  const seen = new Set();
  const out = [];
  for (const raw of Array.isArray(list) ? list : []) {
    const id = String(raw ?? "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
  }
  return out;
}

// audioAssetIds 归一：单个/数组都接受（≤ AUDIO_MAX 条，保序去重）。
// undefined＝本次不改；空数组/空串＝清空为"未提供"。非字符串项一律忽略（结构护栏，如实拒绝见 patchPreset）。
function normalizeAudioIds(v) {
  if (v === undefined || v === null) return undefined; // 本次不改
  const raw = Array.isArray(v) ? v : [v];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (typeof item !== "string") continue;
    const id = item.trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= AUDIO_MAX) break;
  }
  return out;
}

// 读取时把「新数组字段 audioAssetIds」与「旧单值字段 audioAssetId」合并（旧数据照实读，不丢）。
function audioIdsOf(meta) {
  const list = Array.isArray(meta?.audioAssetIds) ? meta.audioAssetIds : [];
  const legacy = typeof meta?.audioAssetId === "string" && meta.audioAssetId.trim() ? [meta.audioAssetId] : [];
  return normalizeAudioIds([...list, ...legacy]) || [];
}

// 用户角色表的**字数**（列表摘要用；只算非空白字符，与"带出去时"的口径一致）。
// 为什么列表只给字数不给全文：全文可能很长，列表每一条都带上会让响应变重；详情/任务里要看全文另走专门接口。
function castSheetCharsOf(meta) {
  return String(meta?.castSheet ?? "").trim().length;
}

async function readMeta(id) {
  try {
    const data = JSON.parse(await fs.readFile(metaPath(id), "utf8"));
    return data && typeof data === "object" ? data : null;
  } catch (error) {
    if (error?.code === "ENOENT") return null;
    throw error; // meta 坏了就抛（如实），不静默当没有
  }
}

async function writeMeta(meta) {
  await fs.mkdir(presetDir(meta.id), { recursive: true });
  // 临时名**唯一**（pid+时间戳，同 state.js/settings.js）：防并发写同一任务集时互抢固定 .tmp 名。
  const tmp = `${metaPath(meta.id)}.tmp-${process.pid}-${Date.now()}`;
  await fs.writeFile(tmp, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
  await fs.rename(tmp, metaPath(meta.id));
}

async function readStory(id) {
  try { return await fs.readFile(storyPath(id), "utf8"); }
  catch (error) { if (error?.code === "ENOENT") return ""; throw error; }
}

// 重名查找（**允许重名**，但创建时如实提示；excludeId 用于排除自身）。
async function findByName(name, excludeId = "") {
  const { items } = await listPresets();
  return items.find((p) => p.name === name && p.id !== excludeId) || null;
}

// 一条任务集的**列表摘要**（读取时实时算字数/图数/缩略图素材/已删素材数，不落盘）。
async function summaryOf(meta) {
  const story = await readStory(meta.id);
  const ids = normalizeIds(meta.assetIds);
  const refs = await resolveAssetRefs(ids);
  const thumb = refs.find((r) => r.exists && r.kind !== "audio"); // 缩略图只认图片（音频没图）
  const audioAssetIds = audioIdsOf(meta);
  const audioAssets = audioAssetIds.length ? await resolveAssetRefs(audioAssetIds) : []; // 被删＝exists:false，如实
  return {
    id: meta.id,
    name: meta.name,
    storyChars: story.length,
    assetCount: ids.length,
    assetIds: ids,
    thumbAssetId: thumb ? thumb.id : "",      // 第一张仍在库的素材（供列表缩略图）；都删了＝空
    missingAssetCount: refs.filter((r) => !r.exists).length, // 已被删除的素材数（如实）
    audioAssetIds,                            // 音频参考（资产集 kind=audio 的素材 id；最多 3 条）
    audioAssets,                              // 解析后的音频素材（名/是否存在）；未设＝空数组
    missingAudioAssetCount: audioAssets.filter((a) => !a.exists).length,
    castSheetChars: castSheetCharsOf(meta),   // 用户角色表字数（列表只给字数；全文在详情/任务接口里）
    storyStartTime: meta.storyStartTime || "",
    notes: meta.notes || "",
    createdAt: meta.createdAt || "",
    updatedAt: meta.updatedAt || "",
    lastUsedAt: meta.lastUsedAt || "",
    useCount: Number(meta.useCount) || 0,
    dir: presetDir(meta.id),
  };
}

// —— 列表：默认按 lastUsedAt 倒序（从未用过的排后面，按 updatedAt 兜底）——
export async function listPresets() {
  let dirs = [];
  try {
    dirs = (await fs.readdir(PRESETS_DIR, { withFileTypes: true })).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, dir: PRESETS_DIR, count: 0, items: [] };
    throw error;
  }
  const items = [];
  for (const id of dirs) {
    const meta = await readMeta(id);
    if (!meta) continue; // 没有 meta.json 的目录不算任务集（不猜、不硬算）
    items.push(await summaryOf(meta));
  }
  items.sort((a, b) => String(b.lastUsedAt || b.updatedAt).localeCompare(String(a.lastUsedAt || a.updatedAt)));
  return { ok: true, dir: PRESETS_DIR, count: items.length, items };
}

// —— 创建：原文必填、名字必填；assetIds 只是引用（不校验存在，读时如实标）——
// castSheet＝用户角色表（整体文本，可空）——**原样存**：不改字、不解析表里字段、不判好坏。
export async function createPreset({ name, story, assetIds = [], storyStartTime = "", notes = "", audioAssetIds = [], castSheet = "" } = {}) {
  const text = String(story ?? "");
  if (!text.trim()) return { ok: false, error: "story 必填：原文不能为空" };
  const nm = String(name ?? "").trim();
  if (!nm) return { ok: false, error: "name 必填：任务集名字不能为空" };
  const ids = normalizeIds(assetIds);
  const now = new Date().toISOString();
  const id = `preset-${crypto.randomBytes(4).toString("hex")}`;
  const meta = {
    id, name: nm, storyStartTime: String(storyStartTime ?? "").trim(), assetIds: ids,
    audioAssetIds: normalizeAudioIds(audioAssetIds) || [],
    castSheet: String(castSheet ?? ""), // 用户角色表：**原样存**（可空＝未提供）
    notes: String(notes ?? "").trim(), createdAt: now, updatedAt: now, lastUsedAt: "", useCount: 0,
  };
  await fs.mkdir(presetDir(id), { recursive: true });
  await fs.writeFile(storyPath(id), text, "utf8");
  await writeMeta(meta);
  const dup = await findByName(nm, id); // 重名：允许，但如实告知
  return {
    ok: true, preset: await summaryOf(meta), duplicateName: Boolean(dup), duplicateOf: dup ? dup.id : "",
    note: dup ? `已保存为任务集「${nm}」（注意：已存在同名任务集 ${dup.id}，重名是允许的）` : `已保存为任务集「${nm}」`,
  };
}

// —— 详情：含**原文全文** + 素材明细（素材名/类型/是否存在）+ **用户角色表全文** ——
export async function getPreset(id) {
  const meta = await readMeta(id);
  if (!meta) return { ok: false, missing: true, error: `任务集库里没有这个 id：${id}` };
  const story = await readStory(id);
  const assets = await resolveAssetRefs(normalizeIds(meta.assetIds));
  return {
    ok: true,
    preset: { ...(await summaryOf(meta)), story, assets, castSheet: String(meta.castSheet ?? "") },
  };
}

// —— 改名 / 改原文 / 改图 / 改起始时间 / 改音频参考（**部分更新**；非法入参如实报错，不静默改）——
export async function patchPreset(id, patch = {}) {
  const meta = await readMeta(id);
  if (!meta) return { ok: false, missing: true, error: `任务集库里没有这个 id：${id}` };
  const next = { ...meta };
  const changed = {};
  if (patch.name !== undefined) {
    const nm = String(patch.name).trim();
    if (!nm) return { ok: false, error: "name 不能为空（要改就改成非空字符串）" };
    if (nm !== next.name) changed.name = { from: next.name, to: nm };
    next.name = nm;
  }
  if (patch.story !== undefined) {
    const text = String(patch.story ?? "");
    if (!text.trim()) return { ok: false, error: "story 不能为空（原文必填）" };
    const before = await readStory(id);
    if (text !== before) {
      await fs.writeFile(storyPath(id), text, "utf8");
      changed.story = { fromChars: before.length, toChars: text.length };
    }
  }
  if (patch.assetIds !== undefined) {
    if (!Array.isArray(patch.assetIds)) return { ok: false, error: "assetIds 必须是数组" };
    const ids = normalizeIds(patch.assetIds);
    if (JSON.stringify(ids) !== JSON.stringify(normalizeIds(next.assetIds))) changed.assetIds = { from: normalizeIds(next.assetIds), to: ids };
    next.assetIds = ids;
  }
  if (patch.storyStartTime !== undefined) {
    const t = String(patch.storyStartTime ?? "").trim();
    if (t !== (next.storyStartTime || "")) changed.storyStartTime = { from: next.storyStartTime || "", to: t };
    next.storyStartTime = t;
  }
  if (patch.audioAssetIds !== undefined) {
    const a = normalizeAudioIds(patch.audioAssetIds) || [];
    const before = audioIdsOf(next);
    if (JSON.stringify(a) !== JSON.stringify(before)) changed.audioAssetIds = { from: before, to: a };
    next.audioAssetIds = a;
    delete next.audioAssetId; // 旧单值字段并入 audioAssetIds 后不再保留（避免同一事实两个来源）
  }
  if (patch.castSheet !== undefined) {
    // 用户角色表：**原样存**（不改字、不解析）。undefined＝本次不改；空串/空值＝清空为"未提供"。
    const sheet = String(patch.castSheet ?? "");
    const before = String(next.castSheet ?? "");
    if (sheet !== before) changed.castSheet = { fromChars: castSheetCharsOf({ castSheet: before }), toChars: castSheetCharsOf({ castSheet: sheet }) };
    next.castSheet = sheet;
  }
  if (patch.notes !== undefined) {
    const n = String(patch.notes ?? "").trim();
    if (n !== (next.notes || "")) changed.notes = { from: next.notes || "", to: n };
    next.notes = n;
  }
  if (Object.keys(changed).length === 0) {
    return { ok: true, unchanged: true, changed, preset: (await getPreset(id)).preset, note: "没有任何字段变化（未写盘）" };
  }
  next.updatedAt = new Date().toISOString();
  await writeMeta(next);
  return { ok: true, changed, preset: (await getPreset(id)).preset };
}

// —— 删除（**直接删除、不归档、不可恢复**；不影响素材库与已有任务）——
export async function deletePreset(id) {
  const meta = await readMeta(id);
  if (!meta) return { ok: false, missing: true, error: `任务集库里没有这个 id：${id}` };
  try {
    await fs.rm(presetDir(id), { recursive: true, force: true });
  } catch (error) {
    return { ok: false, error: `删除失败（任务集仍在）：${String(error?.message || error)}` };
  }
  return { ok: true, preset: meta, deleted: true, direct: true, recoverable: false };
}

// —— 记一次「使用」（新建任务时调；不存在则如实 missing，不假装记上）——
export async function markPresetUsed(id) {
  const meta = await readMeta(id);
  if (!meta) return { ok: false, missing: true, error: `任务集库里没有这个 id：${id}` };
  meta.useCount = (Number(meta.useCount) || 0) + 1;
  meta.lastUsedAt = new Date().toISOString();
  await writeMeta(meta);
  return { ok: true, preset: meta };
}
