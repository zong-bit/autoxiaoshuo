// 每段「材料是否就绪」的**只读**清单（用户 2026-11-18：流水线里要显式列出"材料已就绪的段"）。
// 口径（按 paths.js / dispatch.js 的事实，不猜）：
//   · 进准备链＝**有 acting.md + shotlist.json**（其余材料由准备链自己补）；
//   · 可写提示词＝有白模 + 镜头表（若调用方给了 shots 事实，还要有 shots-<段>.json）；
//   · 可出片＝有 prompt.h3.txt + 草稿或正片（顺手带上，便于看整体）。
// 铁律：只判"文件在不在"，不读内容、不判好坏、不排优先级；顺序＝段号升序。
import fs from "node:fs/promises";
import { readState } from "./state.js";
import { stateFile, segmentRel, SEG, safeName, parseSegIndex, isSegIndex } from "./paths.js";

// 缺失项的中文词（顺序即界面展示顺序）。
const MISSING_LABELS = [
  ["acting", "表演"],
  ["shotlist", "镜头表"],
  ["prompt", "提示词"],
  ["refs", "参考图"],
  ["model", "白模"],
  ["draft", "草稿"],
  ["final", "正片"],
];

// 纯函数（不做 IO）：segments＝segments.json 的 segments（`{index, scene, title}`）；
//   files＝按段号索引的事实（`{acting, shotlist, prompt, refs, model, draft, final, shots?}`，布尔量）。
export function materialStatus({ segments = [], files = {} } = {}) {
  const list = (Array.isArray(segments) ? segments : [])
    .map((s) => ({
      index: parseSegIndex(s?.index),
      scene: String(s?.scene ?? ""),
      title: String(s?.title ?? ""),
    }))
    .filter((s) => isSegIndex(s.index))
    .sort((a, b) => a.index - b.index);
  const factsOf = (n) => {
    if (!files || typeof files !== "object") return {};
    return files[n] || files[String(n)] || {};
  };

  const rows = list.map((seg) => {
    const f = factsOf(seg.index);
    const hasActing = f.acting === true;
    const hasShotlist = f.shotlist === true;
    const hasPrompt = f.prompt === true;
    const hasRefs = f.refs === true;
    const hasModel = f.model === true;
    const hasDraft = f.draft === true;
    const hasFinal = f.final === true;
    // 没给 shots 事实时退回"白模 + 镜头表"（与 dispatch 的现口径一致）。
    const readyForPrompt = hasModel && hasShotlist && (f.shots === undefined || f.shots === true);
    const readyForPrepare = hasActing && hasShotlist;
    // 一段现在走到哪一步（给人看的一句话，直接写"下一步该干什么"）：
    //   **质检要求重出**（rerender.json：needed 且未消费）优先显示——它要人/流程先改提示词再出片；
    //   已出正片（列表不展示）→ 待出正片（草稿已出）→ 待出草稿（提示词已出）
    //   → 待写提示词（演出手册+镜头表齐）→ 缺材料（列出缺什么）。
    const reworkTier = String(f.reworkTier || "");
    const rework = reworkTier === "draft" || reworkTier === "final";
    const state = rework
      ? (reworkTier === "final" ? "质检要重出正片" : "质检要重出草稿")
      : (hasFinal
        ? "已出正片"
        : (hasDraft
          ? "待出正片"
          : (hasPrompt
            ? "待出草稿"
            : (readyForPrepare ? "待写提示词" : "缺材料"))));
    const flags = { acting: hasActing, shotlist: hasShotlist, prompt: hasPrompt, refs: hasRefs, model: hasModel, draft: hasDraft, final: hasFinal };
    return {
      index: seg.index,
      scene: seg.scene,
      title: seg.title,
      hasActing,
      hasShotlist,
      hasPrompt,
      hasRefs,
      hasModel,
      hasDraft,
      hasFinal,
      readyForPrepare,
      readyForPrompt,
      state,
      rework,
      reworkTier,
      // 已出正片的段不再展示；但"正片被质检判要重出"仍要露出来（红色）。
      finished: hasFinal && !rework,
      missing: MISSING_LABELS.filter(([k]) => !flags[k]).map(([, label]) => label),
      // 上游输入还缺什么（不含草稿/正片——那是"下一步"本身，由 state 表达）。
      missingInputs: MISSING_LABELS
        .filter(([k]) => ["acting", "shotlist", "prompt", "refs", "model"].includes(k) && !flags[k])
        .map(([, label]) => label),
    };
  });

  return {
    rows,
    counts: {
      total: rows.length,
      readyForPrepare: rows.filter((r) => r.readyForPrepare).length,
      readyForPrompt: rows.filter((r) => r.readyForPrompt).length,
      // 可出片＝有提示词 + 草稿或正片。
      readyForDraft: rows.filter((r) => r.hasPrompt && (r.hasDraft || r.hasFinal)).length,
      // 已出正片＝不再展示；待推进＝还没出正片。
      finished: rows.filter((r) => r.finished).length,
      pending: rows.filter((r) => !r.finished).length,
      // 质检要求重出（红色）：草稿/正片各有几段。
      rework: rows.filter((r) => r.rework).length,
    },
  };
}

