// 质检层（T8）——程序只判结构，内容判断全交质检 agent。
//
// 用户定稿（必须遵守）：
//  1. 每个质检角色**独立**：不同环节的质检是**不同的 agent**，各自独立 system（prompts/qc/*.txt）+ 独立会话
//     （sessions/<qc-id>.jsonl），绝不共用定义、绝不每处临时拼 system。
//  2. 一遍闭环：质检判出问题 → **它自己在同一会话里给出修正值** → 程序按结构把修正**落回 state** → **直接通过**
//     （不再跑第二遍、不打回给责任人）。
//  3. 改不动的**如实升级**给总控：写清哪条改不动、为什么；**不判 failed、不阻断、不弹人工确认门**。
//  4. 冲突交总控：质检发现"需求本身有问题"（如角色图需求里写了场景动作）时，如实报冲突（needs=conflict:conductor）。
//  5. 程序**只判结构**（形状/字段/计数/区间）；谁是角色、这段该不该切、画面像不像——全不在这里。
//
// 本文件不做任何内容判断：不建词表、不用正则/长度阈值判内容。它只负责
//   ①组织材料（原文/三张表/本段提示词/refs）→ ②走唯一入口 askAgent 起独立质检 agent
//   → ③按 JSON 形状收纳它的结论 → ④把它给的修正值按结构落回 state → ⑤把升级项如实交回总控。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, stateFile, segmentRel, SEG, parseSegIndex, isSegIndex } from "./paths.js";
import { readState, readTextState, updateState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent } from "./log.js";
import { TABLES } from "./tables.js";
import { splitSentences, dialogueBudget, dialogueBudgetText, dialogueUsedText, extractH3Dialogue } from "./sentences.js";
import { segmentSlice } from "./unitStructure.js";
import { buildContinuityFacts } from "./continuity.js";
import { SECTION_ORDER, checkVoiceOnlyUtterances } from "./enrich.js";
import { agentSkillNotes, agentSkillDirectives } from "./skills.js";
import { executeStructureOps } from "./segmentRestructure.js";
import { guardSegmentWrite, assertDialogueScope } from "./segmentIdentity.js";
import { subAgentToolRunner, subAgentToolsDoc, resolveSubAgentToolRounds } from "./subAgentTools.js";
import { runQcVideo } from "./qcVideo.js";
import { buildImageQcFacts, buildTransitionsQcFacts, parseTarget } from "./qcImage.js";
import { recordQc, targetLabel, loadChain } from "./handlingChain.js";
import { loadJobSettings, storyStartTimeFactText, audioRefsBindingFactText, resolveAudioRefs } from "./jobSettings.js";
import { readCharacters, audioBindingFactText } from "./characters.js";
import { listUserRefFacts, userRefFactsText } from "./userRefFacts.js";
import { listLocks, locksFactText, checkLockedTexts, checkRequiredPreserved, lockedField, lockCoversSegment } from "./directorLocks.js";
import { scriptFact, styleFact, soundFact, dialogueFact, dialogueReconcileFact } from "./pipelineFacts.js";
import { listTasks } from "./background.js";

// 质检角色注册表（**唯一一份**）：agent id → 提示词文件。
// 每个 id 一个独立会话文件（sessions/<id>.jsonl，由 agentSession 的 safeName 生成）+ 独立 system（只写一次）。
export const QC_AGENTS = {
  "qc:extract": { prompt: "qc/extract.txt", label: "提取物料质检（角色/场景/道具表）" },
  "qc:segment": { prompt: "qc/segment.txt", label: "段产物质检（prompt.h3.txt + refs.json）" },
  // 成片帧级校验（出片后抽帧校验肢体数量/跨段跳变/本段进度不得越过原文）；实现见 qcVideo.js。
  "qc:video": { prompt: "qc/video.txt", label: "成片帧级校验（过程帧）" },
  // v0.9.9 新增两个质检（与既有同构：独立会话/独立 system/独立提示词/一遍闭环/改不动如实升级）：
  // 参考图质检：校验产出的参考图是否符合该条目在表里的锚点 + 有没有混入不该有的元素；实现见 qcImage.js。
  "qc:image": { prompt: "qc/image.txt", label: "参考图质检（角色/场景/道具/转场图）" },
  // 转场质检：校验 bridgeNeed=需要 的换场是否真产出了图、图与上下游时空是否一致；实现见 qcImage.js。
  "qc:transitions": { prompt: "qc/transitions.txt", label: "转场质检（换场图与时空一致）" },
};

const EXTRACT_TABLES = [
  { type: "character", file: "roles.json", key: "characters", label: "角色表" },
  { type: "scene", file: "scenes.json", key: "scenes", label: "场景表" },
  { type: "prop", file: "props.json", key: "props", label: "道具表" },
];

// 段质检拆两步（用户 2026-10-24 定）：① 只判断（problems 清单）② 只按清单改（fixes）。
//   为什么拆：原来一个 agent 又当裁判又当改稿人，出现"判没问题、一处没改"的空转（job-af5112 段2）。
const FIX_PROMPT = path.join(PROMPTS_DIR, "qc", "segment.fix.txt");
const SEGMENT_REVIEW_ONLY = [
  "【本轮职责：只判断，不改写（优先级高于上面所有关于 fixes 的要求）】",
  "不要输出 fixes；把每一处要改的地方写进 problems 数组：",
  `{ "target":"section|refs|segment", "section":"subject_definitions|summary|retention_analysis|detailed_description|overall_soundscape|non_diegetic_music", "index":0, "field":"", "problem":"具体哪里不对", "needs":"conductor|（留空=可由程序改）" }`,
  "判通过就写 problems: []。",
].join("\n");

async function loadQcPrompt(rel) {
  return fs.readFile(path.join(PROMPTS_DIR, rel), "utf8");
}

// 仅用于**格式重发**（模型上一条不是合法 JSON 时）：不含任何内容判据，只要求它把同一个结论用合法 JSON 再说一遍。
const REFORMAT_INSTRUCTION =
  "【格式】你上一条回复不是合法 JSON，无法被解析。请**只输出那个 JSON 对象本身**：不要任何分析/思考/解释、不要代码围栏；"
  + "每个字符串值内部不要换行（要换行就写成 \\n）；结论内容与上一条保持一致即可。";

// 格式重发的**事实**：附上具体解析错误 + 上一条输出尾部 200 字（只重出 JSON，不重判内容）。
function reformatFacts(error, text) {
  return [
    REFORMAT_INSTRUCTION,
    `【上次解析错误】${String(error?.message || error || "无法解析为 JSON").slice(0, 300)}`,
    `【上一条输出尾部 200 字】\n${String(text || "").slice(-200) || "（空）"}`,
  ];
}

