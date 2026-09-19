// A1 叙事骨架Agent：把小说原文拆成按序叙事节拍（narrativeSkeleton）。
// 场景边界/出场人物/关键道具/情绪在此确定，下游分段（A8）与剧本格式化（A5）只读骨架、不重新发明。
// 幂等：已有完整骨架（每拍有 location+summary）→ 直接复用，人工确认过的绝不重算。
// 失败降级：返回 { ok:false }，分段回退旧自由切分路径，不弄挂任务。
// 注意：超长原文只喂前 12000 字（骨架近似；分段覆盖率由程序 repairSegmentCoverage 兜底）。
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { normalizeRegistry } from "../registries/schema.js";
import { isMemorySceneName, sceneKey } from "../job/sceneNames.js";
import { withBrief } from "../job/teamDialogue.js";
import { runAgent } from "./base.js";

const STORY_CAP = 12000;

function chaptersComplete(chapters) {
  return (
    Array.isArray(chapters) &&
    chapters.length > 0 &&
    chapters.every((c) => String(c?.location || "").trim() && String(c?.summary || "").trim())
  );
}

// 骨架里按序去重的场景地点清单（A8 薄分段消费：**地点用词**只准用清单里的名字）。
// 注意：清单管的是"用词"，**不强制"一段一个地点"**——一次不间断的连续运镜可以把清单里连续的
// 多个地点放进同一段。判定不看下游提示词，而是看骨架拍上的 flow 字段（见 continuousGroups）：
// 提示词级例外压不住"地点清单＝权威边界"这条上位规则（实测 8a68fab3 仍被切成 4 段）。
export function skeletonSceneOrder(skeleton) {
  const seen = new Set();
  const out = [];
  for (const c of skeleton?.chapters || []) {
    const loc = String(c?.location || "").trim();
    if (loc && !seen.has(loc)) {
      seen.add(loc);
      out.push(loc);
    }
  }
  return out;
}

// 「连续运镜组」派生（用户 2026-09-17 定稿：连续运镜要不要合段，从"下游提示词硬压"改成
// "上游标字段（A1 的 flow/kind）+ 下游读字段执行（A8 的 user / 位置图闸门）+ 程序兜底（mergeContinuousSegments）"）。
// 为什么判定必须上移到骨架：实测任务 8a68fab3 的原文是一条"①巷子→②拉起看西区全貌→③再往上到中环→④钻进低云
// 穿出去见天空城"的连续拉升，骨架把它拆成 4 拍（每拍一个地点），而 A8 的 system 把骨架地点清单声明为
// **权威场景边界**（"场景边界是确定的，你必须遵守"）——在 A8 的提示词里加"连续运镜例外"会被这条上位规则架空
// （上一轮实测：加了例外仍切成 4 段×15 秒，而内容 15 秒一段就够）。
// 产出 { groups, groupOf }：
//   groups[i] = { locations: [...起点→终点], kind: "environment"|"narrative", beatIndexes: [拍下标...] }
//   groupOf   = Map(sceneKey(地点名) → 组下标)，供段↔拍映射（unit 与骨架拍没有区间字段可对齐，
//               所以只用**地点名**认，口径见 sceneNames.sceneKey）。
// 单拍的组也产出（locations 只有一个），这样"段落在哪个组、什么 kind"永远查得到。
export function continuousGroups(skeleton) {
  const groups = [];
  const groupOf = new Map();
  const chapters = Array.isArray(skeleton?.chapters) ? skeleton.chapters : [];
  chapters.forEach((chapter, index) => {
    const location = String(chapter?.location || "").trim();
    if (!location) return;
    // kind 保守取值：只有明确标 environment 才算纯环境，字段缺失/非法一律按 narrative
    const kind = chapter?.kind === "environment" ? "environment" : "narrative";
    // flow 保守取值：只有明确标 continuous 且存在上一拍时才并组，其余（含第一拍、字段缺失）都另起一组
    const continuous = chapter?.flow === "continuous" && groups.length > 0;
    const key = sceneKey(location);
    if (continuous) {
      const last = groups[groups.length - 1];
      // 同一次运镜里地点可能只是换了个说法：按 sceneKey 去重，避免 locations 里出现两个同地点
      if (!last.locations.some((name) => sceneKey(name) === key)) last.locations.push(location);
      last.beatIndexes.push(index);
      // 组内只要有一拍是 narrative，整组按 narrative —— 保守：宁可多做一次位置图，
      // 也不能把"有人的那一拍"当纯环境跳过去（见 chains.js positionGateNeeded 的 environment 判据）。
      if (kind === "narrative") last.kind = "narrative";
    } else {
      groups.push({ locations: [location], kind, beatIndexes: [index] });
    }
    // 同名地点多次出现（闪回往返）时取**更保守**的那一次：已记 environmental 的遇到 narrative 就升格，
    // 免得后一次真有人的段被前一次的 environment 判据跳过位置图。
    const known = groupOf.get(key);
    if (known == null || (kind === "narrative" && groups[known].kind !== "narrative")) {
      groupOf.set(key, groups.length - 1);
    }
  });
  return { groups, groupOf };
}

