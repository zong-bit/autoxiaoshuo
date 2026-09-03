// img2scene → 工作台 服务端承接：解析 report.json 生成布局骨架，
// 或直接调 Python 把环境图跑成白模(OBJ)+骨架(anchors)。前端拿 anchors 交 Block3DEditor 渲染。
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { anchorsFromScene } from "../../shared/sceneImport.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const execFileP = promisify(execFile);

const PYTHON_BIN = process.env.PYTHON || "python";
const IMG2SCENE_SCRIPT = path.resolve(__dirname, "../../scripts/img2scene/img2scene.py");
export const DA_WEIGHTS = process.env.DA2_WEIGHTS || "C:\\Users\\selin\\.da2weights\\depth_anything_v2_vits.pth";

export async function importSceneFromReport(reportPath, options = {}) {
  if (!reportPath) throw new Error("缺少 reportPath");
  let text;
  try {
    text = await fs.readFile(reportPath, "utf8");
  } catch (e) {
    throw new Error(`读取 report 失败: ${reportPath} - ${e.message}`);
  }
  let report;
  try {
    report = JSON.parse(text);
  } catch (e) {
    throw new Error(`report.json 解析失败: ${e.message}`);
  }
  const { anchors, room } = anchorsFromScene(report, { wallMode: options.wallMode ?? "semi" });
  return { reportPath, report, anchors, room };
}

export async function runImg2Scene(imagePath, options = {}) {
  if (!imagePath) throw new Error("缺少 imagePath");
  const base = options.out || imagePath.replace(/\.[^.]+$/, "") + "_scene";
  const out = base;
  await fs.mkdir(path.dirname(out), { recursive: true });
  const args = [IMG2SCENE_SCRIPT, imagePath, "--out", out, "--depth", options.depth || "da-v2"];
  if (options.weights) args.push("--weights", options.weights);
  if (Number.isFinite(options.roomL)) args.push("--room-l", String(options.roomL));
  if (Number.isFinite(options.roomW)) args.push("--room-w", String(options.roomW));
  const { stdout, stderr } = await execFileP(PYTHON_BIN, args, {
    timeout: options.timeout || 420000,
    maxBuffer: 12 * 1024 * 1024,
  });
  const importResult = await importSceneFromReport(out + "_report.json", options);
  return {
    ...importResult,
    path: out,
    objPath: out + ".obj",
    floorObjPath: out + "_floor.obj",
    depthPath: out + "_depth.png",
    stdout,
    stderr,
  };
}