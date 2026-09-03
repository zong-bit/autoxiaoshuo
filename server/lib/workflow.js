import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = path.join(__dirname, "..", "templates", "minimax_h3_hybrid.json");

const HYBRID = "960";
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

// hybrid 融合模板的精修链（fastMode 时整链摘除，草稿直出）
const REFINE_NODES = [
  "23",
  "807",
  "808",
  "20",
  "44",
  "45",
  "46",
  "47",
  "809",
  "810",
  "811",
  "27",
];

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

export async function loadTemplate() {
  if (!templateCache) {
    templateCache = JSON.parse(await fs.readFile(TEMPLATE_PATH, "utf8"));
  }
  return structuredClone(templateCache);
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
  quality = "final",
  aspectRatio,
  draftMegapixels,
  finalMegapixels,
  draftLora,
  draftSteps,
  loraChain,
  contextLatentClipIndex = null,
  saveLatent = true,
}) {
  const workflow = await loadTemplate();
  const baseName = outputBaseName || `片段${String(segmentIndex || 1).padStart(2, "0")}`;
  const folder = jobId ? `MiniMaxH3/${jobId}` : "MiniMaxH3/auto";
  const fastMode = quality === "fast";

  const aspect = validAspect(aspectRatio);
  workflow[DRAFT_RESOLUTION].inputs.aspect_ratio = aspect;
  if (!fastMode) {
    workflow[FINAL_RESOLUTION].inputs.aspect_ratio = aspect;
  }
  if (draftMegapixels !== undefined) {
    workflow[DRAFT_RESOLUTION].inputs.megapixels = validMegapixels(draftMegapixels, 0.4);
  }
  if (!fastMode && finalMegapixels !== undefined) {
    workflow[FINAL_RESOLUTION].inputs.megapixels = validMegapixels(finalMegapixels, 0.9);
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

  const audioList = (refAudios || []).filter((audio) => audio?.filename).slice(0, 4);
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
        workflow[HYBRID].inputs[`ref_audios.ref_audio_${index}`] = [nodeId, 0];
      }
    });
  } else {
    delete workflow[REF_AUDIO];
    delete workflow[HYBRID].inputs["ref_audios.ref_audio_0"];
  }

  if (firstFrameRef?.filename) {
    workflow[FIRST_FRAME_LOADER] = {
      inputs: { image: firstFrameRef.filename },
      class_type: "LoadImage",
      _meta: { title: "本段精确首帧" },
    };
    workflow[HYBRID].inputs.first_frame = [FIRST_FRAME_LOADER, 0];
  } else {
    delete workflow[HYBRID].inputs.first_frame;
  }

  regularRefs.slice(0, 9).forEach((ref, index) => {
    const nodeId = String(9000 + index);
    workflow[nodeId] = {
      inputs: { image: ref.filename },
      class_type: "LoadImage",
      _meta: { title: `参考图 ${index + 1}` },
    };
    workflow[HYBRID].inputs[`ref_images.ref_image_${index}`] = [nodeId, 0];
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
    workflow[HYBRID].inputs[`ref_videos.ref_video_${index}`] = [nodeId, 0];
  });

  if (prevVideo?.filename) {
    workflow[PREV_VIDEO].inputs.video = prevVideo.filename;
  } else {
    delete workflow[PREV_VIDEO];
    delete workflow[MOTION_CONTEXT];
    delete workflow[TRIM];
    workflow[DRAFT_GUIDER].inputs.conditioning = [HYBRID, 0];
    workflow[VIDEO_SAVE].inputs.images = [fastMode ? DRAFT_DECODE : "46", 0];
    workflow[VIDEO_SAVE].inputs.audio = [fastMode ? DRAFT_DECODE_AUDIO : "47", 0];
  }

  // 潜空间续接：每段渲染后把采样器输出的 AV 潜空间存到固定槽位；
  // 下一段直接加载上段槽位接入 context_latent，跳过 mp4 解码 + VAE 重编码的链式损耗
  const contextFolder = jobId ? `h3_context/${jobId}` : "h3_context/auto";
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

  if (fastMode) {
    for (const nodeId of REFINE_NODES) {
      delete workflow[nodeId];
    }
    if (prevVideo?.filename) {
      workflow[TRIM].inputs.images = [DRAFT_DECODE, 0];
      workflow[TRIM].inputs.audio = [DRAFT_DECODE_AUDIO, 0];
    }
    workflow[TAIL_EXTRACTOR].inputs.images = [DRAFT_DECODE, 0];
  }

  return workflow;
}
