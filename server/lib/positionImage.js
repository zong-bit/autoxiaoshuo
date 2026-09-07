import path from "node:path";
import { chatJson } from "./llm.js";
import { UPLOADS_DIR } from "./settings.js";
import { runImageWorkflow } from "./imageWorkflows.js";
import { layoutToText, markerColorName, doorBounds, classifyDoorPosition, insideDoorZone, nearestDoor } from "./blocking.js";
import { fitSceneCamera, floorToWorld } from "../../shared/cameraFit.js";
import { projectorFor } from "../../shared/layoutProjection.js";
import { CHARACTER_ACTION_TEXT } from "../../shared/characterActions.js";

// 视觉路径：把场景底图直接交给视觉 LLM——门窗桌台在图里哪个方位就读哪个方位，
// 人物标记锚定图中实物位置，从根上消除"文本想象的空间"与"图里实际空间"对不上的问题。
const VISION_LAYOUT_SYSTEM = `你是电影定场画面的空间编排师。第 1 张图是本场景的场景底图（空景，无人物）——它是空间布局的唯一事实源：图里的门、窗、桌台、床、墙体在哪个方位、什么朝向，布局就必须照着图来，不得凭空想象另一套房间。任务：看图 + 读剧情原文，安排第一段开场时刻的人物站位，输出给图片合成模型，用于生成一张"定场位置图"（中景或更宽的单一画面，交代谁在哪里、朝向哪里）。
要求：
1. 人物位置以图为锚：原文说某人在某家具/门/区域附近，就在图中该实物的实际位置放标记。原文方位描述与图不一致时，以图为准（图就是按原文生成的成品）。原文开场提到的人物必须全部就位——即使原文只写环境没写人，只要人物列表里有名字，就按原文语境安排其合理位置与朝向。
2. 每个人物写三件事：位置（相对图中可见的家具/门/墙）、身体朝向（站姿/坐姿写面朝哪个方向或对象；躺姿必须写全两项——头朝哪个方向 + 仰卧/俯卧/侧躺：脸朝上还是朝下还是侧向）、开场时的姿势状态。躺姿只写"躺着"不写头向和面向是错误输出。位置描述必须锚定最近的大件实物并写清方位关系：门内人物写"在内间深处（透过门洞看到的较小身影，与门前人物有明显远近差）"，在墙边/家具旁工作的人物写"在X墙边/X台前"——禁止只写"在某门附近/在门口"这类模糊方位（门口是通行位置，不是站位）。
3. x/y 是从第 1 张图里读到的画面位置百分比（0-100，x 从左到右、y 从上到下）：站姿/坐姿人物＝脚部落地处；躺姿人物＝身体中心（落在台面/床面上）；参照物＝与地面接触处（悬挂招牌/壁挂物＝正下方地面对应点）。程序会按 x/y 在底图上画站位标记给合成模型——标记必须落在图中对应实物上，这是本任务最重要的一条。
4. 原文方位词与画面位置的换算（铁律）："画面左/偏左"＝x≤35，"画面右/偏右"＝x≥65，"中央"＝x 40-60，"画面深处/深处"＝y≤45（画面上方），"近处/前景"＝y≥60（画面下方），"深处偏左"＝x≤35 且 y≤45。"在某门里面/内间/门后"的人物：insideDoor 填 true，坐标（x/y）必须落在该门洞矩形内偏深处侧（洞口高度的中间偏上一带）；系统会做几何校验，坐标落在门洞矩形外或洞口下沿（门口）都会被判错。"在墙边或某家具旁工作"＝标记紧贴该墙/该家具（差值≤8），不放门口、过道或房间正中。门类锚点：x/y＝门槛线（门洞开口下缘中心）在画面的位置，w＝门洞开口的画面宽度百分比，hTop＝门洞上沿（门楣）在画面的 y 百分比——这三个值从图里实测读出（门是静态物体，看清楚边界再填，宁准勿猜）；门内人物的坐标由门洞矩形几何约束，你只负责把 insideDoor 标对。
5. 朝向 rotation 是罗盘角：0=朝画面深处（背对观众），90=朝画面右侧，180=朝画面近处（面对观众），270=朝画面左侧。躺姿用 headDirection（头指向，同一罗盘约定）+ lyingFace（up=仰卧 / down=俯卧 / left=右侧躺且镜头看到侧脸朝画面左 / right=右侧躺且侧脸朝画面右）。结合图中实物朝向与剧情描述（如"背对前厅"＝背对画面近处＝朝深处）判断。
6. 先写场景参照物清单（图中所有可辨识大件家具/门窗/隔断，最多 8 个，宁全勿缺——每个床、每张桌台、沙发、柜子、门都要有，注明图中方位），再写人物就位。方位词统一以观众看画面的视角为准（画面左/右、画面深处/近处）。
7. checks 是给视觉校验员用的可核对清单：3-6 条，每条一个可判定的具体事实（人数、某人位置、某人朝向、躺姿人物的头向与仰/俯、某参照物方位），不写抽象要求。人数类检查必须写"活体出场人物为N人"，并注明"场景固有的义体/人体模型/假人/尸体等静物道具不算人物"——黑市义体铺这类场景的病床上常有义体躯体，它们是商品陈设，不是人。门内人物必须给出判定句式"X在内间深处（透过门洞的较小身影），不在门口挡门洞"；墙边/家具旁工作的人物必须写"X在X墙边/X家具旁，不在门口/过道"。校验员靠这些句子区分"内间深处/门口/门侧"三个层级。
8. roleBindings：把每个就位人物对应到一张可用角色参考图的标签。人物名可能是"女一/男一"这类泛称，参考图标签是具体人名——根据原文和标签语义判断对应关系（如 女一＝宗馨薇）。标签必须从可用列表原样复制，禁止编造列表外的标签；该人物确实没有对应参考图时填空字符串。
9. layout 是结构化标注：characters 每人 {name, x, y, h, rotation, pose, headDirection, lyingFace, refLabel, insideDoor}；anchors 每个 {name, x, y, w, hTop, type, size, rotation}。h 是离地高度（米，站在地面=0；躺在台/床/沙发等家具上＝该家具的台面高度，如拆解台上仰卧 h=0.85、床上 h=0.5）。pose 取 standing/lying/sitting。insideDoor：该人物在门内/内间/门后时 true，否则不填。anchors 的 type 从 table（桌/台/操作台）/bed（床/卧榻）/chair（椅/凳）/sofa（沙发）/cabinet（柜/架/橱）/door（门/入口/卷帘门）/wall（墙/隔断）/window（窗）/stairs（楼梯/台阶）/object（其他道具）中选最接近的；门类锚点必填 w（门洞开口画面宽度百分比）与 hTop（门洞上沿 y 百分比），x/y＝门槛线（洞口下缘中心）；size 为 [宽,深,高] 米（按真实尺寸估，如拆解台 [1.8,1.0,0.85]、单人床 [2.0,1.0,0.5]、双开门 [1.6,0.2,2.05]、墙段 [3.0,0.2,2.4]）；anchor 的 rotation 从图中实物的实际朝向读：横在画面左右方向的墙/门/桌＝0 或 180，沿画面纵深方向延伸的侧墙/隔断＝90。俯视平面坐标（floorX/floorY）由系统从画面位置自动反解，你不需要输出。
10. action：给每个站姿/坐姿人物从动作目录里选一个最贴合开场状态的 name（只填目录里的 name，禁止编造）。动作目录：${CHARACTER_ACTION_TEXT}。躺姿人物不填 action。坐姿人物必须选 Sitting_* 系列，站姿人物选站立/行走/战斗/持械等——动作必须与 pose 一致，也要贴合剧情状态（如"正在磨刀"→Sword_Idle 或 Idle_Loop，"持枪警戒"→Pistol_Idle_Loop，"蹲下检查"→Crouch_Idle_Loop）。
只输出 JSON：
{
  "layoutBrief": "场景参照物+人物就位的完整布局描述（200字以内，中文）",
  "checks": ["可核对要点1", "可核对要点2"],
  "roleBindings": {"人物名": "参考图标签"},
  "layout": {
    "characters": [{"name": "人物名", "x": 46, "y": 62, "h": 0.85, "rotation": 0, "pose": "lying", "headDirection": 270, "lyingFace": "up", "refLabel": "参考图标签", "insideDoor": false}, {"name": "另一人物", "x": 40, "y": 55, "h": 0, "rotation": 180, "pose": "standing", "action": "Pistol_Idle_Loop", "refLabel": "参考图标签"}],
    "anchors": [{"name": "卷帘门", "x": 65, "y": 38, "w": 22, "hTop": 18, "type": "door", "size": [1.6, 0.2, 2.05], "rotation": 0}, {"name": "拆解台", "x": 46, "y": 70, "type": "table", "size": [1.8, 1.0, 0.85], "rotation": 0}]
  }
}`;

