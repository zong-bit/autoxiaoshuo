// 跨进程实时输出（lib/liveOutput.js 的「内存 + live 镜像合并」）合成用例。
// 只测文件/内存，不调 LLM、不碰真实 data（数据目录由 _fixture 隔离）。
//
// 覆盖：
//   A 别的进程写的镜像（pid≠本进程）能并进快照：running / ended 两条都在，liveAgentIds、isLive 正确；
//   B 同 id 冲突：内存更新更晚 → 取内存；镜像更新更晚 → 取镜像；
//   C 过期判活：running=true 但 2 分钟没更新 → running=false；updatedAt 1 小时前 → 整条不出现；
//   D 镜像只留尾部 2000 字（正文 5000 字 → 文件里是最后 2000 字）；
//   E 落盘节流＋补写最后一版（连续三次增量 → 文件里是最后一版）；
//   F 坏文件 / 本进程写的镜像 / 文件名安全化。
//
// 用法：node test/verify_live_mirror.mjs
import { makeFixtureJob } from "./_fixture.mjs";   // 必须最先（它把 DATA_DIR 指到临时工作区）
import fs from "node:fs";
import path from "node:path";
import { jobDir } from "../lib/paths.js";
import { beginTurn, pushDelta, endTurn, liveSnapshot, isLive, liveAgentIds, readMirror } from "../lib/liveOutput.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const iso = (msAgo) => new Date(Date.now() - msAgo).toISOString();

// 模拟"另一个进程"：直接往 data/<job>/live/<安全化 key>.json 写一条镜像（pid 用 999999）。
//   文件名口径与 lib/liveOutput.js 的 mirrorFileName 一致：encodeURIComponent 后把非 [A-Za-z0-9_.-] 换成 _。
const safeFile = (key) => `${encodeURIComponent(String(key ?? "")).replace(/[^A-Za-z0-9_.-]/g, "_") || "agent"}.json`;
function writeMirror(jobId, agent, patch = {}) {
  const dir = path.join(jobDir(jobId), "live");
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, safeFile(agent));
  const at = new Date().toISOString();
  const record = {
    id: agent, running: true, startedAt: iso(5000), updatedAt: at, seq: 1, chars: 10,
    content: "镜像正文", reasoning: "", ok: null, error: "", pid: 999999, at,
    ...patch,
  };
  fs.writeFileSync(file, JSON.stringify(record), "utf8");
  return file;
}

// ═══════════════ ① 别的进程写的镜像并进快照 ═══════════════
{
  hr("① 跨进程镜像合并");
  const job = makeFixtureJob("_verify_mirror");
  const runningAgent = "previs:inventory";
  const endedAgent = "previs:space.layout";
  const runningFile = writeMirror(job, runningAgent, { running: true, content: "正在盘点场景物件…" });
  writeMirror(job, endedAgent, { running: false, ok: true, content: "空间拆解完成" });

  const snap = await liveSnapshot(job, { tail: 600 });
  const running = snap.find((x) => x.id === runningAgent);
  const ended = snap.find((x) => x.id === endedAgent);
  check("① 子进程写的两条镜像都出现在快照里（running / ended 各一条）",
    snap.length === 2 && running?.running === true && ended?.running === false,
    JSON.stringify(snap.map((x) => ({ id: x.id, running: x.running }))));
  check("① 快照里就是镜像的正文/ok", running?.content === "正在盘点场景物件…" && ended?.ok === true,
    JSON.stringify({ running: running?.content, ok: ended?.ok }));
  check("① liveAgentIds 含 running 那条、不含 ended 那条",
    (await liveAgentIds(job)).includes(runningAgent) && !(await liveAgentIds(job)).includes(endedAgent),
    JSON.stringify(await liveAgentIds(job)));
  check("① isLive：running=true / ended=false",
    (await isLive(job, runningAgent)) === true && (await isLive(job, endedAgent)) === false,
    JSON.stringify({ running: await isLive(job, runningAgent), ended: await isLive(job, endedAgent) }));
  check("① readMirror 直读也拿到这两条（pid=999999）",
    (await readMirror(job)).length === 2 && (await readMirror(job)).every((r) => r.pid === 999999),
    JSON.stringify((await readMirror(job)).map((r) => r.pid)));
  console.log(`[落盘路径示例] ${runningFile}`);
}

