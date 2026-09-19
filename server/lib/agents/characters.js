// A2 角色注册Agent（期6）：为每个出场角色产出角色卡（characterRegistry）。
// 名字来源：叙事骨架各节拍 characters ∪ 角色简表 cast（用户导入/剧本解析=权威外貌设定）。
// 分工纪律：LLM 只写「外貌锚点/服装/体态」三件事；voiceAssetId 与 referenceImageIds
// 一律程序化填充（声线匹配沿用 A7 的精确/唯一前缀算法，参考图按图片库 label 对齐），
// 绝不让 LLM 自选——依赖 LLM 自选声线曾导致两男声错配 bug。
// 合并策略：已 humanConfirmed 的条目原样保留；缺外貌的条目才交 LLM 补设计。
// 失败降级：LLM 失败时回退 cast 雏形（有外貌用外貌，没有留空），不弄挂任务。
import { listAudioAssets } from "../audioStore.js";
import { collectCastNames, isGenericCharacterName, isVoiceLabelName } from "../job/dialogue.js";
import { characterImageMatchesLabel } from "../job/io.js";
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { normalizeRegistry } from "../registries/schema.js";
import { withBrief } from "../job/teamDialogue.js";
import { runAgent } from "./base.js";
import { visualBibleBlock } from "../visualBible.js";
import { matchVoiceAsset } from "./sound.js";

const STORY_CAP = 8000;

// 纯群体泛称（旁人/路人/群众…）：既不是实体角色也不是"某个神秘声音"，不注册
const CROWD_LABEL_RE = /^(旁人|路人|群众|众人|大家|观众|所有人|对方)$/;

// 无实体角色（只闻其声）：有名有姓地说话、但人在画面外——「神秘声音」「电话里的男人」
// 「广播女声」等。它们**必须**注册（台词归属与声线要挂在一个角色上，否则每段自由配音，
// 曾把「神秘人」配成女声），但不出参考图、不进位置图（voiceOnly 标记下游跳过）。
export function collectVoiceOnlyNames(job) {
  const out = new Set();
  for (const segment of job.segments || []) {
    for (const line of segment?.dialogueDetails || []) {
      const speaker = String(line?.speaker || "").trim();
      if (!speaker || CROWD_LABEL_RE.test(speaker)) continue;
      if (isVoiceLabelName(speaker)) out.add(speaker);
    }
  }
  // 角色表里显式标注「仅声音出场」的，或名字本身就是「只闻其声」标签（神秘声音/电话/广播…）的
  for (const c of job.cast || []) {
    const name = String(c?.name || "").trim();
    if (!name || CROWD_LABEL_RE.test(name)) continue;
    if (c?.voiceOnly === true || isVoiceLabelName(name)) out.add(name);
  }
  return out;
}

// 骨架节拍 + cast 汇总角色名（按首次出现序）
// 别名 → 正名：castParse 读用户角色表时**已经**给出每个角色的 aliases（如 宗馨薇 ← 馨薇），
// 但此前下游只按 name 建索引、从不读 aliases，导致同一角色被拆成多条、各生成一张参考图（形象漂移）。
// 正名优先：别名不得把另一个正名吞掉。
export function buildAliasIndex(job) {
  const canonical = new Set();
  const aliasToCanonical = new Map();
  for (const c of job.cast || []) {
    const name = String(c?.name || "").trim();
    if (!name) continue;
    canonical.add(name);
    for (const a of Array.isArray(c?.aliases) ? c.aliases : []) {
      const alias = String(a || "").trim();
      if (alias && alias !== name && !aliasToCanonical.has(alias)) aliasToCanonical.set(alias, name);
    }
  }
  for (const name of canonical) aliasToCanonical.delete(name);
  return aliasToCanonical;
}

// 骨架/分段里的地点名不是角色：模型偶尔把地点写进 chapters[].characters 或 segment.characters，
// 直接收进来就会给「下水道」这类地点建角色条目、发参考图。
export function collectLocationNames(job) {
  const out = new Set();
  const push = (value) => {
    const n = String(value || "").trim();
    if (n) out.add(n);
  };
  for (const chapter of job.registries?.narrativeSkeleton?.chapters || []) push(chapter?.location);
  for (const segment of job.segments || []) push(segment?.scene);
  return out;
}

