// 媒体层**图生图／多图编辑（Qwen-Image-2.1）**（从 media.js 拆出，只为单文件不超行数；对外口径不变，
// media.js 原样再导出）。含：编辑图构建/执行、`edit` 目标解析与执行（落盘护栏/回写/追加引用）、
// 参考图解析（resolveRefImages）、出片前两道结构自检（编号对账 / 开场锚齐全）。
// 依赖到 mediaCore（共享底层）与 videoWorkflow（resolveSeed），不依赖 media.js（无循环）。
import fs from "node:fs/promises";
import path from "node:path";
import { stateFile, safeName, genImageRel, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, updateState } from "./state.js";
import { logEvent } from "./log.js";
import { clientForNode, reserveNode } from "./comfy.js";
import { TABLES, tableImage, isUserUploadRef } from "./tables.js";
import { resolveQueueTimeoutMs } from "./settings.js";
import { resolveSeed } from "./videoWorkflow.js";
import { guardSegmentWrite, readSegmentSnapshot } from "./segmentIdentity.js";
import {
  IMAGE_TIMEOUT_MS, loadTemplate, randomSeed, fail, externalFailureOf, logWaitPhase, pickNode, resolveImageSize,
} from "./mediaCore.js";

// ─────────────────────────── 图生图／多图编辑（Qwen-Image-2.1） ───────────────────────────
// 与「纯文字生图」是**两回事**：它的输入是**已有的图**——
//   · `images.image_1` ＝ **被编辑的底图**，其余（image_2..N）＝提供内容的素材；
//   · 输出尺寸**跟随 image_1**，由 `resolution` 控制（TextEncodeQwenImage21 输出的 latent 就是 image_1 的尺寸，
//     官方说明：直接用别处的 latent 会因为尺寸不一致而让编辑漂移）。
// 一套模板覆盖三种用途（**同一模型，只是 prompt 与参考图不同**）：
//   · 场景**扩展**（同场景更大视野）；
//   · 每段**初始帧**（含起始动作）；
//   · 每段**分镜图**（一镜一张）。
const EDIT_TEMPLATE = "image_qwen_edit.json";
// 注入点（**只在本文件**）：4＝TextEncodeQwenImage21（prompt/resolution/参考图），5＝KSampler（seed/steps），7＝SaveImage。
const EDIT_NODES = { encode: "4", sampler: "5", output: "7", refPrefix: "images.image_", maxRefs: 10 };
export const EDIT_MAX_REFS = EDIT_NODES.maxRefs;

// 「反推＋出图」模板（用户 2026-10-15 定稿，来源＝他 ComfyUI 里跑通的 qwen2.1多图编辑-一体版）：
//   **提示词不手写**——只给人写的一句短指令（user_prompt）＋图片，交给 MultiImageCaptionEdit 按 `rule`
//   用 VLM 把它扩写成真正的 I2I 提示词（template 里 `prompt` 留空＝走反推）。
// 为什么必须走它（真事故 2026-10-15）：手写的"规则条款式"提示词压不住扩散模型，构图/机位照样漂；
//   而这条 rule 里写死了"以某张为画布 ⇒ 画布的机位/构图/未指定内容保持不变"，是按模型脾气写的。
const CAPTION_TEMPLATE = "image_qwen_edit_caption.json";
const CAPTION_NODES = { caption: "4", sampler: "5", output: "7", refPrefix: "images.image_", maxRefs: 10 };

// 编辑步数：Qwen-Image-2.1 默认走 40 步（模板原值）；设置里给了 image.editSteps 就用它。
function resolveEditSteps(settings) {
  const s = Math.round(Number(settings?.image?.editSteps));
  return Number.isFinite(s) && s >= 1 ? s : 40;
}

// 取「反推出来的提示词」（反推模板里用 PreviewAny 把 STRING 输出挂出来 ⇒ history 的 outputs 里那条带 text）。
// 纯结构取值、不解读内容；取不到就空串（如实），绝不自造一条"应该是这样"的词。
function pickCaption(outputs) {
  for (const value of Object.values(outputs || {})) {
    if (Array.isArray(value?.text) && value.text.length) return String(value.text[0] ?? "");
    if (typeof value?.text === "string" && value.text) return value.text;
  }
  return "";
}

// 出图尺寸（**唯一实现**）：resolution 是「参考图被缩放到约 resolution×resolution」的单一数字（见节点 schema），
// 按设置的倍率换算。两个模板（手写提示词 / 反推）共用。
function resolveEditResolution(settings) {
  const size = resolveImageSize(settings, "scene");
  const mp = Number(size.megapixels) > 0 ? Number(size.megapixels) : (size.width * size.height) / 1e6;
  return Math.max(32, Math.round(Math.sqrt(mp * 1e6) / 32) * 32);
}

