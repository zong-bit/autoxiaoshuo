// 期7：把 chainLoop.js 中「图片记忆合并」块逐字节搬到 relationMemory.js，替换为方法调用。
import fs from "node:fs";

const SRC = "E:/autoxiaoshuo/server/lib/job/chainLoop.js";
const OUT = "E:/autoxiaoshuo/server/lib/job/relationMemory.js";
const lines = fs.readFileSync(SRC, "utf8").split("\n");

const startIdx = lines.findIndex((l) => l.includes("// 图片记忆：解析传给下一段的记忆库"));
if (startIdx < 0) throw new Error("start not found");
let endIdx = -1;
for (let i = startIdx; i < lines.length; i++) {
  if (lines[i].includes("// 尾帧能否看全全员位置")) { endIdx = i - 1; break; }
}
if (endIdx < 0) throw new Error("end not found");
const block = lines.slice(startIdx, endIdx + 1);
// 校验块尾是 if 闭合
if (block[block.length - 1] !== "    }") throw new Error("block tail indent unexpected: [" + block[block.length - 1] + "]");

const body = block.map((l) => l).join("\n");
const HEADER = `// 期7：从 chainLoop.js runChainBody 拆出的「图片记忆合并」段（逐字节搬运，mixin 到原型）。
// 记忆库 = 1 张全景关系图 + 最多 2 张单人物位置图（≤3 张）；直接改 state.relationAnchors 与 job.images。
import fs from "node:fs/promises";
import path from "node:path";
import { UPLOADS_DIR } from "../settings.js";
import { sceneReallyChanges } from "./chains.js";
import { persistRelationAnchor } from "./io.js";

export const relationMemoryMethods = {
  async updateRelationMemory(ctx) {
    const {
      job, state, segment, next, result, i,
      relationAnchorEnabled, lastTailCheck, lastAnchorRecords, lastProcessCheck,
    } = ctx;
${body}
  },
};
`;
fs.writeFileSync(OUT, HEADER, "utf8");

const REPLACEMENT = `    await this.updateRelationMemory({
      job, state, segment, next, result, i,
      relationAnchorEnabled, lastTailCheck, lastAnchorRecords, lastProcessCheck,
    });`;
const rest = [...lines.slice(0, startIdx), ...REPLACEMENT.split("\n"), ...lines.slice(endIdx + 1)];
let text = rest.join("\n");
fs.writeFileSync(SRC, text, "utf8");
console.log("OK chainLoop.js:", text.split("\n").length, "relationMemory.js:", HEADER.split("\n").length);
