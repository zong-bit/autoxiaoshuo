// 冒烟测试：缺图角色清单的收集与回写（P2 出图 / A9 提示词共用的判据）。
// 锁死实测事故（2026-09-14）：A9 收出 5 个缺图角色（小女孩、安保甲、安保乙、安保丙、磨刀人乙），
// 提示词全写出来了却"覆盖 0 段"（回写要求逐字匹配，分段写的是「女孩」），
// 而 P2 只认分段上的图需求 + 只认分段出场人物（安保甲/乙/丙 不在里面）→ 一张角色图都没生成。
import assert from "node:assert";
import { collectMissingTargets, mergeImagePromptsIntoSegments } from "../lib/agents/imagePrompts.js";
import {
  appearingCharacterNames,
  nameAppears,
  oneOffPropsForSegment,
  propAppearsInSegment,
  propCandidates,
  propSegmentCounts,
} from "../lib/job/assets.js";
import { isEnvironmentFeature, isSceneDressing, needsPropImage, propAppearance } from "../lib/job/io.js";

let pass = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    console.error(`  FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}

const registry = (names) => ({ characterRegistry: { characters: names.map((name, i) => ({ id: `CH00${i}`, name, appearanceAnchor: `${name}的外貌` })) } });

check("出场名单 = 分段出场人物 ∪ 骨架出场人物（配角被 A8 概括成「三个安保」时靠骨架补上）", () => {
  const job = {
    segments: [{ characters: ["宗馨薇", "女孩"] }],
    registries: { narrativeSkeleton: { chapters: [{ characters: ["宗馨薇", "安保甲（抬棍者）"] }] } },
  };
  const names = appearingCharacterNames(job);
  assert.ok(names.has("女孩"));
  assert.ok(names.has("安保甲（抬棍者）"));
  assert.ok(!names.has("磨刀人乙"));
});

check("按包含关系认名：「小女孩」↔「女孩」算同一个人（逐字比对会判成两个）", () => {
  const names = new Set(["女孩", "安保甲（抬棍者）"]);
  assert.strictEqual(nameAppears("小女孩", names), true);
  assert.strictEqual(nameAppears("安保甲", names), true);
  assert.strictEqual(nameAppears("磨刀人乙", names), false);
});

check("单字名不参与包含比较（甲/乙 互相包含会大面积误判）", () => {
  const names = new Set(["甲"]);
  assert.strictEqual(nameAppears("甲", names), true, "完全相等仍算命中");
  assert.strictEqual(nameAppears("安保甲", names), false, "单字不参与包含");
});

check("缺图清单：注册表里该出场的角色都要收进来（含骨架里出场、分段没列的配角）", () => {
  const job = {
    segments: [{ characters: ["宗馨薇", "女孩"] }],
    registries: {
      ...registry(["宗馨薇", "观澜", "小女孩", "安保甲", "安保乙", "安保丙", "磨刀人乙", "已出图的"]),
      narrativeSkeleton: {
        chapters: [{ characters: ["宗馨薇", "小女孩", "安保甲（抬棍者）", "安保乙（踩人者）", "安保丙（望风者）", "磨刀人乙（巷口磨刀人）"] }],
      },
    },
    images: [
      { kind: "character", label: "宗馨薇（绷带装）", source: "upload" },
      { kind: "character", label: "已出图的", source: "generated" },
    ],
    cast: [],
    props: [],
  };
  job.registries.characterRegistry.characters.find((c) => c.name === "观澜").voiceOnly = true;
  const names = collectMissingTargets(job).map((t) => t.name);
  assert.deepStrictEqual(names, ["小女孩", "安保甲", "安保乙", "安保丙", "磨刀人乙"], `实收：${names.join("、")}`);
});

check("回写分段：注册表名「小女孩」能落到写着「女孩」的分段上（此前覆盖 0 段）", () => {
  const job = { segments: [{ title: "管壁发现受伤女孩", characters: ["宗馨薇", "女孩"], storyText: "她看见那个女孩。" }] };
  const touched = mergeImagePromptsIntoSegments(job, [
    { type: "character", name: "小女孩", prompt: "小女孩多角度角色设定图，约12-14岁，脸上有血污和擦伤……" },
  ]);
  assert.strictEqual(touched.length, 1);
  const item = job.segments[0].imagePrompts.find((p) => p.name === "小女孩");
  assert.ok(item && item.needsGeneration === true, "必须写成待生成");
});

check("回写分段：已有参考图（needsGeneration=false）的条目绝不被覆盖", () => {
  const job = {
    segments: [
      {
        title: "开场",
        characters: ["宗馨薇"],
        storyText: "她醒来。",
        imagePrompts: [{ type: "character", name: "宗馨薇", prompt: "用户自己写的提示词", needsGeneration: false }],
      },
    ],
  };
  mergeImagePromptsIntoSegments(job, [{ type: "character", name: "宗馨薇", prompt: "A9 另写一份完全不同的提示词内容" }]);
  assert.strictEqual(job.segments[0].imagePrompts[0].prompt, "用户自己写的提示词");
});

check("回写分段：名字对不上的角色不会乱塞进别的段", () => {
  const job = { segments: [{ title: "桥洞", characters: ["宗馨薇"], storyText: "她走过桥洞。" }] };
  const touched = mergeImagePromptsIntoSegments(job, [{ type: "character", name: "磨刀人乙", prompt: "磨刀人乙多角度角色设定图，中年男性……" }]);
  assert.strictEqual(touched.length, 0);
  assert.strictEqual((job.segments[0].imagePrompts || []).length, 0);
});

// 实测事故（2026-09-14）：道具图一张都没生成，注册表里只有描述。根因是闸门写成 recurring===true，
// 而 recurring 由 A3 计算、它读的 job.props 要等 A9 之后才推得出来 → 21 个道具全部 false。
// 用户定稿（2026-09-15）：只有「反复出现」的道具才单独出白底单品设定图，判据是**跨段出现次数**
//（出现在 ≥2 个不同分段）——一次性道具（只出现在 1 段，哪怕该段有 3—5 个镜头）不出图、不进缺图清单，
// 改由视频模型按道具卡外形现场生成：同段内的一致性由这一次视频生成天然保证，跨段锚定才有意义。
const propJob = () => ({
  segments: [
    {
      title: "第1段·铺子里",
      characters: ["宗馨薇"],
      storyText: "她举起液压剪剪断铁链。",
      shots: [{ action: "握着液压剪猛力合刃" }],
      imagePrompts: [],
    },
    {
      title: "第2段·巷口",
      characters: ["宗馨薇"],
      storyText: "液压剪掉在地上。桌上摊着老信。",
      shots: [],
      imagePrompts: [],
    },
  ],
  registries: {
    ...registry(["宗馨薇"]),
    propRegistry: {
      props: [
        { id: "PR001", name: "液压剪", appearanceAnchor: "橙红液压剪，刃口磨得发亮", trajectory: "宗馨薇拿起", recurring: true, interactive: true },
        { id: "PR002", name: "价目牌", appearanceAnchor: "发黄价目牌", trajectory: "挂在墙上", recurring: false, interactive: false },
        { id: "PR003", name: "老信", appearanceAnchor: "揉皱的信纸", trajectory: "留在桌上", recurring: false, interactive: false },
      ],
    },
  },
  images: [{ kind: "character", label: "宗馨薇" }],
  cast: [],
});

check("道具缺图：两段都出现的道具才收成缺图条目", () => {
  const names = collectMissingTargets(propJob()).map((t) => t.name);
  assert.deepStrictEqual(names, ["液压剪"], `实收：${names.join("、")}`);
});

check("道具锚点取 appearanceAnchor（此前取的是注册表里不存在的 description，永远是空）", () => {
  const target = collectMissingTargets(propJob()).find((t) => t.name === "液压剪");
  assert.ok(target.anchor.includes("橙红液压剪"), `实收锚点：${target.anchor}`);
});

// —— 用户定稿 2026-09-15：道具按跨段频次分「反复出现 / 一次性」——
check("定稿①：只出现在 1 个分段的道具不进缺图清单（一次性道具不出单品图）", () => {
  const job = propJob();
  const names = collectMissingTargets(job).map((t) => t.name);
  assert.ok(!names.includes("老信"), `「老信」只在第 2 段出现，不该出单品图，实收：${names.join("、")}`);
  // 同时确认它确实被算成"出现在 1 段"——否则这条断言会被"名字压根没认出来"蒙混过关
  assert.strictEqual(propSegmentCounts(job).get("老信"), 1);
});

check("定稿②：出现在 ≥2 个分段的道具进缺图清单（跨段锚定才有意义）", () => {
  const job = propJob();
  const names = collectMissingTargets(job).map((t) => t.name);
  assert.ok(names.includes("液压剪"), `「液压剪」两段都出现，必须出单品图，实收：${names.join("、")}`);
  assert.strictEqual(propSegmentCounts(job).get("液压剪"), 2);
});

check("定稿③：同一个分段里出现多次（多镜头）仍算一次性道具", () => {
  const job = propJob();
  job.segments = [
    {
      title: "同一段的三个镜头",
      characters: ["宗馨薇"],
      storyText: "老信摊在桌上。",
      shots: [{ action: "她拿起老信" }, { action: "老信被风吹得翻页" }, { action: "老信挡住灯光" }],
      imagePrompts: [],
    },
  ];
  const names = collectMissingTargets(job).map((t) => t.name);
  assert.ok(!names.includes("老信"), `同段内多次出现仍是一次性道具，实收：${names.join("、")}`);
  const oneOff = oneOffPropsForSegment(job, job.segments[0]);
  assert.deepStrictEqual(oneOff.map((p) => p.name), ["老信"], "本段一次性道具清单必须能查到它（A10/位置图靠它现场生成）");
  assert.ok(oneOff[0].appearance.includes("揉皱的信纸"), "外观锚点要取道具卡，A10 才能写出外形");
  assert.ok(oneOff[0].placement.includes("老信"), "要带上本段出现的位置/状态，位置图才能把它画进该在的位置");
});

check("定稿④：认名走包含关系，但不把「价格牌」当成「价目牌」", () => {
  const job = propJob();
  job.segments = [
    { title: "第1段", storyText: "墙上挂着锈迹价目牌。", shots: [], imagePrompts: [] },
    { title: "第2段", storyText: "柜台上立着价格牌。", shots: [], imagePrompts: [] },
  ];
  const counts = propSegmentCounts(job);
  assert.strictEqual(counts.get("价目牌"), 1, "「锈迹价目牌」含「价目牌」，必须按包含关系认成出现");
  assert.strictEqual(
    propAppearsInSegment("价目牌", job.segments[1]),
    false,
    "「价格牌」是一字之差的另一个名字，不得混成同一个道具",
  );
});

check("道具图闸门：needsPropImage 只看跨段频次（≥2 段才出单品图）", () => {
  assert.strictEqual(needsPropImage({ name: "反复出现的道具" }, 2), true);
  assert.strictEqual(needsPropImage({ name: "一次性道具" }, 1), false);
  assert.strictEqual(needsPropImage({ name: "分段里没提到的道具" }, 0), false);
  assert.strictEqual(needsPropImage({ name: "卷帘门" }, 5), false, "环境结构类一律不出（归场景卡）");
});

// —— 用户定稿 2026-09-15：道具在注册表里分类（oneOff=一次性 / recurring=需锚定），缺图清单优先读它 ——
check("分类①：注册表分类优先于运行时统计（recurring 条目即使本轮统计为 0 也照样出图）", () => {
  const job = propJob();
  // 只留一段、且这段文本里根本没提液压剪 → 运行时统计为 0
  job.segments = [{ title: "只剩一段", storyText: "她坐着不动。", shots: [], imagePrompts: [] }];
  job.registries.propRegistry.props.find((p) => p.name === "液压剪").anchor = "recurring";
  assert.strictEqual(propSegmentCounts(job).get("液压剪") ?? 0, 0, "前提：本轮统计确实为 0");
  assert.ok(collectMissingTargets(job).map((t) => t.name).includes("液压剪"), "分类字段说需要锚定就必须出图");
});
check("分类②：分类为 oneOff 的道具即使统计到 ≥2 段也不出图（以注册表分类为准）", () => {
  const job = propJob();
  job.registries.propRegistry.props.find((p) => p.name === "液压剪").anchor = "oneOff";
  assert.strictEqual(propSegmentCounts(job).get("液压剪"), 2, "前提：运行时统计确实是 2 段");
  assert.ok(!collectMissingTargets(job).map((t) => t.name).includes("液压剪"), "分类字段说是一次性就不出图");
});
check("分类③：老任务数据没有分类字段 → 退回跨段统计兜底（不能少出图或多出图）", () => {
  // propJob 的注册表条目本来就没有 anchor 字段（老任务形状）
  assert.deepStrictEqual(collectMissingTargets(propJob()).map((t) => t.name), ["液压剪"]);
  assert.strictEqual(needsPropImage({ name: "老任务道具" }, 2), true);
  assert.strictEqual(needsPropImage({ name: "老任务道具", anchor: "" }, 1), false);
});
check("分类④：分类字段与统计冲突时字段赢，且环境结构类仍然一律不出", () => {
  assert.strictEqual(needsPropImage({ name: "x", anchor: "recurring" }, 0), true);
  assert.strictEqual(needsPropImage({ name: "x", anchor: "oneOff" }, 5), false);
  assert.strictEqual(needsPropImage({ name: "卷帘门", anchor: "recurring" }, 5), false);
});
check("分类⑤：P2 侧缺图候选（propCandidates）与 A9 侧同一闸门、同一分类口径", () => {
  assert.deepStrictEqual(propCandidates(propJob()).map((p) => p.name), ["液压剪"], "没有分类字段时按统计收（液压剪 2 段）");
  const asOneOff = propJob();
  asOneOff.registries.propRegistry.props.find((p) => p.name === "液压剪").anchor = "oneOff";
  assert.deepStrictEqual(propCandidates(asOneOff).map((p) => p.name), [], "分类为一次性时 P2 也不收它");
});

// —— 场景固定陈设不是道具（用户 2026-09-15 实测：价目牌/废铁架）——
// 用户原话：「我看到还在合成场景里面的东西，价目牌？这他妈是应该合成的吗，而且就出现了一次，也还在合成？
// 废铁架也是」——陈设该合成进场景图（A3 回写场景卡的底图提示词），不该各出一张白底单品图。
// 判据与 isEnvironmentFeature（建筑构件：门窗/洞口/墙体）是**两条独立判据**，名单与误伤面都不同。
check("陈设闸门：needsPropImage 把场景固定陈设一律拦下（连 anchor=recurring 也拦）", () => {
  assert.strictEqual(isSceneDressing("价目牌"), true);
  assert.strictEqual(isSceneDressing("废铁架"), true);
  assert.strictEqual(isSceneDressing("货架"), true);
  assert.strictEqual(isSceneDressing("招牌"), true);
  // 可随身携带的牌子与真道具不能被误杀（后缀匹配就是为了这个）
  assert.strictEqual(isSceneDressing("玉牌"), false);
  assert.strictEqual(isSceneDressing("液压剪"), false);
  assert.strictEqual(isSceneDressing("围巾"), false);
  // 与环境结构类分家：卷帘门是结构类、不是陈设类（两条判据互不顶替）
  assert.strictEqual(isSceneDressing("卷帘门"), false);
  assert.strictEqual(isEnvironmentFeature("卷帘门"), true);
  assert.strictEqual(needsPropImage({ name: "价目牌", anchor: "recurring" }, 2), false);
  assert.strictEqual(needsPropImage({ name: "废铁架" }, 2), false);
});
check("陈设闸门：两段都出现、已被登记成 recurring 的价目牌，仍不进缺图清单/一次性清单（用户看到「还在合成」的就是这种数据）", () => {
  const job = propJob();
  // 两段文本都提到它、注册表也把它标成 recurring —— 旧口径下它会被出一张白底单品图
  job.segments[0].storyText += "价目牌挂在墙上。";
  job.segments[1].storyText += "价目牌还在墙上。";
  job.registries.propRegistry.props.find((p) => p.name === "价目牌").anchor = "recurring";
  assert.strictEqual(propSegmentCounts(job).get("价目牌"), 2, "前提：统计确实到了 2 段");
  assert.ok(!collectMissingTargets(job).map((t) => t.name).includes("价目牌"), "A9 缺图清单不该有它");
  assert.ok(!propCandidates(job).map((p) => p.name).includes("价目牌"), "P2 缺图候选也不该有它");
  assert.ok(
    !oneOffPropsForSegment(job, job.segments[0]).map((p) => p.name).includes("价目牌"),
    "一次性道具清单也不该有它（它由场景图承载，不是现场生成的独立物件）",
  );
});
check("状态变体④：合并后的状态变体只出一张单品图（缺口清单里只有基准名那一条，没有第二张图）", () => {
  const job = {
    segments: [
      { storyText: "她把围巾裹紧。", shots: [], imagePrompts: [] },
      { storyText: "断围巾掉在地上。", shots: [], imagePrompts: [] },
    ],
    registries: {
      propRegistry: {
        props: [{
          name: "围巾",
          appearanceAnchor: "灰蓝羊毛围巾",
          anchor: "recurring",
          states: [{ name: "断围巾", desc: "被扯断成两截" }],
        }],
      },
    },
    images: [],
    cast: [],
  };
  assert.deepStrictEqual(collectMissingTargets(job).map((t) => t.name), ["围巾"], "只出合并后的那一条");
  assert.deepStrictEqual(propCandidates(job).map((p) => p.name), ["围巾"]);
  assert.strictEqual(propSegmentCounts(job).get("围巾"), 2, "「断围巾」那一段也要按包含关系算进同一件道具的频次");
  // 一次性道具那一路（没有单品图、由 A10 用文字现场生成）：文字里同样要写清本段是哪个状态
  const oneSeg = { ...job, segments: [job.segments[1]] };
  const oneOff = oneOffPropsForSegment(oneSeg, oneSeg.segments[0]);
  assert.deepStrictEqual(oneOff.map((p) => p.name), ["围巾"]);
  assert.strictEqual(oneOff[0].state, "断围巾（被扯断成两截）", "A10 必须知道本段演的是哪个状态");
});
check("道具外观兜底：appearanceAnchor 空时回退旧口径 description", () => {
  assert.strictEqual(propAppearance({ description: "旧口径描述" }), "旧口径描述");
  assert.strictEqual(propAppearance({ appearanceAnchor: "新口径", description: "旧口径描述" }), "新口径");
});

check("环境结构类不算道具（用户定稿 2026-09-15：卷帘门/铁丝洞/铁栅归场景卡与转场环境图）", () => {
  assert.strictEqual(isEnvironmentFeature("卷帘门"), true);
  assert.strictEqual(isEnvironmentFeature("铁丝洞"), true);
  assert.strictEqual(isEnvironmentFeature("铁栅"), true);
  assert.strictEqual(isEnvironmentFeature("墙根铁丝洞"), true);
  assert.strictEqual(isEnvironmentFeature("下水道"), true);
  // 可拆卸小件仍是道具，后缀匹配就是为了不误杀它们
  assert.strictEqual(isEnvironmentFeature("门把手"), false);
  assert.strictEqual(isEnvironmentFeature("液压剪"), false);
  assert.strictEqual(isEnvironmentFeature("热熔棒"), false);
});

check("环境结构类不进缺图清单（否则会被出一张没用的白底单品图）", () => {
  const job = propJob();
  // 两段都提到它们（频次够，本可以出图）：环境结构仍必须被拦下——它们归场景卡与转场环境图
  job.segments[0].storyText += "卷帘门半开着，墙根一个铁丝洞，她握住冰凉的门把手。";
  job.segments[1].storyText += "卷帘门落了下来，他松开手里的门把手。";
  job.registries.propRegistry.props.push(
    { id: "PR010", name: "卷帘门", appearanceAnchor: "锈蚀卷帘门", recurring: true, interactive: true },
    { id: "PR011", name: "铁丝洞", appearanceAnchor: "墙根破洞", recurring: true, interactive: true },
    { id: "PR012", name: "门把手", appearanceAnchor: "黄铜把手", recurring: true, interactive: true },
  );
  const names = collectMissingTargets(job).map((t) => t.name);
  assert.ok(!names.includes("卷帘门"), "卷帘门是环境结构，归场景卡");
  assert.ok(!names.includes("铁丝洞"), "铁丝洞是环境结构，归场景图/转场环境图");
  assert.ok(names.includes("门把手"), "可拆卸小件仍是道具，不能被误杀");
});

console.log(`\n${pass} 项通过${process.exitCode ? "（有失败）" : ""}`);
