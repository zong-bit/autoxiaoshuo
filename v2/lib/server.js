// v2 HTTP 服务（客户端唯一数据来源）。
// 读接口仍**只读**：拿不到就说拿不到（404/409 + 原因），绝不假装成功。
// 写接口**只有八个、且都收在 v2 之内**：
//   POST   /api/jobs                     建任务（写 story.txt + 任务级设置 + 异步启动总控；可带 audioAssetIds 音频参考，最多 3 条）
//   POST   /api/jobs/<id>/cancel         让正在跑的总控停下来（AbortController，如实记日志）
//   POST   /api/jobs/<id>/resume         从当前状态接着跑（续跑；正在跑→409 如实拒绝）
//   POST   /api/jobs/<id>/directives     人工「介入」：落盘一条指令，下一轮总控输入带上它
//   PUT    /api/jobs/<id>/settings       任务级设置（正文起始时间 / 音频参考；运行中/停下后都能改）
//   POST   /api/jobs/<id>/uploads        存参考图到 v2/data/<id>/uploads/（只落盘，内容判断交 agent）
//   PUT    /api/settings                 改 v2 自己的设置（v2/settings.json；校验不过 400 说清哪一项）
//   DELETE /api/jobs/<id>                删任务（**直接删除、不归档、不可恢复**；正在跑拒绝删除）
// 资产集（全局素材库，收在 v2/data/_assets/ 内）写接口：
//   POST   /api/assets                   上传素材（multipart，可多文件；收图片与「音频参考」kind=audio）
//   PATCH  /api/assets/<id>              改名 / 改类型 / 改用途备注
//   DELETE /api/assets/<id>              删除素材（**直接删除、不归档、不可恢复**）
//   POST   /api/jobs/<id>/assets/collect 把该任务产出的参考图**显式**收纳进素材库
// 任务集（预设，收在 v2/data/_presets/ 内、**与资产集同级**）写接口：
//   POST   /api/presets                  创建任务集（JSON {name, story, assetIds?, storyStartTime?, audioAssetIds?}；**原文必填**）
//   PATCH  /api/presets/<id>             部分更新（改名/改原文/改图/改起始时间/改音频参考）
//   DELETE /api/presets/<id>             删除任务集（**直接删除、不归档、不可恢复**；不影响素材库与已有任务）
//   POST   /api/jobs/<id>/rerun          用该任务的原文＋图**再跑一次**（新建任务；不复制旧任务产物）
//   POST   /api/jobs/<id>/unblock        人工解封：清掉某段某环节（或全部）封期内的失败连击（只追加 done，不删历史）
//   POST   /api/jobs/<id>/segments/<seg>/reroll  整段重抽（草稿/正片；只动这一段）
//   POST   /api/jobs/<id>/segments/<seg>/refs    本段补充参考图（multipart；追加进该段 refs.json）
//   POST   /api/assistant/ask            助理提问（只读任务目录 + send_directive 给总控下指令）
// 其余一律只读（非 GET/HEAD 一律 405）。端口默认 8790（避开旧工作台 8787）。
//
// 路由：
//   GET  /api/jobs                          列任务（含每段状态：未分段/已分段/已细化/已出图/已出片）
//   POST /api/jobs                          body {name?, story}（story 必填）→ {ok, jobId}
//   GET  /api/jobs/<id>                     单个任务详情（与列表同一份数据源）
//   DELETE /api/jobs/<id>                   删任务（**直接删、不归档、不可恢复**；正在跑 → 409 拒绝）
//   POST /api/jobs/<id>/cancel              取消（真停，不假装）
//   POST /api/jobs/<id>/uploads             multipart/form-data 上传参考图 → 文件名列表
//   GET  /api/jobs/<id>/log?tail=N          log.ndjson 尾部 N 行
//   GET  /api/jobs/<id>/sessions            各 agent 会话列表（条数/字数/最后时间/最后一条）
//   GET  /api/jobs/<id>/sessions/<agent>    某个 agent 的完整会话
//   GET  /api/jobs/<id>/pipeline            agent 分组 + 段循环状态（绿=激活 灰=未激活 红=返工；含思考开关）
//   GET  /api/jobs/<id>/live                实时输出（每个 agent 最近一轮的正文/思考尾部；只读、纯内存）
//   GET  /api/jobs/<id>/live/stream         实时输出 SSE 直推（连上先给整帧快照，之后有变化就推整帧；200ms 节流 + 15s 心跳）
//   GET  /api/jobs/<id>/state/<path>        读 roles/scenes/props/segments 等 JSON 产物
//   GET  /api/jobs/<id>/assets              该任务「参考图」（uploads/ + 各表 image 引用；只读，**不是**资产集）
//   GET  /api/assets                        资产集＝全局素材库列表（v2/data/_assets/；只读）
//   GET  /api/assets/<id>/file              素材原图（流式；?download=1 附件）
//   GET  /api/jobs/<id>/mediainfo?path=     某文件的真实分辨率/时长（ffprobe；只读）
//   GET  /api/jobs/<id>/download?segment=&tier=   下载某段某档成片（附件流）
//   GET  /api/jobs/<id>/download/all?tier=  把全部成片打成 zip 流式下载（Content-Length 精确）
//   GET  /api/settings                      当前设置 + 每一项的来源（migrated/default/edited）
//   PUT  /api/settings                      改设置（部分更新；校验不过 400 并逐项说清）
//   GET  /api/compute/nodes                 算力节点实测状态（在线/队列/在途/还能再排/利用率；只读）
//   GET  /api/compute/stats                 算力利用率汇总（节点 + 备用 LLM 的 5/15/60 分钟窗口；只读）
//   GET  /api/update?current=<版本>         客户端在线升级：挑最新安装包（数字比较；只读安装包目录）
//   GET  /api/update/download               在线升级：流式下发最新安装包（附件流）
//   GET  /media/<jobId>/<相对路径>          读 v2/data/<jobId>/ 下的图片/视频/txt（防目录穿越）
import http from "node:http";
import fs from "node:fs/promises";
import { existsSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DATA_DIR, jobDir, logFile, stateFile, safeName, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, writeState } from "./state.js";
import { canonicalRefsPayload } from "./tables.js";
import { readSession, sessionChars } from "./agentSession.js";
import { prepareJob, resumeJob, rerunJob } from "./job.js";
import { listSteps, runStep } from "./stepRunner.js";
import { runConductor } from "./conductor.js";
import { logEvent, nowIso } from "./log.js";
import { loadSettings, saveSettings, publicSettings, settingsSources, settingsMeta, resolveConductorMaxTurns, llmNodesCompatView } from "./settings.js";
import { saveJobSettings, loadJobSettings, AUDIO_MAX } from "./jobSettings.js";
import { listDirectives, addDirective } from "./directives.js";
import { setPause, clearPause, readPause } from "./pause.js";
import { stopQueue, prepQueueStatus } from "./prepQueue.js";
// 人工解封（用户 2026-11-18）：只追加一条 done（by:"manual-unblock"），不删台账历史。
import { unblockStages } from "./taskLedger.js";
// 材料自动登记 + 连续备料泵（用户 2026-11-10）：缺料按段号从前往后连续准备，LLM 不闲置。
import { schedulerTick } from "./scheduler.js";
// 任务级取消信号（用户 2026-10-26）：取消＝**立刻停** LLM / ComfyUI / Agent / Blender。
import { jobSignal, cancelJobScope, resetJobCancel } from "./jobCancel.js";
import { listGates, decideGate, stepLabel } from "./gates.js";
import { notify, lastNotifiedJob } from "./notify.js";
import { startQqGateway } from "./qqGateway.js";
import { appendMessage, readConversation } from "./conversation.js";
import { summarizeJob, listJobs } from "./jobList.js";
// 助理（用户 2026-12-03；2026-12-04 升级）：独立会话；只读任务目录 + 仅 send_directive 可给总控下指令（见 lib/assistant.js）。
import { askAssistant, readAssistantHistory } from "./assistant.js";
// 每段"为什么还没出片"（只读：过期/等卡/封期/等 Blender），给面板如实显示（用户 2026-11-26）。
import { explainSegment } from "./segmentWhy.js";
// 工作台「agent 分组 + 段循环」状态（只读、纯结构；见 lib/pipelineStatus.js）。
import { readPipelineStatus } from "./pipelineStatus.js";
// 实时输出（只读；见 lib/liveOutput.js）：每个 agent 最近一轮的正文/思考尾部。
//   读的是**内存 + live 镜像**的合并结果——白模建模在子进程里跑，它的 LLM 输出只能从镜像文件读到。
import { liveSnapshot, liveAgentIds, liveVersion, subscribeLive } from "./liveOutput.js";
// 看护判定"卡住的回合"要看检查点（有活没干），不能只看时间。
import { cycleState } from "./cycle.js";
import { listComputeNodes, spareQueueSlots, queueDepthLimit } from "./nodes.js";
// 算力利用率采样：ComfyUI 自第一次草稿、3080 自任务开始（起算点由新任务/续跑写入）。
import { computeUtilization, startComputeSampler, resetTaskAnchors, ensureTaskAnchor, endTask, gpuRollup } from "./computeStats.js";
import { listJobAssets, attachLibraryAssetsToJob, copyAssetIntoJobUploads, safeUploadName, uniqueWriteName, importLegacyLibrary } from "./assets.js";
import { routeAssets, handleCollectAssets, handleAttachLibraryAssets } from "./assetsHttp.js";
import { routeCharacters } from "./charactersHttp.js";
import { markPresetUsed, isValidPresetId, getPreset } from "./presets.js";
import { writeCastSheet, readCastSheet } from "./castSheet.js";
import { writeStyleGuide, readStyleGuide } from "./styleGuide.js";
import { routePresets } from "./presetsHttp.js";
import { routeScripts } from "./scriptHttp.js";
import { sendJson, readBody, parseMultipart, dirExists } from "./httpUtil.js";
import { serveMedia, handleMediaInfo, handleDownloadOne, handleDownloadAll } from "./mediaRoutes.js";
import { serveThumb } from "./thumbRoutes.js";
import { buildCanvasFiles } from "./canvasFiles.js";
import { handleAttachSceneImage, handleSceneStatus, handleRemoveSceneExtra } from "./sceneImagesHttp.js";
import { serveWeb } from "./webStatic.js";
import { getUpdateInfo, handleUpdateDownload } from "./update.js";
import { listTasks, onTaskDone, sweepStaleTasks } from "./background.js";
import { llmActiveCount, llmActiveCountFor, secondarySettings } from "./llm.js";
// 显存/内存释放（用户 2026-11-12）：起 Blender 前卸载本机 ComfyUI 模型；第 1 段材料就绪后停本机推理端。
import { freeLocalComfyMemory, prepareLocalGpuForStrata } from "./localInference.js";
import { setComfyFreeHook, setKimodoFreeHook, setStrataFreeHook, localGpuState, isLocalUrl } from "./localGpu.js";
// 任务台账（用户 2026-11-17）：每 10 秒把利用率采样按任务落盘，重启不清零。
import { recordUsage } from "./taskLedger.js";
import { startKimodo, stopKimodo, kimodoStatus, kimodoTick, yieldKimodoToGpu } from "./kimodoServer.js";
import { startStrata, stopStrata, strataStatus, strataTick, yieldStrataToGpu, refreshStrataConfig } from "./strataServer.js";
// 动作接入（用户 2026-11-13）：时长换算 → Kimodo 生成 → 重定向进白模场景 → 质检。
import { generateMotion, retargetMotion, motionSeconds, qcMotion, MOTION_KINDS, sceneWalkPath } from "./motion.js";
import { runSegmentMotion, planSegmentMotion } from "./motionStage.js";
import { onWakeRequest } from "./wake.js";
setComfyFreeHook(freeLocalComfyMemory);
// 本机三件套互相让路：Kimodo（动作）/ Strata（推理）在出片与 Blender 渲染前都要退出。
setKimodoFreeHook(yieldKimodoToGpu);
setStrataFreeHook(yieldStrataToGpu);
setInterval(() => {
  kimodoTick().catch(() => {});
  strataTick().catch(() => {});
}, 60 * 1000).unref?.();

const PORT = Number(process.env.PORT) || 8790;

// 正在跑的总控：jobId → { controller, startedAt }。取消就是 abort 它（真停，不是改状态假装停）。
const RUNNING = new Map();
const isRunning = (id) => RUNNING.has(id);
// 跑到一半又来了"要推进的信号"（确认卡决定 / 人工指令）时记一个 wake（2026-10-22 实障 job-0d54a2：
//   两张确认卡先后点，第二张是在跑的时候点的 → 路由看到 running=true 就不起新 run，
//   而当前这轮可能已经过了闸门判定 → 没人再续跑，看着像"第二个决定丢了 / 要等下一轮"）。
// 口径：本轮**正常结束**后，若期间收到过 wake 且当前**没有 pending 确认卡**，自动再起一轮。
const WAKE = new Set();
function markWake(jobId) { if (jobId) WAKE.add(jobId); }

// 助理异步运行（网页端拿不到流式响应体 → 客户端 start + 轮询 progress，边写边看）。
//   id → { at, done, error, content, reasoning, toolCalls, result }；10 分钟没动过的清掉。
const ASSISTANT_RUNS = new Map();
const ASSISTANT_RUN_TTL_MS = 10 * 60 * 1000;
function sweepAssistantRuns() {
  const now = Date.now();
  for (const [id, run] of ASSISTANT_RUNS) {
    if (now - Number(run?.at || 0) > ASSISTANT_RUN_TTL_MS) ASSISTANT_RUNS.delete(id);
  }
}

// —— 看护（用户 2026-10-25 定；2026-11-20 收窄为**崩溃恢复**）——
//   场景：服务重启 / 进程被杀 / 任务跑到一半没人接 → 没有报错、没有确认卡、也没有在跑的任务，就那么停着。
//   **不再承担"存活"职责**：准备由 scheduler 连续推进；总控等准备/等任务由事件（准备完/任务完/新段）叫醒。
//   这里只处理「上次进程被打断」（磁盘上有 running.json）的任务。
//   仍然不碰：用户/总控暂停中的任务、有 pending 确认卡的任务、有后台任务在跑的任务。
const WATCHDOG_EVERY_MS = 60 * 1000;
const WATCHDOG_IDLE_MS = 3 * 60 * 1000;
const WATCHDOG_COOLDOWN_MS = 10 * 60 * 1000;
// 卡住的回合：**检查点说还有活**、却这么久没有任何事件 → 中止重来（判据是"有活没干"，不是单纯计时）。
const WATCHDOG_STALL_MS = 10 * 60 * 1000;
// 超过这个时长没动静＝早就不要了的旧任务，**不复活**（防止把昨天的测试任务全叫起来烧算力）。
const WATCHDOG_MAX_IDLE_MS = 6 * 60 * 60 * 1000;
const WATCHED_AT = new Map();
const TERMINAL_JOB_PHASES = new Set(["finished", "awaiting-confirm", "awaiting-answer", "stopped"]);

async function tailLines(file, maxBytes = 64 * 1024) {
  const fh = await fs.open(file, "r");
  try {
    const { size } = await fh.stat();
    const start = Math.max(0, size - maxBytes);
    const buf = Buffer.alloc(size - start);
    if (buf.length) await fh.read(buf, 0, buf.length, start);
    return buf.toString("utf8").split("\n").filter(Boolean);
  } finally {
    await fh.close();
  }
}

// 最后一条像样的日志（坏行跳过）。看护只读末尾 64KB，不整份读。
async function lastLogEntry(jobId) {
  const lines = await tailLines(logFile(jobId)).catch(() => []);
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    try {
      const e = JSON.parse(lines[i]);
      if (e && e.at) return e;
    } catch { /* 半行/坏行：继续往前找 */ }
  }
  return null;
}

// 总控"正在跑"的落盘标记（用户 2026-10-25 定）：进程被杀/服务重启后，内存里的 RUNNING 没了，
//   但磁盘上的 running.json 还在——看护据此判断"这个任务是被打断的"而不是"它本来就没在跑"。
//   **只有带这个标记的任务才会被看护叫醒**（否则会把昨天没在跑的任务也一起复活，白烧算力）。
const RUN_MARK = "running.json";
async function markRunning(jobId) {
  await fs.writeFile(stateFile(jobId, RUN_MARK), JSON.stringify({ at: nowIso(), pid: process.pid })).catch(() => {});
}
async function clearRunning(jobId) {
  await fs.rm(stateFile(jobId, RUN_MARK), { force: true }).catch(() => {});
}
async function wasInterrupted(jobId) {
  try { await fs.access(stateFile(jobId, RUN_MARK)); return true; } catch { return false; }
}

