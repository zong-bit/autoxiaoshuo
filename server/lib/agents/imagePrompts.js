// A9 图片提示词师（期8方案二）：为缺参考图的角色/道具生成文生图提示词，写回 segment.imagePrompts。
// 与导演细化的分工：细化仍顺带产出 imagePrompts 雏形（早于注册表、看不到锚点）；
// A9 在 A2/A3/A4 注册表齐后跑，读外貌锚点/道具锚点转写成生图语言，覆盖或补齐雏形——
// 这是"独立后置调用"决策（用户确认：质量优先，多一次 LLM 调用）。
// 不新增注册表 kind：imagePrompts 是逐段字段，直接写回 job.segments[i]（DAG 只挂阶段状态）。
// 失败降级：A9 失败保留细化雏形，不弄挂任务。
import { runAgent } from "./base.js";
import { withBrief } from "../job/teamDialogue.js";
import { visualBibleBlock } from "../visualBible.js";
import { normalizeRegistry } from "../registries/schema.js";
import { assetAlreadyExists, needsPropImage, propAppearance } from "../job/io.js";
// 出场判据/认名规则与 P2 缺失清单共用一份实现（它们必须同口径，见下面 collectMissingTargets 注释）
import { appearingCharacterNames, nameAppears, propSegmentCounts } from "../job/assets.js";
import { displayOnlyNote } from "./props.js";

const MAX_ITEMS = 12; // 单次请求的缺图条目上限（防 user 爆炸）

// 收集缺参考图的角色/道具（注册表名 ∪ 出场人物，图片库无对应 label 图才算缺）
export function collectMissingTargets(job) {
  const images = job.images || [];
  const characters = normalizeRegistry("characterRegistry", job.registries?.characterRegistry || {}).characters;
  const props = normalizeRegistry("propRegistry", job.registries?.propRegistry || {}).props;
  const castNames = new Set((job.cast || []).map((c) => String(c?.name || "").trim()).filter(Boolean));
  // 出场判据与 P2 缺失清单**共用一份**（分段出场人物 ∪ 骨架出场人物）：此前这里只认分段名单 +
  // 子串互含，而回写分段时又退回逐字匹配 —— 两端口径不一致，收出来的 5 个缺图角色一条都写不回去。
  const appearing = appearingCharacterNames(job);
  const targets = [];
  const seen = new Set();
  for (const c of characters) {
    const name = String(c.name || "").trim();
    if (!name || seen.has(`character:${name}`)) continue;
    // 只处理"本片出场或角色简表里有"的角色（注册表里可能有骨架提到但没出场的）。
    // 出场判定放宽到子串互含：注册表名「磨刀男人」与分段名「男人/磨刀男」是同一人，
    // 精确匹配会漏判→A9 不给生成参考图→位置图阶段找不到图整场景跳过（用户报"角色丢失直接跳过"）。
    // 同时按包含关系认名：注册表写「小女孩」、分段写「女孩」，逐字比对会判成两个人。
    if (!castNames.has(name) && !nameAppears(name, appearing)) continue;
    // 无实体角色（只闻其声）：没有形象，不出参考图
    if (c.voiceOnly === true) continue;
    if (assetAlreadyExists({ type: "character", name }, images)) continue;
    seen.add(`character:${name}`);
    targets.push({
      type: "character",
      name,
      // 年龄/身高单列出身位：A10 的身高硬规则要求写进 subject_definitions，
      // 而身高只有出现在生图提示词里，A10 才有据可依（此前只给了 build 一行字符串）
      anchor: [
        c.appearanceAnchor,
        c.age ? `年龄：${c.age}` : "",
        c.height ? `身高：${c.height}` : "",
        c.wardrobe,
        c.build,
      ].filter(Boolean).join("；"),
    });
  }
  // 道具按分类字段筛（用户 2026-09-15 定稿）：只有「需锚定」（recurring，出现在 ≥2 个不同分段）的
  // 道具才要单品图，一次性道具交给视频模型现场生成，不该在这里占一条生图提示词名额（名额只有 12 条，
  // 角色优先）。判据由 needsPropImage 统一把关：优先读注册表里的分类字段，字段缺失才退回跨段统计。
  const propCounts = propSegmentCounts(job);
  for (const p of props) {
    const name = String(p.name || "").trim();
    if (!name || seen.has(`prop:${name}`)) continue;
    if (assetAlreadyExists({ type: "prop", name }, images)) continue;
    if (!needsPropImage(p, propCounts.get(name) || 0)) continue;
    seen.add(`prop:${name}`);
    targets.push({ type: "prop", name, anchor: [propAppearance(p), p.trajectory].filter(Boolean).join("；") });
  }
  return targets.slice(0, MAX_ITEMS);
}

