// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
import path from "node:path";
import * as agent from "../agent.js";
import { chatJsonLogic } from "../llm.js";
import { normalizeCharacterPositions } from "./dialogue.js";

export function applyTailFrameRevision(segment, check, next = null, { nextContinues = false } = {}) {
  if (!check) return;
  if (check.revisedTailFramePrediction) {
    segment.tailFramePrediction = check.revisedTailFramePrediction;
  }
  // 落位继承：ok=true 时实际画面就是事实（actual 优先）；ok=false 时画面违背剧情，以剧情修正为准（revised 优先）
  const actual = Array.isArray(check.actualEndingPositions) && check.actualEndingPositions.length
    ? check.actualEndingPositions
    : null;
  const revised = Array.isArray(check.revisedEndingPositions) && check.revisedEndingPositions.length
    ? check.revisedEndingPositions
    : null;
  const finalPositions = check.ok === false ? revised || actual : actual || revised;
  if (finalPositions) {
    segment.endingPositions = finalPositions;
    // 下一段**接着本段演**（延续）才继承本段的实际落位；下一段是与本段无关的硬启动新场景时
    // 不继承——它自己会重新摆一张位置关系图（判据见 chains.js continuesFromPrevious，
    // 用户 2026-09-17 定稿）。此前这里看的是 newScene 标志，而 newScene=false 并不代表"接着演"。
    if (next && nextContinues) {
      next.characterPositions = finalPositions;
    }
  }
  if (check.revisedNextStateSummary) {
    segment.nextStateSummary = check.revisedNextStateSummary;
  }
}

// 第三期 3.3：道具核对文本（拼进视觉校验 user 尾部，动态区不碰 system）。
// 口径：settings.qc.propCheck 默认开（显式 false 才关）；只核对本段文本命中的 recurring 道具。
export function propCheckBlock(job, segment) {
  if (job?.settings?.qc?.propCheck === false) return "";
  const props = Array.isArray(job?.props) ? job.props : [];
  if (!props.length) return "";
  const segText = `${segment?.storyText || ""} ${segment?.summary || ""} ${(segment?.dialogueLines || []).join(" ")}`;
  const hit = props.filter((p) => p.recurring === true && p.name && segText.includes(String(p.name)));
  if (!hit.length) return "";
  return `

【道具核对】本段剧情出现以下反复出现的关键道具，请逐项核对画面中道具的形状、颜色、材质是否与描述一致。任何一项发生突变（例如火把变成金属棍、玉佩变成戒指、颜色/形状明显改变）时 ok=false，issues 写明是哪个道具、大约第几张图/几秒处突变：
${hit.map((p) => `- ${p.name}：${String(p.description || "").slice(0, 120)}`).join("\n")}`;
}

// 期4：转场核对文本（拼进尾帧校验 user 尾部，动态区不碰 system）。
// 仅当本段是换场段（transitionRegistry 有对应 segmentIndex 条目）时提供，触发 system 规则14。
export function transitionCheckBlock(job, segment) {
  const transitions = job?.registries?.transitionRegistry?.transitions;
  if (!Array.isArray(transitions) || !transitions.length) return "";
  const idx = (job?.segments || []).findIndex((s) => s && s.id === segment?.id);
  if (idx < 0) return "";
  const entry = transitions.find((t) => Number(t.segmentIndex) === idx);
  if (!entry || !entry.description) return "";
  return `

【本段转场设计】本段从上一场景「${entry.fromScene}」换入新场景「${entry.toScene}」，段首须按此转场执行：手法=「${entry.technique}」；衔接设计=「${entry.description}」。请按规则14判定段首转场是否落地（只看衔接，不据此判尾帧）。`;
}

