// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
// 例外：positionGateNeeded 要读骨架拍的 kind（纯环境展示拍不做位置图），映射只留一份实现
//（见 agents/skeleton.js beatKindOfSegment），不在本文件重写一套场景名→拍的对照。
import { beatKindOfSegment } from "../agents/skeleton.js";

// 场景链：连续用“上一段尾帧 + 运动上下文”串起来的分段是一条链；
// 链首（newScene 段或断点起点）不依赖上一段，可独立分配到任意渲染节点并发执行。
// 给每段标注"这是本场景的第几次访问"（用户 2026-09-13 定稿：位置图必须**按访问**存）。
// 为什么：位置图（站位定场参考）与白膜确认门都带着"人物站在哪"，而同一地点第二次访问时
// 站位可能完全不同（叙事式回忆回来大家都坐下了）——沿用第一次那张图，
// 等于把上一次访问的状态当成这一次的开场，拍出来人还站着。
// 约定：
//   · 只有"与上一段不同场景"才算新一次访问；连续同场景的后续段沿用同一次。
//   · 第 1 次访问的标识仍是**场景本名**（旧任务里人工确认过的位置图继续命中，不白重做）；
//     第 2 次起加「·第N次」后缀，这个后缀会一路进到位置图 label（「位置关系·义体铺·第2次」），
//     前端按 label 找图、确认/驳回链路因此都不需要改。
export function annotateSceneVisits(segments) {
  const list = Array.isArray(segments) ? segments : [];
  const counts = new Map();
  let prevScene = "";
  for (const segment of list) {
    if (!segment || typeof segment !== "object") continue;
    const scene = String(segment.scene || "").trim();
    if (!scene) {
      segment.sceneVisit = 0;
      segment.sceneVisitName = "";
      continue;
    }
    if (scene !== prevScene) counts.set(scene, (counts.get(scene) || 0) + 1);
    const visit = counts.get(scene);
    segment.sceneVisit = visit;
    segment.sceneVisitName = visit > 1 ? `${scene}·第${visit}次` : scene;
    prevScene = scene;
  }
  return list;
}

// 取某一段的"访问标识"（位置图锚点、白膜门、确认门一律用这个键，不用场景本名）。
// 老任务快照里没有这个字段时退回场景本名——行为与改动前一致。
export function sceneVisitNameOf(segment) {
  return String(segment?.sceneVisitName || segment?.scene || "").trim();
}

export function sceneKeyOf(segment) {
  const raw = String(segment?.scene || "").trim();
  const marker = raw.match(/^(场景[一二三四五六七八九十百\d]+)\s*[：:]/);
  return marker ? marker[1] : raw;
}

export function sceneReallyChanges(previous, segment) {
  if (segment?.newScene !== true) return false;
  if (segment?.timeSkip) return true;
  return sceneKeyOf(segment) !== sceneKeyOf(previous);
}

// ── 场景边界四字段与「延续 / 硬启动」判据（用户 2026-09-17 定稿）────────────────────
// A13 对每段输出四个字段（写在哪见 prompts.js 规则 8.5）：openingSpace（本段 0.00 秒所在场景）、
// closingSpace（本段结束所在场景）、spacesInSegment（本段镜头里出现过的全部场景，按出现顺序）、
// prevSceneVisible（上一段结束时的场景在本段还会不会出现）。
//
// 用户口径（2026-09-17）：
//   · **除"与上一段完全无关的硬启动新场景"外，一律延续上一段尾帧**——不用尾帧会导致人物关系跳变；
//     不管画面是从环境切到过场图、还是切到新图，事实上都该接着上一段的尾帧演。
//   · **"段内换了场景"不算重新定场**：一段里从 A 切到 B（甚至再切回 A，如回忆闪回）是段内的事，
//     段内切场由 LLM 文字描述 + 段内过程展示（客户端三图）交代，**不摆位置图**。
//   · 只有"旧场景完全不再出现"的硬启动才重新摆一次位置关系图（全片这类段应极少）。
//
// 为什么要这三个读取口（而不是各处直接读字段）：老任务/字段缺失时要有一份统一的兜底，
// 否则闸门、链构建、A6 换场、客户端展示会各退各的，又回到"判据分叉"的老坑。

export function openingSceneOf(segment) {
  return String(segment?.openingSpace || segment?.scene || "").trim();
}

export function closingSceneOf(segment) {
  return String(segment?.closingSpace || segment?.scene || "").trim();
}

