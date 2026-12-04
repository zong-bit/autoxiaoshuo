// 各 agent 的上下文额度 / 压缩起点（**唯一一份实现**）。
// 从 settings.js 拆出，只为让 settings.js 不超长；口径与默认值仍然只有这一处。
//
// 【单位口径，如实】一律按**字符**近似：1 个汉字 ≈ 1 个 token 的**保守估计**（英文/数字更少），
//   **不是**精确 tokenizer 计数（本仓库不引 tokenizer；口径只求"够用的保守上限"）。
//   · context    ＝ 该 agent 的**上下文上限**（字符，近似）。超过 → askAgent 如实留痕（不静默截断）。
//   · compressAt ＝ 该 agent 的**压缩起点**（字符，近似）。达到 → 由该 agent **自己**写摘要（保留尾部 + 摘要）。
// 角色判定：agent id === "conductor" → 导演（conductor）；其余一律子 agent（default）。
// 允许按 agent id 覆盖：byAgent = { "<agentId>": <整数> }，缺省（该 id 没配）落到该角色的值。
export const CONDUCTOR_AGENT_ID = "conductor";
export const AGENT_CONTEXT_DEFAULTS = {
  // 2026-10-20 用户定：后端一次请求真正能发出去 256000；子 agent **软预算** 128000/压缩 100000（只为效率，不是发不出去）。
  //   → 超软预算但没超后端：照发（记一条 notice）；超后端：才必须压缩/停。
  backend: 256000,
  context: { default: 128000, conductor: 256000, byAgent: {} },
  compressAt: { default: 100000, conductor: 220000, byAgent: {} },
};
// 总控（导演）运行参数（唯一默认值在此）：
//   · stallTurns ＝ **连续多少轮"没有有效动作"**就如实停下升级（默认 6；范围 2~500；**0＝关闭熔断**）。
//     ⚠ 判据在 2026-10-10 被用户纠正过一次（原话：「这个连续六轮……就是他妈导演六轮没有输出有实质性的结果？
//     这他妈不是扯淡吗？你算算你改了多少轮了，不也还是他妈在改」）：
//     **"没写新文件" ≠ "卡死"**。所以判据已从"没有新产物落地"改成"**没做成任何事**"——
//     要么本轮调用全失败（或什么都没调），要么**同一套动作原样重复**；只要有一个**成功的做事调用**
//     （call_agent / call_media / write_* / write_positions / run_previs / record_decision / run_command）
//     就**清零**计数，哪怕它没写新文件（如质检判定"无需修改"）。
//   · maxTurns   ＝ 可选绝对值保险；**0＝不限制（默认，推荐）**。只有 >0 时才作硬上限（并对长任务按段数放大下限）。
// 为什么不再用固定轮数：一次出片十几分钟，**真正的成本是 GPU 时间、不是总控轮数**；
// 固定小上限会把"还在正常推进"的长任务（如 32 段）拦腰砍断（见 ARCHITECTURE.md v0.8.3）。
export const AGENT_CONDUCTOR_DEFAULTS = { stallTurns: 6, maxTurns: 0 };
// 子 agent **工具调用轮数上限**（v0.9.0 新增）：子 agent 可读写自己任务目录内的文件（见 subAgentTools.js），
// 但循环轮数必须有上限；超限**如实停**（不静默）。默认 16，可配 1~50。
// 为什么从 8 提到 16：真实任务 job-f95990 里 script/sound/dialogue 反复撞满 8 轮（弱模型爱"只调工具不给结果"）；
// 已同时把不值得开工具循环的环节**收窄成不开工具**（见 subAgentTools.js 的 TOOL_CAPABLE_AGENTS），
// 剩下的 enrich/qc:* 确实要"读→改→再看"，8 轮偏紧、16 轮更稳，且仍可在设置里调。
export const AGENT_TOOL_ROUNDS_DEFAULT = 16;
// **当轮事实预算降级开关**（v0.9.2 新增）：当轮输入总量仍超上下文上限时，是否允许把「带 path 的大块结构化产物」
// 从内联全文降级成「结构摘要 + 落盘路径」（不静默丢弃；省略一律明写 + 留痕）。默认 true；关掉则超限直接如实停下升级。
export const AGENT_TRIM_FACTS_DEFAULT = true;
export function resolveSubAgentToolRounds(agentSettings) {
  const n = Number(agentSettings?.toolRounds);
  return Number.isInteger(n) && n >= 1 && n <= 50 ? n : AGENT_TOOL_ROUNDS_DEFAULT;
}

// 连续"没有有效动作"轮数的**唯一解析处**：设置 agent.conductor.stallTurns
// → **0＝关闭熔断**；2~500 照用；其它（缺键/非法）回默认 6。
export function resolveConductorStallTurns(agentSettings) {
  const n = Number(agentSettings?.conductor?.stallTurns);
  if (n === 0) return 0;
  return Number.isInteger(n) && n >= 2 && n <= 500 ? n : AGENT_CONDUCTOR_DEFAULTS.stallTurns;
}

// 绝对轮数上限的**唯一解析处**：设置 agent.conductor.maxTurns → 缺省回 0＝**不限制**（0~5000 之外一律回默认）。
export function resolveConductorMaxTurns(agentSettings) {
  const n = Number(agentSettings?.conductor?.maxTurns);
  return Number.isInteger(n) && n >= 0 && n <= 5000 ? n : AGENT_CONDUCTOR_DEFAULTS.maxTurns;
}