export function collectCharacterNames(job) {
  const names = [];
  const seen = new Set();
  const aliasIndex = buildAliasIndex(job);
  const locations = collectLocationNames(job);
  const push = (name) => {
    const raw = String(name || "").trim();
    if (!raw || locations.has(raw)) return;
    // 别名折叠到正名：宗馨薇/馨薇、沈观澜/观澜 只留一条
    const n = aliasIndex.get(raw) || raw;
    if (locations.has(n) || seen.has(n)) return;
    seen.add(n);
    names.push(n);
  };
  for (const chapter of job.registries?.narrativeSkeleton?.chapters || []) {
    for (const c of chapter?.characters || []) push(c);
  }
  for (const c of job.cast || []) push(c?.name);
  // 分段出场人物（分段/导演细化产物）兜底：骨架 chapters.characters 只记主线关键人物，
  // 配角（女孩/拾荒老人等）经常整个漏掉；用户又没填角色表时，A2 就只注册到主角一个人，
  // 后续参考图/位置图全部缺人。这里把分段里真正出场过的名字补齐（群体指代已过滤）。
  for (const name of collectCastNames(job.segments)) {
    if (isGenericCharacterName(name)) continue;
    push(name);
  }
  // 无实体角色（只闻其声）同样进注册表——它们本来就是"特殊角色"，不该被当成噪音丢掉
  for (const name of collectVoiceOnlyNames(job)) push(name);
  // 剧本里的说话人：编剧已经定了"谁说的"（含只闻其声的声音标签），比分段正则更完整更可靠，
  // 补进来可以避免"台词里有这个人、角色表里却没有"（镜头/参考图缺人）。
  for (const scene of job.registries?.scriptRegistry?.scenes || []) {
    for (const beat of scene?.beats || []) {
      if (beat?.kind !== "dialogue") continue;
      const speaker = String(beat.speaker || "").trim();
      if (isGenericCharacterName(speaker)) continue;
      push(speaker);
    }
  }
  // 最后一道：名字变体归并（骨架写「馨薇」、分段写「女孩」，角色表里其实是「宗馨薇」「小女孩」）。
  // 只靠角色表的 aliases 抓不住这种"下游自己造变体"，会重复注册同一角色、各生成一张参考图。
  const variant = buildVariantIndex(names, job.cast);
  const out = [];
  const outSeen = new Set();
  for (const n of names) {
    // 必须以**规范名**查表：buildVariantIndex 的键/值都是 normCharName 去括号补充后的写法，
    // 而 names 里存的是原始名。此前的 `variant.get(n) || n` 用原始名去查必然落空、又原样保留原始名，
    // 括号写法就永远归并不掉（实测事故：骨架把同一个人写成全角/半角两种括号——
    // 「磨刀人甲（拆解铺/追捕者）」与「磨刀人甲（拆解铺/追捕者)」——A2 把同一人当两名角色交给模型设计，
    // 模型给其中一条留空 appearanceAnchor，连报 3 次"缺 appearanceAnchor"后停拍）。
    // 归一化也顺带让「观澜（自称沈观澜）」折回正名「观澜」，与注册表/角色表的认人口径一致。
    const key = normCharName(n) || n;
    const canon = variant.get(key) || key;
    if (locations.has(canon) || outSeen.has(canon)) continue;
    outSeen.add(canon);
    out.push(canon);
  }
  return out;
}

// 骨架/角色表都没列、只靠分段兜进来的名字（用于日志说明，便于排查"为什么多注册了人"）
export function segmentOnlyNames(job, allNames) {
  const declared = new Set([
    ...(job.registries?.narrativeSkeleton?.chapters || []).flatMap((c) => c?.characters || []),
    ...(job.cast || []).map((c) => String(c?.name || "").trim()),
  ]);
  return (allNames || []).filter((n) => !declared.has(n));
}

function castByName(job) {
  return new Map(
    (job.cast || [])
      .map((c) => [String(c?.name || "").trim(), c])
      .filter(([n]) => n),
  );
}

// —— 角色身份判定：按「名字 + 别名」认同一个人 ——
// 为什么必须有：同一角色在原文/骨架/角色表里会有多种写法——「观澜」「沈观澜」「那声音」「神秘声音」。
// 实测事故：A2 连续两轮报 `缺少角色设计：观澜`，因为模型把这一条写成了别的名字（它认为那是别称），
// 而校验器是**逐字比名字**，于是永远对不上、反复重试，最后把 A2 整个卡死。
// 规则：去掉括号补充（「观澜（自称沈观澜）」「观澜（画外音）」→「观澜」）后比对，
// 并且把每一条自己声明的 aliases 也算进来；再套一层 cast 别名表做正名归一。
export function normCharName(name) {
  return String(name || "")
    .replace(/[（(][^）)]*[）)]/g, "")
    .trim();
}

