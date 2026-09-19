import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { ComfyClient } from "./comfy.js";
import { DATA_DIR } from "./settings.js";
import { gpuGroupForUrl, gpuQueueStats, withGpuQueue } from "./gpuQueue.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES = {
  character: {
    file: "image_role_sheet.json",
    promptNode: "309",
    outputNode: "404",
    seedNode: "307",
    // 负面提示词节点：模板里本来是 ConditioningZeroOut（等于没有负面），
    // 已换成 CLIPTextEncode，由 buildNegativePrompt 填合规红线＋风格禁区
    negativeNode: "303",
    label: "角色多角度",
  },
  scene: {
    file: "image_scene.json",
    promptNode: "115",
    outputNode: "353",
    seedNode: "121",
    negativeNode: "16",
    label: "场景",
  },
  tailFix: {
    file: "image_tail_fix.json",
    promptNode: "548",
    inputNode: "374",
    outputNode: "552",
    seedNode: "371",
    label: "尾帧修复",
  },
  openingFrame: {
    file: "image_opening_frame.json",
    promptNode: "548",
    inputNode: "374",
    outputNode: "552",
    seedNode: "371",
    refInputNodes: ["390", "391", "392", "393"],
    refImageKeys: ["image2", "image3", "image4", "image5"],
    instruction:
      "第1张参考图是叠加了彩色站位标记的场景底图：彩色圆圈、椭圆、长圆条、箭头是临时站位指示，不是画面内容。把每个站位标记替换成真人：标记所在位置即人物站位（标记压在哪个台面/家具上，人物就在那个台面/家具上），箭头方向即面朝方向，长圆条两端是躺姿人物的头脚方向、实心圆端是头部。场景原有的家具、门窗、招牌文字、光线与第1张图保持一致，场景里已有的其他物件（床上的躯体、杂物等）原样保留。成品图必须彻底清除所有叠加的彩色标记和箭头，输出干净的写实画面。后续参考图是人物长相、发型与服装的参考。",
    label: "开局首帧",
  },
};

const TAIL_FIX_PROMPT =
  "修复画面中所有不真实的细节、伪影、变形、模糊和异常光影，保持人物身份、服装、场景、道具、光线和构图完全一致，输出清晰自然的电影感图像。女性角色的皮肤颜色比预测的要白，且皮肤细腻没有斑点以及毛发。";

function randomSeed() {
  return crypto.randomInt(1, 2 ** 48 - 1);
}

async function loadTemplate(file) {
  const raw = await fs.readFile(path.join(__dirname, "..", "templates", file), "utf8");
  return JSON.parse(raw);
}

export function imageWorkflowBaseUrl(settings) {
  return (
    String(settings.imageComfyui?.baseUrl || "").trim() ||
    String(settings.comfyui?.baseUrl || "").trim() ||
    "http://127.0.0.1:8000"
  );
}

const IMAGE_NODE_KINDS = ["openingFrame", "character", "scene", "tailFix"];
const NODE_PROBE_TTL = 30 * 1000;
const nodeProbeCache = new Map();

// 角色表工作流的 type 是 "character"；早期配置写的是 "roleSheet"，这里归一避免旧数据把节点过滤掉
function normalizeImageNodeKind(kind) {
  return kind === "roleSheet" ? "character" : kind;
}

function imageNodesFor(settings, type) {
  const list = [
    {
      id: "primary",
      name: "主图片机",
      baseUrl: imageWorkflowBaseUrl(settings),
      enabled: true,
      kinds: [],
    },
    ...(settings.imageComfyui?.nodes || []),
  ];
  return list
    .filter((node) => node && node.enabled !== false && String(node.baseUrl || "").trim())
    .filter((node) => {
      const kinds = Array.isArray(node.kinds)
        ? node.kinds.map(normalizeImageNodeKind).filter((kind) => IMAGE_NODE_KINDS.includes(kind))
        : [];
      return !kinds.length || kinds.includes(type);
    })
    .map((node) => ({ ...node, baseUrl: String(node.baseUrl).trim().replace(/\/+$/, "") }));
}