// 本段镜头里出现过的场景序列（去相邻重复；出去又回来会保留首末两次）。
// 缺字段时退回本段 scene 单元素——老任务行为与改动前一致。
export function spacesOfSegment(segment) {
  const raw = Array.isArray(segment?.spacesInSegment)
    ? segment.spacesInSegment.map((value) => String(value || "").trim()).filter(Boolean)
    : [];
  const out = [];
  for (const name of raw) if (out[out.length - 1] !== name) out.push(name);
  if (out.length) return out;
  const scene = String(segment?.scene || "").trim();
  return scene ? [scene] : [];
}

// 「人物还在场、又没有时间跳跃」＝这一段就是**接着上一段演**。
// 为什么要这条护栏（用户 2026-09-17 定稿：「除硬启动新场景外一律延续上一段尾帧，否则会导致人物
// 关系跳变」）：A13 判 prevSceneVisible 时问的是"上一段结束时的场景在本段还看不看得见"，
// 而**追捕/逃跑/潜入**这类连续动作里镜头早就跑到隔壁、街上了——按字面会被判成"旧场景不再出现"
// → 硬启动 → 重新摆位置图 + 不接尾帧，而这段戏明明是一路演下来的（实测本片第 10、12 段就是这样被
// 误判的）。真正的硬启动（"三天后""与此同时在城另一头""他们直接到了某某处"）要么带时间跳跃标注、
// 要么换了一批人，不会被这条护栏放过。
function looksLikeContinuousAction(segments, i) {
  const list = Array.isArray(segments) ? segments : [];
  const segment = list[i];
  if (!segment || i <= 0) return false;
  if (segment.timeSkip) return false;
  const charactersOf = (seg) =>
    (Array.isArray(seg?.characters) ? seg.characters : [])
      .map((name) => String(name || "").trim())
      .filter(Boolean);
  const here = charactersOf(segment);
  const prev = charactersOf(list[i - 1]);
  if (!here.length || !prev.length) return false;
  return here.some((name) => prev.includes(name));
}

// 本段是"接着上一段演"（0.00 秒首帧＝上一段尾帧）还是"与上一段无关的硬启动新场景"（要重新摆位置图）？
// 权威判据是 A13 的 prevSceneVisible（它按原文节奏判：原文把中间过程省略掉＝硬启动；
// 人物一路跑/一路走进下一个地点、状态连续＝延续）。再叠一层**人物连续性护栏**（见上）。
// **两个字段都没有时（老任务）按"延续"处理**——用户 2026-09-17 定稿："延续是默认、硬启动是例外"，
// 而且改动前所有链首段本来就走上一段尾帧，这样老任务行为与改动前一致。
export function continuesFromPrevious(segments, i) {
  const list = Array.isArray(segments) ? segments : [];
  const segment = list[i];
  if (!segment || i <= 0) return false; // 首段没有"上一段"：开场帧由开场链路负责
  const flag = String(segment.continueFrom || "").trim();
  const markedPrevious = flag === "previous" || segment.prevSceneVisible === true;
  if (markedPrevious) return true;
  const markedHardCut = flag === "hardCut" || segment.prevSceneVisible === false;
  if (!markedHardCut) return true; // 没有任何判据 → 延续
  // 标了硬启动、但看起来是"接着演"的连续动作 → 按延续（护栏）；否则才是真硬启动
  return looksLikeContinuousAction(list, i);
}

// 本段在客户端该显示成什么（用户 2026-09-17：称呼无所谓，但**不能再拿"场景名变了"当"新场景"**）：
//   opening       首段（开场，由开场链路摆位）
//   hardCut       与上一段无关的硬启动新场景（重新摆位置图）
//   inSegmentChange 段内换了场景（回忆/想象闪回、出去又回来——段内过程用三图交代，不摆位置图）
//   sceneChange   换了地点但人物接着演（接上一段尾帧继续）
//   continue      同场景继续
export function segmentContinuityKind(segments, i) {
  const list = Array.isArray(segments) ? segments : [];
  const segment = list[i];
  if (!segment) return "";
  if (i <= 0) return "opening";
  if (!continuesFromPrevious(list, i)) return "hardCut";
  const spaces = spacesOfSegment(segment);
  if (spaces.length > 1) return "inSegmentChange";
  if (spaces[0] && spaces[0] !== closingSceneOf(list[i - 1])) return "sceneChange";
  return "continue";
}

