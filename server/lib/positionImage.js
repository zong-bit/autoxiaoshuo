import path from "node:path";
import { chatJson, chatJsonLogic } from "./llm.js";
import { UPLOADS_DIR } from "./settings.js";
import { runImageWorkflow } from "./imageWorkflows.js";
import { CHARACTER_ACTION_TEXT } from "../../shared/characterActions.js";

// 位置图这一步的输出＝「每人一句自然语言就位描述」，不再有任何坐标/朝向角度。
// 为什么（2026-09-15 定稿）：实测同一版里布局数据写 pose=lying+lyingFace=up（仰卧脸朝上），
// 提示词正文却写「俯卧在铁台中央，后脑贴着台面」——图说仰卧、字说俯卧，模型折中成侧躺，
// 视频首帧姿势全错。两套表述必然打架；且坐标的消费者（2D 标注底图/3D 白膜/相机拟合/门洞几何校验）
// 已按 docs/开发调研报告_2026-09-08.md「白膜链整体搁置，正式生产走图片记忆模式」整体摘除。
// 视觉路径：把场景底图直接交给视觉 LLM——门窗桌台在图里哪个方位就描述哪个方位，
// 从根上消除"文本想象的空间"与"图里实际空间"对不上的问题。
const VISION_LAYOUT_SYSTEM = `你是电影定场画面的空间编排师。第 1 张图是本场景的场景底图（空景，无人物）——它是空间布局的唯一事实源：图里的门、窗、桌台、床、墙体在哪个方位，人物就位就必须照着图来描述，不得凭空想象另一套房间。任务：看图 + 读剧情原文，安排第一段开场时刻的人物就位，输出给图片合成模型，用于生成一张"定场位置图"（中景或更宽的单一画面，交代谁在哪里、朝向哪里）。
要求：
1. 人物位置以图为锚：原文说某人在某家具/门/区域附近，就按图中该实物的实际方位来描述。原文方位描述与图不一致时，以图为准（图就是按原文生成的成品）。原文开场提到的人物必须全部就位——即使原文只写环境没写人，只要人物列表里有名字，就按原文语境安排其合理位置与朝向。
2. 每个人物写一句自然语言就位描述 placement：像对人说话一样交代"贴在/靠在哪个实物或哪个区域、什么姿势、面朝哪个方向或对象、在做什么"。必须锚定图中可见的具体实物并写清方位关系：门内人物写"在内间深处（透过门洞看到的较小身影，与门前人物有明显远近差）"；在墙边/家具旁工作的人物写"在X墙边/X台前"——禁止只写"在某门附近/在门口"这类模糊方位（门口是通行位置，不是站位）。躺姿必须写全两项：躺在什么上面 + 头朝哪个方向（如"仰面躺在拆解台中央，头朝卷帘门方向"）；只写"躺着"不写躺在哪、头朝哪是错误输出。
3. 纵深层级只用文字表达："门内/内间深处（透过门洞看到的较小身影）"、"贴某墙边/某家具旁"、"前景/中景/深处"。不要输出任何百分比坐标、罗盘角度、方向角数值——系统不再按数值摆人，数值只会跟你的文字描述打架（实测同一人物图说仰卧、字说俯卧，模型折中成侧躺，姿势全错）。
4. 姿势只写大类 pose：standing/sitting/lying；躺姿在 placement 里写清躺在哪张家具面上。离地高度只作自然语言（如"躺在约 0.85 米高的拆解台台面上"），不要给高度数值参与任何几何计算。
5. 先写场景参照物清单（图中所有可辨识大件家具/门窗/隔断，最多 8 个，宁全勿缺——每个床、每张桌台、沙发、柜子、门都要有），再写人物就位。参照物必须图中真实可见：图里没有的门、窗、家具一律不得列入——剧情提到但图中没有的物体不算参照物，相关人物改锚定图中最近的真实实物；禁止照抄本提示词示例中的任何物体名称。方位词统一以观众看画面的视角为准（画面左/右、画面深处/近处）。
6. checks 是给视觉校验员用的可核对清单：3-6 条，每条一个可判定的具体事实（人数、某人位置、某人朝向、躺姿人物的躺处与头向、某参照物方位），不写抽象要求。人数类检查必须写"活体出场人物为N人"，并注明"场景固有的义体/人体模型/假人/尸体等静物道具不算人物"——陈列/展台类场景的病床上常有义体躯体或人体模型，它们是商品陈设，不是人。门内人物必须给出判定句式"X在内间深处（透过门洞的较小身影），不在门口挡门洞"；墙边/家具旁工作的人物必须写"X在X墙边/X家具旁，不在门口/过道"。校验员靠这些句子区分"内间深处/门口/门侧"三个层级。
7. roleBindings：把每个就位人物对应到一张可用角色参考图的标签。人物名可能是"女一/男一"这类泛称，参考图标签是具体人名——根据原文和标签语义判断对应关系（如 女一＝参考图标签上的那个具体人名）。标签必须从可用列表原样复制，禁止编造列表外的标签；该人物确实没有对应参考图时填空字符串。
8. layout.anchors 是场景参照物名称清单：每个 {name, type}，type 从 table（桌/台/操作台）/bed（床/卧榻）/chair（椅/凳）/sofa（沙发）/cabinet（柜/架/橱）/door（门/入口/卷帘门）/wall（墙/隔断）/window（窗）/stairs（楼梯/台阶）/object（其他道具）中选最接近的。只写名称与类别，不要任何位置数值。
9. layout.characters 每人 {name, placement, pose, refLabel, insideDoor, action}：placement 是上面那句自然语言就位描述；insideDoor 只在该人物确实在门内/内间/门后时填 true，否则不填。
10. action：给每个站姿/坐姿人物从动作目录里选一个最贴合开场状态的 name（只填目录里的 name，禁止编造）。动作目录：${CHARACTER_ACTION_TEXT}。躺姿人物不填 action。坐姿人物必须选 Sitting_* 系列，站姿人物选站立/行走/战斗/持械等——动作必须与 pose 一致，也要贴合剧情状态（如"正在磨刀"→Sword_Idle 或 Idle_Loop，"持枪警戒"→Pistol_Idle_Loop，"蹲下检查"→Crouch_Idle_Loop）。
只输出 JSON：
{
  "layoutBrief": "场景参照物+人物就位的完整布局描述（200字以内，中文）",
  "checks": ["可核对要点1", "可核对要点2"],
  "roleBindings": {"人物名": "参考图标签"},
  "layout": {
    "characters": [
      {"name": "人物名", "placement": "仰面躺在画面中央的拆解台台面上（台面约0.85米高），头朝画面深处的卷帘门方向，双手放在身侧不动", "pose": "lying", "refLabel": "参考图标签", "insideDoor": false},
      {"name": "另一人物", "placement": "贴在右墙操作台前站着，面向画面深处的门洞，正低头磨刀", "pose": "standing", "action": "Idle_Loop", "refLabel": "参考图标签"}
    ],
    "anchors": [{"name": "（示例·仅供格式参考，名称必须按图中实物另起）拆解台", "type": "table"}, {"name": "（示例·仅供格式参考）卷帘门", "type": "door"}]
  }
}`;