async function watchdogTick() {
  const names = await fs.readdir(DATA_DIR).catch(() => []);
  const candidates = [];
  for (const name of names) {
    if (!/^job-/.test(name)) continue;
    // 注意：**不再在第 1 段材料就绪时卸载本机推理端**（用户 2026-11-16：本机推理在 GPU 空闲时要一直可用）。
    //   需要让路时走 freeStrataForGpu（起 Blender/ComfyUI 之前），不按"材料就绪"这个时间点卸。
    const skip = async (why) => console.log(`[v2] 看护跳过 ${name}：${why}`);
    // **看护不再是"存活机制"**（用户 2026-11-20）：准备由调度器连续推进；总控等准备/等任务由事件
    //   （准备完 / 任务完 / 新段 / 可出片）叫醒，不再靠"队列非空"这种间接状态猜。这里只做两件事：
    //   ① 暂停中的任务不复活（等人/等任务由各自的钩子处理）；② 上次进程被打断的任务续跑。
    const pause = await readPause(name).catch(() => ({ paused: false }));
    const pq = prepQueueStatus(name);
    const prepBusy = (pq.running.length + pq.waiting.length) > 0;
    if (pause?.paused) { await skip(prepBusy ? "已暂停（准备由调度器推进）" : `已暂停（by=${pause.by || "?"}）`); continue; }
    // **只处理"被打断"的任务**：磁盘上有 running.json ＝ 上次进程跑到一半没了。
    if (!(await wasInterrupted(name))) continue;
    if (RUNNING.has(name)) {
      // **判据是检查点，不是时间**（用户 2026-11-02）：有活没干、却长时间没有任何事件 → 回合卡住，中止重来。
      const st = await cycleState(name).catch(() => null);
      const lastLog = await lastLogEntry(name).catch(() => null);
      const idleMs = lastLog ? Date.now() - Date.parse(lastLog.at) : 0;
      const work = String(st?.checkpoints?.work || "");
      // **有长步骤在跑就不算"卡住"**（用户 2026-11-08 实障：建白模"每次都在同一个地方被打断"）：
      //   建模/出片/在途 LLM 都是十几分钟级的，只按"日志 10 分钟没动静"就 cancelJobScope，
      //   而那是**任务级**信号 → 会把正在建的白模/正在渲的片一起掐掉（任务记录上就只能看到 interrupted）。
      //   这里先看结构事实：后台还有任务在跑、或还有 LLM 请求在飞 → 只是想得慢，不是卡住，跳过。
      const bgRunning = (await listTasks(name).catch(() => [])).some((t) => String(t?.status) === "running");
      const llmBusy = llmActiveCount() > 0;
      if (bgRunning || llmBusy) {
        await skip(`长步骤还在跑（后台任务=${bgRunning ? "有" : "无"}、在途 LLM=${llmBusy ? "有" : "无"}）`);
        continue;
      }
      if (work && work !== "wait" && Number.isFinite(idleMs) && idleMs > WATCHDOG_STALL_MS) {
        await logEvent(name, {
          type: "job", phase: "stalled", work, idleMs,
          note: `总控回合 ${Math.round(idleMs / 60000)} 分钟没有进展，但检查点显示还有活（${work}：提交余量=${st.checkpoints.spareSlots}、可出草稿=${st.checkpoints.readyDrafts.length}、待准备=${st.checkpoints.nextPrepare || "-"}、待建模=${st.checkpoints.unmodeled.length}）→ 中止本回合并重新续跑`,
        }).catch(() => {});
        cancelJobScope(name);
        resetJobCancel(name);
        RUNNING.delete(name);
        WATCHED_AT.set(name, Date.now());
        startConductorAsync(name, { maxTurns: null }, resumeJob);
      } else {
        await skip("正在跑");
      }
      continue;
    }
    const gates = await listGates(name).catch(() => ({ gates: [] }));
    // "等任务"的暂停要跨过 pending 卡（同 onTaskDone 头注：建模跑完程序会自己建白模确认卡，
    //   旧口径会让这种暂停**永远**等不到叫醒）；其它情况仍然"有卡就等人"。
    if ((gates.gates || []).some((g) => String(g?.status) === "pending")) { await skip("有 pending 确认卡"); continue; }
    const tasks = await listTasks(name).catch(() => []);
    if (tasks.some((t) => String(t?.status) === "running")) { await skip("还在等后台任务"); continue; }
    const last = await lastLogEntry(name);
    if (!last) { await skip("没有日志"); continue; }
    const at = Date.parse(last.at);
    if (!Number.isFinite(at)) { await skip(`最后一条日志时间不可解析：${last.at}`); continue; }
    const idleMs = Date.now() - at;
    if (idleMs < WATCHDOG_IDLE_MS) { await skip(`刚活动过（${Math.round(idleMs / 1000)} 秒前）`); continue; }
    if (idleMs > WATCHDOG_MAX_IDLE_MS) { await skip(`停了 ${Math.round(idleMs / 3600000)} 小时（旧任务，不复活）`); continue; }
    if (last.type === "job" && TERMINAL_JOB_PHASES.has(String(last.phase))) { await skip(`已是收尾状态：job/${last.phase}`); continue; }
    if (Date.now() - (WATCHED_AT.get(name) || 0) < WATCHDOG_COOLDOWN_MS) { await skip("10 分钟内已叫过一次"); continue; }
    candidates.push({ name, last, idleMs, at });
  }
  // **一次只叫一个**（挑最久没动的那个）：服务重启后可能有好几个任务同时被打断，
  //   一起叫起来会同时压 LLM/算力；这里按"最后活动时间最老"排队，每分钟叫一个。
  candidates.sort((a, b) => a.at - b.at);
  const pick = candidates[0];
  if (!pick) return;
  console.log(`[v2] 看护唤醒 ${pick.name}：停了 ${Math.round(pick.idleMs / 60000)} 分钟，最后一条 ${pick.last.type}/${pick.last.phase || "-"}`);
  // 先清掉旧标记（新一轮 startConductorAsync 会立刻重写），避免同一任务被反复叫。
  await clearRunning(pick.name);
  WATCHED_AT.set(pick.name, Date.now());
  await logEvent(pick.name, {
    type: "job", phase: "watchdog-resume",
    idleMs: pick.idleMs, lastType: String(pick.last.type || ""), lastPhase: String(pick.last.phase || ""),
    note: "任务是被上次进程打断的（磁盘上有 running 标记），既没暂停、也没有确认卡、也没有在跑的后台任务 → 看护自动续跑总控",
  }).catch(() => {});
  startConductorAsync(pick.name, { maxTurns: null }, resumeJob);
}

function startWatchdog() {
  const run = () => watchdogTick().catch((error) => {
    console.log(`[v2] 看护本轮扫描失败（不影响服务）：${String(error?.message || error)}`);
  });
  console.log(`[v2] 看护已启动：每 ${WATCHDOG_EVERY_MS / 1000} 秒扫一次停住的任务（空闲 ≥${WATCHDOG_IDLE_MS / 60000} 分钟才叫醒）`);
  setTimeout(run, 15 * 1000);
  setInterval(run, WATCHDOG_EVERY_MS).unref?.();
}

// **连续备料泵**（用户 2026-11-10）：「从分段开始就把每段少的材料自动登记，让 LLM 从前到后挨个准备，
//   除非正在准备最后一个材料，否则不能停」——LLM 闲置时也照样把后面的段往前备。
//   只排准备（不出片、不建白模），暂停/取消的任务不派；同一段由准备队列去重。
const MATERIALS_EVERY_MS = 30 * 1000;
// 只给"真的在跑"的任务备料（不复活旧任务/测试任务）：
//   · 最近 6 小时内有日志（＝这轮任务还在活动），且
//   · 总控正在跑（running.json）或**停在确认卡上**（备料不需要人拍板，后面的段照样往前备）。
async function materialsFeedable(name) {
  const st = await fs.stat(logFile(name)).catch(() => null);
  if (!st || Date.now() - st.mtimeMs > WATCHDOG_MAX_IDLE_MS) return false;
  // **总控自己停 ≠ 流水线停**（用户 2026-11-10）：它在"等后台准备/等出片"时按的暂停，
  //   备料泵必须继续把缺料段排进准备队列，否则队列跑空后没人再生产 → LLM 全闲、整条线停着。
  //   只有用户暂停 / 取消才不喂（stopRequested 在 materialsPump 里还会再挡一次）。
  const pause = await readPause(name).catch(() => ({ paused: false, by: "" }));
  if (pause?.paused) return String(pause.by) === "conductor";
  if (await wasInterrupted(name)) return true;
  const gates = (await listGates(name).catch(() => ({ gates: [] }))).gates || [];
  return gates.some((g) => String(g.status) === "pending");
}
// **Strata 开机自启**（用户 2026-11-19）：工作台本身由「启动」目录的 axs-workbench.cmd 随登录拉起，
//   这里再把本机推理端也拉起来——即使不推理，进程在也能看本机 GPU/显存状态（用户原话）。
//   默认开；`settings.strata.autoStart === false` 可关。本机 GPU 正被 Blender/ComfyUI 占着就先等
//   （每 2 分钟看一次，最多等 30 分钟），别在开机瞬间和出片/白模抢显存。
function startStrataAutostart() {
  const tick = async (attempt = 0) => {
    const settings = await loadSettings().catch(() => null);
    // 开源版默认关闭（settings.strata.enabled=true 才拉起）；旧机器升级时会自动探测到旧路径并置 true。
    if (settings?.strata?.enabled !== true || settings?.strata?.autoStart === false) {
      console.log("[v2] 本机推理端（Strata）未启用（settings.strata.enabled!=true），跳过自启");
      return;
    }
    if (strataStatus().running) return;
    const { holder } = localGpuState();
    if (holder) {
      // **不设上限**（用户 2026-11-21）：出片/Blender 可能连续占几个小时；以前最多等 15 次（30 分钟）就放弃，
      //   结果视频一直出、Strata 整夜不起来。现在每 2 分钟看一次，只要还占着就继续等。
      setTimeout(() => { tick(attempt + 1).catch(() => {}); }, 120 * 1000).unref?.();
      return;
    }
    console.log("[v2] Strata 开机自启：先按互斥把本机显存/内存让出来，再拉起推理端");
    // **互斥＝先卸模型再拉服务**（用户 2026-11-19）：自启以前直接 startStrata()，绕过了这一步——
    //   ComfyUI 的 25 GiB 模型一直驻着，Strata 只能退化成"专家从磁盘读"的慢速模式。
    //   注意：ComfyUI 出**视频**要跑几十分钟，**不等**它——忙就这次不启动，2 分钟后再看。
    const prep = await prepareLocalGpuForStrata().catch(() => ({ comfyFreed: false }));
    if (prep?.comfyFreed === false) {
      console.log("[v2] Strata 自启：本机 ComfyUI 正在出图/出视频（互斥），2 分钟后再试");
      // **不设上限**：视频一单几十分钟，以前最多等 60 次（2 小时）就放弃；现在一直等。
      setTimeout(() => { tick(attempt + 1).catch(() => {}); }, 120 * 1000).unref?.();
      return;
    }
    const st = await startStrata().catch((error) => ({ error: String(error?.message || error) }));
    if (st?.error) {
      console.log(`[v2] Strata 自启失败（不影响服务）：${st.error}`);
      // 内存/显存没让出来、ComfyUI 又在忙这类都是可恢复的：5 分钟后再试（**不设上限**，直到起来为止）。
      setTimeout(() => { tick(attempt + 1).catch(() => {}); }, 5 * 60 * 1000).unref?.();
    } else {
      console.log("[v2] Strata 已启动（8081）");
    }
  };
  // 等工作台自身的启动琐事（扫任务/建目录/素材导入）先落地，再拉推理端。
  setTimeout(() => { tick().catch(() => {}); }, 45 * 1000).unref?.();
}

function startMaterialsPump() {
  const run = async () => {
    const names = await fs.readdir(DATA_DIR).catch(() => []);
    for (const name of names) {
      if (!/^job-/.test(name)) continue;
      if (!(await materialsFeedable(name).catch(() => false))) continue;
      // **唯一调度入口**（用户 2026-11-20）：材料登记 + 计划 + 派活 + 出片都在这一个 tick 里。
      await schedulerTick(name).catch(() => {});
    }
  };
  console.log(`[v2] 调度器已启动：每 ${MATERIALS_EVERY_MS / 1000} 秒按“材料登记”算一次可派活（唯一 tick 入口）`);
  setTimeout(() => { run().catch(() => {}); }, 20 * 1000);
  setInterval(() => { run().catch(() => {}); }, MATERIALS_EVERY_MS).unref?.();
}

// **利用率台账**（用户 2026-11-17）：每 10 秒把"这一刻哪些算力单元在忙"追加到每个活跃任务的
//   ledger/usage.ndjson。口径与 computeStats 的采样一致（节点忙＝running>0，排队不算）；
//   采样失败只打一行日志，不影响服务。样本进的是台账，不参与调度。
const USAGE_LEDGER_EVERY_MS = 10 * 1000;
function startUsageLedger() {
  const tick = async () => {
    const settings = await loadSettings().catch(() => null);
    if (!settings) return;
    // 活跃任务＝正在跑（RUNNING / running.json）或正在准备（后台任务/准备队列还没空）。
    // 复用 /api/jobs 的快照（同一份来源），避免每 10 秒再全量扫一遍任务目录。
    const listed = await cachedJobsList().catch(() => null);
    const ids = new Set(RUNNING.keys());
    for (const job of listed?.jobs || []) {
      if (job.running === true || job.preparing === true) ids.add(job.id);
    }
    if (!ids.size) return;
    const u = computeUtilization(settings);
    // 统一口径（2026-12-03）：llm.nodes 先翻译成旧形状（主字段 + extra），利用率台账继续按 main/secondary/extra 记。
    const llm = llmNodesCompatView(settings.llm || {});
    const secCfg = llm.secondary || null;
    const extras = Array.isArray(llm.extra) ? llm.extra.filter((x) => x?.enabled === true) : [];
    const nodes = Array.isArray(u?.nodes) ? u.nodes : [];
    // 节点忙＝实测 running>0（current.busy 就是这个口径）；本机/远端按 baseUrl 分。
    const nodeBusy = (local) => nodes.some((n) => Boolean(isLocalUrl(n.baseUrl)) === local && n?.current?.busy === true);
    const mainActive = llmActiveCountFor(llm);
    const secActive = secCfg ? llmActiveCountFor(secCfg) : 0;
    const extraActive = extras.reduce((sum, x) => sum + llmActiveCountFor(x), 0);
    const holder = String(localGpuState().holder || "");
    const units = {
      main: { busy: mainActive > 0, holder: "" },
      secondary: { busy: secActive > 0, holder: "" },
      extra: { busy: extraActive > 0, holder: "" },
      comfyLocal: { busy: nodeBusy(true), holder: "" },
      comfyRemote: { busy: nodeBusy(false), holder: "" },
      blender: { busy: holder === "blender", holder },
    };
    for (const jobId of ids) await recordUsage(jobId, { units });
  };
  setInterval(() => {
    tick().catch((error) => console.log(`[v2] 利用率台账采样失败（不影响服务）：${String(error?.message || error)}`));
  }, USAGE_LEDGER_EVERY_MS).unref?.();
}

// 后台任务一结束就叫醒总控（用户 2026-10-25 定：总控自己停下来等任务，不能没人管）。
//   · 它按的是"等任务"的暂停（pause.waitingOn=tasks）→ 清掉暂停、继续跑；
//   · 它已经正常结束了那一轮（没暂停、没在跑、没有确认卡）→ 也继续跑（任务结果等着它处理）。
//   · 用户按的暂停 / 停下讨论的暂停 → 一律不越权。
//   · **"等任务"这一种情况要跨过 pending 确认卡**（用户 2026-10-25 实障 job-071402）：
//     建模跑完时程序自己会建一张白模确认卡（pending），旧口径"有 pending 卡就不叫醒"于是**永远不叫**——
//     总控说过"跑完程序会自动叫醒我"，结果任务 12:28 结束、20 分钟后仍然没人接，页面就停在暂停上。
//     它明确在等这个任务，就该回来把结果和卡片推给人（后面要不要推进由它判断）。
onTaskDone(async (jobId, task) => {
  if (!/^job-/.test(jobId)) return;
  // 总控正在跑另一件事：别抢，但要记一个 wake（本轮结束后按它再起一轮，不能让"任务结束"白丢）。
  if (RUNNING.has(jobId)) { markWake(jobId); return; }
  const pause = await readPause(jobId).catch(() => ({ paused: false }));
  const waitTask = Boolean(pause?.paused && pause.by === "conductor" && pause.waitingOn === "tasks");
  const waitPrep = Boolean(pause?.paused && pause.by === "conductor" && pause.waitingOn === "prep");
  const autoWait = waitTask || waitPrep;
  if (pause?.paused && !autoWait) return;
  const gates = await listGates(jobId).catch(() => ({ gates: [] }));
  if (!autoWait && (gates.gates || []).some((g) => String(g?.status) === "pending")) return;
  // 已经收尾的任务不叫醒（避免把"早就跑完"的任务又拉起来重做）。
  const last = await lastLogEntry(jobId);
  if (last?.type === "job" && TERMINAL_JOB_PHASES.has(String(last.phase))) return;
  if (autoWait) await clearPause(jobId);
  await logEvent(jobId, {
    type: "job", phase: "task-done-wake",
    taskId: String(task?.id || ""), kind: String(task?.kind || ""), status: String(task?.status || ""),
    note: "后台任务结束 → 叫醒总控接着跑",
  }).catch(() => {});
  console.log(`[v2] 任务结束叫醒 ${jobId}：${task?.kind || ""} / ${task?.status || ""}`);
  startConductorAsync(jobId, { maxTurns: null }, resumeJob);
});
// **一段准备完 / 有新活可干 → 叫醒总控**（用户 2026-11-06 报障）：
//   准备链不是后台任务，跑完不触发 onTaskDone；总控在等渲染任务时会一直冻着，
//   明明空闲节点已经可以出下一段草稿了。这里只解「等任务」的暂停，用户按的暂停/停下讨论不动。
onWakeRequest(async (jobId, reason) => {
  if (!/^job-/.test(jobId)) return;
  if (RUNNING.has(jobId)) { markWake(jobId); return; }
  const pause = await readPause(jobId).catch(() => ({ paused: false }));
  const waitTask = Boolean(pause?.paused && pause.by === "conductor" && pause.waitingOn === "tasks");
  const waitPrep = Boolean(pause?.paused && pause.by === "conductor" && pause.waitingOn === "prep");
  const autoWait = waitTask || waitPrep;
  if (pause?.paused && !autoWait) return;
  // 准备队列还没跑空就再等等（队列跑空时 runOne 会再发一次 prep-drained）。
  if (waitPrep) {
    const pq = prepQueueStatus(jobId);
    if (pq.running.length + pq.waiting.length > 0) return;
  }
  const gates = await listGates(jobId).catch(() => ({ gates: [] }));
  if (!autoWait && (gates.gates || []).some((g) => String(g?.status) === "pending")) return;
  if (autoWait) await clearPause(jobId);
  await logEvent(jobId, {
    type: "job", phase: "ready-wake", reason: String(reason || ""),
    note: "有新活可干（一段准备完/切出新段）→ 叫醒总控接着派草稿或准备下一段",
  }).catch(() => {});
  console.log(`[v2] 有新活叫醒 ${jobId}：${reason || ""}`);
  startConductorAsync(jobId, { maxTurns: null }, resumeJob);
});

// 段循环本身**由总控调动**（用户 2026-10-23 定：最小循环也是总控的一条工具调用，循环大小只是参数）。
//   所以这里不再有第二套驱动器：确认卡通过 → 照常续跑总控 → 它调 `run_cycle_step` 推进下一段。

// 解掉"总控自己按的暂停"（by:"conductor"）。用户给了回应（点确认卡/发指令）＝它在等的那句话到了。
//   用户自己按的暂停（by:"user"）**不动**——那必须由用户点「继续」来解除。
//   返回 true＝确实解了一个（调用方日志里会看到 pause-cleared）。
async function clearConductorSelfPause(jobId, reason) {
  const pause = await readPause(jobId).catch(() => ({ paused: false, by: "" }));
  if (!pause?.paused || String(pause.by) !== "conductor") return false;
  await clearPause(jobId);
  await logEvent(jobId, {
    type: "job", phase: "pause-cleared", ok: true, by: "conductor", reason,
    note: "用户给了回应（确认卡决定/介入指令）→ 已解掉总控自己按的暂停，本轮继续推进",
  }).catch(() => {});
  return true;
}

