// A3 道具注册Agent（期6）：为关键道具产出道具卡（propRegistry）——外观锚点+流转轨迹。
// 名字来源：叙事骨架各节拍 props ∪ job.props（buildPropsFromSegments 从生图提示词汇总的旧口径）。
// 分工纪律：LLM 只写「外观锚点/流转轨迹」；referenceImageIds 程序化按图片库 label 对齐；
// **道具分类（anchor）程序化判定**（用户定稿 2026-09-15：「道具可以按照分类来进行，一次性道具和
// 多次需要锚定的道具，在注册表里面」）：出现在 ≥2 个不同分段 = recurring（需锚定单品图），
// 只出现在 1 个分段 = oneOff（一次性，不出单品图）。判据直接复用 job/assets.js 的 propSegmentCounts
// （同一份 nameAppears 包含关系认名 + 跨**不同分段**计数），绝不另写一套统计——两端口径一分叉，
// 「该出图的没出图 / 不该出图的出了图」就会重新出现（本项目实测过一次道具图全没出）。
// 合并策略：已 humanConfirmed 的条目原样保留；其余交 LLM 补设计。
// 失败降级：LLM 失败时回退 job.props 的 description 雏形，不弄挂任务。
//
// 两类"不该当道具"的东西（用户 2026-09-15 实测定稿）：
// ① 场景固定陈设（价目牌/废铁架…）：「我看到还在合成场景里面的东西，价目牌？这他妈是应该合成的吗，
//    而且就出现了一次，也还在合成？废铁架也是」——陈设是场景的一部分，交给模型判定（kind=dressing
//    + scene），**不进道具表**，而是回写对应场景卡的场景底图提示词（见 appendSceneDressing），
//    让它作为场景要素被合成进场景图；程序侧另有名字特征兜底闸门（io.js 的 isSceneDressing）。
// ② 同一实体的状态变体（围巾/断围巾）：「围巾应该是从一个状态变成另外一个断围巾的状态，但是这两张图
//    压根就看不出来任何关系」——按包含关系合并成**一条**道具（共享外观锚点），状态差异写进 states，
//    出图只出一张基准图；同实体多状态各出一张图正是"两张图对不上"的根源。
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { normalizeRegistry } from "../registries/schema.js";
import { withBrief } from "../job/teamDialogue.js";
import { runAgent } from "./base.js";
import { visualBibleBlock } from "../visualBible.js";
import { propAppearsInSegment, propSegmentCounts } from "../job/assets.js";
import { sceneNameKey } from "./transitions.js";
import { isEnvironmentFeature, isSceneDressing, PROP_ANCHOR_ONE_OFF, PROP_ANCHOR_RECURRING } from "../job/io.js";

const STORY_CAP = 8000;

// 骨架节拍 + job.props 汇总道具名（按首次出现序）
export function collectPropNames(job) {
  const names = [];
  const seen = new Set();
  const push = (value) => {
    const n = String(value || "").trim();
    // 环境结构类（卷帘门/铁丝洞/铁栅/通道…）不是道具：它们是场景图或转场环境图里必须出现的
    // 环境要素，登记成道具后会被单独出一张白底单品图，既没意义又会把白底物件贴进真实画面
    // （用户 2026-09-15 报）。在清单入口就剔掉，A3 根本看不到这些名字。
    if (!n || seen.has(n) || isEnvironmentFeature(n)) return;
    seen.add(n);
    names.push(n);
  };
  for (const chapter of job.registries?.narrativeSkeleton?.chapters || []) {
    for (const p of chapter?.props || []) push(p);
  }
  // job.props（从分段生图提示词汇总）只贡献「反复出现」的道具。一次性道具（如回忆里出现的一本书）
  // 不进注册表、不生成参考图——否则它会被当成场景级道具塞进画面（用户 2026-09-10 报障）。
  // 骨架 props 才是权威来源（骨架只列反复使用、需保持外观一致的物品）。
  for (const p of job.props || []) {
    if (p?.recurring === true || Number(p?.segmentCount) >= 2) push(p?.name);
  }
  return names;
}

