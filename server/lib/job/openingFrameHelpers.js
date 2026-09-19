// 期7：ensureOpeningFrame 拆出的子步骤（mixin 到原型，this 调用点零改动）。
// 位置图链路已不再产出标注底图/白膜摆位图（两类底图整体摘除，见 lib/blocking.js 顶部说明），
// 这里只剩落地入库这一段——外加两个唯一收口：位置图**生成之后怎么进段清单**
//（attachPositionImageToSegment / bindOpeningPositionImage）与**拿不到图时怎么停**
//（openingFrameUnavailable）。两条都是用户 2026-09-15 定稿，理由见各方法上方注释。
import { positionFingerprint } from "../blocking.js";
import { addImage, updateImage } from "../store.js";
import { isHumanSuppliedImage } from "./io.js";

export const openingFrameHelpersMethods = {
  // 把合成出的位置图入库（写全局图库 + 同步 job.images 快照），并落"就位描述指纹"供幂等复用。
  async storeOpeningImages(job, { synthesis, positionLayout, sceneImage, placedRefs, sceneName, passed, openingState = "", oneOffProps = [] }) {
    const labelBase = sceneName ? `位置关系·${sceneName}` : "位置关系·开场";
    const image = await addImage({
      filePath: synthesis.imagePath,
      originalName: `position_${Date.now()}.png`,
      label: passed
        ? synthesis.verify?.unverified
          ? `${labelBase}（未经校验）`
          : labelBase
        : `${labelBase}（校验未过）`,
      kind: "position",
      source: "generated",
      extra: positionLayout
        ? {
            positionLayout,
            positionFingerprint: positionFingerprint(positionLayout, sceneImage?.id || null),
            positionSceneImageId: sceneImage?.id || null,
            positionRefLabels: placedRefs.map((item) => `${item.name}=${item.image.label}`).join(";"),
            positionOpeningState: openingState || "",
            // 一次性道具的落位文字随图存档：驳回重做时没有 segment 可查，得靠它把道具按原样再画一遍
            positionOneOffProps: oneOffProps,
          }
        : null,
    });
    job.images = [...(job.images || []), image];
    return image;
  }
,
  // 位置图**生成完成后的唯一挂接点**（用户 2026-09-15 定稿：「首段的位置图生成之后要"添加上"」）。
  // 为什么必须挂进 segment.imageIds：位置图是本段 0.00 秒首帧的权威布局——谁在哪、什么姿势、朝向哪里、
  // 与家具的接触关系；但此前它只活在渲染期的 refs 注入里，段上的清单缺它：客户端「本段参考图」看不到它、
  // 编号基准里也没有它。生成完成（该门开启时＝人工确认通过）就挂上，让"这一段用了这张位置图"成为段数据里的事实。
  // 挂上之后渲染期仍按既有定稿把它收口到第 1 位（assets.js startFrameRefFirst 不变，<Picture 1> 恒为首帧）。
  // 替换规则：**一段只留一张位置图**——同段里其余 kind=position 的 id（人工驳回后重抽、旧图已被删除的那一版）
  // 一律换掉，绝不两张并存、也不留已删的旧 id。
  attachPositionImageToSegment(job, segment, image, { usage = "" } = {}) {
    const id = String(image?.id || "").trim();
    if (!job || !segment || !id) return;
    const kindOf = new Map((job.images || []).map((item) => [String(item.id ?? "").trim(), item?.kind]));
    const before = (Array.isArray(segment.imageIds) ? segment.imageIds : [])
      .map((raw) => String(raw ?? "").trim())
      .filter(Boolean);
    const imageUsage = { ...(segment.imageUsage || {}) };
    const next = [];
    const seen = new Set();
    for (const other of before) {
      if (seen.has(other)) continue;
      if (other === id) {
        // 已经在清单里：保住它原来的位置，别把它挪到末尾（客户端按这个顺序编号回查提示词）
        seen.add(other);
        next.push(other);
        continue;
      }
      if (kindOf.get(other) === "position") {
        // 旧位置图（被换掉的那一版）：编号与用途条目一起清掉，避免"两张并存"和指向已删图的用途行
        delete imageUsage[other];
        continue;
      }
      seen.add(other);
      next.push(other);
    }
    if (!seen.has(id)) next.push(id);
    segment.imageIds = next;
    imageUsage[id] = usage
      || `本段开场位置关系参考：${image.label || "位置图"}交代本段 0.00 秒的人物站位、姿势、朝向与空间布局（渲染期固定为 <Picture 1> 首帧）`;
    segment.imageUsage = imageUsage;
  }
,
  // 位置图**被从图库删掉**时，段上的引用必须同步剔除（用户定稿：不能留着已删的旧 id）。
  // 触发点全是位置图链路自己的删除：人工驳回后重抽（旧图删掉换新图）、就位描述变了或自动校验未过（删旧图重合成）。
  // 留着已删的 id，客户端会显示一张点不开的图，渲染期还会拿它去编 <Picture N> 的编号。
  dropPositionImageRefs(job, imageId) {
    const id = String(imageId || "").trim();
    if (!job || !id) return;
    for (const segment of job.segments || []) {
      if (Array.isArray(segment.imageIds) && segment.imageIds.some((raw) => String(raw ?? "") === id)) {
        segment.imageIds = segment.imageIds.filter((raw) => String(raw ?? "") !== id);
      }
      if (segment.imageUsage && segment.imageUsage[id]) delete segment.imageUsage[id];
    }
  }
,
  // 开场位置图"就位"的唯一收口：既登记为第一段的锚定（job.positionAnchorImage，渲染期组装 refs 的来源），
  // 也把它挂进第一段的参考图清单（用户定稿「生成之后要添加上」）。两件事必须一起做——
  // 只登记不挂清单，就还是"渲染时明明用了、段卡片里却看不到它"。
  bindOpeningPositionImage(job, image) {
    if (!image) return;
    job.positionAnchorImage = image;
    this.attachPositionImageToSegment(job, job.segments?.[0], image);
  }
,
  // 人工上传的位置图（kind=position 且 source=upload）：人自己合成/自己挑好的定场图，程序一律不得插手。
  // 为什么必须单独找、不能靠 label 去撞：用户上传时 label 是文件名（「开场_合成.png」这类），
  // 跟程序命名「位置关系·场景名」对不上——此前它会被整条复用判定无视，程序照样再合成一张新的，
  // 用户上传的那张就晾在图库里没人用（用户原话：「我合成了开场帧，手动上传的那种需要打标记吧？」）。
  // allowSingleFallback：只有一张上传图时就用它（开场位置图全片就一张，场景名对不上也该认它）；
  // 链首场景不开这个口子——那里一个场景一张，名字对不上就可能是给别的场景用的，不能抢。
  findHumanSuppliedPositionImage(job, { sceneName = "", allowSingleFallback = false } = {}) {
    const list = (job.images || [])
      .filter((image) => image.kind === "position" && isHumanSuppliedImage(image))
      .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")));
    if (!list.length) return null;
    const scene = String(sceneName || "").trim().toLowerCase();
    const byName = scene
      ? list.find((image) => {
          const label = String(image.label || "").trim().toLowerCase();
          return label && (label.includes(scene) || scene.includes(label));
        })
      : null;
    if (byName) return byName;
    if (allowSingleFallback && list.length === 1) return list[0];
    return null;
  }
,
  // 采纳人工上传的位置图＝给它打上「人工拍板」标记（用户点名要求"需要打标记"）。
  // 标记同时落两处：图库记录（重跑任务、另开任务都认）与 job.images 快照（当前任务立刻可判）。
  // 打上它这张图就进了 humanConfirmed 这条权威路径：以后任何一次重跑都直接采用——不重新合成、
  // 不比就位描述指纹、不跑视觉校验、也不许任何"旧图作废"的清理删它。
  // 「这张图不允许修改、也不用判定是不是合格」落到数据上就是这个标记。
  markHumanPositionAdopted(job, image) {
    if (!job || !image) return null;
    if (image.humanConfirmed === true) return image;
    const marked = { ...image, humanConfirmed: true };
    const exists = (job.images || []).some((item) => item.id === image.id);
    job.images = exists
      ? (job.images || []).map((item) => (item.id === image.id ? marked : item))
      : [...(job.images || []), marked];
    updateImage(image.id, { humanConfirmed: true }).catch(() => {});
    return marked;
  }
,
  // 「拿不到位置图」的唯一收口（用户 2026-09-15 定稿）：默认**硬停并报警**、等人工处理，不许静默继续。
  // 为什么必须把两种"没图"分开（用户原话在问「这个首帧失败是指 ComfyUI 合成失败，还是我反复驳回一直不通过」）：
  //   ①程序/环境侧——ComfyUI 报错或超时、缺必要素材（角色参考图等）、功能被关闭：这些都不是人的判断。
  //     静默把首帧退化成场景图＝把环境故障偷换成画面质量损失（人物姿势/朝向/接触关系全丢），
  //     而用户只会觉得"这段好像不对"，永远不会知道合成其实失败过。→ 硬停：日志写明具体原因与可操作建议。
  //   ②人工驳回（确认门里点「驳回，重新合成」）——这是人的判断：门继续挂着等人、图重新合成，不降级也不硬停
  //     （见 positionGates.js 的 redo 分支，保持现状，不从这里走）。
  // 唯一的容错出口是用户显式打开的 generation.allowNoOpeningFrame（默认 false，即"允许无首帧继续"）：
  // 打开后降级继续，但每一次都要留一条写清后果的警告，绝不静默。
  openingFrameUnavailable(job, { label = "", reason, advice }) {
    const message = `${label}拿不到位置图（${reason}）——${advice}`;
    if (job?.settings?.generation?.allowNoOpeningFrame === true) {
      this.addEvent(job, "warning", `${message}。已按设置「允许无首帧继续」降级：本段没有权威开场布局，首帧按普通参考图生成`);
      return false;
    }
    this.addEvent(job, "error", `${message}。任务已停下等人处理——这是程序/环境侧的问题，与「人工驳回、等你拍板」是两回事；处理完重跑即可续上`);
    throw new Error(message);
  }
,
  // 位置图链路被整体关闭（generation.autoOpeningFrame=false）时的报警：不是"没事发生"，
  // 而是全片 0.00 秒首帧都没人负责了（每段开场只能按场景图自由发挥，站位/姿势无权威来源）。
  // 默认硬停，容错出口同 openingFrameUnavailable。
  reportOpeningFrameDisabled(job) {
    this.openingFrameUnavailable(job, {
      label: "全片",
      reason: "设置里的「自动生成开局首帧」（generation.autoOpeningFrame）已关闭，且本任务没有上传第一段起始帧",
      advice: "请打开该开关后重跑，或给任务上传第一段起始帧；确实要在没有首帧的情况下继续，请显式打开容错开关「允许无首帧继续」",
    });
  }
};
