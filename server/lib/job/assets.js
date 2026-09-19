// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import path from "node:path";
import { sceneNameKey } from "../agents/transitions.js";
import { normalizeImageIds } from "../imagePrompts.js";
import { imageNodeCountFor, runImageWorkflow } from "../imageWorkflows.js";
import { parseScreenplay } from "../screenplay.js";
import { addImage } from "../store.js";
import { writeRegistry } from "../registries/store.js";
import { assetAliases, assetAlreadyExists, characterImageStale, isEnvironmentFeature, isSceneDressing, needsPropImage, propAppearance } from "./io.js";
import { bindingsOf, resolveBoundImage } from "./imageBindings.js";
import { withDescribeFacts } from "../imageDescribe.js";
import { composeCharacterImagePrompt, composePropImagePrompt, buildNegativePrompt } from "../imagePromptWriter.js";

// 道具候选（道具注册表为准，job.props 旧口径兜底）：两处缺失清单共用，口径必须一致。
// 只收"需锚定"的道具——优先读注册表里的分类字段（A3 判定落盘，判据见 propSegmentCounts），
// 字段缺失（老任务数据）才退回运行时的跨段频次统计；一次性道具一律不出单品图。
// 导出供冒烟测试：P2 侧的这条分类闸门必须能被单测锁住（A9 侧靠 collectMissingTargets 锁）。
export function propCandidates(job) {
  const list = [];
  const seen = new Set();
  const counts = propSegmentCounts(job);
  const push = (prop) => {
    const name = String(prop?.name || "").trim();
    if (!name || seen.has(name)) return;
    const entry = {
      name,
      appearance: propAppearance(prop),
      segmentCount: counts.get(name) || 0,
      // 带上传注册表里的分类字段：needsPropImage 优先读它，字段缺失才退回 segmentCount 统计
      anchor: String(prop?.anchor || ""),
    };
    if (!needsPropImage(entry, entry.segmentCount)) return;
    seen.add(name);
    list.push(entry);
  };
  for (const prop of job.registries?.propRegistry?.props || []) push(prop);
  for (const prop of job.props || []) push(prop);
  return list;
}

// 无实体角色（只闻其声：神秘声音/电话里的人/广播…）的名字集合：
// 角色注册表 voiceOnly 标记 ∪ 角色表里显式标注 voiceOnly 的条目。
// 这些角色不需要参考图，生图环节一律跳过（否则会为一个"没有身体"的角色画一张角色设定图）。
export function voiceOnlyCharacterNames(job) {
  const out = new Set();
  for (const c of job?.registries?.characterRegistry?.characters || []) {
    const name = String(c?.name || "").trim();
    if (name && c?.voiceOnly === true) out.add(name);
  }
  for (const c of job?.cast || []) {
    const name = String(c?.name || "").trim();
    if (name && c?.voiceOnly === true) out.add(name);
  }
  return out;
}

// 「本片出场人物」名单：**缺失角色图推导的公共判据**（P2 两处推导 + A9 缺图清单共用一份）。
// 为什么必须带上骨架：A8 切段时经常把配角概括成"三个安保"这类群像，分段 characters 里根本没有
// 安保甲/乙/丙 —— 只认分段名单就等于判定"这些人没出场"，他们的参考图永远不出。
// 实测：A9 收出 5 个缺图角色（小女孩、安保甲、安保乙、安保丙、磨刀人乙），其中 4 个栽在这个判据上，
// 结果一张图没生成、位置图只能按文字描述降级出场。
export function appearingCharacterNames(job) {
  const names = new Set();
  const add = (value) => {
    const clean = String(value || "").trim();
    if (clean) names.add(clean);
  };
  for (const segment of job?.segments || []) {
    for (const name of Array.isArray(segment.characters) ? segment.characters : []) add(name);
  }
  for (const chapter of job?.registries?.narrativeSkeleton?.chapters || []) {
    for (const name of Array.isArray(chapter.characters) ? chapter.characters : []) add(name);
  }
  return names;
}

// 群体称谓（"三个安保"/"众人"/"他们"）与泛指角色名（"女主"/"旁白"）：**不是具名角色**，没有形象可言。
// 缺图清单、P2 补图、位置图链路补图三处共用同一份判据——这三处此前各写一份，
// 位置图链路漏了就会出现"给一群安保生成一张角色设定图"这类白烧。
export const GROUP_NAME_RE = /^[一两二三四五六七八九十百\d]+\s*个|^众|^[几多][名个]|们$/;
export const GENERIC_ROLE_RE = /^(女主|女一|女1|男主|男一|男1|主角|主人公|女主公|旁白|画外音)$/;

// 名字是否在名单里：允许「小女孩」↔「女孩」这类包含关系（同一个人被写成了两个名字）。
// 完全相等永远算命中；包含比较要求两边都 ≥2 字 —— 单字名（甲/乙）互相包含会大面积误判。
export function nameAppears(name, names) {
  const target = String(name || "").trim();
  if (!target) return false;
  for (const raw of names || []) {
    const n = String(raw || "").trim();
    if (!n) continue;
    if (n === target) return true;
    if (n.length >= 2 && target.length >= 2 && (n.includes(target) || target.includes(n))) return true;
  }
  return false;
}

// 判道具频次用的「本段文本」：故事正文 / 概要 / 尾帧预描写 / 镜头（描述·动作·表演·提示词）/ 台词。
// 为什么扫这么多字段：道具名常常只出现在某个镜头的动作或尾帧预描写里，只扫 storyText 会把
// 本段确实要摆的道具判成"没出现"——位置图与 A10 就都拿不到它，画面里道具凭空消失。
export function segmentSearchText(segment) {
  return [
    segment?.storyText,
    segment?.summary,
    segment?.tailFramePrediction,
    (segment?.shots || [])
      .map((shot) => [shot?.description, shot?.action, shot?.performance, shot?.prompt].filter(Boolean).join(" "))
      .join(" "),
    (segment?.dialogueLines || []).join(" "),
  ]
    .filter(Boolean)
    .join(" ");
}

// 名字是否出现在一段文本里：沿用 nameAppears 的包含关系认名（两边都 ≥2 字才做包含比较），
// 而不是逐字相等——分段写「锈迹斑斑的价目牌」、道具名写「价目牌」是同一个道具，逐字判会漏；
// 反过来「价目牌」与「价格牌」这种一字之差的另一个名字也不会被混成同一个。
function nameInText(name, text) {
  const clean = String(name || "").trim();
  if (!clean) return false;
  return nameAppears(clean, [String(text || "")]);
}

export function propAppearsInSegment(name, segment) {
  return nameInText(name, segmentSearchText(segment));
}