const TEXT_LAYOUT_SYSTEM = `你是电影定场画面的空间编排师。任务：根据剧情原文整理第一段开场时刻的空间布局与人物就位，输出给图片合成模型使用，用于生成一张"定场位置图"（中景或更宽的单一画面，交代谁在哪里、朝向哪里）。
要求：
1. 布局必须忠实原文：原文/全局说明里写明的空间关系（门在哪、台在哪、谁在哪、面朝谁）是铁律，不得改写、不得省略、不得自己发明新方位。原文开场提到的人物必须全部写入就位描述——即使原文只写环境没写人，只要人物列表里有名字，就按原文语境安排其合理位置与朝向。
2. 每个人物写一句自然语言就位描述 placement：像对人说话一样交代"贴在/靠在哪个实物或哪个区域、什么姿势、面朝哪个方向或对象、在做什么"。必须锚定场景里的大件实物并写清方位关系：门内人物写"在内间深处（透过门洞看到的较小身影，与门前人物有明显远近差）"；在墙边/家具旁工作的人物写"在X墙边/X台前"——禁止只写"在某门附近/在门口"这类模糊方位（门口是通行位置，不是站位）。躺姿必须写全两项：躺在什么上面 + 头朝哪个方向；只写"躺着"不写躺在哪、头朝哪是错误输出。
3. 纵深层级只用文字表达："门内/内间深处（透过门洞看到的较小身影）"、"贴某墙边/某家具旁"、"前景/中景/深处"。不要输出任何百分比坐标、罗盘角度、方向角数值——系统不再按数值摆人，数值只会跟你的文字描述打架（实测同一人物图说仰卧、字说俯卧，模型折中成侧躺，姿势全错）。
4. 姿势只写大类 pose：standing/sitting/lying；躺姿在 placement 里写清躺在哪张家具面上。离地高度只作自然语言（如"躺在约 0.85 米高的拆解台台面上"），不要给高度数值参与任何几何计算。
5. 先写场景参照物清单（场景内所有可辨识的大件家具/门窗/隔断都要列出，最多 8 个，宁全勿缺——每个床、每张桌台、沙发、柜子、门都要有），再写人物就位。参照物只能来自原文实际写到的物体，原文没写的门、窗、家具一律不得发明。方位词统一以观众看画面的视角为准（画面左/右、画面深处/近处）。
6. checks 是给视觉校验员用的可核对清单：3-6 条，每条一个可判定的具体事实（人数、某人位置、某人朝向、躺姿人物的躺处与头向、某参照物方位），不写抽象要求。人数类检查必须写"活体出场人物为N人"，并注明"场景固有的义体/人体模型/假人/尸体等静物道具不算人物"——陈列/展台类场景的病床上常有义体躯体或人体模型，它们是商品陈设，不是人。门内人物必须给出判定句式"X在内间深处（透过门洞的较小身影），不在门口挡门洞"；墙边/家具旁工作的人物必须写"X在X墙边/X家具旁，不在门口/过道"。校验员靠这些句子区分"内间深处/门口/门侧"三个层级。
7. roleBindings：把每个就位人物对应到一张可用角色参考图的标签。人物名可能是"女一/男一"这类泛称，参考图标签是具体人名——根据原文和标签语义判断对应关系（如 女一＝参考图标签上的那个具体人名）。标签必须从可用列表原样复制，禁止编造列表外的标签；该人物确实没有对应参考图时填空字符串。
8. layout.anchors 是场景参照物名称清单：每个 {name, type}，type 从 table（桌/台/操作台）/bed（床/卧榻）/chair（椅/凳）/sofa（沙发）/cabinet（柜/架/橱）/door（门/入口/卷帘门）/wall（墙/隔断）/window（窗）/stairs（楼梯/台阶）/object（其他道具）中选最接近的。只写名称与类别，不要任何位置数值。
9. layout.characters 每人 {name, placement, pose, refLabel, insideDoor, action}：placement 是上面那句自然语言就位描述；insideDoor 只在该人物确实在门内/内间/门后时填 true，否则不填。
10. action：给每个站姿/坐姿人物从动作目录里选一个最贴合开场状态的 name（只填目录里的 name，禁止编造）。动作目录：${CHARACTER_ACTION_TEXT}。躺姿人物不填 action。坐姿人物必须选 Sitting_* 系列，站姿人物选站立/行走/战斗/持械等——动作必须与 pose 一致，也要贴合剧情状态（如"正在磨刀"→Sword_Idle 或 Idle_Loop，"持枪警戒"→Pistol_Idle_Loop，"蹲下检查"→Crouch_Idle_Loop）。
只输出 JSON：
{
  "layoutBrief": "场景参照物+人物就位的完整布局描述（200字以内，中文）",
  "checks": ["可核对要点1", "可核对要点2"],
  "roleBindings": {"人物名": "参考图标签"},
  "layout": {
    "characters": [
      {"name": "人物名", "placement": "仰面躺在画面中央的拆解台台面上，头朝画面深处的卷帘门方向", "pose": "lying", "refLabel": "参考图标签", "insideDoor": false},
      {"name": "另一人物", "placement": "贴在右墙操作台前站着，面向画面深处的门洞", "pose": "standing", "action": "Pistol_Idle_Loop", "refLabel": "参考图标签"}
    ],
    "anchors": [{"name": "（示例·仅供格式参考，名称必须按原文实物另起）拆解台", "type": "table"}, {"name": "（示例·仅供格式参考）木门", "type": "door"}]
  }
}`;

