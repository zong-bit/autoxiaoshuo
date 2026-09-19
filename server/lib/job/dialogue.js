// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
import { extractDialogueDelivery, extractDialogueDetails, extractDialogueLines, formatDialogueLine, isDialogueCandidate, splitUnits } from "../text.js";

export function cleanDialogueText(value) {
  const cleaned = String(value || "")
    .replace(/<d>|<\/d>/gi, "")
    .replace(/^\s*(?:zh|中|Z|H|]|[ABCD]机)[：:，,\s]*/i, "")
    .trim();
  return isDialogueCandidate(cleaned) ? cleaned : "";
}

export function countEffectiveDialogueChars(line, characterNames = []) {
  let value = String(line || "")
    .replace(/<d>|<\/d>/gi, "")
    .replace(/^\s*[（(]\s*(?:画外音|OS)\s*[)）]\s*/i, "")
    .replace(/^\s*(?:\[[a-z]{2}\]|zh|chinese|中文)\s*[：:，,\s]*/i, "")
    .trim();
  for (const name of characterNames) {
    const prefix = String(name || "").trim();
    if (prefix && value.startsWith(prefix)) {
      const rest = value.slice(prefix.length);
      const separator = rest.match(/^[：:、，\s]+/);
      if (separator) {
        value = rest.slice(separator[0].length);
        break;
      }
    }
  }
  const matched = value.match(/[\u4e00-\u9fffA-Za-z0-9]/g);
  return matched ? matched.length : 0;
}

export function dialogueBudgetLimit(durationSeconds) {
  const duration = Math.min(15, Math.max(4, Number(durationSeconds) || 10));
  return Math.min(40, Math.ceil(duration * 2.4));
}

export function dialogueBudgetIssue(segment, rawShots) {
  const duration = Math.min(15, Math.max(4, Number(segment.durationSeconds) || 10));
  const shots = Array.isArray(rawShots) ? rawShots : [];
  const dialogueLines = Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
    ? segment.dialogueLines
    : extractDialogueLines(segment.storyText || "");
  const seen = new Set();
  const lines = [];
  for (const line of [
    ...dialogueLines,
    ...shots.map((shot) => cleanDialogueText(shot.dialogue)),
  ]) {
    const normalized = stripVoiceoverMark(line).replace(/\s+/g, "");
    if (normalized && !seen.has(normalized)) {
      seen.add(normalized);
      lines.push(String(line));
    }
  }
  if (!lines.length) return null;
  const names = (Array.isArray(segment.characters) ? segment.characters : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  const total = lines.reduce((sum, line) => sum + countEffectiveDialogueChars(line, names), 0);
  if (!total) return null;
  const limit = dialogueBudgetLimit(duration);
  if (total > limit) {
    return `本段有效台词 ${total} 字，超过 ${duration} 秒预算上限 ${limit} 字，需要拆分`;
  }
  return null;
}

export function dialogueDeliveryIssue(segment, rawShots) {
  const deliveryMap = extractDialogueDelivery(segment.storyText || "");
  if (!deliveryMap.size) return null;
  const shots = Array.isArray(rawShots) ? rawShots : [];
  const shoutRe = /张大|大幅|放声|高声|大声|嘶吼|吼出|喊出最大|使出全身力气/;
  const issues = [];
  for (const [quote, terms] of deliveryMap) {
    const isSoft = terms.some((term) => !/放开音量/.test(term));
    if (!isSoft) continue;
    const core = quote.replace(/[——!！。.\s]/g, "");
    for (const shot of shots) {
      const dialogue = String(shot?.dialogue || "");
      const description = String(shot?.description || shot?.text || "");
      const combined = `${dialogue} ${description}`;
      const mentions = dialogue.includes(quote) || combined.includes(core);
      if (mentions && shoutRe.test(combined)) {
        issues.push(
          `台词「${quote.slice(0, 20)}」原文标注为${terms.join("、")}，但镜头描述用了喊/吼/张大嘴等强音量写法，请按原文音色改写（小口型、气声、喉咙紧绷等）`,
        );
        break;
      }
    }
  }
  if (!issues.length) return null;
  return issues.join("；");
}

const VOICE_LABEL_NAME_RE = /画外音|未具名|声音|男声|女声|童声|旁白|电话|广播|口信/;

export function isVoiceLabelName(name) {
  const value = String(name || "").trim();
  if (!value) return true;
  if (value === "旁白" || value === "画外音" || value === "旁人" || value === "路人") return true;
  return VOICE_LABEL_NAME_RE.test(value);
}

export function collectCastNames(segments) {
  const names = new Set();
  for (const segment of segments || []) {
    for (const name of Array.isArray(segment?.characters) ? segment.characters : []) {
      const value = String(name || "").trim();
      if (value && !isVoiceLabelName(value)) names.add(value);
    }
  }
  return [...names];
}

// 泛指群像/台词碎片误入的"人物名"：无法对应任何角色参考图，不参与位置图绑定与参考图选择。
// 如「环境中一名安保男子粗声骂」「几个拾荒者」「众安保」。具名角色（安保头子/磨刀人A）不受影响。
export function isGenericCharacterName(name) {
  const clean = String(name || "").trim();
  if (!clean) return true;
  if (/^[一两二三四五六七八九十百\d]+\s*[个名]/.test(clean)) return true;
  if (/^[几多][名个]/.test(clean)) return true;
  if (/^众/.test(clean)) return true;
  if (/们$/.test(clean)) return true;
  if (/(粗声|低声|高声|厉声|笑着|骂|喊道|说道)/.test(clean)) return true;
  return false;
}

// 说话人标签 → 注册表里的正名。
// 实测事故：原文写「那声音说」，兜底正则把说话人写成「神秘声音」；而全片只有观澜一个
// "无实体（仅声音）"角色 —— A7 因为「神秘声音」既不在人物名单、也没有音色资产，直接停拍整条流水线。
// 判定顺序：①精确命中角色名字 ②命中别名/去掉括号补充（含"自称/化名"前缀）后的规范名
// ③是描述性声音标签（神秘声音/广播女声/电话男声…）且全片只有一个无实体角色 → 就是那个角色。
const VOICE_LABEL_HINT_RE = /(声音|男声|女声|嗓音|旁白|广播|电话|录音|耳语)/;
export function resolveSpeakerName(job, speaker) {
  const raw = String(speaker || "").trim();
  if (!raw) return "";
  const chars = Array.isArray(job?.registries?.characterRegistry?.characters)
    ? job.registries.characterRegistry.characters
    : [];
  const names = chars.map((c) => String(c?.name || "").trim()).filter(Boolean);
  if (!names.length) return raw;
  if (names.includes(raw)) return raw;
  const bare = (v) =>
    String(v || "")
      .replace(/[（(][^）)]*[）)]/g, "")
      .replace(/^(自称|化名|本名|又名|原名)/, "")
      .trim();
  const aliasTo = new Map();
  const put = (from, to) => {
    const f = bare(from);
    const t = bare(to);
    if (f && t && f !== t && !aliasTo.has(f)) aliasTo.set(f, t);
  };
  for (const c of chars) for (const a of Array.isArray(c?.aliases) ? c.aliases : []) put(a, c?.name);
  for (const c of Array.isArray(job?.cast) ? job.cast : []) for (const a of Array.isArray(c?.aliases) ? c.aliases : []) put(a, c?.name);
  for (const n of names) aliasTo.delete(bare(n));
  const canon = (v) => aliasTo.get(bare(v)) || bare(v);
  const target = canon(raw);
  const hit = names.find((n) => canon(n) === target);
  if (hit) return hit;
  const voiceOnly = chars.filter((c) => c?.voiceOnly === true).map((c) => String(c?.name || "").trim()).filter(Boolean);
  if (voiceOnly.length === 1 && VOICE_LABEL_HINT_RE.test(raw)) return voiceOnly[0];
  return raw;
}

