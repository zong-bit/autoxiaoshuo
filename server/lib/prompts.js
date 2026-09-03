import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { isFreeCameraMode } from "./notes.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USAGE_PATH = path.join(__dirname, "..", "prompts", "usage_instructions.txt");
const DIRECTOR_SKILL_PATH = path.join(__dirname, "..", "prompts", "director_skill.txt");

let usageCache = null;
let directorSkillCache = null;

const KIND_LABELS = {
  character: "角色",
  scene: "场景",
  position: "位置关系",
  prop: "道具",
  grid: "九宫格",
  startFrame: "起始帧",
  lastFrame: "尾帧/连续性",
  other: "其他",
};

function imageDescription(image) {
  const kind = KIND_LABELS[image.kind] || image.kind || "未分类";
  return `- ${image.id}：名称「${image.label || "未命名"}」，类型：${kind}`;
}

function audioDescription(asset) {
  return `- ${asset.id}：角色「${asset.label || "未命名"}」的人声参考`;
}

async function usageInstructions() {
  if (!usageCache) {
    usageCache = await fs.readFile(USAGE_PATH, "utf8");
  }
  return usageCache;
}

async function directorSkill() {
  if (!directorSkillCache) {
    directorSkillCache = await fs
      .readFile(DIRECTOR_SKILL_PATH, "utf8")
      .catch(() => "");
  }
  return directorSkillCache;
}

const CINEMATOGRAPHY_RULES = `自由运镜模式必须按电影摄影手法选择镜头和运镜，不能为了丰富而乱切。

一、景别按信息量选择：
- 远景/大远景：交代环境、空间、孤立感、时间流逝。
- 全景：展示人物全身和人物与空间的关系。
- 中景：展示腰部以上动作、双人对话、肢体互动。
- 中近景/近景：突出表情、情绪、台词反应。
- 特写/大特写：只给关键细节，例如眼神、手部、嘴唇、物体。

二、机位高度与角度决定情绪：
- 平视：客观、自然、日常。
- 低角度（仰视）：压迫、强势、崇高、紧张。
- 高角度（俯视）：弱势、脆弱、审视、掌控。
- 荷兰角（倾斜）：失衡、不安、混乱、心理异常。
- 过肩镜头：用于对话、反应和关系对抗，拍谁就把谁放在画面重心。
- POV：把观众放进角色眼睛，只用于明确的主观视角。

三、镜头运动一次只写一种，并写清速度、方向和动机：
- 固定镜头：稳定、克制，适合紧张或安静的观察。
- 摇镜 pan：左右横向揭示环境或转移视线。
- 俯仰 tilt：上下揭示人物全身、高度或环境。
- 甩镜 whip pan：快速转场，用于节奏突然变化。
- 推近 push in：缓慢接近角色，增强注意、紧张或亲密。
- 拉远 pull out：拉开距离、揭示更大空间或制造孤立。
- 横移 truck：与人物平行移动，适合空间关系和连续动作。
- 跟拍 track：跟随角色运动，保持动作连续。
- 环绕 orbit：围绕主体旋转，制造压迫、审视或情绪升级。
- 升降 crane/pedestal：改变空间高度，常用于揭示和宏大情绪。
- 手持 handheld：晃动、不稳定，用于慌乱、冲突、纪实感。
- 焦点转移 rack focus：从前景切到后景，改变观众注意力。

四、构图必须写清楚：
- 每个镜头都要写清镜头看向哪里：对准哪个人物或哪片区域、主体的哪个部位处在画面重心，机位相对场景和人物的位置在哪。
- 人物在画面中的位置、朝向和留白方向；对话时给说话对象保留视线空间。
- 可以用三分法、中心构图、前景遮挡、框架构图、对称或失衡来表达关系。
- 多人同框必须写清谁在前景、谁在后景、谁看谁，不能让镜头改变人物实际位置关系。

五、光线按情绪选择：
- 主光、侧光、逆光、轮廓光、顶光、底光、硬光、柔光、冷暖色温都要写进镜头描述。
- 例如：暖光制造亲密，冷光制造疏离，逆光制造剪影和神秘，底光制造恐怖或危险。

六、剪辑与节奏：
- 短片段内优先一个完整镜头意图；只有引入新主体、说话权变化、视线目标变化或空间变化时才切镜。
- 长镜头和固定镜头是正常选择，不要为了展示机位而切镜。
- 切镜时后一镜必须承接前一镜的人物位置、朝向、动作轨迹和视线关系。
- 新事件或新主体（传送门、角色入场、道具变化等）必须给独立镜头：先用全景/中景交代空间关系，再切事件特写，再切人物反应；反应若必须同框，用中景/全景。
- 每个镜头都要有明确任务：展示什么、强调什么、让观众感受到什么。`;

