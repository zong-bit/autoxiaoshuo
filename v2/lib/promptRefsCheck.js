// 提示词 ↔ 参考图清单的**结构对账**（唯一实现，用户 2026-11-12 实障）：
//   第 6 段的提示词写着「<Subject 2> 人物造型以角色参考图为准」，但 refs.json 里那张角色图
//   因为名字写成「宗馨薇-骨架义体」被剔掉，实际只剩 1 张场景图 → 出片时 H3 没有任何角色参考，只能猜；
//   而 qc:segment（模型判）连着六轮说"没问题"。所以这里把"编号/绑定对不上"做成**落盘硬拦**：
//   · `<Picture N>` 的 N 不能超过**实际可用**参考图张数（文件真的在盘上才算可用）；
//   · 每个 `<Subject N>` 视觉主体必须绑定一张 `<Picture K>`（<Video>/<Audio>/明确"没有实体"的除外）。
// 只做结构判断：哪张图绑谁仍是 agent 的事；程序只保证"编号与图能对上、视觉主体有图可用"。
//
// 【0 张图的降级】（用户 2026-11-18 实障 job-a67671 段 8/10：refs.json 根本不存在 → 可用 0 张，
//   提示词里却写着 <Picture 1..5> → 每次重写提示词都被这条硬拦回来，这一段永远落不了盘）。
//   事实是"一张图都没有"（不编图）：这时程序把提示词里的 `<Picture N>` 引用与 `<Subject N>` 的图片绑定
//   **降级为纯文字主体描述**（删掉越界引用、保留主体名/声线），并记 `phase:"picture-refs-stripped"`，
//   让这一段按纯文字条件落盘/出片。**口径唯一**：可用张数只认 refs.json（与 media.resolveRefImages 同一份），
//   不另算一套"应该有几张"。
import fs from "node:fs/promises";
import { stateFile } from "./paths.js";
import { readState } from "./state.js";
import { logEvent } from "./log.js";
import { checkPictureNumbering } from "./mediaEdit.js";

// 每个视觉主体都必须有图号；非视觉主体（预演视频/音频/画外音/没有实体）允许没有。
// usableCount === 0 时**不要求**绑定（本来就没有任何图可用；要求绑定＝永远过不了）。
export function checkSubjectBindings(prompt, usableCount) {
  const lines = String(prompt || "").split(/\r?\n/);
  const issues = [];
  for (const line of lines) {
    const m = line.match(/^\s*<Subject\s*(\d+)>\s*[是：:]/);
    if (!m) continue;
    const n = Number(m[1]);
    const pics = [...line.matchAll(/<Picture\s*(\d+)\s*>/g)].map((x) => Number(x[1]));
    // 非视觉主体：参考 <Video N>（预演/机位），或明确写了"没有实体 / 仅声音 / 画外音"。
    //   **不把 <Audio N> 当非视觉**：有实体角色同样会挂声线参考，漏判会把"角色没图"放过去（2026-11-12 实障）。
    const nonVisual = /<Video\s*\d+>|没有实体|仅声音|只有声音|画外音|voiceOnly/i.test(line);
    if (!pics.length) {
      if (!nonVisual && usableCount > 0) issues.push(`<Subject ${n}> 是视觉主体，但这一行没有绑定 <Picture K>（出片时没有参考图，造型只能靠模型猜）`);
      continue;
    }
    const bad = pics.filter((k) => !(k >= 1 && k <= usableCount));
    if (bad.length) issues.push(`<Subject ${n}> 绑定了 <Picture ${bad.join(">、<Picture ")}>，但实际可用参考图只有 ${usableCount} 张`);
  }
  return { ok: issues.length === 0, issues };
}

// **把 `<Picture N>` 引用降级成纯文字**（纯函数、可单测）。只删"引用图号"这件事，不改主体名/动作/台词：
//   ① 主体行里的「，参考 <Picture N>（…）」整段（可能是「<Picture 1> 与 <Picture 5>」）；
//   ② 「场景以 <Picture N> 为准」这类从句；
//   ③ retention_analysis 的逐图行「<Picture N>：」→「参考图：」（图没了，这句话本身保留）；
//   ④ 其余零散图号；
//   ⑤ 删空后收拾悬空标点。
export function stripPictureRefs(prompt) {
  const before = String(prompt || "");
  const removed = [...new Set([...before.matchAll(/<Picture\s*\d+\s*>/g)].map((m) => m[0].replace(/\s+/g, "")))];
  let text = before
    .replace(/[，,]\s*参考\s*<Picture\s*\d+>\s*(?:[与和、]\s*<Picture\s*\d+>\s*)*(?:（[^）]*）)?/g, "")
    .replace(/[，,]?\s*以\s*<Picture\s*\d+>\s*(?:[与和、]\s*<Picture\s*\d+>\s*)*为准[，,]?/g, "")
    .replace(/(^|[：:]\s*)<Picture\s*\d+>\s*[：:]\s*/gm, "$1参考图：")
    .replace(/<Picture\s*\d+>\s*/g, "")
    .replace(/[，,]\s*(?=[，,。；;．.])/g, "")
    .replace(/([。；;])\s*[，,]/g, "$1")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/[，,]\s*$/gm, "");
  // "改了没有"只按**是否真的删掉图号**判（收拾标点不算降级，别为此记一条日志）。
  return { text, removed, changed: removed.length > 0 };
}

// 读 refs.json，只把"文件真的在任务目录里"的条目算可用；再对提示词做编号 + 绑定两项检查。
// 返回的 `text` 是**要落盘的那份正文**（0 张图时会比入参少掉图号，调用方必须用它写文件）；
// `stripped:true` 表示本次做了纯文字降级（已记日志）。
export async function checkPromptRefs(jobId, n, promptText, { logType = "previs" } = {}) {
  const res = await readState(jobId, `segments/${n}/refs.json`).catch(() => ({ ok: false }));
  const list = res.ok && Array.isArray(res.data?.refs) ? res.data.refs : [];
  const usable = [];
  for (const r of list) {
    const rel = String(r?.file || "").trim().replace(/\\/g, "/");
    if (!rel) continue;
    const ok = await fs.access(stateFile(jobId, rel)).then(() => true).catch(() => false);
    if (ok) usable.push(r);
  }
  // 0 张可用图：**降级为纯文字**（不编图、不假装有图），并把降级后的正文交回调用方落盘。
  if (usable.length === 0) {
    const strip = stripPictureRefs(promptText);
    if (strip.changed) {
      await logEvent(jobId, {
        type: logType, phase: "picture-refs-stripped", segment: Number(n), count: 0, removed: strip.removed,
        note: "因为实际可用参考图 0 张（refs.json 不存在/为空，或引用的图不在盘上），已把提示词里的 <Picture N> 引用与 <Subject N> 的图片绑定降级为纯文字主体描述（主体名保留，未编造任何图）",
      }).catch(() => {});
    }
    const issues = [
      ...checkPictureNumbering(strip.text, 0).issues,
      ...checkSubjectBindings(strip.text, 0).issues,
    ];
    return { ok: issues.length === 0, issues, count: 0, refs: [], text: strip.text, stripped: strip.changed };
  }
  const numbering = checkPictureNumbering(promptText, usable.length);
  const bindings = checkSubjectBindings(promptText, usable.length);
  const issues = [...numbering.issues, ...bindings.issues];
  return { ok: issues.length === 0, issues, count: usable.length, refs: usable, text: String(promptText || ""), stripped: false };
}