// —— 任务列表 / 详情：实现已移到 lib/jobList.js（对外口径不变，拆出只为守住单文件行数）——
async function getJob(jobId) {
  const settings = await loadSettings().catch(() => null);
  const job = await summarizeJob(jobId, settings, isRunning);
  if (!job) return { status: 404, body: { ok: false, jobId, error: `没有这个任务：${jobId}` } };
  // **面板要显示真实卡点**（用户 2026-11-26）：每段补 why[]，不再把"过期/等卡/封期"显示成"材料已就绪"。
  await Promise.all((Array.isArray(job.segments) ? job.segments : []).map(async (seg) => {
    seg.why = await explainSegment(jobId, seg).catch(() => []);
  }));
  return { status: 200, body: { ok: true, job } };
}

// —— 任务**列表**的短缓存（2026-11-28）——
// 客户端每 5 秒拉一次 /api/jobs；30+ 段时一次要 stat 几十个段目录、再序列化近 1.6MB JSON（约 200ms/任务）。
// 做法＝**stale-while-revalidate**：请求永远先拿上一份快照（毫秒级返回），后台再刷新；
//   这样慢磁盘/多任务时也不会把请求拖到超时（远端 Tailscale 下尤其明显）。
//   · 只有冷启动（还没有任何快照）时，请求才等一次计算；
//   · 任何写请求（POST/PUT/DELETE）立即清空快照，避免操作后看到旧状态；
//   · **只缓存列表**：单任务详情不缓存（画布/测试会直接写盘再读）。
const JOBS_CACHE_TTL_MS = 3000;
const JOBS_LIST_CACHE = { at: 0, body: null };
let JOBS_LIST_REFRESH = null;
// 单任务详情 / 流水线状态（画布与面板 10–15 秒各拉一次，但每次要逐段算 why，2–5 秒）：
//   同样用 stale-while-revalidate（3 秒），请求立刻返回上一份快照，后台再算新的。
const JOB_VIEW_CACHE = new Map(); // key -> { at, body, refreshing }
const JOB_VIEW_TTL_MS = 3000;
function invalidateJobsCache() {
  JOBS_LIST_CACHE.at = 0;
  JOBS_LIST_CACHE.body = null;
  JOB_VIEW_CACHE.clear();
}
async function cachedJobView(key, compute) {
  const now = Date.now();
  let rec = JOB_VIEW_CACHE.get(key);
  if (!rec) { rec = { at: 0, body: null, refreshing: null }; JOB_VIEW_CACHE.set(key, rec); }
  if (rec.body && now - rec.at < JOB_VIEW_TTL_MS) return rec.body;
  if (!rec.refreshing) {
    rec.refreshing = compute()
      .then((body) => { rec.at = Date.now(); rec.body = body; return body; })
      .finally(() => { rec.refreshing = null; });
  }
  if (rec.body) return rec.body;
  return await rec.refreshing;
}
async function refreshJobsListNow() {
  const body = await listJobs(await loadSettings().catch(() => null), isRunning);
  JOBS_LIST_CACHE.at = Date.now();
  JOBS_LIST_CACHE.body = body;
  return body;
}
async function cachedJobsList() {
  const now = Date.now();
  if (JOBS_LIST_CACHE.body && now - JOBS_LIST_CACHE.at < JOBS_CACHE_TTL_MS) return JOBS_LIST_CACHE.body;
  if (!JOBS_LIST_REFRESH) JOBS_LIST_REFRESH = refreshJobsListNow().finally(() => { JOBS_LIST_REFRESH = null; });
  // 有旧快照就立刻返回（后台刷新）；没有才等这一次。
  if (JOBS_LIST_CACHE.body) return JOBS_LIST_CACHE.body;
  return await JOBS_LIST_REFRESH;
}

// —— GET /api/jobs/<id>/pipeline ——（分组/段循环的只读状态：绿=激活 灰=未激活 红=返工）
async function getPipeline(jobId) {
  const settings = await loadSettings().catch(() => null);
  const job = await summarizeJob(jobId, settings, isRunning);
  if (!job) return { status: 404, body: { ok: false, jobId, error: `没有这个任务：${jobId}` } };
  // 「在干活」不只等于"总控在跑"：总控经常停下来等后台任务（出片/白模），后台准备链也可能在跑。
  //   只按总控判会把"还在渲/还在备料"显示成"已停下 + 全灰"（用户 2026-11-10 说对不上）。
  const [tasks, prep] = await Promise.all([
    listTasks(jobId, { status: "running" }).catch(() => []),
    Promise.resolve(prepQueueStatus(jobId)),
  ]);
  const busy = (Array.isArray(tasks) ? tasks.length : 0) > 0 || (prep?.running?.length || 0) > 0;
  // tasks 也要传下去：白模/出片这类后台任务在日志里没有 agent 字段，靠它才能把对应行点亮成 running。
  const status = await readPipelineStatus(jobId, { settings, job, running: job.running, busy, tasks });
  // **材料列表也带真实卡点**（用户 2026-11-26）：和段状态同一口径——
  //   提示词过期 / 等确认卡 / 连续失败封期 / 等 Blender 都要能在面板上看见，不能只写"材料已就绪"。
  const rows = status?.materials?.rows;
  if (Array.isArray(rows)) {
    await Promise.all(rows.map(async (r) => {
      r.why = await explainSegment(jobId, {
        index: r.index, scene: r.scene,
        has: { prompt: r.hasPrompt === true, videoDraft: r.hasDraft === true, videoFinal: r.hasFinal === true },
      }).catch(() => []);
    }));
  }
  return { status: 200, body: { ...status, jobId } };
}

// —— GET /api/jobs/<id>/live ——（实时输出：只读；内存 + 镜像合并后每个 agent 最近一轮的正文/思考尾部）
// tail：正文/思考各自最多回传多少字（默认 600，上限 8000）——前端只显示最后几十个字，
//   传全量会让每秒轮询变成上百 KB，界面反而卡（用户 2026-11-16「不太流畅」）。
async function getLive(jobId, tail = 600) {
  if (!(await dirExists(jobDir(jobId)))) return { status: 404, body: { ok: false, jobId, error: `没有这个任务：${jobId}` } };
  const want = Math.floor(Number(tail));
  const cap = Number.isFinite(want) && want > 0 ? Math.min(8000, want) : 600;
  return { status: 200, body: { ok: true, jobId, at: nowIso(), agents: await liveSnapshot(jobId, { tail: cap }) } };
}

// —— GET /api/jobs/<id>/live/stream ——（SSE 直推：有新内容就推**整帧快照**，客户端整帧替换）
// 契约（客户端已按此对接，**不许改名/改形状**）：
//   响应头 text/event-stream + no-cache + keep-alive + X-Accel-Buffering:no（写完头立刻 flush）；
//   连上**立刻**推一帧 data: {"ok":true,"jobId":"…","at":"ISO","agents":[…]}
//   —— agents 与 /live?tail=400 完全一致，直接复用 liveSnapshot(jobId,{tail:400})，不另拼一份；
//   之后每次 beginTurn / pushDelta / endTurn 都推一帧完整快照（不是增量）。
// 节流：两次推送最短 200ms；窗口内的更新**补推最后一帧**（trailing，不能丢）；
//   但 running 的 agent 集合一变（有 agent 开始/结束）立刻推，不等节流。
// 跨进程（2026-11-16）：内存通知只覆盖**本进程**；白模子进程（previs-run.mjs）的输出只落在 live 镜像文件里，
//   所以再加一道 **500ms 轮询**：读一次合并快照的"版本"（最大 updatedAt ＋ running 集合），变了就按同一套节流推。
// 心跳：每 15 秒一行 `: ping`（注释行，客户端忽略；兼作"连接还活着"的探测）。
// 断开：req/res 的 close（或 error）→ 清掉三个定时器 + 退订，不留泄漏。
const LIVE_STREAM_TAIL = 400;
const LIVE_STREAM_MIN_GAP_MS = 200;
const LIVE_STREAM_PING_MS = 15 * 1000;
const LIVE_STREAM_POLL_MS = 500;

function handleLiveStream(req, res, jobId) {
  res.writeHead(200, {
    "Content-Type": "text/event-stream; charset=utf-8",
    "Cache-Control": "no-cache",
    "Connection": "keep-alive",
    "X-Accel-Buffering": "no",
  });
  res.flushHeaders?.();
  // 长连接**显式不超时**：SSE 靠"有数据就一直挂着"，一旦被默认的 socket 超时掐断，客户端会每几秒重连一次。
  //   这里只改**本连接**（req/res），不动 server 全局的 timeout/keepAlive 设置；
  //   收尾本来就走 close 事件，不依赖超时来回收连接。
  res.setTimeout?.(0);
  req.setTimeout?.(0);

  let closed = false;
  let lastSentAt = 0;              // 上次成功推送完整帧的时刻（节流基准）
  let pending = false;             // 节流窗口内是否还有"未推出去的变化"（trailing 补推）
  let writing = false;             // 正在异步取快照/写帧：期间的变化用 writeAgain 记住，写完补一帧
  let writeAgain = false;
  let throttleTimer = null;
  let pingTimer = null;
  let pollTimer = null;
  let polling = false;             // 轮询防重叠（读盘比 500ms 慢时不排队）
  let lastRunningKey = null;       // 首次取到后才参与"立刻推"的比较
  let lastVersion = "";            // 合并快照的版本（发现子进程的变化）
  let unsubscribe = () => {};

  // running 的 agent 集合指纹：开始/结束一个 agent 就会变 → 立刻推（用户看得见"谁开工/收工"）。
  async function runningKeyOf() {
    return (await liveAgentIds(jobId)).slice().sort().join("\n");
  }

  // 写一整帧：每次都现取快照（补推时推的就是最新状态，不是缓存的旧帧）。
  //   liveSnapshot 是异步的（要读 live 镜像），所以帧写入串行化：正在写时只置 writeAgain，写完再补一帧。
  async function writeFrame() {
    if (closed) return;
    if (writing) { writeAgain = true; return; }
    writing = true;
    try {
      const agents = await liveSnapshot(jobId, { tail: LIVE_STREAM_TAIL });
      if (closed) return;
      lastSentAt = Date.now();
      pending = false;
      const body = { ok: true, jobId, at: nowIso(), agents };
      try {
        res.write(`data: ${JSON.stringify(body)}\n\n`);
      } catch {
        release();   // 写不出去＝连接已经没了：按断开处理（清定时器 + 退订）
      }
    } catch {
      // 快照读失败（目录读不到等）：不掐连接，等下一次变化/轮询再推。
    } finally {
      writing = false;
      if (writeAgain && !closed) { writeAgain = false; writeFrame(); }
    }
  }

  async function onChange() {
    if (closed) return;
    let key = "";
    try { key = await runningKeyOf(); } catch { key = lastRunningKey ?? ""; }
    if (closed) return;
    // 首次拿不到基准就只记下，走节流路径推一帧（开连那一帧已由 writeFrame 发过，这里宁多不漏）。
    const keyChanged = lastRunningKey !== null && key !== lastRunningKey;
    lastRunningKey = key;
    const wait = LIVE_STREAM_MIN_GAP_MS - (Date.now() - lastSentAt);
    if (keyChanged || wait <= 0) {
      // 有 agent 开始/结束：立刻推（不受节流），并作废待补推的那一帧（它已包含在本次快照里）。
      if (throttleTimer) clearTimeout(throttleTimer);
      throttleTimer = null;
      pending = false;
      writeFrame();
      return;
    }
    // 节流窗口内：只记"还有变化"，到点补推最后一帧（窗口内多次更新合成一帧，不丢最后的）。
    pending = true;
    if (!throttleTimer) {
      throttleTimer = setTimeout(() => {
        throttleTimer = null;
        if (closed || !pending) return;
        writeFrame();
      }, wait);
    }
  }

  // 唯一的收尾口：清定时器 + 退订（幂等，close/error/写失败都走它）。
  function release() {
    if (closed) return;
    closed = true;
    if (throttleTimer) clearTimeout(throttleTimer);
    throttleTimer = null;
    if (pingTimer) clearInterval(pingTimer);
    pingTimer = null;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = null;
    unsubscribe();
  }

  unsubscribe = subscribeLive(jobId, onChange);
  writeFrame();   // 连上立刻一帧完整快照（即使此刻还没有任何 agent → agents:[]）
  // 开场版本：写帧之后取一次，之后只有"版本变了"才推（子进程更新镜像文件也会让版本变）。
  liveVersion(jobId).then((v) => { if (!closed) lastVersion = v; }).catch(() => {});

  pollTimer = setInterval(async () => {
    if (closed || polling) return;
    polling = true;
    try {
      const v = await liveVersion(jobId);
      if (closed || v === lastVersion) return;
      lastVersion = v;
      onChange();   // 复用同一套节流/立刻推规则
    } catch {
      // 读镜像失败：这次跳过，下一拍再试（不能因为读盘失败掐掉 SSE）
    } finally {
      polling = false;
    }
  }, LIVE_STREAM_POLL_MS);
  pollTimer.unref?.();

  pingTimer = setInterval(() => {
    if (closed) return;
    try { res.write(": ping\n\n"); } catch { release(); }
  }, LIVE_STREAM_PING_MS);

  req.on("close", release);
  res.on("close", release);
  res.on("error", release);
}

// —— POST /api/jobs ——
async function newJobId() {
  for (let i = 0; i < 20; i += 1) {
    const id = `job-${crypto.randomBytes(3).toString("hex")}`;
    if (!(await dirExists(jobDir(id)))) return id;
  }
  return `job-${Date.now().toString(36)}`;
}

// 异步跑总控（**复用 CLI 同一份实现**）：不阻塞响应；RUNNING 里登记以便 cancel 真停。
// runner 默认 runConductor；续跑用 resumeJob（同一份循环实现，只是不重写 story.txt）。
function startConductorAsync(jobId, options, runner = runConductor) {
  // 取消信号是**任务级**的（jobCancel）：同一个 signal 既掐总控这一轮，也掐在途 LLM / 出片 / 子进程。
  const signal = jobSignal(jobId);
  RUNNING.set(jobId, { startedAt: nowIso() });
  (async () => {
    const settings = await loadSettings().catch(() => null);
    await markRunning(jobId);
    let ended = null; // runner 的返回值（wake 判定要用"这一轮怎么结束的"，见下）
    try {
      ended = await runner(jobId, { ...options, settings, signal });
      // 停下有三种：done（完成）/ awaiting-confirm（工序产出→建待确认卡，等人）/ 其它（撞上限/升级/失败）。
      const phase = ended?.done ? "finished" : ended?.awaitingConfirm ? "awaiting-confirm" : ended?.awaitingAnswer ? "awaiting-answer" : "stopped";
      await logEvent(jobId, {
        type: "job", phase,
        ok: Boolean(ended?.ok && ended?.done), turns: ended?.turns ?? null, error: String(ended?.error || ""),
        ...(ended?.awaitingConfirm ? { gates: (ended.gates || []).map((g) => ({ step: g.step, scope: g.scope })), note: "工序产出：已停下等用户确认（通过 / 让模型改 / 驳回）" } : {}),
      });
    } catch (error) {
      await logEvent(jobId, { type: "job", phase: "crashed", error: String(error?.message || error) }).catch(() => {});
      // 崩溃＝必须让人知道（2026-11-08：这次的崩溃被客户端显示成"等你回答"，人根本收不到）。
      notify(jobId, {
        kind: "crashed",
        title: "【任务崩了】",
        body: String(error?.message || error).slice(0, 500),
        dedupeKey: `crashed:${String(error?.message || error).slice(0, 80)}`,
      }).catch(() => {});
    } finally {
      RUNNING.delete(jobId);
      await clearRunning(jobId);
      // 利用率只看任务本身（用户 2026-11-28）：真正跑完/停下后就不再往它名下记空闲采样；
      // 停下等确认卡/等回答时保持 active（准备链可能还在跑，那些仍是这个任务的占用）。
      if (!(ended?.awaitingConfirm || ended?.awaitingAnswer)) endTask(jobId);
    }
    // 期间又来了确认卡决定/人工指令（wake）→ 本轮正常结束后自动再跑一轮，别让第二个决定"没人接"。
    // 但**只在"这一轮是正常跑完的"时候续**（2026-10-22 实障 job-0d54a2：总控自己按了暂停，wake 又起一轮，
    //   新一轮开头读到 paused=true → 2 毫秒内又 awaiting-pause → 永久空转）。判定口径：
    //   · 被取消 / 崩了 / 撞上限(even if ok) → 不续；
    //   · 总控自行暂停（awaitingPause / paused）→ 不续（它要等人说话，续跑只会立刻再停）；
    //   · 停下等确认卡（awaitingConfirm）→ 不续（人还没点）；
    //   · 另有 pending 确认卡 → 不续（起来也没事可做）。
    const pausedByItself = Boolean(ended?.awaitingPause || ended?.paused);
    const stoppedForHuman = Boolean(ended?.awaitingConfirm || ended?.awaitingAnswer);
    const normalEnd = Boolean(ended && ended.ok === true && !pausedByItself && !stoppedForHuman);
    if (WAKE.has(jobId) && !normalEnd) {
      WAKE.delete(jobId);
      await logEvent(jobId, {
        type: "job", phase: "wake-skipped",
        note: signal.aborted ? "本轮被取消：不自动续跑"
          : pausedByItself ? "本轮是总控自行暂停/等人：不自动续跑（继续跑只会立刻再停）"
          : stoppedForHuman ? "本轮停下等确认卡：不自动续跑（等你点）"
          : "本轮非正常跑完（撞上限/升级/崩溃）：不自动续跑",
      }).catch(() => {});
    } else if (!signal.aborted && WAKE.has(jobId)) {
      WAKE.delete(jobId);
      const gatesNow = await listGates(jobId).catch(() => ({ gates: [] }));
      const pending = (gatesNow.gates || []).some((g) => String(g?.status) === "pending");
      if (pending) {
        await logEvent(jobId, {
          type: "job", phase: "wake-skipped",
          note: "本轮期间收到过确认卡决定/人工指令，但仍有待确认卡：等人，不自动续跑",
        }).catch(() => {});
      } else {
        await logEvent(jobId, {
          type: "job", phase: "wake-resume",
          note: "本轮期间收到过确认卡决定/人工指令：已自动再起一轮（不会丢、不用等下一次点击）",
        }).catch(() => {});
        startConductorAsync(jobId, options, runner);
      }
    }
  })();
}

