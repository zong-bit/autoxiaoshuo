// 期7：把 scenePrompt.js 的两段大块闭包代码逐字节搬到 scenePromptGenerate.js（mixin 方法）。
// 块1：L86-382（result 生成：动作迁移/demo/LLM+校验重试）→ buildPromptResult
// 块2：L462-605（refs 组装）→ assembleSceneRefs
import fs from "node:fs";

const SRC = "e:/autoxiaoshuo/server/lib/job/scenePrompt.js";
const OUT = "e:/autoxiaoshuo/server/lib/job/scenePromptGenerate.js";

const lines = fs.readFileSync(SRC, "utf8").split(/\r?\n/);
// 1-based inclusive → 0-based slice
const grab = (a, b) => lines.slice(a - 1, b).join("\n");

const block1 = grab(86, 382);
const block2 = grab(462, 605);

// 校验切片边界（防止行号漂移搬错代码）
if (!block1.startsWith("    let result;")) throw new Error("block1 起点不符: " + block1.slice(0, 40));
if (!block1.trimEnd().endsWith("}")) throw new Error("block1 终点异常");
if (!block2.startsWith("    // 图片记忆图按张数占参考图预算")) throw new Error("block2 起点不符: " + block2.slice(0, 40));
if (!block2.trimEnd().endsWith("}")) throw new Error("block2 终点异常");

// block1 里 result 在三个分支里赋值；方法版在末尾 return
const block1Body = block1 + "\n    return result;\n";

const HEADER = `// 期7：从 scenePrompt.js 原位拆出的子步骤（mixin 到原型，this 调用点零改动）。
// buildPromptResult：H3 提示词正文生成（动作迁移 / demo / LLM+校验重试三分支），逐字节搬运。
// assembleSceneRefs：参考图 refs 组装（预算 pushRef、场景/角色/道具/转场注入），逐字节搬运。
import path from "node:path";
import * as agent from "../agent.js";
import { demoScenePrompt } from "../demo.js";
import { chatJson } from "../llm.js";
import { promptSystem, promptUser } from "../prompts.js";
import { UPLOADS_DIR } from "../settings.js";
import { foreignCharacterName, pickCharacterImage } from "../text.js";
import { checkPromptLogic, findMissingDialogue, findPoseContradictions, findStaticAppearanceIssues, meetsPromptMinimum, sanitizeStaticAppearance } from "./promptChecks.js";
import { checkTailDifferentiation } from "./tailFrame.js";

export const scenePromptGenerateMethods = {
`;

const sig1 = `  // 生成 result（mode/promptBody/imageOrder/voiceRefs）。ctx 字段见 scenePrompt.js 调用点。
  async buildPromptResult(ctx) {
    const {
      job, segment, previous, next, continuityMode, externalFeedback,
      useStart, useContinuation, useRef, hasRefVideo, freeCamera,
      imageList, imagesById, castNames, segmentCharacters, audioList,
      visionImages,
    } = ctx;
`;

const sig2 = `  // 组装 refs 数组与转场/声音注册表对齐所需的派生值。
  async assembleSceneRefs(ctx) {
    const {
      job, segment, useRef, useStart, useContinuation,
      lastFramePath, lastFrameFileUrl,
      positionAnchor, sceneAnchor, sceneAnchorSceneName, relationAnchorImages,
      imageList, imagesById, patchedSelectedIds, usageMap, audioList,
    } = ctx;
`;

const out =
  HEADER +
  sig1 +
  block1Body +
  `  },
` +
  sig2 +
  block2 +
  `
    return { refs, relationAnchorRefIndexes, transitionEntry, transitionFromInjected, segIdxForSound, audioById };
  },
};
`;
fs.writeFileSync(OUT, out, "utf8");

// —— 改写 scenePrompt.js ——
// 块2 先替换（行号大的先动，避免位移）
const call2 = `    const { refs, relationAnchorRefIndexes, transitionEntry, transitionFromInjected, segIdxForSound, audioById } =
      await this.assembleSceneRefs({
        job, segment, useRef, useStart, useContinuation,
        lastFramePath, lastFrameFileUrl,
        positionAnchor, sceneAnchor, sceneAnchorSceneName, relationAnchorImages,
        imageList, imagesById, patchedSelectedIds, usageMap, audioList,
      });`;
const call1 = `    const result = await this.buildPromptResult({
      job, segment, previous, next, continuityMode, externalFeedback,
      useStart, useContinuation, useRef, hasRefVideo, freeCamera,
      imageList, imagesById, castNames, segmentCharacters, audioList,
      visionImages,
    });`;

const newLines = [...lines];
newLines.splice(462 - 1, 605 - 462 + 1, call2);
newLines.splice(86 - 1, 382 - 86 + 1, call1);
fs.writeFileSync(SRC, newLines.join("\n"), "utf8");

console.log("done. scenePrompt.js:", newLines.length, "lines; scenePromptGenerate.js written");
