// 开场瞬间状态（眼态/表情）冒烟测试：只测纯程序化部分（提取 + 拼进位置图/首帧提示词 + 位置图的挂接与硬停），不碰 LLM。
// 背景：第 1 段该从「闭眼朦胧中苏醒」演起，但位置图合成时没人告诉它这件事，
// 画出来是睁大眼睛的常态脸，视频首帧跟着错。运行：node scripts/smoke_opening_state.mjs
import { buildPositionFramePrompt, buildPositionPrompt, openingStateLine } from "../lib/positionImage.js";
import { JobManager } from "../lib/jobs.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { failed += 1; console.error(`FAIL  ${name}`); }
}

const segment = {
  shots: [
    {
      performance:
        "宗馨薇眉头紧锁，肩膀因疼痛微微耸起。她艰难地张了张嘴，喉结上下滚动却只发出微弱的嘶哑气音。视线涣散地扫过四周，试图聚焦但眼皮沉重地下垂又强行撑开。",
      action: "躺在拆解台上",
    },
    { performance: "瞳孔骤然收缩。", action: "" },
  ],
};

const line = openingStateLine(segment);
check("提取到开场状态", line.includes("眼皮沉重"));
check("剔除无关注释（只留眼态/表情相关分句）", !line.includes("肩膀因疼痛"));
check("声明为静止瞬间", line.includes("不要表现其中的动作过程"));
check("不会画成常态脸", line.includes("不得默认画成睁大眼睛"));
check("只取第一个镜头（不带第 2 镜的表演）", !line.includes("瞳孔骤然收缩"));

check("无表演字段时空串", openingStateLine({ shots: [{ performance: "", action: "" }] }) === "");
check("无镜头时空串", openingStateLine({}) === "");
check("表演无关时不误取", openingStateLine({ shots: [{ performance: "他转身走进屋里。" }] }) === "");

const prompt = buildPositionPrompt({
  sceneImage: { id: "s1" },
  placedRefs: [],
  layoutBrief: "宗馨薇躺在拆解台上",
  layout: null,
  openingState: line,
});
check("位置图提示词带开场状态", prompt.includes(line));
// 坐标/角度抽象与标注底图那套已整段摘除（事故根因：图说仰卧、字说俯卧，模型折中成侧躺）：
// 提示词里再出现"坐标定义/结构化站位"就说明旧口径漏回来了。
check("提示词已无坐标定义段", !prompt.includes("坐标定义"));
check("提示词已无结构化站位段", !prompt.includes("结构化站位"));
check("提示词保留纵深规则（文字版）", prompt.includes("纵深规则"));
check("提示词保留人物数量硬约束", prompt.includes("人物数量硬约束"));

const framePrompt = buildPositionFramePrompt({
  sceneImage: { id: "s1" },
  placedRefs: [],
  layoutBrief: "宗馨薇躺在拆解台上",
  layout: null,
  openingState: line,
});
check("首帧提示词带开场状态", framePrompt.includes(line));
check("开场状态排在静止世界约束之前", framePrompt.indexOf(line) < framePrompt.indexOf("时间静止世界"));
check("首帧提示词已无坐标定义段", !framePrompt.includes("坐标定义"));

// 逐人就位描述（placement）必须原样进提示词：这是位置图这一步唯一的落位依据
const placementLayout = {
  characters: [
    { name: "宗馨薇", placement: "仰面躺在拆解台中央，头朝卷帘门方向", pose: "lying", refLabel: "" },
    { name: "郑宏", placement: "贴在右墙操作台前站着，面向画面深处的门洞", pose: "standing", refLabel: "" },
  ],
  anchors: [{ name: "拆解台", type: "table" }],
};
const placedPrompt = buildPositionPrompt({
  sceneImage: { id: "s1" },
  placedRefs: [],
  layoutBrief: "二人在拆解铺",
  layout: placementLayout,
});
check("就位描述逐人进提示词", placedPrompt.includes("仰面躺在拆解台中央，头朝卷帘门方向") && placedPrompt.includes("贴在右墙操作台前站着"));
check("就位描述里不出现任何角度/坐标数值", !/rotation|罗盘|%/.test(placedPrompt));

