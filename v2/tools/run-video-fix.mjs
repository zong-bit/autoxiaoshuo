// 启动一次视频超分（供定时任务/手动调用）。
// 用法：node tools/run-video-fix.mjs "<源视频绝对路径>" [engine] [chunkSeconds] [baseUrl]
//   engine：h3flashvsr | flashvsr | seedvr2（默认 flashvsr）
//   chunkSeconds：每段秒数（默认 6）
//   baseUrl：节点地址（默认本机 127.0.0.1:8188）
import { loadSettings } from "../lib/settings.js";
import { fixVideoTool } from "../lib/videoFix.js";

const [, , src, engine = "flashvsr", chunkSeconds = "6", baseUrl = "http://127.0.0.1:8188"] = process.argv;
if (!src) {
  console.error('用法：node tools/run-video-fix.mjs "<源视频绝对路径>" [engine] [chunkSeconds] [baseUrl]');
  process.exit(2);
}
const settings = await loadSettings();
const r = await fixVideoTool(
  { path: src, engine, resolution: 1080, chunkSeconds: Number(chunkSeconds) || 6, baseUrl },
  { jobId: "job-ed4254", settings, signal: null, round: 0 },
);
console.log(JSON.stringify(r, null, 2));