export async function validateTailFrame({
  job = null,
  segment,
  tailFramePath,
  settings,
  visionImages,
  contextImages = [],
  contextImageLabels = [],
  visionImageLabels = [],
  previousStateText = "",
  promptBody = "",
  signal,
}) {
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
  const system = `你是 H3 视频尾帧检查员。判断标准只有一个：实际尾帧是否达到剧情原文想表达的结果，并符合本段起始状态、位移/姿势变化、上一段尾帧或起始帧的连续性。
判断规则：
0. 先核对本段尾帧预描写与本段起始状态/上一段结尾状态是否自洽。如果预描写把“逆骑乘位”写成“正面骑乘位”、把坐姿写成站姿、把人物相对朝向反转，或逆骑乘位中女一的手放在男一肩颈/胸口/脸上，且原文没有明确过渡动作，说明预描写本身错误：即使实际画面符合这个错误的预描写，ok 也必须为 false。
1. 必须结合实际尾帧图片判断，不要用尾帧预描写文字作为硬标准。预描写只是辅助参考，措辞不标准、术语写反、提示词文字与预描写不一致，都不能单独判定失败。
2. 判断实际画面中的人物相对位置、朝向、接触关系、姿势变化、场景和连续性是否与原文想表达的内容一致。如果实际画面符合原文意图，ok=true。
3. 只有实际画面确实违背剧情原文或人物状态逻辑（例如该逆骑乘位却拍成正骑乘位、该坐姿却站姿、位置跳变无过渡、人物朝向与空间关系矛盾）时，ok=false。某角色被其他人物或物体遮挡导致不可见，不自动判失败，除非原文明确要求该角色必须可见。
4. 如果实际画面正确，但尾帧预描写文字本身需要修正，predictionCorrect=false，revisedTailFramePrediction 给出修正后的文字即可，ok 仍为 true。
5. 站位姿势必须写清人物相对位置、身体朝向、接触部位和动作路径；不能只写"骑乘位""背后抱"等术语。<Picture 1> 始终是系统提供的本段起始帧，不得引用其它段落或历史画面作为姿态依据。重点核对人物相对当前机位/画面的朝向、双方接触部位和视线目标（多人同框时互相对看或看向主体，不无故看镜头）。
6. 运镜容差：推近、拉远、摇移、环绕等运镜会让实际尾帧的景别/构图与起始帧不同，这本身不是失败理由。只有当镜头时间轴要求固定机位/固定景别、画面却出现无过渡硬切跳变，或画面内容（人物位置、朝向、接触关系、在场人物）发生违背原文的跳变时，才因机位/构图判 ok=false。景别从起始帧的中景缓推到更紧的景别属于正常运镜发展，不判失败——但如果最终尾帧因此落在特写/近景，按规则 10 处理。
7. 首尾呼应与复读的区分（重要）：本段视频时长内有镜头设计和过程发展（本段镜头设计中包含运镜——横移/推拉/摇移/环绕/跟拍——或多个镜头切换，即 [Shot 2]、[Shot 3] 等多镜头结构）时，实际尾帧的构图与起始帧相近是"首尾呼应定场"的合法手法，绝不能判为复读——视频中间已有可感知的镜头运动和内容发展，尾帧回到宽景只是收束。只有当整段设计就是单一固定机位、无任何运镜和切镜，且实际尾帧与起始帧人物姿态、机位、构图几乎相同（只有呼吸、汗液等轻微差异）时，才判为静态复读，ok=false，并在 promptFeedback 中要求下一版改变结尾姿态、机位或构图。判定时先读本段镜头设计文本，再下结论。
8. 图片识别防混淆（最高优先级）：传入的图片按顺序编号，第 1 张永远是待检查的本段实际尾帧，是唯一的判定对象；第 2 张起是上一段尾帧/起始帧或角色、场景参考图，只用于连续性对比和身份识别。判定和 issues 描述只能针对第 1 张图；绝不能把参考图（尤其是无人的场景图）当成实际尾帧来描述或判失败。
9. 视线独立判定（不依赖预描写是否提及）：逐一检查实际尾帧中每个人物的眼睛朝向。只要画面里存在互动对象（对方人物、被触碰的身体部位、被操作的物体）或明确的事件方向，人物的眼睛却明显对准镜头/观众方向（直视镜头、对观众微笑、对观众表演），且本段原文没有明确要求该角色对镜头说话，就必须判 ok=false，issues 写明"人物看向镜头而非看向XX"。视线看向画外声源方向、看向画面边缘外的进出画人物、闭眼、低头看接触部位都合法；只有眼睛明确对准观众方向才算违规。多人同框时互相对看或看向主体，倾听者看向说话者。
10. 尾帧景别独立判定（不依赖预描写是否提及，按构图判定不看景别标签）：检查实际尾帧的画面构图。判定标准：①主要人物是否膝盖以上或全身入画；②画面边缘或背景是否有至少一个环境参照物（门、墙、家具、道具、另一人物）可辨识。如果尾帧是面部、头肩或身体局部占满画面的特写/近景——包括仅头部、肩部和躯干入画、台面只有一小条边缘可见的情况——判 ok=false，issues 写明"尾帧为特写/近景，缺少全局位置信息"，promptFeedback 写"结尾必须拉回或切出到人物膝盖以上/全身入画、且环境参照物（门/墙/道具/另一人物）可辨识的构图；推近面部的运镜只能放在段中"。尾帧满足上述两条标准时，即使景别比起始紧，也不违反本条。只有本段是纯转场空镜（画面中没有任何人物）时本条不适用。
11. 实际落位读取（与 ok 判定无关，必须总是执行）：仔细观察第 1 张图（本段实际尾帧）中每个人物，把画面里真实呈现的人物位置读出来写进 actualEndingPositions——每人一条：name（人物名，按剧情原文人物对号）、position（人物在画面/场景中的真实位置与相对当前机位的朝向：面向镜头/背对镜头/侧对镜头，以及相对其他人物的方位：前方/后方/侧方）、state（画面中真实的姿态、动作与接触部位，如坐姿/站姿/骑乘/半跪、手放哪里）。描述的是画面事实，不是剧情应该怎样；人物被部分遮挡时按可见部分如实描述（写明"上半身被门框遮挡"之类）。画面中没有人物则输出空数组。
12. 图片记忆判定（与 ok 判定无关，必须总是执行）：判断第 1 张图（本段实际尾帧）能否作为下一段的全景人物关系"图片记忆"锚点——标准：主要人物同框、膝盖以上或全身入画、画面边缘或背景可辨识至少一个环境参照物（门/墙/家具/道具/另一人物）、无重大遮挡、能看清每个人物的相对站位与朝向。满足则 anchorUsable=true（下一段直接以尾帧作为记忆锚点）；不满足则 false。
13. 肢体数量硬性检查（最高优先级，逐人清点）：数第 1 张图里每个人物的腿和手臂——正常成人 2 腿 2 臂。某人物出现 3 条及以上的腿/臂（第三条腿从腰侧/背后伸出、两人纠缠处数出 3 条腿、多余的脚悬在体侧），ok=false，issues 写明"人物XX有 N 条腿/臂"，promptFeedback 写"该人物只有两条腿，明确每条腿归属谁、把旁观者挪出接触区"。遮挡只会让腿看不见、绝不会变多，多出来的肢体一定是畸变或错误人物。即使画面其他方面全部合格也必须判 false。残影豁免：若原文/提示词在本段结尾描述了该人物的腿部动作（迈步、抬腿、转身、起身），单帧里随动作位移的多余腿可能是运动残影，不判失败；若人物尾帧处于静止定格姿态且多余肢体形态稳定清晰（有明确的脚、裤腿、与身体连接处），则为畸变，判 false。单帧确实分不清残影与畸变时，ok=true 但在 issues 写明「尾帧疑似多余肢体（无法区分残影）」，由逐秒过程帧校验做最终判定。
14. 转场落地判定（仅当下方提供"本段转场设计"时执行，只针对段首不针对尾帧）：本段从上一场景换入新场景，开头按转场设计执行。检查镜头时间轴与提示词证据：段首画面是否体现转场手法（如声音先行=段首新场景底噪/画外音先入；遮挡转场=前景物扫过；动作承接=衔接动作）；转场后是否迅速确立新场景空间、没有把上一场景的家具/光线长期残留。若段首直接以旧场景画面硬跳进新场景且无任何衔接元素，判 ok=false，issues 写明"转场未落地：期望手法XX，实际无衔接"，promptFeedback 写"段首必须按转场设计执行衔接后再进入新场景"。本条只判定段首转场是否执行，尾帧判定仍按前述规则。
只输出 JSON：
{
  "ok": true,
  "predictionCorrect": true,
  "issues": "没有问题，或列出实际画面与原文意图的差异",
  "revisedTailFramePrediction": "如果预描写文字需要修正，给出修正后的完整预描写；否则填空字符串",
  "revisedEndingPositions": [],
  "actualEndingPositions": "从实际尾帧画面读出的人物真实落位数组（规则11），每项 {name, position, state}；画面无人则空数组",
  "revisedNextStateSummary": "",
  "promptFeedback": "如果实际画面没达到原文意图，写出需要强化进提示词的约束",
  "anchorUsable": false
}
不要输出其他字段。`;
  const imageEntries = [];
  if (tailFramePath) {
    imageEntries.push({ path: tailFramePath, label: "待检查的本段实际尾帧（唯一判定对象）" });
  }
  (contextImages || []).forEach((item, index) => {
    if (imageEntries.length >= 8) return;
    imageEntries.push({
      path: item,
      label: `${contextImageLabels[index] || "上一段尾帧/起始帧"}（连续性对比用，不是本段画面）`,
    });
  });
  (visionImages || []).forEach((item, index) => {
    if (imageEntries.length >= 8) return;
    imageEntries.push({
      path: item,
      label: `${visionImageLabels[index] || "参考图"}（场景/角色参考图，仅供识别身份与场景，不是本段画面）`,
    });
  });
  const images = imageEntries.map((entry) => entry.path);
  const imageManifest = imageEntries
    .map((entry, index) => `第 ${index + 1} 张：${entry.label}`)
    .join("\n");
  const user = `剧情原文：
${segment.storyText || "- 未提供"}

上一段结尾状态 / 本段起始状态（本段起始必须延续，第一优先）：
${previousStateText || "- 未提供"}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

本段 ${Number(segment.durationSeconds) || 10} 秒检测说明：
${segment.fitCheck ? `${segment.fitCheck.fits ? "通过" : "未通过"}，${segment.fitCheck.reason || ""}` : "- 未检测"}

本段起始状态：
${positions}

本段结束状态：
${endingPositions}

本段尾帧预描写：
${segment.tailFramePrediction || "- 未提供"}

本段镜头时间轴（判断尾帧景别/构图是否属于计划内运镜的依据）：
${
  Array.isArray(segment.shots) && segment.shots.length
    ? segment.shots
        .map(
          (shot, index) =>
            `- 镜头${index + 1}（约 ${shot.startTime}—${shot.endTime}）：${shot.cameraDesc || "机位未说明"}${shot.action ? `，动作：${shot.action}` : ""}`,
        )
        .join("\n")
    : "- 未提供"
}

本段实际渲染提示词中的镜头设计（视频真实执行的运镜与切镜方案，判断首尾呼应是否合法的依据）：
${
  promptBody
    ? String(promptBody)
        .slice(0, 4000)
        .replace(/\n+/g, "\n")
    : "- 未提供"
}

传给下一段的状态：
${segment.nextStateSummary || "- 未提供"}

本段位移 / 姿势变化：
${stateChanges}

待检查的实际尾帧、上一段尾帧/起始帧和参考图已按顺序作为图片传入。图片清单（编号与你收到的图片顺序一一对应）：
${imageManifest}

判定规则：只有第 1 张图（待检查的本段实际尾帧）是判定对象，ok/不ok 只针对它；第 2 张起是历史帧或参考图，只用于连续性对比和身份识别，绝不能当成实际尾帧来描述或判定。请结合第 1 张图判断是否达到原文想表达的结果；预描写文字只作辅助，不作为硬标准，输出 JSON。${propCheckBlock(job, segment)}${transitionCheckBlock(job, segment)}`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    images,
    signal,
  });
  return {
    ok: result.ok !== false,
    predictionCorrect: result.predictionCorrect !== false,
    issues: String(result.issues || ""),
    revisedTailFramePrediction: String(result.revisedTailFramePrediction || ""),
    revisedEndingPositions: normalizeCharacterPositions(result.revisedEndingPositions),
    actualEndingPositions: normalizeCharacterPositions(result.actualEndingPositions),
    revisedNextStateSummary: String(result.revisedNextStateSummary || ""),
    promptFeedback: String(result.promptFeedback || ""),
    anchorUsable: result.anchorUsable === true,
  };
}