// 段 → 骨架拍的 kind（位置图闸门等下游消费）：段上只有 scene（起幅地点），
// 与骨架拍没有 unit 区间字段可对齐，所以按**地点名**认（sceneNames.sceneKey，与全项目口径一致）。
// 认不到（scene 为空/不在骨架清单里）返回空串＝未知，调用方按"不改变既有行为"处理（保守）。
// 段内跨多个地点时按**连续的整组**判：组内任一拍是 narrative 即整组 narrative（见 continuousGroups）。
export function beatKindOfSegment(job, segment) {
  const scene = String(segment?.scene || "").trim();
  if (!scene) return "";
  const { groups, groupOf } = continuousGroups(job?.registries?.narrativeSkeleton);
  const index = groupOf.get(sceneKey(scene));
  return index == null ? "" : groups[index].kind;
}

// 场景「访问段」清单（A8 前置「场记定界」消费）：相邻同地点的节拍并成一次访问，
// 但**不跨访问合并同名地点**——闪回/回忆之后回到原地点算两次访问，必须各占一段区间。
// 为什么不能用 skeletonSceneOrder 做定界清单：它按地点名去重，于是
// 「义体铺 → 回忆·出租屋 → 义体铺」在清单里塌成两项，场记没法表达"义体铺还有第二段"，
// 只能把第二次义体铺的整段（实测 17-83 句）错划给回忆·出租屋；而 A8 又把这些区间
// 当硬边界，于是交接验收必然打回（地点合并/节拍错标/时间序错乱），两轮后停拍。
export function skeletonSceneVisits(skeleton) {
  const visits = [];
  for (const c of skeleton?.chapters || []) {
    const scene = String(c?.location || "").trim();
    if (!scene) continue;
    const title = String(c?.title || "").trim();
    const last = visits[visits.length - 1];
    // 只并"紧邻同地点"；同名但中间隔了别的地点＝两次访问，各自成段
    if (last && last.scene === scene) {
      if (title) last.beats.push(title);
      continue;
    }
    visits.push({ scene, beats: title ? [title] : [] });
  }
  return visits;
}

// 回忆类场次 → "插入式"还是"叙事式"（用户 2026-09-13 定稿）。
// 这个区分决定了**回忆之后能不能沿用回忆前的尾帧**，两种情况的答案正好相反：
//   insert（插入式）：闪一下立刻回到同一场景同一状态（"记忆闪了一下"）→ 回程段必须接着回忆前的尾帧，
//                     人物站位/姿势/关系全部延续，不能当成新场景从零起头。
//   narrative（叙事式）：回忆期间现实时间在走（有人在讲、别人在听）→ 回程时人物可能已经坐下、
//                     站着的人换了、甚至直接换到下一个场景，**绝不能**沿用回忆前那一帧。
// 骨架里判定（回看原文才知道是"闪一下"还是"讲一段"），这里只做映射，不在这里猜。
export function memoryModesOf(skeleton) {
  const map = new Map();
  for (const c of skeleton?.chapters || []) {
    const name = String(c?.location || "").trim();
    if (!name || !isMemorySceneName(name)) continue;
    const mode = String(c?.memoryMode || "").trim();
    if (mode === "insert" || mode === "narrative") map.set(name, mode);
  }
  return map;
}

