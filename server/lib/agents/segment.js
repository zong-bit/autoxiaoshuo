// A8 分段拆薄Agent：把编号句子切成连续短视频块，场景边界严格来自 A1 叙事骨架。
// 与旧 basicSegmentation 的区别：旧版让 LLM 自行判定 newScene/scene（易把普通切镜误判成换场、
// 场景名前后不一致切断连续性）；A8 把骨架的场景清单作为硬约束注入 user，LLM 只准在清单地点里选、
// 只在清单切换处置 newScene=true。生图提示词、机位、站位等一律不在此阶段产出（归 A3/A4/细化）。
//
// 集成方式（最低风险）：system 用本 Agent 的静态提示词（loadAgentSystem("segment")），
// user 用 buildSegmentUser 构建；jobs.js 的分块循环、raw 归一化、覆盖修复、导演细化全部复用旧链路。
import { loadAgentSystem } from "./base.js";
import { MAX_PLACES_PER_SEGMENT, MIN_PLACE_SECONDS, capacityCountBasisText, placeCapacity } from "../job/segmentation.js";

export const SEGMENT_SYSTEM_NAME = "segment";

// 读取 A8 静态 system（进程内缓存，字节级不变）
export function segmentSystem() {
  return loadAgentSystem(SEGMENT_SYSTEM_NAME);
}