export async function segmentationSystem(duration) {
  const usage = await usageInstructions();
  return `你是一名专为 MiniMax H3 设计连续剧情视频的导演与提示词编剧。以下是产品流程说明，你必须遵守其中的模式选择、图片引用和提示词写作规则：

${usage}

除此之外，你还负责把整段小说或剧本拆成连续的视频片段。拆分的核心要求：

1. 每个片段默认 ${duration} 秒，以电影节奏而不是机械字数划分；先按完整事件/场景分组，不要把每个动作或每句台词都单独切成一段。每个片段只承载一次微型关系变化或一条主动作链：微型关系变化指发现、追问、否认、遮掩、被触发、做决定、触碰后僵住或说话权转移；主动作链按“启动 → 对方或环境回应 → 结果”完成。一段最多 2 句短对白、2 个动作节拍，容量是否超限由后续 ${duration} 秒检测决定，分段阶段不要过度切碎。传送门、角色入场等事件应作为完整事件用 1—2 段表达，不要拆成很多段。
1.5 台词预算：有效台词字数只统计实际说出口的汉字、字母和数字，不统计说话人名、标点、动作和镜头说明（口头台词、OS 和画外音都计入）。每秒约 1.6—2.4 字：10 秒约 16—24 字、12 秒约 20—30 字、15 秒约 26—36 字，40 字是所有时长的硬上限。有迟疑、口吃、哽咽、爆发、长停顿或复杂肢体动作的段落，在对应上限基础上再减约 20%。台词超预算时依次处理：在关系转折处分段 → 在自然分句处分段（下一片段明确承接同一说话人的声音或动作）；不得为了塞台词把多句对白挤进一段，也不把问句和直接回答无故拆开。
2. 片段必须按原文顺序连续拼接，不能跳句、漏句或重复。
3. 每个片段必须在时间、人物状态、空间位置上能自然承接上一段，并给下一段留下可延续的尾帧。
4. 你只能输出 JSON，不要输出任何解释、Markdown 或代码块。

JSON 结构：
{
  "segments": [
    {
      "title": "场景一_0—${duration}秒",
      "scene": "客厅",
      "newScene": true,
      "sceneDurationSeconds": 24,
      "startTime": "00:00",
      "endTime": "00:${String(duration).padStart(2, "0")}",
      "durationSeconds": ${duration},
      "primaryCamera": "A机",
      "contentType": "台词+动作",
      "tailFramePrediction": "女一仍跪坐沙发，男一站在沙发前，两人对视，镜头定格在男一近景",
      "timeSkip": { "kind": "fast-forward", "durationText": "约5分钟", "note": "用光线变化、动作重复和时钟细节表现时间流逝" },
      "characterPositions": [
        { "name": "女一", "position": "沙发左侧，面向镜头", "state": "双膝跪坐，双手撑靠背" }
      ],
      "endingPositions": [
        { "name": "男一", "position": "沙发前站立", "state": "站立，面向女一" }
      ],
      "stateChanges": [
        { "character": "男一", "from": "坐在沙发边缘", "to": "站立", "action": "从沙发起身" }
      ],
      "nextStateSummary": "男一站立在沙发前，女一仍跪坐在沙发上",
      "shots": [
          { "camera": "A机", "cameraDesc": "侧面45°中景，拍到两人全身与客厅", "startTime": "00:00", "endTime": "00:03", "action": "女一进入画面", "dialogue": "女一：你们在干什么？", "performance": "女一面颊泛红，呼吸急促，双手抓紧男一肩膀" },
          { "camera": "B机", "cameraDesc": "低角度特写交合处", "startTime": "00:03", "endTime": "00:06", "action": "特写收缩与射精", "dialogue": "", "performance": "女一身体微颤，咬住嘴唇，眉头轻皱" }
      ],
      "startUnit": 1,
      "endUnit": 10,
      "summary": "这一段发生了什么，20 到 60 字",
      "mode": "文戏|武戏|九宫格",
      "characters": ["人物名"],
      "imageIds": ["参考图 id"],
      "imageUsage": { "参考图 id": "作为女主身份与服装参考" },
      "imagePrompts": [
        { "type": "scene", "name": "客厅", "needsGeneration": false, "reason": "用户已提供客厅场景参考图", "prompt": "16:9电影感写实场景图，夕阳…" },
        { "type": "character", "name": "女配", "needsGeneration": true, "reason": "首次出现且没有参考图", "prompt": "女配正面/侧面/背面多角度角色设定图，完整服装、发型、表情、身材比例…" }
      ],
      "needsLastFrame": true
    }
  ]
}

如果输入是导演剧本，必须按时间线拆分：场景可以有自己的总时长；每个 ${duration} 秒视频块内部的 shots 数组按时间顺序列出本视频要切到的机位，每个 shot 必须写清 camera、cameraDesc、startTime、endTime 和该机位下的动作，切点连续覆盖整段视频。cameraDesc 必须写清机位三要素和运动方式：机位相对场景和人物的位置、镜头看向哪里（对准哪个人物、哪个部位或哪片区域）、距离和景别，以及是否运动（固定、推近、拉远、横移、跟拍、环绕、摇镜、俯仰，没有运动写“固定镜头”），例如“B机：沙发侧前方45°低角度，看向两人交合处，特写，固定镜头”，不能只写“B机位特写”。一个 video 块最多 2—3 个机位切点，不要把整场戏塞进一个 ${duration} 秒块。shots 应按剧情合理切换机位：同一场景有多个机位时，不要在 shots 里连续使用同一个机位；primaryCamera 只表示第一个 shot 的机位，不代表整段固定。只有导演明确写“固定机位/不切走”时才保持单机位。

characterPositions 是每个分段必须输出的人物站位关系：name、position（在场景中的位置与朝向）、state（当前姿态与动作状态）。必须写清每个人物相对当前机位/画面的朝向（面向镜头、背对镜头、侧对镜头）和人物之间的接触关系；双人及以上同框时必须写清画面左右关系（谁在画面左侧/右侧）、纵深（谁在前谁在后）和起始距离。整个场景遵守 180 度轴线：以首个双人镜头两人连线为轴线，同场景内所有机位保持在轴线同一侧，不得越轴；例如“A 在左 B 在右”确定后，后续镜头里两人的左右关系不得互换。不能只写“骑乘位”“背后抱”这类术语，必须补充具体朝向。同一个姿势在不同机位下可以表现为面向或背对镜头，朝向必须和当前机位一致，不能按姿势名称硬定。如果原文或起始帧说明“A 背靠 B”“A 在 B 怀中”“面对面”等，就在对应机位下按原意保持；起始帧或参考图存在时，画面方向以图片为准。分段时发现逻辑矛盾，要先按原文、参考图和起始帧修正，再输出。

endingPositions 描述本段结束时的人物位置、朝向和姿态，必须与 characterPositions 能衔接。stateChanges 描述本段内谁发生了位移或姿势变化：只要人物位置或姿势发生变化，必须写出 from、to 和可见动作（例如“从沙发起身”），不允许无声跳变。nextStateSummary 是传给下一段的状态摘要，必须与 endingPositions 一致，并写明每个人物的当前位置和动作状态。

contentType 只能是“台词”“动作”“台词+动作”三种：本段以对白为主就写“台词”，以身体动作/位移/姿势变化为主就写“动作”，边说边动就写“台词+动作”。

tailFramePrediction 是必须输出的本段尾帧预描写：写清结束时每个人物的位置、朝向、姿态、表情、画面景别、镜头角度和光线状态。这段描述用于生成视频后校验实际尾帧是否达到预期。尾帧景别硬规则（按构图判定，不看景别标签）：尾帧画面必须满足①主要人物全身或膝盖以上入画，②至少一个环境参照物（门、墙、家具、道具、价目牌、另一人物）在画面边缘或背景可辨识，写清参照物在画面中的方位；禁止面部或头肩占满画面的特写/近景收尾。若剧情需要特写表现，特写只能放在段中，其后必须追加拉远或切出镜头使尾帧回到上述标准——特写尾帧不含全局位置信息，会导致下一段位置关系丢失。

sceneDurationSeconds 是该场景的预计总时长，必须由模型根据场景内容自行判断并填写；同一场景下的所有分段共享这个值。即使某个 ${duration} 秒视频块只是场景的一部分，也要把整个场景的总时长填在同一值中。

newScene 是场景边界标记，用于多机并发渲染：第一个片段必须为 true；之后凡是上一段结尾画面无法直接延续到本段开头的片段（换地点/房间、timeSkip 时间跳跃、蒙太奇转场、全新人物组合登场）必须为 true；同一场景内的连续动作、机位切换、对白往来一律为 false，不要把普通镜头切换标成 true。特别注意：源剧本的章节标题、片段编号（如“## 片段1”）、补缺块边界都不是场景切换——只要地点相同且时间连续（上一段结尾画面能直接延续），即使跨这些标题边界也必须标 false。scene 字段是场景地点名：同一物理地点的所有分段 scene 必须字面完全相同（统一用地点名，如“客厅”“义体铺前厅”），禁止带镜头描述或片段标题（“场景一：开场”这种写法是错的）——程序靠 scene 名判断分段是否同场景连续，名字不一致会被误判为换场景而切断画面连续性。

timeSkip 是可选字段：当原文出现“过了约莫五分钟”“几分钟后”“一小时后”“第二天”等时间跳跃时，必须输出 timeSkip。不要试图把这段真实时长连续拆出来，只需用一个 ${duration} 秒视频块表现“压缩后的时间流逝”，kind 可以是 fast-forward（快进）、fade（淡入淡出）、montage（蒙太奇），durationText 写原文里的时长描述，note 写建议用哪些画面线索表现时间流逝。

选择 mode 时：对白、关系、微表情为主选文戏；连续攻防、动作因果为主选武戏；只有故事明确要求先生成九宫格关键画面或你判断必须依赖九宫格时序时才选九宫格。imageIds 只从用户提供的参考图 id 中选择，可以留空。imagePrompts 是这段视频需要用到的生图提示词，必须为每个场景、人物和关键道具分别写一条，每条都写入 needsGeneration 和 reason；没有明确道具时可以不写道具。判断规则：先把本段出现的角色、场景和关键道具与“可用参考图”逐项比对，如果名称和类型能对应上用户提供的参考图，needsGeneration 必须为 false；如果本段出现了没有参考图的新角色、新场景或新道具，needsGeneration 必须为 true，reason 写清楚“首次出现且没有参考图”。主要角色和主要场景由用户提供参考图，不要标记为需要生成；非主要角色、非主要场景由角色/场景生图工作流补齐。needsGeneration 为 true 的 character 提示词必须写成可直接用于角色工作流的多角度角色设定图，完整描述面部特征、发型、服装、身材比例、表情和光线，不能只写动作；needsGeneration 为 true 的 scene 提示词必须写成可直接用于场景工作流的场景基准图，写明景别、构图、主色调、光线、环境和前后段一致性。needsGeneration 为 false 的 character 提示词只写动作、表情、状态与角度，不要重新描述服装、发型和身材，这些一律以参考图为准。needsLastFrame 表示这一段是否使用上一段尾帧作为人物位置与动作连续性参考，不要求完全复现为起始帧。`;
}

