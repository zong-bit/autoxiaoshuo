// A7 声音设计Agent（期2）。职责收敛成一件事的两半：
// 1) 声线绑定表——纯程序化（不经过 LLM）：扫描每段 dialogueDetails 的说话人，
//    与音频资产库做 label 精确匹配→唯一前缀匹配，生成「段×说话人→音色资产→通道号」绑定表。
//    这是「两个男声对话」bug 的根治：绑定不再依赖 H3 提示词 LLM 的 voiceRefs 自选。
// 2) 声线描述表——LLM 专注调用（system 静态，见 prompts/agents/sound.txt）：
//    「说话人 → 声线描述」，没有音色资产时逐段注入 H3 提示词做文字绑定，保证同一个说话对象全片一个声音。
//
// **环境音/声景的前期设计已取消**（用户定稿 2026-09-15：「声音那块，其实只需要锚定人物说话音色
// 就可以了，其他的场景音什么的用 H3 提示词代替就可以了，没有必要那么提前设计」）：
// H3 工作流自带音频通道（audio_latent），A10 视频提示词的 overall_soundscape 字段就是环境音的落点，
// 不需要 A7 提前产出一份"31 段声景方案"——那份方案既没人逐段校对，还会因为"声景不全"被打回重做。
//
// 缺声线/名字对不上**永不打成 error**（项目铁律：不可用时不停拍，只报警告继续）：
// 本片事故：A7 报「以下「只闻其声」角色无法确定声线，且没有可用音色资产：神秘声音。
// 请在声音注册表补充声线描述（如「低沉男声」）后继续任务」→ sound 阶段进 failed 停拍（见
// registryApi._runAgentStage：ok:false/degraded → status failed；该收口现已改走集中判定，
// 只有"模型服务/算力"这类外部故障才停拍，内容类问题登记 knownRisks 后继续）。
// 而声线描述本来就只是提示词层的软约束（用户：没有必要那么提前设计），不该冻住整条流水线。
//
// **「只闻其声」型说话人不锚定、不校验、不阻断**（用户定稿 2026-09-15 口径③）：没有具名人物身份的
// 临时声源（神秘声音/祂/那声/伴随骂声/桥洞安保/背景喊声）连"要不要给它一条声线"都不该问——
// 音色由 H3 按提示词现场生成。见 isUnnamedVoiceSource。
import { listAudioAssets } from "../audioStore.js";
import { nameAppears } from "../job/assets.js";
import { isGenericCharacterName, isVoiceLabelName, resolveSpeakerName } from "../job/dialogue.js";
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { withBrief } from "../job/teamDialogue.js";
import { runAgent } from "./base.js";

export const MAX_VOICE_CHANNELS = 4;

// 定点修补只给**一次**机会（repairAttempts=0）：空 patches 是模型在明确回答"没有要改的"，
// 再问两遍还是空。本片事故里就是「连续 3 次输出 patches 为空」才退回整片重算，白烧 2 次调用。
export const SOUND_PATCH_REPAIR_ATTEMPTS = 0;

// 声音标签里的群体泛指/叙述性称呼：不要求单独音色（路人甲、旁人、众声这类由模型按场景自动配）
const GENERIC_VOICE_RE = /^(旁人|路人|众人|众|群|人声|围观)/;

// 群体泛指（旁人/路人/众人/群声…）：不要求单独音色，由模型按场景自动配群体声。
// 它只是 isUnnamedVoiceSource 的第①条判据——对外只暴露"这个说话人要不要锚定"这一个口径，
// 门与 A7 都必须走同一个函数，否则门按一套口径要求、A7 按另一套口径交付 → 永远对不上
// （这是本仓库反复踩过的"两端口径打架"）。
function isGenericVoiceLabel(name) {
  return GENERIC_VOICE_RE.test(String(name || "").trim());
}

// 「没有具名人物身份的临时声源」判定（用户定稿 2026-09-15 口径③）：**不锚定、不校验、不阻断**。
// 为什么必须由程序判：用户点名的「神秘声音/祂/那声/伴随骂声/桥洞安保/背景喊声」这类临时声源，
// 此前会被 A7 当成"一个还没有声线的角色"收进目标清单，交接验收再照着打回——而这类声音本来就不该
// 提前设计（音色由 H3 按 A10 提示词现场生成），于是同一批人反复报、A7 反复补不出来，实测把
// sound 阶段钉死在 failed 停拍（见文件头事故）。口径必须与验收门共用同一函数，否则两端永远打架
// （见上面 isGenericVoiceLabel 注释：这是本仓库反复踩过的"两端口径打架"）。
//
// 判定顺序（前三条是"名字本身就不是一个人"）：
// ①群体泛指（旁人/路人/众人…）；②描述性声音标签（神秘声音/广播女声/电话男声/画外音/旁白…）；
// ③群像或说法式称呼（「一名安保男子粗声骂」「众安保」这类由 isGenericCharacterName 认出来的）；
// ④声源式/代称式临时称呼（那声/伴随骂声/背景喊声/祂、以及「桥洞安保」这种方位+职业式群像称呼）；
// ⑤认不到任何具名角色条目的说话人——没有具名人物身份，就是临时声源。
// ⑤ 的认名走 nameAppears（与 A9 认角色同一口径，两边都 ≥2 字才做包含比较），所以「女孩」认得到
// 注册表里的「小女孩」时不会被误判成临时声源；①②③④ 是名字形状本身就说明它不是人名。
// 反向：具名的"只闻其声"角色（有明确人名、注册在角色表/注册表里的幕后角色，如「观澜」）一律
// 返回 false —— 它们仍按角色处理，只是拿不到声线时只警告不阻断（见 degradeUncoveredVoices）。
const PRONOUN_VOICE_RE = /^(他|她|它|祂|他们|她们|它们|祂们|此人|那人|这人|对方)$/;
const SOUND_SOURCE_SUFFIX_RE = /(声|音|响动|动静)$/;
const AD_HOC_ROLE_LABEL_RE =
  /(安保|保安|守卫|门卫|司机|小贩|摊主|店员|伙计|服务员|护士|警察|士兵|工人|乞丐|拾荒者|醉汉|保姆|邻居|行人|群众)$/;