// ─────────────── 材料组织（程序只做结构：取原文/表/本段产物，不解读内容） ───────────────

async function buildExtractFacts(ctx, scope) {
  const facts = [];
  const story = await readTextState(ctx.jobId, "story.txt");
  facts.push(story.ok && story.text.trim()
    ? `【用户原文】\n${story.text.trim()}`
    : "【注意】state 里没有可用的 story.txt；缺原文时请如实说明，不要凭空编。");
  for (const table of EXTRACT_TABLES) {
    const res = await readState(ctx.jobId, table.file);
    facts.push(res.ok
      ? `【${table.label}】\n${JSON.stringify(res.data, null, 2)}`
      : `【${table.label}】读不到 ${table.file}（${res.error}）——如实说缺，不要凭空补。`);
  }
  if (scope) facts.push(`【范围】\n${String(scope).trim()}`);
  // 上游定稿产物（剧本为内容事实来源；风格圣经理应被各表 image 提示词遵循）。
  const scrf = await scriptFact(ctx.jobId); if (scrf) facts.push(scrf);
  const stf = await styleFact(ctx.jobId); if (stf) facts.push(stf);
  return facts;
}

// refs 里出现、但不在段表 characters 里的角色（**结构差集**，只报事实、不判该不该在）。
//   判据落点见 qc/segment.txt 判据 19：以本段剧本原文为准；原文有＝上游分段漏人（只升级），原文没有＝多出来的人（删掉）。
function refCharLine(extra) {
  if (!extra.length) return "";
  return `\n【结构事实：refs.json 里有 ${extra.length} 个角色**不在段表 characters 里**】${extra.join("、")}`
    + `——先看**本段剧本原文**有没有他们：原文没有＝多出来的人（判需修正：从 refs 与提示词里删干净，别让他们入画）；`
    + `原文确实有＝分段上游漏人（**只升级**，needs:"conflict:conductor"；不许自己改最终产物、也不许当成没问题判 pass）。`;
}