// 角色表里常写「观澜（自称沈观澜）」「某某（化名张三）」：把前缀去掉后的名字也登记成别名。
// 否则模型把这一条写成「沈观澜」时逐字比名字永远对不上——实测就是这么把 A2 卡死的。
const ALIAS_PREFIX_RE = /^(自称|自称是|化名|别名|本名|原名|又名|又叫|也叫|人称|绰号|外号|即)\s*/;
function aliasVariants(alias) {
  const a = normCharName(alias);
  if (!a) return [];
  const out = [a];
  const stripped = a.replace(ALIAS_PREFIX_RE, "").trim();
  if (stripped && stripped !== a) out.push(stripped);
  return out;
}

export function buildNameAliasIndex(job, extraEntries = []) {
  const entries = [...(job?.cast || []), ...(extraEntries || [])];
  const canonical = new Set();
  for (const c of entries) {
    const name = normCharName(c?.name);
    if (name) canonical.add(name);
  }
  const alias = new Map();
  const put = (from, to) => {
    const f = from;
    const t = normCharName(to);
    if (f && t && f !== t && !alias.has(f)) alias.set(f, t);
  };
  for (const c of entries) {
    for (const a of Array.isArray(c?.aliases) ? c.aliases : []) {
      for (const v of aliasVariants(a)) put(v, c?.name);
    }
  }
  // 正名优先：别名不得把另一个正名吞掉（否则「磨刀人甲」会被并进「磨刀人乙」）
  for (const name of canonical) alias.delete(name);
  return alias;
}

// 名字变体归并：同一角色的不同写法（宗馨薇/馨薇、小女孩/女孩、观澜/沈观澜）折成一条。
// 为什么不能只靠角色表的 aliases：实测骨架/分段自己造变体（用户角色表只写了「宗馨薇」，
// 骨架却把某拍写成「馨薇」），结果注册表出现 CH001 宗馨薇 + CH004 馨薇 两条——同一角色
// 各生成一张参考图，形象直接漂移。规则：短名是长名的后缀（姓氏/前缀差异）且短名 ≥2 字即同一人；
// 两边都像正名时取长名，其中一个是角色表正名时以角色表为准。
export function buildVariantIndex(names, cast = []) {
  const canonSet = new Set((cast || []).map((c) => normCharName(c?.name)).filter(Boolean));
  const list = [...new Set((names || []).map(normCharName).filter(Boolean))];
  const index = new Map();
  for (const a of list) {
    for (const b of list) {
      if (a === b) continue;
      const shorter = a.length < b.length ? a : b;
      const longer = a.length < b.length ? b : a;
      if (shorter.length < 2 || !longer.endsWith(shorter)) continue;
      const aCast = canonSet.has(a);
      const bCast = canonSet.has(b);
      let canon;
      if (aCast && !bCast) canon = a;
      else if (bCast && !aCast) canon = b;
      else canon = longer;
      const from = a === canon ? b : a;
      if (from !== canon && !index.has(from)) index.set(from, canon);
    }
  }
  // 解链（a→b→c）：最多迭代到稳定，互指（环）的不动，宁可分开
  for (const [from] of index) {
    let cur = index.get(from);
    const guard = new Set([from]);
    while (index.has(cur) && !guard.has(cur)) {
      guard.add(cur);
      cur = index.get(cur);
    }
    if (cur !== index.get(from) && !guard.has(from)) index.set(from, cur);
  }
  return index;
}

export function isNameCovered(required, entries, aliasIndex) {
  const req = normCharName(required);
  const canon = (n) => aliasIndex?.get(normCharName(n)) || normCharName(n);
  return (entries || []).some((c) => {
    const names = [c?.name, ...(Array.isArray(c?.aliases) ? c.aliases : [])]
      .map(normCharName)
      .filter(Boolean);
    return names.includes(req) || names.map(canon).includes(canon(req));
  });
}

// 无实体（只闻其声）角色的条目由**程序**合成：它有声音没身体，外貌/声线信息用户在角色表里已经给全，
// 让模型为它出一条记录纯属多余，而且实测会反复漏写（连续两次 `缺少角色设计：观澜`）把 A2 卡死。
export function voiceOnlyStub(name, castMap) {
  const c = (castMap && castMap.get && castMap.get(name)) || null;
  const age = String(c?.age || "").trim();
  const bits = [
    String(c?.gender || "").trim(),
    age && !/^无/.test(age) ? age : "",
    String(c?.voice || "").trim(),
  ]
    .filter(Boolean)
    .join("，");
  return {
    name,
    // 必须显式置 voiceOnly：验收门就是看注册表条目上的这个字段，
    // 少了它每轮都会报"声线出场仍为否"→ 反复打回直到停拍（实测事故）
    voiceOnly: true,
    appearanceAnchor: `${bits || "仅声音出场"}，仅声音出场（无实体形象）`.slice(0, 120),
    wardrobe: "",
    age,
    height: String(c?.height || "").trim(),
    build: "",
    aliases: Array.isArray(c?.aliases) ? c.aliases : [],
  };
}