// 场景→节拍内容锚点（A8 分段用）：只给地点名清单时模型对 148 句瞎猜归属
// （交接验收连续打回：雾港巷子的身份对话被标成义体铺），把每个地点里演什么
// （节拍标题+出场人物）一并注入，边界判定才有依据。
export function skeletonSceneHints(skeleton) {
  const byLoc = new Map();
  for (const c of skeleton?.chapters || []) {
    const loc = String(c?.location || "").trim();
    if (!loc) continue;
    if (!byLoc.has(loc)) byLoc.set(loc, []);
    const chars = (Array.isArray(c?.characters) ? c.characters : [])
      .map((n) => String(n || "").trim())
      .filter(Boolean);
    byLoc.get(loc).push({
      title: String(c?.title || "").trim(),
      chars,
    });
  }
  return [...byLoc.entries()].map(([scene, beats]) => ({
    scene,
    beats: beats.filter((b) => b.title),
  }));
}

// 带「拍号」的验收版骨架正文：验收员要能指认到"第几拍"，才给得出定点修补值。
// （与剧本的 renderScriptNumbered 同口径：先给编号，验收员才说得出"改第3拍某字段"。）
export function renderSkeletonNumbered(chapters) {
  return (chapters || [])
    .map((c, i) =>
      [
        `第${i + 1}拍 [${c.location || "-"}]（${c.mood || "-"}）${c.title || ""}${c.memoryMode ? `〔memoryMode=${c.memoryMode}〕` : ""}${c.flow === "continuous" ? "〔flow=continuous〕" : ""}${c.kind === "environment" ? "〔kind=environment〕" : ""}`,
        `  出场：${(c.characters || []).join("、") || "-"}｜道具：${(c.props || []).join("、") || "-"}`,
        `  ${String(c.summary || "").slice(0, 300)}`,
      ].join("\n"),
    )
    .join("\n");
}

// 骨架的**字段级定点修补**：验收员给「第几拍 / 哪个字段 / 正确值」，只改那一个字段。
// 为什么需要：地点名漏字、情绪/梗概写偏这类问题本是一次校对，此前 A1 **连验收门都没有**，
// 只能一路传导到 A8 分段才被发现（实测：骨架地点被吞掉 → 没有场景卡/场景图/转场）。
// 可改字段只开放"不会破坏结构"的几个；增删节拍/人物属于内容级，必须走打回重写。
const PATCHABLE_CHAPTER_FIELDS = new Set(["location", "title", "mood", "summary"]);

// { chapters, patches } → { chapters: 新数组, results: 与 patches 一一对应同序 }
export function patchSkeletonChapters(chapters, patches) {
  const list = (Array.isArray(chapters) ? chapters : []).map((c) => ({ ...c }));
  const results = [];
  for (const patch of Array.isArray(patches) ? patches : []) {
    const index = Number(patch?.index);
    const field = String(patch?.field || "").trim();
    const chapter = Number.isFinite(index) && index >= 1 ? list[index - 1] : null;
    if (!chapter) {
      results.push({ ...patch, ok: false, changed: false, error: "拍号越界" });
      continue;
    }
    if (!PATCHABLE_CHAPTER_FIELDS.has(field)) {
      results.push({
        ...patch,
        ok: false,
        changed: false,
        error: `节拍只能改 ${[...PATCHABLE_CHAPTER_FIELDS].join("/")}（增删节拍/人物请写成内容要求）`,
      });
      continue;
    }
    const limit = field === "summary" ? 600 : field === "title" ? 80 : field === "mood" ? 100 : 60;
    const value = String(patch?.value ?? "").trim().slice(0, limit);
    if (!value) {
      // 清空 location/summary 会让该拍在归一化时被整条丢弃 → 后面拍号全错位，必须拒绝
      results.push({ ...patch, ok: false, changed: false, error: "value 为空（清空会让该拍被丢弃、后续拍号错位）" });
      continue;
    }
    const changed = String(chapter[field] || "") !== value;
    if (changed) chapter[field] = value;
    results.push({ ...patch, ok: true, changed });
  }
  return { chapters: list, results };
}

