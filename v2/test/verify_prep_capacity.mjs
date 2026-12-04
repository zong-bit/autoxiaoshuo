// 准备链并发口径（用户 2026-11-18 定死：「依赖完整就进准备链，唯一的限制就只是看 llm 空闲程度」）：
//   ① cap ＝ 主端点 + 备用端点 + 额外端点 − 1（给总控留一路），最少 1；
//   ② 删掉 fullParallel 后，5 个依赖齐全的段都能同时进队，同时在跑的不超过 cap；
//   ③ 封期（同一段准备连续失败 ≥3 次）内的段不进队列；
//   ④ 暂停/取消 → 清空排队（服务端 /pause 调的就是 stopQueue）。
// 数据目录与设置文件由 _fixture 隔离：真实 v2/data 与 settings.json 一个字节都不碰。
//
// 用法：node test/verify_prep_capacity.mjs
import fs from "node:fs/promises";
import path from "node:path";
import "./_fixture.mjs";
import { assertIsolated, makeFixtureJob } from "./_fixture.mjs";
import { stateFile, segmentRel } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import { prepCapacity, prepQueueStatus, enqueuePrepare, stopQueue } from "../lib/prepQueue.js";
import { recordProgress } from "../lib/taskLedger.js";
import { saveSettings } from "../lib/settings.js";
import { setPause } from "../lib/pause.js";

assertIsolated();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 造一个"依赖齐全"的夹具任务：5 段，每段都有 acting.md + shotlist.json（没有 story.txt，
//   所以进队后的 cyclePrepare 会在第一步就失败，不会触发任何真实 LLM 调用）。
async function makeDependencyReadyJob(prefix, count = 5) {
  const job = makeFixtureJob(prefix);
  const segments = Array.from({ length: count }, (_, i) => ({
    index: i + 1, scene: `测试场景 ${i + 1}`, startUnit: i + 1, endUnit: i + 1,
  }));
  await writeState(job, "segments.json", { segments });
  for (const s of segments) {
    for (const rel of [segmentRel(s.index, "acting.md"), segmentRel(s.index, "shotlist.json")]) {
      await fs.mkdir(path.dirname(stateFile(job, rel)), { recursive: true });
      await fs.writeFile(stateFile(job, rel), "{}", "utf8");
    }
  }
  return job;
}

// ───────── ① cap 的取值口径：配置的 LLM 并发总数 − 1 ─────────
hr("① cap ＝ 主端点 + 备用端点 + 额外端点 − 1（最少 1）");
{
  check("① 主端点 4 路 → cap 3", prepCapacity({ maxConcurrency: 4 }) === 3,
    String(prepCapacity({ maxConcurrency: 4 })));
  check("① 主 4 + 备用 1 → cap 4",
    prepCapacity({ maxConcurrency: 4, secondary: { enabled: true, maxConcurrency: 1 } }) === 4,
    String(prepCapacity({ maxConcurrency: 4, secondary: { enabled: true, maxConcurrency: 1 } })));
  check("① 主 4 + 备用 1 + 额外 1 → cap 5",
    prepCapacity({
      maxConcurrency: 4,
      secondary: { enabled: true, maxConcurrency: 1 },
      extra: [{ enabled: true, maxConcurrency: 1 }],
    }) === 5);
  check("① 备用/额外未启用不计入",
    prepCapacity({
      maxConcurrency: 4,
      secondary: { enabled: false, maxConcurrency: 4 },
      extra: [{ enabled: false, maxConcurrency: 4 }],
    }) === 3);
  check("① 主端点缺省 4 路 → cap 3", prepCapacity({}) === 3, String(prepCapacity({})));
  check("① 最少 1（主端点只有 1 路）", prepCapacity({ maxConcurrency: 1 }) === 1);
}

// 测试期间把 LLM 配置固定成"主端点 4 路、无备用/额外端"（cap=3），并断开真实端点地址。
{
  // 2026-12-03 统一口径：并发由 llm.nodes 决定（旧 secondary/extra 不再参与），这里直接写一个 4 路主节点。
  const saved = await saveSettings({
    llm: {
      disableThinking: true,
      nodes: [{
        id: "llm-main", name: "主推理端", enabled: true, primary: true,
        baseUrl: "http://127.0.0.1:9/v1", apiKey: "", apiFormat: "openai",
        model: "fake-model", logicModel: "",
        maxConcurrency: 4, timeoutMs: 3000, maxTokens: 8192,
        supportsImages: true, dropImages: false, agents: [], priority: 0,
      }],
    },
  });
  check("② 前置：测试设置已写入隔离文件（cap=3 口径）", saved.ok === true, JSON.stringify(saved.errors || saved.ok));
}

