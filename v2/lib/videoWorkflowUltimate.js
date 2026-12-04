// 终极 H3 工作流（`templates/minimax_h3_ultimate.json`）的出片计算图构建。
//
// 为什么单独一份（用户 2026-10-17）：工作流换成他给的「文武双全」终极版后，节点号与采样链全部不同
//   （单次 SelfLift 采样，没有旧模板的"精修/放大"两条支路），不能拿旧构建器硬套。
// 口径：
//   · **程序只做结构**：只写注入点的值（提示词/分辨率/帧数/步数/种子/参考图/参考视频/参考音频/输出）；
//     采样器、LoRA、注意力、调度器等固定参数**原样保留模板**。
//   · 草稿/正片只差 `generation.draft|final` 的 megapixels + steps；没有放大/二次采样。
//   · 参考图 9000+i（≤9）、参考视频 9200+i（≤3）、参考音频 9100+i（≤3）；不用的占位节点**摘除**，
//     不把空图/空音频留在提交图里。
//   · **不接续上一段成片**（终极模板没有旧模板的运动上下文链）；跨段连续性由 3D 预演负责。
//     构建器接受 `refVideos`（预演视频），按参考视频注入——这正是 `<Video 1>` 的入口。
import crypto from "node:crypto";
import { resolveTier } from "./settings.js";
import { safeName } from "./paths.js";

const PROMPT = "263";
const RESOLUTION = "252";
const DURATION = "259";
const FRAMES = "250";
const REF = "265";
const SEED = "397";
const STEPS = "261";
const SAVE = "364";
const REF_IMAGE_BASE = 9000;
const REF_VIDEO_BASE = 9200;
const REF_AUDIO_BASE = 9100;
// 潜空间接续（模板变体 minimax_h3_ultimate_motion.json 才有）：970→59(MotionContext)→72(Trim)。
const PREV_VIDEO = "970";
const MOTION_CONTEXT = "59";
const MOTION_TRIM = "72";
const VIDEO_DECODE = "253";
const AUDIO_DECODE = "254";
export const ULTIMATE_MOTION_TEMPLATE = "minimax_h3_ultimate_motion.json";
const REF_IMAGE_MAX = 9;
const REF_VIDEO_MAX = 3;
const REF_AUDIO_MAX = 3;
// 参考上限**对外唯一出口**（能力表用，不另抄数值）：构建工作流时的 slice 用的就是这三项。
export const ULTIMATE_REF_LIMITS = { images: REF_IMAGE_MAX, videos: REF_VIDEO_MAX, audios: REF_AUDIO_MAX };

export const ULTIMATE_TEMPLATE = "minimax_h3_ultimate.json";

// 认模板：不只是文件名——看结构（265 条件注入 + 397 SelfLift + 364 输出），
// 这样测试里显式加载旧模板时仍走旧构建器，互不影响。
export function isUltimateTemplate(workflow) {
  return Boolean(workflow?.[REF]?.class_type === "MiniMaxH3ReferenceToVideo"
    && workflow?.[SEED]?.class_type === "SelfLiftH3Sampler"
    && workflow?.[SAVE]);
}

// H3 帧数必须落在 17g+5 网格（模板注释同口径）。
export function ultimateFrameCount(durationSeconds, fps) {
  const base = Math.max(5, Math.round((Number(durationSeconds) || 0) * (Number(fps) || 24)));
  // 模板表达式是 **Python 语义**（负数取模得正）：`(5 - base % 17) % 17`。
  // JS 的 `%` 对负数返回负数 → 原实现把 288 算成 277（少 0.46 秒，且低于请求时长）；这里统一成非负余数。
  const pad = ((5 - (base % 17)) % 17 + 17) % 17;
  return base + pad;
}

function removeRefKeys(workflow) {
  const inputs = workflow?.[REF]?.inputs || {};
  for (const key of Object.keys(inputs)) {
    if (key.startsWith("ref_images.") || key.startsWith("ref_videos.") || key.startsWith("ref_audios.")) delete inputs[key];
  }
}

