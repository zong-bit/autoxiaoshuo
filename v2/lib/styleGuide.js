// 总体风格指导（**用户手写、任务级、跨工序权威**）：建筑风格 / 角色设计 / 材质与色彩 / 时代与科技程度等。
//
// 为什么要有（用户 2026-10-19）：「让模型猜是猜不对的」——原文往往不写建筑是什么风格、角色造型走哪一路，
//   模型只能自行脑补；这类"只有作者知道"的总体取向，应当由用户写一次、任务内**所有设计环节**都照它执行。
//
// 与「角色资产表」/「用户角色表」同一套边界（程序只做结构）：
//   · 程序**原样落盘**、**原样**交给 agent；不解析条目、不改字、不判好坏；
//   · 没提供就如实说"未提供"，不报错、不替用户编；
//   · 它**不是** style.json：style.json 是模型按原文+本指导产出的视觉圣经；本文件是用户给定、优先级更高的输入。
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir } from "./paths.js";

export const STYLE_GUIDE_FILE = "styleGuide.md";

export async function writeStyleGuide(jobId, text) {
  const file = path.join(jobDir(jobId), STYLE_GUIDE_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${String(text ?? "").trim()}\n`, "utf8");
  return { ok: true, file: STYLE_GUIDE_FILE, chars: String(text ?? "").trim().length };
}

export async function readStyleGuide(jobId) {
  if (!jobId) return { ok: false, present: false, text: "" };
  try {
    const text = String(await fs.readFile(path.join(jobDir(jobId), STYLE_GUIDE_FILE), "utf8") || "").trim();
    return { ok: true, present: text.length > 0, text };
  } catch {
    return { ok: false, present: false, text: "" };
  }
}

export function styleGuideFactText(guide) {
  const text = String(guide?.text || "").trim();
  if (!text) {
    return "【总体风格指导】**未提供**（任务级可选输入）。建筑风格 / 角色设计 / 材质色彩这类原文没写的总体取向，"
      + "只按原文与已有材料能支撑的部分写；判断不了就如实写进 notes，**不要凭空编一套风格**。";
  }
  return "【总体风格指导（**权威**：用户手写、任务级；优先级高于你和原文的推断）】\n"
    + "建筑风格、角色设计、材质与色彩、时代与科技程度等总体取向，**逐字采用**；与原文冲突时以本指导为准，"
    + "并把冲突如实写进 notes。下面这段是用户原文，不改写、不润色：\n"
    + "────── 总体风格指导原文 ──────\n"
    + text;
}

// materials.js 用：任务级材料单元。
export async function styleGuideFact(jobId) {
  return styleGuideFactText(await readStyleGuide(jobId));
}
