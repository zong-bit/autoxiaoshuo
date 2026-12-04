// 媒体层**共享底层**（从 media.js 拆出，只为单文件不超行数；对外口径不变，media.js 原样再导出）。
// 这里放"出图 / 图生图 / 出片"三条链都要用的最底层工具：模板加载、随机种子、失败封装、
// 外部故障归类、排队/生成日志、按角色选节点、图片尺寸/步数解析、出图模板表与构建。
// 依赖只到 paths/settings/comfy/nodes/videoWorkflow/log，不依赖 media.js 与 mediaEdit.js（无循环）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { TEMPLATES_DIR } from "./paths.js";
import { logEvent } from "./log.js";
import { clientForNode, reserveNode } from "./comfy.js";
import { selectNode, listComputeNodes, roleLabel } from "./nodes.js";
import { pixelsForMegapixels, resolveQueueTimeoutMs } from "./settings.js";
import { resolveSeed } from "./videoWorkflow.js";

// 出图**生成**超时（图片非出片档，仍用这个常量）；出片两档的生成超时一律读设置
// generation.draft/final.timeoutMinutes（唯一口径：resolveTier().timeoutMinutes），排队超时读 generation.queueTimeoutMinutes。
export const IMAGE_TIMEOUT_MS = 40 * 60 * 1000;

// 模板目录（2026-12-03 开源化）：settings.generation.templatesDir 留空＝项目自带 v2/templates；
//   填了就用用户自己的目录（工作流可以完全换一套，只要节点结构符合构建器预期）。
export function resolveTemplatesDir(settings) {
  const custom = String(settings?.generation?.templatesDir || "").trim();
  return custom ? path.resolve(custom) : TEMPLATES_DIR;
}

export async function loadTemplate(file, settings = null) {
  return JSON.parse(await fs.readFile(path.join(resolveTemplatesDir(settings), file), "utf8"));
}
export const randomSeed = () => crypto.randomInt(1, 2 ** 48 - 1);

// 出图模板：旧仓库里道具单品图走的也是场景模板（见 server/lib/job/assets.js：type==="prop" ? "scene"），此口径沿用。
// widthNode/heightNode = 模板里决定基础生成尺寸（EmptyLatentImage 的 width/height）的常量节点；
// upscaleNodes = 放大链路节点；关闭放大时整条摘掉、改存 VAE 解码直出（节点 outputNodeNoUpscale），此时成图尺寸严格＝设定尺寸。
export const IMAGE_TEMPLATES = {
  character: {
    file: "image_role_sheet.json", promptNode: "309", outputNode: "404", seedNode: "307", negativeNode: "303", label: "角色定妆图",
    widthNode: "297", heightNode: "310",
    upscaleNodes: ["401", "402", "403", "404", "405", "406", "407"], outputNodeNoUpscale: "308",
  },
  scene: {
    file: "image_scene.json", promptNode: "115", outputNode: "353", seedNode: "121", negativeNode: "16", label: "场景底图",
    widthNode: "95", heightNode: "96",
    upscaleNodes: ["346", "348", "349", "350", "351", "353", "354"], outputNodeNoUpscale: "35",
  },
  prop: {
    file: "image_scene.json", promptNode: "115", outputNode: "353", seedNode: "121", negativeNode: "16", label: "道具单品图",
    widthNode: "95", heightNode: "96",
    upscaleNodes: ["346", "348", "349", "350", "351", "353", "354"], outputNodeNoUpscale: "35",
  },
  // 转场图（换场衔接的静帧参考图）：复用场景模板（一张空间/氛围静帧），条目来自 transitions.json，
  // 提示词取该条的 imagePrompt（由 transitions 子 agent 产出），落 transitions/<A→B>.png 并回写该条 image。
  transition: {
    file: "image_scene.json", promptNode: "115", outputNode: "353", seedNode: "121", negativeNode: "16", label: "转场图",
    widthNode: "95", heightNode: "96",
    upscaleNodes: ["346", "348", "349", "350", "351", "353", "354"], outputNodeNoUpscale: "35",
  },
  // 位置关系图（用户 2026-10-09：环境图可省，用位置关系图代替）：**挂场景表的附加图**（`scenes.json` 每条的 `layout`），
  // 揭示"这个空间里谁在哪、机位在哪一侧"的空间事实。复用场景模板出图，落 images/layout-<场景名>.png 并回写该条 `layout`。
  layout: {
    file: "image_scene.json", promptNode: "115", outputNode: "353", seedNode: "121", negativeNode: "16", label: "位置关系图",
    widthNode: "95", heightNode: "96",
    upscaleNodes: ["346", "348", "349", "350", "351", "353", "354"], outputNodeNoUpscale: "35",
  },
};