async function handleCreateJob(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch (error) {
    return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message || error)}` });
  }
  const story = String(payload?.story ?? "");
  if (!story.trim()) return sendJson(res, 400, { ok: false, error: "story 必填：剧本不能为空（story＝用户提供的剧本全文）" });
  const name = String(payload?.name ?? "").trim();
  const storyStartTime = String(payload?.storyStartTime ?? "").trim();
  // 场景白模复用（用户 2026-11-11 定）：创建任务时由用户选择；默认 true（同图同场景直接复用）。
  // false＝本任务重新建模（上次场景建坏了时用），但同一任务内仍只建一次、不许来回改。
  const reuseScenes = payload?.reuseScenes === false ? false : true;
  const assetIds = Array.isArray(payload?.assetIds) ? payload.assetIds.map((x) => String(x)) : [];
  // 音频参考（资产集 kind=audio 的素材 id，**最多 3 条**；随任务集带过来，可空）→ 复制进 uploads/ 并写 jobSettings.audioRefs。
  const audioAssetIds = (Array.isArray(payload?.audioAssetIds) ? payload.audioAssetIds : []).map((x) => String(x)).filter(Boolean).slice(0, AUDIO_MAX);
  // 用哪个任务集新建的（可选）：用来记该任务集的「使用次数/最近使用」。只是记账，不影响建任务本身。
  const presetId = String(payload?.presetId ?? "").trim();
  const jobId = await newJobId();
  // 轮数**基线**读设置 agent.conductor.maxTurns（默认 0＝不限制，唯一口径）；本函数解析一次，prepareJob 与总控用同一条基线。
  // 实际上限（含按段数放大的下限）由总控每轮重算（agentContext.resolveConductorTurnLimit，唯一一处）。
  const settings = await loadSettings().catch(() => null);
  const maxTurns = resolveConductorMaxTurns(settings?.agent);
  // 先同步把 story.txt 落盘（保证返回时文件已在），再异步起总控。
  await prepareJob(jobId, { story, name, maxTurns, settings, storyStartTime, reuseScenes });
  // 新任务开始：重置**这个任务**的算力利用率起算点（推理端从"任务开始"算；ComfyUI 等"第一次草稿"再起算）。
  //   利用率按任务分开记，不接着用上一个任务的数（用户 2026-11-28）。
  resetTaskAnchors(jobId);
  // 从资产库选中的图 → **复制**进该任务 uploads/（引用记录写 uploads/_library-refs.json）；
  // 缺失的 id 如实列出，不假装用了。
  let attached = { refs: [], missing: [] };
  if (assetIds.length) {
    try {
      attached = await attachLibraryAssetsToJob(jobId, assetIds);
    } catch (error) {
      await logEvent(jobId, { type: "job", phase: "library-refs-fail", ok: false, error: String(error?.message || error) }).catch(() => {});
      return sendJson(res, 500, { ok: false, jobId, error: `任务已建，但把库图放进任务失败：${String(error?.message || error)}` });
    }
  }
  // 音频参考（随任务集带过来，最多 3 条）：逐个素材复制进本任务 uploads/ → 写 jobSettings.audioRefs
  // （出片时 media.js 逐条上传并挂到 H3 的 ref_audios.ref_audio_0/1/2）。失败**如实记**，不当成没给过（任务已建，不影响）。
  const audioAttached = [];
  const audioNotes = [];
  for (const assetId of audioAssetIds) {
    const copied = await copyAssetIntoJobUploads(jobId, assetId).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (copied.ok) {
      audioAttached.push({ assetId: copied.assetId, name: copied.assetName, file: copied.file });
    } else {
      await logEvent(jobId, { type: "job", phase: "audio-ref-fail", ok: false, assetId, error: copied.error }).catch(() => {});
      audioNotes.push(`音频参考素材 ${assetId} 没带上：${copied.error}`);
    }
  }
  if (audioAttached.length) await saveJobSettings(jobId, { audioRefs: audioAttached.map((a) => path.basename(a.file)) });
  let audioNote = audioAttached.length
    ? `；音频参考已带上 ${audioAttached.length} 条（${audioAttached.map((a) => `${a.name} → ${a.file}`).join("、")}；出片时按顺序挂到 ref_audio_0/1/2）`
    : "";
  if (audioNotes.length) audioNote = `${audioNote}；有 ${audioNotes.length} 条音频参考没带上：${audioNotes.join("；")}`;
  // 用户角色表（**权威**：作者手写、跨章复用；用户 2026-10-08 定）：正文**原样**落盘成 castSheet.md，
  // 由 materials.js 的「角色表」材料单元原样交给 roles/script/style/sound/dialogue。
  // 为什么要有：原文给不出"性别/年龄段/声线"这类只有作者知道的事（实测：观澜声线无性别 → 出片女声）。
  // 程序**不解析、不改字、不判好坏**；没给也**不报错**（角色表是可选输入，如实说明即可）。
  //
  // 来源两条（**唯一两份**，不再有第三条"资产集素材"）：
  //   · payload 直接给 `castSheet` 文本 → 来源记 "payload"；
  //   · 否则从**任务集**（presetId）里读它保存的 `castSheet` 带出 → 来源记 "preset:<id>"。
  //     （用户 2026-10-08 改口径：角色表挂**任务集**、随"原文＋图 id"一起复用；不再走资产集那条 cast 素材路。）
  let castNote = "";
  let castSheetText = String(payload?.castSheet ?? "").trim();
  let castSource = castSheetText ? "payload" : "";
  let castFromLabel = "客户端直接给的文本";
  if (!castSheetText && presetId && isValidPresetId(presetId)) {
    const got = await getPreset(presetId).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (got.ok) {
      const t = String(got.preset?.castSheet ?? "").trim();
      if (t) {
        castSheetText = t;
        castSource = `preset:${presetId}`;
        castFromLabel = `任务集 《${got.preset?.name || presetId}》/${presetId}`;
      }
      // 任务集存在但没设角色表：不报错、不当"给了空表"——下面照常走"未提供"分支（如实）。
    } else {
      await logEvent(jobId, { type: "job", phase: "cast-sheet", ok: false, presetId, error: got.error }).catch(() => {});
      castNote = `；读任务集 ${presetId} 的角色表失败：${got.error}`;
    }
  }
  // 内容本体落 castSheet.md（原样）；成败都如实记。
  if (castSheetText) {
    const wrote = await writeCastSheet(jobId, castSheetText).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (wrote.ok) {
      await logEvent(jobId, { type: "job", phase: "cast-sheet", ok: true, chars: wrote.chars, source: castSource,
        note: "用户角色表（权威）已原样落盘：交给 roles/script/style/sound/dialogue；程序不解析、不改字、不判好坏" }).catch(() => {});
      castNote = `；用户角色表已带上（${wrote.chars} 字，来自 ${castFromLabel}，**权威**：性别/年龄段/声线以它为准）`;
    } else {
      await logEvent(jobId, { type: "job", phase: "cast-sheet", ok: false, error: wrote.error }).catch(() => {});
      castNote = `；用户角色表没落盘：${wrote.error}`;
    }
  } else if (!castNote) {
    // 没给（或任务集里没设）——如实说明，不报错
    castNote = "；未提供用户角色表（可选输入：原文给不出的性别/年龄段/声线，模型只能按已有材料写，判断不了会如实写进 notes）";
  }
  // **来源如实记账**（用户 2026-10-08 要求"任务里要能看见用了哪份、多少字、来自哪里"）：
  // 没提供也写 present:false（不许静默缺席）；内容本体在 castSheet.md，这里只记结构。
  const wroteOk = castSheetText ? await readCastSheet(jobId) : { present: false, text: "" };
  await saveJobSettings(jobId, {
    castSheet: { present: Boolean(wroteOk.present), chars: wroteOk.present ? String(wroteOk.text || "").length : 0, source: castSource },
  }).catch((error) => logEvent(jobId, { type: "job", phase: "cast-sheet", ok: false, error: `记账失败：${String(error?.message || error)}` }).catch(() => {}));
  // 总体风格指导（**任务级权威**：建筑风格 / 角色设计 / 材质色彩，用户 2026-10-19 定）：
  //   原样落盘成 styleGuide.md；由 materials.js 交给 style/roles/scenes/props、由 conductor/enrich 一并拿到。
  //   必须**在启动总控之前**写入——否则第一轮 agent 读不到。
  let styleGuideNote = "";
  const styleGuideText = String(payload?.styleGuide ?? "").trim();
  if (styleGuideText) {
    const wrote = await writeStyleGuide(jobId, styleGuideText).catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (wrote.ok) {
      await logEvent(jobId, { type: "job", phase: "style-guide", ok: true, chars: wrote.chars,
        note: "总体风格指导（权威）已原样落盘：交给 style/roles/scenes/props/enrich/conductor；程序不解析、不改字" }).catch(() => {});
      styleGuideNote = `；总体风格指导已带上（${wrote.chars} 字，**权威**：建筑风格/角色设计以它为准）`;
    } else {
      await logEvent(jobId, { type: "job", phase: "style-guide", ok: false, error: wrote.error }).catch(() => {});
      styleGuideNote = `；总体风格指导没落盘：${wrote.error}`;
    }
  } else {
    styleGuideNote = "；未提供总体风格指导（可选：建筑风格/角色设计这类只有作者知道的取向）";
  }
  // autoStart:false ＝ **只建任务、不自动起总控**（用户 2026-10-22：要用"段循环/单步"自己驱动时）。
  //   默认 true（老行为不变）。
  const autoStart = payload?.autoStart !== false;
  if (autoStart) {
    startConductorAsync(jobId, { story, brief: "", maxTurns });
  } else {
    await logEvent(jobId, {
      type: "job", phase: "created-idle", ok: true,
      note: "已创建任务，但**没有自动启动总控**（autoStart:false）——等你用段循环/单步驱动",
    }).catch(() => {});
  }
  // 任务集记账（可选）：用这个任务集新建的 → useCount+1、lastUsedAt=now；不存在如实说明，不影响任务。
  let presetNote = "";
  if (presetId) {
    if (!isValidPresetId(presetId)) presetNote = `；任务集 id 非法（${presetId}），未记使用次数`;
    else {
      const used = await markPresetUsed(presetId).catch(() => ({ ok: false }));
      presetNote = used.ok ? `；已记任务集 ${presetId} 使用一次（第 ${used.preset.useCount} 次）` : `；任务集 ${presetId} 不存在，未记使用次数`;
    }
  }
  return sendJson(res, 200, {
    ok: true, jobId, name, storyChars: story.length, storyStartTime,
    assets: attached.refs, missingAssets: attached.missing, audio: audioAttached, presetId: presetId || "",
    reuseScenes,
    note: (autoStart
      ? "已异步启动总控循环（runConductor）；进度看 GET /api/jobs/<id>/log 与 /sessions"
      : "已创建任务，**没有启动总控**（autoStart:false）：等你点「继续」（POST /api/jobs/<id>/resume）起总控——段循环（一段一次）由总控自己调 `run_cycle_step` 推进")
      + (storyStartTime ? `；正文起始时间（用户指定）＝「${storyStartTime}」` : "；正文起始时间未指定（不会默认昼夜）")
      + (reuseScenes ? "；场景白模：允许复用已有缓存" : "；场景白模：**本任务重新建模**（不复用全局缓存）")
      + (attached.refs.length ? `；该任务引用了 ${attached.refs.length} 张库图（复制进 uploads/）` : "")
      + (attached.missing.length ? `；有 ${attached.missing.length} 个库图 id 找不到（见 missingAssets）` : "")
      + audioNote
      + castNote
      + styleGuideNote
      + presetNote,
  });
}

// —— GET /api/jobs/<id> ——（实现见上，getJob 只此一处）

// —— POST /api/jobs/<id>/cancel ——
// **取消＝立刻停**（用户 2026-10-26 定，和「暂停」是两个概念）：
//   ① abort 任务级信号 → 在途 LLM 请求被中断；ComfyUI 的 waitForHistory 收到 abort 会去 cancel 远端 promptId；
//   ② 杀掉已登记的子进程树（Blender / node 预演 / ffmpeg）；
//   ③ 落取消标记（后台准备链的步骤边界读它；看护也不会再自动续跑）+ 清准备队列 + abort 总控那一轮。
async function handleCancel(res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  const stopped = await cancelJobScope(jobId, "用户取消：立刻停止");
  await setPause(jobId, { by: "cancel", note: "用户取消：立即停止" }).catch(() => null);
  const queue = stopQueue(jobId, "用户取消");
  const entry = RUNNING.get(jobId);
  if (!entry) {
    await logEvent(jobId, {
      type: "job", phase: "cancel", running: false, aborted: true, cleanups: stopped.cleanups,
      note: `收到取消请求：已发停止信号（在途 LLM/ComfyUI 立刻停、子进程已杀 ${stopped.cleanups} 项）；没有在跑的总控；已清空准备队列 ${queue.dropped.length} 项`,
    });
    return sendJson(res, 200, {
      ok: true, jobId, running: false, aborted: true, cleanups: stopped.cleanups, droppedFromQueue: queue.dropped,
      note: "已发停止信号：在途 LLM 请求中断、ComfyUI 远端任务取消、子进程（Blender/ffmpeg）已杀；"
        + `该任务当前没有在跑的总控；准备队列已清空${queue.dropped.length ? `（${queue.dropped.map((n) => `第 ${n} 段`).join("、")}）` : ""}`,
    });
  }
  await logEvent(jobId, {
    type: "job", phase: "cancel", running: true, startedAt: entry.startedAt,
    aborted: true, cleanups: stopped.cleanups, droppedFromQueue: queue.dropped,
    note: "已取消：任务级停止信号已发出（在途 LLM 中断 / ComfyUI 远端 cancel / 子进程树已杀）+ 清准备队列；总控循环停止",
  });
  return sendJson(res, 200, {
    ok: true, jobId, running: true, aborted: true, cleanups: stopped.cleanups, droppedFromQueue: queue.dropped,
    note: "已立刻停止：在途 LLM 请求中断、ComfyUI 远端任务已发 cancel、Blender/ffmpeg 子进程已杀；准备队列已清空",
  });
}

// —— DELETE /api/jobs/<id> ——
// 口径（用户要求）：**直接删除、不归档、不可恢复** —— 直接删 v2/data/<id>/ 整目录，不再复制到 backups/deleted/。
// **只允许删 v2/data 之下**；**正在跑的任务拒绝删除**（409，说清原因）；删失败**如实报错**（不假装删了）。
async function handleDeleteJob(res, jobId) {
  const dir = jobDir(jobId);
  const stat = await fs.stat(dir).catch(() => null);
  if (!stat || !stat.isDirectory()) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  const resolved = path.resolve(dir);
  const dataRoot = path.resolve(DATA_DIR);
  // 只允许删 v2/data/<id>（严格子目录），绝不碰到 data 根或越界路径。
  if (resolved === dataRoot || !resolved.startsWith(dataRoot + path.sep)) {
    return sendJson(res, 403, { ok: false, jobId, error: "拒绝删除：目标不在 v2/data 之下的任务目录" });
  }
  if (RUNNING.has(jobId)) {
    await logEvent(jobId, { type: "job", phase: "delete-refused", ok: false, note: "任务正在跑，拒绝删除（先取消并等它停下）" }).catch(() => {});
    return sendJson(res, 409, {
      ok: false, jobId, running: true,
      error: "该任务的总控正在运行：拒绝删除（先点「取消任务」，等它真正停下后再删）",
    });
  }
  try {
    await fs.rm(resolved, { recursive: true, force: true });
  } catch (error) {
    const message = String(error?.message || error);
    await logEvent(jobId, { type: "job", phase: "delete-failed", ok: false, error: message, note: "删除失败：任务目录仍在（未删成）" }).catch(() => {});
    return sendJson(res, 500, { ok: false, jobId, error: `删除失败（任务仍在）：${message}` });
  }
  return sendJson(res, 200, {
    ok: true, jobId, deleted: true, direct: true, recoverable: false,
    note: `已直接删除任务 ${jobId}（不归档、不可恢复）`,
  });
}

// —— POST /api/jobs/<id>/resume —— 从当前状态接着跑（续跑；已完成产物不重做）。
// 幂等口径：**正在跑时重复调用 → 409 如实拒绝**（不启第二个总控）；停下后调用 → 真的再起一轮。
async function handleResume(res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  if (RUNNING.has(jobId)) {
    await logEvent(jobId, { type: "job", phase: "resume-refused", ok: false, note: "任务正在跑：重复的续跑请求如实拒绝（不启第二个总控）" }).catch(() => {});
    return sendJson(res, 409, {
      ok: false, jobId, running: true,
      error: "该任务的总控正在运行：拒绝重复续跑（等它停下再续，或先点「取消任务」）",
    });
  }
  // 「继续」＝清掉暂停标记（暂停是"停在边界等你说"，继续就恢复推进）。
  const wasPaused = (await readPause(jobId)).paused;
  if (wasPaused) await clearPause(jobId);
  // 取消/暂停时任务级信号是 abort 的 → 继续要换一个新的 controller，后续工作才能重新拿到未中断的信号。
  resetJobCancel(jobId);
  const settings = await loadSettings().catch(() => null);
  const maxTurns = resolveConductorMaxTurns(settings?.agent);
  // 续跑不重置起算点：只在没有起点时补一个（服务重启后仍沿用任务开始时间）。
  await ensureTaskAnchor(jobId).catch(() => {});
  startConductorAsync(jobId, { maxTurns }, resumeJob);
  return sendJson(res, 200, {
    ok: true, jobId, resumed: true, wasPaused,
    note: wasPaused
      ? "已「继续」：清掉暂停，总控接着推进任务（已完成的产物不重做）"
      : "已从当前状态起跑总控（续跑）：已完成的产物不重做，总控依据现有 state 决定接着做什么",
  });
}

// —— POST /api/jobs/<id>/pause —— 「暂停」（人机协作·停下来讨论，用户 2026-10-12 定）。
// 与 /cancel 的区别：暂停**不中断**在跑的图/片，只在**轮次边界**停下；可继续、可讨论。
// 总控**自己**也能暂停（动作 JSON 里 pause:true，见 conductor.js）——两个入口、一个状态。
async function handlePause(res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  await setPause(jobId, { by: "user", note: "" });
  // 暂停也要挡住**后台准备队列**（用户 2026-10-26 报障）：不再起新的准备；正在跑的那一段
  //   会在准备链的下一步边界停下（cyclePrepare 的 stopHere），在途请求不打断。
  const queue = stopQueue(jobId, "用户暂停");
  const running = RUNNING.has(jobId);
  await logEvent(jobId, {
    type: "job", phase: "pause-requested", ok: true, running,
    droppedFromQueue: queue.dropped,
    note: running
      ? "已请求暂停：总控将在**当前轮结束的边界**停下等你（不中断在跑的图/片）；后台准备队列已清空，正在准备的那段也会在下一步边界停"
      : "已置暂停（任务当前没在跑）：你发消息它会回答、但不推进任务；后台准备队列已清空",
  }).catch(() => {});
  return sendJson(res, 200, {
    ok: true, jobId, paused: true, running, droppedFromQueue: queue.dropped,
    note: running
      ? "已请求暂停：总控在当前轮跑完的边界停下；后台准备在这里收尾（不再起新步骤、不再派新段）；正在出的图/片不中断。停下后可以跟它讨论，点「继续」恢复"
      : "已置暂停：任务当前没在跑；后台准备队列已清空，你发消息它只回答、不推进任务，点「继续」恢复推进",
  });
}

// —— POST /api/jobs/<id>/unblock —— 人工解封（用户 2026-11-18）。
// body { segment?, stage? }：清掉该段该环节（或全部）在封期窗口内的失败连击。
// 实现方式＝在台账里 append 一条 state:"done", by:"manual-unblock"（**不删历史**）：
//   "连续失败"只看最后一条状态，最后一条变成 done，下一次调度/准备就会立刻重试。
async function handleUnblock(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  let body = {};
  try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch {
    return sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON" });
  }
  const rawSeg = body?.segment;
  const segment = parseSegIndex(rawSeg);
  if (rawSeg !== undefined && rawSeg !== null && rawSeg !== ""
    && !isSegIndex(segment)) {
    return sendJson(res, 400, { ok: false, error: "segment 必须是段号（如 12 / 12-1；或省略＝全部段）" });
  }
  const stage = String(body?.stage ?? "");
  const out = await unblockStages(jobId, {
    segment: isSegIndex(segment) ? segment : 0,
    stage,
  });
  await logEvent(jobId, {
    type: "ledger", phase: "manual-unblock", segment: Number(segment) || 0, stage,
    cleared: out.cleared, items: out.items,
    note: out.cleared
      ? `人工解封 ${out.cleared} 处（追加 done，不删历史）：${out.items.map((x) => `第 ${x.segment} 段 ${x.stage}`).join("、")}`
      : "人工解封：当前没有匹配的阻塞项（无需改动台账）",
  }).catch(() => {});
  return sendJson(res, 200, {
    ok: true, jobId, cleared: out.cleared, items: out.items,
    note: out.cleared
      ? `已解封 ${out.cleared} 处：台账追加了一条 done（by:manual-unblock），下一次调度/准备会立刻重试`
      : "当前没有匹配的阻塞项（台账未改动）",
  });
}

// —— POST /api/jobs/<id>/rerun —— 用该任务的原文＋图**再跑一次**（新建任务并开始）。
// 口径：**不复制旧任务的任何产物**（segments/images 等一概不带）；只带 story.txt + 任务级起始时间 + uploads/（照带用户上传图）。
// 任务名按现有展示口径＝「<源 jobId> · 复跑」（v2 任务无持久化名字段，见 job.js:rerunJob 注释）。
async function handleRerun(res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  const settings = await loadSettings().catch(() => null);
  const maxTurns = resolveConductorMaxTurns(settings?.agent);
  const nextJobId = await newJobId();
  let result;
  try {
    result = await rerunJob(nextJobId, jobId, { maxTurns, settings });
  } catch (error) {
    return sendJson(res, 500, { ok: false, jobId, error: `复跑失败：${String(error?.message || error)}` });
  }
  if (!result.ok) return sendJson(res, 404, { ok: false, jobId, error: result.error });
  // 复跑＝新任务开始：重置**新任务**的算力利用率起算点（同上）。
  resetTaskAnchors(nextJobId);
  await logEvent(nextJobId, {
    type: "job", phase: "rerun", ok: true, sourceJobId: jobId,
    note: `复跑自 ${jobId}（用同一套原文＋图新建；不复制旧任务产物）`,
  }).catch(() => {});
  startConductorAsync(nextJobId, { story: result.story, brief: "", maxTurns });
  return sendJson(res, 200, {
    ok: true, jobId: nextJobId, sourceJobId: jobId, name: result.name,
    storyChars: result.storyChars, storyStartTime: result.storyStartTime, uploads: result.uploads,
    note: `已用任务 ${jobId} 的同一套（原文＋图）新建任务 ${nextJobId} 并开始；`
      + `照带上传图 ${result.uploads.length} 张${result.storyStartTime ? `；正文起始时间＝「${result.storyStartTime}」` : ""}；`
      + "不复制旧任务的产物（segments/images 没带过来）。",
  });
}

// —— GET /api/jobs/<id>/gates —— 待确认卡列表（分步确认，用户 2026-10-10）。
async function handleGates(res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  const { gates } = await listGates(jobId);
  const pendingCount = gates.filter((g) => g.status === "pending").length;
  return sendJson(res, 200, { ok: true, jobId, pendingCount, gates });
}

// —— POST /api/jobs/<id>/gates/<gateId>/decide —— 人对某张待确认卡做决定（通过/让模型改/驳回）。
// 决定后：任务没在跑就**续跑**（总控据 gateFact 继续；"要求改/驳回"的批注也随事实带回）。
async function handleGateDecide(req, res, jobId, gateId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  let payload;
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch (error) {
    return sendJson(res, 400, { ok: false, jobId, error: `请求体不是合法 JSON：${String(error?.message || error)}` });
  }
  const result = await decideGate(jobId, gateId, {
    decision: payload?.decision,
    note: payload?.note,
    by: String(payload?.by || "user"),
  });
  if (!result.ok) return sendJson(res, 400, { ok: false, jobId, gateId, error: result.error });
  await logEvent(jobId, {
    type: "job", phase: "gate-decide", ok: true, gateId, step: result.gate.step, scope: result.gate.scope,
    decision: payload?.decision, noteChars: String(payload?.note || "").length,
    note: result.gate.status === "approved" ? "用户通过该工序" : result.gate.status === "rejected" ? "用户驳回该工序（做法不认可）→ 不自动重做，等用户给新方向" : "用户要求改该工序（做法认可、细节不对；批注已带回总控，就地重做）",
  }).catch(() => {});
  const running = RUNNING.has(jobId);
  // **驳回 ≠ 要求改**（用户 2026-10-10 定）：
  //   · 要求改（revise）＝做法认可、细节不对 → 该工序**就地重做**，自动继续（下面照常续跑）；
  //   · 驳回（reject）＝做法不认可 → **不自动重做**，停下等用户在对话里给新方向（用户一说即自动续跑）。
  if (result.gate.status === "rejected") {
    await logEvent(jobId, {
      type: "job", phase: "awaiting-direction", ok: true,
      gate: { step: result.gate.step, scope: result.gate.scope },
      note: `已驳回「${stepLabel(result.gate.step)}${result.gate.scope ? `·${result.gate.scope}` : ""}」：不自动重做，等你在对话里给新方向`,
    }).catch(() => {});
    return sendJson(res, 200, {
      ok: true, jobId, gate: result.gate, resumed: false, awaitingDirection: true,
      note: "已驳回：**不会自动重做**。请在下面对话框里告诉我你想怎么做（说一句即自动续跑）",
    });
  }
  // **攒齐再发**（用户 2026-10-22 定）：「等我这次都确认完一起发给模型，而不是我点一个发一个」。
  //   还有 pending 卡 → 只落盘、先不起跑；等最后一张点完，下面那段才会真正续跑。
  {
    const after = await listGates(jobId).catch(() => ({ gates: [] }));
    const pendingLeft = (after.gates || []).filter((g) => String(g?.status) === "pending");
    if (pendingLeft.length) {
      await logEvent(jobId, {
        type: "job", phase: "gate-batch-wait", ok: true, pending: pendingLeft.length,
        gates: pendingLeft.map((g) => ({ step: g.step, scope: g.scope })),
        note: "还有待确认卡：先攒着，等全部点完再一起发给总控（不一张一发）",
      }).catch(() => {});
      return sendJson(res, 200, {
        ok: true, jobId, gate: result.gate, resumed: false,
        waitingFor: pendingLeft.map((g) => `${g.step}${g.scope ? `·${g.scope}` : ""}`),
        note: `已记录；还有 ${pendingLeft.length} 张待确认，等你全部点完后一起发给模型`,
      });
    }
  }
  // 总控**自己**按的暂停（by:"conductor"）＝它在等人说话。用户刚点了确认卡＝这就是在说话 → 解掉这个暂停，
  //   让这一轮能真正推进（2026-10-22 实障 job-0d54a2：自暂停后点卡，起跑立刻又读到 paused=true → 等于没点）。
  //   用户**自己**按的暂停（by:"user"）不动——那要等用户点「继续」。
  //   用户**取消**（by:"cancel"）＝立刻停：点卡也不许偷偷续跑，先点「继续」。
  {
    const pauseNow = await readPause(jobId).catch(() => ({ paused: false, by: "" }));
    if (pauseNow.paused && String(pauseNow.by) === "cancel") {
      return sendJson(res, 409, {
        ok: false, jobId, cancelled: true,
        error: "任务已取消：先点「继续」恢复，再裁决确认卡（取消状态下不会偷偷续跑）",
      });
    }
  }
  await clearConductorSelfPause(jobId, "gate-decision");
  if (!running) {
    const settings = await loadSettings().catch(() => null);
    const maxTurns = resolveConductorMaxTurns(settings?.agent);
    startConductorAsync(jobId, { maxTurns }, resumeJob);
  } else {
    // 正在跑：这个决定不能"白记"——本轮结束后自动再起一轮（见 WAKE 头注）。
    markWake(jobId);
  }
  return sendJson(res, 200, {
    ok: true, jobId, gate: result.gate, resumed: !running,
    note: result.gate.status === "approved"
      ? (running ? "已通过；任务在跑，本轮结束后会按这个决定继续（不会丢）" : "已通过；已从当前状态续跑")
      : (running ? "要求改已记录；本轮结束后会按批注就地重做该工序" : "要求改已记录；已续跑，总控据批注就地重做该工序"),
  });
}

// —— POST /api/jobs/<id>/directives —— 人工「介入」：落盘一条指令，下一轮总控输入带上它。
async function handleDirectives(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  let payload;
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch (error) {
    return sendJson(res, 400, { ok: false, jobId, error: `请求体不是合法 JSON：${String(error?.message || error)}` });
  }
  const out = await deliverDirective(jobId, payload?.text, String(payload?.by || "user"));
  return sendJson(res, out.status, out.body);
}

// 人工指令的**唯一受理实现**（用户 / QQ / 助理共用）：落盘 + 对话 + 解自暂停 + 当场续跑/唤醒。
//   助理的 send_directive 工具也走这里（by="assistant"），保证行为与用户手动发指令完全一致。
async function deliverDirective(jobId, text, by = "user") {
  const result = await addDirective(jobId, text, { by });
  if (!result.ok) return { status: 400, body: { ok: false, jobId, error: result.error } };
  // 对话落盘（人↔总控，唯一一份见 conversation.js）：用户这句作为一条"用户"发言。
  await appendMessage(jobId, { by: "user", text: result.item.text }).catch(() => {});
  // **当场受理**（用户 2026-10-10）：任务没在跑就立刻续跑——用户说的话立即进总控本轮输入，
  // 而不是"存着等手动点继续"（那正是"有问题不能及时让模型改"的根因）。
  const running = RUNNING.has(jobId);
  // 总控自己按的暂停＝它在等人说话；用户刚说了话 → 解掉它（用户自己按的暂停不动）。
  await clearConductorSelfPause(jobId, "directive");
  if (!running) {
    const settings = await loadSettings().catch(() => null);
    const maxTurns = resolveConductorMaxTurns(settings?.agent);
    startConductorAsync(jobId, { maxTurns }, resumeJob);
  } else {
    // 正在跑：这句指令也不能"等下一轮"——本轮结束后自动再起一轮（见 WAKE 头注）。
    markWake(jobId);
  }
  await logEvent(jobId, {
    type: "job", phase: "directive", ok: true, id: result.item.id, chars: result.item.text.length, running,
    resumed: !running,
    note: running ? "指令已落盘，将在本轮/下一轮总控输入里带上" : "任务原本没在跑：已**当场续跑**，这句立即进总控本轮输入",
  }).catch(() => {});
  return {
    status: 200,
    body: {
      ok: true, jobId, directive: result.item, running, resumed: !running,
      note: running
        ? "已送达：总控本轮/下一轮会据它调整（可在对话里看导演回复）"
        : "已**当场受理**：任务原本没在跑，已自动续跑并把这句带进本轮输入",
    },
  };
}

// —— QQ 入站消息 → 总控（2026-11-09 用户报障：「总控消息能发到 QQ，但我回复的没送给总控」）——
// 口径与 POST /directives 完全一致：落一条人工指令 + 对话 + 解掉总控自暂停 + 当场续跑/唤醒本轮结束后的下一轮。
// 目标任务怎么选：**最近一次推过通知的任务**优先（QQ 上你回的那条消息就是它发的），否则退到最新的任务目录。
async function handleQqUserMessage({ text } = {}) {
  const body = String(text || "").trim();
  if (!body) return { ok: false, error: "空消息" };
  const settings = await loadSettings().catch(() => null);
  // 开源版权限收口（settings.notify.qqPermission）：readonly＝只回执不推进；confirm＝落指令但不主动叫醒。
  const perm = String(settings?.notify?.qqPermission || "full");
  if (perm === "readonly") {
    return { ok: true, ignored: true, note: "QQ 消息权限为只读（notify.qqPermission=readonly）：不落指令、不推进任务" };
  }
  let jobId = lastNotifiedJob();
  if (!jobId || !(await dirExists(jobDir(jobId)))) {
    const listed = await listJobs(settings, isRunning).catch(() => null);
    jobId = String(listed?.jobs?.[0]?.id || "");
  }
  if (!jobId) return { ok: false, error: "还没有任何任务（先在电脑上新建任务）" };
  const result = await addDirective(jobId, body, { by: "qq" });
  if (!result.ok) return { ok: false, error: result.error };
  // 对话落盘（人↔总控唯一一份）：QQ 上说的话也是"用户"发言，界面里能看到。
  await appendMessage(jobId, { by: "user", text: result.item.text }).catch(() => {});
  const running = RUNNING.has(jobId);
  // confirm＝只落指令，不主动续跑/叫醒（等任务自己下一轮带上）；full＝作者原有行为（立即推进）。
  if (perm === "full") {
    await clearConductorSelfPause(jobId, "qq-message");
    if (!running) {
      const maxTurns = resolveConductorMaxTurns(settings?.agent);
      startConductorAsync(jobId, { maxTurns }, resumeJob);
    } else {
      markWake(jobId); // 正在跑：本轮结束后自动再起一轮，这句话不会"等下一轮"丢
    }
  }
  await logEvent(jobId, {
    type: "job", phase: "directive", ok: true, source: "qq", id: result.item.id,
    chars: result.item.text.length, running, resumed: !running,
    note: perm !== "full"
      ? "QQ 消息已落盘（notify.qqPermission=confirm：不主动推进，等任务下一轮带上）"
      : (running
        ? "QQ 消息已落盘：本轮结束/下一轮带进总控输入"
        : "QQ 消息：任务原本没在跑，已**当场续跑**并把这句话带进本轮输入"),
  }).catch(() => {});
  return { ok: true, jobId, running };
}

// —— 单步执行（用户 2026-10-22 定）——
// 口径：**一次只跑一个工序**，跑完就停（不自动往下、不自动重试）。总控正在跑时拒绝（避免并发写同一份 state）。
async function handleSteps(res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const steps = await listSteps(jobId);
  return sendJson(res, 200, { ok: true, jobId, running: RUNNING.has(jobId), steps });
}

async function handleStep(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  let payload;
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch (error) {
    return sendJson(res, 400, { ok: false, jobId, error: `请求体不是合法 JSON：${String(error?.message || error)}` });
  }
  if (RUNNING.has(jobId)) {
    return sendJson(res, 409, { ok: false, jobId, error: "总控正在跑：先等它停在边界（或点暂停），再单步执行——避免两边同时写同一份 state" });
  }
  const out = await runStep(jobId, payload?.step, {
    segment: payload?.segment === undefined || payload?.segment === null ? undefined : Number(payload.segment),
    scene: String(payload?.scene || ""),
    tier: payload?.tier ? String(payload.tier) : undefined,
    task: payload?.task ? String(payload.task) : undefined,
    // 工具工序的额外参数（如 previs:shots 的 render/scoped/replan）：只透传，不解释。
    toolArgs: payload?.toolArgs && typeof payload.toolArgs === "object" ? payload.toolArgs : undefined,
  });
  return sendJson(res, out.ok ? 200 : (out.missing ? 400 : 200), out);
}

// —— GET /api/jobs/<id>/conversation —— 人↔总控的消息级对话（只读，唯一来源 conversation.jsonl）。
async function handleConversation(res, jobId, url) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  const limit = Math.max(1, Math.min(5000, Number(url?.searchParams?.get("limit") || 500) || 500));
  const conv = await readConversation(jobId, { limit });
  return sendJson(res, 200, { ok: true, jobId, count: conv.count, messages: conv.messages, truncated: conv.truncated });
}

// —— PUT /api/jobs/<id>/settings —— 任务级设置（正文起始时间 / 音频参考）：任务运行中/停下后都能改。
async function handleJobSettings(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) {
    return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  }
  let payload;
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch (error) {
    return sendJson(res, 400, { ok: false, jobId, error: `请求体不是合法 JSON：${String(error?.message || error)}` });
  }
  const result = await saveJobSettings(jobId, payload);
  if (!result.ok) {
    const detail = result.errors.map((e) => `${e.path}：${e.message}`).join("；");
    return sendJson(res, 400, { ok: false, jobId, error: `任务设置校验未通过：${detail}`, errors: result.errors });
  }
  await logEvent(jobId, { type: "job", phase: "settings", ok: true, storyStartTime: result.settings.storyStartTime, audioRefs: result.settings.audioRefs, reuseScenes: result.settings.reuseScenes }).catch(() => {});
  // note 如实说清**这次请求里带了哪些项**各自变成什么（只改起始时间时不再误报"音频参考"）。
  const parts = [];
  if (Object.prototype.hasOwnProperty.call(payload, "reuseScenes")) {
    parts.push(result.settings.reuseScenes ? "场景白模：允许复用已有缓存" : "场景白模：本任务重新建模（不复用全局缓存）");
  }
  if (Object.prototype.hasOwnProperty.call(payload, "storyStartTime")) {
    parts.push(result.settings.storyStartTime
      ? `正文起始时间已设为「${result.settings.storyStartTime}」`
      : "正文起始时间已清空＝未指定（不会默认昼夜；此后以各段原文描述为准）");
  }
  if (Object.prototype.hasOwnProperty.call(payload, "audioRefs")) {
    parts.push(result.settings.audioRefs.length
      ? `音频参考已设为 ${result.settings.audioRefs.length} 条：${result.settings.audioRefs.join("、")}（出片时程序自动逐条上传并挂到 H3 的 ref_audios 做人声固定）`
      : "音频参考已清空＝未提供（出片不挂参考音频）");
  }
  return sendJson(res, 200, {
    ok: true, jobId, settings: result.settings,
    note: (parts.length ? parts.join("；") : "任务设置未变化") + "（下一次总控/子 agent 调用即按新值生效）",
  });
}

// —— /api/jobs/<id>/assets ——「本任务参考图」（只读；**不是**资产集）
// 语义＝agent 产出的定妆图/场景图/道具图/转场图 + 该任务 uploads/（上传 + 引用的素材副本）。
// 与「资产集」（全局素材库 GET /api/assets）是**两回事**：这里条目都带 jobId、随任务生死。
async function handleJobAssets(res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const result = await listJobAssets(jobId);
  return sendJson(res, 200, {
    ...result,
    kind: "task-references",
    isAssetLibrary: false,
    conceptNote: "这是「任务参考图」——属于本任务的图（agent 产出的定妆图/场景图/道具图/转场图 + 上传素材）；"
      + "它**不是资产集**。资产集是跨任务、独立存在的全局素材库（GET /api/assets），任务只是引用它。",
    note: "本任务参考图＝该任务 uploads/（上传 + 新建时从资产集复制进来的）+ 各表 image 引用的参考图；"
      + "只读。这不是资产集——全局素材库请看 GET /api/assets。要把该任务产出的参考图收进素材库，用 POST /api/jobs/<id>/assets/collect。",
  });
}

// —— GET /api/jobs/<id>/castSheet —— 本任务用到的「用户角色表」（**只读**）
// 为什么单列一个只读接口（用户 2026-10-08 报障："我没看到任务里面有任何引用的地方"）：
//   让任务里能**看得见**"引用了哪份角色表、多少字、来自哪里、全文是什么"。
// 数据来源两处合一（都不解析内容）：
//   · 内容本体＝任务目录 castSheet.md（writeCastSheet 落的，**原样**）；
//   · 来源/字数记账＝jobSettings.json 的 castSheet（present/chars/source）。
// 只读——**绝不写盘**；没有就如实说没有（present:false + text 空串），不假装带上。
async function readJobCastSheet(jobId) {
  if (!(await dirExists(jobDir(jobId)))) return { status: 404, body: { ok: false, jobId, error: `没有这个任务：${jobId}` } };
  const sheet = await readCastSheet(jobId);
  const settings = await loadJobSettings(jobId).catch(() => null);
  const meta = settings?.settings?.castSheet || { present: false, chars: 0, source: "" };
  const text = sheet.present ? String(sheet.text || "") : "";
  return {
    status: 200,
    body: {
      ok: true, jobId,
      present: sheet.present,
      chars: text.length,          // 以磁盘上真实文本为准（记账只作来源说明）
      source: String(meta.source || ""),
      text,
    },
  };
}

// —— GET /api/jobs/<id>/styleGuide —— 本任务的「总体风格指导」（只读：present/chars/text）——
// 与 castSheet 同一口径：内容本体＝任务目录 styleGuide.md（用户原文，不解析）；没有就如实说没有。
async function readJobStyleGuide(jobId) {
  if (!(await dirExists(jobDir(jobId)))) return { status: 404, body: { ok: false, jobId, error: `没有这个任务：${jobId}` } };
  const guide = await readStyleGuide(jobId);
  const text = guide.present ? String(guide.text || "") : "";
  return { status: 200, body: { ok: true, jobId, present: guide.present, chars: text.length, text } };
}

// —— PUT /api/jobs/<id>/styleGuide —— 更新「总体风格指导」（运行中/停下后都能改；下一轮生效）。
async function handlePutStyleGuide(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  let payload;
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch (error) {
    return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message || error)}` });
  }
  const text = String(payload?.text ?? "").trim();
  const wrote = await writeStyleGuide(jobId, text).catch((error) => ({ ok: false, error: String(error?.message || error) }));
  if (!wrote.ok) return sendJson(res, 500, { ok: false, jobId, error: `写总体风格指导失败：${wrote.error}` });
  await logEvent(jobId, { type: "job", phase: "style-guide", ok: true, chars: wrote.chars,
    note: text ? "总体风格指导已更新（任务级权威；下一轮生效）" : "总体风格指导已清空" }).catch(() => {});
  return sendJson(res, 200, {
    ok: true, jobId, present: Boolean(text), chars: wrote.chars, text,
    note: text ? "已写入任务目录 styleGuide.md（用户原文；程序不解析）；下一轮 agent 调用即按它执行" : "已清空总体风格指导",
  });
}