async function buildSegmentFacts(ctx, segmentIndex) {
  const segRes = await readState(ctx.jobId, "segments.json");
  if (!segRes.ok) return { ok: false, error: `读不到 segments.json：${segRes.error}` };
  const segments = Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const seg = segments.find((item) => Number(item?.index) === segmentIndex);
  if (!seg) return { ok: false, error: `segments.json 里没有第 ${segmentIndex} 段` };

  const facts = [];
  facts.push(`【本段信息】第 ${seg.index} 段；句子区间 ${seg.startUnit}–${seg.endUnit}；场景=${seg.scene}；模式=${seg.mode || "（分段未标）"}；标题=${seg.title}；摘要=${seg.summary}；目标时长=${seg.estSeconds} 秒`);
  // 导演锁定（用户 2026-10-18 定）：用户已拍板的内容**不许再当问题上报**、也不许被改回；
  //   与其它材料冲突时以锁定为准（程序在应用修正时还有硬拦截，见 applySegmentFixes / applyExtractFixes）。
  const lockFact = locksFactText(await listLocks(ctx.jobId).catch(() => []), segmentIndex);
  if (lockFact) facts.push(lockFact);
  // 正文起始时间（任务级事实）+ 用户参考图事实：质检要用它们核对"时间线是否有依据、用户给的图有没有被用上"。
  const jobSet = await loadJobSettings(ctx.jobId).catch(() => ({ settings: { storyStartTime: "" } }));
  facts.push(storyStartTimeFactText(jobSet.settings));
  const userRefs = await listUserRefFacts(ctx.jobId).catch(() => ({ refs: [], missing: [] }));
  facts.push(userRefFactsText(userRefs.refs));

  const story = await readTextState(ctx.jobId, "story.txt");
  if (story.ok && story.text.trim()) {
    const units = splitSentences(story.text);
    // 结构行（场次分隔/场次头/人物行）不进"本段剧本"（唯一口径见 lib/unitStructure.js）：
    //   否则质检会按下一场的人物行判"他们该在场"（job-0d54a2：它要求补阿萤/中年女住户的参考图）。
    const slice = segmentSlice(units, seg.startUnit, seg.endUnit);
    facts.push(`【本段剧本（编号句子）】\n${slice.text}`);
    if (slice.dropped.length) {
      facts.push(`【已剔除的结构行（不是本段剧情，不得据此判出场）】\n`
        + slice.dropped.map((d) => `第 ${d.n} 句（${d.kind}）：${String(d.text).slice(0, 60)}`).join("\n")
        + `\n本段剧情到第 ${slice.dropped[0].n - 1} 句为止。`);
    }
  } else {
    facts.push("【本段剧本】state 里没有可用的 story.txt（用户剧本），无法提供本段编号句子；如实说缺，不要凭空编。");
  }

  for (const table of EXTRACT_TABLES) {
    const res = await readState(ctx.jobId, table.file);
    facts.push(res.ok
      ? `【${table.label}】\n${JSON.stringify(res.data, null, 2)}`
      : `【${table.label}】读不到 ${table.file}（${res.error}）`);
  }

  const promptRes = await readTextState(ctx.jobId, segmentRel(segmentIndex, SEG.prompt));
  facts.push(promptRes.ok && String(promptRes.text).trim()
    ? `【本段 H3 提示词 prompt.h3.txt】\n${String(promptRes.text).trim()}`
    : `【本段 H3 提示词】读不到 ${segmentRel(segmentIndex, SEG.prompt)}（${promptRes.error}）——如实说缺。`);

  // 台词容量（**程序结构计数 + 如实报**，不是内容判断）：数 <d>…</d> 里的**纯台词字数** vs 本段时长的**硬标准**。
  // 口径唯一在 sentences.js 的 dialogueBudget（与 enrich 的【台词容量】事实同口径）：软目标＝模型侧、硬标准＝程序侧。
  // 程序只陈述事实（第几段、实装多少字、硬标准多少、超出多少），**不判合格**——判据由质检模型按 qc/segment.txt 判据 15 落。
  const duration = Number(seg.estSeconds) || Number((ctx.settings?.generation || {}).defaultDuration) || 15;
  const budget = dialogueBudget(duration);
  const dialogue = promptRes.ok ? extractH3Dialogue(promptRes.text) : { texts: [], chars: 0 };
  const overBudget = dialogue.chars > budget.hard;
  if (promptRes.ok && String(promptRes.text).trim()) {
    facts.push(`【台词容量（程序结构计数；判据见 qc/segment.txt 判据 15）】${dialogueBudgetText(duration)}\n`
      + `${dialogueUsedText(duration, dialogue.chars, segmentIndex)}（抽取口径：<d>…</d> 内的台词行；只数汉字/字母/数字，不含标点与说话人名/动作说明。）`
      + (overBudget
        ? `\n→ **判需修正**：把超出的台词按语义在自然停顿处**拆到相邻镜头**（改 detailed_description 分镜承载，**不得删改台词内容**）；`
          + `若本段时长内确实装不下、必须挪到相邻段 → 如实升级（needs:"rerun:enrich" 或 "conflict:conductor"），不要就地删台词。`
        : `\n（在硬标准内：程序只陈述事实，是否合格由你判。）`));
  }
  const dialogueUsage = { duration, ...budget, chars: dialogue.chars, overBudget };

  const refsRes = await readState(ctx.jobId, segmentRel(segmentIndex, SEG.refs));
  facts.push(refsRes.ok
    ? `【本段参考图清单 refs.json】\n${JSON.stringify(refsRes.data, null, 2)}`
    : `【本段参考图清单】读不到 ${segmentRel(segmentIndex, SEG.refs)}（${refsRes.error}）`);

  // 本段角色清单（**结构事实**：段表 segments.json 的 characters 是分段上游给的出场名单）。
  //   为什么必给（2026-10-22 事故 job-0d54a2）：提示词/refs 里多出两个**本段原文根本没有**的角色，
  //   质检按"三张表里有他们"就判通过 → 来回打架。判据见 qc/segment.txt 判据 19：以**本段剧本原文**为准，
  //   多出的删掉；原文有、段表没有＝上游分段漏人 → 只升级，**不许就地改最终产物**。
  const segChars = Array.isArray(seg.characters) ? seg.characters.map((x) => String(x).trim()).filter(Boolean) : null;
  const refChars = refsRes.ok && Array.isArray(refsRes.data?.refs)
    ? refsRes.data.refs.filter((r) => String(r?.type || "") === "character").map((r) => String(r?.name || "").trim()).filter(Boolean)
    : [];
  const extraChars = segChars ? [...new Set(refChars)].filter((n) => !segChars.includes(n)) : [];
  facts.push(`【本段角色清单（segments.json 的 characters＝**分段上游**给的出场名单）】`
    + `${segChars === null ? "（段表没有这个字段）" : (segChars.length ? segChars.join("、") : "（空）")}`
    + (segChars && refCharLine(extraChars)));

  // —— 上游定稿产物作为**事实**注入（剧本/风格圣经/声线/台词归属；缺＝不推）——
  const scrf = await scriptFact(ctx.jobId); if (scrf) facts.push(scrf);
  const stf = await styleFact(ctx.jobId); if (stf) facts.push(stf);
  const sdf = await soundFact(ctx.jobId); if (sdf) facts.push(sdf);
  const dlf = await dialogueFact(ctx.jobId, segmentIndex); if (dlf) facts.push(dlf);
  // 台词归属对账（**结构事实**；唯一一处见 pipelineFacts.reconcileDialogue）：prompt.h3.txt 的 <d> 序列
  //   vs dialogue.json 本段 lines——多出/漏掉/说话人变化不一致各几句，**只报事实、不判合格**（判据见 qc/segment.txt 判据 2）。
  // 只在**提示词确实存在**时对账（读不到提示词时上面已如实说缺；否则会把"提示词为空"误报成"漏掉 N 句"）。
  if (promptRes.ok && String(promptRes.text || "").trim()) {
    const recon = await dialogueReconcileFact(ctx.jobId, segmentIndex, promptRes.text);
    if (recon) facts.push(recon);
  }
  // 参考音频（人声固定）：把「第 N 条＝<Audio N>（文件名）」交给质检——**核对 prompt.h3.txt 有没有真绑上**
  // （用户 2026-10-07 报障：音频挂了但没绑 → 观澜的台词串了别人的音色）。程序只给事实，判断在质检。
  const qcJobSet = await loadJobSettings(ctx.jobId).catch(() => null);
  facts.push(audioRefsBindingFactText(qcJobSet?.raw || qcJobSet?.settings || {}));
  // 用户角色资产表里**已写明**的「音频↔角色」：质检据此判"说话的角色必须绑上"（用户 2026-12-02 实障：
  //   观澜的参考音整片没绑，成片用别人的音色）。
  {
    const { characters: assetChars } = await readCharacters().catch(() => ({ characters: [] }));
    const bindFact = audioBindingFactText(assetChars, resolveAudioRefs(qcJobSet?.raw || qcJobSet?.settings || {}));
    if (bindFact) facts.push(bindFact);
  }

  // 本段此前的质检升级与裁决（程序事实）：用户/总控已经 accept 过的问题，QC **不要在下一轮重复升级**。
  //   实测 job-692f0c：qc-2 已裁定"台词超 8 字可接受"，修 refs 后重跑 qc 又把同一问题报了一遍。
  const chain = await loadChain(ctx.jobId).catch(() => []);
  const prior = chain.filter((c) => c?.decision && Number(c.segment) === Number(segmentIndex));
  if (prior.length) {
    facts.push([
      "【本段此前的质检升级与裁决（程序事实）】",
      ...prior.map((c) => `- ${c.id}｜${c.agent}｜status=${c.status}｜裁决=${c.decision.decision}｜理由：${c.decision.reason || "（未记）"}｜当时摘要：${String(c.summary || "").slice(0, 200)}`),
      "【硬要求】上面已裁决 decision=accept 的问题，**不要在同一产物上重复升级**；只有出现**新的问题**才报。判据本身没变就不要重报。",
    ].join("\n"));
  }

  if (segmentIndex > 1) {
    const cont = await buildContinuityFacts(ctx.jobId, segmentIndex);
    facts.push(...cont.facts);
  }
  // seg 一并带出：就地修正写盘前要拿它做**落盘护栏**（核对"目标段 == 产物来源段"，见 lib/segmentIdentity.js）。
  return { ok: true, facts, dialogue: dialogueUsage, seg };
}

// ─────────────── 结论收纳（**只判形状**：数组在不在、字段类型对不对；不判内容） ───────────────

