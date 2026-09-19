// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import { createHash } from "node:crypto";
import { chatJson } from "../llm.js";
import { formatDialogueLine } from "../text.js";
import { scriptSceneForSegment, filterRuledDisputes } from "../agents/script.js";
import { collectCastNames, dialogueFieldsFor, isVoiceLabelName } from "./dialogue.js";

// 与 script.js 的 stripForMatch 同口径（只去空白与标点，不做繁简转换）
const MATCH_PUNCT = /[\s，。！？、；：""''「」『』（）()《》〈〉…—\-·,.!?;:"']/g;
const stripForMatch = (t) => String(t || "").replace(MATCH_PUNCT, "");

// 台词归属的「依据指纹」：分段原文 + 编剧剧本 + 角色表，三者任一有改动就算依据变了。
//
// 为什么必须有：任务每次启动/恢复都会把归属**整体重置重判**（见 orchestrationPrep 的
// "任务启动：重置 N 个分段的台词归属标记"），而 A12 是 LLM 逐段判定、不是确定性的 ——
// 同一份输入两次跑结论会变（这段上轮判 speech、这轮判 off）。于是：
//   · 已经过质检、门也放行的归属，重启一次就作废重掷骰子；
//   · 质检刚改对的错误（如"无实体角色观澜应判 off"）下一轮又原样犯一遍 —— 实测同一缺陷
//     一夜被质检报三次，而每次都是"新的一轮"。
// 有了指纹，只有依据**真的变了**（用户改了分段原文 / 剧本 / 角色表）才自动重判；
// 想强制重判走客户端「重新校验台词归属」按钮（它会作废本指纹）。
export function dialogueBasisFingerprint(job) {
  const { segs, script, cast } = dialogueBasisInputs(job);
  return createHash("sha1").update(JSON.stringify({ segs, script, cast })).digest("hex").slice(0, 16);
}

// 依据的三段原始输入（分段原文 / 编剧剧本 / 角色表）：总指纹与分项指纹共用同一份输入，
// 保证"日志说哪一项变了"与"判据用的指纹"永远同源。
function dialogueBasisInputs(job) {
  const segs = [];
  (job?.segments || []).forEach((segment, i) => {
    // 人工校准过的段（dialogueManual）不受归属影响，把它排除在指纹外：
    // 否则用户手改一段的台词文本，会白白触发全片重判。
    if (!segment || segment.dialogueManual === true) return;
    segs.push(`${i}|${String(segment.scene || "")}|${String(segment.storyText || "").trim()}`);
  });
  const script = (job?.registries?.scriptRegistry?.scenes || []).map((scene) =>
    (Array.isArray(scene?.beats) ? scene.beats : [])
      .map((b) => `${b?.kind || ""}:${b?.speaker || ""}:${b?.mode || ""}:${String(b?.text || "").trim()}`)
      .join("~"),
  );
  const cast = `角色表原文：${String(job?.castText || "")}｜结构化：${JSON.stringify(job?.cast || [])}`;
  return { segs, script, cast };
}

// 分项指纹：总指纹只回答"变了没有"，分项才能回答"**哪一项**变了"。
// 用户实测痛点：「一开始又他妈台词确认」——日志只写"重置 30 个分段的台词归属标记"，
// 看不出依据到底哪变了（分段原文？剧本？角色表？），只能干等它重判一遍。
export function dialogueBasisParts(job) {
  const { segs, script, cast } = dialogueBasisInputs(job);
  const hashOf = (value) => createHash("sha1").update(JSON.stringify(value)).digest("hex").slice(0, 16);
  return { segs: hashOf(segs), script: hashOf(script), cast: hashOf(cast) };
}

// 「这次为什么重判」的一句话说明：逐项比对上一轮落盘的分项指纹，点名变化项。
// 没有上一轮记录（首次判定 / 修好分项之前跑的老任务）如实说明，不硬猜。
export function describeBasisChange(previousParts, currentParts) {
  if (!previousParts || typeof previousParts !== "object") {
    return "首次判定：没有上一轮的依据指纹可比";
  }
  const names = { segs: "分段原文", script: "编剧剧本", cast: "角色表" };
  const changed = Object.keys(names).filter((key) => previousParts[key] !== currentParts[key]);
  if (!changed.length) {
    return "三项分项指纹都没变，但总指纹不一致（旧版本算法遗留或人工校准段变动）";
  }
  return `依据变了：${changed.map((key) => names[key]).join("、")}`;
}

// 模型偶尔把 voices 写成对象数组（如 [{"name":"神秘声音"}]）。
// 之前直接 String() 会得到 "[object Object]"，还被当成"已确立的声音标签"回灌进下一批 prompt，
// 污染后续所有批次的声音命名。这里只接受真正的字符串标签。
export function voiceLabelOf(voice) {
  if (typeof voice === "string") {
    const s = voice.trim();
    return /^\[object /i.test(s) ? "" : s;
  }
  if (voice && typeof voice === "object") {
    for (const key of ["name", "label", "speaker", "voice", "text"]) {
      const v = voice[key];
      if (typeof v === "string" && v.trim()) return voiceLabelOf(v);
    }
  }
  return "";
}

// 剧本（A5）的归属是**定稿**：编剧已经在那一层把"谁说的 + 口播/心声/画外"一次性定死。
// A12 只负责核对与补漏，**不得重判**。
// 实测事故：模型按自己的判断重判归属，把角色表里明明有的无实体角色「观澜」写成通用标签
// 「神秘声音」，55 句可对照的台词里有 32 句的说话人/口型被改掉——而编剧本来是对的。
// 规则：剧本里有、原文又逐字能对上的那几句 → 一律采用剧本的 speaker/mode；
// 剧本没写的（原文有、剧本漏）才保留模型的判断。
// 返回 { lines, restored }：restored＝从剧本回填的字段数（用于日志）。
export function applyScriptAuthority(lines, scriptLines) {
  const list = Array.isArray(lines) ? lines : [];
  const script = Array.isArray(scriptLines) ? scriptLines : [];
  if (!script.length) return { lines: list, restored: 0 };
  const byText = new Map();
  for (const s of script) {
    const key = stripForMatch(s?.text);
    if (key && !byText.has(key)) byText.set(key, s);
  }
  let restored = 0;
  const out = list.map((line) => {
    const hit = byText.get(stripForMatch(line?.text));
    if (!hit) return line;
    const speaker = String(hit.speaker || "").trim();
    const mode = String(hit.mode || "").trim();
    const next = { ...line };
    if (speaker && speaker !== next.speaker) {
      next.speaker = speaker;
      restored += 1;
    }
    if ((mode === "speech" || mode === "inner" || mode === "off") && mode !== next.mode) {
      next.mode = mode;
      next.voiceover = mode !== "speech";
      restored += 1;
    }
    return next;
  });
  return { lines: out, restored };
}

export const dialogueAttributionMethods = {
  async attributeStandaloneSegments(segments, settings, { llm } = {}) {
    const target = (Array.isArray(segments) ? segments : []).filter(
      (segment) =>
        segment &&
        Array.isArray(segment.dialogueDetails) &&
        segment.dialogueDetails.length > 0 &&
        segment.dialogueManual !== true,
    );
    if (!target.length) {
      return { segments, summary: "没有需要校验的台词段（无台词或均已人工校准）" };
    }
    const pseudo = {
      segments: JSON.parse(JSON.stringify(segments)),
      settings: settings || { generation: { dialogueLLMAttribution: true } },
      events: [],
      listeners: new Set(),
      progress: {},
      updatedAt: new Date().toISOString(),
    };
    await this.attributeDialogues(pseudo, { ignoreCancelled: true, ...(llm ? { llm } : {}) });
    const summary =
      pseudo.events
        .filter((event) => event.type === "dialogue_attribution")
        .map((event) => event.message)
        .pop() || "台词归属校验完成";
    return { segments: pseudo.segments, summary };
  }
,
  async reattributeDialogues(id, { llm } = {}) {
    const job = this.get(id);
    if (!job) throw new Error("任务不存在");
    if (["running", "queued", "segmenting", "generating"].includes(job.status)) {
      throw new Error("任务运行中，请先取消任务再重新校验台词归属");
    }
    const castNames = collectCastNames(job.segments);
    let touched = 0;
    let reextracted = 0;
    for (const segment of job.segments || []) {
      if (segment.dialogueManual === true) continue;
      // 先按当前 storyText 重新跑正则提取，替换掉历史遗留的脏台词（幻觉句/叙述碎片/重复继承），再交给 LLM 归属
      const before = (segment.dialogueDetails || []).length;
      const fields = dialogueFieldsFor(segment.storyText || "", castNames);
      segment.dialogueDetails = fields.dialogueDetails;
      segment.dialogueLines = fields.dialogueLines;
      segment.dialogueLLMAttributed = false;
      if (fields.dialogueDetails.length || before) reextracted += 1;
      if (segment.dialogueDetails.length || before) touched += 1;
    }
    if (!touched) return { ok: true, attributed: 0, message: "没有需要校验的台词段" };
    this.addEvent(
      job,
      "dialogue_attribution",
      `重新校验：已按原文重提 ${reextracted} 个分段的台词（清除幻觉/叙述碎片/子段重复），开始 LLM 归属`,
    );
    await this.attributeDialogues(job, { ignoreCancelled: true, ...(llm ? { llm } : {}) });
    // 手工重判后立刻把"定稿指纹"刷新成当前依据：这样它同样能跨重启复用，
    // 不会出现"手动重判的结果在下次启动时又被自动重跑覆盖掉"。
    job.dialogueBasis = {
      fingerprint: dialogueBasisFingerprint(job),
      // 分项指纹随总指纹一起落盘（与 orchestrationPrep 写入处同口径）：下次重判时日志点名是哪一项变了
      parts: dialogueBasisParts(job),
      finalized: true,
      at: new Date().toISOString(),
    };
    await this.persistJob?.(job);
    return {
      ok: true,
      attributed: (job.segments || []).filter((s) => s.dialogueLLMAttributed === true).length,
    };
  }
,
  async attributeDialogues(job, { signal, llm = chatJson, ignoreCancelled = false } = {}) {
    const segments = job.segments || [];
    const castNames = collectCastNames(segments);
    // 第二份参考：编剧的剧本（**不是权威**，与原文并列摆放，两边可以互相质疑）。
    // 下游拿两份材料的出入当"疑点"，收齐后交 resolveScriptDisputes（编剧 → 导演）裁定。
    const scriptScenes = job.registries?.scriptRegistry?.scenes || [];
    const scriptDisputes = [];
    job.scriptDisputes = [];
    const normalizeForMatch = (text) =>
      String(text || "")
        .replace(/[“”「」『』"'“\s—…·，。！？；：、（）()\[\]]/g, "")
        .toLowerCase();
    const NARRATION_GARBAGE_RE =
      /^(?:一个|某个|那个|这|一声|有人|人影|声音)(?:声音|人|嗓音|低语|回答|应答|低响|突然说|突然响起|传来)?[。.!！？?]?$|^嘶[——]?[。.!！？?]?$|^哼[——]?[。.!！？?]?$|^啊[——]?[。.!！？?]?$/;
    const hasDialogueMarker = (text) =>
      /[“"「『]/.test(String(text || "")) || /<d>/.test(String(text || ""));
    const cleanedNoDialogue = [];
    let cleanedGarbage = 0;
    const candidates = segments
      .map((segment, order) => ({ segment, order }))
      .filter(
        ({ segment }) =>
          Array.isArray(segment.dialogueDetails) &&
          segment.dialogueManual !== true,
      )
      .filter(({ segment }) => {
        if (segment.dialogueManual === true) return false;
        if (!hasDialogueMarker(segment.storyText)) {
          // 原文没有任何引号对白——既不可能有正则台词，也不该有 LLM 台词；全部清空防幻觉（含历史脏数据）
          if (segment.dialogueDetails.length) {
            cleanedNoDialogue.push(segment.title || segment.id);
            segment.dialogueDetails = [];
            segment.dialogueLines = [];
          }
          segment.dialogueLLMAttributed = true;
          return false;
        }
        if (segment.dialogueLLMAttributed === true) return false;
        const before = segment.dialogueDetails.length;
        segment.dialogueDetails = segment.dialogueDetails.filter(
          (item) => !NARRATION_GARBAGE_RE.test(String(item.text || "").trim()),
        );
        cleanedGarbage += before - segment.dialogueDetails.length;
        segment.dialogueLines = segment.dialogueDetails.map((item) => formatDialogueLine(item));
        return segment.dialogueDetails.length > 0;
      });
    if (cleanedNoDialogue.length) {
      this.addEvent(
        job,
        "dialogue_attribution",
        `清除 ${cleanedNoDialogue.length} 个无对白分段的幻觉台词（原文不含任何引号对白）：${cleanedNoDialogue.slice(0, 5).map((t) => `「${t}」`).join("、")}${cleanedNoDialogue.length > 5 ? " 等" : ""}`,
      );
    }
    if (cleanedGarbage) {
      this.addEvent(job, "dialogue_attribution", `预过滤剔除叙述性伪台词 ${cleanedGarbage} 句（如「一个声音。」）`);
    }
    const pending = candidates;
    if (!pending.length) return;
    const BATCH_SIZE = 8;
    const voiceLabels = [];
    let attributedCount = 0;
    let droppedCount = 0;
    let hallucinationCount = 0;
    let voiceoverCount = 0;
    let innerCount = 0;
    let failedBatches = 0;
    let scriptRestored = 0;
    this.addEvent(
      job,
      "dialogue_attribution",
      `台词归属 LLM 整体校验开始：${pending.length} 个分段含台词，人物名单 [${castNames.join("、") || "未提取"}]`,
    );
    for (let offset = 0; offset < pending.length; offset += BATCH_SIZE) {
      if (signal?.aborted || (!ignoreCancelled && job.cancelled)) return;
      const batch = pending.slice(offset, offset + BATCH_SIZE);
      const system = [
        "你是小说改编流水线的台词归属校验员。输入是分段的小说原文和正则初步识别的台词列表，你要结合上下文输出每一段最终确认的台词归属。只输出 JSON。",
        "规则：",
        "1. speaker 优先使用「全片人物名单」中的角色名；名单只含真实出场人物，声音标签不算人物。正则识别出的名字可以确认或纠正（例如把动作尾巴误当成名字的改回正确角色）。",
        "2. 说话人刻意隐藏的神秘声音/电话/广播/记忆闪回，以及「没有实体」的存在（只有声音、AI、幻象、已死之人、脑内入侵者这类不占画面空间的说话者）：给它一个固定的描述性声音标签，如「神秘声音」「诈骗电话男声」「广播女声」「隔壁传来的男声」。同一个未知声音在多段出现时必须使用完全相同的标签。**但描述性标签只给「名单里根本没有名字」的说话者**：全片人物名单里已经有的名字（例如名单里的某个具体角色名）必须原样照用，绝不允许把一个有名字的角色改写成「神秘声音」这类通用标签——那会把它拆成两个角色、两套声线。",
        "3. 禁止用代词或脏短语当 speaker：他/她/它/祂/我/你/一个/那声音/某人/对方 都不行；实在无法判断且无固定声音线索时才留空字符串。",
        "4. mode 三分类（决定视频口型）：",
        "   - speech＝画面内角色开口说出（要口型动作）。",
        "   - inner＝心声/心理活动（原文「心里想」「心中默念」「暗想」等）：说话人在画面内但不出声，观众听见内心声音，嘴唇全程不动。",
        "   - off＝画外/无实体（电话另一端、广播、隔壁、未露面的隐藏者、只有声音的存在、回忆闪回的声音、信件朗读、旁白）：说话者不出现在画面里。",
        "   画面内角色说的一切——包括气音、压低声音、躲藏中低语、自言自语——都是 speech，声音大小与分类无关。若该段 characters 里列有此人，说明他在画面内：只允许 speech 或 inner，禁止 off。",
        "5. 引号里不是人说的话（落款签名、招牌、书名、编号）用 drop=true 剔除；纯叙述性短语（如「一个声音」「有人应了一声」）也不是台词，drop=true。喊人名字（如「沈观澜——」）是台词，不剔除。",
        "6. text 必须逐字来自 storyText 原文（去掉首尾引号），禁止改写、增删字、凭空编造。storyText 中不存在的内容绝对不允许出现在 lines 里。正则漏识别的台词必须补上（drop=false）；一句都不能漏。",
        "7. storyText 内没有任何引号对白时，lines 必须是空数组 []——宁可空，不可编。",
        "8. 输入里还给了 scriptLines：**编剧剧本**里属于本段的对白（已按原文逐字过滤）。**剧本的说话人与口型是定稿、是权威**——编剧在 A5 已经把「谁说的、口播/心声/画外」一次性定死，你必须原样沿用，不要自行改判（改判会打乱编剧定好的归属，还会把同一个角色拆成两个名字）。",
        "   - 只有当剧本的归属或口型与原文明显矛盾时（例如把明显的画外音安在画面内角色头上），才记一条 disputes 说明分歧与原文依据；lines 里仍按剧本写。",
        "   - 若本段原文有明显对白而 scriptLines 完全是空的 → 记一条 disputes（剧本漏了这场戏的台词），lines 由你按原文补。",
        "   - 剧本台词一律不得凭它添加原文没有的句子；lines 的每一句都必须逐字来自 storyText。",
        '9. 输出：{"voices":[...],"segments":[{"index":1,"lines":[{"text":"...","speaker":"...","mode":"speech|inner|off","drop":false}]}],"disputes":[{"segmentIndex":段号,"problem":"一句话说清分歧","scriptText":"剧本那句","sourceText":"原文依据"}]}。没有分歧时 disputes 给空数组 []。',
      ].join("\n");
      const payload = batch.map(({ segment, order }, i) => {
        const scene = scriptSceneForSegment(scriptScenes, segments, order);
        const storyNorm = normalizeForMatch(segment.storyText || "");
        // 只把"本段原文里能逐字对上"的剧本对白给模型：一个场次横跨多个分段，
        // 不过滤的话每段都会看到整场的台词，反而干扰归属判断。
        const scriptLines = (Array.isArray(scene?.beats) ? scene.beats : [])
          .filter((b) => b?.kind === "dialogue" && b.text && storyNorm.includes(normalizeForMatch(b.text)))
          .map((b) => ({ text: b.text, speaker: b.speaker || "", mode: b.mode || "speech" }));
        return {
          index: i + 1,
          segmentIndex: segment.index,
          characters: Array.isArray(segment.characters) ? segment.characters : [],
          storyText: segment.storyText || "",
          regexLines: segment.dialogueDetails.map((item) => ({
            text: item.text,
            speaker: item.speaker || "",
            voiceover: Boolean(item.voiceover),
          })),
          scriptLines,
        };
      });
      const user = [
        `全片人物名单：${castNames.join("、") || "（未提取，请从原文判断并保持一致）"}`,
        voiceLabels.length ? `已确立的声音标签（延续使用，勿改名）：${voiceLabels.join("、")}` : "已确立的声音标签：（暂无）",
        "",
        "分段列表：",
        JSON.stringify(payload, null, 1),
        "",
        "只输出 JSON。",
      ].join("\n");
      let raw = null;
      try {
        raw = await llm({ system, user, settings: job.settings, images: [], signal });
      } catch (error) {
        failedBatches += 1;
        this.addEvent(
          job,
          "warning",
          `台词归属校验第 ${offset / BATCH_SIZE + 1} 批失败（保留正则识别结果）：${error.message}`,
        );
        continue;
      }
      const rawSegments = Array.isArray(raw?.segments) ? raw.segments : [];
      if (!rawSegments.length) {
        failedBatches += 1;
        this.addEvent(job, "warning", `台词归属校验第 ${offset / BATCH_SIZE + 1} 批返回为空（保留正则识别结果）`);
        continue;
      }
      for (const voice of Array.isArray(raw.voices) ? raw.voices : []) {
        const label = voiceLabelOf(voice);
        if (label && !voiceLabels.includes(label)) voiceLabels.push(label);
      }
      // 模型报的剧本分歧（说话人/口型与剧本不一致、剧本漏了这场戏的台词等）
      for (const dispute of Array.isArray(raw?.disputes) ? raw.disputes : []) {
        const problem = String(dispute?.problem || "").trim();
        if (!problem) continue;
        const slot =
          batch.find((b) => b.order + 1 === Number(dispute?.segmentIndex)) ||
          batch[Number(dispute?.segmentIndex) - 1] ||
          null;
        scriptDisputes.push({
          stage: "A12 台词归属",
          segmentIndex: slot ? slot.order + 1 : undefined,
          problem,
          scriptText: String(dispute?.scriptText || "").slice(0, 200),
          sourceText: String(dispute?.sourceText || "").slice(0, 200),
        });
      }
      for (const entry of rawSegments) {
        const slot = batch[Number(entry.index) - 1];
        const lines = Array.isArray(entry.lines) ? entry.lines : null;
        if (!slot || !lines) continue;
        const storyNorm = normalizeForMatch(slot.segment.storyText || "");
        const kept = [];
        const seen = new Set();
        let droppedHere = 0;
        let hallucinatedHere = 0;
        for (const line of lines) {
          const text = String(line?.text || "").replace(/^[“"「『]|[”"」』]$/g, "").trim();
          if (!text || seen.has(text)) continue;
          seen.add(text);
          if (NARRATION_GARBAGE_RE.test(text)) {
            droppedHere += 1;
            droppedCount += 1;
            continue;
          }
          if (line.drop === true) {
            droppedHere += 1;
            droppedCount += 1;
            continue;
          }
          // 幻觉防护：台词正文必须逐字存在于该段原文，编造的一律丢弃
          if (!normalizeForMatch(text) || !storyNorm.includes(normalizeForMatch(text))) {
            hallucinatedHere += 1;
            continue;
          }
          const speaker = String(line.speaker || "").trim();
          const onScreen =
            speaker &&
            !isVoiceLabelName(speaker) &&
            (slot.segment.characters || []).some(
              (name) => String(name || "").trim() === speaker,
            );
          let mode = line.mode;
          if (mode !== "speech" && mode !== "inner" && mode !== "off") {
            mode = line.voiceover === true ? "off" : "speech";
          }
          if (isVoiceLabelName(speaker)) mode = "off";
          else if (onScreen && mode === "off") mode = "speech";
          const item = { text, speaker, mode, voiceover: mode !== "speech" };
          if (mode === "off") voiceoverCount += 1;
          if (mode === "inner") innerCount += 1;
          kept.push(item);
        }
        const originalTexts = slot.segment.dialogueDetails.map((item) => item.text);
        const llmCoversOriginal =
          kept.length > 0 ||
          originalTexts.every((text) => seen.has(text)) ||
          droppedHere > 0 ||
          hallucinatedHere > 0;
        if (!llmCoversOriginal) continue;
        // 归属以**剧本定稿**为准：剧本里有、原文又能逐字对上的那几句，一律沿用编剧定的
        // speaker/mode（模型只在剧本与原文矛盾时记 disputes，不自行重判）。
        const authoritative = applyScriptAuthority(kept, slot.scriptLines);
        scriptRestored += authoritative.restored;
        slot.segment.dialogueDetails = authoritative.lines;
        slot.segment.dialogueLines = authoritative.lines.map((item) => formatDialogueLine(item));
        slot.segment.dialogueLLMAttributed = true;
        attributedCount += 1;
        hallucinationCount += hallucinatedHere;
      }
      job.progress.detail = `台词归属校验 ${Math.min(offset + BATCH_SIZE, pending.length)}/${pending.length} 段`;
      this.addEvent(
        job,
        "dialogue_attribution",
        `台词归属校验进度：${Math.min(offset + BATCH_SIZE, pending.length)}/${pending.length} 段`,
      );
    }
    // 程序化核对（不依赖模型是否听话）：剧本的台词在**全篇原文**里逐字都找不到
    // → "编剧可能改写/编造了台词"的硬证据，必须报出来找编剧对质，不能悄悄丢掉。
    // 为什么拿全篇 job.story 而不是"该场次聚合原文"：场次↔分段的映射稍有偏移
    // （一个场次横跨多段、同一地点闪回后再出现），本来正确的剧本台词就会被误判成"编造"
    // ——实测这类假阳性极高（9 条里只有 1 条真错）。只有在整篇小说里都找不到，才可能是改写/编造；
    // 全篇找得到、只是不在该场次那几段里，属于切分/场次映射问题，不是编剧的错，不报。
    // 反向（原文有、剧本没写）交给模型按规则 8 报，程序侧不猜。
    if (scriptScenes.length && job.story) {
      const storyNorm = normalizeForMatch(job.story);
      const seenBeatTexts = new Set();
      for (const scene of scriptScenes) {
        for (const beat of Array.isArray(scene?.beats) ? scene.beats : []) {
          if (beat?.kind !== "dialogue" || !beat.text) continue;
          const beatNorm = normalizeForMatch(beat.text);
          if (!beatNorm || storyNorm.includes(beatNorm)) continue;
          // 同一句台词可能在剧本里重复出现，同一句只报一次
          if (seenBeatTexts.has(beatNorm)) continue;
          seenBeatTexts.add(beatNorm);
          scriptDisputes.push({
            stage: "A12 台词归属（程序化核对）",
            problem: `剧本写了全篇原文里找不到的台词（疑似编剧改写/编造）：「${String(beat.text).slice(0, 40)}」`,
            scriptText: String(beat.text).slice(0, 200),
            sourceText: "全篇原文里逐字找不到",
          });
        }
      }
    }
    // 写疑点前先过滤：编剧已裁定"剧本无误（source）"的疑点不再重报，
    // 否则每次重跑 A12 都会把同一批分歧再产出一遍，编剧一轮轮回"剧本已正确录入"，永远打转。
    const { kept: freshDisputes, skipped: skippedRuled } = filterRuledDisputes(scriptDisputes, job.disputeRulings);
    job.scriptDisputes = freshDisputes;
    if (skippedRuled) {
      this.addEvent(
        job,
        "dialogue_attribution",
        `跳过已由编剧裁定为剧本无误的疑点 ${skippedRuled} 处`,
      );
    }
    if (freshDisputes.length) {
      this.addEvent(
        job,
        "dialogue_attribution",
        `与剧本存在 ${freshDisputes.length} 处出入，已记为疑点，将交编剧商议（定不了再问导演）`,
      );
    }
    this.addEvent(
      job,
      "dialogue_attribution",
      `台词归属 LLM 整体校验完成：${attributedCount} 段已归属${scriptRestored ? `，按剧本定稿回填归属 ${scriptRestored} 处` : ""}${voiceLabels.length ? `，声音标签 [${voiceLabels.join("、")}]` : ""}${voiceoverCount ? `，画外音 ${voiceoverCount} 句` : ""}${innerCount ? `，心声 ${innerCount} 句` : ""}${droppedCount ? `，剔除非台词 ${droppedCount} 句` : ""}${hallucinationCount ? `，拦截编造台词 ${hallucinationCount} 句` : ""}${failedBatches ? `，${failedBatches} 批失败回退正则` : ""}`,
    );
  }
};
