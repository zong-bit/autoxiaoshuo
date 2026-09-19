// 期7：runSegmentInner 拆出的参考注入方法（mixin 到原型，this 调用点零改动）。
import fs from "node:fs/promises";
import path from "node:path";
import { extractAudioFromVideo, probeVideo, splitVideoSegment } from "../qc.js";
import { JOBS_DIR } from "../settings.js";

export const renderInjectMethods = {
  // 动作迁移模式（pipeline=actionMigrate）：把用户上传的原始参考视频按各段时长自动切割，
  // 每段注入完整视频片段作为动作/运镜参考（source="actionMigrate" 走 workflow.js 全长加载），
  // 同时从片段中提取音频轨作为原始音频参考（覆盖 LLM 自动配音）。
  async injectActionMigrateRef(job, segment, index, promptResult) {
    if (
      job.options.engine === "demo" ||
      job.options.pipeline !== "actionMigrate" ||
      !promptResult
    ) {
      return;
    }
    // 动作迁移模式没有 LLM 环节，promptResult.refVideos 可能是 undefined——
    // 这里补成空数组，保证下面的切割注入逻辑一定会执行（否则会静默跳过、无任何日志）
    if (!Array.isArray(promptResult.refVideos)) {
      promptResult.refVideos = [];
    }
    // 找到 action_ref_video.* 源文件
    let actionRefSrc = null;
    for (const ext of [".mp4", ".webm", ".mov", ".avi", ".mkv", ".m4v"]) {
      const candidate = path.join(JOBS_DIR, job.id, `action_ref_video${ext}`);
      try {
        await fs.access(candidate);
        actionRefSrc = candidate;
        break;
      } catch {}
    }
    if (!actionRefSrc) {
      if (index === 0) {
        // 只在第一段报警，避免每段都报
        this.addEvent(
          job,
          "warning",
          `pipeline=动作迁移但任务目录下未找到 action_ref_video.*，本段按普通流程生成`,
        );
      }
      return;
    }
    // 计算当前段在原始视频中的起始偏移
    let offsetSec = 0;
    for (let k = 0; k < index; k++) {
      offsetSec += Number(job.segments?.[k]?.durationSeconds || job.options.defaultDuration || 10);
    }
    const segDuration = Number(segment.durationSeconds || job.options.defaultDuration || 10);
    // 探测源视频总时长，做容错（不够则循环；超出则截断）
    let probe;
    try {
      probe = await probeVideo(actionRefSrc);
    } catch {
      probe = { durationSeconds: null };
    }
    const totalSec = Number(probe.durationSeconds) || 0;
    let actualOffset = offsetSec;
    if (totalSec > 0 && actualOffset + segDuration > totalSec) {
      if (actualOffset < totalSec) {
        // 剩余不够，但能凑一点，只切到末尾
      } else {
        // 完全超出——循环回开头
        actualOffset = actualOffset % totalSec;
      }
    }
    const segBase = path.join(JOBS_DIR, job.id, "action_segments", `seg_${String(index + 1).padStart(2, "0")}`);
    await fs.mkdir(path.dirname(segBase), { recursive: true });
    const segVideoPath = `${segBase}.mp4`;
    const segAudioPath = `${segBase}.wav`;
    try {
      this.addEvent(
        job,
        "status",
        `第 ${index + 1} 段 [动作迁移] 切割原始参考视频：偏移 ${actualOffset.toFixed(1)}s，时长 ${segDuration}s`,
      );
      await splitVideoSegment(actionRefSrc, actualOffset, segDuration, segVideoPath);
      try {
        await extractAudioFromVideo(segVideoPath, segAudioPath);
      } catch (audioErr) {
        this.addEvent(job, "warning", `第 ${index + 1} 段 [动作迁移] 提取音频失败，本段回退模型自动配音：${audioErr.message}`);
      }
      // 注入 refVideos（放在最前面，最高优先级）
      promptResult.refVideos = [
        {
          source: "actionMigrate",
          path: segVideoPath,
          label: `原始参考·动作迁移（段 ${index + 1}）`,
          durationSeconds: segDuration,
          fullVideo: true,
        },
        ...promptResult.refVideos,
      ];
      // 提示词已在 generateScenePrompt 按官方 R2V 六段式构造（subject_definitions /
      // summary / retention_analysis / detailed_description / overall_soundscape /
      // non_diegetic_music），此处不再叠加 header 前缀，避免重复指令冲突
      // 注入 refAudios（覆盖默认角色音色参考）
      const actionAudios = promptResult.actionAudios || [];
      if (probe.hasAudio !== false) {
        actionAudios.push({ path: segAudioPath, label: `原始参考·音轨（段 ${index + 1}）` });
        promptResult.actionAudios = actionAudios;
      }
      this.addEvent(
        job,
        "status",
        `第 ${index + 1} 段 [动作迁移] 已注入：动作参考视频（${segDuration}s）${probe.hasAudio !== false ? "＋原始音轨" : ""}`,
      );
    } catch (splitErr) {
      // 用户定稿（2026-09-10）：切割失败必须停下——否则"动作迁移"静默退化成普通文生视频，
      // 用户以为在迁移动作、实际画面全靠模型瞎编。宁可报错也不要废片。
      this.addEvent(job, "error", `第 ${index + 1} 段 [动作迁移] 切割参考视频失败：${splitErr.message}`);
      throw new Error(`[动作迁移] 第 ${index + 1} 段切割参考视频失败：${splitErr.message}`);
    }
  },
};