// 参考图注入（**唯一实现**）：第 1 张＝底图，顺序即 image_1..N（两个模板共用）。
function injectRefUploads(workflow, targetNodeId, refUploads) {
  (Array.isArray(refUploads) ? refUploads : []).slice(0, EDIT_MAX_REFS).forEach((upload, index) => {
    const nodeId = String(9000 + index);
    workflow[nodeId] = { inputs: { image: upload.filename }, class_type: "LoadImage", _meta: { title: `参考图 ${index + 1}：${upload.label || ""}` } };
    workflow[targetNodeId].inputs[`${EDIT_NODES.refPrefix}${index + 1}`] = [nodeId, 0];
  });
}

// 构建编辑图（**注入点只在本函数**）；refUploads＝已上传到 ComfyUI 的 {filename,label}，
// **顺序即 image_1..N（第 1 张＝底图）**。与 buildVideoWorkflow 的参考图注入同一套做法。
export function buildEditWorkflow({ workflow, prompt, refUploads, settings }) {
  workflow[EDIT_NODES.encode].inputs.prompt = String(prompt || "");
  const resolution = resolveEditResolution(settings);
  workflow[EDIT_NODES.encode].inputs.resolution = resolution;
  const fixedSeed = resolveSeed(settings);
  workflow[EDIT_NODES.sampler].inputs.seed = fixedSeed ?? randomSeed();
  workflow[EDIT_NODES.sampler].inputs.steps = resolveEditSteps(settings);
  const usedSeed = workflow[EDIT_NODES.sampler].inputs.seed;
  injectRefUploads(workflow, EDIT_NODES.encode, refUploads);
  return { workflow, outputNode: EDIT_NODES.output, resolution, steps: workflow[EDIT_NODES.sampler].inputs.steps, seed: usedSeed };
}

// 构建「反推＋出图」编辑图：userPrompt＝**给人写的一句短指令**（不是出图提示词）；出图提示词由节点反推出来。
export function buildCaptionEditWorkflow({ workflow, userPrompt, refUploads, settings }) {
  const node = workflow[CAPTION_NODES.caption];
  node.inputs.prompt = "";                       // 留空＝自动反推（填了就用填的，跳过反推）
  node.inputs.user_prompt = String(userPrompt || "");
  const resolution = resolveEditResolution(settings);
  node.inputs.resolution = resolution;
  const fixedSeed = resolveSeed(settings);
  workflow[CAPTION_NODES.sampler].inputs.seed = fixedSeed ?? randomSeed();
  workflow[CAPTION_NODES.sampler].inputs.steps = resolveEditSteps(settings);
  const usedSeed = workflow[CAPTION_NODES.sampler].inputs.seed;
  injectRefUploads(workflow, CAPTION_NODES.caption, refUploads);
  return { workflow, outputNode: CAPTION_NODES.output, resolution, steps: workflow[CAPTION_NODES.sampler].inputs.steps, seed: usedSeed };
}

