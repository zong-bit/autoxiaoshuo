// A6 转场设计Agent：为每对相邻场景的换场设计转场手法与衔接逻辑（transitionRegistry）。
// 输入=分段序列的场景边界（newScene/scene 名变化/timeSkip）+场景注册表；
// 输出=转场注册表（fromScene/toScene/segmentIndex/technique/description/reason）。
// 两张图引用（fromImageId/toImageId）由本模块程序化解析 sceneRegistry/图片库回填，不经 LLM。
// 幂等：人工确认过的换场（同 segmentIndex）原样保留；失败降级=不弄挂任务，换场回退旧路径。
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { normalizeRegistry, TRANSITION_TECHNIQUES } from "../registries/schema.js";
import { closingSceneOf, continuesFromPrevious, openingSceneOf, sceneNameOfSpace, spacesOfSegment } from "../job/chains.js";
import { withBrief } from "../job/teamDialogue.js";
import { runAgent } from "./base.js";
import { visualBibleBlock } from "../visualBible.js";

// 一张换场卡的"三图链"：本段到底经过了哪些场景（去相邻重复、保序）。
// 为什么要在程序里归一（实测两个坑）：
//   ① A13 的 spacesInSegment **经常只写到"切进去"那一处、不重复写回程**（本片第 3 段写的是
//      ["拆解铺台面","回忆·出租屋"]），于是卡片第三张会显示成"回忆场景"而不是"切回来的场景"；
//   ② 换场进来的段（本段 0.00 秒就已经在新场景）三图要带上"从哪来"，否则起点画的就是自己。
// 口径（用户 2026-09-17）：三图＝「起点场景图 → 中间（段内切进去的场景 / 过场图）→ 终点场景图」，
// 链里第一个是"从哪来"（换场进来时＝上一段结束场景），最后一个是"到哪去"（＝本段结束场景）。
export function buildTransitionRoute(segments, i) {
  const list = Array.isArray(segments) ? segments : [];
  const segment = list[i];
  const prev = i > 0 ? list[i - 1] : null;
  if (!segment || !prev) return null;
  const opening = openingSceneOf(segment);
  const closing = closingSceneOf(segment);
  const prevClosing = closingSceneOf(prev);
  if (!opening || !prevClosing) return null;
  const enteredNewScene = opening !== prevClosing;
  const chain = [];
  const push = (name) => {
    const clean = String(name || "").trim();
    if (!clean) return;
    if (chain[chain.length - 1] !== clean) chain.push(clean);
  };
  push(enteredNewScene ? prevClosing : opening);
  push(opening);
  for (const name of spacesOfSegment(segment)) push(name);
  push(closing || opening);
  // 段内往返（开场与收尾是同一处、中间切走过）：链长 ≥3 且首尾同名 → 这一类是"段内换场"
  // （硬切、不要过场图：回忆/想象是瞬回，用户原话「过场图你要来做什么呢」）。
  const inSegmentChange =
    chain.length > 2 && !enteredNewScene && chain[0] === chain[chain.length - 1];
  const hardCut = enteredNewScene && !continuesFromPrevious(list, i);
  return {
    segmentIndex: i,
    fromScene: chain[0],
    toScene: chain[1] || opening,
    returnScene: inSegmentChange ? chain[chain.length - 1] : "",
    spaces: chain,
    kind: hardCut ? "hardCut" : inSegmentChange ? "inSegmentChange" : "sceneChange",
    timeSkip: Boolean(segment.timeSkip),
  };
}

// 需要**交代换场**的段：本段经过了不止一处场景（换场进来、或段内切走/往返）。
// 首段没有"上一段"，开场由开场链路负责，不产生换场卡。
export function collectTransitionPoints(job) {
  const points = [];
  (job.segments || []).forEach((_segment, i) => {
    const route = buildTransitionRoute(job.segments, i);
    if (!route) return;
    // 场景没变但带时间跳跃（"三天后"这种同场景空镜转场）也要交代——它没有"三图链"，
    // 但手法与衔接说明仍然要设计（行为与改动前一致）。
    if (route.spaces.length < 2 && !route.timeSkip) return;
    points.push(route);
  });
  return points;
}