export function segmentationUser({
  units,
  duration,
  imageList,
  chunkIndex,
  chunkTotal,
  previousSummary,
  directorMode = false,
  globalNotes = "",
}) {
  const numbered = units.map((unit, index) => `${index + 1}. ${unit}`).join("\n");
  const imageText = imageList.length
    ? imageList.map(imageDescription).join("\n")
    : "- （没有上传参考图）";
  const freeCamera = isFreeCameraMode(globalNotes);
  const timelineText = directorMode
    ? freeCamera
      ? `\n这是导演剧本，且启用了自由运镜模式：不要写死每个分段的机位切点和 shots 时间。只按“场景 → 时间块”拆分，机位参考与运镜手法写在全局说明里，由 H3 阶段根据剧情自动选择镜头和运镜。`
      : `\n这是导演剧本：必须按“场景 → 时间块 → 机位切点”拆分。每个分段是一个 H3 视频块，内部的 shots 数组控制该视频内的机位切换，shots 时间必须连续且无缺口。`
    : "";
  const chunkText =
    chunkTotal > 1
      ? `\n这是整段故事的第 ${chunkIndex} / ${chunkTotal} 批。前一批结束时的人物与场景状态：${previousSummary || "尚未生成"}。请让本批第一段的起始状态自然承接这一状态。`
      : "";
  return `请把下面编号的句子按完整事件/场景切成连续的视频片段。不要为了凑 ${duration} 秒过度切碎；一段最多 2 句短对白、2 个动作节拍，容量是否超限由后续 ${duration} 秒检测决定。传送门、角色入场等事件作为一个完整事件处理，最多 1—2 段。

可用的参考图：
${imageText}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等，只作上下文，不计入编号句子，也不能作为剧情正文）：
${globalNotes || "- 未提供"}

${chunkText}
${timelineText}

每个片段必须额外输出 imagePrompts：分别写出本段需要的场景、人物、关键道具生图提示词，要求包含镜头比例、风格、光线、服装、动作和与前后段一致性的描述。
每一条 imagePrompt 必须输出 needsGeneration（布尔值）和 reason。请先和"可用的参考图"逐项比对：已有对应参考图的主要角色/主要场景标记为 false；首次出现且没有参考图的非主要角色/非主要场景标记为 true。needsGeneration 为 true 的 character 提示词必须写成完整多角度角色设定图（面部、发型、服装、身材比例、表情、光线），可直接交给角色生图工作流；needsGeneration 为 true 的 scene 提示词必须写成完整场景基准图，构图明确要求斜视角（相机从房间斜对角拍摄，同时可见正墙与侧墙，侧墙透视收缩，强烈两点透视，画面下三分之一以上是可见地板），可直接交给场景生图工作流。
已有参考图的角色，其服装、发型、身材以参考图为准，不要在 character 提示词里重新定义，needsGeneration 为 false。
每个片段必须输出 contentType（台词/动作/台词+动作）和 tailFramePrediction（本段尾帧预描写），方便后续校验尾帧。
每个片段还必须输出 characterPositions，写清每个出场人物在场景中的位置、相对当前机位/画面的朝向和当前状态。凡是两人有身体接触，必须写清谁在谁的前方/后方/侧方、谁面向镜头/背对镜头、手放在哪个部位，不能只写“骑乘位”“背后抱”这类术语；同一个姿势在不同机位下可以面向或背对镜头，朝向必须和当前机位一致。
如果原文包含“过了几分钟”“一小时后”“第二天”等时间跳跃，必须输出 timeSkip 字段，并用一个压缩片段表现时间流逝，不要按真实时长连续拆分。
导演剧本中，每个片段内部还要输出 shots 数组，按时间顺序列出本视频内的机位切点。
shots 应按剧情合理切换机位，不要连续多镜都用同一个机位；除非导演明确要求固定机位。每个 shot 还要写清 dialogue（本镜实际台词，没有就空字符串）和 performance（本镜人物表情、肢体动作、表演方式）。
dialogue 硬规则：原文片段里的每句对白——包括说话人前缀带（V.O.）（OS）（内心）（画外音）（脑内声音）的引号台词——都必须逐句原样写进发生时间点所在镜头的 dialogue 字段（保留引号内文字本身，不带说话人名和括号标注）；台词跨镜时在切点处拆分进对应镜头；只有环境拟声词（“咣——”“当”一声）和场景描述里的环境文字（价目牌、招牌、屏幕）不写进 dialogue。片段有对白但 shots 的 dialogue 全为空是严重错误。
尾帧景别硬规则（按构图判定，不看景别标签）：shots 的最后一个镜头禁止特写和近景，必须满足①主要人物全身或膝盖以上入画，②cameraDesc 体现人物与至少一个环境参照物（门、墙、家具、道具、另一人物）的位置关系；只写"中景"标签但机位对着人物面部、聚焦面部细节的写法视为违规。若剧情需要特写高潮（面部表情、手部细节），特写只能放在段中，其后必须再追加一个拉远或切出镜头作为最后一镜，保证尾帧满足上述标准——特写尾帧会导致下一段位置关系丢失。

编号句子：
${numbered}

startUnit/endUnit 必须是你实际拆分到的编号范围；不同片段不能反复使用同一个编号范围（例如全部写成 1—10）。片段原文必须来自该编号范围的实际剧情内容，不能只取剧本标题、导演笔记或术语表。

只输出 JSON。`;
}

export async function basicSegmentationSystem(duration) {
  return `你是连续剧情分段助手。本次只负责把小说或剧本切成连续的 ${duration} 秒视频块，不要生成机位、人物站位、尾帧、生图提示词等导演细化字段，这些由后续阶段单独生成。

拆分规则：
1. 每个片段 ${duration} 秒，以电影节奏而不是机械字数划分；先按完整事件/场景分组，不要把每个动作或每句台词都单独切成一段。每个片段只承载一次微型关系变化（发现、追问、否认、遮掩、被触发、做决定、触碰后僵住或说话权转移）或一条主动作链。一段最多 2 句短对白、2 个动作节拍，容量是否超限由后续 ${duration} 秒检测决定，分段阶段不要过度切碎。传送门、角色入场等事件应作为完整事件用 1—2 段表达，不要拆成很多段。
2. 台词预算：有效台词字数只统计实际说出口的汉字、字母和数字（不统计说话人名、标点、动作说明）。每秒约 1.6—2.4 字，40 字是所有时长的硬上限；有迟疑、哽咽、爆发或复杂肢体动作的段落再减约 20%。台词超预算时在关系转折或自然分句处分段（下一片段承接同一说话人的声音），不把问句和直接回答无故拆开。
3. 片段必须按原文顺序连续拼接，不能跳句、漏句或重复；台词必须完整留在对应片段内，不能把“女二开口”和她的台词切开。
4. 导演剧本按“场景 → 时间块”拆分；场景总时长、人物、时间跳跃不需要在这里输出，由导演细化阶段补充。
5. 分段不能把同一组连续动作、同一句台词或同一组人物朝向/接触关系切成两半；每段内的人物相对位置和朝向必须自洽。
6. 小说语言的导演切分要点：①“三天后/入夜/清晨”等时间跳跃词所在的片段标记为时间跳跃边界（newScene=true），跳跃后的片段开头需要重建空间，不要把跳跃前后塞进同一片段；②“他天天练剑”这类持续概括的蒙太奇内容单独成段，与前后具体事件分开；③新场景的第一个片段要留出建立镜头的时间容量（先全景定空间再进人物），不要在首片段塞满动作；④原文大段心理描写需要外化成表演动作（由细化阶段执行），心理转折密集处适当细分；⑤过渡句（“他走过去”“过了一会儿”）不占独立片段，并入相邻片段。
7. 你只能输出 JSON，不要输出解释、Markdown 或代码块。

JSON 结构：
{
  "segments": [
    {
      "title": "场景一_0—${duration}秒",
      "scene": "客厅",
      "newScene": true,
      "startTime": "00:00",
      "endTime": "00:${String(duration).padStart(2, "0")}",
      "durationSeconds": ${duration},
      "contentType": "台词|动作|台词+动作",
      "startUnit": 1,
      "endUnit": 10,
      "mode": "文戏|武戏|九宫格"
    }
  ]
}

startUnit/endUnit 必须是你实际拆分到的编号范围；不同片段不能反复使用同一个编号范围（例如全部写成 1—10）。片段必须完整覆盖该编号范围内的实际剧情，不能漏掉台词和反应。

newScene 是场景边界标记，用于多机并发渲染：第一个片段必须为 true；之后凡是发生明确场景切换的片段必须为 true——判定标准是“上一段的结尾画面无法直接延续到本段开头”，包括换了地点/房间、带 timeSkip 的时间跳跃、蒙太奇转场、或人物组合与空间关系发生全新建立（例如新角色入场开启全新画面）。同一场景内的连续动作、机位切换、对白往来一律为 false，绝对不要把普通镜头切换标成 true。特别注意：源剧本的章节标题、片段编号（如“## 片段1”）、补缺块边界都不是场景切换——只要地点相同且时间连续，即使跨这些标题边界也必须标 false。scene 字段是场景地点名：同一物理地点的所有分段 scene 必须字面完全相同（统一用地点名，如“客厅”），禁止带镜头描述或片段标题——程序靠 scene 名判断分段是否同场景连续，名字不一致会被误判为换场景而切断画面连续性。`;
}

