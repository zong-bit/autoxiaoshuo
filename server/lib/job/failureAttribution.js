// 失败归因（全项目唯一来源）：把"某环节/某段失败"判给**具体责任人**，再据此打回返工 + 重跑。
//
// 投资人定稿（原话）：「分析失败原因，到底是哪里不合格，是提示词，是图，还是剧情跳脱，谁的问题找谁，
// 又他妈开始略过了吗？」即：失败**不许跳过、不许拿"带风险放行"糊过去**——先归因，再打回那个责任人
// 重做，再重跑。本模块负责链路前半段（归因 + 定责任人 + 写对话线 + 派返工）；"最后一档带风险放行"
// 仍由 handoff.js 的 releaseInternalWithRisk 收口，但它只能出现在**归因→打回→重跑→大讨论全部走完**之后。
//
// ——— 判据（为什么这么分，全项目只此一份）———
// 归因是**语义判断**（逻辑模型读失败文本 + 本段相关产物），不是关键词词表：词表认不出
// "原文写仰卧、渲染成俯卧"到底怪提示词还是怪原文，只会把两件事搅在一起。
//   · prompt  提示词问题 → A10（视频提示词的镜头/表演/光线/音景/约束写偏、漏写、写反）；
//             失败落在**图片**提示词层（生图提示词漏写外观锚点）→ A9。
//   · asset   参考图缺失/指错/与锚点不符：角色图 A2、道具图 A3、场景图 A4、图归属（绑定表）P0。
//   · plot    剧情跳脱/与原文不符（事件、人物关系、台词、顺序）：编剧 A5；剧本没错而镜头细化跑偏
//             → A13；骨架本身错 → A1；转场衔接没设计 → A6。
//   · segmentation 分段切错（场景边界、段内地点、站位、称呼）→ A8。
//   · render  渲染链执行失败（ComfyUI 节点报错、出图不成形）→ 默认 A10；证据指向服务/算力则必须 compute。
//   · capability **受当前视频/图片模型能力限制**（注意力/时长/一致性限制、抽象概念拍不出来、
//             反复"方向性错误"而提示词已经写清）。这类**绝不能当成"没问题"放行**：它必须走
//             "内部大讨论 + 出替代方案"（改分镜/改机位/改表现方式/建议改原文）。
//   · compute 算力/服务（模型服务不可用、超时、OOM、连接被拒绝）→ owner="compute"（投资人那四类外部输入）。
//   · input   需要投资人提供剧情/角色设计/场景图 → owner="investor"。
// 归因不可用（未配置模型 / 调用失败 / 解析不出）→ **不许静默**：写一条 warning 说明"归因降级"，
// 并按**保守默认**判成 A10（提示词问题）——绝大多数校验失败最终都落在提示词层，让它先重写代价最小。
import { chatJsonLogic } from "../llm.js";
import { identityTableText, labelOf, roleIdOfLabel } from "../agentIdentity.js";
import { resolveScriptDisputes } from "../agents/script.js";
import { runCharacterStage } from "../agents/characters.js";
import { runPropsStage } from "../agents/props.js";
import { runImagePromptsStage } from "../agents/imagePrompts.js";
import { loadDialogue } from "./teamDialogue.js";

export const ATTRIBUTION_KINDS = ["prompt", "asset", "plot", "segmentation", "render", "capability", "compute", "input"];
export const ATTRIBUTION_OWNERS = ["A1", "A2", "A3", "A4", "A5", "A6", "A8", "A9", "A10", "A13", "P0", "compute", "investor"];
const OWNER_SET = new Set(ATTRIBUTION_OWNERS);

// 循环上限：沿用既有口径，**不新造数字**。同一责任人同一原因最多打回重跑 3 次——与 chainLoop.js:280
// 「总控修正方向最多采纳 3 次（agentConsultRetries < 3）」同值；大讨论最多 1 次（一次会诊出结论）；
// 深度上限防"归因→返工→该阶段又失败→再归因"无限套娃。
export const MAX_ATTRIBUTION_REWORKS = 3;
export const MAX_ATTRIBUTION_DISCUSSIONS = 1;
export const MAX_ATTRIBUTION_DEPTH = 3;

