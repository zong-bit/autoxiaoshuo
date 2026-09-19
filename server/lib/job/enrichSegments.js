// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import { normalizeImagePrompts } from "../imagePrompts.js";
import { chatJson } from "../llm.js";
import { isFreeCameraMode } from "../notes.js";
import {
  enrichCraftSystem,
  enrichCraftUser,
  enrichPerformanceSystem,
  enrichPerformanceUser,
  enrichSystem,
  enrichUser,
  SHOT_SIZE_WORDS,
  SPACE_TYPES,
} from "../prompts.js";
import { renderScriptScene, scriptSceneForSegment } from "../agents/script.js";
import { extractDialogueDetails, extractDialogueLines } from "../text.js";
import { cleanDialogueText, collectCastNames, countEffectiveDialogueChars, dialogueBudgetIssue, dialogueDeliveryIssue, ensureVoiceoverMarks, normalizeCharacterPositions, normalizeStateChanges, resolveSegmentCharacters } from "./dialogue.js";
import { closingSceneOf } from "./chains.js";
import { contentFitIssue } from "./promptChecks.js";
import { characterRefOverflowNotice, DEFAULT_MAX_REF_IMAGES, resolveSegmentImageRefs } from "./assets.js";
import { fmtTime, normalizeShots, parseTime } from "./segmentation.js";
import { waitUntilReady } from "./readyGate.js";

// 台词硬上限（与 R1 的 1 号规则、A10 的 20 号规则同一个数）：所有时长都不许超过 46 字。
const DIALOGUE_HARD_CAP = 46;
// 机位运动词表：[规范名, 识别正则]。用于"单镜头是否写了多种运镜"与"把重复的运镜标出来给人核对"。
// 用一张表而不是一个字符串数组：同一运镜有多种写法（跟随/跟拍、上摇/俯仰、摇臂/升降），
// 先归到规范名再比，才不会把"跟拍"和"跟随"当成两种运镜报出来，也不会漏掉同义写法。
const MOVE_PATTERNS = [
  ["固定", /固定/],
  ["推近", /推近/],
  ["拉远", /拉远/],
  ["横移", /横移/],
  ["竖移", /竖移/],
  ["跟拍", /跟拍|跟随/],
  ["环绕", /环绕|弧形/],
  ["摇镜", /摇镜|摇移/],
  ["俯仰", /俯仰|上摇|下摇/],
  ["升降", /升降|摇臂|升镜|降镜|crane|jib/i],
  ["轨道", /轨道/],
  ["滑动变焦", /滑动变焦/],
  ["手持", /手持/],
  ["甩镜", /甩镜/],
];
// 尾镜特写时的程序化拉远句（下面补尾帧衔接时拼上去的）。做运镜重复/自相矛盾判定前先剔掉它，
// 否则会把自己补的"拉远"当成模型写的错误报出来。
const TAIL_PULL_OUT = "镜头在本镜最后2秒缓缓拉远至中景，交代人物相对位置与环境布局";
// R1 的 5.6 条禁止第一个镜头自行断言躺姿朝向（朝向要交给位置图/上一段尾帧决定）。
// 这些词是可判定的"朝向断言"，程序只负责把它们**指出来**：改成大类"躺"由模型自己动手——
// 正则替换会把"从仰卧翻成侧躺"这类过程描述一起抹平（用户 2026-09-15 意见二）。
const POSE_ORIENTATION_RE = /仰卧|仰面|俯卧|趴着|趴伏|侧躺|侧卧|脸朝上|面朝上|背朝上|背朝天|后脑勺朝上/g;
// 鸟瞰类写法的识别：命中任一词头就算用了鸟瞰/正俯视。注意"高角度俯视"本身不含下面的任一词头，
// 不会被误伤——它是 §9.7 的替代方案，属于合规写法。
const BIRD_EYE_RE = /鸟瞰|上帝视角|正俯视|90\s*°\s*俯/;
// 人物镜头判定用的面部词。刻意不含手/肩/背——按外部 skill 的优先级表，局部肢体属于"非人物镜头"，
// 把它算成人物镜头会让"长台词切镜非人物≥50%"这条永远判过（切来切去都还是人脸）。
const FACE_WORDS_RE = /脸|面部|面孔|表情|眼睛|眼神|瞳孔|眉|嘴角|五官|头肩|侧脸|正脸/;

// R2a（表演）/ R2b（画面工艺）的输出都是 { shots: [{ index, … }] }，按镜头编号回填到 R1 的骨架上。
// 两轮都可能返回 null（调用失败）或编号对不上（模型自己重编号），一律按镜序兜底：
// 宁可某一列空着（R3 会把它报出来），也不能因为一轮失手把整段骨架丢掉。
// fillShotLanguage＝本轮骨架是**用户自己写的分镜**（没经过 R1）：焦段（lens）与空间类型（spaceType）
// 只有 R2b 这一路能给，所以一并回填。
function mergeRefinements(skeleton, perfRaw, craftRaw, { fillShotLanguage = false } = {}) {
  const pick = (round, shot, order) => {
    const list = Array.isArray(round?.shots) ? round.shots : [];
    return list.find((item) => Number(item?.index) === Number(shot.index)) || list[order] || null;
  };
  // 补列模式下 R2 某一列没吐出来时保留原有内容：那份骨架是用户的创作，抹成空＝丢东西。
  // 整轮细化模式下骨架来自 R1（它压根不写这些列），取值口径因此与改动前逐字一致。
  const keep = (incoming, existing) =>
    String(incoming || (fillShotLanguage ? existing : "") || "");
  return skeleton.map((shot, order) => {
    const perf = pick(perfRaw, shot, order) || {};
    const craft = pick(craftRaw, shot, order) || {};
    return {
      ...shot,
      performance: keep(perf.performance, shot.performance),
      lighting: keep(craft.lighting, shot.lighting),
      depthLayers: keep(craft.depthLayers, shot.depthLayers),
      paceReason: keep(craft.paceReason, shot.paceReason),
      ...(fillShotLanguage
        ? { lens: keep(craft.lens, shot.lens), spaceType: keep(craft.spaceType, shot.spaceType) }
        : {}),
    };
  });
}

function findShotSize(text) {
  return SHOT_SIZE_WORDS.find((word) => text.includes(word)) || "";
}

