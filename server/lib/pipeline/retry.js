// 阶段执行的重试与降级（兜底铁律：任一阶段失败不弄挂整任务）。
// 策略：最多 maxAttempts 次；全部失败后若允许降级，沿用该阶段旧值并标记 degraded；
// 旧值也没有则标记 failed 并阻断依赖它的下游（下游自动 skip）。

export const DEFAULT_MAX_ATTEMPTS = 3;

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

// 可取消的 sleep：abort 信号到来时提前结束等待
export function cancellableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener?.("abort", done);
      resolve();
    }
    signal?.addEventListener?.("abort", done, { once: true });
  });
}

// 执行一个阶段函数，带重试。
// run(attempt) 返回 { ok, data?, error? }；抛异常按失败处理。
// 返回 { ok, data, attempts, degraded, error }
export async function runStageWithRetry({
  run,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  retryDelayMs = 2000,
  signal = null,
  onAttemptFailed = null,
  getFallback = null,
}) {
  let lastError = "";
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) {
      return { ok: false, aborted: true, attempts: attempt - 1, error: "已取消" };
    }
    try {
      const result = await run(attempt);
      if (result && result.ok) {
        return { ok: true, data: result.data, attempts: attempt, degraded: false, error: "" };
      }
      lastError = (result && result.error) || "阶段返回失败";
    } catch (error) {
      lastError = error?.message || String(error);
    }
    if (typeof onAttemptFailed === "function") {
      onAttemptFailed(attempt, maxAttempts, lastError);
    }
    if (attempt < maxAttempts) await cancellableSleep(retryDelayMs * attempt, signal);
  }
  // 重试耗尽：尝试降级沿用旧值
  if (typeof getFallback === "function") {
    const fallback = getFallback();
    if (fallback !== undefined && fallback !== null) {
      return { ok: true, data: fallback, attempts: maxAttempts, degraded: true, error: lastError };
    }
  }
  return { ok: false, attempts: maxAttempts, degraded: false, error: lastError };
}
