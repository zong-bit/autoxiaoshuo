// 场景名归一与对齐（A8 分段 ↔ A1 骨架地点）。
// 铁律：骨架的地点清单是权威，分段只能逐字取用，不得自行改名或把新地点并进旧场景。
// 实测事故（2026-09-11，任务 58129ed3）：骨架含「西区下水道」4 拍与「回忆·出租屋」，
// A8 把下水道内容标成了「雾港桥下」「雾港桥下巷道」，且场景名原样入库、零校验；
// 而 A4 场景设计的清单只从 segment.scene 收集 → 这两个地点拿不到场景卡、场景图，
// 也没有对应转场条目（用户报"下水道部分没生成出来""钻栅栏没有对应场景"）。

// 回忆/梦境/闪回类场次的**前缀标记**：这类场次在时间线上是"插一段出来演"，
// 与现实的同一地点必须区分（否则会复用同一张场景底图，画面错乱）。
const MEMORY_PREFIX_RE = /^(回忆|梦境|闪回)\s*[·:：]?/;

export function isMemorySceneName(name) {
  return MEMORY_PREFIX_RE.test(String(name || "").trim());
}

// 归一：去掉回忆/梦境前缀与"深处/内部"这类无信息后缀，用于判定两个名字是不是同一地点
export function sceneKey(name) {
  return String(name || "")
    .trim()
    .replace(MEMORY_PREFIX_RE, "")
    .replace(/(深处|内部|尽头|入口|附近|一带)$/, "")
    .trim();
}

export function sameSceneName(a, b) {
  const x = sceneKey(a);
  const y = sceneKey(b);
  return Boolean(x) && x === y;
}

// 分段场景名对齐骨架清单：能对上的统一改成骨架原词（消除"雾港小巷"↔"雾港小巷深处"这类漂移）。
// 对不上清单的（LLM 自造名）原样保留并回报——交给分段验收门按内容判定归属，不在这里瞎猜。
export function alignSegmentScenes(segments, sceneOrder) {
  const byKey = new Map();
  for (const name of sceneOrder || []) {
    const key = sceneKey(name);
    if (key && !byKey.has(key)) byKey.set(key, String(name).trim());
  }
  let renamed = 0;
  const unknown = new Set();
  for (const segment of segments || []) {
    const raw = String(segment?.scene || "").trim();
    if (!raw) continue;
    const hit = byKey.get(sceneKey(raw));
    if (!hit) {
      unknown.add(raw);
      continue;
    }
    if (hit !== raw) {
      segment.scene = hit;
      renamed += 1;
    }
  }
  return { renamed, unknown: [...unknown] };
}