// 图片尺寸：v2 口径＝**倍率(megapixels)**；按 stored width/height 作「比例锚」换算出显式像素（取 32 的倍数）。
// 没有 megapixels（旧配置）→ 回退显式 width/height（像素覆盖）。
// 转场图 / 位置关系图都按**场景尺寸**走（它们就是一张空间静帧）。
export function resolveImageSize(settings, type) {
  const key = (type === "transition" || type === "layout") ? "scene" : type;
  const size = settings?.image?.sizes?.[key] || {};
  const anchorW = Number(size.width) > 0 ? Number(size.width) : 1920;
  const anchorH = Number(size.height) > 0 ? Number(size.height) : 1024;
  const mp = Number(size.megapixels);
  if (Number.isFinite(mp) && mp > 0) {
    const px = pixelsForMegapixels(mp, anchorW, anchorH);
    return { width: px.width, height: px.height, megapixels: Number(mp.toFixed(2)), anchor: `${anchorW}×${anchorH}` };
  }
  const w = Math.round(Number(size.width));
  const h = Math.round(Number(size.height));
  return {
    width: Number.isFinite(w) && w >= 64 ? w : 1920,
    height: Number.isFinite(h) && h >= 64 ? h : 1024,
    megapixels: Number(((anchorW * anchorH) / 1e6).toFixed(2)),
    anchor: "",
  };
}

// 生图步数（settings.image.steps → 模板 KSampler 的 steps；缺省回退 8＝模板角色图原值）。
export function resolveImageSteps(settings) {
  const s = Math.round(Number(settings?.image?.steps));
  return Number.isFinite(s) && s >= 1 ? s : 8;
}

export function fail(kind, extra, error) {
  return { ok: false, tool: "call_media", kind, ...extra, error, note: "失败如实回报：未生成任何占位产物" };
}

// —— 外部故障的**结构化归类**（唯一一份）——
// 口径：节点不可达 / 任务从队列消失 / 长时间零进度＝"外部环境故障"（不是内容/参数问题），
// 要作为**结构化事实**给总控，并在短时间内重复时如实停下升级（见 conductor.js）。
// 超时（排队/生成）**不归此类**：那是墙钟上限（settings 的 *timeoutMinutes）如实报出，不叫外部故障。
export const EXTERNAL_FAILURE_LABELS = { "node-unreachable": "节点不可达", "queue-lost": "任务从节点队列消失且无产出", "no-progress": "长时间零进度", "gpu-stall": "显卡功率过低判定卡死" };
export function classifyExternalFailure(error, message) {
  const text = String(message || "");
  const code = String(error?.code || "");
  if (code === "queue-lost" || /从节点队列消失/.test(text)) return "queue-lost";
  if (code === "gpu-stall" || /显卡功率.*卡死/.test(text)) return "gpu-stall";
  if (code === "no-progress" || /长时间零进度/.test(text)) return "no-progress";
  if (/^连不上 /.test(text) || /ECONNREFUSED|连接超时|地址无法解析|连接被重置/.test(text)) return "node-unreachable";
  return "";
}
export function externalFailureOf(error, message, node) {
  const kind = classifyExternalFailure(error, message);
  if (!kind) return null;
  return {
    kind, label: EXTERNAL_FAILURE_LABELS[kind] || kind,
    node: node ? { id: node.id, name: node.name, baseUrl: node.baseUrl } : null,
    message: String(message || ""),
  };
}
// 状态切换的**如实落日志**（排队 ≠ 生成）：进入队列 / 排队结束开始生成。唯一实现，出图/出片共用。
export async function logWaitPhase(jobId, base, p) {
  if (p?.phase === "pending") {
    await logEvent(jobId, { type: "call_media", ...base, phase: "queue", note: "已进入节点队列：排队中（排在它前面还有任务/前序任务未完成）", at: new Date().toISOString() });
  } else if (p?.phase === "running") {
    const queueMs = Number(p.queueMs) || 0;
    await logEvent(jobId, {
      type: "call_media", ...base, phase: "generating", queueMs, enteredQueue: Boolean(p.fromQueue),
      note: queueMs > 0 ? `排队结束、开始生成（排队 ${Math.round(queueMs / 60000)} 分钟）` : "排队结束、开始生成（未观测到排队，直接执行）",
    });
  }
}

