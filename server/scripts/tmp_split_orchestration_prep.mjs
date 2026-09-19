// 期7：从 orchestration.js 的 runNow 里逐字节搬出两段：
// A) 准备阶段（分段/台词归属/细化/A0-A7 Agent/补图）→ runPrepStages 方法
// B) runSegmentWithRetries 闭包 → 同名方法（fullAuto/advancedPipeline 改由 job 现算）
import fs from "node:fs";

const SRC = "e:/autoxiaoshuo/server/lib/job/orchestration.js";
const OUT = "e:/autoxiaoshuo/server/lib/job/orchestrationPrep.js";

const lines = fs.readFileSync(SRC, "utf8").split(/\r?\n/);
const grab = (a, b) => lines.slice(a - 1, b).join("\n");

// 边界校验（1-based inclusive）
const prep = grab(86, 296);
const retries = grab(302, 365);
if (!prep.startsWith("      const isActionMigrate")) throw new Error("prep 起点不符");
if (!prep.includes("job.progress.total = Math.max(")) throw new Error("prep 缺 progress.total");
if (!retries.startsWith("      const runSegmentWithRetries = async")) throw new Error("retries 起点不符");
if (!retries.trimEnd().endsWith("};")) throw new Error("retries 终点不符");

// retries 方法版：闭包参数 → 方法参数；fullAuto/advancedPipeline 从 job 现算（语义等价）
const retriesBody = retries
  .replace(
    "      const runSegmentWithRetries = async (segment, index, promptResult, worker, options = {}) => {",
    `  async runSegmentWithRetries(job, segment, index, promptResult, worker, options = {}) {
    const fullAuto = job.options.fullAuto === true;
    const advancedPipeline = job.options.pipeline !== "minimal";`,
  )
  .replace(/\s+\};\s*$/, "\n  },");
if (!retriesBody.endsWith("},")) throw new Error("retries 改写失败");

const prepBody = prep + "\n  },";

const HEADER = `// 期7：从 orchestration.js runNow 原位拆出的准备阶段（mixin 到原型，this 调用点零改动）。
// runPrepStages：分段/时长同步/台词归属/导演细化/道具汇总/缺失资产/A2-A7 Agent/剧本格式化。
// runSegmentWithRetries：单段渲染重试 + ComfyUI 断连等待 + 总控求助兜底。
import * as agent from "../agent.js";
import { runCharacterStage } from "../agents/characters.js";
import { runPropsStage } from "../agents/props.js";
import { runScenesStage } from "../agents/scenes.js";
import { runScriptStage } from "../agents/script.js";
import { runSoundDesignStage } from "../agents/sound.js";
import { runStyleStage } from "../agents/style.js";
import { runTransitionsStage } from "../agents/transitions.js";
import { isFreeCameraMode } from "../notes.js";
import { ensureStageState, setStageState } from "../pipeline/events.js";
import { sleep, waitForComfyReady } from "./comfy.js";

export const orchestrationPrepMethods = {
  async runPrepStages(job) {
${prepBody}
${retriesBody}
};
`;
fs.writeFileSync(OUT, HEADER, "utf8");

// 改写 orchestration.js：大块 → 调用（先替换行号大的）
const newLines = [...lines];
newLines.splice(302 - 1, 365 - 302 + 1); // 删除 runSegmentWithRetries 闭包
newLines.splice(86 - 1, 296 - 86 + 1, "      await this.runPrepStages(job);");
fs.writeFileSync(SRC, newLines.join("\n"), "utf8");
console.log("done. orchestration.js:", newLines.length, "lines");