export function isUnnamedVoiceSource(name, job) {
  const value = String(name || "").trim();
  if (!value) return true;
  if (isGenericVoiceLabel(value) || isVoiceLabelName(value) || isGenericCharacterName(value)) return true;
  if (PRONOUN_VOICE_RE.test(value) || SOUND_SOURCE_SUFFIX_RE.test(value) || AD_HOC_ROLE_LABEL_RE.test(value)) {
    return true;
  }
  return !matchedCharacterNames(job).some((n) => nameAppears(value, [n]));
}

// 说话人能认到的具名角色条目名（角色表 cast ∪ 角色注册表，含 aliases）。
function matchedCharacterNames(job) {
  const out = [];
  const push = (value) => {
    const n = String(value || "").trim();
    if (n) out.push(n);
  };
  for (const c of job?.registries?.characterRegistry?.characters || []) {
    push(c?.name);
    for (const a of Array.isArray(c?.aliases) ? c.aliases : []) push(a);
  }
  for (const c of job?.cast || []) {
    push(c?.name);
    for (const a of Array.isArray(c?.aliases) ? c.aliases : []) push(a);
  }
  return out;
}

// 说话人→音色资产匹配：label 全等优先，其次唯一前缀（「林澈-低沉」匹配「林澈」），多义放弃。
export function matchVoiceAsset(speaker, audioList) {
  const name = String(speaker || "").trim();
  if (!name) return null;
  const exact = audioList.find((item) => String(item.label || "").trim() === name);
  if (exact) return exact;
  const prefixHits = audioList.filter((item) => String(item.label || "").trim().startsWith(name));
  return prefixHits.length === 1 ? prefixHits[0] : null;
}

// 单段绑定计算（纯函数，渲染侧兜底也复用）。返回 { bindings, overflow }。
export function computeSegmentBindings(segment, audioList, { startIndex = 0 } = {}) {
  const speakers = new Set(
    (Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : [])
      .filter((item) => item?.text && item?.speaker)
      .map((item) => String(item.speaker).trim()),
  );
  const bindings = [];
  const overflow = [];
  const usedAssetIds = new Set();
  let channel = startIndex;
  for (const speaker of speakers) {
    if (!speaker) continue;
    const asset = matchVoiceAsset(speaker, audioList);
    if (!asset) continue; // 未注册音色：由模型按年龄性别自动配音
    if (usedAssetIds.has(asset.id)) continue;
    if (bindings.length >= MAX_VOICE_CHANNELS) {
      overflow.push(speaker);
      continue;
    }
    usedAssetIds.add(asset.id);
    channel += 1;
    bindings.push({
      speaker,
      voiceAssetId: asset.id,
      label: String(asset.label || speaker),
      channel,
    });
  }
  return { bindings, overflow };
}

// 兜底声线描述：按角色表性别给一条最弱但确定的描述。
// 为什么不能留空：H3 逐段收到的硬约束是"该角色的声线＝某描述"，留空等于让模型每段另编一个声音
// （同一个「只闻其声」的角色会一段男声一段女声）。判不出性别时也要给一条中性描述。
export function fallbackVoiceDescription(gender) {
  const value = String(gender || "").trim();
  const voice = /男/.test(value) ? "未见描述的男声" : /女/.test(value) ? "未见描述的女声" : "未指定声线的人声";
  return `${voice}（角色表未给声线描述，按性别兜底，由模型按场景自动配音）`;
}

