// 任务台账（lib/taskLedger.js）验证：进度/利用率落盘、坏行容错、失败连击、阻塞判定、重启等价。
// 数据目录由 _fixture 隔离：只写临时任务目录，真实 v2/data 一个字节都不碰。
//
// 用法：node test/verify_task_ledger.mjs
import fs from "node:fs/promises";
import path from "node:path";
import "./_fixture.mjs";
import { assertIsolated, makeFixtureJob } from "./_fixture.mjs";
import { stateFile } from "../lib/paths.js";
import {
  recordProgress, readProgress, stageFailStreak, blockedStages, latestStages, recordUsage, usageSummary,
} from "../lib/taskLedger.js";

assertIsolated();

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

const job = makeFixtureJob("_verify_ledger");

hr("① 写入 → 读回（字段原样，badLines=0）");
{
  await recordProgress(job, { segment: 1, scene: "开场", stage: "acting", state: "queued", reason: "排队", startedAt: "2026-11-17T10:00:00.000+08:00", elapsedMs: 0, by: "scheduler" });
  await recordProgress(job, { segment: 1, scene: "开场", stage: "acting", state: "running", reason: "开始", startedAt: "2026-11-17T10:00:01.000+08:00", elapsedMs: 0, by: "worker" });
  await recordProgress(job, { segment: 1, scene: "开场", stage: "acting", state: "done", reason: "完成", startedAt: "2026-11-17T10:00:01.000+08:00", elapsedMs: 4200, by: "worker" });
  await recordProgress(job, { segment: 2, scene: "追逐", stage: "shotlist", state: "running", reason: "开始", startedAt: "", elapsedMs: 0, by: "worker" });
  const res = await readProgress(job);
  check("① 4 条全部读回，badLines=0", res.entries.length === 4 && res.badLines === 0, `entries=${res.entries.length} bad=${res.badLines}`);
  const third = res.entries[2] || {};
  check("① 字段原样（段/场景/环节/状态/耗时/执行者）",
    third.segment === 1 && third.scene === "开场" && third.stage === "acting" && third.state === "done"
    && third.elapsedMs === 4200 && third.by === "worker" && third.reason === "完成",
    JSON.stringify(third));
  check("① 每行都有 at（时间戳由台账自己写）", res.entries.every((e) => Boolean(e.at)), res.entries.map((e) => e.at).join(" | "));
  const bySeg = await readProgress(job, { segment: 1 });
  check("① segment=1 过滤 → 3 条", bySeg.entries.length === 3 && bySeg.entries.every((e) => e.segment === 1), `entries=${bySeg.entries.length}`);
  const bySince = await readProgress(job, { since: "2000-01-01T00:00:00.000Z" });
  check("① since=很久以前 → 全部 4 条", bySince.entries.length === 4, `entries=${bySince.entries.length}`);
  const future = await readProgress(job, { since: "2999-01-01T00:00:00.000Z" });
  check("① since=未来 → 0 条（不糊弄）", future.entries.length === 0, `entries=${future.entries.length}`);
  const tail = await readProgress(job, { limit: 2 });
  check("① limit=2 → 取最后 2 条", tail.entries.length === 2 && tail.entries[1].segment === 2, JSON.stringify(tail.entries.map((e) => e.stage)));
}

hr("② 坏行跳过并计数（不影响好行）");
{
  const file = stateFile(job, "ledger/progress.ndjson");
  await fs.appendFile(file, "这不是 JSON\n{\"broken\":\n\n", "utf8");
  const res = await readProgress(job);
  check("② 好行仍是 4 条", res.entries.length === 4, `entries=${res.entries.length}`);
  check("② 坏行计数=2（空行不算坏行）", res.badLines === 2, `badLines=${res.badLines}`);
}

