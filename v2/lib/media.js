// 媒体层（出图 / 图生图 / 出片）的**对外入口**。
//
// 拆分说明（2026-10-10，审计 P2-8：单文件不超 600 行硬上限）：
//   · 共享底层（模板加载/随机种子/失败封装/外部故障归类/排队日志/选节点/图片尺寸步数/出图模板与构建）→ `mediaCore.js`
//   · 图生图整块（编辑图构建/执行、edit 目标解析与执行、参考图解析、出片前两道结构自检）→ `mediaEdit.js`
//   · 本文件保留：纯文字出图 `runImage`、出片 `runVideo`、唯一入口 `runMedia` 与目标解析。
//   · **对外口径不变**：本文件把 mediaCore / mediaEdit 的导出**原样再导出**，所有 import 站点（tools.js / 测试）不用改。
//
// 铁律：
//   · 只做结构（找表、填节点、排队、下载、落盘、回写 id）；内容（画什么、这段怎么拍）全部来自 agent 产物。
//   · 失败/跳过**如实回报**（含原因），绝不生成占位图/占位视频来冒充产物。
//   · worn（穿戴在角色身上）的道具**一律不出单品图**——外观归该角色参考图承载。
//   · 排队与生成**分开计时**（v0.8.1）：超时按档位读设置，探活失败立刻如实失败，不傻等。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { stateFile, segmentDir, imagesDir, transitionsDir, safeName, genImageId, genImageRel, segLabel, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, readTextState, updateState, writeState, resolveSegmentVideo } from "./state.js";
import { logEvent } from "./log.js";
import { clientForNode, reserveNode } from "./comfy.js";
// 第一次草稿开始渲染 → ComfyUI 利用率从这一刻起算（用户 2026-11-09）。
import { noteFirstDraft } from "./computeStats.js";
import { roleLabel } from "./nodes.js";
import { TABLES, tableImage } from "./tables.js";
import { resolveTier, resolveQueueTimeoutMs } from "./settings.js";
import { loadJobSettings, resolveAudioRefs } from "./jobSettings.js";
import { readCharacters, audioCharacterBindings } from "./characters.js";
import { videoRel, promptRel, readSegmentRefs, prevSegmentIndexOf } from "./continuity.js";
import { guardSegmentWrite } from "./segmentIdentity.js";
import { withStepLock } from "./stepLock.js";
import { jobSignal } from "./jobCancel.js";
// 出片任务**选中节点后**把节点补写进任务 meta（用户 2026-11-16）：agentSession 靠它做备用端点的**同机**互斥。
import { setTaskMeta } from "./background.js";
import {
  VIDEO_TEMPLATE, videoTemplateFor, buildVideoWorkflow, describeTierNodeValues, describeVideoPipeline,
  resolveDurationSeconds, resolveFps, resolveSeed, FPS_NOTE, clampH3Duration,
} from "./videoWorkflow.js";
import { ULTIMATE_TEMPLATE, ULTIMATE_MOTION_TEMPLATE, describeUltimatePipeline } from "./videoWorkflowUltimate.js";
import { COMBAT_TEMPLATE, describeCombatPipeline, isCombatTemplate, combatLoRAs } from "./videoWorkflowCombat.js";
import { validateVideoRequest } from "./mediaCapabilities.js";
import {
  IMAGE_TIMEOUT_MS, loadTemplate, IMAGE_TEMPLATES, resolveImageSize, resolveImageSteps,
  fail, externalFailureOf, logWaitPhase, pickNode, buildImageWorkflow,
} from "./mediaCore.js";
import {
  EDIT_MAX_REFS, buildEditWorkflow, runEdit, resolveEditTarget, runEditTarget,
  checkPictureNumbering, resolveRefImages,
} from "./mediaEdit.js";
import { bindProgramRefsInPrompt } from "./programRefs.js";

export { resolveTier } from "./settings.js";
// 出片的构建/描述继续从 media.js 对外导出（**实现已在 videoWorkflow.js**，拆出只为单文件不超行数；对外口径不变）。
export { VIDEO_TEMPLATE, videoTemplateFor, buildVideoWorkflow, describeTierNodeValues, describeVideoPipeline, resolveDurationSeconds, resolveFps, resolveSeed, FPS_NOTE } from "./videoWorkflow.js";
// 共享底层与图生图（实现已拆到 mediaCore.js / mediaEdit.js）——**原样再导出**，对外口径不变。
export {
  IMAGE_TIMEOUT_MS, loadTemplate, IMAGE_TEMPLATES, resolveImageSize, resolveImageSteps, buildImageWorkflow,
  classifyExternalFailure, EXTERNAL_FAILURE_LABELS,
} from "./mediaCore.js";
export {
  EDIT_MAX_REFS, buildEditWorkflow, runEdit, resolveEditTarget, runEditTarget,
  checkPictureNumbering, checkOpeningAnchor, checkOpeningFrameConflict, resolveRefImages,
} from "./mediaEdit.js";

