import 'package:flutter/material.dart';

/// 流水线阶段蓝图（A0-A10）与状态视觉映射。
/// 后端期2起才会真正跑阶段并写 job.pipeline.stages；
/// 期1 前端先按此蓝图渲染 DAG，未跑的阶段显示 pending。
class StageMeta {
  const StageMeta({
    required this.id,
    required this.title,
    required this.column,
    required this.dependsOn,
    this.needsReview = false,
    this.level = 0,
    this.group = '',
    this.parent,
  });
  final String id;
  final String title;
  /// 兼容字段（历史左→右布局用），组织架构图改按 level/parent 排布
  final int column;
  final List<String> dependsOn;
  final bool needsReview;
  /// 组织架构层级：0＝总负责（导演），往下依次是各组组长与组员
  final int level;
  /// 所属组（行首显示的组名，如「编剧组」「美术组」）
  final String group;
  /// 汇报对象（组织架构树的父节点 id）；null＝顶层
  final String? parent;
}

/// 组织架构（自上而下）：
///   L0 总负责＝导演（开拍前会签，对整片负责，有权打回任何组）
///   L1 导演组（风格锚定/故事分析）
///   L2 编剧组（分段/剧本/台词归属/导演细化）
///   L3 美术组（选角/道具/场景/场景图/资产图）
///   L4 现场组（转场设计/转场落地/声音/位置图）
///   L5 提示词组（图片提示词/视频提示词）
///   L6 后期组（渲染/画面校验/正片与尾帧修复/全链路终检）
///
/// 编号规范：**创作用 A 系列，工序用 P 系列**。
///   A#＝有"职位"的创作 Agent（风格指导/选角/道具/场景/编剧/转场/声音/分段/提示词…），
///     以及由角色亲自做的整理工作（场记 A11、台词归属 A12、导演细化 A13）；
///   P#＝程序化的制作工序（出图/落地/渲染/校验），它们不是"人"，所以不占用 A 编号；
///   顶上的"开拍前会签（导演）"是总负责，不编号。
const List<StageMeta> kPipelineStages = [
  // 会签是总对账：读骨架地点顺序 + 分段场次序列 + 场景表（含"已出图/缺图"）+ 转场表 + 过渡图
  // （见 handoff.js 的 shootingPlanPayload）。"已出图/缺图"来自 P1 回填的 baseImageId，过渡图来自 P3，
  // 所以真实依赖是这六者——此前漏了 sceneImages/transition，画布上看不见会签在等出图。
  StageMeta(id: 'director', title: '开拍前会签（导演）', column: 0, dependsOn: ['skeleton', 'segment', 'scenes', 'sceneImages', 'transitions', 'transition'], level: 0, group: '总负责', parent: null),

  // A0 风格指导的真实依赖是 A1 骨架 **+ A8 分段**：
  //   · 读骨架的地点清单定 locationMoods（A1）
  //   · 从分段里兜底捞配角名与"仅声音出场"标签（A8 的 segment.characters / 正则台词提取）
  // 此前两者画反了（style 写 dependsOn:['director']、skeleton 写 dependsOn:['style']），
  // 画布上看起来像"风格指导在最前、骨架依赖风格"，跟实际执行顺序正好相反。
  // 执行上 A0 是在 segment 阶段（A1+A11+A8 一体）跑完后**立即启动**、与 A12/A13 并行的。
  StageMeta(id: 'skeleton', title: '故事分析师 A1', column: 1, dependsOn: [], level: 1, group: '导演组', parent: 'director'),
  StageMeta(id: 'style', title: '风格指导 A0', column: 5, dependsOn: ['skeleton', 'segment'], level: 1, group: '导演组', parent: 'director'),

  // 场记定界（后端 sceneBoundary）是 A8 的前置子步骤：它刻意不切流式上下文
  // （切了旧客户端会把输出丢掉），所以它自己那张卡上永远没有内容可显示，
  // 不上图。后端阶段照跑（日志里叫「场记 A11」），A8 的归属关系直接挂到骨架。
  // A5 编剧＝**内容定稿层**：只读 A1 骨架 + 原文 + 用户角色表原文，**不读 A2/A4 注册表**
  //（后端已放开这条依赖：剧本不该为了两个名字清单去等美术组跑完）。
  // 执行时机：跑在**分段阶段内部、A8 之前**（骨架 → 剧本 → 分段），因为 A8 要"主要参考剧本"切段。
  StageMeta(id: 'script', title: '编剧 A5', column: 3, dependsOn: ['skeleton'], level: 2, group: '编剧组', parent: 'skeleton'),
  // A8 分段：**主要参考剧本**（编剧已把动作行/对白行按场次理好），异常（剧本与原文有出入）时参考原文；
  // 出入写成 disputes 交编剧商议（多轮，编剧定不了再问导演）。所以它必须等剧本。
  StageMeta(id: 'segment', title: '分段工程师 A8', column: 4, dependsOn: ['skeleton', 'script'], level: 2, group: '编剧组', parent: 'skeleton'),
  // A12 台词归属/A13 导演细化都拿**两份参考**（原文 + 剧本）并排放给模型：
  // 剧本提供"谁说的、口播/心声/画外"的转写，原文是事实底线；两边有出入就记疑点，
  // 交编剧商议（编剧定不了再问导演）——剧本不是权威，可以被质疑。
  StageMeta(id: 'dialogue', title: '台词归属 A12', column: 5, dependsOn: ['segment', 'script'], level: 2, group: '编剧组', parent: 'segment'),
  // A13 导演细化真实依赖：分段 + **台词归属**（读 dialogueDetails / dialogueLLMAttributed 判断
  // 哪些台词要保留为人工/已归属版本）+ **剧本**（第二份参考）
  StageMeta(id: 'enrich', title: '导演细化 A13', column: 6, dependsOn: ['segment', 'dialogue', 'script'], level: 2, group: '编剧组', parent: 'segment'),

  // dependsOn＝真实数据依赖（代码里读谁的注册表）。style 加入美术组：
  // A2/A3/A4/A9 的 user 都注入了【风格圣经】（visualBible），此前元数据没体现、画布上看不见。
  // A2 不读 A13：名字来自 骨架 ∪ 角色表 ∪ 分段 ∪ **剧本里的说话人**（characters.js 的 collectCharacterNames），
  // 后端已把 A2 提到 A12/A13 之前**并行**启动。此前 dependsOn 写 enrich、parent 也挂 enrich，
  // 画布上看着像"A13 是选角的输入"，实际没有这条依赖。
  StageMeta(id: 'characters', title: '选角指导 A2', column: 7, dependsOn: ['segment', 'style', 'script'], level: 3, group: '美术组', parent: 'segment'),
  // A3 道具师真实依赖：风格圣经(A0) + 导演细化汇总出的 job.props（分段 imagePrompts 汇总），
  // **不读角色注册表**——此前 dependsOn 写了 characters，画布上那条线是假的。
  StageMeta(id: 'props', title: '道具师 A3', column: 8, dependsOn: ['enrich', 'style'], level: 3, group: '美术组', parent: 'enrich'),
  // A4 读 A2 的角色清单 + **分段的场景名** + 骨架 + 风格圣经 + **剧本场次**（内外景/日夜/这场演什么），
  // 同样不读 A13。
  StageMeta(id: 'scenes', title: '场景设计师 A4', column: 9, dependsOn: ['characters', 'segment', 'style', 'script'], level: 3, group: '美术组', parent: 'characters'),
  StageMeta(id: 'sceneImages', title: '场景图补全 P1', column: 10, dependsOn: ['scenes', 'style'], level: 3, group: '美术组', parent: 'scenes'),
  // P2 缺失资产出图真实依赖：A9 定稿的生图提示词（不是场景图补全），原 dependsOn 写错了。
  StageMeta(id: 'assets', title: '缺失资产出图 P2', column: 11, dependsOn: ['imagePrompts', 'style'], level: 3, group: '美术组', parent: 'scenes'),

  // A6 转场真实依赖：分段的 scene/timeSkip（**A8 就写了**，见 prompts/agents/segment.txt）
  // + A4 的场景简报 + **P1 回填的场景图 id**（transitionRegistry 的 fromImageId/toImageId 取
  // sceneRegistry.baseImageId，见 transitions.js 的 resolveSceneImageId）。
  // 此前漏了 sceneImages，而 P1 还被排到 A6 之后 → A6 永远拿到"一张都没图"，图引用基本是空的。
  // 它**不读 A13**（挑"上一场结尾"时优先用 A13 的尾帧摘要，取不到就退回分段原文）。
  StageMeta(id: 'transitions', title: '转场指导 A6', column: 12, dependsOn: ['scenes', 'sceneImages'], level: 4, group: '现场组', parent: 'director'),
  // P3 转场落地真实依赖：转场表 + **场景图**（要拿前后两张场景图做图级比对、必要时生成过渡图；
  // 见 transitionBridge.js 用 job.images 匹配场景图），此前漏了 sceneImages
  StageMeta(id: 'transition', title: '转场落地·过渡图 P3', column: 13, dependsOn: ['transitions', 'sceneImages'], level: 4, group: '现场组', parent: 'transitions'),
  // A7 声音设计真实依赖：台词归属(读 dialogueDetails) + 角色表(声线兜底) + 场景表(声景要合场景)
  // + 风格圣经；**不读剧本**——原 dependsOn 写的 script 是假的。
  StageMeta(id: 'sound', title: '声音设计师 A7', column: 14, dependsOn: ['dialogue', 'characters', 'scenes', 'style'], level: 4, group: '现场组', parent: 'director'),
  StageMeta(id: 'position', title: '开场帧·位置图 P4', column: 15, dependsOn: ['sceneImages', 'style'], level: 4, group: '现场组', parent: 'director'),

  // A9 图片提示词真实依赖：角色表 + 道具表（缺图清单就从这两张表出）+ 风格圣经；
  // 它跑在 P2 出图**之前**，原 dependsOn 写的 assets 是反的。
  StageMeta(id: 'imagePrompts', title: '图片提示词师 A9', column: 16, dependsOn: ['characters', 'props', 'style'], level: 5, group: '提示词组', parent: 'assets'),
  StageMeta(id: 'videoPrompts', title: '视频提示词师 A10', column: 17, dependsOn: ['sound', 'style'], level: 5, group: '提示词组', parent: 'sound'),

  StageMeta(id: 'render', title: '视频渲染 P5', column: 18, dependsOn: ['position', 'videoPrompts'], level: 6, group: '后期组', parent: 'director'),
  StageMeta(id: 'check', title: '画面校验 P6', column: 19, dependsOn: ['render'], level: 6, group: '后期组', parent: 'render'),
  StageMeta(id: 'finalize', title: '正片渲染·尾帧修复 P7', column: 20, dependsOn: ['check'], level: 6, group: '后期组', parent: 'render'),
  // P8 全链路终检读**全部注册表**做跨表一致性检查（validateRegistries 用 job.registries 全量），
  // 并会在 error 时重跑 A2/A4，所以真实依赖是所有产出注册表的阶段，此前只写了 imagePrompts
  StageMeta(id: 'validate', title: '全链路终检 P8', column: 21, dependsOn: ['imagePrompts', 'characters', 'props', 'scenes', 'transitions', 'sound'], level: 6, group: '后期组', parent: 'director'),
];