hr("③ stageFailStreak：连续失败计数，遇 done 归零");
{
  const job2 = makeFixtureJob("_verify_streak");
  await recordProgress(job2, { segment: 5, stage: "prepare", state: "failed", reason: "白模超时" });
  await recordProgress(job2, { segment: 5, stage: "prepare", state: "blocked", reason: "连续失败" });
  await recordProgress(job2, { segment: 5, stage: "prepare", state: "failed", reason: "又失败" });
  check("③ 3 次 failed/blocked → 3", await stageFailStreak(job2, { segment: 5, stage: "prepare" }) === 3,
    String(await stageFailStreak(job2, { segment: 5, stage: "prepare" })));
  await recordProgress(job2, { segment: 5, stage: "prepare", state: "done", reason: "成功" });
  check("③ 之后 done → 0", await stageFailStreak(job2, { segment: 5, stage: "prepare" }) === 0);
  check("③ 只数同一段同一环节（其它段/环节为 0）",
    await stageFailStreak(job2, { segment: 6, stage: "prepare" }) === 0
    && await stageFailStreak(job2, { segment: 5, stage: "shotlist" }) === 0);
  check("③ 缺 segment/stage → 0（不猜）",
    await stageFailStreak(job2, { stage: "prepare" }) === 0
    && await stageFailStreak(job2, { segment: 5 }) === 0);

  // 时间窗口：两小时前那条失败不应计入 1 小时窗口，但计入 6 小时窗口。
  const job3 = makeFixtureJob("_verify_streak_window");
  const file3 = stateFile(job3, "ledger/progress.ndjson");
  await fs.mkdir(path.dirname(file3), { recursive: true });
  const oldAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  await fs.appendFile(file3, `${JSON.stringify({ at: oldAt, segment: 7, stage: "draft", state: "failed", reason: "两小时前" })}\n`, "utf8");
  await recordProgress(job3, { segment: 7, stage: "draft", state: "failed", reason: "刚失败" });
  await recordProgress(job3, { segment: 7, stage: "draft", state: "blocked", reason: "刚阻塞" });
  const oneHour = await stageFailStreak(job3, { segment: 7, stage: "draft", windowMs: 60 * 60 * 1000 });
  check("③ 1 小时窗口内 → 2（两小时前那条不算）", oneHour === 2, String(oneHour));
  // 2026-11-18 契约变更：默认窗口改为一处常量 BLOCKED_WINDOW_MS（30 分钟），与 dispatch/prepQueue 一致。
  const byDefault = await stageFailStreak(job3, { segment: 7, stage: "draft" });
  check("③ 默认 30 分钟窗口 → 2（两小时前那条不算）", byDefault === 2, String(byDefault));
  const sixHours = await stageFailStreak(job3, { segment: 7, stage: "draft", windowMs: 6 * 60 * 60 * 1000 });
  check("③ 显式 6 小时窗口 → 3", sixHours === 3, String(sixHours));
}

hr("④ blockedStages：只报连续次数 ≥ 3 的环节");
{
  const job4 = makeFixtureJob("_verify_blocked");
  await recordProgress(job4, { segment: 3, stage: "acting", state: "failed", reason: "第一次" });
  await recordProgress(job4, { segment: 3, stage: "acting", state: "failed", reason: "第二次" });
  let bl = await blockedStages(job4);
  check("④ 连续 2 次 → 不报", bl.length === 0, JSON.stringify(bl));
  await recordProgress(job4, { segment: 3, stage: "acting", state: "failed", reason: "模型总返回空" });
  bl = await blockedStages(job4);
  check("④ 连续 3 次 → 报 1 条", bl.length === 1, JSON.stringify(bl));
  check("④ 带段/环节/原因/次数/最后时间",
    bl[0]?.segment === 3 && bl[0]?.stage === "acting" && bl[0]?.count === 3
    && bl[0]?.reason === "模型总返回空" && Boolean(bl[0]?.lastAt),
    JSON.stringify(bl[0]));
  await recordProgress(job4, { segment: 4, stage: "acting", state: "failed", reason: "只失败一次" });
  await recordProgress(job4, { segment: 3, stage: "acting", state: "done", reason: "恢复" });
  bl = await blockedStages(job4);
  check("④ 最新一条是 done → 该环节不再报", bl.length === 0, JSON.stringify(bl));
  const loose = await blockedStages(job4, { minStreak: 1 });
  check("④ minStreak 可调（1 → 报第 4 段那 1 次）",
    loose.some((b) => b.segment === 4 && b.stage === "acting" && b.count === 1), JSON.stringify(loose));
  const narrow = await blockedStages(job4, { windowMs: 1 });
  check("④ 时间窗口把老账挡在外面（windowMs=1）", narrow.length === 0, JSON.stringify(narrow));
}