export async function classifyTailMismatch({
  job = null,
  segment,
  tailFramePath,
  previousTailFramePath,
  settings,
  visionImages,
  visionImageLabels = [],
  signal,
}) {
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
  const system = `你是 H3 尾帧纠错分析员。实际生成的尾帧没有达到剧情原文想表达的结果。你需要找出实际画面与原文意图的具体差异，并输出 JSON：
{
  "predictionCorrect": true,
  "issues": "实际画面与原文意图的具体差异，包括人物位置、朝向、姿态、景别、光线",
  "revisedTailFramePrediction": "如果预描写文字本身需要修正，给出修正后的完整尾帧预描写；否则填空字符串",
  "revisedEndingPositions": [],
  "revisedNextStateSummary": "",
  "promptFeedback": "写出必须强化进提示词的约束，例如明确人物朝向、接触关系、站位、动作结束姿态"
}

判断规则：
1. 先结合实际尾帧图片、剧情原文、本段起始状态、位移变化和上一段尾帧，判断实际画面哪里不符合原文想表达的结果；预描写文字只作辅助，不作为硬标准。
2. 如果实际画面方向或姿势与原文意图相反，predictionCorrect 只表示预描写文字是否需要修正：文字正确就 true，文字也需要修正就 false。不要因为文字措辞不标准而判定画面失败。
3. 朝向必须写清“人物相对对方身体的方位、人物相对当前机位/画面的朝向、手放在哪个部位”；不能只写“骑乘位”“背后抱”等术语。朝向以当前机位为准：同一个姿势在不同机位下可以面向或背对镜头。同时检查视线目标：多人同框时角色应互相看或看向主体，无故看镜头属于画面错误。某角色被其他人物或物体遮挡导致不可见，不自动判定为错误，除非原文明确要求该角色必须可见。
4. 站位姿势必须写全人物相对位置、身体朝向、接触部位和动作路径；第一段以“第一段起始帧”作为 <Picture 1>，后续段落以“上一段尾帧”作为 <Picture 1>，不得把第一段起始帧当作后续段落的姿态依据。
5. 你拥有视觉能力，必须结合实际尾帧图片判断，不能只凭文字推测。`;
  const classifyEntries = [];
  if (tailFramePath) {
    classifyEntries.push({ path: tailFramePath, label: "待分析的实际尾帧（唯一分析对象）" });
  }
  if (previousTailFramePath) {
    classifyEntries.push({ path: previousTailFramePath, label: "上一段尾帧/起始帧（连续性对比用，不是本段画面）" });
  }
  (visionImages || []).forEach((item, index) => {
    if (classifyEntries.length >= 5) return;
    classifyEntries.push({
      path: item,
      label: `${visionImageLabels[index] || "参考图"}（场景/角色参考图，仅供识别身份与场景，不是本段画面）`,
    });
  });
  const images = classifyEntries.map((entry) => entry.path);
  const classifyManifest = classifyEntries
    .map((entry, index) => `第 ${index + 1} 张：${entry.label}`)
    .join("\n");
  const user = `剧情原文：
${segment.storyText || "- 未提供"}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

本段 ${Number(segment.durationSeconds) || 10} 秒检测说明：
${segment.fitCheck ? `${segment.fitCheck.fits ? "通过" : "未通过"}，${segment.fitCheck.reason || ""}` : "- 未检测"}

本段起始状态：
${positions}

本段结束状态：
${endingPositions}

本段位移 / 姿势变化：
${stateChanges}

本段尾帧预描写：
${segment.tailFramePrediction || "- 未提供"}

传给下一段的状态：
${segment.nextStateSummary || "- 未提供"}

实际尾帧、上一段尾帧和参考图已按顺序作为图片传入。图片清单（编号与你收到的图片顺序一一对应）：
${classifyManifest}

判定规则：第 1 张是待分析的实际尾帧，第 2 张是上一段尾帧/起始帧（连续性对比用），其余是场景/角色参考图（仅供识别身份与场景）。issues 只能描述第 1 张图的画面内容，绝不能把参考图当成实际尾帧来描述。请结合第 1 张图找出实际画面与原文意图的差异，预描写文字只作辅助，输出 JSON。`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    images,
    signal,
  });
  return {
    predictionCorrect: result.predictionCorrect !== false,
    issues: String(result.issues || ""),
    revisedTailFramePrediction: String(result.revisedTailFramePrediction || ""),
    revisedEndingPositions: normalizeCharacterPositions(result.revisedEndingPositions),
    revisedNextStateSummary: String(result.revisedNextStateSummary || ""),
    promptFeedback: String(result.promptFeedback || ""),
  };
}

export async function checkTailDifferentiation({ previousTail, promptBody, settings, signal }) {
  const system = `你是尾帧差异化检查员。检查当前 H3 提示词的 detailed_description 结尾画面是否与上一段尾帧过于相似。

规则：
1. 如果结尾机位、景别、人物姿态、视线关系、构图和上一段尾帧几乎相同，ok=false。
2. 如果结尾只是轻微接近但机位、姿态或视线关系有明显变化，ok=true。
3. 只输出 JSON：
{
  "ok": true,
  "issues": "没有问题，或说明结尾与上一段尾帧哪里重复"
}
不要输出其他内容。`;
  const user = `上一段尾帧预描写：
${previousTail || "- 未提供"}

当前 H3 提示词：
${promptBody}

请判断当前提示词结尾是否与上一段尾帧过于相似，输出 JSON。`;
  const result = await chatJsonLogic({
    system,
    user,
    settings,
    signal,
  });
  return {
    ok: result.ok !== false,
    issues: String(result.issues || ""),
  };
}