// ───────────────────────────── 出图（纯文字生图） ─────────────────────────────
export async function runImage({ jobId, type, name, settings, signal = null }) {
  const startedAt = Date.now();
  // 取消任务＝立刻停（用户 2026-10-26）：没显式给 signal 就挂本任务取消信号 → waitForHistory 会去 cancel 远端 promptId。
  if (!signal) signal = jobSignal(jobId);
  const table = TABLES[type];
  const spec = IMAGE_TEMPLATES[type];
  if (!table || !spec) return fail("image", { type, name }, `未知出图类型：${type || "(空)"}（可选 character/scene/prop/transition/layout）`);

  const tableRes = await readState(jobId, table.file);
  if (!tableRes.ok) return fail("image", { type, name }, `读不到 ${table.file}：${tableRes.error}`);
  const list = Array.isArray(tableRes.data?.[table.key]) ? tableRes.data[table.key] : [];
  const index = list.findIndex((item) => String(item?.name ?? "").trim() === String(name ?? "").trim());
  if (index < 0) return fail("image", { type, name }, `${table.file} 里没有名为「${name}」的条目`);
  const entry = list[index];

  // worn 道具：一律不出单品图（用户的硬约束，必须守住）
  if (type === "prop" && entry.kind === "worn") {
    const reason = `worn（穿戴在角色身上）道具一律不出单品图；外观归「${entry.owner || "该角色"}」的角色参考图承载`;
    await logEvent(jobId, { type: "call_media", kind: "image", imageType: type, name, ok: false, skipped: true, reason, at: new Date().toISOString() });
    return { ok: false, tool: "call_media", kind: "image", type, name, skipped: true, reason, note: "如实跳过：不生成占位图" };
  }

  // 提示词来源：转场图取该条的 `imagePrompt`；其余（含**位置关系图**）取 `tableImage(entry, table)` 的 prompt。
  const prompt = String((type === "transition" ? entry.imagePrompt : tableImage(entry, table)?.prompt) || "").trim();
  if (!prompt) {
    const reason = `「${name}」（${type}/${entry.kind || ""}）没有出图提示词，T1/T2 判定为不出图；程序不代写提示词、不生成占位图`;
    await logEvent(jobId, { type: "call_media", kind: "image", imageType: type, name, ok: false, skipped: true, phase: "no-prompt", reason });
    return { ok: false, tool: "call_media", kind: "image", type, name, skipped: true, reason, note: "如实跳过" };
  }
  // 【不判"提示词够不够"】（用户 2026-10-14 明确）：**提示词的多少＝尽可能完善，不是凑字数**，
  //   拿"字数"当门槛只会逼模型为了过门槛瞎编；**写什么、够不够，是 agent 的判断，程序不判**。
  //   程序只判**结构性**的一条：**一个字的提示词都没有**（＝没有输入可发）→ 如实跳过、不生成占位图。

  // 构建提交图（**唯一实现**：buildImageWorkflow）；这里只负责落盘节点/选点/提交/下载/回写。
  const built = buildImageWorkflow({ workflow: await loadTemplate(spec.file, settings), type, prompt, settings });
  const { workflow, outputNode, size, steps: imageSteps, stepsApplied, upscale, seed: usedSeed, sizeNote } = built;

  // —— 选算力节点（出图 → roles 含 "image" 的节点；唯一选择实现在 nodes.js）——
  // （选点放到准备完成之后、占位之前，避免同一批并发各自看到"都空"而全挤一台，见 runVideo 同段说明。）
  const relPath = type === "transition"
    ? path.posix.join("transitions", `${safeName(name, "transition")}.png`)
    : genImageRel(type, name);
  const absPath = stateFile(jobId, relPath);
  await fs.mkdir(type === "transition" ? transitionsDir(jobId) : imagesDir(jobId), { recursive: true });

  const picked = await pickNode(jobId, settings, "image", { imageType: type, name });
  if (!picked?.ok) {
    const message = picked?.error || "没有可用的出图节点";
    const externalFailure = externalFailureOf(null, message, null);
    const queueExtra = picked?.queueFull
      ? { queueFull: true, queueLength: picked.queueLength, queueLimit: picked.queueLimit }
      : {};
    await logEvent(jobId, { type: "call_media", kind: "image", imageType: type, name, phase: picked?.queueFull ? "queue-full" : "fail", width: size.width, height: size.height, steps: imageSteps, error: message, externalFailure, ...queueExtra, elapsedMs: Date.now() - startedAt });
    return fail("image", { type, name, width: size.width, height: size.height, steps: imageSteps, elapsedMs: Date.now() - startedAt, ...(externalFailure ? { externalFailure } : {}), ...queueExtra }, message);
  }
  const node = picked.node;
  const baseUrl = node.baseUrl;
  const nodeNote = String(picked.note || "");
  const client = clientForNode(node, { timeoutMs: 30000 });
  const queueTimeoutMs = resolveQueueTimeoutMs(settings);
  const phaseBase = { kind: "image", imageType: type, name, nodeId: node.id, nodeName: node.name };

  let promptId = "";
  let waitTiming = null;
  // 同轮占位：选完点先占住这台，后面的并发调用选点时会避开它（跑完/失败都在 finally 释放）。
  const releaseNode = reserveNode(node.baseUrl);
  try {
    const out = await client.runExclusive(async () => {
      const id = await client.submit(workflow);
      // 排队与生成分开计时 + 每轮探活（唯一实现在 comfy.js 的 waitForHistory）；状态切换如实落日志。
      const waited = await client.waitForHistory(id, {
        signal, timeoutMs: IMAGE_TIMEOUT_MS, queueTimeoutMs,
        onPhase: (p) => { void logWaitPhase(jobId, phaseBase, p); },
      });
      const images = client.findImages(waited.entry.outputs);
      const file = images.find((item) => item.nodeId === outputNode) || images[0];
      if (!file) throw new Error(`${spec.label}工作流没有返回图片`);
      await client.download(file, absPath);
      return { id, timing: waited.timing };
    }, { jobId });
    promptId = out.id;
    waitTiming = out.timing;
  } catch (error) {
    const message = String(error?.message || error);
    const timing = error?.timing || null;
    const externalFailure = externalFailureOf(error, message, node);
    await logEvent(jobId, { type: "call_media", kind: "image", imageType: type, name, phase: "fail", baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, width: size.width, height: size.height, steps: imageSteps, upscale, seed: usedSeed, error: message, failureCode: String(error?.code || ""), timing, externalFailure, elapsedMs: Date.now() - startedAt });
    return fail("image", { type, name, baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, width: size.width, height: size.height, steps: imageSteps, upscale, seed: usedSeed, timing, elapsedMs: Date.now() - startedAt, ...(externalFailure ? { externalFailure } : {}) }, message);
  } finally {
    releaseNode();
  }

  const stat = await fs.stat(absPath);
  const imageId = genImageId(type, name);
  // 读-改-写**串行化**：并发出图时各自回写自己那一格，不覆盖别人的成果（见 state.js 的 updateState 说明）。
  // 回写哪一格由表的 `imageKey` 决定（普通＝`image`；位置关系图＝`layout`），**与读端同一口径**。
  const imageKey = table.imageKey || "image";
  const writeback = await updateState(jobId, table.file, (data) => {
    const list = Array.isArray(data?.[table.key]) ? data[table.key] : [];
    const i = list.findIndex((item) => String(item?.name ?? "").trim() === String(name).trim());
    if (i >= 0) list[i][imageKey] = { ...(list[i][imageKey] || {}), id: imageId, file: relPath };
    return data;
  });
  // 回写结果**如实记录**：图已落盘（file 真实存在），但"表里有没有回写上"是另一回事，不能含糊成成功。
  const writebackOk = Boolean(writeback.ok);
  if (!writebackOk) {
    await logEvent(jobId, {
      type: "call_media", kind: "image", imageType: type, name, phase: "writeback-fail",
      error: `图片已生成（${relPath}），但回写 ${table.file} 的 image.file 失败：${writeback.error || "未知"}`,
    });
  }

  const elapsedMs = Date.now() - startedAt;
  await logEvent(jobId, {
    type: "call_media", kind: "image", imageType: type, name, phase: "done", label: spec.label, baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, template: spec.file,
    promptNode: spec.promptNode, seedNode: spec.seedNode, promptId, imageId, file: relPath, bytes: stat.size, elapsedMs,
    queueMs: waitTiming?.queueMs ?? 0, generationMs: waitTiming?.generationMs ?? 0, totalMs: waitTiming?.totalMs ?? elapsedMs,
    width: size.width, height: size.height, steps: imageSteps, stepsApplied, upscale, seed: usedSeed, outputNode, sizeNote,
    writebackOk, writebackError: writebackOk ? "" : (writeback.error || ""),
  });
  return { ok: true, tool: "call_media", kind: "image", type, name, label: spec.label, baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, template: spec.file, promptNode: spec.promptNode, promptId, imageId, file: relPath, path: absPath, bytes: stat.size, elapsedMs, queueMs: waitTiming?.queueMs ?? 0, generationMs: waitTiming?.generationMs ?? 0, width: size.width, height: size.height, steps: imageSteps, stepsApplied, upscale, seed: usedSeed, outputNode, sizeNote, prompt, writebackOk, writebackError: writebackOk ? "" : (writeback.error || "") };
}

// ───────────────── 断点续渲（用户 2026-11-11）─────────────────
//   服务重启/进程被杀时，节点上的**渲染其实还在跑**；以前会整段重新提交（白烧一次十几分钟的 GPU）。
//   提交成功就把 promptId 落盘；同一段同一档下次再跑时先认它：
//     · /history 已有成片 → 直接下载（不再提交 GPU）；
//     · 还在节点队列里 → 接着等（不重复提交）；
//     · 队列和 /history 都没有（节点重启过）→ 丢掉记录，按新任务重出。
//   签名（提示词/时长/fps/模板/输出路径）不一致 → 旧的在途渲染已经不对应当前材料，直接丢弃。
function inflightRelOf(n, tier, relPath) {
  const tag = crypto.createHash("sha1").update(String(relPath || "")).digest("hex").slice(0, 8);
  return path.posix.join("segments", String(n), `render-inflight-${tier}-${tag}.json`);
}

export function renderSigOf({ prompt, durationSeconds, fps, templateFile, tier, relPath }) {
  return crypto.createHash("sha1").update(JSON.stringify({
    prompt: String(prompt || ""), durationSeconds, fps, templateFile, tier, relPath,
  })).digest("hex").slice(0, 16);
}

