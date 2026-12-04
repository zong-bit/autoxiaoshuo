// 上下文防爆验证（2026-10-20 用户定）：
//   · 后端硬顶 256000；子 agent 软预算 128000；压缩起点 100000 —— 且压缩起点必须**小于硬顶**；
//   · 历史超长时按预算切块（每块都能单独发出去，不再"整段历史一次摘要"导致死锁）；
//   · 模型摘要不可用时退化为**结构摘要**（只记角色/工具/产物路径/长度，不解读内容）；
//   · 工具结果单条/单轮上限（真正撑爆会话的是工具返回）。
// **全程不调用 LLM、不提交 ComfyUI**；数据只落临时工作区（_fixture.mjs）。
//
// 用法：node test/verify_context_budget.mjs
import "./_fixture.mjs";
import { resolveAgentLimits } from "../lib/agentContext.js";
import { sliceEntriesForBudget, structuralDigest, buildToolResultText } from "../lib/agentSession.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

function main() {
  // ═══════════ ① 额度口径 ═══════════
  hr("① 额度：后端硬顶 / 软预算 / 压缩起点");
  const sub = resolveAgentLimits({}, "enrich");
  check("① 子 agent：软预算 128000", sub.contextChars === 128000, JSON.stringify(sub));
  check("① 子 agent：后端硬顶 256000", sub.backendChars === 256000, String(sub.backendChars));
  check("① 子 agent：压缩起点 100000（＜软预算）", sub.compressAtChars === 100000, String(sub.compressAtChars));
  const cond = resolveAgentLimits({}, "conductor");
  check("① 总控：软预算＝硬顶 256000", cond.contextChars === 256000 && cond.backendChars === 256000, JSON.stringify(cond));
  check("① 总控：压缩起点 220000", cond.compressAtChars === 220000, String(cond.compressAtChars));

  // ═══════════ ② 压缩起点永远小于硬顶（防死锁） ═══════════
  hr("② 压缩起点钳制：配置写错也不会 ≥ 硬顶");
  const crazy = resolveAgentLimits({ compressAt: { default: 999999 } }, "enrich");
  check("② 压缩起点 999999 → 钳到 硬顶-1000＝255000", crazy.compressAtChars === 255000, String(crazy.compressAtChars));
  const small = resolveAgentLimits({ context: { backend: 64000 } }, "enrich");
  check("② 后端配 64000 → 软预算跟降到 64000", small.contextChars === 64000 && small.backendChars === 64000, JSON.stringify(small));
  check("② 后端 64000 → 压缩起点 ≤ 63000", small.compressAtChars <= 63000, String(small.compressAtChars));

  // ═══════════ ③ 切块：每块都能单独发出去 ═══════════
  hr("③ 历史切块：165,710 字符按 40,000 预算切片");
  const big = [];
  for (let i = 0; i < 40; i += 1) big.push({ role: i % 2 ? "assistant" : "user", text: "甲".repeat(4140) });
  const total = big.reduce((s, e) => s + e.text.length, 0);
  const slices = sliceEntriesForBudget(big, 40000);
  const maxSlice = Math.max(...slices.map((s) => s.reduce((n, e) => n + String(e.text || "").length, 0)));
  check("③ 原历史 165,600 字符", total === 165600, String(total));
  check("③ 切成多块（>1）", slices.length > 1, `slices=${slices.length}`);
  check("③ 每块 ≤ 预算＋片段标记（40040）", maxSlice <= 40040, `max=${maxSlice}`);
  check("③ 死锁回归：system 19,717 ＋ 最大块 ≤ 128,000",
    19717 + maxSlice <= 128000, `${19717 + maxSlice}`);

  // ═══════════ ④ 结构摘要：只记路径/角色，不搬内容 ═══════════
  hr("④ 结构摘要：模型摘要失败时的兜底（不解读内容）");
  const digest = structuralDigest([
    { role: "user", text: "绝密内容XYZ".repeat(30), meta: { at: "2026-10-20T07:20:11.000Z", path: "segments/19/acting.md" } },
    { role: "assistant", text: "好的", meta: {} },
  ]);
  check("④ 含产物路径", digest.includes("segments/19/acting.md"));
  check("④ 含角色与长度", digest.includes("user") && digest.includes("字符"));
  check("④ **不含原文内容**", !digest.includes("绝密内容XYZ"));
  check("④ 长度受控（≤ 8200）", digest.length <= 8200, String(digest.length));

  // ═══════════ ⑤ 工具结果上限 ═══════════
  hr("⑤ 工具结果：单条 8k / 单轮 16k");
  const huge = buildToolResultText([
    { tool: "read_state", ok: true, result: { ok: true, data: "乙".repeat(50000) } },
  ], 1);
  check("⑤ 单条超 8k → 截断并写原因", huge.truncated.length === 1 && huge.text.includes("单条上限 8000"), `len=${huge.text.length}`);
  check("⑤ 截断后本轮文本 ≤ 3000", huge.text.length <= 3000, String(huge.text.length));
  const many = buildToolResultText(
    Array.from({ length: 6 }, (_, i) => ({ tool: `read_${i}`, ok: true, result: { ok: true, data: "丙".repeat(5000) } })),
    2,
  );
  check("⑤ 多结果合计超 16k → 未展开的如实说明", many.text.includes("round-truncated") && many.text.length <= 17000, `len=${many.text.length}`);
  const tiny = buildToolResultText([{ tool: "read_file", ok: true, result: { ok: true, text: "短" } }], 3);
  check("⑤ 小结果原样保留、不算截断", tiny.truncated.length === 0 && tiny.text.includes("read_file"));

  // ═══════════ 汇总 ═══════════
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n==================== 结果 ====================`);
  console.log(`=== 上下文防爆验证：${pass}/${results.length} 通过 ===`);
  const failed = results.filter((r) => !r.ok);
  if (failed.length) {
    console.log("失败项：");
    for (const f of failed) console.log(`- ${f.name}`);
    process.exit(1);
  }
}

main();
