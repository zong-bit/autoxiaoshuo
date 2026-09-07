// WorldMirror 原生输出：只跑 VM2 3D 节点出原生高斯点云，不做补墙/mesh 后处理
import path from "node:path";
import fs from "node:fs/promises";
import { ComfyClient } from "../server/lib/comfy.js";

const video = "W:/data/tmp/wm_room/room.mp4";
const outDir = "W:/data/tmp/wm_room_native";
const frames = 24;
const targetSize = 952;
const upsample = process.env.WORLDMIRROR_UPSAMPLE || "none"; // none|depth_backproject

const BASE_URL = process.env.WORLDMIRROR_COMFY_URL || "http://127.0.0.1:8288";
const client = new ComfyClient(BASE_URL);
await fs.mkdir(outDir, { recursive: true });

// 准备：脚本依赖 server/lib/comfy.js && ffmpeg
const FFMPEG = "W:/server/bin/ffmpeg.exe";

// 抽帧到临时目录
const frameDir = path.join(outDir, "frames");
await fs.mkdir(frameDir, { recursive: true });
await execAsync(`"${FFMPEG}" -y -i "${video}" -frames:v ${frames} "${frameDir}/f_%02d.png"`);
const files = (await fs.readdir(frameDir)).filter(f => /\.png$/.test(f)).sort();
console.log(`[WorldMirror] 帧: ${files.length} 张 (${files[0]}..${files[files.length-1]})`);

// 提交 VM2 原生节点
const v = await client.getAPI();
const ck = Object.keys(v).find(k => /WorldMirrorV2_3D/i.test(k) && !/Refine|Clean/i.test(k));
const print = Object.keys(v).find(k => /SavePLY|SaveTensor/i.test(k));
console.log("[WorldMirror] 节点:", ck);

// 构造：LoadImage x N -> Adv(或3D) -> Save
const wf = {};
const imgs = files.map((f, i) => {
  const id = String(i + 1);
  wf[id] = { class_type: "LoadImage", inputs: { image: `wm_room_native/frames/${f}` } };
  return [id, 0];
});
const NID = "imgbat"; // 直接多输入连到节点

const runId = "run";
const inputs = { fps: 1, target_size: targetSize };
files.forEach((f, i) => { inputs[`image_${i + 1}`] = [String(i + 1), 0]; });
wf[runId] = { class_type: ck, inputs };
const saveId = "save";
wf[saveId] = {
  class_type: "Save3D" in v ? "Save3D" : print,
  inputs: { filename_prefix: "wm_room_native/result" },
};
// 连输出
const runMeta = v[ck];
// 输出名探测
const outNames = (runMeta && runMeta.output) || [];
const srcOut = (outNames.find(n => /gauss|splat|ply/i.test(String(n))) || outNames[0] || "gaussians");
console.log("[WorldMirror] run 输出:", JSON.stringify(outNames));
if (saveId && srcOut) wf[saveId].inputs[Object.keys(wf[saveId].inputs)[0] === "filename_prefix" ? wf[saveId].inputs.filename_prefix ? "filename_prefix" : "images" : "images"] = undefined;
// 简化：直接把 run 当输出节点（VM2 自带保存），只提交 run 并 OUTPUT 标记

console.log("[WorldMirror] 提交原生重建", JSON.stringify(wf, null, 1).slice(0, 600));
const pid = await client.prompt(wf);
console.log("[WorldMirror] prompt_id:", pid);
let last = "";
while (true) {
  await new Promise(r => setTimeout(r, 8000));
  if (await client.waitForHistory(pid, { timeout: 3000 / 6 * 1000 })) {}
  const hist = await client.getHistory(pid);
  const status = hist && hist[pid] ? hist[pid].status : null;
  if (!hist || !hist[pid]) { console.log("[WorldMirror] 等待..."); continue; }
  if (status && (status.completed || status.status_str === "success")) { console.log("[WorldMirror] 完成"); break; }
  if (status && status.status_str === "error") {
    const msgs = (status.messages || []).map(m => m.message).filter(Boolean);
    console.log("[WorldMirror] ERROR:", JSON.stringify(msgs).slice(0, 1500)); break;
  }
}
import { execSync } from "node:child_process";
function execAsync(cmd) { return execSync(cmd, { stdio: "inherit" }); }