// 说话人集合 ↔ A7 声线描述对齐（纯函数，导出给冒烟测试）。
//
// 这一层存在的唯一理由：**同一说话对象会有一串称呼**——本片实测「观澜 / 祂 / 那声 / 伴随骂声 /
// 神秘声音」指的是同一个脑内声音，「女孩 / 小女孩」是同一个角色。此前逐字比对名字，于是同一个
// 声音被当成几个人：先是漏掉「神秘声音」的声线 → 把 A7 打进 error 停拍（见文件头事故），
// 再是被验收员判「同一脑内声音被拆成多条且性别年龄冲突」→ 打回 → A7 修不出来 → 死循环。
// 所以：①先用包含关系认名（nameAppears，与 A9 认角色同一口径）②互为别名的多条描述合并成一条，
// 只保留一个正名、其余全部收进别名表。正名优先取注册表里的规范名，便于下游统一称呼。
export function alignVoiceEntries(entries, speakers, preferred = []) {
  const items = (Array.isArray(entries) ? entries : [])
    .map((entry) => ({
      names: [
        String(entry?.speaker || "").trim(),
        ...(Array.isArray(entry?.aliases) ? entry.aliases : []).map((a) => String(a || "").trim()),
      ].filter(Boolean),
      description: String(entry?.description || "").trim(),
    }))
    .filter((entry) => entry.names.length && entry.description);
  // 归并成组：两条描述只要有一对名字互为包含（「女孩」「小女孩」）或本来就是同一别名组
  // （模型已把「祂」「那声」「伴随骂声」列进 aliases），就算同一个说话对象。
  // 用 fixpoint 循环：A 并入 B 之后可能与 C 又重叠（观澜←祂←那声 是逐层合并的）。
  const groups = items.map((entry) => ({ names: [...new Set(entry.names)], description: entry.description }));
  let changed = true;
  while (changed) {
    changed = false;
    outer: for (let i = 0; i < groups.length; i += 1) {
      for (let j = i + 1; j < groups.length; j += 1) {
        const sameVoice = groups[i].names.some((n) => groups[j].names.some((m) => nameAppears(n, [m])));
        if (!sameVoice) continue;
        groups[i] = {
          names: [...new Set([...groups[i].names, ...groups[j].names])],
          description: groups[i].description || groups[j].description,
        };
        groups.splice(j, 1);
        changed = true;
        break outer;
      }
    }
  }
  const descriptions = {};
  const aliasOf = new Map();
  const unmatched = [];
  for (const raw of Array.isArray(speakers) ? speakers : []) {
    const speaker = String(raw || "").trim();
    if (!speaker) continue;
    const group = groups.find((g) => g.names.some((n) => nameAppears(speaker, [n])));
    if (!group) {
      unmatched.push(speaker);
      continue;
    }
    const canonical = group.names.find((n) => preferred.includes(n)) || group.names[0];
    if (!descriptions[canonical]) descriptions[canonical] = group.description;
    for (const name of [canonical, ...group.names, speaker]) {
      if (name && !aliasOf.has(name)) aliasOf.set(name, canonical);
    }
  }
  return { descriptions, aliasOf, unmatched };
}

// 校验 A7 声线描述输出：条目必须齐全覆盖到本片每个有台词的说话人（用包含关系认名，不逐字比）。
// 不齐就让 runAgent 带反馈重试；仍不齐也**不会**报错停拍——调用方按缺口走兜底描述（见阶段入口）。
export function validateVoices(data, speakers) {
  const list = (Array.isArray(data?.voices) ? data.voices : []).filter(
    (v) => String(v?.speaker || "").trim() && String(v?.description || "").trim(),
  );
  if (!list.length) return { ok: false, error: "voices 为空——必须给出「说话人 → 声线描述」" };
  const names = list.flatMap((v) => [
    String(v.speaker).trim(),
    ...(Array.isArray(v.aliases) ? v.aliases : []).map((a) => String(a || "").trim()),
  ]);
  const uncovered = (Array.isArray(speakers) ? speakers : []).filter((name) => !nameAppears(name, names));
  if (uncovered.length) {
    return { ok: false, error: `以下有台词的说话人没有声线描述：${uncovered.slice(0, 10).join("、")}` };
  }
  return { ok: true };
}

// 校验返工修补输出：只允许"点到的说话人、非空的描述"，且不得变成整片重写。
// 为什么上限卡在半数：超过半数等于整片重写，恰好是这一版要根治的旧行为
// （整片重写会顺手改坏没问题的条目，下一轮验收员看到的是新毛病，永远收敛不了）。
// 导出供冒烟测试（纯逻辑，不碰 LLM）。
export function validateVoicePatches(data, speakers) {
  const list = Array.isArray(data?.patches) ? data.patches : [];
  if (!list.length) {
    return { ok: false, error: "patches 为空——必须给出至少一处修补（只输出要改的说话人）" };
  }
  const known = (Array.isArray(speakers) ? speakers : []).map((s) => String(s || "").trim()).filter(Boolean);
  const seen = new Set();
  for (const patch of list) {
    const speaker = String(patch?.speaker || "").trim();
    if (!speaker) return { ok: false, error: "patch 缺 speaker" };
    if (!known.some((name) => nameAppears(speaker, [name]))) {
      return { ok: false, error: `patch 的 speaker「${speaker}」不在本片有台词的说话人里` };
    }
    if (!String(patch?.description || "").trim()) {
      return { ok: false, error: `「${speaker}」没有给出声线描述（空描述等于没改）` };
    }
    if (seen.has(speaker)) return { ok: false, error: `说话人重复：${speaker}` };
    seen.add(speaker);
  }
  if (list.length > Math.max(3, Math.floor(known.length / 2))) {
    return { ok: false, error: `修补项过多（${list.length}/${known.length} 人）——只改缺陷点到的说话人，其余原样保留` };
  }
  return { ok: true };
}