const barePrompt = buildPositionPrompt({
  sceneImage: { id: "s1" },
  placedRefs: [],
  layoutBrief: "空场景",
  layout: null,
});
const bareFrame = buildPositionFramePrompt({
  sceneImage: { id: "s1" },
  placedRefs: [],
  layoutBrief: "空场景",
  layout: null,
});
check("未传开场状态时不出现该段", !barePrompt.includes("本段开场的瞬间状态"));
check("未传开场状态时首帧也不出现", !bareFrame.includes("本段开场的瞬间状态"));

// 用户定稿 2026-09-15：一次性道具不出单品图，位置图合成时就得按文字描述把它画进它该在的位置，
// 且绝不能为它编造参考图编号（它根本没有图）。
const oneOffPrompt = buildPositionPrompt({
  sceneImage: { id: "s1" },
  placedRefs: [],
  layoutBrief: "铺子里的定场",
  layout: null,
  oneOffProps: [{ name: "价目牌", appearance: "发黄价目牌，边角卷起", placement: "挂在右侧墙上" }],
});
check("一次性道具的外形与位置按文字写进位置图", oneOffPrompt.includes("发黄价目牌，边角卷起") && oneOffPrompt.includes("挂在右侧墙上"));
check("一次性道具不被挂成参考图（不编造参考图编号）", !/第\d+张图＝价目牌/.test(oneOffPrompt));
check("不传一次性道具时不出现该段", !barePrompt.includes("本段需要摆放的一次性道具"));
check("首帧提示词同样带一次性道具落位", buildPositionFramePrompt({
  sceneImage: { id: "s1" },
  placedRefs: [],
  layoutBrief: "铺子里的定场",
  layout: null,
  oneOffProps: [{ name: "价目牌", appearance: "发黄价目牌，边角卷起", placement: "挂在右侧墙上" }],
}).includes("挂在右侧墙上"));

// —— 用户 2026-09-15 两条定稿：位置图「生成之后要添加上」＋「没图」的两种原因必须分开 ——
// 定稿①：位置图生成完成（该门开启时＝人工确认通过）就挂进**对应段**的参考图清单（segment.imageIds +
//   imageUsage），客户端「本段参考图」才看得到它、编号基准里才有它；渲染期仍按既有定稿由
//   assets.js startFrameRefFirst 把它收口到 <Picture 1>（那条口径不动，断言在 smoke_skeleton）。
// 定稿②：程序/环境侧拿不到图（ComfyUI 报错/超时、缺必要素材、功能被关闭）→ **硬停报警等人**；
//   人工驳回（确认门里点「驳回重做」）→ 门继续挂着等人、图重新合成，不降级也不硬停。
// 任何一条被改回"静默按普通参考图生成"都会在这里红。
const jobManager = new JobManager();
jobManager.schedulePersist = () => {};
jobManager.persistJob = async () => {};
const posSmokeJob = (segments, extra = {}) => ({
  id: `smoke_pos_${Math.random().toString(36).slice(2, 8)}`,
  status: "running",
  createdAt: new Date().toISOString(),
  events: [],
  listeners: new Set(),
  images: [],
  cancelled: false,
  controller: new AbortController(),
  // LLM 指向一个不可能有服务的端口：位置描述调用立刻失败，测试既不碰真模型也不等超时
  settings: { generation: { positionManualConfirm: true }, llm: { baseUrl: "http://127.0.0.1:1", model: "smoke", timeoutMs: 1000 } },
  options: {},
  segments,
  ...extra,
});
const sceneImg = { id: "smoke-scene", kind: "scene", label: "黑市拆解铺", filename: "smoke_scene.png" };
const charImg = { id: "smoke-char", kind: "character", label: "宗馨薇", filename: "smoke_char.png" };
const posImg = (id, label = "位置关系·黑市拆解铺") => ({ id, kind: "position", label, filename: `${id}.png` });