// ───────── ② 5 个依赖齐全的段：全部进队，同时在跑 ≤ cap ─────────
hr("② 5 个依赖齐全的段同时排队，受 cap（3）限制");
{
  const job = await makeDependencyReadyJob("_verify_prep_capacity_queue", 5);
  const res = await enqueuePrepare(job, [1, 2, 3, 4, 5], { focus: 1 });
  check("② 5 段全部进队（没有被 fullParallel 拦掉）",
    JSON.stringify(res.queued) === JSON.stringify([1, 2, 3, 4, 5]) && res.skipped.length === 0,
    JSON.stringify({ queued: res.queued, skipped: res.skipped }));

  // 采样：队列里同时能看到"在跑 + 排队"的 5 段，且在跑的数量始终不超过 cap。
  //   （夹具的 cyclePrepare 缺 story.txt 会立刻失败，所以在跑的数量是波动的；
  //     这里断言的是"全部进队、排队深度超过 cap、在跑不超过 cap"这三件事。）
  let maxRunning = 0;
  let maxWaiting = 0;
  let maxInFlight = 0;
  for (let i = 0; i < 200; i += 1) {
    const st = prepQueueStatus(job);
    maxRunning = Math.max(maxRunning, st.running.length);
    maxWaiting = Math.max(maxWaiting, st.waiting.length);
    maxInFlight = Math.max(maxInFlight, st.running.length + st.waiting.length);
    await sleep(5);
  }
  check("② 5 段能同时排队（队列同时在跑+等待 = 5）", maxInFlight === 5, String(maxInFlight));
  check("② 排队深度超过 cap（至少 2 段在等空闲槽位）", maxWaiting >= 2, String(maxWaiting));
  check("② 全程 running 不超过 cap（3）", maxRunning <= 3, String(maxRunning));
  check("② 状态里的 workers＝当前 cap（3）", prepQueueStatus(job).workers === 3,
    String(prepQueueStatus(job).workers));

  // 收尾：等 5 段都跑过一轮（证明没有"只能完整准备 2 条"的限制）。
  let done = 0;
  for (let i = 0; i < 300 && done < 5; i += 1) {
    await sleep(10);
    done = prepQueueStatus(job).done.filter((x) => [1, 2, 3, 4, 5].includes(x.segment)).length;
  }
  check("② 5 段都被派过活（无 fullParallel 条数限制）", done === 5, `done=${done}`);
}

// ───────── ③ 封期内的段不进队列 ─────────
hr("③ 同一段准备连续失败 ≥3 次（30 分钟封期）内的段不进队列");
{
  const job = makeFixtureJob("_verify_prep_capacity_blocked");
  await writeState(job, "segments.json", {
    segments: [
      { index: 1, scene: "测试场景 1", startUnit: 1, endUnit: 1 },
      { index: 2, scene: "测试场景 2", startUnit: 2, endUnit: 2 },
    ],
  });
  for (let i = 1; i <= 3; i += 1) {
    await recordProgress(job, { segment: 2, stage: "prepare", state: "failed", reason: `第 ${i} 次失败` });
  }
  await enqueuePrepare(job, [2], { focus: 2 });
  let entry = null;
  for (let i = 0; i < 100 && !entry; i += 1) {
    await sleep(10);
    entry = prepQueueStatus(job).done.find((x) => x.segment === 2);
  }
  check("③ 封期内的段不派活（done 记 ok:false）", Boolean(entry) && entry.ok === false, JSON.stringify(entry));
  check("③ 封期文案写明 30 分钟后自动再试", /30 分钟后自动再试/.test(String(entry?.error || "")),
    String(entry?.error || ""));
  check("③ 封期内的段没有留在队列里", prepQueueStatus(job).waiting.length === 0
    && prepQueueStatus(job).running.length === 0, JSON.stringify(prepQueueStatus(job)));
}

// ───────── ④ 暂停/取消 → 清空排队 ─────────
hr("④ 暂停时清空排队，且暂停期间不再入队");
{
  const job = await makeDependencyReadyJob("_verify_prep_capacity_pause", 5);
  await enqueuePrepare(job, [1, 2, 3, 4, 5], { focus: 1 });
  // 服务端 /pause 的顺序：先 setPause，再 stopQueue。
  await setPause(job, { by: "user", note: "测试暂停" });
  const dropped = stopQueue(job, "用户暂停");
  check("④ 暂停清空排队（waiting 归零）", prepQueueStatus(job).waiting.length === 0,
    JSON.stringify(prepQueueStatus(job).waiting));
  check("④ stopQueue 如实返回被清掉的段", dropped.dropped.length >= 1, JSON.stringify(dropped.dropped));

  const paused = await enqueuePrepare(job, [6], { focus: 6 });
  check("④ 暂停期间入队被拒（不再排新段）",
    paused.queued.length === 0 && paused.skipped.some((x) => String(x.reason).includes("暂停")),
    JSON.stringify({ queued: paused.queued, skipped: paused.skipped }));
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 准备链并发口径验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