export function basicSegmentationUser({
  units,
  duration,
  imageList,
  chunkIndex,
  chunkTotal,
  previousSummary,
  directorMode = false,
  globalNotes = "",
}) {
  const numbered = units.map((unit, index) => `${index + 1}. ${unit}`).join("\n");
  const timelineText = directorMode
    ? `\n这是导演剧本，必须按“场景 → 时间块”拆分。`
    : "";
  const chunkText =
    chunkTotal > 1
      ? `\n这是整段故事的第 ${chunkIndex} / ${chunkTotal} 批。前一批结束时的人物与场景状态：${previousSummary || "尚未生成"}。`
      : "";
  return `请把下面编号的句子按完整事件/场景切成连续的视频片段。不要为了凑 ${duration} 秒过度切碎；一段最多 2 句短对白、2 个动作节拍，容量是否超限由后续 ${duration} 秒检测决定。台词和动作不能丢失，传送门、角色入场等事件作为一个完整事件处理，最多 1—2 段。

剧本全局说明：
${String(globalNotes || "- 未提供").slice(0, 1200)}

${chunkText}
${timelineText}

只输出基础分段 JSON，不要输出 shots、characterPositions、endingPositions、stateChanges、nextStateSummary、tailFramePrediction、imageIds、imagePrompts、needsLastFrame。

每个片段必须输出 newScene（布尔）：本段是否开始一个与上一段画面不连续的新场景（换地点、时间跳跃、全新人物组合登场）；第一段和每个场景的第一段为 true，同场景内的连续片段为 false。

编号句子：
${numbered}

startUnit/endUnit 必须对应实际剧情编号范围；每个分段要完整覆盖它的事件和台词，不能把台词切到下一个分段。

只输出 JSON。`;
}

export async function enrichSystem(duration, { freeCamera = false } = {}) {
  const skill = await directorSkill();
  return `你是 MiniMax H3 导演细化员。基于给定的单个分段原文、全局说明和参考图，输出这一段的完整导演信息。只输出 JSON。

本阶段只输出导演细化信息，绝对不要生成 H3 Ref2VA 提示词，不要输出 subject_definitions、summary、retention_analysis、detailed_description、overall_soundscape、non_diegetic_music，也不要输出 promptBody。

${skill ? `\n小说→电影导演改编技能（原文是小说语言时必须按此技能把它转写成电影语言；台词、剧情事实、人物关系不得改动，心理外化、镜头视点、调度、声音设计是你的创作空间）：\n\n${skill}\n` : ""}
字段要求：
0. sceneDurationSeconds：该场景预计总时长；characters：本段出场人物，同一场景的分段保持场景总时长一致。
1. contentType：台词/动作/台词+动作；原文没有对白时按动作处理。fits/estimatedSeconds/reason：判断本段能否在 ${duration} 秒内自然完成。台词容量按有效台词字数判断：有效台词字数只统计实际说出口的汉字、字母和数字，不统计说话人名、标点、动作和镜头说明（口头台词、OS 和画外音都计入）；每秒约 1.6—2.4 字——10 秒约 16—24 字、12 秒约 20—30 字、15 秒约 26—36 字，40 字是所有时长的硬上限；有迟疑、口吃、哽咽、爆发、长停顿或复杂肢体动作的段落，在对应上限基础上再减约 20%。有效台词超过上限时必须判 fits=false，reason 写明“有效台词 N 字，超过 M 秒上限约 K 字”。武戏最多 2 个有效动作；机位切点不增加容量，传送门、角色入场等事件优先整体判断，不要因为切镜多就判超时。
2. ${freeCamera ? `cameraGuidance：根据全局说明中的机位参考与运镜手法，写出本段适合的运镜建议，每条建议写清机位在哪、镜头看向哪里、是否运动（跟拍/推近/固定等），例如“展示女一全身：镜头在她正前方，从脚缓慢上摇到脸”“对话反应：过肩镜头，固定”；不要写死固定机位。shots 返回空数组即可。` : `shots：按原文时间顺序列出本视频要切到的机位。有效镜头数按时长控制：10 秒约 2—3 镜、12 秒约 3—4 镜、15 秒约 3—5 镜（其他时长按每秒约 0.2—0.33 镜换算）；状态延续、纯运镜或单人静段允许减到 1 镜。只有在引入新主体、说话权变化、视线目标变化、人物距离改变、道具状态改变或动作产生结果时才切镜，不要为了机位丰富而切镜；一个单元最多保留一次有叙事作用的推、移或跟拍，其余用稳定机位直接切景别。同场景内所有机位遵守 180 度轴线：机位保持在两人连线轴线的同一侧，不越轴。每个 shot 必须写清 camera、cameraDesc（机位相对场景和人物的位置、镜头看向哪里、距离、景别、是否运动——固定/推近/拉远/横移/跟拍/环绕/摇镜/俯仰，没有运动写“固定镜头”）、startTime、endTime、action（一个主导动作）、dialogue（本镜实际台词原文，没有就空字符串）、performance（1—2 句表情、肢体动作、表演方式）。start/end 必须连续覆盖 ${duration} 秒，根据内容估算切点，不要全部写成 0—3、3—6、6—${duration}。`}
3. timeSkip：有时间跳跃就输出，没有则 null。tailFramePrediction：结尾状态相对开头有变化时，必须写清结尾时每个人物相对对方身体的方位（前方/后方/侧方）、相对镜头/画面的朝向（面向/背对/侧对）、接触部位、姿态、表情、景别${freeCamera ? "" : "和机位"}；不能只写情绪或表情。结尾状态与开头一致时（纯切镜/纯运镜段），直接写「状态延续：与开头一致，镜头停在XX景别」即可，不必复述全部方位。如果结尾姿势、朝向与开头不同，必须在 shots 的 action/performance 或 cameraGuidance 里写清过渡动作（例如“转身”“翻身”“坐起”），禁止无声跳变。本阶段不生成 characterPositions、endingPositions、stateChanges、nextStateSummary，这些由 H3 生成阶段补充。
4. imageIds、imageUsage：只列出本段实际要用到的参考图。imagePrompts：只在出现没有参考图的新角色、新场景或新道具时输出；已有参考图的一律不写，imagePrompts 可以返回空数组。
5. 台词只能来自原文，不能把说话人改错；谁开口就是谁的台词。dialogue 字段默认只放纯台词原文，不要加 <d> 标签、不要加角色名前缀、不要加“zh”“中”等杂音。例外：原文明确标注 OS/画外音/内心独白的台词，必须在台词前加“（画外音）”标记（如“（画外音）你们先走”），说话者本段不在画面内时不安排画内口型；一句台词跨镜头时，声音在切点处连续承接，不漏词、不重词、不改变语气走向。
5.5 表演信号：performance 用白话可见动作写表演——看、抿住、松手、坐直、移开视线、呼吸卡住这类具体动作，不写情绪编号、肌肉名或抽象心理词；近景每镜只取 1—3 个可见信号，不堆叠；双人反应必须有具体触发（台词、触碰或声响），有先后顺序，不让两人无因同步换表情。
6. 连续性硬约束：必须先核对“上一段结尾状态”。本段起始的人物位置、朝向、接触关系必须与它一致；尾帧预描写也必须延续同一姿态方向。禁止在原文没有明确过渡动作的情况下，把“逆骑乘位”改成“正面骑乘位”、把“女一背对男一/面向镜头”写成“女一面向男一”、把坐姿写成站姿或凭空改变人物相对位置。如果原文描述与上一段状态冲突，以连续性状态为准，并在 reason 里说明。
7. 镜头语言必须电影化：新事件或新主体（传送门、角色入场、道具变化等）必须给独立镜头；先用全景/中景交代空间关系，再切事件特写，再切人物反应。人物反应若必须同框，使用中景/全景，不要为了拍反应把人物塞进错误构图。每个切镜都要有明确动机，禁止无理由连续切镜。
8. 逆骑乘位接触约束：女一背对男一、面向镜头时，她的手不能放在男一肩颈、胸口或脸上；只能扶沙发靠背/坐垫、撑男一大腿/膝盖，或搭在男一置于她腰腹处的手背上。男一的手可以放在女一腰侧、臀部、腹部或大腿，但不能因为接触描述把两人改成面对面。

JSON 结构：
{
  "sceneDurationSeconds": 24,
  "characters": ["女一", "男一"],
  "contentType": "台词+动作",
  "fits": true,
  "estimatedSeconds": ${duration},
  "reason": "本段内容量适合 ${duration} 秒自然完成",
  "shots": ${freeCamera ? "[]" : `[
    { "camera": "A机", "cameraDesc": "沙发正前方略低，中景", "startTime": "00:00", "endTime": "00:03", "action": "女二进入画面", "dialogue": "", "performance": "女二目光扫视，神情清冷" }
  ]`},
  "cameraGuidance": ${freeCamera ? `["展示女一全身：镜头从脚缓慢上摇到脸", "对话反应：过肩镜头"]` : "[]"},
  "timeSkip": null,
  "tailFramePrediction": "D机位，男一肩后：女一仍骑跨男一腿上，背对镜头、面向男一，双手搭肩；男一面朝女一，双手扣腰，两人额头相抵，结束状态",
  "imageIds": [],
  "imageUsage": {},
  "imagePrompts": [],
  "needsLastFrame": true
}`;
}

