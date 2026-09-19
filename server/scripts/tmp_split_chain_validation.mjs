// 期7：从 orchestration.js runChainBody 的 while 循环里逐字节搬出「校验+重试+总控兜底」块 → validateSegmentRender 方法。
import fs from "node:fs";

const SRC = "e:/autoxiaoshuo/server/lib/job/orchestration.js";
const OUT = "e:/autoxiaoshuo/server/lib/job/chainValidation.js";

const lines = fs.readFileSync(SRC, "utf8").split(/\r?\n/);
const grab = (a, b) => lines.slice(a - 1, b).join("\n");

const block = grab(416, 986);
if (!block.startsWith("        const tailVisionSources = job.images")) throw new Error("起点不符: " + block.slice(0, 50));
if (!block.trimEnd().endsWith("}")) throw new Error("终点异常");

const out = `// 期7：从 orchestration.js runChainBody 拆出的「过程/尾帧校验 + 重试 + 总控兜底」段（逐字节搬运，mixin 到原型）。
// 返回本段渲染后的可变状态；调用方负责 cursor 控制与 continue/break。
import fs from "node:fs/promises";
import path from "node:path";
import * as agent from "../agent.js";
import { cleanupProcessFrames, extractProcessFrames } from "../frames.js";
import { UPLOADS_DIR } from "../settings.js";
import { MAX_VISION_IMAGES } from "./comfy.js";
import { persistRelationAnchor } from "./io.js";
import { validateSegmentProcess } from "./processCheck.js";
import { applyTailFrameRevision, classifyTailMismatch, validateTailFrame } from "./tailFrame.js";

export const chainValidationMethods = {
  async validateSegmentRender(ctx) {
    const {
      job, chain, worker, state, segment, next, previous, i,
      continuityMode, promptResult, result, fastValidateOn, validationWorker,
      fullAuto, advancedPipeline, autoBacktrackBudget, backtrackFeedback,
      noteValidationFailure, noteValidationSuccess,
    } = ctx;
    let activePromptResult = promptResult;
${block}
    return {
      result, activePromptResult, tailValid, processValid,
      lastProcessCheck, lastTailCheck, lastAnchorRecords,
      backtrackFeedback, autoBacktrackBudget, relationAnchorEnabled,
    };
  },
};
`;
fs.writeFileSync(OUT, out, "utf8");

// —— 改写 orchestration.js：块 → 预声明 + 调用 ——
const call = `        let tailValid = true;
        let processValid = true;
        let lastProcessCheck = null;
        let lastTailCheck = null;
        let lastAnchorRecords = [];
        let activePromptResult = promptResult;
        ({ result, activePromptResult, tailValid, processValid, lastProcessCheck, lastTailCheck, lastAnchorRecords, backtrackFeedback, autoBacktrackBudget } =
          await this.validateSegmentRender({
            job, chain, worker, state, segment, next, previous, i,
            continuityMode, promptResult, result, fastValidateOn, validationWorker,
            fullAuto, advancedPipeline, autoBacktrackBudget, backtrackFeedback,
            noteValidationFailure, noteValidationSuccess,
          }));`;

const newLines = [...lines];
newLines.splice(416 - 1, 986 - 416 + 1, call);
fs.writeFileSync(SRC, newLines.join("\n"), "utf8");
console.log("done. orchestration.js:", newLines.length, "lines; chainValidation.js:", out.split("\n").length, "lines");