function normalizeQc(parsed) {
  const notes = [];
  const fixes = Array.isArray(parsed?.fixes) ? parsed.fixes.filter((f) => f && typeof f === "object") : [];
  const escalations = Array.isArray(parsed?.escalations) ? parsed.escalations.filter((e) => e && typeof e === "object") : [];
  // 结构变更 ops（qc:segment 专用；只拷结构、不解读内容）：add/merge/split/delete。
  const structureOps = Array.isArray(parsed?.structureOps) ? parsed.structureOps.filter((o) => o && typeof o === "object") : [];
  if (!Array.isArray(parsed?.fixes)) notes.push("质检返回里没有 fixes 数组（按空处理）");
  if (!Array.isArray(parsed?.escalations)) notes.push("质检返回里没有 escalations 数组（按空处理）");
  return {
    verdict: String(parsed?.verdict || "").trim(),
    summary: String(parsed?.summary || "").trim(),
    fixes,
    structureOps,
    escalations: escalations.map((e) => ({
      problem: String(e?.problem || "").trim(),
      needs: String(e?.needs || "").trim(),
      reason: String(e?.reason || "").trim(),
    })),
    notes,
  };
}

// 点路径赋值（纯结构定位：roles[i].image.usage 这类路径）。
function setPath(obj, pathStr, value) {
  const keys = String(pathStr).split(".").filter(Boolean);
  let cur = obj;
  for (let i = 0; i < keys.length - 1; i += 1) {
    if (!cur[keys[i]] || typeof cur[keys[i]] !== "object") cur[keys[i]] = {};
    cur = cur[keys[i]];
  }
  if (keys.length) cur[keys[keys.length - 1]] = value;
}

// 非空字符串（只判"是不是空"，不设任何字数门槛——内容好坏不由程序定）。
const nonEmptyString = (v) => typeof v === "string" && v.trim() !== "";

// ─────────────── 修正落地（**结构动作**：把质检给的字段值/整节正文写回 state） ───────────────

async function applyExtractFixes(ctx, fixes) {
  const applied = [];
  const unapplied = [];
  for (const fix of fixes) {
    const type = String(fix?.type || "").trim();
    const name = String(fix?.name || "").trim();
    const field = String(fix?.field || "").trim();
    const table = TABLES[type];
    if (!table || !name || !field || fix?.value === undefined || fix?.value === null) {
      unapplied.push({ ...fix, error: "形状不全：需要 type（character/scene/prop）+ name + field + value，未落地" });
      continue;
    }
    // image.id / image.file 由媒体层真出图后回写（结构所有权在程序侧）。质检不能凭空指定一个"看起来有图"的指针
    // ——那等于造一个没有图的壳。这类改动落不了地，按"改不动"如实升级。
    if (field === "image.id" || field === "image.file") {
      unapplied.push({ type, name, field, error: "image.id/image.file 由媒体层真出图后回写，质检不能凭空指定（需先真出图）" });
      continue;
    }
    // 【导演锁定·硬拦截】（用户 2026-10-18 定）：用户拍板过的表字段，质检不许改（也不许改回）。
    {
      const lockTable = { character: "roles", scene: "scenes", prop: "props", transition: "transitions" }[type] || "";
      const lock = lockTable ? await lockedField(ctx.jobId, lockTable, name, field) : null;
      if (lock) {
        unapplied.push({ type, name, field, locked: true, error: `该字段已被导演锁定（${lock.id}）：${lock.text}；质检不得修改` });
        continue;
      }
    }
    let hit = false;
    const res = await updateState(ctx.jobId, table.file, (data) => {
      const list = Array.isArray(data?.[table.key]) ? data[table.key] : [];
      const entry = list.find((item) => String(item?.name ?? "").trim() === name);
      if (!entry) return data;
      setPath(entry, field, fix.value);
      hit = true;
      return data;
    });
    if (!res.ok) unapplied.push({ type, name, field, error: `落盘失败：${res.error}` });
    else if (!hit) unapplied.push({ type, name, field, error: `${table.file} 里没有名为「${name}」的条目` });
    else applied.push({ type, name, field, value: fix.value, file: table.file });
  }
  return { applied, unapplied };
}

// 把某一节正文写回 prompt.h3.txt：**整节替换**（本节标题行 → 下一个标题行之前那一段）。
// 为什么不是"只替换那一行"（2026-10-21 实障 job-0d54a2）：`subject_definitions` 是**多行**的，
//   旧实现只换首行、后面旧的主体行原样留着 → 每就地修一次就多一坨重复块（实测同一节重复了 4 遍）。
// **小节名后面可能是全角「：」也可能是半角「:」**（模板里写的是半角，旧实现只认全角 → 认不出原节、
//   于是"插入"出一个新节，跟原节并存 → 越修越长）。两种冒号都认，替换时**保留原来的那种**。
// 全程只做格式定位（小节名 / 固定顺序），不解读内容。
const sectionHeaderRe = (key) => new RegExp(`^${key}\\s*[：:]`);
function replaceSection(text, section, value) {
  const lines = String(text).split("\n");
  const body = String(value).trim().replace(new RegExp(`^${section}\\s*[：:]\\s*`), "");
  const bodyLines = body.split("\n");
  const isSectionLine = (line) => SECTION_ORDER.some((key) => sectionHeaderRe(key).test(line));
  const findKey = (line) => SECTION_ORDER.find((key) => sectionHeaderRe(key).test(line));
  const idx = lines.findIndex((line) => sectionHeaderRe(section).test(line));
  if (idx >= 0) {
    const headMatch = lines[idx].match(new RegExp(`^(${section}\\s*[：:])`));
    const headPrefix = headMatch ? headMatch[1] : `${section}：`;
    const block = [`${headPrefix}${bodyLines[0] ?? ""}`, ...bodyLines.slice(1)];
    let end = lines.length;
    for (let i = idx + 1; i < lines.length; i += 1) {
      if (isSectionLine(lines[i])) { end = i; break; }
    }
    lines.splice(idx, end - idx, ...block);
    // 同一节如果还有**第二份**（历史累积出来的重复块），一并删掉——只留刚写进去的这一份。
    for (let i = idx + block.length; i < lines.length;) {
      if (sectionHeaderRe(section).test(lines[i])) {
        let e = lines.length;
        for (let j = i + 1; j < lines.length; j += 1) {
          if (isSectionLine(lines[j])) { e = j; break; }
        }
        lines.splice(i, e - i);
        continue;
      }
      i += 1;
    }
    return { ok: true, text: lines.join("\n"), inserted: false };
  }
  const order = SECTION_ORDER.indexOf(section);
  let insertAt = lines.length;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (isSectionLine(line)) {
      const key = findKey(line);
      if (SECTION_ORDER.indexOf(key) > order) { insertAt = i; break; }
    } else if (line.trim()) {
      insertAt = i; break; // 末尾固定合规声明等非小节行：小节必须排在它前面
    }
  }
  lines.splice(insertAt, 0, `${section}：${bodyLines[0] ?? ""}`, ...bodyLines.slice(1));
  return { ok: true, text: lines.join("\n"), inserted: true };
}