// 按角色选节点（唯一实现见 nodes.js）；失败如实返回错误对象。
// **有节点还有排队余量就别等**（用户 2026-11-09：「两个 comfyui 都在出片时，每个节点至少还有一个任务在排队，
//   不要一个结束了才去准备另外一个」）：每台节点上限＝1 跑 + 1 排（nodes.js 的 queueDepthLimit）。
//   组里所有节点都到上限时，才等一小会儿（不无限等，避免把流水线拖死）；等不到按队列最短排进去。
const PICK_WAIT_MS = 120 * 1000;
const PICK_POLL_MS = 5000;
const pickSleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function pickNode(jobId, settings, role, extraLog = {}) {
  const waitable = role === "draft" || role === "final";
  const deadline = Date.now() + (waitable ? PICK_WAIT_MS : 0);
  let status = [];
  let picked = null;
  let waitedMs = 0;
  for (;;) {
    status = await listComputeNodes(settings, { probe: true, jobId }).catch(() => []);
    try {
      picked = await selectNode({ role, settings, status });
    } catch (error) {
      picked = { ok: false, error: `选节点异常：${String(error?.message || error)}` };
    }
    // **同机推理中 → 等它跑完再派**（不打断推理）：blocked 不是"没节点"，在 deadline 内继续等；
    //   等不到就按 blockedReason 如实失败（下一轮/下次调用再看，交接事实见 nodesFactText）。
    if (!picked?.ok && picked?.blocked === true && waitable && Date.now() < deadline) {
      await pickSleep(PICK_POLL_MS);
      waitedMs += PICK_POLL_MS;
      continue;
    }
    // 目标节点还有排队余量（spareSlots>0）→ 立刻提交，不必等它"空闲"。
    if (!picked?.ok || Number(picked.spareSlots) > 0) break;
    // 组里只有一台在线（或没有别的可等）→ 不等，直接排队。
    const onlineInRole = status.filter((n) => n.enabled !== false && n.online === true && Array.isArray(n.roles) && n.roles.includes(role));
    if (!waitable || onlineInRole.length <= 1 || Date.now() >= deadline) break;
    await pickSleep(PICK_POLL_MS);
    waitedMs += PICK_POLL_MS;
  }
  // **等到上限还没空出来**（本机 Blender 在渲 / 同机推理没完）→ 按 queueFull 交回：
  //   这是"算力此刻没空"，不是内容失败；上层按"稍后再试"处理，不把它记成失败（用户 2026-11-29）。
  //   以前这里会继续返回 blocked，由调用方当成一次出片失败，白扣失败次数。
  if (!picked?.ok && picked?.blocked === true) {
    picked = {
      ...picked,
      queueFull: true,
      error: `${picked.error || "算力暂不可派"}——GPU 还被 Blender / 推理占着，等它空出来再派（不算内容失败）`,
    };
  }
  const waitedNote = waitedMs > 0
    ? `（组内节点都排满了 1 跑 + 1 排，已等 ${Math.round(waitedMs / 1000)} 秒再提交）`
    : "";
  await logEvent(jobId, {
    type: "compute", phase: "select", role, roleLabel: roleLabel(role),
    ok: Boolean(picked?.ok), node: picked?.node ? { id: picked.node.id, name: picked.node.name, baseUrl: picked.node.baseUrl } : null,
    idle: picked?.idle ?? null, spareSlots: picked?.spareSlots ?? null, fallback: Boolean(picked?.fallback), waitedMs,
    note: `${String(picked?.note || picked?.error || "")}${waitedNote}`,
    nodes: status.map((n) => ({ id: n.id, name: n.name, baseUrl: n.baseUrl, roles: n.roles, online: n.online, queueLength: n.queueLength, enabled: n.enabled })),
    ...extraLog,
  });
  // **队列满就停手**（用户 2026-11-26：ComfyUI 半死时被硬塞 21 个排队，重启全丢）：
  //   目标节点已到硬上限（1 跑 + 1 排）→ 不再提交，如实回 queueFull；上层按"稍后再试"处理，
  //   **不记成内容失败**（见 handlingChain.recordMediaCall）。
  if (picked?.ok && picked.queueFull === true) {
    return {
      ok: false, queueFull: true, node: picked.node, candidates: picked.candidates,
      queueLength: picked.queueLength, queueLimit: picked.queueLimit,
      error: `${roleLabel(role)} 队列已满（「${picked.node?.name || "节点"}」运行+等待 ${picked.queueLength}/${picked.queueLimit}，每台上限＝1 跑 + 1 排）——不再往里塞任务，等它跑完再派`,
      note: "队列积压保护：不向已满的节点继续提交（避免一堆任务堆在死/半死的 ComfyUI 上）",
    };
  }
  return picked;
}

