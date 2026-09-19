import path from "node:path";
import { chatJsonLogic } from "./llm.js";
import { isDialogueCandidate } from "./text.js";
import { UPLOADS_DIR } from "./settings.js";
import { isFreeCameraMode } from "./notes.js";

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

function cleanDialogueText(value) {
  const cleaned = String(value || "")
    .replace(/<d>|<\/d>/gi, "")
    .trim();
  return isDialogueCandidate(cleaned) ? cleaned : "";
}

function normalizeCharacterPositions(rawPositions) {
  if (!Array.isArray(rawPositions)) return [];
  return rawPositions
    .map((item) => ({
      name: String(item.name || "人物"),
      position: String(item.position || ""),
      state: String(item.state || item.pose || ""),
    }))
    .filter((item) => item.name || item.position || item.state);
}

function normalizeStateChanges(rawChanges) {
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

function normalizeShots(rawShots, primaryCamera, startTime, endTime) {
  if (Array.isArray(rawShots) && rawShots.length) {
    return rawShots.map((shot, index) => ({
      index: index + 1,
      camera: String(shot.camera || primaryCamera || "主视角"),
      cameraDesc: String(shot.cameraDesc || shot.camera_description || ""),
      startTime: String(shot.startTime || (index === 0 ? startTime : "")),
      endTime: String(shot.endTime || (index === rawShots.length - 1 ? endTime : "")),
      action: String(shot.action || shot.storyText || ""),
      dialogue: cleanDialogueText(shot.dialogue),
      performance: String(shot.performance || ""),
      // 与 job/segmentation.js 的 normalizeShots 保持同一套字段：这里是"逻辑/机位修复"回写
      // shots 的入口，少接一列就会在修复那一步把 A13 新出的焦段/光线/纵深/运镜理由悄悄抹掉。
      lens: String(shot.lens || ""),
      spaceType: String(shot.spaceType || ""),
      lighting: String(shot.lighting || ""),
      depthLayers: String(shot.depthLayers || ""),
      paceReason: String(shot.paceReason || ""),
    }));
  }
  return [];
}

function normalizeDialogueLines(rawLines) {
  if (!Array.isArray(rawLines)) return [];
  return rawLines
    .map((line) => String(line || "").trim())
    .filter(isDialogueCandidate);
}

function describePositions(items) {
  return Array.isArray(items) && items.length
    ? items
        .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
        .join("\n")
    : "- 未提供";
}

function describeShots(shots) {
  if (!Array.isArray(shots) || !shots.length) return "- 未提供";
  return shots
    .map(
      (shot) =>
        `- [${shot.index}] ${shot.camera || "主视角"}${shot.cameraDesc ? `：${shot.cameraDesc}` : ""}` +
        `${shot.lens ? `（${shot.lens}）` : ""}${shot.spaceType ? `〔空间 ${shot.spaceType}〕` : ""}` +
        `${shot.startTime ? `，${shot.startTime}` : ""}${shot.endTime ? `—${shot.endTime}` : ""}` +
        `${shot.action ? `；动作：${shot.action}` : ""}` +
        `${shot.dialogue ? `；台词：${shot.dialogue}` : ""}` +
        `${shot.performance ? `；表演：${shot.performance}` : ""}`,
    )
    .join("\n");
}

function previousStateText(prevSegment) {
  if (!prevSegment) return "- 第一段";
  const parts = [];
  if (prevSegment.tailFramePrediction) parts.push(`尾帧预描写：${prevSegment.tailFramePrediction}`);
  if (Array.isArray(prevSegment.endingPositions) && prevSegment.endingPositions.length) {
    parts.push(`结尾站位：${describePositions(prevSegment.endingPositions)}`);
  }
  if (prevSegment.nextStateSummary) parts.push(`传给下一段状态：${prevSegment.nextStateSummary}`);
  return parts.length ? parts.join("\n") : "- 未提供";
}

function nextSegmentText(nextSegment) {
  if (!nextSegment) return "- 最后一段";
  const parts = [];
  if (
    Array.isArray(nextSegment.characterPositions) &&
    nextSegment.characterPositions.length
  ) {
    parts.push(`开头站位：${describePositions(nextSegment.characterPositions)}`);
  }
  if (Array.isArray(nextSegment.shots) && nextSegment.shots.length) {
    const first = nextSegment.shots[0];
    parts.push(
      `首镜：${first.camera || "未命名"}${first.cameraDesc ? `：${first.cameraDesc}` : ""}${
        first.startTime ? ` ${first.startTime}` : ""
      }`,
    );
  }
  if (nextSegment.summary) parts.push(`摘要：${nextSegment.summary}`);
  return parts.length ? parts.join("\n") : "- 未提供";
}

function cameraLayoutFromNotes(notes) {
  const text = String(notes || "");
  const lines = text
    .split("\n")
    .filter((line) => /机位|[A-Za-z]机|镜头|视角|角度|景别|摄影/.test(line));
  return lines.length ? lines.slice(0, 24).join("\n") : text.slice(0, 800);
}

function visionImagesForSegment(segment, index, allImages) {
  const images = allImages || [];
  const result = [];
  const seen = new Set();
  const push = (image, label) => {
    if (!image || result.length >= 6) return;
    const imagePath = path.join(UPLOADS_DIR, image.filename);
    if (seen.has(imagePath)) return;
    seen.add(imagePath);
    result.push({ path: imagePath, label });
  };
  const startFrame = images.find((image) => image.kind === "startFrame");
  const lastFrame = images.find((image) => image.kind === "lastFrame");
  if (index === 0) {
    push(
      startFrame,
      "第一段起始帧（人物当前姿势、朝向和相对位置的唯一事实依据；文字与图片冲突时必须以图片为准）",
    );
  } else {
    push(
      lastFrame,
      "上一段尾帧（连续性参考，优先以它判断本段开始状态）",
    );
  }
  for (const id of segment.imageIds || []) {
    const image = images.find((item) => item.id === id);
    if (!image) continue;
    push(
      image,
      `参考图「${image.label || image.originalName || "未命名"}」（${image.kind || "其他"}）`,
    );
  }
  return result;
}

function visionText(items) {
  if (!items || !items.length) return "- 未附加图片";
  return items
    .map((item, index) => `${index + 1}. ${item.label}`)
    .join("\n");
}

function continuityAuthorityText(prevSegment, visionItems) {
  if ((visionItems && visionItems.length) || !prevSegment) return "";
  return "本段没有附加真实尾帧图片，上一段尾帧预描写（tailFramePrediction）是本段开始状态的唯一事实依据；不要用第一段起始帧或其它段落的状态代替它。";
}

function buildDetectionSystem() {
  return `你是剧情分段逻辑检查员。检查导演细化信息是否与剧情原文、剧本全局说明、上一段结尾状态、下一段开头状态自洽，并同时完成机位检测。
规则：
1. 剧本全局说明（机位布局、导演笔记、术语表、体位说明等）是最高依据。实际通常没有全局机位布局：机位信息必须在每个分段自包含写清——机位相对场景和人物的位置、镜头看向哪里（对准哪个人物/部位/区域）、景别和运动方式（固定、推近、拉远、横移、跟拍、环绕、摇镜、俯仰，没有运动写“固定镜头”），不能只写“A机”“B机”而不说明机位在哪。全局说明里明确写出机位布局时以它为准。
1.5 原文正文里的“A机”“B机”“D机切…”等机位/镜头标注不是机位依据，它们只是剧本写作格式；必须以原文实际要表达的人物动作、关系、情绪、空间变化和内容为基础重新判断机位。全局说明里主动写的机位布局仍可参考。
2. 人物相对位置、身体朝向、接触关系、姿态必须自洽。同一镜头内同一个人不能同时面向镜头又背对镜头；不能“面对面”又“注视对方背影”；不能侧身对着镜头说话而说话对象在身后；结尾姿势/朝向与开头不同时必须有过渡动作。逆骑乘位从正面机位看：女一面向镜头，男一在女一身后、同样面向镜头方向（面朝女一背部），通常被女一身体遮挡；不能写“男一背对镜头”，也不能因为男一不可见而判定画面错误。
3. 尾帧预描写：结尾状态相对开头有变化时，必须写清人物相对朝向、接触关系、站位，并与结尾站位、位移变化、传给下一段的状态一致；结尾与开头状态一致的段落写「状态延续：与开头一致，镜头停在XX景别」即可，不算问题。
4. 台词只能来自剧情原文，原文没有对白时不得编造台词；台词分类要正确，导演指令、机位切换说明、表演提示不能算台词。
5. 已有参考图的角色不得重新定义静态服装、发型、身材；剧情明确发生服装变化且有对应参考图时不算问题；动作带来的自然身体动态不算身材描写。
6. 相邻片段连续性：上一段结尾状态必须延续到本段开头，本段结尾也要为下一段开头留出行接，没有过渡动作时不能突然改变站位或姿势。
7. 机位检测：不依赖原文里的机位标注，以原文内容需要展示什么为基准。切换看**表现目的**不看数量：通常单个片段内约 2—3 个机位切点，但这只是通常经验、只作参考——**超长镜头、一镜到底都是正当的电影手法**，镜头少、镜头长都不算问题；只有引入新主体、说话权变化、视线目标变化、空间变化或时间信息变化时才切镜。连续多个 shot 拍同一内容、同一人物或同一空间时，**只要有明确调度目的（固定机位持续观察、超长镜头、一镜到底、纯表演段落）就不算问题**，只有既没有表现目的、也没换内容也没换角度的纯粹复制式切镜才要报。机位视角与内容必须自洽，要拍“女二正面”就不能从后背/过肩位置宣称拍正面。现有机位集合拍不到剧情需要的内容时，判定为机位不足，并在 issues 里给出新增机位建议，必须写清新机位在场景中的位置、方向、景别和用途。
只输出 JSON：{ "ok": true, "issues": "没有问题，或列出最关键的 1—5 条问题，每条控制在 80 字以内；不要输出详细分析" }`;
}

function buildDetectionUser({ segment, prevSegment, nextSegment, globalNotes, visionItems = [] }) {
  const positions = describePositions(segment.characterPositions);
  const endingPositions = describePositions(segment.endingPositions);
  const stateChanges = Array.isArray(segment.stateChanges) && segment.stateChanges.length
    ? segment.stateChanges
        .map(
          (item) =>
            `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${
              item.action ? `，动作：${item.action}` : ""
            }`,
        )
        .join("\n")
    : "- 无";
  const dialogueLines = Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
    ? segment.dialogueLines.map((line) => `- ${line}`).join("\n")
    : "- 无";
  return `剧本全局说明（机位布局、导演笔记、术语表，必须以此为机位/站位依据）：
${globalNotes || "- 未提供"}

已附加图片（按顺序）：
${visionText(visionItems)}

${visionItems.length ? "优先查看第 1 张图片：它是起始帧或上一段尾帧，其中的人物姿势、朝向和相对位置是事实依据；文字与图片冲突时必须以图片为准，不能因为文字或姿势术语而判定图片里的姿势“错误”。" : ""}
${continuityAuthorityText(prevSegment, visionItems)}

剧情原文：
${segment.storyText || "- 未提供"}

上一段结尾状态（本段开头必须延续）：
${previousStateText(prevSegment)}

下一段开头（本段结尾必须为它留出行接）：
${nextSegmentText(nextSegment)}

本段导演细化：
- 主视角机位：${segment.primaryCamera || segment.camera || "未提供"}${segment.cameraDesc ? `（${segment.cameraDesc}）` : ""}
- 内容分类：${segment.contentType || "动作"}
- 台词：\n${dialogueLines}
- 开始站位：\n${positions}
- 结尾站位：\n${endingPositions}
- 位移/姿态变化：\n${stateChanges}
- 传给下一段状态：${segment.nextStateSummary || "- 未提供"}
- 尾帧预描写：${segment.tailFramePrediction || "- 未提供"}
- 机位时间线：\n${describeShots(segment.shots)}

请检查是否存在朝向、站位、接触关系、机位、台词、服装状态、相邻连续性等逻辑问题，并输出 JSON。`;
}

function buildRepairSystem() {
  return `你是剧情分段修正员。根据逻辑检查发现的问题，修正导演细化信息，保持剧情原文含义和剧本全局说明不变。
规则：
1. 只修正有问题的字段，其余字段尽量保持原样；不要新增剧情，不要编造原文没有的台词。
2. 机位描述必须写明机位相对场景和人物的位置、镜头看向哪里、景别和运动方式（固定/推近/跟拍等，没有运动写“固定镜头”）；没有全局机位布局可依赖，每个分段自包含。
3. 人物站位、朝向、接触关系、视线目标必须自洽；结尾状态有变化时，尾帧预描写必须包含人物相对朝向与接触关系；结尾与开头状态一致的段落，尾帧预描写写「状态延续：与开头一致，镜头停在XX景别」即可，不算问题。
4. 已有参考图的角色不要重新定义静态服装、发型、身材；动作带来的自然身体动态不算身材描写。
5. dialogueLines 只保留真正的台词。
6. 机位检测问题：只合并/删除**没有表现目的**的复制式镜头（有调度目的的重复——固定机位持续观察、超长镜头、一镜到底、纯表演段落——一律保留）；镜头不足就新增 shot，新增镜头必须写清机位相对场景的位置、镜头看向哪里、景别、运动方式和它承载的内容。如果现有机位集合拍不到需要的内容，可以定义并使用新机位，并把新机位写进 cameraPositionAdditions。
只输出 JSON：
{
  "primaryCamera": "",
  "cameraDesc": "",
  "shots": [{"index": 1, "camera": "", "cameraDesc": "", "startTime": "00:00", "endTime": "00:08", "action": "", "dialogue": "", "performance": ""}],
  "characterPositions": [{"name": "", "position": "", "state": ""}],
  "endingPositions": [{"name": "", "position": "", "state": ""}],
  "stateChanges": [{"character": "", "from": "", "to": "", "action": ""}],
  "nextStateSummary": "",
  "tailFramePrediction": "",
  "dialogueLines": [],
  "contentType": "台词|动作|台词+动作",
  "cameraPositionAdditions": ["E机：位置、方向、景别、用途"]
}`;
}

function buildRepairUser({ segment, issues, globalNotes, prevSegment, nextSegment, visionItems = [] }) {
  const positions = describePositions(segment.characterPositions);
  const endingPositions = describePositions(segment.endingPositions);
  const stateChanges = Array.isArray(segment.stateChanges) && segment.stateChanges.length
    ? segment.stateChanges
        .map(
          (item) =>
            `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${
              item.action ? `，动作：${item.action}` : ""
            }`,
        )
        .join("\n")
    : "- 无";
  const dialogueLines = Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
    ? segment.dialogueLines.map((line) => `- ${line}`).join("\n")
    : "- 无";
  return `剧本全局说明（机位布局、导演笔记、术语表，必须以此为机位/站位依据）：
${globalNotes || "- 未提供"}

上一段结尾状态（本段开头必须延续）：
${previousStateText(prevSegment)}

下一段开头（本段结尾必须为它留出行接）：
${nextSegmentText(nextSegment)}

已附加图片（按顺序）：
${visionText(visionItems)}

${visionItems.length ? "优先查看第 1 张图片：它是起始帧或上一段尾帧，其中的人物姿势、朝向和相对位置是事实依据；修正时不能改变图片中已经确定的姿势和朝向，只能修正文字描述与图片不一致的地方。" : ""}
${continuityAuthorityText(prevSegment, visionItems)}

剧情原文：
${segment.storyText || "- 未提供"}

逻辑检查发现的问题：
${issues}

当前导演细化信息：
- 主视角机位：${segment.primaryCamera || segment.camera || "未提供"}${segment.cameraDesc ? `（${segment.cameraDesc}）` : ""}
- 内容分类：${segment.contentType || "动作"}
- 台词：\n${dialogueLines}
- 开始站位：\n${positions}
- 结尾站位：\n${endingPositions}
- 位移/姿态变化：\n${stateChanges}
- 传给下一段状态：${segment.nextStateSummary || "- 未提供"}
- 尾帧预描写：${segment.tailFramePrediction || "- 未提供"}
- 机位时间线：\n${describeShots(segment.shots)}

请只修正上述问题，输出修正后的完整导演细化 JSON。`;
}

function buildOriginalSystem() {
  return `你是剧本原文逻辑检查员。优先以“剧本全局说明”和“上一段结尾状态”为第一优先逻辑。当前分段已经做过一次导演细化修复，但复查仍冲突，怀疑冲突来自原文本身。
你的任务：只检查当前分段的剧情原文，找出原文中造成逻辑冲突的具体句子，并给出最小修改建议。
规则：
1. 优先依据全局说明中的机位布局、术语表和上一段结尾状态判断；不要为了迁就原文而破坏站位、朝向和接触关系。
2. 只针对原文句子的朝向、站位、接触关系、缺少过渡动作、机位描述与画面逻辑矛盾等问题，给出“原句 → 建议改句”。
3. 不要修改导演细化字段，不要输出完整剧本，不要新增剧情。
4. fixPoints 中 sentence 必须是原文中的原句（逐字匹配），replacement 是最小改动后的句子，reason 写清与上一段/全局说明的冲突点。
如果 hasIssue 为 true，fixPoints 必须至少给出一条可逐字匹配的原文句子，replacement 是最小改动，不要输出解释。
只输出 JSON：{ "hasIssue": true, "issues": "冲突说明（80 字以内）", "fixPoints": [{ "sentence": "原文原句", "replacement": "建议修改后的句子", "reason": "冲突点（60 字以内）" }] }`;
}

function buildOriginalUser({ segment, prevSegment, issues, globalNotes, visionItems = [] }) {
  return `剧本全局说明（第一优先）：
${globalNotes || "- 未提供"}

上一段结尾状态（第一优先）：
${previousStateText(prevSegment)}

已附加图片（按顺序）：
${visionText(visionItems)}

${visionItems.length ? "优先查看第 1 张图片：它是起始帧或上一段尾帧，其中的人物姿势、朝向和相对位置是事实依据；不能因为文字或姿势术语而判定图片里的姿势“错误”。" : ""}
${continuityAuthorityText(prevSegment, visionItems)}

当前分段剧情原文：
${segment.storyText || "- 未提供"}

导演细化修复后仍存在的逻辑冲突：
${issues}

请找出原文中导致冲突的具体句子，输出 JSON。`;
}

function normalizeFixPoints(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((item) => ({
      sentence: String(item.sentence || "").trim(),
      replacement: String(item.replacement || item.suggested || "").trim(),
      reason: String(item.reason || "").trim(),
    }))
    .filter((item) => item.sentence && item.replacement);
}

async function checkOriginalText({
  segment,
  prevSegment,
  issues,
  settings,
  globalNotes,
  visionItems = [],
}) {
  const raw = await chatJsonLogic({
    system: buildOriginalSystem(),
    user: buildOriginalUser({ segment, prevSegment, issues, globalNotes, visionItems }),
    settings,
    images: visionItems.map((item) => item.path),
    maxTokens: 4096,
  });
  return {
    hasIssue: raw.hasIssue !== false,
    issues: String(raw.issues || ""),
    fixPoints: normalizeFixPoints(raw.fixPoints),
  };
}

function mergeRepairResult(segment, raw) {
  const next = { ...segment };
  if (raw.primaryCamera) next.primaryCamera = String(raw.primaryCamera);
  if (raw.cameraDesc) next.cameraDesc = String(raw.cameraDesc);
  if (Array.isArray(raw.shots)) {
    if (raw.shots.length) {
      const previous = Array.isArray(segment.shots) ? segment.shots : [];
      next.shots = normalizeShots(
        raw.shots,
        raw.primaryCamera || segment.primaryCamera || segment.camera,
        segment.startTime,
        segment.endTime,
      ).map((shot, index) => {
        const before = previous[index] || {};
        // 修复轮的任务是"只修正有问题的字段"，它回写的 shots 里通常不带 A13 新出的几列；
        // 不按镜序补回来，一次逻辑/机位修复就会把焦段、空间类型、光线、纵深、运镜理由整段抹掉。
        return {
          ...shot,
          lens: shot.lens || String(before.lens || ""),
          spaceType: shot.spaceType || String(before.spaceType || ""),
          lighting: shot.lighting || String(before.lighting || ""),
          depthLayers: shot.depthLayers || String(before.depthLayers || ""),
          paceReason: shot.paceReason || String(before.paceReason || ""),
        };
      });
    }
  }
  if (Array.isArray(raw.characterPositions)) {
    next.characterPositions = normalizeCharacterPositions(raw.characterPositions);
  }
  if (Array.isArray(raw.endingPositions)) {
    next.endingPositions = normalizeCharacterPositions(raw.endingPositions);
  }
  if (Array.isArray(raw.stateChanges)) {
    next.stateChanges = normalizeStateChanges(raw.stateChanges);
  }
  if (raw.nextStateSummary) next.nextStateSummary = String(raw.nextStateSummary);
  if (raw.tailFramePrediction) next.tailFramePrediction = String(raw.tailFramePrediction);
  if (Array.isArray(raw.dialogueLines)) {
    next.dialogueLines = normalizeDialogueLines(raw.dialogueLines);
  }
  if (["台词", "动作", "台词+动作"].includes(raw.contentType)) {
    next.contentType = raw.contentType;
  }
  return next;
}

async function detectSegment({ segment, prevSegment, nextSegment, settings, globalNotes, visionItems = [] }) {
  const raw = await chatJsonLogic({
    system: buildDetectionSystem(),
    user: buildDetectionUser({ segment, prevSegment, nextSegment, globalNotes, visionItems }),
    settings,
    images: visionItems.map((item) => item.path),
    maxTokens: 4096,
  });
  return {
    ok: raw.ok !== false,
    issues: String(raw.issues || ""),
  };
}

async function repairSegmentLogic({
  segment,
  issues,
  settings,
  globalNotes,
  prevSegment,
  nextSegment,
  visionItems = [],
}) {
  const raw = await chatJsonLogic({
    system: buildRepairSystem(),
    user: buildRepairUser({ segment, issues, globalNotes, prevSegment, nextSegment, visionItems }),
    settings,
    images: visionItems.map((item) => item.path),
    maxTokens: 8192,
  });
  const fixed = mergeRepairResult(segment, raw);
  const positionAdditions = Array.isArray(raw.cameraPositionAdditions)
    ? raw.cameraPositionAdditions.map((item) => String(item || "").trim()).filter(Boolean)
    : [];
  if (positionAdditions.length) {
    fixed.globalNotes = `${fixed.globalNotes || ""}\n\n## 机位补充（逻辑检测生成）\n${positionAdditions.join("\n")}`.trim();
  }
  return fixed;
}

async function processSegment(segment, index, allSegments, settings, globalNotes, images = []) {
  const prevSegment = index > 0 ? allSegments[index - 1] : null;
  const nextSegment = index < allSegments.length - 1 ? allSegments[index + 1] : null;
  const current = { ...segment, globalNotes: globalNotes || segment.globalNotes };
  const visionItems = visionImagesForSegment(current, index, images);
  const title = segment.title || `片段${index + 1}`;
  let first;
  try {
    first = await detectSegment({
      segment: current,
      prevSegment,
      nextSegment,
      settings,
      globalNotes,
      visionItems,
    });
  } catch (error) {
    return {
      segment: current,
      issue: {
        index,
        segmentId: segment.id,
        title,
        issues: error.message,
        resolved: false,
        fixedBy: null,
        error: true,
      },
    };
  }
  if (first.ok || !first.issues) {
    return { segment: current, issue: null };
  }

  const issue = {
    index,
    segmentId: segment.id,
    title,
    issues: first.issues,
    resolved: false,
    fixedBy: null,
  };
  let fixed = current;
  const logicModel = String(settings.llm?.logicModel || "").trim();
  if (!logicModel) {
    return { segment: fixed, issue };
  }
  try {
    fixed = await repairSegmentLogic({
      segment: fixed,
      issues: first.issues,
      settings,
      globalNotes,
      prevSegment,
      nextSegment,
      visionItems,
    });
    issue.fixedBy = "27B";
    const second = await detectSegment({
      segment: fixed,
      prevSegment,
      nextSegment,
      settings,
      globalNotes,
      visionItems,
    });
    if (second.ok) {
      issue.resolved = true;
      return { segment: fixed, issue };
    }
    issue.issues = second.issues || first.issues;
    try {
      const originalCheck = await checkOriginalText({
        segment: fixed,
        prevSegment,
        issues: issue.issues,
        settings,
        globalNotes,
        visionItems,
      });
      issue.originalFixes = originalCheck.fixPoints || [];
      if (originalCheck.issues && !issue.originalFixes.length) {
        issue.issues = originalCheck.issues;
      }
    } catch (originalError) {
      issue.originalError = originalError.message;
    }
  } catch (error) {
    issue.error = true;
    issue.issues = `${issue.issues}；修复失败：${error.message}`;
  }
  return { segment: fixed, issue };
}

function attachLogicCheck(result) {
  const issue = result.issue;
  const passed = issue ? issue.resolved === true : true;
  return {
    ...result.segment,
    logicCheck: issue
      ? {
          passed,
          issues: issue.issues || "",
          fixedBy: issue.fixedBy || null,
          error: Boolean(issue.error),
          originalFixes: issue.originalFixes || [],
        }
      : { passed: true, issues: "", fixedBy: null, error: false, originalFixes: [] },
    cameraCheck: {
      passed,
      issues: issue?.issues || "",
      fixedBy: issue?.fixedBy || null,
      error: Boolean(issue?.error),
    },
  };
}

export async function checkSegmentsLogic({
  segments,
  story,
  notes,
  settings,
  demoMode,
  sequential = true,
  onlyFailed = false,
  segmentIds = [],
  images = [],
}) {
  if (demoMode) return { segments, issues: [] };
  const cleanNotes = String(notes || "").trim();
  const idSet =
    Array.isArray(segmentIds) && segmentIds.length
      ? new Set(segmentIds.map(String))
      : null;
  const isTarget = (segment) =>
    idSet
      ? idSet.has(String(segment.id))
      : onlyFailed
        ? Boolean(segment.logicCheck && segment.logicCheck.passed === false)
        : true;

  if (!sequential) {
    // 上限跟随全局 LLM 并发（settings.llm.maxConcurrency，用户定稿 2026-09-15 取 3）：
    // 此前这里硬写 Math.min(2, …)，即使全局放到 3，逻辑检查也永远只跑 2 条，白留一条车道。
    const concurrency = Math.max(1, Math.min(3, Number(settings.llm?.maxConcurrency) || 4));
    const results = await mapWithConcurrency(segments, concurrency, (segment, index) =>
      processSegment(segment, index, segments, settings, cleanNotes, images),
    );
    return {
      segments: results.map(attachLogicCheck),
      issues: results.map((item) => item.issue).filter(Boolean),
    };
  }

  const working = segments.map((segment) => ({ ...segment }));
  const results = [];
  let previousChanged = false;
  const cascade = !idSet;
  for (let i = 0; i < working.length; i += 1) {
    const segment = working[i];
    const needsCheck = (cascade && previousChanged) || isTarget(segment);
    if (!needsCheck) {
      results.push({ segment, issue: null });
      previousChanged = false;
      continue;
    }
    const rawResult = await processSegment(segment, i, working, settings, cleanNotes, images);
    const updated = attachLogicCheck(rawResult);
    results.push({ segment: updated, issue: rawResult.issue });
    working[i] = updated;
    const beforePassed = segment.logicCheck?.passed;
    const afterPassed = updated.logicCheck?.passed;
    previousChanged = cascade
      ? Boolean(rawResult.issue) || beforePassed !== afterPassed
      : false;
  }
  return {
    segments: results.map((item) => item.segment),
    issues: results.map((item) => item.issue).filter(Boolean),
  };
}

// 机位检查员的第 1 条按用户 2026-09-15 的口径写：判据是**表现目的/调度动机**，不是"机位必须不一样"，
// 也不是镜头数。定稿原文：「镜头切不切要看表现目的，而不是方式……15 秒是 3—5 个镜头，给模型一定实际
// 发挥的空间，甚至在实际电影的运镜逻辑里面还有超长镜头或者一镜到底……规则是死的，但那也只是一种参考而已」。
// 检查员只该判"没有表现目的的复制式重复"：不能因为连续多镜沿用同一机位、镜头数少或镜头很长就报问题——
// 那样只会把模型逼向无动机的乱切，反而不如沿用。数字一律写成"通常…但这只是参考"。
function buildCameraSystem() {
  return `你是 MiniMax H3 机位检查员。检查分段导演细化中的机位时间线（shots）是否满足机位规则。
规则：
0. 不要依据原文正文里的“A机/B机/D机切…”等机位/镜头标注来判定机位是否合理；这些标注只是剧本写作格式。必须以原文实际要表达的内容为基础考量：谁在做什么、谁看向谁、空间如何变化、需要给哪个反应，再由内容反推机位是否够用、是否自洽。全局说明里主动写的机位布局仍可参考。
0.5 机位描述完整性：实际通常没有全局机位布局可依赖，每个 shot 的 cameraDesc 必须自包含写清四项——机位相对场景和人物的位置、镜头看向哪里（对准哪个人物/部位/区域）、景别、运动方式（固定、推近、拉远、横移、跟拍、环绕、摇镜、俯仰，没有运动写“固定镜头”）。缺“看向哪里”或“运动方式”任一项，判定为描述不完整。
1. 必要切换看表现目的，不看数量：通常单个片段内约 2—3 个机位切点，但这只是通常经验、只作参考——**超长镜头、一镜到底都是正当的电影手法**，镜头少、镜头长都不算问题；只有引入新主体、说话权变化、视线目标变化、空间变化或时间信息变化时才切镜。连续多个 shot 展示同一内容、同一人物或同一空间时，**只要有明确调度目的（固定机位持续观察、超长镜头、一镜到底、纯表演段落）就不算问题**，不得要求合并或删除。同一场景有多个机位时，连续多镜沿用同一个机位同样不算问题：只要有切镜动机（引入新主体、说话权变化、视线目标变化、人物距离改变、道具状态改变、动作产生结果），长段对话来回切同一对机位、固定机位持续观察一个空间都是正当调度；只有既没有表现目的、也没换内容也没换角度、纯粹复制上一镜的重复才判定为问题。
2. 机位与内容自洽：必须依据全局说明中的机位定义，判断每个 shot 的机位位置、镜头方向和景别是否能拍到该镜头要展示的内容。例如要展示“女二正面”，机位必须面向女二；不能从后背/过肩位置宣称拍正面。要展示“女一表情”，机位必须能拍到女一的脸。人物朝向相对当前机位必须自洽：同一个姿势在不同机位下可以是面向或背对镜头，但机位方向与人物朝向必须匹配。逆骑乘位从正面机位看，男一在女一身后面朝镜头方向、通常被女一遮挡；不能把男一写成背对镜头，也不能因为男一不可见而判错误。
3. 台词/表演归属：说话人必须能被当前机位拍到；镜头切给说话人时，机位必须面向说话人的正面或合理角度。
4. 镜头不足：如果剧情内容需要同时/先后展示多个主体、动作、反应（原文写“D机切女二”“C机切女一表情”只说明剧情需要给女二/女一反应，不代表必须沿用这个机位名），而当前 shots 没有覆盖这些视角，判定为需要增加机位/镜头。通常单个片段内约 2—3 个 shot，但这只是通常经验、只作参考（超长镜头、一镜到底同样成立，不得因为镜头少就报问题）；新增 shot 必须写清机位相对场景的位置、镜头看向哪里、景别、运动方式和它承载的内容，不能凭空加无信息量的镜头。
5. 机位布局不足/不合理：检查现有机位位置集合（A/B/C/D机等）能否覆盖本段要表达的内容。如果某个视角没有对应机位（例如要拍女二正面但现有机位都拍不到）、或现有机位位置与内容矛盾，判定为需要新增或调整机位位置，并在 issues 里写明“建议新增 X机：位置、看向哪里、景别、运动方式、用途”。机位数量同样只是通常经验、不作硬上限：一个片段用几个机位取决于表现目的，不得因为机位数多或沿用同一机位报问题。
只输出 JSON：{ "ok": true, "issues": "没有问题，或列出最关键的 1—5 条问题，每条控制在 80 字以内；不要输出详细分析" }`;
}

function buildCameraUser({
  segment,
  prevSegment,
  nextSegment,
  globalNotes,
  visionItems = [],
}) {
  const positions = describePositions(segment.characterPositions);
  const endingPositions = describePositions(segment.endingPositions);
  const dialogueLines =
    Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
      ? segment.dialogueLines.map((line) => `- ${line}`).join("\n")
      : "- 无";
  return `机位布局（从全局说明中提取，机位位置以此为准）：
${cameraLayoutFromNotes(globalNotes) || "- 未提供机位布局"}

已附加图片（按顺序）：
${visionText(visionItems)}

${visionItems.length ? "优先查看第 1 张图片：它是起始帧或上一段尾帧，其中的人物姿势、朝向和相对位置是事实依据；不能因为文字或姿势术语而判定图片里的姿势“错误”。" : ""}
${continuityAuthorityText(prevSegment, visionItems)}

剧情原文：
${segment.storyText || "- 未提供"}

注意：原文里的机位/镜头标注不作为机位依据，只看原文实际想表达的内容。

上一段结尾状态（本段开头必须延续）：
${previousStateText(prevSegment)}

下一段开头（本段结尾要为它留出衔接）：
${nextSegmentText(nextSegment)}

本段内容分类：${segment.contentType || "动作"}
本段台词：\n${dialogueLines}
人物站位：\n${positions}
结束状态：\n${endingPositions}

当前机位时间线：
${describeShots(segment.shots)}

请检查机位切换是否必要、机位视角与要展示的内容是否自洽、镜头是否不足需要新增，输出 JSON。`;
}

function buildCameraRepairSystem() {
  return `你是 MiniMax H3 机位修正员。根据机位检查发现的问题，修正当前分段的机位时间线和主视角机位。
规则：
0. 不沿用原文正文里的“A机/B机/D机切…”等机位标注；机位以原文内容实际要表达什么为依据重新设计。全局说明里主动写的机位布局仍可参考。
1. 不必要切换：只合并/删除**没有表现目的**的复制式镜头（既没换内容也没换角度、纯粹复制上一镜）。通常单个片段约 2—3 个 shot，但这只是通常经验、只作参考——**超长镜头、一镜到底同样成立**；有调度目的的重复（固定机位持续观察一个空间、长段对话来回切同一对机位、纯表演段落）保留原样，不得合并或删除。能承载内容变化的必要镜头一律保留，不要为了少切而删掉承载新信息/新主体的必要镜头。
2. 镜头不足：如果剧情原文或内容需要增加视角/机位，可以新增 shot；镜头数没有硬上限（通常约 2—3 个，只作参考），新增镜头必须写清机位相对场景的位置、镜头看向哪里、景别、运动方式和它承载的内容。
3. 机位与内容自洽：根据剧情内容和全局说明修正机位名称、位置、镜头看向哪里、景别和运动方式（固定/推近/跟拍等），确保每个 shot 能拍到它要展示的主体、朝向、表情、动作和对白；描述不完整的 shot 补全缺失项。
4. 修改后 startTime/endTime 必须连续覆盖整段时长，不留缺口；不改变剧情、台词原文和人物关系。
5. 如果某镜的机位与内容矛盾，优先修正机位或镜头描述，而不是改写剧情。
6. 如果检查建议新增机位位置，可以定义并使用新机位（如 E机），在 cameraDesc 写清位置、看向哪里、景别、运动方式和用途，并把新增机位写入 cameraPositionAdditions 数组。
只输出 JSON：
{
  "primaryCamera": "",
  "cameraDesc": "",
  "shots": [{"index": 1, "camera": "", "cameraDesc": "", "startTime": "00:00", "endTime": "00:08", "action": "", "dialogue": "", "performance": ""}],
  "cameraPositionAdditions": ["E机：位置、方向、景别、用途"]
}`;
}

function buildCameraRepairUser({
  segment,
  issues,
  globalNotes,
  prevSegment,
  nextSegment,
  visionItems = [],
}) {
  const positions = describePositions(segment.characterPositions);
  const endingPositions = describePositions(segment.endingPositions);
  const dialogueLines =
    Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
      ? segment.dialogueLines.map((line) => `- ${line}`).join("\n")
      : "- 无";
  return `机位布局（从全局说明中提取，机位位置以此为准）：
${cameraLayoutFromNotes(globalNotes) || "- 未提供机位布局"}

上一段结尾状态（本段开头必须延续）：
${previousStateText(prevSegment)}

下一段开头（本段结尾要为它留出衔接）：
${nextSegmentText(nextSegment)}

注意：原文里的机位/镜头标注不作为机位依据，只看原文实际想表达的内容。

已附加图片（按顺序）：
${visionText(visionItems)}

${visionItems.length ? "优先查看第 1 张图片：它是起始帧或上一段尾帧，其中的人物姿势、朝向和相对位置是事实依据；修正时不能改变图片中已经确定的姿势和朝向。" : ""}

机位检查发现的问题：
${issues}

本段内容分类：${segment.contentType || "动作"}
本段台词：\n${dialogueLines}
人物站位：\n${positions}
结束状态：\n${endingPositions}

当前机位时间线：
${describeShots(segment.shots)}

请只修正机位相关问题，输出修正后的 JSON。`;
}

function attachCameraCheck(result) {
  const issue = result.issue;
  return {
    ...result.segment,
    cameraCheck: issue
      ? {
          passed: issue.resolved === true,
          issues: issue.issues || "",
          fixedBy: issue.fixedBy || null,
          error: Boolean(issue.error),
        }
      : { passed: true, issues: "", fixedBy: null, error: false },
  };
}

async function processCameras(segment, index, allSegments, settings, globalNotes, images = []) {
  const prevSegment = index > 0 ? allSegments[index - 1] : null;
  const nextSegment =
    index < allSegments.length - 1 ? allSegments[index + 1] : null;
  const current = { ...segment, globalNotes: globalNotes || segment.globalNotes };
  const visionItems = visionImagesForSegment(current, index, images);
  const title = segment.title || `片段${index + 1}`;
  let first;
  try {
    first = await chatJsonLogic({
      system: buildCameraSystem(),
      user: buildCameraUser({
        segment: current,
        prevSegment,
        nextSegment,
        globalNotes,
        visionItems,
      }),
      settings,
      images: visionItems.map((item) => item.path),
      maxTokens: 4096,
    });
  } catch (error) {
    return {
      segment: current,
      issue: {
        index,
        segmentId: segment.id,
        title,
        issues: error.message,
        resolved: false,
        fixedBy: null,
        error: true,
      },
    };
  }
  const firstIssues = String(first.issues || "").trim();
  if (!firstIssues) {
    return { segment: current, issue: null };
  }
  const issue = {
    index,
    segmentId: segment.id,
    title,
    issues: firstIssues,
    resolved: false,
    fixedBy: null,
  };
  let fixed = current;
  try {
    const raw = await chatJsonLogic({
      system: buildCameraRepairSystem(),
      user: buildCameraRepairUser({
        segment: fixed,
        issues: issue.issues,
        globalNotes,
        prevSegment,
        nextSegment,
        visionItems,
      }),
      settings,
      images: visionItems.map((item) => item.path),
      maxTokens: 8192,
    });
    fixed = mergeRepairResult(fixed, raw);
    issue.fixedBy = "27B";
    const positionAdditions = Array.isArray(raw.cameraPositionAdditions)
      ? raw.cameraPositionAdditions.map((item) => String(item || "").trim()).filter(Boolean)
      : [];
    if (positionAdditions.length) {
      fixed = {
        ...fixed,
        globalNotes: `${fixed.globalNotes || ""}\n\n## 机位补充（自检生成）\n${positionAdditions.join("\n")}`.trim(),
      };
      issue.cameraPositions = positionAdditions;
    }
    issue.resolved = true;
  } catch (error) {
    issue.error = true;
    issue.issues = `${issue.issues}；修复失败：${error.message}`;
  }
  return { segment: fixed, issue };
}

export async function checkSegmentsCameras({
  segments,
  story,
  notes,
  settings,
  demoMode,
  images = [],
  segmentIds = [],
  // 全片镜头语言（visualBible.cameraLanguage）：本函数作用域里没有 job，由调用方（/api/camera-check）
  // 从任务上下文取出后传入。不传＝空串＝判定与改动前逐字一致（见 notes.js isFreeCameraMode 注释）。
  cameraLanguage = "",
}) {
  if (demoMode) return { segments, issues: [] };
  const cleanNotes = String(notes || "").trim();
  const idSet =
    Array.isArray(segmentIds) && segmentIds.length
      ? new Set(segmentIds.map(String))
      : null;
  const results = [];
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    if (idSet && !idSet.has(String(segment.id))) {
      results.push({ segment, issue: null, processed: false });
      continue;
    }
    const manualExempt = segment.manualCameras === true;
    const noShots = !Array.isArray(segment.shots) || !segment.shots.length;
    const freeCamera = isFreeCameraMode(segment.globalNotes || cleanNotes, cameraLanguage);
    if (freeCamera || manualExempt || noShots) {
      results.push({ segment, issue: null, processed: false });
      continue;
    }
    results.push(
      {
        ...(await processCameras(
          segment,
          index,
          segments,
          settings,
          cleanNotes,
          images,
        )),
        processed: true,
      },
    );
  }
  return {
    segments: results.map((item) =>
      item.processed ? attachCameraCheck(item) : item.segment,
    ),
    issues: results.map((item) => item.issue).filter(Boolean),
    cameraPositions: results.flatMap(
      (item) => item.issue?.cameraPositions || [],
    ),
  };
}

export function applyOriginalFixes(story, segments, fixes) {
  let nextStory = String(story || "");
  const fixesBySegment = new Map();
  for (const fix of fixes || []) {
    const sentence = String(fix.sentence || "").trim();
    const replacement = String(fix.replacement || "").trim();
    if (!sentence || !replacement) continue;
    nextStory = nextStory.split(sentence).join(replacement);
    const segmentId = String(fix.segmentId || "");
    if (!segmentId) continue;
    if (!fixesBySegment.has(segmentId)) fixesBySegment.set(segmentId, []);
    fixesBySegment.get(segmentId).push({ sentence, replacement });
  }
  const nextSegments = segments.map((segment) => {
    const list = fixesBySegment.get(String(segment.id)) || [];
    if (!list.length) return segment;
    let text = String(segment.storyText || "");
    for (const item of list) {
      text = text.split(item.sentence).join(item.replacement);
    }
    return { ...segment, storyText: text };
  });
  return { story: nextStory, segments: nextSegments };
}