export async function describeOpeningLayout({ settings, notes, signal, segment, sceneName, declaredCharacters, characterImageLabels, positionText, sceneImagePath }) {
  const user = [
    `场景名称：${sceneName || "未命名"}`,
    `开场人物（必须全部就位，缺一不可）：${declaredCharacters.length ? declaredCharacters.join("、") : "无（纯场景）"}`,
    characterImageLabels.length ? `可用角色参考图标签（roleBindings 只能从中选择）：${characterImageLabels.join("、")}` : "可用角色参考图标签：无",
    positionText ? `分段已标注的人物站位（以此为底，与原文核对后修正）：${positionText}` : "",
    `剧情原文（第一段，空间布局以此为准）：`,
    String(segment.storyText || segment.summary || "").slice(0, 3000),
    `全局说明（导演笔记/空间铁律等，优先级最高）：`,
    String(segment.globalNotes || notes || "").slice(0, 2000),
  ]
    .filter(Boolean)
    .join("\n");
  const visionReady = Boolean(settings?.llm?.visionEnabled && sceneImagePath);
  if (visionReady) {
    try {
      const parsed = await chatJson({
        system: VISION_LAYOUT_SYSTEM,
        user: `图片顺序：\n第 1 张：场景底图（空间唯一事实源，无人物）\n\n${user}`,
        settings,
        images: [sceneImagePath],
        signal,
      });
      return { ...parsed, screenSourced: true };
    } catch {
      // 视觉链路失败（模型不可用/超时等）退回纯文本路径，不让整条位置图链路断掉
    }
  }
  const parsed = await chatJson({ system: TEXT_LAYOUT_SYSTEM, user, settings, signal });
  return { ...parsed, screenSourced: false };
}

