// 实时输出缓冲（lib/liveOutput.js）＋ pipeline 新增三字段（segment / scene / live）的合成用例。
// 只测**纯内存 / 纯函数**：不调 LLM、不读真实任务、不碰真实 data（数据目录由 _fixture 隔离）。
//
// 覆盖：
//   A begin → push → end 的字段与 running/ok 变化（含"结束后 isLive=false、记录仍保留"）；
//   B 正文/思考超过 8000 字符时只留尾部、chars 仍按累加值；
//   C 两个 job 互不串台；
//   D pipeline 里只**新增**三个字段：段号向前找、场景同一条事件、live 跟着实时通道走、正文不进 payload。
//
// 注：liveSnapshot / isLive / liveAgentIds / buildPipelineStatus 都是异步的（读端要合并 live 镜像文件）。
//
// 用法：node test/verify_live_output.mjs
import "./_fixture.mjs";
import { beginTurn, pushDelta, endTurn, liveSnapshot, isLive, liveAgentIds } from "../lib/liveOutput.js";
import { buildPipelineStatus } from "../lib/pipelineStatus.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const TAIL = 8000;
const CONTRACT_KEYS = ["id", "key", "running", "startedAt", "updatedAt", "seq", "chars", "content", "reasoning", "ok", "error"];
// 截尾断言要看缓冲区的完整上限：快照默认只回传 600 字（省带宽），这里显式要 8000。
const snapshotOf = async (jobId, agent) => (await liveSnapshot(jobId, { tail: TAIL })).find((x) => x.id === agent) || null;
const pipelineRow = (status, id) => status.groups.flatMap((g) => g.agents).find((a) => a.id === id) || null;