async function applySegmentFixes(ctx, segmentIndex, fixes, seg = null) {
  const applied = [];
  const unapplied = [];
  const relPrompt = segmentRel(segmentIndex, SEG.prompt);
  const relRefs = segmentRel(segmentIndex, SEG.refs);
  for (const fix of fixes) {
    const target = String(fix?.target || "").trim();
    if (target === "section") {
      const section = String(fix?.section || "").trim();
      if (!SECTION_ORDER.includes(section)) {
        unapplied.push({ target, section, error: `不是合法的 H3 小节名（${section || "(空)"}），未落地` });
        continue;
      }
      if (!nonEmptyString(fix?.value)) {
        unapplied.push({ target, section, error: "value 必须是非空字符串（该节的完整正文），未落地" });
        continue;
      }
      const res = await readTextState(ctx.jobId, relPrompt);
      if (!res.ok) { unapplied.push({ target, section, error: `读不到 ${relPrompt}：${res.error}` }); continue; }
      // 【导演锁定·硬拦截】（用户 2026-10-18 定）：质检的修正不许把用户已改掉的旧内容写回去。
      const lockHits = await checkLockedTexts(ctx.jobId, segmentIndex, [{ where: `第 ${section} 节修正`, text: fix.value }]).catch(() => []);
      if (lockHits.length) {
        unapplied.push({ target, section, locked: true, error: `违反导演锁定：修正内容里仍有「${[...new Set(lockHits.map((h) => h.term))].join("、")}」（已拍板改掉，不许写回）` });
        continue;
      }
      const out = replaceSection(res.text, section, fix.value);
      if (!out.ok) { unapplied.push({ target, section, error: out.error }); continue; }
      // 【导演锁定·反向硬校验】改完的**整段**提示词不许把「必须保持」的内容改没了（用户 2026-10-25）。
      //   口径是"保留"：改前有、改后没了才算违规（全片锁定的措辞可能本来就不在本段）。
      const lockLost = await checkRequiredPreserved(ctx.jobId, segmentIndex, res.text, out.text, `第 ${section} 节修正`).catch(() => []);
      if (lockLost.length) {
        unapplied.push({ target, section, locked: true, error: `违反导演锁定：这一改把「${[...new Set(lockLost.map((h) => h.term))].join("、")}」改没了（用户已拍板要保留），未落地` });
        continue;
      }
      // 【落盘护栏】写回 segments/<n>/prompt.h3.txt 前核对"目标段 == 产物来源段"（段身份/区间，见 segmentIdentity.js）：
      // 质检期间若该段被重组/删除，就地修正会挂到错的段上（job-d10743 就是"别段内容挂到本段"），这里如实拒绝。
      {
        const guard = await guardSegmentWrite({ jobId: ctx.jobId, index: segmentIndex, expected: seg || {}, logType: "qc" });
        if (!guard.ok) { unapplied.push({ target, section, error: guard.error, guarded: true }); continue; }
      }
      // 【台词归属·硬校验】（用户 2026-10-26 实障）：改完的整段不许含**别的段**的台词（dialogue.json 是归属权威）。
      {
        const scope = await assertDialogueScope(ctx.jobId, segmentIndex, out.text);
        if (!scope.ok) { unapplied.push({ target, section, error: scope.error, scope: "dialogue", issues: scope.issues }); continue; }
      }
      // 【台词口型·硬校验】（用户 2026-11-11）：就地改 detailed_description 时不许把 voiceOnly 角色的
      //   画外音标记改没——没有独立「画外音」标记，出片会把它当成画内开口念出来。
      {
        const rolesRes = await readState(ctx.jobId, "roles.json");
        const voiceOnlyNames = (rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [])
          .filter((c) => c?.voiceOnly === true).map((c) => String(c?.name || "").trim()).filter(Boolean);
        const defs = out.text.slice(out.text.indexOf("subject_definitions:"), out.text.indexOf("summary:"));
        const detailed = out.text.slice(out.text.indexOf("detailed_description:"), out.text.indexOf("overall_soundscape:"));
        const voiceIssues = checkVoiceOnlyUtterances(detailed, voiceOnlyNames, defs).issues;
        if (voiceIssues.length) {
          unapplied.push({ target, section, error: `台词口型不合格式：${voiceIssues.join("；")}`, voice: true });
          continue;
        }
      }
      await fs.writeFile(stateFile(ctx.jobId, relPrompt), `${out.text.trim()}\n`, "utf8");
      applied.push({ target, section, value: fix.value, file: relPrompt });
    } else if (target === "refs") {
      const index = Number(fix?.index);
      const field = String(fix?.field || "").trim();
      if (!Number.isInteger(index) || index < 0 || !field) {
        unapplied.push({ target, index: fix?.index, error: "形状不全：需要 index（≥0 的整数）+ field + value，未落地" });
        continue;
      }
      let hit = false;
      // 【导演锁定·硬拦截】参考图清单的字段修正同样不许写回旧内容（如已被改掉的旧道具名）。
      const refLockHits = await checkLockedTexts(ctx.jobId, segmentIndex, [{ where: `refs[${index}].${field} 修正`, text: String(fix.value) }]).catch(() => []);
      if (refLockHits.length) {
        unapplied.push({ target, index, field, locked: true, error: `违反导演锁定：修正内容里仍有「${[...new Set(refLockHits.map((h) => h.term))].join("、")}」（已拍板改掉，不许写回）` });
        continue;
      }
      const res = await updateState(ctx.jobId, relRefs, (data) => {
        const list = Array.isArray(data?.refs) ? data.refs : [];
        if (index >= list.length) return data;
        setPath(list[index], field, fix.value);
        hit = true;
        return data;
      });
      if (!res.ok) unapplied.push({ target, index, field, error: `落盘失败：${res.error}` });
      else if (!hit) unapplied.push({ target, index, field, error: `${relRefs}.refs[${index}] 不存在` });
      else applied.push({ target, index, field, value: fix.value, file: relRefs });
    } else if (target === "segment") {
      // 段级字段修正（如 mode）：按**当前段号**定位 segments.json 里那条（index 是结构键，逐字一致）。
      const field = String(fix?.field || "").trim();
      if (field !== "mode") {
        unapplied.push({ target, field, error: "target:\"segment\" 目前只允许改 mode（段模式）；其它结构改动请走 structureOps", ...(fix?.problem ? { problem: fix.problem } : {}) });
        continue;
      }
      if (!nonEmptyString(fix?.value)) { unapplied.push({ target, field, error: "value 必须是非空字符串（mode 正确值）", problem: String(fix?.problem || "") }); continue; }
      let hit = false;
      const res = await updateState(ctx.jobId, "segments.json", (data) => {
        const list = Array.isArray(data?.segments) ? data.segments : [];
        const entry = list.find((item) => Number(item?.index) === segmentIndex);
        if (!entry) return data;
        entry.mode = String(fix.value).trim();
        hit = true;
        return data;
      });
      if (!res.ok) unapplied.push({ target, field, error: `落盘失败：${res.error}`, problem: String(fix?.problem || "") });
      else if (!hit) unapplied.push({ target, field, error: `segments.json 里没有第 ${segmentIndex} 段`, problem: String(fix?.problem || "") });
      else applied.push({ target, segment: segmentIndex, field, value: fix.value, file: "segments.json" });
    } else {
      unapplied.push({ ...fix, error: `target 只能是 section / refs / segment（实际 ${target || "(空)"}），未落地` });
    }
  }
  return { applied, unapplied };
}