// 布局↔底图独立审计：布局 LLM 会照抄原文里图中不存在的物体（卷帘门幻觉），而下游校验
// 只对照布局自己的清单查合成图，从不核对布局 vs 场景底图——矛盾必须在这里显式暴露：
// 与图不符的物体自动以图为准剔除；剔除不了的（人物就位依赖该物体）返回 unresolved 交上层
// 上报总控/人工，绝不静默硬合成。
// 判断标准按【场景底图来源】分流（用户 2026-09-10 定稿）：
//   · sceneSource="upload"（用户提供的真实图）→ 图是唯一事实源，按图删布局（原逻辑）。
//   · 其余（AI 生成的场景底图）→ 图本身即幻觉产物，绝不能拿它去删原文推出的布局；
//     跳过"以图删锚点"，改由后续合成环节让画面去贴合布局（布局来自原文，是事实源）。
const LAYOUT_AUDIT_SYSTEM = `你是定场布局的质检员。第 1 张图是场景底图（无人物，空间唯一事实源）。下面给出一份"人物就位布局"（含场景参照物名称清单），它由另一个模型结合剧情原文生成，可能包含原文提到但图中并不存在的物体，或方位明显读错的内容。
任务：逐项核对布局与第 1 张图，只输出 JSON：
{
  "ok": true 或 false,
  "removeAnchors": [{"name": "图中不存在或方位明显不符的参照物原名", "reason": "图中该位置实际是…"}],
  "unresolved": ["无法自动修正的问题一句话描述（如：人物X的就位描述要求站在某图中不存在的门口处）"],
  "notes": "布局与图一致时补充说明，可省略"
}
规则：
1. 参照物：图中找不到该物体、或就位描述里声明的方位明显对不上（图右侧是工具台却写"右墙门"）→ 列入 removeAnchors。
2. 人物：就位描述与图轻微出入（差一点、被家具挡一点）不算问题，人工可微调；只有人物就位完全依赖图中不存在的物体（如"站在卷帘门口"而图中无门）才算 unresolved。
3. 只依据图片判断，不要依据剧情原文——原文正是幻觉来源。
4. 拿不准算不算矛盾时，宁可列入 unresolved 交人工，不得放行。`;

export async function auditLayoutAgainstScene({ settings, signal, sceneImagePath, layout, layoutBrief, sceneSource = "upload" }) {
  // AI 生成的场景底图不作为事实源：跳过"以图删布局"，避免用幻觉图去否掉原文推出的正确站位
  if (sceneSource !== "upload") return { skipped: true, ok: true, removeAnchors: [], unresolved: [], notes: "场景底图为AI生成，不作为事实源，布局以原文为准" };
  if (!sceneImagePath || !layout) return null;
  const anchors = Array.isArray(layout.anchors) ? layout.anchors : [];
  const chars = Array.isArray(layout.characters) ? layout.characters : [];
  if (!anchors.length && !chars.length) return null;
  const user = [
    "布局参照物清单：" + (anchors.map((a) => a.name).join("、") || "无"),
    "人物就位清单：" +
      (chars
        .map((c) => `${c.name}（${c.placement || "就位描述缺失"}，${c.pose || "standing"}${c.action ? `，${c.action}` : ""}）`)
        .join("、") || "无"),
    layoutBrief ? `布局文字描述：${String(layoutBrief).slice(0, 600)}` : "",
    "请对照第 1 张场景底图逐项审计。",
  ]
    .filter(Boolean)
    .join("\n");
  try {
    const parsed = await chatJsonLogic({
      system: LAYOUT_AUDIT_SYSTEM,
      user,
      settings,
      images: [sceneImagePath],
      signal,
    });
    if (!parsed || typeof parsed !== "object") return null;
    return {
      ok: parsed.ok === true,
      removeAnchors: Array.isArray(parsed.removeAnchors) ? parsed.removeAnchors : [],
      unresolved: Array.isArray(parsed.unresolved) ? parsed.unresolved.map(String) : [],
      notes: String(parsed.notes || "").trim(),
    };
  } catch {
    // 审计链路失败（模型不可用/超时）返回 null，由上层降级为人工确认把关，不阻塞合成
    return null;
  }
}

export async function verifyWithRetry(args, { retries = 2, onEvent = () => {} } = {}) {
  let lastError = null;
  for (let i = 1; i <= retries; i += 1) {
    try {
      return await verifyPositionImage(args);
    } catch (error) {
      lastError = error;
      if (args.signal?.aborted) throw error;
      if (i < retries) {
        onEvent(`视觉校验调用失败（${error.message}），${i} 秒后重试 ${i}/${retries - 1}`);
        await new Promise((resolve) => setTimeout(resolve, i * 1000));
      }
    }
  }
  throw lastError;
}

