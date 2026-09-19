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

// images.json 的「读-改-写」必须串行（用户 2026-09-19 实测事故）：图片说明扫描是 3 并发，
// 三个 worker 各自读到同一份旧内容、各自写回，**后写的把前一次的整份覆盖掉**——6 张图只留下 1 张的说明。
// 为什么修在这里而不是调用方：images.json 只有本模块读写，把串行化放在唯一入口，任何并发调用
// （批量生图入库、上传、确认、删除）都自动受保护，调用方不必各自记得加锁。
let writeChain = Promise.resolve();
function withImagesLock(task) {
  const run = writeChain.then(task, task);
  writeChain = run.then(() => {}, () => {});
  return run;
}

export async function listImages() {
  return readImages();
}

// HTTP 上传路径允许的类别（与客户端上传对话框的单选项一一对应，只此一处，两端不再各写一遍）。
// 为什么只收这四类：scene/character/prop 是流水线认图的三类入口（matchSceneImage、角色/道具注册表
// 只认它们），other 是"确实不属于以上三类"的显式兜底。**sceneMap / position / blocking / transition
// 一律不收**：它们只应由程序产出——sceneMap 由场景地图生成、position/blocking 由位置图合成链路写回、
// transition 由转场图生成。人若把图标成这些类别，程序会把它当成"自己产出的权威中间产物"
// （位置图指纹比对、覆盖写回、转场参考等路径都按程序产物处理），后果比"未分类"更糟。
export const UPLOAD_IMAGE_KINDS = ["scene", "character", "prop", "other"];

export async function addImage({ filePath, originalName, label = "", kind = "other", source = "upload", extra = null }) {
  await ensureFiles();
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
    // source：upload=用户提供的真实图（校验以图为准）；generated=AI 生成图（校验以原文为准）
    source,
  };
  if (extra && typeof extra === "object") {
    for (const [key, value] of Object.entries(extra)) {
      if (value !== undefined && value !== null) record[key] = value;
    }
  }
  return withImagesLock(async () => {
    const images = await readImages();
    images.push(record);
    await writeImages(images);
    return record;
  });
}

// 人工确认（用户 2026-09-18 定稿）：确认过的图**锁定**——不可修改、不可删除/弃用。
// 为什么必须有这道锁：程序会把"用户已经认下的图"当成缺图、重画一张盖掉它（实测任务 678aaa25：
// 「天空城」上传图 20:59 被认领，21:14 被新生成的图覆盖并写回卡上，用户上传那张从此没人用——
// 用户原话"天空城还是没用我给的图啊"）。人工确认 = 人对这张图背书，程序与人都不许再动它。
// **允许"取消确认"是有意的例外**：误点一次就永久锁死等于给自己埋坑；取消确认是一个显式动作，
// 不属于"修改图片内容/属性"，也不走 updateImage。
export async function confirmImage(id) {
  return withImagesLock(async () => {
    const images = await readImages();
    const index = images.findIndex((image) => image.id === id);
    if (index === -1) throw new Error("图片不存在");
    images[index] = { ...images[index], confirmed: true, confirmedAt: new Date().toISOString() };
    await writeImages(images);
    return images[index];
  });
}

export async function unconfirmImage(id) {
  return withImagesLock(async () => {
    const images = await readImages();
    const index = images.findIndex((image) => image.id === id);
    if (index === -1) throw new Error("图片不存在");
    const next = { ...images[index], confirmed: false };
    delete next.confirmedAt;
    images[index] = next;
    await writeImages(images);
    return next;
  });
}

export async function updateImage(id, patch) {
  return withImagesLock(async () => {
    const images = await readImages();
    const index = images.findIndex((image) => image.id === id);
    if (index === -1) throw new Error("图片不存在");
    // 已人工确认的图锁定（用户 2026-09-18 定稿）：标签/类型/提示词一律不许改。
    // confirmed 状态本身不走这里——它由 confirmImage / unconfirmImage 两个显式动作负责。
    if (images[index].confirmed) {
      const lockedKeys = Object.keys(patch || {}).filter((key) => key !== "confirmed" && key !== "confirmedAt");
      if (lockedKeys.length) throw new Error("这张图已人工确认（锁定），不能修改；如确实要改，请先取消确认");
    }
    images[index] = { ...images[index], ...patch };
    await writeImages(images);
    return images[index];
  });
}

// 图片内容说明落库（用户 2026-09-19 定稿）：说明写进**图片记录本身**（describe / describeAt / describeHash），
// 不另建一份平行索引——两处口径必然分叉（图变了索引没变、索引里有图库里没有，都是必然发生的事）。
// 为什么必须由本模块独占这条写入路径：images.json 只有这里读写，另开一条读-改-写路径会互相覆盖。
// 铁律：人工确认（锁定）的图**不得被自动扫描覆盖说明**；只有显式重扫（force）才允许重写。
export async function setImageDescribe(id, describe, { hash = "", force = false } = {}) {
  return withImagesLock(async () => {
    const images = await readImages();
    const index = images.findIndex((image) => image.id === id);
    if (index === -1) throw new Error("图片不存在");
    if (images[index].confirmed === true && !force) {
      throw new Error("这张图已人工确认（锁定），不自动覆盖它的图片说明；如确实要重扫，请显式点「重新扫描」");
    }
    images[index] = {
      ...images[index],
      describe: describe && typeof describe === "object" ? describe : null,
      describeAt: new Date().toISOString(),
      describeHash: String(hash || ""),
    };
    await writeImages(images);
    return images[index];
  });
}

export async function removeImage(id) {
  const target = await withImagesLock(async () => {
    const images = await readImages();
    const index = images.findIndex((image) => image.id === id);
    if (index === -1) return null;
    // 已人工确认的图不能删除/弃用：程序自动清理与人的误操作都被这一道拦住（用户 2026-09-18 定稿）。
    if (images[index].confirmed) throw new Error("这张图已人工确认（锁定），不能删除/弃用；如确实要删，请先取消确认");
    const [record] = images.splice(index, 1);
    await writeImages(images);
    return record;
  });
  if (!target) return false;
  try {
    await fs.unlink(path.join(UPLOADS_DIR, target.filename));
  } catch {
    // The file may already be gone; the metadata is what matters.
  }
  return true;
}