function propsInfoByName(job) {
  return new Map(
    (job.props || [])
      .map((p) => [String(p?.name || "").trim(), p])
      .filter(([n]) => n),
  );
}

function buildUser(job, toDesign, rejectFeedback = "", currentByName = new Map()) {
  const info = propsInfoByName(job);
  const skelLines = [];
  (job.registries?.narrativeSkeleton?.chapters || []).forEach((c, i) => {
    const props = (c?.props || []).filter((n) => toDesign.includes(String(n).trim()));
    if (!props.length) return;
    skelLines.push(`${i + 1}. [${c.location || "-"}] 道具：${props.join("、")}；${String(c.summary || "").slice(0, 120)}`);
  });
  const designLines = toDesign.map((name) => {
    const p = info.get(name);
    return `道具「${name}」：${p?.description ? `已有描述：${String(p.description).slice(0, 200)}` : "（无已有描述，从原文推导）"}`;
  });
  // A0 风格圣经：道具外观锚点贴合全片材质/色调基调
  const bible = job.registries?.visualBible;
  // 场景名清单：模型判定 kind=dressing 时要写出它属于哪个场景，名字必须能从这份清单里逐字取到
  // （程序按 sameSceneName 归一认名回写场景卡；模型自己另起一个场景名就落不了地）
  const sceneNames = [
    ...(job.registries?.sceneRegistry?.scenes || []).map((s) => String(s?.name || "").trim()),
    ...(job.registries?.narrativeSkeleton?.chapters || []).map((c) => String(c?.location || "").trim()),
    ...(job.segments || []).map((s) => String(s?.scene || "").trim()),
  ].filter(Boolean);
  // 返工轮：把**上一版条目**原样交给模型当修订基准（用户 2026-09-15 定稿：打回重写必须带上一版上下文，
  // 只改被点出的问题、其余逐字保留）。此前返工只给清单和打回意见，模型看不到自己上一版写了什么，
  // 只能整段重写（等于抽卡），没问题的条目也跟着全变。
  const currentLines = toDesign
    .map((name) => currentByName.get(name))
    .filter(Boolean)
    .map(
      (p) =>
        `${p.name}｜外观锚点：${String(p.appearanceAnchor || "")}｜流转轨迹：${String(p.trajectory || "")}｜分类：${String(p.anchor || "")}`,
    );
  return [
    `【待注册道具清单】\n${toDesign.join("、")}`,
    `【道具已知信息】\n${designLines.join("\n")}`,
    currentLines.length
      ? `【上一版道具表条目（本次是返工修订，逐字照抄的基准）】\n${currentLines.join("\n")}\n（修订规则：只改被点出的问题，其余字段与上一版逐字一致）`
      : "",
    bible ? `【风格圣经（appearanceAnchor 的材质/色调必须与此一致）】\n${JSON.stringify({ tone: bible.tone, lighting: bible.lighting, materials: bible.materials, atmosphereSuffix: bible.atmosphereSuffix })}` : "",
    skelLines.length ? `【叙事骨架（道具出场上下文）】\n${skelLines.join("\n")}` : "",
    sceneNames.length ? `【场景名清单（判为 dressing 时 scene 字段必须逐字从这里取）】\n${[...new Set(sceneNames)].join("、")}` : "",
    `【小说原文节选】\n${String(job.story || "").slice(0, STORY_CAP)}`,
    rejectFeedback ? `${rejectFeedback}\n（上一轮交接验收打回的问题，本轮必须逐条修正）` : "",
  ].filter(Boolean).join("\n\n");
}

