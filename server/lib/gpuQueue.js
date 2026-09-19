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
  // priority="high"：插到队列最前（极速验证跑得快，必须优先于正片出队，
  // 否则验证节点会被自己排队的正片堵在后面，违背"验证优先"调度设计）。
  const high = options.priority === "high";
  let entry = groups.get(group);
  if (!entry) {
    entry = { running: null, queued: [] };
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
  return new Promise((resolve, reject) => {
    const item = { label, high, task, resolve, reject };
    if (high) {
      // 插到所有普通任务之后、正在运行的任务之前
      const firstNormal = entry.queued.findIndex((q) => !q.high);
      if (firstNormal < 0) entry.queued.push(item);
      else entry.queued.splice(firstNormal, 0, item);
    } else {
      entry.queued.push(item);
    }
    pump(entry);
  });
}

function pump(entry) {
  if (entry.running || entry.queued.length === 0) return;
  const item = entry.queued.shift();
  entry.running = item.label;
  Promise.resolve()
    .then(() => item.task())
    .then(
      (value) => item.resolve(value),
      (error) => item.reject(error),
    )
    .finally(() => {
      entry.running = null;
      pump(entry);
    });
}
