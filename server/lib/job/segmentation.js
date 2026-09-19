// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
// 例外：mergeContinuousSegments 要读骨架拍派生的「连续运镜组」（见 agents/skeleton.js），
// 这是用户 2026-09-17 定稿的"程序兜底"那一道保证，判定结论只留一份实现、不在这里重写映射。
// mergeCapacitySegments 是 2026-09-18 加的**第二道程序兜底**，判据与语义字段无关、只看容量。
import { continuousGroups, skeletonSceneOrder } from "../agents/skeleton.js";
import { sceneKey } from "./sceneNames.js";
import { extractUnits, splitUnits } from "../text.js";
import { cleanDialogueText, collectCastNames, dialogueFieldsFor, segmentUnitCount, shortLabelText } from "./dialogue.js";

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

// 容量口径（用户 2026-09-18 初稿、2026-09-19 收紧定稿）：**一段视频能装几处地点，先由"每处至少展示多久"
// 反算，再用「一段**总场景数**最多 4 个（**含起幅在内**）＝3 个切换」的硬上限封顶**。
//   ① 下限侧：每处地点至少约 4 秒（少了观众还没看清就跳走了）——一处一闪而过要避免；
//   ② 上限侧（本轮收紧）：用户 2026-09-19 定稿「5 个场景、4 个切换太极限了，要不要分成两段……
//      4 个场景、3 个切换算是比较合理的」，并指出这与 H3（视频模型）提示词那套「3 个镜头／3 个事件」
//      的逻辑对得上。所以时长一长（30 秒、45 秒）**不能**就此允许很多场景/很多切换——那种段应当
//      **拆成多段**，每段仍 ≤4 场景/3 切换。
//   ③ 计数基准（用户 2026-09-19 补正）：4 个是**含起幅（第 0 秒所在的那个场景）在内**的**总场景数**，
//      不是"起幅之外还能再放 4 个"（后者＝5 个场景／4 个切换，超限）。程序侧 spacesInSegment 本来就把
//      起幅算在内，口径一致；面向模型的文案统一取自 capacityCountBasisText()。
// 于是 placeCapacity ＝ min(硬上限 4, ceil(时长 / 4))：15 秒→4 处（3 切换）、**30 秒也→4 处**（不再是 8）、
// 8 秒→2 处。长段要按"4 个场景一段"切成多段，正是用户要的"分成两段"。
// 一处定义两处用：①A8 的 user 注入【容量约束】（agents/segment.js）②程序兜底合并
//（mergeCapacitySegments，见下）。**只留这一份实现**——提示词一套数字、程序另一套数字，
// 正是上一轮"该合没合"的根因（提示词说容量、程序只按地点切）。
export const MIN_PLACE_SECONDS = 4;

// 一段的**总场景数**硬上限（＝3 个切换）＝用户 2026-09-19 定稿，理由见上（对齐 H3 的「3 个镜头／3 个事件」逻辑）。
// **计数基准（用户 2026-09-19 补充定稿）：含起幅（第 0 秒所在的那个场景）在内**——即"总场景数 ≤ 4"，
// 不是"起幅之外还能再放 4 个"（那是 5 个场景／4 个切换，超限）。这一点必须写死在面向模型的文案里，
// 见 capacityCountBasisText()。
// 单独导出，供 A8 的 user 注入与 A8 门判据复用同一份数字，不再各写常量。
export const MAX_PLACES_PER_SEGMENT = 4;

export function placeCapacity(durationSeconds) {
  const seconds = Number(durationSeconds) || 0;
  if (!(seconds > 0)) return 1;
  return Math.min(MAX_PLACES_PER_SEGMENT, Math.max(1, Math.ceil(seconds / MIN_PLACE_SECONDS)));
}

