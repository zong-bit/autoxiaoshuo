// 起一个任务的**唯一一份实现**的"结构准备"（CLI 与 HTTP 服务端共用，避免"两处各写一套起任务"）。
// prepareJob：建任务目录 → 写 story.txt →（可选）写任务级设置 jobSettings.json → 记一条 job:start。**同步**完成，
//            保证调用方拿到返回时 story.txt 已在盘上。
// resumeJob：**从当前状态接着跑**（不重写 story.txt、不重做已完成产物）——读 story.txt 后直接进总控循环；
//            「已完成的不重做」由总控依据启动时读到的现有 state 决定（见 conductor.js 的开局快照）。
// runJob：准备 + 同步跑完总控循环（runConductor）——CLI 用这个。
// rerunJob：用**某个已有任务**的原文 ＋ 它实际上传/引用的图，**新建一个任务**（不复制旧任务的任何产物）。
// 本文件只做结构；编排归总控（conductor.js 的 runConductor），不写死任何调用顺序。
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir } from "./paths.js";
import { readTextState } from "./state.js";
import { runConductor } from "./conductor.js";
import { resolveConductorMaxTurns } from "./settings.js";
import { saveJobSettings, loadJobSettings, resolveStoryStartTime, resolveAudioRefs, resolveReuseScenes } from "./jobSettings.js";
import { safeUploadName, uniqueWriteName } from "./assets.js";
import { logEvent, nowIso } from "./log.js";
// 新任务＝新的"第一阶段"：重新打开 +2 推理端（材料就绪 / 本机 GPU 开会把它关掉，见 llmPhase.js）。
import { resetLlmFirstPhase } from "./llmPhase.js";
import { loadSettings, llmNodesCompatView } from "./settings.js";
import { isLocalUrl } from "./localGpu.js";
import { startStrata } from "./strataServer.js";

// 总控**轮数基线**的**唯一口径**（0＝不限制，默认，见 settings.agent.conductor.maxTurns）：
// 调用方显式给（CLI --maxTurns）→ 优先；否则读设置。
// 注意：这只是"基线"；**实际上限**（含"按段数放大的下限"：max(基线, 12+6×段数)）由
// agentContext.js:resolveConductorTurnLimit 在总控每轮解析——那里是唯一一处（v0.8.3）。
export function resolveTurnLimit(settings, maxTurns) {
  return Number.isInteger(maxTurns) && maxTurns >= 1 ? maxTurns : resolveConductorMaxTurns(settings?.agent);
}

// 任务开始 → **后台**拉起本机推理端（用户 2026-11-14：4+2 的 +1，按需加载，不占开机启动项）。
//   只在 llm.extra 里配了"本机地址"的额外端时才做；起不来/很慢都不影响任务——
//   路由探测不到它就直接留在主端点（agentSession 的分流本来就不排队）。
async function startLocalInferenceForFirstPhase(jobId) {
  const settings = await loadSettings().catch(() => null);
  // 开源版：本机推理端默认关闭（settings.strata.enabled=true 才尝试拉起）。
  if (settings?.strata?.enabled !== true) return;
  // 统一口径（2026-12-03）：llm.nodes 先翻译成旧形状（主字段 + extra），再找本机地址的额外端。
  const llmView = llmNodesCompatView(settings?.llm || {});
  const extras = Array.isArray(llmView.extra) ? llmView.extra : [];
  if (!extras.some((e) => e && e.enabled === true && isLocalUrl(e.baseUrl))) return;
  await logEvent(jobId, {
    type: "llm", phase: "local-inference-autostart", ok: true,
    note: "任务开始：后台拉起本机推理端（+2 的 +1）；第一阶段结束后卸载模型、保留进程",
  }).catch(() => {});
  // 起之前先把本机显存腾出来（ComfyUI 队列空闲才卸模型 + Kimodo 让路）——
  //   12 GB 卡上不腾的话，Strata 加载完只剩几百 MB，引擎会自己退出（见 localInference.prepareLocalGpuForStrata）。
  const { prepareLocalGpuForStrata } = await import("./localInference.js");
  await prepareLocalGpuForStrata().catch(() => {});
  await startStrata().catch(() => {});
}

export async function prepareJob(jobId, { story = "", brief = "", name = "", maxTurns = null, settings = null, storyStartTime = "", reuseScenes = null } = {}) {
  const turnLimit = resolveTurnLimit(settings, maxTurns);
  resetLlmFirstPhase();
  // 后台拉起，不等它（加载 72 GB 分片要 1–3 分钟，不能卡住建任务）。
  startLocalInferenceForFirstPhase(jobId).catch(() => {});
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await fs.writeFile(`${jobDir(jobId)}/story.txt`, story, "utf8");
  // 任务级设置：用户给了「正文起始时间」就落盘（**不填就不写** → 后面一律按"未指定"如实对待，绝不默认昼夜）。
  const startTime = String(storyStartTime || "").trim();
  if (startTime) await saveJobSettings(jobId, { storyStartTime: startTime });
  // 场景白模复用：创建任务时由用户选择；没传＝不写（读取时默认允许复用）。
  if (typeof reuseScenes === "boolean") await saveJobSettings(jobId, { reuseScenes });
  await logEvent(jobId, {
    type: "job", phase: "start", jobId, at: nowIso(), name: String(name || ""), storyChars: story.length,
    maxTurns: turnLimit, briefChars: brief.length, storyStartTime: startTime,
    reuseScenes: typeof reuseScenes === "boolean" ? reuseScenes : null,
  });
}

