// CLI 入口：node lib/run.js <jobId> <原文文件> [--brief <文本或文本文件>] [--maxTurns N]
// 建任务（写 story.txt）→ 跑总控循环。数据只进 v2/data/<jobId>/。
// **编排归总控**：本文件只把"原文 + 现有 state + 用户指令（任务目标/预算）"交给它，不写死任何调用顺序。
import fs from "node:fs/promises";
import { loadSettings } from "./settings.js";
import { runJob } from "./job.js";
import { segmentStatus } from "./state.js";

// --brief 的值既可以是文本，也可以是文件路径（存在则读文件）。
async function resolveBrief(value) {
  const text = String(value || "").trim();
  if (!text) return "";
  try {
    const stat = await fs.stat(text);
    if (stat.isFile()) return (await fs.readFile(text, "utf8")).trim();
  } catch {
    // 不是文件路径，就当作文本
  }
  return text;
}

async function main() {
  const [jobId, storyPath, ...rest] = process.argv.slice(2);
  if (!jobId) {
    console.error("用法：node lib/run.js <jobId> <原文文件> [--brief <文本或文件>] [--maxTurns N]");
    process.exit(1);
  }
  const maxTurnsIndex = rest.indexOf("--maxTurns");
  // --maxTurns 是**显式覆盖**（作为轮数基线）；不传则由 runJob 读设置 agent.conductor.maxTurns（默认 0＝不限制）。
  const maxTurnsArg = maxTurnsIndex >= 0 ? Number(rest[maxTurnsIndex + 1]) : null;
  const maxTurns = Number.isInteger(maxTurnsArg) && maxTurnsArg >= 1 ? maxTurnsArg : null;
  const briefIndex = rest.indexOf("--brief");
  const brief = briefIndex >= 0 ? await resolveBrief(rest[briefIndex + 1]) : "";

  const story = storyPath ? await fs.readFile(storyPath, "utf8") : "";

  const settings = await loadSettings();
  const result = await runJob(jobId, { story, brief, settings, maxTurns });
  const status = await segmentStatus(jobId);
  console.log(JSON.stringify({ result, segmentStatus: status }, null, 2));
  process.exit(result.ok && result.done ? 0 : 1);
}

main().catch((error) => {
  console.error(String(error?.stack || error));
  process.exit(1);
});
