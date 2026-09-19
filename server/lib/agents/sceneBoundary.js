// A8 前置「场记定界」Agent：把分段拆成两步——先给每个骨架地点在编号句子中定起始句，
// 再让分段只在场景内部切。此前一步到位时模型对 300+ 句全局瞎排（交接验收连续打回：
// 时间序错乱、相邻地点合并成同一场景名、整拍丢失），拆开后每步的决策量都变小：
// 定界只输出 N 个数字（N=场景数），分段拿到的是"本批只有这几个场景、边界已定"。
import { loadAgentSystem } from "./base.js";
import { isMemorySceneName } from "../job/sceneNames.js";

export const SCENE_BOUNDARY_SYSTEM_NAME = "sceneBoundary";

export function sceneBoundarySystem() {
  return loadAgentSystem(SCENE_BOUNDARY_SYSTEM_NAME);
}

// 「回忆段边界自检」的静态 system（见 prompts/agents/memoryResume.txt）
export const MEMORY_RESUME_SYSTEM_NAME = "memoryResume";

export function memoryResumeSystem() {
  return loadAgentSystem(MEMORY_RESUME_SYSTEM_NAME);
}

// 夹心回忆段：同一地点的**前后两次访问中间夹着一个回忆/闪回段**（如 拆解铺 → 回忆·出租屋 → 拆解铺）。
// 为什么只在这种结构上做自检：定界只输出"每段从第几句起"，模型最常见的错法就是把这句话
// 往后推到"该段的对话/动作高潮"，于是回忆段被撑大、把"回到当下"的内容（打量四周、看价目牌、
// 确认不是做梦）一起圈进去。实测该段被划成 15-39 句（原文只有 15-16 句是回忆），
// 第 2-4 段全被套上「回忆·出租屋」，还凭空长出一条"出租屋 → 拆解铺"的换场（用户报障）。
// 用结构而不是长度阈值来触发：长度阈值会误伤"整章闪回"这类正当的长回忆。
export function findMemorySandwiches(visits) {
  const list = Array.isArray(visits) ? visits : [];
  const out = [];
  for (let i = 1; i < list.length - 1; i += 1) {
    if (!isMemorySceneName(list[i]?.scene)) continue;
    const prev = String(list[i - 1]?.scene || "").trim();
    const nextScene = String(list[i + 1]?.scene || "").trim();
    if (prev && prev === nextScene) out.push(i);
  }
  return out;
}

// 把回忆段的结束点收窄到 resumeUnit-1：resumeUnit＝叙述回到当下场景的起始句（1 起，全局编号）。
// 只允许"收窄"（落在回忆段内部），不允许把下一段的起点推到回忆段之外 —— 越界的答案一律拒绝，
// 宁可保持现有定界也不要把边界改坏（定界错了只是画面/转场偏，乱改会把整条时间线搅乱）。
export function trimMemoryRange(ranges, memoryIdx, resumeUnit) {
  const list = Array.isArray(ranges) ? ranges : [];
  const mem = list[memoryIdx];
  const next = list[memoryIdx + 1];
  const memStart = Number(mem?.startUnit);
  const memEnd = Number(mem?.endUnit);
  const resume = Math.round(Number(resumeUnit));
  if (!mem || !next) return null;
  if (!Number.isFinite(memStart) || !Number.isFinite(memEnd) || memEnd <= memStart) return null;
  if (!Number.isFinite(resume) || resume <= memStart || resume > memEnd) return null;
  const starts = list.map((r) => Number(r.startUnit));
  starts[memoryIdx + 1] = resume;
  return list.map((r, i) => ({
    scene: r.scene,
    startUnit: starts[i],
    endUnit: i + 1 < list.length ? starts[i + 1] - 1 : Number(r.endUnit),
  }));
}

// 自检的 user：只贴回忆段起止各留两句上下文，让模型对着原文回答"从第几句起回到当下"。
export function buildMemoryResumeUser({ units, range, pad = 2 }) {
  const start = Number(range?.startUnit);
  const end = Number(range?.endUnit);
  const from = Math.max(1, start - pad);
  const to = Math.min((units || []).length, end + pad);
  const numbered = [];
  for (let i = from; i <= to; i += 1) numbered.push(`${i}. ${units[i - 1]}`);
  return [
    `【原文（带句号，节选）】\n${numbered.join("\n")}`,
    `【当前划定的回忆段】${range?.scene}：第 ${start}-${end} 句（共 ${end - start + 1} 句）`,
    `请回答：回忆内容在第几句结束？只输出 {"lastMemoryUnit": <最后一句>, "firstPresentUnit": <回到当下的第一句>}（整段都是回忆时 lastMemoryUnit 取 ${end}）。`,
  ].join("\n\n");
}

