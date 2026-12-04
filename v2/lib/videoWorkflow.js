// 出片计算图的构建 + "这次到底做了几步"的如实描述（**唯一实现**）。
// 从 media.js 拆出，只为单文件不超行数；**档位 → 支路 → 节点 的映射仍只此一份**，
// media.js 原样再导出，对外口径不变（验证脚本仍从 media.js 拿 buildVideoWorkflow）。
import crypto from "node:crypto";
import { resolveTier } from "./settings.js";
import { safeName } from "./paths.js";
import { ULTIMATE_TEMPLATE, ULTIMATE_MOTION_TEMPLATE, isUltimateTemplate, buildUltimateVideoWorkflow, describeUltimateTierNodeValues } from "./videoWorkflowUltimate.js";
import { COMBAT_TEMPLATE } from "./videoWorkflowCombat.js";

const randomSeed = () => crypto.randomInt(1, 2 ** 48 - 1);

// 固定随机种子（settings.other.seed）：给了整数就用它（图/视频的种子节点），否则返回 null＝用随机种子。
// （唯一口径；media.js 与 buildImageWorkflow 也用它，故在此实现并再导出。）
export function resolveSeed(settings) {
  const s = settings?.other?.seed;
  return Number.isInteger(s) && s >= 0 ? s : null;
}

// 出片模板（用户 2026-10-17）：换成他给的「文武双全」终极版；旧模板仍能被构建器识别（测试/回退用）。
// 2026-10-19 用户提：草稿验证想试老工作流（hybrid，单次采样、更快）——用环境变量 V2_VIDEO_TEMPLATE=hybrid 切，
// 默认仍是 ultimate（不改变正常出片口径）。
export const VIDEO_TEMPLATE = process.env.V2_VIDEO_TEMPLATE === "hybrid" ? "minimax_h3_hybrid.json" : ULTIMATE_TEMPLATE;