// 这一段要不要**重新摆一张位置关系图**（定场参考）？
// 条件：与上一段毫无关系的硬启动新场景（用户 2026-09-17 定稿）。
// 其余全部不要：①同场景/换地点但接着演 → 0.00 秒首帧＝上一段尾帧；
// ②段内换场景（回忆/想象闪回、出去又回来）→ 段内切场由文字描述与段内过程交代，
//   首末画面都还在现实场景里，同样接上一段尾帧。
export function needsPositionAnchor(segments, i) {
  const list = Array.isArray(segments) ? segments : [];
  const segment = list[i];
  if (!segment || i <= 0) return false;
  return !continuesFromPrevious(list, i);
}

// 「本段要不要位置图」的**统一判据**（用户 2026-09-17 定稿口径）：
// 只有"与上一段毫无关系的硬启动新场景"才需要，而且要有人物出场（纯环境镜头没有站位可言）。
// 首帧来源同样是三条，但①的适用范围被放大到几乎全片：
//   ① **上一段尾帧**（默认路径）：同场景继续、换地点但接着演、段内换场景（回忆/想象闪回），
//      0.00 秒首帧都取上一段尾帧——用户原话：「除非新片段跟上一个片段完全没有关系，硬启动新场景，
//      才可能出现不用尾帧的情况，否则不管是环境切换到过场图，还是新图，事实上都应该延续使用尾帧，
//      否则就是错误的，会导致人物关系跳变」。
//   ② **转场过渡图**：硬启动段若已经有过渡图交代"从哪到哪"，首帧有来源，也不再摆位置图。
//   ③ 硬启动且没有过渡图 → 重新摆一张位置关系图（全片这类段应极少）。
export function positionImageRequired({ hasPreviousTailFrame = false, hasTransitionImage = false, hasCharacters = false } = {}) {
  return !hasPreviousTailFrame && !hasTransitionImage && Boolean(hasCharacters);
}

// 位置图的**闸门判据**：只有 positionImageRequired 成立才生成位置图并要求人工确认；否则跳过并写明理由。
// 为什么无人物也要跳过：纯风景/纯环境镜头没有"人物站位"可言，硬做一张等于白烧一次抽帧 + 一次人工确认门。
// hasTransitionImage：本段段清单里挂着转场过渡图——首帧已由那张图承载，不摆位置图。
// job：任务对象（读 registries.narrativeSkeleton）。**可选**——不传＝拿不到骨架拍，各判据与改动前逐字一致
//（老调用点/老任务重跑不会因为多了一条判据而改变行为）。
// 返回 { needed, reason }：reason 是跳过理由，必须写进任务日志（不许静静地不做事），
// 也保证跳过不落任何门/验收标记（不留会阻塞后续的东西）。
export function positionGateNeeded(segments, i, characters = [], { hasTransitionImage = false, job = null } = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const segment = list[i];
  const names = (Array.isArray(characters) ? characters : [])
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  if (!segment || i <= 0) {
    return {
      needed: false,
      reason: positionImageRequired({ hasPreviousTailFrame: false, hasCharacters: names.length > 0 })
        ? "首段没有可用的上一段尾帧，开场站位只能由位置图承载——该位置图由开场帧链路（位置图→首帧）建，本链路不重复建"
        : "首段没有可用的上一段尾帧，但本段无人物出场，纯环境镜头没有人物站位可言",
    };
  }
  if (!needsPositionAnchor(list, i)) {
    return {
      needed: false,
      reason:
        segmentContinuityKind(list, i) === "inSegmentChange"
          ? "本段段内换了场景（回忆/想象闪回或出去又回来）：开场与收尾都还在上一段的场景里，接上一段尾帧继续演，段内切场由文字描述交代，不摆位置图"
          : "本段接上一段尾帧继续演（换地点也一样接），开场状态由尾帧承载，不摆位置图",
    };
  }
  if (hasTransitionImage) {
    return {
      needed: false,
      reason: "本段是硬启动新场景，但已挂着转场过渡图：首帧由过渡图承载（有转场了后面的位置图就不需要了），开场环境由过渡图交代",
    };
  }
  if (!positionImageRequired({ hasPreviousTailFrame: false, hasTransitionImage, hasCharacters: names.length > 0 })) {
    return { needed: false, reason: "本段无人物出场，无站位可言（纯环境镜头）" };
  }
  // 上游结构化判据（用户 2026-09-17 定稿，与上面"无人物出场"那条**并存**，任一命中即跳过，
  // 理由文案能区分是哪一条命中的：无人物 → 上一条；骨架标 environment → 这一条）：
  // 骨架把这一拍标成 environment（纯环境/空间展示，没有可辨识人物与事件）→ 没有站位可言，不摆位置图，
  // 首帧按场景图生成（A4 场景卡给段挂了场景参考图，见 assets.js resolveSegmentImageRefs ①）。
  // 为什么不能只靠"本段无人物出场"：那是按 A8 写出的人物列表判的，模型给纯空镜段随手写个人物就会漏判；
  // 骨架的 kind 是上游判定（谁在第几拍在场，见 prompts/agents/skeleton.txt），这里读字段执行即可。
  // 段内跨多个地点时 beatKindOfSegment 按整组判（组内任一拍是 narrative 即 narrative，保守）。
  if (beatKindOfSegment(job, segment) === "environment") {
    return {
      needed: false,
      reason: "本段是纯环境展示（骨架标 environment：该拍无可辨识人物、无事件推进），没有人物站位可言——首帧按场景图生成",
    };
  }
  return { needed: true, reason: "" };
}