// 状态词白名单（用户 2026-09-15 实测定稿）：同一实体的两个状态长成「主体名 + 状态词」的样子，
// 光看包含关系不够——纯包含会把"配件名里天然含主体名"的也当成状态变体：实测样本
// 「围巾盒」⊃「围巾」、「玉佩链」⊃「玉佩」都会被并成一条，结果是**围巾盒这件真道具凭空消失**，
// 盒子的外观还被当成围巾的另一个状态写进 states（少出一张单品图、状态描述也是错的）。
// 判据因此收紧为「去掉主体名后剩下的那一截，整截都由状态词（外加「的/了」这类结构助词）拼成」。
// 白名单之外的补词必须写清为什么：本项目是机械义体/黑市拆解题材，器物损伤多写「缺角/裂开/熏黑」。
export const STATE_WORDS = [
  "断", "破", "碎", "裂", "旧", "新", "烧焦", "焦", "半截", "残缺",
  "撕破", "折断", "折", "损", "坏", "脏", "湿", "血迹",
  "缺角", "裂开", "熏黑",
];

// 结构助词/连接词：夹在状态词之间或收尾（「断裂的围巾」里的「的」）。它们本身不表状态，
// 剔掉它们只影响"剩下那一截能不能被拆成一串状态词"，不会放宽白名单本身。
const STATE_GLUE_RE = /[的了之地得和与成]/g;
const STATE_WORDS_LONGEST_FIRST = [...STATE_WORDS].sort((a, b) => b.length - a.length);

// 这一截是不是"整截由状态词拼成"：「断」✓、「断裂」（断+裂）✓、「半截」✓、
// 「盒」✗、「链」✗（都在白名单外，所以配件名不会被误并）。
function isStatePhrase(text) {
  let rest = String(text || "").replace(STATE_GLUE_RE, "");
  if (!rest) return false;
  while (rest) {
    const hit = STATE_WORDS_LONGEST_FIRST.find((word) => rest.startsWith(word));
    if (!hit) return false;
    rest = rest.slice(hit.length);
  }
  return true;
}

// 变体名去掉主体名后剩下的那一截：前缀（断围巾→断）、后缀（围巾断→断）、夹在中间
// （断裂的围巾→断裂的）都能取到——状态词出现在哪个位置不影响"它是状态"这件事。
function stateAffixOf(name, base) {
  const index = name.indexOf(base);
  return `${name.slice(0, index)}${name.slice(index + base.length)}`;
}

// 同一实体的「状态变体」识别（用户 2026-09-15 实测：围巾/断围巾被当成两件独立道具各出一张图，
// 两张图毫无关系）。判据＝包含关系（两边都 ≥2 字）**且**多出来的那一截是状态词短语：
// 「断围巾」⊃「围巾」（断）、「半截热熔棒」⊃「热熔棒」（半截）、「断裂的围巾」⊃「围巾」（断裂的）
// ＝同一件东西的两个状态；「围巾盒」⊃「围巾」（盒）、「玉佩链」⊃「玉佩」（链）不是状态变体，
// 同长度互不包含的（磨刀人甲/磨刀人乙）同样不是，都绝不合并。
// 基准名取"没有被别人包含、却包含别人"的那个（＝没带状态词的那一件，通常就是初始状态）。
// 返回 { groups: [{base, variants}], variantToBase: Map }，供合并与校验共用一份判据。
export function foldStateVariants(names) {
  const list = [...new Set((Array.isArray(names) ? names : [])
    .map((n) => String(n || "").trim())
    .filter(Boolean))];
  const parent = new Map();
  for (const name of list) {
    if (name.length < 2) continue;
    let base = "";
    for (const other of list) {
      if (other === name || other.length < 2 || other.length >= name.length) continue;
      if (!name.includes(other)) continue;
      if (!isStatePhrase(stateAffixOf(name, other))) continue;
      if (!base || other.length > base.length) base = other;
    }
    if (base) parent.set(name, base);
  }
  // 折到根：名单里同时有「围巾」「断围巾」「断裂的围巾」时，后者直接包含的是「断围巾」，
  // 而「断围巾」自己又要并进「围巾」——挂在中间那一层等于挂到一条不存在的基准条目上，
  // 这个状态会被静默丢掉（基准条目只认根名）。这里逐层上溯到最终的基准名。
  const variantToBase = new Map();
  for (const name of parent.keys()) {
    const seen = new Set([name]);
    let base = parent.get(name);
    while (parent.has(base) && !seen.has(base)) {
      seen.add(base);
      base = parent.get(base);
    }
    variantToBase.set(name, base);
  }
  const groups = [];
  for (const [variant, base] of variantToBase) {
    const group = groups.find((g) => g.base === base);
    if (group) group.variants.push(variant);
    else groups.push({ base, variants: [variant] });
  }
  return { groups, variantToBase };
}

