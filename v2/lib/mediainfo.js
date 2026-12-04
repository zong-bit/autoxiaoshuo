// 媒体信息（**只读**）：用 ffprobe 读出某个成片文件的真实分辨率/时长/字节数。
// 拿不到就如实报"拿不到"（不猜、不填默认值当真实值）。
// 只用只读命令（ffprobe / ffmpeg -i），不写文件、不提交任何渲染任务。
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileP = promisify(execFile);

// 从 ffprobe 的 JSON 里取视频流宽高 + 容器时长。
function parseProbe(text) {
  const data = JSON.parse(text);
  const stream = (data.streams || []).find((s) => s.codec_type === "video") || (data.streams || [])[0] || {};
  const width = Number(stream.width) || 0;
  const height = Number(stream.height) || 0;
  let duration = Number(data?.format?.duration);
  if (!Number.isFinite(duration) || duration <= 0) duration = Number(stream.duration);
  return {
    width, height,
    durationSeconds: Number.isFinite(duration) && duration > 0 ? Number(duration.toFixed(3)) : null,
  };
}

// 用 ffmpeg -i 的 stderr 兜底解析（ffprobe 不可用时）。
function parseFfmpegStderr(text) {
  const dim = /Stream #[\s\S]*?Video:[\s\S]*?(\d{2,5})x(\d{2,5})/.exec(text);
  const dur = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(text);
  let durationSeconds = null;
  if (dur) durationSeconds = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);
  return {
    width: dim ? Number(dim[1]) : 0,
    height: dim ? Number(dim[2]) : 0,
    durationSeconds: Number.isFinite(durationSeconds) && durationSeconds > 0 ? Number(durationSeconds.toFixed(3)) : null,
  };
}

export async function probeMedia(absPath) {
  try {
    const stat = await fs.stat(absPath);
    if (!stat.isFile()) return { ok: false, error: `不是文件：${absPath}` };
    try {
      const { stdout } = await execFileP("ffprobe", [
        "-v", "error", "-select_streams", "v:0",
        "-show_entries", "stream=width,height,duration",
        "-show_entries", "format=duration",
        "-of", "json", absPath,
      ], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 });
      const info = parseProbe(stdout);
      return { ok: true, tool: "ffprobe", bytes: stat.size, ...info };
    } catch (probeError) {
      // ffprobe 不可用 → 用 ffmpeg -i 读 stderr 兜底；两者都拿不到才如实失败。
      try {
        const { stderr } = await execFileP("ffmpeg", ["-hide_banner", "-i", absPath], { windowsHide: true, maxBuffer: 8 * 1024 * 1024 })
          .catch((e) => ({ stderr: String(e?.stderr || e?.message || e) }));
        const info = parseFfmpegStderr(String(stderr || ""));
        if (info.width || info.durationSeconds) return { ok: true, tool: "ffmpeg", bytes: stat.size, ...info };
        return { ok: false, error: `ffprobe 与 ffmpeg 都读不出媒体信息：${String(probeError?.message || probeError)}`, bytes: stat.size };
      } catch (ffError) {
        return { ok: false, error: `ffprobe 不可用且 ffmpeg 兜底失败：${String(ffError?.message || ffError)}`, bytes: stat.size };
      }
    }
  } catch (error) {
    return { ok: false, error: String(error?.message || error) };
  }
}