// 责任人 → 实际返工的既有入口（打回要真的落到这些函数上，不是只发一条消息）。entry 写文件与行号，
// 便于人工核对"到底打回了谁、走了哪条路"。
export const REWORK_ROUTES = {
  A1: { entry: "server/lib/job/stageGates.js:126（A1 骨架验收门，重跑骨架阶段）" },
  A2: { entry: "server/lib/agents/characters.js runCharacterStage（job/orchestrationPrep.js:291 → _runGatedAgentStage('characters')）" },
  A3: { entry: "server/lib/agents/props.js runPropsStage（job/orchestrationPrep.js:384 → _runGatedAgentStage('props')）" },
  A4: { entry: "job/sceneImages.js:155 ensureChainSceneImages（场景图重生成）" },
  A5: { entry: "server/lib/agents/script.js resolveScriptDisputes（job/orchestrationPrep.js:99）" },
  A6: { entry: "server/lib/agents/transitions.js runTransitionsStage（job/orchestrationPrep.js:368）" },
  A8: { entry: "job/segmentationMethods.js:234 segmentStory({ rework })（重切段）" },
  A9: { entry: "server/lib/agents/imagePrompts.js:178 runImagePromptsStage（job/orchestrationPrep.js:401）" },
  A10: { entry: "job/scenePrompt.js generateScenePrompt（chainValidation.js:136：重写视频提示词后重跑本段）", restartSegment: true },
  A13: { entry: "job/enrichSegments.js:470 enrichSegments（orchestrationPrep.js:580，段级入口内联在 runPrepStages 中）" },
  P0: { entry: "参考图绑定表无独立重跑入口：由 A2/A3/A4 的素材返工 + imageBindings 重推（job/assets.js）" },
  compute: { entry: "不走返工：算力/服务属投资人外部输入（escalation.js 判 investor/compute）" },
  investor: { entry: "不走返工：需要投资人提供剧情/角色设计/场景图" },
};

export const reworkRouteOf = (owner) => REWORK_ROUTES[String(owner || "").toUpperCase()] || null;

const oneLine = (text, max = 200) => {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  return flat.length > max ? `${flat.slice(0, max)}…` : flat;
};

// ———— 本段相关产物（归因的**证据面**）：只给"判断这次失败怪谁"必需的东西，且截断 ————
export function collectFailureArtifacts(job, { stage = "", segmentIndex = null, prompt = "" } = {}) {
  const parts = [];
  const seg = segmentIndex != null ? (job?.segments || [])[segmentIndex] : null;
  if (seg) {
    const positions = (Array.isArray(seg.characterPositions) ? seg.characterPositions : [])
      .map((p) => `${String(p?.name || "?").trim()}：${String(p?.position || p?.state || "").trim()}`)
      .join("；");
    parts.push(
      `【本段（第 ${segmentIndex + 1} 段）】场景：${seg.scene || "?"}｜标题：${seg.title || ""}` +
        `\n摘要：${oneLine(seg.summary, 200)}\n原文：${oneLine(seg.storyText, 300)}\n站位：${positions || "（未给）"}` +
        (seg.tailFramePrediction ? `\n尾帧预描写：${oneLine(seg.tailFramePrediction, 200)}` : "") +
        (seg.endingPositions ? `\n结束站位：${oneLine(JSON.stringify(seg.endingPositions), 200)}` : ""),
    );
    // 场景卡：判"场景与场地不对"要看它
    const card = (job?.registries?.sceneRegistry?.scenes || []).find((s) => String(s?.name || "").trim() === String(seg.scene || "").trim());
    if (card) {
      parts.push(
        `【场景卡「${card.name}】空间：${oneLine(card.space, 160)}｜锚点：${oneLine(card.visualAnchor, 160)}｜光照：${oneLine(card.lighting, 100)}` +
          `\n底图提示词：${oneLine(card.baseImagePrompt, 240)}`,
      );
    }
  }
  const promptText = String(prompt || job?.currentPrompt || "").trim();
  if (promptText) parts.push(`【本段视频提示词（A10 产出）】\n${oneLine(promptText, 900)}`);
  const refs = Array.isArray(job?.currentRefs) ? job.currentRefs : [];
  if (refs.length) {
    const lines = refs.map((r) => (typeof r === "string" ? r : `${r?.kind || "图"}／${r?.label || r?.name || r?.id || "?"}`)).slice(0, 12);
    parts.push(`【本段参考图清单（用途由 P0 绑定表定）】\n${lines.join("\n")}`);
  }
  const chapters = job?.registries?.narrativeSkeleton?.chapters || [];
  if (chapters.length) {
    parts.push(`【A1 骨架节拍（节选）】\n${chapters.slice(0, 12).map((c, i) => `${i + 1}. [${c.location}] ${oneLine(c.summary, 80)}`).join("\n")}`);
  }
  const scriptScenes = job?.registries?.scriptRegistry?.scenes || [];
  if (scriptScenes.length) {
    const rows = scriptScenes.slice(0, 6).map((s) => `[${s.location}]（${s.timeOfDay || "?"}）${(s.beats || []).map((b) => oneLine(b?.text, 40)).join(" / ").slice(0, 160)}`);
    parts.push(`【A5 剧本场次（节选）】\n${rows.join("\n")}`);
  }
  if (stage) parts.push(`【失败环节】${stage}`);
  return parts.join("\n\n").slice(0, 6000);
}

