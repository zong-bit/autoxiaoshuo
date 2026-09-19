import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATES_DIR = path.join(__dirname, "..", "templates");
const TEMPLATE_PATH = path.join(TEMPLATES_DIR, "minimax_h3_hybrid.json");

const REF_NODE = "960";
const REF_AUDIO = "18";
const PREV_VIDEO = "970";
const MOTION_CONTEXT = "59";
const TRIM = "72";
const DRAFT_GUIDER = "36";
const VIDEO_SAVE = "48";
const TAIL_SAVE = "165";
const FIRST_FRAME_LOADER = "902";
const SAVE_LATENT = "971";
const LOAD_LATENT = "972";
const DRAFT_RESOLUTION = "26";
const FINAL_RESOLUTION = "27";
const TAIL_EXTRACTOR = "164";
const DRAFT_DECODE = "38";
const DRAFT_DECODE_AUDIO = "39";
const DRAFT_LORA = "8";
const TURBO_LORA = "802";
const WUSHU_LORA = "806";
const DRAFT_SCHEDULER = "22";

// 二采（草稿+精修双采样）＝精修采样链，fastMode（二采关闭）时整链摘除，草稿直出；
// 注意：H3SigmaRefiner(808)/ExtendIntermediateSigmas(807) 已移到草稿采样器前（对齐 August 原版），
// 属于草稿链，任何模式下都保留，不随二采开关摘除。
// 高清放大＝潜空间 1.5x 放大链，独立于二采控制。
const REFINE_SAMPLING_NODES = ["23", "20", "44", "45", "27"];
const UPSCALE_CHAIN_NODES = ["809", "810", "811"];
// 精修解码节点：二采关闭但放大开启时保留，改接放大后的潜空间直出
const REFINE_DECODE_NODES = ["46", "47"];

export const ASPECT_RATIOS = [
  { value: "16:9 (Widescreen)", label: "16:9 横屏宽幅" },
  { value: "9:16 (Portrait Widescreen)", label: "9:16 竖屏" },
  { value: "4:3 (Standard)", label: "4:3 传统" },
  { value: "3:4 (Portrait Standard)", label: "3:4 竖构图" },
  { value: "1:1 (Square)", label: "1:1 方形" },
  { value: "3:2 (Photo)", label: "3:2 摄影" },
  { value: "2:3 (Portrait Photo)", label: "2:3 竖版摄影" },
  { value: "21:9 (Ultrawide)", label: "21:9 超宽" },
];

function validAspect(value) {
  return ASPECT_RATIOS.some((item) => item.value === value) ? value : "16:9 (Widescreen)";
}

function validMegapixels(value, fallback) {
  const num = Number(value);
  return Number.isFinite(num) && num >= 0.25 && num <= 1.6 ? Math.round(num * 100) / 100 : fallback;
}

let templateCache = null;

// 模板按名加载：默认 minimax_h3_hybrid.json（正式模板）；验证模板传 templateName
//（server/templates/ 下文件名，需与正式模板同一套节点结构——节点 ID 约定一致，仅参数/LoRA 不同）。
// 名称做 basename 约束防路径穿越；每次返回深拷贝，避免调用方修改污染缓存。
export async function loadTemplate(templateName = "") {
  const raw = String(templateName || "").trim();
  const file = raw
    ? path.join(TEMPLATES_DIR, path.basename(raw.endsWith(".json") ? raw : `${raw}.json`))
    : TEMPLATE_PATH;
  if (templateCache && templateCache.file === file) {
    return structuredClone(templateCache.workflow);
  }
  const workflow = JSON.parse(await fs.readFile(file, "utf8"));
  templateCache = { file, workflow };
  return structuredClone(workflow);
}

// 列出可用的 H3 视频工作流模板（正式模板 + 用户放入的验证模板候选），供设置面板选择
export async function listVideoTemplates() {
  try {
    const entries = await fs.readdir(TEMPLATES_DIR, { withFileTypes: true });
    return entries
      .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".json"))
      .map((entry) => path.basename(entry.name, ".json"))
      .sort();
  } catch {
    return [];
  }
}