async function probeImageNode(baseUrl) {
  const cached = nodeProbeCache.get(baseUrl);
  if (cached && Date.now() - cached.at < NODE_PROBE_TTL) return cached;
  const entry = { at: Date.now(), ok: false, queueDepth: Infinity };
  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 4000);
    const res = await fetch(`${baseUrl}/queue`, { signal: controller.signal });
    clearTimeout(timer);
    if (res.ok) {
      const queue = await res.json();
      entry.queueDepth =
        (Array.isArray(queue.queue_running) ? queue.queue_running.length : 0) +
        (Array.isArray(queue.queue_pending) ? queue.queue_pending.length : 0);
      entry.ok = true;
    }
  } catch {
    // node unreachable this round
  }
  nodeProbeCache.set(baseUrl, entry);
  return entry;
}

// 本进程 GPU 队列里该节点主机上排队/执行中的任务数：探测 ComfyUI 的 /queue 看不到刚提交还没落地的本地排队，
// 不叠加这一项的话，并发提交的多个任务会在探测缓存（30s）内都看到"两台都空闲"，永远选列表第一个节点
function localPendingFor(baseUrl) {
  const group = gpuGroupForUrl(baseUrl);
  let pending = 0;
  for (const entry of gpuQueueStats()) {
    if (entry.group !== group) continue;
    pending += entry.queued.length + (entry.running ? 1 : 0);
  }
  return pending;
}

// 多图片机并发调度：健康探测（30s 缓存）+ 本地排队 + 选综合队列最浅的节点；全部不可达直接报错。
// 单节点也要探活（此前 `nodes.length === 1` 直接返回，跳过了探测）：实测 3080 节点的地址
// 因 Tailscale IP 漂移写错后，两个出图候选全不可达，退回主地址提交 → 13 张资产图每张白等
// 15 分钟超时（"ComfyUI 生成停滞（连续 15 分钟无进度且不在队列中）"），近 3 小时算力空转。
// 资产出图失败上游本来就按"沿用现有参考图"继续，所以快速失败不丢东西，只是把 15 分钟变成 1 秒。
export async function pickImageNode(settings, type) {
  const nodes = imageNodesFor(settings, type);
  const probes = await Promise.all(nodes.map((node) => probeImageNode(node.baseUrl)));
  const depths = nodes.map((node, i) => probes[i].queueDepth + localPendingFor(node.baseUrl));
  let best = -1;
  for (let i = 0; i < nodes.length; i += 1) {
    if (!probes[i].ok) continue;
    if (best < 0 || depths[i] < depths[best]) best = i;
  }
  if (best >= 0) return nodes[best];
  throw new Error(
    `图片节点全部不可达：${nodes.map((node) => `${node.name || node.id}（${node.baseUrl}）`).join("、")}` +
      "——请检查设置里的图片节点地址（Tailscale IP 会漂移，建议填机器名）。",
  );
}

export async function pickImageNodeUrl(settings, type) {
  const node = await pickImageNode(settings, type);
  return node.baseUrl;
}

// 该任务类型可用的图片节点数（主图片机 + 已启用且 kinds 匹配的扩展节点），作为生成阶段的并发度
export function imageNodeCountFor(settings, type) {
  return imageNodesFor(settings, type).length;
}

// 仅供测试：清空节点探测缓存
export function resetImageNodeProbeCache() {
  nodeProbeCache.clear();
}

// 节点级模型文件替换：把工作流里加载器引用的权重文件名换成该节点机器上实际可用的版本
// （例如 fp8 权重在 Ampere 显卡上走模拟运算出噪声，本机需换全精度 bf16 文件）
export function applyModelReplacements(workflow, replacements) {
  if (!replacements || typeof replacements !== "object") return workflow;
  for (const node of Object.values(workflow)) {
    if (!node || typeof node !== "object" || !node.inputs) continue;
    for (const [key, value] of Object.entries(node.inputs)) {
      if (typeof value === "string" && replacements[value]) {
        node.inputs[key] = replacements[value];
      }
    }
  }
  return workflow;
}