// A13 的「场景边界四字段」归一（用户 2026-09-17 定稿）：openingSpace / closingSpace /
// spacesInSegment / prevSceneVisible。它决定本段 0.00 秒首帧用上一段尾帧还是重新摆一张位置关系图
// （读它的是 chains.js 的 continuesFromPrevious），也决定段内换场的三图展示。
// 三个来源共用这一份归一：①结构轮（R1）首次给；②画面工艺轮（R2b）——补列模式不跑 R1，那是唯一来源；
// ③字段缺失（老任务）→ 退回本段 scene，行为与改动前一致。
// 认名只认场景清单里的地点名：模型偶发自造、或把显示格式抄进来时退回兜底，不让脏名字污染下游判定。
function sceneBoundsOf({ source, segment, sceneNames = [] } = {}) {
  const known = new Set(
    (Array.isArray(sceneNames) ? sceneNames : []).map((name) => String(name || "").trim()).filter(Boolean),
  );
  const scene = String(segment?.scene || "").trim();
  const pick = (value) => {
    const text = String(value || "").trim();
    if (!text) return "";
    if (known.size && !known.has(text)) return "";
    return text;
  };
  const spaces = (Array.isArray(source?.spacesInSegment) ? source.spacesInSegment : [])
    .map((name) => pick(name))
    .filter(Boolean)
    // 去相邻重复（模型常把首末同场景写成三段，这里只去连着重复的）
    .filter((name, index, list) => index === 0 || list[index - 1] !== name);
  const prevSceneVisible =
    typeof source?.prevSceneVisible === "boolean" ? source.prevSceneVisible : undefined;
  return {
    openingSpace: pick(source?.openingSpace) || scene,
    closingSpace: pick(source?.closingSpace) || scene,
    spacesInSegment: spaces.length ? spaces : (scene ? [scene] : []),
    // 只落模型这一份原始判断（prevSceneVisible）；"延续还是硬启动"由 chains.js 的
    // continuesFromPrevious **单点推导**（它还要叠一层人物连续性护栏）——不在这里另存一份结论，
    // 否则两处口径又会分叉（本片第 10/12 段的教训）。
    ...(prevSceneVisible === undefined ? {} : { prevSceneVisible }),
  };
}

function findMoveWords(text) {
  const stripped = text.split(TAIL_PULL_OUT).join(" ");
  return MOVE_PATTERNS.filter(([, pattern]) => pattern.test(stripped)).map(([label]) => label);
}

function parseLensMm(lens) {
  const match = String(lens || "").match(/(\d{1,3})\s*(?:[-—~]\s*(\d{1,3}))?\s*mm/i);
  if (!match) return null;
  const min = Number(match[1]);
  const max = match[2] ? Number(match[2]) : min;
  return { min: Math.min(min, max), max: Math.max(min, max) };
}

// 从场景卡的 space 文本里抠层高（"层高 2.6 米"/"层高约 2.8m"）。抠不到返回 null——
// 层高是 §9 里"鸟瞰/升降能不能用"的唯一硬判据，抠不到就按"慎用"处理，不擅自判违规。
function parseLayerHeight(text) {
  const match = String(text || "").match(/层高[^\d]{0,4}(\d+(?:\.\d+)?)\s*(?:米|m|M)/);
  return match ? Number(match[1]) : null;
}

// 本段所属场景卡的空间尺度（面积/层高/门窗家具尺度）。空串＝这一段没有尺度可用：
// 判定空间类型的唯一依据就是它，没有它 R1/R2b 都被要求**不要判**（见下面 enrichModeOf 与
// programmaticCloseout 里的说明），R3 的 §9 物理红线随之整项跳过。
// 单独抽出来是因为三处要用同一口径：A13 内部分段、调度侧"要不要跑 A13"、以及测试。
export function sceneSpaceTextOf(segment, sceneSpaces = []) {
  const sceneName = String(segment?.scene || "").trim();
  if (!sceneName) return "";
  return String(
    (sceneSpaces || []).find((item) => String(item?.name || "").trim() === sceneName)?.space || "",
  ).trim();
}