// 本段段清单里是否挂着**转场过渡图**（kind=transition）：换场进来的链首段靠它当首帧，因此不再建位置图
// （判据见 positionGateNeeded / positionImageRequired）。过渡图由 transitionBridge.attachBridgeImagesToSegments
// 挂到换场相邻的两段上，所以链首段上能看到"进入本段场景"的那张。
// 只认图库里真实存在、且 kind=transition 的引用——段上可能残留已删图的 id，凭 id 就算数会误跳过。
export function hasTransitionRef(segment, images) {
  const ids = new Set(
    (Array.isArray(segment?.imageIds) ? segment.imageIds : []).map((value) => String(value ?? "").trim()),
  );
  if (!ids.size) return false;
  return (Array.isArray(images) ? images : []).some(
    (image) => String(image?.kind || "") === "transition" && ids.has(String(image?.id ?? "").trim()),
  );
}

// 已有位置图能不能按「就位描述指纹一致」直接当成**已复验、可放行**的产物（跳过复验、也不再要求人工确认）？
// 指纹只证明"就位描述（布局＋场景底图）没变"，证明不了"这一版抽出来的画面可用"。
// 用户实测：「我驳回重新生成位置关系图，那个弹窗居然不消失」——根因之一就是人工刚驳回过的那一版
// 还带着旧指纹被当成同一产物跳过复验，于是门里的图和弹窗上的状态对不上。
// 口径：人拍板确认过的图不再自动复验（要重做由人在参考图面板删、或走驳回重做）；
// **人工驳回重抽的那一版（redoAt）即使指纹一致也必须重新复验**；其余按指纹是否一致决定。
export function positionProductAlreadyVerified({ humanConfirmed, redoAt, sameFingerprint } = {}) {
  if (humanConfirmed) return true;
  if (redoAt) return false;
  return sameFingerprint === true;
}

// 已有转场过渡图能不能当成**已落实产物**（跳过重画、也不再挂人工确认门）？判据与位置图同口径。
// 转场门没有"就位描述指纹"可比对，它认的是 label（过渡·A→B）与 entry.bridgeImageId——而人工驳回后重抽的
// 那一版**label 与上一版完全相同**，光看 label / 图 id 分不出"同一产物"还是"刚被驳回、还没人拍板的那一版"。
// 于是重跑（会签打回 A6 后重做转场复核）会把这张没人拍板的新图直接当成"过渡空间已落实"放行，
// 用户看到的就是自己刚驳回的那张图：与位置图门「驳回重新生成，弹窗不消失」是同一个毛病（两门还共用同一张浮层）。
// 口径：人拍板确认过的（humanConfirmed）不再复验；**人工驳回重抽的那一版（redoAt）必须重新挂门**。
export function transitionBridgeAlreadySettled({ humanConfirmed, redoAt } = {}) {
  if (humanConfirmed) return true;
  return !String(redoAt || "").trim();
}

export function buildSceneChains(segments, startIndex, singleSegment, useLastFrame) {
  const chains = [];
  const start = Math.max(0, Number(startIndex) || 0);
  const endExclusive = singleSegment ? start + 1 : segments.length;
  let current = null;
  for (let i = start; i < endExclusive && i < segments.length; i += 1) {
    // 链首＝与上一段毫无关系的硬启动新场景（它要重新摆一次位置关系），或本次渲染的起点段。
    // 其余段全部顺序接上一段尾帧——包括换了地点、以及段内换过场景的段（用户 2026-09-17 定稿）。
    const isChainStart =
      !current ||
      i === start ||
      !useLastFrame ||
      !continuesFromPrevious(segments, i);
    if (isChainStart) {
      current = { start: i, indices: [i] };
      chains.push(current);
    } else {
      current.indices.push(i);
    }
  }
  return chains;
}