// 归因降级＝保守默认：提示词问题（A10）。绝不静默——调用方把 note 写进 warning。
const degradedAttribution = (reason, note) => ({
  owner: "A10", kind: "prompt", degraded: true, source: "degraded",
  evidence: `归因降级（${note}）：${oneLine(reason, 240)}`,
  fixRequest: "按失败信息逐条消除校验报出的问题，重写本段视频提示词（只改被点出的问题，其余镜头结构/台词/走位/机位与上一版逐字保留）。",
});

function normalizeAttribution(parsed) {
  let owner = String(parsed?.owner ?? "").trim();
  const upper = owner.toUpperCase();
  if (OWNER_SET.has(upper)) owner = upper;
  else if (/算力|服务|模型服务|compute/i.test(owner)) owner = "compute";
  else if (/投资人|用户|老板|investor/i.test(owner)) owner = "investor";
  else owner = roleIdOfLabel(owner);
  if (!OWNER_SET.has(owner)) return null;
  const kind = ATTRIBUTION_KINDS.includes(String(parsed?.kind ?? "").trim()) ? String(parsed.kind).trim() : "";
  if (!kind) return null;
  const fixRequest = oneLine(parsed?.fixRequest, 400);
  if (!fixRequest) return null;
  return { owner, kind, evidence: oneLine(parsed?.evidence, 400) || "（模型未给依据）", fixRequest, degraded: false, source: "model" };
}

const ATTRIBUTION_SYSTEM = `你是这部短片制作流水线的**失败归因员**。有人报告了失败（渲染/校验未通过、交接验收未过、素材缺失、阶段 ok:false），你要判定**这次到底是谁的责任**，并给出可执行的返工要求。
判断规则（按顺序）：
1. 先分清"失败发生在哪一层"：提示词层 / 素材（参考图）层 / 内容（剧情）层 / 分段层 / 渲染执行层 / 模型能力限制 / 算力服务。
2. 责任只能从【可追责角色清单】里取：
   - A10 视频提示词师＝视频提示词本身的问题（镜头/表演/光线/音景/约束写偏、漏写、写反）。
   - A9 图片提示词师＝生图提示词问题（外观锚点没写进提示词、提示词与注册表锚点不符）。
   - A4 场景设计师＝场景卡/场景与场地不对（地点、空间结构、陈设与场景卡或原文不符、场景底图与场景卡不符）。
   - A3 道具师＝道具注册项/外观锚点缺失或错；A2 选角指导＝角色注册项/外貌锚点缺失或错；P0 参考图归属＝图与它服务的对象对不上（绑定表错）。
   - A5 编剧＝剧情跳脱、与原文不符（事件/人物关系/台词/顺序写错写漏）；A13 导演细化＝剧本没错但镜头细化跑偏；A1 故事分析师＝骨架本身的节拍/地点错；A6 转场指导＝换场衔接没设计或对不上。
   - A8 分段工程师＝分段切错（场景边界、段内地点、站位 characterPositions、称呼与骨架不一致）。
   - compute＝算力/服务（模型服务不可用、超时、OOM、连接被拒绝、额度用尽）——投资人负责的外部输入。
   - investor＝需要投资人提供剧情/原文、重要角色设计、重要场景图才能继续。
3. **模型能力限制**单列：证据表明提示词/素材已经写清，但当前视频或图片模型**拍不出来/画不出来**（抽象概念、长时长一致性、注意力限制、反复"方向性错误"）→ kind="capability"，owner 写最该出替代方案的人（通常 A10 或 A4）。**绝不允许判成"没问题"**——它要进内部大讨论出替代方案。
4. 只依据给你的失败文本与产物判定，不要编造；evidence 必须引用失败信息里的原话或产物里的具体字段。
5. fixRequest 要**可执行**（要谁改什么、改成什么样），不要写"重新检查一下"这类空话。
只输出 JSON：
{
  "owner": "A1|A2|A3|A4|A5|A6|A8|A9|A10|A13|P0|compute|investor",
  "kind": "prompt|asset|plot|segmentation|render|capability|compute|input",
  "evidence": "凭什么这么判（引用失败信息/产物里的具体内容）",
  "fixRequest": "要它改什么（可执行）"
}`;

const ATTR_SCHEMA = {
  type: "object",
  properties: { owner: { type: "string" }, kind: { type: "string" }, evidence: { type: "string" }, fixRequest: { type: "string" } },
  required: ["owner", "kind", "evidence", "fixRequest"],
};
const noLlm = (settings) => !(settings?.llm?.baseUrl && settings?.llm?.model);
// 告警通道：归因/讨论降级都必须留痕，且告警本身失败不能拖垮流程
const makeWarn = (onWarn) => (text) => { try { onWarn?.(text); } catch { /* 告警通道失败不影响归因 */ } };

