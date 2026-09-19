// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
import path from "node:path";
import * as agent from "../agent.js";
import { chatJsonLogic } from "../llm.js";
import { MAX_VISION_IMAGES } from "./comfy.js";
import { propCheckBlock } from "./tailFrame.js";

export async function validateSegmentProcess({
  job = null,
  segment,
  frames,
  promptBody,
  settings,
  visionImages,
  visionImageLabels = [],
  contextImages = [],
  contextImageLabels = [],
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
  const shotsText = Array.isArray(segment.shots) && segment.shots.length
    ? segment.shots
        .map(
          (shot, index) =>
            `- 镜头${index + 1}（约 ${shot.startTime}—${shot.endTime}）：${shot.cameraDesc || ""}${shot.action ? `，动作：${shot.action}` : ""}${shot.dialogue ? `，台词：${shot.dialogue}` : ""}`,
        )
        .join("\n")
    : "- 未提供";
  const frameList = frames
    .map((frame, index) => {
      const nth = index + 1;
      const secs = Math.max(1, Math.round(frame.approxSeconds));
      // 第 1 张＝本段开头，规则 2.5（跨段跳变）要拿它跟上一段尾帧对比，这里必须点明
      return index === 0
        ? `- 第 ${secs} 秒的画面（第 1 张图）＝ **本段开头**（判跨段跳变时与上一段尾帧对比）`
        : `- 第 ${secs} 秒的画面（第 ${nth} 张图）`;
    })
    .join("\n");
  const refList = (visionImages || [])
    .map(
      (item, index) =>
        `- 第 ${frames.length + (contextImages || []).length + index + 1} 张图：${visionImageLabels[index] || "角色/场景参考图"}（角色/场景设定图：核对画面里的人物身份、外观与场景是否与设定一致的标准，不是本段画面）`,
    )
    .join("\n");
  const contextList = (contextImages || [])
    .map(
      (item, index) =>
        `- 第 ${frames.length + index + 1} 张图：${contextImageLabels[index] || "起始帧/上一段尾帧"}（连续性对比基准，不是本段过程帧；若是"上一段尾帧"，它就是规则 2.5 的跨段跳变基准）`,
    )
    .join("\n");
  const system = `你是 H3 视频过程检查员。你会收到从同一段视频里按时间顺序每秒抽取的过程帧（含秒级时间戳）和参考图，这些帧代表这段视频每秒发生的变化。你的任务是判断这段视频的“中段过程”是否达到了剧情原文想表达的结果、是否符合原文剧情走向，而不是只看结尾一帧。

判断规则：
1. 动作推进：相邻过程帧之间必须有可感知的进展（人物动作、姿态、表情、相对位置或镜头运动任一变化）。如果所有过程帧几乎相同（只有轻微光影/呼吸差异），说明整段画面静止或复读，ok=false。
2. 人物在场性：剧情要求出场的人物应在过程帧中出现；如果主要人物中途消失、凭空多出人物、或人物位置发生无过渡的跳变，ok=false。
2.5 段间衔接（跨段跳变，必检）：把**第 1 张过程帧（本段 0.x 秒＝本段开头）**与**连续性对比基准里的上一段尾帧**放在一起对比。
   - 上一段结尾的姿势/动作/朝向/位置，必须能在本段开头**连续解释**：本段开头要么与它一致，要么是它之后的合理下一步，且过程帧里能看到这一步发生的过程。
   - 出现无过渡的跳变即 ok=false：例如上一段结尾人物躺着，本段第 1 帧已经坐起/站起，而过程帧里看不到"撑起、坐起"的过程；或站位、朝向突然翻到另一侧而没有任何过渡动作。
   - issues 必须写明"第 1 张图（约 X 秒）与上一段尾帧相比，XX 发生了无过渡跳变（上一段结尾：… 本段开头：…）"，promptFeedback 写"把从上一段结尾状态到本段开头动作的过渡过程写进本段开头 1 秒内"。
   - **本条的目的是抓提示词缺陷**：动作对不上绝大多数是提示词没交代清开场状态或过渡动作，不是随机数。
     所以除非提示词里已经明确写出开场姿态与过渡动作、画面仍然不从它开始（那才可能是画面问题），
     否则一律按"提示词缺开场状态/过渡"填 promptFeedback，**不要去要求重拍视频**。
   - 例外：基准里注明"新场景起点/不延续上一段画面"、或本段是换场后的首段时不判跳变；镜头缓推缓拉的景别变化也不算跳变（按规则 8 处理）。
3. 朝向与关系错乱：人物相对位置、朝向、接触关系与原文意图明显矛盾（例如该面对面却全程背对、接触部位与剧情不符），ok=false。
4. 画面崩坏：过程帧出现严重肢体畸变、面部崩坏、画面撕裂、黑屏花屏等明显质量问题，ok=false。
4.5 肢体数量硬性检查（最高优先级，逐人清点）：对每张过程帧里的每个人物数腿数臂——正常成人 2 腿 2 臂。画面里某人物出现 3 条及以上的腿/手臂（含"第三条腿从腰侧/背后伸出来"、"两个人纠缠处数出 3 条腿"、多余的脚/手悬在体侧），ok=false，issues 写明"第 N 张图（约 X 秒）人物XX有 N 条腿/臂"，promptFeedback 写"该人物只有两条腿，删除多余肢体的画面来源（如把旁观者挪出接触区、明确每条腿归属谁）"。注意区分：遮挡会让腿"看不见"（2 条腿被桌子挡住只剩 1 条可见——合法），但绝不会让腿"变多"——多出来的肢体一定是畸变或错误的人物，不存在"看不见所以数多了"。此条与人物在场性无关，即使画面其他方面全部合格也必须判 false。
4.6 残影豁免（配合 4.5，防止误杀）：帧里出现多一条腿时先别判畸变，按顺序排除三种合法情况：①原文或提示词描述了该人物的腿部动作（迈步、抬腿、跨越、转身、起身换位）——此时单帧或相邻 1~2 帧里的多余腿大概率是运动残影/中间姿态（抬腿瞬间新旧位置同时可见），属正常渲染，不判失败；②跨帧持续性：真畸变在时间上稳定——同一条多余肢体在 ≥3 帧或持续 ≥2 秒保持同一位置同一形态不动，才是画错的肢体；残影会随动作位移并很快消失；③归属核对：多余肢体若明显属于另一个在场人物（第三人站在两人身后只露半截腿），那是人物在场性问题按规则 2 处理，不是畸变。结论：只有「无对应动作描述 + 多帧持续存在 + 无合法归属」三条同时满足才按 4.5 判 ok=false；分不清残影还是畸变时 confident=false，issues 写明「疑似多余肢体或运动残影」交复核。
5. 时间轴大致吻合：过程帧内容与本段 shots 时间轴或提示词描述的先后顺序大致一致即可，抽帧时间戳是近似值，允许 ±2 秒误差，不要因为时间戳细微偏差判失败。
6. 轻微的画质噪点、构图与预期略有出入、抽帧恰好落在切镜瞬间，都不算失败。只在本段过程确实违背剧情意图或存在明显崩坏时判 false。
7. 提示词正文只是理解意图的参考材料，不是硬标准。若过程帧画面与本段起始状态/起始帧（若传入）一致且符合原文意图，但与提示词文字的细节（如手部位置、服装细节）矛盾，说明是提示词文字写错：ok 必须为 true，并在 issues 中说明"提示词文字与画面不符，建议修正提示词"，promptFeedback 填"提示词文字需修正：…"，禁止要求重拍视频。
8. 镜头缓推、缓拉、缓摇属于正常运镜发展：过程帧之间景别逐渐变化不算失败，只有无过渡的硬切跳变且违背 shots 时间轴时才算。但结尾帧景别单独检查（见规则 10）。
8.5 视线独立判定：检查过程帧中人物的眼睛朝向。画面里有互动对象（对方人物、被触碰部位、被操作物体）或明确事件方向时，人物却明显直视镜头/对观众表演（且原文没有要求对镜头说话），ok=false，issues 写明"人物看向镜头而非看向XX"。视线看向画外声源、闭眼、低头看接触部位都合法；只有眼睛明确对准观众方向才违规；单帧存疑不算，需多帧一致才判失败。
9. 你拥有视觉能力，必须结合实际过程帧图片判断，不能只凭文字推测。
9.5 角色身份一致性（参考图是**身份标准**，必检）：把过程帧里每个有名角色的长相与他的**角色参考图**对照——性别、年龄段、发型发色、服装、体型与显著特征必须是同一个人。
   - 明显不是同一人即 ok=false：串脸（换了一张脸）、性别/年龄段错、服装被换掉、发型突变、把某配角画成了与设定图完全不同的另一个人。issues 写明"第 N 张图（约 X 秒）画面里的「某某」与他的角色参考图不是同一人（差异：…）"。
   - 只判**明确可辨**的差异：画面模糊、只露背影/侧影、人物很小或大量遮挡时不要下身份结论（按规则 12 填 confident=false 交复核）。轻微画风差异、光照色偏不算。
   - 场景/道具参考图同理：画面里的场景结构与道具形状明显走样时，按既有的场景/道具判据处理。
10. 结尾帧景别独立判定（与尾帧校验同标准，不依赖提示词是否描述了推近）：检查时间最靠后的过程帧（本段结尾附近的画面）。如果它已经是面部、头肩或身体局部占满画面的特写/近景（人物膝盖以上不完整、看不到任何环境参照物），且本段还有后续运镜空间，ok=false，issues 写明"结尾画面为特写/近景，缺少全局位置信息"，promptFeedback 写"结尾必须拉回或切出到人物膝盖以上/全身入画、且环境参照物可辨识的构图；推近面部的运镜只能放在段中"。若该特写只是段中推进的中间状态（后续帧已拉回），不算违规。

判定与置信度：
11. 能根据画面明确判断是否符合原文剧情走向时，confident=true，给出确定的 ok 判定。
12. 画面模糊、关键动作看不清、人物被大量遮挡、画面崩坏无法辨认，或你无法确定是否符合原文剧情走向时，confident=false：此时必须把 description 写详细——客观描述从每秒画面中看到的实际内容（人物、动作、姿态、相对位置、场景变化、发生顺序），ok 按你的最佳猜测填写，由更强的模型复核，不要硬编造结论。
13. 人物面向与空间方位描述（相对镜头，务必特别注意）：description 中描述人物时必须写清每个人物的面向（面向镜头/背对镜头/侧对镜头）和空间方位（相对当前机位/镜头的方位，如"镜头左前方""镜头右后方"，以及相对其他人物的方位关系），不要用"在房间中间""站着"这类模糊描述。这是判断剧情走向、人物关系与朝向是否正确的最关键依据。

图片记忆判定（与 ok 判定无关，总是执行）：
14. 从本段过程帧里找出所有能作为"图片记忆"的画面，写进 anchors 数组（对应上面列出的第 N 张过程帧图，时间戳是近似值，每段最多报 3 个，每帧一个元素）：
   - kind 为 "panorama"：主要人物同框的全景人物关系帧——主要人物同框、膝盖以上或全身入画、画面边缘或背景可辨识至少一个环境参照物（门/墙/家具/道具）、无重大遮挡、能看清每个人物的相对站位与朝向。同一段可能有多帧合格，只报人物关系交代最完整、最接近本段结尾状态的一帧。
   - kind 为 "person"：镜头单独交代某个人物位置的画面——某个主要人物单独或占画面主体的镜头（如他独自走到窗台、独自进入门口），人物姿态与位置清晰、环境参照物可辨识、能看清他站在哪、面向哪。每个角色只报最新（时间最靠后）的一帧。
   - 同时存在全景帧与单人位置帧时都要报（组合记忆）；没有合格画面则 anchors 填空数组 []。
15. 当 anchors 为空数组时，判断传入的上一段图片记忆图（若有，在连续性对比基准里，标签含"图片记忆"）是否仍然适用于下一段：只要人物关系、场景、站位没有发生根本性变化（过时），keepMemory=true（保留旧记忆）；若本段剧情已根本改变站位/换了场景、旧图人物关系已完全过时，keepMemory=false（舍弃旧记忆）。没有传入旧记忆图时 keepMemory 填 null。

只输出 JSON：
{
  "ok": true,
  "confident": true,
  "issues": "没有问题，或列出过程帧与原文意图的具体差异（写清是第几张图、约几秒处）",
  "description": "对每秒过程帧实际画面的客观描述（confident=false 时必须详细填写；confident=true 时可填空字符串）",
  "promptFeedback": "如果过程没达到原文意图，写出需要强化进提示词的约束，例如动作节奏、人物在场、朝向关系",
  "anchors": [],
  "keepMemory": null
}
不要输出其他字段。`;
  const user = `剧情原文：
${segment.storyText || "- 未提供"}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${agent.effectiveNotes(job, segment.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "- 未提供"}

本段 ${Number(segment.durationSeconds) || 10} 秒检测说明：
${segment.fitCheck ? `${segment.fitCheck.fits ? "通过" : "未通过"}，${segment.fitCheck.reason || ""}` : "- 未检测"}

本段起始状态：
${positions}

本段镜头时间轴：
${shotsText}

本段提示词正文（仅供理解意图，不是判定标准）：
${promptBody ? String(promptBody).slice(0, 2500) : "- 未提供"}

待检查的过程帧（按时间顺序，每秒 1 帧抽帧，已作为图片传入。这些画面代表这段视频每秒发生的变化，请判断是否符合原文剧情走向）：
${frameList}

连续性对比基准（起始帧/上一段尾帧，跟在过程帧之后传入，只用于对比人物姿态与画面是否延续，不是本段过程帧）：
${contextList || "- 无"}

角色/场景参考图清单（跟在连续性基准之后传入，仅供辨认人物身份，绝不能当成过程帧来判定）：
${refList || "- 无"}

图片记忆任务（与 ok 判定无关）：从过程帧中找出所有能作为"图片记忆"的画面写进 anchors——全景人物关系帧（主要人物同框、全身或大半身、环境参照物可辨识、能看清相对站位与朝向，kind=panorama，每段最多报 1 帧）和镜头单独交代某个主要人物位置的画面（人物单独或占画面主体、能看到他站在哪面向哪，kind=person，每个角色只报最新一帧，最多 2 帧）；同时存在时都要报。没有合格画面 anchors 填 []。anchors 为 [] 时，判断连续性基准里的上一段图片记忆图（若有）是否已过时，输出 keepMemory。请结合过程帧判断中段过程是否达到原文想表达的结果、是否符合原文剧情走向。若画面模糊、关键内容无法看清，请客观描述你看到的画面内容并把 confident 置为 false，输出 JSON。${propCheckBlock(job, segment)}`;
  const images = frames.map((frame) => frame.path);
  for (const imagePath of contextImages || []) {
    if (images.length >= MAX_VISION_IMAGES) break;
    images.push(imagePath);
  }
  for (const imagePath of visionImages || []) {
    if (images.length >= MAX_VISION_IMAGES) break;
    images.push(imagePath);
  }
  const visionResult = await chatJsonLogic({
    system,
    user,
    settings,
    images,
    signal,
  });

  const confident = visionResult.confident !== false;
  const visionIssues = String(visionResult.issues || "");
  const description = String(visionResult.description || "");
  // 兼容新旧 schema：新模型输出 anchors 数组；旧模型仍输出单值 anchorSec 时归一化为全景锚点。
  const normalizeAnchors = (result) => {
    if (Array.isArray(result.anchors) && result.anchors.length) {
      return result.anchors
        .map((item, index) => {
          const sec =
            item.sec == null || item.sec === "" ? null : Number(item.sec);
          if (sec == null || !Number.isFinite(sec)) return null;
          return {
            sec,
            kind: item.kind === "person" ? "person" : "panorama",
            subjects: Array.isArray(item.subjects)
              ? item.subjects.map((s) => String(s).trim()).filter(Boolean)
              : [],
            index,
          };
        })
        .filter(Boolean)
        .slice(0, 3);
    }
    if (result.anchorSec != null && result.anchorSec !== "") {
      const sec = Number(result.anchorSec);
      if (Number.isFinite(sec)) return [{ sec, kind: "panorama", subjects: [], index: 0 }];
    }
    return [];
  };
  if (confident) {
    return {
      ok: visionResult.ok !== false,
      confident: true,
      issues: visionIssues,
      promptFeedback: String(visionResult.promptFeedback || ""),
      description,
      anchors: normalizeAnchors(visionResult),
      keepMemory: visionResult.keepMemory == null ? null : visionResult.keepMemory !== false,
      escalated: false,
    };
  }

  // 保险机制：视觉模型无法判断时，把它看到的画面描述 + 原文甩给更强的文本模型复核
  const escalateSystem = `你是 H3 视频剧情复核员。视频视觉检查员无法明确判断某段视频是否符合剧情原文，它提供了从该视频每秒抽帧后看到的画面描述。你的任务：结合剧情原文和这段画面描述，判断这段视频的过程是否符合原文剧情走向。

判断规则：
1. 画面描述是唯一的事实依据（按时间顺序描述每秒画面，重点包含人物面向与空间方位——全部相对镜头的表述，如"面向镜头/背对镜头/镜头左前方"），不得臆测描述之外的画面。
2. 对照剧情原文，判断画面内容与原文想表达的情节、人物动作、位置关系、人物面向与空间方位、发生顺序是否一致。
3. 存疑从宽：只要画面描述与原文意图没有明显矛盾，或从描述中看不出明确违背原文的地方，ok=true（避免因视觉模型看不清而误杀重拍）。
4. 只有画面描述明显违背原文剧情（人物动作、位置关系、情节顺序与原文相反或完全无关）时，ok=false。
5. 提示词正文只是参考材料，不是硬标准。

只输出 JSON：
{
  "ok": true,
  "issues": "复核结论与依据，说明画面描述与原文的对应或矛盾之处",
  "promptFeedback": "如果复核认为未达到原文意图，写出需要强化进提示词的约束；否则填空字符串"
}
不要输出其他字段。`;

  const escalateUser = `剧情原文：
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

视觉模型对视频过程帧（每秒 1 帧）的画面描述：
${description || "- 视觉模型未提供描述"}

请结合剧情原文判断这段视频过程是否符合原文剧情走向，输出 JSON。`;

  const escalated = await chatJsonLogic({
    system: escalateSystem,
    user: escalateUser,
    settings,
    signal,
  });
  return {
    ok: escalated.ok !== false,
    confident: true,
    issues: String(escalated.issues || ""),
    promptFeedback: String(escalated.promptFeedback || ""),
    visionIssues,
    description,
    anchors: normalizeAnchors(visionResult),
    keepMemory: visionResult.keepMemory == null ? null : visionResult.keepMemory !== false,
    escalated: true,
  };
}