// —— POST /api/jobs/<id>/uploads ——（只落盘；内容判断交 agent，不做图像识别）
// safeUploadName / uniqueWriteName 的唯一实现在 lib/assets.js（与库上传共用，避免两份落名逻辑）。
async function handleUploads(req, res, jobId) {
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const contentType = String(req.headers["content-type"] || "");
  if (!/multipart\/form-data/i.test(contentType)) {
    return sendJson(res, 400, { ok: false, jobId, error: "只接受 multipart/form-data 上传（每个文件一个带 filename 的 part）" });
  }
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (match?.[1] || match?.[2] || "").trim();
  if (!boundary) return sendJson(res, 400, { ok: false, jobId, error: "multipart 缺少 boundary" });
  let buffer;
  try {
    buffer = await readBody(req);
  } catch (error) {
    return sendJson(res, 413, { ok: false, jobId, error: String(error?.message || error) });
  }
  const parsed = parseMultipart(buffer, boundary);
  if (parsed.error) return sendJson(res, 400, { ok: false, jobId, error: parsed.error });

  const uploadsDir = path.join(jobDir(jobId), "uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  const root = path.resolve(uploadsDir);
  const saved = [];
  for (const part of parsed.parts) {
    if (!part.filename || !part.body?.length) continue;
    const name = await uniqueWriteName(uploadsDir, safeUploadName(part.filename));
    const dest = path.resolve(uploadsDir, name);
    // 路径穿越防线：落点必须严格在 uploads/ 之内
    if (!dest.startsWith(root + path.sep)) continue;
    await fs.writeFile(dest, part.body);
    saved.push({ name, bytes: part.body.length });
  }
  await logEvent(jobId, { type: "job", phase: "uploads", count: saved.length, files: saved.map((f) => f.name) });
  return sendJson(res, 200, { ok: true, jobId, dir: "uploads", count: saved.length, files: saved });
}

// —— /api/jobs/<id>/log?tail=N ——
async function readLog(jobId, tailN) {
  if (!(await dirExists(jobDir(jobId)))) return { status: 404, body: { ok: false, jobId, error: `没有这个任务：${jobId}` } };
  let text = "";
  try {
    text = await fs.readFile(logFile(jobId), "utf8");
  } catch (error) {
    if (error?.code === "ENOENT") return { status: 404, body: { ok: false, jobId, error: "该任务没有 log.ndjson" } };
    return { status: 500, body: { ok: false, jobId, error: `日志读取失败：${String(error?.message || error)}` } };
  }
  const all = text.split("\n").filter((line) => line.trim());
  const n = Number.isInteger(tailN) && tailN >= 0 ? tailN : 50;
  const slice = n === 0 ? all : all.slice(Math.max(0, all.length - n));
  const lines = slice.map((raw) => {
    try { return JSON.parse(raw); } catch (error) { return { parseError: String(error?.message || error), raw }; }
  });
  return { status: 200, body: { ok: true, jobId, total: all.length, returned: lines.length, tail: n, lines } };
}

// 一个 agent 会话的摘要（同一条口径：复用 agentSession.readSession）。
async function sessionSummary(jobId, agent) {
  const read = await readSession(jobId, agent);
  const entries = read.entries;
  const roles = {};
  for (const entry of entries) roles[entry.role] = (roles[entry.role] || 0) + 1;
  const convo = entries.filter((entry) => entry.role !== "system");
  const last = convo.length ? convo[convo.length - 1] : null;
  const lastText = String(last?.text || "").replace(/\s+/g, " ").slice(0, 120);
  return {
    id: agent,
    entries: entries.length,
    chars: sessionChars(entries),
    roles,
    badLines: read.badLines.length,
    lastAt: String(last?.at || entries[entries.length - 1]?.at || ""),
    lastRole: String(last?.role || ""),
    lastText,
  };
}

// —— /api/jobs/<id>/sessions ——
async function listSessions(jobId) {
  if (!(await dirExists(jobDir(jobId)))) return { status: 404, body: { ok: false, jobId, error: `没有这个任务：${jobId}` } };
  const files = await fs.readdir(path.join(jobDir(jobId), "sessions")).catch(() => []);
  const ids = files.filter((name) => name.endsWith(".jsonl")).map((name) => name.slice(0, -6));
  const agents = [];
  for (const id of ids) agents.push(await sessionSummary(jobId, id));
  agents.sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)));
  return { status: 200, body: { ok: true, jobId, count: agents.length, agents } };
}