// ── A13 第 3 轮：程序化收口（不调 LLM）────────────────────────────────
// 这一轮只做两类工作：
//   ①**确定性、无歧义的就地修补**——目前只剩时间码连续性（首镜不是 00:00、镜间断档、末镜不落在
//     段时长上）。这种修正有唯一解，不存在创作判断的余地。
//   ②**查出来告诉人**——其余问题（景别超上限、鸟瞰/升降/摇臂、超广角/长焦、开场躺姿朝向、
//     同段重复、台词超 46 字、长台词非人脸占比）一律只产生标记，**一个字都不动模型文本**。
// 为什么不再就地改写（用户 2026-09-15 意见二："硬改可能会出现更糟糕的情况"）：这些都是语义/
// 创作层的内容，用正则替换等于替导演改戏——例如"从仰卧翻成侧躺"会被抹成"从躺翻到躺"，画面语义
// 直接改坏；而规则本身已经在 R1 的 spec 里，该由模型按规则写，程序只负责查出来告诉人。
// 标记文案一律写成"能照着改"的具体建议：指明第几镜、原文里写的是什么、为什么不行、建议怎么改；
// 程序改过的写「已修补」，只报的写「未修复」。导出是为了让冒烟测试锁住行为
// （scripts/smoke_skeleton.mjs）：这一轮全是真逻辑，没有测试，下次动 A13 就会静默回归。
export function programmaticCloseout({ shots, duration, spaceType, sceneSpaceText = "", characterNames = [] }) {
  const marks = [];
  if (!shots.length) return marks;
  const total = Number(duration) || 0;

  // 1) 时间码连续性：首镜 00:00、镜间相接、末镜落在段时长上（本轮**唯一**的就地修补）。
  // normalizeShots 只负责"压回段长 + 不允许回退"，不补镜与镜之间的空洞
  // （实测出现过 00:00-00:03 接 00:05-00:09，中间白丢 2 秒）。
  let cursor = 0;
  shots.forEach((shot, index) => {
    const isLast = index === shots.length - 1;
    const start = parseTime(shot.startTime);
    if (start !== cursor) {
      shot.startTime = fmtTime(cursor);
      marks.push(`已修补：第 ${shot.index} 镜起点与上一镜终点断开（${fmtTime(start)} → ${fmtTime(cursor)}），改为连续覆盖`);
    }
    let end = parseTime(shot.endTime);
    if (isLast && total > 0) end = total;
    if (end <= cursor) end = cursor + 1;
    if (fmtTime(end) !== shot.endTime) {
      shot.endTime = fmtTime(end);
      marks.push(`已修补：第 ${shot.index} 镜终点改为 ${shot.endTime}（${isLast ? "末镜必须落在段时长上" : "不能与上一镜重叠或零长度"}）`);
    }
    cursor = end;
  });

  // 2) 台词预算：有效台词 ≤46 字是硬上限。超了不删台词（删台词＝改剧情），只报出来——
  // 正确解法是重新分段，那要人/上层决定，不在这一轮。
  const perShotChars = shots
    .map((shot) => ({
      index: shot.index,
      chars: countEffectiveDialogueChars(shot.dialogue || "", characterNames),
    }))
    .filter((item) => item.chars > 0);
  const dialogueChars = perShotChars.reduce((sum, item) => sum + item.chars, 0);
  if (dialogueChars > DIALOGUE_HARD_CAP) {
    marks.push(
      `未修复：本段有效台词 ${dialogueChars} 字，超过 ${DIALOGUE_HARD_CAP} 字硬上限` +
      `（${perShotChars.map((item) => `第 ${item.index} 镜 ${item.chars} 字`).join("、")}）——` +
      `为什么不行：${DIALOGUE_HARD_CAP} 字是所有时长的硬上限（15 秒段约 40—46 字），照现在的量说不完；` +
      `建议：在关系转折处或自然分句处重新分段，或删减台词，不要在本段里压缩原句`,
    );
  }

  // 3) 同段重复：机位/景别/运动方式的重复**本身不是缺陷**（用户 2026-09-15 意见一：
  // "不一定非要严格不一样吧，我想还是要以需求为准吧，毕竟这已经是 15s 的一个镜头时长了"）。
  // 一段是 15 秒 3—5 个镜头，不是"一镜 5 秒"：长段对话来回切同一对机位、固定机位持续观察一个
  // 空间，都是正当调度；硬要求每镜都换机位/景别/运动，只会逼出无动机的乱切。
  // 判据只有动机——有动机时重复允许，只有"既没换内容也没换角度"的复制才算缺陷。
  // 动机是创作判断，程序判不了，所以这里把重复点摆出来、连带核对口径一起交给人和后续轮。
  if (shots.length > 1) {
    const repeats = [];
    const scan = (valueOf, label) => {
      const seen = new Map();
      for (const shot of shots) {
        const value = valueOf(shot);
        if (!value) continue;
        if (seen.has(value)) repeats.push(`${label}「${value}」（第 ${seen.get(value)} 镜与第 ${shot.index} 镜）`);
        else seen.set(value, shot.index);
      }
    };
    scan((shot) => String(shot.camera || "").trim(), "机位");
    scan((shot) => findShotSize(String(shot.cameraDesc || "")), "景别");
    scan((shot) => findMoveWords(String(shot.cameraDesc || ""))[0] || "", "运动方式");
    if (repeats.length) {
      marks.push(
        `未修复：同段内重复 ${repeats.join("、")}——` +
        `为什么可能不行：没动机的重复（既没换内容也没换角度，纯粹复制上一镜）是缺陷；` +
        `但只要有切镜动机（引入新主体、说话权变化、视线目标变化、人物距离改变、道具状态改变、` +
        `动作产生结果），重复同样机位/景别/运动方式就是允许的（长段对话来回、固定机位观察一个空间、` +
        `纯表演段尤其常见）；` +
        `建议：逐条核对上面这几处重复，有动机就保留，无动机就并镜或少切一次，不要为了凑多样性硬换`,
      );
    }
  }

  // 4) 物理可行性红线（§9.6）+ 焦段适配（§9.5）——矩阵与 R1 的 system 同源（SPACE_TYPES）。
  // 这一整块**只报不改**：景别降级、鸟瞰改俯拍、升降改摇镜、超广角/长焦换焦段，全是在替模型重写
  // 创作内容。规则本身已经在 R1 的 spec 里（该由模型按规则写），程序越权改写只会把画面语义改坏，
  // 所以这里只把"哪一镜、原文写的是什么、为什么不行、建议怎么改"摆出来（用户 2026-09-15 意见二）。
  const type = SPACE_TYPES[String(spaceType || "").trim()];
  if (!type) {
    // 空 spaceType 有两种来路，必须分开：①上游给了场景卡尺度、模型却没判出来（真缺陷，报）
    // ②压根没有尺度可用，R1/R2b 都被明确要求"不要猜"（预期结果，不报）。
    // 为什么不能"没有尺度就按最保守一类判"（用户定稿 2026-09-15）：没有尺度只能一律算成室内小空间，
    // 于是室外/大空间段的大远景、鸟瞰全被当成违规——错误判定比不判还糟，
    // 所以这种情况整项跳过，由调用方在返回体里标明本次没做这项判定。
    if (sceneSpaceText) {
      marks.push("未修复：场景卡给了空间尺度，却没有合法的 spaceType（S1/S2/S3/S4/O1/O2/X），本段的空间物理红线无法核对——建议按矩阵（spaceRulesBlock）重判这一段的代号，再逐镜核对物理红线");
    }
  } else {
    const layerHeight = parseLayerHeight(sceneSpaceText);
    const indoor = String(spaceType).startsWith("S");
    // 报文案里要带上空间代号和名字，人才知道撞的是哪一类的哪条上限。
    const typeLabel = `${spaceType} ${type.name}`;
    for (const shot of shots) {
      const desc = String(shot.cameraDesc || "");
      // 4.1 景别超上限（红线①②⑦）。
      const size = findShotSize(desc);
      if (size && type.forbidShots.includes(size)) {
        marks.push(
          `未修复：第 ${shot.index} 镜：${typeLabel}写了「${size}」——为什么不行：这一类空间机位退不开这个景别（本类上限 ${type.maxShot}，红线①②⑦）；` +
          `建议改成 ${type.maxShot}（室内想拍"宏大"用低角度仰拍 + 广角，不要用大远景）`,
        );
      }
      // 4.2 鸟瞰/上帝视角（红线②）。§9.7 的替代方案是 30°-60° 高角度俯拍。
      const birdEyeBanned =
        type.birdEye === "no" || (type.birdEye === "cautious" && indoor && layerHeight != null && layerHeight < 5);
      const birdEyeHit = desc.match(BIRD_EYE_RE);
      if (birdEyeBanned && birdEyeHit) {
        const why = type.birdEye === "no"
          ? `${typeLabel}不能用鸟瞰/正俯视（鸟瞰是"地理交代"机位，不是室内调度机位）`
          : `${typeLabel}层高只有 ${layerHeight} 米（不足 5 米），架不了鸟瞰/正俯视`;
        marks.push(
          `未修复：第 ${shot.index} 镜用了「${birdEyeHit[0]}」——为什么不行：${why}（红线②）；` +
          `建议改成 30°-60° 高角度俯拍，表达弱小与压迫够用`,
        );
      }
      // 4.3 升降/摇臂（红线③④）：S1/S2/X 直接禁止，S3 层高<4m 也不许用。§9.4 里摇镜在所有空间
      // 都能用，是唯一不会因为空间受限而失效的替代运镜。
      const craneBanned =
        type.crane === "no" || (type.crane === "cautious" && indoor && layerHeight != null && layerHeight < 4);
      if (craneBanned && /升降|摇臂|crane|jib/i.test(desc)) {
        const craneWord = desc.match(/升降|摇臂/i)?.[0] || "升降/摇臂";
        const why = type.crane === "no"
          ? `${typeLabel}放不下升降/摇臂（没有吊装与起落空间）`
          : `${typeLabel}层高只有 ${layerHeight} 米（不足 4 米），升降/摇臂升不起来`;
        marks.push(
          `未修复：第 ${shot.index} 镜用了「${craneWord}」——为什么不行：${why}（红线③④）；` +
          `建议改成摇镜（§9.4 里摇镜在所有空间都能用）`,
        );
      }
      // 4.4 X 场景的机位无处可动（红线⑧）与过肩退不开（红线⑫）：只报，不做语义改写——
      // 把"环绕"改成"推镜"是换了一种镜头语言，属于创作，程序不能替导演决定。
      const badMoves = (type.forbidMoves || []).filter((word) => word !== "升降" && word !== "摇臂" && desc.includes(word));
      if (badMoves.length) {
        marks.push(
          `未修复：第 ${shot.index} 镜在 ${typeLabel}用了 ${badMoves.join("、")}——为什么不行：这类场景机位无处可动（红线⑧）；` +
          `建议改成固定镜头、推镜、摇镜或手持`,
        );
      }
      if (String(spaceType) === "X" && /过肩/.test(desc)) {
        marks.push(
          `未修复：第 ${shot.index} 镜在 X 特殊封闭场景用了过肩——为什么不行：机位退不到人物背后 1.5-2 米（红线⑫）；` +
          `建议改用主观视角（POV）或单人特写`,
        );
      }
      // 4.5 自相矛盾的运镜（红线⑨）：一个 shot 只写一种运镜。
      const moves = findMoveWords(desc);
      if (moves.length > 1) {
        marks.push(
          `未修复：第 ${shot.index} 镜同时写了 ${moves.join("、")}——为什么不行：一个镜头只写一种运镜（红线⑨），多运镜会让主体漂移；` +
          `建议只保留这一镜真正要的那种，另一种挪到相邻镜去`,
        );
      }
      // 4.6 焦段适配（§9.5）：小中型室内不用超广角、不用 >135mm 长焦。
      // "微距"是 R1 规则里允许的写法（只有类别、没有毫米数），不算缺失，也不受室内限制。
      const lensText = String(shot.lens || "");
      const mm = parseLensMm(lensText);
      if (mm && (spaceType === "S1" || spaceType === "S2")) {
        if (mm.min < 24) {
          marks.push(
            `未修复：第 ${shot.index} 镜焦段 ${lensText} 里的 ${mm.min}mm 超广角——为什么不行：${typeLabel}的墙和家具会严重畸变（红线⑥）；` +
            `建议改成 24-28mm 广角`,
          );
        } else if (mm.max > 135) {
          marks.push(
            `未修复：第 ${shot.index} 镜焦段 ${lensText} 里的 ${mm.max}mm 长焦——为什么不行：${typeLabel}退不开，长焦压缩会把背景糊成一堵墙（红线⑤）；` +
            `建议改成 85-100mm 中长焦`,
          );
        }
      } else if (!mm && !/微距/.test(lensText)) {
        marks.push(
          `未修复：第 ${shot.index} 镜没有可解析的焦段（lens 现在是「${lensText}」），无法核对空间适配——` +
          `建议按"拍什么用什么"补成「数字 + 类别」的形式，例如「85mm 中长焦」`,
        );
      }
    }
  }

  // 5) 开场朝向（R1 的 5.6 条）：第一个镜头不得自行指定躺姿朝向——位置图和上一段尾帧这一刻
  // 还不存在，模型断言"仰卧"就等于凭空给开场定了朝向（实测事故：图说仰卧、字说俯卧，模型折中成侧躺）。
  // 只报不改：改成大类"躺"要动的是整句语义，正则一替换就会把"从仰卧翻成侧躺"这类过程描述一起抹平
  // （用户 2026-09-15 意见二："硬改可能会出现更糟糕的情况"）。
  // 三列一起过：朝向断言写在哪一列都是断言（action 里写"仰卧"同样是断言开场姿势；动作的**变化**
  // 用的是"翻身/撑起坐起"这类过程词，不会被这里的词表命中，所以不会误伤真正的动作描述）。
  const first = shots[0];
  // 字段一律先归成字符串再匹配：缺失的 performance 是 undefined，历史上就是因为直接拿它比对
  // 而每段都误报一次开场朝向。
  const poseColumns = [
    ["cameraDesc", String(first.cameraDesc || "")],
    ["performance", String(first.performance || "")],
    ["action", String(first.action || "")],
  ];
  for (const [column, text] of poseColumns) {
    const hit = text.match(POSE_ORIENTATION_RE);
    if (hit) {
      marks.push(
        `未修复：第 ${first.index} 镜的 ${column} 里自行断言了开场躺姿朝向（「${hit[0]}」）——` +
        `为什么不行：位置图和上一段尾帧这一刻还不存在，你无法知道开场朝哪边（5.6 条）；` +
        `建议把这句朝向断言改成大类「躺」或直接删掉，朝向交给位置图/上一段尾帧，姿态变化照常写在 action 里`,
      );
    }
  }
  if (/后脑勺|背部/.test(String(first.cameraDesc || ""))) {
    marks.push(
      `未修复：第 ${first.index} 镜的 cameraDesc 里出现「后脑勺/背部」这类朝向暗示——` +
      `为什么不行：5.6 条不许在开场自行指定朝向；建议改写成「躺」或删掉`,
    );
  }

  // 6) 长台词切镜：非人物镜头至少占切镜点的一半（外部 skill 的"人脸接力"条款）。
  // 判定口径：带台词的镜头 ≥3 个（原文连着说两三句以上）才触发；局部肢体/物件/空镜算非人物。
  const dialogueShots = shots.filter((shot) => String(shot.dialogue || "").trim());
  if (dialogueShots.length >= 3 && shots.length > 1) {
    const cutPoints = shots.slice(1);
    const names = (characterNames || []).filter(Boolean);
    const personCuts = cutPoints.filter((shot) => {
      const text = [shot.cameraDesc, shot.action, shot.performance].filter(Boolean).join(" ");
      return FACE_WORDS_RE.test(text) || names.some((name) => text.includes(name));
    });
    const nonPerson = cutPoints.length - personCuts.length;
    if (nonPerson * 2 < cutPoints.length) {
      marks.push(
        `未修复：本段 ${dialogueShots.length} 个带台词镜头（长台词），切镜点里非人物镜头只有 ${nonPerson}/${cutPoints.length}——` +
        `为什么不行：一切镜就切另一张脸＝"人脸接力"，低于"至少一半"这条（外部 skill 的切镜优先级）；` +
        `建议把第 ${personCuts.map((shot) => shot.index).join("、")} 镜这几个切镜点改成物件特写（桌上茶杯/手中信件/墙上挂钟）、` +
        `局部肢体（手在桌下颤抖/指节发白）、环境空镜（窗外/天空）或光影变化，说话者的台词在这些镜里画外继续`,
      );
    }
  }

  // 兜底：末镜终点落在段时长上、首镜从 00:00 开始（上面第 1 条已保证；段时长为 0 时不做）。
  return marks;
}