// 跑一次编辑图：上传参考图 → 注入 → 提交 → 下载 → 落盘到 outRel（本任务目录内相对路径）。
// refs 每项：{ rel | abs, label }——rel 相对本任务目录（如 images/scene-市场口.png、uploads/雾港街道.png）。
// 程序只做结构（上传/注入/排队/下载/落盘）；**提示词与参考图清单由 agent 产物给出**。
// mode（默认 "encode"）："encode"＝prompt 就是出图提示词；"caption"＝prompt 是**给人写的一句短指令**，
//   交给 MultiImageCaptionEdit 按 rule 反推/扩写成出图提示词（用户 2026-10-15 定稿的那条路）。
export async function runEdit({ jobId, outRel, prompt, refs, settings, signal = null, mode = "encode" }) {
  const startedAt = Date.now();
  const useCaption = String(mode || "encode") === "caption";
  const template = useCaption ? CAPTION_TEMPLATE : EDIT_TEMPLATE;
  const out = String(outRel || "").trim().replace(/\\/g, "/");
  if (!out) return fail("image", { type: "edit" }, "runEdit 需要 outRel（产物落盘路径）");
  const text = String(prompt || "").trim();
  if (!text) return fail("image", { type: "edit", file: out }, useCaption ? "「edit」没有反推指令（user_prompt）；程序不代写指令、不生成占位图" : "「edit」没有编辑指令（prompt）；程序不代写指令、不生成占位图");
  const list = (Array.isArray(refs) ? refs : []).filter((r) => r && (r.abs || r.rel));
  if (!list.length) return fail("image", { type: "edit", file: out }, "「edit」至少需要 1 张参考图（第 1 张＝被编辑的底图）");

  const absOut = stateFile(jobId, out);
  await fs.mkdir(path.dirname(absOut), { recursive: true });

  // —— 选算力节点（唯一实现在 nodes.js）；选点紧挨着占位（同一批并发才不会全挤同一台）——
  const picked = await pickNode(jobId, settings, "image", { imageType: "edit", name: out });
  if (!picked?.ok) {
    const message = picked?.error || "没有可用的出图节点";
    const externalFailure = externalFailureOf(null, message, null);
    const queueExtra = picked?.queueFull ? { queueFull: true } : {};
    await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: out, phase: picked?.queueFull ? "queue-full" : "fail", error: message, externalFailure, ...queueExtra, elapsedMs: Date.now() - startedAt });
    return fail("image", { type: "edit", file: out, ...(externalFailure ? { externalFailure } : {}), ...queueExtra }, message);
  }
  const node = picked.node;
  const nodeNote = String(picked.note || "");
  const client = clientForNode(node, { timeoutMs: 30000 });
  const queueTimeoutMs = resolveQueueTimeoutMs(settings);
  const phaseBase = { kind: "image", imageType: "edit", name: out, nodeId: node.id, nodeName: node.name };

  let promptId = "";
  let waitTiming = null;
  let built = null;
  let caption = "";
  // 同轮占位：选完点先占住这台，后面的并发调用选点时会避开它（跑完/失败都在 finally 释放）。
  const releaseNode = reserveNode(node.baseUrl);
  try {
    const uploads = [];
    for (let i = 0; i < Math.min(list.length, EDIT_MAX_REFS); i += 1) {
      const r = list[i];
      const abs = r.abs || stateFile(jobId, String(r.rel).replace(/\\/g, "/"));
      const ext = path.extname(abs) || ".png";
      const up = await client.uploadImageFile(abs, `v2edit_${safeName(jobId, "job")}_${startedAt}_${i}${ext}`, "input");
      uploads.push({ ...up, label: String(r.label || r.name || "") });
    }
    built = useCaption
      ? buildCaptionEditWorkflow({ workflow: await loadTemplate(CAPTION_TEMPLATE, settings), userPrompt: text, refUploads: uploads, settings })
      : buildEditWorkflow({ workflow: await loadTemplate(EDIT_TEMPLATE, settings), prompt: text, refUploads: uploads, settings });
    const run = await client.runExclusive(async () => {
      const id = await client.submit(built.workflow);
      const waited = await client.waitForHistory(id, {
        signal, timeoutMs: IMAGE_TIMEOUT_MS, queueTimeoutMs,
        onPhase: (p) => { void logWaitPhase(jobId, phaseBase, p); },
      });
      const images = client.findImages(waited.entry.outputs);
      const file = images.find((item) => item.nodeId === built.outputNode) || images[0];
      if (!file) throw new Error("编辑图工作流没有返回图片");
      await client.download(file, absOut);
      return { id, timing: waited.timing, caption: useCaption ? pickCaption(waited.entry.outputs) : "" };
    }, { jobId });
    promptId = run.id;
    waitTiming = run.timing;
    caption = run.caption;
  } catch (error) {
    const message = String(error?.message || error);
    const externalFailure = externalFailureOf(error, message, node);
    await logEvent(jobId, {
      type: "call_media", kind: "image", imageType: "edit", name: out, phase: "fail",
      baseUrl: node.baseUrl, nodeId: node.id, nodeName: node.name, nodeNote,
      refs: list.map((r) => r.rel || r.abs), error: message, failureCode: String(error?.code || ""),
      timing: error?.timing || null, externalFailure, elapsedMs: Date.now() - startedAt,
    });
    return fail("image", { type: "edit", file: out, nodeId: node.id, nodeName: node.name, nodeNote, ...(externalFailure ? { externalFailure } : {}) }, message);
  } finally {
    releaseNode();
  }

  const stat = await fs.stat(absOut);
  const elapsedMs = Date.now() - startedAt;
  const done = {
    type: "call_media", kind: "image", imageType: "edit", name: out, phase: "done",
    baseUrl: node.baseUrl, nodeId: node.id, nodeName: node.name, nodeNote, template, mode: useCaption ? "caption" : "encode", promptId,
    file: out, bytes: stat.size, refs: list.map((r) => r.rel || r.abs), prompt: text,
    // 反推模式下**实际出图用的那一段词**（由节点反推出来的）——不记它，事后没人能核"到底拿什么词出的图"。
    ...(caption ? { caption } : {}),
    resolution: built.resolution, steps: built.steps, seed: built.seed, outputNode: built.outputNode,
    queueMs: waitTiming?.queueMs ?? 0, generationMs: waitTiming?.generationMs ?? 0, totalMs: waitTiming?.totalMs ?? elapsedMs,
    elapsedMs,
  };
  await logEvent(jobId, done);
  return { ok: true, tool: "call_media", kind: "image", type: "edit", label: "编辑图", file: out, path: absOut, bytes: stat.size, template, mode: useCaption ? "caption" : "encode", promptId, nodeId: node.id, nodeName: node.name, refs: done.refs, prompt: text, ...(caption ? { caption } : {}), resolution: built.resolution, steps: built.steps, seed: built.seed, outputNode: built.outputNode, queueMs: done.queueMs, generationMs: done.generationMs, elapsedMs };
}

