// 期7：把 orchestration.js 里的 runChainBody 闭包机械提取为 chainLoop.js 的方法（逐字节搬运，仅统一去 4 空格缩进）。
import fs from "node:fs";

const SRC = "E:/autoxiaoshuo/server/lib/job/orchestration.js";
const OUT = "E:/autoxiaoshuo/server/lib/job/chainLoop.js";

const lines = fs.readFileSync(SRC, "utf8").split("\n");

// 定位闭包：L111 (1-based) 开始，L692 结束
const startIdx = lines.findIndex((l) => l.includes("const runChainBody = async (chain, worker) => {"));
if (startIdx < 0) throw new Error("runChainBody start not found");
const startLine = lines[startIdx];
if (startLine.trim() !== "const runChainBody = async (chain, worker) => {") {
  throw new Error("unexpected start line: " + startLine);
}
// 闭包体 = startIdx+1 .. endIdx-1；结束行是 "      };"
let endIdx = -1;
for (let i = startIdx + 1; i < lines.length; i++) {
  if (lines[i] === "      };") { endIdx = i; break; }
}
if (endIdx < 0) throw new Error("runChainBody end not found");
// 校验：结束行下一行应是链循环收尾注释前的 drainFinals？不，闭包结束后是 drainFinals 收尾在闭包内。
// 实际 L692 后是 L693 const chains = buildSceneChains(...
if (!lines[endIdx + 1].includes("const chains = buildSceneChains")) {
  throw new Error("unexpected line after end: " + lines[endIdx + 1]);
}

const body = lines.slice(startIdx + 1, endIdx).map((l) => (l.startsWith("    ") ? l.slice(4) : l));

const HEADER = `// 期7：从 orchestration.js runNow 拆出的「单条场景链渲染主循环」（逐字节搬运，mixin 到原型）。
// shared 传入 runNow 作用域里的 fullAuto/advancedPipeline/workers，其余逻辑与原闭包一致。
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient } from "../comfy.js";
import { gpuGroupForUrl, gpuQueueStats } from "../gpuQueue.js";
import { repairTailFrameFile } from "../imageWorkflows.js";
import { UPLOADS_DIR } from "../settings.js";
import { sceneReallyChanges } from "./chains.js";
import { exportFile, persistRelationAnchor } from "./io.js";

export const chainLoopMethods = {
  async runChainBody(job, chain, worker, shared) {
    const { fullAuto, advancedPipeline, workers } = shared;
`;

const out = HEADER + body.join("\n") + "\n  },\n};\n";
fs.writeFileSync(OUT, out, "utf8");

// 回写 orchestration.js：删除闭包，替换两处调用，注入 loopShared
const rest = [...lines.slice(0, startIdx), ...lines.slice(endIdx + 1)];
let text = rest.join("\n");
const callCount = (text.match(/await runChainBody\(chain, worker\);/g) || []).length;
if (callCount !== 2) throw new Error("expected 2 call sites, got " + callCount);
text = text.replace(/await runChainBody\(chain, worker\);/g, "await this.runChainBody(job, chain, worker, loopShared);");
text = text.replace(
  "      const parallel = false;\n",
  "      const parallel = false;\n      const loopShared = { fullAuto, advancedPipeline, workers };\n",
);
if (!text.includes("const loopShared")) throw new Error("loopShared injection failed");
fs.writeFileSync(SRC, text, "utf8");

console.log("OK chainLoop.js lines:", out.split("\n").length, "orchestration.js lines:", text.split("\n").length);