// ── 本段要走哪条细化路径（用户定稿 2026-09-15）─────────────────────────
// 旧判定只有"要不要细化"一个问题，把两种完全不同的情况混成了一种：A8「导演剧本模式」
// （segmentationMethods.js 里的 directorMode）自己就会输出 shots + tailFramePrediction，
// 于是被判成"已细化"→ **整个 A13 跳过**，这类段永远拿不到 lens/spaceType/performance/lighting/
// depthLayers/paceReason，全片镜头语言口径不统一。现在拆三态：
//   full   —— 完全没细化过（没有 shots，或 shots 的 cameraDesc/action/performance/dialogue 全空）：
//             走完整 R1 结构 + R2 两路 + R3 收口。
//   refine —— 已有可用的 shots 骨架、但缺新列：**只跑 R2a+R2b+R3**，骨架直接用现有的 shots，
//             **绝对不跑 R1**。理由：那些分镜是用户自己写的创作，R1 会按自己的规则重算镜头数/
//             切点/时间码，把用户的分镜覆盖掉等于丢东西；我们要的只是给它补上统一的镜头语言口径
//             （焦段/空间类型/表演/光线/纵深）。
//   skip   —— 列齐了：什么都不做（幂等，重复调用不白烧算力）。
// 调度侧"要不要跑 A13 这一步"必须用这同一个函数（orchestrationPrep），否则两处口径一漂，
// 导演剧本模式的任务又会整段跳过 A13。
export const ENRICH_FULL = "full";
export const ENRICH_REFINE = "refine";
export const ENRICH_SKIP = "skip";

