import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import sharp from "sharp";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const FFMPEG_CANDIDATES = () =>
  [
    process.env.FFMPEG_PATH,
    path.join(__dirname, "..", "bin", "ffmpeg.exe"),
    path.join(__dirname, "..", "bin", "ffmpeg"),
    "ffmpeg",
  ].filter(Boolean);

const FFPROBE_CANDIDATES = () =>
  [
    process.env.FFPROBE_PATH,
    path.join(__dirname, "..", "bin", "ffprobe.exe"),
    path.join(__dirname, "..", "bin", "ffprobe"),
    "ffprobe",
  ].filter(Boolean);

function runCapture(bin, args, timeoutMs = 60000) {
  return new Promise((resolve) => {
    const child = spawn(bin, args, { windowsHide: true });
    let stdout = "";
    let stderr = "";
    const timer = setTimeout(() => child.kill(), timeoutMs);
    child.stdout.on("data", (chunk) => {
      stdout += String(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr += String(chunk);
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      resolve({ error });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

function runToFile(args, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const errors = [];
    const tryNext = (index) => {
      const candidates = FFMPEG_CANDIDATES();
      if (index >= candidates.length) {
        reject(new Error(`ffmpeg 执行失败：${errors.join("；") || "没有可用 ffmpeg"}`));
        return;
      }
      const bin = candidates[index];
      const child = spawn(bin, args, { windowsHide: true });
      let stderr = "";
      let started = false;
      const timer = setTimeout(() => {
        child.kill();
        errors.push(`${bin} 超时`);
        tryNext(index + 1);
      }, timeoutMs);
      child.stderr.on("data", (chunk) => {
        stderr += String(chunk);
      });
      child.on("error", (error) => {
        clearTimeout(timer);
        if (started) {
          reject(new Error(`ffmpeg 启动失败：${error.message}`));
          return;
        }
        errors.push(`${bin} 不可用`);
        tryNext(index + 1);
      });
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code === 0) {
          resolve(true);
          return;
        }
        started = true;
        errors.push(`${bin} 退出码 ${code}：${stderr.slice(-300)}`);
        tryNext(index + 1);
      });
    };
    tryNext(0);
  });
}

function parseDurationText(text) {
  const match = String(text || "").match(/Duration:\s*(\d+):(\d{2}):(\d{2}\.\d+)/);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

export async function extractVideoFrame(videoPath, timestampSec, outputPath, timeoutMs = 60000) {
  await runToFile(
    [
      "-y",
      "-ss",
      String(Math.max(0, Number(timestampSec) || 0)),
      "-i",
      videoPath,
      "-frames:v",
      "1",
      "-q:v",
      "2",
      outputPath,
    ],
    timeoutMs,
  );
  try {
    await fs.access(outputPath);
  } catch {
    throw new Error(`抽帧失败：${path.basename(outputPath)} 未生成（时间点 ${timestampSec}s 可能超出视频时长）`);
  }
  return outputPath;
}

export async function probeVideo(videoPath, { forceFfmpegProbe = false } = {}) {
  let duration = null;
  let hasAudio = null;
  let sizeBytes = 0;
  try {
    sizeBytes = (await fs.stat(videoPath)).size;
  } catch {
    throw new Error(`视频文件不存在或不可读：${videoPath}`);
  }
  if (!forceFfmpegProbe) {
    for (const bin of FFPROBE_CANDIDATES()) {
      const result = await runCapture(bin, [
        "-v",
        "error",
        "-print_format",
        "json",
        "-show_format",
        "-show_streams",
        videoPath,
      ]);
      if (result.error) continue;
      try {
        const data = JSON.parse(result.stdout || "{}");
        duration = Number(data.format?.duration) || null;
        hasAudio = (data.streams || []).some((stream) => stream.codec_type === "audio");
        return { durationSeconds: duration, hasAudio, sizeBytes, prober: "ffprobe" };
      } catch {
        // 输出不是合法 JSON，换下一个候选。
      }
    }
  }
  const ffmpegResult = await runCapture(FFMPEG_CANDIDATES()[0], ["-i", videoPath], 30000);
  const text = `${ffmpegResult.stdout || ""}\n${ffmpegResult.stderr || ""}`;
  duration = parseDurationText(text);
  hasAudio = /Stream #\d+:\d+.*:\s*Audio:/.test(text);
  return { durationSeconds: duration, hasAudio, sizeBytes, prober: "ffmpeg" };
}

async function frameLumaStats(framePath) {
  const stats = await sharp(framePath).stats();
  const channels = stats.channels || [];
  if (!channels.length) return { mean: 128, stdev: 40 };
  const mean = channels.reduce((sum, ch) => sum + (ch.mean || 0), 0) / channels.length;
  const stdev = Math.min(...channels.map((ch) => ch.stdev || 0));
  return { mean: Math.round(mean * 10) / 10, stdev: Math.round(stdev * 10) / 10 };
}

function classifyFrame(label, { mean, stdev }) {
  if (stdev < 1.8 && mean < 6) return `${label}为纯黑画面（均值 ${mean}，方差 ${stdev}）`;
  if (stdev < 1.8 && mean > 250) return `${label}为纯白/过曝画面（均值 ${mean}，方差 ${stdev}）`;
  if (stdev < 1.8) return `${label}为纯色死画面（均值 ${mean}，方差 ${stdev}）`;
  return null;
}

// 视频切割：用 stream copy（-c copy）无损从 srcPath 切出 [startSec, startSec+durationSec] 片段。
// 若 stream copy 失败（关键帧不对齐导致开头画面/音频错乱），自动回退重编码。
export async function splitVideoSegment(srcPath, startSec, durationSec, dstPath, { timeoutMs = 120000 } = {}) {
  await fs.mkdir(path.dirname(dstPath), { recursive: true });
  const safeStart = Math.max(0, Number(startSec) || 0);
  const safeDuration = Math.max(0.1, Number(durationSec) || 10);
  // 先试无损 copy
  try {
    await runToFile(
      [
        "-y",
        "-ss",
        String(safeStart),
        "-i",
        srcPath,
        "-t",
        String(safeDuration),
        "-c",
        "copy",
        "-avoid_negative_ts",
        "make_zero",
        dstPath,
      ],
      timeoutMs,
    );
    await fs.access(dstPath);
    return dstPath;
  } catch {
    // 回退重编码，保证开头画面/音频精确
    await runToFile(
      [
        "-y",
        "-ss",
        String(safeStart),
        "-i",
        srcPath,
        "-t",
        String(safeDuration),
        "-c:v",
        "libx264",
        "-preset",
        "ultrafast",
        "-crf",
        "23",
        "-c:a",
        "aac",
        "-b:a",
        "128k",
        dstPath,
      ],
      timeoutMs * 2,
    );
    await fs.access(dstPath);
    return dstPath;
  }
}

// 从视频中提取音频轨为 WAV（16kHz 单声道 PCM，ComfyUI LoadAudio 兼容）。
export async function extractAudioFromVideo(srcPath, dstPath, { timeoutMs = 60000 } = {}) {
  await fs.mkdir(path.dirname(dstPath), { recursive: true });
  await runToFile(
    [
      "-y",
      "-i",
      srcPath,
      "-vn",
      "-acodec",
      "pcm_s16le",
      "-ar",
      "16000",
      "-ac",
      "1",
      dstPath,
    ],
    timeoutMs,
  );
  await fs.access(dstPath);
  return dstPath;
}

export async function runTechnicalQc(videoPath, { expectedSeconds = 0, requireAudio = true } = {}) {
  const issues = [];
  const probe = await probeVideo(videoPath);
  const durationSeconds = Number(probe.durationSeconds) || 0;
  if (!durationSeconds) {
    issues.push("无法解析视频时长（文件可能损坏）");
  } else if (expectedSeconds > 0) {
    if (durationSeconds < expectedSeconds * 0.55) {
      issues.push(`视频时长 ${durationSeconds.toFixed(1)} 秒明显短于预期 ${expectedSeconds} 秒（疑似截断）`);
    } else if (durationSeconds > expectedSeconds * 1.45) {
      issues.push(`视频时长 ${durationSeconds.toFixed(1)} 秒明显长于预期 ${expectedSeconds} 秒`);
    }
  }
  if (requireAudio && probe.hasAudio === false) {
    issues.push("没有音轨（H3 正常输出应带音轨，疑似渲染中断）");
  }
  if (probe.sizeBytes < 51200) {
    issues.push(`文件仅 ${(probe.sizeBytes / 1024).toFixed(0)}KB（疑似损坏或截断）`);
  }
  const frameIssues = [];
  if (durationSeconds > 0) {
    const outDir = path.join(
      process.env.TEMP || process.cwd(),
      `qc_${path.basename(videoPath, path.extname(videoPath))}_${Date.now()}`,
    );
    await fs.mkdir(outDir, { recursive: true });
    try {
      const targets = [
        { label: "首帧", seek: null },
        { label: "中段帧", seek: Math.max(0.1, durationSeconds / 2) },
        { label: "尾帧", seekEof: 0.2 },
      ];
      for (const target of targets) {
        const framePath = path.join(outDir, `${target.label}.jpg`);
        const args = ["-y"];
        if (target.seekEof !== undefined) {
          args.push("-sseof", `-${target.seekEof}`);
        } else if (target.seek !== null) {
          args.push("-ss", String(target.seek));
        }
        args.push("-i", videoPath, "-frames:v", "1", "-vf", "scale=96:-2", "-q:v", "4", framePath);
        try {
          await runToFile(args, 45000);
          const frame = await frameLumaStats(framePath);
          const problem = classifyFrame(target.label, frame);
          if (problem) frameIssues.push(problem);
        } catch {
          // 单帧抽取失败不视为质检失败（视频本身仍可播放）。
        }
      }
    } finally {
      await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    }
  }
  issues.push(...frameIssues);
  return {
    ok: issues.length === 0,
    issues,
    durationSeconds,
    hasAudio: probe.hasAudio,
    sizeBytes: probe.sizeBytes,
    prober: probe.prober,
  };
}