// ═══════════════ ① begin → push → end：字段与状态变化 ═══════════════
{
  hr("① begin → push → end");
  const job = "verify-live-turn";
  const agent = "previs:shots";
  const rec = beginTurn({ jobId: job, agent, round: 1 });
  check("① beginTurn：running=true / ok=null / seq=0 / chars=0",
    rec?.running === true && rec?.ok === null && rec?.seq === 0 && rec?.chars === 0,
    JSON.stringify({ running: rec?.running, ok: rec?.ok, seq: rec?.seq, chars: rec?.chars }));
  check("① beginTurn：startedAt/updatedAt 都是带时区的 ISO",
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/.test(String(rec?.startedAt))
    && rec?.startedAt === rec?.updatedAt,
    `${rec?.startedAt} / ${rec?.updatedAt}`);

  pushDelta(job, agent, { content: "第一段正文", reasoning: "先想一下" });
  let snap = await snapshotOf(job, agent);
  check("① 快照字段与契约完全一致（11 个，不多不少）",
    Boolean(snap) && CONTRACT_KEYS.every((k) => k in snap) && Object.keys(snap).length === CONTRACT_KEYS.length,
    Object.keys(snap || {}).join(","));
  check("① 进行中：running=true / ok=null / error 为空",
    snap?.running === true && snap?.ok === null && snap?.error === "",
    JSON.stringify({ running: snap?.running, ok: snap?.ok, error: snap?.error }));
  check("① chars＝正文 5 + 思考 4 = 9、seq=1",
    snap?.chars === 9 && snap?.seq === 1, JSON.stringify({ chars: snap?.chars, seq: snap?.seq }));
  check("① content/reasoning 分别是增量文本",
    snap?.content === "第一段正文" && snap?.reasoning === "先想一下",
    JSON.stringify({ content: snap?.content, reasoning: snap?.reasoning }));

  pushDelta(job, agent, { content: "，第二句" });
  snap = await snapshotOf(job, agent);
  check("① seq 单调递增（第二次增量后 seq=2、正文拼接）",
    snap?.seq === 2 && snap?.content === "第一段正文，第二句" && snap?.chars === 13,
    JSON.stringify({ seq: snap?.seq, chars: snap?.chars, content: snap?.content }));
  check("① 进行中：isLive=true、liveAgentIds 含该 agent",
    (await isLive(job, agent)) === true && (await liveAgentIds(job)).includes(agent),
    JSON.stringify(await liveAgentIds(job)));

  endTurn(job, agent, { ok: false, error: "上游返回 500：模型服务不可用" });
  snap = await snapshotOf(job, agent);
  check("① endTurn(失败)：running=false / ok=false / error 是一句原因",
    snap?.running === false && snap?.ok === false && snap?.error === "上游返回 500：模型服务不可用",
    JSON.stringify({ running: snap?.running, ok: snap?.ok, error: snap?.error }));
  check("① 结束后 isLive=false，但记录仍保留（界面显示最后一轮）",
    (await isLive(job, agent)) === false && (await liveSnapshot(job)).length === 1 && snap?.content === "第一段正文，第二句",
    JSON.stringify({ isLive: await isLive(job, agent), count: (await liveSnapshot(job)).length }));
  check("① endTurn(失败) 没给原因时也写一句可读原因",
    (() => {
      beginTurn({ jobId: job, agent });
      const r = endTurn(job, agent, { ok: false });
      return r?.ok === false && String(r?.error || "").length > 0;
    })(),
    String((await snapshotOf(job, agent))?.error || ""));

  beginTurn({ jobId: job, agent });
  pushDelta(job, agent, { content: "新的一轮" });
  const newSnap = await snapshotOf(job, agent);
  check("① 同一 agent 再次 beginTurn 覆盖前一次（chars/seq 归零、running=true）",
    newSnap?.chars === 4 && newSnap?.seq === 1 && newSnap?.running === true && newSnap?.ok === null,
    JSON.stringify({ chars: newSnap?.chars, seq: newSnap?.seq, running: newSnap?.running, ok: newSnap?.ok }));
  endTurn(job, agent, { ok: true });
  check("① endTurn(成功)：ok=true / error 清空",
    (await snapshotOf(job, agent))?.ok === true && (await snapshotOf(job, agent))?.error === "",
    JSON.stringify({ ok: (await snapshotOf(job, agent))?.ok, error: (await snapshotOf(job, agent))?.error }));
  check("① 没 beginTurn 过的 agent：pushDelta/endTurn 都返回 null（不伪造记录）",
    pushDelta(job, "enrich", { content: "x" }) === null && endTurn(job, "enrich", { ok: true }) === null,
    JSON.stringify((await liveSnapshot(job)).map((x) => x.id)));
}

// ═══════════════ ② 超长：正文/思考只留尾部 8000，chars 仍按累加值 ═══════════════
{
  hr("② 超长尾部截断");
  const job = "verify-live-tail";
  const agent = "enrich";
  beginTurn({ jobId: job, agent, round: 2 });
  pushDelta(job, agent, { content: "甲".repeat(5000) });
  pushDelta(job, agent, { content: "乙".repeat(5000) });
  let snap = await snapshotOf(job, agent);
  check("② 正文 10000 字符 → 只留尾部 8000（头 2000 被截）",
    snap?.content.length === TAIL
    && snap?.content === "甲".repeat(3000) + "乙".repeat(5000),
    `length=${snap?.content.length} head=${snap?.content.slice(0, 3)}`);
  check("② chars 仍按累加值记（10000，不受截断影响）", snap?.chars === 10000, String(snap?.chars));

  pushDelta(job, agent, { reasoning: "丙".repeat(9000) });
  snap = await snapshotOf(job, agent);
  check("② 思考 9000 字符 → 只留尾部 8000",
    snap?.reasoning.length === TAIL && snap?.reasoning === "丙".repeat(TAIL),
    `length=${snap?.reasoning.length}`);
  check("② chars＝正文 10000 + 思考 9000 = 19000、seq=3",
    snap?.chars === 19000 && snap?.seq === 3, JSON.stringify({ chars: snap?.chars, seq: snap?.seq }));
  endTurn(job, agent, { ok: true });
}