// 构建 user：缺图清单（含注册表锚点）+ 出场上下文，动态素材全在 user（缓存铁律）
export function buildImagePromptUser(job, targets, rejectFeedback = "") {
  const skelLines = [];
  (job.registries?.narrativeSkeleton?.chapters || []).forEach((c, i) => {
    skelLines.push(`${i + 1}. [${c.location || "-"}] 出场：${(c.characters || []).join("、") || "-"}；道具：${(c.props || []).join("、") || "-"}；${String(c.summary || "").slice(0, 80)}`);
  });
  const targetLines = targets.map((t) =>
    `- type=${t.type} name=${t.name} 锚点=${t.anchor || "（注册表无锚点，从原文推导，不得编造）"}`,
  );
  // A0 风格圣经：参考图提示词的色调/材质必须与全片一致（此前缺注入，角色图/道具图风格漂移）
  const bible = job.registries?.visualBible;
  return [
    `【缺参考图条目清单（逐条输出，name 必须逐字一致）】\n${targetLines.join("\n")}`,
    bible ? visualBibleBlock(bible) : "",
    skelLines.length ? `【叙事骨架（出场上下文）】\n${skelLines.join("\n")}` : "",
    `【小说原文节选】\n${String(job.story || "").slice(0, 4000)}`,
    rejectFeedback ? `${rejectFeedback}\n（上一轮交接验收打回的问题，本轮必须逐条修正）` : "",
  ].filter(Boolean).join("\n\n");
}

// 校验：至少一条有效；每条 type/name/prompt 合法且 name 在清单里
export function validateImagePrompts(data, targets) {
  const list = Array.isArray(data?.prompts) ? data.prompts : [];
  const allowed = new Set(targets.map((t) => `${t.type}:${t.name}`));
  const usable = list.filter(
    (p) => p && (p.type === "character" || p.type === "prop") && allowed.has(`${p.type}:${String(p.name || "").trim()}`) && String(p.prompt || "").trim().length >= 20,
  );
  if (!usable.length) return { ok: false, error: "没有任何一条合法的图片提示词（检查 name 是否与清单逐字一致、prompt 是否≥20字）" };
  return { ok: true, usable };
}