// A6 的结果要读的字段（buildUser）与转场设计合并时用的程序字段见上；下面这个是**A13 之后的收口**。
// 为什么必须有这一步：A6 排在 A13 之前跑，那一刻段上的场景边界四字段还没生成（或还是上一轮的），
// 于是换场卡的"三图链"只能靠"场景名变了"这种粗判——实测第 3 段的第三张图就错成了回忆场景。
// A13 跑完（每段都有了 openingSpace/closingSpace/spacesInSegment），再按同一份 buildTransitionRoute
// 重算一遍链并写回注册表：只动程序字段，**LLM 设计的手法/衔接说明一个字都不动**。
export async function refreshTransitionRoutes(job, { persist = null } = {}) {
  const existing = normalizeRegistry("transitionRegistry", job.registries?.transitionRegistry || {});
  if (!existing.transitions.length) return 0;
  const pointByIndex = new Map(collectTransitionPoints(job).map((point) => [point.segmentIndex, point]));
  let changed = 0;
  const next = existing.transitions.map((entry) => {
    const point = pointByIndex.get(Number(entry.segmentIndex));
    // 段被重切/合并后对不上号：保留条目（LLM 的设计还在），但把程序字段清成空，避免展示错位
    if (!point) {
      const cleared = { ...entry, kind: "sceneChange", returnScene: "", spaces: [], fromScene: entry.fromScene, toScene: entry.toScene };
      return cleared;
    }
    const same =
      entry.kind === point.kind &&
      entry.returnScene === point.returnScene &&
      entry.fromScene === point.fromScene &&
      entry.toScene === point.toScene &&
      JSON.stringify(entry.spaces || []) === JSON.stringify(point.spaces);
    // 场景图 id 也要跟着场景名刷新（场景图补全 P1 之后场景名不会变，但换场对可能变）
    const fromImageId = resolveSceneImageId(job, point.fromScene);
    const toImageId = resolveSceneImageId(job, point.toScene);
    if (same && entry.fromImageId === fromImageId && entry.toImageId === toImageId) return entry;
    changed += 1;
    return {
      ...entry,
      kind: point.kind,
      returnScene: point.returnScene,
      spaces: point.spaces,
      fromScene: point.fromScene,
      toScene: point.toScene,
      fromImageId,
      toImageId,
    };
  });
  // 段上多出来的换场（A13 之后才看得出"段内往返"这种）也要补条目：没有 LLM 设计的条目先留空手法，
  // 交给下一轮 A6 或会签打回补设计——总比"卡片完全没有"强，且不会被误当成"已落实"。
  const known = new Set(next.map((entry) => Number(entry.segmentIndex)));
  for (const point of pointByIndex.values()) {
    if (known.has(point.segmentIndex)) continue;
    next.push({
      id: `TR${String(next.length + 1).padStart(3, "0")}`,
      segmentIndex: point.segmentIndex,
      fromScene: point.fromScene,
      toScene: point.toScene,
      kind: point.kind,
      returnScene: point.returnScene,
      spaces: point.spaces,
      fromImageId: resolveSceneImageId(job, point.fromScene),
      toImageId: resolveSceneImageId(job, point.toScene),
      technique: "硬切",
      reason: "本段经过的场景在导演细化定稿后才明确（段内换场），先按硬切占位，待转场设计补齐",
      description: "",
      humanConfirmed: false,
    });
    changed += 1;
  }
  if (!changed) return 0;
  await writeRegistry(job, "transitionRegistry", { transitions: next }, { persist });
  return changed;
}

function sceneBrief(job, name) {
  const entry = (job.registries?.sceneRegistry?.scenes || []).find(
    (s) => String(s.name || "").trim() === name,
  );
  if (!entry) return "（场景注册表无此场景）";
  return [entry.space && `空间：${entry.space}`, entry.visualAnchor && `锚点：${entry.visualAnchor}`, entry.lighting && `光照：${entry.lighting}`]
    .filter(Boolean).join("；").slice(0, 300) || "（雏形）";
}

// 换场类型的人话说明（交给 A6 判手法用，用户 2026-09-17 定稿）：
// 段内闪回/想象是硬切（没有过程、不要设计过场环境），硬启动新场景也是硬切（原文把过程省略了），
// 只有"换地点但人物接着演"才需要设计衔接过程。
const KIND_LABEL = {
  sceneChange: "换地点、人物接着演（有过程可交代，按需给衔接手法）",
  hardCut: "与上一段无关的硬启动新场景（原文把中间过程省略了，直接切到新地点）",
  inSegmentChange: "段内闪回/想象或出去又回来（瞬回，没有过程，必须硬切，不要设计过场环境图）",
};

