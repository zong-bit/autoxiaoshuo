// 工具层（程序实现，只做结构）：call_agent / call_media / read_state / list_state。
// 铁律：失败如实回报，程序不代跑、不补结果、不把"看起来成功"当成功。
//
// ───────── 2026-10-09：两条结构性修复（背景＝事故 job-d10743 + 用户的批评）─────────
// ① **总控不再"用段号说话"**：凡按段发起的 call_agent（带 segment 参数）——这里在**唯一入口**先把段号解析成
//    程序确定的【本段锚】（段号/segId/原文句区间/场景/标题，由 materials.buildSubAgentMaterials 注入），
//    并**如实校验**"参数段号 ↔ 自由文本里写的段号"是否冲突（不一致＝返回失败，不执行）。这是**结构校验**，不判内容。
//    事故：段1 的提示词里躺着段5/6 的台词（13 行、去标点 340 字）一路出片——根因是总控拿段号在自由文本里说话、程序不校验。
// ② **让模型"只写它要写的内容"**（把 JSON 装配收回程序）：试点＝`segment`（结构最简单：每段 6 个标量字段）。
//    模型按【输出格式】写**纯内容**块（分隔标记 `@@段` + 小标题），程序（materials.parseSegmentPlain）装配成
//    与老产物**逐字段一致**的 segments.json（文件/字段名不变）。解析失败如实报错；老 JSON 契约仍兜底。
//    事故：剧本 agent 被要求一次输出整章 JSON，5 次都少写最后一个 `}` → 整份解析失败。
import fs from "node:fs/promises";
import path from "node:path";
import { createHash } from "node:crypto";
import { PROMPTS_DIR, stateFile, segmentRel, SEG, parseSegIndex, isSegIndex } from "./paths.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { writeState, readState, readTextState, listState, segmentStatus, updateState } from "./state.js";
// 后台长任务（用户 2026-10-24）：总控查状态用；实现在 lib/background.js（唯一一份）。
import { getTask, listTasks, startTask } from "./background.js";
import { splitSentences } from "./sentences.js";
import { sceneUnitRanges, structureUnitNumbers, lastContentUnit } from "./unitStructure.js";
// 段时长的**唯一口径**（按台词字数/动作句数算）：碎段合并时用它判断"这段实际只够几秒"。
import { estimateSegmentSeconds } from "./duration.js";
import { normalizeImagePaths } from "./tables.js";
import { validateStructure } from "./validate.js";
import { logEvent } from "./log.js";
import { runEnrich } from "./enrich.js";
import { runActing } from "./acting.js";
import { runTransitions } from "./transitions.js";
import { runShotsDesign } from "./shots.js";
import { agentSkillNotes, agentSkillDirectives } from "./skills.js";
import { listUserRefFacts } from "./userRefFacts.js";
import { runQc, QC_AGENTS } from "./qc.js";
import { runMedia } from "./media.js";
import { executeStructureOps, readRestructureLedger, setSegmentDuration, patchSegmentBounds, patchSegmentField } from "./segmentRestructure.js";
import { patchTableEntry } from "./tablePatch.js";
import { setDirectorLock } from "./directorLocks.js";
// 改剧本源头（唯一通道）：人工意见与原文冲突时，先改 story.txt 的那一句，再让受影响的下游重做（见 sourceEdit.js）。
import { readStoryUnits, rewriteStoryUnits } from "./sourceEdit.js";
import { runSceneVariantTool } from "./sceneVariant.js";
import { fixVideoTool } from "./videoFix.js";
import { subAgentToolRunner, subAgentToolsDoc, resolveSubAgentToolRounds, agentUsesTools } from "./subAgentTools.js";
import { runSoundPatch } from "./soundPatch.js";
import { assignSegmentIds } from "./segmentIdentity.js";
// 段结构：唯一落盘口（写 _bounds.json + 作废受影响段签名）+ 整表重切护栏。
import { commitSegments, guardSegmentsRewrite } from "./segmentStructure.js";
// 台词归属（2026-11-05）：由**程序建表**（剧本归属 + 原文句区间），不再让台词 agent 重出整表。
import { buildDialogueTable } from "./dialogueOwners.js";
import { readFileTool, listDirTool, writeFileTool, runCommandTool, readLogTool, readSessionTool, readSkillTool } from "./agentTools.js";
import { buildSubAgentMaterials, segmentAnchorFacts, segmentMentions, parseSegmentPlain, SEGMENT_PLAIN_FORMAT, repairSegmentPlainDurations, parseScriptPlain, SCRIPT_PLAIN_FORMAT, parseRolesPlain, ROLES_PLAIN_FORMAT, parseScenesPlain, SCENES_PLAIN_FORMAT, parsePropsPlain, PROPS_PLAIN_FORMAT } from "./materials.js";
import { checkScriptGrounding, checkSceneHeaders } from "./grounding.js";
import { recordMediaCall, decideById } from "./handlingChain.js";
import { saveSceneRegistry, registrySummary } from "./positions.js";
import { runPrevisSpace, patchPrevisSpace, addPrevisDetail } from "./previsSpace.js";
import {
  runPrevisScenesTool, approvePrevisScenesTool, runPrevisSceneCamTool, runPrevisModelTool,
  runPrevisShotsTool, runPrevisPromptTool, patchPrevisSlotsTool,
} from "./previsPipeline.js";
import { upsertCharacter, readCharacters, matchCharacter, missingFields } from "./characters.js";
import { appendMessage } from "./conversation.js";
import { logIssue } from "./issues.js";

// 逐条比对的**规范化字符串**（键序无关；`image` 是运行时生成图登记，不参与"内容是否被改"的判定）。
function canonValue(v) {
  if (Array.isArray(v)) return `[${v.map(canonValue).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v).filter((k) => k !== "image").sort().map((k) => `${JSON.stringify(k)}:${canonValue(v[k])}`).join(",")}}`;
  }
  return JSON.stringify(v ?? null);
}
// 两条条目之间**被改动的内容字段**（不含 image；空数组＝内容一致）。供「定点护栏」逐条比对用。
function changedFields(prev, item) {
  const keys = new Set([...Object.keys(prev || {}), ...Object.keys(item || {})]);
  keys.delete("image");
  const out = [];
  for (const k of keys) if (canonValue(prev?.[k]) !== canonValue(item?.[k])) out.push(k);
  return out;
}