// ═══════════════ ② 同 id：谁的 updatedAt 更新取谁 ═══════════════
{
  hr("② 同 id 合并规则");
  const job = makeFixtureJob("_verify_mirror_win");
  // 内存更新更晚：镜像写一条 10 秒前的。
  const memAgent = "previs:space";
  beginTurn({ jobId: job, agent: memAgent });
  pushDelta(job, memAgent, { content: "内存里的新正文" });
  // 镜像更新更晚：镜像的 updatedAt 设在 5 秒后。
  const mirrorAgent = "previs:placement";
  beginTurn({ jobId: job, agent: mirrorAgent });
  pushDelta(job, mirrorAgent, { content: "内存里的旧正文" });
  // 等本进程自己的镜像先落盘（否则会被下面手写的"另一进程"镜像反覆盖，测的就不是合并规则了）。
  await sleep(60);
  writeMirror(job, memAgent, { updatedAt: iso(10000), content: "镜像里的旧正文" });
  const future = new Date(Date.now() + 5000).toISOString();
  writeMirror(job, mirrorAgent, { updatedAt: future, content: "镜像里的新正文" });

  const snap = await liveSnapshot(job);
  check("② 内存更新更晚 → 取内存那条",
    snap.find((x) => x.id === memAgent)?.content === "内存里的新正文",
    String(snap.find((x) => x.id === memAgent)?.content));
  check("② 镜像更新更晚 → 取镜像那条",
    snap.find((x) => x.id === mirrorAgent)?.content === "镜像里的新正文",
    String(snap.find((x) => x.id === mirrorAgent)?.content));
  endTurn(job, memAgent, { ok: true });
  endTurn(job, mirrorAgent, { ok: true });
}

// ═══════════════ ③ 过期判活 / 陈旧记录 ═══════════════
{
  hr("③ 过期判活");
  const job = makeFixtureJob("_verify_mirror_stale");
  const stalledAgent = "previs:space.layout";
  writeMirror(job, stalledAgent, { running: true, updatedAt: iso(2 * 60 * 1000), content: "2 分钟没动静" });
  const goneAgent = "previs:inventory";
  writeMirror(job, goneAgent, { running: true, updatedAt: iso(60 * 60 * 1000), content: "1 小时前" });

  const snap = await liveSnapshot(job);
  const stalled = snap.find((x) => x.id === stalledAgent);
  check("③ running=true 但 2 分钟没更新 → 快照里 running=false（记录仍在）",
    Boolean(stalled) && stalled.running === false,
    JSON.stringify({ found: Boolean(stalled), running: stalled?.running }));
  check("③ liveAgentIds 不再包含它（不会永远呼吸）",
    !(await liveAgentIds(job)).includes(stalledAgent),
    JSON.stringify(await liveAgentIds(job)));
  check("③ updatedAt 1 小时前的整条不出现",
    snap.find((x) => x.id === goneAgent) === undefined && snap.length === 1,
    JSON.stringify(snap.map((x) => x.id)));
}

// ═══════════════ ④ 镜像只留尾部 2000 字 ═══════════════
{
  hr("④ 镜像尾部 2000");
  const job = makeFixtureJob("_verify_mirror_tail");
  const agent = "previs:placement";
  beginTurn({ jobId: job, agent });
  pushDelta(job, agent, { content: "甲".repeat(5000) });
  endTurn(job, agent, { ok: true });   // endTurn 立刻写最终版（不等节流）
  const file = path.join(jobDir(job), "live", safeFile(agent));
  let mirrored = null;
  for (let i = 0; i < 40 && !mirrored; i += 1) {   // 落盘是异步的：最多等 2 秒
    try {
      const obj = JSON.parse(fs.readFileSync(file, "utf8"));
      if (obj.running === false) mirrored = obj;
    } catch { /* 还没写出来 */ }
    if (!mirrored) await sleep(50);
  }
  check("④ 文件已落盘、且文件名安全化（冒号等字符被编码成安全字符）",
    Boolean(mirrored) && fs.existsSync(file), file);
  check("④ 正文 5000 字 → 文件里只留尾部 2000 字（与前缀无关）",
    mirrored?.content.length === 2000 && mirrored?.content === "甲".repeat(2000),
    `length=${mirrored?.content?.length}`);
  check("④ chars 仍是累加值 5000（截尾不影响计数）", mirrored?.chars === 5000, String(mirrored?.chars));
  check("④ 本进程写的镜像不被 readMirror 收（pid===本进程：以内存为准）",
    (await readMirror(job)).length === 0, JSON.stringify((await readMirror(job)).map((r) => r.id)));
  check("④ 快照仍能读到这一轮（来自内存）",
    (await liveSnapshot(job)).find((x) => x.id === agent)?.content === "甲".repeat(600),
    String((await liveSnapshot(job)).find((x) => x.id === agent)?.content.length));
}