// 本段要挂参考图的角色名（顺序＝本段出场顺序）：分段的 characters ∪ 角色注册表里被本段文本点名的角色。
// 抽成一份实现是因为有两处必须用**同一份名单**：①resolveSegmentImageRefs 收集角色图；
// ②A13 阶段的超额预警（characterRefOverflowNotice）——两处名单一旦分叉，预警里说"会挤掉谁"
// 和渲染期真正挤掉的人就不是同一批，用户照着预警去改也改不对。
export function segmentCharacterRefNames(segment, registries = {}) {
  const names = (Array.isArray(segment?.characters) ? segment.characters : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  // 本段正文/镜头里点名的角色也算出场（A8 常把配角概括成"三个安保"，只认 characters 名单会漏人）
  for (const entry of registries?.characterRegistry?.characters || []) {
    const name = String(entry?.name || "").trim();
    if (!name || entry.voiceOnly === true) continue;
    if (nameAppears(name, names)) continue;
    if (nameInText(name, segmentSearchText(segment))) names.push(name);
  }
  return names;
}

// 本段需要的**角色形象版本**（多版本定妆图的取用口）：分段/细化把"这一段演的是哪一版形象"
// 写成 segment.characterVariants = { 角色名: 版本名 }（如 { "磨刀人": "受伤后" }）。
// 字段还没有的地方一律返回空串＝"没有版本信息"——此时绑定表里"无版本"的那条会被优先取用
// （见 imageBindings.characterBindingOf），行为与"没有多版本概念"时完全一致，老任务不受影响。
function segmentCharacterVariant(segment, name) {
  const map = segment?.characterVariants;
  if (!map || typeof map !== "object") return "";
  const clean = String(name || "").trim();
  if (!clean) return "";
  for (const [key, value] of Object.entries(map)) {
    const variantName = String(key || "").trim();
    if (variantName === clean || nameAppears(clean, [variantName])) return String(value || "").trim();
  }
  return "";
}

// 每个道具出现在多少个**不同分段**——道具图该不该出的唯一判据（用户 2026-09-15 定稿）。
// 名字全集取道具注册表 ∪ job.props（与缺图候选同一口径），逐段按分段文本认名计数。
// extraNames：A3 首次判定分类时传入"本次待注册名单"——那时注册表里还没有这批道具、job.props 也只
// 覆盖其中一部分，不并进来它们会被算成"0 段"→ 全判一次性 → 一张道具单品图都不出（同类事故实测过：
// 21 个道具全判 false，道具图一张没生成）。认名与计数规则仍然只有这一份实现。
export function propSegmentCounts(job, extraNames = []) {
  const names = new Set();
  for (const prop of job?.registries?.propRegistry?.props || []) {
    const name = String(prop?.name || "").trim();
    if (name) names.add(name);
  }
  for (const prop of job?.props || []) {
    const name = String(prop?.name || "").trim();
    if (name) names.add(name);
  }
  for (const raw of Array.isArray(extraNames) ? extraNames : []) {
    const name = String(raw || "").trim();
    if (name) names.add(name);
  }
  const texts = (job?.segments || []).map((segment) => segmentSearchText(segment));
  const counts = new Map();
  for (const name of names) {
    let count = 0;
    for (const text of texts) {
      if (nameInText(name, text)) count += 1;
    }
    counts.set(name, count);
  }
  return counts;
}

// 该道具在本段里出现在哪、什么状态：取含道具名的那一小句（镜头动作/表演优先，其次原文/概要/尾帧）。
// A10 与位置图都要靠这句把一次性道具"该摆哪就画哪"（它没有单品图可引用，只能靠文字落位）。
export function propPlacementInSegment(name, segment) {
  const sources = [
    ...(segment?.shots || []).map((shot) => [shot?.action, shot?.description, shot?.performance]),
    [segment?.storyText, segment?.summary, segment?.tailFramePrediction],
  ]
    .flat()
    .filter(Boolean)
    .map(String);
  for (const text of sources) {
    const sentence = text
      .split(/[。；;，,！!？?\n]/)
      .map((part) => part.trim())
      .find((part) => nameInText(name, part));
    if (sentence) return sentence.slice(0, 80);
  }
  return "";
}

// 本段的一次性道具清单（只在本段出现 = 跨段出现次数 <2）：它们不出单品图，
// 由 A10 用自然语言写清外形现场生成、由位置图按文字画进该在的位置。
// 外观锚点以道具卡（注册表 appearanceAnchor）为准，注册表没登记的名字退回 job.props 的描述；
// 两处都没有就留空，绝不编造外形。
// state：合并过的状态变体道具（围巾/断围巾）在本段处于哪个状态——A10 必须把状态写进文字，
// 否则视频模型只能照基准图自由发挥（两张图对不上就是这么来的，用户 2026-09-15 实测）。
export function oneOffPropsForSegment(job, segment) {
  const counts = propSegmentCounts(job);
  const byName = new Map();
  const remember = (prop) => {
    const name = String(prop?.name || "").trim();
    if (!name) return;
    const prev = byName.get(name);
    byName.set(name, {
      name,
      // 非空的新值覆盖旧值：job.props 先写（旧口径兜底），注册表后写（道具卡权威）
      appearance: propAppearance(prop) || prev?.appearance || "",
      states: Array.isArray(prop?.states) && prop.states.length ? prop.states : prev?.states || [],
    });
  };
  for (const prop of job?.props || []) remember(prop);
  for (const prop of job?.registries?.propRegistry?.props || []) remember(prop);
  const out = [];
  for (const entry of byName.values()) {
    // 环境结构类不是道具（门/窗/洞口/铁栅/通道…），归场景卡与转场环境图，见 io.js 顶部注释
    if (isEnvironmentFeature(entry.name)) continue;
    // 场景固定陈设也不是道具（价目牌/废铁架…）：它由场景图承载（A3 已回写进场景卡的底图提示词），
    // 再列进一次性道具清单只会让 A10/位置图把它当"现场生成的独立物件"另画一遍（用户 2026-09-15 实测）
    if (isSceneDressing(entry.name)) continue;
    // 反复出现（≥2 段）的道具有单品图，走参考图引用这条老路，不当一次性道具处理
    if ((counts.get(entry.name) || 0) >= 2) continue;
    if (!propAppearsInSegment(entry.name, segment)) continue;
    const state = propStateInSegment({ name: entry.name, states: entry.states }, segment);
    out.push({
      name: entry.name,
      appearance: entry.appearance || "",
      placement: propPlacementInSegment(entry.name, segment),
      state: state ? `${state.name}${state.desc ? `（${state.desc}）` : ""}` : "",
    });
  }
  return out;
}

// 本段该道具处于哪个状态：合并过的状态变体（states）里，名字在本段文本中出现的那个（多个命中取最长的）。
// 用途：同一条道具条目只出一张基准图（外观锚点共享），本段到底演的是哪个状态只能靠文字说清——
// 不写状态，视频模型就会照基准图自由发挥（用户实测"围巾/断围巾两张图压根看不出来任何关系"）。
function propStateInSegment(prop, segment) {
  const states = Array.isArray(prop?.states) ? prop.states : [];
  const baseName = String(prop?.name || "").trim();
  const text = segmentSearchText(segment);
  let hit = null;
  for (const state of states) {
    const name = String(state?.name || "").trim();
    if (!name || name === baseName) continue;
    if (!nameInText(name, text)) continue;
    if (!hit || name.length > hit.name.length) {
      hit = { name, desc: String(state?.desc || "").trim() };
    }
  }
  return hit;
}

// ── 角色参考图的优先级与名额分配 ─────────────────────────────────────
// 用户 2026-09-15 定稿：多角色段"超出可用参考图名额时按「有台词 ＞ 画面主体 ＞ 其他」裁剪并记警告"。
// 为什么必须是这个序：预算（6/9 张）里首帧、场景、道具都要占位，角色图经常挂不满——
// 说话的人挂不上＝长相不像＋口型对不上（观众一眼看出换了人）；画面主体挂不上＝主角变路人；
// 只在 characters 名单里有名字、正文里没戏的人被挤掉，还能由首帧/位置图承载站位，损失最小。
function characterPriorityTier(name, segment) {
  const clean = String(name || "").trim();
  if (!clean) return 3;
  const details = Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : [];
  const speaks = details.some((line) => {
    if (!line) return false;
    // 画外音/旁白不出画：说话的人不在画面里，不该靠"有台词"抢参考图名额
    if (line.voiceover === true || line.mode === "off") return false;
    return nameAppears(clean, [String(line.speaker || "").trim()]);
  });
  if (speaks) return 0;
  // 画面主体：出现在本段正文/概要/尾帧预描写/镜头（描述·动作·表演·提示词）里
  if (nameInText(clean, segmentSearchText(segment))) return 1;
  return 2;
}

// 按优先级排序（同级保持传入顺序＝本段出场顺序）。稳定排序，同一输入结果逐字可复现。
function orderCharactersByPriority(names, segment) {
  return (Array.isArray(names) ? names : [])
    .map((name, index) => ({ name, index, tier: characterPriorityTier(name, segment) }))
    .sort((a, b) => a.tier - b.tier || a.index - b.index)
    .map((item) => item.name);
}

// 名额分配（渲染期组装 refs 时用）：先按优先级决定"谁能活下来"，再按本段出场顺序返回，
// 所以 kept 的**顺序仍是出场顺序**（段与段之间编号规律一致），只有"谁被挤掉"这一步看优先级。
// hasImage(name)：这个角色有没有可用参考图——没图的角色不占名额、也不算"被挤掉"
// （否则警告里会混进"本来就没图"的名字，让人误以为预算才是主因）。
export function chooseCharacterRefs({ names = [], segment = null, slots = 0, hasImage = () => true } = {}) {
  const limit = Math.max(0, Number(slots) || 0);
  const order = Array.isArray(names) ? names : [];
  const withImage = order.filter((name) => hasImage(name));
  const keptNames = new Set(orderCharactersByPriority(withImage, segment).slice(0, limit));
  return {
    kept: order.filter((name) => keptNames.has(name)),
    dropped: withImage.filter((name) => !keptNames.has(name)),
  };
}

// 参考图预算的出厂口径：与 settings.generation.maxRefImages 的出厂值、渲染期
// `Number(job.options.maxRefImages || 9)` 同一份默认值。A13 阶段拿不到任务选项时就按它算，
// 免得预警按一个偏小的预算乱报"超额"。
export const DEFAULT_MAX_REF_IMAGES = 9;

// A13 阶段的多角色参考图超额**预警**（只报不裁，用户 2026-09-15 定稿）。
// 为什么要有它：超额裁剪此前只在渲染期组装 refs 时做（那才是真名额：job.options.maxRefImages
// 减去首帧/位置图/场景/道具占掉的名额），细化阶段完全看不到——用户一直要等到渲染期才发现
// "本段要挂的角色图超了名额"，那时再改分段/角色表的代价已经很高。
// 为什么这里只报不裁：真裁剪必须只在渲染期做**一次**（同一套「有台词 ＞ 画面主体 ＞ 其他」优先级）；
// 两处各裁一次会让段上的清单与渲染期的编号对不上（<Picture N> 直接错位）。
// 判据与渲染期同一套：本段基础参考图清单（resolveSegmentImageRefs 的输出，含场景/角色/道具/过渡图）
// 里非角色图先占位，剩下的名额才按优先级发给角色；发不下的就是会被挤掉的人。
// 返回空串＝没超额（不报警告）；否则返回一句能直接写进任务日志的说明。
export function characterRefOverflowNotice({
  segment,
  registries = {},
  imageIds = [],
  budget = DEFAULT_MAX_REF_IMAGES,
} = {}) {
  const limit = Math.max(1, Number(budget) || DEFAULT_MAX_REF_IMAGES);
  const list = (Array.isArray(imageIds) ? imageIds : [])
    .map((id) => String(id ?? "").trim())
    .filter(Boolean);
  if (list.length <= limit) return "";
  const inList = new Set(list);
  const registryCharacters = registries?.characterRegistry?.characters || [];
  // 有图才算占名额（与渲染期 hasImage 同一口径）：没图的角色既不占名额也不是被预算挤掉的
  const withImage = [];
  const charIds = new Set();
  for (const name of segmentCharacterRefNames(segment, registries)) {
    const entry = registryCharacters.find((item) =>
      nameAppears(name, [String(item?.name || "").trim()]),
    );
    if (!entry || entry.voiceOnly === true) continue;
    const ids = (entry.referenceImageIds || [])
      .map((id) => String(id ?? "").trim())
      .filter((id) => inList.has(id));
    if (!ids.length) continue;
    for (const id of ids) charIds.add(id);
    withImage.push(name);
  }
  const { dropped } = chooseCharacterRefs({
    names: withImage,
    segment,
    slots: Math.max(0, limit - (list.length - charIds.size)),
  });
  if (!dropped.length) return "";
  return `参考图超额预警：本段要挂的参考图 ${list.length} 张 > 预算 ${limit} 张，按「有台词 ＞ 画面主体 ＞ 其他」会挤掉这几位角色的参考图：${dropped.join("、")}；`
    + `为什么现在只预警不裁剪：真裁剪在渲染期组装参考图时才做一次（那一刻才知道首帧/位置图占掉几张），A13 先裁会让清单编号与渲染期对不上；`
    + `建议：精简本段出场角色、拆段，或在设置里调高参考图预算（generation.maxRefImages）`;
}

// ── 参考图清单：从「模型挑」改成「程序推导」─────────────────────────────
// 实测事故（用户原话「越是后面的图引用的越不对」，任务 13b10f2c）：此前 A8 与 A13 R1 的模型
// 要从「可用参考图清单」里自己挑 id 并回传 UUID，逐段统计「重复数 / 库里不存在的 id 数」的结果是：
// 段 1—7 全干净，**假 id 全部出现在第 8 段之后、越往后越密**——第 12/16/22/23/27 段各 1 个、
// 第 29 段 3 个、第 30 段 2 个；第 19 段重复 1 张 + 假 1 张；第 21 段张数涨到 31（正常 3—8），
// 其中重复 8 张、假 id 2 个。假 id 的形状说明这不是随手乱编，而是**照真 UUID 改几个字符**：
// fe03345f-0971-4ae1-8af6-c9a269a5820c 抄自真图 fe26b5ff-1e71-4ae1-8af6-c9a269a5820c。
// 段越靠后可选图越多，模型就从「复制」退化成「凭记忆把整段 UUID 清单重写一遍」，编造、整块重复、
// 引用错位是一起出现的。改措辞治不了这件事本身（治不了"复述长清单"），所以清单改由**程序推导**：
// 这一段涉及哪些场景/角色/道具、链上已经挂了哪些位置图/过渡图，程序看得比模型准，一个字符都不用它回想。
//
// 编号顺序（用户 2026-09-15 定稿）：
//   <Picture 1> = 0.00 秒首帧（接续段＝上一段尾帧；不接续段＝本段合成的首帧位置图），
//   随后 ①场景图（环境）→ ②角色图（按本段出场顺序）→ ③道具图 → ④过渡图。
// 这么排的理由：先"开场是什么状态"（首帧），再"这是哪儿、谁在这儿"（空间与身份的权威参考，每段都有），
// 然后"手里有什么"（道具），最后才是链上后挂的过渡图（P3 排在 A8/A13 之后才生成，放尾部让前面几类
// 的编号在整条流水线里保持稳定，段与段不会因为链的变化互相顶号）。
//
// 首帧为什么**不由本函数产出**：「首帧是"到最后生成视频那一刻"才存在的东西」——
// 接续段的首帧是上一段尾帧（要等上一段视频跑完才存在），不接续段的首帧是本段合成本段首帧位置图
// （P4 排在 A8/A13 之后才合成）。早期就把它固化进段上 imageIds，等于让一个还不存在的 id 先占掉编号、
// 并污染客户端展示；所以本函数返回的"基础清单"里不会有它，首帧由渲染期组装 refs 时插到第 1 位
// （见 scenePromptGenerate.js 的 assembleSceneRefs 与下面的 startFrameRefFirst）。
// 但**P4 真的把它合成出来之后，它会挂进段上的清单**（用户 2026-09-15 定稿「首段的位置图生成之后要"添加上"」，
// 挂接点见 openingFrameHelpers.js 的 attachPositionImageToSegment / bindOpeningPositionImage）：
// 那一刻它就是这一段的既有事实，本函数重算清单时必须**保住它**（见下面 ④），否则一次 A13 重推
// 就会把生成好的首帧从段上抹掉、客户端也跟着看不到。
// 用户说"首帧要么排最后、要么固定第一张"，**取第一张**：首帧就是 continuityHeader/positionHeader
// 文案里"0.00 秒参考"的同一个东西，放第 1 位才和既有硬约束文案一致（`<Picture 1>` 恒为首帧）；
// 放最后会让模型读到的第一张图是场景图而不是开场状态，且与那些文案直接冲突。
//
// imageUsage 与 imageIds 严格一一对应：前端逐图显示用途、渲染期按 usage 前缀判角色重锚定
// （scenePrompt.js 的 `usage.startsWith("角色参考")`），多一个键或少一个键都会让"第 N 张图干什么用"错位。
export function resolveSegmentImageRefs({
  segment,
  segments = [],
  registries = {},
  props = [],
  images = [],
  modelUsage = {},
}) {
  const imageList = Array.isArray(images) ? images : [];
  const imageById = new Map();
  for (const image of imageList) {
    const id = String(image?.id ?? "").trim();
    if (id) imageById.set(id, image);
  }
  // 用 Map 收清单：插入顺序就是编号顺序，键唯一天然完成"保序去重"（模型时代那种整块重复在
  // 程序侧不可能发生——同一张图只会被收进来一次）；值是这张图的默认用途。
  const picked = new Map();
  const add = (rawId, usage) => {
    const id = String(rawId ?? "").trim();
    if (!id || !imageById.has(id) || picked.has(id)) return;
    // 参考图清单里带上这张图的**画面事实**（P-1 图片说明扫描产出，见 imageDescribe.js）：
    // 清单是下游"这张图是什么、拿它干什么"的权威文案（客户端逐图显示、A10 的 <Picture N> 用途），
    // 带上穿着/携带道具/状态/空间光线，与参考图对齐才有依据（用户原话：至少知道角色穿着是什么样子）。
    picked.set(id, withDescribeFacts(imageById.get(id), usage));
  };
  // notices：推导过程中"用户必须知道"的事（哪些地点共用了同一张定场图、哪个地点一张都没挂上）。
  // 为什么要有它：本函数是纯函数、没有任务上下文，不能自己写事件；由调用方（A13 的 onNotice、
  // 重推清单的 refreshSegmentImageRefs）转成任务事件。一个地点的环境参考被静默抹掉是用户报过的
  // 事故（098afd6f：跨 4 个地点的环境段，下环西区全景那张被去重吞掉，画面里没有它的环境参考）。
  const notices = [];

  // 参考图归属绑定表（P0 阶段产出，见 job/imageBindings.js）：场景/角色/道具三类参考图一律**先查它**，
  // 查不到才走下面既有的"场景卡 / 角色注册表 / 道具注册表 / 图名"逻辑——那套名字匹配从此降级为兜底。
  // 为什么必须由模型先定：程序拿名字猜不准（实测「下环西区巷子」配到「下环西区」的正主图），
  // 用户的铁律是"绑定结果与兜底结果冲突时以绑定表为准"。
  const bindings = bindingsOf(registries);
  // 绑定表指着一张**本任务图库里没有**的图：这是必须让人知道的事（静默就等于画面里少一张参考图而没人发现），
  // 但不能因此中断推导——本段仍按既有逻辑兜底，事件里写清该去核对绑定表。
  const bindingMissingNotice = (kindLabel, target, binding) => {
    notices.push(
      `绑定表把${kindLabel}「${target}」绑到图片 ${binding.imageId}，但本任务图库里没有这张图——本段仍按注册表里的参考图兜底，请核对绑定表（参考图面板）`,
    );
  };

  // 场景图与地点的对应关系全部由上面推导：这些 id 的用途**不吃**段上/模型留下的旧文字。
  // 为什么：段上旧用途正是"改前"的错误对应（实测 098afd6f：同一张屋顶全貌图被写成「场景参考：下环西区巷子」，
  // 于是改后它归「下环西区全景」时还顶着旧名字，提示词里这张图到底交代哪个地点就错了）。
  const sceneRefIds = new Set();

  // ① 场景图：本段**镜头里出现过的每个地点各挂一张定场参考**（baseImageId 由 P1 场景图补全回填）。
  // 起幅地点（segment.scene）排第一，段内其余地点按出现顺序跟在后面。
  // 为什么必须覆盖段内地点：A8 允许"一次连续运镜扫过多个地点"合成一段（用户 2026-09-17 定稿），
  // 这种段（以及原有的段内换场）只挂起幅那一张，等于让模型自己编中间与落幅的环境——实测
  // 8f7a474e 的第 3、4 段都是段内换场，却各自只挂了一张场景图。参考图名额够（maxRefImages=9）。
  // 场景名走"去装饰"归一口径认名（sceneNameKey，与转场表同一套实现，吃掉「回忆·出租屋（第3段起）」
  // 这类显示装饰），不另写一套模糊匹配——场景卡是场景图的唯一权威来源。
  const sceneName = String(segment?.scene || "").trim();
  const sceneCards = registries?.sceneRegistry?.scenes || [];
  const cardOfScene = (name) => {
    const key = sceneNameKey(name);
    if (!key) return null;
    const exact = sceneCards.find((card) => sceneNameKey(card?.name) === key);
    if (exact) return exact;
    // 段内换场的地点名常带方位/高度修饰（「上环平台左侧（低云内）」），归一之后仍不等于场景名——
    // 再按包含关系认一次，取名字长度最接近的那张卡（与 matchSceneImage 同一套思路）。
    // 认不到就不挂：宁可少一张，也不把别的地点图塞进来。
    const candidates = sceneCards
      .map((card) => ({ card, cardKey: sceneNameKey(card?.name) }))
      .filter(({ cardKey }) => cardKey && (key.includes(cardKey) || cardKey.includes(key)));
    if (!candidates.length) return null;
    candidates.sort(
      (a, b) => Math.abs(a.cardKey.length - key.length) - Math.abs(b.cardKey.length - key.length),
    );
    return candidates[0].card;
  };
  // 本段经过的全部地点：起幅（segment.scene）排第一，spacesInSegment 其余地点按出现顺序跟在后面，
  // 按归一名去重（同一个地点被写了两遍只算一处）。归一口径与 cardOfScene 一致。
  const places = [];
  const pushPlace = (raw) => {
    const name = String(raw || "").trim();
    if (!name) return;
    const key = sceneNameKey(name);
    if (!key || places.some((place) => place.key === key)) return;
    places.push({ name, key, card: cardOfScene(name) });
  };
  pushPlace(sceneName);
  for (const space of Array.isArray(segment?.spacesInSegment) ? segment.spacesInSegment : []) {
    pushPlace(space);
  }
  // 一个地点自己的场景图，三档：
  //  ① 自己场景卡的定场图（唯一权威来源）；
  //  ② 但卡图若"张冠李戴"——这张图的**图名正好是另一张场景卡的名字**，说明它是那个地点的正主图，
  //     本地点不抢，改按名字从图库里另找自己的那张（实测 098afd6f：「下环西区巷子」的卡指到了
  //     「下环西区」那张屋顶全貌图，两个地点共用一张，于是段内第二个地点
  //     「下环西区全景（屋顶/旧厂区）上空」在按 id 去重时被静默吞掉，画面里没有它的环境参考；
  //     而它自己的那张（图名「巷子」）就在图库里没人用）；
  //  ③ 实在找不到就沿用卡图（共用一张总比没有强），但记进 notices——一个地点的环境参考是"少挂"
  //     还是"跟别人共用"，用户必须能在任务日志里看到，不许静默。
  // 非地点名（「云层过渡」这种过场写法）认不到场景卡就一张都不挂，不白占一个参考图名额。
  const sceneImageOf = (place) => {
    // ⓪ **绑定表优先**：P0 阶段已经判定过"这个地点该用哪张图"，命中就用它——卡上指错、图名匹配错，
    //    都被这一档挡掉（用户口径：兜底结果与绑定结果冲突时以绑定表为准）。
    const bound = resolveBoundImage({ bindings, kind: "scene", target: place.name, images: imageList });
    if (bound.binding && bound.image) return String(bound.image.id);
    if (bound.binding) bindingMissingNotice("地点", place.name, bound.binding);
    const cardId = String(place.card?.baseImageId || "").trim();
    if (!cardId) return "";
    const cardLabel = sceneNameKey(imageById.get(cardId)?.label);
    const ownedByAnotherCard =
      Boolean(cardLabel) &&
      cardLabel !== place.key &&
      sceneCards.some((card) => card !== place.card && sceneNameKey(card?.name) === cardLabel);
    if (!ownedByAnotherCard) return cardId;
    const byName = imageList
      .filter((image) => String(image?.kind || "") === "scene" && String(image?.id || "") !== cardId)
      .map((image) => ({ image, key: sceneNameKey(image?.label) }))
      .filter(({ key }) => key && (key.includes(place.key) || place.key.includes(key)))
      .sort((a, b) => Math.abs(a.key.length - place.key.length) - Math.abs(b.key.length - place.key.length));
    return byName.length ? String(byName[0].image.id) : cardId;
  };
  const placedSceneRefs = [];
  for (const place of places) {
    const id = sceneImageOf(place);
    if (!id) continue;
    const sharedWith = placedSceneRefs.find((ref) => ref.id === id)?.place || null;
    if (sharedWith) {
      notices.push(
        `本段地点「${place.name}」与「${sharedWith.name}」共用同一张场景图（${imageById.get(id)?.label || id}）：`
        + `两处场景卡指向了同一张定场图，请给其中一个地点补一张自己的场景图（否则画面里两处环境长得一模一样）`,
      );
    }
    placedSceneRefs.push({ place, id });
    sceneRefIds.add(id);
    add(id, `场景参考：${place.name}${sharedWith ? "（与其他地点共用同一张定场图）" : ""}`);
  }

  // ② 角色参考图：**按本段出场顺序排**（谁先出场谁在前），认名用 nameAppears 的包含关系
  // （分段写「女孩」、注册表写「小女孩」是同一人），与 A9 缺图清单同一份实现，不另写比对规则。
  // 超额裁剪与警告不在这里做：真正的名额是渲染期的参考图预算（job.options.maxRefImages，6/9 张），
  // 那一刻才知道首帧/场景/道具占掉几张——裁剪规则见下面的 chooseCharacterRefs（有台词 ＞ 画面主体 ＞ 其他），
  // 由 scenePromptGenerate.js 的 assembleSceneRefs 调用；这里保证的是"清单顺序＝出场顺序"。
  // （A13 阶段会先按同一套优先级预警一次，见 characterRefOverflowNotice——只报不裁。）
  // 无实体角色（只闻其声）一律不挂——它没有形象，挂上去等于给一个不存在的人排一个编号。
  // **本段没有角色就一张都不挂**（纯风景展示段：只挂场景图 + 首帧/过渡图，不硬凑角色）；
  // **上一段的人在场但本段文本没提 → 不挂他的角色图**：出场判据只认本段（segment.characters 点名 ∪
  // 本段正文/镜头/台词点名），绝不回头去翻别的段或整片名单（那等于把上一段的人硬塞进这一段）；
  // 他若物理在场，由首帧（上一段尾帧）与位置图承载站位，不需要角色图再占一个编号。
  // 注：A9/P2 的另一半判据 appearingCharacterNames 是**整片级**名单（全部分段 ∪ 骨架节拍），
  // 在本段这一层用不上：本段点名的人必然已在这份整片名单里，而 A8 那一刻本段还没被推进 segments，
  // 拿整片名单当闸门反而会把它自己这一段的人物全判成"没出场"。
  const registryCharacters = registries?.characterRegistry?.characters || [];
  for (const name of segmentCharacterRefNames(segment, registries)) {
    const entry = registryCharacters.find((item) =>
      nameAppears(name, [String(item?.name || "").trim()]),
    );
    if (!entry || entry.voiceOnly === true) continue;
    // **绑定表优先**：模型已在 P0 阶段看过图、逐张定过"这是谁的形象参考"。
    // 有版本要求（多版本定妆图）时优先匹配该段需要的版本；本段没给版本信息时就取"无版本"那条
    // （口径见 imageBindings.characterBindingOf）。查不到绑定才回退注册表的 referenceImageIds。
    const bound = resolveBoundImage({
      bindings,
      kind: "character",
      target: String(entry.name || name),
      variant: segmentCharacterVariant(segment, String(entry.name || name)),
      images: imageList,
    });
    if (bound.binding && bound.image) {
      add(bound.image.id, `角色参考：${String(entry.name || name)}（按参考图归属绑定表）`);
      continue;
    }
    if (bound.binding) bindingMissingNotice("角色", String(entry.name || name), bound.binding);
    for (const id of entry.referenceImageIds || []) {
      add(id, `角色参考：${String(entry.name || name)}`);
    }
  }

  // ③ 道具参考图：只收"需锚定"的道具，闸门用 needsPropImage（与 A9 缺图清单、P2 缺失资产清单
  // 同一判据：注册表 anchor=recurring 优先，字段缺失才退回跨段频次统计；环境结构类与场景固定陈设
  // 一律不出单品图，见 io.js 的两条判据）。oneOff 与只出现在 1 段的道具一律不进清单——它们压根
  // 没有单品图，写进清单只会占掉一个编造出来的编号。**本段没有道具就不挂，不补齐**。
  // 顺序取道具注册表顺序（道具名在文本里没有可靠的先后语义，注册表顺序才是稳定可复现的）。
  // 合并过的状态变体道具（围巾/断围巾）只认合并后的那一条图，用途里写清本段处于哪个状态。
  const propCounts = propSegmentCounts({ segments, registries, props });
  const propEntries = [];
  const seenProp = new Set();
  for (const prop of [
    ...(registries?.propRegistry?.props || []),
    ...(Array.isArray(props) ? props : []),
  ]) {
    const name = String(prop?.name || "").trim();
    if (!name || seenProp.has(name)) continue;
    seenProp.add(name);
    propEntries.push(prop);
  }
  for (const prop of propEntries) {
    const name = String(prop?.name || "").trim();
    if (!needsPropImage(prop, propCounts.get(name) || 0)) continue;
    if (!propAppearsInSegment(name, segment)) continue;
    const state = propStateInSegment(prop, segment);
    // **绑定表优先**：道具图同样以"模型看过图之后的归属"为准，查不到才回退道具注册表的 referenceImageIds。
    const bound = resolveBoundImage({ bindings, kind: "prop", target: name, images: imageList });
    if (bound.binding && bound.image) {
      add(
        bound.image.id,
        state
          ? `道具参考：${name}（本段状态：${state.name}；按参考图归属绑定表）`
          : `道具参考：${name}（按参考图归属绑定表）`,
      );
      continue;
    }
    if (bound.binding) bindingMissingNotice("道具", name, bound.binding);
    for (const id of prop.referenceImageIds || []) {
      add(id, state ? `道具参考：${name}（本段状态：${state.name}）` : `道具参考：${name}`);
    }
  }

  // ④过渡图与**已经挂上的位置图**：只沿用链上/段上已经挂好的 id，本函数不新造。
  // P3 转场过渡图与 P4 位置图都排在 A8/A13 之后才生成（attachBridgeImagesToSegments、
  // openingFrameHelpers 的 attachPositionImageToSegment 直接追加到 segment.imageIds 上），所以重算清单时
  // 唯一要守住的是"别把已经挂上的丢掉"——只看注册表、不看段上现状的话，一次重算就会把它抹掉。
  // 位置图为什么要留住（用户 2026-09-15 定稿「首段的位置图生成之后要"添加上"」）：它是本段 0.00 秒首帧，
  // 生成完成就已经挂进段清单（客户端据此显示、编号基准也据此），而**渲染期仍由 startFrameRefFirst 把它排到
  // 第 1 位＝<Picture 1>**，本函数只保证重算不抹掉它；本函数自身依旧不新造首帧（首帧到底存不存在只有渲染那一刻才知道）。
  for (const rawId of Array.isArray(segment?.imageIds) ? segment.imageIds : []) {
    const id = String(rawId ?? "").trim();
    const image = id ? imageById.get(id) : null;
    if (!image) continue;
    if (image.kind === "transition") {
      add(id, `过渡环境参考：${image.label || "过渡图"}`);
    } else if (image.kind === "position") {
      add(id, `本段开场位置关系参考：${image.label || "位置图"}交代本段 0.00 秒的人物站位、姿势、朝向与空间布局（渲染期固定为 <Picture 1> 首帧）`);
    }
  }

  // 收口：清单再过一遍闸门（保序去重 + 丢掉图片库里不存在的 id），用途字典按**最终清单**逐项生成
  // ——"清单一变，用途字典跟着变"，既不允许多余键也不允许缺失键。模型给的用途文字按 id 匹配保留
  // （它比程序拼的默认句更贴本段用法），匹配不上的（库里没有、或不在本段清单里）自然被丢弃。
  const imageIds = normalizeImageIds([...picked.keys()], imageList);
  const imageUsage = {};
  for (const id of imageIds) {
    const fromModel = sceneRefIds.has(id) ? "" : String(modelUsage?.[id] ?? "").trim();
    imageUsage[id] = fromModel || picked.get(id);
  }
  return { imageIds, imageUsage, notices };
}

// 渲染期编号定稿（唯一一处）：把 0.00 秒首帧挪到第 1 位＝<Picture 1>，其余参考图保持基础清单的
// 相对顺序（场景 → 角色 → 道具 → 过渡图）。
// 为什么只能在渲染这一刻做：「首帧是"到最后生成视频那一刻"才存在的东西"」——接续段的首帧是上一段
// 尾帧（上一段视频跑完才有），不接续段的首帧是本段合成的首帧位置图（P4 在 A8/A13 之后才合成）。
// 所以它不写进段上的基础清单（见 resolveSegmentImageRefs 顶部说明），只在这里补上第 1 位。
// 用户 2026-09-15 定稿："首帧要么排最后、要么固定第一张"，取第一张（理由同上）。
export function startFrameRefFirst(refs, startFrameId) {
  const list = Array.isArray(refs) ? refs : [];
  const id = String(startFrameId || "").trim();
  const index = id ? list.findIndex((ref) => String(ref?.id || "") === id) : -1;
  if (index <= 0) return list;
  const frame = list[index];
  return [frame, ...list.slice(0, index), ...list.slice(index + 1)];
}

// A13 结束时**每一段都必须有**参考图清单（用户 2026-09-16 报障）。
// 为什么需要这个收口：A8 按定稿**清空** imageIds（"A8 只分段、不挂参考图"），清单由 A13 重推；
// 而 A13 的 enrichModeOf 对每一段判 full/refine/skip，**只有 full 那条路会重推清单**——
// 实测本片 23 段里 22 段判 skip（A8「导演剧本模式」自带 shots 骨架）→ 这 22 段从 A8 起就没有清单，
// 到渲染都还是空的（段上只剩 P3 过渡图 / P4 位置图后来挂上去的那一张）：客户端上就是
// "第 4 段参考图一张都没有""第 9 段之后每段只有一张转场图、连本段场景图都没有"
// （用户原话："参考图选择可不太对吧……参考图一张都没有？"）。
// 所以清单不能只挂在"这一轮真的动了哪几段"上：跑完 A13 统一按段重推一遍（纯程序、不调 LLM、
// 幂等），跳过细化的段也不例外。重推不新造 id，只按本段场景卡/出场角色/道具/已挂的过渡图与位置图
// 组装（见 resolveSegmentImageRefs），所以对已经是正确清单的段是零变化。
export function refreshSegmentImageRefs({ segments = [], registries = {}, props = [], images = [], onNotice = null } = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const changed = [];
  list.forEach((segment, index) => {
    if (!segment || typeof segment !== "object") return;
    const refs = resolveSegmentImageRefs({
      segment,
      segments: list,
      registries,
      props,
      images,
      // 模型写的用途说明按 id 匹配保留（认不下来的一律丢弃），与 A13 那条路同一口径
      modelUsage: segment.imageUsage,
    });
    // 场景图推导出的"必须让用户知道"的事（两处地点共用一张定场图…）转成任务事件——
    // 重推清单是收口动作，出问题只写 console 等于静默（用户报过的"环境参考被漏掉"就是这么藏的）。
    if (typeof onNotice === "function") {
      for (const note of refs.notices || []) onNotice(`第 ${index + 1} 段 ${segment.title || ""}｜${note}`);
    }
    const before = (Array.isArray(segment.imageIds) ? segment.imageIds : [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean)
      .join(",");
    if (before === refs.imageIds.join(",")) return;
    segment.imageIds = refs.imageIds;
    segment.imageUsage = refs.imageUsage;
    changed.push(index + 1);
  });
  return changed;
}

export const assetsMethods = {
  async resolveJobCast(job) {
    if (Array.isArray(job.cast) && job.cast.length) return job.cast;
    if (!job.story) return [];
    const screenplaySegments = (job.segments || []).some(
      (segment) => segment && (Array.isArray(segment.screenplayShots) || segment.dialogueManual === true),
    );
    if (!screenplaySegments) return [];
    try {
      const parsed = parseScreenplay(job.story, { duration: job.options?.defaultDuration });
      job.cast = (parsed.cast || []).map((character) => ({
        name: character.name,
        gender: character.gender || "",
        age: character.age || "",
        appearance: character.appearance || "",
        voiceOnly: Boolean(character.voiceOnly),
      }));
      return job.cast;
    } catch {
      return [];
    }
  }
,
  // 第三期 3.1：从各段 imagePrompts 的 prop 项推导道具清单，落 job.props 持久化。
  // 出现 ≥2 段的记 recurring=true（反复出现＝需要锚定图保持一致性）；单段一次性道具不强制。
  // 已有非空 job.props 时不覆盖（保留历史推导/后续手工扩展）。
  buildPropsFromSegments(job) {
    if (Array.isArray(job.props) && job.props.length) return job.props;
    const byName = new Map();
    for (const segment of job.segments || []) {
      for (const item of segment.imagePrompts || []) {
        if (item.type !== "prop") continue;
        const clean = String(item.name || "").trim();
        if (!clean) continue;
        if (!byName.has(clean)) byName.set(clean, { name: clean, description: "", segmentCount: 0 });
        const entry = byName.get(clean);
        entry.segmentCount += 1;
        if (!entry.description && item.prompt) entry.description = String(item.prompt).slice(0, 200);
      }
    }
    const props = [...byName.values()].map((entry) => ({ ...entry, recurring: entry.segmentCount >= 2 }));
    if (props.length) {
      job.props = props;
      this.addEvent(job, "status", `识别到 ${props.length} 个关键道具（${props.filter((p) => p.recurring).length} 个反复出现），可在参考图面板查看并生成锚定图`);
    }
    return props;
  }
,
  // 计算"外貌已变、旧图应作废（不再注入参考）"的角色图 id 集合。
  // 供参考图注入（generateScenePrompt）与缺失清单（missingAssetsFor）共用同一口径。
  async staleCharacterImageIds(job) {
    const images = job.images || [];
    if (!images.some((image) => image.kind === "character" && image.appearanceSnapshot)) {
      return new Set();
    }
    const cast = await this.resolveJobCast(job);
    const castByName = new Map((cast || []).map((c) => [String(c.name || "").trim(), c]));
    const stale = new Set();
    for (const image of images) {
      if (characterImageStale(image, castByName)) stale.add(image.id);
    }
    return stale;
  }
,
  // 单条资产生成（批量 ensureMissingAssets 与 POST /generate-asset 共用，避免两处漂移）。
  // item: {type:"character"|"scene"|"prop", name, prompt, ...}；overridePrompt 优先于 item.prompt。
  async generateAssetFor(job, item, { overridePrompt = "" } = {}) {
    const kindLabel = item.type === "character" ? "角色" : item.type === "prop" ? "道具" : "场景";
    this.addEvent(job, "asset_generating", `正在生成${kindLabel}：${item.name}`);
    // 场景与道具的**收尾硬约束**（角色为空串：角色设定图本身就要画人，不能套"环境图"的规矩）。
    // 场景：用户 2026-09-18 定稿——**人群是环境的一部分**，要照常画进去（没人的空场底图会让下游
    // 把场景理解抽象）；只禁止畸形与"占满画面/遮挡结构"。道具：白底单品图，仍旧不许有人与手。
    const kindConstraint =
      item.type === "scene"
        ? " 场景硬约束：人群是环境的一部分，按剧情来、不是必须有人——剧情里这个场景本来有的人（路人、群众、店内客人、街边摊贩这类）照常画进去，别为了画面干净抹掉；本来没人的场景（深夜空巷、封闭密室、无人管道）保持没人，不要硬塞。若有人群：中远景、自然分布、不摆拍、不给面部特写、不占满画面、不遮挡空间结构与主要家具。禁止：残缺肢体、无主躯体、漂浮人影、躺卧轮廓、假人模特这类畸形。"
        : item.type === "prop"
          ? " 纯道具单品硬约束：白底单品设定图，画面中只有该道具本体，不得出现人物、手、环境背景；多角度（正面/侧面/细节）。"
          : "";
    // 第二期提示词优先级：显式 overridePrompt > 已有同资产图的 promptOverride > 系统自动拼装
    let imageOverride = "";
    if (!overridePrompt) {
      for (const image of job.images || []) {
        if (image.kind === item.type && String(image.label || "").trim() === String(item.name || "").trim() && image.promptOverride) {
          imageOverride = String(image.promptOverride);
          break;
        }
      }
    }
    const effectivePrompt = String(overridePrompt || imageOverride || item.prompt || "");
    // 提示词由**我们自己拼**（Krea2 句式 + 风格总类锚点 + 硬约束），不让生图工作流里的
    // 外部 LLM 改写——实测它会把"雾港街道"扩写成"19 世纪码头＋木头船"。
    // 角色参考图必须出**四视图**（固定开头句逐字照抄原工作流模板），道具出白底单品图。
    const bible = job.registries?.visualBible || {};
    const finalPrompt =
      item.type === "character"
        ? composeCharacterImagePrompt({ basePrompt: effectivePrompt, bible, characterName: item.name }) + kindConstraint
        : item.type === "prop"
          ? composePropImagePrompt({ basePrompt: effectivePrompt, bible, propName: item.name }) + kindConstraint
          : effectivePrompt + kindConstraint;
    const result = await runImageWorkflow({
      type: item.type === "prop" ? "scene" : item.type,
      prompt: finalPrompt,
      // 负面词：合规红线（血肉残肢等画得出来也过不了审的）＋ 风格总类反向词 ＋ 风格禁区
      negative: buildNegativePrompt(bible),
      settings: job.settings,
      label: item.name,
    });
    // 外貌快照（角色）：入库时记下生成当时的 cast 外貌，之后 cast 变了旧图自动作废不注入
    const extra = { promptUsed: finalPrompt };
    if (item.type === "character") {
      const cast = await this.resolveJobCast(job);
      const castInfo = (cast || []).find((c) => String(c.name || "").trim() === String(item.name || "").trim());
      if (castInfo?.appearance) extra.appearanceSnapshot = String(castInfo.appearance);
    }
    const image = await addImage({
      filePath: result.path,
      originalName: `${item.type}_${Date.now()}.png`,
      label: item.name,
      kind: item.type === "prop" ? "prop" : item.type,
      source: "generated",
      extra,
    });
    job.images = [...(job.images || []), image];
    // 角色图**生成完就绑定注册表**（用户 2026-09-16 定稿）。
    // 为什么必须在这一刻绑：参考图清单只认注册表的 referenceImageIds（resolveSegmentImageRefs），
    // 而 P2 出图排在 A2 之后——此前只有 A2 那一趟会绑定，P2 之后新生成的图一直到渲染都进不了
    // 任何一段的清单（实测「拾荒老人」08:59 生成完，全片 23 段没有一段引用它，等于白生成）。
    // 双写铁律：走 writeRegistry（注册表文件 + 任务快照），只改 job.registries 会被
    // 下次 syncRegistriesFromDisk 用文件覆盖回来。
    if (item.type === "character") {
      const entry = (job.registries?.characterRegistry?.characters || []).find(
        (c) =>
          c?.voiceOnly !== true &&
          (String(c?.name || "").trim() === String(item.name || "").trim() ||
            nameAppears(item.name, [String(c?.name || "").trim()])),
      );
      const ids = Array.isArray(entry?.referenceImageIds) ? entry.referenceImageIds.map(String) : null;
      if (entry && ids && !ids.includes(String(image.id))) {
        entry.referenceImageIds = [...ids, image.id];
        await writeRegistry(job, "characterRegistry", job.registries.characterRegistry, {
          persist: (target) => this.schedulePersist?.(target),
        });
      }
    }
    for (const segment of job.segments || []) {
      for (const prompt of segment.imagePrompts || []) {
        if (prompt.type === item.type && prompt.name === item.name) {
          prompt.needsGeneration = false;
          prompt.generatedAsset = { id: image.id, label: image.label };
        }
      }
    }
    this.addEvent(job, "asset_generated", `${item.name} 已生成并加入参考图`, {
      image,
      segmentTitle: item.segmentTitle || "",
    });
    return image;
  }
,
  // 缺失资产清单（GET /missing-assets 用）：与 ensureMissingAssets 完全同口径的推导，
  // 每次现算不落库；外貌已变（旧图全部作废）的角色也计入缺失，提示用户重新生成。
  async missingAssetsFor(job) {
    const segments = job.segments || [];
    const staleIds = await this.staleCharacterImageIds(job);
    const liveImages = (job.images || []).filter((image) => !staleIds.has(image.id));
    const missing = [];
    const seen = new Set();
    const cast = await this.resolveJobCast(job);
    const castByName = new Map((cast || []).map((c) => [String(c.name || "").trim(), c]));
    const voiceOnlyNames = voiceOnlyCharacterNames(job);
    // 道具必须按跨段频次筛：一次性道具（只出现在本段）不出单品图，也就不该进缺图清单
    // ——否则前端会一直提示缺图、P2 还会反复失败重试一张根本不该存在的图。
    const propCounts = propSegmentCounts(job);
    const groupRe = GROUP_NAME_RE;
    const genericRe = GENERIC_ROLE_RE;
    for (const segment of segments) {
      for (const item of segment.imagePrompts || []) {
        const missingType =
          item.type === "character" || item.type === "scene" || item.type === "prop";
        if (item.needsGeneration !== true || !missingType) continue;
        const key = `${item.type}:${item.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (assetAlreadyExists(item, liveImages)) continue;
        // 道具走统一判据（只有跨 ≥2 段反复出现的道具才出单品图）
        if (item.type === "prop" && !needsPropImage(item, propCounts.get(String(item.name || "").trim()) || 0)) continue;
        const cleanName = String(item.name || "").trim();
        // 无实体角色（只闻其声）没有形象，不进缺失清单
        if (item.type === "character" && (voiceOnlyNames.has(cleanName) || groupRe.test(cleanName) || genericRe.test(cleanName))) continue;
        missing.push({ name: cleanName, kind: item.type, appearance: "", suggestedPrompt: String(item.prompt || "") });
      }
    }
    // cast 兜底推导（与 ensureMissingAssets 一致）：极简管线 imagePrompts 为空时也能看到缺图角色
    if (cast.length) {
      const appearing = appearingCharacterNames(job);
      const appearCount = new Map();
      for (const segment of segments) {
        for (const name of Array.isArray(segment.characters) ? segment.characters : []) {
          const clean = String(name || "").trim();
          if (!clean) continue;
          appearCount.set(clean, (appearCount.get(clean) || 0) + 1);
        }
      }
      for (const castInfo of cast) {
        const clean = String(castInfo.name || "").trim();
        // 出场判据：分段出场人物 ∪ 骨架出场人物，且允许「小女孩」↔「女孩」这类包含关系
        if (!clean || !nameAppears(clean, appearing)) continue;
        if (castInfo.voiceOnly) continue;
        if (groupRe.test(clean) || genericRe.test(clean)) continue;
        const key = `character:${clean}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (assetAlreadyExists({ type: "character", name: clean }, liveImages)) continue;
        const details = [castInfo.gender, castInfo.age, castInfo.appearance].filter(Boolean).join("，");
        missing.push({
          name: clean,
          kind: "character",
          appearance: String(castInfo.appearance || ""),
          appearancesStale: staleIds.size > 0,
          segmentCount: appearCount.get(clean) || 0,
          suggestedPrompt: details
            ? `${clean}（${details}）正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例、表情、光线清晰，严格按上述年龄与外貌特征，16:9 写实风格，适合作为视频参考图。`
            : `${clean} 正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例清晰，16:9 写实风格，适合作为视频参考图。`,
        });
      }
    }
    // 道具：注册表为准（只收跨 ≥2 段反复出现的道具），job.props 旧口径兜底
    for (const prop of propCandidates(job)) {
      const key = `prop:${prop.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (assetAlreadyExists({ type: "prop", name: prop.name }, liveImages)) continue;
      missing.push({
        name: prop.name,
        kind: "prop",
        appearance: prop.appearance,
        suggestedPrompt: `${prop.name}：${prop.appearance.slice(0, 200)}。白底单品道具设定图，正面/侧面/细节多角度，材质、颜色、形状、磨损痕迹清晰，16:9 写实风格，画面中不得出现人物。`,
      });
    }
    return { missing, castByName: [...castByName.keys()] };
  }
,
  // 单条资产生成（POST /api/jobs/:id/generate-asset 用）：异步跑，立即返回。
  // 进度与结果通过事件流广播（asset_generating / asset_generated / warning）。
  generateAssetAsync(id, { name, kind, prompt = "" }) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    const cleanName = String(name || "").trim();
    if (!cleanName) throw new Error("缺少资产名称");
    const type = kind === "scene" ? "scene" : kind === "prop" ? "prop" : "character";
    const item = { type, name: cleanName, prompt: String(prompt || ""), segmentTitle: "" };
    const overrideKey = `${type}:${cleanName}`;
    const override = String(job.assetPromptOverrides?.[overrideKey] || "");
    this.schedulePersist(job);
    (async () => {
      try {
        await this.generateAssetFor(job, item, { overridePrompt: prompt || override });
        if (prompt && job.assetPromptOverrides) delete job.assetPromptOverrides[overrideKey];
        await this.persistJob(job).catch(() => {});
      } catch (error) {
        this.addEvent(job, "error", `资产「${cleanName}」生成失败：${error.message}`);
        await this.persistJob(job).catch(() => {});
      }
    })();
    return { ok: true, name: cleanName, kind: type };
  }
,
  async ensureMissingAssets(job, segments) {
    const missing = [];
    const seen = new Set();
    const cast = await this.resolveJobCast(job);
    const castByName = new Map((cast || []).map((c) => [String(c.name || "").trim(), c]));
    const voiceOnlyNames = voiceOnlyCharacterNames(job);
    // 外貌已变的旧角色图视为"不存在"，触发重新生成（用户定稿：不自动沿用旧造型）
    const staleIds = await this.staleCharacterImageIds(job);
    const liveImages = (job.images || []).filter((image) => !staleIds.has(image.id));
    if (staleIds.size) {
      this.addEvent(
        job,
        "warning",
        `${staleIds.size} 张角色参考图的外貌与当前角色简表不符，已作废并将重新生成`,
      );
    }
    const groupRe = GROUP_NAME_RE;
    const genericRe = GENERIC_ROLE_RE;
    // 道具按跨段频次筛（与 missingAssetsFor 同一判据）：一次性道具不出单品图，不该被生成
    const propCounts = propSegmentCounts(job);
    for (const segment of segments || []) {
      for (const item of segment.imagePrompts || []) {
        const wantedType =
          item.type === "character" || item.type === "scene" || item.type === "prop";
        if (item.needsGeneration !== true || !wantedType) {
          continue;
        }
        const key = `${item.type}:${item.name}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (assetAlreadyExists(item, liveImages)) {
          item.needsGeneration = false;
          continue;
        }
        // 道具走统一判据（只有跨 ≥2 段反复出现的道具才出单品图）
        if (item.type === "prop" && !needsPropImage(item, propCounts.get(String(item.name || "").trim()) || 0)) continue;
        if (item.type === "character") {
          const cleanName = String(item.name || "").trim();
          if (voiceOnlyNames.has(cleanName)) {
            // 无实体角色（只闻其声）没有形象，不出参考图
            item.needsGeneration = false;
            continue;
          }
          if (groupRe.test(cleanName) || genericRe.test(cleanName)) {
            item.needsGeneration = false;
            this.addEvent(
              job,
              "warning",
              `跳过「${cleanName}」形象图生成：这是群体/泛指称谓，不是具体角色（具体角色请在剧本角色简表里定义）`,
            );
            continue;
          }
          const castInfo = castByName.get(cleanName);
          if (castInfo && String(item.prompt || "").length < 150 && castInfo.appearance) {
            const details = [
              castInfo.gender,
              castInfo.age,
              castInfo.appearance,
            ].filter(Boolean).join("，");
            item.prompt = `${cleanName}（${details}）正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例、表情、光线清晰，严格按上述年龄与外貌特征，16:9 写实风格，适合作为视频参考图。`;
          }
        }
        missing.push({ ...item, segmentTitle: segment.title || "" });
      }
    }
    // 兜底（minimal 管线跳过导演细化时 imagePrompts 为空）：从角色简表 cast 与各段出场人物推导缺失的角色图。
    // 此前"自动生成缺失角色"只认 imagePrompts，一旦走极简管线就整体哑火，位置图合成因绑不到人而静默跳过。
    if (cast.length) {
      // 出场判据＝分段出场人物 ∪ 骨架出场人物，并按包含关系认名（见 appearingCharacterNames 注释）
      const appearing = appearingCharacterNames(job);
      let fallbackAdded = 0;
      for (const castInfo of cast) {
        const clean = String(castInfo.name || "").trim();
        if (!clean || !nameAppears(clean, appearing)) continue;
        if (castInfo.voiceOnly) continue;
        if (groupRe.test(clean) || genericRe.test(clean)) continue;
        const key = `character:${clean}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (assetAlreadyExists({ type: "character", name: clean }, liveImages)) continue;
        const details = [castInfo.gender, castInfo.age, castInfo.appearance].filter(Boolean).join("，");
        missing.push({
          type: "character",
          name: clean,
          prompt: details
            ? `${clean}（${details}）正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例、表情、光线清晰，严格按上述年龄与外貌特征，16:9 写实风格，适合作为视频参考图。`
            : `${clean} 正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例清晰，16:9 写实风格，适合作为视频参考图。`,
          needsGeneration: true,
          segmentTitle: "",
        });
        fallbackAdded += 1;
      }
      if (fallbackAdded) {
        this.addEvent(
          job,
          "asset_generating",
          `按角色简表与出场人物核对：${fallbackAdded} 个角色缺少参考图，将自动生成`,
        );
      }
    }
    // 道具兜底：A9 的缺图清单有条数上限（12 条，角色优先），排在后面的道具拿不到 A9 提示词，
    // 直接按道具注册表的外观锚点补上，保证反复出现的道具（≥2 段的锚定道具）都有图而不是被上限截断。
    let propFallbackAdded = 0;
    for (const prop of propCandidates(job)) {
      const key = `prop:${prop.name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      if (assetAlreadyExists({ type: "prop", name: prop.name }, liveImages)) continue;
      missing.push({
        type: "prop",
        name: prop.name,
        prompt: `${prop.name}：${prop.appearance.slice(0, 200)}。白底单品道具设定图，正面/侧面/细节多角度，材质、颜色、形状、磨损痕迹清晰，16:9 写实风格，画面中不得出现人物。`,
        needsGeneration: true,
        segmentTitle: "",
      });
      propFallbackAdded += 1;
    }
    if (propFallbackAdded) {
      this.addEvent(
        job,
        "asset_generating",
        `按道具注册表核对：${propFallbackAdded} 个道具缺少参考图，将自动生成`,
      );
    }
    if (!missing.length) return;
    const nodeCount = Math.max(1, imageNodeCountFor(job.settings, "scene"));
    this.addEvent(
      job,
      "asset_generating",
      `检测到 ${missing.length} 个缺失角色/场景/道具，开始生成（${nodeCount > 1 ? `${nodeCount} 台图片机并行` : "单机串行"}）…`,
      { count: missing.length, parallel: nodeCount },
    );
    const pendingItems = [...missing];
    const generateOne = async (item) => {
      try {
        // 第二期：用户自定义提示词优先（job.assetPromptOverrides 暂存，随图入库消费）
        const override = String(job.assetPromptOverrides?.[`${item.type}:${item.name}`] || "");
        await this.generateAssetFor(job, item, { overridePrompt: override });
        if (override && job.assetPromptOverrides) {
          delete job.assetPromptOverrides[`${item.type}:${item.name}`];
        }
      } catch (error) {
        const kindLabel = item.type === "character" ? "角色" : "场景";
        this.addEvent(
          job,
          "warning",
          `${kindLabel}「${item.name}」生成失败，继续使用现有参考图：${error.message}`,
        );
      }
    };
    const workers = Array.from({ length: Math.min(nodeCount, missing.length) }, async () => {
      while (!job.cancelled && pendingItems.length) {
        await generateOne(pendingItems.shift());
      }
    });
    await Promise.all(workers);
  }
,
  // 「缺必要素材就先去合成必要素材」（用户 2026-09-15 定稿）：位置图链路发现出场人物没有角色参考图时，
  // **既不许硬停等人补图，也绝不许降级按文字描述把人画进画面**——用户原话：
  // 「缺少必要素材不他妈应该是去合成必要素材吗？默认降级是怎么回事」。人补图本来就是程序该干的事。
  // 出口只有一个：能生成的先由程序生成；生成不出来就如实回报，由调用方停任务把话说清楚。
  // 什么算"生成不出来"——判据与缺图清单/P2 完全同口径（voiceOnly＝只闻其声没有身体、群体称谓、
  // 泛指角色名）：这些"名字"本来就不是具名角色，是上游人物列表的误判（把整句台词、"三个安保"当人名），
  // 靠生图解决不了，只能人来改——所以这一类要报出来，而且不能拿它去跟渲染节点较劲。
  async ensureCharacterRefImagesFor(job, names) {
    const wanted = [...new Set((names || []).map((value) => String(value || "").trim()).filter(Boolean))];
    const voiceOnlyNames = voiceOnlyCharacterNames(job);
    const hasRef = (name) => assetAlreadyExists({ type: "character", name }, job.images || []);
    const unnameable = [];
    const toGenerate = [];
    for (const name of wanted) {
      if (voiceOnlyNames.has(name) || GROUP_NAME_RE.test(name) || GENERIC_ROLE_RE.test(name)) {
        unnameable.push(name);
        continue;
      }
      if (hasRef(name)) continue;
      toGenerate.push(name);
    }
    const generated = [];
    if (toGenerate.length) {
      const cast = await this.resolveJobCast(job);
      const castByName = new Map((cast || []).map((entry) => [String(entry.name || "").trim(), entry]));
      this.addEvent(
        job,
        "asset_generating",
        `位置图发现 ${toGenerate.length} 位出场人物没有角色参考图（${toGenerate.join("、")}）：先补生成这几张角色图再继续合成位置图（缺素材就合成素材，不硬停也不降级）…`,
      );
      for (const name of toGenerate) {
        const castInfo =
          castByName.get(name) ||
          assetAliases(name)
            .map((alias) => castByName.get(alias))
            .find(Boolean) ||
          null;
        const details = [castInfo?.gender, castInfo?.age, castInfo?.appearance].filter(Boolean).join("，");
        const prompt = details
          ? `${name}（${details}）正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例、表情、光线清晰，严格按上述年龄与外貌特征，16:9 写实风格，适合作为视频参考图。`
          : `${name} 正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例清晰，16:9 写实风格，适合作为视频参考图。`;
        try {
          await this.generateAssetFor(job, { type: "character", name, prompt, segmentTitle: "" });
          generated.push(name);
        } catch (error) {
          this.addEvent(
            job,
            "warning",
            `补生成角色「${name}」的参考图失败：${String(error?.message || error).slice(0, 200)}`,
          );
        }
      }
    }
    return {
      generated,
      unnameable,
      // 仍没图的（生成失败、或图库对不上号）：调用方拿它决定是继续绑定还是停任务
      stillMissing: wanted.filter((name) => !hasRef(name)),
    };
  }
,
  // 补生成 + 重扫图库的合一收口：位置图链路两处（开场 / 链首）都要"补完再按新图库重算绑定"，
  // 分开写容易一处忘了重扫，拿着补图前的旧数组去判"还是没人"，白停一次。
  async refillCharacterRefImages(job, names) {
    const report = await this.ensureCharacterRefImagesFor(job, names);
    return { ...report, characterImages: (job.images || []).filter((image) => image.kind === "character") };
  }
};