// **按档位选模板**（用户 2026-10-21 定）：草稿档走 hybrid（单次采样、快），正片档走 ultimate。
//   原因：终极模板的二采（精修）不管分辨率多小都慢——草稿档只是拿来看提示词/走位对不对，不需要二采。
//   环境变量 V2_VIDEO_TEMPLATE 仍可**整体**覆盖两档（测试/回退用）。
// **按档位 + 段模式选模板**（用户 2026-10-22 追加武戏）：
//   · mode=武戏（打斗/动作幅度大）→ 武戏专用模板（终极模板 + H3_Combat_V2/H3_Fight_Flow_V1/Motion_Repair_V2 LoRA）；
//   · 其余：草稿档＝hybrid（单次采样、快），正片档＝ultimate；
//   · 环境变量 V2_VIDEO_TEMPLATE（hybrid/ultimate）仍可**整体**覆盖（测试/回退用），优先于模式。
//   mode 的唯一口径见 lib/validate.js:SEGMENT_MODES（文戏/武戏/环境）。
// 2026-12-03 开源化：模板文件名可在 settings.generation.templates.{draft,final,combat} 里改；
//   没配就沿用项目自带（hybrid / ultimate / combat）。环境变量仍可整体覆盖（测试/回退用）。
export function videoTemplateFor(tier, mode = "", settings = null) {
  const env = String(process.env.V2_VIDEO_TEMPLATE || "").trim();
  if (env === "hybrid") return "minimax_h3_hybrid.json";
  if (env === "ultimate") return ULTIMATE_TEMPLATE;
  const conf = settings?.generation?.templates || {};
  if (String(mode || "").trim() === "武戏") return String(conf.combat || "").trim() || COMBAT_TEMPLATE;
  if (tier === "draft") return String(conf.draft || "").trim() || "minimax_h3_hybrid.json";
  const customFinal = String(conf.final || "").trim();
  // 正片可选「潜空间接续」：开关打开且没自定义模板（或自定义仍是标准终极模板）→ 用带 970/59/72 的变体。
  //   自定义了别的 final 模板时**尊重用户配置**，不擅自替换。
  if (settings?.generation?.final?.useMotionContext === true && (!customFinal || customFinal === ULTIMATE_TEMPLATE)) {
    return ULTIMATE_MOTION_TEMPLATE;
  }
  return customFinal || ULTIMATE_TEMPLATE;
}
const REF_NODE = "960";
const REF_AUDIO_PLACEHOLDER = "18"; // 模板自带的那一个占位 LoadAudio（构建时摘掉，按实际条数动态建）
const REF_AUDIO_BASE = 9100;        // 参考音频的动态 LoadAudio 节点号（9100..9102，与参考图 9000.. 对称）
// 参考视频（3D 预演＝<Video 1>）：960 的 ref_videos 也是 autogrow（prefix=ref_video_）。
//   **旧构建器以前只接了 ref_images / ref_audios，预演视频上传了却从没挂上**（2026-10-28 实障）——
//   提示词里写着 <Video 1>，工作流里却没有这条输入，成片自然只能靠文字与环境图猜。
const REF_VIDEO_BASE = 9200;        // 动态 VHS_LoadVideo 节点号（9200..9202，避开 9100 音频）
export const H3_REF_VIDEO_MAX = 3;
// 参考视频的降载口径（与终极模板一致）：宽度默认 480；帧率**必须用本片 fps**——
//   H3 原生 24fps，把 24fps 的预演降到 8fps 再按 24fps 播放＝动作快 3 倍。
const REF_VIDEO_DEFAULT_WIDTH = 480;
// H3 的 ref_audios 是 autogrow（prefix=ref_audio_，min 0、**max 3**）——见 /object_info/MiniMaxH3ReferenceToVideo。
export const H3_REF_AUDIO_MAX = 3;
const PREV_VIDEO = "970";
const MOTION_CONTEXT = "59";
const TRIM = "72";
const DRAFT_GUIDER = "36";
const VIDEO_SAVE = "48";
const TAIL_SAVE = "165";
const TAIL_EXTRACTOR = "164";
const DRAFT_DECODE = "38";
const DRAFT_DECODE_AUDIO = "39";
const DRAFT_RESOLUTION = "26";   // ResolutionSelector：草稿分辨率（aspect_ratio + megapixels）
const FINAL_RESOLUTION = "27";   // ResolutionSelector：正片分辨率（aspect_ratio + megapixels）
const DRAFT_SCHEDULER = "22";    // BasicScheduler：粗采步数（草稿档）
const FINAL_SCHEDULER = "23";    // BasicScheduler：精修步数（正片档）
const DRAFT_SEED = "19";
const DURATION = "143";
const PROMPT_NODE = "151";
// 精修支路＝正片档专属支路（草稿档整条摘除）：分辨率选择器 27 ＋ 精修采样链 23/20/44/45。
// 如实标注：模板里 27 号原本**没有下游消费者**（旧仓库把它标为"精修分辨率(兼容保留)"）；
// 本层在正片档把条件节点 960 的 width/height 接到 27 号，让 generation.final.* 真正决定成片像素（见 buildVideoWorkflow）。
const REFINE_SAMPLING_NODES = ["23", "20", "44", "45", "27"];
const UPSCALE_CHAIN_NODES = ["809", "810", "811"];
// 潜空间放大链的三个节点：809 分离 AV 潜空间、810 3D 放大、811 合并 AV 潜空间。
const SEPARATE_NODE = "809";
const UPSCALE_NODE = "810";
const CONCAT_NODE = "811";
const REFINE_SAMPLER = "45";
const REFINE_DECODE_NODES = ["46", "47"];
const FRAME_COUNT_NODE = "150";

// —— 出片：时长与 fps 的唯一口径（设置 → 模板）——
// H3 输出时长的**硬规格**（官方）：**4~15 秒、只能是整数**。分段给的 estSeconds 越界/非整数 → 这里**夹到合法值**，
// 并由调用方把它如实写进日志（durationSource 会注明"原值 X 已夹到 Y"）——不静默改、也不发出规格外的请求。
export const H3_DURATION_MIN = 4;
export const H3_DURATION_MAX = 15;
export function clampH3Duration(value) {
  const n = Math.round(Number(value) || 0);
  if (!Number.isFinite(n) || n <= 0) return H3_DURATION_MAX;
  return Math.min(H3_DURATION_MAX, Math.max(H3_DURATION_MIN, n));
}
// 时长优先级（写清）：**分段给了 estSeconds 就用分段的**；没给才用设置里的默认每段时长。两者都过 H3 规格。
export function resolveDurationSeconds(segmentEstSeconds, settings) {
  const est = Number(segmentEstSeconds);
  if (Number.isFinite(est) && est > 0) return clampH3Duration(est);
  const def = Number(settings?.generation?.defaultDuration);
  return clampH3Duration(Number.isFinite(def) && def > 0 ? def : H3_DURATION_MAX);
}
// fps：设置 generation.fps（默认 24）。模板里帧数公式（节点 150）与输出帧率（节点 48/72/970）都按它写。
export function resolveFps(settings) {
  const fps = Number(settings?.generation?.fps);
  return Number.isFinite(fps) && fps >= 1 && fps <= 120 ? Math.floor(fps) : 24;
}
// H3 的帧数不是自由值，必须落在 17g+5 网格上（模板原式如此，只把 24 换成可配置的 fps）。
function frameExpression(fps) {
  return `max(5, round(a * ${fps})) + (5 - (max(5, round(a * ${fps})) % 17)) % 17`;
}
// 如实声明（不假装 fps 是随便改的）：H3 时序模型原生 24fps，非 24 属实验性。
export const FPS_NOTE = "fps 真写入模板（帧数公式 150、裁帧 72、成片 48、接续载入 970）；"
  + "但 H3 时序模型原生 24fps 训练，改成其它值会同时改变总帧数（≈时长×fps）与播放帧率，属实验性，不保证画面质量。";