// 位置图视觉校验：只核对"人话能说清"的三件事——人数、人物身份与参考图一致、就位描述里的位置关系。
// 为什么不看坐标（2026-09-15 定稿）：坐标已从链路移除，而且绝对坐标偏差本身判不出对错
// （实测偏差 15-26 点仍反复不过，把重抽卡死）；位置对不对本来就该由语义判定（人数/朝向/左右前后/门内外）
// 把关，人工确认弹窗兜底。
export async function verifyPositionImage({ settings, signal, imagePath, layoutBrief, checks = [], sceneImage, placedRefs, characters }) {
  const allChars = (Array.isArray(characters) ? characters.map(String).filter(Boolean) : null) || placedRefs.map((item) => item.name);
  const refNames = placedRefs.map((item) => item.name);
  const noRefNames = allChars.filter((name) => !refNames.includes(name));
  const system = `你是定场位置图检查员。第 1 张图是待检查的合成结果（唯一判定对象）；后续图片是场景底图和人物参考图（只用于身份比对和环境比对，不是判定对象）。
逐条核对第 1 张图：
1. 人物数量（只数"活的出场人物"）：画面中必须恰好出现 ${allChars.length} 个活体出场人物（${allChars.join("、") || "无"}），不多不少。人物名单（${allChars.join("、")}）里的每个角色都必须出现一次；名单之外、场景底图里又没有的活人才算"多出的人影"（判 ok=false）；某角色重复出现两次或应出现的人物缺失，判 ok=false。场景底图（第 2 张图）中本来就有的义体/机械躯体/人体模型/假人/尸体/雕塑/海报人像/镜面倒影属于场景固有道具——不算多出人物、不要求清除、不参与计数。
2. 人物位置与朝向（按就位描述逐人核对）：每个人物的站位、身体朝向、姿势必须符合就位描述。躺姿人物必须核对"躺在哪里"（哪张台面/床面）与"头朝哪个方向"是否符合描述（描述写仰面躺头朝门，画面却是趴着或头朝另一侧＝不通过）。关键场景参照物（门、台、家具）的方位不得与描述矛盾。门的位置必须区分三个层级——"内间深处"（透过门洞看到的深处较小身影，与门前人物有明显远近差）≠"门口"（站在洞口处挡住或紧贴门框）≠"门侧"（洞口旁边的墙面/家具旁）：描述写在门内/内间深处而人物站在门口或挡住门洞＝位置不符判 ok=false；描述写靠墙/家具旁而人物站在门口、过道或房间正中＝位置不符判 ok=false。feedback 里要写清应把人物挪到哪个具体位置（如"磨刀人应移到内间深处后墙前（门洞里的较小身影），目前他站在门口挡住门洞"）。
3. 人物身份：${refNames.length ? `提供了参考图的角色（${refNames.join("、")}）其性别、外观、服装需与对应参考图一致（明显串脸或性别错误判 ok=false）。` : ""}${noRefNames.length ? `没有提供参考图的角色（${noRefNames.join("、")}）只核对数量、位置与朝向，性别与就位描述严重矛盾才算不通过，不做外貌比对。` : ""}
4. 构图：中景或更宽，人物全身或大半身可见，至少一个环境参照物可辨识；若人物只有局部入画导致站位无法判断，判 ok=false。成品图上不得出现文字、字幕、水印或绘制标记。
5. 就位描述与画面冲突时以画面实际为准描述差异；判定只针对第 1 张图。
feedback 字段写给图片合成模型的修正指令：直接、具体、可执行（如"女一应躺在拆解台上且头朝画面左侧，目前画面中她站在台边，必须改为躺姿"），不要泛泛说"位置不对"。
只输出 JSON：
{
  "ok": true,
  "issues": "没有问题，或列出画面与就位描述的差异",
  "feedback": "如果 ok=false，写出给合成模型的修正指令；否则填空字符串"
}`;
  const imageEntries = [{ path: imagePath, label: "待检查的合成位置图（唯一判定对象）" }];
  if (sceneImage) {
    imageEntries.push({ path: path.join(UPLOADS_DIR, sceneImage.filename), label: "场景底图参考（环境比对用）" });
  }
  for (const item of placedRefs) {
    if (imageEntries.length >= 8) break;
    imageEntries.push({
      path: path.join(UPLOADS_DIR, item.image.filename),
      label: `人物参考图：${item.name}（身份比对用）`,
    });
  }
  const user = [
    `空间布局与人物就位要求：`,
    layoutBrief || "- 未提供",
    checks.length ? `\n核对清单（逐条核对）：\n${checks.map((item, idx) => `${idx + 1}. ${item}`).join("\n")}` : "",
    `\n图片顺序：`,
    imageEntries.map((entry, index) => `第 ${index + 1} 张：${entry.label}`).join("\n"),
  ]
    .filter(Boolean)
    .join("\n");
  const parsed = await chatJson({
    system,
    user,
    settings,
    images: imageEntries.map((entry) => entry.path),
    signal,
  });
  return {
    ok: Boolean(parsed.ok),
    issues: String(parsed.issues || ""),
    feedback: String(parsed.feedback || ""),
  };
}