// 定点修补合并：只覆盖点到的说话人。返回 null＝合并后等于没改。
// 导出供冒烟测试（纯逻辑，不碰 LLM）。
export function mergeVoicePatches(existingDescriptions, patches) {
  const next = { ...(existingDescriptions || {}) };
  let changed = 0;
  for (const patch of Array.isArray(patches) ? patches : []) {
    const speaker = String(patch?.speaker || "").trim();
    const description = String(patch?.description || "").trim();
    if (!speaker || !description) continue;
    if (String(next[speaker] || "").trim() === description) continue;
    next[speaker] = description;
    changed += 1;
  }
  return changed ? next : null;
}

// 定点修补的处置（用户定稿 2026-09-15 口径⑤）：**空 patches 不是"不可用"，而是"没有可修补的处"**。
// 实测事故：soundPatch 连续 3 次输出 `patches: []` → 被当"不可用" → 退回整片重算 → 整片重算撞上
// 「神秘声音无法确定声线」的硬阻断，任务就此钉死在 sound 阶段。定稿口径是：空 patches 当场收敛，
// 直接转入下一步（带已知风险继续），不要连试、不要再整片重算。
// 所以返回值多一个 noChange 标记，由调用方据此跳过整片重算；只有**非空但不可用**的输出（越界说话人/
// 空描述/超半数整片重写）才允许退回整片重算，且整片重算至多 1 次（本函数只有一个调用点，天然只有一次）。
export function soundPatchVerdict(patched, merged) {
  const patches = Array.isArray(patched?.patches) ? patched.patches : [];
  if (patched?.ok && merged) return { merged, reason: "", noChange: false };
  if (!patches.length) {
    return { merged: null, noChange: true, reason: "模型没有给出任何修补（patches 为空＝没有可修补的处）" };
  }
  return {
    merged: null,
    noChange: false,
    reason: patched?.ok ? "输出与现行描述一致（等于没改）" : String(patched?.error || "输出不可用"),
  };
}

const clip = (text, n) => String(text || "").slice(0, n);