// 构建"某一段"的 H3 计算图（**档位 → 支路 → 节点 的映射只在本函数**）：
//   · 草稿档（tier="draft"）：只跑粗采（节点 26 分辨率 / 节点 22 步数），整条精修支路与放大链摘除 → 成片像素＝草稿档。
//   · 正片档（tier="final"）：把条件节点 960 的分辨率接到 27 号（模板里 27 号原本无下游——旧仓库标注"兼容保留"），
//     成片像素由 generation.final.* 决定；再按**两个独立开关**决定跑哪几步（默认全开＝完整两步）：
//       useLatentUpscale=true  → 809 → 810（放大 ×latentUpscale）→ 811 合并
//       useSecondPass=true     → 811 → 45 精修（← 23 的 steps/denoise）
//       解码（46/47）：精修开 → 吃 45；精修关但放大开 → 吃 811；两者都关 → 吃 809（粗采直出）。
//     启停**只改接线/引用、不删模板节点**（不用的支路只是不再被下游引用；模板文件本身从不被改写）。
// T5/T6：第 n>1 段接入模板自带**接续链**（970 上一段成片 → 59 运动上下文 → 72 裁衔帧 → 48 成片）；
// 第 1 段（无上一段成片）摘除接续链，粗采 guider 直吃 960 的条件。**接续可用与否如实记录，不假装。**
// 导出供结构自检（verify 脚本直接断言接续链接线，不用真跑 GPU）。
export function buildVideoWorkflow({ workflow, prompt, durationSeconds, refUploads, audioUploads = [], refVideos = [], prevVideo = "", jobId, segmentIndex, settings, tier = "final", refVideoForceRate = 0, refVideoWidth = REF_VIDEO_DEFAULT_WIDTH }) {
  const generation = settings?.generation || {};
  const tierName = tier === "draft" ? "draft" : "final";
  const duration = resolveDurationSeconds(durationSeconds, settings);
  const fps = resolveFps(settings);
  const fixedSeed = resolveSeed(settings);
  const draft = resolveTier(settings, "draft");
  const final = resolveTier(settings, "final");
  const aspectRatio = String(generation.aspectRatio || "16:9 (Widescreen)");
  // 终极模板（用户 2026-10-17）：节点/采样链全部不同 → 交给专用构建器；旧模板继续走下面这条。
  if (isUltimateTemplate(workflow)) {
    return buildUltimateVideoWorkflow({
      workflow, prompt, durationSeconds: duration, fps, seed: fixedSeed,
      refUploads, audioUploads, refVideos, prevVideo, jobId, segmentIndex, settings, tier: tierName,
      // 参考视频按本片 fps 注入（0/未给＝沿用本片 fps）；宽度沿用默认 480。
      refVideoForceRate: Number(refVideoForceRate) > 0 ? Number(refVideoForceRate) : fps,
      refVideoWidth,
    });
  }
  workflow[DURATION].inputs.value = duration;
  workflow[PROMPT_NODE].inputs.value = String(prompt || "");
  workflow[DRAFT_SEED].inputs.noise_seed = fixedSeed ?? randomSeed();
  if (fixedSeed !== null && workflow["20"]?.inputs) workflow["20"].inputs.noise_seed = fixedSeed;
  // —— 草稿档：分辨率倍率（节点 26）+ 采样步数（节点 22）——
  workflow[DRAFT_RESOLUTION].inputs.aspect_ratio = aspectRatio;
  workflow[DRAFT_RESOLUTION].inputs.megapixels = draft.megapixels;
  if (workflow[DRAFT_SCHEDULER]?.inputs) workflow[DRAFT_SCHEDULER].inputs.steps = draft.steps;
  // —— 正片档：分辨率倍率（节点 27）+ 精修步数（节点 23）——
  // 精修支路（27 分辨率选择器 / 23 精修步数）**只在正片档保留**（草稿档整条摘除，见下）；值一律来自 generation.final.*。
  if (workflow[FINAL_RESOLUTION]?.inputs) {
    workflow[FINAL_RESOLUTION].inputs.aspect_ratio = aspectRatio;
    workflow[FINAL_RESOLUTION].inputs.megapixels = final.megapixels;
  }
  if (workflow[FINAL_SCHEDULER]?.inputs) workflow[FINAL_SCHEDULER].inputs.steps = final.steps;
  // 二次采样（精修）去噪强度：写进节点 23（喂精修采样器 45）。只做轻微重采样，不推翻粗采结果。
  if (workflow[FINAL_SCHEDULER]?.inputs) workflow[FINAL_SCHEDULER].inputs.denoise = final.denoise;
  // 帧数公式（节点 150）：把写死的 24 参数化成配置的 fps
  workflow[FRAME_COUNT_NODE].inputs.expression = frameExpression(fps);
  // 输出帧率（节点 48）＋ 接续链里的裁帧（72）/ 上一段成片载入帧率（970）
  workflow[VIDEO_SAVE].inputs.frame_rate = fps;
  if (workflow[TRIM]?.inputs) workflow[TRIM].inputs.fps = fps;
  if (workflow[PREV_VIDEO]?.inputs) workflow[PREV_VIDEO].inputs.force_rate = fps;

  const base = `v2/${safeName(jobId, "job")}/seg${String(segmentIndex).padStart(3, "0")}`;
  workflow[VIDEO_SAVE].inputs.filename_prefix = base;
  workflow[TAIL_SAVE].inputs.filename_prefix = `${base}_tail`;

  // 参考音频（人声固定）：960 的 `ref_audios` 是 autogrow（prefix=ref_audio_，**最多 3 条**，用户 2026-10-07 指出）。
  //   本层**按实际条数**动态建 LoadAudio(9100+i) 并接到 `ref_audios.ref_audio_i`；
  //   先摘掉模板自带的占位线（节点 18 → ref_audio_0），保证**不残留、不重复**（没提供＝一条都不挂，不会拿空音频去跑）。
  //   入口（用户 2026-10-07）＝任务集里的「音频参考」（jobSettings.audioRefs，最多 3 条；media.js 会先逐条上传到 ComfyUI）。
  if (workflow[REF_NODE]?.inputs) {
    for (const key of Object.keys(workflow[REF_NODE].inputs)) {
      if (key.startsWith("ref_audios.")) delete workflow[REF_NODE].inputs[key];
    }
  }
  delete workflow[REF_AUDIO_PLACEHOLDER];
  const audioList = (Array.isArray(audioUploads) ? audioUploads : []).filter((a) => a && a.filename).slice(0, H3_REF_AUDIO_MAX);
  audioList.forEach((upload, index) => {
    const nodeId = String(REF_AUDIO_BASE + index);
    workflow[nodeId] = { inputs: { audio: String(upload.filename) }, class_type: "LoadAudio", _meta: { title: `参考音频 ${index + 1}（人声固定）：${upload.label || ""}` } };
    workflow[REF_NODE].inputs[`ref_audios.ref_audio_${index}`] = [nodeId, 0];
  });

  // 参考图：每张先上传到 ComfyUI 的 input 目录，再挂一个 LoadImage 节点，按 ref_image_0.. 注入
  (refUploads || []).slice(0, 9).forEach((upload, index) => {
    const nodeId = String(9000 + index);
    workflow[nodeId] = { inputs: { image: upload.filename }, class_type: "LoadImage", _meta: { title: `参考图 ${index + 1}：${upload.label || ""}` } };
    workflow[REF_NODE].inputs[`ref_images.ref_image_${index}`] = [nodeId, 0];
  });

  // 参考视频（3D 预演＝<Video 1>）：挂 VHS_LoadVideo → 960 的 ref_videos.ref_video_i。
  //   **以前这里没有这段**：预演视频上传了、日志也写了"已注入"，但工作流里根本没有这条输入（2026-10-28 实障）。
  //   先摘掉模板可能自带的占位键，再按实际条数建节点（与参考图/音频同一口径）。
  if (workflow[REF_NODE]?.inputs) {
    for (const key of Object.keys(workflow[REF_NODE].inputs)) {
      if (key.startsWith("ref_videos.")) delete workflow[REF_NODE].inputs[key];
    }
  }
  const refVideoList = (Array.isArray(refVideos) ? refVideos : []).filter((u) => u && u.filename).slice(0, H3_REF_VIDEO_MAX);
  // 帧率默认 **8**（历史实测口径：减少参考帧数、避免拖慢）；显式传了才用传的值。
  const refFps = Number(refVideoForceRate) > 0 ? Math.round(Number(refVideoForceRate)) : 8;
  const refWidth = Number(refVideoWidth) > 0 ? Math.round(Number(refVideoWidth)) : REF_VIDEO_DEFAULT_WIDTH;
  refVideoList.forEach((upload, index) => {
    const nodeId = String(REF_VIDEO_BASE + index);
    workflow[nodeId] = {
      inputs: {
        video: String(upload.filename), force_rate: refFps,
        custom_width: refWidth, custom_height: 0, frame_load_cap: 0,
        skip_first_frames: 0, select_every_nth: 1, format: "AnimateDiff",
      },
      class_type: "VHS_LoadVideo",
      _meta: { title: `参考视频 ${index + 1}（3D 预演）：${upload.label || ""}` },
    };
    workflow[REF_NODE].inputs[`ref_videos.ref_video_${index}`] = [nodeId, 0];
  });

  let decodeImages;
  let decodeAudio;
  if (tierName === "draft") {
    // 草稿档＝按档位**关闭精修支路**：只跑粗采（分辨率 26 / 步数 22），草稿解码直出。
    // 关闭方式＝不把精修支路（23/20/44/45/27）、放大链（809/810/811）、精修解码（46/47）放进提交图
    // （ComfyUI API 格式下"不进入提交图"就是关闭支路的唯一方式；模板文件本身**从不被改写**）。
    for (const nodeId of REFINE_SAMPLING_NODES) delete workflow[nodeId];
    for (const nodeId of [...UPSCALE_CHAIN_NODES, ...REFINE_DECODE_NODES]) delete workflow[nodeId];
    decodeImages = DRAFT_DECODE;
    decodeAudio = DRAFT_DECODE_AUDIO;
    workflow[TAIL_EXTRACTOR].inputs.images = [DRAFT_DECODE, 0];
  } else {
    // 正片档＝两个**独立开关**决定这次跑哪几步（默认全开＝原有的完整两步）。启停**只改接线/引用、不删模板节点**：
    //   ① 条件节点 960 的 width/height **恒**吃 27 号（正片档基础分辨率，来自 generation.final.*）；
    //   ② 潜空间 3D 放大（810，useLatentUpscale）：倍率取 final.latentUpscale（写进 810 的 mode / mode.scale）；
    //   ③ 合并（811）：video_latent 吃 810（放大）或 809（不放大）、audio_latent 恒吃 809[1]（音频不动）；
    //   ④ 精修二次采样（45，useSecondPass）：sigmas 吃 23（steps + denoise）、latent 吃 811 —— 在**放大后的**潜空间上精修；
    //   ⑤ 解码（46/47）：精修开 → 吃 45；精修关但放大开 → 吃 811；两者都关 → 吃 809（粗采直出，按正片档分辨率）。
    workflow[REF_NODE].inputs.width = [FINAL_RESOLUTION, 0];
    workflow[REF_NODE].inputs.height = [FINAL_RESOLUTION, 1];
    const useUpscale = final.useLatentUpscale !== false;
    const useSecondPass = final.useSecondPass !== false;
    if (useUpscale && workflow[UPSCALE_NODE]?.inputs) {
      workflow[UPSCALE_NODE].inputs.mode = "scale by multiplier";
      workflow[UPSCALE_NODE].inputs["mode.scale"] = final.latentUpscale;
    }
    if (workflow[CONCAT_NODE]?.inputs) workflow[CONCAT_NODE].inputs.video_latent = [useUpscale ? UPSCALE_NODE : SEPARATE_NODE, 0];
    if (workflow[REFINE_SAMPLER]?.inputs) {
      workflow[REFINE_SAMPLER].inputs.sigmas = [FINAL_SCHEDULER, 0];
      workflow[REFINE_SAMPLER].inputs.latent_image = [CONCAT_NODE, 0];
    }
    // 解码源（46 视频 / 47 音频）：精修开 → 45[0]；精修关但放大开 → 811[0]；两者都关 → 809[0] 视频 / 809[1] 音频。
    if (workflow["46"]?.inputs) workflow["46"].inputs.samples = useSecondPass ? [REFINE_SAMPLER, 0] : (useUpscale ? [CONCAT_NODE, 0] : [SEPARATE_NODE, 0]);
    if (workflow["47"]?.inputs) workflow["47"].inputs.samples = useSecondPass ? [REFINE_SAMPLER, 0] : (useUpscale ? [CONCAT_NODE, 0] : [SEPARATE_NODE, 1]);
    decodeImages = "46";
    decodeAudio = "47";
    workflow[TAIL_EXTRACTOR].inputs.images = ["46", 0];
  }

  if (prevVideo) {
    // 接续链保留：970（上一段成片）→59（运动上下文）→72（裁掉衔接帧）→48（成片）
    workflow[PREV_VIDEO].inputs.video = String(prevVideo);
    workflow[DRAFT_GUIDER].inputs.conditioning = [MOTION_CONTEXT, 0];
    workflow[TRIM].inputs.images = [decodeImages, 0];
    workflow[TRIM].inputs.audio = [decodeAudio, 0];
    workflow[VIDEO_SAVE].inputs.images = [TRIM, 0];
    workflow[VIDEO_SAVE].inputs.audio = [TRIM, 1];
  } else {
    // 独立单段：没有上一段成片，摘掉接续链，草稿 guider 直接吃 960 的条件
    delete workflow[PREV_VIDEO];
    delete workflow[MOTION_CONTEXT];
    delete workflow[TRIM];
    workflow[DRAFT_GUIDER].inputs.conditioning = [REF_NODE, 0];
    workflow[VIDEO_SAVE].inputs.images = [decodeImages, 0];
    workflow[VIDEO_SAVE].inputs.audio = [decodeAudio, 0];
  }
  return workflow;
}

