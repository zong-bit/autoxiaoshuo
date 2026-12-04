// 段阶段（**唯一推导口径**，2026-10-20 用户定）：把散在文件/标记里的状态收敛成一个词。
// 铁律：只做**结构推导**（文件在不在、时间先后、标记在不在），不判内容好坏；拿不到就如实给"已分段"。
//
// 阶段词表（对外稳定）：
//   segmented 已分段 / acting 表演已做 / refined 已细化 / ready 待出片 / rendered 已出片 / review 待复核
// 说明：
//   · `_invalid.json` 不再是一种"状态"，而是 review 的**原因**；
//   · 失效标记比提示词新 → review（产物确实过期）；提示词比标记新 → 仍是正常阶段，只在 reasons 里提示"标记未清"；
//   · 两档视频任一存在即 rendered（界面另有 tier 明细）；参考图未就绪 → refined（原因写明）。
export const SEGMENT_PHASES = {
  segmented: "已分段",
  acting: "表演已做",
  refined: "已细化",
  ready: "待出片",
  rendered: "已出片",
  review: "待复核",
};

export function segmentPhaseLabel(phase) {
  return SEGMENT_PHASES[phase] || phase || "";
}

// facts: { prompt, promptAt, acting, actingAt, invalidAt, invalid, stale, refsReady, refsNewestAt, hasVideo }
//   时间均为毫秒（0/缺省＝没有）。
export function deriveSegmentPhase(facts = {}) {
  const prompt = facts.prompt === true;
  const acting = facts.acting === true;
  const hasVideo = facts.hasVideo === true;
  const stale = facts.stale === true;
  const promptAt = Number(facts.promptAt) || 0;
  const actingAt = Number(facts.actingAt) || 0;
  const invalidAt = Number(facts.invalidAt) || 0;
  const refsNewestAt = Number(facts.refsNewestAt) || 0;
  const invalid = facts.invalid && typeof facts.invalid === "object" ? facts.invalid : null;
  const reasons = [];

  // 失效标记与产物的先后：标记更新＝产物确实过期；产物更新＝已重做但标记没清。
  const invalidNewer = invalidAt > 0 && invalidAt > promptAt;
  const markerLeft = invalidAt > 0 && promptAt > invalidAt;

  if (stale) reasons.push("段在 segments.json 里被标记失效（stale:true）");
  if (invalidNewer) {
    // 失效标记里的 from/to 是**句区间数组**（patch_segment_bounds 写的是 [start,end]），
    //   旧实现直接插值 → 事实文本里出现「原文第 17,25–17,22 句」这种读不懂的东西。
    const span = (() => {
      const fmt = (v) => (Array.isArray(v) ? (v.length === 2 ? `${v[0]}–${v[1]}` : v.join("、")) : (v ?? ""));
      const from = fmt(invalid?.from); const to = fmt(invalid?.to);
      if (!from && !to) return "";
      if (!from || !to || from === to) return `（原文第 ${from || to} 句）`;
      return Array.isArray(invalid?.from) ? `（原文句区间 ${from} → ${to}）` : `（原文第 ${from}–${to} 句）`;
    })();
    reasons.push(`${invalid?.reason || "句区间/内容变更"}${span}：现有提示词是旧的，需整段重做`);
    if (acting && actingAt && actingAt < invalidAt) reasons.push("表演文档早于失效标记，需先 enrich:acting 重做表演");
    if (!prompt) reasons.push("该段还没有 prompt.h3.txt（没有可检/可出片的提示词）");
  } else if (markerLeft) {
    reasons.push("曾标失效，提示词已重写（失效标记未清，仅作提示）");
  }

  if (stale || invalidNewer) {
    return { phase: "review", label: segmentPhaseLabel("review"), reasons };
  }
  if (!prompt) {
    const phase = acting ? "acting" : "segmented";
    return { phase, label: segmentPhaseLabel(phase), reasons };
  }
  // 上游资产（参考图）比提示词新 → 提示词可能已过期：只标"待复核"，**不删产物、不自动重做**。
  if (refsNewestAt > 0 && promptAt > 0 && refsNewestAt > promptAt) {
    reasons.push("引用的参考图比提示词新（上游改过图），需复核提示词是否还成立");
    return { phase: "review", label: segmentPhaseLabel("review"), reasons };
  }
  if (facts.refsReady === false) {
    reasons.push("引用的参考图还没就绪");
    return { phase: "refined", label: segmentPhaseLabel("refined"), reasons };
  }
  if (hasVideo) return { phase: "rendered", label: segmentPhaseLabel("rendered"), reasons };
  return { phase: "ready", label: segmentPhaseLabel("ready"), reasons };
}