// —— 「edit」目标解析（**结构，唯一实现**）：key = `scene:<场景名>` | `frame:<段号>` | `storyboard:<段号>[:<第几张>]` ——
// 提示词与参考图**全部来自 agent 产物**（程序不代写、不代挑内容）：
//   · scene  → 读 scenes.json 该条：`image.editPrompt`（编辑指令）＋ `image.anchor`（锚图，本任务目录相对路径）；
//              **不许回退到「起始场景图」**（跨场景拿实拍图当画布会把别处实物要素搬过来；新场景走纯文字生图）。
//   · frame  → 读 `segments/<n>/frame.json`：{ prompt, refs:[{rel,label}] }（prompt 必须含**起始动作**）。
//   · storyboard → 读 `segments/<n>/storyboard.json`，两种形状都认：
//              ① `{prompt, refs}`＝单张（兼容旧形状，落 storyboard.png）；
//              ② `{storyboards:[{prompt, refs, shots}]}`＝**逐镜多张**（一镜一张，落 storyboard-<k>.png）。
// 落盘：scene → images/scene-<名>.png（并回写 scenes.json 的 image.file）；frame/storyboard → 段目录。
// 导出供结构自检直接调（不真跑 GPU）：验证脚本用它断"逐镜多张"的取张与落盘路径。
export async function resolveEditTarget(jobId, key) {
  const m = String(key || "").trim().match(/^(scene|frame|storyboard)\s*[:：]\s*(.+)$/);
  if (!m) return { ok: false, error: `edit 目标要写成 scene:<场景名> / frame:<段号> / storyboard:<段号>[:<第几张>]；实际「${key || "(空)"}」` };
  const kind = m[1];
  const arg = m[2].trim();
  if (kind === "scene") {
    const res = await readState(jobId, "scenes.json");
    if (!res.ok) return { ok: false, error: `读不到 scenes.json：${res.error}` };
    const list = Array.isArray(res.data?.scenes) ? res.data.scenes : [];
    const entry = list.find((x) => String(x?.name || "").trim() === arg);
    if (!entry) return { ok: false, error: `scenes.json 里没有名为「${arg}」的场景` };
    const prompt = String(entry?.image?.editPrompt || "").trim();
    if (!prompt) return { ok: false, error: `场景「${arg}」没有 image.editPrompt（编辑指令由 scenes 子 agent 产出；程序不代写）` };
    const refs = [];
    const anchor = String(entry?.image?.anchor || "").trim();
    // **不许回退到「起始场景图」**（2026-10-10 定）：跨场景拿别处实拍图当画布，会把那张图里的实物要素原样搬过来
    //（实测 job-e8d133：「巷子」以「电子悬赏屏」照片为锚 → 巷子里长出市集挂肉摊；风格词压不住底图像素）。
    // 所以 `scene:` 编辑**只用于同一空间的扩展**，必须显式给 anchor；新场景走纯文字生图（runImage），不走这里。
    if (anchor) refs.push({ rel: anchor, label: `${arg}（锚图）` });
    if (!refs.length) return { ok: false, error: `场景「${arg}」没有 image.anchor：同空间扩展必须显式给锚图；新场景请走纯文字生图（call_media kind=image type=scene），不要拿别处实拍图当画布` };
    return {
      ok: true, kind, prompt, refs,
      outRel: genImageRel("scene", arg),
      writeback: { file: "scenes.json", listKey: "scenes", name: arg },
    };
  }
  // 段号可带「第几张」：`storyboard:<段号>`＝第 1 张；`storyboard:<段号>:<k>`＝该段第 k 张分镜。
  // 一张＝一个视角（一镜一张）；同一视角在段内复用时 enrich 只在 `shots` 里多写一个镜号，**不重复出图**。
  const parts = arg.split(/[:：]/).map((x) => x.trim());
  const n = parseSegIndex(parts[0]);
  const k = parts.length > 1 ? Number(parts[1]) : 1;
  if (!isSegIndex(n)) return { ok: false, error: `edit ${kind} 的段号要存在（如 12 / 12-1）；实际「${arg}」` };
  if (!Number.isInteger(k) || k < 1) return { ok: false, error: `edit ${kind} 的「第几张」要是 ≥1 的整数；实际「${arg}」` };
  const planFile = kind === "frame" ? `segments/${n}/frame.json` : `segments/${n}/storyboard.json`;
  const res = await readState(jobId, planFile);
  if (!res.ok) return { ok: false, error: `读不到 ${planFile}：${res.error}（这份由 enrich 子 agent 产出）` };
  // 两种形状都认：① 旧形状＝单张 `{prompt, refs}`；② 逐镜多张 `{storyboards:[{prompt, refs, shots}]}`。
  const multi = kind === "storyboard" && Array.isArray(res.data?.storyboards);
  const plan = multi ? (res.data.storyboards[k - 1] || null) : (k === 1 ? res.data : null);
  if (!plan) {
    const total = multi ? res.data.storyboards.length : 1;
    return { ok: false, error: `${planFile} 里没有第 ${k} 张${kind === "frame" ? "初始帧" : "分镜"}（共 ${total} 张）` };
  }
  const prompt = String(plan?.prompt || "").trim();
  if (!prompt) return { ok: false, error: `${planFile} 第 ${k} 张没有 prompt` };
  // 参考图与 refs.json **同形状**（type/name 或 type:"file"/file），复用同一个解析器（用户图/场景底图/角色图/直接文件都走它）。
  const { resolved, missing } = await resolveRefImages(jobId, Array.isArray(plan?.refs) ? plan.refs : []);
  if (!resolved.length) {
    return { ok: false, error: `${planFile} 第 ${k} 张没有可用的 refs（第 1 张＝被编辑的底图）${missing.length ? `；缺失：${missing.map((m) => m.error).join("；")}` : ""}` };
  }
  const shots = Array.isArray(plan?.shots) ? plan.shots.map(Number).filter((x) => Number.isInteger(x) && x > 0) : [];
  return {
    ok: true, kind, segment: n, shotIndex: k, multi, shots, prompt, refs: resolved,
    outRel: kind === "frame" ? `segments/${n}/frame.png`
      : (multi ? `segments/${n}/storyboard-${k}.png` : `segments/${n}/storyboard.png`),
    writeback: null,
  };
}

