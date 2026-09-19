// 冒烟测试：就绪即派发的等待原语（用户定稿 2026-09-13：①输入条件 ②并发数量，都满足才启动）
import assert from "node:assert";
import { waitUntilReady, sleepWithSignal, READY_POLL_MS } from "../lib/job/readyGate.js";

let pass = 0;
async function check(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

await check("默认轮询间隔是 10s（用户定的 10~15s）", () => assert.strictEqual(READY_POLL_MS, 10000));

await check("条件一开始就成立 → 立刻返回 true，不空转", async () => {
  const t0 = Date.now();
  const ok = await waitUntilReady(() => true, { pollMs: 50 });
  assert.strictEqual(ok, true);
  assert.ok(Date.now() - t0 < 20, "不该等一个轮询周期");
});

await check("条件第 3 次才成立 → 轮询到就返回（欠缺就继续等）", async () => {
  let n = 0;
  const ok = await waitUntilReady(() => ++n >= 3, { pollMs: 5 });
  assert.strictEqual(ok, true);
  assert.ok(n >= 3);
});

await check("等待期间被取消 → 返回 false，不干等满一轮", async () => {
  const controller = new AbortController();
  setTimeout(() => controller.abort(), 30);
  const t0 = Date.now();
  const ok = await waitUntilReady(() => false, { pollMs: 5000, signal: controller.signal });
  assert.strictEqual(ok, false);
  assert.ok(Date.now() - t0 < 500, `取消后应立刻返回，实际 ${Date.now() - t0}ms`);
});

await check("等太久只报一次 onWait（用于把'在等什么'写进日志）", async () => {
  let warns = 0;
  await waitUntilReady(() => false, {
    pollMs: 5,
    stallWarnMs: 15,
    onWait: () => (warns += 1),
    signal: AbortSignal.timeout(60),
  });
  assert.strictEqual(warns, 1);
});

await check("sleepWithSignal：无 signal 时正常睡满", async () => {
  const t0 = Date.now();
  await sleepWithSignal(25);
  assert.ok(Date.now() - t0 >= 20);
});

await check("sleepWithSignal：已取消的信号立刻返回", async () => {
  const controller = new AbortController();
  controller.abort();
  const t0 = Date.now();
  await sleepWithSignal(5000, controller.signal);
  assert.ok(Date.now() - t0 < 50);
});

console.log(`\n${pass} 项通过${process.exitCode ? "（有失败）" : ""}`);