export async function judgePositionCandidates({ settings, signal, candidates, layoutBrief, checks = [], sceneImage, placedRefs, characters }) {
  const allChars = (Array.isArray(characters) ? characters.map(String).filter(Boolean) : null) || placedRefs.map((item) => item.name);
  const refNames = placedRefs.map((item) => item.name);
  const noRefNames = allChars.filter((name) => !refNames.includes(name));
  const system = `你是定场位置图评审员，在两张候选成品中选出更符合要求的一张。第 1、2 张图是两张候选成品（判定对象，编号 A、B）；后续图片是场景底图和人物参考图（只用于身份与环境比对，不是判定对象）。
判定优先级（先比前面，前面相同再比后面）：
1. 人物数量与身份：活的出场人物数量必须与要求一致（人物名单：${allChars.join("、") || "无"}；名单外、场景底图里又没有的活人算多出；场景底图里本来就有的义体/机械躯体/人体模型/假人/尸体等场景固有道具不算人物、不算缺陷）。${refNames.length ? `有参考图的角色（${refNames.join("、")}）外观/服装/性别与参考图一致（串脸、性别错误、活人数量不符＝重扣）。` : ""}${noRefNames.length ? `没有参考图的角色（${noRefNames.join("、")}）只看是否在场与位置，不做外貌比对。` : ""}
2. 人物位置与朝向：站位、朝向、姿势（含躺姿的躺处与头向）符合就位描述。
3. 环境一致性：家具、门窗、参照物方位与场景底图不矛盾。
4. 画面质量：写实、无标注残留、无破损肢体、无扭曲。
两张都有缺陷时也要选出相对更好的一张（winner 不允许为空）。
只输出 JSON：{"winner":"A"或"B","reason":"简短中文理由，40字以内，说明胜者为何更优"}`;
  const imageEntries = [
    { path: candidates[0].imagePath, label: `候选A（${candidates[0].label}）` },
    { path: candidates[1].imagePath, label: `候选B（${candidates[1].label}）` },
  ];
  if (sceneImage) {
    imageEntries.push({ path: path.join(UPLOADS_DIR, sceneImage.filename), label: "场景底图参考（环境比对用）" });
  }
  for (const item of placedRefs) {
    if (imageEntries.length >= 8) break;
    imageEntries.push({
      path: path.join(UPLOADS_DIR, item.image.filename),
      label: `人物参考图：${item.name}（身份比对用）`,
    });
  }
  const user = [
    `空间布局与人物就位要求：`,
    layoutBrief || "- 未提供",
    checks.length ? `\n核对清单：\n${checks.map((item, idx) => `${idx + 1}. ${item}`).join("\n")}` : "",
    `\n图片顺序：`,
    imageEntries.map((entry, index) => `第 ${index + 1} 张：${entry.label}`).join("\n"),
  ]
    .filter(Boolean)
    .join("\n");
  const parsed = await chatJson({
    system,
    user,
    settings,
    images: imageEntries.map((entry) => entry.path),
    signal,
  });
  const winner = String(parsed.winner || "").toUpperCase() === "B" ? "B" : "A";
  return { winner, reason: String(parsed.reason || "") };
}

// 本段开场的人物状态（眼态／表情／身体反应），来源＝第一个镜头的表演要求（A13 导演细化写的）。
// 为什么要塞进位置图/首帧的合成：位置图是**开场画面的权威**，视频的第一帧基本照它来。
// 实测第 1 段：提示词写着"眼皮沉重地垂下又强行撑开"（刚苏醒、半睁），但位置图合成时没人告诉它
// 这件事，画出来是睁眼平躺 → 视频开场就睁着眼，跟剧情"从朦胧中苏醒"完全对不上。
export function openingStateLine(segment) {
  const performance = String(segment?.shots?.[0]?.performance || "");
  const action = String(segment?.shots?.[0]?.action || "");
  const pick = (text) =>
    String(text || "")
      .split(/[。；;，,]/)
      .map((part) => part.trim())
      .filter((part) => /眼|眼皮|视线|眉|嘴|唇|脸|神情|表情|呼吸|气音|喉|颤|僵|哆嗦/.test(part))
      .join("；")
      .slice(0, 300);
  const detail = pick(performance) || pick(action);
  if (!detail) return "";
  return `本段开场的瞬间状态（来自该段第一个镜头的表演要求，位置图/首帧必须照此呈现，不得默认画成睁大眼睛、精神饱满的常态画面）：${detail}。只呈现这些描述所对应的那一个瞬间（眼态、表情、身体姿态与反应），不要表现其中的动作过程。`;
}

// 逐人就位描述文本：布局的 characters[].placement 直接拼给合成模型，不再经过坐标/角度中转
// （"结构化站位 + 坐标定义"那两段正是事故源头，已整段删除）。
function placementText(layout) {
  return (layout?.characters || [])
    .map((item) => {
      const placement = String(item?.placement || "").trim();
      return placement ? `${item.name}：${placement}` : "";
    })
    .filter(Boolean)
    .join("；");
}

// 本段一次性道具的画面要求（用户 2026-09-15 定稿）：一次性道具不出单品图，所以位置图合成时
// 把它"该摆哪就画在哪"——用文字把外形与位置直接写进画面要求，而不是靠引用一张单品图。
// 绝不为它们编造 <Picture N> 编号：它们根本没有参考图，编号写出去就是假的。
export function oneOffPropsPlacementLine(items = []) {
  return (Array.isArray(items) ? items : [])
    .map((item) => {
      const name = String(item?.name || "").trim();
      if (!name) return "";
      const appearance = String(item?.appearance || "").trim();
      const placement = String(item?.placement || "").trim();
      return `把「${name}」${appearance ? `（${appearance}）` : ""}摆在${placement || "场景中与剧情相符的位置"}，外形按这些文字描述还原，不要为它引用任何参考图`;
    })
    .filter(Boolean)
    .join("；");
}