export async function tryResumeInflight({ jobId, n, seg, tier, relPath, absPath, prompt, durationSeconds, fps, templateFile, timeoutMs, taskId = "" }) {
  const rel = inflightRelOf(n, tier, relPath);
  const rec = await readState(jobId, rel).catch(() => ({ ok: false }));
  if (!rec.ok) return null;
  const data = rec.data || {};
  const drop = async (why) => {
    await fs.rm(stateFile(jobId, rel), { force: true }).catch(() => {});
    return { ok: false, why };
  };
  const sig = renderSigOf({ prompt, durationSeconds, fps, templateFile, tier, relPath });
  if (String(data.sig || "") !== sig || String(data.relPath || "") !== relPath) return drop("inflight-stale");
  const baseUrl = String(data.baseUrl || "");
  const promptId = String(data.promptId || "");
  if (!baseUrl || !promptId) return drop("inflight-incomplete");
  const client = clientForNode({ baseUrl }, { timeoutMs: 20000 });
  // 节点不在线（重启后还没上线/地址变了）→ 别死等：丢掉记录按新任务出片（否则会卡到档位超时）。
  const alive = await client.status().catch(() => ({ ok: false }));
  if (!alive.ok) return drop("inflight-node-offline");
  let entry = null;
  try {
    const history = await client.withRetry(() => client.request(`${baseUrl}/history/${promptId}`, { timeoutMs: 15000 }), { attempts: 2 });
    entry = history?.[promptId] || null;
  } catch { entry = null; }
  if (!entry) {
    const active = await client.isActive(promptId).catch(() => false);
    if (!active) return drop("inflight-lost");
    // 这一单**还挂在那台节点上跑/排队** → 补进任务 meta（同机互斥判断要用；用户 2026-11-16）。
    setTaskMeta(taskId, { nodeId: String(data.nodeId || ""), nodeName: String(data.nodeName || ""), baseUrl });
  } else {
    const status = String(entry?.status?.status_str || entry?.status?.status || "");
    if (status && !/success/i.test(status)) return drop(`inflight-${status || "failed"}`);
  }
  try {
    // 还在队列里就接着等；已完成的直接用 history 条目（不重复提交、不重复上传参考）。
    const waited = entry ? { entry } : await client.waitForHistory(promptId, {
      timeoutMs: Math.max(Number(timeoutMs) || 0, 10 * 60 * 1000),
    });
    const video = client.findVideo(waited.entry?.outputs);
    if (!video) return drop("inflight-no-video");
    const vguard = await guardSegmentWrite({ jobId, index: n, expected: seg, logType: "call_media" });
    if (!vguard.ok) return drop("inflight-segment-changed");
    await client.download(video, absPath);
    await fs.rm(stateFile(jobId, rel), { force: true }).catch(() => {});
    const bytes = Number((await fs.stat(absPath).catch(() => null))?.size) || 0;
    return { ok: true, resumed: true, promptId, baseUrl, nodeId: String(data.nodeId || ""), file: relPath, path: absPath, bytes };
  } catch (error) {
    return { ok: false, why: `inflight-resume-failed: ${String(error?.message || error).slice(0, 200)}` };
  }
}

// 【参考音频绑定·结构缺口】（用户 2026-12-02 实障 job-fc7b90）：
//   角色资产表的 `voice` 里已写明「对应音频：观澜.mp3（绑给该角色）」，本段该角色也有台词，
//   但提示词只写了文字声线、没有 `<Audio N>` → 出片会用别人的音色（整片观澜都错）。
//   只查**用户已声明的映射**；没有声明 / 读不到台词表 → 返回空（如实不拦）。
async function audioBindingGaps(jobId, n, prompt, audioFiles) {
  const files = Array.isArray(audioFiles) ? audioFiles : [];
  if (!files.length) return [];
  const { characters } = await readCharacters().catch(() => ({ characters: [] }));
  const binds = audioCharacterBindings(characters, files);
  if (!binds.length) return [];
  const dl = await readState(jobId, "dialogue.json").catch(() => ({ ok: false }));
  const speakers = new Set(((dl.ok && Array.isArray(dl.data?.segments) ? dl.data.segments : [])
    .filter((s) => Number(s?.index) === Number(n))
    .flatMap((s) => (Array.isArray(s?.lines) ? s.lines : []))
    .filter((l) => l && l.drop !== true && String(l.text || "").trim())
    .map((l) => String(l.speaker || "").trim())));
  if (!speakers.size) return [];
  const out = [];
  for (const b of binds) {
    const names = [b.character, ...(Array.isArray(b.aliases) ? b.aliases : [])].filter(Boolean);
    if (!names.some((name) => speakers.has(name))) continue;
    const idx = files.indexOf(b.file) + 1;
    if (idx < 1) continue;
    if (!new RegExp(`<Audio\\s*${idx}\\s*>`, "i").test(String(prompt || ""))) {
      out.push(`「${b.character}」有台词但没绑 <Audio ${idx}>（${b.file}）`);
    }
  }
  return out;
}