function removePlaceholders(workflow, base, count) {
  for (let i = 0; i < count; i += 1) delete workflow[String(base + i)];
}

export function buildUltimateVideoWorkflow({
  workflow, prompt, durationSeconds, fps, seed,
  refUploads = [], audioUploads = [], refVideos = [], prevVideo = "",
  jobId, segmentIndex, settings, tier = "final",
  // 参考视频降载口径（默认沿用老工作流：8fps / 480 宽）。
  // 动作迁移必须显式传 24fps——H3 原生 24fps，参考视频被降到 8fps 会被按 24fps 播放 → 动作快 3 倍。
  refVideoForceRate = 8, refVideoWidth = 480,
}) {
  const generation = settings?.generation || {};
  const tierName = tier === "draft" ? "draft" : "final";
  const conf = resolveTier(settings, tierName);
  const duration = Number(durationSeconds) || 0;
  const rate = Number(fps) || 24;

  workflow[PROMPT].inputs.text = String(prompt || "");
  workflow[RESOLUTION].inputs.aspect_ratio = String(generation.aspectRatio || "16:9 (Widescreen)");
  workflow[RESOLUTION].inputs.megapixels = conf.megapixels;
  workflow[DURATION].inputs.value = duration;
  workflow[FRAMES].inputs.expression = String(ultimateFrameCount(duration, rate));
  workflow[STEPS].inputs.steps = conf.steps;
  workflow[STEPS].inputs.denoise = 1;
  workflow[SEED].inputs.seed = Number.isInteger(seed) && seed >= 0 ? seed : crypto.randomInt(1, 2 ** 48 - 1);
  workflow[SAVE].inputs.frame_rate = rate;
  workflow[SAVE].inputs.format = "video/h264-mp4";
  workflow[SAVE].inputs.filename_prefix = `v2/${safeName(jobId, "job")}/seg${String(segmentIndex).padStart(3, "0")}_${tierName}`;

  // **潜空间接续（只有模板变体才有）**：970（上一段成片）→59（MotionContext）→72（Trim）。
  //   · 有上一段成片：注入视频、按本片 fps 载入；
  //   · 没有（第 1 段）：整条链摘掉，回到 265 直连采样（与标准终极模板一致），不假装接续。
  const hasMotionChain = Boolean(workflow?.[PREV_VIDEO]?.class_type === "VHS_LoadVideo"
    && workflow?.[MOTION_CONTEXT]?.class_type === "MiniMaxH3MotionContext"
    && workflow?.[MOTION_TRIM]?.class_type === "MiniMaxH3MotionContextTrim");
  if (hasMotionChain) {
    if (String(prevVideo || "").trim()) {
      workflow[PREV_VIDEO].inputs.video = String(prevVideo).trim();
      workflow[PREV_VIDEO].inputs.force_rate = rate;
      workflow[MOTION_TRIM].inputs.fps = rate;
      workflow[MOTION_TRIM].inputs.match_tail = true;
    } else {
      delete workflow[PREV_VIDEO];
      delete workflow[MOTION_CONTEXT];
      delete workflow[MOTION_TRIM];
      workflow[SEED].inputs.positive = [REF, 0];
      workflow[SAVE].inputs.images = [VIDEO_DECODE, 0];
      workflow[SAVE].inputs.audio = [AUDIO_DECODE, 0];
    }
  }

  // 参考图/视频/音频：先清空模板占位，再按实际条数建节点。
  removeRefKeys(workflow);
  removePlaceholders(workflow, REF_IMAGE_BASE, REF_IMAGE_MAX);
  removePlaceholders(workflow, REF_VIDEO_BASE, REF_VIDEO_MAX);
  removePlaceholders(workflow, REF_AUDIO_BASE, REF_AUDIO_MAX);

  (Array.isArray(refUploads) ? refUploads : []).filter((u) => u?.filename).slice(0, REF_IMAGE_MAX).forEach((upload, i) => {
    const id = String(REF_IMAGE_BASE + i);
    workflow[id] = { inputs: { image: String(upload.filename) }, class_type: "LoadImage", _meta: { title: `参考图 ${i + 1}：${upload.label || ""}` } };
    workflow[REF].inputs[`ref_images.ref_image_${i}`] = [id, 0];
  });

  (Array.isArray(refVideos) ? refVideos : []).filter((u) => u?.filename).slice(0, REF_VIDEO_MAX).forEach((upload, i) => {
    const id = String(REF_VIDEO_BASE + i);
    // 参考视频只给运动/走位/构图演进，不给细纹理——沿用老工作流（server/lib/workflow.js）的降载口径：
    //   8fps + 320 宽 + 全片（frame_load_cap 0）。不降载时 12s@24fps/608×352 会把 packed sequence 撑大十几倍，
    //   哪怕 0.2MP 草稿也要跑二十多分钟（2026-10-19 实测）。
    // 2026-10-19 晚：用户在找"参考视频甜点分辨率"——宽度可用环境变量 V2_REF_VIDEO_WIDTH 调（默认 480），帧率固定 8。
    const refWidthRaw = Number(refVideoWidth);
    const refWidth = Number.isFinite(refWidthRaw) && refWidthRaw > 0 ? Math.round(refWidthRaw) : 480;
    const refFps = Number.isFinite(Number(refVideoForceRate)) && Number(refVideoForceRate) > 0 ? Math.round(Number(refVideoForceRate)) : 8;
    workflow[id] = {
      inputs: {
        video: String(upload.filename), force_rate: refFps,
        custom_width: refWidth, custom_height: 0, frame_load_cap: 0,
        skip_first_frames: 0, select_every_nth: 1, format: "AnimateDiff",
      },
      class_type: "VHS_LoadVideo",
      _meta: { title: `参考视频 ${i + 1}：${upload.label || ""}` },
    };
    workflow[REF].inputs[`ref_videos.ref_video_${i}`] = [id, 0];
  });

  (Array.isArray(audioUploads) ? audioUploads : []).filter((u) => u?.filename).slice(0, REF_AUDIO_MAX).forEach((upload, i) => {
    const id = String(REF_AUDIO_BASE + i);
    workflow[id] = { inputs: { audio: String(upload.filename) }, class_type: "LoadAudio", _meta: { title: `参考音频 ${i + 1}：${upload.label || ""}` } };
    workflow[REF].inputs[`ref_audios.ref_audio_${i}`] = [id, 0];
  });

  return workflow;
}