// ═══════════════ ⑤ 节流 + 补写最后一版 ═══════════════
{
  hr("⑤ 节流 / 补写");
  const job = makeFixtureJob("_verify_mirror_throttle");
  const agent = "previs:space";
  const file = path.join(jobDir(job), "live", safeFile(agent));
  beginTurn({ jobId: job, agent });
  pushDelta(job, agent, { content: "a" });
  await sleep(40);
  pushDelta(job, agent, { content: "b" });
  await sleep(40);
  pushDelta(job, agent, { content: "c" });
  await sleep(500);   // 等节流窗口 + trailing 补写
  const obj = JSON.parse(fs.readFileSync(file, "utf8"));
  check("⑤ 三次增量落在 250ms 窗口内 → 文件里是最后一版（abc、seq=3）",
    obj.content === "abc" && obj.seq === 3, JSON.stringify({ content: obj.content, seq: obj.seq }));
  endTurn(job, agent, { ok: true });
  await sleep(50);
  const ended = JSON.parse(fs.readFileSync(file, "utf8"));
  check("⑤ endTurn 立刻写最终版（running=false / ok=true）",
    ended.running === false && ended.ok === true, JSON.stringify({ running: ended.running, ok: ended.ok }));
}

// ═══════════════ ⑥ 坏文件 / 不存在目录 ═══════════════
{
  hr("⑥ 容错");
  const job = makeFixtureJob("_verify_mirror_bad");
  const dir = path.join(jobDir(job), "live");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "broken.json"), "{ 不是 json", "utf8");
  fs.writeFileSync(path.join(dir, "no-id.json"), JSON.stringify({ running: true }), "utf8");
  fs.writeFileSync(path.join(dir, "note.txt"), "不是镜像", "utf8");
  check("⑥ 坏 json / 没有 id / 非 .json 都被忽略（不抛错）",
    (await readMirror(job)).length === 0 && (await liveSnapshot(job)).length === 0,
    JSON.stringify(await readMirror(job)));
  check("⑥ 目录不存在时返回空（不抛错）",
    (await readMirror("verify-mirror-none")).length === 0
    && (await liveSnapshot("verify-mirror-none")).length === 0
    && (await liveAgentIds("verify-mirror-none")).length === 0);
}

// ═══════════════ ⑦ 同一 agent 两个对象并发（key 不同）→ 两个镜像文件、快照两条 ═══════════════
{
  hr("⑦ 同一 agent 多路并发（跨进程）");
  const job = makeFixtureJob("_verify_mirror_multi");
  const agent = "previs:space";
  const kA = `${agent}:停尸场拆解间`;
  const kB = `${agent}:废弃义体仓库`;
  writeMirror(job, kA, { id: agent, key: kA, content: "A 场景：正在拆解空间" });
  writeMirror(job, kB, { id: agent, key: kB, content: "B 场景：正在拆解空间" });
  const snap = await liveSnapshot(job, { tail: 600 });
  const mine = snap.filter((x) => x.id === agent);
  check("⑦ 同一 agent 的两路镜像各占一条（文件名按 key，不再互相覆盖）",
    mine.length === 2 && new Set(mine.map((x) => x.key)).size === 2,
    JSON.stringify(mine.map((x) => ({ id: x.id, key: x.key }))));
  check("⑦ 两路正文各是各的",
    mine.some((x) => x.content === "A 场景：正在拆解空间") && mine.some((x) => x.content === "B 场景：正在拆解空间"),
    JSON.stringify(mine.map((x) => x.content)));
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n==================== 结果 ====================`);
console.log(`=== 实时输出跨进程镜像验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