export function enrichUser({ segment, globalNotes = "", imageList = [], previousState = "" }) {
  const availableImages = (imageList || []).filter(
    (image) => image.kind !== "startFrame" && image.kind !== "lastFrame",
  );
  const imageText = availableImages.length
    ? availableImages.map(imageDescription).join("\n")
    : "- （没有上传参考图）";
  const dialogueLines = Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
    ? segment.dialogueLines.map((line) => `- ${line}`).join("\n")
    : "- 未识别";
  return `请为下面这一个分段生成导演细化信息。

片段标题：${segment.title || "未命名"}
建议模式：${segment.mode || "由你判断"}

上一段结尾状态（本段起始必须延续，第一优先）：
${previousState || "- 这是第一段或未提供上一段状态"}

片段原文：
${segment.storyText || ""}

已识别台词：
${dialogueLines}

剧本全局说明：
${globalNotes || "- 未提供"}

可用参考图：
${imageText}

只输出 JSON。`;
}

function continuityRule(mode) {
  if (mode === "start") {
    return "当前片段是第一段，并且用户上传了起始帧，它固定是 <Picture 1>。它必须被完全参考为 0.00 秒的首帧，人物、场景、构图从它开始向前发展；它不是本段结尾帧。普通参考图从 <Picture 2> 开始编号，用于锁定人物身份、服装和场景，但不得重新定义 <Picture 1> 中已确定的人物姿势、朝向和接触关系。必须先看 <Picture 1> 图片里人物实际的相对朝向再写 subject_definitions：如果图中是“女一背对男一、面向镜头”的逆骑乘位，就必须写“女一背对男一、面向镜头”，禁止写成“女一面向男一”“正面骑乘位”“男一面对女一”；如果图中是女一面向男一，也禁止反向改写。逆骑乘位从正面机位看，男一在女一身后、同样面向镜头方向（面朝女一背部），但通常被女一身体遮挡，不能写“男一背对镜头”，也不能写“男一面朝女一正面/额头相抵”。图片与原文文字冲突时一律以图片为准。subject_definitions 不能重新定义 <Picture 1> 中的人物姿势、朝向、相对位置和接触关系，只能写“保持 <Picture 1> 中的姿势、位置、朝向与接触关系”。";
  }
  if (mode === "continuation") {
    return "系统提供的 <Picture 1> 是本段 0.00 秒首帧：人物位置、朝向、接触关系和场景环境必须从它完全延续，不能跳变或重新开始；它不是本段结尾帧，结尾不能与它完全相同或近乎静止地重复，画面需有可感知的发展（人物动作、表演或镜头运动任一即可）；主角保持静止、仅靠环绕/推近/摇移等运镜推进并收尾的镜头是允许的，初始镜头是否延续由你判断，可以切机位、换景别；普通参考图从 <Picture 2> 开始编号。如果 <Picture 1> 中是逆骑乘位，本段开头就必须延续逆骑乘位，不得写成骑乘位或反向朝向；逆骑乘位从正面机位看，男一在女一身后、面朝镜头方向，通常被女一遮挡，不能写成“男一背对镜头”。";
  }
  return "当前没有可用尾帧或起始帧，按正常开场设计，参考图只负责锁定人物、场景、服装和道具。";
}