// 「含起幅」计数基准的**唯一话术**（用户 2026-09-19 定稿）：三处面向模型的文案
//（① A8 的 user【容量约束】② A8 门判据 ③ 镜头层规则）必须逐字同源——
// 此前三处都只写"最多 4 个场景＝3 个切换"、没写计数基准，模型读成"除起幅外还能再 4 个"
//（＝共 5 个场景／4 个切换），正是用户指出的那个歧义。数字只在这里改一次，三处同步。
// 口径与 placeCapacity / mergeCapacitySegments（按含起幅的 spacesInSegment 计数）完全一致。
export function capacityCountBasisText() {
  return (
    "**容量计数基准（含起幅在内，不能读成「起幅之外再放」）**：一段视频的**总场景数**＝" +
    `**含起幅（第 0 秒所在的那个场景）在内，总共 ${MAX_PLACES_PER_SEGMENT} 个场景＝${MAX_PLACES_PER_SEGMENT - 1} 个切换**` +
    `（即"总场景数（含起幅）≤ ${MAX_PLACES_PER_SEGMENT}"；起幅自己就占掉 1 个名额，不能不算它）。` +
    `**反例（最常见的误读，必须排除）**：不是「起幅之外还能再放 ${MAX_PLACES_PER_SEGMENT} 个」——` +
    `起幅之外再放 ${MAX_PLACES_PER_SEGMENT} 个就是 ${MAX_PLACES_PER_SEGMENT + 1} 个场景／${MAX_PLACES_PER_SEGMENT} 个切换，` +
    "**超限，必须拆成两段**。" +
    "**正例**：「巷子 → 下环西区 → 中环 → 雾港」＝4 个场景、3 个切换（含起幅「巷子」在内），可以放一段；" +
    `再加第 5 个「天空城」＝5 个场景、4 个切换，**必须拆段**（拆成两段，每段仍 ≤${MAX_PLACES_PER_SEGMENT} 个场景）。`
  );
}

// 过碎片段合并：相邻同场景、无硬边界、内容都远低于容量的两个片段合并成一个，减少总段数。
// 仅在 repairSegmentCoverage 之后调用（保证单元区间连续无缺口）。
export function mergeTinySegments(segments, story) {
  const list = [...(segments || [])];
  if (list.length < 2) return { segments: list, merged: 0, messages: [] };
  const units = splitUnits(story || "");
  const castNames = collectCastNames(list);
  const messages = [];
  const mergedResult = [];
  let merged = 0;
  let i = 0;
  while (i < list.length) {
    const a = list[i];
    const b = list[i + 1];
    if (b) {
      const sameScene =
        String(a.scene || "").trim() === String(b.scene || "").trim() ||
        (!String(a.scene || "").trim() && !String(b.scene || "").trim());
      const noHardBoundary =
        b.newScene !== true && !b.timeSkip && !a.timeSkip && a.dialogueManual !== true && b.dialogueManual !== true;
      const unitsA = segmentUnitCount(a);
      const unitsB = segmentUnitCount(b);
      const textA = (a.storyText || "").length;
      const textB = (b.storyText || "").length;
      const tinyA = unitsA > 0 && unitsA <= 3 || textA <= 90;
      const tinyB = unitsB > 0 && unitsB <= 3 || textB <= 90;
      const combinedUnits = unitsA + unitsB;
      const combinedText = textA + textB;
      if (
        sameScene &&
        noHardBoundary &&
        (tinyA || tinyB) &&
        combinedUnits > 0 &&
        combinedUnits <= 6 &&
        combinedText <= 260
      ) {
        const startUnit = units.length ? Math.max(1, Number(a.startUnit) || 1) : undefined;
        const endUnit = units.length ? Number(b.endUnit) || startUnit : undefined;
        const mergedStory = units.length && startUnit != null && endUnit != null
          ? extractUnits(units, startUnit, endUnit)
          : `${a.storyText || ""}${b.storyText || ""}`;
        const mergedSegment = {
          ...a,
          startUnit: units.length ? startUnit : a.startUnit,
          endUnit: units.length ? endUnit : b.endUnit,
          title: `${a.title || "片段"}＋${b.title || "片段"}`,
          summary: shortLabelText(mergedStory, 54),
          storyText: mergedStory,
          scene: a.scene || b.scene,
          newScene: Boolean(a.newScene),
          characters: [...new Set([...(a.characters || []), ...(b.characters || [])])],
          durationSeconds: a.durationSeconds || b.durationSeconds,
          startTime: a.startTime || "00:00",
          endTime: b.endTime || a.endTime,
          needsReenrich: true,
          fitCheck: null,
          shots: [],
          characterPositions: [],
          endingPositions: [],
          stateChanges: [],
          nextStateSummary: "",
          tailFramePrediction: "",
          imageIds: [...new Set([...(a.imageIds || []), ...(b.imageIds || [])])],
          imageUsage: { ...(a.imageUsage || {}), ...(b.imageUsage || {}) },
          dialogueManual: false,
          dialogueLLMAttributed: false,
          ...dialogueFieldsFor(mergedStory, castNames),
        };
        messages.push(
          `合并过碎片段：「${a.title || "片段"}」＋「${b.title || "片段"}」→「${mergedSegment.title}」（${unitsA + unitsB} 句 / ${combinedText} 字，仍处 ${a.durationSeconds || "默认"} 秒容量内）`,
        );
        mergedResult.push(mergedSegment);
        merged += 1;
        i += 2;
        continue;
      }
    }
    mergedResult.push(a);
    i += 1;
  }
  return { segments: mergedResult, merged, messages };
}

