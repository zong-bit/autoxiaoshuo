const groups = new Map();

export function gpuGroupForUrl(url) {
  let host = "";
  try {
    host = new URL(String(url || "")).hostname;
  } catch {
    host = String(url || "").trim();
  }
  if (!host || host === "127.0.0.1" || host === "localhost" || host === "::1") return "local";
  return host.toLowerCase();
}

export function gpuQueueStats() {
  const out = [];
  for (const [group, entry] of groups) {
    if (!entry.running && entry.queued.length === 0) continue;
    out.push({ group, running: entry.running, queued: entry.queued.map((item) => item.label) });
  }
  return out;
}

export function withGpuQueue(group, task, options = {}) {
  const label = String(options.label || "GPU 任务");
  let entry = groups.get(group);
  if (!entry) {
    entry = { running: null, queued: [], tail: Promise.resolve() };
    groups.set(group, entry);
  }
  const busy = Boolean(entry.running || entry.queued.length > 0);
  if (busy && options.onQueued) {
    try {
      options.onQueued({ group, ahead: entry.queued.length + (entry.running ? 1 : 0) });
    } catch {
      // 事件回调失败不影响排队。
    }
  }
  const item = { label };
  entry.queued.push(item);
  const next = entry.tail.then(async () => {
    const index = entry.queued.indexOf(item);
    if (index >= 0) entry.queued.splice(index, 1);
    entry.running = label;
    try {
      return await task();
    } finally {
      entry.running = null;
    }
  });
  entry.tail = next.catch(() => {});
  return next;
}