// 一件物品是不是「场景固定陈设」：模型判定（kind=dressing）优先，模型漏判时程序按名字特征兜底
// （价目牌/废铁架/货架这类，见 io.js 的 isSceneDressing）。任一条命中都按陈设处理。
export function isDressingProp(name, entry) {
  return String(entry?.kind || "").trim() === "dressing" || isSceneDressing(name);
}

// 陈设归属哪个场景：优先用模型给的 scene（与场景卡名按 sceneNameKey 归一认名——"（第3段起）"
// 这类显示装饰都吃掉，与 resolveSegmentImageRefs 认场景图是同一套口径）；模型没给或对不上时，
// 退到"哪一段的原文提到它就用哪一段的场景名"。都定位不到就返回空串（宁可不写，也不硬塞到不相干的场景卡上）。
export function sceneNameForDressing(name, hint, job) {
  const cards = job?.registries?.sceneRegistry?.scenes || [];
  const cleanName = String(name || "").trim();
  const wanted = String(hint || "").trim();
  if (wanted) {
    const hit = cards.find((card) => sceneNameKey(String(card?.name || "")) === sceneNameKey(wanted));
    if (hit) return String(hit.name || "").trim();
  }
  for (const segment of job?.segments || []) {
    const scene = String(segment?.scene || "").trim();
    if (!scene) continue;
    if (!propAppearsInSegment(cleanName, segment)) continue;
    const hit = cards.find((card) => sceneNameKey(String(card?.name || "")) === sceneNameKey(scene));
    return hit ? String(hit.name || "").trim() : scene;
  }
  return "";
}

// 本次判定为「场景固定陈设」的清单（模型 kind=dressing ∪ 程序名字兜底），带归属场景名。
// A3 据此把陈设移出道具表并回写场景卡——用户定稿："陈设类的不进道具表，而是回写进对应场景卡的陈设清单"。
export function sceneDressingPlans(allNames, designed, existingByName, job) {
  const designedByName = new Map(
    (Array.isArray(designed) ? designed : []).map((p) => [String(p?.name || "").trim(), p]),
  );
  const plans = [];
  const seen = new Set();
  for (const raw of Array.isArray(allNames) ? allNames : []) {
    const name = String(raw || "").trim();
    if (!name || seen.has(name)) continue;
    const entry = designedByName.get(name) || existingByName?.get(name) || null;
    if (!isDressingProp(name, entry)) continue;
    seen.add(name);
    plans.push({ name, scene: sceneNameForDressing(name, entry?.scene, job) });
  }
  return plans;
}

// 把陈设名并进场景卡（用户定稿："应作为场景要素合成进场景图"）。写进 baseImagePrompt——
// 那是场景图生成的唯一输入（sceneImages.js 的 composeScenePrompt 直接拿它出图），不新增字段：
// 陈设写进它才会被真的画进场景图；已写过的名字不重复追加（A3 会被打回重跑）。
export function appendSceneDressing(card, names) {
  const next = { ...(card || {}) };
  const base = String(next.baseImagePrompt || "").trim();
  const list = [...new Set((Array.isArray(names) ? names : [])
    .map((n) => String(n || "").trim())
    .filter(Boolean))]
    .filter((name) => !base.includes(name));
  if (!list.length) return next;
  const note = `场景固定陈设（属于环境本体，必须画进这张场景图里，不单独出道具图）：${list.join("、")}`;
  // baseImagePrompt 的 schema 上限 800 字：给新加的一句留位，超了从原有内容尾部往前截
  const room = Math.max(60, 800 - note.length - 1);
  const head = base.length > room ? base.slice(0, room) : base;
  next.baseImagePrompt = [head, note].filter(Boolean).join("；");
  return next;
}