// 连续运镜组的**程序兜底合并**（用户 2026-09-17 定稿的第三道保证，不依赖模型自觉）：
// A1 骨架把"同一次不间断的镜头运动"标在拍上（flow=continuous），A8 的 user 也拿到了这些组，
// 但提示词只是劝导——A8 仍可能按骨架地点边界切开。这里按段上的 scene（起幅地点）认组，
// 把落在**同一个多地点连续组**里的相邻段合回一段。
// 实测依据：任务 8a68fab3 是一条"①巷子→②拉起看西区全貌→③再往上到中环→④钻进低云穿出去见天空城"的
// 连续拉升，被切成 4 段×15 秒（内容 15 秒一段就够）；父规则的"骨架地点清单＝权威边界"把提示词级
// 例外架空了，所以必须有程序侧硬保证。
// 与 mergeTinySegments 的两点不同：
//   ①判据是"同一连续组"（结构信号），不看单元数/字数——连续运镜本来就可能装得下；
//   ②合并要能**连续吃进**多段（一组合 4 个地点时是 3 次合并），不能像 mergeTinySegments 那样一次只并两段。
// 调用位置：必须排在 mergeTinySegments **之后**（先合碎段、再合连续组），且已在 repairSegmentCoverage 之后
//（段区间连续无缝，storyText 直接拼接与 extractUnits(units, start, end) 逐字一致）。
export function mergeContinuousSegments(segments, skeleton) {
  const list = [...(segments || [])];
  const { groups, groupOf } = continuousGroups(skeleton);
  const groupIndexOf = (scene) => {
    const key = sceneKey(scene);
    return key ? groupOf.get(key) : undefined;
  };
  if (list.length < 2 || !groups.length) return { segments: list, merged: 0, messages: [] };
  const castNames = collectCastNames(list);
  const messages = [];
  const result = [];
  let merged = 0;
  let i = 0;
  while (i < list.length) {
    let current = list[i];
    i += 1;
    // 一段接一段地往下吃：只要下一段与"已合并段"的起幅地点同组，就继续并进来
    while (i < list.length) {
      const next = list[i];
      const index = groupIndexOf(current.scene);
      if (index == null || index !== groupIndexOf(next.scene)) break;
      const group = groups[index];
      if ((group?.locations || []).length < 2) break; // 单拍组：没有"同一次运镜"可言
      const before = current;
      const storyText = `${before.storyText || ""}${next.storyText || ""}`;
      current = {
        // 字段口径与 mergeTinySegments 一致（合并后必须重新细化，见 needsReenrich）
        ...before,
        startUnit: before.startUnit,
        endUnit: next.endUnit,
        title: `${before.title || "片段"}＋${next.title || "片段"}`,
        summary: shortLabelText(storyText, 54),
        storyText,
        // scene 取**前一段**（＝这次连续运镜的起幅地点）：段内其余地点由后续阶段的段内场景字段承载
        //（spacesInSegment/openingSpace/closingSpace 由 A13 填），场景卡与场景图不会丢——A4 的场景
        // 清单是「segment.scene ∪ 骨架地点清单」，被合并掉的地点仍在骨架清单里（见 agents/scenes.js）。
        scene: before.scene || next.scene,
        newScene: Boolean(before.newScene),
        characters: [...new Set([...(before.characters || []), ...(next.characters || [])])],
        durationSeconds: before.durationSeconds || next.durationSeconds,
        startTime: before.startTime || "00:00",
        endTime: next.endTime || before.endTime,
        needsReenrich: true,
        fitCheck: null,
        shots: [],
        characterPositions: [],
        endingPositions: [],
        stateChanges: [],
        nextStateSummary: "",
        tailFramePrediction: "",
        imageIds: [...new Set([...(before.imageIds || []), ...(next.imageIds || [])])],
        imageUsage: { ...(before.imageUsage || {}), ...(next.imageUsage || {}) },
        dialogueManual: false,
        dialogueLLMAttributed: false,
        ...dialogueFieldsFor(storyText, castNames),
      };
      messages.push(
        `合并连续运镜段：「${before.title || "片段"}」＋「${next.title || "片段"}」→「${current.title}」（同一连续运镜组 ${group.locations.join("→")}，起幅地点取「${current.scene}」）`,
      );
      merged += 1;
      i += 1;
    }
    result.push(current);
  }
  return { segments: result, merged, messages };
}