// ───────────────────────────── 出片 ─────────────────────────────
export async function runVideo({ jobId, segment, settings, signal = null, tier = "final", submitOnly = false, skipPrevis = false,
  // 逐镜出片（用户 2026-10-24 定）：调用方可以覆盖提示词 / 预演片段 / 输出路径 / 单次时长（H3 单次 4–15 秒）。
  promptOverride = "", previsOverride = "", outputRel = "", durationOverride = 0, shotIndex = 0,
  // 提示词源文件（段提示词或逐组提示词）：程序补齐图片绑定后写回它，保证盘上/界面/出片是同一份。
  promptSourceRel = "",
  // 本出片所属的后台任务 id：选中节点后把实际节点补写进它的 meta（同机互斥判断用；拿不到就留空）。
  taskId = "" }) {
  const startedAt = Date.now();
  // 取消任务＝立刻停（用户 2026-10-26）：没显式给 signal 就挂本任务取消信号（出片在途会被 cancel）。
  if (!signal) signal = jobSignal(jobId);
  const n = parseSegIndex(segment);
  const tierName = tier === "draft" ? "draft" : "final";
  // 按**档位**选模板（用户 2026-10-21）：草稿档＝hybrid（单次采样、快），正片档＝ultimate。
  //   **但先要读段**：武戏段（mode=武戏）要换武戏模板，所以模板选择挪到 seg 读取之后（见下）。
  if (!isSegIndex(n)) return fail("video", { segment }, `segment 必须是段号（如 12 / 12-1；实际 ${segment}）`);

  const segRes = await readState(jobId, "segments.json");
  if (!segRes.ok) return fail("video", { segment: n }, `读不到 segments.json：${segRes.error}`);
  const seg = (segRes.data?.segments || []).find((item) => Number(item?.index) === n);
  if (!seg) return fail("video", { segment: n }, `segments.json 里没有第 ${segLabel(n)} 段`);
  // 按**档位 + 段模式**选模板（用户 2026-10-22）：mode=武戏（打斗/动作幅度大）→ 武戏专用模板；
  //   其余仍按档位（草稿 hybrid / 正片 ultimate）。mode 的闭集在 lib/validate.js:SEGMENT_MODES。
  const templateFile = videoTemplateFor(tierName, seg.mode, settings);
  const isCombat = templateFile === COMBAT_TEMPLATE;
  // 正片「潜空间接续」变体：结构仍是 ultimate（265/397/364），额外带 970/59/72 接续链。
  const isMotionUltimate = templateFile === ULTIMATE_MOTION_TEMPLATE;
  const isUltimate = templateFile === ULTIMATE_TEMPLATE || isMotionUltimate;
  // 这次到底做了哪几步的**人话**（模板不同，采样链/附加 LoRA 不同 → 各用各的描述，唯一口径）。
  const pipelineNote = isCombat
    ? describeCombatPipeline(settings, tierName)
    : isUltimate
      ? describeUltimatePipeline(settings, tierName)
      : describeVideoPipeline(settings, tierName);
  await logEvent(jobId, {
    type: "call_media", kind: "video", segment: n, tier: tierName, phase: "template",
    template: templateFile, mode: String(seg.mode || ""), combat: isCombat,
    note: isCombat ? `第 ${n} 段 mode=武戏 → 武戏工作流（${templateFile}）` : `第 ${n} 段 mode=${seg.mode || "（未标）"} → ${templateFile}`,
  }).catch(() => {});
  // 3D 预演视频（用户 2026-10-17）：本段若已有 `scene3d/<场景>/video/seg<N>-<时长>s.mp4`，
  //   作为 `<Video 1>` 参考视频注入（机位/运镜/走位的运动参考）。
  const previsRel = String(previsOverride || "").trim() || await findPrevisVideoRel(jobId, seg.scene, n, seg.estSeconds);
  // 【预演护栏】默认流程要求先有 3D 预演视频再出片（settings.previs.requireVideoForVideo=true）。
  //   没有就**硬拒**，避免总控跳过预演直接烧视频；用户明确要求跳过时才允许传 skipPrevis:true。
  if (settings?.previs?.requireVideoForVideo === true && !previsRel && skipPrevis !== true) {
    const error = `第 ${n} 段没有 3D 预演视频（scene3d/${seg.scene}/video/seg${n}-*s.mp4）：默认流程必须先 run_previs_shots 渲出预演视频再出片；用户明确要求跳过时才传 skipPrevis:true`;
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "fail", error });
    return fail("video", { segment: n, tier: tierName }, error);
  }
  //   没有预演视频且被允许跳过时：如实记录"未注入预演"，不假装有。
  if (!previsRel && settings?.previs?.requireVideoForVideo === true) {
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "notice", note: `第 ${n} 段按用户要求跳过 3D 预演（skipPrevis:true），按无预演出片` });
  }

  let prompt = String(promptOverride || "").trim();
  if (!prompt) {
    const promptRes = await readTextState(jobId, promptRel(n));
    if (!promptRes.ok || !String(promptRes.text || "").trim()) {
      return fail("video", { segment: n }, `第 ${n} 段还没有 prompt.h3.txt（先跑段内细化）；程序不代写提示词`);
    }
    prompt = String(promptRes.text).trim();
  }

  const refsRes = await readSegmentRefs(jobId, n, { at: "runVideo" });
  const refs = refsRes.refs;
  if (!refs.length) {
    const note = refsRes.shape
      ? `该段 refs.json 形状异常（${refsRes.shape}）：按无参考图出片并已如实记日志`
      : "该段 refs.json 为空：将以纯文本条件出片（无参考图）";
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, phase: "notice", pipelineNote, note });
  }
  const { resolved, missing, skipped } = await resolveRefImages(jobId, refs);
  if (skipped.length) {
    await logEvent(jobId, {
      type: "call_media", kind: "video", segment: n, tier: tierName, phase: "notice", pipelineNote,
      note: `跳过 ${skipped.length} 条「本来就不出参考图」的引用（**不阻断出片**，如实列出）：${skipped.map((s) => `${s.type}:${s.name}（${s.reason}）`).join("；")}`,
    });
  }
  if (missing.length) {
    const detail = missing.map((m) => `${m.type}:${m.name}（${m.error}）`).join("；");
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "fail", pipelineNote, error: `参考图引用对不上：${detail}` });
    return fail("video", { segment: n, tier: tierName, pipelineNote }, `参考图引用对不上：${detail}（程序不代造参考图）`);
  }

  // 【程序产物参考图必须绑定】（2026-12-04 用户实障：第 1 段白膜位置参考图在 refs 里、提示词却没引用）：
  //   位置关系图/开场锚/分镜图是程序产物；旧提示词或逐组提示词可能漏了 <Picture N>。
  //   这里在提交前补齐，并写回源提示词（给了 promptSourceRel 才写），保证盘上/界面/出片是同一份。
  {
    const bound = bindProgramRefsInPrompt(prompt, resolved);
    if (bound.added.length) {
      prompt = bound.text;
      if (promptSourceRel) {
        await fs.writeFile(stateFile(jobId, promptSourceRel), `${prompt.trim()}\n`, "utf8").catch(() => {});
      }
      await logEvent(jobId, {
        type: "call_media", kind: "video", segment: n, tier: tierName, phase: "program-refs-bound", pipelineNote,
        files: bound.added.map((a) => a.file),
        note: "提示词缺少程序产物参考图（位置关系图/开场锚/分镜图）的 <Picture N> 绑定 → 已在 retention_analysis 末尾补行（并写回源提示词）",
      }).catch(() => {});
    }
  }

  // 【结构自检·编号对账】提示词的 <Picture N> 编号必须落在实际可用参考图张数内（编号与张数是结构，程序查）。
  const numbering = checkPictureNumbering(prompt, resolved.length);
  if (!numbering.ok) {
    const detail = numbering.issues.join("；");
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "fail", pipelineNote, error: `参考图编号对不上：${detail}` });
    return fail("video", { segment: n, tier: tierName, pipelineNote }, `参考图编号对不上：${detail}（编号与图对不上会喂错图；请回 enrich 修正提示词编号）`);
  }

  // 【结构自检·参考音频绑定】（用户 2026-12-02）：用户角色表已写明音频↔角色，本段该角色说话却没绑 → 不许出片。
  //   （放在音频清单解析之后执行，见下方 audioRefNames。）

  // 开场锚 / 分镜图：用户 2026-10-17 定**不再产出、也不再检查**（由提示词末镜 + 3D 预演负责连续性）。

  // —— 跨段接续：用户 2026-10-17 定 **不抽尾帧、不挂尾帧参考图**；终极模板也没有上一段成片的运动上下文链。
  //   · 段间起始状态由提示词的文字承接（上一段末镜）；有 3D 预演时由预演负责。
  //   · 旧模板仍保留"上一段成片接入 970"的兼容路径（仅历史任务）。
  let prevVideoRel = "";
  let prevVideoNote = "";
  // 上一段按**段表相邻**取（拆段后是 12-1/12-2；第 13 段的上一段是 12-2）。
  const prevN = await prevSegmentIndexOf(jobId, n);
  if (prevN) {
    const prev = await resolveSegmentVideo(jobId, prevN);
    if (prev.hasVideo) {
      prevVideoRel = prev.video;
      if (prev.legacyFallback) prevVideoNote = `上一段成片取的是历史文件 ${prev.video}（该任务没有正片档 video.final.mp4，回退兼容）`;
    }
  }
  // 草稿默认**不接续**（用户 2026-12-04）：草稿要独立验证提示词，不能被上一段成片的运动带偏。
  //   正片只有选择带 MotionContext 的模板变体时才接续（标准终极模板没有这条链）。
  const draftMotion = settings?.generation?.draft?.useMotionContext === true;
  const useContinuation = tierName === "draft" ? draftMotion : isMotionUltimate;
  const continuationPrevRel = useContinuation ? prevVideoRel : "";
  const continuation = {
    prevSegment: prevN,
    chain: continuationPrevRel
      ? (isMotionUltimate ? "970→59→72（潜空间接续）" : "970→59→72")
      : (tierName === "draft" && !draftMotion ? "无接续链（草稿独立预览）" : "无接续链"),
    prevVideo: continuationPrevRel ? { file: continuationPrevRel, uploadedAs: "" } : null,
    previs: previsRel ? { file: previsRel, uploadedAs: "" } : null,
    notes: [],
  };
  if (useContinuation && prevVideoNote) continuation.notes.push(prevVideoNote);
  if (tierName === "draft" && !draftMotion) {
    continuation.notes.push("草稿默认不接续上一段成片（独立预览：只看本段提示词/参考图，避免被上一段运动带偏）");
  }
  // 标准终极模板（2026-10-17）：没有 970→59→72 运动上下文链；跨段连续性由 3D 预演负责。
  //   **如实标明**"上一段视频没注入"，不假装接续了。带接续链的变体（isMotionUltimate）不套这条。
  if (isUltimate && !isMotionUltimate && prevVideoRel) {
    continuation.chain = `无接续链（${isCombat ? "武戏" : "终极"}模板：跨段连续性由 3D 预演负责）`;
    continuation.notes.push(`${isCombat ? "武戏" : "终极"}模板没有运动上下文链：上一段视频不注入，本段按独立片段出片`);
  }
  if (isMotionUltimate && continuationPrevRel) continuation.notes.push("正片启用潜空间接续：上一段成片注入 970→59→72（MotionContext）");
  if (isMotionUltimate && !continuationPrevRel) continuation.notes.push("正片启用潜空间接续，但本段没有上一段成片 → 接续链摘除，按独立片段出片");
  if (useContinuation && prevN && !prevVideoRel) continuation.notes.push(`上一段（第 ${segLabel(prevN)} 段）成片不存在：本段按无接续出片`);
  if (continuation.notes.length) {
    await logEvent(jobId, { type: "continuity", phase: "notice", segment: n, notes: continuation.notes });
  }

  // —— 媒体能力校验（先查后生成，2026-10-20）：超过模板上限的调用**不提交 GPU**，如实说清 ——
  //   为什么要有：模板对参考图/视频/音频是 `slice(0, MAX)` —— 超出的会被**静默丢掉**，出片少图却查不出原因。
  const capCheck = validateVideoRequest({
    settings,
    tier: tierName,
    mode: String(seg.mode || ""),
    imageCount: resolved.length,
    videoCount: previsRel ? 1 : 0,
  });
  if (!capCheck.ok) {
    const error = `媒体能力校验不通过（未提交 GPU）：${capCheck.errors.join("；")}`;
    await logEvent(jobId, {
      type: "call_media", kind: "video", segment: n, tier: tierName, phase: "capability-reject",
      pipelineNote, error, capabilities: capCheck.capabilities,
    });
    return fail("video", { segment: n, tier: tierName, pipelineNote, elapsedMs: Date.now() - startedAt }, error);
  }

  // 两档产物分开落盘：草稿档 → segments/<n>/video.draft.mp4；正片档 → segments/<n>/video.final.mp4（成片）。
  //   逐镜出片时调用方给 outputRel（写到 segments/<n>/shots/shot-<k>.<tier>.raw.mp4）。
  const relPath = String(outputRel || "").trim() || videoRel(n, tierName);
  const absPath = stateFile(jobId, relPath);
  // 时长与 fps：真正传给模板的值（**如实记录**）
  //   逐镜出片：durationOverride 是"这一镜按几秒生成"（H3 单次 4–15 秒，短镜先按 4 秒出、之后裁）。
  const durationSeconds = durationOverride > 0 ? clampH3Duration(durationOverride) : resolveDurationSeconds(seg.estSeconds, settings);
  const rawDuration = Number(seg.estSeconds) > 0 ? Number(seg.estSeconds) : (Number(settings?.generation?.defaultDuration) || 0);
  const durationSource = durationOverride > 0
    ? `逐镜出片：这一镜按 ${durationSeconds} 秒生成（H3 单次 4–15 秒；短镜之后裁到计划帧数）`
    : (Number(seg.estSeconds) > 0 ? "分段 estSeconds" : "设置 generation.defaultDuration（分段未给）")
      + (Number.isFinite(rawDuration) && Math.round(rawDuration) !== durationSeconds ? `；原值 ${rawDuration} 已按 H3 规格夹到 ${durationSeconds} 秒（4~15 整数）` : "");
  const fps = resolveFps(settings);
  const seedSetting = resolveSeed(settings);
  // 超时（**唯一口径**）：生成超时＝该档 settings（draft 40 / final 240 分钟）；排队超时＝generation.queueTimeoutMinutes（240）。
  const queueTimeoutMs = resolveQueueTimeoutMs(settings);
  const tierTimeoutMs = resolveTier(settings, tierName).timeoutMinutes * 60000;
  // 两档写进模板节点的**实际值**：构建计算图后由 describeTierNodeValues 从图里如实读出（见下）。
  let tierInfo = describeTierNodeValues(null, settings);
  await fs.mkdir(segmentDir(jobId, n), { recursive: true });

  // **断点续渲先认领**（用户 2026-11-11）：上一次提交的 promptId 还活着（服务重启/进程被杀时常见）→
  //   直接收成片或接着等，**不重复提交 GPU**。签名不一致（提示词/时长/模板变了）就当没这条记录。
  if (!submitOnly) {
    const resumed = await tryResumeInflight({
      jobId, n, seg, tier: tierName, relPath, absPath, prompt, durationSeconds, fps, templateFile, timeoutMs: tierTimeoutMs, taskId,
    }).catch(() => null);
    if (resumed?.ok) {
      const elapsedMs = Date.now() - startedAt;
      await logEvent(jobId, {
        type: "call_media", kind: "video", segment: n, tier: tierName, phase: "resumed",
        promptId: resumed.promptId, baseUrl: resumed.baseUrl, file: resumed.file, bytes: resumed.bytes, elapsedMs,
        note: "断点续渲：接回服务重启前已提交的渲染（没有重复提交 GPU）",
      }).catch(() => {});
      return {
        ok: true, tool: "call_media", kind: "video", segment: n, tier: tierName,
        baseUrl: resumed.baseUrl, nodeId: resumed.nodeId, promptId: resumed.promptId, resumed: true,
        file: resumed.file, path: resumed.path, bytes: resumed.bytes, elapsedMs,
        note: "断点续渲：直接收成片（渲染在服务重启前已提交，未重复烧 GPU）",
      };
    }
    if (resumed?.why) {
      await logEvent(jobId, {
        type: "call_media", kind: "video", segment: n, tier: tierName, phase: "resume-skip",
        reason: resumed.why, note: "没有可续的在途渲染，按新任务出片",
      }).catch(() => {});
    }
  }

  let promptId = "";
  let waitTiming = null;
  let refsUsed = [];
  let uploadedPrevVideo = "";
  let uploadedPrevisVideo = "";
  // 参考音频（人声固定，最多 3 条，用户 2026-10-07）：任务设置 jobSettings.audioRefs＝uploads/ 下的裸文件名数组。
  // 用户给了就必须挂上；**任何一条文件找不到就如实失败**——不静默降级成"少挂一条/没有音频参考"（那等于悄悄扔掉用户给的东西）。
  const jobSettingsRes = await loadJobSettings(jobId).catch(() => null);
  const audioRefNames = resolveAudioRefs(jobSettingsRes?.raw || jobSettingsRes?.settings || {});
  // 【本段只挂它**真正引用**的音频】（用户 2026-10-29：第一段没有"脑内声音"的台词，却把那条参考音频也挂上了）。
  //   旧口径是"全有/全无"：只要出现一个 `<Audio N>` 就把任务里所有音频都挂上（为了不改编号）。
  //   问题是 H3 会把没被引用的音色也吃进去（2026-10-19 job-ed4254 串音色就是这么来的）。
  //   现在：**按提示词里出现的 `<Audio N>` 取子集**，并把编号**重排成 1..K**（纯索引重排、不改内容、不写回文件），
  //   保证 `<Audio N>` ↔ `ref_audio_{N-1}` 仍然一一对应。
  const audioNumbers = [...new Set([...String(prompt || "").matchAll(/<Audio\s*(\d+)>/gi)]
    .map((m) => Number(m[1]))
    .filter((v) => Number.isInteger(v) && v >= 1))].sort((a, b) => a - b);
  let audioPrompt = prompt;
  let effectiveAudioRefs = [];
  let audioRemap = null;
  if (!audioNumbers.length) {
    effectiveAudioRefs = [];
  } else if (audioNumbers.some((x) => x > audioRefNames.length)) {
    // 提示词引用了没配置的音频 → 如实记一条，仍按现有全部挂（保持编号，不猜）。
    await logEvent(jobId, {
      type: "call_media", kind: "video", segment: n, tier: tierName, phase: "audio-ref-missing",
      used: audioNumbers, have: audioRefNames.length,
      note: `提示词引用了 <Audio ${audioNumbers.filter((x) => x > audioRefNames.length).join(">、<Audio ")}>，但任务只配了 ${audioRefNames.length} 条音频参考——按现有全部挂上（编号不改），请核对`,
    }).catch(() => {});
    effectiveAudioRefs = audioRefNames;
  } else if (audioNumbers.length < audioRefNames.length) {
    const map = new Map(audioNumbers.map((num, i) => [num, i + 1]));
    audioPrompt = String(prompt || "").replace(/<Audio\s*(\d+)>/gi, (whole, d) => {
      const num = Number(d);
      return map.has(num) ? `<Audio ${map.get(num)}>` : whole;
    });
    effectiveAudioRefs = audioNumbers.map((num) => audioRefNames[num - 1]);
    audioRemap = { used: audioNumbers, attached: effectiveAudioRefs };
    await logEvent(jobId, {
      type: "call_media", kind: "video", segment: n, tier: tierName, phase: "audio-ref-subset",
      used: audioNumbers, attached: effectiveAudioRefs, all: audioRefNames,
      note: `本段只引用 <Audio ${audioNumbers.join(">、<Audio ")}> → 只挂这 ${effectiveAudioRefs.length} 条（其余 ${audioRefNames.length - effectiveAudioRefs.length} 条不挂），编号按挂上的顺序重排`,
    }).catch(() => {});
  } else {
    effectiveAudioRefs = audioRefNames;
  }
  const usesAudioRefs = effectiveAudioRefs.length > 0;
  const audioAbsList = [];
  for (const name of effectiveAudioRefs) {
    const abs = stateFile(jobId, path.posix.join("uploads", name));
    const exists = await fs.stat(abs).then((s) => s.isFile()).catch(() => false);
    if (!exists) {
      const message = `音频参考「${name}」在 uploads/ 下找不到（任务设置 jobSettings.audioRefs 指向它）——不静默跳过：请重新上传音频参考，或把该设置清空`;
      await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "fail", error: message });
      return fail("video", { segment: n, tier: tierName }, message);
    }
    audioAbsList.push({ name, abs });
  }
  // 【结构自检·参考音频绑定】（用户 2026-12-02）：用户角色表已写明音频↔角色，本段该角色说话却没绑 → 不许出片。
  {
    const gaps = await audioBindingGaps(jobId, n, prompt, audioRefNames);
    if (gaps.length) {
      const detail = gaps.join("；");
      await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "fail", pipelineNote, error: `参考音频没绑：${detail}` });
      return fail("video", { segment: n, tier: tierName, pipelineNote }, `参考音频没绑：${detail}（用户角色表已写明这条音频就是这个角色；回 enrich 在该角色行写 声线参考：<Audio N>/…）`);
    }
  }
  let uploadedAudio = [];
  // —— 选算力节点（草稿档 → roles 含 draft；正片档 → roles 含 final；唯一选择实现在 nodes.js）——
  // **必须先选点、紧接着占位**（用户 2026-11-09：两台都在出片时每台要留 1 个排队）：
  //   选点和占位之间若夹着一大段准备（读文件/建目录/读任务设置，几十~几百毫秒），同一批并发派活会
  //   各自探测到"两台都空"、全挤到同一台，另一台空转（实测过这种队形）。所以把选点挪到准备完成之后、
  //   占位之前，中间只剩一条日志写入。
  const picked = await pickNode(jobId, settings, tierName, { segment: n, tier: tierName });
  if (!picked?.ok) {
    const message = picked?.error || `没有可用的${roleLabel(tierName)}节点`;
    const externalFailure = externalFailureOf(null, message, null);
    // 队列满＝**没提交**（不是内容失败）：日志与返回值都如实标 queueFull，处理链不记作失败。
    const queueExtra = picked?.queueFull
      ? { queueFull: true, queueLength: picked.queueLength, queueLimit: picked.queueLimit }
      : {};
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: picked?.queueFull ? "queue-full" : "fail", pipelineNote, error: message, externalFailure, ...queueExtra, elapsedMs: Date.now() - startedAt });
    return fail("video", { segment: n, tier: tierName, pipelineNote, durationSeconds, elapsedMs: Date.now() - startedAt, ...(externalFailure ? { externalFailure } : {}), ...queueExtra }, message);
  }
  const node = picked.node;
  const baseUrl = node.baseUrl;
  const nodeNote = String(picked.note || "");
  // **记下这一单实际落在哪台机器上**（用户 2026-11-16）：补进本任务 meta {nodeId, nodeName, baseUrl}，
  //   agentSession 据此做"备用端点同机互斥"——只有那台机器自己在出片时才让 LLM 让路，别的机器在渲不影响它。
  setTaskMeta(taskId, { nodeId: node.id, nodeName: node.name, baseUrl });
  const client = clientForNode(node, { timeoutMs: 30000 });
  const phaseBase = { kind: "video", segment: n, tier: tierName, nodeId: node.id, nodeName: node.name };
  // 同轮占位：选完点先占住这台，后面的并发调用选点时会避开它（跑完/失败都在 finally 释放）。
  const releaseNode = reserveNode(node.baseUrl);
  // **第一次草稿真正开始渲染**：ComfyUI 的利用率从这里起算（之前的准备/建模阶段 GPU 本来就闲着，不该进分母）。
  if (tierName === "draft") noteFirstDraft(jobId);
  try {
    const out = await client.runExclusive(async () => {
      const uploads = [];
      for (let i = 0; i < resolved.length; i += 1) {
        const ref = resolved[i];
        const ext = path.extname(ref.abs).toLowerCase() || ".png";
        const upload = await client.uploadImageFile(ref.abs, `v2ref_${safeName(jobId, "job")}_${n}_${i}${ext}`, "input");
        uploads.push(upload);
        refsUsed.push({ name: ref.name, type: ref.type, imageId: ref.imageId, file: ref.file, uploadedAs: upload.filename });
      }
      // 上一段成片上传后接入 970（VHS_LoadVideo）——草稿开启接续 + 正片「潜空间接续」变体；
      //   草稿默认关闭 / 标准终极模板都不接续（见上）。
      if (continuationPrevRel && (!isUltimate || isMotionUltimate) && !isCombat) {
        const upload = await client.uploadImageFile(stateFile(jobId, continuationPrevRel), `v2prev_${safeName(jobId, "job")}_${prevN ?? n}.mp4`, "input");
        uploadedPrevVideo = upload.filename;
        continuation.prevVideo.uploadedAs = upload.filename;
      }
      // 3D 预演视频作为 <Video 1>（若本段有）：上传一次，构建时挂到 ref_videos。
      if (previsRel) {
        const absPrevis = stateFile(jobId, previsRel);
        const hasPrevis = await fs.stat(absPrevis).then((s) => s.isFile()).catch(() => false);
        if (hasPrevis) {
          const upload = await client.uploadImageFile(absPrevis, `v2previs_${safeName(jobId, "job")}_${n}.mp4`, "input");
          uploadedPrevisVideo = upload.filename;
          if (continuation.previs) continuation.previs.uploadedAs = upload.filename;
          continuation.notes.push(`第 ${n} 段 3D 预演视频作为参考视频注入（<Video 1>）：${previsRel}`);
        }
      }
      // 上一段真实尾帧：**不再注入**（用户 2026-10-17 定）——跨段只用提示词文字承接。
      // 参考音频（人声固定，最多 3 条）：逐条上传到算力节点的 input 目录 → buildVideoWorkflow 挂到 960 的 ref_audios
      const audioUploads = [];
      for (let i = 0; i < audioAbsList.length; i += 1) {
        const a = audioAbsList[i];
        const audioExt = path.extname(a.abs).toLowerCase() || ".wav";
        // 文件名带上**用户给的原名**（如「宗馨薇」）——以前是纯序号 v2audio_<job>_1.wav，
        // 出了串音色连排查都难（用户 2026-10-07 报障）。
        const stem = safeName(path.basename(a.name, path.extname(a.name)), "audio");
        const upload = await client.uploadImageFile(a.abs, `v2audio_${safeName(jobId, "job")}_${i + 1}_${stem}${audioExt}`, "input");
        audioUploads.push({ ...upload, label: a.name });
        uploadedAudio.push(upload.filename);
      }
      const workflow = buildVideoWorkflow({
        workflow: await loadTemplate(templateFile, settings),
        // 用**重排过编号**的提示词（只动了 <Audio N> 的序号，与挂上的 ref_audio 一一对应）。
        prompt: audioPrompt, durationSeconds, refUploads: uploads, audioUploads,
        refVideos: uploadedPrevisVideo ? [{ filename: uploadedPrevisVideo, label: `第 ${n} 段 3D 预演` }] : [],
        // 参考视频**不做 24fps 强制**：8fps 是之前实测的口径（减少参考帧数、避免变慢）。
        //   要改帧率就改这里（或环境变量 V2_REF_VIDEO_FPS），不要再散落到各构建器里。
        refVideoForceRate: Number(process.env.V2_REF_VIDEO_FPS) > 0 ? Number(process.env.V2_REF_VIDEO_FPS) : 8,
        prevVideo: uploadedPrevVideo, jobId, segmentIndex: n, settings, tier: tierName,
      });
      // **参考视频到底绑上没有**（结构事实，可事后核对）：数一遍工作流里 ref_videos.* 的接线数。
      //   以前旧模板构建器根本没接 ref_videos，日志却写"已注入"（2026-10-28 实障）——现在把它记出来。
      const refVideoBindings = Object.values(workflow)
        .reduce((acc, node) => acc + Object.keys(node?.inputs || {}).filter((k) => k.startsWith("ref_videos.")).length, 0);
      // **兜底**：有预演视频却一条 ref_videos 都没接上 → 提示词里的 <Video 1> 是空引用，成片只能靠猜。
      //   这类程序 bug 不许静默出片（2026-10-28 实障：旧模板构建器没接 ref_videos，日志却写"已注入"）。
      if (uploadedPrevisVideo && refVideoBindings === 0) {
        throw new Error(`第 ${n} 段 3D 预演视频已上传，但工作流里没有 ref_videos 接线（<Video 1> 会是空引用）——拒绝出片`);
      }
      // 如实读出两档实际写进模板节点的值（草稿档图里精修支路不存在 → present:false）
      tierInfo = describeTierNodeValues(workflow, settings);
      // 参考视频接线数（0＝这段没绑上 <Video 1>；有预演却为 0 就是 bug，事后一眼能查）。
      tierInfo.refVideoBindings = refVideoBindings;
      // 武戏模板：把这次实际挂的四个 LoRA（名字/强度）记进日志，事后能核对"到底用的哪套"。
      if (isCombat || isCombatTemplate(workflow)) {
        tierInfo.template = COMBAT_TEMPLATE;
        tierInfo.combatLoRAs = combatLoRAs(workflow);
      }
      const id = await client.submit(workflow);
      // **提交成功就落盘 promptId**（用户 2026-11-11）：服务重启/进程被杀后靠它接回这一笔渲染，
      //   不再整段重新提交。下载成功或明确失败时删掉（见下），只有"进程半路没了"才会留下。
      if (!submitOnly) {
        await writeState(jobId, inflightRelOf(n, tierName, relPath), {
          promptId: id, baseUrl, nodeId: node.id, nodeName: node.name, tier: tierName, relPath,
          sig: renderSigOf({ prompt, durationSeconds, fps, templateFile, tier: tierName, relPath }),
          at: new Date().toISOString(),
        }).catch(() => {});
      }
      // 只提交（用于验证路由/取值）：拿到 promptId 后**严格取消**，不等成片、不下载。
      if (submitOnly) {
        const cancelled = await client.cancelStrict(id);
        await logEvent(jobId, {
          type: "call_media", kind: "video", segment: n, tier: tierName, phase: "submitted-only", baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, promptId: id,
          tierInfo, pipelineNote, durationSeconds, fps, refCount: refsUsed.length, cancelled, note: "只提交验证路由：拿到 promptId 后已取消，未产出成片",
        });
        return { id, timing: null };
      }
      // 排队与生成分开计时 + 每轮探活（唯一实现在 comfy.js 的 waitForHistory）；状态切换如实落日志。
      const waited = await client.waitForHistory(id, {
        signal, timeoutMs: tierTimeoutMs, queueTimeoutMs,
        onPhase: (p) => { void logWaitPhase(jobId, phaseBase, p); },
      });
      const video = client.findVideo(waited.entry.outputs);
      if (!video) throw new Error("H3 视频工作流没有返回视频文件");
      // 【落盘护栏】写该段成片前核对"目标段 == 产物来源段"（段身份/区间，见 segmentIdentity.js）：
      // 出片耗时很长，期间若该段被重组/删除，硬写出片会把"别段内容"的成片挂到本段（job-d10743 的形态）→ 如实拒绝。
      const vguard = await guardSegmentWrite({ jobId, index: n, expected: seg, logType: "call_media" });
      if (!vguard.ok) throw new Error(vguard.error);
      await client.download(video, absPath);
      // 成片已落盘 → 在途记录没用了（删掉，避免下次误判成"还能续"）。
      await fs.rm(stateFile(jobId, inflightRelOf(n, tierName, relPath)), { force: true }).catch(() => {});
      return { id, timing: waited.timing };
    }, { jobId });
    promptId = out.id;
    waitTiming = out.timing;
  } catch (error) {
    const message = String(error?.message || error);
    const timing = error?.timing || null;
    // 用户取消/暂停导致的中断：远端已被取消，这条在途记录不再有效（删掉）；其它失败先留着，
    //   下次同一段同一档会先查 /history——节点还在跑就接着收，确实没了再重出。
    if (signal?.aborted) {
      await fs.rm(stateFile(jobId, inflightRelOf(n, tierName, relPath)), { force: true }).catch(() => {});
    }
    const externalFailure = externalFailureOf(error, message, node);
    await logEvent(jobId, { type: "call_media", kind: "video", segment: n, tier: tierName, phase: "fail", baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, pipelineNote, durationSeconds, durationSource, fps, fpsNote: FPS_NOTE, tierInfo, seed: seedSetting, error: message, failureCode: String(error?.code || ""), timing, externalFailure, continuation, elapsedMs: Date.now() - startedAt });
    return fail("video", { segment: n, tier: tierName, baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, pipelineNote, durationSeconds, durationSource, fps, fpsNote: FPS_NOTE, tierInfo, seed: seedSetting, timing, continuation, elapsedMs: Date.now() - startedAt, ...(externalFailure ? { externalFailure } : {}) }, message);
  } finally {
    releaseNode();
  }

  if (submitOnly) {
    const elapsedMs = Date.now() - startedAt;
    return { ok: true, tool: "call_media", kind: "video", segment: n, tier: tierName, baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, promptId, submittedOnly: true, tierInfo, pipelineNote, durationSeconds, fps, promptChars: audioPrompt.length, refCount: refsUsed.length, refsUsed, continuation, elapsedMs, prompt: audioPrompt };
  }

  const stat = await fs.stat(absPath);
  const elapsedMs = Date.now() - startedAt;
  await logEvent(jobId, {
    type: "call_media", kind: "video", segment: n, tier: tierName, phase: "done", baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, template: templateFile, promptId,
    durationSeconds, durationSource, fps, fpsNote: FPS_NOTE, tierInfo, pipelineNote, seed: seedSetting, promptChars: audioPrompt.length, refsUsed, continuation,
    audioRefs: effectiveAudioRefs, audioRemap, audioUploadedAs: uploadedAudio,
    queueMs: waitTiming?.queueMs ?? 0, generationMs: waitTiming?.generationMs ?? 0, totalMs: waitTiming?.totalMs ?? elapsedMs,
    file: relPath, bytes: stat.size, elapsedMs,
  });
  return { ok: true, tool: "call_media", kind: "video", segment: n, tier: tierName, baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, template: templateFile, promptId, durationSeconds, durationSource, fps, fpsNote: FPS_NOTE, tierInfo, pipelineNote, seed: seedSetting, refsUsed, continuation, audioRefs: effectiveAudioRefs, audioRemap, audioUploadedAs: uploadedAudio, queueMs: waitTiming?.queueMs ?? 0, generationMs: waitTiming?.generationMs ?? 0, totalMs: waitTiming?.totalMs ?? elapsedMs, file: relPath, path: absPath, bytes: stat.size, elapsedMs, prompt: audioPrompt };
}