export function enrichModeOf(segment, { globalNotes = "", sceneSpaces = [], cameraLanguage = "" } = {}) {
  if (!segment || segment.needsReenrich === true) return ENRICH_FULL;
  const shots = Array.isArray(segment.shots) ? segment.shots : [];
  // 自由运镜段本来就不切镜（骨架在 cameraGuidance 里，shots 恒为空），所以既不能当成"没细化过"
  // 反复重跑，也不能按"缺 lens/spaceType"要求它补列——它没有 shots 可补。判定与改动前一致。
  // cameraLanguage 由调用方传入（本函数作用域里没有 job/registries）：它同样是自由运镜的判据，
  // 漏传会让"调度侧"与 enrichSegments 内部（下面 segmentFreeCamera 那处）两处口径漂移，
  // 正是这段注释开头警告的那种整段跳过/整段重跑的偏差。
  if (isFreeCameraMode(segment.globalNotes || globalNotes || "", cameraLanguage)) {
    return segment.tailFramePrediction ? ENRICH_SKIP : ENRICH_FULL;
  }
  const hasSkeleton = shots.some(
    (shot) => shot.cameraDesc || shot.action || shot.performance || shot.dialogue,
  );
  // 没有骨架 → 整轮（R1）出骨架；下面那些"缺列"判据只在**已有骨架**时才谈得上补列。
  if (!hasSkeleton) return ENRICH_FULL;
  // 场景边界四字段（用户 2026-09-17 定稿）缺了同样算"缺列"：走补列模式补上——**不能走整轮**，
  // 整轮（R1）会按自己的规则重算镜头数/切点/时间码，把已有分镜覆盖掉。
  // 补列模式由画面工艺轮（R2b）负责给这四个字段（见 prompts.js enrichCraftSystem 规则 6）。
  if (
    !String(segment.openingSpace || "").trim() ||
    !String(segment.closingSpace || "").trim() ||
    !(Array.isArray(segment.spacesInSegment) && segment.spacesInSegment.length) ||
    typeof segment.prevSceneVisible !== "boolean"
  ) {
    return ENRICH_REFINE;
  }
  // 缺列才算 refine。两个细节：
  // ① spaceType 只有真能判的时候才算"缺"——没有场景卡尺度时 R2b 被要求留空，
  //    拿一个填不上的列当判据，等于每次调用都白跑一遍 R2（永远收敛不了）。
  // ② 尾帧预描写也算骨架的一部分：R2 不产出它，为了它去跑 R1 就得覆盖用户的分镜，不划算；
  //    真缺就用末镜兜底拼一条（与整段细化后的兜底同一口径）。
  const judgeSpace = Boolean(sceneSpaceTextOf(segment, sceneSpaces));
  const missingColumn = shots.some(
    (shot) =>
      !String(shot.lens || "").trim() ||
      !String(shot.performance || "").trim() ||
      !String(shot.lighting || "").trim() ||
      (judgeSpace && !String(shot.spaceType || "").trim()),
  );
  return missingColumn || !segment.tailFramePrediction ? ENRICH_REFINE : ENRICH_SKIP;
}