// ─────────────── 唯一入口（由 tools.js 的 call_agent 分派） ───────────────
// args: { role:"qc:extract"|"qc:segment", task, scope, segment? }
// 改词步的材料（**只给要改的东西**，不重复把整份质检材料再喂一遍）：
//   当前六段正文 + 参考图清单 + 问题清单 + 导演锁定。这样第二步是"按清单改"，不是"再审一遍"。
async function buildSegmentFixFacts(ctx, segmentIndex, problems) {
  const promptRes = await readTextState(ctx.jobId, segmentRel(segmentIndex, SEG.prompt)).catch(() => ({ ok: false }));
  const refsRes = await readState(ctx.jobId, segmentRel(segmentIndex, SEG.refs)).catch(() => ({ ok: false }));
  const locks = await listLocks(ctx.jobId).catch(() => []);
  const active = locks.filter((l) => lockCoversSegment(l, segmentIndex));
  return [
    `【第 ${segmentIndex} 段当前提示词（六段正文，原样）】\n${promptRes.ok ? promptRes.text : "（读不到 prompt.h3.txt）"}`,
    `【当前参考图清单】\n${JSON.stringify(refsRes.ok ? refsRes.data : null, null, 2)}`,
    `【要改的问题（逐条照做；不要重审、不要新增问题）】\n${problems.map((p, i) => `${i + 1}. ${JSON.stringify(p)}`).join("\n")}`,
    `【导演锁定（不许把这些词/做法写回去）】\n${active.length ? JSON.stringify(active.map((l) => ({ forbid: l.forbid, text: l.text }))) : "（无）"}`,
  ];
}

