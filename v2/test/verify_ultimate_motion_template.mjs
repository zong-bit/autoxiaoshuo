// 正片「潜空间接续」模板变体的**结构验证**（2026-12-04）：
//   · 草稿 hybrid 有 970(VHS_LoadVideo)→59(MiniMaxH3MotionContext)→72(Trim) 的接续链；
//   · 正片 ultimate 原本没有；这里验证在 ultimate 上插入同一条链后，接线仍然自洽：
//     265(ReferenceToVideo) → 59(conditioning/latent) → 397(SelfLift positive)，
//     253/254(VAE解码) → 72(trim) → 364(VHS_VideoCombine)。
// 只做结构断言：不提交 GPU、不改生产默认模板。
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { buildVideoWorkflow, videoTemplateFor } from "../lib/videoWorkflow.js";
import { isUltimateTemplate } from "../lib/videoWorkflowUltimate.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2 = path.resolve(HERE, "..");
const FILE = path.join(V2, "templates", "minimax_h3_ultimate_motion.json");

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`PASS  ${name}  ${detail}`); }
  else { fail += 1; console.log(`FAIL  ${name}  ${detail}`); }
};

const workflow = JSON.parse(await fs.readFile(FILE, "utf8"));
check("模板被识别为 ultimate（265/397/364）", isUltimateTemplate(workflow) === true);
check("接续链节点齐全", workflow["970"]?.class_type === "VHS_LoadVideo"
  && workflow["59"]?.class_type === "MiniMaxH3MotionContext"
  && workflow["72"]?.class_type === "MiniMaxH3MotionContextTrim");
check("59.conditioning ← 265.0", JSON.stringify(workflow["59"]?.inputs?.conditioning) === JSON.stringify(["265", 0]));
check("59.latent ← 265.1", JSON.stringify(workflow["59"]?.inputs?.latent) === JSON.stringify(["265", 1]));
check("59.context_frames ← 970.0", JSON.stringify(workflow["59"]?.inputs?.context_frames) === JSON.stringify(["970", 0]));
check("59.context_audio ← 970.2", JSON.stringify(workflow["59"]?.inputs?.context_audio) === JSON.stringify(["970", 2]));
check("59 用视频/音频 VAE 36/37", JSON.stringify(workflow["59"]?.inputs?.vae) === JSON.stringify(["36", 0])
  && JSON.stringify(workflow["59"]?.inputs?.audio_vae) === JSON.stringify(["37", 0]));
check("397.positive ← 59.0（采样吃接续后的条件）", JSON.stringify(workflow["397"]?.inputs?.positive) === JSON.stringify(["59", 0]));
check("397.latent_image ← 265.1（潜空间不变）", JSON.stringify(workflow["397"]?.inputs?.latent_image) === JSON.stringify(["265", 1]));
check("72.images/audio ← 253/254", JSON.stringify(workflow["72"]?.inputs?.images) === JSON.stringify(["253", 0])
  && JSON.stringify(workflow["72"]?.inputs?.audio) === JSON.stringify(["254", 0]));
check("72.trim_frames ← 59.1", JSON.stringify(workflow["72"]?.inputs?.trim_frames) === JSON.stringify(["59", 1]));
check("364.images/audio ← 72", JSON.stringify(workflow["364"]?.inputs?.images) === JSON.stringify(["72", 0])
  && JSON.stringify(workflow["364"]?.inputs?.audio) === JSON.stringify(["72", 1]));

const settings = { generation: { aspectRatio: "16:9 (Widescreen)", final: { megapixels: 1.5, steps: 10, useMotionContext: true } } };
// 开关打开 → 正片选带接续链的变体。
check("开关打开时正片选 motion 变体", videoTemplateFor("final", "", settings) === "minimax_h3_ultimate_motion.json");
check("开关关闭时正片仍是标准 ultimate", videoTemplateFor("final", "", { generation: { final: { useMotionContext: false } } }) === "minimax_h3_ultimate.json");

// 构建器干跑：有上一段成片 → 注入 970；没有 → 摘掉整条链，回到 265 直连。
const withPrev = buildVideoWorkflow({
  workflow, prompt: "结构验证提示词", durationSeconds: 5, fps: 24, seed: 123,
  refUploads: [], audioUploads: [], refVideos: [], prevVideo: "prev.mp4",
  jobId: "verify", segmentIndex: 2, tier: "final", settings,
});
check("有上一段：970.video 被注入", withPrev["970"]?.inputs?.video === "prev.mp4");
check("有上一段：970.force_rate＝本片 fps", Number(withPrev["970"]?.inputs?.force_rate) === 24);
check("有上一段：保留 397.positive → 59.0", JSON.stringify(withPrev["397"]?.inputs?.positive) === JSON.stringify(["59", 0]));
check("有上一段：保留 364 ← 72", JSON.stringify(withPrev["364"]?.inputs?.images) === JSON.stringify(["72", 0]));

const noPrev = buildVideoWorkflow({
  workflow: JSON.parse(await fs.readFile(FILE, "utf8")), prompt: "结构验证提示词", durationSeconds: 5, fps: 24, seed: 123,
  refUploads: [], audioUploads: [], refVideos: [], prevVideo: "",
  jobId: "verify", segmentIndex: 1, tier: "final", settings,
});
check("没有上一段：970/59/72 被摘除", !noPrev["970"] && !noPrev["59"] && !noPrev["72"]);
check("没有上一段：397.positive 回到 265.0", JSON.stringify(noPrev["397"]?.inputs?.positive) === JSON.stringify(["265", 0]));
check("没有上一段：364 回到 253/254", JSON.stringify(noPrev["364"]?.inputs?.images) === JSON.stringify(["253", 0])
  && JSON.stringify(noPrev["364"]?.inputs?.audio) === JSON.stringify(["254", 0]));

console.log(`\n=== 正片接续模板结构验证：${pass}/${pass + fail} 通过 ===`);
console.log("警告：实测 SelfLiftH3Sampler 不兼容 MotionContext（shape mismatch [16712,96] vs [8186,96]；");
console.log("      上游 facok/comfyui-SelfLift issue #20 仍 open，最新 master 835c3cf 未修复）。开关默认必须保持 false。");
process.exit(fail ? 1 : 0);
