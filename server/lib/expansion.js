import {
  splitUnits,
  extractUnits,
  extractDialogueDetails,
  extractDialogueLines,
  formatDialogueLine,
  isDialogueCandidate,
  pickCharacterImage,
} from "./text.js";
import { chatJson, chatJsonLogic } from "./llm.js";

function shortLabel(text, max = 12) {
  const clean = (text || "").replace(/\s+/g, " ").trim();
  return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  const runners = [];
  const count = Math.max(1, Math.min(limit || 1, items.length));
  for (let i = 0; i < count; i += 1) {
    runners.push(
      (async () => {
        while (cursor < items.length) {
          const index = cursor;
          cursor += 1;
          results[index] = await worker(items[index], index);
        }
      })(),
    );
  }
  await Promise.all(runners);
  return results;
}

function canSplitByUnits(segment) {
  if (Number(segment.startUnit) && Number(segment.endUnit) && Number(segment.endUnit) > Number(segment.startUnit)) {
    return true;
  }
  return splitUnits(segment.storyText || "").length > 1;
}

export function splitSegmentIntoParts(segment, story, partCount) {
  const units = splitUnits(story);
  const count = Math.max(2, Number(partCount) || 2);
  let start = 0;
  let end = 0;
  let localUnits = [];
  if (Number(segment.startUnit) && Number(segment.endUnit) && Number(segment.endUnit) > Number(segment.startUnit)) {
    start = Number(segment.startUnit);
    end = Number(segment.endUnit);
  } else {
    localUnits = splitUnits(segment.storyText || "");
    if (localUnits.length < count) return [];
    start = 1;
    end = localUnits.length;
  }
  const total = end - start + 1;
  if (total < count) return [];
  const base = Math.floor(total / count);
  const remainder = total % count;
  const sizes = [];
  for (let i = 0; i < count; i += 1) {
    sizes.push(base + (i < remainder ? 1 : 0));
  }
  const parts = [];
  let offset = 0;
  for (let i = 0; i < count; i += 1) {
    const partStart = start + offset;
    const partEnd = partStart + sizes[i] - 1;
    offset += sizes[i];
    const partText = localUnits.length
      ? extractUnits(localUnits, partStart, partEnd)
      : extractUnits(units, partStart, partEnd);
    if (!partText.trim()) continue;
    parts.push({
      ...segment,
      id: `${segment.id}-p${i + 1}`,
      parentId: segment.id,
      title: `${segment.title || "片段"} ${i + 1}/${count}`,
      summary: shortLabel(partText, 54),
      storyText: partText,
      newScene: i === 0 ? Boolean(segment.newScene) : false,
      startUnit: localUnits.length ? undefined : partStart,
      endUnit: localUnits.length ? undefined : partEnd,
      expandedText: null,
      directorNotes: null,
      fitCheck: null,
      shots: [],
      characterPositions: [],
      endingPositions: [],
      stateChanges: [],
      nextStateSummary: "",
      tailFramePrediction: "",
      imageIds: [],
      imageUsage: {},
      imagePrompts: [],
      needsReenrich: true,
    });
  }
  // 台词按各自 partText 重新提取，禁止继承父段完整台词表——否则每个子段都会把同一批台词念一遍
  const castList = Array.isArray(segment.characters)
    ? segment.characters.map((name) => String(name || "").trim()).filter(Boolean)
    : [];
  const manualAll =
    segment.dialogueManual === true && Array.isArray(segment.dialogueDetails)
      ? segment.dialogueDetails
      : null;
  const normText = (value) => String(value || "").replace(/[\s“”「」『』"''，。！？；：、（）\-—…·]/g, "");
  const assigned = manualAll ? new Array(parts.length).fill(null).map(() => []) : null;
  const leftovers = [];
  if (manualAll) {
    // 人工/剧本台词按内容匹配落到包含它的子段（剧本台词随原文走）；匹配不上的再按比例分配
    for (const item of manualAll) {
      const key = normText(item.text);
      const hitIndex = key
        ? parts.findIndex((part) => normText(part.storyText).includes(key))
        : -1;
      if (hitIndex >= 0) assigned[hitIndex].push(item);
      else leftovers.push(item);
    }
    if (leftovers.length) {
      parts.forEach((_, i) => {
        const startIdx = Math.floor((i * leftovers.length) / parts.length);
        const endIdx = Math.floor(((i + 1) * leftovers.length) / parts.length);
        assigned[i].push(...leftovers.slice(startIdx, endIdx));
      });
    }
  }
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (manualAll) {
      const slice = assigned[i];
      part.dialogueDetails = slice;
      part.dialogueLines = slice.map((item) => formatDialogueLine(item)).filter(Boolean);
      part.dialogueManual = slice.length > 0;
      part.dialogueLLMAttributed = true;
    } else {
      const details = extractDialogueDetails(part.storyText, castList);
      part.dialogueDetails = details;
      part.dialogueLines = details.map((item) => formatDialogueLine(item)).filter(Boolean);
      part.dialogueManual = false;
      part.dialogueLLMAttributed = false;
    }
  }
  return parts;
}

function demoFitCheck(segment, duration) {
  const units = splitUnits(segment.storyText || segment.summary || "");
  const textLength = (segment.storyText || segment.summary || "").length;
  const effective = Number(segment.durationSeconds || duration || 10);
  const fits = units.length <= 3 && textLength <= 120;
  return {
    fits,
    estimatedSeconds: effective,
    reason: fits
      ? `内容量适合 ${effective} 秒自然呈现`
      : `本段包含 ${units.length} 个句子、约 ${textLength} 字，超过 ${effective} 秒能自然呈现的容量，需要拆分`,
    contentType: segment.contentType || "动作",
  };
}

function normalizeSimilarityText(text) {
  return String(text || "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]/gu, "");
}

function textSimilarity(left, right) {
  const a = normalizeSimilarityText(left);
  const b = normalizeSimilarityText(right);
  if (!a || !b) return 0;
  const gramsA = new Set();
  const gramsB = new Set();
  for (let i = 0; i < a.length - 1; i += 1) gramsA.add(a.slice(i, i + 2));
  for (let i = 0; i < b.length - 1; i += 1) gramsB.add(b.slice(i, i + 2));
  let intersection = 0;
  for (const gram of gramsA) if (gramsB.has(gram)) intersection += 1;
  const union = gramsA.size + gramsB.size - intersection;
  return union ? intersection / union : 0;
}

function markDuplicateSegments(segments) {
  const result = [];
  for (const segment of segments) {
    let duplicateOf = null;
    let similarity = 0;
    const previous = result[result.length - 1];
    if (previous) {
      similarity = textSimilarity(previous.storyText, segment.storyText);
      if (similarity >= 0.72) duplicateOf = previous.id;
    }
    result.push({
      ...segment,
      fitCheck: {
        ...(segment.fitCheck || {}),
        duplicate: Boolean(duplicateOf),
        duplicateOf,
        duplicateSimilarity: Math.round(similarity * 100),
      },
    });
  }
  return result;
}

function contentFitIssue(segment) {
  const shots = Array.isArray(segment.shots) ? segment.shots : [];
  const dialogueLines = [
    ...extractDialogueLines(segment.storyText || ""),
    ...shots.map((shot) => String(shot.dialogue || "").replace(/\s+/g, "")),
  ].filter(Boolean);
  const dialogueCount = new Set(dialogueLines.map((line) => String(line).replace(/\s+/g, "")))
    .size;
  const actionCount = new Set(
    shots.map((shot) => String(shot.action || "").replace(/\s+/g, "")).filter(Boolean),
  ).size;
  const contentType = segment.contentType || "动作";
  if (contentType === "台词" && dialogueCount > 2) {
    return `本段为台词段，包含 ${dialogueCount} 句台词，超过单段容量（最多 1 句核心台词或 2 句极短对白）`;
  }
  if (contentType === "动作" && actionCount > 2) {
    return `本段为动作段，包含 ${actionCount} 个动作节拍/机位，超过单段容量（最多 1—2 个有效动作）`;
  }
  if (contentType === "台词+动作" && (dialogueCount > 2 || actionCount > 2)) {
    return `本段为台词+动作，包含 ${dialogueCount} 句台词、${actionCount} 个动作节拍/机位，超过单段容量`;
  }
  return null;
}

export function checkReferenceImages(segment, imageList) {
  const issues = [];
  const imageIds = new Set(Array.isArray(segment.imageIds) ? segment.imageIds : []);
  const imageUsage = { ...(segment.imageUsage || {}) };
  const dialogueDetails = Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails : [];
  const positionedNames = new Set(
    (Array.isArray(segment.characterPositions) ? segment.characterPositions : [])
      .map((item) => String(item?.name || "").trim())
      .filter(Boolean),
  );
  const isVoiceOnlyHere = (name) => {
    if (positionedNames.has(name)) return false;
    const lines = dialogueDetails.filter(
      (line) => line && (String(line.speaker || "").trim() === name || String(line.speaker || "").trim().startsWith(name)),
    );
    return lines.length > 0 && lines.every((line) => line.voiceover === true || line.mode === "off");
  };
  const notRealCharacter = (name) =>
    /^[一两二三四五六七八九十百\d]+\s*个/.test(name) ||
    /^众/.test(name) ||
    /^[几多][名个]/.test(name) ||
    /们$/.test(name) ||
    /^(女主|女一|女1|男主|男一|男1|主角|主人公|女主公|旁白|画外音)$/.test(name);
  const imagePrompts = (Array.isArray(segment.imagePrompts)
    ? [...segment.imagePrompts]
    : []
  ).filter(
    (prompt) =>
      !(
        prompt.type === "character" &&
        prompt.needsGeneration !== false &&
        (isVoiceOnlyHere(String(prompt.name || "").trim()) || notRealCharacter(String(prompt.name || "").trim()))
      ),
  );
  const sceneImages = imageList.filter((image) => image.kind === "scene");
  const sceneText = String(segment.scene || "").toLowerCase();
  const matchedScene =
    sceneImages.find((image) => {
      const label = String(image.label || "").toLowerCase();
      return (
        (label && sceneText.includes(label)) ||
        (label && label.includes(sceneText)) ||
        (sceneText.includes("客厅") && label.includes("客厅"))
      );
    }) || sceneImages[0];
  if (matchedScene && !imageIds.has(matchedScene.id)) {
    issues.push(`缺少场景参考图：${matchedScene.label || "场景"}`);
    imageIds.add(matchedScene.id);
    imageUsage[matchedScene.id] = `场景参考：${segment.scene || matchedScene.label || "当前场景"}`;
  }
  const characterImages = imageList.filter((image) => image.kind === "character");
  for (const name of Array.isArray(segment.characters) ? segment.characters : []) {
    if (isVoiceOnlyHere(name) || notRealCharacter(name)) {
      continue;
    }
    const matchedCharacter = pickCharacterImage(
      characterImages,
      name,
      `${segment.storyText || ""} ${segment.globalNotes || ""}`,
    );
    if (matchedCharacter) {
      if (!imageIds.has(matchedCharacter.id)) {
        issues.push(`缺少角色参考图：${name}`);
        imageIds.add(matchedCharacter.id);
        imageUsage[matchedCharacter.id] = `角色参考：${name}`;
      }
      continue;
    }
    const hasPrompt = imagePrompts.some(
      (prompt) => prompt.type === "character" && prompt.name === name,
    );
    if (!hasPrompt) {
      issues.push(`缺少角色设定图：${name}（需要生成）`);
      imagePrompts.push({
        type: "character",
        name,
        needsGeneration: true,
        reason: "分段角色没有对应参考图，需要角色工作流生成",
        prompt: `${name}正面/侧面/背面多角度角色设定图，面部、发型、服装、身材比例、表情、光线清晰，16:9 写实风格，适合作为视频参考图。`,
      });
    }
  }
  return {
    ok: issues.length === 0,
    issues,
    imageIds: [...imageIds],
    imageUsage,
    imagePrompts,
  };
}

function buildFitSystem(duration) {
  return `你是视频时长容量检测员。你的任务只判断一个片段能否在 ${duration} 秒内自然完成，不做扩写、不重写剧情、不生成拍摄提示词。

规则：
1. 文戏：${duration} 秒最多 2 句短对白，3 句以上就判超时；不要因为机位切点多就判超时。
2. 武戏：${duration} 秒最多 2 个连续动作因果，写清起手、接触、受力、结果；3 个以上独立动作节拍就判超时。
3. 台词+动作：最多 2 句短对白加 2 个动作节拍；超过任意一个就判超时。
4. 如果 contentType 标了“台词”或“台词+动作”，但片段原文里没有对白，就在 contentType 中改为“动作”，并按动作判断容量；这不算容量不通过，不要编造台词。
5. 如果片段带 timeSkip，表示压缩的时间流逝片段，按快进/淡入淡出/蒙太奇的 ${duration} 秒表现判断，不要按真实时长展开。
6. 如果片段带 shots，按一条视频内部切镜判断；切镜本身不增加容量，真正看的是台词句数、动作因果数和情绪变化数。
7. 需要 3 个以上节拍、3 句以上对白、复杂动作因果、多个连续事件时，fits=false，estimatedSeconds 给出合理估计。
8. 传送门、角色入场、道具变化等事件优先作为一个完整事件整体判断；切镜本身不增加容量，不要因为一个事件切了多个机位就拆成很多段。
8. 逻辑检查：人物相对朝向、接触关系、视线目标必须自洽。不能“面对面”又“看背影”，不能结尾姿势/朝向与开头不同却没有过渡动作，不能侧身对着镜头说话而说话对象在身后。发现问题时 fits=false，reason 写清具体逻辑问题。

只输出 JSON：
{
  "fits": true,
  "estimatedSeconds": 8,
  "reason": "一句话说明判断依据",
  "contentType": "动作|台词|台词+动作"
}
不要输出解释、Markdown 或扩写内容。`;
}

function buildFitUser({ segment, duration }) {
  const shotsText = Array.isArray(segment.shots) && segment.shots.length
    ? segment.shots
        .map((shot) => `- ${shot.startTime || "00:00"}—${shot.endTime || ""} ${shot.camera || "机位"}：${shot.cameraDesc || ""}${shot.performance ? `，表演：${shot.performance}` : ""}${shot.dialogue ? `，台词：${shot.dialogue}` : ""}${shot.action ? `，动作：${shot.action}` : ""}`)
        .join("\n")
    : `- ${segment.startTime || "00:00"}—${segment.endTime || `${segment.durationSeconds || duration || 8}秒`} ${segment.camera || "主视角"}`;
  const positions = Array.isArray(segment.characterPositions) && segment.characterPositions.length
    ? segment.characterPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const endingPositions = Array.isArray(segment.endingPositions) && segment.endingPositions.length
    ? segment.endingPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const stateChanges = Array.isArray(segment.stateChanges) && segment.stateChanges.length
    ? segment.stateChanges
        .map((item) => `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${item.action ? `，动作：${item.action}` : ""}`)
        .join("\n")
    : "- 无";
  const dialogueLines = extractDialogueLines(segment.storyText || "");
  return `请判断下面这个片段能否在 ${segment.durationSeconds || duration || 8} 秒内自然完成，只输出 JSON。

片段信息：
- 标题：${segment.title || "未命名"}
- 模式：${segment.mode || "文戏"}
- 内容类型：${segment.contentType || "动作"}
- 场景：${segment.scene || "未指定"}
- 时间：${segment.startTime || "00:00"} — ${segment.endTime || `${segment.durationSeconds || duration || 8}秒`}

机位时间线：
${shotsText}

人物站位：
${positions}

结束状态：
${endingPositions}

位移 / 姿势变化：
${stateChanges}

尾帧预描写：
${segment.tailFramePrediction || "- 未提供"}

传给下一段的状态：
${segment.nextStateSummary || "- 未提供"}

时间跳跃：
${segment.timeSkip
  ? `- 类型：${segment.timeSkip.kind || "fast-forward"}，时长：${segment.timeSkip.durationText || "未注明"}${segment.timeSkip.note ? `，说明：${segment.timeSkip.note}` : ""}`
  : "- 无"}

片段原文：
${segment.storyText || ""}

已识别的台词：
${dialogueLines.length ? dialogueLines.map((line) => `- ${line}`).join("\n") : "- 无"}

只输出 JSON。`;
}

async function checkFit({ segment, settings, demoMode, duration, signal }) {
  if (demoMode) return demoFitCheck(segment, duration);
  const raw = await chatJson({
    system: buildFitSystem(Number(segment.durationSeconds || duration || 10)),
    user: buildFitUser({ segment, duration }),
    settings,
    signal,
  });
  const contentType = ["台词", "动作", "台词+动作"].includes(raw.contentType)
    ? raw.contentType
    : segment.contentType;
  const dialogueLines = extractDialogueLines(segment.storyText || "");
  const fixedContentType =
    dialogueLines.length && (contentType === "动作" || contentType === "台词")
      ? segment.contentType === "台词+动作"
        ? "台词+动作"
        : "台词"
      : dialogueLines.length
        ? contentType
        : contentType;
  return {
    fits: raw.fits !== false,
    estimatedSeconds: Number(raw.estimatedSeconds || segment.durationSeconds || duration || 10),
    reason: String(raw.reason || ""),
    contentType: fixedContentType,
  };
}

async function checkDialogueValidity({ segment, settings, demoMode, signal }) {
  if (demoMode) {
    return {
      valid: true,
      issues: "",
      dialogueLines: segment.dialogueLines || [],
      contentType: segment.contentType,
    };
  }
  const currentDialogue = Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
    ? segment.dialogueLines.map((line) => `- ${line}`).join("\n")
    : "- 无";
  const shotDialogue = Array.isArray(segment.shots) && segment.shots.length
    ? segment.shots
        .map((shot) => `- ${shot.camera || ""}：${shot.dialogue || ""}`)
        .filter((line) => line.includes("："))
        .join("\n")
    : "- 无";
  const system = `你是台词合理性检测员。只检查一个片段的台词识别是否正确，不做扩写、不生成 H3。

规则：
1. 检查当前 dialogueLines 里有没有被误判成台词的内容，例如导演指令、机位切换说明、表演提示、动作描述、标题。
2. 检查片段原文里有没有明显台词被漏掉，例如带引号的话、说话人加冒号后的话、<d>标签内容。
3. 只输出 JSON：
{
  "valid": true,
  "issues": "没有问题，或列出误判/遗漏",
  "dialogueLines": ["只保留真正台词，按原文顺序"],
  "contentType": "台词|动作|台词+动作"
}
不要输出解释。`;
  const user = `片段原文：
${segment.storyText || ""}

当前已识别台词：
${currentDialogue}

当前机位台词：
${shotDialogue}

请判断哪些不是台词、哪些台词漏了，输出 JSON。`;
  const raw = await chatJsonLogic({
    system,
    user,
    settings,
    signal,
  });
  return {
    valid: raw.valid !== false,
    issues: String(raw.issues || ""),
    dialogueLines: Array.isArray(raw.dialogueLines)
      ? raw.dialogueLines
          .map((line) => String(line || "").trim())
          .filter(isDialogueCandidate)
      : segment.dialogueLines || [],
    contentType: ["台词", "动作", "台词+动作"].includes(raw.contentType)
      ? raw.contentType
      : segment.contentType,
  };
}

async function fitOne({ segment, story, settings, demoMode, duration, imageList = [], signal }) {
  const referenceCheck = checkReferenceImages(segment, imageList);
  segment.imageIds = referenceCheck.imageIds;
  segment.imageUsage = referenceCheck.imageUsage;
  segment.imagePrompts = referenceCheck.imagePrompts;
  // 台词已走过提取/归属/人工校准管线的段，不再用 LLM 复检台词——省一半调用，且避免覆盖校准结果
  const dialogueSettled =
    segment.dialogueManual === true ||
    (segment.dialogueLLMAttributed === true &&
      Array.isArray(segment.dialogueDetails) &&
      segment.dialogueDetails.length > 0);
  if (!demoMode && !dialogueSettled) {
    try {
      const dialogueCheck = await checkDialogueValidity({ segment, settings, demoMode, signal });
      segment.dialogueLines = dialogueCheck.dialogueLines;
      segment.contentType = dialogueCheck.contentType || segment.contentType;
    } catch {
      // Keep current dialogue data if the validity check fails.
    }
  }
  const fit = await checkFit({ segment, settings, demoMode, duration, signal });
  return {
    ...segment,
    expandedText: "",
    directorNotes: segment.directorNotes || "",
    fitCheck: {
      fits: Boolean(fit.fits),
      estimatedSeconds: fit.estimatedSeconds,
      reason: fit.reason,
    },
    contentType: fit.contentType || segment.contentType,
  };
}

async function fitAndSplitSegment({
  segment,
  story,
  settings,
  demoMode,
  duration,
  onProgress,
  imageList = [],
  signal,
}) {
  const base = await fitOne({
    segment,
    story,
    settings,
    demoMode,
    duration,
    imageList,
    signal,
  });
  if (base.fitCheck.fits || !canSplitByUnits(segment)) {
    return [base];
  }

  const parts2 = splitSegmentIntoParts(segment, story, 2);
  if (parts2.length >= 2) {
    onProgress?.(`${segment.title} 超过时长容量，拆成 2 段后重新检测`);
    const fitted2 = [];
    let allFit2 = true;
    for (const part of parts2) {
      const fitted = await fitOne({
        segment: part,
        story,
        settings,
        demoMode,
        duration,
        imageList,
        signal,
      });
      fitted2.push(fitted);
      if (!fitted.fitCheck.fits) allFit2 = false;
    }
    if (allFit2) return fitted2;
  }

  const parts3 = splitSegmentIntoParts(segment, story, 3);
  if (parts3.length >= 3) {
    onProgress?.(`${segment.title} 拆成 2 段后仍有超时，拆成 3 段重新检测`);
    const fitted3 = [];
    for (const part of parts3) {
      fitted3.push(
        await fitOne({
          segment: part,
          story,
          settings,
          demoMode,
          duration,
          imageList,
          signal,
        }),
      );
    }
    if (fitted3.every((part) => part.fitCheck.fits)) return fitted3;

    const parts4 = splitSegmentIntoParts(segment, story, 4);
    if (parts4.length >= 4) {
      onProgress?.(`${segment.title} 拆成 3 段后仍有超时，拆成 4 段重新检测`);
      const fitted4 = [];
      for (const part of parts4) {
      fitted4.push(
        await fitOne({
          segment: part,
          story,
          settings,
          demoMode,
          duration,
          imageList,
          signal,
        }),
      );
      }
      return fitted4;
    }
    return fitted3;
  }

  return [base];
}

export async function expandSegments({
  segments,
  story,
  images,
  settings,
  demoMode,
  duration,
  onProgress,
  force = false,
  signal,
}) {
  const imageList = images || [];
  const concurrency = Math.max(1, Math.min(10, Number(settings.llm?.maxConcurrency) || 4));
  const expandedLists = await mapWithConcurrency(segments, concurrency, async (segment) => {
    if (!force && segment.fitCheck?.fits && segment.expandedText === "") {
      return [segment];
    }
    return fitAndSplitSegment({
      segment,
      story,
      settings,
      demoMode,
      duration,
      onProgress,
      imageList,
      signal,
    });
  });
  return markDuplicateSegments(expandedLists.flat());
}