// ═══════════════ ③ 两个 job 互不串台 ═══════════════
{
  hr("③ job 隔离");
  const agent = "previs:shots";
  beginTurn({ jobId: "verify-live-a", agent });
  pushDelta("verify-live-a", agent, { content: "A 的正文", reasoning: "A 的思考" });
  beginTurn({ jobId: "verify-live-b", agent });
  pushDelta("verify-live-b", agent, { content: "B 的正文", reasoning: "B 的思考" });
  const a = await snapshotOf("verify-live-a", agent);
  const b = await snapshotOf("verify-live-b", agent);
  check("③ 同名 agent 在两个 job 里各留各的正文/思考",
    a?.content === "A 的正文" && a?.reasoning === "A 的思考"
    && b?.content === "B 的正文" && b?.reasoning === "B 的思考",
    JSON.stringify({ a: a?.content, b: b?.content }));
  check("③ liveSnapshot 只返回本 job 的 agent",
    (await liveSnapshot("verify-live-a")).length === 1 && (await liveSnapshot("verify-live-b")).length === 1
    && (await liveSnapshot("verify-live-none")).length === 0,
    JSON.stringify({ a: (await liveSnapshot("verify-live-a")).length, b: (await liveSnapshot("verify-live-b")).length, none: (await liveSnapshot("verify-live-none")).length }));
  endTurn("verify-live-a", agent, { ok: true });
  check("③ 结束 A 后 B 仍在跑（isLive 互不影响）",
    (await isLive("verify-live-a", agent)) === false && (await isLive("verify-live-b", agent)) === true,
    JSON.stringify({ a: await isLive("verify-live-a", agent), b: await isLive("verify-live-b", agent) }));
  endTurn("verify-live-b", agent, { ok: true });
  check("③ 都结束后 isLive 均为 false",
    (await isLive("verify-live-a", agent)) === false && (await isLive("verify-live-b", agent)) === false);
}