export function resolveSegmentCharacters(segment, castNames) {
  const declared = (Array.isArray(segment?.characters) ? segment.characters : [])
    .map((name) => String(name || "").trim())
    // 非实体说话者（神秘声音/广播/电话/旁白等纯声音标签）不占画面空间，不得进位置图人物表：
    // 它们没有角色参考图，混入 declaredCharacters 会触发"链首人物无参考图"误降级与假人工确认门。
    .filter((name) => name && !isGenericCharacterName(name) && !isVoiceLabelName(name));
  const shots = Array.isArray(segment?.shots) ? segment.shots : [];
  const text = [
    segment?.storyText || "",
    ...shots.map((shot) => `${shot.action || ""} ${shot.performance || ""} ${shot.dialogue || ""}`),
  ].join("\n");
  const positionedNames = new Set(
    (Array.isArray(segment?.characterPositions) ? segment.characterPositions : [])
      .map((item) => String(item?.name || "").trim())
      .filter(Boolean),
  );
  const dialogueDetails = Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : [];
  const notVoiceOnly = (name) => {
    const clean = String(name || "").trim();
    if (!clean || positionedNames.has(clean)) return true;
    const lines = dialogueDetails.filter((line) => line && String(line.speaker || "").trim() === clean);
    return !(lines.length > 0 && lines.every((line) => line.voiceover === true || line.mode === "off"));
  };
  const textMentions = castNames
    .filter((name) => name && text.includes(name) && notVoiceOnly(name))
    .sort((a, b) => text.indexOf(a) - text.indexOf(b));
  if (!declared.length) return textMentions;
  const kept = declared.filter((name) => textMentions.includes(name));
  const merged = [...kept, ...textMentions.filter((name) => !kept.includes(name))];
  return merged.length ? merged : declared.filter(notVoiceOnly);
}