// 构建"某类图"的计算图（**出图 → 节点 的映射只在本函数**）：出图节点 → 模板 → 填节点 → 读回实际值。
// 与 buildVideoWorkflow 对称；runImage 用它构建提交图，验证脚本用它**构建后读回节点值**（零提交即可证明生效）。
// 返回：{ workflow, spec, outputNode, size, steps, stepsApplied, upscale, seed, sizeNote, prompt }
export function buildImageWorkflow({ workflow, type, prompt, settings }) {
  const spec = IMAGE_TEMPLATES[type];
  if (!spec) throw new Error(`未知出图类型：${type || "(空)"}（可选 character/scene/prop/transition/layout）`);
  const fixedSeed = resolveSeed(settings);
  workflow[spec.seedNode].inputs.seed = fixedSeed ?? randomSeed();
  if (fixedSeed !== null) {
    // 固定种子时，放大链路的 SeedVR2 也一并固定（否则每次放大结果仍会漂）
    for (const node of Object.values(workflow)) {
      if (node?.class_type === "SeedVR2VideoUpscaler" && node.inputs) node.inputs.seed = fixedSeed;
    }
  }
  const usedSeed = workflow[spec.seedNode].inputs.seed;
  workflow[spec.promptNode].inputs.prompt = prompt;
  if (spec.negativeNode && workflow[spec.negativeNode]?.inputs) workflow[spec.negativeNode].inputs.text = "";
  // —— 图片尺寸（**真传进模板**：EmptyLatentImage 的 width/height 常量节点）——
  const size = resolveImageSize(settings, type);
  workflow[spec.widthNode].inputs.value = size.width;
  workflow[spec.heightNode].inputs.value = size.height;
  // —— 生图步数（settings.image.steps → 模板 KSampler 的 steps 节点，**真接进去**）——
  const steps = resolveImageSteps(settings);
  workflow[spec.seedNode].inputs.steps = steps;
  // —— 是否启用放大（模板里的放大链路；关闭则整条摘掉、改存 VAE 解码直出）——
  const upscale = settings?.image?.upscale !== false;
  let outputNode = spec.outputNode;
  if (!upscale) {
    for (const nodeId of spec.upscaleNodes) delete workflow[nodeId];
    outputNode = spec.outputNodeNoUpscale;
  }
  // 出图放大＝**SeedVR2 超分**（角色模板 401→402 SeedVR2VideoUpscaler／场景模板 346→351），
  // 与出片的「潜空间放大」是**两回事**（后者只属视频正片档）——这里如实点出链路名，日志/面板据此区分。
  const sizeNote = upscale
    ? "SeedVR 放大已启用（参考图超分链路；像素尺寸不严格等于设定值，设定值控制基础生成尺寸）"
    : "SeedVR 放大已关闭，按设定尺寸直出（成图像素尺寸＝设定尺寸）";
  return { workflow, spec, outputNode, size, steps, stepsApplied: true, upscale, seed: usedSeed, sizeNote };
}