// 构建 A8 的 user：动态素材（时长、场景清单、编号句子、上一批状态）全部在此，不进 system。
// { units, duration, sceneOrder, sceneHints, continuousGroups, previousScene, chunkIndex, chunkTotal, previousSummary, globalNotes, sceneRanges, scriptBlock, feedback, previousBatchSegments }
// sceneRanges：场记定界已给出的本批场景区间（局部编号）。给了它就不必再猜边界，
// 只在场景内部切；没给（定界失败/无骨架）退回旧的"清单+锚点自行判定"模式。
// continuousGroups：骨架拍 flow 字段派生的**连续运镜组**（见 agents/skeleton.js 的 continuousGroups）。
// 本函数是纯拼装、作用域里拿不到 job/skeleton，所以由调用方把结果传进来；不传＝空数组＝
// 逐字退回改动前的 user（老任务/无骨架时行为不变）。
// scriptBlock：本批对应的剧本场次（**主参考**）。A8 以剧本的动作行/对白行与先后顺序为主要依据切段；
// 剧本与原文有出入（异常）时以原文为准，并把出入报进 disputes（交编剧商议）。
// feedback：交接验收打回时的缺陷清单（本地重切必须照着改，见 defectsToFeedback）。
// previousBatchSegments：**本批上一版切出来的段**（打回重切时给）。这是 A8 的"记忆"——
// 没有它，模型只看到一句"有问题"，只能整批瞎重切，本来没毛病的段落也被一起改坏（越修越坏）。
export function buildSegmentUser({
  units,
  duration,
  sceneOrder = [],
  sceneHints = [],
  continuousGroups = [],
  previousScene = "",
  chunkIndex = 1,
  chunkTotal = 1,
  previousSummary = "",
  globalNotes = "",
  sceneRanges = [],
  scriptBlock = "",
  feedback = "",
  previousBatchSegments = [],
}) {
  const numbered = units.map((unit, index) => `${index + 1}. ${unit}`).join("\n");
  // 场景归属锚点：每个地点里演什么（节拍标题+出场人物）。只给地点名清单时
  // 模型对编号句子全靠瞎猜（交接验收连续打回：雾港巷子的身份对话标成义体铺）。
  const hintsText = sceneHints.length
    ? `\n【各场景演什么（来自叙事骨架，判定归属按内容对照）】\n${sceneHints
        .map((h) => `- ${h.scene}：${h.beats.map((b) => b.chars.length ? `${b.title}（${b.chars.join("、")}）` : b.title).join("；")}`)
        .join("\n")}`
    : "";
  // 打回重切时把本批上一版切出来的段摆出来：模型才知道"自己上版是怎么切的、错在哪一处"，
  // 只改被点到的段落，其余保持原样（否则一次打回就是整批重掷，越修越坏）。
  const previousBatchText = previousBatchSegments.length
    ? `【本批上一版的分段（就是被打回的那一版：逐条对照下面的问题改，没被点到的段落保持原样、不要重切）】\n${previousBatchSegments
        .map(
          (s, i) =>
            `${i + 1}. 第${s.startUnit}-${s.endUnit}句 [${s.scene || "?"}]${s.title ? `「${s.title}」` : ""}：${String(s.summary || s.storyText || "").slice(0, 80)}`,
        )
        .join("\n")}\n`
    : "";
  // 连续运镜组（骨架拍 flow 派生）＝**同一组内的地点属于同一次不间断的镜头运动**，不得在组内切段；
  // 段边界只能落在组与组之间。为什么把它作为数据给出来、而不是让 A8 自己判断：实测 8a68fab3 的
  // "①巷子→②拉起看西区全貌→③再往上到中环→④钻进低云穿出去见天空城"被切成 4 段×15 秒（内容 15 秒
  // 一段就够）——A8 的 system 把骨架地点清单声明为权威边界，提示词里加"连续运镜例外"会被它架空，
  // 所以判定上移到骨架（flow 字段），这里只负责把结论摆给模型。只列多地点组：单拍组没有可合并的邻居。
  const groupsText = continuousGroups.filter((g) => (g?.locations || []).length > 1).length
    ? `【连续运镜组（同一次不间断的镜头运动，组内不得切段）】\n${continuousGroups
        .filter((g) => (g?.locations || []).length > 1)
        .map(
          (g, i) =>
            `${i + 1}. ${g.locations.join(" → ")}（${g.kind === "environment" ? "纯环境展示" : "剧情"}）`,
        )
        .join("\n")}\n同一组内的地点必须放进**同一段**：scene 取该组的起幅地点，组内其余地点由后续阶段的段内场景字段承载（你不需要输出它们）；段边界只准落在组与组之间，组内不许切开。\n`
    : "";
  // 场记已定界：本批的场景区间是**地名用词与归属**的权威（每段的 scene 逐字取自它），
  // 但**不是段边界**——用户 2026-09-18 定稿：切几段由容量决定，"一处地点一段"是错的切法。
  // 同一地点可能出现多次（闪回/回忆后又回到原地点），那种是两次访问、不得合并成一段。
  const rangesText = sceneRanges.length
    ? `【本批场景区间（场记已核定：**地名用词与归属**以此为准）】\n${sceneRanges
        .map((r, i) => `- ${i + 1}. ${r.scene}：第 ${r.startUnit}-${r.endUnit} 句`)
        .join("\n")}\n每段的 scene 必须逐字取自上表；**但上表不是段边界**：相邻区间若属于同一次不间断的空间展示/移动/揭示、且合并后地点处数不超过【容量约束】的上限，就应合成**一段**（scene 取起幅那个区间的地名）。只有真正的换场（时间跳跃、剧情/人物组合不连续）或容量装不下，才在区间边界切段。同一个地点可能出现多次，那种是两次访问、各区间独立。你只需要决定本批怎么切成片段。${groupsText ? "**连续运镜组**：上面【连续运镜组】里同一组的地点属于同一次不间断运镜，该组覆盖的多个区间必须合成**一段**（scene 取该组起幅地点）。" : ""}`
    : "";
  const sceneList = rangesText
    ? rangesText
    : sceneOrder.length
      ? `【场景顺序清单（本片物理地点，按时间序）】\n${sceneOrder.join(" → ")}${hintsText}\nscene 字段只能逐字取用以上地点名；每段的 scene 由这段句子里演的内容对照上面「各场景演什么」判定，不许凭位置猜测；newScene=true 仅当本段 scene 与上一段不同或本段时间跳跃。`
      : "【场景顺序清单】（未提供，按原文地点自行归并，同一地点 scene 名保持字面一致）";
  // 容量约束（用户 2026-09-18 初稿、2026-09-19 收紧定稿）：**切几段由容量决定，不按地点切**。
  // 数字一律程序算好交给模型（"15 秒最多 4 处、30 秒也最多 4 处"），不让模型自己估每处要几秒——
  // 估出来每个模型一套，跨任务就又不一致；而程序侧的兜底合并（mergeCapacitySegments）用的是
  // 同一个 placeCapacity，两边口径永远一致。本轮把"一段最多 4 个场景（＝3 个切换）"写成硬上限：
  // 时长再长也不放宽，超过就拆段（用户 2026-09-19 定稿，对齐 H3 提示词的「3 个镜头／3 个事件」逻辑）。
  // **计数基准必须写死（用户 2026-09-19 补正）**：4 个是**含起幅（第 0 秒所在的那个场景）在内**的
  // 总场景数，不是"起幅之外还能再 4 个"——后者是 5 个场景／4 个切换，超限。话术取自
  // capacityCountBasisText()（与 A8 门判据、镜头层规则同源），别再手写一份。
  // 判据用语义描述（"是不是一次不间断的空间展示/移动/揭示"），不给动词词表——词表只对举过的例子有效，换个写法就失灵。
  const unitSeconds = Math.max(1, Number(duration) || 10);
  const capMax = placeCapacity(unitSeconds);
  const capDouble = placeCapacity(unitSeconds * 2);
  const capacityText = `【容量约束（程序按段时长算好的硬上限，切段的判据就是它）】
- 每处地点至少要展示约 ${MIN_PLACE_SECONDS} 秒（少了观众还没看清就跳走了）；一段能装几处＝min(时长 ÷ ${MIN_PLACE_SECONDS} 向上取整, 硬上限 ${MAX_PLACES_PER_SEGMENT})。所以 ${unitSeconds} 秒一段最多装 ${capMax} 处，${unitSeconds * 2} 秒一段也最多装 ${capDouble} 处（时长再长也不超过 ${MAX_PLACES_PER_SEGMENT} 处）。
- ${capacityCountBasisText()}
- 此上限与 H3 提示词的「3 个镜头／3 个事件」逻辑一致，是**切段时应遵守的容量**（不是缺陷上限）：5 个场景塞进一段就是切错了，要按 ${MAX_PLACES_PER_SEGMENT} 个场景一段拆开。**容量就按上一条的计数基准算，不要另行解释。**
- **只要这一段要装的场景总数（含起幅）没超过上面的上限，就不许按地点切段**：段数＝这批场景总数 ÷ 每段容量上限（向上取整），也就是**尽量少切**。超出上限才拆，每段场景总数（含起幅）不超过上限。
- 同一次不间断的空间展示/移动/揭示（"从 A 一路推向 B、再升到 C、穿出去见到 D"这类），不管扫过几处地点，都**合成尽量少的段**；判据是语义（"这一次展示有没有断"），不是地点个数、也不是原文用了哪个动词。
- 段内出现多个地点由**镜头层**承载（一个地点至少一镜、按地点接力切镜，见导演细化阶段），**不等于段边界**：一段里切到 ${MAX_PLACES_PER_SEGMENT} 个场景（含起幅），它仍然是同一段。
`;
  const chunkText =
    chunkTotal > 1
      ? `这是整段故事的第 ${chunkIndex} / ${chunkTotal} 批。前一批结束时的人物与场景状态：${previousSummary || "尚未生成"}${previousScene ? `（前一批最后一段的场景是「${previousScene}」，本批开头若剧情未转移就延续它，不要从清单第一个场景重新开始）` : "。"}`
      : "";
  // 剧本（主参考）：编剧已把这场戏的动作行/对白行按顺序理好，切段以此为**主要依据**。
  // 与原文有出入时以原文为准（原文是事实底线），并把出入报进 disputes —— 交编剧商议，不要自行抹平。
  const scriptText = scriptBlock
    ? `【本批剧本（**主参考**：切段以它为准，它已写明这一场的动作行/对白行与先后顺序）】\n${scriptBlock}\n\n异常处理：剧本与编号句子里的原文若有出入（剧本多写、漏写、台词对不上），**以原文为准**切段，并在输出里用 "disputes" 数组报出来，元素 {"problem":"一句话说清出入","scriptText":"剧本那句","sourceText":"原文依据"}；没有出入则给 []。不要自行抹平、也不要因为出入停下不切。\n`
    : "";
  return `请把下面编号的句子切成连续视频片段，目标时长每段 ${duration} 秒。不要为凑时长过度切碎，也**不要按地点一段一段地切**（切几段见下面的【容量约束】）；一段最多 2 句短对白、2 个动作节拍。台词和动作不能丢失，传送门、角色入场等事件作为一个完整事件处理，最多 1—2 段。

${capacityText}
${sceneList}

${groupsText}${scriptText}
${chunkText}

剧本全局说明：
${String(globalNotes || "- 未提供").slice(0, 1200)}

${previousBatchText}${feedback ? `${feedback}\n（上面是上一轮被验收打回的具体问题，本轮必须逐条修正；不要改动清单外的其他地方）\n` : ""}
编号句子：
${numbered}

startUnit/endUnit 必须对应实际剧情编号范围；每个分段完整覆盖它的事件和台词，不能把台词切到下一个分段。只输出 JSON。`;
}