// 整片重算的 user 素材（动态内容全部在 user，system 保持字节级静态）
function buildVoiceUser(job, targets, existingDescriptions, rejectFeedback = "") {
  const lines = (job.segments || []).map((segment, i) => {
    const dialogues = (Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails : [])
      .filter((d) => d?.text)
      .map((d) => `${d.voiceover ? "[画外]" : ""}${d.speaker || "?"}：${clip(d.text, 60)}`)
      .join("；");
    return `#${i}｜场景：${segment.scene || "未标注"}｜剧情：${clip(segment.storyText || segment.title, 300)}｜台词：${dialogues || "无"}`;
  });
  const castVoices = (job.cast || [])
    .filter((c) => String(c?.name || "").trim() && String(c?.voice || "").trim())
    .map((c) => `${String(c.name).trim()}：${clip(c.voice, 120)}`);
  const known = Object.entries(existingDescriptions || {}).map(([name, desc]) => `${name}：${clip(desc, 120)}`);
  return [
    `【必须给出声线的说话人（一个都不能漏）】\n${targets.join("、")}`,
    `【分段清单（共 ${lines.length} 段，编号即 segmentIndex）】\n${lines.join("\n")}`,
    castVoices.length ? `【用户角色表已指定的声线（逐字沿用，不得改写）】\n${castVoices.join("\n")}` : "",
    known.length ? `【现行声线描述表（同一个说话对象必须沿用同一条）】\n${known.join("\n")}` : "",
    rejectFeedback ? `【交接验收缺陷清单（本轮必须逐条修正）】\n${rejectFeedback}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// 返工修补的 user 素材：缺陷清单 + 现行描述表 + 可用的说话人名单。
// 为什么带上现行表：修补要"改哪一处"，就必须先看到现在是什么样（同一位设计师在做定点校对）。
function buildVoicePatchUser(job, existingDescriptions, speakers, rejectFeedback = "") {
  const known = Object.entries(existingDescriptions || {}).map(([name, desc]) => `${name}：${clip(desc, 140)}`);
  const evidence = (job.segments || [])
    .map((segment, i) => {
      const dialogues = (Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails : [])
        .filter((d) => d?.text)
        .map((d) => `${d.voiceover ? "[画外]" : ""}${d.speaker || "?"}：${clip(d.text, 40)}`)
        .join("；");
      return dialogues ? `#${i}｜${clip(segment.storyText || segment.title, 120)}｜台词：${dialogues}` : "";
    })
    .filter(Boolean);
  return [
    `【现行声线描述表（共 ${known.length} 条）】\n${known.join("\n") || "（空）"}`,
    `【本片有台词的说话人（patch 的 speaker 只能从这里取）】\n${speakers.join("、")}`,
    `【分段举证（用来核对同一个说话对象被写成了几个称呼）】\n${evidence.join("\n")}`,
    rejectFeedback ? `【交接验收缺陷清单（本轮必须逐条修正）】\n${rejectFeedback}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

// 角色表/角色注册表里的「别名 → 正名」。
// 为什么不全靠 resolveSpeakerName：后者在**角色注册表为空**时会原样返回说话人标签（见 dialogue.js），
// 而用户手填的角色表经 castParse 解析后本来就带 aliases（「观澜（自称沈观澜）」的括注、用户写的代称），
// 这正是归并的首选依据——要求就是「同一说话对象的所有称呼必须归到同一条声线」。
function castAliasMap(job) {
  const bare = (value) =>
    String(value || "")
      .replace(/[（(][^）)]*[）)]/g, "")
      .replace(/^(自称|化名|本名|又名|原名)/, "")
      .trim();
  const map = new Map();
  const put = (from, to) => {
    const f = bare(from);
    const t = bare(to);
    if (f && t && f !== t && !map.has(f)) map.set(f, t);
  };
  for (const character of job?.cast || []) {
    for (const alias of Array.isArray(character?.aliases) ? character.aliases : []) put(alias, character?.name);
  }
  for (const character of job?.registries?.characterRegistry?.characters || []) {
    for (const alias of Array.isArray(character?.aliases) ? character.aliases : []) put(alias, character?.name);
  }
  // 正名自己永远不做别人的别名（防「观澜」被映射到「神秘声音」这种反向写法）
  for (const character of job?.cast || []) if (character?.name) map.delete(bare(character.name));
  for (const character of job?.registries?.characterRegistry?.characters || []) {
    if (character?.name) map.delete(bare(character.name));
  }
  return map;
}

// 说话人标签归一 + 就地改写（绑定表/声线描述/下游提示词统一用同一个名字）。
// 返回实际发生的「旧称呼 → 正名」，供下游把描述表里挂着的旧称呼一并折进正名。
function normalizeSpeakerLabels(job, segments, report) {
  const castAlias = castAliasMap(job);
  const renamed = new Map();
  for (const segment of segments) {
    for (const line of Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : []) {
      if (!line?.text || !line?.speaker) continue;
      const raw = String(line.speaker).trim();
      const viaRegistry = resolveSpeakerName(job, raw);
      const canonical = castAlias.get(viaRegistry) || viaRegistry;
      if (canonical && canonical !== raw) {
        renamed.set(raw, canonical);
        line.speaker = canonical;
      }
    }
  }
  if (renamed.size) {
    report("status", `说话人标签已归一（按角色表/角色注册表）：${[...renamed].map(([from, to]) => `${from}→${to}`).join("、")}`);
  }
  return renamed;
}

// 有台词的说话人集合（具名人物），以及「还没有声线的」子集。
// 认名一律走 nameAppears/别名表：逐字比对会把「女孩」和「小女孩」当成两个人各要一条声线。
// 没有具名人物身份的临时声源（神秘声音/那声/桥洞安保…）连目标都不进（用户定稿口径③：
// 不锚定、不校验、不阻断），所以它们既不会进 LLM 的清单，也不会进缺口兜底与已知风险。
// 导出供冒烟测试（纯逻辑，不碰 LLM）：这条"不锚定非具名声源"的口径必须能被单测锁住。
export function collectVoiceTargets(job, segments, { bound, descriptions, aliasOf }) {
  const targets = new Set();
  const unnamed = new Set();
  for (const segment of segments) {
    for (const line of Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : []) {
      if (!line?.text || !line?.speaker) continue;
      const speaker = String(line.speaker).trim();
      if (!speaker) continue;
      if (isUnnamedVoiceSource(speaker, job)) {
        unnamed.add(speaker);
        continue;
      }
      targets.add(speaker);
    }
  }
  const knownNames = [
    ...Object.keys(descriptions || {}),
    ...bound,
    ...aliasOf.keys(),
  ];
  const hasVoice = (name) =>
    nameAppears(name, knownNames) ||
    (Array.isArray(job.registries?.characterRegistry?.characters) &&
      (job.registries.characterRegistry.characters || []).some(
        (c) => String(c?.voiceDescription || "").trim() && nameAppears(name, [String(c?.name || "").trim()]),
      ));
  const needDescription = [...targets].filter((name) => !hasVoice(name));
  return { targets: [...targets], needDescription, unnamed: [...unnamed] };
}

// 角色表给的性别（兜底描述用）。角色表是用户在客户端手填的，最权威且一定有性别列。
function castGenderOf(job, name) {
  const entry = (Array.isArray(job?.cast) ? job.cast : []).find((c) => {
    const canonical = String(c?.name || "").trim();
    if (!canonical) return false;
    return canonical === name || nameAppears(name, [canonical, ...(Array.isArray(c?.aliases) ? c.aliases : [])]);
  });
  return String(entry?.gender || "").trim();
}

// 缺口兜底：给仍未拿到声线的说话人补一条按性别推的弱描述，登记 knownRisks 并报警告后**继续**。
// 项目铁律「不可用时不停拍，只报警告继续」；用户定稿「没有必要那么提前设计」——
// 声线描述是提示词层的软约束，缺了顶多这一段的声音不如意，冻住整条流水线代价大得多。
// 导出供冒烟测试：这条"降级不报错"的路径必须能被单测锁住（它就是本片事故的正解）。
export function degradeUncoveredVoices(job, gaps, voiceDescriptions, report = () => {}) {
  const filled = [];
  for (const name of gaps) {
    const description = fallbackVoiceDescription(castGenderOf(job, name));
    voiceDescriptions[name] = description;
    filled.push(`${name}＝${description}`);
  }
  if (!filled.length) return;
  job.knownRisks = [
    ...(Array.isArray(job.knownRisks) ? job.knownRisks : []),
    {
      stage: "A7 声音设计",
      reason: `${filled.length} 个有台词的说话人没有可用音色也无法确定声线，已按角色表性别兜底放行（由模型按场景自动配音）`,
      items: filled.map((line) => `声线兜底｜${line}`),
      at: new Date().toISOString(),
    },
  ];
  report("warning", `声音设计：以下说话人没有音色资产也拿不到声线描述，已按性别兜底放行（可在角色表补「声线」后重跑本阶段）：${filled.join("；")}`);
}

// 阶段入口：跑一次 A7（幂等，可重复调用；绑定表每次重算，声线描述已有覆盖且非返工则复用）。
// { job, settings, addEvent, persist, signal, rejectFeedback }
// rejectFeedback：被交接验收打回重做时传缺陷清单（拼进 user，要求逐条修正）
export async function runSoundDesignStage({ job, settings, addEvent = null, persist = null, signal = null, rejectFeedback = "" }) {
  await syncRegistriesFromDisk(job);
  const audioList = await listAudioAssets().catch(() => []);
  const segments = Array.isArray(job.segments) ? job.segments : [];
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };

  // 1) 说话人标签归一（「神秘声音」/「祂」→「观澜」这类）：先归一到正名，再算绑定与谁缺声线。
  // 不归一的话，全片唯一的无实体角色会被当成"另一个没声线的陌生人"，把整条流水线卡在 A7。
  const labelAliases = normalizeSpeakerLabels(job, segments, report);

  // 2) 绑定表：程序化全段重算（台词每次任务启动都会重归属，绑定跟着刷新）。
  // 抽成函数是因为名字归并（「祂」→「观澜」）改写了段里的说话人后必须**再算一次**：
  // 否则表里会留下一个已经不存在于任何台词的说话人，渲染按它注入一路人声参考，
  // 而 H3 收到的台词说话人已经是正名——声线错位。
  const computeAllBindings = ({ announce = true } = {}) => {
    const list = [];
    const overflowSpeakers = new Set();
    const unmatchedSpeakers = new Set();
    for (let i = 0; i < segments.length; i += 1) {
      const { bindings: segBindings, overflow } = computeSegmentBindings(segments[i], audioList);
      for (const b of segBindings) list.push({ segmentIndex: i, ...b });
      for (const name of overflow) overflowSpeakers.add(name);
      // 校验：段内有台词的说话人，资产库里明明有匹配音色却没绑上（多义/重复）→ 红标提示人工处理
      const speakers = new Set(
        (Array.isArray(segments[i]?.dialogueDetails) ? segments[i].dialogueDetails : [])
          .filter((d) => d?.text && d?.speaker)
          .map((d) => String(d.speaker).trim()),
      );
      const bound = new Set(segBindings.map((b) => b.speaker));
      for (const speaker of speakers) {
        if (!speaker || bound.has(speaker) || overflowSpeakers.has(speaker)) continue;
        if (matchVoiceAsset(speaker, audioList)) unmatchedSpeakers.add(`第${i + 1}段·${speaker}`);
      }
    }
    if (announce) {
      if (overflowSpeakers.size) {
        report("warning", `声音设计：${[...overflowSpeakers].join("、")} 所在段音色超过 ${MAX_VOICE_CHANNELS} 路上限，未注册角色将由模型自动配音`);
      }
      if (unmatchedSpeakers.size) {
        report("warning", `声音设计校验：${[...unmatchedSpeakers].join("、")} 有匹配音色资产但未绑定（名称多义或资产重复），请在流水线面板核对角色注册表 voiceAssetId`);
      }
    }
    return list;
  };
  let bindings = computeAllBindings();

  // 3) 声线描述表的**底稿**（来源优先级：用户手填角色表 > 已有注册表 > 角色注册表）。
  // 用户在手填「角色表」里写的声线最权威，任何来源都不覆盖它。
  const existingDescs =
    job.registries?.soundRegistry?.voiceDescriptions &&
    typeof job.registries.soundRegistry.voiceDescriptions === "object"
      ? job.registries.soundRegistry.voiceDescriptions
      : {};
  // let 而不是 const：定点修补成功时整表会被替换成合并后的新表
  let voiceDescriptions = {};
  for (const character of job.cast || []) {
    const speaker = String(character?.name || "").trim();
    const desc = String(character?.voice || "").trim();
    if (speaker && desc) voiceDescriptions[speaker] = desc;
  }
  for (const [speaker, desc] of Object.entries(existingDescs)) {
    const s = String(speaker || "").trim();
    const d = String(desc || "").trim();
    if (s && d && !voiceDescriptions[s]) voiceDescriptions[s] = d;
  }
  for (const character of job.registries?.characterRegistry?.characters || []) {
    const speaker = String(character?.name || "").trim();
    const desc = String(character?.voiceDescription || "").trim();
    if (speaker && desc && !voiceDescriptions[speaker]) voiceDescriptions[speaker] = desc;
  }

  // 4) 谁缺声线：有台词、没有音色绑定、也没有（按认名算的）声线描述。
  // 打回重做时必须真的重算：先前只要已有覆盖就跳过 LLM，"带着缺陷清单重做"实际什么都没改，
  // 下一轮验收员看到同一份交付物，缺陷数永远不下降（实测就是这么把 A7 卡死的）。
  const mustRedo = Boolean(String(rejectFeedback || "").trim());
  let boundSpeakers = new Set(bindings.map((b) => b.speaker));
  const { targets, needDescription } = collectVoiceTargets(job, segments, {
    bound: boundSpeakers,
    descriptions: voiceDescriptions,
    aliasOf: new Map(),
  });
  const aliasOf = new Map();
  if (needDescription.length || (mustRedo && targets.length)) {
    let patchedOk = false;
    // 定点修补答复"没有可修补的处"（patches 为空）时置 true：按定稿当场收敛，跳过整片重算
    let convergedWithoutRecompute = false;
    if (mustRedo && Object.keys(voiceDescriptions).length) {
      // 打回重做优先走**定点修补**：只重写缺陷点到的说话人，其余原样保留。
      // 为什么：整片重写时模型改一处会顺手改动别处，下一轮验收员看到的又是新毛病——改一个冒一个，
      // 永远收敛不了（实测第 24 段连续两轮各被挑出一个新问题）。
      const patched = await runAgent({
        name: "soundPatch",
        user: await withBrief(job, "A7", buildVoicePatchUser(job, voiceDescriptions, targets, rejectFeedback), { stage: "sound" }),
        settings,
        validate: (data) => validateVoicePatches(data, targets),
        maxTokens: 2048,
        repairAttempts: SOUND_PATCH_REPAIR_ATTEMPTS,
        signal,
        log: (msg) => report("warning", `声线定点修补重试：${msg}`),
      });
      // 把原始 patches 一并交给判定：空 patches 是"没有可修补的处"，不是"输出不可用"
      // （校验失败时 runAgent 不返回 data，这里显式补成空数组，判定才能分辨这两种情况）
      const verdict = soundPatchVerdict(
        { ...patched, patches: Array.isArray(patched.data?.patches) ? patched.data.patches : [] },
        patched.ok ? mergeVoicePatches(voiceDescriptions, patched.data?.patches) : null,
      );
      if (verdict.merged) {
        voiceDescriptions = verdict.merged;
        patchedOk = true;
        // 修补里给出的别名（「神秘声音」并入「观澜」这类）同样要进归并表：缺陷如果是
        // "同一个声音被拆成多条"，只改描述、不归并名字的话，表里那条重复记录照样在，
        // 下一轮验收员一眼看到的还是同一个毛病。
        for (const patch of Array.isArray(patched.data?.patches) ? patched.data.patches : []) {
          const canonical = String(patch?.speaker || "").trim();
          for (const raw of Array.isArray(patch?.aliases) ? patch.aliases : []) {
            const alias = String(raw || "").trim();
            if (alias && canonical && alias !== canonical && !aliasOf.has(alias)) aliasOf.set(alias, canonical);
          }
        }
        report("status", `声线描述定点修补 ${patched.data?.patches?.length || 0} 处（其余原样保留）`);
      } else if (verdict.noChange) {
        // 用户定稿口径⑤：空 patches ＝ 模型明确回答"没有要改的" → 当场收敛，带已知风险继续。
        // 绝不退回整片重算：实测就是「空 patches → 整片重算 → 重算撞硬阻断」把任务钉死在 sound 阶段。
        // 也不假装缺陷已修——缺陷原样留在描述表里，靠 knownRisks 让客户端看得见、由人工决定要不要补。
        convergedWithoutRecompute = true;
        job.knownRisks = [
          ...(Array.isArray(job.knownRisks) ? job.knownRisks : []),
          {
            stage: "A7 声音设计",
            reason: "交接验收打回后，声线定点修补答复「没有可修补的处」，已按定稿收敛放行（未整片重算）",
            items: [`声线缺陷未修｜${String(rejectFeedback || "").slice(0, 200)}`],
            at: new Date().toISOString(),
          },
        ];
        report("warning", `声线定点修补没有可修补的处（${verdict.reason}）——按定稿带已知风险继续，不再整片重算`);
      } else {
        report("warning", `声线定点修补不可用（${verdict.reason}），退回整片重算（最多 1 次）`);
      }
    }
    // 整片重算（首次生成 / 修补输出不可用后的一次重算）：让模型把「说话人 → 声线描述」一次性给全。
    // 修补已落地或已收敛就不再重算——重算会把刚定点改好的条目连同没问题的条目一起重写，
    // 下一轮验收员又挑出新毛病（"定点修补优先"要避免的正是这个），也会把已经收敛的阶段重新点着。
    if (!patchedOk && !convergedWithoutRecompute) {
      // 非返工轮只让模型补缺口（已有的声线——尤其是用户手填的——不进模型视野，免得被改）；
      // 返工轮给全表：验收点名的缺陷可能就落在已有条目上，不给全表就修不了。
      const llmTargets = mustRedo ? targets : needDescription;
      const result = await runAgent({
        name: "sound",
        user: await withBrief(job, "A7", buildVoiceUser(job, llmTargets, voiceDescriptions, rejectFeedback), { stage: "sound" }),
        settings,
        validate: (data) => validateVoices(data, llmTargets),
        maxTokens: 3072,
        signal,
        log: (msg) => report("warning", `声线描述重试：${msg}`),
      });
      if (result.ok) {
        // 模型可能另起一个称呼（例如回「神秘声音」而不是注册表正名「观澜」）：先过一遍注册表归一
        // （dialogue.resolveSpeakerName 认得别名、括注、以及"全片唯一的无实体角色"这条线索），
        // 否则模型造的名字会和正名各占一条声线——正是本片被验收判"同一声音拆成多条"的原因。
        const entries = (Array.isArray(result.data?.voices) ? result.data.voices : []).map((voice) => {
          const name = String(voice?.speaker || "").trim();
          const canonical = name ? resolveSpeakerName(job, name) : "";
          return { ...voice, speaker: canonical || name };
        });
        const aligned = alignVoiceEntries(entries, targets, Object.keys(voiceDescriptions));
        for (const [name, desc] of Object.entries(aligned.descriptions)) {
          // 返工轮：验收点名的缺陷必须真改，故本轮产出优先于注册表旧值（否则"打回重做"等于没改）；
          // 非返工轮：只填缺口，用户手填的声线一律不动。
          if (mustRedo || !voiceDescriptions[name]) voiceDescriptions[name] = desc;
        }
        for (const [alias, canonical] of aligned.aliasOf) {
          if (!aliasOf.has(alias)) aliasOf.set(alias, canonical);
        }
      } else if (String(result.error || "").includes("已取消")) {
        return { ok: false, aborted: true, error: "已取消" };
      } else {
        report("warning", `声线描述Agent失败（${result.error}）——按角色表性别兜底，不停任务`);
      }
    }
  }

  // 5) 就地归并：把仍用别名称呼的说话人改成正名（观澜/祂/那声/伴随骂声 只留一条声线）。
  // 这一步必须在写注册表之前：绑定表、声线描述、下游 H3 提示词、验收门覆盖校验读的都是同一个名字。
  if (aliasOf.size) {
    // 「只保留一条」：别名条目的描述折进正名后必须从表里删掉——表里留着同一个声音的两条记录，
    // 下一轮验收员照样会报"同一声音被拆成多条、音色冲突"（本片就是被这条反复打回的）。
    for (const [alias, canonical] of aliasOf) {
      if (alias === canonical || !voiceDescriptions[alias]) continue;
      if (!voiceDescriptions[canonical]) voiceDescriptions[canonical] = voiceDescriptions[alias];
      delete voiceDescriptions[alias];
    }
    let rewritten = 0;
    for (const segment of segments) {
      for (const line of Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : []) {
        const speaker = String(line?.speaker || "").trim();
        const canonical = speaker ? aliasOf.get(speaker) : "";
        if (canonical && canonical !== speaker) {
          line.speaker = canonical;
          rewritten += 1;
        }
      }
    }
    // 名字改写后绑定表跟着刷新（静默，不重复报警）：表里的说话人必须与台词里的称呼一致
    bindings = computeAllBindings({ announce: false });
    boundSpeakers = new Set(bindings.map((b) => b.speaker));
    const merged = [...aliasOf].filter(([alias, canonical]) => alias !== canonical);
    if (merged.length) {
      report(
        "status",
        `同一说话对象的称呼已归并：${merged.map(([alias, canonical]) => `${alias}→${canonical}`).join("、")}（共改写 ${rewritten} 句台词的说话人）`,
      );
    }
  }

  // 6) 缺口兜底：LLM 没能覆盖的说话人补描述 + knownRisks + 警告，然后照常往下走。
  // 这一步只管具名说话人；非具名临时声源（unnamed）不在 stillMissing 里——它们本就不该有锚定声线。
  const { needDescription: stillMissing, unnamed } = collectVoiceTargets(job, segments, {
    bound: boundSpeakers,
    descriptions: voiceDescriptions,
    aliasOf,
  });
  degradeUncoveredVoices(job, stillMissing, voiceDescriptions, report);

  // 7) 双写注册表（文件+快照）
  await writeRegistry(job, "soundRegistry", { bindings, voiceDescriptions }, { persist });
  const described = Object.keys(voiceDescriptions);
  report(
    "status",
    `声音设计完成：${bindings.length} 条声线绑定（${boundSpeakers.size ? [...boundSpeakers].join("、") : "无注册音色"}）、${described.length} 条声线描述（${described.join("、") || "无"}）；环境音由 A10 视频提示词负责，本阶段不再产出声景方案${unnamed.length ? `；${unnamed.length} 个非具名临时声源（${unnamed.slice(0, 8).join("、")}）不锚定，音色由 H3 按提示词现场生成` : ""}`,
  );
  // 返回值永不带 ok:false/degraded：两者都会让 _runAgentStage 把阶段标 failed 并停拍。
  return { ok: true, bindings, voiceDescriptions };
}