// 归因入口。llm 可注入（冒烟/离线复跑用）；未注入时走 chatJsonLogic。
export async function attributeFailure({ job, stage = "", segmentIndex = null, reason = "", issues = "", artifacts = "", llm = null, signal = null, onWarn = null } = {}) {
  const warn = makeWarn(onWarn);
  const settings = job?.settings || {};
  // 未配模型且没有注入 llm → 不硬调（离线冒烟/未配置时不空转），直接归因降级
  if (!llm && noLlm(settings)) {
    const note = "未配置 LLM 地址/模型";
    warn(`【失败归因】归因降级：${note}——按保守默认判为「提示词问题（A10）」并要求其重写。原始失败：${oneLine(reason, 240)}`);
    return degradedAttribution(reason, note);
  }
  const user = [
    `【失败环节】${stage || "（未标注）"}${segmentIndex != null ? `｜第 ${segmentIndex + 1} 段` : ""}`,
    `【失败文本（校验 issues / 诊断 / 验收缺陷）】\n${oneLine(issues, 1500) || "（无）"}`,
    `【报上来的失败原因】\n${oneLine(reason, 1200)}`,
    `【本段相关产物】\n${artifacts || "（未提供）"}`,
    `【可追责角色清单（owner 只能取这里列出的值）】\n${ATTRIBUTION_OWNERS.join("、")}`,
    `【全员对照表（谁是谁、谁负责什么）】\n${identityTableText()}`,
    "请判定责任人与类型，只输出 JSON。",
  ].join("\n\n");
  try {
    const parsed = await (llm || chatJsonLogic)({ system: ATTRIBUTION_SYSTEM, user, settings, signal, jsonSchema: ATTR_SCHEMA });
    const norm = normalizeAttribution(parsed);
    if (!norm) {
      const note = "模型返回的责任人/类型不在允许集合内或缺少可执行要求";
      warn(`【失败归因】归因降级：${note}——按保守默认判为「提示词问题（A10）」。模型原始返回：${oneLine(JSON.stringify(parsed), 200)}`);
      return degradedAttribution(reason, note);
    }
    return norm;
  } catch (error) {
    const note = `归因调用失败：${oneLine(error?.message || error, 120)}`;
    warn(`【失败归因】归因降级：${note}——按保守默认判为「提示词问题（A10）」并要求其重写`);
    return degradedAttribution(reason, note);
  }
}

// ———— 下一档：内部大讨论（导演主持）———— 与"内部会诊"的差别：这里**必须产出替代方案**
// （改分镜/改机位/改表现方式/建议改原文），而不是"带风险接受"。capability 类与"返工到上限"的走这一档。
const DISCUSSION_SYSTEM = `你是这部短片的**导演**，正在主持一次内部大讨论（在场：导演（你）、A5 编剧、A13 导演细化、A10 视频提示词、A9 图片提示词、A4 场景设计，以及本次被归因的相关责任人）。
背景：某一段反复失败，返工已经用过、还是不过。你要带大家**换做法**，而不是再重试一遍。
规则：
1. **必须给出替代方案**：改分镜、改机位/景别、改表现方式（把拍不出来的抽象画面换成可拍的具体画面）、拆段/并段、加过渡、用剪辑或声音代替画面、或者建议改原文。说清"改成什么样"。
2. resolution 取值：fix＝替代方案团队自己能做（写清谁执行、怎么做）；escalate＝替代方案**必须先改原文**或需要投资人提供剧情/角色设计/场景图才能定（needsOriginal=true，并写清"为什么只有投资人能定"）；skip＝**该段本就不必拍/不可拍**（只有在讨论结论明确说明这一点时才允许，skipReason 必须写清理由）。
3. 不要把"再重写一遍提示词"当作替代方案——那是上一档已经用过的办法，除非你能说清这次的写法与之前有**本质不同**。
只输出 JSON：
{
  "resolution": "fix|escalate|skip",
  "plan": "替代方案（可执行：改什么、改成什么样）",
  "owner": "执行替代方案的责任人（fix 时必填，取自全员对照表）",
  "needsOriginal": true|false,
  "why": "一句话说明问题本质与为什么这么判",
  "skipReason": "resolution=skip 时必填：为什么这段本就不必拍/不可拍"
}`;

