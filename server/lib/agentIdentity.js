// 团队与身份对照表（**单一来源**）。
//
// 为什么单独立一份：
// 1) 用户定稿（投资人视角）："身份标签也给他们设定好了，谁发的消息，标注清楚了，对方是什么身份，
//    也给所有 agent 一个对照表"——每个 Agent 都要知道"我是谁、谁是谁、我能找谁、谁审我"；
// 2) 这份信息此前只散落在各 prompt 的称呼里（A0 只知道自己是"风格指导"，不知道谁验收它），
//    多写一份就会各说各话。所以这里做成唯一来源：①提示词注入（见 job/teamDialogue.js 的 briefBlock）
//    ②对话线的 to/from 解析（把验收员写的 "A6 转场指导" 解析成角色 id）③只读 API /api/jobs/:id/identity。
//
// 编号与岗位名一律以**代码里实际存在的角色**为准（例如 A5＝编剧、场记＝A8 前置的定界 Agent），
// 投资人给的名单里把 A5 记成"场记"，这里以代码为准并保留别名，"场记"单独一条（SUP）。
// 权限里最要紧的一条：**只有总导演（总控）可改原文**，导演能打回/要求返工但不能直接动原文。

const ROSTER = [
  {
    id: "A0",
    post: "风格指导",
    duty: "从原文推导全片视觉风格圣经（色调/光照/材质/镜头语言/氛围后缀）",
    order: 0,
    can: "只改自己产出的风格圣经",
    canQuestion: [],
    reviewedBy: ["DIR"],
    aliases: ["风格锚定", "风格圣经"],
  },
  {
    id: "A1",
    post: "故事分析师",
    duty: "把原文切成分场叙事骨架（地点/节拍/出场人物）",
    order: 1,
    can: "改骨架的节拍划分与地点命名",
    canQuestion: ["A0"],
    reviewedBy: ["A5", "A8", "SUP", "DIR"],
    aliases: ["叙事骨架", "骨架"],
  },
  {
    id: "A2",
    post: "选角指导",
    duty: "读用户角色表→结构化选角，为每个角色定外貌/服装/体态锚点",
    order: 2,
    can: "改角色注册表（用户在角色表里手填的锚点不可覆盖）",
    canQuestion: ["A1", "A5", "SUP"],
    reviewedBy: ["A7", "A9", "DIR"],
    aliases: ["演员统筹", "选角"],
  },
  {
    id: "A3",
    post: "道具师",
    duty: "为出场道具定外观锚点与跨段状态（反复出现的才出单品图）",
    order: 3,
    can: "改道具注册表",
    canQuestion: ["A5", "A8"],
    reviewedBy: ["A9", "A10", "DIR"],
    aliases: ["道具"],
  },
  {
    id: "A4",
    post: "场景设计师",
    duty: "为每个地点写场景卡（空间/光照/材质/基准图提示词）",
    order: 4,
    can: "改场景注册表",
    canQuestion: ["A5", "A8"],
    reviewedBy: ["A6", "A10", "DIR"],
    aliases: ["美术指导", "场景设计"],
  },
  {
    id: "A5",
    post: "编剧",
    duty: "把骨架写成可拍摄的标准剧本（场次/台词/动作）",
    order: 5,
    can: "改剧本场次与台词；不能改原文与骨架",
    canQuestion: ["A1"],
    reviewedBy: ["A1", "A8", "DIR"],
    aliases: ["剧本", "编剧组"],
  },
  {
    id: "A6",
    post: "转场指导",
    duty: "设计每一次换场的衔接（前一场的什么元素接进后一场的什么元素）",
    order: 6,
    can: "改转场注册表",
    canQuestion: ["A4", "A8"],
    reviewedBy: ["DIR", "A10"],
    aliases: ["转场"],
  },
  {
    id: "A7",
    post: "声音设计师",
    duty: "按角色表与剧本定声线描述与声线绑定（环境音由 A10 提示词负责）",
    order: 7,
    can: "改声线描述与声线绑定",
    canQuestion: ["A2", "A5"],
    reviewedBy: ["DIR", "A10"],
    aliases: ["声音设计"],
  },
  {
    id: "A8",
    post: "分段工程师",
    duty: "按剧本把原文切成可渲染的分段（场景/站位/台词归属）",
    order: 8,
    can: "改分段的场景/站位/标题/摘要",
    canQuestion: ["A1", "A5", "SUP"],
    reviewedBy: ["A2", "A3", "A4", "A6", "A7", "A9", "A10", "DIR"],
    aliases: ["分段"],
  },
  {
    id: "A9",
    post: "图片提示词师",
    duty: "把缺参考图的角色/道具的外观锚点改写成可直接生图的中文提示词",
    order: 9,
    can: "只改生图提示词，不改外貌设定",
    canQuestion: ["A2", "A3"],
    reviewedBy: ["DIR", "A10"],
    aliases: ["图片提示词"],
  },
  {
    id: "A10",
    post: "视频提示词师",
    duty: "为每个分段写 MiniMax H3 视频提示词（镜头/表演/光线/音景）",
    order: 10,
    can: "改视频提示词",
    canQuestion: ["A2", "A4", "A7", "A8", "A9"],
    reviewedBy: ["DIR"],
    aliases: ["视频提示词"],
  },
  {
    id: "SUP",
    post: "场记",
    duty: "为骨架的每个地点在原文里定起始句边界（A8 分段的前置定界）",
    order: 11,
    can: "只定场景边界，不改剧情",
    canQuestion: ["A1"],
    reviewedBy: ["A8", "DIR"],
    aliases: ["场记定界", "Script Supervisor"],
  },
  {
    id: "A12",
    post: "台词归属质检",
    duty: "逐段核对台词是谁说的（说话人/口型分类），把归属错的段落挑出来交给编剧或分段工程师",
    order: 12,
    can: "只判归属，不改台词原文",
    canQuestion: ["A5", "A8"],
    reviewedBy: ["DIR"],
    aliases: ["台词归属"],
  },
  {
    id: "A13",
    post: "导演细化",
    duty: "逐段细化镜头结构/表演/画面工艺（导演意图落到每一镜）",
    order: 13,
    can: "改分段的镜头、表演与画面工艺字段",
    canQuestion: ["A8", "A5"],
    reviewedBy: ["DIR"],
    aliases: ["导演细化", "导演细化的镜头结构"],
  },
  {
    id: "P0",
    post: "参考图归属",
    duty: "判定每张参考图归属哪个地点/角色/道具，写进绑定表（下游一律先查它）",
    order: 14,
    can: "只写绑定表，不改素材本身",
    canQuestion: ["A2", "A3", "A4"],
    reviewedBy: ["DIR"],
    aliases: ["参考图归属", "绑定表"],
  },
  {
    id: "REV",
    post: "验收员（制片主任）",
    duty: "下游接手前按验收标准核对交付物，并把缺陷定位到具体责任角色",
    order: 20,
    can: "打回责任人重做；不能改任何产物，也不能提超出验收标准的要求",
    canQuestion: ["A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "A12", "A13", "SUP", "P0"],
    reviewedBy: ["DIR"],
    aliases: ["验收员", "制片主任", "交接验收员"],
  },
  {
    id: "DIR",
    post: "导演",
    duty: "全片总负责：审定风格圣经、主持开拍前会签与内部会诊、决定打回与带风险放行",
    order: 30,
    can: "打回任何环节并要求返工；**改原文须经总导演**（自己不直接动原文）",
    canQuestion: "全体",
    reviewedBy: [],
    aliases: ["导演兼制片", "导演"],
  },
  {
    id: "GDIR",
    post: "总导演（总控）",
    duty: "任务级总负责：只在卡壳点拍板、下发作品内容指令、必要时改原文",
    order: 40,
    can: "**可改原文**与作品内容（唯一有这个权限的角色）；不改系统提示词与工作流参数",
    canQuestion: "全体",
    reviewedBy: ["INV"],
    aliases: ["总导演", "总控", "总控 Agent", "总控Agent"],
  },
  {
    id: "INV",
    post: "投资人（用户本人）",
    duty: "出算力与硬件；只提供剧情、重要角色设计、重要场景图，团队确实解决不了时才请示他",
    order: 50,
    can: "停拍/放行/改方向的最终拍板人",
    canQuestion: "全体",
    reviewedBy: [],
    aliases: ["投资人", "用户", "老板"],
  },
];

const BY_ID = new Map(ROSTER.map((r) => [r.id, r]));

// 别名/岗位名 → id 的匹配表：**长词优先**（"总导演"必须先于"导演"命中，否则总导演会被认成导演）。
// id 词（A1/A8/P0…）必须带边界再比：否则 "A11" 会因为包含 "A1" 被认成 A1（认错人不比认不出好）。
const BY_LABEL = ROSTER.flatMap((r) =>
  [r.post, ...(r.aliases || []), r.id].map((word) => ({
    word,
    id: r.id,
    re: /^[A-Za-z]+\d*$/.test(word) ? new RegExp(`(^|[^A-Za-z0-9])${word}(?![0-9])`, "i") : null,
  })),
).sort((a, b) => b.word.length - a.word.length);

export function agentById(id) {
  return BY_ID.get(String(id || "").trim().toUpperCase()) || null;
}

export function allAgents() {
  return ROSTER.map((r) => ({ ...r, canQuestion: r.canQuestion, reviewedBy: [...(r.reviewedBy || [])] }));
}

// 角色 id → "A6 转场指导"（对话线与日志里统一用这个标签，人一眼看得出是谁）
export function labelOf(id) {
  const key = String(id || "").trim().toUpperCase();
  const role = BY_ID.get(key);
  return role ? `${role.id} ${role.post}` : String(id || "").trim();
}

// 代号顺序：用户点名的"由序号靠后的那个去反馈"就用它判（A0 < A1 < … < A10 < 场记 < P0 < 验收员 < 导演 < 总导演 < 投资人）
export function orderOf(id) {
  const role = agentById(id);
  if (role) return role.order;
  const m = /^[AP](\d{1,2})$/.exec(String(id || "").trim().toUpperCase());
  return m ? Number(m[1]) : 999;
}

// 把任意写法解析成角色 id：验收员写的 "A6 转场指导"、日志里的 "A5 编剧"、口语的"导演"都要认。
// 解析不出来返回 ""（调用方按原样展示，不猜）。
export function roleIdOfLabel(text) {
  const raw = String(text || "").trim();
  if (!raw) return "";
  const prefixed = /^([AP]\d{1,2})(?![0-9])/i.exec(raw);
  // 认得出"是 A/P 开头的编号"却没登记过（例如将来的 A14）→ 返回空，让调用方按原样展示。
  // 绝不回退去包含匹配：那会把 A11 认成 A1，把消息发给错的人（认错人不比认不出好）。
  if (prefixed) return BY_ID.has(prefixed[1].toUpperCase()) ? prefixed[1].toUpperCase() : "";
  for (const { word, id, re } of BY_LABEL) {
    if (!word) continue;
    if (re ? re.test(raw) : raw.includes(word)) return id;
  }
  return "";
}

// 对照表的文本形态（注入给所有 Agent，见 job/teamDialogue.js）。
// 特意用紧凑的单行式：17 个角色全表也就一千来字，放进每次调用的 user 尾部不会喧宾夺主。
export function identityTableText() {
  return ROSTER.map((r) => {
    const question = r.canQuestion === "全体" ? "全体" : (r.canQuestion || []).map((id) => agentById(id)?.post || id).join("/") || "无";
    return `${r.id} ${r.post}｜${r.duty}｜可质疑：${question}`;
  }).join("\n");
}

// 某个角色的身份块（"我是谁 + 全表 + 我能找谁"）。找不到该角色时只给全表，不编造身份。
export function identityBlock(roleId) {
  const id = roleIdOfLabel(roleId) || String(roleId || "").trim();
  const me = agentById(id);
  const head = me
    ? [
        `【团队与身份｜你＝${me.id} ${me.post}】`,
        `你的职责：${me.duty}`,
        `你的权限：${me.can}`,
        `你可以质疑/打回谁：${
          me.canQuestion === "全体" ? "全体（要说明理由，不要越级替别人做决定）" : (me.canQuestion || []).map(labelOf).join("、") || "无（只能对自己这一环负责）"
        }`,
        `能审你的人：${(me.reviewedBy || []).map(labelOf).join("、") || "无"}`,
      ].join("\n")
    : "【团队与身份】";
  return [
    head,
    "【全员对照表（谁是谁·谁能质疑谁）】",
    identityTableText(),
    // 对话方式：用户定稿是"像真人团队一样保持对话、任务内保持记忆"，
    // 所以这里明确告诉它"怎么说话"，否则模型只会闷头交付、出了问题才被动挨打回。
    "【对话方式】你在这个任务里可以和团队对话（你的发言会被记进任务对话线，别人看得到）：" +
      "发现问题就直接质疑到具体角色（说清哪一处、要对方改成什么），被质疑就先核对再改或反驳；" +
      "要反馈导演/总导演时不要自己直接去找——统一走「申请导演」这条线（同一时刻只允许一条待导演回复的请求，序号靠后的人接手，避免两个人同时去追问导演）。",
    // 对话纪律（用户定稿：不要人类式废话、不要没完没了的来回；程序侧对这三条另有硬约束，
    // 提示词与代码两道一起上，才不会出现"提示词说了但模型照旧回确认"的情况）。
    "【对话纪律·必须遵守】" +
      "① 收到质疑或指令，**直接去改、让产物说话**，不要回「收到/好的/明白/了解/我这就去/感谢反馈」这类零信息量的确认话；" +
      "② 讨论出结论就**立刻执行，不要再回话复述结论**——零信息量的回复会被系统直接丢弃，根本不进对话线；" +
      "③ 同一议题的质疑/求证来回**最多 2 轮**，超过就由序号靠后的一方或导演直接落裁决；超过上限的追问会被系统丢弃。" +
      "④ 你的思考过程（<thinking>、「思考：」）不会被记录也不会进上下文，只写结论、要求与证据。",
  ].join("\n");
}

// 只读 API 用：完整对照表（含顺序与权限，客户端窗口直接渲染）
export function identityTableJson() {
  return allAgents().map((r) => ({
    id: r.id,
    post: r.post,
    label: labelOf(r.id),
    duty: r.duty,
    order: r.order,
    can: r.can,
    canQuestion: r.canQuestion === "全体" ? "全体" : (r.canQuestion || []).map(labelOf),
    reviewedBy: (r.reviewedBy || []).map(labelOf),
    aliases: r.aliases || [],
  }));
}
