// 整套资产（图库＋TRELLIS 3D 缓存）快照与切换：
// 「存为资产集」＝把当前参考图库清单＋其引用的上传图＋关联的 3D 白膜缓存归档到
// data/asset_sets/<名>/（manifest.json + uploads/ + trellis/trellis_scene|trellis_character/）。
// 「切换」＝用资产集覆盖当前图库并把 3D 缓存放回原位（切完任务重跑即命中缓存秒出）。
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, UPLOADS_DIR, IMAGES_PATH } from "./settings.js";
import { listImages } from "./store.js";
import { trellisAssetFilesForImage } from "./trellis.js";

const SETS_DIR = path.join(DATA_DIR, "asset_sets");
const GEN_DIR = path.join(DATA_DIR, "generated");

function safeDirName(name) {
  const s = String(name || "").replace(/[^\w\u4e00-\u9fa5-]+/g, "_").replace(/^_+|_+$/g, "");
  return s || "asset_set";
}

async function ensureDir(d) {
  await fs.mkdir(d, { recursive: true });
}

async function readManifest(setDir) {
  return JSON.parse(await fs.readFile(path.join(setDir, "manifest.json"), "utf8"));
}

export async function listAssetSets() {
  let entries;
  try {
    entries = await fs.readdir(SETS_DIR, { withFileTypes: true });
  } catch {
    return [];
  }
  const out = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    try {
      const manifest = await readManifest(path.join(SETS_DIR, entry.name));
      out.push({
        name: manifest.name || entry.name,
        savedAt: manifest.savedAt || null,
        summary: manifest.summary || "",
      });
    } catch {}
  }
  out.sort((a, b) => String(b.savedAt || "").localeCompare(String(a.savedAt || "")));
  return out;
}

export async function saveAssetSet(name) {
  const label = String(name || "").trim();
  if (!label) throw new Error("资产集名称不能为空");
  const images = await listImages();
  const setDir = path.join(SETS_DIR, safeDirName(label));
  const uploadsDir = path.join(setDir, "uploads");
  const trellisDir = path.join(setDir, "trellis");
  await ensureDir(uploadsDir);
  await ensureDir(trellisDir);
  let modelCount = 0;
  for (const image of images) {
    if (image?.filename) {
      try {
        await fs.copyFile(path.join(UPLOADS_DIR, image.filename), path.join(uploadsDir, image.filename));
      } catch {}
    }
    const assetFiles = await trellisAssetFilesForImage(image);
    if (assetFiles.length) {
      modelCount += 1;
      for (const file of assetFiles) {
        const sub = path.basename(path.dirname(file));
        await ensureDir(path.join(trellisDir, sub));
        await fs.copyFile(file, path.join(trellisDir, sub, path.basename(file)));
      }
    }
  }
  const characterCount = images.filter((i) => i?.kind === "character").length;
  const sceneCount = images.filter((i) => i?.kind === "scene").length;
  const summary = `${images.length} 张图（角色 ${characterCount} / 场景 ${sceneCount} / 其他 ${
    images.length - characterCount - sceneCount
  }）· 3D 资产 ${modelCount} 个`;
  const manifest = {
    name: label,
    savedAt: new Date().toISOString(),
    summary,
    images,
  };
  await fs.writeFile(path.join(setDir, "manifest.json"), JSON.stringify(manifest, null, 2), "utf8");
  return { saved: { name: label, savedAt: manifest.savedAt, summary } };
}

export async function applyAssetSet(name) {
  const label = String(name || "").trim();
  if (!label) throw new Error("资产集名称不能为空");
  const setDir = path.join(SETS_DIR, safeDirName(label));
  const manifest = await readManifest(setDir);
  const images = Array.isArray(manifest.images) ? manifest.images : [];
  await ensureDir(UPLOADS_DIR);
  const uploadsDir = path.join(setDir, "uploads");
  for (const image of images) {
    if (!image?.filename) continue;
    try {
      await fs.copyFile(path.join(uploadsDir, image.filename), path.join(UPLOADS_DIR, image.filename));
    } catch {}
  }
  const trellisDir = path.join(setDir, "trellis");
  let restoredFiles = 0;
  try {
    for (const sub of await fs.readdir(trellisDir, { withFileTypes: true })) {
      if (!sub.isDirectory()) continue;
      const dstDir = path.join(GEN_DIR, sub.name);
      await ensureDir(dstDir);
      for (const file of await fs.readdir(path.join(trellisDir, sub.name))) {
        await fs.copyFile(path.join(trellisDir, sub.name, file), path.join(dstDir, file));
        restoredFiles += 1;
      }
    }
  } catch {}
  await fs.writeFile(IMAGES_PATH, JSON.stringify(images, null, 2), "utf8");
  return {
    applied: { name: manifest.name || label, savedAt: manifest.savedAt },
    images: await listImages(),
    restoredFiles,
  };
}

export async function deleteAssetSet(name) {
  const label = String(name || "").trim();
  if (!label) throw new Error("资产集名称不能为空");
  const setDir = path.join(SETS_DIR, safeDirName(label));
  await fs.access(path.join(setDir, "manifest.json"));
  await fs.rm(setDir, { recursive: true, force: true });
  return true;
}