// —— /api/jobs/<id>/sessions/<agent> ——
async function readOneSession(jobId, agent) {
  if (!(await dirExists(jobDir(jobId)))) return { status: 404, body: { ok: false, jobId, agent, error: `没有这个任务：${jobId}` } };
  const read = await readSession(jobId, agent);
  if (read.missing) return { status: 404, body: { ok: false, jobId, agent, missing: true, entries: [], error: `没有这个 agent 的会话：${agent}` } };
  return { status: 200, body: { ok: true, jobId, agent, entries: read.entries, badLines: read.badLines, missing: false } };
}

// —— /api/jobs/<id>/state/<path> ——
async function readStateRoute(jobId, rel) {
  if (!(await dirExists(jobDir(jobId)))) return { status: 404, body: { ok: false, jobId, path: rel, error: `没有这个任务：${jobId}` } };
  const result = await readState(jobId, rel);
  if (!result.ok) return { status: result.missing ? 404 : 500, body: { ...result, jobId } };
  return { status: 200, body: { ...result, jobId } };
}

// —— GET /api/settings —— 当前设置 + 每项来源（migrated=迁移初值 / default=v2 默认 / edited=已改）
async function handleGetSettings(res) {
  try {
    const settings = await loadSettings();
    return sendJson(res, 200, {
      ok: true,
      settings: publicSettings(settings),
      sources: settingsSources(settings),
      meta: settingsMeta(settings),
    });
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: `读设置失败：${String(error?.message || error)}` });
  }
}