function buildUser(job, toDesign, voiceOnlySet = new Set(), rejectFeedback = "", currentByName = new Map()) {
  const cast = castByName(job);
  const skelLines = [];
  (job.registries?.narrativeSkeleton?.chapters || []).forEach((c, i) => {
    const chars = (c?.characters || []).filter((n) => toDesign.includes(String(n).trim()));
    if (!chars.length) return;
    skelLines.push(`${i + 1}. [${c.location || "-"}] 出场：${chars.join("、")}；${String(c.summary || "").slice(0, 120)}`);
  });
  const designLines = toDesign.map((name) => {
    const c = cast.get(name);
    const voiceOnlyTag = voiceOnlySet.has(name) ? "【仅声音出场·无实体形象】" : "";
    if (!c) return `角色「${name}」：${voiceOnlyTag}（无用户设定，从原文推导）`;
    // 身高与声线必须一起交给模型：此前只给性别/年龄/外貌，模型看不到身高，
    // 而 static prompt 却要求"身高优先取用户角色简表里的数值"——于是 build 里永远没身高
    const bits = [
      c.gender && `性别：${c.gender}`,
      c.age && `年龄：${c.age}`,
      c.height && `身高：${c.height}`,
      c.appearance && `外貌：${c.appearance}`,
      c.wardrobe && `服装：${c.wardrobe}`,
      c.voice && `声线：${c.voice}`,
      c.voiceOnly && "无实体（只闻其声）",
    ].filter(Boolean).join("；");
    return `角色「${name}」：${voiceOnlyTag}${bits || "（简表只列了名字）"}`;
  });
  // 返工轮：把**上一版条目**原样交给模型当修订基准（用户 2026-09-15 定稿：打回重写必须带上一版上下文，
  // 只改被点出的问题、其余逐字保留）。此前返工只给"用户角色简表 + 打回清单"，模型看不到自己上一版写了什么，
  // 只能整段重写（等于抽卡），没问题的条目也跟着全变。
  const currentLines = toDesign
    .map((name) => currentByName.get(name) || currentByName.get(normCharName(name)))
    .filter(Boolean)
    .map(
      (c) =>
        `${c.name}｜外貌锚点：${String(c.appearanceAnchor || "")}｜服装：${String(c.wardrobe || "")}｜体态：${String(c.build || "")}｜年龄：${String(c.age || "")}｜身高：${String(c.height || "")}`,
    );
  // A0 风格圣经：角色外观锚点必须贴合全片色调/材质基调（否则夜雨戏注册出阳光健康肤色）
  const bible = job.registries?.visualBible;
  return [
    `【待注册角色清单】\n${toDesign.map((n) => (voiceOnlySet.has(n) ? `${n}（仅声音出场·无实体形象）` : n)).join("、")}`,
    `【角色设定（用户导入/剧本解析，外貌以此为准）】\n${designLines.join("\n")}`,
    currentLines.length
      ? `【上一版注册表条目（本次是返工修订，逐字照抄的基准）】\n${currentLines.join("\n")}\n（修订规则：只改被点出的问题，其余字段与上一版逐字一致；被点出要补的原文特征必须写进 appearanceAnchor，不要只塞进 wardrobe）`
      : "",
    bible ? `【风格圣经（appearanceAnchor 的色调/质感必须与此一致）】\n${JSON.stringify({ tone: bible.tone, lighting: bible.lighting, materials: bible.materials, atmosphereSuffix: bible.atmosphereSuffix })}` : "",
    skelLines.length ? `【叙事骨架（出场上下文）】\n${skelLines.join("\n")}` : "",
    `【小说原文节选】\n${String(job.story || "").slice(0, STORY_CAP)}`,
    rejectFeedback ? `${rejectFeedback}\n（上一轮交接验收打回的问题，本轮必须逐条修正）` : "",
  ].filter(Boolean).join("\n\n");
}

