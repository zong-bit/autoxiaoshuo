// 期7：把 chainValidation.js 中「首轮校验」块替换为 this.runInitialSegmentChecks 调用（块已逐字节搬到 chainValidationInitial.js）。
import fs from "node:fs";

const FILE = "E:/autoxiaoshuo/server/lib/job/chainValidation.js";
const lines = fs.readFileSync(FILE, "utf8").split("\n");

// 块起点：const tailVisionSources = job.images（含前面缩进）
const startIdx = lines.findIndex((l) => l.trim() === "const tailVisionSources = job.images");
if (startIdx < 0) throw new Error("start not found");
// 块终点：latestTailIssues 声明行
const endIdx = lines.findIndex((l) => l.trim().startsWith("let latestTailIssues ="));
if (endIdx < 0 || endIdx < startIdx) throw new Error("end not found");
// 校验块内包含首轮过程校验与尾帧校验收尾
const block = lines.slice(startIdx, endIdx).join("\n");
for (const marker of ["processOutcome?.check", "tail_position_inherited", "previousStateText ="]) {
  if (!block.includes(marker)) throw new Error("block missing marker: " + marker);
}
// 块后第一行应是注释 + activePromptResult 声明
if (!lines[endIdx + 2].includes("let activePromptResult = promptResult;")) {
  throw new Error("unexpected line after end: " + lines[endIdx + 1]);
}

const REPLACEMENT = `    const initial = await this.runInitialSegmentChecks({
      job, state, segment, next, previous, i, promptResult, result, isSceneStartHead,
      noteValidationFailure, noteValidationSuccess,
    });
    const {
      tailVisionImages, tailVisionLabels, tailContextImages, tailContextLabels,
      relationAnchorEnabled, previousStateText,
    } = initial;
    let { tailValid, processValid, processFeedback, lastProcessCheck, lastTailCheck, lastAnchorRecords } =
      initial;
    let latestTailIssues = initial.initialTailIssues;
    const maxTailRetries = Math.max(
      0,
      Number(job.settings.generation?.maxTailRetries ?? 2) || 0,
    );
    let tailAttempt = 0;`;

const rest = [...lines.slice(0, startIdx), ...REPLACEMENT.split("\n"), ...lines.slice(endIdx + 1)];
let text = rest.join("\n");

// 收敛 imports：首轮块移走后，fs/UPLOADS_DIR 若不再使用则删除
const bodyAfterImports = text.split("\n").slice(12).join("\n");
const importEdits = [
  ['import fs from "node:fs/promises";\n', /(^|\n)\s*fs\./],
  ['import path from "node:path";\n', /(^|\n)\s*.*[^.\w]path\./],
  ['import { UPLOADS_DIR } from "../settings.js";\n', /UPLOADS_DIR/],
];
for (const [stmt, re] of importEdits) {
  const without = text.replace(stmt, "");
  const body = without.split("\n").filter((l) => !l.startsWith("import ")).join("\n");
  const name = stmt.match(/import (?:\{ )?(\w+)/)[1];
  const used = new RegExp("\\b" + name + "\\.").test(body) || (name === "UPLOADS_DIR" && body.includes("UPLOADS_DIR"));
  if (!used) text = without;
}
fs.writeFileSync(FILE, text, "utf8");
console.log("OK chainValidation.js lines:", text.split("\n").length);