// 从**已构建好的计算图**里如实读出两档实际写进模板节点的值（供日志/接口/验证①）。
// 草稿档图里精修/放大支路节点不存在 → present:false（如实说"该档没有这条支路"，不假装写了）。
// reachableNodes＝从成片输出（48）沿引用反查"真正会被 ComfyUI 执行的节点"（未接线的支路不算数）。
function reachableNodes(workflow, rootId) {
  const seen = new Set();
  const stack = [String(rootId)];
  while (stack.length) {
    const id = stack.pop();
    if (!id || seen.has(id) || !workflow[id]) continue;
    seen.add(id);
    for (const value of Object.values(workflow[id].inputs || {})) {
      if (Array.isArray(value) && typeof value[0] === "string") stack.push(value[0]);
    }
  }
  return seen;
}

export function describeTierNodeValues(workflow, settings) {
  if (isUltimateTemplate(workflow)) return describeUltimateTierNodeValues(workflow, settings);
  const readRes = (id) => {
    const inputs = workflow?.[id]?.inputs;
    return inputs ? { present: true, aspectRatio: String(inputs.aspect_ratio || ""), megapixels: inputs.megapixels ?? null } : { present: false, aspectRatio: "", megapixels: null };
  };
  const readScheduler = (id) => {
    const inputs = workflow?.[id]?.inputs;
    return inputs ? { present: true, steps: inputs.steps ?? null, denoise: inputs.denoise ?? null, scheduler: String(inputs.scheduler || "") } : { present: false, steps: null, denoise: null, scheduler: "" };
  };
  const up = workflow?.[UPSCALE_NODE]?.inputs;
  // 实际接线（如实回读）：谁被下游引用 → 谁才会真正被执行。
  const reach = workflow ? reachableNodes(workflow, VIDEO_SAVE) : new Set();
  return {
    draft: { ...resolveTier(settings, "draft"), resolutionNode: DRAFT_RESOLUTION, stepsNode: DRAFT_SCHEDULER, resolution: readRes(DRAFT_RESOLUTION), scheduler: readScheduler(DRAFT_SCHEDULER), upscale: { present: Boolean(workflow?.[UPSCALE_NODE]) } },
    final: {
      ...resolveTier(settings, "final"), resolutionNode: FINAL_RESOLUTION, stepsNode: FINAL_SCHEDULER,
      resolution: readRes(FINAL_RESOLUTION), scheduler: readScheduler(FINAL_SCHEDULER),
      // 潜空间放大节点 810 实际写进的值（mode + mode.scale）
      upscale: up ? { present: true, mode: String(up.mode || ""), scale: up["mode.scale"] ?? null } : { present: false, mode: "", scale: null },
    },
    resolutionFanout: String(workflow?.[REF_NODE]?.inputs?.width?.[0] || ""), // 条件节点 960 实际吃哪个分辨率选择器（草稿=26 / 正片=27）
    // 正片档完整两步的接线（如实回读）：分离 809 → 放大 810 → 合并 811 → 精修 45 → 解码 46/47
    upscaleChain: {
      separate: Boolean(workflow?.[SEPARATE_NODE]), upscale: Boolean(workflow?.[UPSCALE_NODE]), concat: Boolean(workflow?.[CONCAT_NODE]),
      concatVideoSource: String(workflow?.[CONCAT_NODE]?.inputs?.video_latent?.[0] || ""),
      refineLatentSource: String(workflow?.[REFINE_SAMPLER]?.inputs?.latent_image?.[0] || ""),
      refineSigmasSource: String(workflow?.[REFINE_SAMPLER]?.inputs?.sigmas?.[0] || ""),
      decodeVideoSource: String(workflow?.["46"]?.inputs?.samples?.[0] || ""),
      decodeAudioSource: String(workflow?.["47"]?.inputs?.samples?.[0] || ""),
      // 这次真正会被执行的支路（从输出 48 反查；未接线的不算）
      active: {
        latentUpscale: reach.has(UPSCALE_NODE),
        secondPass: reach.has(REFINE_SAMPLER),
        concat: reach.has(CONCAT_NODE),
        separate: reach.has(SEPARATE_NODE),
      },
    },
  };
}

