// 任务列表 / 任务详情 的**只读汇总**（唯一实现）：供 server.js 的 GET /api/jobs 与 GET /api/jobs/<id> 共用。
// 只做结构：读目录/产物/任务级设置/人工指令/log 尾部事件；**不解读内容、不判好坏**。
// 从 server.js 拆出，只为守住单文件行数（对外口径不变）。
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, jobDir, stateFile } from "./paths.js";
import { segmentStatus } from "./state.js";
import { loadJobSettings, resolveStoryStartTime, resolveAudioRefs } from "./jobSettings.js";
import { listDirectives } from "./directives.js";
import { listGates } from "./gates.js";
import { readLogTailEvents, deriveStopInfo, deriveAttention } from "./jobSummary.js";
import { loadChain } from "./handlingChain.js";
import { listTasks } from "./background.js";
import { prepQueueStatus } from "./prepQueue.js";

// 每段的规范状态码（未分段只有"整任务"层面：没有 segments.json）。
const STAGE = {
  segmented: "已分段·待细化",
  refined: "已细化·待出图",
  images: "已出图·待出片",
  video: "已出片",
  tail: "已出片·尾帧就绪",
};

function stageOf(seg) {
  if (seg.has?.video) return seg.has?.tail ? "tail" : "video";
  if (seg.has?.prompt) return seg.has?.refsReady === true ? "images" : "refined";
  return "segmented";
}

// isRunning：由调用方给（server.js 的 RUNNING 表）——这里不持有运行态。
export async function summarizeJob(id, settings, isRunning = () => false) {
  const dir = jobDir(id);
  const stat = await fs.stat(dir).catch(() => null);
  if (!stat || !stat.isDirectory()) return null;
  const hasStory = await fs.access(stateFile(id, "story.txt")).then(() => true).catch(() => false);
  const sessionFiles = await fs.readdir(path.join(dir, "sessions")).catch(() => []);
  const status = await segmentStatus(id, settings);
  const segments = (status.segments || []).map((seg) => {
    const stage = stageOf(seg);
    return { ...seg, stage, stageLabel: STAGE[stage] };
  });
  const running = Boolean(isRunning(id));
  // **"在干活"不等于"总控在跑"**（用户 2026-11-11：后台准备链在跑，界面却显示"停止"）：
  //   还在出片/建模（后台任务）或准备队列里还有活，都算"准备中"。
  const [runningTasks, prep] = await Promise.all([
    listTasks(id, { status: "running" }).catch(() => []),
    Promise.resolve(prepQueueStatus(id)),
  ]);
  const preparing = !running && ((Array.isArray(runningTasks) ? runningTasks.length : 0) > 0
    || (prep?.running?.length || 0) > 0 || (prep?.waiting?.length || 0) > 0);
  // 任务视图顶部要的只读汇总（复用既有事件/状态，不新造一套）：
  //   · storyStartTime：任务级「正文起始时间」（用户指定；空＝未指定）
  //   · directives：人工介入指令（含未消费条数）
  //   · stopReason / attention：从 log.ndjson 尾部如实推停止原因 + 待处置事项（升级事件）
  const jobSet = await loadJobSettings(id).catch(() => ({ settings: { storyStartTime: "" } }));
  const dirs = await listDirectives(id).catch(() => ({ items: [] }));
  const logRes = await readLogTailEvents(id).catch(() => ({ ok: false, events: [] }));
  const stopReason = deriveStopInfo(logRes.events, { running });
  // 处理链（唯一实现见 handlingChain.js）：某段/某产物 → 质检结论（含 escalated）→ 之后有没有重出。
  // 只读、只做结构；没记录＝空数组（如实"没有"）。
  const handling = await loadChain(id).catch(() => []);
  // 待处置事项：**只显示实际还没处理的**（以处理链的 pending 为准，不累加历史升级）。
  const attention = deriveAttention(logRes.events, handling);
  // 分步确认闸门（唯一实现见 gates.js）：待确认卡（含 pending 计数）——客户端据此显示"待确认"并响提醒。
  const gatesRes = await listGates(id).catch(() => ({ gates: [] }));
  const storyStartTime = resolveStoryStartTime(jobSet.settings);
  // 音频参考（人声固定，最多 3 条，用户 2026-10-07）：uploads/ 下的裸文件名数组；空＝未提供。
  const audioRefs = resolveAudioRefs(jobSet.settings);
  return {
    id,
    dir,
    mtime: stat.mtime.toISOString(),
    hasStory,
    running,
    preparing,
    sessionCount: sessionFiles.filter((name) => name.endsWith(".jsonl")).length,
    segmented: status.ok === true,
    segmentError: status.ok === true ? "" : String(status.error || "读不到 segments.json"),
    segmentCount: segments.length,
    videoCount: segments.filter((seg) => seg.has?.video).length,
    segments,
    storyStartTime,
    storyStartTimeSpecified: Boolean(storyStartTime),
    audioRefs,
    audioRefCount: audioRefs.length,
    directives: {
      count: dirs.items.length,
      pendingCount: dirs.items.filter((d) => !d.consumedAt).length,
      items: dirs.items,
    },
    stopReason,
    attention,
    handling,
    gates: {
      pendingCount: gatesRes.gates.filter((g) => g.status === "pending").length,
      items: gatesRes.gates,
    },
  };
}

export async function listJobs(settings, isRunning = () => false) {
  let items = [];
  try {
    items = await fs.readdir(DATA_DIR, { withFileTypes: true });
  } catch (error) {
    if (error?.code === "ENOENT") return { ok: true, dir: DATA_DIR, count: 0, jobs: [] };
    return { ok: false, error: `读不到数据目录 ${DATA_DIR}：${String(error?.message || error)}` };
  }
  const jobs = [];
  for (const item of items) {
    if (!item.isDirectory()) continue;
    // **以下划线开头的都不是任务**：`_assets`（资产集）/ `_presets`（任务集）/ `_scene3d`（跨任务白模缓存）。
    //   以前只跳过前两个 → `_scene3d` 会以"任务"出现在列表里（显示"未分段：读不到 segments.json"）。
    if (item.name.startsWith("_")) continue;
    if (item.name.startsWith("scr-")) continue; // 剧本化项目（独立流程，见 scriptProject.js）不是任务
    const job = await summarizeJob(item.name, settings, isRunning);
    if (job) jobs.push(job);
  }
  jobs.sort((a, b) => String(b.mtime).localeCompare(String(a.mtime)));
  return { ok: true, dir: DATA_DIR, count: jobs.length, jobs };
}