// 跑一次「edit」目标：解析 → runEdit → 需要时回写。回写**只改 image.file/id 并标 edited**，不动 source（来源如实保留）。
export async function runEditTarget({ jobId, key, settings, signal = null, args = {} }) {
  const resolved = await resolveEditTarget(jobId, key);
  if (!resolved.ok) {
    await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: String(key || ""), ok: false, error: resolved.error });
    return fail("image", { type: "edit", name: String(key || "") }, resolved.error);
  }
  // 【重出护栏】frame.png 已存在＝这次是重出：frame.json 必须比它新（即真的改过 prompt）。
  //   实测 job-5ef031：总控嘴上说"先改 frame.json prompt 再重出"，实际只发了 call_media，
  //   frame.json 一个字没改 → 重抽必然还是同一张废图。这里直接拦掉，逼它先改。
  //   （确属"同一 prompt 再抽一次"时，显式传 force:true。）
  if (resolved.kind === "frame") {
    const pngStat = await fs.stat(stateFile(jobId, resolved.outRel)).catch(() => null);
    if (pngStat && args?.force !== true) {
      const planStat = await fs.stat(stateFile(jobId, `segments/${resolved.segment}/frame.json`)).catch(() => null);
      if (!planStat || planStat.mtimeMs <= pngStat.mtimeMs) {
        const error = `开场锚已存在（${resolved.outRel}），但 frame.json 自上次出图后没改过：重出前必须先改 prompt（确属同 prompt 重抽才显式传 force:true）`;
        await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: String(key || ""), phase: "guard", ok: false, error });
        return fail("image", { type: "edit", name: String(key || "") }, error);
      }
    }
  }
  // 【如实提示·不拦】用户已给开场锚时合成 frame/storyboard 会重复——只**如实提示**给导演，
  // 由它决定；**程序不再拒**（用户 2026-10-14：程序不许判"该不该合成"）。
  if (resolved.kind === "frame" || resolved.kind === "storyboard") {
    const dup = await checkOpeningFrameConflict(jobId, resolved.segment, resolved.kind);
    if (dup.warn) {
      await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: String(key || ""), segment: resolved.segment, phase: "opening-anchor-note", ok: true, warn: dup.warn, ignoredReason: String(args?.reason || "") || undefined });
    }
  }
  // 【落盘护栏】frame/storyboard 是**该段的产物**：生成前先取该段身份快照并核对"目标段 == 产物来源段"
  // （见 segmentIdentity.js）；对不上就**拒绝生成/落盘并如实返回失败**（不把别段内容画进本段）。
  let segSnap = null;
  if (isSegIndex(resolved.segment)) {
    const snap = await readSegmentSnapshot(jobId, resolved.segment);
    if (!snap.ok) {
      await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: String(key || ""), phase: "guard", ok: false, error: snap.error });
      return fail("image", { type: "edit", name: String(key || ""), segment: resolved.segment }, snap.error);
    }
    segSnap = snap.snapshot;
    const g = await guardSegmentWrite({ jobId, index: resolved.segment, expected: segSnap, logType: "call_media" });
    if (!g.ok) {
      await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: String(key || ""), phase: "guard", ok: false, error: g.error, from: g.from, to: g.to });
      return fail("image", { type: "edit", name: String(key || ""), segment: resolved.segment }, g.error);
    }
  }
  const out = await runEdit({ jobId, outRel: resolved.outRel, prompt: resolved.prompt, refs: resolved.refs, settings, signal });
  if (out.ok && resolved.writeback) {
    const wb = resolved.writeback;
    const writeback = await updateState(jobId, wb.file, (data) => {
      const list = Array.isArray(data?.[wb.listKey]) ? data[wb.listKey] : [];
      const i = list.findIndex((item) => String(item?.name ?? "").trim() === String(wb.name).trim());
      if (i >= 0) list[i].image = { ...(list[i].image || {}), id: `scene-${safeName(wb.name)}`, file: resolved.outRel, edited: true };
      return data;
    });
    out.writebackOk = Boolean(writeback.ok);
    out.writebackError = writeback.ok ? "" : String(writeback.error || "");
    if (!writeback.ok) {
      await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: wb.name, phase: "writeback-fail", error: `图已生成（${resolved.outRel}），但回写 ${wb.file} 失败：${writeback.error || "未知"}` });
    }
  }
  // 初始帧 / 分镜图出完 → **追加**到本段 refs.json（type:"file"），让它随后作为参考图喂给出片。
  // 追加在**末尾**：不改已有参考图的编号，避免 prompt.h3.txt 里的 <Picture N> 对不号。
  // 分镜图口径（用户 2026-10-09 定）：**一镜一张**——每张＝一个视角，同视角复用不重复出图；
  // 逐张追加、按 k 排序（storyboard-1、storyboard-2…），提示词按追加后的编号引用即可。
  // 追加进本段 refs.json 的条目（**名字/用途由程序按结构拼**，不解读内容）：
  //   · frame      → 「初始帧」
  //   · storyboard → 「分镜图 k」（k＝第几张视角；`shots` 由 enrich 标注它用在第几镜，程序只搬运、不替 agent 配对）
  const appendSpec = resolved.kind === "frame"
    ? { name: "初始帧", usage: "本段开场构图与起始动作（合成图，作为参考图之一）" }
    : (resolved.kind === "storyboard"
      ? {
        name: resolved.multi ? `分镜图${resolved.shotIndex}` : "分镜图",
        usage: resolved.shots.length
          ? `本段分镜第 ${resolved.shotIndex} 张视角（用于第 ${resolved.shots.join("、")} 镜，一镜一张、同视角复用）；作为参考图喂给出片`
          : `本段分镜第 ${resolved.shotIndex} 张视角；作为参考图喂给出片`,
      }
      : null);
  if (out.ok && appendSpec && isSegIndex(resolved.segment)) {
    // 【落盘护栏】把产物**挂到某段** refs.json 前再核对一次（出图耗时长，期间该段可能已被重组/删除）：
    // 对不上就**不追加引用**并如实记日志（图已生成，但不冒充"已挂到本段"）。
    const g2 = await guardSegmentWrite({ jobId, index: resolved.segment, expected: segSnap || {}, logType: "call_media" });
    if (!g2.ok) {
      out.frameReferenced = false;
      out.refsGuardError = g2.error;
      await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: key, phase: "edit-ref-guard", ok: false, error: g2.error, from: g2.from, to: g2.to, note: `${appendSpec.name}已生成（${resolved.outRel}），但目标段身份/区间已变，未追加到 refs.json（如实拒绝）` });
      return out;
    }
    const relRefs = `segments/${resolved.segment}/refs.json`;
    const cur = await readState(jobId, relRefs);
    if (!cur.ok) {
      await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: key, phase: "edit-not-referenced", error: `${appendSpec.name}已生成（${resolved.outRel}），但 ${relRefs} 还不存在，未追加引用（等 enrich 产出 refs.json 后再追加）` });
    } else {
      const appended = { type: "file", file: resolved.outRel, name: appendSpec.name, usage: appendSpec.usage };
      const wb = await updateState(jobId, relRefs, (data) => {
        const refs = Array.isArray(data?.refs) ? data.refs : [];
        if (!refs.some((r) => String(r?.file || "").trim() === resolved.outRel)) refs.push(appended);
        return data;
      });
      out.refsFile = relRefs;
      out.frameReferenced = Boolean(wb.ok);
      if (!wb.ok) {
        await logEvent(jobId, { type: "call_media", kind: "image", imageType: "edit", name: key, phase: "edit-ref-fail", error: `${appendSpec.name}已生成，但追加到 ${relRefs} 失败：${wb.error || "未知"}` });
      }
    }
  }
  return out;
}

