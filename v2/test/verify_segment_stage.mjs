// 段阶段推导验证（2026-10-20）：把散在文件/标记里的状态收敛成一个词。
// 只测结构：文件在不在、时间先后、标记在不在；不判内容。
//
// 用法：node test/verify_segment_stage.mjs
import "./_fixture.mjs";
import { deriveSegmentPhase, segmentPhaseLabel, SEGMENT_PHASES } from "../lib/segmentStage.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

function main() {
  hr("① 基本阶段");
  const a = deriveSegmentPhase({});
  check("① 什么都没有 → 已分段", a.phase === "segmented" && a.label === "已分段", JSON.stringify(a));
  const b = deriveSegmentPhase({ acting: true });
  check("① 只有表演 → 表演已做", b.phase === "acting" && b.label === "表演已做", JSON.stringify(b));
  const c = deriveSegmentPhase({ prompt: true, refsReady: null });
  check("① 有提示词、参考图未判定 → 待出片", c.phase === "ready" && c.reasons.length === 0, JSON.stringify(c));
  const d = deriveSegmentPhase({ prompt: true, refsReady: false });
  check("① 参考图未就绪 → 已细化 + 原因", d.phase === "refined" && d.reasons.some((r) => r.includes("参考图")), JSON.stringify(d));
  const e = deriveSegmentPhase({ prompt: true, refsReady: true, hasVideo: true });
  check("① 有正片 → 已出片", e.phase === "rendered", JSON.stringify(e));

  hr("② 失效标记：标记比产物新＝产物过期（待复核）");
  const f = deriveSegmentPhase({
    prompt: true, promptAt: 1000, invalidAt: 2000,
    invalid: { reason: "句区间变更", from: 154, to: 159 }, refsReady: true,
  });
  check("② 判待复核", f.phase === "review" && f.label === "待复核", JSON.stringify(f));
  check("② 原因写清句区间", f.reasons.some((r) => r.includes("154–159")), JSON.stringify(f.reasons));
  check("② 提示词是旧的要重做", f.reasons.some((r) => r.includes("需整段重做")), JSON.stringify(f.reasons));

  const g = deriveSegmentPhase({
    prompt: false, acting: true, actingAt: 1000, invalidAt: 2000,
    invalid: { reason: "句区间变更" },
  });
  check("② 无提示词 + 表演早于标记 → 待复核 + 表演要重做", g.phase === "review"
    && g.reasons.some((r) => r.includes("enrich:acting")), JSON.stringify(g.reasons));

  hr("③ 标记未清但提示词已重写（不判待复核）");
  const h = deriveSegmentPhase({ prompt: true, promptAt: 3000, invalidAt: 2000, refsReady: true });
  check("③ 仍是待出片", h.phase === "ready", JSON.stringify(h));
  check("③ 原因里如实提示标记未清", h.reasons.some((r) => r.includes("标记未清")), JSON.stringify(h.reasons));

  hr("③b 上游改图：参考图比提示词新 → 待复核（不删产物）");
  const upstream = deriveSegmentPhase({ prompt: true, promptAt: 1000, refsNewestAt: 2000, refsReady: true, hasVideo: true });
  check("③b 判待复核", upstream.phase === "review", JSON.stringify(upstream));
  check("③b 原因写清是参考图更新", upstream.reasons.some((r) => r.includes("参考图比提示词新")), JSON.stringify(upstream.reasons));
  const older = deriveSegmentPhase({ prompt: true, promptAt: 3000, refsNewestAt: 2000, refsReady: true });
  check("③b 参考图更早就正常待出片", older.phase === "ready", JSON.stringify(older));

  hr("④ stale 标记");
  const i = deriveSegmentPhase({ prompt: true, promptAt: 3000, stale: true, refsReady: true });
  check("④ stale=true → 待复核", i.phase === "review" && i.reasons.some((r) => r.includes("stale")), JSON.stringify(i));

  hr("⑤ 词表完整");
  check("⑤ 六个阶段都有中文名", Object.keys(SEGMENT_PHASES).length === 6
    && Object.values(SEGMENT_PHASES).every((v) => typeof v === "string" && v.length > 0), JSON.stringify(SEGMENT_PHASES));
  check("⑤ 未知阶段如实返回原文", segmentPhaseLabel("weird") === "weird");

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n==================== 结果 ====================`);
  console.log(`=== 段阶段推导验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main();