const TEXT_LAYOUT_SYSTEM = `你是电影定场画面的空间编排师。任务：根据剧情原文整理第一段开场时刻的空间布局与人物站位，输出给图片合成模型使用，用于生成一张"定场位置图"（中景或更宽的单一画面，交代谁在哪里、朝向哪里）。
要求：
1. 布局必须忠实原文：原文/全局说明里写明的空间关系（门在哪、台在哪、谁在哪、面朝谁）是铁律，不得改写、不得省略、不得自己发明新方位。原文开场提到的人物必须全部写入就位描述——即使原文只写环境没写人，只要人物列表里有名字，就按原文语境安排其合理位置与朝向。
2. 每个人物写三件事：在场景中的位置（相对关键家具/门/墙）、身体朝向（站姿/坐姿写面朝哪个方向或对象；躺姿必须写全两项——头朝哪个方向 + 仰卧/俯卧/侧躺：脸朝上还是朝下还是侧向）、开场时的姿势状态。躺姿只写"躺着"不写头向和面向是错误输出。位置描述必须锚定最近的大件实物并写清方位关系：门内人物写"在内间深处（透过门洞看到的较小身影，与门前人物有明显远近差）"，在墙边/家具旁工作的人物写"在X墙边/X台前"——禁止只写"在某门附近/在门口"这类模糊方位（门口是通行位置，不是站位）。
3. 先写场景参照物清单（场景内所有可辨识的大件家具/门窗/隔断都要列出，最多 8 个，宁全勿缺——每个床、每张桌台、沙发、柜子、门都要有，含方位，如"卷帘门在画面深处、拆解台在画面中央"），再写人物就位。方位词统一以观众看画面的视角为准（画面左/右、画面深处/近处）。
4. 原文方位词与俯视坐标的硬性换算（铁律，逐句核对原文的方位描述再落坐标）："画面左/偏左"→floorX≤35，"画面右/偏右"→floorX≥65，"中央"→floorX 40-60，"画面深处/深处"→floorY≥65，"近处/前景"→floorY≤35，"深处偏左"→floorX≤35 且 floorY≥65。"在某门里面/内间/门后"的人物：insideDoor 填 true，floorY 比该门大 8-15 且 floorX 与该门接近（门类锚点的 floorY 必须标在门洞通行线/开口下缘，不是洞口中心——以门槛为基准，门内人物的画面标记才会落在门洞范围内而不是门楣上方）。人物在墙边或某家具旁工作→floor 坐标紧贴该墙/该家具（差值≤8），不放门口、过道或房间正中。沿画面纵深延伸的侧墙/隔断 rotation=90，横在画面左右方向的墙/门/桌 rotation=0 或 180。门类锚点必填 w（门洞开口画面宽度百分比）与 hTop（门洞上沿 y 百分比），x/y＝门槛线（洞口下缘中心）——画面坐标按名义斜视角相机透视估读。
5. checks 是给视觉校验员用的可核对清单：3-6 条，每条一个可判定的具体事实（人数、某人位置、某人朝向、躺姿人物的头向与仰/俯、某参照物方位），不写抽象要求。人数类检查必须写"活体出场人物为N人"，并注明"场景固有的义体/人体模型/假人/尸体等静物道具不算人物"——黑市义体铺这类场景的病床上常有义体躯体，它们是商品陈设，不是人。门内人物必须给出判定句式"X在内间深处（透过门洞的较小身影），不在门口挡门洞"；墙边/家具旁工作的人物必须写"X在X墙边/X家具旁，不在门口/过道"。校验员靠这些句子区分"内间深处/门口/门侧"三个层级。
6. roleBindings：把每个就位人物对应到一张可用角色参考图的标签。人物名可能是"女一/男一"这类泛称，参考图标签是具体人名——根据原文和标签语义判断对应关系（如 女一＝宗馨薇）。标签必须从可用列表原样复制，禁止编造列表外的标签；该人物确实没有对应参考图时填空字符串。
7. layout 是结构化标注，每个人物/参照物有两套坐标，用途不同：x/y 是画面坐标（观众看画面的视角，x 从左到右、y 从上到下，程序按它在场景底图上画站位标记给合成模型）；floorX/floorY 是俯视平面图坐标（从正上方俯看房间的真实占地位置：x 从左到右与画面同向，y 从画面近处(0)到深处(100)，不受拍摄角度与透视影响，供 3D 白膜与运镜预演使用）。h 是离地高度（米，站在地面=0；躺在台/床/沙发等家具上＝该家具的台面高度，如拆解台上仰卧 h=0.85、床上 h=0.5）。朝向角度两套数值约定相同——0=朝画面深处（俯视图上方），90=朝画面右侧，180=朝画面近处（观众侧），270=朝画面左侧：站姿/坐姿 rotation=画面中的面朝方向、floorRotation=俯视真实面朝方向；躺姿 headDirection=画面中头指向、floorHeadDirection=俯视真实头指向，lyingFace 取 up（仰卧）/down（俯卧）/left（右侧躺时镜头看到侧脸朝画面左）…按画面视角描述。pose 取 standing/lying/sitting，depth 取 foreground（画面近处）/midground（中景）/background（画面深处）。anchors 数组列出场景内所有可辨识大件（最多 8 个，与第 3 条清单一致）——type 从 table（桌/台/操作台）/bed（床/卧榻）/chair（椅/凳）/sofa（沙发）/cabinet（柜/架/橱）/door（门/入口/卷帘门）/wall（墙/隔断）/window（窗）/stairs（楼梯/台阶）/object（其他道具）中选最接近的；size 为 [宽,深,高] 米（按真实尺寸估，如拆解台 [1.8,1.0,0.85]、单人床 [2.0,1.0,0.5]、双开门 [1.6,0.2,2.05]、墙段 [3.0,0.2,2.4]）；rotation 为俯视朝向（0=正面朝画面深处，90=正面朝画面右侧）；x/y=画面坐标，floorX/floorY=俯视坐标。两套坐标必须互相一致：floorX 与 x 左右方向一致；floorY 与 depth 深浅一致（background→floorY 大、foreground→floorY 小）；躺在家具上的人物的 floor 坐标必须落在该家具的 floor 占位内，且 h=该家具高度。两套坐标的权威关系：floorX/floorY 是唯一事实源，系统按名义斜视角相机（与场景底图同机位）把俯视坐标透视投影成画面坐标——近处（floorY 小）落画面下方且被拉伸，深处（floorY 大）落画面上方且被压缩，深处横向向中心收敛，与斜视角照片的透视一致——你输出的 x/y 只是粗参考，系统不采用；请把心思放在俯视平面图的空间关系上（谁在房间哪个位置、家具占哪里），画面构图由系统保证一致。
8. action：给每个站姿/坐姿人物从动作目录里选一个最贴合开场状态的 name（只填目录里的 name，禁止编造）。动作目录：${CHARACTER_ACTION_TEXT}。躺姿人物不填 action。坐姿人物必须选 Sitting_* 系列，站姿人物选站立/行走/战斗/持械等——动作必须与 pose 一致，也要贴合剧情状态（如"正在磨刀"→Sword_Idle 或 Idle_Loop，"持枪警戒"→Pistol_Idle_Loop，"蹲下检查"→Crouch_Idle_Loop）。
只输出 JSON：
{
  "layoutBrief": "场景参照物+人物就位的完整布局描述（200字以内，中文）",
  "checks": ["可核对要点1", "可核对要点2"],
  "roleBindings": {"人物名": "参考图标签"},
  "layout": {
    "characters": [{"name": "人物名", "x": 46, "y": 62, "floorX": 44, "floorY": 60, "h": 0.85, "rotation": 0, "floorRotation": 350, "pose": "lying", "headDirection": 270, "floorHeadDirection": 260, "lyingFace": "up", "depth": "midground", "refLabel": "参考图标签", "insideDoor": false}, {"name": "另一人物", "x": 40, "y": 55, "floorX": 38, "floorY": 52, "h": 0, "rotation": 180, "floorRotation": 180, "pose": "standing", "action": "Pistol_Idle_Loop", "depth": "midground", "refLabel": "参考图标签"}],
    "anchors": [{"name": "卷帘门", "x": 65, "y": 38, "floorX": 64, "floorY": 70, "w": 22, "hTop": 18, "type": "door", "size": [1.6, 0.2, 2.05], "rotation": 0}, {"name": "拆解台", "x": 46, "y": 70, "floorX": 45, "floorY": 65, "type": "table", "size": [1.8, 1.0, 0.85], "rotation": 5}]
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
      // 逐场景相机拟合：视觉 LLM 实测的门洞（x/y=门槛线, w=开口宽, hTop=上沿）是天然标定物。
      // 用 cameraFit 把"门的世界位置 × 画面实测四角"拟合成该场景真实相机，写进 layout.cam——
      // 之后 2D 标注、3D 白膜、白膜确认卡的"场景机位"视图共用这台相机：从场景机位看白膜
      // ＝原底图透视（原始演示"2D→3D"对齐效果）。门世界位置用名义相机临时落点（虚拟地板
      // 摆放本身任意，画面↔地板往返一致性由投影器保证）。无门或拟合发散回退名义相机。
      let fittedCam = null;
      try {
        fittedCam = fitVisionLayoutCamera(parsed?.layout);
        if (fittedCam && parsed.layout) parsed.layout.cam = fittedCam;
      } catch {
        // 相机拟合失败不影响布局（回退名义相机）
      }
      return { ...parsed, screenSourced: true, fittedCam };
    } catch {
      // 视觉链路失败（模型不可用/超时等）退回纯文本路径，不让整条位置图链路断掉
    }
  }
  const parsed = await chatJson({ system: TEXT_LAYOUT_SYSTEM, user, settings, signal });
  return { ...parsed, screenSourced: false };
}

// 门锚点 → 该场景真实相机。返回 { pos, pitchDeg, fovDeg, aspect }（写入 layout.cam）或 null。
export function fitVisionLayoutCamera(layout, aspect = 16 / 9) {
  const anchors = Array.isArray(layout?.anchors) ? layout.anchors : [];
  const door = anchors.find((a) => {
    if (String(a?.type || "").toLowerCase() !== "door") return false;
    return [a?.x, a?.y, a?.w, a?.hTop].every((v) => Number.isFinite(Number(v)));
  });
  if (!door) return null;
  const width0 = Math.min(2.2, Math.max(0.7, Number(door.size?.[0]) || 1.2));
  const height = Math.min(2.8, Math.max(1.8, Number(door.size?.[2]) || 2.05));
  const w = Math.min(60, Math.max(6, Number(door.w)));
  // 门槛线画面位置 → 名义相机临时地板落点（世界锚定，供拟合器投影回画面四角）
  const provisionalFloor = projectorFor({}).screenToFloorAtHeight(Number(door.x), Number(door.y), 0);
  const world = floorToWorld(provisionalFloor.x, provisionalFloor.y, 0);
  const result = fitSceneCamera({
    doorWorld: { x: world.x, z: world.z, width: width0, height },
    doorScreen: {
      bl: [Number(door.x) - w / 2, Number(door.y)],
      br: [Number(door.x) + w / 2, Number(door.y)],
      tl: [Number(door.x) - w / 2, Number(door.hTop)],
      tr: [Number(door.x) + w / 2, Number(door.hTop)],
    },
    aspect,
  });
  if (!result || !Number.isFinite(result.cost) || result.cost > 150) return null;
  return { pos: result.pos, pitchDeg: result.pitchDeg, fovDeg: result.fovDeg, aspect };
}

// 人物几何提取：用现有视觉 LLM 从单张人物参考图里"切出"人物——识别人物的包围范围、
// 身高/头身比例、身体胖瘦轮廓、以及面朝方向（yaw）。不做像素级 mask（那需要额外分割模型），
// 复用工作台同一套视觉 LLM 定位 + 投影，产出给 3D 人偶按真实比例/轮廓/朝向渲染的暗淡占位体参数。
// 返回值：{ silhouette, facing } 或 null（LLM 失败/图不可读时降级 null，不阻塞位置图生成）。
// silhouette（0-1 比率，相对画面高度）：bodyHeight(人物总高占比) headHeight(头高) shoulderWidth(肩宽)
// bodyWidth(身宽) baseline(脚底 y 占比)；facing.yaw＝人物面朝罗盘角(0=朝画面深处/背对镜头, 90=右, 180=面对镜头, 270=左)。
const CHARACTER_GEOMETRY_SYSTEM = `你是人物参考图的几何分析器。第 1 张图是某个人物/角色的参考图（可能是正面/四视图/全身/半身）。任务：识别图中人物的身体几何与面朝方向，输出给 3D 引擎生成"人物暗淡占位体"（按真实比例+朝向渲染人偶，用于空间布局与运镜预演），不做像素级抠图。
要求：
1. 只分析图中唯一的活体主要人物（四视图/多角度图按主体人物算，忽略场景静物与背景）。图里完全没有清晰的"整个人/半身主体"时，返回 { "found": false }。
2. bodyHeight/headHeight/shoulderWidth/bodyWidth 是相对整张图的 0-1 比率（竖屏全身人≈bodyHeight 0.8-0.95；半身≈0.3-0.5；四视图按身体轮廓占图的比例估）。
3. bodyWidth 是身体（躯干+腿）的横向宽度占比（不等同于肩宽，是身体整体投影宽）；shoulderWidth 是两肩间距占比；headHeight 是头部高度占比。
4. baseline 是人物脚底（或半身的画面下缘）在画面中的纵向位置比（0=画面顶, 1=画面底）。全身站姿≈0.9-1.0，半身≈0.5-0.7。
5. facing.yaw 是人物面朝罗盘角：0=朝画面深处（背对镜头），90=朝画面右侧，180=朝画面近处/面对镜头，270=朝画面左侧。正面人像面朝镜头＝180；四视图按主视图（通常正面）朝镜头算。
6. poseFit 只标注参考图里人物的姿态倾向（standing/lying/sitting），半身不明时按最接近的。
只输出 JSON：{"found":true,"silhouette":{"bodyHeight":0.88,"bodyWidth":0.22,"shoulderWidth":0.32,"headHeight":0.12,"baseline":0.95},"facing":{"yaw":180},"poseFit":"standing"}`;

export async function describeCharacterGeometry({ settings, signal, characterImagePath }) {
  if (!characterImagePath) return null;
  try {
    const parsed = await chatJson({
      system: CHARACTER_GEOMETRY_SYSTEM,
      user: "请从这张人物参考图中提取人物几何与面朝方向。",
      settings,
      images: [characterImagePath],
      signal,
    });
    if (!parsed || parsed.found === false) return null;
    const silhouette = parsed.silhouette;
    if (!silhouette || !Number.isFinite(silhouette.bodyHeight)) return null;
    return {
      silhouette: {
        bodyHeight: clampRatio(silhouette.bodyHeight, 0.1, 1),
        bodyWidth: clampRatio(silhouette.bodyWidth, 0.03, 0.6),
        shoulderWidth: clampRatio(silhouette.shoulderWidth, 0.08, 0.8),
        headHeight: clampRatio(silhouette.headHeight, 0.03, 0.4),
        baseline: clampRatio(silhouette.baseline, 0.2, 1),
      },
      facing: parsed.facing && Number.isFinite(Number(parsed.facing.yaw))
        ? { yaw: ((Number(parsed.facing.yaw) % 360) + 360) % 360 }
        : null,
      poseFit: parsed.poseFit === "lying" || parsed.poseFit === "sitting" ? parsed.poseFit : "standing",
    };
  } catch {
    // LLM 失败/超时/图不可读：降级 null，不阻塞位置图生成（人物占位体退化为默认比例）
    return null;
  }
}

function clampRatio(value, min, max) {
  const num = Number(value);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

// 从已有人工确认的定场位置图反读布局：图中人物的实际位置/朝向/姿势是唯一事实源，
// 反读出的布局让 2D 标注、3D 白膜与用户确认过的图面内容严格一致（保留原图，只刷新布局数据）。
const POSITION_LAYOUT_SYSTEM = `你是电影画面的空间标注员。第 1 张图是一张定场位置图（含出场人物）——图中每个活体人物的实际位置、朝向、姿势就是唯一事实源；后续图片是人物参考图（只用于辨认身份，不是标注对象）。任务：把第 1 张图中每个出场人物的实际站位读成结构化标注，供系统反解俯视平面坐标与 3D 预演使用。
要求：
1. 只标注活的出场人物：把人物名单里的每个人逐个在图中找到并标注；场景固有的义体/机械躯体/人体模型/假人/尸体/雕塑/海报人像等静物不算人物、不标注；名单之外的活人不标注。某人确实在图中找不到时不要编造坐标，把他列入 missing。
2. x/y 是从第 1 张图读到的画面位置百分比（0-100，x 从左到右、y 从上到下）：站姿/坐姿人物＝脚部落地处；躺姿人物＝身体中心（落在台面/床面上）。
3. rotation 是罗盘角：0=朝画面深处（背对观众），90=朝画面右侧，180=朝画面近处（面对观众），270=朝画面左侧。躺姿用 headDirection（头指向，同一罗盘约定）+ lyingFace（up=仰卧 / down=俯卧 / left=右侧躺且侧脸朝画面左 / right=右侧躺且侧脸朝画面右）。pose 取 standing/lying/sitting。
4. h 是离地高度（米）：站在地面=0；躺/坐在台面、床、沙发上＝该家具的台面高度（如拆解台 0.85、床 0.5）。
5. anchors：把图中可辨识的大件家具/门窗/隔断也标出来（最多 8 个，宁全勿缺）：x/y＝与地面接触处（悬挂物＝正下方地面对应点）；type 从 table/bed/chair/sofa/cabinet/door/wall/window/stairs/object 中选最接近的；size=[宽,深,高] 米（按真实尺寸估）；rotation 按实物实际朝向：横在画面左右方向的墙/门/桌＝0 或 180，沿画面纵深延伸的侧墙/隔断＝90。
只输出 JSON：
{
  "missing": ["图中找不到的名单人物"],
  "layout": {
    "characters": [{"name": "人物名（名单原样）", "x": 46, "y": 62, "h": 0, "rotation": 0, "pose": "standing", "headDirection": null, "lyingFace": null}],
    "anchors": [{"name": "拆解台", "x": 46, "y": 70, "type": "table", "size": [1.8, 1.0, 0.85], "rotation": 0}]
  }
}`;

export async function describeLayoutFromPositionImage({ settings, signal, imagePath, declaredCharacters, placedRefs }) {
  const imageEntries = [{ path: imagePath, label: "待标注的定场位置图（唯一标注对象）" }];
  for (const item of placedRefs || []) {
    if (imageEntries.length >= 8) break;
    imageEntries.push({
      path: path.join(UPLOADS_DIR, item.image.filename),
      label: `人物参考图：${item.name}（身份辨认用）`,
    });
  }
  const user = [
    `人物名单（逐个在图中找到并标注，名字必须原样使用）：${(declaredCharacters || []).join("、") || "无"}`,
    `\n图片顺序：`,
    imageEntries.map((entry, index) => `第 ${index + 1} 张：${entry.label}`).join("\n"),
  ].join("\n");
  return chatJson({
    system: POSITION_LAYOUT_SYSTEM,
    user,
    settings,
    images: imageEntries.map((entry) => entry.path),
    signal,
  });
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

// 数值级站位核对：视觉模型估计每个人物的画面坐标，与布局坐标比对。
// 超出容差判不通过——H3 视频模型对文字坐标只能"大致遵循"，没有这一层，
// 人物摆偏 10-20 个百分点照样过语义校验（"大致符合"），人工调整就永远对应不上。
// 门内人物另做几何判定：估计坐标落在门洞矩形内偏深处侧才算"在门里"——
// 门里门外不再靠视觉模型猜语义，是坐标与矩形的确定性关系。
const POSITION_TOLERANCE = 12;

export function numericPositionCheck(layout, positions) {
  if (!layout || !Array.isArray(layout.characters) || !Array.isArray(positions) || !positions.length) {
    return { ok: true, issues: "", feedback: "" };
  }
  const hasDoorGeometry = (layout.anchors || []).some((anchor) => doorBounds(anchor));
  const deviations = [];
  const doorIssues = [];
  for (const char of layout.characters) {
    const est = positions.find(
      (item) => String(item?.name || "").trim() === String(char.name || "").trim(),
    );
    if (!est) continue;
    const ex = Number(est.x);
    const ey = Number(est.y);
    if (!Number.isFinite(ex) || !Number.isFinite(ey)) continue;
    if (char.insideDoor && hasDoorGeometry) {
      const bounds = nearestDoor(layout, char);
      if (bounds) {
        const verdict = classifyDoorPosition({ x: ex, y: ey }, bounds);
        const zone = insideDoorZone(bounds);
        if (verdict !== "inside") {
          doorIssues.push(
            verdict === "outside"
              ? `${char.name}应为门内人物（内间深处），但画面估计坐标 (${ex},${ey}) 落在门洞矩形（x${Math.round(bounds.x0)}-${Math.round(bounds.x1)}%、y${Math.round(bounds.y0)}-${Math.round(bounds.y1)}%）之外——判定在门外`
              : `${char.name}应为门内人物（内间深处），但画面估计坐标 (${ex},${ey}) 落在洞口近端——判定站在门口挡门洞，不是门内`,
          );
          doorIssues.push(
            `修正：${char.name}必须画在门洞开口里靠深处（脚部坐标落在 x${Math.round(zone.x0)}-${Math.round(zone.x1)}%、y${Math.round(zone.y0)}-${Math.round(zone.y1)}% 区域），是透过门洞看到的较小身影`,
          );
        }
      }
    } else {
      const dx = Math.round(ex - Number(char.x));
      const dy = Math.round(ey - Number(char.y));
      if (Math.abs(dx) <= POSITION_TOLERANCE && Math.abs(dy) <= POSITION_TOLERANCE) continue;
      const moves = [];
      if (Math.abs(dx) > POSITION_TOLERANCE) {
        moves.push(dx > 0 ? `向画面左移约 ${Math.abs(dx)} 个百分点` : `向画面右移约 ${Math.abs(dx)} 个百分点`);
      }
      if (Math.abs(dy) > POSITION_TOLERANCE) {
        moves.push(dy > 0 ? `向画面深处（上方）移约 ${Math.abs(dy)} 个百分点` : `向画面近处（下方）移约 ${Math.abs(dy)} 个百分点`);
      }
      deviations.push(
        `${char.name}应在画面约 ${char.x}% ${char.y}% 处，画面实际约 ${ex}% ${ey}%（${moves.join("、")}）`,
      );
    }
  }
  const issues = [
    deviations.length ? `站位坐标偏差：${deviations.join("；")}` : "",
    doorIssues.length ? `门内外判定（几何）：${doorIssues.join("；")}` : "",
  ].filter(Boolean);
  if (!issues.length) return { ok: true, issues: "", feedback: "" };
  return {
    ok: false,
    issues: issues.join("；"),
    feedback: `必须修正：${issues.join("；")}。坐标定义：x＝画面横向（左 0%→右 100%），y＝画面纵向（上 0%＝深处→下 100%＝近处），站/坐姿坐标为脚部落地位置、躺姿为身体中心。`,
  };
}

export async function verifyPositionImage({ settings, signal, imagePath, layoutBrief, layoutChecks, sceneImage, placedRefs, characters, layout }) {
  const allChars = (Array.isArray(characters) ? characters.map(String).filter(Boolean) : null) || placedRefs.map((item) => item.name);
  const refNames = placedRefs.map((item) => item.name);
  const noRefNames = allChars.filter((name) => !refNames.includes(name));
  const system = `你是定场位置图检查员。第 1 张图是待检查的合成结果（唯一判定对象）；后续图片是场景底图和人物参考图（只用于身份比对和环境比对，不是判定对象）。
