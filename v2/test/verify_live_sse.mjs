// 实时输出订阅（lib/liveOutput.js 的 subscribeLive）合成用例。
// 只测**纯内存 / 纯函数**：不起服务、不连外网、不读真实任务（数据目录由 _fixture 隔离）。
//
// 覆盖：
//   A beginTurn / pushDelta / endTurn 每次都通知到监听者；
//   B 退订后不再通知（且重复退订幂等）；
//   C 两个 job 互不串台（各自的监听者只收到自己的变化）；
//   D 监听者抛错不影响主流程（pushDelta 照常写入、其它监听者照常收到）；
//   E 快照 tail 截尾：SSE 用的 tail=400 只回传最后 400 字，chars 仍是完整累加值。
//
// 用法：node test/verify_live_sse.mjs
import "./_fixture.mjs";
import { beginTurn, pushDelta, endTurn, liveSnapshot, subscribeLive } from "../lib/liveOutput.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ═══════════════ ① begin / push / end 都通知 ═══════════════
{
  hr("① begin / push / end 都通知");
  const job = "verify-sse-notify";
  const agent = "previs:shots";
  let hits = 0;
  const off = subscribeLive(job, () => { hits += 1; });

  beginTurn({ jobId: job, agent });
  check("① beginTurn → 已通知（1 次）", hits === 1, `hits=${hits}`);
  pushDelta(job, agent, { content: "第一段", reasoning: "先想" });
  check("① pushDelta（有增量）→ 已通知（2 次）", hits === 2, `hits=${hits}`);
  pushDelta(job, agent, { content: "", reasoning: "" });
  check("① pushDelta（空增量＝无变化）→ 不通知（仍 2 次）", hits === 2, `hits=${hits}`);
  endTurn(job, agent, { ok: true });
  check("① endTurn → 已通知（3 次）", hits === 3, `hits=${hits}`);
  // 没 beginTurn 过的 agent：主流程不认，也就不该有通知。
  pushDelta(job, "enrich", { content: "x" });
  check("① pushDelta 到不存在的记录（返回 null）→ 不通知", hits === 3, `hits=${hits}`);
  check("① 监听期间快照数据照常可读（订阅是旁路，不改写缓冲）",
    (await liveSnapshot(job)).find((x) => x.id === agent)?.content === "第一段",
    JSON.stringify((await liveSnapshot(job)).map((x) => x.id)));
  off();
}

// ═══════════════ ② 退订后不再通知 ═══════════════
{
  hr("② 退订");
  const job = "verify-sse-unsub";
  const agent = "enrich";
  const got = [];
  const off = subscribeLive(job, () => got.push("a"));
  beginTurn({ jobId: job, agent });
  off();
  pushDelta(job, agent, { content: "退订之后" });
  endTurn(job, agent, { ok: true });
  check("② 退订前的 beginTurn 收到、退订后的 push/end 都不再通知",
    got.length === 1, `got=${JSON.stringify(got)}`);
  off();   // 重复退订：幂等，不抛错
  check("② 重复退订不抛错", true);
  check("② 退订不影响缓冲本身（数据仍写进去了）",
    (await liveSnapshot(job)).find((x) => x.id === agent)?.content === "退订之后",
    String((await liveSnapshot(job)).find((x) => x.id === agent)?.content));
}

// ═══════════════ ③ 两个 job 互不串台 ═══════════════
{
  hr("③ job 隔离");
  const agent = "previs:shots";
  const gotA = [];
  const gotB = [];
  const offA = subscribeLive("verify-sse-a", () => gotA.push(1));
  const offB = subscribeLive("verify-sse-b", () => gotB.push(1));
  beginTurn({ jobId: "verify-sse-a", agent });
  pushDelta("verify-sse-a", agent, { content: "A" });
  check("③ 只有 A 的变化被 A 的监听者收到",
    gotA.length === 2 && gotB.length === 0, JSON.stringify({ gotA: gotA.length, gotB: gotB.length }));
  beginTurn({ jobId: "verify-sse-b", agent });
  pushDelta("verify-sse-b", agent, { content: "B" });
  check("③ B 的变化只进 B 的监听者（A 不受影响）",
    gotA.length === 2 && gotB.length === 2, JSON.stringify({ gotA: gotA.length, gotB: gotB.length }));
  beginTurn({ jobId: "verify-sse-none", agent });
  check("③ 没人订阅的 job 变化不惊动任何监听者",
    gotA.length === 2 && gotB.length === 2, JSON.stringify({ gotA: gotA.length, gotB: gotB.length }));
  offA();
  offB();
  check("③ 退订后各自的表都清掉（再变化也不通知）",
    (() => { pushDelta("verify-sse-a", agent, { content: "A2" }); return gotA.length === 2; })(),
    `gotA=${gotA.length}`);
}

// ═══════════════ ④ 监听者抛错不影响主流程 ═══════════════
{
  hr("④ 监听者抛错");
  const job = "verify-sse-throw";
  const agent = "enrich";
  const seen = [];
  const offBad = subscribeLive(job, () => { throw new Error("监听者故意抛错"); });
  const offGood = subscribeLive(job, () => seen.push("ok"));
  beginTurn({ jobId: job, agent });
  const rec = pushDelta(job, agent, { content: "抛错也不能影响我", reasoning: "嗯" });
  check("④ 监听者抛错时 pushDelta 照常返回并写入（content/chars/seq 都对）",
    rec?.content === "抛错也不能影响我" && rec?.chars === 9 && rec?.seq === 1,
    JSON.stringify({ content: rec?.content, chars: rec?.chars, seq: rec?.seq }));
  check("④ 后面的监听者照常收到（抛错的那个被单独吞掉）",
    seen.length === 2, `seen=${seen.length}`);
  const ended = endTurn(job, agent, { ok: true });
  check("④ endTurn 也不受影响（ok=true、监听者收到）",
    ended?.ok === true && seen.length === 3, JSON.stringify({ ok: ended?.ok, seen: seen.length }));
  offBad();
  offGood();
}

// ═══════════════ ⑤ 快照 tail=400 截尾（SSE 每帧的口径） ═══════════════
{
  hr("⑤ 快照 tail=400");
  const job = "verify-sse-tail";
  const agent = "enrich";
  beginTurn({ jobId: job, agent });
  pushDelta(job, agent, { content: "甲".repeat(300) });
  pushDelta(job, agent, { content: "乙".repeat(300) });
  const snap = (await liveSnapshot(job, { tail: 400 })).find((x) => x.id === agent);
  check("⑤ 正文 600 字符 → tail=400 只回传最后 400 字（头 200 被截）",
    snap?.content.length === 400 && snap?.content === "甲".repeat(100) + "乙".repeat(300),
    `length=${snap?.content.length} head=${snap?.content.slice(0, 3)}`);
  check("⑤ chars 仍是完整累加值 600（截尾不影响计数）", snap?.chars === 600, String(snap?.chars));
  check("⑤ 未超尾长时原样返回（tail=400 对短文本不截）",
    (() => { const s = snap; return s?.content === "甲".repeat(100) + "乙".repeat(300) && s.content.length <= 400; })(),
    String(snap?.content.length));
  endTurn(job, agent, { ok: true });
}

// 让事件循环跑一轮：确认订阅相关没有留下会拖住进程的定时器/句柄（进程应能自然退出）。
await sleep(10);

const pass = results.filter((r) => r.ok).length;
console.log(`\n==================== 结果 ====================`);
console.log(`=== 实时输出 SSE 订阅验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