export function validateCharacters(data, requiredNames, voiceOnlySet = new Set(), aliasIndex = new Map()) {
  const list = Array.isArray(data?.characters) ? data.characters : [];
  // 按「名字+别名」认人（模型可能把「观澜」写成「沈观澜」或在 aliases 里声明它）
  const missing = requiredNames.filter((n) => !isNameCovered(n, list, aliasIndex));
  if (missing.length) return { ok: false, error: `缺少角色设计：${missing.join("、")}` };
  // 无实体角色不要求外貌锚点（它们没有形象，只有声音气质）。
  // 判定必须**按规范名/别名认人**：模型常把「观澜」写成「观澜（自称沈观澜）」，
  // 逐字比名字会把它当成"另一个有实体的人"而报缺 anchor —— 实测连报 3 次把 A2 整个卡停。
  const voiceOnlyKeys = new Set([...voiceOnlySet].map((n) => normCharName(n)).filter(Boolean));
  const isVoiceOnlyEntry = (c) => {
    if (c?.voiceOnly === true) return true;
    const key = normCharName(c?.name);
    if (!key) return false;
    if (voiceOnlyKeys.has(key)) return true;
    const canon = typeof aliasIndex?.get === "function" ? aliasIndex.get(key) : "";
    return Boolean(canon && voiceOnlyKeys.has(normCharName(canon)));
  };
  // 锚点校验按**规范名分组**判（不是逐条判）：同一个人的多种写法会被模型拆成两条——
  // 骨架写「磨刀人甲（拆解铺/追捕者)」、清单里是正名「磨刀人甲」，模型常给括号变体那条只写名字、锚点留空。
  // 逐条判会把有锚点的那条一起判死 → runAgent 连报 3 次 → runCharacterStage 返回失败 → 任务停拍
  // （实测本片 2026-09-15 18:44 就是被这一条停的）。组内只要有一条写了锚点，就算这位角色有形象设定；
  // 合并时同组写法本来就会折成一条（见 mergeCharacterEntries 的 groupOf）。
  const groups = new Map();
  for (const c of list) {
    const key = normCharName(c?.name) || String(c?.name || "").trim();
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, []);
    groups.get(key).push(c);
  }
  for (const [key, entries] of groups) {
    if (entries.some((c) => isVoiceOnlyEntry(c))) continue;
    if (entries.some((c) => String(c?.appearanceAnchor || "").trim())) continue;
    const bad = entries[0];
    return { ok: false, error: `角色「${String(bad?.name || key).slice(0, 20)}」缺 appearanceAnchor` };
  }
  return { ok: true };
}

// 程序化字段：声线资产（label 精确/唯一前缀匹配）+ 角色参考图（图片库 label 对齐）
export function attachProgrammaticFields(entry, { audioList, images }) {
  const name = String(entry.name || "").trim();
  const voice = matchVoiceAsset(name, audioList);
  // 无实体角色没有形象，绝不绑参考图（否则位置图/参考图注入会去找一个不存在的人）
  // 认名必须与缺图判据 assetAlreadyExists **同一份实现**（characterImageMatchesLabel）：
  // 此前这里写的是逐字相等，而缺图判据认包含关系 → 「宗馨薇（绷带装）」被判成"已有图、不再生成"，
  // 却永远绑不进注册表，全片参考图清单里都没有她的角色图（详见 io.js 该函数注释）。
  const refImages = entry.voiceOnly === true
    ? []
    : (images || [])
        .filter((img) => img.kind === "character" && characterImageMatchesLabel(img.label, name))
        .map((img) => img.id);
  return {
    ...entry,
    // 人工已指定音色（面板编辑/确认条目）优先，未指定才程序化匹配
    voiceAssetId: String(entry.voiceAssetId || "") || (voice ? voice.id : ""),
    referenceImageIds: refImages.length ? refImages : (Array.isArray(entry.referenceImageIds) ? entry.referenceImageIds : []),
  };
}