export async function discussAttribution({ job, title = "", stage = "", attribution = null, attempts = 0, artifacts = "", llm = null, signal = null, onWarn = null } = {}) {
  const warn = makeWarn(onWarn);
  const settings = job?.settings || {};
  if (!llm && noLlm(settings)) {
    warn(`【失败归因·大讨论】${title || stage}：大讨论无法进行（未配置 LLM 地址/模型）——不停拍、不静默，按最后一档收口`);
    return { resolution: "unavailable", plan: "", owner: "", needsOriginal: false, why: "大讨论无法进行（模型服务不可用）", skipReason: "" };
  }
  const user = [
    `【议题】${title || stage}：反复失败，需要替代方案`,
    `【归因结论】责任＝${labelOf(attribution?.owner)}｜类型＝${attribution?.kind || "?"}｜依据：${oneLine(attribution?.evidence, 300)}`,
    `【已返工次数】${attempts} 次（同一责任人同一原因）仍未达标`,
    `【失败文本与产物】\n${oneLine(artifacts, 3000) || "（无）"}`,
    `【候选人】${ATTRIBUTION_OWNERS.map((id) => labelOf(id)).join("、")}`,
    "请给出替代方案与裁决，只输出 JSON。",
  ].join("\n\n");
  try {
    const parsed = await (llm || chatJsonLogic)({
      system: DISCUSSION_SYSTEM,
      user,
      settings,
      signal,
      jsonSchema: {
        type: "object",
        properties: { resolution: { type: "string" }, plan: { type: "string" }, owner: { type: "string" }, needsOriginal: { type: "boolean" }, why: { type: "string" }, skipReason: { type: "string" } },
        required: ["resolution", "plan", "why"],
      },
    });
    const resolution = ["fix", "escalate", "skip"].includes(String(parsed?.resolution || "")) ? String(parsed.resolution) : "escalate";
    return {
      resolution,
      plan: oneLine(parsed?.plan, 600),
      owner: roleIdOfLabel(parsed?.owner) || oneLine(parsed?.owner, 40),
      needsOriginal: parsed?.needsOriginal === true || resolution === "escalate",
      why: oneLine(parsed?.why, 300),
      skipReason: oneLine(parsed?.skipReason, 300),
    };
  } catch (error) {
    // 讨论服务不可用：按"升级判定"处理（绝不静默放行），由集中判定兜住——属内部问题不得停拍。
    warn(`【失败归因·大讨论】${title || stage}：讨论调用失败（${oneLine(error?.message || error, 120)}）——按最后一档收口，不留白`);
    return { resolution: "unavailable", plan: "", owner: "", needsOriginal: false, why: "大讨论调用失败", skipReason: "" };
  }
}