export async function runQc(args = {}, ctx) {
  const role = String(args?.role || "").trim();
  const spec = QC_AGENTS[role];
  if (!spec) {
    const error = `未知质检角色：${role || "(空)"}（可选：${Object.keys(QC_AGENTS).join("/")}）`;
    await logEvent(ctx.jobId, { type: "qc", agent: role, ok: false, error });
    return { ok: false, tool: "call_agent", role, error, note: "程序不代跑、不造结果" };
  }
  // 成片帧级校验：材料组织/抽帧/视觉输入与文本质检不同，走专属实现（qcVideo.js）。
  if (role === "qc:video") return runQcVideo(args, ctx);
  const startedAt = Date.now();
  const segmentIndex = role === "qc:segment" ? parseSegIndex(args.segment ?? args.index) : null;
  await logEvent(ctx.jobId, {
    type: "qc", agent: role, phase: "start", round: ctx.round || 0,
    segment: segmentIndex, task: String(args.task || "").slice(0, 200), startedAt,
  });

  let built;
  let applyFixes; // 修正落地函数（按质检类型选；**修正形状统一为 type/name/field/value**）
  if (role === "qc:extract") {
    built = { ok: true, facts: await buildExtractFacts(ctx, args.scope) };
    applyFixes = (fixes) => applyExtractFixes(ctx, fixes);
  } else if (role === "qc:image") {
    // **图还在后台生成时不检**（用户 2026-11-06）：出图已改成后台任务，总控容易在提交后立刻发自检 →
    //   检一张还不存在的图。这里直接挡回（不烧一次模型调用），等出图完成叫醒后再发。
    const qType = String(args?.type || "").trim();
    const qName = String(args?.name || "").trim();
    const pending = (await listTasks(ctx.jobId, { kind: "media:image" }).catch(() => []))
      .find((t) => String(t?.status) === "running"
        && String(t?.meta?.type || "") === qType
        && String(t?.meta?.name || "") === qName);
    if (pending) {
      return {
        ok: false, tool: "call_agent", role, needsConductor: true,
        note: `「${qName}」这张图还在后台生成，现在没有图可检——出完会自动叫醒你，那时再发 qc:image（别重复提交出图）。`,
      };
    }
    built = await buildImageQcFacts(ctx, args);
    applyFixes = (fixes) => applyExtractFixes(ctx, fixes);
  } else if (role === "qc:transitions") {
    built = await buildTransitionsQcFacts(ctx);
    applyFixes = (fixes) => applyExtractFixes(ctx, fixes);
  } else {
    if (!isSegIndex(segmentIndex)) {
      const error = `段产物质检需要 segment（段号，如 12 / 12-1）；实际 ${args.segment ?? args.index}`;
      await logEvent(ctx.jobId, { type: "qc", agent: role, phase: "fail", error });
      return { ok: false, tool: "call_agent", role, error, note: "程序不代跑、不造结果" };
    }
    // 没有 prompt.h3.txt ＝ 无物可检（段已失效/还没细化）。直接拒绝、不调模型——
    //   2026-10-20 事故 job-4125ab 段19：总控对空段反复发 qc:segment，整夜空转 47 轮。
    const promptAbs = stateFile(ctx.jobId, segmentRel(segmentIndex, SEG.prompt));
    const hasPrompt = await fs.access(promptAbs).then(() => true, () => false);
    if (!hasPrompt) {
      const error = `第 ${segmentIndex} 段没有 prompt.h3.txt（该段已失效/未细化）——qc 无物可检。先用 enrich:acting 重做表演，再用 enrich 整段重做；不要对空段发 qc:segment`;
      await logEvent(ctx.jobId, { type: "qc", agent: role, phase: "blocked", segment: segmentIndex, error });
      return { ok: false, tool: "call_agent", role, segment: segmentIndex, blockedSegment: segmentIndex, error, note: "程序不代跑：没有提示词就没有可检对象" };
    }
    built = await buildSegmentFacts(ctx, segmentIndex);
    applyFixes = (fixes) => applySegmentFixes(ctx, segmentIndex, fixes, built.seg);
  }
  if (!built.ok) {
    await logEvent(ctx.jobId, { type: "qc", agent: role, phase: "fail", segment: segmentIndex, error: built.error });
    return { ok: false, tool: "call_agent", role, segment: segmentIndex, error: built.error, note: "程序不代跑、不造结果" };
  }

  // 段质检**不开工具**（用户 2026-10-27：终检只看已经给全的材料，不自己翻文件）：
  //   实测给工具时模型一轮只读一个文件、22 次读取把 24 轮上限吃光，根本没轮数写结论；
  //   而 prompt.h3.txt / refs.json / 原文 / 三张表 / 上一段提示词 都已经在 facts 里给全。
  const useTools = role !== "qc:segment";
  const system = [await loadQcPrompt(spec.prompt), agentSkillNotes(role), useTools ? subAgentToolsDoc(role) : ""].filter(Boolean).join("\n\n");
  const toolRoundsMax = resolveSubAgentToolRounds(ctx.settings?.agent);
  const toolRunner = useTools ? subAgentToolRunner(ctx, role) : null;
  const qcImages = Array.isArray(built.images) ? built.images : [];
  // 技能点名（唯一实现见 skills.js 的 agentSkillDirectives）：质检也登记了技能（如 qc:segment 的 14/10），
  //   程序在当轮事实里点名"开工先读"——与 callAgent 主路径同一份实现，不再全凭模型自觉。
  const skillDirective = useTools ? agentSkillDirectives(role) : "";
  const qcFactsRaw = skillDirective ? [...built.facts, skillDirective] : built.facts;
  // 段质检：本轮**只判断**（不自己改），问题写进 problems；改稿交给下一步 qc:segment.fix（用户 2026-10-24 定）。
  const qcFacts = role === "qc:segment" ? [...qcFactsRaw, SEGMENT_REVIEW_ONLY] : qcFactsRaw;
  let out = await askAgent(ctx.jobId, role, { newFacts: qcFacts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, toolRunner, toolRoundsMax, images: qcImages });
  if (!out.ok) {
    const error = `${spec.label} 调用失败：${out.error}`;
    await logEvent(ctx.jobId, { type: "qc", agent: role, phase: "fail", segment: segmentIndex, error, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role, segment: segmentIndex, error, note: "质检未产出结论；程序不代跑、不造结果" };
  }

  // 解析结论。**这不是二审、也不是"再质检一遍"**：模型偶尔会把结论写成一团不可解析的文本
  // （实测：先分析一大段、再把 JSON 塞进字符串里、外层对象没收口）。程序**不在内容上重试**，
  // 只在**格式**上让它把同一个结论重新说一遍（同一 agent、同一会话、只追加一条格式要求），
  // 记为 phase:"reformat"（如实留痕）。整段 `call_agent` 仍只发起一次（qc phase:"start" 只有一条）。
  let parsed = null;
  let parseError = null;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      parsed = extractJson(out.data.text);
      parseError = null;
      break;
    } catch (error) {
      parseError = error;
      if (attempt === 1) break;
      await logEvent(ctx.jobId, { type: "qc", agent: role, phase: "reformat", segment: segmentIndex, error: String(error?.message || error).slice(0, 300) });
      out = await askAgent(ctx.jobId, role, {
        newFacts: reformatFacts(error, out.data?.text),
        system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, toolRunner, toolRoundsMax,
      });
      if (!out.ok) {
        const error2 = `${spec.label} 重发格式后调用失败：${out.error}`;
        await logEvent(ctx.jobId, { type: "qc", agent: role, phase: "fail", segment: segmentIndex, error: error2, elapsedMs: Date.now() - startedAt });
        return { ok: false, tool: "call_agent", role, segment: segmentIndex, error: error2, note: "质检未产出结论；程序不代跑、不造结果" };
      }
    }
  }
  if (parseError) {
    const message = `${spec.label} 返回无法解析为 JSON：${parseError.message}`;
    await logEvent(ctx.jobId, { type: "qc", agent: role, phase: "fail", segment: segmentIndex, error: message });
    return { ok: false, tool: "call_agent", role, segment: segmentIndex, error: message, note: "程序不代跑、不造结果" };
  }

  const result = normalizeQc(parsed);
  // —— 段质检第二步：**只按问题清单改词**（用户 2026-10-24 定）——
  //   判与改分开：判断步只出 problems；这里让一个独立会话拿着问题清单改，
  //   拿不到可用修正就如实升级（不再出现"判没问题、一处没改"的空转）。
  if (role === "qc:segment" && !result.fixes.length) {
    const problems = Array.isArray(parsed?.problems)
      ? parsed.problems.filter((p) => p && typeof p === "object") : [];
    if (problems.length) {
      const fixSystem = [
        await fs.readFile(FIX_PROMPT, "utf8").catch(() => ""),
        agentSkillNotes("qc:segment"),
      ].filter(Boolean).join("\n\n");
      const fixOut = await askAgent(ctx.jobId, "qc:segment.fix", {
        newFacts: await buildSegmentFixFacts(ctx, segmentIndex, problems),
        system: fixSystem, settings: ctx.settings, signal: ctx.signal, round: ctx.round,
      });
      if (fixOut.ok) {
        let fixParsed = null;
        let fixError = null;
        try {
          fixParsed = extractJson(fixOut.data.text);
        } catch (error) {
          fixError = error;
        }
        // 改词步输出不是合法 JSON → **先按"只重出 JSON"重发一次**（附 parseError 与输出尾部 200 字）；
        //   仍失败才按"没产出修正"如实升级（不吞掉解析错误、也不在内容上重试）。
        if (!fixParsed) {
          await logEvent(ctx.jobId, {
            type: "qc", agent: "qc:segment.fix", phase: "reformat", segment: segmentIndex,
            error: String(fixError?.message || fixError).slice(0, 300),
          });
          const fixRetry = await askAgent(ctx.jobId, "qc:segment.fix", {
            newFacts: reformatFacts(fixError, fixOut.data?.text),
            system: fixSystem, settings: ctx.settings, signal: ctx.signal, round: ctx.round,
          });
          if (fixRetry.ok) {
            try {
              fixParsed = extractJson(fixRetry.data.text);
              fixError = null;
            } catch (error) {
              fixError = error;
            }
          }
          if (!fixParsed) {
            await logEvent(ctx.jobId, {
              type: "qc", agent: "qc:segment.fix", phase: "reformat-fail", segment: segmentIndex,
              error: String(fixError?.message || fixRetry.error || "仍无法解析为 JSON").slice(0, 300),
            });
          }
        }
        if (Array.isArray(fixParsed?.fixes)) result.fixes = fixParsed.fixes.filter((f) => f && typeof f === "object");
      }
      if (!result.fixes.length) {
        result.escalations.push(...problems.map((p) => ({
          problem: String(p?.problem || "质检指出的问题").slice(0, 300),
          needs: String(p?.needs || "conductor"),
          reason: "改词步没有产出可用修正",
        })));
      }
    }
  }
  const appliedRes = await applyFixes(result.fixes);

  // —— 结构变更 ops（只有 qc:segment 会提）：程序执行 + 自动重排一切与序号绑定的东西 ——
  // 一遍闭环：ops 就是质检给出的就地修正，执行完即通过；**不触发任何复检**。
  // 有成本（会让已出片的段需重出）→ 执行器如实回 needsConductor，这里如实升级给总控，绝不静默重出。
  let structureRes = null;
  if (role === "qc:segment" && result.structureOps.length) {
    structureRes = await executeStructureOps(
      ctx.jobId,
      { ops: result.structureOps, confirmCost: Boolean(args?.confirmStructureCost), reason: result.summary },
      ctx,
    );
  }
  const structureEscalations = [];
  if (structureRes && structureRes.needsConductor) {
    structureEscalations.push({
      problem: `质检提出 ${result.structureOps.length} 条结构变更，但会让已出片的段需重出（有 GPU 成本）`,
      needs: "conductor",
      reason: structureRes.error,
      source: "structure-ops-cost",
      structureOps: result.structureOps,
    });
  } else if (structureRes && structureRes.ok === false) {
    structureEscalations.push({
      problem: `质检提出的结构变更执行失败（整批已回滚/未执行）`,
      needs: "conductor",
      reason: structureRes.error,
      source: "structure-ops-failed",
      structureOps: result.structureOps,
    });
  }

  // 程序侧状态＝**按结构计数**（不是内容判定，也不是"失败"）：
  //   · 有升级（质检自己报的 escalation，或它给的修正程序落不了地）→ escalated；
  //   · 有修正真落回 state → fixed；否则 pass。
  // "落不了地"也是"改不动"的一种，同样**如实升级**给总控（不判 failed、不阻断、不打回责任人、不弹人工确认）。
  const unlandedEscalations = appliedRes.unapplied.map((u) => ({
    problem: String(u.problem || u.error || "质检给出的修正").trim(),
    needs: "conductor",
    reason: `质检给的修正程序落不了地（结构对不上）：${u.error || "未知"}`,
    source: "program-unlanded",
  }));
  const escalationsAll = [...result.escalations, ...structureEscalations, ...unlandedEscalations];
  // 【导演锁定·最后一道过滤】（用户 2026-10-18 定）：锁定项既然已经拍板，质检**不许再把它报上来**。
  //   这里按"问题描述里是否含锁定禁词"做结构过滤；被过滤的条数如实记进日志（不静默）。
  const locks = await listLocks(ctx.jobId).catch(() => []);
  const activeLocks = locks.filter((l) => (role === "qc:segment" ? lockCoversSegment(l, segmentIndex) : !l.segments.length));
  const lockedTerms = [...new Set(activeLocks.flatMap((l) => l.forbid))];
  const escalations = escalationsAll.filter((e) => {
    if (e?.locked) return false;   // 质检试图改锁定项 → 不算升级
    const problem = String(e?.problem || "");
    return !lockedTerms.some((t) => t && problem.includes(t));
  });
  const lockedDropped = escalationsAll.length - escalations.length;
  const structureFixed = Boolean(structureRes?.applied);
  const status = escalations.length ? "escalated" : (appliedRes.applied.length || structureFixed ? "fixed" : "pass");
  // —— 处理链（唯一实现见 handlingChain.js）：把"这次质检判了什么、针对哪个产物"如实记一条，
  //    之后由 buildChain 比对"这之后有没有对应的重出（call_media）"。pass 不记。 ——
  const target = role === "qc:extract"
    ? { kind: "image", types: [...new Set(escalations.map((e) => String(e?.needs || "")).flatMap((n) => (n.includes("roles") ? ["character"] : n.includes("scenes") ? ["scene"] : n.includes("props") ? ["prop"] : [])))] }
    : role === "qc:image"
      ? (() => { const { type, name } = parseTarget(args); return { kind: "image", type, name }; })()
      : role === "qc:transitions"
        ? { kind: "image", types: ["transition"] }
        : { kind: "video", segment: segmentIndex };
  await recordQc(ctx.jobId, {
    at: new Date().toISOString(), agent: role, segment: segmentIndex, target,
    targetLabel: targetLabel(target, segmentIndex),
    status, summary: result.summary, escalations,
  }).catch(() => {});
  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, {
    type: "qc", agent: role, phase: "done", round: ctx.round || 0, segment: segmentIndex,
    verdict: result.verdict, status, summary: result.summary,
    fixCount: result.fixes.length, appliedCount: appliedRes.applied.length, unappliedCount: appliedRes.unapplied.length,
    applied: appliedRes.applied, unapplied: appliedRes.unapplied, notes: result.notes,
    dialogue: built.dialogue || null,
    structureOps: result.structureOps.length, structureResult: structureRes || null,
    structureOk: appliedRes.unapplied.length === 0, lockedDropped, lockedTerms, startedAt, elapsedMs,
  });
  // 升级**如实留痕**：交总控裁决；不判 failed、不阻断、不打回责任人、不弹人工确认。
  if (escalations.length) {
    await logEvent(ctx.jobId, {
      type: "qc-escalation", agent: role, round: ctx.round || 0, segment: segmentIndex,
      escalations, note: "质检改不动，如实升级给总控裁决（不判 failed、不阻断、不打回责任人）",
    });
  }

  const escalateNote = escalations.length ? `；升级 ${escalations.length} 条（交总控裁决，不判 failed）` : "";
  const structureNote = structureRes
    ? (structureRes.applied ? `；结构变更已执行（${structureRes.summary || ""}）` : (structureRes.needsConductor ? "；结构变更有成本，已回总控裁决" : "；结构变更已跳过"))
    : "";
  const summary = `${spec.label}：${status}（质检模型自判 ${result.verdict || "未给"}；落地修正 ${appliedRes.applied.length} 条）${structureNote}${escalateNote}`;
  return {
    ok: true, tool: "call_agent", role, segment: segmentIndex,
    status, verdict: result.verdict, summary, qcSummary: result.summary,
    fixCount: result.fixes.length, applied: appliedRes.applied, unapplied: appliedRes.unapplied,
    structureOps: result.structureOps, structureResult: structureRes,
    escalations, notes: result.notes,
    startedAt, elapsedMs,
  };
}