逐条核对第 1 张图：
1. 人物数量（只数"活的出场人物"）：画面中必须恰好出现 ${allChars.length} 个活体出场人物（${allChars.join("、") || "无"}），不多不少。人物名单（${allChars.join("、")}）里的每个角色都必须出现一次；名单之外、场景底图里又没有的活人才算"多出的人影"（判 ok=false）；某角色重复出现两次或应出现的人物缺失，判 ok=false。场景底图（第 2 张图）中本来就有的义体/机械躯体/人体模型/假人/尸体/雕塑/海报人像/镜面倒影属于场景固有道具——不算多出人物、不要求清除、不参与计数。
2. 人物位置与朝向：每个人物的站位、身体朝向必须符合布局描述；躺姿人物必须核对头脚方向与仰卧/俯卧/侧躺是否符合描述（描述写仰卧但画面人物趴着＝不通过）；关键场景参照物（门、台、家具）的方位不得与布局描述矛盾。门的位置必须区分三个层级——"内间深处"（透过门洞看到的深处较小身影，与门前人物有明显远近差）≠"门口"（站在洞口处挡住或紧贴门框）≠"门侧"（洞口旁边的墙面/家具旁）：布局写在内间/门内深处而人物站在门口或挡住门洞＝位置不符判 ok=false；布局写靠墙/家具旁工作而人物站在门口、过道或房间正中＝位置不符判 ok=false。feedback 里要写清应把人物挪到哪个具体位置（如"磨刀人应移到内间深处后墙前（门洞里的较小身影），目前他站在门口挡住门洞"）。
3. 人物身份：${refNames.length ? `提供了参考图的角色（${refNames.join("、")}）其性别、外观、服装需与对应参考图一致（明显串脸或性别错误判 ok=false）。` : ""}${noRefNames.length ? `没有提供参考图的角色（${noRefNames.join("、")}）只核对数量、位置与朝向，性别与布局描述严重矛盾才算不通过，不做外貌比对。` : ""}
4. 构图：中景或更宽，人物全身或大半身可见，至少一个环境参照物可辨识；若人物只有局部入画导致站位无法判断，判 ok=false。
5. 标注残留：成品图上不得出现任何标记物——圆圈、椭圆色块、箭头、虚线框、人名文字、坐标数字等绘制痕迹。出现任何标记残留判 ok=false（这是给合成模型看的站位指示，不是画面内容）。
6. 布局描述与画面冲突时以画面实际为准描述差异；判定只针对第 1 张图。
feedback 字段写给图片合成模型的修正指令：直接、具体、可执行（如"女一应躺在拆解台上且头朝画面左侧，目前画面中她站在台边，必须改为躺姿"），不要泛泛说"位置不对"。
positions 字段必须列出画面中每个出场人物的估计坐标：x＝横向百分比（画面最左 0、最右 100），y＝纵向百分比（画面最上 0、最下 100）；站姿/坐姿取脚部落地位置，躺姿取身体中心；不在画面中的人物不列。估计精确到整数即可。
只输出 JSON：
{
  "ok": true,
  "issues": "没有问题，或列出画面与布局描述的差异",
  "feedback": "如果 ok=false，写出给合成模型的修正指令；否则填空字符串",
  "positions": [{"name": "人物名", "x": 63, "y": 41}]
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
    layoutChecks.length ? `\n核对清单（逐条核对）：\n${layoutChecks.map((item, idx) => `${idx + 1}. ${item}`).join("\n")}` : "",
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
  const semantic = {
    ok: Boolean(parsed.ok),
    issues: String(parsed.issues || ""),
    feedback: String(parsed.feedback || ""),
  };
  // 数值核对在语义判定之上再兜一层：语义过了但坐标偏出容差，照样打回重做。
  const numeric = numericPositionCheck(layout, parsed.positions);
  if (!numeric.ok) {
    const issues = [semantic.ok ? "" : semantic.issues, numeric.issues].filter(Boolean).join("；");
    const feedback = [semantic.ok ? "" : semantic.feedback, numeric.feedback]
      .filter(Boolean)
      .join("；");
    return { ok: false, issues, feedback };
  }
  return semantic;
}