async function statOk(jobId, rel) {
  const st = await fs.stat(stateFile(jobId, rel)).catch(() => null);
  return Boolean(st && st.isFile());
}

// 读盘收集：读 segments.json，每段**并发** stat 全部约定文件（串行会把接口拖慢）。
export async function collectMaterialStatus(jobId) {
  const res = await readState(jobId, "segments.json").catch(() => ({ ok: false }));
  const segments = res.ok && Array.isArray(res.data?.segments) ? res.data.segments : [];
  const list = segments
    .map((s) => ({
      index: parseSegIndex(s?.index),
      scene: String(s?.scene ?? ""),
      title: String(s?.title ?? ""),
    }))
    .filter((s) => isSegIndex(s.index));

  const files = {};
  await Promise.all(list.map(async (seg) => {
    const n = seg.index;
    const key = seg.scene ? safeName(seg.scene, "scene") : "";
    const [acting, shotlist, promptSt, refs, spec, blend, draft, final, rr, rrSt] = await Promise.all([
      statOk(jobId, segmentRel(n, "acting.md")),
      statOk(jobId, segmentRel(n, "shotlist.json")),
      fs.stat(stateFile(jobId, segmentRel(n, SEG.prompt))).catch(() => null),
      statOk(jobId, segmentRel(n, SEG.refs)),
      key ? statOk(jobId, `scene3d/${key}/_spec.json`) : Promise.resolve(false),
      key ? statOk(jobId, `scene3d/${key}/${key}-白模.blend`) : Promise.resolve(false),
      statOk(jobId, segmentRel(n, SEG.videoDraft)),
      statOk(jobId, segmentRel(n, SEG.video)),
      // 成片质检/出片前核对要求重出（未消费）→ 红色：待改提示词后重出草稿/正片。
      readState(jobId, segmentRel(n, "rerender.json")).catch(() => ({ ok: false })),
      fs.stat(stateFile(jobId, segmentRel(n, "rerender.json"))).catch(() => null),
    ]);
    const prompt = Boolean(promptSt && promptSt.isFile());
    const rrDoc = rr.ok && rr.data && typeof rr.data === "object" ? rr.data : null;
    // 意见比当前提示词旧 → 已作废（提示词后来改过），不再标红。
    const rrFresh = !(promptSt && rrSt && promptSt.mtimeMs > rrSt.mtimeMs + 1000);
    // 只认结构字段（与 qcVideo / dispatch / cycle 同一口径）：成片不合格或草稿档结构硬伤才算返工。
    //   历史 rerender.json 里 videoOk=true 的脏记录不再标红。
    const reworkTier = rrFresh && rrDoc && rrDoc.needed === true && !rrDoc.consumedAt
      && (rrDoc.videoOk === false || rrDoc.blocking === true)
      && (String(rrDoc.tier || "draft") === "final" ? "final" : "draft");
    // 白模＝_spec.json 与 <场景>-白模.blend **都在**（与 modelingQueue/prepQueue 同一口径）。
    files[n] = { acting, shotlist, prompt, refs, model: spec && blend, draft, final, reworkTier: reworkTier || "" };
  }));

  return materialStatus({ segments: list, files });
}