function buildUser(job, points, rejectFeedback = "") {
  const lines = points.map((p, i) => {
    const prev = job.segments[p.segmentIndex - 1];
    const cur = job.segments[p.segmentIndex];
    return [
      `${i + 1}. 「${p.fromScene}」→「${p.toScene}」（第${p.segmentIndex + 1}段起${p.timeSkip ? "，伴随时间跳跃" : ""}）`,
      `   换场类型：${KIND_LABEL[p.kind] || KIND_LABEL.sceneChange}`,
      p.kind === "inSegmentChange" && p.returnScene
        ? `   本段还会切回来：这段内演完「${p.fromScene} → ${p.toScene} → ${p.returnScene}」全过程，回到「${p.returnScene}」时的状态/动作/位置关系要与切出去那一刻一致（顺回节奏），回来那一下同样是硬切`
        : "",
      `   上一场结尾：${String(prev?.nextStateSummary || prev?.tailFramePrediction || prev?.storyText || "").slice(0, 400)}`,
      `   本场开头剧情：${String(cur?.storyText || "").slice(0, 400)}`,
      `   从场景：${sceneBrief(job, p.fromScene)}`,
      `   到场景：${sceneBrief(job, p.toScene)}`,
    ].filter(Boolean).join("\n");
  });
  const bible = job.registries?.visualBible;
  return [
    `【换场清单（共 ${points.length} 处）】\n${lines.join("\n\n")}`,
    // 注意（用户 2026-09-17 定稿）：**地图的事不往生产提示词里提**。转场设计只看换场清单与
    // 每个场景自己的空间/锚点（sceneBrief）—— 场景地图（顺序图/世界位置图）是给人核对与
    // 另一条 3D 管线用的旁路产物，不进生产输入。要接入时由独立开关控制，不在这里硬接。
    // 引用完整风格圣经：此前只取"镜头语言+色调"两项，总设计里其余内容传导不到转场
    visualBibleBlock(bible),
    // 被会签打回重设计时，把缺陷清单原样交给 A6，要求逐条修正（否则重跑一遍还是同样的设计）
    rejectFeedback ? `${rejectFeedback}\n（上一轮会签打回的问题，本轮必须逐条修正）` : "",
    // 条数要求放在 user 尾部再点一次：静态提示词里写不了"本次共几处"，而模型实测会把
    // 「同一条巷子的两段」当成一个换场合并掉（只交 4 条、清单要 10 条），校验三次都过不了。
    `【输出要求】transitions 必须正好 ${points.length} 条，与上面清单一一对应：一处都不能少、不得合并、不得跳过。`,
  ].filter(Boolean).join("\n\n");
}

// 场景名的"去装饰"归一：模型常把清单里的**显示格式**一起抄进场景名
// （例如把 toScene 写成「回忆·出租屋（第3段起）」——括号里只是段号提示，不是场景名的一部分），
// 于是逐字匹配全对不上：校验报"缺换场"、会签的转场核对报"转场表里没有条目"，全片转场来回返工。
// 只去空白与括号补充，不碰场景名本身。
export function sceneNameKey(name) {
  return String(name || "")
    .replace(/[（(][^）)]*[）)]/g, "")
    .replace(/\s+/g, "")
    .trim();
}

// 把 LLM 给的转场条目对齐回换场点：逐字匹配 → 去装饰后匹配 → 条数相等时按顺序兜底配对。
// 对齐上之后一律**用清单里的正名回写**（模型写的近似名/带装饰名不落库），
// 否则下游按名找条目的环节（转场核对、过渡图、会签）会全部找不到。
// 校验与实际落库共用同一套对齐，避免"校验说过了、落库却对不上"。
export function alignTransitions(list, points) {
  const keyOf = (t) => `${String(t?.fromScene || "").trim()}→${String(t?.toScene || "").trim()}`;
  const byKey = new Map();
  const byNorm = new Map();
  for (const t of list) {
    const key = keyOf(t);
    if (!byKey.has(key)) byKey.set(key, t);
    const norm = `${sceneNameKey(t?.fromScene)}→${sceneNameKey(t?.toScene)}`;
    if (!byNorm.has(norm)) byNorm.set(norm, t);
  }
  const pairs = points.map((p) => ({
    point: p,
    entry:
      byKey.get(`${p.fromScene}→${p.toScene}`) ||
      byNorm.get(`${sceneNameKey(p.fromScene)}→${sceneNameKey(p.toScene)}`) ||
      null,
  }));
  const unmatched = pairs.filter((x) => !x.entry);
  if (unmatched.length && list.length === points.length) {
    const used = new Set(pairs.filter((x) => x.entry).map((x) => x.entry));
    const leftovers = list.filter((t) => !used.has(t));
    unmatched.forEach((x, i) => {
      x.entry = leftovers[i] || null;
      x.alignedByOrder = Boolean(x.entry);
    });
  }
  return pairs;
}