export const enrichMethods = {
  async enrichSegments({
    segments,
    story,
    globalNotes,
    images,
    settings,
    duration,
    signal,
    scriptScenes = [],
    // A4 场景卡（{name, space, …}）：R1/R2b 判定场景空间类型的唯一依据（面积/层高/门窗家具尺度）。
    // 不传、或本段场景不在卡里＝这一段没有尺度可用：整轮**不判**空间类型，依赖它的 §9 物理红线
    // 也整项跳过。为什么不按最保守一类判（用户定稿 2026-09-15）：没有尺度只能一律算成室内小空间，
    // 室外/大空间段的大远景、鸟瞰会被当成违规降级成全景——错误降级比不判更糟。
    // 手动入口（/api/reenrich、/api/expand）没有任务上下文，就是走的这条路，并会在返回体里
    // 用 spaceTypeSkipped 标出来。
    sceneSpaces = [],
    // 全片场景清单（A4 场景卡的场景名）：A13 的段级场景边界四字段（开场/结束场景、段内出现过的场景、
    // 上一段场景是否还出现）只能逐字取用这份清单里的地点名——它们决定 0.00 秒首帧用上一段尾帧
    // 还是重新摆位置关系图（用户 2026-09-17 定稿），自造名字会让下游判定全错。
    sceneNames = [],
    // 参考图清单的程序推导（见 assets.js 的 resolveSegmentImageRefs）要读注册表与旧口径道具表：
    // 场景注册表的 baseImageId、角色注册表的 referenceImageIds、道具注册表（含 anchor 分类与 states）。
    // 不传＝这一刻注册表还没建起来（A13 与 A2/A4 并行跑），推导结果里就只剩链上已挂的过渡图，
    // 不会凭空造 id（拿不到权威数据就不猜，与空间类型不判同一原则）。
    registries = {},
    props = [],
    // 参考图真实预算（job.options.maxRefImages，6/9 张）：A13 只用它做超额**预警**
    // （见下面 characterRefOverflowNotice 的调用）。为什么要在这一步就报：多角色超额裁剪
    // 只在渲染期发生，细化阶段不报的话用户看不到"这一段要挂的角色图超了名额"，
    // 等到渲染期才发现就得回头改分段/角色表。真裁剪位置与预算数字都不动。
    // 传 0/不传＝拿不到任务上下文（手动入口），按 DEFAULT_MAX_REF_IMAGES 的出厂口径算。
    // 只有整轮细化（R1）那条路会预警：补列模式（refine）不重新推导清单（沿用段上原有那一版），
    // 没有"本次推导结果"可判。
    maxRefImages = 0,
    checkContentFit = true,
    onProgress,
    // onNotice(message)：R2 某一轮失败、R3 收口发现/修补了什么、以及本段参考图超额预警，
    // 都要写进任务日志。之所以单独一个回调而不是塞进 onProgress：进度是"第几段"，这些是"这一段出了什么事"。
    onNotice = null,
    // —— 就绪即派发（可选）——
    // isReady(segment, index)：本段的前置是否已定稿。返回 false 就每 10s 再看一次，定了再调 LLM。
    // 不传＝恒就绪，行为与改动前逐字一致。
    // onWait(segment, index)：等太久（>5min）时报一次，用于把"在等什么"写进任务日志。
    isReady = null,
    onWait = null,
  }) {
    const imageList = images || [];
    const castNames = collectCastNames(segments);
    // 并发数＝1。拆轮后**段内**已经并发两路（R2a 表演 / R2b 画面工艺），段间再乘并发就会超发：
    // 全局闸门是 settings.llm.maxConcurrency（llm.js 的 lane，主模型与逻辑模型共用一个计数器），
    // 一段在跑时最多占 2 条车道，剩下 1 条留给并行的其它阶段。
    // （改动前这里对齐 maxConcurrency 是对的——那时一段只有 1 次调用；现在段内自己就是 2 路，
    // 段间必须降下来，两者不能叠加。）
    const limit = 1;
    const results = new Array(segments.length);
    // 已细化过的段直接沿用，不再重复调 LLM。此前不做筛选：只要有个别段字段缺失
    // （例如某段没预测出尾帧），整批段就会全部重跑一遍，白烧一倍算力。
    const modes = segments.map((segment) =>
      enrichModeOf(segment, {
        globalNotes,
        sceneSpaces,
        // 全片镜头语言（visualBible.cameraLanguage）：本方法从任务侧拿到 registries，
        // 一并喂给判定，避免"通篇写了运镜主轴"的任务在这里被判成固定机位。取不到＝空串。
        cameraLanguage: registries?.visualBible?.cameraLanguage || "",
      }),
    );
    const pending = [];
    segments.forEach((segment, index) => {
      if (modes[index] !== ENRICH_SKIP) pending.push(index);
      else results[index] = segment;
    });
    let cursor = 0;
    const runners = [];
    const count = Math.min(limit, Math.max(1, pending.length));
    for (let i = 0; i < count; i += 1) {
      runners.push(
        (async () => {
          while (cursor < pending.length) {
            if (signal?.aborted) break;
            const index = pending[cursor];
            cursor += 1;
            const segment = segments[index];
            // 就绪即派发：本段的前置（台词归属/质检等）还没定稿就先等，每 10s 再看一次，
            // 定了才调 LLM。等的时候**不占 LLM 额度**（额度在 chatJson 里才向 lane 申领），
            // 所以别的已就绪的段照常跑。
            if (typeof isReady === "function") {
              const ready = await waitUntilReady(() => isReady(segment, index), {
                signal,
                onWait: typeof onWait === "function" ? () => onWait(segment, index) : null,
              });
              if (!ready) break; // 已取消：收工，本段按原样兜底
            }
            try {
              if (onProgress) onProgress(index, segments.length, segment);
              const segmentFreeCamera = isFreeCameraMode(
                segment.globalNotes || globalNotes || "",
                // 同 enrichModeOf：全片镜头语言也是本段是否自由运镜的判据（取不到＝空串）。
                // 这一处直接决定 R1 出什么骨架 / videoPrompts 第 17 条走哪支：漏了它，
                // 通篇写"垂直拉升运镜为主轴"的任务仍会被 R1 写成固定机位骨架（实测静止画面）。
                registries?.visualBible?.cameraLanguage || "",
              );
              // 本段场景卡的空间尺度（面积/层高/门窗家具尺度）：R1/R2b 靠它判 spaceType，
              // R3 靠里面的层高核鸟瞰/升降能不能用。为空＝这一段没尺度可用，空间类型整项不判。
              const sceneSpaceText = sceneSpaceTextOf(segment, sceneSpaces);
              // 两路细化的公共执行器。失败自动重试 1 次（间隔 2s）——与「交接验收门失败处理」同一口径。
              // 不能一次就留空：两路细化各自只丢一列，但"表演"正是这次拆轮的主要产出，
              // 静默留空等于白拆（实测表演写不到位正是当初要拆轮的原因）。
              const refine = async (label, systemText, userText) => {
                for (let attempt = 1; attempt <= 2; attempt += 1) {
                  try {
                    return await chatJson({ system: systemText, user: userText, settings, images: [], signal });
                  } catch (error) {
                    if (signal?.aborted) return null;
                    if (attempt === 2) {
                      onNotice?.(
                        `导演细化第 ${index + 1} 段：${label}连续 2 次失败（${error?.message || error}），该列留空继续`,
                      );
                      return null;
                    }
                    onNotice?.(
                      `导演细化第 ${index + 1} 段：${label}失败（${error?.message || error}），2 秒后重试一次`,
                    );
                    await new Promise((resolve) => setTimeout(resolve, 2000));
                  }
                }
                return null;
              };
              // —— 补列模式（refine）：骨架是用户自己写的分镜，**绝不跑第 1 轮** ——
              // 理由：那套分镜是用户的创作，R1 会按自己的规则重算镜头数/切点/时间码，把它覆盖掉
              // 等于丢东西；这里只做"补列"——R2a 填表演、R2b 填光线/纵深/节奏（外加焦段与空间类型），
              // R3 收口。除 shots 与尾帧兜底外，本段其它字段（机位/时间码/台词/参考图/角色）一律
              // 原样带回，不重新派生——那些同样是用户的分段与分镜。
              if (modes[index] === ENRICH_REFINE) {
                const skeleton = Array.isArray(segment.shots) ? segment.shots : [];
                const refineArgs = { segment, shots: skeleton, sceneSpaceText };
                const [perfRaw, craftRaw] = await Promise.all([
                  refine("R2a 表演细化", enrichPerformanceSystem(), enrichPerformanceUser(refineArgs)),
                  refine(
                    "R2b 画面工艺",
                    // fillShotLanguage：这一路是唯一能给出焦段/空间类型的地方（没有 R1），
                    // 且空间类型**只判这一次**，避免两路各判一套、口径打架。
                    enrichCraftSystem({ fillShotLanguage: true }),
                    // 场景清单 + 上一段结束场景：段级场景边界四字段只能逐字取用清单里的地点名
                    enrichCraftUser({
                      ...refineArgs,
                      fillShotLanguage: true,
                      sceneNames,
                      previousState: index > 0 ? closingSceneOf(segments[index - 1]) : "",
                    }),
                  ),
                ]);
                if (signal?.aborted) break;
                const refined = mergeRefinements(skeleton, perfRaw, craftRaw, {
                  fillShotLanguage: true,
                });
                const closeoutMarks = programmaticCloseout({
                  shots: refined,
                  duration: duration || segment.durationSeconds || 10,
                  spaceType: refined[0]?.spaceType || "",
                  sceneSpaceText,
                  characterNames: segment.characters || [],
                });
                const lastRefined = refined[refined.length - 1];
                const next = {
                  ...segment,
                  shots: refined,
                  // 尾帧预描写是结构字段（R2 不产出）：沿用已有的，真没有就按末镜兜底拼一条——
                  // 口径与整段细化后的兜底完全一致，不能让"缺尾帧"一直挂着（尾帧衔接要读它）。
                  tailFramePrediction:
                    String(segment.tailFramePrediction || "").trim() ||
                    [
                      lastRefined?.camera ? `${lastRefined.camera}机位` : "",
                      lastRefined?.performance || lastRefined?.action || "",
                    ]
                      .filter(Boolean)
                      .join("，"),
                  // 场景边界四字段：补列模式下由 R2b 给（唯一来源，见 prompts.js enrichCraftSystem 规则 6）
                  ...sceneBoundsOf({ source: craftRaw, segment, sceneNames }),
                  enrichMarks: closeoutMarks,
                  needsReenrich: false,
                };
                results[index] = next;
                segments[index] = next;
                if (closeoutMarks.length) {
                  onNotice?.(
                    `导演细化收口｜第 ${index + 1} 段 ${segment.title || ""}：\n${closeoutMarks.join("\n")}`,
                  );
                }
                continue;
              }
              // —— 第 1 轮：镜头结构（串行，后两轮都要吃它的输出）——
              const system = await enrichSystem(duration || segment.durationSeconds || 10, {
                freeCamera: segmentFreeCamera,
              });
              const user = enrichUser({
                segment,
                globalNotes: segment.globalNotes || globalNotes || "",
                imageList,
                sceneSpaceText,
                // 场景清单：段级场景边界四字段只能逐字取用清单里的地点名（见 prompts.js 规则 8.5）
                sceneNames,
                // 第二份参考：本段对应的剧本场次（动作行/对白行）。原文与剧本并列摆上，
                // 两份互为印证；有出入时模型用 dispute 字段报出来，由上层找编剧对质。
                scriptScene: renderScriptScene(scriptSceneForSegment(scriptScenes, segments, index)),
                previousState:
                  index > 0
                    ? segments[index - 1].tailFramePrediction ||
                      segments[index - 1].nextStateSummary ||
                      segments[index - 1].summary ||
                      ""
                    : "",
              });
              const raw = await chatJson({
                system,
                user,
                settings,
                images: [],
                signal,
              });
              // —— 第 2 轮：两路并发细化同一份骨架 ——
              // 表演（R2a）与画面工艺（R2b）互不依赖、共用 R1 的 shots，串行只是白等一轮，
              // 所以 Promise.all 并发（段间 limit 已降到 1，两条车道正好不超全局额度）。
              // 两路都只读 R1 的骨架 + 原文/角色表/场景卡，谁挂了都不影响骨架：
              // 单路失败只报警并留空那一列（R3 会把缺列报出来），不让整段作废——
              // 骨架（机位/时间码/台词）才是下游非有不可的东西，R1 失败仍然按原口径抛错停任务。
              const skeleton = Array.isArray(raw.shots) ? raw.shots : [];
              if (!segmentFreeCamera && skeleton.length) {
                const refineArgs = { segment, shots: skeleton, sceneSpaceText };
                const [perfRaw, craftRaw] = await Promise.all([
                  refine("R2a 表演细化", enrichPerformanceSystem(), enrichPerformanceUser(refineArgs)),
                  refine("R2b 画面工艺", enrichCraftSystem(), enrichCraftUser(refineArgs)),
                ]);
                if (signal?.aborted) break;
                raw.shots = mergeRefinements(skeleton, perfRaw, craftRaw);
              }
              const primaryCamera = String(
                raw.primaryCamera || raw.camera || raw.shots?.[0]?.camera || "主视角",
              );
              const startTime = String(raw.startTime || segment.startTime || "00:00");
              const endTime = String(raw.endTime || segment.endTime || "");
              const shotHasDialogue =
                Array.isArray(raw.shots) &&
                raw.shots.some((shot) => cleanDialogueText(shot.dialogue));
              const textHasDialogue =
                extractDialogueLines(segment.storyText || "").length > 0;
              const lastShot =
                Array.isArray(raw.shots) && raw.shots.length
                  ? raw.shots[raw.shots.length - 1]
                  : null;
              const tailFallback = lastShot
                ? [
                    lastShot.camera ? `${lastShot.camera}机位` : "",
                    lastShot.performance || "",
                    lastShot.action || "",
                  ]
                    .filter(Boolean)
                    .join("，")
                : "";
              let computedFit =
                typeof raw.fits === "boolean"
                  ? {
                      fits: Boolean(raw.fits),
                      estimatedSeconds: Number(
                        raw.estimatedSeconds || segment.durationSeconds || duration || 10,
                      ),
                      reason: String(raw.reason || ""),
                    }
                  : segment.fitCheck || null;
              const contentIssue = contentFitIssue(segment, raw.shots);
              const budgetIssue = dialogueBudgetIssue(segment, raw.shots);
              const deliveryIssue = dialogueDeliveryIssue(segment, raw.shots);
              if (checkContentFit && computedFit?.fits && (contentIssue || budgetIssue || deliveryIssue)) {
                computedFit = {
                  fits: false,
                  estimatedSeconds: Number(segment.durationSeconds || duration || 10),
                  reason: [deliveryIssue, budgetIssue, contentIssue].filter(Boolean).join("；"),
                };
              }
              let resolvedContentType = ["台词", "动作", "台词+动作"].includes(raw.contentType)
                ? raw.contentType
                : segment.contentType || "动作";
              if ((shotHasDialogue || textHasDialogue) && resolvedContentType === "动作") {
                resolvedContentType = "台词+动作";
              }
              if (!shotHasDialogue && !textHasDialogue && resolvedContentType !== "动作") {
                resolvedContentType = "动作";
              }
              const manualDialogue = segment.dialogueManual === true;
              const keepDetails =
                (manualDialogue || segment.dialogueLLMAttributed === true) &&
                Array.isArray(segment.dialogueDetails) &&
                segment.dialogueDetails.length > 0;
              const reextractedDetails = keepDetails
                ? segment.dialogueDetails
                : extractDialogueDetails(segment.storyText || "", castNames);
              const voiced = ensureVoiceoverMarks(
                segment.storyText,
                normalizeShots(raw.shots, primaryCamera, startTime, endTime, duration),
                keepDetails
                  ? segment.dialogueLines
                  : reextractedDetails.map((item) =>
                      item.voiceover ? `（画外音）${item.text}` : item.text,
                    ),
                reextractedDetails,
              );
              results[index] = {
                ...segment,
                sceneDurationSeconds: Number(raw.sceneDurationSeconds || segment.sceneDurationSeconds) || null,
                characters: resolveSegmentCharacters(
                  { ...segment, characters: Array.isArray(raw.characters) ? raw.characters : segment.characters || [] },
                  castNames,
                ),
                contentType: resolvedContentType,
                expandedText: "",
                fitCheck: computedFit,
                primaryCamera,
                camera: primaryCamera,
                cameraDesc: String(raw.cameraDesc || raw.shots?.[0]?.cameraDesc || ""),
                cameraGuidance: Array.isArray(raw.cameraGuidance)
                  ? raw.cameraGuidance.map((item) => String(item || "")).filter(Boolean)
                  : segment.cameraGuidance || [],
                shots: voiced.shots,
                dialogueLines: voiced.dialogueLines || segment.dialogueLines || [],
                dialogueDetails: voiced.dialogueDetails || segment.dialogueDetails || [],
                dialogueManual: segment.dialogueManual === true,
                characterPositions: normalizeCharacterPositions(raw.characterPositions),
                endingPositions: normalizeCharacterPositions(raw.endingPositions),
                stateChanges: normalizeStateChanges(raw.stateChanges),
                // 本段对剧本的疑点（模型报的，一句话）：上层收齐后找编剧对质，不在这里自行处理
                scriptDispute: String(raw.dispute || "").trim().slice(0, 300),
                nextStateSummary: String(raw.nextStateSummary || segment.nextStateSummary || ""),
                tailFramePrediction: String(
                  raw.tailFramePrediction || segment.tailFramePrediction || tailFallback,
                ),
                timeSkip: raw.timeSkip && typeof raw.timeSkip === "object"
                  ? {
                      kind: String(raw.timeSkip.kind || "fast-forward"),
                      durationText: String(raw.timeSkip.durationText || ""),
                      note: String(raw.timeSkip.note || ""),
                    }
                  : segment.timeSkip || null,
                // R1 不再产出参考图清单（imageIds/imageUsage 在这里由程序推导，见下面推导块）：
                // 实测任务 13b10f2c 第 21 段就是在这条路上被模型写进 31 个（8 个是同一组参考图
                // 重复列、2 个是库里没有的编造 id），而且越靠后的段假 id 越密——让模型复述 id
                // 清单这件事本身不可靠，改由程序按本段场景/出场人物/道具与链上已挂的图推导。
                imagePrompts:
                  Array.isArray(raw.imagePrompts) && raw.imagePrompts.length
                    ? normalizeImagePrompts(
                        raw.imagePrompts,
                        segment,
                        raw.mode || segment.mode || "文戏",
                      )
                    : [],
                needsLastFrame: raw.needsLastFrame !== false,
                globalNotes: segment.globalNotes || globalNotes || "",
                // 场景边界四字段（结构轮给；R2 两路不许覆盖，补列模式才由 R2b 给）
                ...sceneBoundsOf({ source: raw, segment, sceneNames }),
                needsReenrich: false,
              };
              if (
                !results[index].tailFramePrediction &&
                Array.isArray(results[index].shots) &&
                results[index].shots.length
              ) {
                const lastShot = results[index].shots[results[index].shots.length - 1];
                results[index].tailFramePrediction = [
                  lastShot.camera ? `${lastShot.camera}机位` : "",
                  lastShot.performance || lastShot.action || "",
                ]
                  .filter(Boolean)
                  .join("，");
              }
              const enrichShots = Array.isArray(results[index].shots) ? results[index].shots : [];
              const missedDialogues = (segment.dialogueLines || []).filter(Boolean);
              if (
                missedDialogues.length &&
                enrichShots.length &&
                enrichShots.every((shot) => !cleanDialogueText(shot.dialogue))
              ) {
                missedDialogues.forEach((line, i) => {
                  const target =
                    enrichShots.length === 1
                      ? enrichShots[0]
                      : enrichShots[Math.min(i, enrichShots.length - 1)];
                  target.dialogue = target.dialogue
                    ? `${target.dialogue} ${line}`
                    : String(line);
                });
              }
              const closeupTailRe = /特写|近景/;
              const lastEnrichShot = enrichShots[enrichShots.length - 1];
              if (lastEnrichShot) {
                const tailText = `${lastEnrichShot.cameraDesc || ""} ${lastEnrichShot.action || ""}`;
                if (closeupTailRe.test(tailText)) {
                  lastEnrichShot.cameraDesc = lastEnrichShot.cameraDesc
                    ? `${lastEnrichShot.cameraDesc}；${TAIL_PULL_OUT}`
                    : TAIL_PULL_OUT;
                  if (results[index].tailFramePrediction) {
                    results[index].tailFramePrediction += "；结尾拉远至中景，人物与环境布局完整可见";
                  }
                }
              }
              // —— 参考图清单：程序推导（R1 返回里的 imageIds 一概不采信）——
              // 位置放在所有程序化补丁**之后**：道具判据要读段上的镜头文本与尾帧预描写
              // （见 assets.js 的 segmentSearchText），读的必须是最终落盘的文本而不是中间态。
              // 覆盖式赋值＝段上原本那一条（模型写的、或上一轮跑出来的）无论真假一律作废，
              // 于是存量脏数据（编造 id / 整块重复）借这次重跑被清干净，重跑多少次结果都一样（幂等）。
              const imageRefs = resolveSegmentImageRefs({
                segment: results[index],
                segments,
                registries,
                props,
                images: imageList,
                // 用途说明是模型唯一还能保留的字段：按 id 匹配保留、其余丢弃（见推导函数的收口）
                modelUsage: raw.imageUsage || segment.imageUsage,
              });
              results[index].imageIds = imageRefs.imageIds;
              results[index].imageUsage = imageRefs.imageUsage;
              // 场景图推导里的"必须让用户知道"的事（两处地点共用一张定场图、某个地点一张都没挂上）
              // 在这里转成任务事件：环境参考被静默抹掉是用户报过的事故，不许只留在返回值里。
              for (const note of imageRefs.notices || []) {
                onNotice?.(`导演细化｜第 ${index + 1} 段 ${segment.title || ""}：${note}`);
              }
              // —— 多角色参考图超额**预警**（用户定稿 2026-09-15：在 A13 阶段就预警）——
              // 与渲染期同一套优先级与名额口径（有台词 ＞ 画面主体 ＞ 其他），但**只报不裁**：
              // 真裁剪留在渲染期做唯一一次，这里先裁会让段上清单与渲染期编号对不上。
              const refOverflow = characterRefOverflowNotice({
                segment: results[index],
                registries,
                imageIds: imageRefs.imageIds,
                budget: Math.max(1, Number(maxRefImages) || DEFAULT_MAX_REF_IMAGES),
              });
              if (refOverflow) {
                onNotice?.(`导演细化预警｜第 ${index + 1} 段 ${segment.title || ""}：${refOverflow}`);
              }
              // —— 第 3 轮：程序化收口（不调 LLM）——
              // 放在上述两处程序化补丁**之后**：收口要检查的是最终落盘的文本，不是中间态。
              const closeoutMarks = programmaticCloseout({
                shots: enrichShots,
                duration: duration || segment.durationSeconds || 10,
                spaceType: enrichShots[0]?.spaceType || "",
                sceneSpaceText,
                characterNames: results[index].characters || [],
              });
              results[index].enrichMarks = closeoutMarks;
              if (closeoutMarks.length) {
                onNotice?.(
                  `导演细化收口｜第 ${index + 1} 段 ${segment.title || ""}：\n${closeoutMarks.join("\n")}`,
                );
              }
              segments[index] = results[index];
            } catch (error) {
              if (signal?.aborted) break;
              // 用户定稿（2026-09-10）：导演细化失败不再静默沿用未细化原段——缺 shots/机位/
              // tailFramePrediction 会让提示词、画面校验、尾帧衔接全线失准。抛出后由调用方停任务报警。
              throw new Error(`导演细化失败（第 ${index + 1} 段）：${error?.message || error}`);
            }
          }
        })(),
      );
    }
    await Promise.all(runners);
    // 取消/异常会让 results 成为稀疏数组（空洞在 JSON 序列化后变成 null），
    // 下游客户端读到 segments 里的 null 会直接崩（NoSuchMethodError '[]' called on null）。
    // 未处理到的段一律用原段兜底，保证数组元素全是对象。
    return segments.map((segment, index) =>
      results[index] && typeof results[index] === "object" ? results[index] : segment,
    );
  }
};