export function foreignCharacterName(image, castNames, segmentCharacters) {
  if (!image || image.kind !== "character") return null;
  const label = String(image.label || "").trim();
  if (!label) return null;
  const matched = castNames.filter((name) => name && label.includes(name));
  if (!matched.length) return null;
  return matched.some((name) => segmentCharacters.includes(name)) ? null : matched[0];
}

export function normalizeCharacterPositions(rawPositions) {
  if (!Array.isArray(rawPositions)) return [];
  return rawPositions
    .map((item) => ({
      name: String(item.name || "人物"),
      position: String(item.position || ""),
      state: String(item.state || item.pose || ""),
    }))
    .filter((item) => item.name || item.position || item.state);
}

export function normalizeStateChanges(rawChanges) {
  if (!Array.isArray(rawChanges)) return [];
  return rawChanges
    .map((item) => ({
      character: String(item.character || item.name || "人物"),
      from: String(item.from || item.startState || ""),
      to: String(item.to || item.endState || ""),
      action: String(item.action || ""),
    }))
    .filter((item) => item.character && (item.from || item.to || item.action));
}

export function stripVoiceoverMark(text) {
  return String(text || "").replace(/^（画外音）/, "").trim();
}

export function dialogueFieldsFor(storyText, castNames) {
  const details = extractDialogueDetails(storyText, castNames);
  return {
    dialogueDetails: details,
    dialogueLines: details.map((item) => formatDialogueLine(item)),
  };
}

export function syncDialogueFields(segment, castNames) {
  if (!segment || typeof segment !== "object") return segment;
  if (segment.dialogueManual === true && Array.isArray(segment.dialogueDetails)) {
    return {
      ...segment,
      dialogueLines: segment.dialogueDetails
        .map((item) => formatDialogueLine(item))
        .filter(Boolean),
    };
  }
  return {
    ...segment,
    ...dialogueFieldsFor(segment.storyText || "", castNames),
  };
}

export function segmentUnitCount(segment) {
  if (!segment) return 0;
  const start = Number(segment.startUnit);
  const end = Number(segment.endUnit);
  if (Number.isFinite(start) && Number.isFinite(end) && end >= start) return end - start + 1;
  return splitUnits(segment.storyText || "").length;
}

export function normalizeDialogueText(value) {
  return String(value || "")
    .replace(/[\s“”"「『」』<d>/]/g, "")
    .replace(/[，。！？…；]/g, "");
}

export function ensureVoiceoverMarks(storyText, shots, dialogueLines, dialogueDetails) {
  const sourceLines = extractDialogueLines(String(storyText || ""));
  const voPlainTexts = sourceLines
    .filter((line) => line.startsWith("（画外音）"))
    .map((line) => stripVoiceoverMark(line));
  const innerPlainTexts = sourceLines
    .filter((line) => line.startsWith("（心声）"))
    .map((line) => stripVoiceoverMark(line));
  if (!voPlainTexts.length && !innerPlainTexts.length)
    return { shots, dialogueLines, dialogueDetails };
  const matchVo = (text, list) => {
    const plain = stripVoiceoverMark(text);
    if (!plain || text.startsWith("（画外音）")) return false;
    return list.some((vo) => normalizeDialogueText(vo) === normalizeDialogueText(plain));
  };
  const patchedShots = Array.isArray(shots)
    ? shots.map((shot) => {
        if (matchVo(shot.dialogue, voPlainTexts))
          return { ...shot, dialogue: `（画外音）${stripVoiceoverMark(shot.dialogue)}` };
        if (matchVo(shot.dialogue, innerPlainTexts))
          return { ...shot, dialogue: `（心声）${stripVoiceoverMark(shot.dialogue)}` };
        return shot;
      })
    : shots;
  const patchedLines = Array.isArray(dialogueLines)
    ? dialogueLines.map((line) => {
        if (matchVo(line, voPlainTexts)) return `（画外音）${stripVoiceoverMark(line)}`;
        if (matchVo(line, innerPlainTexts)) return `（心声）${stripVoiceoverMark(line)}`;
        return line;
      })
    : dialogueLines;
  const patchedDetails = Array.isArray(dialogueDetails)
    ? dialogueDetails.map((item) => {
        if (!item) return item;
        if (item.mode === "inner" || item.mode === "off") return item;
        if (matchVo(item.text, innerPlainTexts))
          return { ...item, mode: "inner", voiceover: true };
        if (matchVo(item.text, voPlainTexts))
          return { ...item, mode: "off", voiceover: true };
        return item;
      })
    : dialogueDetails;
  return { shots: patchedShots, dialogueLines: patchedLines, dialogueDetails: patchedDetails };
}

export function shortLabelText(text, max = 16) {
  const clean = String(text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}