// ───────── 两步式「复用内容、只重跑结构步」的唯一口径（结构，不判内容）─────────
// 背景：内容步（切段/角色内容/场景内容…）已经把内容写好落盘；结构步（标注/映射）失败后如果整条重跑，
//   内容会被重写一遍（慢，而且可能与上次不同）。这里记下**内容步的输入签名 + 内容文件哈希 + 上次结构步的具体错误**：
//   重试时签名与哈希都没变 → 复用该内容，只重跑结构步，并把上次的错误作为一条事实附给结构步；
//   内容变了（任务/材料变了，或文件被人改过）→ 照旧重跑内容步。
function signatureOf(parts) {
  return createHash("sha1").update(parts.map((x) => String(x ?? "")).join("\u0000")).digest("hex");
}
function contentHashOf(text) {
  return createHash("sha1").update(String(text ?? "")).digest("hex");
}
async function readContentMeta(jobId, contentRel) {
  const res = await readTextState(jobId, `${contentRel}.meta.json`).catch(() => ({ ok: false }));
  if (!res.ok) return null;
  try { return JSON.parse(res.text); } catch { return null; }
}
async function writeContentMeta(jobId, contentRel, meta) {
  const file = stateFile(jobId, `${contentRel}.meta.json`);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(meta, null, 2)}\n`, "utf8");
}
async function loadReusableContent(jobId, contentRel, sig) {
  const res = await readTextState(jobId, contentRel).catch(() => ({ ok: false }));
  const text = res.ok ? String(res.text || "").trim() : "";
  if (!text) return { ok: false, text: "", meta: null };
  const meta = await readContentMeta(jobId, contentRel);
  if (!meta || meta.sig !== sig || meta.hash !== contentHashOf(text)) return { ok: false, text, meta };
  return { ok: true, text, meta };
}

// 子 agent 注册表（**唯一一份**）：role → 提示词文件 + 产物落盘路径 + 结果数组字段。
// 提示词全部来自 v2/prompts/（自包含，从旧仓库复制而来）。
// enrich（段内细化）产物不是数组（是 prompt.h3.txt + refs.json），由 enrich.js 专属处理，故只登记 prompt。
export const SUB_AGENTS = {
  roles: {
    // 两步式**没有单步 prompt**：内容步用 twoStep.contentPrompt、结构步用 twoStep.structPrompt；
    //   旧的单步 `agents/characters.txt` 从未被读到（twoStep 分支用不到 spec.prompt）→ 2026-10-11 审计已删，这里留空。
    output: "roles.json", key: "characters", plain: "roles", wholeTable: true,
    // —— 「两个 agent」（用户 2026-10-10 定）：内容 agent 只写内容（落单独文件 content/roles.md）→
    //    结构 agent 只做结构（把内容原样映射成内容块）→ 程序按字段表装配 roles.json。
    //    为什么拆：让"创作"不被字段/JSON 干扰；"哪句话填哪个字段"这种语义映射交给结构 agent（程序做不了）。
    // plainFormat：结构步要照抄的「内容块格式说明」（每个 twoStep 环节各带各的，不许共用）。
    twoStep: { contentPrompt: "agents/roles.content.txt", structPrompt: "agents/roles.struct.txt", plainFormat: ROLES_PLAIN_FORMAT },
  },
  scenes: {
    // 同 roles：两步式只用 twoStep 的两个提示词（旧 `agents/scenes.txt` 已删）。
    output: "scenes.json", key: "scenes", plain: "scenes", wholeTable: true,
    // 两步式（与角色表同一套）：内容步只写内容 → 结构步映射成内容块 → 程序装配。
    twoStep: { contentPrompt: "agents/scenes.content.txt", structPrompt: "agents/scenes.struct.txt", plainFormat: SCENES_PLAIN_FORMAT },
  },
  props: {
    // 同 roles：两步式只用 twoStep 的两个提示词（旧 `agents/props.txt` 已删）。
    output: "props.json", key: "props", plain: "props", wholeTable: true,
    twoStep: { contentPrompt: "agents/props.content.txt", structPrompt: "agents/props.struct.txt", plainFormat: PROPS_PLAIN_FORMAT },
  },
  // segment：产物 segments.json（数组 key=segments）。
  // 分段拆两步（用户 2026-10-24 定）：**切段**（agents/segment.cut.txt，内容）+ **标注**（agents/segment.annotate.txt，结构），
  //   由下方 roleName==="segment" 分支处理；旧的单步 agents/segment.txt 已删（切换段/标注职责）。
  segment: { output: "segments.json", key: "segments", plain: "segment" },
  enrich: { prompt: "agents/enrich.txt" },
  // 表演细化（从 enrich 拆出，用户 2026-10-12 定）：只读 07、只做表演，落 acting.md（由 acting.js 专属处理）。
  "enrich:acting": { prompt: "agents/acting.txt" },
  // —— v0.9.0 补齐「小说→剧本化→…→成片」链路缺失环节（提示词自旧仓库只读复制）——
  // script：编剧定稿全片剧本（内容事实来源）；产物 script.json 是 {scenes:[...]} 数组。
  // mergeBy：**按场次分批产出**（2026-10-08 用户定）。剧本曾被要求"一次输出整章" → 单次 1.1万–1.4万字符，
  //   实测 5 次全部少写最后一个根 `}`（JSON 解析失败）；唯一成功那次只输出 368 字符（1 场）。
  //   所以改成"一次只写 1–2 场"，由程序按 `location` **合并**（铁律：只合并 + 如实报缺，不判内容好坏）。
  script: { prompt: "agents/script.txt", output: "script.json", key: "scenes", mergeBy: "location", plain: "script" },
  // style：全片视觉圣经（色调/材质/时代质感/negativeStyle/locationMoods…）；产物是**整份对象**（无数组 key）。
  style: { prompt: "agents/style.txt", output: "style.json" },
  // sound：声线绑定（说话人 → 固定声线描述）；产物 {bindings, voiceDescriptions}（对象）。
  sound: { prompt: "agents/sound.txt", output: "sound.json" },
  // sound:patch：声线返工修补（只改缺陷清单点到的说话人）；由 soundPatch.js 专属处理（要合并进 sound.json）。
  // dialogue：台词归属（别名/代词归位、无实体声音固定标签、剧本为权威）；产物对象。
  dialogue: { prompt: "agents/dialogue.txt", output: "dialogue.json" },
};

export async function loadPrompt(rel) {
  return fs.readFile(path.join(PROMPTS_DIR, rel), "utf8");
}

// 子 agent 输出解析（**唯一入口**）：声明了 `plain` 契约的角色（试点＝segment/script）**先按纯内容解析**
// （模型只写内容块、程序装配结构，见 materials.parseSegmentPlain / parseScriptPlain）；解析不出块时
// **兜底按 JSON 解析**（老契约 / 模型没听新格式时不至于白跑）。两者都失败 → 抛错，由调用方**如实报**。
// 返回 { parsed, from, plainError }；from ∈ "plain" | "json" | "json-fallback"（调用方如实记日志）。
function parseAgentOutput(spec, text) {
  const plainParsers = { segment: parseSegmentPlain, script: parseScriptPlain, roles: parseRolesPlain, scenes: parseScenesPlain, props: parsePropsPlain };
  const parser = plainParsers[spec.plain];
  if (parser) {
    try {
      return { parsed: parser(text), from: "plain", plainError: "" };
    } catch (plainError) {
      try {
        return { parsed: extractJson(text), from: "json-fallback", plainError: String(plainError?.message || plainError) };
      } catch (jsonError) {
        throw new Error(`纯内容解析失败（${plainError.message}）；JSON 兜底也失败（${jsonError.message}）`);
      }
    }
  }
  return { parsed: extractJson(text), from: "json", plainError: "" };
}

// 分段子 agent 的输入材料（程序只做结构）：原文 → 编号句子；再把已产出的名称清单附上。
// unitsTotal 回给调用方，供结构校验判断"区间有没有漏句"。没有 story.txt 时如实说明、不造。
// ───────── 材料装配已收拢到唯一一份：lib/materials.js（SUBAGENT_MATERIALS 角色→材料表）─────────
// 每个角色该拿到什么材料只在那张表里声明（P0 根因修复：script/style/sound/dialogue/transitions
// 以前什么都不附，只剩总控 scope → script 凭空编）。这里不再按角色散写 if。


// call_agent：起一个子 agent（独立会话），结构化结果落进 state，回「结果摘要 + 落到哪」。
export async function callAgent(args = {}, ctx) {
  const { role, task, scope } = args || {};
  const roleName = String(role || "").trim();

  // —— 按段调用的**如实校验**（结构校验，唯一入口；见 materials.js 的 segmentAnchorFacts 头注）——
  // 事故 job-d10743：总控"拿着段号在自由文本里说话"，程序不校验"这一段到底指谁" → 段号一旦错位就传播
  //   （段1 的提示词里躺着段5/6 的台词，一路出片）。这里只做两件**结构**事（不看内容好坏）：
  //   ① 参数段号必须在 segments.json 里真实存在（否则拿不到锚）；
  //   ② 参数段号不得与自由文本（task/scope）里写的段号冲突——文本里提到的段号**一个都不等于**参数段号时才判冲突
  //      （文本里若同时出现本段号，说明只是顺带提到别的段，不算冲突，避免误报）。
  //   命中 → **如实返回失败、不执行**（交总控按程序给的【本段锚】改口径后重发）；程序不代跑、不猜、不静默。
  const segArg = parseSegIndex(args?.segment ?? args?.index);
  const segArgGiven = isSegIndex(segArg);
  if (segArgGiven) {
    const anchor = await segmentAnchorFacts(ctx.jobId, segArg);
    if (!anchor.ok) {
      const error = `按段调用（${roleName}）的段号不成立：${anchor.error}`;
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0, segArg, error });
      return { ok: false, tool: "call_agent", role: roleName, error, note: "程序不代跑：段号对不上就不执行" };
    }
    const mentions = segmentMentions(`${String(task || "")}\n${String(scope || "")}`);
    if (mentions.length && !mentions.includes(segArg)) {
      const error = `参数段号与自由文本里写的段号不一致：参数 segment=${segArg}，但 task/scope 里写到第 ${mentions.join("、")} 段`
        + `（本段锚＝第 ${segArg} 段，segId=${anchor.segId}，原文第 ${anchor.seg.startUnit}–${anchor.seg.endUnit} 句）。`
        + `段号不许自己换算——请以程序给的【本段锚】为准改口径后重发。`;
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0,
        segArg, mentioned: mentions, error, task: String(task || "").slice(0, 200),
      });
      return { ok: false, tool: "call_agent", role: roleName, error, note: "结构校验：参数段号 ↔ 自由文本段号不一致，如实拒绝（程序不代跑）" };
    }
  }

  // 质检角色（T8）：每个质检一个独立 agent id + 独立 system + 独立会话，走它自己的实现（qc.js）。
  if (QC_AGENTS[roleName]) return runQc(args, ctx);
  // 段内细化（enrich）产物不是数组（是 prompt.h3.txt + refs.json），由 enrich.js 专属处理，故只登记 prompt。
  if (roleName === "enrich") return runEnrich(args, ctx);
  // 表演细化（enrich:acting）：从 enrich 拆出的**只做表演**的一步（用户 2026-10-12 定：每轮只读一个技能）。
  if (roleName === "enrich:acting") return runActing(args, ctx);
  // 转场设计（transitions）产物是 transitions.json（设计 + 转场图提示词），由 transitions.js 专属处理。
  if (roleName === "transitions") return runTransitions(args, ctx);
  // 声线返工修补（sound:patch）要合并进 sound.json，由 soundPatch.js 专属处理。
  if (roleName === "sound:patch") return runSoundPatch(args, ctx);
  // 台词归属（dialogue）：**不再让模型重出整表**（用户 2026-11-05 挖到根因后定）。
  //   整表重出会重排段号/截断/反复读文件撞工具轮数上限；而且剧本分批合并丢了场次时它也补不回来。
  //   现在统一走程序建表：原文台词行为主源（`说话人：台词`）+ 剧本补规范说话人；
  //   总控调 call_agent(role:"dialogue") 时直接拿到"已按原文重建好的表"的如实回执。
  if (roleName === "dialogue") {
    const built = await buildDialogueTable(ctx.jobId, { by: "conductor" })
      .catch((error) => ({ ok: false, error: String(error?.message || error) }));
    if (!built.ok) {
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0, error: built.error });
      return { ok: false, tool: "call_agent", role: roleName, error: built.error, note: "程序建表失败：如实报，不代跑" };
    }
    await logEvent(ctx.jobId, {
      type: "call_agent", agent: roleName, phase: "done", round: ctx.round || 0, derived: "build_dialogue_table",
      lines: built.lines, beats: built.beats, storyLines: built.storyLines,
      pending: (built.pending || []).length, unassigned: (built.unassigned || []).length, duplicates: (built.duplicates || []).length,
    });
    return {
      ok: true, tool: "call_agent", role: roleName, derived: "build_dialogue_table",
      lines: built.lines, storyLines: built.storyLines, beats: built.beats,
      pending: (built.pending || []).length, unassigned: (built.unassigned || []).length, duplicates: (built.duplicates || []).length,
      summary: `台词表已由程序按**原文台词行**重建：${built.lines} 行（原文台词 ${built.storyLines} 句、剧本 beat ${built.beats} 条）`
        + ((built.pending || []).length ? `；${built.pending.length} 句所在的原文还没切进段（切到会自动入表）` : "")
        + ((built.unassigned || []).length ? `；${built.unassigned.length} 句定位不到（已如实记录）` : ""),
    };
  }
  // 3D 预演的内容步（previs:space）：把场景拆成白模规格 + 机位/站位，由 previsSpace.js 专属处理
  //   （产物不是一份表，而是 scene3d/<场景>/space.json + 位置注册表）。
  if (roleName === "previs:space") return runPrevisSpace(args, ctx);
  // 镜头设计（previs:shotlist，用户 2026-11-16 定：**白模之前**先定"每段每镜拍什么"）：
  //   agent 只写内容层（无坐标），程序校验形状后落 `segments/<n>/shotlist.json`（见 lib/previsShotlist.js）。
  if (roleName === "previs:shotlist") {
    const { runShotlist } = await import("./previsShotlist.js");
    return runShotlist(args, ctx);
  }
  const spec = SUB_AGENTS[roleName];
  if (!spec) {
    const error = `未知子 agent：${roleName || "(空)"}（可选：${[...Object.keys(SUB_AGENTS), "enrich", "transitions", ...Object.keys(QC_AGENTS)].join("/")}）`;
    await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, ok: false, error });
    return { ok: false, tool: "call_agent", role: roleName, error, note: "程序不代跑、不造结果" };
  }
  const startedAt = Date.now();
  await logEvent(ctx.jobId, {
    type: "call_agent", agent: roleName, phase: "start", round: ctx.round || 0,
    task: String(task || ""), scopeChars: String(scope || "").length, startedAt,
  });

  // 工具协议只给"会就地改文件 / 需要自己读原文"的环节（见 subAgentTools.js 的 agentUsesTools / READONLY_TOOL_AGENTS）；
  // 纯生成且不依赖原文的环节（sound/sound:patch）不开。
  const useTools = agentUsesTools(roleName);
  // 单步环节的 base system＝spec.prompt；**两步式环节（roles/scenes/props）的 spec.prompt 是旧单步提示词、
  //   在 twoStep 分支里用不到**（用的是 contentPrompt + structPrompt）——那些旧文件已删，这里**不再读**它们
  //   （2026-10-11 审计：读进来又丢掉＝死文件，规则两头落空）。
  const system = [spec.prompt ? await loadPrompt(spec.prompt) : "", agentSkillNotes(roleName), useTools ? subAgentToolsDoc(roleName) : ""].filter(Boolean).join("\n\n");
  const facts = [
    `【任务】${String(task || "").trim()}`,
    scope ? `【范围/材料】\n${String(scope).trim()}` : "",
  ].filter(Boolean);
  // 材料装配（**唯一一份**：lib/materials.js 的「角色→材料清单」表）。role 不在表里的（不该有）＝空事实。
  // 带上 segment：**凡按段发起的调用，由程序在装配侧注入【本段锚】+本段原文切片**（见 materials.buildSubAgentMaterials）。
  const built = await buildSubAgentMaterials(roleName, ctx, { scope: String(scope || ""), segment: segArgGiven ? segArg : null });
  facts.push(...built.facts);
  // 技能点名（唯一实现见 skills.js 的 agentSkillDirectives）：登记了技能且开了 read_skill 的环节，
  //   程序在**当轮事实**里点名"开工先读"——不再全凭模型自觉（实测 sound 登记了技能却一次没读）。
  const skillDirective = agentSkillDirectives(roleName);
  if (skillDirective) facts.push(skillDirective);
  // 纯内容输出契约（segment/script）：由程序在**材料末尾**给出格式（模型只写内容、程序按 parseAgentOutput 装配结构，
  //   见 materials.js 的 SEGMENT_PLAIN_FORMAT / SCRIPT_PLAIN_FORMAT 头注）。放最后＝最后的指令最强，压过 system 里的 JSON 示例。
  // twoStep 环节（roles/scenes/props）**不在这里注入格式**：内容步只写内容（不给格式），
  //   格式由结构步单独拿（spec.twoStep.plainFormat，见下方 twoStep 分支）。
  if (!spec.twoStep) {
    // segment 已拆成"切段（内容）+ 标注（结构）"两步（用户 2026-10-24 定），格式只在标注步末尾注入，见下方 segment 分支。
    if (spec.plain === "script") facts.push(SCRIPT_PLAIN_FORMAT);
  }
  const unitsTotal = built.unitsTotal;
  // 段数漂移护栏（用户 2026-10-13）：**落盘前先记住上一版段数**，写完对比——分段前后段数偏离过大就**如实报出**。
  //   真事故 job-a1b92b：漏句 → 总控"整表重切" → **49 → 86 段（2.6 倍）**，而程序当时只报了"漏句"、
  //   **没有任何地方报"段数漂移"** → 没人拦、也没人知道。这条补上那个洞（只报，不改内容）。
  const prevSegCount = String(spec?.output || "") === "segments.json"
    ? (((await readState(ctx.jobId, "segments.json")).data?.segments) || []).length
    : 0;
  const images = built.images;

  // —— 「两个 agent」（用户 2026-10-10 定）：`spec.twoStep` 有值 → 先起**内容 agent**（只写内容，落单独一份文件），
  //    再起**结构 agent**（只做结构：把那份内容**原样**映射成内容块）。之后照旧走"解析 → 结构校验 → 落盘"，
  //    所以"结构 agent 的回复"就等于原来那一次 `askAgent` 的 `out.data.text`。
  //    为什么拆两个：让"创作"不被字段/JSON 干扰；"哪句话填哪个字段"这种语义映射交给结构 agent（那是判断，程序做不了）。
  let agentText = "";
  let agentSession = null; // 两段式时取"结构步"的会话；单段式取那一次调用的会话（下面日志要如实报工具轮数）
  // 解析失败后「按格式重出」要回到**同一个 agent、同一份 system**；由各分支登记，解析处统一用。
  let agentRoleId = "";
  let agentSystem = "";
  let retryFormatFact = "";
  // 内容产物的复用状态（见 signatureOf 头注）；只有两步式分支会赋值。
  let contentArtifact = null;
  let lastCutText = "";
  const rememberContentFailure = async (message) => {
    if (!contentArtifact) return;
    await writeContentMeta(ctx.jobId, contentArtifact.rel, { ...contentArtifact.meta, error: String(message || "") }).catch(() => {});
  };
  if (roleName === "segment") {
    // —— 分段拆两步（用户 2026-10-24 定：内容与结构分开）——
    //   ① 分段师（segment:cut）：只决定怎么切、每段多久、这段在演什么（纯文本）；
    //   ② 标注师（segment:annotate）：边界/秒数逐字照抄，只把 scene/characters/mode/title/summary 映射出来。
    //   为什么拆：切段是"按容量与动作节拍判断"，标注是"对着三张表映射"——混在一次输出里，
    //   模型会为了凑字段改了边界（实测：同一段被切两遍、句子区间对不上原文）。
    const cutPrompt = path.join(PROMPTS_DIR, "agents", "segment.cut.txt");
    const annPrompt = path.join(PROMPTS_DIR, "agents", "segment.annotate.txt");
    let cutSystem = "";
    let annSystem = "";
    try {
      cutSystem = [await fs.readFile(cutPrompt, "utf8"), agentSkillNotes("segment:cut")].filter(Boolean).join("\n\n");
      annSystem = [await fs.readFile(annPrompt, "utf8"), agentSkillNotes("segment:annotate")].filter(Boolean).join("\n\n");
    } catch (error) {
      return { ok: false, tool: "call_agent", role: roleName, error: `分段提示词读取失败：${String(error?.message || error)}`, note: "程序不代跑、不造结果" };
    }
    const contentRel = "content/segment.cut.md";
    const contentSig = signatureOf([...facts, cutSystem]);
    const reusable = await loadReusableContent(ctx.jobId, contentRel, contentSig);
    let cutText = "";
    if (reusable.ok) {
      // **复用切段结果**（内容签名与文件哈希都没变）：只重跑标注步，并把上次的具体错误附给它。
      cutText = reusable.text;
      contentArtifact = { rel: contentRel, meta: reusable.meta };
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "content-reused", round: ctx.round || 0,
        file: contentRel, chars: cutText.length, lastError: String(reusable.meta?.error || "").slice(0, 300),
        note: "内容签名未变：复用上次切段结果（不再重跑切段步），只重跑标注步",
      });
    } else {
      const cOut = await askAgent(ctx.jobId, "segment:cut", {
        newFacts: facts, system: cutSystem,
        settings: ctx.settings, signal: ctx.signal, round: ctx.round, images,
      });
      if (!cOut.ok) {
        await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "content-fail", round: ctx.round || 0, error: cOut.error, elapsedMs: Date.now() - startedAt });
        return { ok: false, tool: "call_agent", role: roleName, error: `切段步（segment:cut）失败：${cOut.error}`, note: "程序不代跑、不造结果" };
      }
      cutText = String(cOut.data?.text || "").trim();
      if (!cutText) {
        return { ok: false, tool: "call_agent", role: roleName, error: "切段步（segment:cut）产出为空", note: "程序不代跑、不造结果" };
      }
      await fs.mkdir(path.dirname(stateFile(ctx.jobId, contentRel)), { recursive: true });
      await fs.writeFile(stateFile(ctx.jobId, contentRel), `${cutText}\n`, "utf8");
      const meta = { sig: contentSig, hash: contentHashOf(cutText), error: "" };
      await writeContentMeta(ctx.jobId, contentRel, meta);
      contentArtifact = { rel: contentRel, meta };
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "content-done", round: ctx.round || 0, file: contentRel, chars: cutText.length,
        note: "切段步只决定边界/时长/梗概（落单独文件）；接下来由标注步映射成段表字段",
      });
    }
    lastCutText = cutText;
    const lastStructError = String(contentArtifact?.meta?.error || "");
    agentRoleId = "segment:annotate";
    agentSystem = annSystem;
    retryFormatFact = SEGMENT_PLAIN_FORMAT;
    const aOut = await askAgent(ctx.jobId, "segment:annotate", {
      newFacts: [
        // 标注要对着原文与三张表映射（scene/characters/mode），所以**同一份材料照给**；
        // 切段结果放最后＝最后一条指令最强，边界以它为准。
        ...facts,
        `【切好的段（唯一来源；起句/止句/时长 **逐字照抄**，不许改边界/删段/加段）】\n${cutText}`,
        ...(lastStructError
          ? [`【上次标注步失败的具体错误（程序记录；切段内容没变，这次只重跑标注步）】\n${lastStructError}`]
          : []),
        SEGMENT_PLAIN_FORMAT,
      ],
      system: annSystem,
      settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: [],
    });
    if (!aOut.ok) {
      const message = `标注步（segment:annotate）失败：${aOut.error}`;
      await rememberContentFailure(message);
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "struct-fail", round: ctx.round || 0, error: message, elapsedMs: Date.now() - startedAt });
      return { ok: false, tool: "call_agent", role: roleName, error: message, note: "切段已落盘，可据它重跑标注步" };
    }
    // **标注步漏「时长」→ 按切段产物补回**（用户 2026-11-17 实障：连续 9 次 segmented 失败）。
    //   切段步已定下秒数，标注步只该照抄；补的是同一个值，不是程序猜的内容。补不到就让解析器如实报错。
    const duraRepair = repairSegmentPlainDurations(String(aOut.data?.text || ""), cutText);
    if (duraRepair.repaired > 0) {
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "duration-filled", round: ctx.round || 0,
        repaired: duraRepair.repaired,
        note: `标注步漏了「时长」，已按切段产物补回 ${duraRepair.repaired} 处（取切段步写的秒数，不猜）`,
      }).catch(() => {});
    }
    agentText = duraRepair.text;
    agentSession = aOut.session || null;
    // **场景名写错 → 当场重出一次**（2026-10-27 实障 job-d28414）：标注步把参考图文件名「停尸场拆解间」
    //   当成了场景名，而剧本场次表只有「停尸间不锈钢台」等 7 个 → 白名单校验拒绝 → 整条流水线卡住等人。
    //   这里只做**结构核对**（把违规值和唯一合法清单原样给它），让它重出一次；仍不对就交给下面的白名单校验拒绝。
    try {
      // **白名单＝场景表（scenes.json）的正式名**（用户 2026-11-04：「那是戏份名，不是场景名」）：
      //   剧本场次头里的「停尸台身体检查场 / 过道争执发现场…」是**戏份名**，场景表把它们收在 aliases 里；
      //   下游（参考图 / 白模 / 预演）要的是场景表的正式名。以前这里拿 script.json 的 location 当白名单，
      //   等于把戏份名当成场景名塞进段表 → enrich 直接报"scenes.json 里没有这个场景"。
      const scRes = await readState(ctx.jobId, "scenes.json");
      const sceneTable = scRes.ok && Array.isArray(scRes.data?.scenes) ? scRes.data.scenes : [];
      const tableNames = [...new Set(sceneTable.map((s) => String(s?.name ?? "").trim()).filter(Boolean))];
      // **白名单兜底**：场景表还没产出时，白名单＝剧本场次头（与下方落盘校验同一口径）；
      //   否则这一路失败只会被拒收，模型拿不到 bad/allowed/逐条 hint，下一轮还是同样的错。
      let allowedScenes = tableNames;
      if (!allowedScenes.length) {
        const scriptRes = await readState(ctx.jobId, "script.json").catch(() => ({ ok: false }));
        allowedScenes = scriptRes.ok && Array.isArray(scriptRes.data?.scenes)
          ? [...new Set(scriptRes.data.scenes.map((s) => String(s?.location ?? "").trim()).filter(Boolean))]
          : [];
      }
      const allowedLabel = tableNames.length ? "场景表" : "剧本场次头";
      const aliasToName = new Map();
      for (const s of sceneTable) {
        const n = String(s?.name ?? "").trim();
        for (const a of (Array.isArray(s?.aliases) ? s.aliases : [])) {
          const al = String(a ?? "").trim();
          if (al && n) aliasToName.set(al, n);
        }
      }
      const written = [...agentText.matchAll(/^场景[:：]\s*(.+)$/gm)].map((m) => m[1].trim()).filter(Boolean);
      const badScenes = [...new Set(written.filter((x) => !allowedScenes.includes(x)))];
      if (allowedScenes.length && badScenes.length) {
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "scene-retry", round: ctx.round || 0,
          bad: badScenes, allowed: allowedScenes,
        });
        const hints = badScenes.map((x) => (aliasToName.has(x)
          ? `「${x}」是「${aliasToName.get(x)}」的**戏份名/别名** → 请写正式名「${aliasToName.get(x)}」`
          : `「${x}」不在${allowedLabel}里 → 请按"人物此刻所在的空间"从合法清单里选一个`));
        const retry = await askAgent(ctx.jobId, "segment:annotate", {
          newFacts: [
            ...facts,
            `【切好的段（唯一来源；起句/止句/时长 **逐字照抄**，不许改边界/删段/加段）】\n${cutText}`,
            `【场景名写错了（程序核对）】你写了：${badScenes.map((x) => `「${x}」`).join("、")}。\n`
              + hints.join("\n") + "\n"
              + "`场景:` 只能写**合法清单里的正式名称**（逐字），下面这份是唯一合法清单：\n"
              + allowedScenes.map((x) => `· ${x}`).join("\n")
              + "\n参考图的文件名、用户备注里的俗名、剧本场次头里的戏份名、你自己起的地名都不算场景名。",
            "只重出**整份段表**，其余字段（起句/止句/时长/角色/模式/标题/摘要）与上次完全相同，只改 `场景:` 那几行。",
            SEGMENT_PLAIN_FORMAT,
          ],
          system: annSystem, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: [],
        });
        if (retry.ok && String(retry.data?.text || "").trim()) {
          // 重出同样可能漏「时长」：照样按切段产物补回（不猜）。
          const retryRepair = repairSegmentPlainDurations(String(retry.data.text), cutText);
          agentText = retryRepair.text;
          agentSession = retry.session || agentSession;
          await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "scene-retry-ok", round: ctx.round || 0 });
        }
      }
    } catch { /* 核对失败就照原样走白名单校验 */ }
  } else if (spec.twoStep) {
    // 结构步**必须**拿到「用户的图清单」这一条**事实**：否则它不知道 `uploads/xxx.png` 存在，
    // `参考图-file` 就填不出来 → 表里 image.file 空 → 出片拿不到该角色/场景的参考图
    //（实测事故 job-e8d133：roles.json 三个角色的 image.file 全空，女主的参考图没被引用）。
    // 只给它这一条**事实**（不是全部创作材料），保持"结构步只做映射、不做创作"。
    const userRefFact = facts.find((f) => typeof f === "string" && f.startsWith("【用户参考图清单"));
    // 内容步 system = 内容提示词 + **本环节登记的内联技能正文**（agentSkillNotes）：
    //   拆两步后 system 只剩内容提示词会把"内联技能"丢掉（这些环节没有 read_skill 入口，
    //   技能正文过去就是内联在 system 里的；实测回归 verify_skills ②a：scenes/props 的技能正文消失）。
    const contentSystem = [await loadPrompt(spec.twoStep.contentPrompt), agentSkillNotes(roleName)].filter(Boolean).join("\n\n");
    const contentRel = `content/${roleName}.md`;
    const contentSig = signatureOf([...facts, contentSystem]);
    const reusable = await loadReusableContent(ctx.jobId, contentRel, contentSig);
    let contentText = "";
    if (reusable.ok) {
      // **复用内容**（输入签名与文件哈希都没变）：只重跑结构步，并把上次的具体错误附给它。
      contentText = reusable.text;
      contentArtifact = { rel: contentRel, meta: reusable.meta };
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "content-reused", round: ctx.round || 0,
        file: contentRel, chars: contentText.length, lastError: String(reusable.meta?.error || "").slice(0, 300),
        note: "内容签名未变：复用上次内容（不再重跑内容步），只重跑结构步",
      });
    } else {
      const cOut = await askAgent(ctx.jobId, `${roleName}:content`, {
        newFacts: facts, system: contentSystem,
        settings: ctx.settings, signal: ctx.signal, round: ctx.round, images,
      });
      if (!cOut.ok) {
        await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "content-fail", round: ctx.round || 0, error: cOut.error, elapsedMs: Date.now() - startedAt });
        return { ok: false, tool: "call_agent", role: roleName, error: `内容步（${roleName}:content）失败：${cOut.error}`, note: "程序不代跑、不造结果" };
      }
      contentText = String(cOut.data.text || "").trim();
      if (!contentText) {
        const message = `内容步（${roleName}:content）产出为空`;
        await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "content-fail", round: ctx.round || 0, error: message });
        return { ok: false, tool: "call_agent", role: roleName, error: message, note: "程序不代跑、不造结果" };
      }
      // 内容落**单独一份文件**（用户 2026-10-10 要求；出问题时可人读、可复查"结构步有没有改内容"）。
      await fs.mkdir(path.dirname(stateFile(ctx.jobId, contentRel)), { recursive: true });
      await fs.writeFile(stateFile(ctx.jobId, contentRel), `${contentText}\n`, "utf8");
      const meta = { sig: contentSig, hash: contentHashOf(contentText), error: "" };
      await writeContentMeta(ctx.jobId, contentRel, meta);
      contentArtifact = { rel: contentRel, meta };
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "content-done", round: ctx.round || 0, file: contentRel, chars: contentText.length,
        note: "内容 agent 只写内容（落单独文件）；接下来起结构 agent 把它映射成内容块",
      });
    }
    const lastStructError = String(contentArtifact?.meta?.error || "");
    const structSystem = await loadPrompt(spec.twoStep.structPrompt);
    agentRoleId = `${roleName}:struct`;
    agentSystem = structSystem;
    retryFormatFact = String(spec.twoStep.plainFormat || "");
    const sOut = await askAgent(ctx.jobId, `${roleName}:struct`, {
      newFacts: [
        `【要结构化的内容（**唯一来源**；不许增删内容、不许自己创作）】\n${contentText}`,
        ...(lastStructError
          ? [`【上次结构步失败的具体错误（程序记录；内容没变，这次只重跑结构步）】\n${lastStructError}`]
          : []),
        // 格式说明取**本环节自己的**（spec.twoStep.plainFormat）：twoStep 是通用分支，
        // 硬编码某一环节的格式会让下一个切 twoStep 的环节拿错格式（审计 P0-2）。
        String(spec.twoStep.plainFormat || ""),
        ...(userRefFact
          ? [`${userRefFact}\n（这一条**只**用来填「参考图-文件」：某条目对应的**用户原图**文件路径从这里**照抄**；没有对应图就留空。**不许**据此改动或新增内容。）`]
          : []),
      ],
      system: structSystem,
      settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: [],
    });
    if (!sOut.ok) {
      const message = `结构步（${roleName}:struct）失败：${sOut.error}`;
      await rememberContentFailure(message);
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "struct-fail", round: ctx.round || 0, error: message, elapsedMs: Date.now() - startedAt });
      return { ok: false, tool: "call_agent", role: roleName, error: message, note: "内容已落盘，可据它重跑结构步" };
    }
    agentText = String(sOut.data.text || "");
    agentSession = sOut.session || null;
  } else {
    agentRoleId = roleName;
    agentSystem = system;
    retryFormatFact = spec.plain === "script" ? SCRIPT_PLAIN_FORMAT : "";
    const out = await askAgent(ctx.jobId, roleName, {
      newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images,
      // 子 agent 工具循环（同一份实现见 subAgentTools.js）：可读写自己任务目录内的文件，轮数有上限、超限如实停；
      // 只读角色（script/style/dialogue）注入的是**只读**器（write_file 会被拒）。
      toolRunner: useTools ? subAgentToolRunner(ctx, roleName) : null,
      toolRoundsMax: useTools ? resolveSubAgentToolRounds(ctx.settings?.agent) : 0,
    });

    if (!out.ok) {
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0, error: out.error, elapsedMs: Date.now() - startedAt });
      return { ok: false, tool: "call_agent", role: roleName, error: `子 agent 调用失败：${out.error}`, note: "子 agent 未产出结果；程序不代跑、不造结果" };
    }
    agentText = String(out.data.text || "");
    agentSession = out.session || null;
  }

  // 解析子 agent 输出（**唯一入口** parseAgentOutput）：plain 契约先按纯内容解析、JSON 兜底；
  // 两者都失败 → **同会话补一轮「按格式重出」**（最多 1 次；把具体错误 + 上一条输出前 200 字作为事实），
  // 仍失败才返回原错误（如实报，不静默造结果）。
  let parsed = null;
  let parsedFrom = "json";
  let parseOut = null;
  let parseError = null;
  try {
    parseOut = parseAgentOutput(spec, agentText);
  } catch (error) {
    parseError = error;
  }
  if (!parseOut) {
    const message = `子 agent（${roleName}）返回无法解析（纯内容与 JSON 都取不到结构）：${parseError.message}`;
    const outputHead = String(agentText || "").slice(0, 200);
    const feedback = [
      "【按格式重出（程序只要求格式；结论/内容不要改）】",
      `上次输出无法解析：${String(parseError?.message || parseError)}`,
      `上次输出前 200 字：\n${outputHead || "（空）"}`,
      "请严格按【输出格式】只输出结构本身；不要解释、不要代码围栏。",
    ].join("\n");
    await logEvent(ctx.jobId, {
      type: "call_agent", agent: roleName, phase: "parse-retry", round: ctx.round || 0,
      error: String(parseError?.message || parseError).slice(0, 300), outputHead,
      note: "纯内容与 JSON 都解析失败：同会话补一轮「按格式重出」（最多 1 次）",
    });
    let retryOut = null;
    if (agentRoleId) {
      retryOut = await askAgent(ctx.jobId, agentRoleId, {
        newFacts: [[feedback, retryFormatFact].filter(Boolean).join("\n\n")],
        system: agentSystem, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: [],
      });
    }
    if (retryOut?.ok) {
      let retryText = String(retryOut.data?.text || "");
      // 标注步漏「时长」照样按切段产物补回（不猜）。
      if (roleName === "segment" && lastCutText) retryText = repairSegmentPlainDurations(retryText, lastCutText).text;
      try {
        parseOut = parseAgentOutput(spec, retryText);
        agentText = retryText;
        agentSession = retryOut.session || agentSession;
        await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "parse-retry-ok", round: ctx.round || 0, parsedFrom: parseOut.from });
      } catch (error2) {
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "parse-retry-fail", round: ctx.round || 0,
          error: String(error2?.message || error2).slice(0, 300),
          note: "按格式重出后仍无法解析 → 返回原错误",
        });
      }
    } else if (retryOut) {
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "parse-retry-fail", round: ctx.round || 0,
        error: String(retryOut.error || "").slice(0, 300),
      });
    }
    if (!parseOut) {
      await rememberContentFailure(message);
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0, error: message, elapsedMs: Date.now() - startedAt });
      return { ok: false, tool: "call_agent", role: roleName, error: message, note: "程序不代跑、不造结果" };
    }
  }
  parsed = parseOut.parsed;
  parsedFrom = parseOut.from;
  if (parseOut.plainError) {
    await logEvent(ctx.jobId, {
      type: "call_agent", agent: roleName, phase: "parse", round: ctx.round || 0,
      from: parsedFrom, plainError: parseOut.plainError,
      note: "纯内容解析未取到块，已兜底按 JSON 解析（如实留痕；若长期如此说明模型没按【输出格式】写）",
    });
  }

  // 结构校验（只判形状/计数，不判内容）。
  // spec.key 有值 → 结果是 `{ <key>: [...] }`（提取/分段类）；无 key → 结果是整份对象（style/sound/dialogue 类）。
  const list = spec.key ? parsed?.[spec.key] : null;
  if (spec.key && !Array.isArray(list)) {
    const message = `子 agent（${roleName}）结果缺少数组字段 ${spec.key}`;
    await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0, error: message, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role: roleName, error: message, note: "程序不代跑、不造结果" };
  }
  if (!spec.key && (!parsed || typeof parsed !== "object" || Array.isArray(parsed))) {
    const message = `子 agent（${roleName}）结果必须是 JSON 对象`;
    await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0, error: message, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role: roleName, error: message, note: "程序不代跑、不造结果" };
  }

  // —— script.json 的**场次头保真**（结构，拒绝落盘）——
  // 原文有场次头（`1-2 十七号楼门口 <晨> <内>`）时，剧本每一场的地点/昼夜/内外必须**照抄**场次头。
  // 事故 job-0d54a2：第 2 场被写成「十七号楼走廊」（原文是十七号楼门口）、第 1 场「夜」被写成「清晨」——
  //   下游分段/场景表/预演/提示词全跟着这个自建地点走，用户怎么改都改不回来。名字核对只看"原文里出现过没有"，
  //   而正文里有"看向走廊"，所以它验过了；这里补的是"逐字抄写场次头"这一道。
  if (spec.output === "script.json") {
    // ⓪ 形状硬校验（2026-10-22 事故 job-5b76d2）：模型整段换了 schema（写成 `{location,time,interior,lines}`
    //   而不是约定的 `{location,timeOfDay,intExt,beats}`）→ 解析器照收，beats 全是空数组 → **整段剧情静默丢失**，
    //   下游还以为"剧本已落好"。这里只判结构：每场必须有地点/昼夜/内外和非空 beats，缺一拒收。
    const shape = [];
    (Array.isArray(parsed?.scenes) ? parsed.scenes : []).forEach((sc, i) => {
      const loc = String(sc?.location ?? "").trim();
      if (!loc) shape.push({ index: i + 1, field: "location", error: "地点为空" });
      if (!Array.isArray(sc?.beats) || !sc.beats.length) shape.push({ index: i + 1, field: "beats", error: "beats 为空（剧情一行都没进来）" });
      if (!String(sc?.timeOfDay ?? "").trim()) shape.push({ index: i + 1, field: "timeOfDay", error: "缺少昼夜（timeOfDay）" });
      if (!String(sc?.intExt ?? "").trim()) shape.push({ index: i + 1, field: "intExt", error: "缺少内外（intExt）" });
    });
    if (!Array.isArray(parsed?.scenes) || !parsed.scenes.length) shape.push({ index: 0, field: "scenes", error: "scenes 为空" });
    if (shape.length) {
      const message = `剧本结构不合格：${shape.slice(0, 6).map((s) => `第 ${s.index} 场 ${s.field}（${s.error}）`).join("；")}——`
        + `每场必须是 {location, timeOfDay, intExt, beats:[{kind,text,speaker?,mode?}]}，beats 不许为空（剧情不能丢）。按约定格式重写后再交。`;
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "script-shape-fail", round: ctx.round || 0, error: message, issues: shape });
      return { ok: false, tool: "call_agent", role: roleName, error: message, note: "剧本结构不合格：程序拒绝落盘（不许静默丢剧情）" };
    }
    const storyRes = await readTextState(ctx.jobId, "story.txt");
    const storyText = storyRes.ok ? String(storyRes.text || "") : "";
    let fidelity = checkSceneHeaders(storyText, parsed);
    await logEvent(ctx.jobId, {
      type: "script-headers", agent: roleName, round: ctx.round || 0, ok: fidelity.ok,
      applicable: fidelity.applicable, headers: fidelity.headers, scenes: fidelity.scenes, violations: fidelity.violations,
      note: fidelity.applicable
        ? (fidelity.ok ? "剧本场次与原文场次头逐字一致" : `剧本场次与原文场次头不一致 ${fidelity.violations.length} 处`)
        : "原文没有场次头（或场次数量对不上无法逐场比对）：未做场次头保真校验",
    });
    if (fidelity.applicable && !fidelity.ok) {
      // **确定性回写**（不是创作）：expected 就是原文场次头的逐字值，程序直接抄回去。
      //   地点只在"能唯一确定"时回写（多个候选＝抄不到，交给下面的拒收）；昼夜/内外直接取对应场次头。
      const scenes = Array.isArray(parsed?.scenes) ? parsed.scenes : [];
      const fixed = [];
      const unfixable = [];
      for (const v of fidelity.violations) {
        const scene = scenes[Number(v.index) - 1];
        let expected = String(v.expected ?? "").trim();
        if (v.field === "location") {
          const uniq = [...new Set(expected.split(" / ").map((x) => x.trim()).filter(Boolean))];
          if (uniq.length === 1) expected = uniq[0];
        }
        if (v.field === "count" || !scene || !expected || (v.field === "location" && expected.includes(" / "))) {
          unfixable.push(v);
          continue;
        }
        const was = String(scene[v.field] ?? "");
        scene[v.field] = expected;
        fixed.push({ index: v.index, field: v.field, was, now: expected });
      }
      if (fixed.length) {
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "scene-header-fixed", round: ctx.round || 0,
          fixed,
          note: `场次头与原文不一致 ${fixed.length} 处：已按原文场次头**逐字回写**（抄写，不创作）`,
        });
      }
      fidelity = checkSceneHeaders(storyText, parsed);
      if (fidelity.applicable && !fidelity.ok) {
        const detail = fidelity.violations
          .map((v) => (v.field === "count" ? `场次数量：原文 ${v.expected}，剧本 ${v.got}` : `第 ${v.index} 场 ${v.field}：原文「${v.expected}」，剧本写成「${v.got}」`))
          .join("；");
        const message = `剧本场次必须**逐字照抄**原文场次头，有 ${fidelity.violations.length} 处程序抄不回去：${detail}——`
          + `场次头（地点/昼夜/内外）是用户原文的结构事实，不是可创作内容。按原文场次头逐字改回来后再交（地点不许换名、不许自建新地点）。`;
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "scene-header-fail", round: ctx.round || 0,
          error: message, violations: fidelity.violations, unfixable,
        });
        return { ok: false, tool: "call_agent", role: roleName, error: message, note: "场次头抄不回去：程序拒绝落盘（场次头是抄写，不是创作）" };
      }
    }
  }

  // —— dialogue.json 的**台词段归属**（只核对、只上报，不改表、不拒收）——
  //   2026-10-29 用户口径：「程序干内容的活了；拒收都不应该，应该把问题原文发给总控，总控看了再说」。
  let dialogueWarning = "";
  // —— 场景配图的**空间一致性**核对（只上报，不配图、不改表、不拒收）——
  //   2026-10-30 用户：「停尸间·过道 明显就是停尸间内，我的图写的是停尸间外走廊，这不该是换场景的理由」。
  //   程序只比"名字里的事实"：场景名说是室内（停尸间/台边/台底/过道…），配的图却是走廊/胡同/门外 → 报给总控。
  let sceneWarning = "";
  //   台词文本能在原文里**唯一定位**到第 N 句时，它就必须归在"包含第 N 句"的那一段。
  //   事故 job-38d55b：同一场次被切成 12–16 / 17–22 两段，台词表把整场 4 句全归给第 1 段 →
  //   enrich 的"本段台词必须逐字进提示词"硬卡，准备阶段第一段就卡死。根因是台词归属没按句区间判。
  //   口径：只在**唯一命中**时判（找不到＝台词不是原文句、多处出现＝结构上不唯一）——程序不猜内容。
  if (spec.output === "dialogue.json") {
    const storyRes = await readTextState(ctx.jobId, "story.txt");
    const segRes = await readState(ctx.jobId, "segments.json");
    const segs = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
    if (storyRes.ok && String(storyRes.text || "").trim() && segs.length) {
      const norm = (t) => String(t || "").replace(/[\s。，、！？；：""''…—－\-.,!?;:（）()《》〈〉「」『』【】"]/g, "");
      const units = splitSentences(storyRes.text).map(norm);
      const sentRaw = splitSentences(storyRes.text);
      const mismatches = [];
      const dropped = [];
      const droppedLines = new Set(); // 按对象引用剔除（同一段里同名前缀的两句不会被误删）
      for (const s of Array.isArray(parsed?.segments) ? parsed.segments : []) {
        const idx = Number(s?.index);
        const range = segs.find((x) => Number(x?.index) === idx);
        if (!range) continue;
        for (const line of Array.isArray(s?.lines) ? s.lines : []) {
          if (line?.drop === true) continue;
          const key = norm(line?.text);
          if (!key) continue;
          const hits = [];
          units.forEach((u, i) => { if (u.includes(key)) hits.push(i + 1); });
          if (hits.length !== 1) continue;
          const at = hits[0];
          if (at >= Number(range.startUnit) && at <= Number(range.endUnit)) continue;
          const owner = segs.find((x) => at >= Number(x?.startUnit) && at <= Number(x?.endUnit));
          if (owner) {
            // 归到了**另一段**（已有段）→ **程序不改表、不拒收**（2026-10-29 用户口径：
            //   「程序干内容的活了；拒收都不应该，应该把问题原文发给总控，总控看了再说」）。
            //   只把**事实 + 原文原句**报给总控：哪句、第几句、原句是什么、模型归到哪段、按段表该归哪段。
            mismatches.push({
              seg: idx, shouldBe: Number(owner.index), unit: at,
              text: String(line?.text || "").slice(0, 60),
              sentence: String(sentRaw[at - 1] || "").slice(0, 120),
            });
          } else {
            // 落在**所有已有段之外**（懒分段一次只切 1 段，后面的原文还没成段）→ 不属于本段，
            //   从本段剔除并如实记日志（原句仍在原文，等那一段切出来后再归）。不静默留下 → 否则
            //   enrich 会把后续段的台词写进本段提示词（用户骂过的"段 1 里躺着段 5/6 的台词"）。
            dropped.push({ seg: idx, text: String(line?.text || "").slice(0, 40), unit: at });
            droppedLines.add(line);
          }
        }
      }
      if (dropped.length) {
        for (const s of Array.isArray(parsed?.segments) ? parsed.segments : []) {
          if (Array.isArray(s?.lines)) s.lines = s.lines.filter((l) => !droppedLines.has(l));
        }
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "dialogue-outside-segments", round: ctx.round || 0,
          dropped,
          note: `有 ${dropped.length} 句台词属于**还没切出来的段**（句号在所有已有段区间之外）：已从本次结果里剔除，等那一段切出来后再归；原句仍在原文里。`,
        });
      }
      if (mismatches.length) {
        const detail = mismatches.slice(0, 6).map((m) => `第 ${m.unit} 句「${m.sentence}」→ 按段表属第 ${m.shouldBe} 段，模型归到第 ${m.seg} 段`).join("；");
        dialogueWarning = `台词归属越段 ${mismatches.length} 句（程序**没有改表、也没有拒收**，等你裁决）：${detail}`
          + `\n（原句与段区间是程序按原文核出来的事实。要改就派 dialogue 按这张清单挪；也可以先确认是不是段表切错了。）`;
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "dialogue-range-warn", round: ctx.round || 0,
          mismatches, note: dialogueWarning.slice(0, 600),
        });
        // 同一事实进问题台账（总控每轮会读到；任务被删也留全局一份）。
        await logIssue(ctx.jobId, {
          kind: "agent",
          what: `台词归属越段 ${mismatches.length} 句：dialogue 的输出与段表（原文句区间）不一致`,
          evidence: detail,
          by: "program",
        }).catch(() => {});
      }
    }
  }

  // 表里的 `image.file` 只允许一个路径：模型把多张图拼成一串时，当场拆成 file + extraFiles
  //（纯结构修，不猜用途；不修的话下游会一直读不到图、以为"没图"）。
  if (Array.isArray(list)) {
    let fixed = 0;
    for (const item of list) if (normalizeImagePaths(item)) fixed += 1;
    if (fixed) await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "normalize-images", round: ctx.round || 0, fixed, note: "image.file 里有多个路径：已拆成主图 + extraFiles" });
  }

  // —— 分段：**请求 1 段、但给多少收多少**（用户 2026-10-23 定口径，2026-10-29 修正落盘行为）——
  //   现场（job-450755）：总控一次调用就让分段 agent 把整片切成 36 段；用户要求
  //   「事实已经证明一次性切很多段这种行为不可取，应该是就取到需要用的段落」。
  //   口径（纯结构）：
  //     · 本次输出的段与已有段按**句区间**合并（同区间覆盖、新区间追加，再按 startUnit 排序重编号）；
  //     · 提示词里仍然写「只切 1 段」（减少模型工作量、把注意力放在这一段）；
  //     · 但模型一旦多给了就**全部收下**——它已经做完了，丢掉再让它重做一遍是纯浪费（用户 2026-10-29 批评）；
  //     · 太碎的段由下面的「结构合并」并掉，不靠拒收来控粒度。
  if (spec.output === "segments.json" && Array.isArray(parsed?.segments)) {
    const prevRes = await readState(ctx.jobId, "segments.json");
    const prevSegs = prevRes.ok && Array.isArray(prevRes.data?.segments) ? prevRes.data.segments : [];
    const rangeKey = (s) => `${Number(s?.startUnit)}-${Number(s?.endUnit)}`;
    // **完整重切＝整表替换、全收**（用户 2026-10-24 报障的修法）：
    //   切段步被明确要求"整表重切"时，会一次交回从第一个剧情句到最末句的连续全表；
    //   这时再按"一次只收 1 段"截断，段表永远只有 1 段（总控就会一遍遍重切、每遍 8 分钟）。
    //   判据**纯结构**：新表自身首尾相接、且最后一段覆盖到原文最后一句 → 这份新表就是权威，整表替换。
    //   不完整（只切了开头几段）→ 仍按 maxNewPerCall 收，保持"一段一段做"。
    const endUnit = Number(unitsTotal) || 0;
    const sortedNew = [...parsed.segments].sort((a, b) => Number(a.startUnit) - Number(b.startUnit));
    // **"完整段表"的判据要允许跨场跳过结构行**（用户 2026-11-06 实障 job-c4dd80）：
    //   分段规则本来就允许"场次头/分隔线/人物行"不落进段（例：61 段之后跳 62–64 直接接 65），
    //   旧判据要求 endUnit+1 === 下一段 startUnit → 一次合法的整表重切永远被判成"只切了一部分"，
    //   于是和旧表按区间合并 → 新旧两套叠在一起、段表自我重叠（实测 13-15 与 13-23 并存）。
    const unitTexts = Array.isArray(built?.unitTexts) ? built.unitTexts : [];
    const structural = new Set(structureUnitNumbers(unitTexts));
    const lastBody = lastContentUnit(unitTexts) || endUnit;
    const contiguous = sortedNew.length > 0 && sortedNew.every((s, i) => {
      if (i === 0) return true;
      const prevEnd = Number(sortedNew[i - 1].endUnit);
      const start = Number(s.startUnit);
      if (start === prevEnd + 1) return true;
      if (!Number.isFinite(start) || start <= prevEnd) return false;         // 重叠/倒序不算完整
      for (let u = prevEnd + 1; u < start; u += 1) {
        if (!structural.has(u)) return false;                               // 缺口里不许有正文句
      }
      return true;
    });
    const lastEnd = Number(sortedNew[sortedNew.length - 1]?.endUnit);
    // **"完整段表"还必须从头覆盖**：否则"懒切到最后一截"（新表只有 62–204 一段）也会被判成整表，
    //   把前面已切好的段全删掉。有旧表就以旧表的第一段为起点线；没有就退到第一句正文。
    const firstBodyUnit = (() => {
      const n = unitTexts.length || endUnit;
      for (let u = 1; u <= n; u += 1) if (!structural.has(u)) return u;
      return 1;
    })();
    // 起点线＝**第一句正文**（不是旧表的第一段）：旧表里若有一条"设定区 1–12"的错段，不该因为它而否掉整表重切。
    const startsCovered = Number(sortedNew[0]?.startUnit) <= firstBodyUnit;
    const completeTable = contiguous && endUnit > 0 && lastEnd >= lastBody && startsCovered;
    // **区间重叠＝旧段让位**（同一条实障）：整表重切时新段区间不会与旧段"逐字相同"，只按 rangeKey 合并
    //   会让新旧两套都留在表里。同一片原文只能归一段：新段与旧段只要有交集，旧段就整条让位。
    const overlap = (a, b) => Number(a.startUnit) <= Number(b.endUnit) && Number(b.startUnit) <= Number(a.endUnit);
    let merged;
    if (completeTable) {
      merged = sortedNew.map((s) => ({ ...s }));
    } else {
      const keep = prevSegs.filter((p) => !parsed.segments.some((s) => overlap(p, s)));
      merged = [...keep, ...parsed.segments].sort((a, b) => Number(a.startUnit) - Number(b.startUnit));
    }
    const prevKeys = new Set(prevSegs.map(rangeKey));
    const fresh = completeTable ? merged : merged.filter((s) => !prevKeys.has(rangeKey(s)));
    const maxNew = Math.max(1, Number(ctx?.settings?.segment?.maxNewPerCall) || 1);
    // **不再截断**（用户 2026-10-29：「模型做完你拒收，后面继续做重复工作」）：
    //   请求里仍然写「只切 1 段」（cutTaskText，为了让模型把注意力放在这一段），但模型多给了就**全收**——
    //   它已经把这些段做完了，丢掉再让它重做一遍纯属浪费。碎段由下面的结构合并处理。
    const batchAccepted = !completeTable && fresh.length > maxNew ? fresh.length : 0;
    if (completeTable) {
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "segment-complete", round: ctx.round || 0,
        accepted: merged.length,
        note: `这次交回的是**完整段表**（首尾相接、覆盖到第 ${endUnit} 句），已整表替换为 ${merged.length} 段（不再按每次 ${maxNew} 段截断）。`,
      });
    }
    // **碎段合并**（B2，2026-10-28）：懒分段每轮只追加 1 段。若这一段按原文只够 <8 秒、且紧接上一段
    //   （同场景、模式不冲突、合并后 ≤15 秒、两段都还没拍成片）→ 直接并进上一段，**不新增段号**
    //   （不产生段号位移、不用搬产物目录；上一段的提示词由 commitSegments 的 _bounds 作废、重做）。
    //   为什么放在程序侧：实测 job-d28414 第一场被切成 26 段（4–6 秒一段），只靠提示词约束拦不住。
    if (!completeTable && fresh.length === 1 && merged.length >= 2) {
      const add = fresh[0];
      const tail = merged[merged.length - 1];
      // 只有"新段确实排在最后"才合并（按句区间排序后）；否则不动。
      if (tail === add) {
        const last = merged[merged.length - 2];
        const units = Array.isArray(built?.unitTexts) ? built.unitTexts : [];
        const start = Math.max(1, Number(add.startUnit) || 1);
        const end = Math.max(start, Number(add.endUnit) || start);
        const dur = units.length
          ? estimateSegmentSeconds({ texts: units.slice(start - 1, end), isSceneFirst: false }).seconds
          : (Number(add.estSeconds) || 0);
        const pdur = Number(last?.estSeconds) || 0;
        const modeA = String(last?.mode || "").trim();
        const modeB = String(add?.mode || "").trim();
        const filmed = async (idx) => {
          for (const rel of [segmentRel(idx, SEG.video), segmentRel(idx, SEG.videoDraft)]) {
            try { await fs.access(stateFile(ctx.jobId, rel)); return true; } catch { /* 没拍过 */ }
          }
          return false;
        };
        // 已有提示词的段不参与合并：并进去会把它的提示词作废 → 又是「做完再重做」（用户 2026-10-29）。
        const hasPrompt = async (idx) => {
          try { await fs.access(stateFile(ctx.jobId, segmentRel(idx, SEG.prompt))); return true; } catch { return false; }
        };
        const can = last && add
          && String(last.scene || "") === String(add.scene || "")
          && (!modeA || !modeB || modeA === modeB)
          && Number(last.endUnit) + 1 === Number(add.startUnit)
          && dur < 8 && pdur + dur <= 15
          && !(await filmed(last.index)) && !(await filmed(add.index))
          && !(await hasPrompt(last.index)) && !(await hasPrompt(add.index));
        if (can) {
          const prevRange = `${last.startUnit}-${last.endUnit}`;
          last.endUnit = Number(add.endUnit);
          last.estSeconds = pdur + dur;
          last.title = String(last.title || "").trim() || String(add.title || "");
          last.summary = [last.summary, add.summary].map((x) => String(x || "").trim()).filter(Boolean).join("；");
          last.characters = [...new Set([
            ...(Array.isArray(last.characters) ? last.characters : []),
            ...(Array.isArray(add.characters) ? add.characters : []),
          ].map((x) => String(x || "").trim()).filter(Boolean))];
          merged = merged.filter((s) => s !== add);
          await logEvent(ctx.jobId, {
            type: "call_agent", agent: roleName, phase: "segment-merge-short", round: ctx.round || 0,
            into: Number(last.index), prevRange, added: `${add.startUnit}-${add.endUnit}`, seconds: pdur + dur,
            note: `新切的这段只有 ${dur} 秒（<8）→ 并进上一段（${prevRange}，合并后 ${pdur + dur} 秒），不新增碎段`,
          });
        }
      }
    }
    // **批量碎段合并**（同上一条，但针对"模型一次给了很多段"）：相邻、同场景、同模式、都没拍过，
    //   且后段 <8 秒、并起来 ≤15 秒 → 并进前一段。避免"一次 65 段全是 4–5 秒"。
    if (!completeTable && fresh.length > 1 && merged.length > 1) {
      const units = Array.isArray(built?.unitTexts) ? built.unitTexts : [];
      const durOf = (s) => {
        const start = Math.max(1, Number(s.startUnit) || 1);
        const end = Math.max(start, Number(s.endUnit) || start);
        return units.length
          ? estimateSegmentSeconds({ texts: units.slice(start - 1, end), isSceneFirst: false }).seconds
          : (Number(s.estSeconds) || 0);
      };
      const filmedCache = new Map();
      const isFilmed = async (idx) => {
        if (filmedCache.has(idx)) return filmedCache.get(idx);
        let hit = false;
        for (const rel of [segmentRel(idx, SEG.video), segmentRel(idx, SEG.videoDraft)]) {
          try { await fs.access(stateFile(ctx.jobId, rel)); hit = true; break; } catch { /* 没拍过 */ }
        }
        filmedCache.set(idx, hit);
        return hit;
      };
      // 已有提示词的段不参与合并（合并会作废它的提示词 → 重复劳动）。
      const promptCache = new Map();
      const hasPrompt = async (idx) => {
        if (promptCache.has(idx)) return promptCache.get(idx);
        let hit = false;
        try { await fs.access(stateFile(ctx.jobId, segmentRel(idx, SEG.prompt))); hit = true; } catch { /* 没提示词 */ }
        promptCache.set(idx, hit);
        return hit;
      };
      for (let i = 1; i < merged.length; i += 1) {
        const prev = merged[i - 1];
        const cur = merged[i];
        if (String(prev.scene || "") !== String(cur.scene || "")) continue;
        if (Number(prev.endUnit) + 1 !== Number(cur.startUnit)) continue;
        const modeA = String(prev.mode || "").trim();
        const modeB = String(cur.mode || "").trim();
        if (modeA && modeB && modeA !== modeB) continue;
        const dPrev = durOf(prev);
        const dCur = durOf(cur);
        if (dCur >= 8 || dPrev + dCur > 15) continue;
        if (await isFilmed(prev.index) || await isFilmed(cur.index)) continue;
        if (await hasPrompt(prev.index) || await hasPrompt(cur.index)) continue;
        prev.endUnit = Number(cur.endUnit);
        prev.estSeconds = dPrev + dCur;
        prev.title = String(prev.title || "").trim() || String(cur.title || "");
        prev.characters = [...new Set([
          ...(Array.isArray(prev.characters) ? prev.characters : []),
          ...(Array.isArray(cur.characters) ? cur.characters : []),
        ].map((x) => String(x || "").trim()).filter(Boolean))];
        const mergedRange = `${prev.startUnit}-${prev.endUnit}`;
        merged.splice(i, 1);
        i -= 1;
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "segment-merge-short", round: ctx.round || 0,
          range: mergedRange, seconds: dPrev + dCur,
          note: `批量切段里 ${cur.startUnit}-${cur.endUnit} 只有 ${dCur} 秒（<8）→ 并进前一段（合并后 ${dPrev + dCur} 秒）`,
        });
      }
    }
    // **设定区不许成段**（用户 2026-11-06 实障 job-c4dd80）：原文第一个场次头之前的信息行（作品名/目标时长/梗概/人物）
    //   不是剧情、拍不出画面。分段师还是把它们切成了一段「片头信息与场头人物」（1–12 句，占掉 10 秒片长）。
    //   这里按**结构**直接剔除：整段落在设定区 → 丢掉；跨界段 → 把起点抬到第一句正文。只动"没有正文的段"，不碰内容。
    {
      const storyRanges = sceneUnitRanges(unitTexts);
      const firstStoryUnit = storyRanges.length ? Number(storyRanges[0].start) : 0;
      if (firstStoryUnit > 1 && merged.length) {
        const dropped = [];
        merged = merged.filter((s) => {
          const end = Number(s.endUnit);
          if (Number.isFinite(end) && end < firstStoryUnit) { dropped.push(s); return false; }
          return true;
        });
        for (const s of merged) {
          if (Number(s.startUnit) < firstStoryUnit) s.startUnit = firstStoryUnit;
        }
        if (dropped.length) {
          await logEvent(ctx.jobId, {
            type: "segment-structure", agent: roleName, phase: "front-matter-dropped", round: ctx.round || 0,
            dropped: dropped.map((s) => `${s.startUnit}-${s.endUnit}（${String(s.title || "").slice(0, 20)}）`),
            firstStoryUnit,
            note: `删掉 ${dropped.length} 段"设定区段"（原文第 1–${firstStoryUnit - 1} 句不是剧情，拍不出画面）；第一段从第 ${firstStoryUnit} 句起`,
          }).catch(() => {});
        }
      }
    }
    const renumbered = merged.map((s, i) => ({ ...s, index: i + 1 }));
    parsed.segments.length = 0;
    parsed.segments.push(...renumbered);
    if (batchAccepted) {
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "segment-batch-accepted", round: ctx.round || 0,
        accepted: fresh.length, requested: maxNew,
        note: `本轮一次给了 ${fresh.length} 段（请求是 ${maxNew} 段），**全部收下**——不丢模型已经做完的活；碎段由结构合并处理。`,
      });
    }
  }

  // —— 段的**稳定身份**（segId）：分段产物落盘时给每段发/沿用 segId，编号只用于显示/排序 ——
  // 为什么：段只有编号时，任何 split/merge/add/delete 都让编号位移、"这份产物是谁的"就断（事故 job-d10743，
  //   见 lib/segmentIdentity.js）。这里给"与旧段区间逐字相同"的段沿用其旧 id，其余段发新 id。
  // 注：按**产物路径**判定（不是按角色名散写 if——那正是 v0.9.9 收拢掉的分支写法）。
  if (spec.output === "segments.json" && Array.isArray(list)) {
    const prevRes = await readState(ctx.jobId, "segments.json");
    const prevSegments = prevRes.ok && Array.isArray(prevRes.data?.segments) ? prevRes.data.segments : [];
    // **原地写回**：落盘（commitSegments）用的是行 478 捕获的 list 引用，
    //   如果这里换成新数组，写进磁盘的段会丢掉刚分配的 segId（实测：segments.json 里 segId=null）。
    const withIds = assignSegmentIds(prevSegments, list);
    list.splice(0, list.length, ...withIds);
    parsed.segments = list;
  }

  // —— 分段的**场景名**（结构）：场次头 → 场景表里的**地点**（同一个房间的不同场次头归并到同一条场景）——
  // 事故 job-d28414（2026-10-28）：剧本同一间停尸房写了「停尸间不锈钢台 / 停尸间过道 / 停尸间台边/过道」三个场次头，
  //   分段把它们当成三个场景 → 播到第 27 段整场换参考图、换白模。场次头只是"房间里的区域"，不是地点。
  // 口径：① 场景表每个场景用「别名」收下它覆盖的场次头；
  //      ② 分段写的场次头只要能在别名表里找到，就改写成该场景的 `name`（全链路只用这一个键）；
  //      ③ 找不到 → 仍按剧本场次头/场景表校验（不许自建地点）。
  if (spec.output === "segments.json" && Array.isArray(parsed?.segments)) {
    const scriptRes = await readState(ctx.jobId, "script.json").catch(() => ({ ok: false }));
    const scriptLocations = scriptRes.ok && Array.isArray(scriptRes.data?.scenes)
      ? [...new Set(scriptRes.data.scenes.map((s) => String(s?.location ?? "").trim()).filter(Boolean))] : [];
    const scenesRes = await readState(ctx.jobId, "scenes.json").catch(() => ({ ok: false }));
    const sceneList = scenesRes.ok && Array.isArray(scenesRes.data?.scenes) ? scenesRes.data.scenes : [];
    const sceneNames = [...new Set(sceneList.map((s) => String(s?.name ?? "").trim()).filter(Boolean))];
    const canon = new Map();
    for (const s of sceneList) {
      const name = String(s?.name ?? "").trim();
      if (!name) continue;
      canon.set(name, name);
      const aliases = [...(Array.isArray(s?.aliases) ? s.aliases : []), ...(Array.isArray(s?.alias) ? s.alias : [])];
      for (const a of aliases) {
        const key = String(a ?? "").trim();
        if (key && !canon.has(key)) canon.set(key, name);
      }
    }
    let mapped = 0;
    for (const s of parsed.segments) {
      const was = String(s?.scene ?? "").trim();
      const to = canon.get(was);
      if (to && to !== was) {
        s.scene = to;
        mapped += 1;
        await logEvent(ctx.jobId, {
          type: "segment-scene-canonical", agent: roleName, round: ctx.round || 0,
          segment: s?.index, was, now: to,
          note: `段场景归并到地点：第 ${s?.index ?? "?"} 段「${was}」→「${to}」（同一地点的不同场次头共用一套白模/参考图）`,
        });
      }
    }
    if (mapped) await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "scene-canonical", round: ctx.round || 0, mapped });
    // **段场景 vs 所在场次头**（结构核对，只报不拒收）：剧本可能让**一个场次头里跨了地点**
    //   （实测 1-6「停尸间过道/台底」里既有台底、又写了"走廊里的灯…"），分段按时间切就会把室内段标成门外。
    //   程序不替它改场景（那要看内容），只把原文场次头和实际场景名摆给总控。
    {
      const storyRes = await readTextState(ctx.jobId, "story.txt").catch(() => ({ ok: false }));
      const units = storyRes.ok ? splitSentences(storyRes.text) : [];
      const ranges = units.length ? sceneUnitRanges(units) : [];
      const wrong = [];
      for (const s of parsed.segments) {
        const a = Number(s?.startUnit), b = Number(s?.endUnit);
        if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
        const r = ranges.find((x) => a >= x.start && b <= x.end);
        if (!r) continue;
        const loc = String(r.header || "")
          .replace(/^\s*\d+\s*[-–—]\s*\d+\s*/u, "")
          .replace(/\s*(夜|日|晨|昏|傍晚)?\s*[内外]\s*$/u, "")
          .trim();
        const to = canon.get(loc);
        const scene = String(s?.scene || "").trim();
        if (to && scene && to !== scene) wrong.push({ index: s?.index, scene, header: r.header, expected: to });
      }
      if (wrong.length) {
        const detail = wrong.slice(0, 8).map((w) => `第 ${w.index} 段写成「${w.scene}」，所在场次头「${w.header}」按别名是「${w.expected}」`).join("；");
        await logEvent(ctx.jobId, {
          type: "segment-scene-warn", count: wrong.length, segments: wrong.slice(0, 12),
          note: `段场景与所在场次头不一致（可能一个场次头里跨了地点）：${detail}`,
        }).catch(() => {});
        await logIssue(ctx.jobId, {
          kind: "agent",
          what: `段场景与所在场次头不一致：${wrong.length} 段`,
          evidence: detail,
          by: "program",
        }).catch(() => {});
      }
    }
    const allowed = sceneNames.length ? sceneNames : scriptLocations;
    if (allowed.length) {
      const bad = parsed.segments
        .map((s, i) => ({ i, index: s?.index, scene: String(s?.scene ?? "").trim() }))
        .filter((s) => s.scene && !allowed.includes(s.scene));
      if (bad.length) {
        const detail = bad.slice(0, 8).map((b) => `第 ${b.index ?? b.i + 1} 段写成「${b.scene}」`).join("、");
        const message = `分段的场景名不在剧本场次里：${detail}（合法：${allowed.join("、")}）——`
          + `段场景必须逐字取自 script.json（＝用户原文场次头），或能在 scenes.json 的「别名」里对到某个地点；不许自建地点或换名。`;
        await logEvent(ctx.jobId, {
          type: "segment-scene-fail", agent: roleName, round: ctx.round || 0, ok: false,
          allowed, bad: bad.map((b) => ({ index: b.index, scene: b.scene })), error: message,
        });
        await rememberContentFailure(message);
        return { ok: false, tool: "call_agent", role: roleName, error: message, note: "场景名不在剧本场次里：程序拒绝落盘（不许自建地点）" };
      }
    }
  }

  // —— 场景表：**同一张参考图 = 同一个地点** → 程序按图归并（结构，2026-10-29）——
  //   实障 job-5338bd：同一间停尸房被写成 4 条场景（停尸间不锈钢台 / 台边过道 / 过道台底 / 过道），
  //   前三条**挂着同一张** `uploads/停尸场拆解间.png` → 成片会在中途换图、换白模（B1 的复发）。
  //   这里只做结构：`image.file` 相同的场景并成一条（名字取第一条，其余名字进别名），不需要模型再跑一遍。
  if (spec.output === "scenes.json" && Array.isArray(parsed?.scenes) && parsed.scenes.length > 1) {
    const byImage = new Map();
    for (const s of parsed.scenes) {
      const file = String(s?.image?.file ?? "").trim();
      if (!file) continue;
      if (!byImage.has(file)) byImage.set(file, []);
      byImage.get(file).push(s);
    }
    const mergedNotes = [];
    const removed = new Set();
    for (const [file, group] of byImage) {
      if (group.length < 2) continue;
      const base = group[0];
      const baseName = String(base?.name ?? "").trim();
      const stem = path.basename(file, path.extname(file));
      const names = group.map((s) => String(s?.name ?? "").trim()).filter(Boolean);
      const aliases = new Set([
        ...(Array.isArray(base?.aliases) ? base.aliases : []),
        ...(Array.isArray(base?.alias) ? base.alias : []),
        ...names.filter((n) => n !== baseName),
      ]);
      // **别名只留场次头**：模型常把"图片名"当别名写进来（停尸场拆解间），那是图不是地点，去掉。
      base.aliases = [...aliases].map((x) => String(x ?? "").trim()).filter((x) => x && x !== stem && x !== baseName);
      delete base.alias;
      for (const s of group.slice(1)) removed.add(s);
      mergedNotes.push({ file, keep: baseName, merged: names.filter((n) => n !== baseName) });
    }
    if (mergedNotes.length) {
      parsed.scenes = parsed.scenes.filter((s) => !removed.has(s));
      await logEvent(ctx.jobId, {
        type: "call_agent", agent: roleName, phase: "scenes-merged-same-image", round: ctx.round || 0,
        merged: mergedNotes, before: mergedNotes.reduce((n, m) => n + m.merged.length + 1, 0), after: parsed.scenes.length,
        note: "同一张参考图的场景已归并成一条（其余场次头进别名）——同一地点只建一套参考图/白模",
      });
    }
  }

  // —— 场景配图的**空间一致性**（只上报；不按名字自动配图）——
  if (spec.output === "scenes.json" && Array.isArray(parsed?.scenes)) {
    const IN_NAME = /(停尸间|解剖室|室内|台边|台底|过道|仓库内)/;
    const OUT_IMG = /(走廊|胡同|门外|室外|楼外)/;
    const suspect = [];
    for (const s of parsed.scenes) {
      const name = String(s?.name ?? "").trim();
      const file = String(s?.image?.file ?? "").trim();
      if (!name || !file) continue;
      const stem = path.basename(file, path.extname(file));
      if (IN_NAME.test(name) && OUT_IMG.test(stem)) suspect.push({ scene: name, image: stem });
    }
    if (suspect.length) {
      const detail = suspect.map((x) => `「${x.scene}」配的是「${x.image}」`).join("；");
      sceneWarning = `场景配图可能不是同一空间：${detail}`
        + `\n（场景名是室内/房间里的区域，图却是走廊/门外——「过道 ≠ 外走廊」。程序不改配图、不拒收，等你裁决：`
        + `要么让 scenes 换成同一房间的图，要么确认这一场人物真的在门外。）`;
      await logEvent(ctx.jobId, { type: "call_agent", agent: roleName, phase: "scenes-image-warn", round: ctx.round || 0, suspect, note: sceneWarning.slice(0, 600) });
      await logIssue(ctx.jobId, {
        kind: "agent", what: `场景配图空间不一致：${suspect.length} 条（场景名室内、配图是走廊/门外）`,
        evidence: detail, by: "program",
      }).catch(() => {});
    }
  }

  // —— 场景表的**地点覆盖校验**（结构，拒绝落盘）——
  // 每个剧本场次头必须落在**恰好一条**场景的「名字 / 别名」里：同一地点的多个场次头写进同一条场景。
  // 事故 job-d28414：同一间停尸房被拆成 3 条场景（各自挂不同参考图/白模）→ 播到第 27 段整场换景。
  if (spec.output === "scenes.json" && Array.isArray(parsed?.scenes)) {
    const scriptRes = await readState(ctx.jobId, "script.json").catch(() => ({ ok: false }));
    const locs = scriptRes.ok && Array.isArray(scriptRes.data?.scenes)
      ? [...new Set(scriptRes.data.scenes.map((s) => String(s?.location ?? "").trim()).filter(Boolean))] : [];
    if (locs.length) {
      const cover = new Map();
      for (const s of parsed.scenes) {
        const name = String(s?.name ?? "").trim();
        if (!name) continue;
        const keys = [name, ...(Array.isArray(s?.aliases) ? s.aliases : []), ...(Array.isArray(s?.alias) ? s.alias : [])]
          .map((x) => String(x ?? "").trim()).filter(Boolean);
        for (const k of keys) {
          if (!cover.has(k)) cover.set(k, new Set());
          cover.get(k).add(name);
        }
      }
      const uncovered = locs.filter((l) => !cover.has(l));
      const dup = locs.filter((l) => (cover.get(l)?.size || 0) > 1);
      if (uncovered.length || dup.length) {
        const parts = [];
        if (uncovered.length) parts.push(`没有任何场景收下的场次头：${uncovered.join("、")}`);
        if (dup.length) parts.push(`被多条场景同时收下的场次头：${dup.map((l) => `${l}（${[...cover.get(l)].join(" / ")}）`).join("、")}`);
        const message = `场景表的地点覆盖不对：${parts.join("；")}——`
          + `每个剧本场次头必须落在**恰好一条**场景的「名字或别名」里；**同一个物理地点的不同场次头（如"停尸间台边/过道"）必须并进同一条场景**，`
          + `不许为同一地点建多条场景（那会让成片中途换参考图、换白模）。`;
        await logEvent(ctx.jobId, {
          type: "scenes-location-fail", agent: roleName, round: ctx.round || 0, ok: false,
          locations: locs, uncovered, dup, error: message,
        });
        return { ok: false, tool: "call_agent", role: roleName, error: message, note: "场景表没有覆盖全部场次头：程序拒绝落盘" };
      }
    }
  }

  // 落盘与出图回写**共用同一把锁**（state.js 的 updateState）：重跑提取 agent 时，按 name 保留已由媒体层
  // 回写的 image.id/file，不让"整表重写"把已出图的成果冲掉（与并发出图回写是同一类 bug、同一个回写口径）。
  let imagesKept = 0;
  // —— 按场次分批产出的产物（script）：**按场次名合并**，不是整表覆盖 ——
  // 铁律：程序只做**结构合并 + 如实报缺**（上游清单里有、两边都没有的场次），**不判内容好坏、不判合格**。
  let mergeInfo = null;
  if (spec.mergeBy) {
    const by = spec.mergeBy;
    // **场次身份**（2026-10-22）：同一地点可能有多个场次（原文 1-1 门口<夜><外>、1-2 门口<晨><内>）。
    //   只按地点合并会把它们压成一场、后一场覆盖前一场（真事故 job-5b76d2：剧情少了一半）。
    //   所以地点之外再加上昼夜/内外作合并键；没有这两个字段时退回只按地点（旧任务兼容）。
    const keyOf = (s) => {
      const base = String(s?.[by] ?? "").trim();
      if (!base) return "";
      if (by !== "location") return base;
      const t = String(s?.timeOfDay ?? "").trim();
      const e = String(s?.intExt ?? "").trim();
      return t || e ? `${base}|${t}|${e}` : base;
    };
    const locOf = (s) => String(s?.[by] ?? "").trim();
    const scenesRes = await readState(ctx.jobId, "scenes.json");
    const order = (scenesRes.ok && Array.isArray(scenesRes.data?.scenes) ? scenesRes.data.scenes : [])
      .map((s) => String(s?.name ?? "").trim()).filter(Boolean);
    const prevRes = await readState(ctx.jobId, spec.output);
    const prevList = prevRes.ok && Array.isArray(prevRes.data?.[spec.key]) ? prevRes.data[spec.key] : [];
    const incoming = (Array.isArray(list) ? list : []).filter((s) => locOf(s));
    // **同键不能直接覆盖**（2026-11-05 实障 job-670b5a）：剧本按"场次"分批映射，但多个场次会被写成
    //   同一个地点名（1-1/1-2/1-3 都写成「停尸场」）→ 以前 `byName.set(key, s)` 后写覆盖前写，
    //   台词最多的 1-2 过道争执整整一场被 1-3 冲掉（20 多句台词丢失），下游台词表一直为空。
    //   现在：同一批内同键**拼 beats**；跨批若与已有内容几乎不重叠（=不同场次）→ 追加，
    //   高度重叠（=同一个场次重跑）→ 用新结果替换，避免旧内容残留。
    const normBeat = (b) => `${String(b?.kind || "")}|${String(b?.text || "").replace(/\s+/g, "")}`;
    const mergeScene = (base, next) => {
      if (!base) return next;
      const nextBeats = Array.isArray(next?.beats) ? next.beats : [];
      const oldBeats = Array.isArray(base?.beats) ? base.beats : [];
      if (!nextBeats.length) return { ...base, ...next, beats: oldBeats };
      const oldSigs = new Set(oldBeats.map(normBeat));
      const overlap = nextBeats.filter((b) => oldSigs.has(normBeat(b))).length / nextBeats.length;
      if (overlap >= 0.5) return { ...base, ...next };       // 同一场次重跑：以新结果为准
      const seenSig = new Set(oldSigs);
      const beats = [...oldBeats];
      for (const b of nextBeats) {
        const sig = normBeat(b);
        if (seenSig.has(sig)) continue;
        seenSig.add(sig);
        beats.push(b);
      }
      return { ...base, ...next, beats };
    };
    const byName = new Map();
    for (const s of prevList) { const k = keyOf(s); if (k) byName.set(k, s); }
    for (const s of incoming) {
      const k = keyOf(s);
      if (!k) continue;
      byName.set(k, mergeScene(byName.get(k), s));
    }
    // 顺序以**上游场次清单**为准（结构排序，不是内容判断）；清单外的场次如实追加在末尾。
    const entries = [...byName.entries()];
    const inOrder = order.length
      ? order.flatMap((n) => entries.filter(([, s]) => locOf(s) === n).map(([, s]) => s))
      : [];
    const outside = entries.filter(([, s]) => !order.includes(locOf(s))).map(([, s]) => s);
    const outsideNames = outside.map(locOf);
    const mergedList = order.length ? [...inOrder, ...outside] : entries.map(([, s]) => s);
    // **同一段剧情不许落成两个场次**（2026-11-05 根因）：剧本按场次分批产出，原文没有场次头时，
    //   同一段正文会被两个场次名各收一遍（实测 job-ba8b67：停尸场 / 逃亡选择场 的 25 条对白逐条相同，
    //   全片对白翻倍、台词表里 25 条重复）。判据是**结构指纹**：beats 文本序列完全相同、场次名不同。
    //   程序只报不删（该保留哪一场是内容判断，交总控/用户；台词表按"同段同人同句"去重止损）。
    const sceneSig = (s) => (Array.isArray(s?.beats) ? s.beats : [])
      .map((b) => `${String(b?.kind || "")}:${String(b?.text || "").replace(/\s+/g, "")}`).join("|");
    const sigOwner = new Map();
    const duplicateScenes = [];
    for (const s of mergedList) {
      const sig = sceneSig(s);
      if (!sig) continue;
      const first = sigOwner.get(sig);
      if (!first) { sigOwner.set(sig, s); continue; }
      if (locOf(first) !== locOf(s)) duplicateScenes.push(`${locOf(first)} ↔ ${locOf(s)}（${(s.beats || []).length} 个 beat 完全相同）`);
    }
    await writeState(ctx.jobId, spec.output, { [spec.key]: mergedList });
    const missingScenes = order.filter((n) => !entries.some(([, s]) => locOf(s) === n));
    mergeInfo = { incoming: incoming.map((s) => s[by]), total: mergedList.length, orderTotal: order.length, missingScenes, outside: outsideNames, duplicateScenes };
    await logEvent(ctx.jobId, {
      type: "call_agent", agent: roleName, phase: "merge", round: ctx.round || 0, by,
      incoming: incoming.map((s) => `${s[by]}${s.timeOfDay ? `/${s.timeOfDay}` : ""}${s.intExt ? `/${s.intExt}` : ""}`),
      kept: prevList.length, total: mergedList.length,
      orderTotal: order.length, missingScenes, outside: outsideNames, duplicateScenes,
      note: `按「${by}」把本次 ${incoming.length} 场合并进 ${spec.output}（合计 ${mergedList.length} 场）`
        + (order.length
          ? (missingScenes.length
            ? `；**上游场次清单里还缺 ${missingScenes.length} 场**（${missingScenes.slice(0, 8).join("、")}）——如实报给总控，程序不判合格`
            : "；上游场次清单已齐")
          : "；读不到 scenes.json 的场次清单，仅按场次名合并（未排序）")
        + (duplicateScenes.length
          ? `；**疑似同一段剧情被收了两遍：${duplicateScenes.slice(0, 4).join("；")}** —— 只报不删，请核定归属后删掉多的一条`
          : ""),
    });
  } else if (spec.key) {
    // —— 整表产出 agent（roles/scenes/props）的「不许静默缩表」结构护栏 ——
    // 现场（一次真实任务）：总控发「只补一条角色…其余已有条目保持不变，只补这一条」→ roles agent 照做的
    //   后果是**只输出这一条** → 整表覆盖 → 原有条目（含主角）全被冲掉 → 下游某段细化拿到的角色表只剩那一条。
    // 判定**纯结构**（不判内容）：本次新表的 name 集合是否丢了现表已有的具名条目。丢了 → 拒绝覆盖、如实回总控。
    // 程序不判"该不该删"（那是内容）；确要整表替换/删除条目时，调用方须显式带 replaceTable:true 重发
    //（与 confirmCost 同一套「显式确认」口径）。
    if (spec.wholeTable) {
      const prevRes = await readState(ctx.jobId, spec.output);
      const prevList = prevRes.ok && Array.isArray(prevRes.data?.[spec.key]) ? prevRes.data[spec.key] : [];
      const nameOf = (x) => String(x?.name ?? "").trim();
      const prevNames = prevList.map(nameOf).filter(Boolean);
      const newNames = new Set((Array.isArray(list) ? list : []).map(nameOf).filter(Boolean));
      const dropped = prevNames.filter((n) => !newNames.has(n));
      if (prevNames.length && dropped.length && args?.replaceTable !== true) {
        const error = `整表回写被拦下：本次「${roleName}」只给了 ${newNames.size} 条，比现表（${prevNames.length} 条）少了已存在的 ${dropped.length} 条：${dropped.join("、")}。`
          + `这类 agent 是**整表产出**——「只补某一条」会把其余条目**整表冲掉**（已存在、本次没给的条目会从表里消失，下游按这张表取图的段就引用不到它们）。`
          + `请把**完整表**（全部既有条目 + 本次新增）一次性重发；确要整表替换/删除条目时，带 replaceTable:true 重发。`;
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0,
          needs: `rerun:${roleName}`, dropped, error,
        });
        return { ok: false, tool: "call_agent", role: roleName, needsConductor: true, dropped, error, note: "程序不代跑：整表缩水不落盘（避免把已存在条目冲掉）" };
      }
      // —— 「只改某一条」的**定点护栏**（用户 2026-10-13 定，与 `patch_entry` 互补）——
      // 总控用 call_agent 重跑整表产出 agent 时，可带 `onlyEntry:"<条目名>"` 声明"本轮只许改这一条"。
      // 程序**逐条比对**：只有被点名那条可以变；**其余任何已有条目被动过 → 整批不落盘、如实回总控**。
      // 为什么：这些 agent 是整表产出，改一条就得整表重跑，其余条目常被顺手改动（措辞/字段漂移）——
      //   下游按表取图的段就引用到"没让人改、却变了"的锚点。程序**不判内容**，只判"除它以外有没有别的条目变"。
      if (args?.onlyEntry) {
        const onlyName = String(args.onlyEntry).trim();
        const byName = new Map(prevList.map((x) => [nameOf(x), x]));
        const dirty = [];
        for (const item of (Array.isArray(list) ? list : [])) {
          const n = nameOf(item);
          if (!n || n === onlyName) continue;
          const prev = byName.get(n);
          if (!prev) continue; // 新增条目：由上面的缩表护栏负责，不算"动过已有条目"
          const fields = changedFields(prev, item);
          if (fields.length) dirty.push({ name: n, fields });
        }
        if (dirty.length) {
          const error = `「只改 ${onlyName}」定点护栏拦下：除「${onlyName}」外，还有 ${dirty.length} 条**已有条目也被改了**（${dirty.map((d) => `${d.name}[${d.fields.join(",")}]`).join("、")}）——整批不落盘（被动过就拒收）。`
            + `请让「${roleName}」**只改「${onlyName}」、其余条目逐字原样交回**；或直接改用 patch_entry 定点改那一条。`;
          await logEvent(ctx.jobId, {
            type: "call_agent", agent: roleName, phase: "fail", round: ctx.round || 0,
            needs: `rerun:${roleName}`, onlyEntry: onlyName, dirtyEntries: dirty, error,
          });
          return { ok: false, tool: "call_agent", role: roleName, needsConductor: true, onlyEntry: onlyName, dirtyEntries: dirty, error, note: "定点护栏：除点名条目外被动过 → 整批不落盘" };
        }
      }
    }
    // —— 用户图认领必须**有名字依据**（用户 2026-10-23 定：不许靠"长得像"猜）——
    //   判据（纯结构）：`image.source==="user"` 的条目，引用那张用户图的名字，必须与**角色名或别名**逐字相同/互相包含
    //   （"宗馨薇-骨架义体" 含 "宗馨薇" → 认；"拆件工甲" 与 "壮硕身影" 无包含 → 必须把图名写进 aliases 才能认）。
    //   对不上就**拒绝落盘**：要么把图名写进别名（显式声明"这张图是谁"），要么别认领、去问用户。
    if (spec.output === "roles.json" && Array.isArray(list) && list.length) {
      const refs = await listUserRefFacts(ctx.jobId).catch(() => ({ refs: [] }));
      const byFile = new Map((refs.refs || []).map((r) => [String(r.file || "").trim(), r]));
      const norm = (s) => String(s ?? "").trim().replace(/\.(png|jpe?g|webp|gif|bmp)$/i, "").replace(/\s+/g, "");
      const hit = (a, b) => {
        if (!a || !b) return false;
        if (a === b) return true;
        const [long, short] = a.length >= b.length ? [a, b] : [b, a];
        return short.length >= 2 && long.includes(short);
      };
      const bad = [];
      for (const item of list) {
        const file = String(item?.image?.file || "").trim();
        if (!file || String(item?.image?.source || "").trim() !== "user") continue;
        const ref = byFile.get(file);
        if (!ref) continue;                       // 文件不存在由其它校验报，这里不重复
        const names = [norm(item?.name), ...(Array.isArray(item?.aliases) ? item.aliases.map(norm) : [])].filter(Boolean);
        if (!names.some((n) => hit(n, norm(ref.name)))) {
          bad.push({ role: String(item?.name || ""), image: String(ref.name || ""), aliases: item?.aliases || [] });
        }
      }
      if (bad.length) {
        const error = `用户图**认领没有名字依据**，拒绝落盘：`
          + bad.map((b) => `角色「${b.role}」引用了用户图「${b.image}」，但角色名/别名里没有「${b.image}」`).join("；")
          + `。规则：用户图的名字就是这把钥匙——要么把**图名写进该角色的 aliases**（＝明确声明"这张图是谁"），`
          + `要么**别认领这张图**（image.file 留空），用 ask_user 一次问清用户。**不许按长相猜**：`
          + `猜对了是偶然，猜错了用户得重新补图（这正是"没认出来又让我提供"的根因）。`;
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "user-image-unclaimed", round: ctx.round || 0,
          issues: bad, error,
        });
        return { ok: false, tool: "call_agent", role: roleName, needsConductor: true, issues: bad, error, note: "用户图认领缺名字依据：程序拒绝落盘" };
      }
    }
    // 【段结构·唯一落盘口】（用户 2026-10-26「要去解决根本问题」）：
    //   ① 已有产物的段，**不许**被整表重写改边界（否则提示词/台词归属/镜头/成片全挂错段）；
    //   ② 通过后统一走 commitSegments：只给结构真的变了的段写 `_bounds.json` 并作废其产物签名，
    //      下游据此只重做受影响的段（不再靠零散 mtime 猜）。
    let segmentsCommitted = false;
    if (spec.output === "segments.json" && Array.isArray(list)) {
      const guard = await guardSegmentsRewrite(ctx.jobId, list);
      if (!guard.ok) {
        await logEvent(ctx.jobId, {
          type: "call_agent", agent: roleName, phase: "structure-rewrite-denied", round: ctx.round || 0,
          problems: guard.problems, error: guard.error,
        });
        return { ok: false, tool: "call_agent", role: roleName, needsConductor: true, problems: guard.problems, error: guard.error, note: "整表重切被拒：已有产物的段必须走定点通道" };
      }
      await commitSegments(ctx.jobId, list, { by: `agent:${roleName}`, reason: String(args?.task || "").slice(0, 160) });
      segmentsCommitted = true;
    }
    const written = segmentsCommitted ? { ok: true } : await updateState(ctx.jobId, spec.output, (data) => {
      const prevList = Array.isArray(data?.[spec.key]) ? data[spec.key] : [];
      for (const item of list) {
        const prev = prevList.find((p) => String(p?.name ?? "").trim() === String(item?.name ?? "").trim());
        const id = String(prev?.image?.id || "").trim();
        const file = String(prev?.image?.file || "").trim();
        if (!id && !file) continue;
        item.image = { ...(item.image || {}), id: id || String(item?.image?.id || ""), file: file || String(item?.image?.file || "") };
        imagesKept += 1;
      }
      return parsed;
    });
    // 表还不存在（首次提取）→ updateState 读不到、如实返回 ok:false，退回普通写入。
    if (!written.ok) await writeState(ctx.jobId, spec.output, parsed);
  } else {
    await writeState(ctx.jobId, spec.output, parsed);
  }
  // 结构校验（只判形状/编号/区间，不判内容）；结果**只作提示**，不拦截（只提示不拒绝）。
  // allowedScenes：分段场景名必须是剧本场次之一（剧本地点＝原文场次头，逐字）；没有 script.json 就不查。
  let allowedScenes = null;
  if (spec.output === "segments.json") {
    const scriptRes = await readState(ctx.jobId, "script.json").catch(() => ({ ok: false }));
    const locs = scriptRes.ok && Array.isArray(scriptRes.data?.scenes)
      ? scriptRes.data.scenes.map((s) => String(s?.location ?? "").trim()).filter(Boolean) : [];
    if (locs.length) allowedScenes = locs;
  }
  const structure = validateStructure(roleName, parsed, { unitsTotal, units: built.unitTexts, allowedScenes });
  await logEvent(ctx.jobId, {
    type: "structure", agent: roleName, round: ctx.round || 0,
    ok: structure.ok, count: list ? list.length : 1, unitsTotal, issues: structure.issues, parsedFrom,
    toolRounds: agentSession?.toolRounds ?? 0, toolCalls: agentSession?.toolCalls || [],
  });
  // 段数漂移护栏（用户 2026-10-13）：段数相对上一版**偏离 >20%** → **如实报出**（只报、不拦、不改内容）。
  {
    const newCount = list ? list.length : 1;
    const drift = prevSegCount > 0 ? (newCount - prevSegCount) / prevSegCount : 0;
    if (prevSegCount > 0 && Math.abs(drift) > 0.2) {
      await logEvent(ctx.jobId, {
        type: "structure-drift", agent: roleName, round: ctx.round || 0,
        prevCount: prevSegCount, newCount, drift: Math.round(drift * 100) / 100,
        note: `段数从 ${prevSegCount} 变成 ${newCount}（${drift > 0 ? "+" : ""}${Math.round(drift * 100)}%）：偏离超过 20%，**如实报出**。修分段问题应走**定点**（patch_segment_bounds / 结构 ops），不要整表重切。`,
      });
    }
  }
  const skipped = Array.isArray(parsed.skipped) ? parsed.skipped.length : 0;

  // —— 结构判据兜底（**可核**：只判结构，不判内容、不用题材词表）——
  // ① 段缺 scene/场景名为空 → 判需修正或升级（硬判据，见 validate.js 的 hard 标记）。
  const hardIssues = Array.isArray(structure.hardIssues) ? structure.hardIssues : [];
  if (hardIssues.length) {
    await logEvent(ctx.jobId, {
      type: "segment-structure", agent: roleName, round: ctx.round || 0, ok: false,
      needs: "rerun:segment", issues: hardIssues,
      note: "段结构命中硬判据（如场景名为空）：判需修正或升级（交总控裁决，程序不代跑）",
    });
  }
  // ② script.json 的说话人/地点必须来自原文或三张表（结构比对：名字是否出现；找不到→判需修正或升级）。
  let grounding = null;
  if (roleName === "script") {
    grounding = await checkScriptGrounding(ctx.jobId, parsed);
    await logEvent(ctx.jobId, {
      type: "script-grounding", agent: roleName, round: ctx.round || 0, ok: grounding.ok,
      checked: grounding.checked, violations: grounding.violations, evidence: grounding.evidence,
      needs: grounding.ok ? "" : "rerun:script",
      note: grounding.ok
        ? "脚本里的说话人/地点都能在原文或三张表里找到（结构比对通过）"
        : `脚本里有 ${grounding.violations.length} 个名字既不在原文、也不在三张表 → 判需修正或升级（交总控裁决，程序不自动重跑）`,
    });
  }
  const structureNote = structure.ok ? "" : `；结构提示 ${structure.issues.length} 条（不拦截）`;
  const hardNote = hardIssues.length
    ? `；**结构硬判据：${hardIssues.map((i) => i.error).join("；")} → 判需修正或升级（交总控裁决）**`
    : "";
  const groundingNote = grounding && !grounding.ok
    ? `；**script.json 名字核对：${grounding.violations.length} 个名字既不在原文、也不在三张表（${grounding.violations.slice(0, 6).map((v) => `${v.kind}:${v.name}`).join("、")}）→ 判需修正或升级（交总控裁决，不自动重跑）**`
    : "";
  const toolNote = agentSession?.toolRounds ? `，工具调用 ${agentSession.toolRounds} 轮` : "";
  // 按场次合并的如实回报（**只报结构事实**：本次写了哪几场、合计几场、上游清单还缺哪几场）。
  const mergeNote = mergeInfo
    ? `；**按场次合并**：本次写入 ${mergeInfo.incoming.length} 场（${mergeInfo.incoming.join("、") || "（无）"}），合计 ${mergeInfo.total} 场`
      + (mergeInfo.orderTotal
        ? (mergeInfo.missingScenes.length
          ? `；**上游场次清单还缺 ${mergeInfo.missingScenes.length} 场：${mergeInfo.missingScenes.join("、")}** —— 如实报给你，是否算够由你判（程序不判合格）`
          : "，上游清单已齐")
        : "（读不到 scenes.json 场次清单，未排序）")
      + (mergeInfo.outside.length ? `；不在上游清单里的场次：${mergeInfo.outside.join("、")}` : "")
      + (mergeInfo.duplicateScenes.length
        ? `；**疑似同一段剧情被两个场次各收了一遍（内容完全相同）：${mergeInfo.duplicateScenes.join("；")}**`
          + `——程序只报不删：请核定归属后删掉多的一条（否则对白会翻倍；台词表会按"同段同人同句"去重止损，但那只是止损）`
        : "")
    : "";
  const summary = (spec.key
    ? `${spec.output} 已写入：${spec.key} ${list.length} 条${skipped ? `，skipped ${skipped} 条` : ""}${structureNote}${hardNote}${groundingNote}${mergeNote}${toolNote}`
    : `${spec.output} 已写入（对象产物）${structureNote}${hardNote}${groundingNote}${toolNote}`);
  // 本轮已完整成功：清掉内容产物上记录的结构步错误（下次重跑不再附旧错误）。
  if (contentArtifact) {
    await writeContentMeta(ctx.jobId, contentArtifact.rel, { ...contentArtifact.meta, error: "" }).catch(() => {});
  }
  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, {
    type: "call_agent", agent: roleName, phase: "done", round: ctx.round || 0,
    output: spec.output, count: list ? list.length : 1, skipped, imagesKept, parsedFrom,
    merge: mergeInfo ? { incoming: mergeInfo.incoming, total: mergeInfo.total, missingScenes: mergeInfo.missingScenes, duplicateScenes: mergeInfo.duplicateScenes } : null,
    structureOk: structure.ok, hardIssues: hardIssues.length, groundingOk: grounding ? grounding.ok : null,
    toolRounds: agentSession?.toolRounds ?? 0, startedAt, elapsedMs,
  });
  return {
    ok: true, tool: "call_agent", role: roleName, output: spec.output, path: spec.output,
    count: list ? list.length : 1, skipped, imagesKept, summary, structure, parsedFrom,
    hardIssues, grounding, merge: mergeInfo,
    ...(dialogueWarning ? { warning: dialogueWarning } : {}),
    ...(sceneWarning ? { warning: [dialogueWarning, sceneWarning].filter(Boolean).join("\n\n") } : {}),
    toolRounds: agentSession?.toolRounds ?? 0, startedAt, elapsedMs,
  };
}

// call_media（T4 真实现）：出图（角色定妆图/场景底图/道具单品图）或出片（某段正片）。
// 实现全部在 media.js（调用层 comfy.js + 模板注入）；本函数只做分派。
// 顺带把这次出图/出片记进「处理链」（唯一映射见 handlingChain.js）：供"质检判不通过 → 之后有没有重出"可见。
export async function callMedia(args = {}, ctx) {
  // **出片一律后台化**（用户 2026-11-02：总控不应把回合卡在 GPU 上）。
  //   直接 call_media(kind:"video") 是**同步等待**——总控等在回合里，节点一空、下一段准备/建模就全停。
  //   统一改成 `cycleRender(background)`：提交即返回，跑完自动质检→建卡→叫醒总控。
  //   例外：工序内部（`fromStep:true`，在 cycleRender 的后台任务里）必须直连 runMedia，否则递归。
  const seg = parseSegIndex(args?.segment);
  if (String(args?.kind || "") === "video" && args?.fromStep !== true && isSegIndex(seg)) {
    const { cycleRender } = await import("./cycle.js");
    const out = await cycleRender(ctx.jobId, seg, String(args?.tier || "draft"), { background: true });
    await logEvent(ctx.jobId, {
      type: "media", phase: "redirect-background", segment: seg, tier: String(args?.tier || "draft"),
      taskId: out?.taskId || "", note: "视频直接调用已转为后台任务（提交即返回，完成自动叫醒）",
    }).catch(() => {});
    return out;
  }
  // **出图也后台化**（用户 2026-11-06：「去生成一张图就自己停在那了」）：
  //   出片早在 2026-11-02 就改成后台（见下一条 redirect-background），出图还是同步的——
  //   一张场景图 2–4 分钟，这期间总控整轮被 GPU 卡住，什么都干不了。
  //   与出片同口径：提交后台任务立刻返回，跑完由 background.js 的完成钩子叫醒总控。
  //   工序内部（fromStep:true）仍直连，避免递归。
  if (String(args?.kind || "") === "image" && args?.fromStep !== true) {
    const type = String(args?.type || "").trim();
    const name = String(args?.name || "").trim();
    const taskId = await startTask(ctx.jobId, {
      kind: "media:image",
      label: `出图·${type}${name ? `·${name}` : ""}`,
      meta: { type, name, segment: Number(args?.segment) || null },
    }, async () => {
      const out = await runMedia(args, ctx);
      await recordMediaCall(ctx.jobId, args, out).catch(() => {});
      return out;
    });
    await logEvent(ctx.jobId, {
      type: "media", phase: "image-submitted", type, name, taskId,
      note: `出图已转后台任务（提交即返回，完成自动叫醒）：${type}${name ? `·${name}` : ""}`,
    }).catch(() => {});
    return {
      ok: true, tool: "call_media", kind: "image", type, name, background: true, taskId, submitted: true,
      note: `这张图（${type}${name ? `·${name}` : ""}）已提交后台生成；**现在别给它发自检**（图还没出来），`
        + `先去干别的（下一段/别的工序），出完会自动叫醒你，那时再发 qc:image。`,
    };
  }
  const result = await runMedia(args, ctx);
  await recordMediaCall(ctx.jobId, args, result).catch(() => {});
  return result;
}

// get_characters（总控用）：**查**角色资产表（跨任务复用的角色库），问用户之前先查。
//   args＝{} 返回全表；args＝{name} 按名字/别名查一条（查不到如实说查不到）。
//   为什么要有：缺口事实是按「名字/别名」比对的——剧本叫「老孙」、表里叫「孙叔」且没写别名时，
//   会被误报成"表里没有"，总控只能去问用户。先查一眼就能认出是同一个人。
async function getCharactersTool(args = {}, ctx) {
  const { characters } = await readCharacters();
  const name = String(args?.name || "").trim();
  await logEvent(ctx.jobId, { type: "tool", tool: "get_characters", ok: true, name, count: characters.length });
  if (!name) {
    return { ok: true, tool: "get_characters", characters, note: `角色资产表共 ${characters.length} 条` };
  }
  const hit = matchCharacter(characters, name);
  if (!hit) {
    return { ok: false, tool: "get_characters", error: `角色资产表里没有「${name}」（按名字/别名都没匹配到）`, characters };
  }
  const miss = missingFields(hit);
  return {
    ok: true, tool: "get_characters", character: hit, missing: miss,
    note: `角色资产表已有「${hit.name}」${Array.isArray(hit.aliases) && hit.aliases.length ? `（别名：${hit.aliases.join("、")}）` : ""}${miss.length ? `；仍缺：${miss.join("/")}` : ""}`,
  };
}

// set_character（总控用）：把「用户答的角色信息」写进**角色资产表**（跨任务复用，v2/data/_assets/characters.json）。
// 程序只做结构：upsert 一条 + 如实回「仍缺哪些关键字段」；**内容来自用户/agent 对用户答案的转述**，程序不编。
async function setCharacterTool(args = {}, ctx) {
  const res = await upsertCharacter({
    id: args?.id,
    name: args?.name,
    aliases: args?.aliases,
    gender: args?.gender,
    age: args?.age,
    height: args?.height,
    build: args?.build,
    voice: args?.voice,
    voiceOnly: args?.voiceOnly,
    appearance: args?.appearance,
    note: args?.note,
  });
  await logEvent(ctx.jobId, { type: "tool", tool: "set_character", ok: Boolean(res.ok), name: String(args?.name || ""), error: res.error || "" });
  if (!res.ok) return { ok: false, tool: "set_character", error: res.error };
  return {
    ok: true, tool: "set_character", character: res.character, missing: res.missing,
    note: `已写进角色资产表：${res.character.name}（跨任务复用）${res.missing.length ? `；仍缺：${res.missing.join("/")}——继续问用户` : ""}`,
  };
}

// ask_user（总控用）：**主动停下问用户**——把问题写进对话（客户端能看到），并让本轮以 awaitingAnswer 收尾。
// 程序只做结构：写对话 + 记事件 + 交给循环停住；用户的回答走对话/指令那条路**续跑**（不在这里处理内容）。
async function askUserTool(args = {}, ctx) {
  const question = String(args?.question || "").trim();
  if (!question) return { ok: false, tool: "ask_user", error: "缺 question（要问用户什么）" };
  await appendMessage(ctx.jobId, { by: "conductor", text: question, round: ctx.round || 0 }).catch(() => {});
  await logEvent(ctx.jobId, { type: "conductor", phase: "ask-user", turn: ctx.round || 0, question });
  return { ok: true, tool: "ask_user", awaitingAnswer: true, question, note: "已把问题写进对话并停下：等用户回答后再续跑" };
}

// write_positions（总控用）：把"某场景的人物站位与机位"落成**位置契约**（结构校验后落盘）。
// 内容（谁站哪、机位在哪一侧）由**人**决定、总控照录（用户 2026-10-10）；程序只校验形状、不判内容。
export async function writePositionsTool(args = {}, ctx) {
  const scene = String(args?.scene || "").trim();
  if (!scene) return { ok: false, tool: "write_positions", error: "缺 scene（要写哪个场景的站位/机位）" };
  // 总控/人工**显式**写位置契约：允许改姿势（其它自动写入口默认走姿势锁定）。
  const res = await saveSceneRegistry(ctx.jobId, scene, { cameras: args?.cameras, slots: args?.slots, space: args?.space, allowPoseChange: true });
  if (!res.ok) {
    await logEvent(ctx.jobId, { type: "tool", tool: "write_positions", scene, ok: false, errors: res.errors });
    return { ok: false, tool: "write_positions", scene, error: `位置契约结构校验未通过：${res.errors.join("；")}`, issues: res.errors, note: "程序不代改：改形状后重发" };
  }
  const summary = registrySummary(res.registry);
  await logEvent(ctx.jobId, { type: "tool", tool: "write_positions", scene, ok: true, cameras: res.registry.cameras.length, slots: res.registry.slots.length, summary, note: "位置契约已落盘（供分镜/enrich 按 id 引用）；由人确认" });
  return { ok: true, tool: "write_positions", scene, summary, cameras: res.registry.cameras, slots: res.registry.slots };
}

// log_issue（总控用）：把"测试期遇到的问题"记进 issues.ndjson（**只记录，不拦流程**）。
// 为什么要有（用户 2026-10-22）：问题只散落在日志和 say 里，换个会话就找不到；报告也只能反推。
// 边界：程序只做结构（必填 what、kind 闭集、状态闭集），**不判该不该修、不自动改任何规则**。
export async function logIssueTool(args = {}, ctx) {
  const KINDS = ["contract", "agent", "infra", "other"];
  const STATUS = ["open", "fixed", "wontfix"];
  const kind = String(args?.kind || "other");
  const status = String(args?.status || "open");
  if (!KINDS.includes(kind)) return { ok: false, tool: "log_issue", error: `kind 必须是 ${KINDS.join("/")} 之一（收到「${kind}」）` };
  if (!STATUS.includes(status)) return { ok: false, tool: "log_issue", error: `status 必须是 ${STATUS.join("/")} 之一（收到「${status}」）` };
  const res = await logIssue(ctx.jobId, {
    kind, status, what: args?.what, evidence: args?.evidence, by: String(ctx?.by || "conductor"),
  });
  return res.ok
    ? { ok: true, tool: "log_issue", item: res.item, note: "已记入 issues.ndjson（只做记录，不拦流程）" }
    : { ok: false, tool: "log_issue", error: res.error };
}

export async function readStateTool({ path: rel } = {}, ctx) {
  return readState(ctx.jobId, String(rel || ""));
}

// 读本任务原文的**编号句子**（编号＝segments.json 的 startUnit/endUnit 口径）。
// 为什么要有：总控核对漏句/补段时必须能直接读到原文；先前只有 read_file（限 v2/、且要自己拼
// data/<jobId>/story.txt）与 read_state（只认 JSON），实测 job-18f5b9 连续 6 轮读不到原文 → 熔断停下。
export async function readStoryTool({ startUnit, endUnit, tail, limit } = {}, ctx) {
  const res = await readTextState(ctx.jobId, "story.txt");
  if (!res.ok) {
    return { ok: false, tool: "read_story", error: "读不到本任务原文 story.txt（任务可能不是用「原文」建的）" };
  }
  const units = splitSentences(res.text || "");
  const total = units.length;
  if (!total) return { ok: false, tool: "read_story", error: "story.txt 为空" };
  const MAX = 120; // 单次上限：够核对一段，避免把上下文撑爆
  let start = Math.max(1, Number(startUnit) || 1);
  let end = Math.min(total, Number(endUnit) || total);
  const tailN = Number(tail);
  if (Number.isFinite(tailN) && tailN > 0) {
    start = Math.max(1, total - Math.floor(tailN) + 1);
    end = total;
  } else if (!Number.isFinite(Number(endUnit)) && Number(limit) > 0) {
    end = Math.min(total, start + Math.floor(Number(limit)) - 1);
  }
  if (end < start) return { ok: false, tool: "read_story", error: `区间不合法：${start}–${end}（全文共 ${total} 句）` };
  const truncated = end - start + 1 > MAX;
  if (truncated) end = start + MAX - 1;
  const text = units.slice(start - 1, end).map((t, i) => `${start + i}. ${t}`).join("\n");
  return {
    ok: true, tool: "read_story",
    totalUnits: total, startUnit: start, endUnit: end, units: end - start + 1,
    truncated, note: truncated ? `单次最多 ${MAX} 句：本次只返回 ${start}–${end}，需要后面的再调一次` : "",
    text,
  };
}

export async function listStateTool(_args, ctx) {
  return listState(ctx.jobId);
}

// —— 后台长任务（用户 2026-10-24）：查单个 / 列出全部 ——
//   长步骤（建模/渲染）提交后台后，总控用这两个工具查看状态，而不是干等。
export async function checkTaskTool(args = {}, ctx = {}) {
  const id = String(args?.taskId || "").trim();
  if (!id) return { ok: false, tool: "check_task", error: "需要 taskId（后台任务号）" };
  const got = await getTask(ctx.jobId, id);
  if (!got.ok) return { ok: false, tool: "check_task", taskId: id, error: got.error };
  const t = got.task;
  return {
    ok: true, tool: "check_task", taskId: id, status: t.status, label: t.label,
    summary: t.summary || "", error: t.error || "", startedAt: t.startedAt, finishedAt: t.finishedAt,
    note: t.status === "running" ? "还在跑：先做别的，过一会儿再查" : (t.status === "done" ? "已完成" : "没成功，看 error"),
  };
}

export async function listTasksTool(_args = {}, ctx = {}) {
  const items = await listTasks(ctx.jobId);
  return {
    ok: true, tool: "list_tasks", count: items.length,
    tasks: items.slice(0, 20).map((t) => ({
      taskId: t.id, kind: t.kind, label: t.label, status: t.status,
      startedAt: t.startedAt, finishedAt: t.finishedAt, summary: t.summary || "", error: t.error || "",
    })),
  };
}

// 每段"到哪一步了"（**只读**，纯结构计数：查文件在不在、引用的参考图有没有出图；含两档产物与分辨率/步数）。
export async function segmentStatusTool(_args, ctx) {
  return segmentStatus(ctx.jobId, ctx.settings);
}

// 工具分派（唯一入口）：未知工具**如实回报**，不静默忽略、不代跑。
export async function executeCall(call, ctx) {
  const tool = String(call?.tool || "").trim();
  const args = call?.args && typeof call.args === "object" ? call.args : {};
  if (tool === "call_agent") return callAgent(args, ctx);
  if (tool === "call_media") return callMedia(args, ctx);
  // 段内镜头/运镜设计（**唯一实现**见 shots.js）：按段跑「多方案 → 互评 → 导演定稿」，落 segments/<n>/shots.md。
  if (tool === "design_shots") return runShotsDesign(args, ctx);
  // 段结构变更执行器（**唯一一份**，见 segmentRestructure.js）：改段的划分 + 自动重排；
  // 有成本（会让已出片的段需重出）时默认回 needsConductor，需 args.confirmCost=true 才执行。
  if (tool === "restructure_segments") return executeStructureOps(ctx.jobId, args, ctx);
  // 改某段时长（estSeconds）——**唯一通道**（2026-10-08）：时长归段表管，enrich 改不动段表，
  // 于是"台词超预算"只能靠挪段/拆段解、最省的"放宽本段"走不通（见 setSegmentDuration 头注）。
  if (tool === "set_segment_duration") return setSegmentDuration(ctx.jobId, args, ctx);
  // 定点补边界（用户 2026-10-13）：漏句/边界问题**只改某一段的句区间**，段数与其余段不动（禁止整表重切）。
  if (tool === "patch_segment_bounds") return patchSegmentBounds(ctx.jobId, args, ctx);
  // 定点改段字段（用户 2026-10-14）：只改某段的 mode/title/summary/scene，段数/句区间/段身份一律不动。
  // 事故 job-2f41bc：段表自己矛盾（mode=环境 但 summary 写着女主在场），而总控**没有通道改 mode** → 5 轮死循环。
  if (tool === "patch_segment_field") return patchSegmentField(ctx.jobId, args, ctx);
  // 定点修订单条（用户 2026-10-13）：跨 roles/scenes/props/transitions 的"只许定点"通道——
  // 只改**点名的那一条**的指定字段，其余条目逐字不动（工具形状保证）。见 tablePatch.js 头注。
  if (tool === "patch_entry") return patchTableEntry(ctx.jobId, args, ctx);
  // 导演锁定（**唯一通道**，见 directorLocks.js）：导演中途拍板的修改落成硬锚点——
  // 下游 enrich 不得写回旧内容、qc 不得再报同一问题；锁之前程序会核对"是否真的改完了"。
  if (tool === "set_director_lock") return setDirectorLock(ctx.jobId, args, ctx);
  // 改剧本源头（**唯一通道**，见 sourceEdit.js）：人工意见与原文冲突时，直接改 story.txt 的那一句；
  //   只做定点替换 + 给"句区间覆盖该句"的段落下游失效标记（别的段不动）。
  if (tool === "read_story_units") return readStoryUnits(ctx.jobId, args);
  if (tool === "rewrite_story") return rewriteStoryUnits(ctx.jobId, args, ctx);
  if (tool === "read_restructure") {
    const ledger = await readRestructureLedger(ctx.jobId);
    return { ok: true, tool: "read_restructure", batches: Array.isArray(ledger?.batches) ? ledger.batches : [] };
  }
  // 位置契约（人物×机位注册表）：总控按**用户的话**落盘；程序只校验形状（见 positions.js）。
  if (tool === "write_positions") return writePositionsTool(args, ctx);
  // 角色资产表（跨任务复用）：把"用户答的角色信息"记进 v2/data/_assets/characters.json（见 characters.js）。
  if (tool === "set_character") return setCharacterTool(args, ctx);
  if (tool === "get_characters") return getCharactersTool(args, ctx);
  // ask_user：总控**主动停下问用户**（缺角色/场景/道具信息时必须问，不许自补）——问题写进对话，等回答后续跑。
  if (tool === "ask_user") return askUserTool(args, ctx);
  // 3D 预演规格的**路径级原子编辑**（P6）：只改点名字段，整批全成全败，改完整体校验。
  if (tool === "patch_previs_space") return patchPrevisSpace(args, ctx);
  // 看图"就地追加"（2026-10-25）：用户指着参考图说"这块是门、加上去"→ agent 只出 ops，程序只追加 + 只重渲。
  if (tool === "add_previs_detail") return addPrevisDetail(args, ctx);
  // 站位（人物朝向/姿势/位置的**单点修改**，2026-10-25）：只改点名字段 + 默认只重渲白模，不整场重做。
  if (tool === "patch_previs_slots") return patchPrevisSlotsTool(args, ctx);
  // 台词归属（2026-11-05）：改由**程序建表**（剧本归属 + 原文句区间），不再让台词 agent 重出整表。
  if (tool === "build_dialogue_table") return buildDialogueTable(ctx.jobId, { by: String(ctx.by || "tool") });
  // 3D 预演流水线（工作台侧，2026-10-17）：批量场景图 → 人工确认 → 白模 → 镜头/预演视频 → 出片提示词。
  if (tool === "run_previs_scenes") return runPrevisScenesTool(args, ctx);
  if (tool === "approve_previs_scenes") return approvePrevisScenesTool(args, ctx);
  if (tool === "run_previs_model") return runPrevisModelTool(args, ctx);
  if (tool === "run_previs_scene_cam") return runPrevisSceneCamTool(args, ctx);
  if (tool === "run_previs_shots") return runPrevisShotsTool(args, ctx);
  if (tool === "run_previs_prompt") return runPrevisPromptTool(args, ctx);
  // 场景状态变体（**唯一通道**）：同一地点只改时间/天气/光线，用底图做图生图编辑，**不重画一张新场景**。
  if (tool === "run_scene_variant") return runSceneVariantTool(args, ctx);
  // 视频清晰度修复（**唯一通道**，见 videoFix.js）：SeedVR2 超分到 1080p，自动分段连续修复，原音轨保留。
  if (tool === "fix_video") return fixVideoTool(args, ctx);
  // 段循环（**唯一推进方式**，用户 2026-10-23 定：最小循环由总控调动，循环大小只是参数）：
  //   一次调用只推进一段（prepare / draft / final / final+next / state），内部按顺序跑完并自己建卡。
  if (tool === "run_cycle_step") {
    const { cycleStepTool } = await import("./cycle.js");
    return cycleStepTool(args, ctx);
  }
  if (tool === "read_state") return readStateTool(args, ctx);
  // 问题记录（**只记录、不拦流程**）：测试期总控把遇到的坑写进 issues.ndjson；每轮未解决项会回注给它。
  if (tool === "log_issue") return logIssueTool(args, ctx);
  if (tool === "read_story") return readStoryTool(args, ctx);
  if (tool === "list_state") return listStateTool(args, ctx);
  if (tool === "segment_status") return segmentStatusTool(args, ctx);
  if (tool === "check_task") return checkTaskTool(args, ctx);
  if (tool === "list_tasks") return listTasksTool(args, ctx);
  // 总控的「系统工具」（只做结构：读写/paths 边界/备份/diff/危险命令拦截）——见 agentTools.js。
  if (tool === "read_file") return readFileTool(args, ctx);
  if (tool === "list_dir") return listDirTool(args, ctx);
  if (tool === "write_file") return writeFileTool(args, ctx);
  if (tool === "run_command") return runCommandTool(args, ctx);
  if (tool === "read_log") return readLogTool(args, ctx);
  if (tool === "read_session") return readSessionTool(args, ctx);
  // 渐进式加载的只读入口（**唯一实现**在 agentTools.js 的 readSkillTool）：总控按需读技能/规范正文。
  if (tool === "read_skill") return readSkillTool(args, ctx);
  // 总控对"质检升级"的裁决（**唯一落盘通道**，见 handlingChain.decideById）：
  // 让裁决从"总控自己的一段话"变成结构，客户端才能显示「总控已裁决：接受，不重出」而不是干巴巴的"尚未重出"。
  if (tool === "record_decision") return decideById(ctx.jobId, args);
  const error = `未知工具：${tool || "(空)"}`;
  await logEvent(ctx.jobId, { type: "tool", tool, ok: false, error });
  return { ok: false, tool, error, note: "程序不代跑：未知工具如实回给总控" };
}