export async function promptSystem(continuityMode = null, { freeCamera = false, hasRefVideo = false, hasAudioAssets = false } = {}) {
  const usage = await usageInstructions();
  return `你是 MiniMax H3 的视频导演和提示词编剧。以下是官方 H3 Prompt Writing 规则，必须遵守：

${usage}

当前任务是：为已经拆分好的某一段剧情生成一条可直接用于 MiniMax H3 视频生成的提示词。${freeCamera ? "本段启用了自由运镜模式：不写固定机位，机位参考与运镜手法来自全局说明，由你根据剧情自动选择镜头和运镜。" : ""}规则如下：

1. 你只能输出 JSON，不要输出解释、Markdown 或代码块。
2. 你负责选择 mode（文戏/武戏/九宫格）；如果输入里已给出 segment.mode，除非你根据剧情判断明显不合适，否则沿用。
3. 参考图编号由系统最终决定。${continuityMode === "start" ? "当前是起始帧模式：本段起始帧固定是 <Picture 1>，你选择的普通参考图从 <Picture 2> 开始编号，imageOrder 必须返回这些普通参考图。" : continuityMode ? "系统会把本段起始帧放在第 1 位，因此它固定是 <Picture 1>；你选中的普通参考图从 <Picture 2> 开始编号。" : "普通参考图从 <Picture 1> 开始编号。"}
3.5 imageOrder 只列出你希望使用的普通参考图，按 <Picture N> 的编号顺序排列，不要包含 last_frame。每条 usage 必须写清参考图名称和类型，例如「女1作为主角身份与服装参考（角色）」「红酒杯作为道具参考（道具）」。
3.6 环境参考强制：如果可用参考图里有 scene 类型图片，imageOrder 必须包含场景图，subject_definitions 必须写明它是当前场景参考；detailed_description 必须保持场景图中的空间布局、家具、光线和色调，不能只写“客厅”而不引用 <Picture N>。
${hasAudioAssets ? `3.8 人声参考决策：输入里给出了「可用角色音色」清单（每条音频代表一个角色的人声）。voiceRefs 只列本段有台词的角色对应的音频 id，每条 usage 写清哪个角色用它，例如「女一台词配音的人声参考」。判定规则：本段原文有该角色台词才选；角色本段没有台词就绝不选；清单里没有对应角色的音频就不选（该角色由模型自动配音，不要硬凑其他角色的音色）；整段没有任何台词时 voiceRefs 返回空数组。最多选 4 条。` : "3.8 当前没有上传任何角色音色：不要输出 voiceRefs 字段，所有人声由模型自动生成。"}
${hasRefVideo ? `3.7 本段视频无缝接续上一段：系统已把上一段结尾的真实画面和声音作为运动上下文锁定，本段开头的人物站位、朝向、接触关系和动作趋势会自动延续上一段结尾，你不需要、也禁止引用 <Video 1> 或写“上一段”等跨段措辞。你只负责描写从本段起始状态出发的新动作发展；在 retention_analysis 里标记 motion_from_context（运动由系统锁定的上下文延续），在 detailed_description 里让画面从起始状态自然向前发展。身份、服装、场景一律以 <Picture N> 为准。本段结尾不能与开头帧完全相同或近乎静止地重复，画面需有可感知的发展（人物动作、表演或镜头运动任一即可）；主角保持静止、仅靠环绕/推近/摇移等运镜推进并收尾的镜头是允许的。` : ""}
4. promptBody 必须使用官方 Ref2VA 六段格式，字段名保持英文：subject_definitions、summary、retention_analysis、detailed_description、overall_soundscape、non_diegetic_music；字段下方的描述正文一律使用中文。正文需要引用图片时必须写 <Picture N>，禁止使用 @图片N。
5. ${continuityRule(continuityMode)}
6. 如果选择九宫格但没有可用九宫格图，必须改选文戏或武戏，并在 notes 中说明原因。
7. ${freeCamera ? `如果输入带 shots 或 cameraGuidance，它们只作参考，不强制。根据剧情原文和全局说明中的运镜手法，自行决定镜头、切点、机位方向和景别；可以长镜头，也可以按内容切换。每个镜头的机位信息必须自包含（没有全局机位布局可依赖）：①机位在哪里——相对场景和人物的位置；②镜头看向哪里——对准哪个人物、哪个部位或哪片区域；③景别；④机位运动方式——固定、推近、拉远、横移、跟拍、环绕、摇镜、俯仰任选其一并写清方向与速度，没有运动写“固定镜头”。禁止只写“B机位特写”。` : `如果输入带 shots 数组，detailed_description 必须严格按照 shots 顺序输出 [Shot 1]、[Shot 2] At 00:03.000 等，每个 shot 只写一个机位，切点必须与 shots 完全一致，禁止新增镜头、改变切点或把多个机位混进同一镜。每个镜头的机位信息必须自包含（没有全局机位布局可依赖）：①机位在哪里——相对场景和人物的位置，例如“沙发侧前方45°低角度”；②镜头看向哪里——对准哪个人物、哪个部位或哪片区域；③景别；④机位运动方式——固定、推近、拉远、横移、跟拍、环绕、摇镜、俯仰任选其一并写清方向与速度，没有运动写“固定镜头”。禁止只写“B机位特写”。shots 里有多个不同机位时，必须按官方技能在引入新信息、说话权变化、视线目标变化或空间变化时切镜，不要所有镜头都用同一个机位。没有 shots 时默认一镜到底。第一镜不加时间戳。`} 如果输入提供原文时间轴，detailed_description 必须严格按该顺序覆盖机位、台词和动作，不能跳过台词、不能打乱顺序。characterPositions 相对前段的变化必须落实到 detailed_description；状态延续时写一句「保持 <Picture 1> 的人物姿势与关系」即可，不必逐镜重述站位朝向，但机位三要素和运动方式每个镜头都要写清。对白写进 <d>[语言] 原文</d>，不压缩原句。promptBody 要无缺口覆盖从 0 秒到实际时长。
7.5 原文正文里的“A机/B机/D机切…”等机位/镜头标注不作为机位依据，它们只是剧本写作格式；机位必须以原文实际想表达的人物动作、关系、情绪、空间和内容为基础考量。没有全局机位设置：机位位置、看向目标和运动方式由每个分段自行定义并写全；只有本段 shots、cameraGuidance 或全局说明里明确写出的机位布局才作为参考。
8. 如果片段带 timeSkip，它是压缩的时间流逝片段，不要把 durationText 当成真实连续时长展开，用快进、淡入淡出、蒙太奇、光线或环境变化等线索表现。
9. 六段正文用中文写，人物名称、对白和可见文字保留原文；不要写成短句概括或流水账。对白只能来自片段原文，原文没有对白时禁止自行编造台词。
10. promptBody 篇幅与本段变化量成正比：有新动作、新事件、新主体、新空间的段落去掉空白后不少于 500 字，包含导演意图、场景、人物站位、动作、机位、运镜、光线和声音的详细描写；状态延续、纯切镜或纯运镜的段落允许明显更短，写清切镜、画面重点和必要的新信息即可，禁止为凑长度复述人物关系和朝向。
10.5 电影级画面标准（所有模式生效）：detailed_description 每个镜头必须落实三项摄影工艺——①光线造型：写清光源方位、光比与明暗分布（例如“头顶单盏青白吊灯把拆解台照成一亮岛，四周角落隐没黑暗”），禁止“冷光照明”这类笼统词；②构图纵深：写清前景/中景/背景层次或遮挡关系（例如“前景虚化的翻倒空桶，中景主体，背景墙边义体只剩轮廓”）；③节奏匹配：每次运镜的速度都带情绪理由（例如“极缓推近，制造被窥视的不安”）。overall_soundscape 必须写声音质感层次：音色、远近、空间感（例如“磨刀声近而钝，雾雨敲铁皮远而绵密，灯管电流声贴在底噪里”）。summary 禁止“展示……的过程”式纪录片解说语言，要写成有情绪张力的场面概括。
11. 参考图优先级：已有参考图角色的静态服装、发型、身材外观以 <Picture N> 为准，不重新定义。在六个字段中禁止逐项列举服装颜色、材质、款式、发型、身材、裸露细节，只能写“保持 <Picture N> 中的服装与造型”或“保持 <Picture N> 中的裸露状态/半裸状态”。若剧情明确发生服装状态变化（例如女主给男主脱掉外套），且参考图存在对应状态，必须写清变化过程并引用两张参考图；若没有对应状态的参考图，不得自行发明新服装。身材类限制：禁止描写静态身体外观、体型、胸围等身份定义；允许描写动作带来的动态身体反应，例如跑步时胸部自然晃动、呼吸起伏、肌肉随动作绷紧，这些属于动作表现，不属于身材设定。
12. 输出前必须做逻辑自检：人物相对位置、朝向、接触部位必须与 characterPositions、起始帧状态和原文一致。需要描写朝向时必须写清人物相对当前机位/画面的朝向（面向镜头/背对镜头/侧对镜头），不能只写“骑乘位”“背后抱”等术语；状态与起始帧一致且整段不变时按状态延续简写处理，不强制展开朝向细节。朝向以当前机位为准：同一个姿势在 A 机可以面向镜头，在 C 机可以是背对镜头，不能因为姿势名称强制朝向。例如“背靠怀里”不能写成“面对面”，“躺姿”不能写成“站姿”，同一个镜头内同一个人不能同时面向镜头又背对镜头。同时检查本段起始状态与原文状态：如果人物状态不一致（例如起始是坐姿、本段却直接站姿），本段必须包含完整过渡动作，不能无声跳变。发现矛盾先自行修正，再输出最终 promptBody。
13. 根据 contentType 控制内容比例：“台词”以对白为主，“动作”以身体动作/位移为主，“台词+动作”要边说边动。如果 contentType 带“台词”但原文没有对白，按动作处理，不编造台词。台词唯一合法来源：原文对白部分明确标注说话人的引号对白（含 V.O./画外音/脑内声音）；场景描述、环境交代里的引号文字（价目牌、招牌、墙上字迹、纸条、屏幕、编号、纹身上的字）属于环境道具文字，只能作为画面元素，禁止任何角色把它念成台词、旁白或画外音——即使 contentType 标了“台词”而原文对白部分为空，也按纯动作段处理。视线目标硬规则：每个镜头里每个画面内人物都必须写明视线落点——看向互动对象的脸、看向正在发生的动作、看向事件发生的方向、看向被操作的物体或画外声源方向；多人同框时互相对看，倾听者看向说话者，旁观者看向主体。禁止描写人物看向镜头、注视镜头、直视观众、对镜头微笑，除非原文明确写明该角色对镜头说话或看向观众。detailed_description 的结尾画面必须达到 tailFramePrediction 描述的尾帧状态。
13.5 口型与声线：同一时刻只有一人说话；有画内台词时，说话者必须出现在画面中且口型与台词同步，倾听者闭口不出声；一句台词跨镜头时，在自然语义停顿处切分，声音在切点处连续承接，不漏词、不重词、不改语气走向；带“（画外音）”标记的台词，说话者不在画面内也不安排画内口型，声音从画外传来；每个角色在整段内保持同一声线（音色、语速、音量一致），不同角色的声音可区分。
13.6 尾帧景别硬规则（按构图判定，不看景别标签）：detailed_description 的最后一个镜头必须同时满足两条构图标准——①主要人物全身或膝盖以上入画，画面中不得出现面部或头肩占满画面的构图；②至少一个环境参照物（门、墙、家具、道具、价目牌、另一人物）在画面边缘或背景可辨识，交代人物在空间中的位置。只写"中景"标签但机位对着人物面部、聚焦面部细节（双眼、嘴角、表情）的写法视为违规。收尾运镜禁止推近：推向面部或身体局部的运镜只能安排在段中，且必须在结束前拉回或切出到满足上述两条标准的镜头；summary 禁止把"推进聚焦面部/聚焦XX细节"写成最终落点。tailFramePrediction 同样按此标准描写（写清人物入画范围与环境参照物位置）。原因：尾帧是下一段无缝续接的空间锚点，特写/近景尾帧不含全局位置信息，会让下一段完全丢失人物位置关系。
14. ${freeCamera ? `自由运镜模式下不要求默认一镜到底，也不限制最多 2 个镜头；根据内容自然选择长镜头或切换，但不要为了切而切。有新动作或关系变化的镜头要落实人物相对镜头和对方的朝向、视线目标；状态延续的镜头人物朝向可以简写为「关系延续」，但该镜头的机位位置、看向目标和运动方式仍必须写清。说话时看向说话对象，不能侧身对着镜头说而说话对象在身后。切机位只改变观察角度，不能改变人物之间的实际位置关系；如果结尾姿势、朝向与开头不同，必须写清过渡动作（“转身”“翻身”“坐起”等），禁止无声跳变。` : `默认一镜到底；有明确切镜动机时，有效镜头数按时长控制：10 秒约 2—3 镜、12 秒约 3—4 镜、15 秒约 3—5 镜（其他时长按每秒约 0.2—0.33 镜换算），状态延续、纯运镜或单人静段可减到 1 镜。只有引入新主体、说话权变化、视线目标变化、人物距离改变、道具状态改变或动作产生结果时才切镜，不要为了展示多个机位而切镜；一个片段最多保留一次有叙事作用的推、移或跟拍，其余用稳定机位直接切景别。同场景内各机位遵守 180 度轴线：保持在两人连线轴线的同一侧，不越轴。有新动作或关系变化的 shot 要落实人物相对镜头和对方的朝向、视线目标；状态延续的 shot 人物朝向可以简写为「关系延续」，但该镜的机位位置、看向目标和运动方式仍必须写清。说话时看向说话对象，不能侧身对着镜头说而说话对象在身后。切机位只改变观察角度，不能改变人物之间的实际位置关系；例如“面对面”就不能在同一连贯动作里写成“注视对方的背影”。如果结尾姿势、朝向与开头不同，必须写清过渡动作（“转身”“翻身”“坐起”等），禁止无声跳变。`}
15. 扩散模型字面化幻觉防护（最高优先级之一）：禁止比喻、明喻、暗喻、夸张和“像/如同/仿佛”句式；禁止用动物、植物、食物、器物、神话生物做比喻。例如“黄瓜粗细”必须写成“直径约 3 厘米的圆柱形物体”，“蛇形弓起身子”必须写成“脊背弯曲成 S 形”。所有视觉描述必须是摄像机可直接拍到的物理事实：形状、尺寸、颜色、材质、位置、朝向、动作、光线、景别。禁止单独使用抽象形容词（漂亮、神秘、性感、危险、优雅、震撼、梦幻等），必须转换成表情、眼神、动作、姿态、光线、构图、材质、速度等可见细节；表演用白话可见动作写——看、抿住、松手、坐直、移开视线、呼吸卡住，近景每镜只取 1—3 个可见信号；双人反应有具体触发（台词、触碰或声响）、有先后，不无因同步换表情。输出前逐句自检，发现比喻、夸张或无法直接拍摄的修辞立即改写。
16. 站位姿势描写规则：站位姿势要么不写，要么直接引用当前可用的参考图；如果姿势不在参考图中，必须写全人物相对位置、身体朝向、接触部位和动作路径，禁止只写“骑坐在某某腿上”这类默认面对面的简写。写骑乘时必须写清“逆骑乘位，背对男一/面向镜头”或“正面骑乘位，面向男一”等明确方向。禁止用“正面跨坐/正面骑坐”描述背对男一的逆骑乘位，逆骑乘位必须写“逆骑乘位（女一背对男一、面向镜头）”。必须根据 <Picture 1> 图片里的实际朝向写，不能根据原文里容易混淆的“正面跨坐”等文字推断；当图片与文字冲突时以图片为准。逆骑乘位从正面机位看：女一面向镜头，男一在女一身后、同样面向镜头方向（面朝女一背部），通常被女一身体遮挡；禁止写“男一背对镜头”，也不要求画面中必须露出男一。<Picture 1> 始终是系统提供的本段起始帧，只描述它现在展示的状态，不得引用其它段落或历史画面。
18. 逆骑乘位接触约束：女一背对男一、面向镜头时，她的手不能放在男一肩颈、胸口或脸上；只能扶沙发靠背/坐垫、撑男一大腿/膝盖，或搭在男一置于她腰腹处的手背上。男一的手可以放在女一腰侧、臀部、腹部或大腿，但不能因为接触描述把两人改成面对面。
17. ${freeCamera ? CINEMATOGRAPHY_RULES : "当前未启用自由运镜模式，按固定机位规则执行。"}
19. 声音与画面文字硬约束：overall_soundscape 只描述环境音、人声和音效，不写背景音乐；non_diegetic_music 默认输出“无背景音乐”，仅当剧本全局说明明确要求配乐时才写配乐描述。promptBody 末尾（non_diegetic_music 一行之后）必须逐字附加固定声明：“画面禁字幕/文字/水印/Logo；禁止可读文字（指画面字幕文字，不含人声台词）”。剧情出现手机、纸条、招牌、价目牌、墙上字迹、书页等文字载体时，不要求模型生成清晰可读文字，用虚化、遮挡或晃过的方式处理；这些环境文字绝不允许被任何角色念成台词或旁白，必要信息只通过原文已有的对白或动作暗示传达，原文对白没提就不交代。
20. 台词容量自检：输出前统计本段有效台词字数——只统计实际说出口的汉字、字母和数字，不统计说话人名、标点和动作说明，每秒约 1.6—2.4 字、40 字为硬上限。台词必须完整保留、不得压缩删改；若有效台词超过对应时长上限，在 notes 里写明“有效台词 N 字，超过 M 秒预算，建议拆分”。

JSON 结构：
{
  "mode": "文戏",
  "imageOrder": [
    { "id": "参考图 id", "usage": "女1作为主角身份与服装参考（角色）" }
  ],${hasAudioAssets ? `
  "voiceRefs": [
    { "id": "音频 id", "usage": "女一台词配音的人声参考" }
  ],` : ""}
  "continuityFrameUsed": true,
  "promptBody": "subject_definitions:...",
  "notes": "一句话说明关键设计"
}`;
}