// 容量兜底合并（用户 2026-09-18 定稿的第二道程序保证，**不读任何语义字段**）。
// 上一轮只加了"一段最多 4 个场景（**含起幅在内**）"的**上限**（管"多了"），没管"少了/该合没合"——A8 于是按
// "一个地点一段"切。实测 87b4f7aa：一条"巷子→西区→中环→雾港→天空城"的城市概览被切成 5 段 75 秒，
// 而按容量算（15 秒一段装得下 4 处）2 段 30 秒就够。这里按容量把碎段合回去。
// 合并条件（逐条都是"合不了就不合"的保守判据，不依赖 flow/kind 之外的任何自由判断）：
//   ① 相邻，且后一段的骨架地点是当前串在**地点链上的紧邻下一处**（＝同一次空间推进的下一站；
//      跳过中间地点、倒回、原地不动都不算——同地点的碎段合并是 mergeTinySegments 的活）；
//   ② 两段都是**纯环境展示**（骨架拍 kind=environment）：有人的剧情段不参与（剧情容量是台词/事件
//      预算，不是地点数，硬合会把一场戏压进一个块；kind 未知的老数据一律不参与，与改动前一致）；
//   ③ 无时间跳跃（timeSkip 是真硬边界）、无人工手改台词（dialogueManual）；
//   ④ 合并后覆盖的**总场景数（含起幅）** ≤ 一段装得下的上限 placeCapacity(段时长)——该上限已封顶 4
//      （＝3 个切换，用户 2026-09-19 定稿；计数基准含起幅）。所以合并后会有 5 个场景的方案**一律拒绝**：
//      宁可保持两段，也不合成 5 场景的一段（这正是用户要的"超过 4 个场景（含起幅）就分成两段"）。
//   注意 **newScene=true 不是拒绝理由**：A8 的规则是"scene 与上一段不同就 newScene=true"，
//   这条链本来就逐段换地点名——真正的硬边界只有时间跳跃与"有人的剧情段"。
// 幂等：合并后的段只记着**起幅地点**（段内其余地点由镜头层承载，见 mergeContinuousSegments 的注释），
// 起幅地点在链上落后于真正的落地地点，所以再跑一次时"紧邻下一处"这条必然不成立（不会越合越多），
// 容量也已顶到上限。可反复跑。
// 调用位置：排在 mergeContinuousSegments 之后（先按语义合连续运镜、再按容量合碎段），
// 同样必须在 repairSegmentCoverage 之后（段区间连续无缝，storyText 直接拼接才逐字正确）。
export function mergeCapacitySegments(segments, skeleton, { unitDuration = 0 } = {}) {
  const list = [...(segments || [])];
  const { groups, groupOf } = continuousGroups(skeleton);
  const order = skeletonSceneOrder(skeleton);
  const orderIndex = new Map();
  order.forEach((name, index) => {
    const key = sceneKey(name);
    if (key && !orderIndex.has(key)) orderIndex.set(key, index);
  });
  if (list.length < 2 || !orderIndex.size) return { segments: list, merged: 0, messages: [] };
  // 段时长只有一个来源（设置里的「每段视频时长」）：调用方给了就用，没给就取第一段自己带的
  const unit = Math.max(1, Number(unitDuration) || Number(list[0]?.durationSeconds) || 10);
  const cap = placeCapacity(unit);
  // 一段覆盖的骨架地点：段上只有 scene（起幅地点），但骨架的连续运镜组已经把这一拍扫过哪几处地点
  // 列了出来。按组内地点记账、而不是只按 scene 记 1 处——否则多地点段会被当成 1 处，合出超容量的段。
  const infoOf = (segment) => {
    const key = sceneKey(segment?.scene);
    const index = key ? groupOf.get(key) : undefined;
    if (index == null || !groups[index]) return null;
    const keys = [...new Set((groups[index].locations || []).map((name) => sceneKey(name)).filter(Boolean))];
    const orders = keys.map((k) => orderIndex.get(k)).filter((value) => Number.isFinite(value));
    return {
      kind: groups[index].kind,
      keys,
      min: orders.length ? Math.min(...orders) : null,
      max: orders.length ? Math.max(...orders) : null,
    };
  };
  const castNames = collectCastNames(list);
  const messages = [];
  const result = [];
  let merged = 0;
  let i = 0;
  while (i < list.length) {
    let current = list[i];
    i += 1;
    const head = infoOf(current);
    if (!head || head.kind !== "environment" || head.min == null) {
      result.push(current);
      continue;
    }
    const covered = new Set(head.keys);
    let tail = head.max;
    // 一段接一段地往下吃：只要下一段还在这条地点链的紧邻下一处、且容量装得下，就继续并
    while (i < list.length) {
      const next = list[i];
      const info = infoOf(next);
      if (!info || info.kind !== "environment") break;
      if (next.timeSkip || current.timeSkip) break;
      if (next.dialogueManual === true || current.dialogueManual === true) break;
      if (info.min == null || info.min !== tail + 1) break;
      const grown = [...new Set([...covered, ...info.keys])];
      if (grown.length > cap) break;
      const before = current;
      const storyText = `${before.storyText || ""}${next.storyText || ""}`;
      current = {
        // 字段口径与 mergeTinySegments / mergeContinuousSegments 逐字一致
        //（合并后必须重新细化，见 needsReenrich）
        ...before,
        startUnit: before.startUnit,
        endUnit: next.endUnit,
        title: `${before.title || "片段"}＋${next.title || "片段"}`,
        summary: shortLabelText(storyText, 54),
        storyText,
        // scene 取这段的起幅地点，其余地点由镜头层承载（与 mergeContinuousSegments 同口径）
        scene: before.scene || next.scene,
        newScene: Boolean(before.newScene),
        characters: [...new Set([...(before.characters || []), ...(next.characters || [])])],
        durationSeconds: before.durationSeconds || next.durationSeconds,
        startTime: before.startTime || "00:00",
        endTime: next.endTime || before.endTime,
        needsReenrich: true,
        fitCheck: null,
        shots: [],
        characterPositions: [],
        endingPositions: [],
        stateChanges: [],
        nextStateSummary: "",
        tailFramePrediction: "",
        imageIds: [...new Set([...(before.imageIds || []), ...(next.imageIds || [])])],
        imageUsage: { ...(before.imageUsage || {}), ...(next.imageUsage || {}) },
        dialogueManual: false,
        dialogueLLMAttributed: false,
        ...dialogueFieldsFor(storyText, castNames),
      };
      messages.push(
        `容量兜底合并：「${before.title || "片段"}」＋「${next.title || "片段"}」→「${current.title}」（纯环境展示、地点链上紧邻推进、无时间跳跃；合并后覆盖 ${grown.length} 处 ≤ ${unit} 秒一段的 ${cap} 处容量）`,
      );
      for (const key of info.keys) covered.add(key);
      tail = info.max;
      merged += 1;
      i += 1;
    }
    result.push(current);
  }
  return { segments: result, merged, messages };
}