// 出片"这次到底做了几步"的**人话**（唯一实现）：只按 resolved 开关/参数如实拼一句，不猜内容。
// 供出片日志（media.js）与结构验证直接引用；客户端 log_mapper 原样展示这句。
// **口径**：先写「正片定义」＝按正片档分辨率/步数出片；再把潜空间放大与二次采样作为**两个可选增强**，
// 逐个标明「已启用/未启用」——**绝不把可选增强写成正片的固有描述**（这是根因：曾把 1.5× 写成"正片档"的定义，
// 让总控误以为正片就该放大 → 在显存不够的节点上出片 OOM，用户 2026-10-06 点名）。
export function describeVideoPipeline(settings, tier = "final") {
  if (tier === "draft") return "草稿档：只跑粗采直出（不放大、不精修）";
  const f = resolveTier(settings, "final");
  const up = f.useLatentUpscale !== false ? `已启用（${f.latentUpscale}×）` : "未启用";
  const second = f.useSecondPass !== false ? `已启用（denoise ${f.denoise}）` : "未启用";
  return `正片档：${f.approxPixels}、${f.steps} 步；潜空间放大＝${up}；二次采样＝${second}`;
}

// 正片档的**事实文本**（每轮给总控注入；唯一口径，复用上面的 describeVideoPipeline）：
// 把「正片的定义」与「两个可选增强的开关状态」分开写清楚，让总控一眼分清二者，别再拿增强当定义。
// 草稿档另行由【出片计划】事实文本说明（草稿＝便宜预览、先过帧级早筛再决定正片）。
export function finalTierFactText(settings) {
  const f = resolveTier(settings, "final");
  const enhancing = f.useLatentUpscale !== false || f.useSecondPass !== false;
  const tail = enhancing
    ? "这两项增强会显著增加显存与耗时（显存不够的节点上有 OOM 风险），但**不改变正片的定义**。"
    : "本次不做增强＝按正片档分辨率粗采直出（等同直出）；正片的定义不变。";
  return `【正片档定义】正片档＝按 generation.final（${f.approxPixels}、${f.steps} 步）出片；`
    + "潜空间放大 / 二次采样是**可选增强，不是正片的定义**。"
    + `${describeVideoPipeline(settings, "final")}。${tail}`;
}
