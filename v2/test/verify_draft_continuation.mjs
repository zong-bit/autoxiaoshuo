// 草稿接续开关（2026-12-04 用户定）：草稿默认**不接续**上一段成片，才能独立验证提示词。
// 只测结构（不提交 GPU）：hybrid 模板在 prevVideo 为空时摘掉 970/59/72，guider 回到 960。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVideoWorkflow } from "../lib/videoWorkflow.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2 = path.resolve(HERE, "..");
const HYBRID = path.join(V2, "templates", "minimax_h3_hybrid.json");

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`PASS  ${name}  ${detail}`); }
  else { fail += 1; console.log(`FAIL  ${name}  ${detail}`); }
};
const settings = { generation: { draft: { megapixels: 0.2, steps: 10, timeoutMinutes: 40, useMotionContext: false } } };
const build = async (prevVideo) => {
  const workflow = JSON.parse(await fs.readFile(HYBRID, "utf8"));
  return buildVideoWorkflow({
    workflow, prompt: "草稿验证", durationSeconds: 5, fps: 24, seed: 1,
    refUploads: [], audioUploads: [], refVideos: [], prevVideo,
    jobId: "verify", segmentIndex: 2, settings, tier: "draft",
  });
};

const off = await build("");
check("草稿不接续：970/59/72 被摘除", !off["970"] && !off["59"] && !off["72"]);
check("草稿不接续：guider 36 直接吃 960.0", JSON.stringify(off["36"]?.inputs?.conditioning) === JSON.stringify(["960", 0]));
check("草稿不接续：输出 48 直接吃解码节点（不经 72 Trim）", JSON.stringify(off["48"]?.inputs?.images) === JSON.stringify(["38", 0])
  && JSON.stringify(off["48"]?.inputs?.audio) === JSON.stringify(["39", 0]));

const on = await build("prev.mp4");
check("草稿接续：970.video 被注入", on["970"]?.inputs?.video === "prev.mp4");
check("草稿接续：guider 36 吃 MotionContext 59.0", JSON.stringify(on["36"]?.inputs?.conditioning) === JSON.stringify(["59", 0]));
check("草稿接续：输出 48 经 72 Trim", JSON.stringify(on["48"]?.inputs?.images) === JSON.stringify(["72", 0])
  && JSON.stringify(on["48"]?.inputs?.audio) === JSON.stringify(["72", 1]));

console.log(`\n=== 草稿接续开关验证：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
