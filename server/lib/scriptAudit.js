import { chatJsonLogic } from "./llm.js";

function imageListText(images) {
  if (!Array.isArray(images) || !images.length) return "- （没有上传参考图）";
  return images
    .map(
      (image) =>
        `- ${image.label || image.originalName || "未命名"}（${
          image.kind || "其他"
        }）`,
    )
    .join("\n");
}

// 剧本预审这里的机位条同样按用户 2026-09-15 的口径写：判据是**表现目的/调度动机**，不是"镜头数量"或
// "机位必须不一样"——预审只该挑"没有表现目的的复制式切镜"。定稿原文：「镜头切不切要看表现目的，而不是方式……
// 15 秒是 3—5 个镜头，给模型一定实际发挥的空间，甚至在实际电影的运镜逻辑里面还有超长镜头或者一镜到底……
// 规则是死的，但那也只是一种参考而已」。所以 8 秒 2—3 个切点这类数字一律降格为"通常经验、只作参考"，
// 并明确写出允许超长镜头与一镜到底；有调度目的的重复（固定机位持续观察、纯表演段落）不再算问题。
function scriptAuditSystem() {
  return `你是 MiniMax H3 连续剧情项目的剧本预审员。你只负责审剧本原文，不负责分段，不负责生成导演细化，不负责生成 H3 Ref2VA 提示词。

你按三类问题审查：逻辑问题、机位问题、时长问题。只输出 JSON，不要输出解释、Markdown 或代码块。

## 一、逻辑问题

1. 人物站位、身体朝向、接触关系必须自洽。同一段内不能“面对面”又“注视对方背影”；不能“背靠怀里”又“面向对方”；不能“躺姿”突然变成“站姿”却没有过渡动作；不能侧身对着镜头说话而说话对象在身后。
2. 姿势转换必须写清过渡动作：从坐姿到站姿、从逆骑乘位到正面位、从拥抱到松手等，都必须有可见的转身、起身、松手、调整动作，禁止无声跳变。
3. 同一场戏里，人物相对位置不能随意换边；除非剧情明确写了移动，否则不能从“男方在左”变成“男方在右”。
4. 台词只能来自原文：谁开口就是谁的台词，不能把 A 的台词分给 B；原文没有对白时不能暗示“此处应加台词”；导演指令、机位切换说明、表演提示不能算台词。
5. 时间跳跃不能当真实连续时长展开：出现“过了几分钟”“一小时后”“第二天”时，应标注为压缩片段，并建议用什么画面线索表现。
6. 原文自相矛盾的地方要逐条标出：例如前文写“女一背对男一”，后文又写“两人面对面”；前文写“女二在画面外”，后文写“女二看向镜头”。给出最小修改建议。

## 二、机位问题

0. 原文正文里的“A机/B机/D机切…”等机位/镜头标注不作为机位设计依据，它们只是剧本写作格式；以原文实际想表达的人物动作、关系、情绪、空间和内容为基础判断机位。全局说明里主动写的机位布局仍可参考。
1. 先检查剧本全局说明里的机位布局：A机/B机/C机/D机分别在哪里、什么方向、什么景别、用来拍什么。现有机位集合能否覆盖剧本需要表达的内容。
2. 机位视角与内容必须自洽：要拍“女二正面”，机位必须面向女二；不能从后背/过肩位置宣称拍正面。要拍“女一表情”，机位必须能拍到女一的脸。要拍“近身互动部位特写”，机位必须低角度靠近。
3. 机位切换看**表现目的**，不看方式与数量：通常 8 秒约 2—3 个机位切点、15 秒约 3—5 个镜头，但这只是通常经验、只作参考——**超长镜头、一镜到底都是正当的电影手法**，镜头少、镜头长都不算问题；也不要为了凑镜头数去切。切换的必要性来自表现目的：引入新主体、说话权变化、视线目标变化、空间变化或时间信息变化。
4. 机位切换的判据是调度动机与表现目的，不是数量：同一场景有多个机位时，连续多镜沿用同一个机位是允许的（固定机位持续观察一个空间、长段对话来回切同一对机位都是正当调度）。连续多个镜头拍同一内容、同一人物或同一空间，**只要有明确调度目的（固定机位持续观察、超长镜头、一镜到底、纯表演段落）就不算问题**；只有既没有表现目的、也没换内容也没换角度的纯粹复制式切镜才要报。
5. 机位不足：如果剧情内容需要展示女二反应、女一表情、近身互动特写等多主体/多角度内容，而现有机位布局没有对应位置，或现有位置拍不到，判定为需要新增机位位置，并给出建议：新增什么机位、放在场景哪里、什么方向、什么景别、用来拍什么。
6. 机位布局不合理：例如 A机定义在沙发正前方，但剧情要拍沙发后方的人，现有机位拍不到；或 D机定义为“男一肩后”，却用来拍女二正面，机位与用途矛盾。这类问题要标出，并建议调整或新增机位。

## 三、时长问题

1. 按 8 秒电影或真实生活节奏评估每个场景，不要按文字量机械判断。
2. 文戏：8 秒最多 1 个完整情绪节拍，最多 1 句核心对白或 2 句极短对白；其余时间留给进入、反应和呼吸。
3. 武戏：8 秒最多 1—2 个完整动作因果，写清起手、接触、受力、结果；不能堆叠无效动作。
4. 台词+动作：只能承载“边说边做”的少量内容；原文台词太多或动作太多时，应建议拆成多个 8 秒片段。
5. 每个场景要有预计总时长：根据内容判断场景大概需要多少秒，同一场景的所有分段共享这个总时长；不要把一个复杂场景硬塞进一个 8 秒块。
6. 宁可多分段，也不要塞满：8 秒放不下的内容就拆，不要压缩台词或把动作一笔带过。

## 四、输出格式

只输出 JSON：
{
  "logicIssues": [
    {
      "sentence": "原文原句，逐字匹配",
      "replacement": "自动修改后的完整句子",
      "reason": "为什么改（40 字以内）"
    }
  ],
  "cameraIssues": [
    {
      "relatedSentence": "原文原句或场景描述",
      "issue": "机位问题说明（60 字以内）",
      "suggestion": "调整或新增机位位置建议，例如“新增 E机：沙发左侧平视中景，拍女二正面反应”"
    }
  ],
  "cameraFixes": [
    {
      "sentence": "正文里的机位/镜头描述原句，逐字匹配",
      "replacement": "修改后的完整句子",
      "reason": "为什么改（40 字以内）"
    }
  ],
  "durationIssues": [
    {
      "scene": "场景名或范围",
      "issue": "时长问题说明（60 字以内）",
      "suggestion": "拆分段或压缩建议"
    }
  ],
  "durationFixes": [
    {
      "sentence": "正文里需要调整的原句，逐字匹配",
      "replacement": "修改后的完整句子",
      "reason": "为什么改（40 字以内）"
    }
  ],
  "cameraPositionAdditions": ["E机：沙发左侧平视中景，拍女二正面反应"],
  "correctedStory": "整篇修正后的剧本全文，未修改内容必须原样保留，不要省略任何段落",
  "correctedNotes": "修正后的完整全局说明（包含新增机位）",
  "summary": "整篇剧本预审结论，80 字以内"
}

要求：
- 每条 issue 都要对应原文里的具体内容，sentence 必须能逐字匹配，不能泛泛而谈。
- 每条 logicIssues 必须同时给出 replacement；sentence 忽略空格、换行和加粗符号后必须与原文一致，不能改写原句再去匹配。
- logicIssues 是能自动替换的原文修复：sentence 是原句，replacement 是最小改动后的完整句子，reason 说明原因。
- cameraFixes 是正文里机位/镜头描述的逐句修复：例如“D机切女二正面”改成能成立的机位写法；sentence 必须逐字匹配，replacement 是最小改动后的完整句子。机位问题不能只写进 cameraIssues 或 correctedStory，正文里对应句子必须进 cameraFixes。
- cameraIssues 只列机位布局/视角问题；机位不足时把新机位写进 cameraPositionAdditions。
- durationFixes 是时长问题的正文逐句修复，sentence 必须逐字匹配，replacement 是最小改动后的完整句子。
- durationIssues 里列出的每个问题，都要在 durationFixes 或 correctedStory 中给出实际修改，不能只停留在建议；无法改写为正文句子时，在 correctedNotes 的“时长补充”小节里写明采纳结果。
- cameraIssues / durationIssues 不是只读建议，必须被自动应用；已经处理过的同类问题不要重复列出。
- correctedStory 必须输出修正后的整篇剧本，未修改内容一字不改地保留，不能省略、缩写或重排；这是自动修改的主要依据。
- correctedNotes 必须输出修正后的完整全局说明；新增机位要写进去。
- correctedStory 必须同步修正正文里的机位/镜头描述，与 correctedNotes 保持一致；新增或调整机位时，正文里对应的“D机切女二”“C机拍女一表情”等必须改成能成立的机位，不能只改全局说明不改正文。
- 每类问题最多列出 5 条确认存在的真实问题，不要逐句挑刺、不要重复同类问题。
- 如果确实没有任何需要修改的地方，correctedStory 和 correctedNotes 也要完整输出原内容，不要省略。
- 如果没有某类问题，对应数组返回空数组，不要省略字段。`;
}