// 从模型返回里取出"回到当下的起始句"。
// 为什么要求对象：项目的 JSON 解析器只认 { 或 [ 开头的容器，裸数字在解析阶段就被丢掉，
// 实测这样拿到了 NaN（自检等于白跑一次）。所以提示词要求输出对象，这里再做多重兜底。
export function toResumeUnit(parsed) {
  if (Array.isArray(parsed)) return toResumeUnit(parsed[0]);
  if (typeof parsed === "number") return parsed;
  if (typeof parsed === "string") return toSoleNumber(parsed);
  if (parsed && typeof parsed === "object") {
    for (const key of ["resumeUnit", "firstPresentUnit", "resume", "unit", "start", "startUnit", "sentence", "value", "answer"]) {
      const v = parsed[key];
      if (typeof v === "number") return v;
      if (typeof v === "string") {
        const n = toSoleNumber(v);
        if (Number.isFinite(n)) return n;
      }
    }
    // lastMemoryUnit 兜底：回到当下的第一句 = 回忆的最后一句 + 1
    for (const key of ["lastMemoryUnit", "lastMemory", "endUnit", "end"]) {
      const v = parsed[key];
      const n = typeof v === "number" ? v : typeof v === "string" ? toSoleNumber(v) : NaN;
      if (Number.isFinite(n)) return n + 1;
    }
    const numbers = Object.values(parsed).filter(
      (v) => typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v.trim())),
    );
    if (numbers.length === 1) return Number(numbers[0]);
  }
  return NaN;
}

// 字符串里只有一个数字时取它（"17"、"第17句" 都能认）；有多个数字说明它没按要求作答，不猜
function toSoleNumber(text) {
  const raw = String(text || "").trim();
  if (/^\d+$/.test(raw)) return Number(raw);
  const hits = raw.match(/\d+/g);
  return hits && hits.length === 1 ? Number(hits[0]) : NaN;
}

// 构建定界 user：{ units, visits }
// visits＝场景访问段（skeletonSceneVisits 的产物，相邻同地点已合并、跨访问不合并）。
// 清单里**同一地点可以出现多次**（闪回/回忆之后回到原地点），每次都单独定位；
// 每条附带该段在演什么（骨架节拍标题），模型才有内容依据，不靠位置瞎猜。
// 输出契约刻意压到最简：**一个纯数字数组**。此前要求"每条一个带 scene 的对象"，
// 模型稍有偏差（返回单对象/包一层外壳/条数差一个）整轮定界就白跑，而 scene 字段本来
// 也只是回显——区间名一律由 visits 提供，不需要模型抄。
export function buildSceneBoundaryUser({ units, visits }) {
  const numbered = units.map((unit, index) => `${index + 1}. ${unit}`).join("\n");
  const list = visits
    .map((v, i) => `${i + 1}. ${v.scene}${v.beats?.length ? `（本段在演：${v.beats.join("；")}）` : ""}`)
    .join("\n");
  return `场景访问段清单（按剧情时间序，共 ${visits.length} 段；同一地点可能多次出现，每次都单独算一段）：
${list}

请按清单顺序，给出每一段的起始句编号。只输出一个 JSON 数字数组，长度必须是 ${visits.length}，第 i 个数对应清单第 i 段：
[1,15,16,84,141,171,257]

编号句子：
${numbered}`;
}

// 归一化模型输出 → 连续无缝的场景区间数组 [{scene,startUnit,endUnit}]（全局编号，1 起）。
// 程序化保证验收三条件：逐字取清单名（scene 直接来自 visits）、不合并（每段独占一个区间）、
// 时间序一致（强制严格递增，且给后面的段各留出至少 1 句）。
// **必须按位置对应而不是按名字索引**：同名地点可能出现两次（义体铺），按名字建 Map 会互相覆盖，
// 等于把第二次访问整个丢掉——这正是「义体铺[1-14] + 回忆·出租屋[15-83]」错界的成因。
// 退化检测：条数不符/起始句全相同/多数段只剩 1 句 → 返回 null 让调用方回退按字数切批。
// 把模型返回的任意合理形状压成"起始句编号数组"（长度 = 清单条数）：
//   · 首选纯数字数组 [1,15,16,...]（user 里明确要求的形状）
//   · 也接受对象数组 [{startUnit:1},...]，甚至 [{scene:"义体铺",startUnit:1},...]
//   · 也接受外面包了一层外壳的对象 {boundaries:[...]} / {scenes:[...]} 等
// 为什么要这么宽容：定界失败会静默回退"按字数切批"，A8 就得自己猜场景边界，
// 于是整条流水线的场景/场景图/转场全错——宁可在这里多认几种形状，也不要白跑一轮。
function toStartUnits(rawList) {
  let list = rawList;
  if (list && typeof list === "object" && !Array.isArray(list)) {
    for (const key of ["boundaries", "scenes", "items", "result", "list", "segments", "units", "data"]) {
      if (Array.isArray(list[key])) {
        list = list[key];
        break;
      }
    }
  }
  if (!Array.isArray(list)) return null;
  return list.map((item) => {
    if (typeof item === "number" || typeof item === "string") return item;
    if (!item || typeof item !== "object") return null;
    for (const key of ["startUnit", "start", "startSentence", "firstUnit", "firstSentence", "sentence", "unit", "from"]) {
      if (item[key] !== undefined) return item[key];
    }
    // 键名没见过时兜底：只认"恰好一个数字字段"的对象，避免把 {index:3,startUnit:16} 里的 index 当成起始句
    const numbers = Object.values(item).filter((v) => typeof v === "number" || (typeof v === "string" && /^\d+$/.test(v.trim())));
    return numbers.length === 1 ? numbers[0] : null;
  });
}