// 合并写回：命中段（角色=出场人物含该名；道具=段文本提及该名）更新/追加 imagePrompts。
// needsGeneration=false（已有图）的条目绝不覆盖。
export function mergeImagePromptsIntoSegments(job, usable) {
  const touched = [];
  // 仅展示道具（propRegistry.interactive === false）的说明后缀：让它随提示词一起流到生图/视频提示词，
  // 模型和画面校验都能看到"这个可以不要"（用户定稿 2026-09-13：不必为一次性陈设死磕）。
  const propByName = new Map(
    (job.registries?.propRegistry?.props || []).map((p) => [String(p?.name || "").trim(), p]),
  );
  // 角色别名表（注册表名 → 该角色的全部称呼）：段分判定必须宽容。
  // 实测根因（2026-09-16 任务停拍）：骨架写「磨刀人甲」、分段写「磨刀的男人」、注册表里两个名字各存一份，
  // 逐字比对必然判"本段没出场" → 提示词一条都落不进去（日志「为 3/3 个缺图条目写提示词，覆盖 0 段」），
  // 验收员随即判"标注的段与该角色真正出场的段不符"、来回打回直到停拍。
  const aliasesOf = new Map();
  for (const card of job.registries?.characterRegistry?.characters || []) {
    const name = String(card?.name || "").trim();
    if (!name) continue;
    const list = [name, ...(Array.isArray(card?.aliases) ? card.aliases : [])]
      .map((value) => String(value || "").trim())
      .filter(Boolean);
    aliasesOf.set(name, [...new Set(list)]);
  }
  const coverage = {};
  for (let i = 0; i < (job.segments || []).length; i += 1) {
    const segment = job.segments[i];
    const list = Array.isArray(segment.imagePrompts) ? segment.imagePrompts : [];
    const text = `${segment.storyText || ""} ${segment.summary || ""} ${(segment.dialogueLines || []).join(" ")} ${segment.tailFramePrediction || ""}`;
    const segNames = (segment.characters || []).map((n) => String(n || "").trim()).filter(Boolean);
    let changed = false;
    for (const item of usable) {
      const name = String(item.name || "").trim();
      if (!name) continue;
      const aliases = item.type === "character" ? aliasesOf.get(name) || [name] : [name];
      const hit = aliases.some((alias) =>
        item.type === "character"
          ? nameAppears(alias, segNames) || text.includes(alias)
          : text.includes(alias),
      );
      if (!hit) continue;
      const promptText =
        item.type === "prop"
          ? `${String(item.prompt || "")}${displayOnlyNote(propByName.get(name)?.interactive)}`
          : String(item.prompt || "");
      coverage[`${item.type}/${name}`] = coverage[`${item.type}/${name}`] || [];
      coverage[`${item.type}/${name}`].push(i + 1);
      const existing = list.find((p) => p.type === item.type && String(p.name || "").trim() === name);
      if (existing) {
        // 已有参考图（needsGeneration=false）的条目是"本段涉及但不缺图"的记录，绝不能被覆盖做废
        if (existing.needsGeneration === false) continue;
        if (String(existing.prompt || "") !== promptText) {
          existing.prompt = promptText;
          changed = true;
        }
        continue;
      }
      list.push({
        type: item.type,
        name,
        prompt: promptText,
        needsGeneration: true,
        reason: String(item.reason || "A9 依据注册表锚点生成"),
      });
      changed = true;
    }
    if (changed) {
      segment.imagePrompts = list;
      touched.push(segment.title || segment.id || "");
    }
  }
  // 段分留档（job.imagePromptCoverage）：由程序按"本段原文/人物名单是否命中"推导，
  // 供 A9 的验收门展示——验收员此前是照段上旧数据核对，必然判"标注的段与真正出场的段不符"
  //（实测同一个磨刀人被写成两个名字，段分全乱，反复打回直到停拍）。
  job.imagePromptCoverage = coverage;
  return touched;
}

// { job, settings, addEvent, persist, signal } → { ok, skipped?, designed?, degraded? }
export async function runImagePromptsStage({ job, settings, addEvent = null, persist = null, signal = null, rejectFeedback = "" }) {
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  if (!job.segments?.length) return { ok: true, skipped: true, reason: "无分段" };
  const targets = collectMissingTargets(job);
  if (!targets.length) {
    report("status", "图片提示词师：角色/道具参考图齐全，无需补写提示词");
    return { ok: true, skipped: true, reason: "无缺图条目" };
  }
  const result = await runAgent({
    name: "imagePrompts",
    user: await withBrief(job, "A9", buildImagePromptUser(job, targets, rejectFeedback), { stage: "imagePrompts" }),
    settings,
    maxTokens: 8192,
    signal,
    validate: (data) => validateImagePrompts(data, targets),
    log: (msg) => report("warning", `图片提示词重试：${msg}`),
  });
  if (!result.ok) {
    report("warning", `图片提示词师失败（${result.error}），保留导演细化阶段的提示词雏形`);
    return { ok: false, degraded: true, error: result.error };
  }
  const usable = result.data.prompts.filter(
    (p) => p && (p.type === "character" || p.type === "prop") && String(p.prompt || "").trim(),
  );
  const touched = mergeImagePromptsIntoSegments(job, usable);
  if (typeof persist === "function") persist(job);
  report("status", `图片提示词师：为 ${usable.length}/${targets.length} 个缺图条目按注册表锚点写提示词，覆盖 ${touched.length} 段`);
  return { ok: true, designed: usable.length, targets: targets.length };
}