// 秒数 → "MM:SS"（用于镜头时间码兜底，避免 00:015 这种非法格式）
// 导出给 R3（A13 第 3 轮程序化收口）复用：时间码的解析与格式化只留一份实现，
// 免得"归一"与"收口"两处各写一套、口径还不同。
export function fmtTime(sec) {
  const s = Math.max(0, Math.round(Number(sec) || 0));
  const m = Math.floor(s / 60);
  const r = s % 60;
  return `${String(m).padStart(2, "0")}:${String(r).padStart(2, "0")}`;
}

// 解析 "MM:SS" 或 "MM:SS.mmm" 为秒数；失败返回 0
export function parseTime(t) {
  const m = String(t || "").match(/^(\d+):(\d+)(?:\.(\d+))?/);
  if (!m) return 0;
  return Number(m[1]) * 60 + Number(m[2]) + (m[3] ? Number(`0.${m[3]}`) : 0);
}

export function normalizeShots(rawShots, primaryCamera, startTime, endTime, duration) {
  const totalSec = Number(duration) || 0;
  if (Array.isArray(rawShots) && rawShots.length) {
    const bounds = rawShots.map((shot) => ({ st: parseTime(shot.startTime), et: parseTime(shot.endTime) }));
    // 模型经常把时间码排到段长之外（段长 15 秒却写到 00:24），镜头列表看起来就"秒数乱切"。
    // 处理方式＝**等比压回段长**，而不是只钳末镜：只钳末镜会让中间镜头互相压叠
    //（实测出现「12-15」与「14-15」两镜重叠）。压缩后各镜比例不变、整体正好落在段长内。
    const lastEnd = bounds[bounds.length - 1]?.et;
    const scale = totalSec > 0 && Number.isFinite(lastEnd) && lastEnd > totalSec ? totalSec / lastEnd : 1;
    let cursor = 0;
    const shots = rawShots.map((shot, index) => {
      const isFirst = index === 0;
      const isLast = index === rawShots.length - 1;
      let st = Number.isFinite(bounds[index].st) ? bounds[index].st * scale : cursor;
      let et = Number.isFinite(bounds[index].et) ? bounds[index].et * scale : st + 1;
      // 首镜起始强制对齐 0；镜头之间严格递增，不许往回退或零长度
      if (isFirst) st = 0;
      if (st < cursor) st = cursor;
      if (et <= st) et = st + 1;
      // 末镜结束强制对齐分段总时长；任何镜头都不得越过分段总时长
      if (isLast && totalSec > 0) et = totalSec;
      if (totalSec > 0 && et > totalSec) et = totalSec;
      if (et <= st) st = Math.max(0, et - 1);
      cursor = et;
      return {
        index: index + 1,
        camera: String(shot.camera || primaryCamera || "主视角"),
        cameraDesc: String(shot.cameraDesc || shot.camera_description || ""),
        startTime: fmtTime(st),
        endTime: fmtTime(et),
        action: String(shot.action || shot.storyText || ""),
        dialogue: cleanDialogueText(shot.dialogue),
        performance: String(shot.performance || ""),
        // A13 拆轮后新增的四列：焦段与空间类型来自第 1 轮（镜头结构），
        // 光线/纵深/运镜理由来自第 2b 轮（画面工艺）。这里必须原样带出去——
        // 漏一列就等于那一轮白跑（下游 A10 的时间线要读它们）。
        lens: String(shot.lens || ""),
        spaceType: String(shot.spaceType || ""),
        lighting: String(shot.lighting || ""),
        depthLayers: String(shot.depthLayers || ""),
        paceReason: String(shot.paceReason || ""),
      };
    });
    return shots;
  }
  return [
    {
      index: 1,
      camera: primaryCamera || "主视角",
      cameraDesc: "",
      startTime: startTime || "00:00",
      endTime: endTime || (totalSec > 0 ? fmtTime(totalSec) : "00:08"),
      action: "",
    },
  ];
}