function validateProps(data, requiredNames) {
  const list = Array.isArray(data?.props) ? data.props : [];
  const got = new Set(list.map((p) => String(p?.name || "").trim()));
  // 状态变体不算"缺"：围巾/断围巾 合并成一条（断围巾只出现在 states 里），按名字逐字对会把整轮判成失败
  const fold = foldStateVariants(requiredNames);
  const missing = requiredNames.filter(
    (n) => !got.has(n) && !fold.variantToBase.has(String(n || "").trim()),
  );
  if (missing.length) return { ok: false, error: `缺少道具设计：${missing.join("、")}` };
  // 陈设条目只要名字 + 归属场景（它不进道具表、不出单品图，不需要外观锚点）；
  // 真道具必须有 appearanceAnchor，否则下游生图各自为政（同一道具跨段形状/颜色突变）
  const bad = list.find(
    (p) => !isDressingProp(String(p?.name || "").trim(), p) && !String(p?.appearanceAnchor || "").trim(),
  );
  if (bad) return { ok: false, error: `道具「${String(bad.name || "?").slice(0, 20)}」缺 appearanceAnchor` };
  return { ok: true };
}

// 合并：按 allNames 序，人工确认条目原样保留；referenceImageIds/recurring/anchor 程序化刷新。
// 三类名字在这里被剔出去：环境结构类（建筑构件）、场景固定陈设（回写场景卡）、状态变体（并进基准条目）。
export function mergePropEntries(allNames, existingByName, designed, { images, jobProps, job = null }) {
  const designedByName = new Map(designed.map((p) => [String(p?.name || "").trim(), p]));
  // 环境结构类从道具表里清出去（历史数据里已经登记过「卷帘门」「铁丝洞」「铁栅」这类）：
  // 它们归场景卡与转场环境图管，留在道具表里只会被出一张没用的白底单品图。
  const variantOnly = foldStateVariants(allNames);
  const names = (Array.isArray(allNames) ? allNames : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean)
    .filter((name) => !isEnvironmentFeature(name))
    // 场景固定陈设（价目牌/废铁架…）不进道具表——它由场景卡承载，留在表里就会被出单品图（用户实测）
    .filter((name) => !isDressingProp(name, designedByName.get(name) || existingByName.get(name)));
  // 状态变体不另建条：只保留基准名（围巾），变体名（断围巾）并进它的 states。
  // 为什么必须合并：同实体多状态各出一张单品图，两张图之间没有任何视觉关系（用户实测围巾/断围巾）。
  const keptNames = names.filter((name) => {
    const baseName = variantOnly.variantToBase.get(name);
    return !(baseName && names.includes(baseName));
  });
  // 分类判据：跨段出现次数（与缺图清单同口径）。名字全集必须带上"本次待注册名单"——A3 首跑时
  // 注册表还是空的、job.props 也只覆盖一部分，不并进来这批道具会被算成 0 段 → 全判一次性。
  // 没传 job（旧任务/单测）时返回 null，退回下面的旧口径兜底。
  const counts = job ? propSegmentCounts(job, keptNames) : null;
  return keptNames.map((name, i) => {
    const prev = existingByName.get(name);
    const fresh = designedByName.get(name);
    const legacy = jobProps.get(name);
    const base = prev?.humanConfirmed === true ? prev : (fresh || prev || {});
    const refImages = (images || [])
      .filter((img) => img.kind === "prop" && String(img.label || "").trim() === name)
      .map((img) => img.id);
    const count = counts ? (counts.get(name) || 0) : null;
    const legacyRecurring = legacy?.recurring === true || Number(legacy?.segmentCount) >= 2 || prev?.recurring === true;
    const anchor = (count === null ? legacyRecurring : count >= 2) ? PROP_ANCHOR_RECURRING : PROP_ANCHOR_ONE_OFF;
    // 状态差异：模型自己写的 states（权威）∪ 程序折叠出来的变体名（变体条目自己的外观描述当差异说明，
    // 取不到就留空——绝不编造）。
    const states = [];
    const pushState = (stateName, desc) => {
      const clean = String(stateName || "").trim();
      if (!clean || clean === name || states.some((item) => item.name === clean)) return;
      states.push({ name: clean, desc: String(desc || "").trim().slice(0, 200) });
    };
    for (const state of Array.isArray(base.states) ? base.states : []) pushState(state?.name, state?.desc);
    for (const variant of variantOnly.groups.find((group) => group.base === name)?.variants || []) {
      const variantEntry = designedByName.get(variant) || existingByName.get(variant);
      pushState(variant, variantEntry?.appearanceAnchor || variantEntry?.description);
    }
    return {
      id: prev?.id || `PR${String(i + 1).padStart(3, "0")}`,
      name,
      appearanceAnchor: String(base.appearanceAnchor || legacy?.description || "").slice(0, 400),
      trajectory: String(base.trajectory || "").slice(0, 300),
      referenceImageIds: refImages.length ? refImages : (Array.isArray(prev?.referenceImageIds) ? prev.referenceImageIds : []),
      states,
      anchor,
      // 旧字段 recurring 与分类同源（尾帧道具核对/面板仍在读它）：同一条目上两个字段自相矛盾会让人无从判断
      recurring: anchor === PROP_ANCHOR_RECURRING,
      // 交互 / 仅展示（默认 true＝严格，保持旧行为）：仅展示的一次性陈设放宽还原度要求
      interactive: (prev?.humanConfirmed === true ? prev?.interactive : base.interactive) !== false,
      humanConfirmed: prev?.humanConfirmed === true,
    };
  });
}