export async function judgePositionCandidates({ settings, signal, candidates, layoutBrief, layoutChecks, sceneImage, placedRefs, characters }) {
  const allChars = (Array.isArray(characters) ? characters.map(String).filter(Boolean) : null) || placedRefs.map((item) => item.name);
  const refNames = placedRefs.map((item) => item.name);
  const noRefNames = allChars.filter((name) => !refNames.includes(name));
  const system = `你是定场位置图评审员，在两张候选成品中选出更符合要求的一张。第 1、2 张图是两张候选成品（判定对象，编号 A、B）；后续图片是场景底图和人物参考图（只用于身份与环境比对，不是判定对象）。
判定优先级（先比前面，前面相同再比后面）：
1. 人物数量与身份：活的出场人物数量必须与要求一致（人物名单：${allChars.join("、") || "无"}；名单外、场景底图里又没有的活人算多出；场景底图里本来就有的义体/机械躯体/人体模型/假人/尸体等场景固有道具不算人物、不算缺陷）。${refNames.length ? `有参考图的角色（${refNames.join("、")}）外观/服装/性别与参考图一致（串脸、性别错误、活人数量不符＝重扣）。` : ""}${noRefNames.length ? `没有参考图的角色（${noRefNames.join("、")}）只看是否在场与位置，不做外貌比对。` : ""}
2. 人物位置与朝向：站位、朝向、姿势（含躺姿的头向与仰/俯）符合布局描述。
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
    layoutChecks.length ? `\n核对清单：\n${layoutChecks.map((item, idx) => `${idx + 1}. ${item}`).join("\n")}` : "",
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

export function buildPositionPrompt({ annotated, overlay = false, overlayLegend = "", sceneImage, placedRefs, layoutBrief, layout }) {
  const placedChars = placedRefs.map((item) => item.name);
  const bindingText = placedRefs
    .map((item, idx) => `第${(sceneImage ? 2 : 1) + idx}张图＝${item.name}`)
    .join("；");
  const countLine = placedChars.length
    ? `人物数量硬约束：画面中活的出场人物有且仅有 ${placedChars.length} 个（${placedChars.join("、")}），每个角色只出现一次；严禁出现任何其他活人、路人、顾客、旁观者或背景剪影里的额外活人。场景底图里本来就有的义体/人体模型/假人/尸体等静物道具不算人物、保持原样。参考图若包含同一角色的多角度/多姿势视图，只取其中单一形象，禁止把多个视图都复制进场景。`
    : "人物数量硬约束：本画面为纯场景图，画面中不得出现任何活人；场景固有的义体/人体模型等静物道具保持原样。";
  const layoutStructText = layout ? layoutToText(layout) : "";
  const colorBinding =
    (annotated || overlay) && layout && layout.characters.length
      ? `站位标记颜色与人物对应：${layout.characters.map((item, idx) => `${markerColorName(idx)}${overlay ? "人偶" : "标记"}＝${item.name}`).join("；")}。`
      : "";
  const overlayText = overlay
    ? "【最重要】第1张图是3D白膜站位示意图（与最终画面同机位）：图上的彩色立体人偶＝各人物的站位指示，人偶在画面中的位置（横向、纵深、前后遮挡、门里门外）就是该人物必须就位的精确落位。看懂后把每个彩色人偶替换成真实人物：人物双脚落在人偶脚下同一位置（躺姿身体中心对准人偶躯干中心），身体朝向与人偶面部橙色标记一致（楔形箭头指向＝面朝方向），姿势（站/坐/躺）与人偶姿态一致。人偶在门洞里＝该人物在内间深处（透过门洞看到的较小身影，不站门口不挡门洞）；人偶在墙上或家具上＝人物坐在或躺在该处。半透明几何体（门框/桌台等）只是空间参照：成品画面里严禁出现任何人偶、几何体、网格线或绘制标记，场景环境的其余部分与第1张图保持一致。"
    : "";
  return [
    `电影感写实合成画面：${sceneImage ? "以第1张图为场景底图，把后续参考图中的人物放进该场景，生成一张交代人物站位与空间布局的定场画面" : "按参考图人物生成一张交代人物站位与空间布局的定场画面"}。`,
    overlay
      ? overlayText
      : annotated
        ? "【最重要】第1张图上叠加的纯色小人图形＝各人物的站位指示（俯视人形轮廓简图）：每个人形代表一个人物占位——圆头一端是头部所在方向、四肢线条表示手和脚；头部的橙色小标记指示面部朝向（楔形箭头指向＝面朝方向；头部中心橙圆点＝仰卧脸朝上；头部黑色弧线＝俯卧脸朝下；橙楔指向画面左/右＝侧躺脸朝那一侧）。看懂后把每个人形图形替换成真实人物：人物身体完全覆盖人形的位置，头在圆头一端，面部朝向与橙色标记一致，姿势（站/坐/躺）与人形姿态一致。人形压在哪个家具/台面上，人物就躺在或站在那个家具/台面上——即使场景里有其他可躺卧家具（床、沙发、座椅），也严禁把人物挪过去。"
        : "",
    colorBinding,
    bindingText ? `人物与参考图对应（就位描述中的角色名按此对应）：${bindingText}。` : "",
    countLine,
    layoutBrief ? `空间布局与人物就位（严格按以下布局摆放，不得自由发挥）：${layoutBrief}。` : "",
    `纵深规则：布局写"门内/内间/门后"的人物＝透过门洞看到的深处较小身影（与门前人物有明显远近差、不站门口、不挡门洞）；布局写"墙边/家具旁"的人物＝紧贴该墙或该家具（双脚落地站在旁边的地面上），不放门口、过道或房间正中。`,
    layoutStructText ? `结构化站位（与第1张图标记一一对应）：${layoutStructText}。` : "",
    `坐标定义（硬约束）：x＝画面横向位置（最左 0%、最右 100%），y＝画面纵向位置（最上 0%＝画面深处、最下 100%＝画面近处）；站位坐标指人物脚部落地位置（躺姿指身体中心）。每个出场人物的脚部必须落在指定坐标 ±8 个百分点内，不要凭感觉重新构图。`,
    sceneImage
      ? "第1张图的环境布局、家具道具、门窗位置、光线色调保持一致，人物放入场景中对应位置，不得移动或删除场景内已有大型物件。场景底图中原有的义体/机械躯体/人体模型/假人/尸体等静物道具属于场景固有内容，保持原样不清除；但场景底图里若出现与本次就位人物无关的活人形象（路人、顾客、旁观者），成品中必须移除，画面里的活人只保留本次指定就位的人物。"
      : "",
    placedRefs.length
      ? "每个放入场景的人物，其外观、服装、发型、身材、性别必须与各自对应的参考图严格一致，不得改变人物身份特征。"
      : "",
    "构图要求：中景或更宽，所有人物的相对位置和朝向清晰可辨，至少一个环境参照物可辨识；人物视线不看向镜头，落在互动对象或事件方向。",
    "成品必须是干净的写实画面：不得残留任何站位标记（彩色圆圈、椭圆、长圆条、箭头、虚线框、人名文字、坐标）；禁止文字、字幕、水印、Logo。场景里原有的招牌、墙面字样属于画面内容，保持原样。",
  ]
    .filter(Boolean)
    .join("");
}

export function buildPositionFramePrompt({ sceneImage, placedRefs, layoutBrief, layout }) {
  const bindingText = placedRefs
    .map((item, idx) => `第${(sceneImage ? 1 : 0) + idx + 1}张图＝${item.name}`)
    .join("；");
  const placedChars = placedRefs.map((item) => item.name);
  const countLine = placedChars.length
    ? `人物数量硬约束：画面中活的出场人物有且仅有 ${placedChars.length} 个（${placedChars.join("、")}），每个角色只出现一次；严禁出现任何其他活人、路人或额外人物。场景参考图里本来就有的义体/机械躯体/人体模型/假人/尸体等静物道具是场景固有内容：保持原样，不要清除、不要新增。`
    : "人物数量硬约束：本画面为纯场景空镜，不得出现任何活人；场景参考图里本来就有的义体/人体模型等静物道具保持原样。";
  const layoutStructText = layout ? layoutToText(layout) : "";
  return [
    `电影感写实定场镜头（establishing shot）：交代这个空间与其中人物的站位关系。`,
    sceneImage ? `第1张图＝场景参考：环境布局、家具道具、门窗位置、光源方向与色调必须与该图保持一致。` : "",
    bindingText ? `人物与参考图对应（身份锚定）：${bindingText}。每个出场人物的外观、服装、发型、身材、性别必须与各自参考图严格一致。` : "",
    countLine,
    layoutBrief ? `空间布局与人物就位（严格按以下描述摆放，不得自由发挥）：${layoutBrief}。` : "",
    `纵深规则：布局写"门内/内间/门后"的人物＝透过门洞看到的深处较小身影（与门前人物有明显远近差、不站门口、不挡门洞）；布局写"墙边/家具旁"的人物＝紧贴该墙或该家具（双脚落地站在旁边的地面上），不放门口、过道或房间正中。`,
    layoutStructText ? `结构化站位（坐标与朝向按此执行）：${layoutStructText}。` : "",
    `坐标定义（硬约束）：x＝画面横向位置（最左 0%、最右 100%），y＝画面纵向位置（最上 0%＝画面深处、最下 100%＝画面近处）；站位坐标指人物脚部落地位置（躺姿指身体中心）。每个出场人物的脚部必须落在指定坐标 ±8 个百分点内——坐标写 70% 就把脚放在画面横向 70% 附近，不要凭感觉重新构图。`,
    `镜头要求：中景到全景，所有人物的相对位置和朝向清晰可辨，至少一个环境参照物可辨识；人物不看向镜头。`,
    `时间静止世界（硬约束）：这是一个时间静止的世界——所有人和物都不会移动，无呼吸、无风吹草动、无任何动态，人物如静止塑像保持各自姿势（站/坐/躺），不说话、无对白口型、无动作。全程只切换机位：视频每秒一个机位，3 秒共 3 个机位，从不同观察角度呈现同一静止空间与人物站位，机位切换之外画面完全静止。`,
    `画面干净：无字幕、无水印、无任何绘制标记或文字标注。`,
  ]
    .filter(Boolean)
    .join("");
}

export async function runPositionSynthesis({
  settings,
  signal,
  annotatedPath,
  overlayPath = null,
  overlayLegend = "",
  sceneImage,
  placedRefs,
  layoutBrief,
  layoutChecks,
  layout,
  visionReady,
  onEvent = () => {},
}) {
  // 白膜摆位图（3D人偶+同机位场景）优先于2D俯视标注底图：编辑模型把人偶替换成真人。
  const basePath = overlayPath || annotatedPath;
  const basePrompt = buildPositionPrompt({
    annotated: Boolean(annotatedPath) && !overlayPath,
    overlay: Boolean(overlayPath),
    overlayLegend,
    sceneImage,
    placedRefs,
    layoutBrief,
    layout,
  });
  // Qwen-Edit 通道 instruction 同步切换为白膜语义（模板默认文案描述的是2D俯视标记）
  const baseInstruction = overlayPath
    ? "第1张参考图是3D白膜站位示意图：场景上叠加的彩色立体人偶＝各人物的站位指示（人偶位置即人物站位，面部橙色标记指向即面朝方向，人偶姿态即姿势），半透明几何体是门框/家具等空间参照。把每个彩色人偶替换成对应参考图的真实人物：双脚落在人偶脚下位置，身体朝向和姿势与人偶一致；人偶在门洞里＝人物在内间深处（较小身影）。场景环境、家具、门窗、光线与第1张图其余部分保持一致。成品图必须彻底清除所有人偶、几何体与绘制标记，输出干净的写实画面。后续参考图是人物长相、发型与服装的参考。"
    : null;
  // 底图自带场景（标注/白膜）时，参考图槽全给人物（模板共4槽）；场景兜底才占第1槽
  const usedImages = [sceneImage, ...placedRefs.map((item) => item.image)]
    .filter(Boolean)
    .slice(0, basePath ? 5 : 3);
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
      instruction: baseInstruction,
      inputPath: basePath || (usedImages[0] ? path.join(UPLOADS_DIR, usedImages[0].filename) : null),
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
          layoutChecks,
          layout,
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