// 模板结构约定校验：极速验证模板必须与正式模板同一套节点 ID（否则 buildWorkflow 的
// 注入逻辑无处安放，直接报清晰错误，避免任务中途崩在晦涩的 TypeError 上）。
const TEMPLATE_REQUIRED_NODES = ["22", "26", "48", "143", "151", "165", "960"];
export function assertTemplateCompatible(workflow) {
  const missing = TEMPLATE_REQUIRED_NODES.filter((nodeId) => !workflow[nodeId]);
  if (missing.length) {
    throw new Error(
      `工作流模板与正式模板节点结构不兼容（缺少节点 ${missing.join("、")}）。极速验证模板需基于 minimax_h3_hybrid.json 改参数/LoRA，保持节点 ID 一致`,
    );
  }
}

const LOADER_KINDS = {
  UNETLoader: "unet",
  VAELoader: "vae",
  CLIPLoader: "clip",
  LoraLoaderModelOnly: "lora",
};

let requiredModelsCache = null;

export async function requiredVideoModels(settings = {}) {
  if (requiredModelsCache) {
    const speedLora = String(settings?.generation?.speedLora || "").trim();
    return speedLora
      ? { ...requiredModelsCache, lora: [...new Set([...requiredModelsCache.lora, speedLora])] }
      : requiredModelsCache;
  }
  const workflow = await loadTemplate();
  const required = { unet: [], vae: [], clip: [], lora: [] };
  for (const node of Object.values(workflow)) {
    const kind = LOADER_KINDS[node?.class_type];
    if (!kind) continue;
    const file = node.inputs?.unet_name || node.inputs?.vae_name || node.inputs?.clip_name || node.inputs?.lora_name;
    if (file) required[kind].push(String(file));
  }
  for (const kind of Object.keys(required)) required[kind] = [...new Set(required[kind])];
  requiredModelsCache = required;
  return requiredVideoModels(settings);
}

export function bypassModelAttentionBackend(workflow) {
  for (const [id, node] of Object.entries(workflow)) {
    if (node?.class_type !== "ModelAttentionBackend") continue;
    const source = Array.isArray(node.inputs?.model) ? [...node.inputs.model] : null;
    delete workflow[id];
    if (!source) continue;
    for (const other of Object.values(workflow)) {
      for (const [key, value] of Object.entries(other.inputs || {})) {
        if (Array.isArray(value) && String(value[0]) === String(id)) {
          other.inputs[key] = [source[0], source[1] ?? 0];
        }
      }
    }
  }
  return workflow;
}

function randomSeed() {
  return Math.floor(Math.random() * Number.MAX_SAFE_INTEGER);
}

function clampInt(value, min, max, fallback) {
  const num = Number(value);
  return Number.isFinite(num) ? Math.min(max, Math.max(min, Math.round(num))) : fallback;
}