// ───────────────────────────── 出片前结构自检 + 参考图解析 ─────────────────────────────
// 【结构自检·编号对账】提示词里的 `<Picture N>` 编号必须落在**实际可用参考图**（resolved）的张数内：
// N 超了张数 → 编号对不上任何一张图 → 喂错图/模型自编（串脸的根）。编号与张数是**结构**，程序查；
// 哪张图绑谁仍是内容（归 agent）。同一张被引用多次、中间有没引用的图，都不算错。
export function checkPictureNumbering(prompt, resolvedCount) {
  const nums = [...String(prompt || "").matchAll(/<Picture\s*(\d+)\s*>/g)].map((m) => Number(m[1]));
  const maxRef = nums.length ? Math.max(...nums) : 0;
  const issues = [];
  if (maxRef > resolvedCount) issues.push(`提示词引用到 <Picture ${maxRef}>，实际可用参考图只有 ${resolvedCount} 张（编号越界，编号与图对不上）`);
  return { ok: issues.length === 0, maxRef, count: resolvedCount, issues };
}

// ───────── 开场锚（第 1 段的"初始帧"）的**唯一口径**（用户 2026-10-13 定稿，别再散着判）─────────
// 「该有什么、不该有什么」只在这一个函数里判：
//   · 用户已给（refs.json 里有 `type:"file"` + `source:"user"` + `uploads/…` 的文件引用）→ mode="user"：
//       **不该有** `frame.json` / `frame.png`，**不许**合成（edit frame:1 一律拒）。
//   · 否则 → mode="synthesized"：`frame.json` 在就**必须有** `frame.png`（出片前置据此拦）。
//   · 都没有 → mode="missing"。
// 为什么必须收成一处（真事故 job-12921f，用户第三次报"又多合成了一张起始帧、还多出好几个女主"）：
//   以前两条检查**各判各的**——`checkOpeningFrameConflict` 说"用户给了就别合成"，`checkOpeningAnchor`
//   又说"有 frame.json 就必须有 frame.png" → **互相打架、死结**：总控既不能合成、又不能出片，
//   最后带 `reason` 走那条后门硬合成 → **把用户的起始帧当画布改** → 合成出好几个女主。
export async function openingAnchorState(jobId, n) {
  const num = parseSegIndex(n);
  const refsRes = await readState(jobId, `segments/${num}/refs.json`);
  const list = refsRes.ok && Array.isArray(refsRes.data?.refs) ? refsRes.data.refs : [];
  const userFiles = list.filter(isUserUploadRef);
  const plan = await readState(jobId, `segments/${num}/frame.json`);
  const hasFrameJson = plan.ok === true;
  const hasFramePng = await fs.access(stateFile(jobId, `segments/${num}/frame.png`)).then(() => true).catch(() => false);
  const mode = userFiles.length ? "user" : ((hasFrameJson || hasFramePng) ? "synthesized" : "missing");
  return {
    mode,
    userFiles: userFiles.map((r) => String(r.file).trim()),
    userFile: userFiles.length ? String(userFiles[0].file).trim() : "",
    hasFrameJson, hasFramePng,
  };
}

