// 正片前置条件（用户 2026-11-17 实障：草稿没过/没建卡，却直接出正片）。
// 只测纯函数 finalGateProblem：不发请求、不碰真实 data。
//
// 用法：node test/verify_render_gate.mjs
import "./_fixture.mjs";
import { finalGateProblem } from "../lib/cycle.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}

check("① 有草稿 + 草稿卡已通过 → 放行",
  finalGateProblem({ hasDraft: true, staleDraft: false, gateStatus: "approved" }) === "",
  finalGateProblem({ hasDraft: true, staleDraft: false, gateStatus: "approved" }));

check("② 没有草稿 → 拦（先出草稿）",
  finalGateProblem({ hasDraft: false, staleDraft: false, gateStatus: "approved" }).includes("还没有草稿"),
  finalGateProblem({ hasDraft: false, staleDraft: false, gateStatus: "approved" }));

// 2026-11-17 的真实场景：草稿质检 escalated → 没有建卡（gateStatus 为空）
check("③ 草稿卡没通过（没有卡）→ 拦",
  finalGateProblem({ hasDraft: true, staleDraft: false, gateStatus: "" }).includes("草稿卡没通过"),
  finalGateProblem({ hasDraft: true, staleDraft: false, gateStatus: "" }));

check("④ 草稿卡待确认（pending）→ 拦",
  finalGateProblem({ hasDraft: true, staleDraft: false, gateStatus: "pending" }).includes("草稿卡没通过"),
  finalGateProblem({ hasDraft: true, staleDraft: false, gateStatus: "pending" }));

check("⑤ 草稿比上游旧 → 拦（先重出草稿）",
  finalGateProblem({ hasDraft: true, staleDraft: true, gateStatus: "approved" }).includes("草稿比上游"),
  finalGateProblem({ hasDraft: true, staleDraft: true, gateStatus: "approved" }));

check("⑥ 没草稿且没卡 → 先报「没有草稿」（更根本的原因）",
  finalGateProblem({ hasDraft: false, staleDraft: false, gateStatus: "" }).includes("还没有草稿"),
  finalGateProblem({ hasDraft: false, staleDraft: false, gateStatus: "" }));

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 正片前置条件验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