/// 组名 → 该组的层级（用于行首标签，按 level 归并）
const List<String> kLevelGroups = ['总负责', '导演组', '编剧组', '美术组', '现场组', '提示词组', '后期组'];

/// 转场手法枚举（与后端 schema.js TRANSITION_TECHNIQUES 一致）
const List<String> kTransitionTechniques = [
  '动作承接', '物件桥梁', '感官延续', '视线引导', '遮挡转场',
  '运动模糊', '光影过渡', '声音先行', '相似构图', '对话牵引', '硬切',
];

/// 注册表种类（与后端 schema.js REGISTRY_KINDS 一致）
const List<(String, String)> kRegistryKinds = [
  ('visualBible', '风格圣经'),
  ('narrativeSkeleton', '叙事骨架'),
  ('characterRegistry', '角色注册表'),
  ('propRegistry', '道具注册表'),
  ('sceneRegistry', '场景注册表'),
  ('transitionRegistry', '转场注册表'),
  ('soundRegistry', '声音注册表'),
  ('scriptRegistry', '标准剧本'),
];

/// 阶段状态 → 颜色/图标（色值用 Tokens 的调用方传入，这里只给语义名）
class StageVisual {
  const StageVisual(this.label, this.icon);
  final String label;
  final IconData icon;
}

const Map<String, StageVisual> kStageVisuals = {
  'pending': StageVisual('待运行', Icons.radio_button_unchecked),
  'running': StageVisual('运行中', Icons.autorenew),
  'done': StageVisual('完成', Icons.check_circle),
  'degraded': StageVisual('降级', Icons.warning_amber),
  'failed': StageVisual('失败', Icons.error),
  'skipped': StageVisual('跳过', Icons.remove_circle_outline),
  'needs_review': StageVisual('待审核', Icons.rate_review),
};

/// 从 job.pipeline（{stages:{id:{status,...}}}）取某阶段状态，缺省 pending
Map<String, dynamic> stageStateOf(Map<String, dynamic>? job, String id) {
  final pipeline = job?['pipeline'];
  if (pipeline is Map) {
    final stages = pipeline['stages'];
    if (stages is Map && stages[id] is Map) {
      return (stages[id] as Map).cast<String, dynamic>();
    }
  }
  return {'status': 'pending'};
}