// 本段的 3D 预演视频：优先 `seg<N>-<estSeconds>s.mp4`（previs-shots 的命名），
// 找不到再在 video/ 里按 `seg<N>-<秒数>s.mp4` 取**最新**的一份（段时长可能不是 10 秒）。
async function findPrevisVideoRel(jobId, scene, segment, estSeconds) {
  if (!scene) return "";
  const dirRel = `scene3d/${safeName(scene, "scene")}/video`;
  const dirAbs = stateFile(jobId, dirRel);
  const rawSec = Number.isFinite(Number(estSeconds)) && Number(estSeconds) > 0 ? String(Number(estSeconds)) : "10";
  const preferred = `${dirRel}/seg${segment}-${rawSec}s.mp4`;
  if (await fs.stat(stateFile(jobId, preferred)).then((s) => s.isFile()).catch(() => false)) return preferred;
  const entries = await fs.readdir(dirAbs).catch(() => []);
  const hits = entries.filter((f) => new RegExp(`^seg${segment}-[\\d.]+s\\.mp4$`).test(f));
  if (!hits.length) return "";
  let best = "";
  let bestTime = 0;
  for (const f of hits) {
    const st = await fs.stat(path.join(dirAbs, f)).catch(() => null);
    const t = st?.mtimeMs || 0;
    if (t >= bestTime) { bestTime = t; best = f; }
  }
  return best ? `${dirRel}/${best}` : "";
}
function parseImageTarget(args) {
  const type = String(args?.type || "").trim();
  const name = String(args?.name || "").trim();
  if (type && name) return { type, name };
  const target = String(args?.target || "").trim();
  const m = target.match(/^(character|scene|prop|edit)\s*[:：]\s*(.+)$/);
  if (m) return { type: m[1], name: m[2].trim() };
  return { type, name };
}
function parseVideoTarget(args) {
  const direct = parseSegIndex(args?.segment ?? args?.index);
  if (isSegIndex(direct)) return direct;
  const m = String(args?.target || "").trim().match(/(\d+(?:-\d+)*)/);
  return m ? parseSegIndex(m[1]) : NaN;
}

