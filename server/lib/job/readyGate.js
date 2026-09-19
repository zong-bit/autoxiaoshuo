// 「就绪即派发」的等待原语（用户定稿 2026-09-13）。
//
// 调度只看两条：
//   ① 输入条件：这个工作单元的前置数据是否**已经定稿、不会再用它变**；
//   ② 并发数量：全进程 LLM 额度还有没有空槽（额度在 llm.js 的 lane 里，发请求时才申领）。
// 两条都满足就立刻开跑；欠缺就按 pollMs（默认 10s）再看一次，不满足就一直等。
// 返工不由这里兜 —— 谁被返工改了，就让依赖它的下游自己重跑。
//
// 关键点：**等条件的调用方不占 LLM 额度**（额度是真正发请求时才向 lane 申领的），
// 所以一个单元在等条件时，别的就绪单元照样能跑满额度。
//
// 为什么要有 onWait：等条件的时候流水线看起来就像"卡住了"，必须把"在等什么、等了多久"
// 报出来（进任务日志），否则用户只能看到一个不动了的进度条。
export const READY_POLL_MS = 10000;

// 可被取消打断的 sleep：取消后立刻返回，不用干等满一个 poll 周期
export function sleepWithSignal(ms, signal) {
  if (!signal) return new Promise((resolve) => setTimeout(resolve, ms));
  return new Promise((resolve) => {
    const done = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", done);
      resolve();
    };
    const timer = setTimeout(done, ms);
    if (signal.aborted) done();
    else signal.addEventListener("abort", done, { once: true });
  });
}

// 等到 isReady() 为真再返回 true；被取消则返回 false（调用方据此收工）。
// onWait：等超过 stallWarnMs 还没就绪时报一次（只报一次），用于日志/进度展示。
export async function waitUntilReady(isReady, { pollMs = READY_POLL_MS, signal = null, onWait = null, stallWarnMs = 5 * 60 * 1000 } = {}) {
  let waited = 0;
  let warned = false;
  for (;;) {
    if (signal?.aborted) return false;
    if (await isReady()) return true;
    if (!warned && onWait && waited >= stallWarnMs) {
      warned = true;
      onWait(Math.round(waited / 1000));
    }
    await sleepWithSignal(pollMs, signal);
    waited += pollMs;
  }
}