export function normalizeSceneBoundaries(rawList, visits, unitCount) {
  return normalizeSceneBoundariesDetailed(rawList, visits, unitCount).ranges;
}

// 详细版：除区间外还给出"为什么不可用"。只回 null 的话，日志里只有一句
// "场记定界未产出可用结果"，无法判断到底是模型返回了单个对象、条数不对，还是区间退化——
// 每次排查都得再花一次几分钟的模型调用去复现。失败原因必须直接进事件日志。
export function normalizeSceneBoundariesDetailed(rawList, visits, unitCount) {
  const n = visits.length;
  if (!n) return { ranges: null, reason: "骨架没有可用场次（场次清单为空）" };
  const list = toStartUnits(rawList);
  if (!list) {
    return { ranges: null, reason: `模型返回的不是数组：${JSON.stringify(rawList).slice(0, 200)}` };
  }
  if (list.length !== n) {
    return { ranges: null, reason: `模型返回 ${list.length} 条，应为 ${n} 条：${JSON.stringify(rawList).slice(0, 200)}` };
  }
  const starts = [];
  let prev = 1;
  for (let i = 0; i < n; i += 1) {
    const remaining = n - i - 1;
    const raw = Math.round(Number(list[i]));
    let s = Number.isFinite(raw) ? raw : prev;
    s = Math.min(Math.max(prev, s), Math.max(prev, unitCount - remaining));
    starts.push(s);
    prev = s + 1;
  }
  // 退化检测①：所有起始句相同 → LLM 没能力区分场景边界，回退
  if (starts.every((v) => v === starts[0])) {
    return { ranges: null, reason: `全部起始句相同（都是第 ${starts[0]} 句）` };
  }
  const ranges = visits.map((v, i) => ({
    scene: v.scene,
    startUnit: starts[i],
    endUnit: i + 1 < n ? starts[i + 1] - 1 : unitCount,
  }));
  // 退化检测②：超过半数段只有 1 句 → 分布明显不合理，回退
  if (!isUsableSceneRanges(ranges)) {
    return { ranges: null, reason: `区间退化（多数场次只剩 1 句）：${JSON.stringify(ranges)}` };
  }
  return { ranges, reason: "" };
}

// 场景区间是否可用（归一化与缓存复用共用同一判据）：
// 区间非空、时间序连续，且不是"多数场景各占 1 句、最后一个吞掉全部"的退化分布。
export function isUsableSceneRanges(ranges) {
  if (!Array.isArray(ranges) || !ranges.length) return false;
  for (let i = 0; i < ranges.length; i += 1) {
    const start = Number(ranges[i]?.startUnit);
    const end = Number(ranges[i]?.endUnit);
    if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return false;
    if (i > 0 && start !== Number(ranges[i - 1]?.endUnit) + 1) return false;
  }
  const singleSentence = ranges.filter((r) => Number(r.startUnit) === Number(r.endUnit)).length;
  return singleSentence <= ranges.length / 2;
}

// 按场景区间组批：整场景不跨批（边界已由场记定死，批内模型不需要再猜边界），
// 累计字数逼近 budget 就开新批；单场景超预算也自成一批（宁大不拆，拆了又要猜）。
export function buildSceneChunks(units, ranges, budget = 2500) {
  const groups = [];
  let cur = null;
  for (const r of ranges) {
    const size = units.slice(r.startUnit - 1, r.endUnit).join("").length;
    if (cur && cur.chars + size > budget) {
      groups.push(cur);
      cur = null;
    }
    if (!cur) cur = { ranges: [], chars: 0 };
    cur.ranges.push(r);
    cur.chars += size;
    if (cur.chars > budget * 1.6) {
      groups.push(cur);
      cur = null;
    }
  }
  if (cur && cur.ranges.length) groups.push(cur);
  return groups.map((g) => {
    const start = g.ranges[0].startUnit;
    const end = g.ranges.at(-1).endUnit;
    return { units: units.slice(start - 1, end), base: start, ranges: g.ranges };
  });
}