// —— FLF（首尾帧）路径的**逐段串行闸门**（唯一一份）——
// 为什么：FLF 路线下一段要接上一段的真实尾帧 → 必须等上一段出完；总控即使同轮发多段，也在这里排队。
// 3D 预演路线（没有 keyframes.md）的段彼此独立，**不走这道闸**——按在线节点数并发（见 nodes.videoParallelFactText）。
const FLF_LANES = new Map();
function acquireFlfLane(jobId) {
  const key = String(jobId || "");
  let lane = FLF_LANES.get(key);
  if (!lane) { lane = { active: 0, waiters: [] }; FLF_LANES.set(key, lane); }
  return new Promise((resolve) => {
    const waiter = {
      done: false,
      attempt: () => {
        if (waiter.done) return;
        if (lane.active < 1) {
          lane.active += 1;
          waiter.done = true;
          resolve(() => {
            lane.active = Math.max(0, lane.active - 1);
            for (const next of lane.waiters.splice(0)) next.attempt();
          });
          return;
        }
        if (!lane.waiters.includes(waiter)) lane.waiters.push(waiter);
      },
    };
    waiter.attempt();
  });
}

// call_media 的唯一入口（由 tools.js 分派）：
//   { kind:"image", type:"character|scene|prop", name:"表里的条目名" }
//   { kind:"image", type:"edit", name:"scene:<场景名>" | "frame:<段号>" | "storyboard:<段号>[:<第几张>]" }  ← 图生图/多图编辑
//   { kind:"video", segment:<n>, tier:"draft"|"final"（默认 final；决定用草稿机还是正片机） }
export async function runMedia(args = {}, ctx) {
  const kind = String(args?.kind || "").trim();
  if (kind === "image") {
    const { type, name } = parseImageTarget(args);
    if (!type || !name) {
      const error = `出图需要 type（character/scene/prop/transition/layout/edit）与 name；实际 type=${type || "(空)"} name=${name || "(空)"}`;
      await logEvent(ctx.jobId, { type: "call_media", kind, ok: false, error });
      return fail(kind, {}, error);
    }
    if (type === "edit") return runEditTarget({ jobId: ctx.jobId, key: name, settings: ctx.settings, signal: ctx.signal, args });
    return runImage({ jobId: ctx.jobId, type, name, settings: ctx.settings, signal: ctx.signal });
  }
  if (kind === "video") {
    const segment = parseVideoTarget(args);
    if (!isSegIndex(segment)) {
      const error = `出片需要 segment（段号，如 12 或 12-1）；实际 segment=${String(args?.segment ?? args?.index ?? "")}`;
      await logEvent(ctx.jobId, { type: "call_media", kind, ok: false, error });
      return fail(kind, {}, error);
    }
    const tier = String(args?.tier || "").toLowerCase() === "draft" ? "draft" : "final";
    const onlyShot = Number(args?.shot) || 0;
    // 本出片属于哪个后台任务（工序内部经 stepRunner 透传；手动单步没有就留空）——用于把实际节点写进任务 meta。
    const taskId = String(args?.taskId || "");
    const run = async () => {
      // 逐镜出片（用户 2026-10-24 定）：有镜头表就逐镜出、再拼成段；没有镜头表才按整段出。
      //   单镜重抽（args.shot）只重出那一镜，再把所有镜头重新拼成段。
      //   为什么用动态 import：shotRender 反过来要用 runVideo，静态 import 会成环。
      if (args?.submitOnly !== true) {
        const { renderSegmentByShots } = await import("./shotRender.js");
        const shotOut = await renderSegmentByShots({
          jobId: ctx.jobId, segment, settings: ctx.settings, signal: ctx.signal, tier, onlyShot, taskId,
        }).catch((error) => ({ ok: false, skipped: false, error: `逐镜出片异常：${String(error?.message || error)}` }));
        if (shotOut?.ok && shotOut.skipped !== true) return shotOut;
        if (shotOut && shotOut.skipped !== true && shotOut.ok === false) {
          // 有镜头表但逐镜出片失败：**不悄悄回退整段**（那会让"单镜重抽"失效、也掩盖问题），如实报失败。
          await logEvent(ctx.jobId, { type: "call_media", kind: "video", segment, tier, phase: "shot-render-fail", error: String(shotOut.error || "") }).catch(() => {});
          return shotOut;
        }
      }
      return runVideo({ jobId: ctx.jobId, segment, settings: ctx.settings, signal: ctx.signal, tier, skipPrevis: args?.skipPrevis === true, taskId, promptSourceRel: promptRel(segment) });
    };
    // 首尾帧 FLF 路径**逐段串行**（下一段要用上一段尾帧）；3D 预演路线的段彼此独立 → 不加闸，按节点数并发。
    // **同一段同一档不许并发**（用户 2026-10-25）：总控、单步按钮、临时脚本撞上时如实拒绝，
    //   否则两份产物互相当"最新"，卡上就会出现两个版本（实测：18:43 脚本与服务器同时在跑）。
    const lock = await withStepLock(ctx.jobId, `media:video:${segment}:${tier}`, async () => {
      const isFlf = await fs.access(stateFile(ctx.jobId, `segments/${segment}/keyframes.md`)).then(() => true, () => false);
      if (!isFlf) return run();
      const release = await acquireFlfLane(ctx.jobId);
      try { return await run(); } finally { release(); }
    }, { label: `出片（第 ${segment} 段·${tier === "draft" ? "草稿" : "正片"}档）` });
    if (!lock.acquired) {
      await logEvent(ctx.jobId, { type: "call_media", kind: "video", segment, tier, phase: "busy", note: lock.error }).catch(() => {});
      return fail(kind, { segment, tier }, lock.error);
    }
    return lock.result;
  }
  const error = `未知 kind：${kind || "(空)"}（可选 image/video）`;
  await logEvent(ctx.jobId, { type: "call_media", kind, ok: false, error });
  return fail(kind, {}, error);
}