export async function buildWorkflow({
  prompt,
  durationSeconds,
  refs,
  refVideos,
  refAudios = [],
  jobId,
  segmentIndex,
  outputBaseName,
  // 默认值与产品约定一致：二采关（极速草稿直出）＋放大关；调用方要重链必须显式传参
  quality = "fast",
  upscale = false,
  aspectRatio,
  draftMegapixels,
  finalMegapixels,
  // 本次渲染是不是"正片"（pass=final）。只在 fastMode（二采关）下用于选分辨率，见下面分辨率段。
  isFinalPass = false,
  draftLora,
  draftSteps,
  loraChain,
  contextLatentClipIndex = null,
  saveLatent = true,
  // 潜空间槽位命名空间：极速验证档（草稿）与正式档分辨率不同，各自用一套槽位
  // （正式档 ""，草稿档 "_v"），否则草稿的 latent 会和正式档互相覆盖。
  latentScope = "",
  templateName,
  onEvent = () => {},
}) {
  const workflow = await loadTemplate(templateName);
  assertTemplateCompatible(workflow);
  const baseName = outputBaseName || `片段${String(segmentIndex || 1).padStart(2, "0")}`;
  const folder = jobId ? `MiniMaxH3/${jobId}` : "MiniMaxH3/auto";
  const fastMode = quality === "fast"; // 二采关闭＝草稿直出
  // 高清放大开关（潜空间 1.5x）：只有显式传 true 才启用，避免 undefined 误走放大链
  const upscaleEnabled = upscale === true;

  const aspect = validAspect(aspectRatio);
  workflow[DRAFT_RESOLUTION].inputs.aspect_ratio = aspect;
  if (!fastMode) {
    workflow[FINAL_RESOLUTION].inputs.aspect_ratio = aspect;
  }
  // 分辨率必须与"二采开关"解耦（用户 2026-09-15：「第一段正片，出的分辨率不太对，应该是草稿」）：
  // fastMode 下精修采样链（23/20/44/45/27）被整链摘除，27 号"最终分辨率"节点根本不存在，
  // **全片只有一个分辨率控制点（26 号草稿分辨率）**。此时若还照草稿档写 0.6，正片就和草稿一样糊——
  // 用户的档位恰恰是 quality=fast（不二采）+ finalMegapixels=1.2，于是正片一直吃的是 0.6。
  // 所以 fastMode 下按本次 pass 选：正片用 finalMegapixels，草稿/极速验证用 draftMegapixels。
  if (fastMode) {
    const mp = isFinalPass && finalMegapixels !== undefined ? finalMegapixels : draftMegapixels;
    if (mp !== undefined) {
      workflow[DRAFT_RESOLUTION].inputs.megapixels = validMegapixels(mp, 0.4);
    }
  } else {
    if (draftMegapixels !== undefined) {
      workflow[DRAFT_RESOLUTION].inputs.megapixels = validMegapixels(draftMegapixels, 0.4);
    }
    if (finalMegapixels !== undefined) {
      workflow[FINAL_RESOLUTION].inputs.megapixels = validMegapixels(finalMegapixels, 0.9);
    }
  }

  workflow["143"].inputs.value = Number(durationSeconds) || 10;
  workflow["151"].inputs.value = prompt;
  if (draftLora) {
    // 极速模式草稿 LoRA：只替换链中段 turbo_v4，保持 MysticXXX→wushu 文戏/武戏链完整
    workflow[TURBO_LORA].inputs.lora_name = String(draftLora);
  }
  if (draftSteps !== undefined && draftSteps !== null) {
    workflow[DRAFT_SCHEDULER].inputs.steps = clampInt(draftSteps, 1, 30, 20);
  }
  // 文戏/武戏/动作迁移分流：动态覆盖 LoRA 链强度（mystic 文戏 / turbo 加速 / wushu 武戏）
  if (loraChain && typeof loraChain === "object") {
    const applyStrength = (nodeId, key) => {
      if (workflow[nodeId] && typeof loraChain[key] === "number") {
        workflow[nodeId].inputs.strength_model = loraChain[key];
      }
    };
    applyStrength(DRAFT_LORA, "mystic");
    applyStrength(TURBO_LORA, "turbo");
    applyStrength(WUSHU_LORA, "wushu");
  }
  workflow["19"].inputs.noise_seed = randomSeed();
  if (!fastMode) {
    workflow["20"].inputs.noise_seed = randomSeed();
  }
  workflow[VIDEO_SAVE].inputs.filename_prefix = `${folder}/${baseName}`;
  workflow[TAIL_SAVE].inputs.filename_prefix = `${folder}/尾帧_${baseName}`;

  const firstFrameRef = (refs || []).find(
    (ref) => ref.source === "startFrame" || ref.source === "lastFrame",
  );
  const regularRefs = (refs || []).filter(
    (ref) => ref.source !== "startFrame" && ref.source !== "lastFrame",
  );
  const prevVideo = (refVideos || []).find((video) => video.source === "lastVideo");
  const extraVideos = (refVideos || []).filter((video) => video.source !== "lastVideo");

  // MiniMaxH3ReferenceToVideo 参考音频最多 3 路（ref_audio_0..2）
  const audioCandidates = (refAudios || []).filter((audio) => audio?.filename);
  const audioList = audioCandidates.slice(0, 3);
  if (audioCandidates.length > audioList.length) {
    onEvent(
      `参考音频超出 H3 上限 3 路：仅注入前 3 路（${audioCandidates.map((audio) => audio.label || audio.filename).join("、")}）`,
    );
  }
  if (audioList.length) {
    audioList.forEach((audio, index) => {
      if (index === 0) {
        workflow[REF_AUDIO].inputs.audio = audio.filename;
        workflow[REF_AUDIO]._meta.title = `人声参考：${audio.label || "角色 " + (index + 1)}`;
      } else {
        const nodeId = String(9400 + index);
        workflow[nodeId] = {
          inputs: { audio: audio.filename },
          class_type: "LoadAudio",
          _meta: { title: `人声参考：${audio.label || "角色 " + (index + 1)}` },
        };
        workflow[REF_NODE].inputs[`ref_audios.ref_audio_${index}`] = [nodeId, 0];
      }
    });
  } else {
    delete workflow[REF_AUDIO];
    delete workflow[REF_NODE].inputs["ref_audios.ref_audio_0"];
  }

  // MiniMaxH3ReferenceToVideo（August 原版）没有独立 first_frame 输入：
  // 本段精确首帧作为 ref_image_0 注入，普通参考图顺延到 ref_image_1..8。
  let refImageOffset = 0;
  if (firstFrameRef?.filename) {
    workflow[FIRST_FRAME_LOADER] = {
      inputs: { image: firstFrameRef.filename },
      class_type: "LoadImage",
      _meta: { title: "本段精确首帧" },
    };
    workflow[REF_NODE].inputs["ref_images.ref_image_0"] = [FIRST_FRAME_LOADER, 0];
    refImageOffset = 1;
  }

  const refSlots = 9 - refImageOffset;
  if (regularRefs.length > refSlots) {
    const dropped = regularRefs
      .slice(refSlots)
      .map((ref) => ref.label || ref.filename)
      .join("、");
    onEvent(`参考图超出 H3 上限 ${refSlots} 个名额：${dropped} 未注入本段`);
  }
  regularRefs.slice(0, refSlots).forEach((ref, index) => {
    const nodeId = String(9000 + index);
    workflow[nodeId] = {
      inputs: { image: ref.filename },
      class_type: "LoadImage",
      _meta: { title: `参考图 ${index + 1}` },
    };
    workflow[REF_NODE].inputs[`ref_images.ref_image_${index + refImageOffset}`] = [nodeId, 0];
  });

  extraVideos.slice(0, 3).forEach((video, index) => {
    const nodeId = String(9300 + index);
    const videoDuration = Math.max(1, Number(video.durationSeconds || 10));
    const isFullVideo =
      video.fullVideo === true ||
      String(video.source || "").startsWith("camera") ||
      String(video.source || "") === "actionMigrate";
    const refSeconds = isFullVideo ? videoDuration : Math.min(3, videoDuration);
    const skipSeconds = isFullVideo ? 0 : Math.max(0, videoDuration - refSeconds);
    workflow[nodeId] = {
      inputs: {
        video: video.filename,
        // 参考视频只提供动作轨迹/运镜节奏/构图演进，不提供细纹理——
        // 按 8fps + 320 宽降载，token 数量约为 24fps/640 的 1/6，避免撑爆 H3 的 packed sequence
        force_rate: 8,
        custom_width: 320,
        custom_height: 0,
        frame_load_cap: Math.max(5, Math.round(refSeconds * 8)),
        skip_first_frames: Math.round(skipSeconds * 8),
        select_every_nth: 1,
        format: "None",
      },
      class_type: "VHS_LoadVideo",
      _meta: { title: `参考视频 ${index + 1}` },
    };
    workflow[REF_NODE].inputs[`ref_videos.ref_video_${index}`] = [nodeId, 0];
  });

  if (prevVideo?.filename) {
    workflow[PREV_VIDEO].inputs.video = prevVideo.filename;
  } else {
    delete workflow[PREV_VIDEO];
    delete workflow[MOTION_CONTEXT];
    delete workflow[TRIM];
    workflow[DRAFT_GUIDER].inputs.conditioning = [REF_NODE, 0];
    // 输出解码节点：极速草稿直出用草稿解码，其余（含草稿+放大直出）用精修解码节点
    workflow[VIDEO_SAVE].inputs.images = [fastMode && !upscaleEnabled ? DRAFT_DECODE : "46", 0];
    workflow[VIDEO_SAVE].inputs.audio = [fastMode && !upscaleEnabled ? DRAFT_DECODE_AUDIO : "47", 0];
  }

  // 潜空间续接：每段渲染后把采样器输出的 AV 潜空间存到固定槽位；
  // 下一段直接加载上段槽位接入 context_latent，跳过 mp4 解码 + VAE 重编码的链式损耗
  const contextFolder = jobId ? `h3_context/${jobId}${latentScope}` : "h3_context/auto";
  if (saveLatent && jobId) {
    workflow[SAVE_LATENT] = {
      inputs: {
        latent: ["37", 0],
        filename_prefix: `${contextFolder}/clip`,
        clip_index: segmentIndex || 1,
      },
      class_type: "MiniMaxH3MotionContextSaveLatent",
      _meta: { title: `保存本段潜空间 clip_${String(segmentIndex || 1).padStart(5, "0")}` },
    };
  }
  if (prevVideo?.filename && contextLatentClipIndex) {
    workflow[LOAD_LATENT] = {
      inputs: {
        latent_path: contextFolder,
        clip_index: contextLatentClipIndex,
      },
      class_type: "MiniMaxH3MotionContextLoadLatent",
      _meta: { title: `潜空间接续 clip_${String(contextLatentClipIndex).padStart(5, "0")}` },
    };
    workflow[MOTION_CONTEXT].inputs.context_latent = [LOAD_LATENT, 0];
  }

  // 二采/放大独立开关组合：
  // 二采开+放大开＝草稿+精修+1.5x 放大（原正片链）；二采开+放大关＝原分辨率精修；
  // 二采关+放大开＝草稿放大直出；二采关+放大关＝极速草稿直出。
  if (fastMode) {
    for (const nodeId of REFINE_SAMPLING_NODES) {
      delete workflow[nodeId];
    }
    if (upscaleEnabled) {
      // 草稿 + 高清放大（无精修）：精修解码改接放大后的潜空间直出
      workflow["46"].inputs.samples = ["811", 0];
      workflow["47"].inputs.samples = ["811", 0];
    } else {
      // 极速草稿直出：放大链与精修解码一并摘除
      for (const nodeId of [...UPSCALE_CHAIN_NODES, ...REFINE_DECODE_NODES]) {
        delete workflow[nodeId];
      }
      if (prevVideo?.filename) {
        workflow[TRIM].inputs.images = [DRAFT_DECODE, 0];
        workflow[TRIM].inputs.audio = [DRAFT_DECODE_AUDIO, 0];
      }
      workflow[TAIL_EXTRACTOR].inputs.images = [DRAFT_DECODE, 0];
    }
  } else if (!upscaleEnabled) {
    // 二采但不放大：旁路放大节点，精修在原分辨率进行
    workflow["811"].inputs.video_latent = ["809", 0];
    delete workflow["810"];
  }

  return workflow;
}