export const attributionMethods = {
  // 归因 → 打回责任人 → 重跑（取代"一上来就带风险放行"）。调用方可用 onRework 提供真正的重跑入口；
  // 没提供时用 runAttributionRework 的既有入口表。返回 { restartSegment: true } 时调用方应**重跑当前段**。
  async attributeAndRework(job, meta = {}) {
    const { title = "", stage = "", reason = "", items = [], segmentIndex = null, issues = "", artifacts = "", prompt = "", onRework = null, llm = null } = meta;
    const ledger = job.attributionLedger && typeof job.attributionLedger === "object" ? job.attributionLedger : (job.attributionLedger = {});
    const key = `${stage}|${title}|${oneLine(reason, 160)}`;
    const state = ledger[key] || (ledger[key] = { attempts: 0, discussions: 0, owners: [], released: false });
    if (state.released) return { released: true, duplicate: true };
    // 深度护栏：防止"归因→返工→该阶段又失败→再归因"无限套娃
    const depth = Number(job.__attributionDepth || 0) + 1;
    if (depth > MAX_ATTRIBUTION_DEPTH) {
      this.addEvent(job, "warning", `【失败归因·深度护栏】${title || stage}：归因链路已嵌套 ${depth - 1} 层——按最后一档收口，避免自递归`);
      state.released = true;
      return this.releaseInternalWithRisk(job, { title, stage, reason, items, ladderComplete: true, reworkRounds: state.attempts, discussion: null, depthGuard: true });
    }
    job.__attributionDepth = depth;
    try {
      return await this._attributionLadder(job, { title, stage, reason, items, segmentIndex, issues, artifacts, prompt, onRework, llm, state });
    } finally {
      job.__attributionDepth = depth - 1;
    }
  },

  async _attributionLadder(job, { title, stage, reason, items, segmentIndex, issues, artifacts, prompt, onRework, llm, state }) {
    state.attempts += 1;
    const artifactText = artifacts || collectFailureArtifacts(job, { stage, segmentIndex, prompt });
    // ① 归因（谁的问题）
    const attribution = await attributeFailure({
      job, stage, segmentIndex, reason, issues, artifacts: artifactText, llm,
      signal: job.controller?.signal,
      onWarn: (text) => this.addEvent(job, "warning", text),
    });
    state.owners.push(`${attribution.owner}/${attribution.kind}`);
    job.failureAttributions = [
      ...(job.failureAttributions || []),
      { at: new Date().toISOString(), stage, title, segmentIndex, reason: oneLine(reason, 200), owner: attribution.owner, kind: attribution.kind, evidence: attribution.evidence, fixRequest: attribution.fixRequest, degraded: attribution.degraded === true },
    ];
    // 每一步都写事件：人在客户端要能一眼看到"这轮是谁的问题"
    this.addEvent(
      job,
      attribution.degraded ? "warning" : "agent",
      `【失败归因】${title || stage}（第 ${state.attempts} 次）：责任＝${labelOf(attribution.owner)}｜类型＝${attribution.kind}` +
        `${attribution.degraded ? "（归因降级：保守默认）" : ""}｜依据：${oneLine(attribution.evidence, 240)}｜要求：${oneLine(attribution.fixRequest, 240)}`,
      { stage, segment: segmentIndex ?? undefined, attributionOwner: attribution.owner, attributionKind: attribution.kind },
    );
    // ② 对话线：发一条质疑给责任人（用户点名"谁的问题找谁"要看得到）
    await this._sayAttributionLine(job, { attribution, title, stage, segmentIndex, attempt: state.attempts });
    // ③ 需要投资人给的外部输入 → 停拍（带"为什么只有你能定"）；算力/服务同理
    if (attribution.owner === "investor" || attribution.kind === "compute" || attribution.kind === "input") {
      state.released = true;
      await this.stopForInvestor(job, `${title || stage}：需要你提供的输入——${attribution.fixRequest}\n依据：${attribution.evidence}`, {
        title, stage, category: attribution.kind === "compute" ? "compute" : "plot",
      });
      return { owner: attribution.owner, kind: attribution.kind, escalated: true };
    }
    // ④ 打回责任人 → 重跑（能力限制不在此列：它必须直接进大讨论）
    if (attribution.kind !== "capability" && state.attempts <= MAX_ATTRIBUTION_REWORKS) {
      const outcome = await this._reworkOnce(job, { attribution, title, stage, segmentIndex, attempt: state.attempts, onRework, artifacts: artifactText });
      if (outcome?.reran === true) {
        this.addEvent(
          job,
          "status",
          `【失败归因·打回重跑】${title || stage}：已把问题打回 ${labelOf(attribution.owner)} 返工（第 ${state.attempts}/${MAX_ATTRIBUTION_REWORKS} 次）` +
            `${outcome.route ? `｜入口：${outcome.route}` : ""}${outcome.restartSegment ? "——本段将重跑（不跳过该段、也不跳过该链）" : ""}`,
          { stage, segment: segmentIndex ?? undefined },
        );
        return { owner: attribution.owner, kind: attribution.kind, reworked: true, restartSegment: outcome.restartSegment === true, route: outcome.route || "" };
      }
      this.addEvent(job, "warning", `【失败归因·打回】${title || stage}：${labelOf(attribution.owner)} 的返工入口本次不可用${outcome?.reason ? `（${outcome.reason}）` : ""}——转内部大讨论`);
    } else if (attribution.kind === "capability") {
      this.addEvent(job, "warning", `【失败归因·能力限制】${title || stage}：判定为当前视频/图片模型能力限制（非提示词/素材可解）——**不做「没问题」放行**，转内部大讨论出替代方案`);
    } else {
      this.addEvent(job, "warning", `【失败归因·返工到上限】${title || stage}：同一责任人/同一原因已返工到上限（${MAX_ATTRIBUTION_REWORKS} 次）仍未达标——转内部大讨论换做法`);
    }
    // ⑤ 内部大讨论：必须产出替代方案（结论落对话线 kind=裁决）
    state.discussions += 1;
    const consult =
      state.discussions <= MAX_ATTRIBUTION_DISCUSSIONS
        ? await discussAttribution({ job, title, stage, attribution, attempts: state.attempts - 1, artifacts: artifactText, llm, signal: job.controller?.signal, onWarn: (text) => this.addEvent(job, "warning", text) })
        : { resolution: "unavailable", plan: "", owner: "", needsOriginal: false, why: "大讨论已用过一次（上限 1 次）", skipReason: "" };
    if (typeof this.recordConsultVerdict === "function") {
      await this.recordConsultVerdict(job, {
        title: `失败归因·${title || stage}`,
        resolution: consult.resolution === "fix" ? "fix" : consult.resolution === "skip" ? "accept" : "escalate",
        owner: consult.owner || attribution.owner,
        action: consult.plan || consult.why,
        summary: consult.why,
        refs: { stage, segment: segmentIndex ?? undefined },
      });
    }
    // 讨论结论＝需要改原文/要投资人给输入 → 只有投资人能定（走停拍请示）
    if (consult.resolution === "escalate" || consult.needsOriginal === true) {
      state.released = true;
      await this.stopForInvestor(job, `${title || stage}：团队讨论后的替代方案需要你定——${consult.plan || consult.why}`, { title, stage, category: "plot" });
      return { owner: attribution.owner, kind: attribution.kind, escalated: true, plan: consult.plan };
    }
    // 讨论结论＝该段本就不必拍/不可拍 → **唯一**允许"跳过该段"的情形，必须落对话线 + 登记
    if (consult.resolution === "skip") {
      state.released = true;
      await this._saySkipLine(job, { title, stage, segmentIndex, reason: consult.skipReason || consult.why });
      job.knownRisks = [
        ...(job.knownRisks || []),
        { stage: title || stage, reason: `内部大讨论判定该段不必拍/不可拍：${consult.skipReason || consult.why}`, items: (items || []).map((d) => (typeof d === "string" ? d : `${d?.owner || ""}｜${d?.item || ""}`)).slice(0, 10), at: new Date().toISOString() },
      ];
      this.addEvent(job, "warning", `【失败归因·经讨论跳过】${title || stage}：讨论结论明确该段不必拍/不可拍——${consult.skipReason || consult.why}（已落对话线并登记 knownRisks）`);
      return { owner: attribution.owner, kind: attribution.kind, skipped: true };
    }
    // 讨论结论＝团队自己能做的替代方案 → 按方案重做重跑
    if (consult.resolution === "fix" && consult.plan) {
      const outcome = await this._reworkOnce(job, {
        attribution: { ...attribution, owner: consult.owner || attribution.owner, fixRequest: consult.plan }, title, stage, segmentIndex, attempt: state.attempts, onRework, artifacts: artifactText,
      });
      if (outcome?.reran === true) {
        this.addEvent(job, "status", `【失败归因·按讨论方案重做】${title || stage}：按大讨论的替代方案重做${outcome.route ? `（入口：${outcome.route}）` : ""}${outcome.restartSegment ? "——本段将重跑" : ""}`);
        return { owner: consult.owner || attribution.owner, kind: attribution.kind, reworked: true, restartSegment: outcome.restartSegment === true, route: outcome.route || "" };
      }
      this.addEvent(job, "warning", `【失败归因·按讨论方案重做】${title || stage}：替代方案没有可用的返工入口${outcome?.reason ? `（${outcome.reason}）` : ""}——按最后一档收口`);
    }
    // ⑥ 最后一档：归因、打回、重跑、大讨论都走完了仍无解 → 带风险放行（登记 knownRisks + warning）
    state.released = true;
    return this.releaseInternalWithRisk(job, {
      title, stage, reason, items, ladderComplete: true, attribution,
      reworkRounds: Math.max(0, state.attempts - 1), discussion: consult,
    });
  },

  // 一次返工：优先用调用方给的重跑入口，其次查既有入口表（真落到既有函数上）
  async _reworkOnce(job, { attribution, title, stage, segmentIndex, attempt, onRework, artifacts }) {
    if (typeof onRework === "function") {
      try {
        const result = await onRework({ owner: attribution.owner, kind: attribution.kind, fixRequest: attribution.fixRequest, evidence: attribution.evidence, stage, segmentIndex, attempt, title, artifacts });
        if (result === false || result?.reran === false) return { reran: false, reason: result?.reason || "" };
        return { reran: true, route: result?.route || "调用方提供的重跑入口", restartSegment: result?.restartSegment === true };
      } catch (error) {
        return { reran: false, reason: `重跑入口抛错：${oneLine(error?.message || error, 120)}` };
      }
    }
    return this.runAttributionRework(job, { owner: attribution.owner, kind: attribution.kind, fixRequest: attribution.fixRequest, stage, segmentIndex, attempt });
  },

  // 既有返工入口表：让"打回责任人"真的落到那个责任人的产出函数上（不是只发一条消息）
  async runAttributionRework(job, { owner, kind, fixRequest, stage = "", segmentIndex = null, attempt = 1 } = {}) {
    const feedback = `【归因打回·第 ${attempt} 次】${fixRequest}`;
    const route = reworkRouteOf(owner);
    const evt = (j, type, message) => this.addEvent(j, type, message);
    const stageOf = { A1: ["skeleton", "A1 叙事骨架"], A2: ["characters", "A2 角色注册"], A3: ["props", "A3 道具注册"], A6: ["transitions", "A6 转场设计"], A9: ["imagePrompts", "A9 图片提示词师"] };
    try {
      if (owner === "A10") {
        const segment = segmentIndex != null ? job.segments?.[segmentIndex] : null;
        if (!segment || typeof this.generateScenePrompt !== "function") return { reran: false, reason: "A10 重写视频提示词需要段上下文（segmentIndex + generateScenePrompt）" };
        const res = await this.generateScenePrompt(
          job, segment,
          segmentIndex > 0 ? job.segments[segmentIndex - 1] : null,
          segmentIndex + 1 < (job.segments || []).length ? job.segments[segmentIndex + 1] : null,
          job.lastFramePath ? "continuation" : null, feedback,
          { lastFramePath: job.lastFramePath || null, lastFrameFileUrl: job.lastFrameFileUrl || null, lastVideoPath: job.lastVideoPath || null, lastVideoFileUrl: job.lastVideoFileUrl || null, lastSegmentIndex: null },
        );
        job.currentPrompt = res?.finalPrompt || job.currentPrompt;
        job.currentRefs = res?.refs || job.currentRefs;
        return { reran: true, route: route?.entry || "generateScenePrompt", restartSegment: true };
      }
      if (owner === "A8" && typeof this.segmentStory === "function") {
        await this.segmentStory(job, { rework: { feedback, defects: [{ item: fixRequest, owner: "A8 分段工程师", fix: fixRequest }] } });
        return { reran: true, route: route?.entry || "segmentStory" };
      }
      if (owner === "A5") {
        await resolveScriptDisputes({
          job, settings: job.settings, signal: job.controller?.signal,
          disputes: [{ stage: `归因打回·${stage || "A5"}`, problem: fixRequest, sourceText: "" }],
          report: (type, message) => evt(job, type, `剧本商议｜${message}`),
          persist: (j) => this.schedulePersist?.(j),
        });
        return { reran: true, route: route?.entry || "resolveScriptDisputes" };
      }
      if (owner === "A4" && typeof this.ensureChainSceneImages === "function") {
        await this.ensureChainSceneImages(job);
        return { reran: true, route: route?.entry || "ensureChainSceneImages" };
      }
      if (typeof this._runGatedAgentStage === "function" && stageOf[owner]) {
        const [stageId, title] = stageOf[owner];
        await this._runGatedAgentStage(job, stageId, title, (rejectFeedback) => {
          const fb = rejectFeedback || feedback;
          const args = { job, settings: job.settings, addEvent: evt, persist: (j) => this.schedulePersist?.(j), signal: job.controller?.signal, rejectFeedback: fb };
          if (owner === "A2") return runCharacterStage(args);
          if (owner === "A3") return runPropsStage(args);
          if (owner === "A9") return runImagePromptsStage(args);
          return { ok: true, reworkFeedback: fb };
        });
        return { reran: true, route: route?.entry || `_runGatedAgentStage(${stageId})` };
      }
    } catch (error) {
      return { reran: false, reason: `${owner} 返工入口抛错：${oneLine(error?.message || error, 150)}` };
    }
    return { reran: false, reason: `${labelOf(owner)} 没有可用的返工入口（${route?.entry || "未登记"}）` };
  },

  // 归因质疑落对话线（from＝制片主任 REV；to＝责任人）
  async _sayAttributionLine(job, { attribution, title, stage, segmentIndex, attempt }) {
    const text =
      `【失败归因】${title || stage} 这一版失败，问题出在 ${labelOf(attribution.owner)} 这一环（类型：${attribution.kind}）。` +
      `\n依据：${attribution.evidence}\n要求：${attribution.fixRequest}\n（第 ${attempt}/${MAX_ATTRIBUTION_REWORKS} 次打回返工；返工后本段重跑，不跳过。）`;
    // 同一件事不重复刷屏：近 8 条里若已有一条**针对同一阶段**（或同一责任人）的质疑——例如交接验收门
    // 刚为同一批缺陷打回过它、缺陷清单里已写明责任角色——就不再重发同义消息；归因结论照样写进事件与 knownRisks。
    try {
      const list = await loadDialogue(job);
      const dup = list.slice(-8).some(
        (m) => m.kind === "质疑" && ((stage && String(m.refs?.stage || "") === String(stage)) || m.to === "全体" || (Array.isArray(m.to) && m.to.includes(attribution.owner))),
      );
      if (dup) {
        this.addEvent(job, "dialogue", `【失败归因·对话线在案】${labelOf("REV")} 已在对话线上就「${title || stage}」质疑过相关责任人，不再重复刷屏（归因结论见上方事件/knownRisks）`);
        return;
      }
    } catch {
      /* 对话线读不到就照常发 */
    }
    if (typeof this.sayLine === "function") {
      await this.sayLine(job, { from: "REV", to: [attribution.owner], kind: "质疑", text, refs: segmentIndex != null ? { stage, segment: segmentIndex + 1 } : { stage } });
      return;
    }
    this.addEvent(job, "dialogue", `【团队对话】${labelOf("REV")} → ${labelOf(attribution.owner)}（质疑）：${oneLine(text, 300)}`);
  },

  async _saySkipLine(job, { title, stage, segmentIndex, reason }) {
    const text = `【经讨论确认跳过】${title || stage}：内部大讨论结论明确这一段**本就不必拍/不可拍**——${reason}`;
    if (typeof this.sayLine === "function") {
      await this.sayLine(job, { from: "DIR", to: "全体", kind: "裁决", text, refs: segmentIndex != null ? { stage, segment: segmentIndex + 1 } : { stage } });
      return;
    }
    this.addEvent(job, "dialogue", `【团队对话】${labelOf("DIR")} → 全体（裁决）：${oneLine(text, 300)}`);
  },
};