// 落地到任务：归一化（保证节拍合法、memoryMode 合法）→ 落盘 + 同步任务快照。
export async function applySkeletonPatches({ job, patches, persist = null }) {
  const { chapters, results } = patchSkeletonChapters(job.registries?.narrativeSkeleton?.chapters || [], patches);
  const applied = results.filter((r) => r.ok && r.changed);
  const rejected = results.filter((r) => !r.ok);
  if (!applied.length) return { results, applied, rejected };
  const normalized = normalizeRegistry("narrativeSkeleton", { ...(job.registries?.narrativeSkeleton || {}), chapters });
  await writeRegistry(job, "narrativeSkeleton", normalized, { persist });
  return { results, applied, rejected };
}

// 补丁打完之后还剩哪些缺陷必须按老路打回（一条缺陷的补丁必须**全部**落地才算修好）。
// 与剧本门同一套判定（script.js 的 defectsRemainingAfterPatches）——不抽公共模块是刻意的：
// 两处字段词汇完全不同，合并反而更容易把"这个环节能改什么"搞混。
export function skeletonDefectsRemaining(defects, results) {
  let cursor = 0;
  return (Array.isArray(defects) ? defects : []).filter((d) => {
    const mine = (Array.isArray(results) ? results : []).slice(cursor, cursor + (d?.patch || []).length);
    cursor += (d?.patch || []).length;
    if (!mine.length) return true;
    return !mine.every((r) => r.ok);
  });
}

// 把"只带拍号的修正节拍"合并回现行骨架：逐拍按 index 覆盖，**其余节拍原样保留**。
// 与剧本的 mergeScriptScenes 同思路：返工不做整篇重生成，没被点到的节拍程序保证逐字节不动。
export function mergeSkeletonChapters(current, replacements) {
  const list = (Array.isArray(current) ? current : []).map((c) => ({ ...c }));
  const merged = [];
  const unmatched = [];
  for (const chapter of Array.isArray(replacements) ? replacements : []) {
    const index = Number(chapter?.index);
    if (!Number.isFinite(index) || index < 1) {
      unmatched.push(null);
      continue;
    }
    const at = index - 1;
    const next = at < list.length ? normalizeRegistry("narrativeSkeleton", { chapters: [chapter] }).chapters[0] : null;
    if (!next) {
      unmatched.push(index);
      continue;
    }
    // 保留原 id：归一化会按"数组内第 0 项"重新发 id（BK001），直接采用会和第一拍撞号，
    // 而 id 是这一拍的稳定身份（下游/前端都按 id 认人），返工只该换内容、不该换身份。
    // flow/kind 同理（下游策略开关）：定点返工若没把这两个字段带回来（只改了 location 等），
    // 归一化会取保守默认值、把原来的 continuous/environment 标记冲掉——没带回来就保留原值。
    const kept = { ...next, id: list[at].id || next.id };
    if (chapter.flow == null) kept.flow = list[at].flow ?? next.flow;
    if (chapter.kind == null) kept.kind = list[at].kind ?? next.kind;
    list[at] = kept;
    merged.push(index);
  }
  return { chapters: list, merged, unmatched };
}

function validateSkeleton(data) {
  const chapters = Array.isArray(data?.chapters) ? data.chapters : [];
  if (!chapters.length) return { ok: false, error: "chapters 为空" };
  const bad = chapters.find((c) => !String(c?.location || "").trim() || !String(c?.summary || "").trim());
  if (bad) return { ok: false, error: `节拍「${String(bad.title || "?").slice(0, 20)}」缺 location 或 summary` };
  // 回忆类节拍必须给出 memoryMode（insert/narrative）：它决定下游"回忆结束后能不能沿用回忆前那一帧"。
  // 实测事故（2026-09-15）：骨架里「回忆·出租屋」的 memoryMode 留空 → 回程段被判成"真换场"，
  // 于是第 3 段已经把画面演回拆解铺了，第 4 段又被重新演一遍"出租屋→拆解铺"，还多合成一张位置图。
  const mem = chapters.find(
    (c) =>
      isMemorySceneName(String(c?.location || "").trim()) &&
      !["insert", "narrative"].includes(String(c?.memoryMode || "").trim()),
  );
  if (mem) {
    return {
      ok: false,
      error: `回忆类节拍「${String(mem.location || "").slice(0, 24)}」缺 memoryMode：必须二选一——insert＝只闪一下、现实里人物状态与回忆前完全接得上；narrative＝在讲一段、回忆期间现实时间在走。回看原文判断后补齐`,
    };
  }
  return { ok: true };
}