// 合并：按 allNames 序，人工确认条目原样保留（仅刷新程序化字段）；其余采用新设计
export function mergeCharacterEntries(allNames, existingByName, designed, { audioList, images, cast, voiceOnlySet = new Set() }) {
  // 先按"规范名"（normCharName 去掉括号补充）把同一个人的多种写法合到一组。
  // 实测骨架/剧本会同时产出「磨刀人甲（拆解铺/追捕者）」与「磨刀人甲」、「观澜（自称沈观澜）」与「观澜」，
  // 不合并就会注册成两条（验收门报"同一角色重复注册"），而且无实体角色的 voiceOnly 会判错
  // （集合里只有「观澜」，条目名却是「观澜（自称沈观澜）」→ 每轮都报"声线出场仍为否"）。
  const groupOf = new Map();
  for (const raw of allNames || []) {
    const key = normCharName(raw);
    if (!key) continue;
    if (!groupOf.has(key)) groupOf.set(key, []);
    const v = String(raw || "").trim();
    if (v && !groupOf.get(key).includes(v)) groupOf.get(key).push(v);
  }
  // keepAnchored＝同一角色的多个写法里优先留"写了外貌锚点"的那条当基准。
  // 模型常给括号变体那条只写个名字（锚点空），"先到的当基准"会让合并结果丢掉锚点
  // → 下游生图没锚点、验收门又报"缺 appearanceAnchor"，同一件事反复打回。
  const byNorm = (m, keepAnchored = false) => {
    const out = new Map();
    for (const [name, value] of m instanceof Map ? m : []) {
      const key = normCharName(name);
      if (!key) continue;
      const prev = out.get(key);
      if (!prev) {
        out.set(key, value);
        continue;
      }
      if (keepAnchored && !String(prev?.appearanceAnchor || "").trim() && String(value?.appearanceAnchor || "").trim()) {
        out.set(key, value);
      }
    }
    return out;
  };
  const prevByNorm = byNorm(existingByName);
  const designedByNorm = byNorm(new Map((designed || []).map((c) => [String(c?.name || "").trim(), c])), true);
  const castByNorm = byNorm(cast);
  const names = [...groupOf.keys()];
  // 生成新 id 时避开已被占用的编号，避免与保留原 id 的条目撞号
  const usedIds = new Set(names.map((k) => prevByNorm.get(k)?.id).filter(Boolean));
  let nextNum = 1;
  const newId = () => {
    let id;
    do {
      id = `CH${String(nextNum).padStart(3, "0")}`;
      nextNum += 1;
    } while (usedIds.has(id));
    usedIds.add(id);
    return id;
  };
  return names.map((key) => {
    const variants = groupOf.get(key);
    const castInfo = castByNorm.get(key);
    // 正名：优先用户角色表里的写法，其次"没有括号补充"的那个（最干净），最后才用第一个变体
    const castName = String(castInfo?.name || "").trim();
    const canonical = normCharName(castName) === key && castName ? castName : (variants.find((v) => v === key) || variants[0]);
    const prev = prevByNorm.get(key);
    const fresh = designedByNorm.get(key);
    const base = prev?.humanConfirmed === true ? prev : (fresh || prev || {});
    // 无实体角色：用户在角色表里显式标了 voiceOnly，或系统按"只闻其声"的说话人标签识别出来
    const voiceOnly =
      voiceOnlySet.has(canonical) || voiceOnlySet.has(key) || variants.some((v) => voiceOnlySet.has(v)) ||
      prev?.voiceOnly === true || fresh?.voiceOnly === true || castInfo?.voiceOnly === true;
    const entry = {
      id: prev?.id || newId(),
      name: canonical,
      // 其余写法（含括号补充）只作为别名备注，不单独建条（用户定稿：括号说明只作别名）
      aliases: [...new Set([...(Array.isArray(prev?.aliases) ? prev.aliases : []), ...variants.filter((v) => v !== canonical)])].slice(0, 8),
      // 无实体角色没有形象：外貌锚点只留 LLM 写的"声音气质"一行，服装/体态一律留空
      appearanceAnchor: String(base.appearanceAnchor || castInfo?.appearance || "").slice(0, 400),
      // 服装：LLM 的拆分优先，但它漏了就用用户角色表里的服装兜底（此前只取 LLM，用户写的衣服会丢）
      wardrobe: voiceOnly ? "" : String(base.wardrobe || castInfo?.wardrobe || "").slice(0, 300),
      // 年龄/身高：用户角色表是权威（照抄用户写法，如「约38」「约180cm」）；LLM 只在原文有依据时才填。
      // 独立成字段后前端注册表能单独显示，下游（生图锚点/身高硬规则）也不用再解析 build 字符串
      age: String(castInfo?.age || base.age || "").slice(0, 20),
      height: String(castInfo?.height || base.height || "").slice(0, 20),
      // 体态：LLM 写的体型/身高感（用户给的性别年龄身高已另存于 age/height，不再拼进 build）
      build: voiceOnly ? "" : String(base.build || "").slice(0, 150),
      voiceAssetId: "",
      // 声线描述：用户在手填角色表里写的声线优先（注释一直这么写，代码此前写反了：
      // base.voiceDescription 排在前面，结果 LLM/旧注册表的值把用户的声线盖掉了）
      voiceDescription: String(castInfo?.voice || base.voiceDescription || "").slice(0, 200),
      voiceOnly,
      referenceImageIds: [],
      source: fresh ? "generated" : (prev?.source || "migrated"),
      humanConfirmed: prev?.humanConfirmed === true,
    };
    return attachProgrammaticFields(entry, { audioList, images });
  });
}