// ═══════════════ ④ pipeline：只新增 segment / scene / live ═══════════════
{
  hr("④ pipeline 三字段");
  const jobId = "verify-live-pipe";
  const settings = { llm: { disableThinking: false, noThinkingAgents: [] } };
  const job = { segments: [], gates: { pendingCount: 0 }, running: false };
  // 最后一条事件**不带 segment**：段号必须向前找它自己那条带 segment 的事件。
  const events = [
    { at: "2026-11-16T10:00:00.000+08:00", type: "job", phase: "start", round: 1 },
    { at: "2026-11-16T10:00:01.000+08:00", type: "llm", agent: "previs:shots", round: 1, phase: "request" },
    { at: "2026-11-16T10:00:02.000+08:00", type: "previs", agent: "previs:shots", round: 1, segment: 3, scene: "地铁站", phase: "done", ok: true },
    { at: "2026-11-16T10:00:03.000+08:00", type: "llm", agent: "previs:shots", round: 1, phase: "done" },
  ];
  const before = await buildPipelineStatus({ jobId, settings, job, events, running: true, busy: true });
  const row = pipelineRow(before, "previs:shots");
  check("④ segment＝3（向前找带 segment 的事件，最后一条没有也照样取到）",
    row?.segment === 3, JSON.stringify({ segment: row?.segment }));
  check("④ scene＝同一条事件的场景", row?.scene === "地铁站", JSON.stringify({ scene: row?.scene }));
  check("④ 此刻没在实时通道 → live=false", row?.live === false, JSON.stringify({ live: row?.live }));
  check("④ 其余字段一个没动（只多了这三个键）",
    Object.keys(row || {}).sort().join(",") === [
      "count", "id", "label", "lastAt", "live", "phase", "reworks", "scene", "segment", "state", "thinking", "thinkingIds",
    ].join(","),
    Object.keys(row || {}).join(","));
  check("④ 没段号的事件 → segment=null / scene=\"\"（gate 行）",
    (() => { const g = pipelineRow(before, "gate"); return g?.segment === null && g?.scene === "" && g?.live === false; })(),
    JSON.stringify(pipelineRow(before, "gate")));

  beginTurn({ jobId, agent: "previs:shots", round: 1 });
  pushDelta(jobId, "previs:shots", { content: "正在写第三段镜头…", reasoning: "先定机位" });
  const during = await buildPipelineStatus({ jobId, settings, job, events, running: true, busy: true });
  const row2 = pipelineRow(during, "previs:shots");
  check("④ beginTurn 后 live=true（pipeline 只看 running，不带正文）", row2?.live === true, JSON.stringify({ live: row2?.live }));
  check("④ 除 live 外，其余字段与之前逐字一致",
    JSON.stringify({ ...row2, live: false }) === JSON.stringify(row), JSON.stringify({ row, row2 }));
  check("④ 实时正文**没有**进 pipeline payload（5 秒轮询不会一直重建）",
    !JSON.stringify(during).includes("正在写第三段镜头") && !("content" in (row2 || {})) && !("reasoning" in (row2 || {})),
    `bytes=${JSON.stringify(during).length}`);
  endTurn(jobId, "previs:shots", { ok: true });
  const after = await buildPipelineStatus({ jobId, settings, job, events, running: true, busy: true });
  check("④ 结束后 live 回到 false", pipelineRow(after, "previs:shots")?.live === false,
    JSON.stringify({ live: pipelineRow(after, "previs:shots")?.live }));

  // 子级 id（previs:shots.review）也要归到「镜头」这一行（与事件分组同一套先到先得规则）。
  beginTurn({ jobId, agent: "previs:shots.review", round: 1 });
  const sub = await buildPipelineStatus({ jobId, settings, job, events, running: true, busy: true });
  check("④ 子级 agent id 归到同一行（previs:shots.review → 镜头 live=true）",
    pipelineRow(sub, "previs:shots")?.live === true, JSON.stringify({ live: pipelineRow(sub, "previs:shots")?.live }));
  endTurn(jobId, "previs:shots.review", { ok: true });
}

// ═══════════════ ⑤ 同一 agent 多路并发（按 key 分行，不再互相覆盖） ═══════════════
{
  hr("⑤ 同一 agent 多路并发");
  const job = "verify-live-multi";
  const agent = "previs:space";
  const kA = `${agent}:停尸场拆解间`;
  const kB = `${agent}:废弃义体仓库`;
  beginTurn({ jobId: job, agent, key: kA });
  beginTurn({ jobId: job, agent, key: kB });
  pushDelta(job, kA, { content: "A 场景的空间拆解" });
  pushDelta(job, kB, { content: "B 场景的空间拆解" });
  const snap = await liveSnapshot(job);
  const mine = snap.filter((x) => x.id === agent);
  check("⑤ 同一 agent 两条并发调用 → 两条记录（以前会互相覆盖，只剩 1 条）",
    mine.length === 2 && mine.every((x) => x.id === agent) && new Set(mine.map((x) => x.key)).size === 2,
    JSON.stringify(mine.map((x) => ({ id: x.id, key: x.key }))));
  check("⑤ 两路正文各是各的",
    mine.some((x) => x.content === "A 场景的空间拆解") && mine.some((x) => x.content === "B 场景的空间拆解"),
    JSON.stringify(mine.map((x) => x.content)));
  endTurn(job, kA, { ok: true });
  const after = await liveSnapshot(job);
  check("⑤ 结束一路，另一路仍在跑",
    after.filter((x) => x.id === agent && x.running).length === 1,
    JSON.stringify(after.map((x) => ({ key: x.key, running: x.running }))));
  endTurn(job, kB, { ok: true });
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n==================== 结果 ====================`);
console.log(`=== 实时输出缓冲验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