// —— 实际轮数上限的**唯一解析处**（含"按段数放大的下限"）——
// 公式（**注释与文档都写死这一份，日志里也如实打印**）：段数 S 时下限 floor = 12 + 6×S。
//   · maxTurns=0（或未给）：**不限制**（unlimited=true），只靠"连续无进展熔断"停。
//   · maxTurns>0         ：实际上限 = max(maxTurns, floor)（段数多时按公式放大，避免用户设个小值又把长任务掐死）。
export const CONDUCTOR_TURN_FLOOR_BASE = 12;
export const CONDUCTOR_TURN_FLOOR_PER_SEGMENT = 6;
export function conductorTurnFloor(segmentCount) {
  const n = Number(segmentCount);
  const s = Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  return CONDUCTOR_TURN_FLOOR_BASE + CONDUCTOR_TURN_FLOOR_PER_SEGMENT * s;
}
export function resolveConductorTurnLimit({ agentSettings = {}, override = null, segmentCount = 0 } = {}) {
  const overrideN = Number(override);
  const base = Number.isInteger(overrideN) && overrideN >= 1 ? overrideN : resolveConductorMaxTurns(agentSettings);
  const floor = conductorTurnFloor(segmentCount);
  if (base === 0) return { unlimited: true, base: 0, floor, limit: 0, scaled: false };
  const limit = Math.max(base, floor);
  return { unlimited: false, base, floor, limit, scaled: limit > base };
}

// 某个 agent 的上下文/压缩口径（**唯一解析处**）：按角色 → 再按 agent id 覆盖 → 缺省落 default。
// 返回 { agentId, role, backendChars, contextChars, compressAtChars }。
//   · backendChars ＝ 后端真正能收的上限（硬顶，超了必须压缩/停）；
//   · contextChars ＝ 该 agent 的软预算（超了照发，只记 notice；只为效率）；
//   · compressAtChars ＝ 压缩起点（必须小于硬顶，否则压缩请求本身发不出去——2026-10-20 实测死锁）。
// 非法/缺失一律回默认，不硬猜。
export function resolveAgentLimits(agentSettings, agentId) {
  const a = agentSettings && typeof agentSettings === "object" && !Array.isArray(agentSettings) ? agentSettings : {};
  const id = String(agentId || "").trim();
  // 助理（assistant）与总控同一个上下文口径（用户 2026-12-05）：它要能带着整份任务事实回答，
  //   不能按子 agent 的 128k 软预算把它自己的材料挤掉。设置里改总控额度，助理一起跟随。
  const role = (id === CONDUCTOR_AGENT_ID || id === "assistant") ? "conductor" : "default";
  const pick = (v, fallback) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 1000 ? Math.round(n) : fallback;
  };
  const ctx = a.context && typeof a.context === "object" ? a.context : {};
  const cmp = a.compressAt && typeof a.compressAt === "object" ? a.compressAt : {};
  const ctxBy = ctx.byAgent && typeof ctx.byAgent === "object" ? ctx.byAgent : {};
  const cmpBy = cmp.byAgent && typeof cmp.byAgent === "object" ? cmp.byAgent : {};
  const backendChars = pick(ctx.backend, AGENT_CONTEXT_DEFAULTS.backend);
  const contextChars = Math.min(pick(ctxBy[id], pick(ctx[role], AGENT_CONTEXT_DEFAULTS.context[role])), backendChars);
  const compressAtChars = Math.min(pick(cmpBy[id], pick(cmp[role], AGENT_CONTEXT_DEFAULTS.compressAt[role])), backendChars - 1000);
  return {
    agentId: id,
    role,
    backendChars,
    contextChars,
    compressAtChars: Math.max(1000, compressAtChars),
  };
}

// 按 agent id 覆盖的映射校验（{ "<agentId>": <整数> }）：键任意（agent id），值必须是 1000~1e8 的整数。
export function byAgentIntOf(label) {
  return (v) => {
    if (!v || typeof v !== "object" || Array.isArray(v)) return `${label} 必须是对象（agent id → 整数；实际 ${plainType(v)}）`;
    for (const [id, n] of Object.entries(v)) {
      if (!Number.isInteger(n) || n < 1000 || n > 100000000) return `${label}.${id} 必须是 1000~100000000 的整数（实际 ${JSON.stringify(n)}）`;
    }
    return null;
  };
}
function plainType(v) {
  if (v === null) return "null";
  if (Array.isArray(v)) return "数组";
  return typeof v;
}

// agent 设置的**结构校验子树**（唯一一份）：intOf / boolOf 由 settings.js 传入（数字/布尔校验口径只此一份）。
export function buildAgentSchema(intOf, boolOf) {
  const cap = (label) => intOf(label, 1000, 100000000);
  return {
    conductor: {
      maxTurns: intOf("导演轮数上限(0=不限制)", 0, 5000),
      stallTurns: intOf("导演连续无有效动作轮数(0=关闭熔断)", 0, 500),
    },
    toolRounds: intOf("子 agent 工具调用轮数上限", 1, 50),
    trimFacts: boolOf("当轮事实预算降级开关"),
    context: {
      default: cap("子 agent 上下文上限(字符)"),
      conductor: cap("导演上下文上限(字符)"),
      byAgent: byAgentIntOf("agent.context.byAgent"),
    },
    compressAt: {
      default: cap("子 agent 压缩起点(字符)"),
      conductor: cap("导演压缩起点(字符)"),
      byAgent: byAgentIntOf("agent.compressAt.byAgent"),
    },
  };
}
