// 总控"本轮是否有**结构性进展**"的**唯一判定处**（v0.8.3）。
//
// 口径（全程只此一份，别处不得再定义"进展"）：
//   · 结构性进展的证据 = **任务目录里的产物发生结构变化**：出现新文件、已有文件**字节数**变化、文件被删除。
//     —— 排除 log.ndjson / sessions/ / conversation.jsonl / handling.json 这几类**每轮都写的簿记**（不排除的话每轮都会被误判为有进展）。
//   · **失败的调用不算进展**：失败不落产物，指纹不变。
//   · ⚠ **"产物没变" ≠ "卡死"**（用户 2026-10-10 纠正）：本文件只负责"产物有没有结构变化"这一个事实；
//     是否算"没做成事"由 lib/conductor.js 综合判断（还要看**有没有成功的做事调用**、以及**是不是同一套动作原样重复**）。
//     **不要再把这里的 progressed 直接当熔断判据**——那会把"质检判定无需修改""调查失败"这类合法轮次误判成卡死。
//   · 只比"有没有新东西落地"，**不读内容、不判好坏**（程序不替内容打分）。
//   · 代价（如实）：内容变了但字节数恰好相同的改写会被漏判为"产物无变化"（见交付说明"边界"）。
//
// 簿记文件（每轮必写、非产物）：log.ndjson、sessions/ 下的会话文件、对话 conversation.jsonl（总控每轮写 say）、
// 以及处理链 handling.json（质检/媒体每次都可能追加一条）——属**簿记**，不是"结构性进展"，
// 否则会把"连续无进展"误判成有进展（conversation.jsonl 尤其：总控每轮都说话，必写）。
// `live/` 是给面板看的实时输出镜像（lib/liveOutput.js，每 250ms 就可能更新一次）：同样是簿记，
// 而且要跨轮持续变化——不排除的话每一轮都会被算成"有进展"，熔断永远触发不了（用户 2026-11-27 回归实测）。
const BOOKKEEPING_LOG_RE = /(^|\/)log\.ndjson$/;
const BOOKKEEPING_HANDLING_RE = /(^|\/)handling\.json$/;
const BOOKKEEPING_CONVERSATION_RE = /(^|\/)conversation\.jsonl$/;
const BOOKKEEPING_LIVE_RE = /(^|\/)live\//;

export function isBookkeepingPath(p) {
  const rel = String(p || "").replace(/\\/g, "/");
  return BOOKKEEPING_LOG_RE.test(rel) || BOOKKEEPING_HANDLING_RE.test(rel) || BOOKKEEPING_CONVERSATION_RE.test(rel) || BOOKKEEPING_LIVE_RE.test(rel) || rel.startsWith("sessions/");
}

// 产物指纹：rel 路径 → 字节数（只做结构，不读内容）。
export function progressFingerprint(files) {
  const map = new Map();
  for (const f of Array.isArray(files) ? files : []) {
    const rel = String(f?.path || "").replace(/\\/g, "/");
    if (!rel || isBookkeepingPath(rel)) continue;
    map.set(rel, Number(f?.bytes) || 0);
  }
  return map;
}

// 两份指纹的差 → { progressed, added, removed, changed }（有任一类变化即"有进展"）。
export function diffProgress(prev, next) {
  const before = prev instanceof Map ? prev : new Map();
  const after = next instanceof Map ? next : new Map();
  const added = [];
  const removed = [];
  const changed = [];
  for (const [p, b] of after) {
    if (!before.has(p)) added.push(p);
    else if (before.get(p) !== b) changed.push(p);
  }
  for (const [p] of before) if (!after.has(p)) removed.push(p);
  const progressed = added.length + removed.length + changed.length > 0;
  return { progressed, added, removed, changed };
}

function clip(list, n = 6) {
  const shown = list.slice(0, n).join("、");
  return list.length > n ? `${shown} …（共 ${list.length} 项）` : shown;
}

// 人话描述（**可核的证据**；日志 `conductor:progress` 的 evidence 字段就是它）。
export function describeProgress(diff) {
  if (!diff?.progressed) return "无新产物落地";
  const parts = [];
  if (diff.added.length) parts.push(`新增 ${diff.added.length} 项（${clip(diff.added)}）`);
  if (diff.changed.length) parts.push(`字节变化 ${diff.changed.length} 项（${clip(diff.changed)}）`);
  if (diff.removed.length) parts.push(`删除 ${diff.removed.length} 项（${clip(diff.removed)}）`);
  return parts.join("；");
}