// { job, settings, addEvent, persist, signal }
export async function runCharacterStage({ job, settings, addEvent = null, persist = null, signal = null, rejectFeedback = "" }) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  const allNames = collectCharacterNames(job);
  if (!allNames.length) return { ok: true, skipped: true, reason: "无角色名" };

  const audioList = await listAudioAssets().catch(() => []);
  const images = job.images || [];
  const cast = castByName(job);
  // 无实体（仅声音出场）角色名：**原始名与规范名一起收**。注册表里是「观澜」，
  // 而骨架/剧本可能写「观澜（自称沈观澜）」——只按原始名比对会让同一个人被当成两个。
  const voiceOnlyRaw = collectVoiceOnlyNames(job);
  const voiceOnlySet = new Set([
    ...voiceOnlyRaw,
    ...[...voiceOnlyRaw].map((n) => normCharName(n)).filter(Boolean),
  ]);
  const existing = normalizeRegistry("characterRegistry", job.registries?.characterRegistry || {});
  // 旧注册表可能还带着别名条目（上一轮没归并时建的，如「馨薇」）：按 cast 别名表折到正名，
  // 否则这一轮会另建一条正名条目、把旧条目已生成的参考图丢掉
  const castAlias = buildAliasIndex(job);
  const existingByName = new Map();
  for (const c of existing.characters) {
    const raw = String(c?.name || "").trim();
    const key = castAlias.get(raw) || raw;
    if (key && !existingByName.has(key)) existingByName.set(key, c);
  }
  // 需要（重）设计的：不存在、或未人工确认且缺外貌锚点。
  // 无实体角色没有服装（wardrobe 恒为空），只要求有外貌/声线气质那一行，否则每次启动都会重跑一遍。
  //
  // 返工轮（rejectFeedback 非空）例外：验收门点出的缺陷常常落在"上一版已写好、但写漏/写偏"的条目上，
  // 而"已有锚点+服装"就等于设计完成 → 该条目被排除在 toDesign 之外、模型压根没有机会改它 →
  // 注册表逐字节不变 → 门连报三轮后升级投资人停拍（实测本片：门要求给宗馨薇外貌锚点补原文的
  // 「左腿金属义体」，返工两轮零变化，第三次直接停拍）。因此返工轮把"人工确认过"以外的条目
  // 全部重新交模型修订（人工确认条目不可被程序/模型改动）。
  const rework = String(rejectFeedback || "").trim().length > 0;
  const isDesigned = (c) =>
    c?.humanConfirmed === true ||
    (!rework && String(c?.appearanceAnchor || "").trim() && (c?.voiceOnly === true || String(c?.wardrobe || "").trim()));
  // 认人一律按**规范名**：注册表里是「观澜」，骨架/剧本可能写「观澜（自称沈观澜）」；
  // 逐字比名字会把它当成"另一个还没设计过的角色"再送进模型 —— 而模型对无实体角色不会给
  // appearanceAnchor，校验必然失败（实测连报 3 次 "角色「观澜（自称沈观澜）」缺 appearanceAnchor" 停拍）。
  const prevByNorm = new Map();
  for (const [k, v] of existingByName) {
    const key = normCharName(k);
    if (key && !prevByNorm.has(key)) prevByNorm.set(key, v);
  }
  const voiceOnlyNorm = new Set([...voiceOnlySet].map((n) => normCharName(n)).filter(Boolean));
  const isVoiceOnlyName = (n) => voiceOnlySet.has(n) || voiceOnlyNorm.has(normCharName(n));
  const toDesignAll = allNames.filter(
    (name) => !isDesigned(existingByName.get(name) || prevByNorm.get(normCharName(name))),
  );
  // 无实体（只闻其声）的角色**不交给模型设计**：它有声音没身体，信息在用户角色表里已经齐全，
  // 交给模型只会多一个失败点——实测连续两轮 `缺少角色设计：观澜`，把 A2 整个卡死。改为程序合成条目。
  const voiceOnlyToStub = toDesignAll.filter((n) => isVoiceOnlyName(n));
  const toDesign = toDesignAll.filter((n) => !isVoiceOnlyName(n));
  const voiceOnlyAll = new Set([...voiceOnlySet, ...voiceOnlyNorm]);

  // 校验用的别名表：角色表 aliases + 上面算出的名字变体（模型写成「女孩」「馨薇」也算覆盖，不再死循环）
  const variantIdx = buildVariantIndex(allNames, job.cast);
  const aliasFor = (entries = []) => {
    const m = buildNameAliasIndex(job, entries);
    for (const [k, v] of variantIdx) if (!m.has(k)) m.set(k, v);
    return m;
  };

  let designed = [];
  if (toDesign.length) {
    const result = await runAgent({
      name: "characters",
      user: await withBrief(job, "A2", buildUser(job, toDesign, voiceOnlyAll, rejectFeedback, prevByNorm), { stage: "characters" }),
      settings,
      registryKind: "characterRegistry",
      validate: (data) => validateCharacters(data, toDesign, voiceOnlyAll, aliasFor(data?.characters || [])),
      maxTokens: 8192,
      signal,
      log: (msg) => report("warning", `角色注册重试：${msg}`),
    });
    if (!result.ok) {
      // 用户定稿（2026-09-10）：Agent 失败不再静默降级继续。缺 appearanceAnchor 会让角色形象
      // 跨段漂移，且阶段还显示成功——必须停任务报警。
      return { ok: false, error: `角色注册Agent失败：${result.error}` };
    }
    designed = result.data.characters;
  }
  // 补上无实体角色的条目（模型已经给了同一个人（别名不同）的条目就不重复补）
  {
    const aliasIndex = aliasFor(designed);
    const stubs = voiceOnlyToStub.filter((n) => !isNameCovered(n, designed, aliasIndex)).map((n) => voiceOnlyStub(n, cast));
    if (stubs.length) {
      designed = [...designed, ...stubs];
      report("status", `无实体角色（仅声音出场）由程序直接建条：${stubs.map((s) => s.name).join("、")}（不出参考图）`);
    }
  }

  // —— 模型给出的别名归并 ——
  // designed[].aliases 列出"与本条目是同一个人"的其它清单名字（骨架写「磨刀男人」、分段又写
  // 「磨刀人甲」这类）。折叠后只保留正名条目，避免同一角色建多条、各生成一张参考图导致跨段形象漂移。
  // 防环：自己也被别人列为别名的名字不当正名（互指时都不并，宁可分开）。
  const declaredAlias = new Set();
  for (const c of designed) {
    for (const a of Array.isArray(c?.aliases) ? c.aliases : []) {
      const alias = String(a || "").trim();
      if (alias) declaredAlias.add(alias);
    }
  }
  const modelAlias = new Map();
  for (const c of designed) {
    const name = String(c?.name || "").trim();
    if (!name || declaredAlias.has(name)) continue;
    for (const a of Array.isArray(c?.aliases) ? c.aliases : []) {
      const alias = String(a || "").trim();
      if (alias && alias !== name && allNames.includes(alias) && !modelAlias.has(alias)) {
        modelAlias.set(alias, name);
      }
    }
  }
  const canonicalOf = (n) => modelAlias.get(n) || n;
  let collapsedNames = allNames;
  let designedFinal = designed;
  if (modelAlias.size) {
    const seenCanon = new Set();
    collapsedNames = [];
    for (const n of allNames) {
      const canon = canonicalOf(n);
      if (seenCanon.has(canon)) continue;
      seenCanon.add(canon);
      collapsedNames.push(canon);
    }
    const byCanon = new Map();
    for (const c of designed) {
      const name = String(c?.name || "").trim();
      if (!name) continue;
      const canon = canonicalOf(name);
      // 正名条目优先（它的外貌描述才是按正名写的）；否则保留先到的
      if (!byCanon.has(canon) || name === canon) byCanon.set(canon, { ...c, name: canon });
    }
    designedFinal = collapsedNames.map((n) => byCanon.get(n)).filter(Boolean);
    report(
      "status",
      `角色别名归并：${[...modelAlias.entries()].map(([alias, canon]) => `${alias}→${canon}`).join("、")}`,
    );
  }

  const merged = mergeCharacterEntries(collapsedNames, existingByName, designedFinal, { audioList, images, cast, voiceOnlySet: voiceOnlyAll });
  await writeRegistry(job, "characterRegistry", { characters: merged }, { persist });
  const fromSegments = segmentOnlyNames(job, collapsedNames);
  if (fromSegments.length) {
    report(
      "status",
      `角色名补充（骨架/角色表未列，按分段出场人物补齐）：${fromSegments.join("、")}`,
    );
  }
  if (voiceOnlySet.size) {
    report(
      "status",
      `无实体角色（仅声音出场，不出参考图、不进位置图）：${[...voiceOnlySet].join("、")}`,
    );
  }
  const voiced = merged.filter((c) => c.voiceAssetId).map((c) => c.name);
  report("status", `角色注册完成：${merged.length} 名（新设计 ${designed.length}，复用 ${merged.length - designed.length}）${voiced.length ? `，已绑音色：${voiced.join("、")}` : ""}`);
  return { ok: true, designed: designed.length, kept: merged.length - designed.length, characters: merged };
}