// 场景名 → 场景图匹配。必须精确优先、其余按长度差最小排序：
// 双向裸包含会因前缀关系串场景（如第一段「黑市义体铺」被第二段「黑市义体铺内室」的图
// 抢先匹配——label.includes("黑市义体铺") 为 true），导致开场白膜建在错的图上。
export function matchSceneImage(images, sceneName) {
  const key = String(sceneName || "").toLowerCase().trim();
  if (!key) return null;
  const candidates = [];
  for (const image of images || []) {
    if (image?.kind !== "scene") continue;
    const label = String(image.label || "").toLowerCase().trim();
    if (!label) continue;
    if (label === key) return image;
    if (label.includes(key) || key.includes(label)) candidates.push({ image, label });
  }
  if (!candidates.length) return null;
  candidates.sort(
    (a, b) => Math.abs(a.label.length - key.length) - Math.abs(b.label.length - key.length),
  );
  return candidates[0].image;
}

// 空间名 → 所属场景名。
// 为什么要这一步（实测任务 8f7a474e，不是推测）：转场条目两侧写的是**空间名**
// （「雨巷筒子楼」「上环中环·海湾方向大远景」——它们是段上的 openingSpace/closingSpace/
// spacesInSegment），而场景图是按**场景名**（「巷子」「上环平台」）索引的。直接拿空间名去
// matchSceneImage / 场景卡比对，只有"名字里恰好含场景名"的能碰上：「下环西区全貌（高空）」
// 含「下环西区」所以通过了，另两条一路报"缺少场景图（雨巷筒子楼 / 上环中环·海湾方向大远景）"，
// 结果 fromImageId/toImageId/bridgeImageId 三张图全空、转场没有任何起止画面参考。
//
// 只认**确定属于本段场景**的三个字段：本段 scene 本身、closingSpace（段尾一定落在本段场景里）、
// sceneVisitName。**openingSpace 与 spacesInSegment 一律不作证据**——段内换场时段首还在**上一段**的
// 场景里，按它折会折到错的场景：实测第 4 段 scene=「天空城」而 openingSpace=「上环平台左侧」，
// 按 openingSpace 折就折成天空城，而那个空间属于第 3 段的场景「上环平台」。
// 折不到就返回空串，由调用方按原名的包含匹配兜底（「下环西区（高空鸟瞰）」「上环平台左侧」
// 这类名字里本来就含场景名）。**宁可折不到，也不折错**：折错会给出错的起止图，折不到还有原名兜底。
export function sceneNameOfSpace(job, space) {
  const key = String(space || "").trim();
  if (!key) return "";
  for (const segment of job?.segments || []) {
    const scene = String(segment?.scene || "").trim();
    if (!scene) continue;
    if (
      scene === key ||
      String(segment?.closingSpace || "").trim() === key ||
      String(segment?.sceneVisitName || "").trim() === key
    ) {
      return scene;
    }
  }
  return "";
}

// 转场两侧"按名找场景图"的唯一入口：先按原名（保住历史上已经对得上的情况），
// 再按折回的场景名查一次。两条转场链路（A6 回填 fromImageId/toImageId、P3 图级复核）都必须走这里，
// 否则一处修好另一处照旧落空——判据分叉正是这个项目反复踩的坑。
export function findSceneImageBySpace(images, job, space) {
  return matchSceneImage(images, space) || matchSceneImage(images, sceneNameOfSpace(job, space));
}

export function isCameraRefSource(source) {
  return String(source || "").startsWith("camera");
}

export function extractSpatialBrief(text) {
  const source = String(text || "").trim();
  if (!source) return "";
  const keywordMatch = source.match(/(?:空间总览|空间布局|场景布局|空间关系铁律|布局[:：])/);
  if (keywordMatch && keywordMatch.index !== undefined) {
    let block = source.slice(keywordMatch.index);
    const nextHeading = block.slice(1).search(/\n#{1,4}\s/);
    if (nextHeading > 0) block = block.slice(0, nextHeading + 1);
    return block.replace(/\s+/g, " ").trim().slice(0, 420);
  }
  return source.replace(/\s+/g, " ").trim().slice(0, 220);
}