// 已有换场条目里哪些可以**直接复用**（不必重新设计）。
// 打标规则：条目与本次换场点一一对应（段号 + 去装饰后场景名都对得上）且内容完整，就复用。
// 为什么不再只认 humanConfirmed：此前只保留人工确认过的，于是每次恢复任务都要把那些
// "自动设计但没人工确认"的换场重新设计一遍（实测每次恢复都是"新设计 2，人工确认保留 8"），
// 白烧一次 LLM + 一次验收 —— 用户说的"每次恢复都在同一件事上纠结"就有它一份。
// 打回重做（rejectFeedback）或本门挂着 gateBlocked 时一律返回空，强制全部重设计。
export function pickReusableTransitions(points, entries, { mustRedesign = false } = {}) {
  const kept = new Map();
  if (mustRedesign) return kept;
  for (const entry of Array.isArray(entries) ? entries : []) {
    const point = points.find((p) => Number(p.segmentIndex) === Number(entry?.segmentIndex));
    if (!point) continue;
    // 换场种类变了（如"换地点接着演"变成"段内闪回"）＝性质变了，旧设计不再适用，必须重设计
    if (String(entry?.kind || "sceneChange") !== String(point.kind || "sceneChange")) continue;
    const technique = String(entry?.technique || "").trim();
    if (!TRANSITION_TECHNIQUES.includes(technique)) continue;
    if (!String(entry?.description || "").trim()) continue;
    if (technique === "硬切" && !String(entry?.reason || "").trim()) continue;
    if (sceneNameKey(entry?.fromScene) !== sceneNameKey(point.fromScene)) continue;
    if (sceneNameKey(entry?.toScene) !== sceneNameKey(point.toScene)) continue;
    kept.set(point.segmentIndex, entry);
  }
  return kept;
}

function validateTransitions(data, points) {
  const list = Array.isArray(data?.transitions) ? data.transitions : [];
  const keyOf = (t) => `${String(t?.fromScene || "").trim()}→${String(t?.toScene || "").trim()}`;
  const missing = alignTransitions(list, points).filter((x) => !x.entry).map((x) => x.point);
  if (missing.length) {
    return { ok: false, error: `缺少换场设计：${missing.map((m) => `${m.fromScene}→${m.toScene}`).join("、")}` };
  }
  for (const t of list) {
    const technique = String(t?.technique || "").trim();
    if (!TRANSITION_TECHNIQUES.includes(technique)) {
      return { ok: false, error: `手法「${technique || "空"}」不在 11 种枚举内（${keyOf(t)}）` };
    }
    if (!String(t?.description || "").trim()) return { ok: false, error: `${keyOf(t)} 缺衔接设计` };
    if (technique === "硬切" && !String(t?.reason || "").trim()) {
      return { ok: false, error: `${keyOf(t)} 硬切必须给理由` };
    }
  }
  return { ok: true };
}

// 程序化回填两张图引用：优先 sceneRegistry.baseImageId，回退图片库 label 匹配
function resolveSceneImageId(job, sceneRef) {
  // 入参可能是**空间名**（「雨巷筒子楼」）而不是场景名（「巷子」）：先折回所属场景名再查，
  // 折不到就按原名试一次（保住历史行为）。不折的话 exact 比对必然落空——实测任务 8f7a474e
  // 三条转场的 fromImageId/toImageId 全是空串，转场两侧没有起止画面参考。
  const sceneName = sceneNameOfSpace(job, sceneRef) || String(sceneRef || "").trim();
  const entry = (job.registries?.sceneRegistry?.scenes || []).find(
    (s) => String(s.name || "").trim() === sceneName,
  );
  if (entry?.baseImageId) return entry.baseImageId;
  const image = (job.images || []).find(
    (img) => img.kind === "scene" && String(img.label || "").trim() === sceneName,
  );
  return image?.id || "";
}

