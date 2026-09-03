import fs from "node:fs/promises";
import path from "node:path";

function normalizePath(input) {
  const value = String(input || "").trim().replace(/^["']|["']$/g, "");
  if (!value) return "";
  if (/^[a-zA-Z]:$/.test(value)) return `${value}\\`;
  return path.resolve(value);
}

async function listRoots() {
  const roots = [];
  for (const letter of "ABCDEFGHIJKLMNOPQRSTUVWXYZ") {
    const root = `${letter}:\\`;
    try {
      await fs.access(root);
      roots.push({ name: root, path: root });
    } catch {
      // Drive is not available.
    }
  }
  return roots;
}

export async function listDirectories(input) {
  const current = normalizePath(input);
  if (!current) return { current: "", parent: "", directories: await listRoots() };
  const entries = await fs.readdir(current, { withFileTypes: true });
  const directories = entries
    .filter((entry) => entry.isDirectory())
    .map((entry) => ({ name: entry.name, path: path.join(current, entry.name) }))
    .sort((a, b) => a.name.localeCompare(b.name, "zh-CN", { numeric: true }));
  const parentPath = path.dirname(current);
  const parent = parentPath === current ? "" : parentPath;
  return { current, parent, directories };
}

export async function createDirectory(parentPath, name) {
  const folderName = String(name || "").trim();
  if (!folderName) throw new Error("请输入文件夹名称");
  if (/[\\/:*?"<>|]/.test(folderName) || folderName === "." || folderName === "..") {
    throw new Error("文件夹名称包含不合法字符");
  }
  const parent = normalizePath(parentPath);
  if (!parent) throw new Error("请先选择父目录");
  const target = path.join(parent, folderName);
  await fs.mkdir(target, { recursive: true });
  return { name: folderName, path: target };
}