// 从**已构建好的**终极模板图里如实读回这次写进去的值（供日志/接口）。
export function describeUltimateTierNodeValues(workflow, settings) {
  const res = workflow?.[RESOLUTION]?.inputs || {};
  const sched = workflow?.[STEPS]?.inputs || {};
  const readTier = (name) => {
    const t = resolveTier(settings, name);
    return {
      ...t,
      resolution: { present: Boolean(workflow?.[RESOLUTION]), aspectRatio: String(res.aspect_ratio || ""), megapixels: res.megapixels ?? null },
      scheduler: { present: Boolean(workflow?.[STEPS]), steps: sched.steps ?? null, denoise: sched.denoise ?? null, scheduler: String(sched.scheduler || "") },
      upscale: { present: false },
    };
  };
  return {
    template: "minimax_h3_ultimate",
    draft: readTier("draft"),
    final: readTier("final"),
    resolutionFanout: RESOLUTION,
    upscaleChain: {
      separate: false, upscale: false, concat: false,
      concatVideoSource: "", refineLatentSource: "", refineSigmasSource: "",
      decodeVideoSource: "253", decodeAudioSource: "254",
      active: { latentUpscale: false, secondPass: false, concat: false, separate: false },
    },
  };
}

// 这次到底怎么出的片（人话；终极模板没有放大/二采，只有 megapixels + steps）。
export function describeUltimatePipeline(settings, tier = "final") {
  const name = tier === "draft" ? "draft" : "final";
  const t = resolveTier(settings, name);
  const label = name === "draft" ? "草稿档" : "正片档";
  return `${label}：${t.approxPixels || `${t.megapixels}MP`}、${t.steps} 步；终极模板单次采样直出（不放大、不二采、不接上一段成片）`;
}