// ① 挂进段清单：imageIds 里真的有它，imageUsage 里有用途（客户端才显示得出来）
{
  const job = posSmokeJob(
    [{ id: "s1", title: "第1段", imageIds: [sceneImg.id], imageUsage: { [sceneImg.id]: "场景参考：黑市拆解铺" } }],
    { images: [sceneImg, charImg] },
  );
  jobManager.bindOpeningPositionImage(job, posImg("pos-1"));
  check("挂接①：位置图生成后进 segment.imageIds，且 imageUsage 里用途可查",
    job.segments[0].imageIds.includes("pos-1")
    && /本段开场位置关系参考/.test(job.segments[0].imageUsage["pos-1"] || "")
    && job.positionAnchorImage?.id === "pos-1");
  check("挂接①：用途字典与清单严格一一对应（不给编号留没有用途的条目）",
    Object.keys(job.segments[0].imageUsage).sort().join(",") === job.segments[0].imageIds.slice().sort().join(","));
  jobManager.bindOpeningPositionImage(job, posImg("pos-1"));
  check("挂接①：同一张位置图重复挂接只占一个编号（重跑幂等）",
    job.segments[0].imageIds.filter((id) => id === "pos-1").length === 1);
}
// ② 替换：一段只留一张位置图（旧 id 换掉、用途条目一并清掉；已删的旧 id 由 dropPositionImageRefs 剔除）
{
  const job = posSmokeJob(
    [{ id: "s1", imageIds: ["pos-old", sceneImg.id], imageUsage: { "pos-old": "旧位置图用途", [sceneImg.id]: "场景参考" } }],
    { images: [sceneImg, posImg("pos-old", "位置关系·黑市拆解铺（校验未过）"), posImg("pos-new")] },
  );
  jobManager.attachPositionImageToSegment(job, job.segments[0], posImg("pos-new"));
  check("挂接②：同段旧位置图被替换（不是两张并存），旧用途条目一起清掉",
    job.segments[0].imageIds.join(",") === `${sceneImg.id},pos-new`
    && !("pos-old" in job.segments[0].imageUsage));
  jobManager.dropPositionImageRefs(job, "pos-new");
  check("挂接②：位置图被删除后，段清单里不残留已删的 id（客户端不会显示点不开的图）",
    job.segments[0].imageIds.join(",") === sceneImg.id
    && !("pos-new" in job.segments[0].imageUsage));
}
// ③ 接续段不挂位置图（闸门：没有可用上一段尾帧 且 有人物 才要位置图；能用尾帧接续的段一律不要）
await (async () => {
  const job = posSmokeJob([
    { id: "s1", scene: "黑市拆解铺", characters: ["宗馨薇"], imageIds: [], imageUsage: {} },
    { id: "s2", scene: "黑市拆解铺", characters: ["宗馨薇"], imageIds: [sceneImg.id], imageUsage: { [sceneImg.id]: "场景参考" } },
  ], { images: [sceneImg, charImg] });
  await jobManager.ensureChainPositionImages(job);
  check("挂接③：接续段（可用上一段尾帧）不挂位置图，且日志写清跳过理由",
    job.segments[1].imageIds.join(",") === sceneImg.id
    && job.events.some((event) => String(event.message).includes("跳过位置图")));
})();
// ⑥ 人工上传的位置图（source=upload，用户 2026-09-15 定稿：「我合成了开场帧，手动上传的那种需要打标记吧？
//    这种图肯定是不允许修改的，也不用判定是不是合格」）：直接采纳、打「人工确认」标记，程序不再合成第二张、
//    不跑视觉校验、也不许在任何"旧图作废"的清洗里删掉它。
await (async () => {
  const manual = { id: "pos-manual", kind: "position", label: "我合成的开场帧", filename: "manual.png", source: "upload" };
  const job = posSmokeJob(
    [{ id: "s1", title: "第1段", scene: "黑市拆解铺", characters: ["宗馨薇"], imageIds: [], imageUsage: {} }],
    { images: [sceneImg, charImg, manual], cast: [{ name: "宗馨薇" }] },
  );
  let error = null;
  await jobManager.ensureOpeningFrame(job).catch((thrown) => (error = thrown));
  check("人工上传①：全片只有一张上传图时直接采纳为开场位置图（不重新合成、不抛错、不判它合格）",
    !error && job.positionAnchorImage?.id === "pos-manual" && job.segments[0].imageIds.includes("pos-manual"));
  check("人工上传②：被打上「人工确认」标记（此后重跑直接复用，不走指纹比对与视觉校验）",
    job.images.find((image) => image.id === "pos-manual")?.humanConfirmed === true
    && job.events.some((event) => /人工上传/.test(event.message)));
  check("人工上传③：采纳就挂进段清单且用途可查（客户端「本段参考图」看得到）",
    /人工上传|位置关系/.test(job.segments[0].imageUsage["pos-manual"] || ""));
})();
// ⑥b 多张上传图、且都跟场景名对不上时：程序既不拿它顶开场（不能抢），也不许把它当"旧位置图"删掉
await (async () => {
  const strayA = { id: "pos-a", kind: "position", label: "我自己合的第一张", filename: "a.png", source: "upload" };
  const strayB = { id: "pos-b", kind: "position", label: "我自己合的第二张", filename: "b.png", source: "upload" };
  const job = posSmokeJob(
    [{ id: "s1", title: "第1段", scene: "黑市拆解铺", characters: ["宗馨薇"], storyText: "她从模糊里醒来。", imageIds: [], imageUsage: {} }],
    { images: [sceneImg, charImg, strayA, strayB], cast: [{ name: "宗馨薇" }] },
  );
  await jobManager.ensureOpeningFrame(job).catch(() => {});
  check("人工上传④：多张上传图且场景名对不上时不当开场图用（链首同理，不许抢）",
    !job.positionAnchorImage && !job.segments[0].imageIds.includes("pos-a") && !job.segments[0].imageIds.includes("pos-b"));
  check("人工上传④：不许把上传的图当「旧位置图」删掉（全程零删除）",
    job.images.some((image) => image.id === "pos-a") && job.images.some((image) => image.id === "pos-b"));
})();
// ④ 程序/环境侧拿不到图 → 硬停（不再静默降级、也不许"缺素材就停"）
// ④a：就位描述拿不到（LLM 不可用）＝位置图没有权威布局输入 → 硬停。此前这里会"退回按原文/分段站位文字描述
//     合成位置图"，与链首链路（chainPosition.js 阶段二）口径不一致，属于默认降级（用户 2026-09-15 定稿后统一硬停）。
await (async () => {
  const job = posSmokeJob(
    [{ id: "s1", title: "第1段", scene: "黑市拆解铺", characters: ["宗馨薇"], storyText: "她从模糊里醒来。", imageIds: [], imageUsage: {} }],
    { images: [sceneImg, charImg], cast: [{ name: "宗馨薇" }] },
  );
  let error = null;
  await jobManager.ensureOpeningFrame(job).catch((thrown) => (error = thrown));
  check("硬停④a：就位描述失败（LLM 无返回/报错）＝抛错硬停，原因写清",
    Boolean(error) && /拿不到位置图/.test(error.message) && /就位描述失败/.test(error.message));
  check("硬停④a：error 事件写清「程序/环境问题、停下等人处理」并给出可操作建议",
    job.events.some((event) => event.type === "error" && /停下等人处理/.test(event.message) && /就位描述失败/.test(event.message)));
  check("硬停④a：没有静默降级——锚定仍为空、段清单里没有被塞进位置图",
    !job.positionAnchorImage && job.segments[0].imageIds.length === 0);
})();
// ④a2：合成失败（ComfyUI 报错/超时）走同一个硬停收口——直接验收口的措辞与后果（这条路径在真实链路里
//      只有 LLM 就位描述成功之后才可能到达，冒烟里不碰真模型，就单测收口本身）。
{
  const job = posSmokeJob([{ id: "s1", imageIds: [], imageUsage: {} }]);
  let error = null;
  try {
    jobManager.openingFrameUnavailable(job, {
      label: "第 1 段",
      reason: "位置图合成失败（ComfyUI 报错/超时等）：连接被拒绝",
      advice: "确认渲染节点的 ComfyUI 在线后重跑",
    });
  } catch (thrown) {
    error = thrown;
  }
  check("硬停④a2：合成失败＝抛错硬停，原因写明、建议可操作（「停下等人处理」写在 error 事件里）",
    Boolean(error) && /ComfyUI/.test(error.message) && /重跑/.test(error.message));
  check("硬停④a2：error 事件同样带原因与可操作建议",
    job.events.some((event) => event.type === "error" && /ComfyUI/.test(event.message) && /重跑/.test(event.message) && /停下等人处理/.test(event.message)));
}
// ④b：缺必要素材**不是停任务的信号，是去合成必要素材的信号**（用户 2026-09-15 定稿：
//     「缺少必要素材不他妈应该是去合成必要素材吗」）：开场/链首缺角色参考图时先自动补生成，
//     补生成失败也不静默（写清是谁、为什么没补上），仍缺人时才停。
await (async () => {
  const job = posSmokeJob(
    [{ id: "s1", title: "第1段", scene: "黑市拆解铺", characters: ["宗馨薇", "磨刀人甲"], storyText: "两人都在铺子里。", imageIds: [], imageUsage: {} }],
    { images: [sceneImg, charImg], cast: [{ name: "宗馨薇" }, { name: "磨刀人甲" }] },
  );
  const askedFor = [];
  jobManager.generateAssetFor = async (_job, item) => {
    askedFor.push(item.name);
    throw new Error("图片机不可达");
  };
  await jobManager.ensureOpeningFrame(job).catch(() => {});
  check("硬停④b：缺图的人才会去补生成（有图的宗馨薇不重复生成）",
    askedFor.join(",") === "磨刀人甲"
    && job.events.some((event) => event.type === "asset_generating" && /先补生成/.test(event.message)));
  check("硬停④b：补生成失败不静默——写清是谁、失败原因是什么",
    job.events.some((event) => event.type === "warning" && /磨刀人甲/.test(event.message) && /图片机不可达/.test(event.message)));
})();
// ④b2：补素材的三个闸门直接验收口（哪些名字才值得去生成）
await (async () => {
  const job = posSmokeJob(
    [{ id: "s1", title: "第1段", imageIds: [], imageUsage: {} }],
    {
      images: [sceneImg, charImg],
      cast: [
        { name: "宗馨薇" },
        { name: "磨刀人甲" },
        { name: "观澜", voiceOnly: true },
      ],
    },
  );
  const askedFor = [];
  jobManager.generateAssetFor = async (_job, item) => {
    askedFor.push(item.name);
    throw new Error("图片机不可达");
  };
  const report = await jobManager.refillCharacterRefImages(job, ["宗馨薇", "磨刀人甲", "三个安保", "观澜"]);
  check("补素材①：已有参考图的不重复生成", !askedFor.includes("宗馨薇"));
  check("补素材②：缺图的具名角色去生成", askedFor.includes("磨刀人甲"));
  check("补素材③：群体称谓不去生成（一群安保没有形象可画，生图解决不了）",
    !askedFor.includes("三个安保") && report.unnameable.includes("三个安保"));
  check("补素材④：只闻其声的无实体角色不去生成（它没有身体）",
    !askedFor.includes("观澜") && report.unnameable.includes("观澜"));
  check("补素材⑤：仍没图的如实回报（调用方据此决定停不停）",
    report.stillMissing.includes("磨刀人甲"));
  check("补素材⑥：补生成后重扫图库，已有角色图一张不少",
    report.characterImages.length === 1 && report.characterImages[0].id === charImg.id);
})();
{
  const job = posSmokeJob([{ id: "s1", imageIds: [], imageUsage: {} }]);
  let error = null;
  try {
    jobManager.reportOpeningFrameDisabled(job);
  } catch (thrown) {
    error = thrown;
  }
  check("硬停④c：功能被关闭（autoOpeningFrame=false）＝抛错硬停，并指明是哪个开关",
    Boolean(error) && /autoOpeningFrame/.test(error.message) && /允许无首帧继续/.test(error.message));
}
// ⑤ 容错开关：只有用户显式打开 generation.allowNoOpeningFrame 才降级继续，且必须留警告
await (async () => {
  const job = posSmokeJob(
    [{ id: "s1", title: "第1段", scene: "黑市拆解铺", characters: ["宗馨薇"], storyText: "她从模糊里醒来。", imageIds: [], imageUsage: {} }],
    {
      images: [sceneImg, charImg],
      cast: [{ name: "宗馨薇" }],
      settings: {
        generation: { positionManualConfirm: true, allowNoOpeningFrame: true },
        llm: { baseUrl: "http://127.0.0.1:1", model: "smoke", timeoutMs: 1000 },
      },
    },
  );
  jobManager.runPositionPipeline = async () => {
    throw new Error("ComfyUI 无响应（连接超时）");
  };
  let error = null;
  await jobManager.ensureOpeningFrame(job).catch((thrown) => (error = thrown));
  check("容错⑤：打开「允许无首帧继续」后不再硬停，但降级必须留一条写清后果的警告",
    !error && job.events.some((event) => event.type === "warning" && /允许无首帧继续/.test(event.message)));
})();

if (failed) {
  console.error(`\n${failed} 项断言失败`);
  process.exit(1);
}
console.log("\n全部通过");