// { job, settings, addEvent, persist, signal, rejectFeedback }
// rejectFeedback：被开拍前会签打回重设计时传缺陷清单（拼进 user，要求逐条修正）
export async function runTransitionsStage({ job, settings, addEvent = null, persist = null, signal = null, rejectFeedback = "" }) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  const points = collectTransitionPoints(job);
  if (!points.length) {
    // 全片单一场景：清空旧设计避免残留误导 UI
    return { ok: true, skipped: true, count: 0 };
  }

  const existing = normalizeRegistry("transitionRegistry", job.registries?.transitionRegistry || {});
  // 打回重做 / 本门上一轮没过 → 强制全部重设计；否则复用一切与本次换场点对得上的完整条目
  const mustRedesign =
    Boolean(String(rejectFeedback || "").trim()) ||
    Boolean(job.pipeline?.stages?.transitions?.gateBlocked);
  const humanConfirmed = new Set(
    existing.transitions.filter((t) => t.humanConfirmed === true).map((t) => t.segmentIndex),
  );
  const keptByIndex = pickReusableTransitions(points, existing.transitions, { mustRedesign });
  if (keptByIndex.size) {
    report(
      "status",
      `转场设计复用上一轮条目 ${keptByIndex.size}/${points.length} 处（含人工确认 ${
        [...keptByIndex.keys()].filter((k) => humanConfirmed.has(k)).length
      } 处），其余重设计`,
    );
  }
  const toDesign = points.filter((p) => !keptByIndex.has(p.segmentIndex));

  let designed = [];
  if (toDesign.length) {
    const result = await runAgent({
      name: "transitions",
      user: await withBrief(job, "A6", buildUser(job, toDesign, rejectFeedback), { stage: "transitions" }),
      settings,
      registryKind: "transitionRegistry",
      validate: (data) => validateTransitions(data, toDesign),
      maxTokens: 8192,
      signal,
      log: (msg) => report("warning", `转场设计重试：${msg}`),
    });
    if (!result.ok) {
      report("warning", `转场设计Agent失败（${result.error}），本任务换场回退导演标注与旧衔接逻辑`);
      return { ok: false, error: result.error, kept: keptByIndex.size };
    }
    // LLM 不输出 segmentIndex：用与校验同一套对齐规则回到换场点（含"条数相等时按顺序兜底配对"）
    const pairs = alignTransitions(result.data.transitions, toDesign);
    const byOrder = pairs.filter((x) => x.alignedByOrder).length;
    if (byOrder) {
      report("warning", `转场设计：${byOrder} 处按清单顺序兜底配对（模型给的是近似场景名，逐字匹配对不上）`);
    }
    designed = pairs
      .filter((x) => x.entry)
      .map(({ point, entry }) => ({
        ...entry,
        // 场景名一律用清单正名回写：模型给的可能带显示装饰（如「回忆·出租屋（第3段起）」），
        // 落库后下游按名找条目会找不到（实测会签的转场核对直接报"转场表里没有条目"）。
        fromScene: point.fromScene,
        toScene: point.toScene,
        segmentIndex: point.segmentIndex,
        // 换场种类与段内场景序列由**程序**填（不经 LLM）：决定要不要生成过场环境图
        // （只有 sceneChange 要）与客户端三图怎么排（段内换场按"起点→本段场景→切回来"）。
        kind: point.kind,
        returnScene: point.returnScene || "",
        spaces: point.spaces || [],
        fromImageId: resolveSceneImageId(job, point.fromScene),
        toImageId: resolveSceneImageId(job, point.toScene),
      }));
  }

  // 合并：人工确认条目优先，其余按段序排列。
  // 复用的条目也要刷新**程序字段**（换场种类/段内场景序列/切回来的场景/两张场景图 id）：
  // 它们不是 LLM 的设计内容，段一重切或场景边界四字段变了就会过期，沿用旧值会让
  // "要不要过场环境图"与客户端三图跟着错。
  const pointByIndex = new Map(points.map((p) => [Number(p.segmentIndex), p]));
  const mergedMap = new Map();
  for (const t of existing.transitions) if (keptByIndex.has(t.segmentIndex)) mergedMap.set(t.segmentIndex, t);
  for (const t of designed) mergedMap.set(t.segmentIndex, t);
  const merged = [...mergedMap.values()].sort((a, b) => a.segmentIndex - b.segmentIndex)
    .map((t, i) => {
      const point = pointByIndex.get(Number(t.segmentIndex));
      return {
        ...t,
        id: t.id || `TR${String(i + 1).padStart(3, "0")}`,
        ...(point
          ? {
              fromScene: point.fromScene,
              toScene: point.toScene,
              kind: point.kind,
              returnScene: point.returnScene || "",
              spaces: point.spaces || [],
              fromImageId: resolveSceneImageId(job, point.fromScene),
              toImageId: resolveSceneImageId(job, point.toScene),
            }
          : {}),
      };
    });

  await writeRegistry(job, "transitionRegistry", { transitions: merged }, { persist });
  report("status", `转场设计完成：${merged.length} 处换场（复用 ${keptByIndex.size}，新设计 ${designed.length}）`);
  return { ok: true, designed: designed.length, kept: keptByIndex.size, reused: designed.length === 0, transitions: merged };
}
