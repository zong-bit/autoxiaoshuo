// 媒体能力表（**唯一口径**，2026-10-20）：从**实际模板常量与设置**读，不另抄一份数值。
// 用途：生成前先校验（参考图/视频/音频条数、时长、帧数网格），不合法就**不提交 GPU**、如实说清。
// 铁律：只描述"模板实际支持什么"，不承诺模型效果；数据来源变了这里自动跟着变。
import { resolveTier } from "./settings.js";
import { resolveFps, videoTemplateFor, H3_DURATION_MIN, H3_DURATION_MAX } from "./videoWorkflow.js";
import { ultimateFrameCount, ULTIMATE_REF_LIMITS } from "./videoWorkflowUltimate.js";

export function describeMediaCapabilities(settings, { tier = "final", mode = "" } = {}) {
  const tierName = tier === "draft" ? "draft" : "final";
  const conf = resolveTier(settings, tierName);
  const fps = resolveFps(settings);
  return {
    // 模板如实标明：武戏段走武戏模板（节点/采样链与终极模板一致，多挂四个动作 LoRA）。
    template: videoTemplateFor(tierName, mode, settings),
    tier: tierName,
    fps,
    resolution: {
      megapixels: conf.megapixels,
      width: conf.width,
      height: conf.height,
      steps: conf.steps,
      timeoutMinutes: conf.timeoutMinutes,
    },
    seconds: { min: H3_DURATION_MIN, max: H3_DURATION_MAX },
    frames: (seconds) => ultimateFrameCount(seconds, fps),
    frameGrid: `17g+5（${H3_DURATION_MIN}s→${ultimateFrameCount(H3_DURATION_MIN, fps)} 帧，${H3_DURATION_MAX}s→${ultimateFrameCount(H3_DURATION_MAX, fps)} 帧）`,
    refs: { ...ULTIMATE_REF_LIMITS },
  };
}

// 生成前校验：只查"模板会静默丢弃/夹值"的结构项。
// 返回 { ok, errors[], capabilities }；errors 非空＝**不要提交**。
export function validateVideoRequest({ settings, tier = "final", mode = "", imageCount = 0, videoCount = 0, audioCount = 0 } = {}) {
  const capabilities = describeMediaCapabilities(settings, { tier, mode });
  const errors = [];
  const images = Number(imageCount) || 0;
  const videos = Number(videoCount) || 0;
  const audios = Number(audioCount) || 0;
  if (images > capabilities.refs.images) {
    errors.push(`参考图 ${images} 张 > 模板上限 ${capabilities.refs.images} 张（超出的会被模板静默 slice 掉，出片会少图）——请先精简 refs.json`);
  }
  if (videos > capabilities.refs.videos) {
    errors.push(`参考视频 ${videos} 条 > 模板上限 ${capabilities.refs.videos} 条（超出的会被丢弃）——只保留 3D 预演这一条`);
  }
  if (audios > capabilities.refs.audios) {
    errors.push(`参考音频 ${audios} 条 > 模板上限 ${capabilities.refs.audios} 条（任务设置最多 3 条）`);
  }
  return { ok: errors.length === 0, errors, capabilities };
}

// 给总控看的事实（每轮一条，短）：只写"能做几档、参考上限、时长/帧网格"。
export function mediaCapabilitiesFactText(settings) {
  const draft = describeMediaCapabilities(settings, { tier: "draft" });
  const final = describeMediaCapabilities(settings, { tier: "final" });
  return `【本任务媒体能力（程序从模板读出）】模板 ${final.template}；`
    + `草稿档 ${draft.resolution.width}×${draft.resolution.height}／${draft.resolution.steps} 步；`
    + `正片档 ${final.resolution.width}×${final.resolution.height}／${final.resolution.steps} 步；`
    + `时长 ${final.seconds.min}–${final.seconds.max} 秒；帧数 ${final.frameGrid}；`
    + `参考上限：图 ${final.refs.images} 张、视频 ${final.refs.videos} 条、音频 ${final.refs.audios} 条。`
    + "超上限的调用程序会**直接拒绝**（不提交 GPU）。";
}