// 仅展示道具的说明后缀：拼进该道具的生图/视频提示词，让模型和校验都知道"这个可以不要"。
// 用户定稿（2026-09-13）：不需要交互的道具只是一次镜头展示，生成不出来就砍掉，不为它死磕。
export function displayOnlyNote(interactive) {
  return interactive === false
    ? "（仅展示道具：可自由简化、不必严格还原；实在画不出来就不要它，不要为它牺牲人物与构图）"
    : "";
}

// { job, settings, addEvent, persist, signal, rejectFeedback }
// rejectFeedback：被交接验收打回重做时传缺陷清单（拼进 user，要求逐条修正）
export async function runPropsStage({ job, settings, addEvent = null, persist = null, signal = null, rejectFeedback = "" }) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  const allNames = collectPropNames(job);
  if (!allNames.length) return { ok: true, skipped: true, reason: "无道具" };

  const images = job.images || [];
  const jobProps = propsInfoByName(job);
  const existing = normalizeRegistry("propRegistry", job.registries?.propRegistry || {});
  const existingByName = new Map(existing.props.map((p) => [p.name, p]));
  // 返工轮（rejectFeedback 非空）例外：验收门点出的缺陷常常落在"上一版已写好、但写漏/写偏"的条目上，
  // 而"已有锚点+轨迹"就等于设计完成 → 该条目被排除在 toDesign 之外、模型压根没有机会改它 →
  // 交付物逐字节不变 → 门反复报同一条、最后升级投资人停拍（A2 角色注册实测栽在这里）。
  // 因此返工轮把"人工确认过"以外的条目全部重新交模型修订（人工确认条目不可被程序/模型改动）。
  const rework = String(rejectFeedback || "").trim().length > 0;
  const isDesigned = (p) => p?.kind === "dressing"
    // 陈设条目只要有归属场景就算"设计完成"：它没有外观锚点/流转轨迹，按道具判据会每轮白跑一次 LLM
    ? Boolean(String(p?.scene || "").trim())
    : (p?.humanConfirmed === true || (!rework && String(p?.appearanceAnchor || "").trim() && String(p?.trajectory || "").trim()));
  const toDesign = allNames.filter((name) => !isDesigned(existingByName.get(name)));

  let designed = [];
  if (toDesign.length) {
    const result = await runAgent({
      name: "props",
      user: await withBrief(job, "A3", buildUser(job, toDesign, rejectFeedback, existingByName), { stage: "props" }),
      settings,
      registryKind: "propRegistry",
      validate: (data) => validateProps(data, toDesign),
      maxTokens: 8192,
      signal,
      log: (msg) => report("warning", `道具注册重试：${msg}`),
    });
    if (!result.ok) {
      // 用户定稿（2026-09-10）：Agent 失败不再静默降级继续。缺 appearanceAnchor 会让下游
      // 生图各自为政（同一道具跨段形状/颜色突变），且阶段还显示成功——必须停任务报警。
      return { ok: false, error: `道具注册Agent失败：${result.error}` };
    }
    designed = result.data.props;
  }

  const merged = mergePropEntries(allNames, existingByName, designed, { images, jobProps, job });
  await writeRegistry(job, "propRegistry", { props: merged }, { persist });
  // 场景固定陈设回写场景卡（用户 2026-09-15 定稿："陈设类的不进道具表，而是回写进对应场景卡的陈设清单"）。
  // 写进场景卡的 baseImagePrompt：那是场景图生成的唯一输入，写进去才真的被合成进场景图
  // （见 appendSceneDressing 的理由）。靠场景名认名定位，认不到的宁可不写并报出来。
  const dressings = sceneDressingPlans(allNames, designed, existingByName, job);
  let dressingsWritten = 0;
  if (dressings.length) {
    const byScene = new Map();
    for (const plan of dressings) {
      if (!plan.scene) continue;
      byScene.set(plan.scene, [...(byScene.get(plan.scene) || []), plan.name]);
    }
    const sceneRegistry = normalizeRegistry("sceneRegistry", job.registries?.sceneRegistry || {});
    const scenes = sceneRegistry.scenes.map((card) => {
      const cardName = String(card.name || "").trim();
      const names = byScene.get(cardName);
      if (!names) return card;
      dressingsWritten += names.length;
      return appendSceneDressing(card, names);
    });
    if (dressingsWritten) {
      await writeRegistry(job, "sceneRegistry", { scenes }, { persist });
    }
    const homeless = dressings.filter((plan) => !plan.scene).map((plan) => plan.name);
    report(
      dressingsWritten ? "status" : "warning",
      dressingsWritten
        ? `场景固定陈设 ${dressings.length} 件不进道具表，已并入对应场景卡的场景图提示词（${dressingsWritten} 处）${homeless.length ? `；另有归属场景无法确定的：${homeless.join("、")}` : ""}`
        : `场景固定陈设（${dressings.map((plan) => plan.name).join("、")}）未进道具表，但找不到对应场景卡、无法并入场景图——请在场景注册表里补上它们的所属场景`,
    );
  }
  const recurring = merged.filter((p) => p.anchor === PROP_ANCHOR_RECURRING).length;
  report(
    "status",
    `道具注册完成：${merged.length} 件（需锚定 ${recurring} 件、一次性 ${merged.length - recurring} 件；新设计 ${designed.length}，复用 ${merged.length - designed.length}）`,
  );
  return { ok: true, designed: designed.length, kept: merged.length - designed.length, props: merged };
}

// 冒烟测试可见的内部纯函数（不参与运行时逻辑）
export const __testables = {
  collectPropNames,
  mergePropEntries,
  validateProps,
  foldStateVariants,
  isDressingProp,
  sceneNameForDressing,
  sceneDressingPlans,
  appendSceneDressing,
};
