// 期7：从 orchestration.js runChainBody 循环体逐字节搬出三个无控制流块 → chainRenderHelpers.js
// P) 预取下一段提示词（L360-415）  F) 极速验证通过后正片发射（L429-489）  M) 图片记忆合并（L568-658）
import fs from "node:fs";

const SRC = "e:/autoxiaoshuo/server/lib/job/orchestration.js";
const OUT = "e:/autoxiaoshuo/server/lib/job/chainRenderHelpers.js";

const lines = fs.readFileSync(SRC, "utf8").split(/\r?\n/);
const grab = (a, b) => lines.slice(a - 1, b).join("\n");

let P = grab(360, 415);
const F = grab(429, 489);
const M = grab(568, 658);
// P 内 `prefetched = ...` 改为 return（外层用返回值赋 prefetched）
P = P.replace("          prefetched = this.generateScenePrompt(", "          return this.generateScenePrompt(")
     .replace("          prefetched = null;", "          return null;");
if (!P.startsWith("        const nextCursor = cursor + 1;")) throw new Error("P 起点: " + P.slice(0, 50));
if (!F.startsWith("        // 极速验证：vLLM 校验通过后按正式档位生成正片")) throw new Error("F 起点: " + F.slice(0, 60));
if (!M.startsWith("        // 图片记忆：解析传给下一段的记忆库")) throw new Error("M 起点: " + M.slice(0, 60));

const out = `// 期7：从 orchestration.js runChainBody 循环体拆出的三个子步骤（mixin 到原型，逐字节搬运）。
// prefetchNextPrompt：与上一段校验并行预生成下一段提示词（返回 Promise 或 null，调用方不 await）。
// launchFinalRender：极速验证通过后按正式档位发射/等待正片渲染。
// updateRelationAnchors：解析并合并传给下一段的图片记忆库（全景+单人物，≤3 张）。
import fs from "node:fs/promises";
import path from "node:path";
import { UPLOADS_DIR } from "../settings.js";
import { sceneReallyChanges } from "./chains.js";
import { persistRelationAnchor } from "./io.js";

export const chainRenderHelpersMethods = {
  async prefetchNextPrompt(ctx) {
    const { job, chain, cursor, i, segment, state, result, fastValidateOn } = ctx;
${P}
  },
  async launchFinalRender(ctx) {
    const {
      job, i, segment, activePromptResult,
      fastValidateOn, tailValid, processValid, finalsParallel,
      pendingFinals, finalFailures, pickFinalWorker, repairFinalTailFrame,
    } = ctx;
    let result = ctx.result;
${F}
    return result;
  },
  async updateRelationAnchors(ctx) {
    const {
      job, state, segment, next, i, relationAnchorEnabled,
      lastTailCheck, lastAnchorRecords, lastProcessCheck,
    } = ctx;
    const result = ctx.result;
${M}
  },
};
`;
fs.writeFileSync(OUT, out, "utf8");

const callP = `        prefetched = this.prefetchNextPrompt({ job, chain, cursor, i, segment, state, result, fastValidateOn });`;
const callF = `        result = await this.launchFinalRender({
          job, i, segment, result, activePromptResult,
          fastValidateOn, tailValid, processValid, finalsParallel,
          pendingFinals, finalFailures, pickFinalWorker, repairFinalTailFrame,
        });`;
const callM = `        await this.updateRelationAnchors({
          job, state, segment, next, i, relationAnchorEnabled,
          lastTailCheck, lastAnchorRecords, lastProcessCheck, result,
        });`;

const newLines = [...lines];
newLines.splice(568 - 1, 658 - 568 + 1, callM);
newLines.splice(429 - 1, 489 - 429 + 1, callF);
newLines.splice(360 - 1, 415 - 360 + 1, callP);
fs.writeFileSync(SRC, newLines.join("\n"), "utf8");
console.log("done. orchestration.js:", newLines.length, "lines");
