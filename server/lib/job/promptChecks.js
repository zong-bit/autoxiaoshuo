// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
import * as agent from "../agent.js";
import { chatJsonLogic } from "../llm.js";
import { cleanDialogueText, normalizeDialogueText, stripVoiceoverMark } from "./dialogue.js";

export function promptLengthInfo(text) {
  const value = String(text || "");
  return {
    chars: value.replace(/\s/g, "").length,
    cjk: (value.match(/[\u4e00-\u9fff]/g) || []).length,
    words: (value.match(/[A-Za-z0-9]+(?:['’-][A-Za-z0-9]+)*/g) || []).length,
  };
}

export function meetsPromptMinimum(text) {
  const info = promptLengthInfo(text);
  return info.chars >= 500 || info.words >= 300;
}

const STATIC_APPEARANCE_WORDS = [
  "牛仔夹克",
  "牛仔裤",
  "白袜",
  "黑丝",
  "长裙",
  "短裙",
  "连衣裙",
  "衬衫",
  "上衣",
  "外套",
  "旗袍",
  "汉服",
  "黑发",
  "马尾",
  "长发",
  "短发",
  "发型",
  "头发",
  "裸体",
  "赤裸",
  "只穿",
  "身穿",
  "脚穿",
  "穿着",
  "身材",
  "胸围",
  "胸部",
  "乳房",
];

export function findStaticAppearanceIssues(promptBody, allowClothingChange = false) {
  const value = String(promptBody || "");
  if (allowClothingChange) return [];
  const cleaned = value
    .replace(/保持\s*<Picture\s*\d+>\s*中的服装与造型\/裸露状态/gi, "")
    .replace(/保持\s*<Picture\s*\d+>\s*中的服装与造型/gi, "")
    .replace(/保持\s*<Picture\s*\d+>\s*中的裸露状态\/半裸状态/gi, "");
  const dynamicContext =
    /风吹|吹乱|飘动|飞扬|凌乱|晃动|抖动|起伏|呼吸|奔跑|跑步|绷紧|汗水|湿润|颤抖/;
  return STATIC_APPEARANCE_WORDS.filter((word) => {
    if (!cleaned.includes(word)) return false;
    const index = cleaned.indexOf(word);
    const around = cleaned.slice(Math.max(0, index - 30), index + word.length + 30);
    return !dynamicContext.test(around);
  });
}

export function findPoseContradictions(promptBody, segment) {
  const source = [
    segment.globalNotes || "",
    segment.storyText || "",
    JSON.stringify(segment.characterPositions || []),
  ].join(" ");
  const body = String(promptBody || "")
    .replace(/逆骑乘位|逆騎乗位|Reverse Cowgirl/gi, "")
    .replace(/[“”"「『」』]/g, "");
  const issues = [];
  const hasExplicitDirection = /逆骑|正面骑乘|骑乘位|背对|面向|面对|背朝|朝向镜头|面向镜头|背对镜头/.test(body);
  if (/骑坐|骑跨|骑在/.test(body) && !hasExplicitDirection) {
    issues.push("提示词只写骑坐/骑跨，缺少人物相对朝向，模型会默认面对面；必须写清逆骑乘位或正面骑乘位以及谁面向谁/背对谁");
  }
  if (/逆骑乘位|逆騎乗位/.test(source) && /骑乘位|骑乘姿势|正面骑乘|正面跨坐|正面骑坐|两人面对面|女一正对男一|女一面向男一/.test(body)) {
    issues.push("原文/起始帧为逆骑乘位，提示词却写成骑乘位/正面跨坐/正面骑坐/面对面，缺少翻身或换位动作");
  }
  if (/背对男一|背对镜头/.test(source) && /女一面向男一|两人面对面/.test(body)) {
    issues.push("起始状态为背对男一/镜头，提示词却写成面向男一或面对面，缺少转身动作");
  }
  return issues;
}

export function sanitizeReverseCowgirlTerms(promptBody, segment) {
  const source = [
    segment.globalNotes || "",
    segment.storyText || "",
    JSON.stringify(segment.characterPositions || []),
  ].join(" ");
  if (!/逆骑乘位|逆騎乗位|女一背对男一|背对男一|女一背对镜头|背对镜头/.test(source)) {
    return String(promptBody || "");
  }
  return String(promptBody || "")
    .replace(/正面跨坐姿态/g, "逆骑乘位（女一背对男一、面向镜头）")
    .replace(/正面跨坐/g, "逆骑乘位")
    .replace(/正面骑坐/g, "逆骑乘位")
    .replace(/正面骑乘/g, "逆骑乘位");
}

export function sanitizeStaticAppearance(promptBody) {
  const lines = String(promptBody || "").split("\n");
  let section = "";
  const output = [];
  for (const line of lines) {
    const header = line.match(
      /^(subject_definitions|retention_analysis|summary|detailed_description|overall_soundscape|non_diegetic_music)\s*:/,
    );
    if (header) section = header[1];
    if (
      (section === "subject_definitions" || section === "retention_analysis") &&
      line.includes("<Picture") &&
      STATIC_APPEARANCE_WORDS.some((word) => line.includes(word))
    ) {
      const picture = line.match(/<Picture\s*\d+>/);
      const prefix = line.split(/[：:]/)[0];
      output.push(
        `${prefix}：保持 ${picture ? picture[0] : "<Picture N>"} 中的服装与造型/裸露状态，仅描述动作、表情、位置与空间关系。`,
      );
      continue;
    }
    output.push(line);
  }
  return output.join("\n");
}

export function findMissingDialogue(promptBody, segment) {
  const lines = Array.isArray(segment.dialogueLines) ? segment.dialogueLines : [];
  const normalizedPrompt = normalizeDialogueText(promptBody);
  return lines.filter((line) => {
    const plain = stripVoiceoverMark(line);
    return plain && !normalizedPrompt.includes(normalizeDialogueText(plain));
  });
}

export function contentFitIssue(segment, rawShots) {
  const shots = Array.isArray(rawShots) ? rawShots : [];
  const dialogueLines = Array.isArray(segment.dialogueLines) ? segment.dialogueLines : [];
  const shotDialogues = shots
    .map((shot) => stripVoiceoverMark(cleanDialogueText(shot.dialogue)).replace(/\s+/g, ""))
    .filter(Boolean);
  const dialogueCount = new Set([
    ...dialogueLines.map((line) => stripVoiceoverMark(line).replace(/\s+/g, "")),
    ...shotDialogues,
  ]).size;
  const actionCount = Array.isArray(segment.stateChanges)
    ? segment.stateChanges.filter((item) => item.character && (item.from || item.to || item.action)).length
    : 0;
  const contentType = segment.contentType || "动作";
  const durationLabel = `${Number(segment.durationSeconds) || 10} 秒`;
  if (contentType === "台词" && dialogueCount > 2) {
    return `本段为台词段，包含 ${dialogueCount} 句台词，超过 ${durationLabel}合理容量`;
  }
  if (contentType === "动作" && actionCount > 2) {
    return `本段为动作段，包含 ${actionCount} 个位移/姿势变化，超过 ${durationLabel}合理容量`;
  }
  if (contentType === "台词+动作" && (dialogueCount > 2 || actionCount > 2)) {
    return `本段为台词+动作，包含 ${dialogueCount} 句台词、${actionCount} 个位移/姿势变化，超过 ${durationLabel}合理容量`;
  }
  return null;
}

export async function checkPromptLogic({
  job = null,
  segment,
  promptBody,
  settings,
  visionImages,
  continuityMode,
  previousStateSummary,
  freeCamera = false,
  signal,
}) {
  const positions = Array.isArray(segment.characterPositions) && segment.characterPositions.length
    ? segment.characterPositions
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
  const continuityText =
    continuityMode === "start"
      ? "起始帧是 0 秒首帧，人物位置和姿态必须从起始帧开始。"
      : continuityMode === "continuation"
        ? "上一段尾帧是连续性参考，人物位置和动作趋势必须延续。"
        : "无起始帧或尾帧。";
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
  const system = `你是 H3 提示词逻辑检查员。检查提示词中的人物相对位置、身体朝向、接触关系、姿态是否与人物站位和起始帧状态一致，并检查是否重新定义了已有参考图角色的静态服装、发型或身材外观。必须检查人物相对当前机位/画面的朝向（面向镜头/背对镜头/侧对镜头），不能只写“骑乘位”“背后抱”等术语。站位姿势要么不写，要么直接引用当前可用的参考图；如果姿势不在参考图中，必须写全人物相对位置、身体朝向、接触部位和动作路径，禁止只写“骑坐在某某腿上”这类默认面对面的简写，必须写清“逆骑乘位，背对男一”或“正面骑乘位，面向男一”等明确方向。第一段以“第一段起始帧”作为 <Picture 1>，后续段落以“上一段尾帧”作为 <Picture 1>，不得把第一段起始帧当作后续段落的图片输入或姿态依据。${freeCamera ? "本段启用了自由运镜模式：不要求固定机位或 shots 时间线，机位和运镜由提示词按剧情自然表达，但每个镜头仍要写清机位位置、镜头看向哪里、景别、运动方式（固定/推近/跟拍等，没有运动写“固定镜头”）和人物相对画面的朝向。" : "每个 shot 都必须写清机位相对场景和人物的位置、镜头看向哪里、景别和运动方式（固定/推近/跟拍等，没有运动写“固定镜头”），不能只写“B机位特写”。"}朝向以当前机位为准：同一个姿势在 A 机可以面向镜头，在 C 机可以是背对镜头，切机位后朝向可以改变。同一个镜头内同一个人不能同时面向镜头又背对镜头。每个角色都要有明确视线目标，多人同框时互相看或看向主体，不无故看镜头。对白只能来自片段原文，原文没有对白时不得编造台词。已有参考图的角色在六个字段中禁止逐项列举服装颜色、材质、款式、发型、身材、裸露细节，只能写“保持 <Picture N> 中的服装与造型/裸露状态”。剧情明确发生服装状态变化且有对应参考图时不算问题；动作带来的自然身体动态（如跑步时胸部晃动）不算身材描写。只输出 JSON：
{
  "ok": true,
  "issues": "没有问题，或列出发现的问题"
}
不要输出修正后的提示词，不要输出其他字段。`;
  const user = `人物站位：
${positions}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

${continuityText}
${previousStateSummary ? `上一段结束状态（本段起始必须承接）：${previousStateSummary}` : ""}

本段结束状态：
${endingPositions}

本段位移 / 姿势变化：
${stateChanges}

待检查的 H3 提示词：
${promptBody}

请检查是否存在例如“背靠怀里却写成面对面”“躺姿写成站姿”“身体朝向与人物关系矛盾”“同一人物同时面向镜头又背对镜头”“同一姿势既‘面对面’又‘注视对方背影’”“侧身对着镜头说话但说话对象在身后”“结尾姿势与开头不同但没有过渡动作”“尾帧预描写缺少人物相对朝向和接触关系”“骑乘位/背后抱等术语与人物相对朝向矛盾”“只写骑坐/骑跨而没有写清逆骑乘位或正面骑乘位及谁面向谁，逆骑乘位中女一的手不能放在男一肩颈/胸口/脸上，除非有转身过渡”“后续段落错误引用第一段起始帧作为姿态依据”等逻辑问题，并检查提示词是否重新定义了已有参考图角色的静态服装、发型或身材。剧情明确的服装变化且有对应参考图时不算问题，动作带来的自然身体动态不算身材描写。如果存在静态重新定义，把这些列为问题，并输出 JSON。`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    images: visionImages,
    signal,
  });
  return {
    ok: result.ok !== false,
    issues: String(result.issues || ""),
  };
}