export async function runJob(jobId, { story = "", brief = "", name = "", settings = null, maxTurns = null, signal = null, storyStartTime = "", reuseScenes = null } = {}) {
  const turnLimit = resolveTurnLimit(settings, maxTurns);
  await prepareJob(jobId, { story, brief, name, maxTurns: turnLimit, settings, storyStartTime, reuseScenes });
  return runConductor(jobId, { story, brief, settings, maxTurns: turnLimit, signal });
}

// 续跑（**唯一一份**）：从当前状态接着跑。已完成产物不重做由总控的 state 快照决定；这里只把 story.txt 读回来当开局事实。
export async function resumeJob(jobId, { settings = null, maxTurns = null, signal = null } = {}) {
  const turnLimit = resolveTurnLimit(settings, maxTurns);
  const story = await readTextState(jobId, "story.txt");
  const jobSet = await loadJobSettings(jobId).catch(() => ({ settings: { storyStartTime: "" } }));
  await logEvent(jobId, {
    type: "job", phase: "resume", jobId, at: nowIso(),
    hasStory: story.ok, storyChars: story.ok ? story.text.length : 0,
    maxTurns: turnLimit, storyStartTime: resolveStoryStartTime(jobSet.settings),
    note: "从当前状态接着跑（已完成产物不重做；由总控依据现有 state 决定）",
  });
  return runConductor(jobId, { story: story.ok ? story.text : "", brief: "", settings, maxTurns: turnLimit, signal });
}

// 把源任务 uploads/ 里的用户上传图**照带**进新任务 uploads/（产物一概不带）。
// 复用既有落名实现（safeUploadName / uniqueWriteName），不新写一套；引用记录 `_library-refs.json` 也照带（改 jobId）。
async function copyUploads(sourceJobId, newJobId) {
  const srcDir = path.join(jobDir(sourceJobId), "uploads");
  let entries = [];
  try { entries = await fs.readdir(srcDir, { withFileTypes: true }); } catch { return []; }
  const destDir = path.join(jobDir(newJobId), "uploads");
  await fs.mkdir(destDir, { recursive: true });
  const copied = [];
  for (const e of entries) {
    if (!e.isFile() || e.name === "_library-refs.json") continue; // 引用记录单独重写（jobId 要改）
    const dest = await uniqueWriteName(destDir, safeUploadName(e.name));
    await fs.copyFile(path.join(srcDir, e.name), path.join(destDir, dest));
    copied.push(dest);
  }
  // 从资产集引用过的素材：引用记录原样带过来（条目 file 名不变，改 jobId/at）。
  try {
    const raw = JSON.parse(await fs.readFile(path.join(srcDir, "_library-refs.json"), "utf8"));
    await fs.writeFile(path.join(destDir, "_library-refs.json"), `${JSON.stringify({
      jobId: newJobId, at: nowIso(),
      note: `复跑自 ${sourceJobId}：照带其引用的素材副本（引用记录原样带过来）`,
      refs: Array.isArray(raw?.refs) ? raw.refs : [], missing: Array.isArray(raw?.missing) ? raw.missing : [],
    }, null, 2)}\n`, "utf8");
  } catch { /* 源任务没有引用记录 → 新任务也如实没有 */ }
  return copied;
}

// 复跑（**唯一一份**）：读源任务 story.txt + 任务级起始时间 + uploads/ → 建新任务并写 story/设置 →
// 把上传图照带进新任务 uploads/ → 返回信息（调用方据此启动总控）。**旧任务的 segments/images 等产物一律不复制。**
export async function rerunJob(newJobId, sourceJobId, { settings = null, maxTurns = null } = {}) {
  const stat = await fs.stat(jobDir(sourceJobId)).catch(() => null);
  if (!stat || !stat.isDirectory()) return { ok: false, error: `没有这个任务：${sourceJobId}` };
  const story = await readTextState(sourceJobId, "story.txt");
  const jobSet = await loadJobSettings(sourceJobId).catch(() => ({ settings: { storyStartTime: "" } }));
  const storyStartTime = resolveStoryStartTime(jobSet.settings);
  const audioRefs = resolveAudioRefs(jobSet.settings);
  const reuseScenes = resolveReuseScenes(jobSet.settings);
  // v2 任务**没有持久化的任务名字段**（新建时的 name 只记进 log 的 job:start 事件）→ 复跑名按现有展示口径＝「<源 jobId> · 复跑」。
  const name = `${sourceJobId} · 复跑`;
  await prepareJob(newJobId, { story: story.ok ? story.text : "", name, maxTurns, settings, storyStartTime, reuseScenes });
  const uploads = await copyUploads(sourceJobId, newJobId);
  // 音频参考照带：**只在副本确实落进新任务 uploads/ 之后**才带（名字一致才带；不一致就如实不带，不指向不存在的文件）。
  const carriedAudioRefs = audioRefs.filter((f) => uploads.includes(f));
  if (carriedAudioRefs.length) await saveJobSettings(newJobId, { audioRefs: carriedAudioRefs });
  return {
    ok: true, jobId: newJobId, sourceJobId, name,
    story: story.ok ? story.text : "", storyChars: story.ok ? story.text.length : 0,
    storyStartTime, audioRefs: carriedAudioRefs, uploads,
  };
}