// 展示类节点（只负责把上游结果显示出来，不产出图像/视频）：ShowText|pysssss、PreviewAny 等。
// 只认这一小撮前缀，避免把真正出货的节点（SaveImage/PreviewImage 等）误判成"展示节点"跟着删掉。
const PREVIEW_ONLY_RE = /^(ShowText|ShowAny|PreviewAny|PreviewText|DisplayAny|DisplayText)/;

// 「✨提示词优化」支路必须**整条摘掉**（用户 2026-09-15 实测定稿：生图不是跳过那个提示词节点了吗，为什么还在引用）。
// 支路长这样：CR Prompt Text（我们写提示词的地方）→ PromptExpand（把提示词送外部 LLM 扩写成 500 词英文）
//   → ShowText / PreviewAny（展示）。
// 2026-09-13 改成"提示词完全自己拼"（见 imagePromptWriter.js）时，只是**不用它的输出**：节点仍留在工作流里，
// 而 ComfyUI 是从输出节点（ShowText/PreviewAny 都是 OUTPUT_NODE）反向收集依赖来执行的 —— 于是每次生图都白调
// 一次外部大模型（DeepSeek），用户回头看工作流也仍然"引用着我们的提示词"。
// 为什么是删节点而不是旁路（mode=4）：旁路只跳过执行，连线还在，看起来还是"在引用"。
// 展示下游要跟着摘：上游一没，它们就拿着悬空引用；只服务这条支路（全部内容来源都是被摘节点）才摘，
// 还从别的节点取内容的展示节点保留不动。
export function stripPromptExpandBranches(workflow) {
  if (!workflow || typeof workflow !== "object") return [];
  const victims = new Set();
  for (const [id, node] of Object.entries(workflow)) {
    if (String(node?.class_type || "") === "PromptExpand") victims.add(id);
  }
  if (!victims.size) return [];
  for (const [id, node] of Object.entries(workflow)) {
    if (victims.has(id)) continue;
    if (!PREVIEW_ONLY_RE.test(String(node?.class_type || ""))) continue;
    const refs = Object.values(node.inputs || {}).filter((value) => Array.isArray(value) && value.length);
    if (!refs.length) continue;
    if (refs.some((ref) => !victims.has(String(ref[0])))) continue;
    victims.add(id);
  }
  for (const id of victims) delete workflow[id];
  return [...victims];
}

function localMediaUrl(destination) {
  const parts = path.relative(DATA_DIR, destination).split(path.sep).map((part) => encodeURIComponent(part));
  return `/media/${parts.join("/")}`;
}

export async function runImageWorkflow(options) {
  const settings = options?.settings || {};
  const node = await pickImageNode(settings, options?.type);
  const group = gpuGroupForUrl(node.baseUrl);
  return await withGpuQueue(group, () => runImageWorkflowTask(options, node), {
    label: `图片合成·${options?.label || TEMPLATES[options?.type]?.label || options?.type || ""}`,
  });
}

