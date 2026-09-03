import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR, UPLOADS_DIR } from "./settings.js";

export const AUDIO_ASSETS_PATH = path.join(DATA_DIR, "audio_assets.json");
export const AUDIO_UPLOADS_DIR = path.join(UPLOADS_DIR, "audio");

const AUDIO_EXTENSIONS = [".wav", ".mp3", ".m4a", ".flac", ".ogg", ".aac", ".webm"];

function normalizeMultipartName(name) {
  if (!name) return name;
  const text = String(name);
  if (!/[\u0080-\u00FF]/.test(text)) return text;
  const decoded = Buffer.from(text, "latin1").toString("utf8");
  return decoded.includes("\uFFFD") ? text : decoded;
}

async function ensureFiles() {
  await fs.mkdir(AUDIO_UPLOADS_DIR, { recursive: true });
  try {
    await fs.access(AUDIO_ASSETS_PATH);
  } catch {
    await fs.writeFile(AUDIO_ASSETS_PATH, "[]", "utf8");
  }
}

async function readAssets() {
  await ensureFiles();
  const assets = JSON.parse(await fs.readFile(AUDIO_ASSETS_PATH, "utf8"));
  let changed = false;
  for (const asset of assets) {
    const originalName = normalizeMultipartName(asset.originalName);
    const label = normalizeMultipartName(asset.label);
    if (originalName !== asset.originalName || label !== asset.label) {
      asset.originalName = originalName;
      asset.label = label;
      changed = true;
    }
  }
  if (changed) await writeAssets(assets);
  return assets;
}

async function writeAssets(assets) {
  await ensureFiles();
  await fs.writeFile(AUDIO_ASSETS_PATH, JSON.stringify(assets, null, 2), "utf8");
}

export function isAudioFile(filename) {
  const ext = path.extname(String(filename || "")).toLowerCase();
  return AUDIO_EXTENSIONS.includes(ext);
}

export async function listAudioAssets() {
  return readAssets();
}

export async function addAudioAsset({ filePath, originalName, label = "" }) {
  const ext = path.extname(String(originalName || filePath) || "").toLowerCase();
  if (!AUDIO_EXTENSIONS.includes(ext)) {
    throw new Error(`不支持的音频格式 ${ext || "（未知）"}，可用：${AUDIO_EXTENSIONS.join(" / ")}`);
  }
  const assets = await readAssets();
  const id = crypto.randomUUID();
  const filename = `${id}${ext}`;
  const destination = path.join(AUDIO_UPLOADS_DIR, filename);
  await fs.copyFile(filePath, destination);
  const record = {
    id,
    originalName: normalizeMultipartName(originalName) || path.basename(String(filePath)),
    label: normalizeMultipartName(label).trim() || path.basename(String(originalName), ext) || "未命名角色",
    filename,
    url: `/media/uploads/audio/${encodeURIComponent(filename)}`,
    createdAt: new Date().toISOString(),
  };
  assets.push(record);
  await writeAssets(assets);
  return record;
}

export async function updateAudioAsset(id, patch) {
  const assets = await readAssets();
  const index = assets.findIndex((asset) => asset.id === id);
  if (index === -1) throw new Error("音频不存在");
  const label = normalizeMultipartName(patch?.label).trim();
  assets[index] = {
    ...assets[index],
    label: label || assets[index].label,
  };
  await writeAssets(assets);
  return assets[index];
}

export async function removeAudioAsset(id) {
  const assets = await readAssets();
  const index = assets.findIndex((asset) => asset.id === id);
  if (index === -1) return false;
  const [record] = assets.splice(index, 1);
  await writeAssets(assets);
  try {
    await fs.unlink(path.join(AUDIO_UPLOADS_DIR, record.filename));
  } catch {
    // The file may already be gone; the metadata is what matters.
  }
  return true;
}

// 一次性迁移：旧版全局单音频 settings.generation.voiceRefAudio → 音频资产库第一条
export async function migrateLegacyVoiceRef(settings) {
  const legacy = String(settings?.generation?.voiceRefAudio || "").trim();
  if (!legacy) return false;
  const assets = await readAssets();
  if (assets.length) return false;
  try {
    await fs.access(legacy);
  } catch {
    return false;
  }
  await addAudioAsset({
    filePath: legacy,
    originalName: path.basename(legacy),
    label: "未命名角色",
  });
  return true;
}