hr("⑤ latestStages：每段每环节只留最近一次");
{
  const job5 = makeFixtureJob("_verify_latest");
  await recordProgress(job5, { segment: 1, scene: "开场", stage: "acting", state: "running", reason: "跑" });
  await recordProgress(job5, { segment: 1, scene: "开场", stage: "acting", state: "done", reason: "好了", startedAt: "2026-11-17T10:00:00.000+08:00", elapsedMs: 1234 });
  await recordProgress(job5, { segment: 1, scene: "开场", stage: "prompt", state: "running", reason: "写" });
  const latest = await latestStages(job5);
  const acting = latest.find((x) => x.segment === 1 && x.stage === "acting");
  check("⑤ 同段同环节只留最近一条（done）", latest.length === 2 && acting?.state === "done", JSON.stringify(latest));
  check("⑤ 带场景/原因/开始时间/耗时/时间戳",
    acting?.scene === "开场" && acting?.reason === "好了" && acting?.startedAt === "2026-11-17T10:00:00.000+08:00"
    && acting?.elapsedMs === 1234 && Boolean(acting?.at),
    JSON.stringify(acting));
  const limited = await latestStages(job5, { limit: 1 });
  check("⑤ limit=1 只扫最后一行（此时只有 prompt）",
    limited.length === 1 && limited[0].stage === "prompt", JSON.stringify(limited));
}

const job6 = makeFixtureJob("_verify_usage");

hr("⑥ usageSummary：忙/闲比例按 10 秒一个采样计算");
{
  for (let i = 0; i < 10; i += 1) {
    await recordUsage(job6, {
      units: {
        main: { busy: i < 6, holder: i < 6 ? "conductor" : "" },
        secondary: false,
        extra: i % 2 === 0,
        comfyLocal: { busy: i < 2, holder: i < 2 ? "第1段" : "" },
        blender: { busy: false, holder: "" },
      },
    });
  }
  const s = await usageSummary(job6);
  check("⑥ 默认窗口 1 小时 / minutes=60", s.windowMs === 60 * 60 * 1000 && s.minutes === 60, JSON.stringify({ windowMs: s.windowMs, minutes: s.minutes }));
  check("⑥ main 6/10 → 0.6、samples=10、busyMs=60000、idleMs=40000",
    s.units.main?.busyRatio === 0.6 && s.units.main?.samples === 10
    && s.units.main?.busyMs === 60000 && s.units.main?.idleMs === 40000,
    JSON.stringify(s.units.main));
  check("⑥ 布尔值采样也能算（extra 5/10 → 0.5）", s.units.extra?.busyRatio === 0.5, JSON.stringify(s.units.extra));
  check("⑥ comfyLocal 2/10 → 0.2、blender 0/10 → 0",
    s.units.comfyLocal?.busyRatio === 0.2 && s.units.blender?.busyRatio === 0,
    JSON.stringify({ comfyLocal: s.units.comfyLocal, blender: s.units.blender }));

  // 窗口外的老采样不计入 1 小时汇总，但在 3 小时窗口里算进来。
  const usageFile = stateFile(job6, "ledger/usage.ndjson");
  await fs.mkdir(path.dirname(usageFile), { recursive: true });
  const oldAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
  await fs.appendFile(usageFile, `${JSON.stringify({ at: oldAt, units: { main: { busy: true, holder: "旧采样" } } })}\n`, "utf8");
  const oneHour = await usageSummary(job6);
  check("⑥ 1 小时窗口不含两小时前的采样（仍 10 条 / 0.6）",
    oneHour.units.main?.samples === 10 && oneHour.units.main?.busyRatio === 0.6, JSON.stringify(oneHour.units.main));
  const threeHours = await usageSummary(job6, { windowMs: 3 * 60 * 60 * 1000 });
  check("⑥ 3 小时窗口把旧采样算进来（7/11 → 0.636）",
    threeHours.units.main?.samples === 11 && threeHours.units.main?.busyRatio === 0.636,
    JSON.stringify(threeHours.units.main));
}

hr("⑦ 重启等价：换一个模块实例（等同新进程，内存计数全空）仍读到同一份台账");
{
  const fresh = await import("../lib/taskLedger.js?restart=1");
  const res = await fresh.readProgress(job);
  check("⑦ 新实例读回同样的 4 条好行（坏行仍计 2）",
    res.entries.length === 4 && res.badLines === 2, `entries=${res.entries.length} bad=${res.badLines}`);
  const usage = await fresh.usageSummary(job6);
  check("⑦ 新实例读回利用率（main 0.6）", usage.units.main?.busyRatio === 0.6, JSON.stringify(usage.units.main));
  const blocked = await fresh.blockedStages(job);
  check("⑦ 新实例读回阻塞判定（该任务没有阻塞）", blocked.length === 0, JSON.stringify(blocked));
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 任务台账验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