async function runImageWorkflowTask(
  {
    type,
    prompt,
    negative = "",
    instruction = null,
    inputPath,
    refPaths = [],
    settings,
    label,
    onProgress,
    timeoutMs = 40 * 60 * 1000,
  },
  node,
) {
  const spec = TEMPLATES[type];
  if (!spec) throw new Error(`未知的生图工作流：${type}`);
  if (type !== "tailFix" && !String(prompt || "").trim()) {
    throw new Error("生图工作流需要提示词");
  }

  const workflow = await loadTemplate(spec.file);
  // 提示词完全由我们自己拼（见 imagePromptWriter.js）：模板里那条「✨提示词优化」支路（PromptExpand → 外部 LLM
  // → ShowText/PreviewAny）整条摘掉。不摘的话 ComfyUI 会从展示节点反向执行到它：每次生图白调一次外部大模型，
  // 用户回头看工作流也仍然"在引用"。模板文件里已删干净，这里是防止模板被覆盖/回滚的第二道闸门。
  stripPromptExpandBranches(workflow);
  applyModelReplacements(workflow, node.modelReplacements);
  workflow[spec.seedNode].inputs.seed = randomSeed();
  if (instruction != null) {
    workflow[spec.seedNode].inputs.instruction = String(instruction);
  } else if (spec.instruction) {
    workflow[spec.seedNode].inputs.instruction = spec.instruction;
  }
  if (type !== "tailFix") {
    workflow[spec.promptNode].inputs.prompt = String(prompt || "").trim();
    // 负面提示词：原来模板里的负面节点是 ConditioningZeroOut（没有负面），
    // 风格禁区/合规红线从来没进过生图 —— 现在由调用方给我们自己写的负面词
    if (spec.negativeNode && workflow[spec.negativeNode]?.inputs) {
      workflow[spec.negativeNode].inputs.text = String(negative || "").trim();
    }
  }

  const client = new ComfyClient(node.baseUrl);
  let uploadedInput = null;
  try {
    if (type === "tailFix") {
      if (!inputPath) throw new Error("尾帧修复需要输入图片");
      const ext = path.extname(inputPath).toLowerCase() || ".png";
      uploadedInput = await client.uploadImage(inputPath, `tail_fix_${Date.now()}${ext}`);
      workflow[spec.inputNode].inputs.image = uploadedInput.filename;
      workflow[spec.promptNode].inputs.value = String(prompt || TAIL_FIX_PROMPT);
    }

    if (type === "openingFrame") {
      const baseImages = [inputPath, ...(refPaths || [])].filter(Boolean);
      if (!baseImages.length) throw new Error("开局首帧需要至少一张参考图");
      const uploadedImages = [];
      for (let idx = 0; idx < baseImages.length; idx += 1) {
        const ext = path.extname(baseImages[idx]).toLowerCase() || ".png";
        uploadedImages.push(
          await client.uploadImage(baseImages[idx], `opening_${Date.now()}_${idx}${ext}`),
        );
      }
      workflow[spec.inputNode].inputs.image = uploadedImages[0].filename;
      const samplerInputs = workflow[spec.seedNode].inputs;
      const refNodes = spec.refInputNodes || [];
      const refKeys = spec.refImageKeys || [];
      for (let idx = 0; idx < refNodes.length; idx += 1) {
        delete samplerInputs[refKeys[idx]];
        const upload = uploadedImages[idx + 1];
        if (!upload) {
          delete workflow[refNodes[idx]];
          continue;
        }
        workflow[refNodes[idx]].inputs.image = upload.filename;
        samplerInputs[refKeys[idx]] = [refNodes[idx], 0];
      }
      workflow[spec.promptNode].inputs.value = String(prompt || "").trim();
    }

    const promptId = await client.submit(workflow);
    const history = await client.waitForHistory(promptId, {
      timeoutMs,
      onProgress,
    });
    const images = client.findImages(history.outputs);
    const file = images.find((item) => item.nodeId === spec.outputNode) || images[0];
    if (!file) throw new Error(`${spec.label}工作流没有返回图片`);

    const outputDir = path.join(DATA_DIR, "generated", type);
    const destination = path.join(outputDir, `${Date.now()}_${file.filename}`);
    await client.downloadFile(file, destination);
    await client.freeMemory();
    return {
      type,
      label: label || spec.label,
      path: destination,
      url: localMediaUrl(destination),
      filename: file.filename,
      prompt: type === "tailFix" ? String(prompt || TAIL_FIX_PROMPT) : String(prompt || ""),
    };
  } catch (error) {
    await client.freeMemory();
    throw error;
  }
}

export async function repairTailFrameFile({ inputPath, settings, onProgress }) {
  return runImageWorkflow({
    type: "tailFix",
    inputPath,
    settings,
    label: "修复后尾帧",
    onProgress,
  });
}
