// 按需生成"房间几何"（场景卡的自然语言 → 尺寸/层高/门洞/家具，米制）。
//
// 这是 **3D 预演专用的开发工具，不在生产流水线里**（用户 2026-09-17：
// 「这套东西还没有弄完，不要直接接入」）。流水线不会调用它，跑任务也不会生成这份数据；
// 只有当你要看 3D 预演、而任务数据里还没有 sceneLayouts 时，手动跑一次。
//
// 用法（**必须先停后端**：后端进程持有 job 在内存里，会把它写回磁盘覆盖本次结果）：
//   1) 停后端
//   2) node scripts/gen-scene-layouts.mjs [jobId]
//   3) 起后端
import fs from "node:fs";
import path from "node:path";
import { buildSceneLayouts, SCENE_LAYOUT_VERSION } from "../server/lib/job/sceneLayouts.js";

const JOBS_DIR = path.resolve(import.meta.dirname, "..", "data", "jobs");

function latestJobId() {
  const entries = fs
    .readdirSync(JOBS_DIR, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => {
      const file = path.join(JOBS_DIR, entry.name, "job.json");
      return fs.existsSync(file) ? { name: entry.name, at: fs.statSync(file).mtimeMs } : null;
    })
    .filter(Boolean)
    .sort((a, b) => b.at - a.at);
  return entries[0]?.name || null;
}

const jobId = process.argv[2] || latestJobId();
if (!jobId) throw new Error("找不到任务：请传入 jobId");
const jobPath = path.join(JOBS_DIR, jobId, "job.json");
const job = JSON.parse(fs.readFileSync(jobPath, "utf8"));
console.log(`任务 ${jobId}｜场景 ${(job.segments || []).length} 段`);

console.log("解析场景卡 → 房间几何（调用模型，请稍等）…");
const layouts = await buildSceneLayouts({ job, settings: job.settings || {} });
if (!layouts) throw new Error("房间几何生成失败（模型没给出可用结果）");

job.sceneLayouts = layouts;
job.updatedAt = new Date().toISOString();
fs.writeFileSync(jobPath, JSON.stringify(job));

console.log(`\n完成（结构版本 ${SCENE_LAYOUT_VERSION}）：${layouts.rooms.length} 个场景\n`);
for (const room of layouts.rooms) {
  console.log(
    `${room.name}：${room.width}×${room.depth}×${room.height}m｜门洞 ${room.openings.length}｜家具 ${room.props.length}${room.inferred ? "｜含推测尺寸" : ""}`,
  );
  for (const opening of room.openings) {
    console.log(
      `   · 门：${opening.side} 墙 offset ${opening.offset}m ${opening.width}×${opening.height}m${opening.note ? `（${opening.note}）` : ""}`,
    );
  }
  for (const prop of room.props) {
    console.log(`   · 家具：${prop.name} @(${prop.x}, ${prop.z}) ${prop.w}×${prop.d}×${prop.h}`);
  }
}
console.log("\n记得把后端起回来（scripts/start-workbench.ps1）。");