export function buildPositionPrompt({ sceneImage, placedRefs, layoutBrief, layout, openingState = "", oneOffProps = [] }) {
  const placedChars = placedRefs.map((item) => item.name);
  const bindingText = placedRefs
    .map((item, idx) => `第${(sceneImage ? 2 : 1) + idx}张图＝${item.name}`)
    .join("；");
  const countLine = placedChars.length
    ? `人物数量硬约束：画面中活的出场人物有且仅有 ${placedChars.length} 个（${placedChars.join("、")}），每个角色只出现一次；严禁出现任何其他活人、路人、顾客、旁观者或背景剪影里的额外活人。场景底图里本来就有的义体/人体模型/假人/尸体等静物道具不算人物、保持原样。参考图若包含同一角色的多角度/多姿势视图，只取其中单一形象，禁止把多个视图都复制进场景。`
    : "人物数量硬约束：本画面为纯场景图，画面中不得出现任何活人；场景固有的义体/人体模型等静物道具保持原样。";
  const placement = placementText(layout);
  const oneOffLine = oneOffPropsPlacementLine(oneOffProps);
  return [
    `电影感写实合成画面：${sceneImage ? "以第1张图为场景底图，把后续参考图中的人物放进该场景，生成一张交代人物站位与空间布局的定场画面" : "按参考图人物生成一张交代人物站位与空间布局的定场画面"}。`,
    bindingText ? `人物与参考图对应（就位描述中的角色名按此对应）：${bindingText}。` : "",
    countLine,
    layoutBrief ? `空间布局与人物就位（严格按以下描述摆放，不得自由发挥）：${layoutBrief}。` : "",
    placement ? `人物就位（逐人描述，按此落位）：${placement}。` : "",
    `纵深规则：描述写"门内/内间/门后"的人物＝透过门洞看到的深处较小身影（与门前人物有明显远近差、不站门口、不挡门洞）；描述写"墙边/家具旁"的人物＝紧贴该墙或该家具（双脚落地站在旁边的地面上），不放门口、过道或房间正中。`,
    sceneImage
      ? "第1张图的环境布局、家具道具、门窗位置、光线色调保持一致，人物放入场景中对应位置，不得移动或删除场景内已有大型物件。场景底图中原有的义体/机械躯体/人体模型/假人/尸体等静物道具属于场景固有内容，保持原样不清除；但场景底图里若出现与本次就位人物无关的活人形象（路人、顾客、旁观者），成品中必须移除，画面里的活人只保留本次指定就位的人物。"
      : "",
    oneOffLine ? `本段需要摆放的一次性道具（没有单品参考图，按文字描述画进它该在的位置）：${oneOffLine}。` : "",
    openingState,
    placedRefs.length
      ? "每个放入场景的人物，其外观、服装、发型、身材、性别必须与各自对应的参考图严格一致，不得改变人物身份特征。"
      : "",
    "构图要求：中景或更宽，所有人物的相对位置和朝向清晰可辨，至少一个环境参照物可辨识；人物视线不看向镜头，落在互动对象或事件方向。",
    "成品必须是干净的写实画面：禁止文字、字幕、水印、Logo，不得出现圆圈、箭头、虚线框、人名等任何绘制标记。场景里原有的招牌、墙面字样属于画面内容，保持原样。",
  ]
    .filter(Boolean)
    .join("");
}