// 已有地点名（A1 的**权威地名来源**，与角色表同一性质）：①用户上传的参考图名——那是用户自己给
// 这个地方起的名字，优先级最高；②场景注册表里已有的场景名（重跑/续跑时存在）。去重、去掉占位词。
// 为什么必须喂给 A1（实测 2026-09-18，任务 68839aa2）：用户明明已经上传了「天空城」的参考图，A1 却把
// 那一拍的地点起名「云层之上」——名字对不上，下游 `matchSceneImage` / 场景卡认名全都认不出这张图，
// 于是判定"缺少场景图"又生成一张（用户报："天空城不是有吗，怎么又成了少云层之上了"）。
export function skeletonPlaceNames(job) {
  const out = [];
  const push = (raw) => {
    const name = String(raw || "").trim();
    if (!name || /^(场景|画面|此处|这里|某处|未知|无|地点|环境|室内|室外|场地)$/.test(name)) return;
    if (!out.includes(name)) out.push(name);
  };
  for (const image of job?.images || []) {
    if (String(image?.source || "") !== "upload") continue;
    // 场景地图是"地图"，不是某个地点的定场参考图，不能当地名来源
    if (String(image?.kind || "") === "sceneMap") continue;
    push(image?.label);
  }
  // **不把 sceneRegistry 里已有的场景名喂回去**：那些名字是模型自己产出的，喂回去等于把漂移过的名字
  // 固化成权威——实测 68839aa2 的注册表里就躺着「云层之上」，再把它当"已有地名"交给 A1，
  // 就是把这个错名认下来了。用户上传的图名才是唯一权威。
  return out;
}

// 构建 A1 的 user（动态素材全部在这里，不进 system）。
// 导出成纯函数是为了能**直接测**"角色表到底有没有真的喂进去"——
// 实测事故就是它没喂：A1 只看到原文写的「三个安保」，只能写群体代称「安保」，
// 而验收门按用户角色表要求写「安保甲/乙/丙」→ 两边永远对不上，反复打回直到停拍。
export function buildSkeletonUser({ story = "", notes = "", castText = "", placeNames = [], existingChapters = [], rejectFeedback = "" }) {
  const castBlock = String(castText || "").trim()
    ? `【用户角色表（人物称呼以此为准，一字不改地照抄）】\n${String(castText).trim().slice(0, 2000)}`
    : "";
  const placeBlock = Array.isArray(placeNames) && placeNames.length
    ? `【已有地点名（地名以此为准，原文里属于这些地点的必须逐字照抄）】\n${placeNames.map((name) => `- ${String(name || "").trim()}`).join("\n")}\n清单里的名字是**权威用词**：原文用别的话提到清单里的某个地点时（方位、高度、观察角度这类写法，如"云上是×××在眼前"），location 必须逐字写成清单里的那个名字，不得自造方位/高度式的新名；只有清单里确实没有的新地点才另起名字（同样不许带方位/高度修饰）。名字对不上，下游就认不出用户已经提供的地点参考图，会重复生成一张。`
    : "";
  const storyBlock = `【小说剧情原文】\n${String(story).slice(0, STORY_CAP)}`;
  const notesBlock = notes ? `【用户全局创作说明】\n${String(notes).slice(0, 800)}` : "";
  if (!rejectFeedback) return [storyBlock, notesBlock, placeBlock, castBlock].filter(Boolean).join("\n\n");
  return [
    `【现行叙事骨架（带拍号，下面 index 以此为准）】\n${renderSkeletonNumbered(existingChapters) || "（空）"}`,
    storyBlock,
    notesBlock,
    placeBlock,
    castBlock,
    rejectFeedback,
    "【本轮只做定点返工——严格按下面的要求输出】",
    "1. **只输出需要修改的节拍**，没被点到的节拍一个字都不要输出（程序会保留原样，你重发反而有改坏的风险）。",
    '2. 每拍必须带 "index"＝第几拍（从 1 开始，见上面的《现行叙事骨架》编号），并给出该拍**修正后的完整内容**（location/title/characters/props/mood/summary/memoryMode/flow/kind）。',
    "3. 只改验收提到的那些点，不得顺手改动别的节拍。",
    '4. 输出形如：{"chapters":[{"index":3,"location":"桥洞","title":"…","characters":["…"],"props":["…"],"mood":"…","summary":"…","memoryMode":"","flow":"cut","kind":"narrative"}]}',
  ]
    .filter(Boolean)
    .join("\n\n");
}

