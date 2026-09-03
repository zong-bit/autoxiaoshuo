import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { IMAGES_PATH, UPLOADS_DIR } from "./settings.js";

function normalizeMultipartName(name) {
  if (!name) return name;
  const text = String(name);
  if (!/[\u0080-\u00FF]/.test(text)) return text;
  const decoded = Buffer.from(text, "latin1").toString("utf8");
  return decoded.includes("\uFFFD") ? text : decoded;
}

async function ensureFiles() {
  await fs.mkdir(UPLOADS_DIR, { recursive: true });
  try {
    await fs.access(IMAGES_PATH);
  } catch {
    await fs.writeFile(IMAGES_PATH, "[]", "utf8");
  }
}

async function readImages() {
  await ensureFiles();
  const images = JSON.parse(await fs.readFile(IMAGES_PATH, "utf8"));
  let changed = false;
  for (const image of images) {
    const originalName = normalizeMultipartName(image.originalName);
    const label = normalizeMultipartName(image.label);
    if (originalName !== image.originalName || label !== image.label) {
      image.originalName = originalName;
      image.label = label;
      changed = true;
    }
  }
  if (changed) await writeImages(images);
  return images;
}

async function writeImages(images) {
  await ensureFiles();
  await fs.writeFile(IMAGES_PATH, JSON.stringify(images, null, 2), "utf8");
}

export async function listImages() {
  return readImages();
}

export async function addImage({ filePath, originalName, label = "", kind = "other", extra = null }) {
  const images = await readImages();
  const id = crypto.randomUUID();
  const normalizedOriginal = normalizeMultipartName(originalName || path.basename(filePath));
  const ext = path.extname(normalizedOriginal).toLowerCase() || ".png";
  const filename = `${id}${ext}`;
  const destination = path.join(UPLOADS_DIR, filename);
  await fs.copyFile(filePath, destination);
  const record = {
    id,
    originalName: normalizedOriginal,
    label: normalizeMultipartName(label) || path.basename(normalizedOriginal, path.extname(normalizedOriginal)) || "未命名图片",
    kind,
    filename,
    url: `/media/uploads/${encodeURIComponent(filename)}`,
    createdAt: new Date().toISOString(),
    source: "upload",
  };
  if (extra && typeof extra === "object") {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null) record[key] = value;
    }
  }
  images.push(record);
  await writeImages(images);
  return record;
}

export async function updateImage(id, patch) {
  const images = await readImages();
  const index = images.findIndex((image) => image.id === id);
  if (index === -1) throw new Error("图片不存在");
  images[index] = { ...images[index], ...patch };
  await writeImages(images);
  return images[index];
}

export async function removeImage(id) {
  const images = await readImages();
  const index = images.findIndex((image) => image.id === id);
  if (index === -1) return false;
  const [record] = images.splice(index, 1);
  if (record.kind === "position" && record.blockingAnnotatedImageId) {
    const annotatedIndex = images.findIndex((image) => image.id === record.blockingAnnotatedImageId);
    if (annotatedIndex !== -1) {
      const [annotated] = images.splice(annotatedIndex, 1);
      try {
        await fs.unlink(path.join(UPLOADS_DIR, annotated.filename));
      } catch {
        // The file may already be gone; the metadata is what matters.
      }
    }
  }
  await writeImages(images);
  try {
    await fs.unlink(path.join(UPLOADS_DIR, record.filename));
  } catch {
    // The file may already be gone; the metadata is what matters.
  }
  return true;
}