// —— PUT /api/settings —— 校验 → 原子写 → 返回写入后的结果（非法项 400 并逐项说清，不静默改）
async function handlePutSettings(req, res) {
  let payload;
  try {
    payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
  } catch (error) {
    return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${String(error?.message || error)}` });
  }
  const result = await saveSettings(payload);
  if (!result.ok) {
    const detail = result.errors.map((e) => `${e.path}：${e.message}`).join("；");
    return sendJson(res, 400, { ok: false, error: `设置校验未通过（${result.errors.length} 项）：${detail}`, errors: result.errors });
  }
  return sendJson(res, 200, {
    ok: true,
    changed: result.changed,
    settings: publicSettings(result.settings),
    sources: settingsSources(result.settings),
    meta: settingsMeta(result.settings),
    note: "已原子写入 v2/settings.json；下一次 LLM / 出图 / 出片调用即按新值生效",
  });
}

// —— 逐镜：单镜重抽（后台跑，HTTP 立即返回 202）——
//   为什么后台：一次 H3 生成要几分钟，HTTP 等不起；完成后自动重拼本段，画布刷新即可见。
async function handleShotReroll(req, res, jobId, segRaw, shotRaw) {
  const segment = parseSegIndex(segRaw);
  const shot = Number(shotRaw);
  if (!isSegIndex(segment) || !Number.isInteger(shot) || shot < 1) {
    return sendJson(res, 400, { ok: false, error: "segment 必须是段号（如 12 / 12-1）/ shot 必须是 ≥1 的整数" });
  }
  let body = {};
  try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { body = {}; }
  const tier = String(body?.tier || "final").toLowerCase() === "draft" ? "draft" : "final";
  const settings = await loadSettings();
  void (async () => {
    try {
      const { renderSegmentByShots } = await import("./shotRender.js");
      const out = await renderSegmentByShots({ jobId, segment, settings, tier, onlyShot: shot });
      await logEvent(jobId, {
        type: "call_media", kind: "video", segment, tier, phase: out?.ok ? "shot-reroll-done" : "shot-reroll-fail",
        shot, error: String(out?.error || ""), note: out?.ok ? "单镜重抽完成，已重拼本段" : "单镜重抽失败",
      });
    } catch (error) {
      await logEvent(jobId, { type: "call_media", kind: "video", segment, tier, phase: "shot-reroll-fail", shot, error: String(error?.message || error) });
    }
  })();
  return sendJson(res, 202, { ok: true, started: true, segment, shot, tier, note: "已在后台重抽这一镜；完成后自动重拼本段，刷新产物集可见" });
}

// —— 逐镜提示词：只改这一镜（不动主提示词与其他镜）——
async function handleShotPrompt(req, res, jobId, segRaw, shotRaw) {
  const segment = parseSegIndex(segRaw);
  const shot = Number(shotRaw);
  if (!isSegIndex(segment) || !Number.isInteger(shot) || shot < 1) {
    return sendJson(res, 400, { ok: false, error: "segment 必须是段号（如 12 / 12-1）/ shot 必须是 ≥1 的整数" });
  }
  let body = {};
  try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch {
    return sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON" });
  }
  const text = String(body?.text ?? "");
  if (!text.trim()) return sendJson(res, 400, { ok: false, error: "提示词不能为空" });
  // 有"生成片段提示词"就改它（逐镜出片读的是这一份）；没有才改单镜提示词。
  const { writeShotPrompt, writeGroupPrompt } = await import("./shotPrompts.js");
  const groupRel = `segments/${segment}/shots/group-${shot}.h3.txt`;
  const hasGroup = await fs.stat(stateFile(jobId, groupRel)).then((s) => s.isFile()).catch(() => false);
  if (hasGroup) await writeGroupPrompt(jobId, segment, shot, text);
  else await writeShotPrompt(jobId, segment, shot, text);
  return sendJson(res, 200, {
    ok: true, segment, shot, chars: text.length,
    note: "已写入单镜提示词；点「重抽本镜」只重出这一镜（其他镜不动）",
  });
}

// —— 整段重抽（用户 2026-12-04 定）：某一段重出草稿/正片（其他段不动）——
//   与逐镜重抽同一套出片实现：有镜头表走 renderSegmentByShots（整段），没有就回退 runVideo（整段）。
//   后台跑、HTTP 立即 202；完成后刷新产物集可见。
async function handleSegmentReroll(req, res, jobId, segRaw) {
  const segment = parseSegIndex(segRaw);
  if (!isSegIndex(segment)) return sendJson(res, 400, { ok: false, error: "segment 必须是段号（如 12 / 12-1）" });
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  let body = {};
  try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch { body = {}; }
  const tier = String(body?.tier || "final").toLowerCase() === "draft" ? "draft" : "final";
  const settings = await loadSettings();
  void (async () => {
    try {
      const { renderSegmentByShots } = await import("./shotRender.js");
      const out = await renderSegmentByShots({ jobId, segment, settings, tier });
      if (out?.ok === true && out?.skipped !== true) {
        await logEvent(jobId, {
          type: "call_media", kind: "video", segment, tier, phase: "segment-reroll-done",
          note: "整段重抽完成（逐镜重出并已重拼本段）",
        });
        return;
      }
      if (out?.ok === false) {
        await logEvent(jobId, {
          type: "call_media", kind: "video", segment, tier, phase: "segment-reroll-fail",
          error: String(out?.error || ""), note: "整段重抽失败（未回退整段出片）",
        });
        return;
      }
      // 没有镜头表（skipped）→ 按整段出片（runVideo）。
      const { runVideo } = await import("./media.js");
      const r = await runVideo({ jobId, segment, settings, tier });
      await logEvent(jobId, {
        type: "call_media", kind: "video", segment, tier, phase: r?.ok ? "segment-reroll-done" : "segment-reroll-fail",
        error: String(r?.error || ""), note: r?.ok ? "整段重抽完成（无镜头表：按整段出片）" : "整段重抽失败（无镜头表：整段出片也失败）",
      });
    } catch (error) {
      await logEvent(jobId, {
        type: "call_media", kind: "video", segment, tier, phase: "segment-reroll-fail",
        error: String(error?.message || error),
      });
    }
  })();
  return sendJson(res, 202, {
    ok: true, started: true, segment, tier,
    note: "已在后台整段重抽；其他段不动，完成后刷新产物集可见",
  });
}

// —— 本段补充参考图（用户 2026-12-04 定）：把用户给的图追加进该段 refs.json（type:"file"）——
//   只做结构写入：落 uploads/ + 追加一条引用；**不判断内容、不改提示词**。
//   提示词里的 <Picture N> 由 agent 重写（下一轮 enrich/总控），界面会如实提示这一点。
async function handleSegmentRef(req, res, jobId, segRaw) {
  const segment = parseSegIndex(segRaw);
  if (!isSegIndex(segment)) return sendJson(res, 400, { ok: false, error: "segment 必须是段号（如 12 / 12-1）" });
  if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
  const contentType = String(req.headers["content-type"] || "");
  if (!/multipart\/form-data/i.test(contentType)) {
    return sendJson(res, 400, { ok: false, jobId, error: "只接受 multipart/form-data 上传（一个带 filename 的 file part）" });
  }
  const match = /boundary=(?:"([^"]+)"|([^;]+))/i.exec(contentType);
  const boundary = (match?.[1] || match?.[2] || "").trim();
  if (!boundary) return sendJson(res, 400, { ok: false, jobId, error: "multipart 缺少 boundary" });
  let buffer;
  try { buffer = await readBody(req); } catch (error) { return sendJson(res, 413, { ok: false, jobId, error: String(error?.message || error) }); }
  const parsed = parseMultipart(buffer, boundary);
  if (parsed.error) return sendJson(res, 400, { ok: false, jobId, error: parsed.error });
  const filePart = parsed.parts.find((p) => p.filename && p.body?.length);
  if (!filePart) return sendJson(res, 400, { ok: false, jobId, error: "没有收到文件（file part 为空）" });
  const fieldOf = (key) => {
    const hit = parsed.parts.find((p) => !p.filename && p.name === key);
    return hit ? hit.body.toString("utf8").trim() : "";
  };

  const uploadsDir = path.join(jobDir(jobId), "uploads");
  await fs.mkdir(uploadsDir, { recursive: true });
  const root = path.resolve(uploadsDir);
  const savedName = await uniqueWriteName(uploadsDir, safeUploadName(filePart.filename));
  const dest = path.resolve(uploadsDir, savedName);
  if (!dest.startsWith(root + path.sep)) return sendJson(res, 400, { ok: false, jobId, error: "落点越界（拒绝写入）" });
  await fs.writeFile(dest, filePart.body);

  const relFile = `uploads/${savedName}`;
  const entry = {
    type: "file",
    name: fieldOf("name") || path.parse(filePart.filename).name || "用户补充参考图",
    file: relFile,
    usage: fieldOf("usage") || "用户为本段补充的参考图（例如尾帧/构图锁定等辅助参考）",
    source: "user",
  };
  // 段场景（refs.json 缺省时补上；读不到就留空，不编造）。
  let scene = "";
  const segRes = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const seg = (segRes.ok ? (segRes.data?.segments || []) : []).find((x) => Number(x?.index) === segment);
  if (seg) scene = String(seg.scene || "");

  const rel = `segments/${segment}/refs.json`;
  const cur = await readState(jobId, rel).catch(() => ({ ok: false }));
  const base = canonicalRefsPayload(segment, cur.ok
    ? (Array.isArray(cur.data) ? { refs: cur.data } : (cur.data && typeof cur.data === "object" ? cur.data : {}))
    : {});
  if (!base.scene && scene) base.scene = scene;
  base.refs = [...base.refs, entry];
  await writeState(jobId, rel, base);
  await logEvent(jobId, {
    type: "segment-ref", segment, ok: true, file: relFile, name: entry.name, bytes: filePart.body.length,
    note: "用户为本段补充参考图（已追加到 refs.json；提示词需由 agent 重写以引用它）",
  }).catch(() => {});
  return sendJson(res, 200, {
    ok: true, jobId, segment, ref: entry, count: base.refs.length,
    note: "已追加到本段 refs.json。提示词里的 <Picture N> 由 agent 重写后才会真正用上这张图；建议再点「重出本段」或让总控/助理安排重写提示词。",
  });
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, `http://${req.headers.host || "127.0.0.1"}`);
    const parts = url.pathname.split("/").filter(Boolean).map((seg) => decodeURIComponent(seg));
    const method = req.method || "GET";
    // —— CORS（开源版：Web 前端 / 外部助手可能来自不同源）——
    const origin = String(req.headers.origin || "");
    if (origin) {
      res.setHeader("Access-Control-Allow-Origin", origin);
      res.setHeader("Vary", "Origin");
      res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");
      res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, PATCH, DELETE, OPTIONS");
    }
    if (method === "OPTIONS") { res.writeHead(204); res.end(); return; }
    // —— 最小鉴权（可选，默认关闭）：配置 security.apiToken 后，跨机写接口必须带 Bearer；本机回环豁免 ——
    if (method !== "GET" && parts[0] === "api") {
      const sec = (await loadSettings().catch(() => null))?.security || {};
      const token = String(sec.apiToken || "").trim();
      const remote = String(req.socket?.remoteAddress || "");
      const loopback = remote === "127.0.0.1" || remote === "::1" || remote === "::ffff:127.0.0.1";
      if (token && !loopback) {
        const auth = String(req.headers.authorization || "");
        if (auth !== `Bearer ${token}`) {
          return sendJson(res, 401, { ok: false, error: "需要 Authorization: Bearer <security.apiToken>（在设置里配置的访问令牌）" });
        }
      }
    }
    // 任何写请求都清掉列表/详情短缓存，避免操作后仍看到旧状态（见 cachedJobsList/cachedJobDetail）。
    if (method !== "GET") invalidateJobsCache();

    // —— 写接口（仅这些；其余写方法一律 405）——
    if (parts[0] === "api" && parts[1] === "jobs") {
      if (parts.length === 2 && method === "POST") return await handleCreateJob(req, res);
      if (parts.length === 4 && parts[3] === "cancel" && method === "POST") return await handleCancel(res, parts[2]);
      if (parts.length === 4 && parts[3] === "resume" && method === "POST") return await handleResume(res, parts[2]);
      if (parts.length === 4 && parts[3] === "pause" && method === "POST") return await handlePause(res, parts[2]);
      // 人工解封（用户 2026-11-18）：清掉封期内的失败连击（append done，不删历史）。
      if (parts.length === 4 && parts[3] === "unblock" && method === "POST") return await handleUnblock(req, res, parts[2]);
      if (parts.length === 4 && parts[3] === "rerun" && method === "POST") return await handleRerun(res, parts[2]);
      if (parts.length === 4 && parts[3] === "directives" && method === "POST") return await handleDirectives(req, res, parts[2]);
      // 单步执行（用户 2026-10-22 定）：一次只跑一个工序，跑完就停；不自动往下。
      if (parts.length === 4 && parts[3] === "step" && method === "POST") return await handleStep(req, res, parts[2]);
      if (parts.length === 4 && parts[3] === "steps" && method === "GET") return await handleSteps(res, parts[2]);
      if (parts.length === 4 && parts[3] === "gates" && method === "GET") return await handleGates(res, parts[2]);
      // POST /api/jobs/<id>/gates/<gateId>/decide → 6 段（**别写成 5 段**：写错就永远匹配不上，
      // 客户端点「通过/让模型改/驳回」会拿到 405、点什么都没反应——实测事故 job-4dee7f）。
      if (parts.length === 6 && parts[3] === "gates" && parts[5] === "decide" && method === "POST") return await handleGateDecide(req, res, parts[2], parts[4]);
      if (parts.length === 4 && parts[3] === "conversation" && method === "GET") return await handleConversation(res, parts[2], url);
      if (parts.length === 4 && parts[3] === "settings" && method === "PUT") return await handleJobSettings(req, res, parts[2]);
      if (parts.length === 4 && parts[3] === "styleGuide" && method === "PUT") return await handlePutStyleGuide(req, res, parts[2]);
      if (parts.length === 4 && parts[3] === "uploads" && method === "POST") return await handleUploads(req, res, parts[2]);
      // 画布：直接把图挂到某个场景 / 直接在画布上确认或撤回（用户点名，程序只做结构写入）。
      if (parts.length === 4 && parts[3] === "scene-image" && method === "POST") return await handleAttachSceneImage(req, res, parts[2]);
      if (parts.length === 4 && parts[3] === "scene-image-remove" && method === "POST") return await handleRemoveSceneExtra(req, res, parts[2]);
      if (parts.length === 4 && parts[3] === "scene-status" && method === "POST") return await handleSceneStatus(req, res, parts[2]);
      // 逐镜：单镜重抽 / 改单镜提示词（用户 2026-10-24 定：一镜坏不能把整段拖下水）。
      if (parts.length === 8 && parts[3] === "segments" && parts[5] === "shots" && parts[7] === "render" && method === "POST") {
        return await handleShotReroll(req, res, parts[2], parts[4], parts[6]);
      }
      if (parts.length === 8 && parts[3] === "segments" && parts[5] === "shots" && parts[7] === "prompt" && method === "PUT") {
        return await handleShotPrompt(req, res, parts[2], parts[4], parts[6]);
      }
      // 整段重抽 / 本段补充参考图（用户 2026-12-04）：只动这一段。
      if (parts.length === 6 && parts[3] === "segments" && parts[5] === "reroll" && method === "POST") {
        return await handleSegmentReroll(req, res, parts[2], parts[4]);
      }
      if (parts.length === 6 && parts[3] === "segments" && parts[5] === "refs" && method === "POST") {
        return await handleSegmentRef(req, res, parts[2], parts[4]);
      }
      // 给**已有任务**从资产集补图（追加、按 assetId 去重；用户 2026-12-03）。
      if (parts.length === 4 && parts[3] === "library-assets" && method === "POST") {
        return await handleAttachLibraryAssets(req, res, parts[2], sendJson, () => dirExists(jobDir(parts[2])), readBody);
      }
      if (parts.length === 5 && parts[3] === "assets" && parts[4] === "collect" && method === "POST") {
        return await handleCollectAssets(req, res, parts[2], sendJson, () => dirExists(jobDir(parts[2])), readBody);
      }
      if (parts.length === 3 && method === "DELETE") return await handleDeleteJob(res, parts[2]);
    }
    // —— 资产库（GET 列表 / POST 上传 / DELETE 删除 / GET <id>/file）——
    if (parts[0] === "api" && parts[1] === "assets") {
      return await routeAssets({ req, res, url, parts, method, sendJson, readBody, parseMultipart });
    }
    // —— 角色资产表（跨任务复用；GET 列表 / POST 新建 / PATCH <id> / DELETE <id>）——
    if (parts[0] === "api" && parts[1] === "characters") {
      return await routeCharacters({ req, res, parts, method, sendJson, readBody });
    }
    // —— 任务集（GET 列表 / POST 创建 / GET <id> / PATCH <id> / DELETE <id>）——
    if (parts[0] === "api" && parts[1] === "presets") {
      return await routePresets({ req, res, url, parts, method, sendJson, readBody });
    }
    // —— 剧本化（独立流程；不读片段、不出图/片）——
    if (parts[0] === "api" && parts[1] === "scripts") {
      return await routeScripts({ req, res, url, parts, method, sendJson, readBody });
    }
    // —— 设置：GET 读 / PUT 改（改只写 v2/settings.json）——
    if (parts[0] === "api" && parts[1] === "settings" && parts.length === 2) {
      if (method === "PUT") return await handlePutSettings(req, res);
      if (method === "GET" || method === "HEAD") return await handleGetSettings(res);
      return sendJson(res, 405, { ok: false, error: `设置接口不支持 ${method}：只支持 GET / PUT` });
    }
    // —— 首次设置向导（开源化）：POST /api/setup/probe 探测；POST /api/setup/apply 白名单写入 ——
    if (parts[0] === "api" && parts[1] === "setup") {
      if (parts[2] === "probe" && parts.length === 3 && method === "POST") {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch {
          return sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON" });
        }
        const comfyUrl = String(body?.comfyUrl || "").trim().replace(/\/+$/, "");
        const blenderPath = String(body?.blenderPath || "").trim();
        let comfy = { url: comfyUrl, ok: false, error: comfyUrl ? "" : "未填写地址" };
        if (comfyUrl) {
          try {
            const ctrl = new AbortController();
            const timer = setTimeout(() => ctrl.abort(), 4000);
            const r = await fetch(`${comfyUrl}/system_stats`, { signal: ctrl.signal });
            clearTimeout(timer);
            comfy = { url: comfyUrl, ok: r.ok, status: r.status, error: r.ok ? "" : `HTTP ${r.status}` };
          } catch (error) {
            comfy = { url: comfyUrl, ok: false, error: String(error?.message || error) };
          }
        }
        const blender = { path: blenderPath, ok: Boolean(blenderPath) && existsSync(blenderPath), error: "" };
        if (blenderPath && !blender.ok) blender.error = "文件不存在（要填 blender.exe 的完整路径）";
        return sendJson(res, 200, { ok: true, comfy, blender });
      }
      if (parts[2] === "apply" && parts.length === 3 && method === "POST") {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch {
          return sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON" });
        }
        const patch = body?.patch && typeof body.patch === "object" && !Array.isArray(body.patch) ? body.patch : {};
        // 白名单：只接受首次设置会碰的组；`security` 也允许（向导可生成访问令牌）。
        const allowed = ["compute", "previs", "llm", "generation", "security", "setup", "strata"];
        const filtered = {};
        for (const key of allowed) if (patch[key] !== undefined) filtered[key] = patch[key];
        if (!Object.keys(filtered).length) {
          return sendJson(res, 400, { ok: false, error: `patch 里没有可写入的组（允许：${allowed.join("/")}）` });
        }
        filtered.setup = { ...(filtered.setup && typeof filtered.setup === "object" ? filtered.setup : {}), done: true };
        const saved = await saveSettings(filtered);
        if (!saved.ok) return sendJson(res, 400, { ok: false, errors: saved.errors });
        return sendJson(res, 200, { ok: true, settings: publicSettings(saved.settings) });
      }
      return sendJson(res, 405, { ok: false, error: `setup 接口不支持 ${method} ${url.pathname}` });
    }
    // —— 助理：GET 历史 / POST 提问（只读任务目录；唯一写入口 send_directive→总控）——
    if (parts[0] === "api" && parts[1] === "assistant") {
      if (parts[2] === "history" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        return sendJson(res, 200, await readAssistantHistory({ limit: Number(url.searchParams.get("limit") || 50) }));
      }
      if (parts[2] === "ask" && parts.length === 3 && method === "POST") {
        let body = {};
        try { body = JSON.parse((await readBody(req)).toString("utf8") || "{}"); } catch {
          return sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON" });
        }
        try {
          const jobId = String(body?.jobId || "").trim();
          const out = await askAssistant({
            text: String(body?.text || ""),
            jobId,
            settings: await loadSettings(),
            // 助理唯一的写入口：给本任务总控发人工指令（与用户手动发指令同一套受理逻辑）。
            onDirective: jobId
              ? async (directiveText) => (await deliverDirective(jobId, directiveText, "assistant")).body
              : null,
          });
          return sendJson(res, out.ok ? 200 : 400, out);
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      }
      // POST /api/assistant/start → 异步开一轮问答，立刻返回 { id }。
      //   为什么不用 SSE：**网页端的 HTTP 实现拿不到增量响应体**（XHR 要等整包返回），
      //   所以改成"启动 + 轮询 progress"，网页/桌面同一套，效果就是边写边看。
      if (parts[2] === "start" && parts.length === 3 && method === "POST") {
        let body = {};
        try {
          body = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        } catch {
          return sendJson(res, 400, { ok: false, error: "请求体不是合法 JSON" });
        }
        sweepAssistantRuns();
        const jobId = String(body?.jobId || "").trim();
        const id = `asst-${crypto.randomBytes(6).toString("hex")}`;
        const run = {
          id, at: Date.now(), done: false, error: "",
          content: "", reasoning: "", toolCalls: [], result: null,
        };
        ASSISTANT_RUNS.set(id, run);
        void (async () => {
          try {
            const out = await askAssistant({
              text: String(body?.text || ""),
              jobId,
              settings: await loadSettings(),
              onDirective: jobId
                ? async (directiveText) => (await deliverDirective(jobId, directiveText, "assistant")).body
                : null,
              onStream: (delta) => {
                const content = String(delta?.content || "");
                const reasoning = String(delta?.reasoning || "");
                if (content) run.content += content;
                if (reasoning) run.reasoning += reasoning;
                run.at = Date.now();
              },
              onTool: (evt) => {
                if (evt?.phase === "start") {
                  run.toolCalls.push({ tool: String(evt.tool || ""), args: evt.args || {}, ok: true, error: "" });
                } else {
                  const idx = run.toolCalls.map((c) => c.tool).lastIndexOf(String(evt?.tool || ""));
                  if (idx >= 0) {
                    run.toolCalls[idx] = {
                      ...run.toolCalls[idx],
                      ok: evt?.ok !== false,
                      error: evt?.ok === false ? String(evt?.error || "") : "",
                    };
                  }
                }
                run.at = Date.now();
              },
            });
            run.result = out;
            if (out?.ok === false) run.error = String(out.error || "助理调用失败");
            if (Array.isArray(out?.toolCalls)) run.toolCalls = out.toolCalls;
            run.done = true;
            run.at = Date.now();
          } catch (error) {
            run.error = String(error?.message || error);
            run.done = true;
            run.at = Date.now();
          }
        })();
        return sendJson(res, 200, { ok: true, id });
      }
      // GET /api/assistant/progress?id=… → 这一轮的最新进度（正文/思考/工具/是否完成/最终结果）。
      if (parts[2] === "progress" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        const id = String(url.searchParams.get("id") || "").trim();
        const run = ASSISTANT_RUNS.get(id);
        if (!run) return sendJson(res, 404, { ok: false, error: "没有这次提问（可能已过期，请重新发送）" });
        return sendJson(res, 200, {
          ok: true, id,
          done: run.done === true,
          content: run.content,
          reasoning: run.reasoning,
          toolCalls: run.toolCalls,
          error: run.error,
          result: run.done ? run.result : null,
        });
      }
      return sendJson(res, 405, { ok: false, error: `assistant 接口不支持 ${method} ${url.pathname}` });
    }
    // —— 本机动作服务（Kimodo / MMCP）生命周期 —— 用户 2026-11-12：
    //   照 ComfyUI 的做法按需加载、用完卸载，但走**进程级回收**（退出＝显存全还）；
    //   GET 状态 / POST 启动 / POST 停止。出片与 Blender 渲染前会自动把它请走（见 localGpu / comfy）。
    if (parts[0] === "api" && parts[1] === "kimodo") {
      if (parts[2] === "status" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        return sendJson(res, 200, { ok: true, ...kimodoStatus() });
      }
      if (parts[2] === "start" && parts.length === 3 && method === "POST") {
        try {
          // 互斥：动作服务要 11 GB 显存，先把 Strata（44 GB 内存）请走。
          await yieldStrataToGpu();
          const status = await startKimodo();
          return sendJson(res, 200, { ok: true, ...status });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message || error) });
        }
      }
      if (parts[2] === "stop" && parts.length === 3 && method === "POST") {
        const out = await stopKimodo();
        return sendJson(res, 200, { ok: true, ...out, ...kimodoStatus() });
      }
      return sendJson(res, 405, { ok: false, error: `kimodo 接口不支持 ${method} ${url.pathname}` });
    }
    // —— 本机推理端（Strata）：同样按需加载、闲时卸载，并与出片 / Blender / Kimodo 互斥 ——
    if (parts[0] === "api" && parts[1] === "strata") {
      if (parts[2] === "status" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        await refreshStrataConfig();
        return sendJson(res, 200, { ok: true, ...strataStatus() });
      }
      if (parts[2] === "start" && parts.length === 3 && method === "POST") {
        try {
          // 互斥先卸模型（ComfyUI 空闲才卸）：它正在出视频就**不启动**，别打扰也别硬等。
          const prep = await prepareLocalGpuForStrata();
          if (prep?.comfyFreed === false) {
            return sendJson(res, 409, {
              ok: false, ...prep, ...strataStatus(),
              error: "本机 ComfyUI 还在出图（互斥）：等它跑完再拉 Strata，这次不启动",
            });
          }
          const status = await startStrata();
          return sendJson(res, 200, { ok: true, ...prep, ...status });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: String(error?.message || error), ...strataStatus() });
        }
      }
      if (parts[2] === "stop" && parts.length === 3 && method === "POST") {
        const out = await stopStrata();
        return sendJson(res, 200, { ok: true, ...out, ...strataStatus() });
      }
      return sendJson(res, 405, { ok: false, error: `strata 接口不支持 ${method} ${url.pathname}` });
    }
    // —— 动作（Kimodo）：时长换算 / 生成 / 重定向进场景 —— 用户 2026-11-13
    //   GET  /api/motion/kinds                              动作类型与速度表
    //   GET  /api/motion/duration?kind=crawl&meters=2       程序算时长（不让 LLM 猜）
    //   POST /api/motion/generate  {prompt, kind?, meters?, seconds?, steps?, outDir|jobId, name}
    //   POST /api/motion/retarget  {sceneBlend, gltfs[], outDir, ...}  → 附带 qc 结论
    if (parts[0] === "api" && parts[1] === "motion") {
      if (parts[2] === "kinds" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        return sendJson(res, 200, { ok: true, kinds: MOTION_KINDS });
      }
      if (parts[2] === "duration" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        const calc = motionSeconds({
          kind: url.searchParams.get("kind"),
          meters: Number(url.searchParams.get("meters") || 0),
        });
        return sendJson(res, calc.ok ? 200 : 400, calc);
      }
      if (parts[2] === "scene-path" && parts.length === 3 && (method === "GET" || method === "HEAD")) {
        // 从建模产物 space.json 反推可行走路径（把场景数据反向喂给 Kimodo 做 root_path）
        const out = await sceneWalkPath(url.searchParams.get("sceneJson") || "", {
          fromY: Number(url.searchParams.get("fromY") || 0.6),
          toY: Number(url.searchParams.get("toY") || 3.0),
          x: Number(url.searchParams.get("x") || 0),
        }).catch((error) => ({ ok: false, error: String(error?.message || error) }));
        return sendJson(res, out.ok ? 200 : 400, out);
      }
      if (parts[2] === "generate" && parts.length === 3 && method === "POST") {
        let payload;
        try {
          payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${error.message}` });
        }
        const out = await generateMotion(payload).catch((error) => ({ ok: false, error: String(error?.message || error) }));
        return sendJson(res, out.ok ? 200 : 500, out);
      }
      // 段内动作（走位表 → Kimodo → 原地动作库）：GET 只看计划，POST 真跑
      if (parts[2] === "segment" && parts.length === 3) {
        if (method === "GET" || method === "HEAD") {
          const jobId = url.searchParams.get("jobId") || "";
          const scene = url.searchParams.get("scene") || "";
          const segment = Number(url.searchParams.get("segment") || 0);
          const key = safeName(scene, "scene");
          const shots = await readState(jobId, `scene3d/${key}/shots-${segment}.json`).catch(() => ({ ok: false }));
          if (!shots.ok) return sendJson(res, 404, { ok: false, error: `没有走位表：scene3d/${key}/shots-${segment}.json` });
          const spans = planSegmentMotion(shots.data?.blocking || {}, { maxSpans: 20 });
          return sendJson(res, 200, { ok: true, spans });
        }
        if (method === "POST") {
          let payload;
          try {
            payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
          } catch (error) {
            return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${error.message}` });
          }
          const out = await runSegmentMotion(payload).catch((error) => ({ ok: false, error: String(error?.message || error) }));
          return sendJson(res, out.ok ? 200 : 500, out);
        }
        return sendJson(res, 405, { ok: false, error: `motion/segment 不支持 ${method}` });
      }
      if (parts[2] === "retarget" && parts.length === 3 && method === "POST") {
        let payload;
        try {
          payload = JSON.parse((await readBody(req)).toString("utf8") || "{}");
        } catch (error) {
          return sendJson(res, 400, { ok: false, error: `请求体不是合法 JSON：${error.message}` });
        }
        const out = await retargetMotion(payload).catch((error) => ({ ok: false, error: String(error?.message || error) }));
        if (out.ok) out.qc = qcMotion(out);
        return sendJson(res, out.ok ? 200 : 500, out);
      }
      return sendJson(res, 405, { ok: false, error: `motion 接口不支持 ${method} ${url.pathname}` });
    }
    // —— GET /api/compute/nodes —— 每个算力节点的在线/队列/当前任务数 + **利用率**（只读）；
    //    `utilization` 是 5/15/60 分钟滚动窗口的 busy 比例（出片真在跑才算忙），`llm` 是备用推理端的利用率。
    // 节点的增删改走 PUT /api/settings 的 compute.nodes。
    if (parts[0] === "api" && parts[1] === "compute" && (parts[2] === "nodes" || parts[2] === "stats") && parts.length === 3) {
      if (method === "GET" || method === "HEAD") {
        try {
          const settings = await loadSettings();
          await refreshStrataConfig(settings);
          const utilization = computeUtilization(settings);
          if (parts[2] === "stats") return sendJson(res, 200, { ok: true, ...utilization, gpus: gpuRollup(utilization) });
          const nodes = await listComputeNodes(settings, { probe: true });
          const utilById = new Map((utilization.nodes || []).map((u) => [u.id, u]));
          const withUtil = nodes.map((n) => ({
            ...n,
            spareSlots: spareQueueSlots(n),
            depthLimit: queueDepthLimit(n),
            utilization: utilById.get(n.id) || null,
          }));
          return sendJson(res, 200, {
            ok: true, count: withUtil.length, nodes: withUtil,
            llm: utilization.llm,
            // 第四个统计格子：主推理端（Mac，Splash），与备用推理端同口径（自任务开始）。
            llmPrimary: utilization.llmPrimary,
            // 第五个统计格子：本机推理端（4080 上的 Strata），与 3080 同口径（自任务开始）。
            llmLocal: utilization.llmLocal,
            // 本机 GPU 的**实时**占用者（Blender / Kimodo / comfy / 空）：前端直接显示"此刻在干什么"，
            //   不等 10 秒采样（用户 2026-11-25）。
            localGpu: { ...localGpuState(), ...(utilization.localGpu?.current || {}) },
            // **GPU 综合利用率**（用户 2026-11-25）：按主机把"出片 + 推理"合并成一块卡的占用。
            gpus: gpuRollup(utilization),
            // 本机推理端（Strata）：运行/空闲状态（用户 2026-11-14：并进算力展示；idleMs＝距上次请求多久）
            localLlm: strataStatus(),
            anchors: utilization.anchors,
            utilizationMeta: {
              sampleMs: utilization.sampleMs, windowsMinutes: utilization.windowsMinutes,
              samples: utilization.samples, lastSampleAt: utilization.lastSampleAt, lastError: utilization.lastError,
            },
            note: "只读：节点增删改走 PUT /api/settings 的 compute.nodes；利用率**按任务单独记**（不跨任务累计）：主口径＝本任务自起算点累计（ComfyUI 自第一次草稿、推理端自任务开始，running>0 才算忙），另附本任务 5/15/60 分钟滚动值；默认显示正在跑的任务，没在跑就显示最近跑过的那个",
          });
        } catch (error) {
          return sendJson(res, 500, { ok: false, error: `读算力节点失败：${String(error?.message || error)}` });
        }
      }
      return sendJson(res, 405, { ok: false, error: `算力节点接口不支持 ${method}：只支持 GET` });
    }
    if (method !== "GET" && method !== "HEAD") {
      return sendJson(res, 405, { ok: false, error: `不允许 ${method}：只读接口 + 上述写接口（建/取消/续跑/复跑/介入/任务设置/上传/删任务、资产库增删、任务集增删改）` });
    }

    // —— 客户端在线升级（只读安装包目录 v2/client/installer_output）——
    //   GET /api/update?current=<客户端版本>   挑最新安装包（数字比较）→ { ok, latest, current, hasUpdate, note }
    //   GET /api/update/download               流式下发**最新**安装包（附件流；安装包二进制不进 JSON）
    if (parts[0] === "api" && parts[1] === "update") {
      if (parts.length === 2) {
        return sendJson(res, 200, await getUpdateInfo(url.searchParams.get("current")));
      }
      if (parts.length === 3 && parts[2] === "download") {
        return await handleUpdateDownload(req, res, { sendJson });
      }
      return sendJson(res, 404, { ok: false, error: `没有这个接口：${url.pathname}` });
    }

    if (parts[0] === "media") {
      if (parts.length < 3) return sendJson(res, 400, { ok: false, error: "用法：/media/<jobId>/<相对路径>" });
      return await serveMedia(req, res, parts[1], parts.slice(2).join("/"));
    }
    // 缩略图（画布/卡片用）：/thumb/<jobId>/<rel>?w=320&v=<bytes>
    //   原图动辄几 MB，一次铺几十张会把浏览器拖死；这里返回缓存的 JPEG 小图（失败回源到 /media）。
    if (parts[0] === "thumb") {
      if (parts.length < 3) return sendJson(res, 400, { ok: false, error: "用法：/thumb/<jobId>/<相对路径>?w=<宽>" });
      return await serveThumb(req, res, parts[1], parts.slice(2).join("/"), url.searchParams);
    }
    // —— Web 客户端静态托管（用户 2026-10-17：先做 Web 版，浏览器直接用）——
    //   `/` 与 `/<静态资源>` 从 v2/client/build/web 读；`/api`、`/media` 不走这里。
    if (parts[0] !== "api" && parts[0] !== "media" && parts[0] !== "thumb") {
      if (await serveWeb(req, res, url)) return;
    }
    // —— 全局资产库已在上面 routeAssets 处理；这里起是 jobs 系 ——
    if (parts[0] !== "api" || parts[1] !== "jobs") return sendJson(res, 404, { ok: false, error: `没有这个接口：${url.pathname}` });
    if (parts.length === 2) return sendJson(res, 200, await cachedJobsList());
    const jobId = parts[2];
    if (parts.length === 3) {
      const out = await cachedJobView(`job:${jobId}`, () => getJob(jobId));
      return sendJson(res, out.status, out.body);
    }
    if (parts[3] === "log") {
      const tail = url.searchParams.has("tail") ? Number(url.searchParams.get("tail")) : 50;
      const out = await readLog(jobId, tail);
      return sendJson(res, out.status, out.body);
    }
    if (parts[3] === "assets" && parts.length === 4) return await handleJobAssets(res, jobId);
    // 画布清单（只读、纯结构）：素材类 + 3D 预演类的真实文件列表（成片两档在 /api/jobs 的 segments 里）。
    if (parts[3] === "canvas" && parts.length === 4) {
      if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
      return sendJson(res, 200, await buildCanvasFiles(jobId));
    }
    // 本任务用到的「用户角色表」（只读：present/chars/source/text）——让任务里看得见引用了哪份、全文是什么。
    if (parts[3] === "castSheet" && parts.length === 4) {
      const out = await readJobCastSheet(jobId);
      return sendJson(res, out.status, out.body);
    }
    // 本任务的「总体风格指导」（只读：present/chars/text）；改走 PUT /api/jobs/<id>/styleGuide。
    if (parts[3] === "styleGuide" && parts.length === 4) {
      const out = await readJobStyleGuide(jobId);
      return sendJson(res, out.status, out.body);
    }
    if (parts[3] === "directives" && parts.length === 4) {
      if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
      const dirs = await listDirectives(jobId);
      return sendJson(res, 200, {
        ok: true, jobId, count: dirs.items.length,
        pendingCount: dirs.items.filter((d) => !d.consumedAt).length, directives: dirs.items,
      });
    }
    if (parts[3] === "mediainfo" && parts.length === 4) return await handleMediaInfo(res, jobId, url);
    // 逐镜出片状态（画布展开某段的镜头列表用）：每镜计划帧数、提示词、已出的草稿/正片文件。
    if (parts[3] === "segments" && parts.length === 6 && parts[5] === "shots") {
      const { listSegmentShots } = await import("./shotRender.js");
      const out = await listSegmentShots(jobId, Number(parts[4]));
      return sendJson(res, out.ok ? 200 : 400, out);
    }
    if (parts[3] === "download" && parts.length >= 4) {
      if (parts[4] === "all") return await handleDownloadAll(res, jobId, url);
      return await handleDownloadOne(req, res, jobId, url);
    }
    if (parts[3] === "sessions") {
      const out = parts.length >= 5 ? await readOneSession(jobId, parts[4]) : await listSessions(jobId);
      return sendJson(res, out.status, out.body);
    }
    // 工作台「agent 分组 + 段循环」状态（只读、纯结构）：绿=本轮激活 / 灰=本轮没动 / 红=返工。
    if (parts[3] === "pipeline" && parts.length === 4) {
      const out = await cachedJobView(`pipeline:${jobId}`, () => getPipeline(jobId));
      return sendJson(res, out.status, out.body);
    }
    // 实时输出（只读、纯内存）：每个 agent 最近一轮的正文/思考尾部（不含历史，重启即空）。
    // SSE 直推（5 段路径）：连上先给一帧完整快照，之后有变化就推整帧。**注意与下面 4 段的 /live 分开判**。
    if (parts[3] === "live" && parts[4] === "stream" && parts.length === 5) {
      // 任务不存在：还没写 SSE 头之前就按普通 JSON 404 回（与 /live 同一份措辞）。
      if (!(await dirExists(jobDir(jobId)))) return sendJson(res, 404, { ok: false, jobId, error: `没有这个任务：${jobId}` });
      handleLiveStream(req, res, jobId);
      return;
    }
    // 轮询（4 段；降级路径，保留不动）：?tail= 正文/思考各自最多回传多少字。
    if (parts[3] === "live" && parts.length === 4) {
      const out = await getLive(jobId, url.searchParams.get("tail"));
      return sendJson(res, out.status, out.body);
    }
    if (parts[3] === "state" && parts.length >= 5) {
      const out = await readStateRoute(jobId, parts.slice(4).join("/"));
      return sendJson(res, out.status, out.body);
    }
    return sendJson(res, 404, { ok: false, error: `没有这个接口：${url.pathname}` });
  } catch (error) {
    return sendJson(res, 500, { ok: false, error: `服务端异常：${String(error?.message || error)}` });
  }
});