// 【如实报告·**不再拦**】该段若有开场锚**方案**（frame.json / storyboard.json）但对应的**图**没落盘，
// 就把"缺哪张"如实报出来——**但不拦出片**：要不要先补开场锚、还是就这么出，是**导演（总控）的决定**
// （用户 2026-10-14 明确：程序不许判"素材够不够"，否则导演改不动、跟模型对话也白搭）。
export async function checkOpeningAnchor(jobId, n) {
  const issues = [];
  const anchor = await openingAnchorState(jobId, n);
  if (anchor.mode !== "user" && anchor.hasFrameJson && !anchor.hasFramePng) {
    issues.push("有开场锚方案 segments/" + n + "/frame.json，但 frame.png 不存在（开场锚没出图）");
  }
  const sbPlan = await readState(jobId, `segments/${n}/storyboard.json`);
  if (sbPlan.ok) {
    const multi = Array.isArray(sbPlan.data?.storyboards);
    const total = multi ? sbPlan.data.storyboards.length : 1;
    for (let k = 1; k <= total; k++) {
      const rel = multi ? `segments/${n}/storyboard-${k}.png` : `segments/${n}/storyboard.png`;
      try { await fs.access(stateFile(jobId, rel)); }
      catch { issues.push(`有分镜方案第 ${k}/${total} 张，但 ${rel} 不存在（分镜图没出图）`); }
    }
  }
  return { ok: true, issues };
}

// 【如实提示·**不再拦**】第 1 段已引用用户提供的文件图（典型＝本章起始帧/上一章尾帧）时，
// 再合成 `frame:1` / `storyboard:1` 很可能变成"第二张开场锚"或把用户那张改坏。
// **但"要不要合成"是导演（总控）的决定，程序不判**（用户 2026-10-14 明确：
//   「不能出现用程序判断到底有没有素材、以及应不应该合成素材，不然我还跟模型沟通个什么劲？
//     我给模型说'你不用合成了、你缺少女主那张图'，结果程序那里改不动——导演改不动，那导演就是假的」）。
// 所以这里只**如实回报一条提示**（ok 恒为 true），由总控据此自己决定；要合成照样让它合成。
export async function checkOpeningFrameConflict(jobId, n, kind = "") {
  if (Number(n) !== 1) return { ok: true };
  const st = await openingAnchorState(jobId, n);
  if (!st.userFiles.length) return { ok: true };
  const files = st.userFiles.join("、");
  const what = String(kind) === "storyboard" ? "镜头参考图（第 1 张＝本段开场锚）" : "初始帧 `frame`";
  return {
    ok: true,
    files: st.userFiles,
    warn: `提示（不拦）：第 1 段的 refs.json 里已有**用户提供的文件图**：${files}——通常它就是本段开场锚。`
      + `若它已经是开场锚，再合成 ${what} 会变成**两张起始帧**、或把用户那张当画布改坏。`
      + `**要不要合成由你（导演）决定**：要直接用用户那张就什么都别做；确要合成也可以照合成。`,
  };
}