function scriptAuditUser({ story, notes, images, feedback = "" }) {
  const base = `请预审下面整篇剧本。

剧本全局说明（机位布局、导演笔记、术语表、体位说明等）：
${String(notes || "").trim() || "- 未提供"}

可用参考图：
${imageListText(images)}

剧本全文：
${String(story || "")}

请按 System Prompt 的三类问题逐条审查，只输出 JSON。`;
  return base + (feedback ? `\n\n${feedback}` : "");
}

function normalizeIssueList(raw) {
  if (!Array.isArray(raw)) return [];
  const normalized = raw
    .map((item) => ({
      sentence: String(item.sentence || item.relatedSentence || "").trim(),
      issue: String(item.issue || "").trim(),
      suggestion: String(item.suggestion || "").trim(),
    }))
    .filter((item) => item.issue || item.suggestion);
  return normalized.slice(0, 5);
}

function normalizeLogicFixes(raw) {
  if (!Array.isArray(raw)) return [];
  const normalized = raw
    .map((item) => ({
      sentence: String(item.sentence || "").trim(),
      replacement: String(item.replacement || "").trim(),
      reason: String(item.reason || "").trim(),
    }))
    .filter((item) => item.sentence && item.replacement);
  return normalized.slice(0, 5);
}

function normalizeForMatch(text) {
  return String(text || "").replace(/[\s*\*\uFEFF`]/g, "");
}

function findNormalizedSpan(text, sentence) {
  const source = String(text || "");
  const normalizedSource = normalizeForMatch(source);
  const normalizedSentence = normalizeForMatch(sentence);
  if (!normalizedSentence) return null;
  const startNorm = normalizedSource.indexOf(normalizedSentence);
  if (startNorm < 0) return null;
  let normIndex = 0;
  let originalIndex = 0;
  while (normIndex < startNorm && originalIndex < source.length) {
    const ch = source[originalIndex];
    if (!/[\s*\*\uFEFF`]/.test(ch)) normIndex += 1;
    originalIndex += 1;
  }
  const start = originalIndex;
  let end = start;
  let normEnd = startNorm;
  while (normEnd < startNorm + normalizedSentence.length && end < source.length) {
    const ch = source[end];
    if (!/[\s*\*\uFEFF`]/.test(ch)) normEnd += 1;
    end += 1;
  }
  return { start, end };
}

function applyStoryFixes(story, fixes) {
  let nextStory = String(story || "");
  const applied = [];
  const unapplied = [];
  for (const fix of fixes || []) {
    let appliedAny = false;
    let guard = 0;
    while (guard < 20) {
      const span = findNormalizedSpan(nextStory, fix.sentence);
      if (!span) break;
      nextStory =
        nextStory.slice(0, span.start) +
        fix.replacement +
        nextStory.slice(span.end);
      appliedAny = true;
      guard += 1;
    }
    if (appliedAny) applied.push(fix);
    else unapplied.push(fix);
  }
  return { story: nextStory, applied, unapplied };
}

async function convertCameraIssuesToFixes({ issues, story, settings }) {
  if (!issues || !issues.length) return [];
  const system = `你是剧本机位修正员。把下面每条机位问题转成正文里的逐句替换。
规则：
1. sentence 必须能在正文中逐字匹配（忽略空格和加粗符号）。
2. replacement 是修改后的完整句子。
3. 只输出 JSON：{ "fixes": [ { "sentence": "...", "replacement": "...", "reason": "..." } ] }`;
  const user = `正文：
${story}

机位问题：
${issues
  .map(
    (item) =>
      `- 原文：${item.sentence || item.relatedSentence || ""}\n  问题：${
        item.issue || ""
      }\n  建议：${item.suggestion || ""}`,
  )
  .join("\n")}

请输出 JSON。`;
  const raw = await chatJsonLogic({ system, user, settings, maxTokens: 8192 });
  return normalizeLogicFixes(raw.fixes);
}

async function convertDurationIssuesToFixes({ issues, story, settings }) {
  if (!issues || !issues.length) return [];
  const system = `你是剧本时长修正员。把下面每条时长问题转成正文里的逐句替换。
规则：
1. sentence 必须能在正文中逐字匹配（忽略空格和加粗符号）。
2. replacement 是修改后的完整句子，例如补充“（需拆成 2 个 8 秒片段：第1段...第2段...）”或改写为可执行的节奏描述。
3. 只输出 JSON：{ "fixes": [ { "sentence": "...", "replacement": "...", "reason": "..." } ] }`;
  const user = `正文：
${story}

时长问题：
${issues
  .map(
    (item) =>
      `- 原文：${item.sentence || item.relatedSentence || ""}\n  问题：${
        item.issue || ""
      }\n  建议：${item.suggestion || ""}`,
  )
  .join("\n")}

请输出 JSON。`;
  const raw = await chatJsonLogic({ system, user, settings, maxTokens: 8192 });
  return normalizeLogicFixes(raw.fixes);
}

function isStoryCompleteEnough(original, corrected) {
  const originalNorm = normalizeForMatch(original);
  const correctedNorm = normalizeForMatch(corrected);
  if (!originalNorm) return true;
  if (correctedNorm.length < Math.max(120, Math.floor(originalNorm.length * 0.75))) {
    return false;
  }
  return true;
}

function escapeRegExp(text) {
  return String(text || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function appendAdvisoryToNotes(notes, title, items) {
  const baseText = String(notes || "");
  const cleanItems = (items || [])
    .map((item) => {
      const line = typeof item === "string" ? item : item.suggestion || item.issue || "";
      return String(line || "").trim();
    })
    .filter((line) => Boolean(line) && !baseText.includes(line));
  if (!cleanItems.length) return String(notes || "");
  const heading = `## ${title}（剧本预审自动生成）`;
  const base = baseText
    .replace(
      new RegExp(`${escapeRegExp(heading)}\\s*(?:[\\s\\S]*?)(?=\\n## |$)`),
      "",
    )
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const block = `${heading}\n${cleanItems.join("\n")}`;
  return base ? `${base}\n\n${block}` : block;
}

export async function auditScript({
  story,
  notes = "",
  images = [],
  settings,
  demoMode = false,
}) {
  if (demoMode) {
    return {
      story: String(story || ""),
      notes: String(notes || ""),
      appliedCount: 0,
      appliedFixes: [],
      logicIssues: [],
      cameraPositionAdditions: [],
      cameraIssues: [],
      durationIssues: [],
      summary: "演示模式，未执行剧本预审",
    };
  }
  if (!String(story || "").trim()) throw new Error("请先输入小说或剧情内容");
  let currentStory = String(story || "");
  let currentNotes = String(notes || "");
  let totalApplied = 0;
  const appliedFixes = [];
  const allPositions = [];
  let logicRemaining = [];
  let cameraRemaining = [];
  let durationRemaining = [];
  let summary = "";
  const maxRounds = 3;
  for (let round = 0; round < maxRounds; round += 1) {
    const previousFeedback = logicRemaining.length
      ? `以下逻辑修复仍未自动写入，请重新给出能逐字匹配的完整原句，不要只给建议：\n${logicRemaining
          .map(
            (item) =>
              `- 原句：${item.sentence}\n  拟改为：${item.replacement}${
                item.reason ? `\n  原因：${item.reason}` : ""
              }`,
          )
          .join("\n")}\n\n`
      : "";
    let raw = await chatJsonLogic({
      system: scriptAuditSystem(),
      user: scriptAuditUser({
        story: currentStory,
        notes: currentNotes,
        images,
        feedback: previousFeedback,
      }),
      settings,
      maxTokens: 32768,
    });
    const rawHasContent =
      (Array.isArray(raw.logicIssues) && raw.logicIssues.length > 0) ||
      (Array.isArray(raw.cameraFixes) && raw.cameraFixes.length > 0) ||
      (Array.isArray(raw.durationFixes) && raw.durationFixes.length > 0) ||
      (Array.isArray(raw.cameraPositionAdditions) &&
        raw.cameraPositionAdditions.length > 0) ||
      (Array.isArray(raw.cameraIssues) && raw.cameraIssues.length > 0) ||
      (Array.isArray(raw.durationIssues) && raw.durationIssues.length > 0) ||
      String(raw.correctedStory || "").trim() ||
      String(raw.correctedNotes || "").trim() ||
      String(raw.summary || "").trim();
    if (round === 0 && !rawHasContent) {
      raw = await chatJsonLogic({
        system: scriptAuditSystem(),
        user: scriptAuditUser({
          story: currentStory,
          notes: currentNotes,
          images,
          feedback:
            "你上一次只返回了空字段。本次必须完整输出：即使没有任何需要修改的地方，也要把 correctedStory 原样返回、correctedNotes 原样返回，并给出 summary；有修改时同时给出 logicFixes / cameraFixes / durationFixes / cameraPositionAdditions。",
        }),
        settings,
        maxTokens: 32768,
      });
    }
    const logicFixes = normalizeLogicFixes(raw.logicIssues);
    const cameraFixes = normalizeLogicFixes(raw.cameraFixes);
    const durationFixes = normalizeLogicFixes(raw.durationFixes);
    const allFixes = [...logicFixes, ...cameraFixes, ...durationFixes];
    const correctedStory = String(raw.correctedStory || "").trim();
    const correctedNotes = String(raw.correctedNotes || "").trim();
    const positionAdditions = Array.isArray(raw.cameraPositionAdditions)
      ? raw.cameraPositionAdditions
          .map((item) => String(item || "").trim())
          .filter(Boolean)
      : [];
    allPositions.push(...positionAdditions);
    const appliedText = applyStoryFixes(currentStory, allFixes);
    const storyChangedByFull =
      correctedStory &&
      isStoryCompleteEnough(currentStory, correctedStory) &&
      normalizeForMatch(correctedStory) !== normalizeForMatch(currentStory);
    let nextStory;
    let roundFixes = [];
    let roundUnapplied = [];
    if (storyChangedByFull) {
      nextStory = correctedStory;
      roundFixes = [...allFixes];
    } else {
      nextStory = appliedText.story;
      roundFixes = [...appliedText.applied];
      roundUnapplied = [...appliedText.unapplied];
    }
    let nextNotes = String(currentNotes || "");
    let advisoryCount = 0;
    const advisoryFixes = [];
    const notesChangedByFull =
      correctedNotes &&
      isStoryCompleteEnough(currentNotes, correctedNotes) &&
      normalizeForMatch(correctedNotes) !== normalizeForMatch(currentNotes);
    if (notesChangedByFull) {
      nextNotes = correctedNotes;
      advisoryCount += 1;
    }
    if (positionAdditions.length) {
      nextNotes = appendAdvisoryToNotes(nextNotes, "机位补充", positionAdditions);
      advisoryCount += positionAdditions.length;
    }
    const rawCameraIssues = normalizeIssueList(raw.cameraIssues);
    if (rawCameraIssues.length) {
      let convertedCameraFixes = [];
      try {
        convertedCameraFixes = await convertCameraIssuesToFixes({
          issues: rawCameraIssues,
          story: nextStory,
          settings,
        });
      } catch (error) {
        console.warn("[scriptAudit] camera fix conversion failed", error.message);
      }
      if (convertedCameraFixes.length) {
        const convertedText = applyStoryFixes(nextStory, convertedCameraFixes);
        if (convertedText.applied.length) {
          nextStory = convertedText.story;
          roundFixes.push(...convertedText.applied);
        }
        if (convertedText.unapplied.length) {
          const unresolved = convertedText.unapplied.map((fix) => ({
            sentence: fix.sentence,
            issue: fix.reason || "未自动替换，已写入机位补充",
            suggestion: fix.replacement,
          }));
          nextNotes = appendAdvisoryToNotes(nextNotes, "机位补充", unresolved);
          advisoryCount += unresolved.length;
          advisoryFixes.push(
            ...unresolved.map((fix) => ({
              sentence: fix.sentence,
              replacement: fix.suggestion || "见全局说明",
              reason: `${fix.issue}（已写入全局说明）`,
            })),
          );
        }
      } else {
        nextNotes = appendAdvisoryToNotes(nextNotes, "机位补充", rawCameraIssues);
        advisoryCount += rawCameraIssues.length;
        advisoryFixes.push(
          ...rawCameraIssues.map((fix) => ({
            sentence: fix.sentence,
            replacement: fix.suggestion || "见全局说明",
            reason: `${fix.issue}（已写入全局说明）`,
          })),
        );
      }
    }
    const rawDurationIssues = normalizeIssueList(raw.durationIssues);
    if (rawDurationIssues.length) {
      let convertedDurationFixes = [];
      try {
        convertedDurationFixes = await convertDurationIssuesToFixes({
          issues: rawDurationIssues,
          story: nextStory,
          settings,
        });
      } catch (error) {
        console.warn("[scriptAudit] duration fix conversion failed", error.message);
      }
      if (convertedDurationFixes.length) {
        const convertedText = applyStoryFixes(nextStory, convertedDurationFixes);
        if (convertedText.applied.length) {
          nextStory = convertedText.story;
          roundFixes.push(...convertedText.applied);
        }
        if (convertedText.unapplied.length) {
          const unresolved = convertedText.unapplied.map((fix) => ({
            sentence: fix.sentence,
            issue: fix.reason || "未自动替换，已写入时长补充",
            suggestion: fix.replacement,
          }));
          nextNotes = appendAdvisoryToNotes(nextNotes, "时长补充", unresolved);
          advisoryCount += unresolved.length;
          advisoryFixes.push(
            ...unresolved.map((fix) => ({
              sentence: fix.sentence,
              replacement: fix.suggestion || "见全局说明",
              reason: `${fix.issue}（已写入全局说明）`,
            })),
          );
        }
      } else {
        nextNotes = appendAdvisoryToNotes(nextNotes, "时长补充", rawDurationIssues);
        advisoryCount += rawDurationIssues.length;
        advisoryFixes.push(
          ...rawDurationIssues.map((fix) => ({
            sentence: fix.sentence,
            replacement: fix.suggestion || "见全局说明",
            reason: `${fix.issue}（已写入全局说明）`,
          })),
        );
      }
    }
    const notesDiff =
      normalizeForMatch(nextNotes) !== normalizeForMatch(currentNotes);
    totalApplied += roundFixes.length + advisoryCount;
    appliedFixes.push(...roundFixes, ...advisoryFixes);
    logicRemaining = roundUnapplied;
    cameraRemaining = [];
    durationRemaining = [];
    summary = String(raw.summary || "");
    const storyDiff =
      normalizeForMatch(nextStory) !== normalizeForMatch(currentStory);
    currentStory = nextStory;
    currentNotes = nextNotes;
    console.log(
      `[scriptAudit] round=${round + 1} logicFixes=${logicFixes.length} cameraFixes=${cameraFixes.length} durationFixes=${durationFixes.length} positions=${positionAdditions.length} advisory=${advisoryCount} correctedStory=${correctedStory.length} correctedNotes=${correctedNotes.length} storyDiff=${storyDiff} notesDiff=${notesDiff}`,
    );
    if (!storyDiff && !notesDiff && !logicRemaining.length) break;
  }
  if (
    !summary &&
    totalApplied === 0 &&
    !logicRemaining.length &&
    !allPositions.length
  ) {
    summary = "模型未返回可修改内容，请重试或检查模型服务。";
  }
  return {
    story: currentStory,
    notes: currentNotes,
    appliedCount: totalApplied,
    appliedFixes,
    logicIssues: logicRemaining,
    cameraPositionAdditions: allPositions,
    cameraIssues: cameraRemaining,
    durationIssues: durationRemaining,
    summary,
  };
}