// { job, settings, addEvent, persist, signal, options, rejectFeedback, history }
// rejectFeedback＝交接验收打回时带来的缺陷清单；history＝前几轮返工对话（真多轮）
export async function runSkeletonStage({
  job,
  settings,
  addEvent = null,
  persist = null,
  signal = null,
  options = null,
  rejectFeedback = "",
  history = [],
}) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  // 剧本直入模式：用户已给剧本，场景边界由剧本自带，不需要骨架
  if (options?.isScreenplay) {
    return { ok: true, skipped: true, reason: "剧本直入" };
  }
  const story = String(job.story || "");
  if (!story.trim()) return { ok: true, skipped: true, reason: "无原文" };

  const existing = normalizeRegistry("narrativeSkeleton", job.registries?.narrativeSkeleton || {});
  // 打回返工时**不能复用**：复用会把这一轮返工整个短路掉（看起来"通过"了，其实什么都没改）
  if (!rejectFeedback && chaptersComplete(existing.chapters)) {
    report("status", `叙事骨架复用：${existing.chapters.length} 个节拍（场景：${skeletonSceneOrder(existing).join("→")}）`);
    return { ok: true, reused: true, chapters: existing.chapters.length };
  }

  // 用户角色表＝人物称呼的**权威来源**；已有地点名＝地名权威来源（同一性质，
  // 详见 buildSkeletonUser 的注释：不喂进去就会死循环/重复生成地点参考图）
  const user = await withBrief(
    job,
    "A1",
    buildSkeletonUser({
      story,
      notes: job.notes,
      castText: job.castText,
      placeNames: skeletonPlaceNames(job),
      existingChapters: existing.chapters,
      rejectFeedback,
    }),
    { stage: "skeleton" },
  );

  const result = await runAgent({
    name: "skeleton",
    user,
    settings,
    registryKind: "narrativeSkeleton",
    validate: validateSkeleton,
    maxTokens: 8192,
    signal,
    history,
    log: (msg) => report("warning", `叙事骨架重试：${msg}`),
  });
  if (!result.ok) {
    report("warning", `叙事骨架Agent失败（${result.error}），本任务分段回退自由切分（无场景边界先验）`);
    return { ok: false, error: result.error };
  }
  // 定点返工：只把被打回的节拍合并回现行骨架，其余节拍逐字节保留（与剧本同口径）
  let chapters = result.data.chapters;
  let fixNote = "";
  if (rejectFeedback) {
    const rawChapters = Array.isArray(result.raw?.chapters) ? result.raw.chapters : [];
    const withIndex = rawChapters.filter((c) => Number.isFinite(Number(c?.index)) && Number(c.index) >= 1);
    if (!withIndex.length) {
      report("warning", "骨架定点返工没返回拍号——本轮按整篇重写处理（其余节拍可能被一并改动）");
    } else {
      const merged = mergeSkeletonChapters(existing.chapters, rawChapters);
      if (!merged.merged.length) {
        report("warning", `骨架定点返工返回的拍号都定位不到（${merged.unmatched.map((n) => n ?? "缺拍号").join("、")}）——本轮按整篇重写处理`);
      } else {
        chapters = merged.chapters;
        fixNote = `（定点返工：只替换第 ${merged.merged.join("、")} 拍，其余 ${chapters.length - merged.merged.length} 拍原样保留）`;
      }
    }
  }
  await writeRegistry(job, "narrativeSkeleton", { ...result.data, chapters }, { persist });
  report("status", `叙事骨架完成：${chapters.length} 个节拍${fixNote}（场景：${skeletonSceneOrder({ chapters }).join("→")}）`);
  return { ok: true, reused: false, chapters: chapters.length, turn: renderSkeletonNumbered(result.data.chapters) };
}