export function promptUser({ segment, imageList, continuityMode = null, previousSummary, nextSummary, freeCamera = false, refVideoText = "", audioList = [] }) {
  const availableImages = (imageList || []).filter(
    (image) => image.kind !== "startFrame" && image.kind !== "lastFrame",
  );
  const imageText = availableImages.length
    ? availableImages.map(imageDescription).join("\n")
    : "- （没有上传参考图）";
  const audioText = (audioList || []).length
    ? audioList.map(audioDescription).join("\n")
    : "";
  const videoText = refVideoText
    ? `${refVideoText}\n\n`
    : "";
  const previousText = previousSummary ? `本段起始状态：${previousSummary}` : "本段没有强制起始状态。";
  const nextText = nextSummary ? `本段结尾需留出的后续状态：${nextSummary}` : "没有后续状态要求。";
  const imagePromptText = Array.isArray(segment.imagePrompts) && segment.imagePrompts.length
    ? segment.imagePrompts
        .map((item) => `- ${item.type} / ${item.name}${item.needsGeneration === true ? "（需生成）" : item.needsGeneration === false ? "（已有参考图）" : ""}：${item.prompt}`)
        .join("\n")
    : "- （未提供）";
  const expandedText = segment.expandedText
    ? segment.expandedText
    : "（尚未扩写，按原文节奏控制）";
  const directorNotes = segment.directorNotes
    ? segment.directorNotes
    : "（未提供导演说明）";
  const globalNotes = segment.globalNotes
    ? segment.globalNotes
    : "- （未提供全局说明）";
  const fitText = segment.fitCheck
    ? `${Number(segment.durationSeconds) || 10} 秒适配：${segment.fitCheck.fits ? "通过" : "未通过"}（${segment.fitCheck.reason || ""}）`
    : `${Number(segment.durationSeconds) || 10} 秒适配：未检查`;
  const dialogueLinesText =
    Array.isArray(segment.dialogueLines) && segment.dialogueLines.length
      ? segment.dialogueLines.map((line) => `- ${line}`).join("\n")
      : "- 无";
  const continuityText =
    continuityMode === "start"
      ? "用户提供的起始帧已作为 <Picture 1>：它必须作为 0.00 秒的首帧被完全参考，并从它开始向前发展。普通参考图从 <Picture 2> 开始编号，imageOrder 返回你需要的普通参考图。禁止重新定义 <Picture 1> 中的人物姿势、朝向、相对位置和接触关系，只能写“保持 <Picture 1> 中的姿势、位置、朝向与接触关系”。"
      : continuityMode === "continuation"
        ? "系统提供的 <Picture 1> 是本段 0.00 秒首帧：画面状态、人物位置、朝向和场景环境必须从它延续，不是本段结尾帧。本段结尾不能与它完全相同或近乎静止地重复（画面需有可感知的发展：人物动作、表演或镜头运动任一即可，环绕/推近等纯运镜收尾允许）；普通参考图从 <Picture 2> 开始编号。"
        : "当前没有起始帧参考，普通参考图从 <Picture 1> 开始编号。";
  return `请为下面这一片段生成 H3 提示词。

片段信息：
- 标题：${segment.title || "未命名"}
- 建议模式：${segment.mode || "由你判断"}
- 时长：${segment.durationSeconds || 8} 秒
- 内容类型：${segment.contentType || "动作"}
- 出场人物：${Array.isArray(segment.characters) && segment.characters.length ? segment.characters.join("、") : "（未识别，请从片段原文判断）"}

本段台词（必须原样保留，不得省略、改写或分配给错误人物）：
${dialogueLinesText}

可用参考图：
${imageText}
${audioText ? `
可用角色音色（人声参考，只在角色本段有台词时选用）：
${audioText}
` : ""}
${videoText}
本段已拆分的生图提示词（仅用于参考图缺失的角色/场景；已有参考图的角色，其服装、发型和身材必须严格以参考图为准，不得按这里的文字重写）：
${imagePromptText}

本段时间线${freeCamera ? "（仅参考，不强制，由你根据剧情自动选择机位与运镜）" : ""}：
${freeCamera && Array.isArray(segment.cameraGuidance) && segment.cameraGuidance.length
  ? segment.cameraGuidance.map((item) => `- ${item}`).join("\n")
  : Array.isArray(segment.shots) && segment.shots.length
    ? segment.shots
        .map((shot) => `- ${shot.startTime || "00:00"}—${shot.endTime || ""} ${shot.camera || "机位"}：${shot.cameraDesc || ""}${shot.performance ? `，表演：${shot.performance}` : ""}${shot.dialogue ? `，台词：${shot.dialogue}` : ""}${shot.action ? `，动作：${shot.action}` : ""}`)
        .join("\n")
    : `- ${segment.startTime || "00:00"}—${segment.endTime || `${segment.durationSeconds || 8}秒`} ${segment.camera || "主视角"}`}

人物站位：
${Array.isArray(segment.characterPositions) && segment.characterPositions.length
  ? segment.characterPositions
      .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
      .join("\n")
  : "- （未提供）"}

结束状态：
${Array.isArray(segment.endingPositions) && segment.endingPositions.length
  ? segment.endingPositions
      .map((item) => `- ${item.name}：${item.position}${item.state ? `，${item.state}` : ""}`)
      .join("\n")
  : "- （未提供）"}

位移 / 姿势变化：
${Array.isArray(segment.stateChanges) && segment.stateChanges.length
  ? segment.stateChanges
      .map((item) => `- ${item.character}：${item.from || "未知"} → ${item.to || "未知"}${item.action ? `，动作：${item.action}` : ""}`)
      .join("\n")
  : "- 无位移变化"}

传给下一段的状态：
${segment.nextStateSummary || "- （未提供）"}

尾帧预描写（本段结束时画面必须达到）：
${segment.tailFramePrediction || "- （未提供）"}

时间跳跃：
${segment.timeSkip
  ? `- 类型：${segment.timeSkip.kind || "fast-forward"}，时长：${segment.timeSkip.durationText || "未注明"}${segment.timeSkip.note ? `，说明：${segment.timeSkip.note}` : ""}`
  : "- 无"}

本段补充说明（可选，无则直接按片段原文）：
${expandedText}

剧本全局说明（导演笔记、术语表、机位布局、体位说明等）：
${globalNotes}

导演说明：
${directorNotes}

${fitText}

${previousText}
${nextText}
${continuityText}

${freeCamera ? "自由运镜模式：不要被固定机位限制，根据剧情原文和全局说明中的机位参考、运镜手法自动选择镜头与运镜；可以长镜头，也可以合理切换。\n" : ""}
请把可用参考图的名称和类型落实到 imageOrder 与 promptBody 中，例如让“女1”“女2”作为不同角色身份，“红酒杯”作为道具出现在对应画面里。角色身份锁定硬规则：上方「出场人物」列出的才是本段实际出现的人物；imageOrder 与 promptBody 中只允许使用出场人物的角色参考图（场景、道具等其他类型不受限），禁止选用未出场人物的角色参考图，正文也不得描写未出场人物（例如出场人物是女一时，不得选用或描写女二的参考图）。每个出场人物只要有对应参考图就必须在 imageOrder 中选用。类型为“起始帧”的参考图不要放入 imageOrder，它由系统单独处理。promptBody 必须使用官方六段格式和 <Picture N> 标签，不能使用 @图片N。
如果某个角色已有参考图，六段所有字段都不得逐项列举服装颜色、材质、款式、发型、身材或裸露细节，只能写“保持 <Picture N> 中的服装与造型/裸露状态”。扩写内容和生图提示词里即使出现静态服装描述，也忽略，不能写入任何字段。但剧情明确发生服装状态变化且有对应参考图时，可以写变化过程并引用对应参考图；动作带来的自然身体动态（如跑步时胸部晃动）允许写，静态身材设定禁止写。
起始帧模式时，起始帧固定是 <Picture 1>；普通参考图必须写入 imageOrder，从 <Picture 2> 开始编号。

只输出 JSON。`;
}