// 参考图解析（**唯一实现**）：把段产物里的参考图清单（四张表引用 / 直接文件引用）解析成"实际可用的图"。
// 出片（runVideo）与编辑图（resolveEditTarget）共用。返回 { resolved, missing, skipped }。
export async function resolveRefImages(jobId, refs) {
  const resolved = [];
  const missing = [];
  const skipped = [];
  for (const ref of refs || []) {
    // 直接给文件的参考图（如该段**初始帧** segments/<n>/frame.png）：type:"file" + file（任务目录相对）。
    // 为什么需要它：初始帧是**程序/编辑模型产出的一张图**，不挂三张表里任何条目，但它要作为参考图喂给出片。
    if (String(ref?.type || "").trim() === "file") {
      const rel = String(ref?.file || "").trim();
      if (!rel) { missing.push({ ...ref, error: "file 型参考图缺 file（任务目录相对路径）" }); continue; }
      const abs = stateFile(jobId, rel);
      try {
        await fs.access(abs);
      } catch {
        missing.push({ ...ref, error: `参考图文件不存在：${rel}` });
        continue;
      }
      resolved.push({ ...ref, imageId: "", file: rel, abs });
      continue;
    }
    const table = TABLES[ref?.type];
    if (!table) { missing.push({ ...ref, error: `未知 type：${ref?.type}` }); continue; }
    const res = await readState(jobId, table.file);
    const list = res.ok && Array.isArray(res.data?.[table.key]) ? res.data[table.key] : [];
    const rawName = String(ref?.name ?? "").trim();
    // 精确名优先；找不到再按表里声明的**别名**（aliases）匹配——旧 refs.json 里可能留着别名写法，
    //   程序不因此把整段出片判死（用户 2026-11-12：角色名写法不一致 → 图片被剔掉）。
    let entry = list.find((item) => String(item?.name ?? "").trim() === rawName);
    if (!entry && rawName) {
      entry = list.find((item) => (Array.isArray(item?.aliases) ? item.aliases : [])
        .some((a) => String(a ?? "").trim() === rawName));
    }
    if (!entry) { missing.push({ ...ref, error: `表 ${table.file} 里没有「${ref?.name}」` }); continue; }
    // **无实体角色（voiceOnly）**：它本来就不出参考图（声线由 ref_audios 承载）——这是**明确的结构标记**，
    // 不是"引用对不上"。所以**跳过它并如实记日志**，不让整段出片因此失败（真事故 job-2e8e6a 段6：
    // refs 里混进观澜 → `image.file` 为空 → 整段出片失败 → 总控查因空转到熔断）。
    if (table.key === "characters" && entry.voiceOnly === true) {
      skipped.push({ name: String(ref?.name || ""), type: String(ref?.type || ""), reason: "无实体角色（voiceOnly）：仅声音出场、不出参考图（声线由参考音频承载）" });
      continue;
    }
    // 图从"这条目在该 type 下对应的那一格"取（**唯一口径** tableImage）：普通＝image；位置关系图＝layout。
    const image = tableImage(entry, table) || {};
    const rel = String(image.file || "").trim();
    if (!rel) {
      // **道具没有参考图 = 正常**（2026-10-18：矮凳 image.id 非空但 file 为空，程序曾把它当"引用对不上"，
      //   导致第 1 段出片被卡 6 次）。道具按文字描述画即可，跳过并如实记日志，**不阻断出片**。
      if (String(ref?.type || "") === "prop") {
        skipped.push({ name: String(ref?.name || ""), type: "prop", reason: "道具没有参考图文件（按文字描述出片，不占图片编号）" });
        continue;
      }
      missing.push({ ...ref, error: `「${ref.name}」没有已生成的参考图（${table.imageKey || "image"}.file 为空）` });
      continue;
    }
    const abs = stateFile(jobId, rel);
    try {
      await fs.access(abs);
    } catch {
      missing.push({ ...ref, error: `参考图文件不存在：${rel}` });
      continue;
    }
    resolved.push({ ...ref, imageId: image.id || "", file: rel, abs });
  }
  return { resolved, missing, skipped };
}
