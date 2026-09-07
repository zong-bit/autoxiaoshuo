import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function resolveFfmpeg() {
  const candidates = [
    process.env.FFMPEG_PATH,
    path.join(__dirname, "..", "bin", "ffmpeg.exe"),
    path.join(__dirname, "..", "bin", "ffmpeg"),
    "ffmpeg",
  ].filter(Boolean);
  return candidates;
}

function runFfmpeg(args, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const errors = [];
    let started = false;
    const tryNext = (index) => {
      if (index >= resolveFfmpeg().length) {
        reject(new Error(`ffmpeg 执行失败：${errors.join("；") || "没有可用 ffmpeg"}`));
        return;
      }
      const bin = resolveFfmpeg()[index];
      const child = spawn(bin, args, { windowsHide: true });
      const timer = setTimeout(() => {
        child.kill();
        errors.push(`${bin} 超时`);
        tryNext(index + 1);
      }, timeoutMs);
      let stderr = "";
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
        } else {
          started = true;
          errors.push(`${bin} 退出码 ${code}：${stderr.slice(-400)}`);
          tryNext(index + 1);
        }
      });
    };
    tryNext(0);
  });
}

// 从视频按固定间隔抽帧，返回 [{ path, approxSeconds }]
export async function extractProcessFrames(videoPath, { intervalSeconds = 2.5, maxFrames = 5 } = {}) {
  const outDir = path.join(
    process.env.TEMP || process.cwd(),
    `procframes_${crypto.randomUUID().slice(0, 8)}`,
  );
  await fs.mkdir(outDir, { recursive: true });
  const outputPattern = path.join(outDir, "frame_%02d.jpg");
  const fps = Math.max(0.05, 1 / Math.max(1, intervalSeconds));
  await runFfmpeg([
    "-y",
    "-i", videoPath,
    "-vf", `fps=${fps},scale=960:960:force_original_aspect_ratio=decrease`,
    "-frames:v", String(maxFrames),
    "-q:v", "3",
    outputPattern,
  ]);
  const files = (await fs.readdir(outDir))
    .filter((name) => /^frame_\d+\.jpg$/.test(name))
    .sort();
  const frames = files.map((name, index) => ({
    path: path.join(outDir, name),
    approxSeconds: Math.round((index + 1) * intervalSeconds * 10) / 10,
  }));
  if (!frames.length) {
    await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
    throw new Error("ffmpeg 没有抽出任何帧");
  }
  return { frames, outDir };
}

export async function cleanupProcessFrames(outDir) {
  if (!outDir) return;
  await fs.rm(outDir, { recursive: true, force: true }).catch(() => {});
}