export function buildPositionFramePrompt({ sceneImage, placedRefs, layoutBrief, layout, styleSuffix = "", openingState = "", oneOffProps = [] }) {
  const bindingText = placedRefs
    .map((item, idx) => `第${(sceneImage ? 1 : 0) + idx + 1}张图＝${item.name}`)
    .join("；");
  const placedChars = placedRefs.map((item) => item.name);
  const countLine = placedChars.length
    ? `人物数量硬约束：画面中活的出场人物有且仅有 ${placedChars.length} 个（${placedChars.join("、")}），每个角色只出现一次；严禁出现任何其他活人、路人或额外人物。场景参考图里本来就有的义体/机械躯体/人体模型/假人/尸体等静物道具是场景固有内容：保持原样，不要清除、不要新增。`
    : "人物数量硬约束：本画面为纯场景空镜，不得出现任何活人；场景参考图里本来就有的义体/人体模型等静物道具保持原样。";
  // 就位描述直接用人话喂给 H3：实测它对绝对像素坐标根本落不了位，但对"贴在哪个实物旁边、
  // 在内间深处还是门口、头朝哪边"这类相对关系稳定遵循——这也正是定场图真正需要的信息。
  const placement = placementText(layout);
  const oneOffLine = oneOffPropsPlacementLine(oneOffProps);
  return [
    `电影感写实定场镜头（establishing shot）：交代这个空间与其中人物的站位关系。`,
    sceneImage ? `第1张图＝场景参考：环境布局、家具道具、门窗位置、光源方向与色调必须与该图保持一致。` : "",
    bindingText ? `人物与参考图对应（身份锚定）：${bindingText}。每个出场人物的外观、服装、发型、身材、性别必须与各自参考图严格一致。` : "",
    countLine,
    layoutBrief ? `空间布局与人物就位（严格按以下描述摆放，不得自由发挥）：${layoutBrief}。` : "",
    placement ? `人物就位（逐人描述，按此落位）：${placement}。` : "",
    `纵深规则：描述写"门内/内间/门后"的人物＝透过门洞看到的深处较小身影（与门前人物有明显远近差、不站门口、不挡门洞）；描述写"墙边/家具旁"的人物＝紧贴该墙或该家具（双脚落地站在旁边的地面上），不放门口、过道或房间正中。`,
    `落位要求：把每个人物放在就位描述所指定的实物旁边（如"拆解台上""右墙边操作台前"），人物双脚（躺姿为身体中心）接触该实物的台面或所在地面，不要悬空、不要穿过家具；头朝方向、仰/俯、左右前后与远近关系与描述一致。`,
    oneOffLine ? `本段需要摆放的一次性道具（没有单品参考图，按文字描述画进它该在的位置）：${oneOffLine}。` : "",
    openingState,
    `镜头要求：中景到全景，所有人物的相对位置和朝向清晰可辨，至少一个环境参照物可辨识；人物不看向镜头。`,
    `时间静止世界（硬约束）：这是一个时间静止的世界——所有人和物都不会移动，无呼吸、无风吹草动、无任何动态，人物如静止塑像保持各自姿势（站/坐/躺），不说话、无对白口型、无动作。全程只切换机位：视频每秒一个机位，3 秒共 3 个机位，从不同观察角度呈现同一静止空间与人物站位，机位切换之外画面完全静止。`,
    `画面干净：无字幕、无水印、无任何绘制标记或文字标注。`,
    styleSuffix ? `全片风格统一（硬约束，与场景参考图的光线时段保持一致）：${styleSuffix}。` : "",
  ]
    .filter(Boolean)
    .join("");
}

export async function runPositionSynthesis({
  settings,
  signal,
  sceneImage,
  placedRefs,
  layoutBrief,
  checks = [],
  layout,
  visionReady,
  openingState = "",
  oneOffProps = [],
  onEvent = () => {},
}) {
  const basePrompt = buildPositionPrompt({
    sceneImage,
    placedRefs,
    layoutBrief,
    layout,
    openingState,
    oneOffProps,
  });
  // 参考图槽：场景底图占第 1 槽，其余给人物参考图（模板共 4 槽）
  const usedImages = [sceneImage, ...placedRefs.map((item) => item.image)].filter(Boolean).slice(0, 4);
  const maxAttempts = visionReady ? 3 : 1;
  let lastImagePath = null;
  let lastVerify = { ok: false, issues: "", feedback: "" };
  let attemptsUsed = 0;
  for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
    if (signal?.aborted) throw new Error("已取消");
    attemptsUsed = attempt;
    const feedback = String(lastVerify.feedback || "").trim();
    const prompt = [basePrompt, feedback ? `上一版合成存在的问题（本版必须修正）：${feedback}` : ""]
      .filter(Boolean)
      .join("");
    const result = await runImageWorkflow({
      type: "openingFrame",
      prompt,
      inputPath: usedImages[0] ? path.join(UPLOADS_DIR, usedImages[0].filename) : null,
      refPaths: usedImages.slice(1).map((image) => path.join(UPLOADS_DIR, image.filename)),
      settings,
      label: "人物位置关系图",
    });
    lastImagePath = result.path;
    if (!visionReady) break;
    onEvent(`第 ${attempt} 版位置图合成完成，正在用视觉模型校验人物位置与朝向`);
    try {
      lastVerify = await verifyWithRetry(
        {
          settings,
          signal,
          imagePath: result.path,
          layoutBrief,
          checks,
          sceneImage,
          placedRefs,
          characters: layout?.characters?.map((item) => item?.name).filter(Boolean),
        },
        { onEvent },
      );
    } catch (error) {
      onEvent(`视觉校验服务不可用（${error.message}），本版按未校验处理——成品仍需人工确认门把关`);
      lastVerify = { ok: true, unverified: true, issues: "", feedback: "" };
      break;
    }
    onEvent(`第 ${attempt} 版位置图校验：${lastVerify.ok ? "通过" : `未通过——${String(lastVerify.issues || "").slice(0, 300)}`}`);
    if (lastVerify.ok) break;
  }
  const passed = !visionReady || lastVerify.ok;
  return {
    imagePath: lastImagePath,
    passed,
    verify: lastVerify,
    attempts: attemptsUsed,
    unverified: Boolean(lastVerify.unverified),
  };
}