// 连接复用口径（2026-11-28，网络"时好时坏"的根因之一）：
//   Node 默认 keepAliveTimeout = 5 秒，而客户端列表轮询也是 5 秒——两边会在同一时刻关/复用
//   **同一条空闲连接**：请求正好发到服务端刚关掉的 socket 上 → 偶发失败/断开（SSE 长连接不受影响，
//   所以"右侧对话一直能读、左侧列表偶尔断开"）。服务端保持 65 秒，远大于客户端轮询间隔。
server.keepAliveTimeout = 65_000;
server.headersTimeout = 66_000;
server.requestTimeout = 300_000;

// 监听**所有网卡**（0.0.0.0）：用户会从别的地址访问（实测他把服务端地址填成这台机的 Tailscale 地址
// http://100.126.7.11:8790，只绑 127.0.0.1 就会"连不上"）。局域网/内网地址访问也需要它。
// 只想本机访问时用环境变量 V2_HOST=127.0.0.1 收窄；也可在设置里写 security.host（""=沿用环境变量/0.0.0.0）。
const BOOT_SECURITY = (await loadSettings().catch(() => null))?.security || {};
const HOST = String(BOOT_SECURITY.host || process.env.V2_HOST || "0.0.0.0");
server.listen(PORT, HOST, () => {
  // 如实启动横幅（唯一写的地方是 stdout，不落盘）
  console.log(`[v2] 服务已启动：http://${HOST === "0.0.0.0" ? "127.0.0.1" : HOST}:${PORT}（监听 ${HOST}）`);
  console.log(`[v2] 本机访问 http://127.0.0.1:${PORT} ；内网/组网地址也可直连（如 http://<本机内网IP>:${PORT}）`);
  console.log(`[v2] 数据目录：${DATA_DIR}`);
  // 启动先扫一遍后台任务（用户 2026-11-16）：心跳超时的 running → interrupted（一次、幂等）。
  //   心跳仍新鲜的 running 不动——那可能真是另一个进程在跑，不能误判成"被打断"再重提建模。
  sweepStaleTasks().then((res) => {
    if (res.patched) console.log(`[v2] 启动扫描：${res.patched} 条心跳超时的后台任务已标为 interrupted`);
  }).catch((error) => console.log(`[v2] 启动扫描后台任务失败（不影响服务）：${String(error?.message || error)}`));
  // 停着不动的任务由看护叫醒（用户 2026-10-25 定：至少要有一个轮询唤醒机制）。
  startWatchdog();
  // 缺料就连续备料（用户 2026-11-10）：按段号从前往后把缺的表演/提示词排进准备队列，LLM 不闲置。
  startMaterialsPump();
  // 算力利用率采样（用户 2026-11-09）：每 10 秒采一次，界面/接口能看到显式的利用率与空闲比例。
  startComputeSampler();
  // 利用率按任务落盘（用户 2026-11-17）：同一节奏写 ledger/usage.ndjson，重启不清零。
  startUsageLedger();
  // 本机推理端（Strata）随工作台自启（用户 2026-11-19）：不推理也保留进程，好让面板能看到本机 GPU 状态。
  startStrataAutostart();
  // QQ 机器人网关常驻（2026-11-08）：让机器人在 QQ 里显示在线，并记下用户消息的 msg_id（被动回复用）。
  //   没配 / 没开 / 渠道不是 qqbot → 静默跳过；连不上只重试，不影响 HTTP 服务。
  startQqGateway({ onUserMessage: handleQqUserMessage }).catch((error) => console.log("[qq-gateway] 启动失败：", String(error?.message || error)));
  console.log(`[v2] 读接口 + 写接口（POST /api/jobs、/<id>/cancel、/<id>/resume、/<id>/directives、/<id>/uploads、/<id>/assets/collect，PUT /api/settings、/<id>/settings，DELETE /api/jobs/<id>（直接删、不归档、不可恢复）；资产集 GET+POST+PATCH /api/assets、DELETE /api/assets/<id>（直接删、不归档、不可恢复）`);
  // 素材库初值：**只读**导入旧仓库图库（data/images.json + data/uploads/）——幂等，绝不改写旧仓库。
  importLegacyLibrary().then((res) => {
    if (res.skippedAll) console.log(`[v2] 素材库初值导入：跳过（${res.reason}）`);
    else console.log(`[v2] 素材库初值导入（只读旧图库）：新增 ${res.imported} 条、已存在 ${res.already} 条、源文件缺失 ${res.missingFiles} 条（共 ${res.total} 条）`);
  }).catch((error) => console.log(`[v2] 素材库初值导入失败（不影响服务）：${String(error?.message || error)}`));
});

export { server };
