// 期6 冒烟测试：A2 角色注册 + A3 道具注册（纯函数，不调模型）
import assert from "node:assert";
import { collectCharacterNames, attachProgrammaticFields, mergeCharacterEntries, normCharName, buildNameAliasIndex, buildVariantIndex, isNameCovered, voiceOnlyStub, validateCharacters } from "../lib/agents/characters.js";
import { __testables as propsT, displayOnlyNote } from "../lib/agents/props.js";
import { mergeImagePromptsIntoSegments } from "../lib/agents/imagePrompts.js";
import { normalizeRegistryPatches, resolveRegistryKind } from "../lib/agentRegistryPatch.js";
import { resolveSpeakerName } from "../lib/job/dialogue.js";
import { assetAlreadyExists } from "../lib/job/io.js";
import { normalizeRegistry } from "../lib/registries/schema.js";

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

const job = {
  registries: {
    narrativeSkeleton: {
      chapters: [
        { location: "客厅", characters: ["甲", "乙"], props: ["玉佩"] },
        { location: "街道", characters: ["乙", "丙"], props: ["玉佩", "雨伞"] },
      ],
    },
  },
  cast: [{ name: "丁", gender: "男", appearance: "光头壮汉" }],
  props: [{ name: "玉佩", description: "青白玉", recurring: true, segmentCount: 2 }],
  images: [
    { id: "img1", kind: "character", label: "甲" },
    { id: "img2", kind: "prop", label: "玉佩" },
  ],
};

// —— 名字收集：骨架 ∪ cast，按序去重 ——
check("角色名=骨架∪cast按序去重", () => {
  assert.deepStrictEqual(collectCharacterNames(job), ["甲", "乙", "丙", "丁"]);
});
check("道具名=骨架∪job.props", () => {
  assert.deepStrictEqual(propsT.collectPropNames(job), ["玉佩", "雨伞"]);
});

// —— 程序化字段：声线精确/唯一前缀匹配 + 参考图 label 对齐 ——
const audioList = [
  { id: "a1", label: "甲" },
  { id: "a2", label: "乙-低沉" },
];
check("精确匹配绑音色", () => {
  const out = attachProgrammaticFields({ name: "甲" }, { audioList, images: job.images });
  assert.strictEqual(out.voiceAssetId, "a1");
  assert.deepStrictEqual(out.referenceImageIds, ["img1"]);
});
check("唯一前缀匹配绑音色", () => {
  const out = attachProgrammaticFields({ name: "乙" }, { audioList, images: [] });
  assert.strictEqual(out.voiceAssetId, "a2");
});
check("无匹配留空", () => {
  const out = attachProgrammaticFields({ name: "丙" }, { audioList, images: [] });
  assert.strictEqual(out.voiceAssetId, "");
});
// 参考图绑定与缺图判据必须**同一份判据**（用户 2026-09-16 定稿）。
// 实测事故：缺图判据认包含关系（「宗馨薇（绷带装）」算"已有图"→ 不再生成），绑定却认逐字相等
// （绑不进注册表）→ 用户上传的那张参考图全片 23 段一段都没用上（"参考图选择可不太对吧"）。
// 两处从此共用 io.js 的 characterImageMatchesLabel，这两条断言把"两边同时认"锁死。
check("参考图绑定认包含关系：服装后缀不影响绑定（「宗馨薇（绷带装）」绑得上「宗馨薇」）", () => {
  const images = [
    { id: "costume", kind: "character", label: "宗馨薇（绷带装）" },
    { id: "other", kind: "character", label: "路人甲" },
  ];
  const out = attachProgrammaticFields({ name: "宗馨薇" }, { audioList: [], images });
  assert.deepStrictEqual(out.referenceImageIds, ["costume"]);
  // 同一条判据下"他已经有图了"，两处结论必须一致（否则就是这次的事故形态）
  assert.strictEqual(assetAlreadyExists({ type: "character", name: "宗馨薇" }, images), true);
});
check("参考图绑定不串人：同前缀的不同角色（磨刀人甲/磨刀人乙）互不认领", () => {
  const images = [{ id: "knife1", kind: "character", label: "磨刀人甲" }];
  const out = attachProgrammaticFields({ name: "磨刀人乙" }, { audioList: [], images });
  assert.deepStrictEqual(out.referenceImageIds, []);
});

// —— 合并：人工确认保留、新设计覆盖未确认、cast 兜底外貌 ——
const existing = normalizeRegistry("characterRegistry", {
  characters: [
    { id: "CH001", name: "甲", appearanceAnchor: "人工写的外貌", wardrobe: "人工服装", humanConfirmed: true },
    { id: "CH002", name: "乙", appearanceAnchor: "", wardrobe: "", humanConfirmed: false },
  ],
});
const existingByName = new Map(existing.characters.map((c) => [c.name, c]));
const designed = [
  { name: "乙", appearanceAnchor: "年轻女性，马尾", wardrobe: "风衣", build: "瘦" },
  { name: "丙", appearanceAnchor: "老人", wardrobe: "长衫", build: "" },
  { name: "丁", appearanceAnchor: "光头壮汉", wardrobe: "背心", build: "男 / 40" },
];
const castMap = new Map([["丁", { name: "丁", gender: "男", age: "40", appearance: "光头壮汉" }]]);
const merged = mergeCharacterEntries(["甲", "乙", "丙", "丁"], existingByName, designed, {
  audioList, images: job.images, cast: castMap,
});
check("人工确认条目不被覆盖", () => {
  assert.strictEqual(merged[0].appearanceAnchor, "人工写的外貌");
  assert.strictEqual(merged[0].humanConfirmed, true);
});
check("未确认条目采用新设计", () => {
  assert.strictEqual(merged[1].appearanceAnchor, "年轻女性，马尾");
});
check("id 稳定不重排", () => {
  assert.strictEqual(merged[0].id, "CH001");
  assert.strictEqual(merged[1].id, "CH002");
});
check("程序化音色/参考图注入", () => {
  assert.strictEqual(merged[0].voiceAssetId, "a1");
  assert.deepStrictEqual(merged[0].referenceImageIds, ["img1"]);
});
check("cast 兜底：无设计无旧值时取角色表外貌/年龄", () => {
  const m2 = mergeCharacterEntries(["丁"], new Map(), [], { audioList: [], images: [], cast: castMap });
  assert.strictEqual(m2[0].appearanceAnchor, "光头壮汉");
  // 性别/年龄/身高已独立成 age/height 字段（照抄用户角色表写法），不再拼进 build 字符串；
  // build 只保留 LLM 写的体态描述，所以这里应为空。原断言 "男 / 40" 是旧契约，已过期。
  assert.strictEqual(m2[0].age, "40");
  assert.strictEqual(m2[0].build, "");
});

// —— 道具合并 ——
const existingProps = normalizeRegistry("propRegistry", {
  props: [{ id: "PR001", name: "玉佩", appearanceAnchor: "人工锚点", trajectory: "", humanConfirmed: true }],
});
const propsByName = new Map(existingProps.props.map((p) => [p.name, p]));
const designedProps = [{ name: "雨伞", appearanceAnchor: "黑长柄伞", trajectory: "门口→手中" }];
const mergedProps = propsT.mergePropEntries(["玉佩", "雨伞"], propsByName, designedProps, {
  images: job.images, jobProps: new Map([["玉佩", job.props[0]]]),
});
check("道具人工条目保留", () => {
  assert.strictEqual(mergedProps[0].appearanceAnchor, "人工锚点");
});
check("道具参考图+recurring 程序化注入", () => {
  assert.deepStrictEqual(mergedProps[0].referenceImageIds, ["img2"]);
  assert.strictEqual(mergedProps[0].recurring, true);
});
check("新道具入表", () => {
  assert.strictEqual(mergedProps[1].appearanceAnchor, "黑长柄伞");
});
check("schema 归一化保留 recurring", () => {
  const n = normalizeRegistry("propRegistry", { props: [{ name: "x", recurring: true }, { name: "y" }] });
  assert.strictEqual(n.props[0].recurring, true);
  assert.strictEqual(n.props[1].recurring, false);
});
// —— 道具分类（用户定稿 2026-09-15：「一次性道具和多次需要锚定的道具，在注册表里面」）——
// 判定入口就是 A3 的 mergePropEntries：判据直接复用 propSegmentCounts（跨**不同分段**认名计数），
// 不另写一套统计 —— 两端口径一分叉，"该出图的没出图/不该出图的出了图"就会重演（实测过一次道具图全没出）。
check("道具分类：出现在 ≥2 个分段 → recurring（需锚定）；只出现在 1 段 → oneOff（一次性）", () => {
  const classifyJob = {
    segments: [
      { storyText: "她举起玉佩。", shots: [], imagePrompts: [] },
      { storyText: "玉佩掉在地上。", shots: [], imagePrompts: [] },
      { storyText: "门口靠着一把雨伞。", shots: [], imagePrompts: [] },
    ],
    images: [],
  };
  const merged = propsT.mergePropEntries(["玉佩", "雨伞"], new Map(), [], { images: [], jobProps: new Map(), job: classifyJob });
  assert.deepStrictEqual(merged.map((p) => [p.name, p.anchor]), [["玉佩", "recurring"], ["雨伞", "oneOff"]]);
  // 旧字段 recurring 与分类同源：同一条目上两个字段自相矛盾会让人无从判断（尾帧道具核对/面板仍在读 recurring）
  assert.deepStrictEqual(merged.map((p) => p.recurring), [true, false]);
});
check("道具分类：落盘后仍在（schema 保留 anchor；未分类的老数据留空 → 下游按统计兜底）", () => {
  const n = normalizeRegistry("propRegistry", {
    props: [
      { name: "液压剪", appearanceAnchor: "a", anchor: "recurring" },
      { name: "老信", appearanceAnchor: "b", anchor: "oneOff" },
      { name: "旧任务道具", appearanceAnchor: "c", recurring: true },
      { name: "缺失字段道具", appearanceAnchor: "d", anchor: "随便什么" },
    ],
  });
  assert.deepStrictEqual(n.props.map((p) => p.anchor), ["recurring", "oneOff", "", ""]);
  assert.deepStrictEqual(n.props.map((p) => p.recurring), [true, false, true, false]);
});
check("道具分类：分类与旧 recurring 冲突时以分类为准（同一条目不得自相矛盾）", () => {
  const n = normalizeRegistry("propRegistry", { props: [{ name: "x", anchor: "oneOff", recurring: true }] });
  assert.strictEqual(n.props[0].recurring, false);
});
check("道具校验缺名报错", () => {
  const bad = propsT.validateProps({ props: [{ name: "玉佩", appearanceAnchor: "a" }] }, ["玉佩", "雨伞"]);
  assert.strictEqual(bad.ok, false);
});

// —— 角色身份按「名字 + 别名」认（实测：A2 连续两轮 `缺少角色设计：观澜` 把阶段卡死）——
// 场景：观澜 / 沈观澜 / 那声音 / 神秘声音 是同一个角色；骨架写「观澜」、模型可能写成「沈观澜」。
const aliasJob = {
  cast: [
    { name: "观澜", aliases: ["自称沈观澜"], voiceOnly: true, gender: "男", age: "无生理年龄", voice: "青年男声，偏低，懒洋洋" },
    { name: "宗馨薇", aliases: ["馨薇"] },
  ],
};
check("别名：去掉括号补充后同名（「观澜（画外音）」＝「观澜」）", () => {
  assert.strictEqual(normCharName("观澜（画外音）"), "观澜");
  assert.strictEqual(normCharName("观澜（自称沈观澜）"), "观澜");
});
const aliasIdx = buildNameAliasIndex(aliasJob);
check("别名：cast 里声明的别名折到正名", () => assert.strictEqual(aliasIdx.get("自称沈观澜"), "观澜"));
check("别名：带「自称/化名」前缀的去前缀后也折到正名", () => assert.strictEqual(aliasIdx.get("沈观澜"), "观澜"));
check("别名：正名本身不被当成别名（否则「馨薇」这种合法别名会把正名吞掉）", () => {
  assert.strictEqual(aliasIdx.has("观澜"), false);
  assert.strictEqual(aliasIdx.has("宗馨薇"), false);
  // 而合法别名「馨薇」应当仍映射到正名
  assert.strictEqual(aliasIdx.get("馨薇"), "宗馨薇");
});
check("覆盖判定：模型把「观澜」写成「沈观澜」也算覆盖（不再死循环）", () =>
  assert.strictEqual(isNameCovered("观澜", [{ name: "沈观澜" }], aliasIdx), true));
check("覆盖判定：模型在 aliases 里声明了别名也算覆盖", () =>
  assert.strictEqual(isNameCovered("观澜", [{ name: "那个声音", aliases: ["观澜"] }], aliasIdx), true));
check("覆盖判定：真的没给 → 判为缺（不放松）", () =>
  assert.strictEqual(isNameCovered("观澜", [{ name: "小女孩" }], aliasIdx), false));
check("覆盖判定：另一个人不会被误判成覆盖", () =>
  assert.strictEqual(
    isNameCovered("磨刀人甲", [{ name: "磨刀人乙" }], buildNameAliasIndex({
      cast: [{ name: "磨刀人甲", aliases: [] }, { name: "磨刀人乙", aliases: [] }],
    })),
    false,
  ));

// —— 名字变体归并（实测事故：注册表出现 CH001 宗馨薇 + CH004 馨薇、CH005 小女孩 + CH011 女孩）——
const variantJob = {
  cast: [{ name: "宗馨薇" }, { name: "小女孩" }, { name: "观澜", aliases: ["自称沈观澜"], voiceOnly: true }],
  registries: { narrativeSkeleton: { chapters: [{ location: "雾港街道", characters: ["宗馨薇", "馨薇", "小女孩"] }] } },
  segments: [{ scene: "雾港街道", characters: ["女孩", "宗馨薇"] }],
};
check("名字变体：骨架写「馨薇」、分段写「女孩」都折回角色表正名，同一角色不再注册两条", () => {
  const names = collectCharacterNames(variantJob);
  assert.ok(names.includes("宗馨薇"), `应含正名宗馨薇，实际：${names.join("、")}`);
  assert.ok(names.includes("小女孩"), `应含正名小女孩，实际：${names.join("、")}`);
  assert.ok(!names.includes("馨薇"), "「馨薇」应折回「宗馨薇」");
  assert.ok(!names.includes("女孩"), "「女孩」应折回「小女孩」");
});
check("名字变体：正名优先——「磨刀人甲」「磨刀人乙」这类同前缀角色不会被并成一人", () => {
  const idx = buildVariantIndex(["磨刀人甲", "磨刀人乙", "安保甲", "安保乙", "安保丙"], []);
  assert.strictEqual(idx.size, 0);
});

// 无实体（只闻其声）角色由程序建条：它有声音没身体，信息在角色表里已齐全，不该交给模型冒险
const stub = voiceOnlyStub("观澜", new Map([["观澜", aliasJob.cast[0]]]));
check("无实体角色：程序合成的条目带声线气质并注明仅声音出场", () => {
  assert.strictEqual(stub.name, "观澜");
  assert.ok(stub.appearanceAnchor.includes("仅声音出场"));
  assert.ok(stub.appearanceAnchor.includes("青年男声"));
});
check("无实体角色：不设计服装与体态（它没有身体）", () => {
  assert.strictEqual(stub.wardrobe, "");
  assert.strictEqual(stub.build, "");
});
check("无实体角色：年龄照抄角色表，「无生理年龄」这类不硬塞进锚点", () => {
  assert.strictEqual(stub.age, "无生理年龄");
  assert.ok(!stub.appearanceAnchor.includes("无生理年龄"));
});
check("无实体角色：没有角色表信息也不崩", () =>
  assert.ok(voiceOnlyStub("神秘声音", new Map()).appearanceAnchor.includes("仅声音出场")));

// —— 道具「交互 / 仅展示」分级（用户定稿 2026-09-13：不需要交互的一次性陈设，不必死磕还原度）——
check("道具 schema：interactive 默认 true（严格，保持旧行为）", () => {
  const n = normalizeRegistry("propRegistry", { props: [{ name: "玉佩", appearanceAnchor: "a" }] });
  assert.strictEqual(n.props[0].interactive, true);
});
check("道具 schema：显式 interactive=false 被保留", () => {
  const n = normalizeRegistry("propRegistry", { props: [{ name: "招牌", interactive: false }] });
  assert.strictEqual(n.props[0].interactive, false);
});
check("道具合并：设计说仅展示就取 false；没说则默认严格 true", () => {
  const m = propsT.mergePropEntries(
    ["旧报纸", "匕首"],
    new Map(),
    [
      { name: "旧报纸", appearanceAnchor: "a", interactive: false },
      { name: "匕首", appearanceAnchor: "b" },
    ],
    { images: [], jobProps: new Map() },
  );
  assert.strictEqual(m[0].interactive, false, "旧报纸＝仅展示");
  assert.strictEqual(m[1].interactive, true, "匕首＝交互（默认严格）");
});
check("仅展示说明后缀：只给仅展示道具加，交互道具/未判定都不加", () => {
  assert.ok(displayOnlyNote(false).includes("仅展示道具"));
  assert.ok(displayOnlyNote(false).includes("画不出来就不要它"));
  assert.strictEqual(displayOnlyNote(true), "");
  assert.strictEqual(displayOnlyNote(undefined), "");
});
check("A9 写回分段时：仅展示道具的提示词被带上说明，交互道具与角色不受影响", () => {
  const j = {
    registries: { propRegistry: { props: [{ name: "招牌", interactive: false }, { name: "匕首", interactive: true }] } },
    segments: [{ storyText: "墙上挂着招牌，他握着匕首", characters: ["甲"] }],
  };
  mergeImagePromptsIntoSegments(j, [
    { type: "prop", name: "招牌", prompt: "斑驳的霓虹招牌" },
    { type: "prop", name: "匕首", prompt: "短匕，木柄" },
    { type: "character", name: "甲", prompt: "男，三十岁" },
  ]);
  const list = j.segments[0].imagePrompts;
  const sign = list.find((p) => p.name === "招牌");
  const dagger = list.find((p) => p.name === "匕首");
  const who = list.find((p) => p.name === "甲");
  assert.ok(sign.prompt.includes("仅展示道具"), "仅展示道具带说明");
  assert.ok(sign.prompt.startsWith("斑驳的霓虹招牌"), "原提示词不动，只追加说明");
  assert.ok(!dagger.prompt.includes("仅展示道具"), "交互道具不加");
  assert.ok(!who.prompt.includes("仅展示道具"), "角色不加");
});

// —— 场景固定陈设不进道具表（用户 2026-09-15 实测：价目牌 / 废铁架）——
// 用户原话：「我看到还在合成场景里面的东西，价目牌？这他妈是应该合成的吗，而且就出现了一次，也还在合成？
// 废铁架也是」——陈设是场景的一部分：判定交给模型（kind=dressing + scene），程序另有一条名字特征兜底闸门，
// 两者任一命中都不进道具表，改由场景卡承载（写进场景图提示词，场景图生成时才会把它合成进画面）。
const dressingJob = () => ({
  segments: [
    { title: "第1段·铺子里", scene: "黑市拆解铺（第3段起）", storyText: "价目牌挂在墙上，旁边是废铁架。", shots: [] },
  ],
  registries: {
    sceneRegistry: { scenes: [{ name: "黑市拆解铺（第3段起）", baseImagePrompt: "锈蚀铁皮墙，湿地面" }] },
  },
});
check("陈设①：模型判为 dressing 的物品不进道具表（进表就会被各出一张白底单品图）", () => {
  const m = propsT.mergePropEntries(
    ["价目牌", "废铁架", "液压剪"],
    new Map(),
    [
      { name: "价目牌", kind: "dressing", scene: "黑市拆解铺" },
      { name: "废铁架", kind: "dressing", scene: "黑市拆解铺" },
      { name: "液压剪", kind: "prop", appearanceAnchor: "橙红液压剪，刃口磨得发亮", trajectory: "随身" },
    ],
    { images: [], jobProps: new Map() },
  );
  assert.deepStrictEqual(m.map((p) => p.name), ["液压剪"], `只留真道具，实收：${m.map((p) => p.name).join("、")}`);
  assert.deepStrictEqual(
    normalizeRegistry("propRegistry", {
      props: [{ name: "价目牌", kind: "dressing", scene: "黑市拆解铺" }, { name: "液压剪", kind: "prop" }],
    }).props.map((p) => p.kind),
    ["dressing", "prop"],
    "schema 要留下这个分类（回写场景卡靠它）",
  );
});
check("陈设②：模型漏判时程序按名字兜底——废铁架不写 kind 也照样不进道具表", () => {
  const m = propsT.mergePropEntries(
    ["废铁架", "液压剪"],
    new Map(),
    [{ name: "液压剪", appearanceAnchor: "a", trajectory: "b" }],
    { images: [], jobProps: new Map() },
  );
  assert.deepStrictEqual(m.map((p) => p.name), ["液压剪"]);
  assert.strictEqual(propsT.isDressingProp("废铁架", null), true);
  assert.strictEqual(propsT.isDressingProp("价目牌", null), true);
  // 可随身携带的牌子/真道具不能被误杀（后缀名单里没有它们）
  assert.strictEqual(propsT.isDressingProp("玉牌", { kind: "prop" }), false);
  assert.strictEqual(propsT.isDressingProp("围巾", { kind: "prop" }), false);
});
check("陈设③：陈设回写对应场景卡（写进场景图提示词，才会被合成进场景图），且重跑幂等", () => {
  const job = dressingJob();
  const plans = propsT.sceneDressingPlans(
    ["价目牌", "废铁架"],
    [
      { name: "价目牌", kind: "dressing", scene: "黑市拆解铺" },
      { name: "废铁架", kind: "dressing", scene: "" },
    ],
    new Map(),
    job,
  );
  assert.deepStrictEqual(plans.map((p) => p.name), ["价目牌", "废铁架"]);
  assert.strictEqual(plans[0].scene, "黑市拆解铺（第3段起）", "模型给的场景名按 sceneNameKey 归一认名（吃掉「（第3段起）」这类装饰）");
  assert.strictEqual(plans[1].scene, "黑市拆解铺（第3段起）", "模型没给场景时按「哪一段原文提到它」兜底");
  const card = propsT.appendSceneDressing(
    { name: "黑市拆解铺（第3段起）", baseImagePrompt: "锈蚀铁皮墙，湿地面" },
    plans.map((p) => p.name),
  );
  assert.ok(card.baseImagePrompt.includes("价目牌") && card.baseImagePrompt.includes("废铁架"), "两个陈设都要写进场景图提示词");
  assert.ok(card.baseImagePrompt.startsWith("锈蚀铁皮墙"), "原有底图提示词保留");
  assert.strictEqual(propsT.appendSceneDressing(card, ["价目牌"]).baseImagePrompt, card.baseImagePrompt, "已写过的名字不重复追加（A3 会被打回重跑）");
});
check("陈设④：场景卡认不到时不硬塞（宁可不写，也不塞到不相干的场景卡上）", () => {
  const plans = propsT.sceneDressingPlans(["价目牌"], [{ name: "价目牌", kind: "dressing", scene: "" }], new Map(), {
    segments: [{ scene: "没登记的地方", storyText: "价目牌挂在墙上。" }],
    registries: { sceneRegistry: { scenes: [{ name: "义体铺" }] } },
  });
  assert.strictEqual(plans[0].scene, "没登记的地方", "按原文兜底到段上的场景名");
  assert.strictEqual(
    propsT.sceneNameForDressing("价目牌", "", { segments: [], registries: { sceneRegistry: { scenes: [] } } }),
    "",
    "哪都定位不到就返回空串",
  );
});

// —— 同一实体的状态变体合并（用户实测：「围巾应该是从一个状态变成另外一个断围巾的状态，
//    但是这两张图压根就看不出来任何关系」）——
// 判据是项目里唯一的认名口径（包含关系，两边都 ≥2 字）：断围巾⊃围巾＝同一件东西的两个状态；
// 合并成一条（共享外观锚点），状态差异写进 states，只出一张基准图。
const scarfJob = () => ({
  segments: [
    { title: "第1段", scene: "义体铺", storyText: "她把围巾裹紧。", shots: [] },
    { title: "第2段", scene: "义体铺", storyText: "断围巾掉在地上。", shots: [] },
  ],
  images: [],
});
check("状态变体①：名字互相包含（断围巾⊃围巾）＝同一实体的两个状态；同长度互不包含的绝不合并", () => {
  const fold = propsT.foldStateVariants(["围巾", "断围巾", "半截热熔棒", "热熔棒", "磨刀人甲", "磨刀人乙"]);
  assert.strictEqual(fold.variantToBase.get("断围巾"), "围巾");
  assert.strictEqual(fold.variantToBase.get("半截热熔棒"), "热熔棒");
  assert.strictEqual(fold.variantToBase.has("磨刀人甲"), false);
  assert.strictEqual(fold.variantToBase.has("磨刀人乙"), false);
});
check("状态变体②：合并成一条（基准名＝没带状态词的那个），共享外观锚点，状态差异写进 states", () => {
  const merged = propsT.mergePropEntries(
    ["围巾", "断围巾"],
    new Map(),
    [
      { name: "围巾", appearanceAnchor: "灰蓝羊毛围巾，边缘起球", trajectory: "随身→被扯断" },
      { name: "断围巾", appearanceAnchor: "灰蓝羊毛围巾被扯成两截，断口毛边" },
    ],
    { images: [], jobProps: new Map(), job: scarfJob() },
  );
  assert.deepStrictEqual(merged.map((p) => p.name), ["围巾"], "「断围巾」不另建条（另建条就会各出一张图）");
  assert.strictEqual(merged[0].appearanceAnchor, "灰蓝羊毛围巾，边缘起球", "外观锚点取基准状态，两个状态共享");
  assert.deepStrictEqual(merged[0].states.map((s) => s.name), ["断围巾"]);
  assert.ok(merged[0].states[0].desc.includes("被扯成两截"), "状态差异要写清楚，否则下游写不出本段状态");
});
check("状态变体③：schema 保留 states；状态变体不算「缺道具设计」（合并后的缺名不能把校验卡死）", () => {
  const normalized = normalizeRegistry("propRegistry", {
    props: [{ name: "围巾", anchor: "recurring", states: [{ name: "断围巾", desc: "断成两截" }] }],
  });
  assert.deepStrictEqual(normalized.props[0].states, [{ name: "断围巾", desc: "断成两截" }]);
  assert.strictEqual(
    propsT.validateProps(
      { props: [{ name: "围巾", appearanceAnchor: "灰蓝羊毛围巾", states: [{ name: "断围巾", desc: "" }] }] },
      ["围巾", "断围巾"],
    ).ok,
    true,
  );
  assert.strictEqual(
    propsT.validateProps({ props: [{ name: "围巾", appearanceAnchor: "a" }] }, ["围巾", "雨伞"]).ok,
    false,
    "真缺的名字仍然要报",
  );
});

// —— 状态词白名单（用户 2026-09-15 实测定稿）——
// 纯包含关系会误并：实测样本「围巾盒」⊃「围巾」、「玉佩链」⊃「玉佩」都是"配件名里天然含主体名"，
// 并掉的后果是围巾盒这件真道具凭空消失、盒子的外观还被当成围巾的另一个状态写进 states。
// 判据因此收紧为「去掉主体名后剩下的那一截，整截由状态词（外加「的/了」这类结构助词）拼成」。
check("状态变体④：配件名含主体名不合并（「盒」「链」不是状态词），带状态词的前缀/后缀仍然合并", () => {
  const fold = propsT.foldStateVariants([
    "围巾", "断围巾", "围巾盒",
    "玉佩", "玉佩链",
    "热熔棒", "半截热熔棒",
  ]);
  assert.strictEqual(fold.variantToBase.get("断围巾"), "围巾");
  assert.strictEqual(fold.variantToBase.get("半截热熔棒"), "热熔棒");
  assert.strictEqual(fold.variantToBase.has("围巾盒"), false, "「盒」不在白名单：围巾盒是另一件真道具");
  assert.strictEqual(fold.variantToBase.has("玉佩链"), false, "「链」不在白名单");
  const merged = propsT.mergePropEntries(
    ["围巾", "围巾盒", "玉佩", "玉佩链"],
    new Map(),
    [
      { name: "围巾", appearanceAnchor: "灰蓝羊毛围巾，边缘起球", trajectory: "随身" },
      { name: "围巾盒", appearanceAnchor: "木胎漆盒，盖面有划痕", trajectory: "柜中" },
      { name: "玉佩", appearanceAnchor: "青白玉，绳结完好", trajectory: "随身" },
      { name: "玉佩链", appearanceAnchor: "细银链，卡扣磨损", trajectory: "随身" },
    ],
    { images: [], jobProps: new Map() },
  );
  assert.deepStrictEqual(
    merged.map((p) => p.name),
    ["围巾", "围巾盒", "玉佩", "玉佩链"],
    "四件都是独立道具，必须各留一条（各出一张单品图）",
  );
});
check("状态变体⑤：状态词夹在中间（断裂的围巾）也能识别，且链式变体一律折到根基准名", () => {
  const fold = propsT.foldStateVariants(["围巾", "断围巾", "断裂的围巾"]);
  assert.strictEqual(fold.variantToBase.get("断围巾"), "围巾");
  assert.strictEqual(fold.variantToBase.get("断裂的围巾"), "围巾", "「断裂的」＝断+裂+的，仍要并到根名「围巾」（挂在「断围巾」上会丢状态）");
  const merged = propsT.mergePropEntries(
    ["围巾", "断围巾", "断裂的围巾"],
    new Map(),
    [
      { name: "围巾", appearanceAnchor: "灰蓝羊毛围巾，边缘起球", trajectory: "随身→被扯断" },
      { name: "断围巾", appearanceAnchor: "灰蓝羊毛围巾被扯成两截，断口毛边" },
      { name: "断裂的围巾", appearanceAnchor: "同一围巾断成两截，线头散开" },
    ],
    { images: [], jobProps: new Map(), job: scarfJob() },
  );
  assert.deepStrictEqual(merged.map((p) => p.name), ["围巾"]);
  assert.deepStrictEqual(merged[0].states.map((s) => s.name), ["断围巾", "断裂的围巾"], "两个状态都要落在基准条目上，一个都不能丢");
});
check("状态变体⑥：同长度互不包含的仍然不合并（白名单没有放宽这条）", () => {
  const fold = propsT.foldStateVariants(["磨刀人甲", "磨刀人乙", "玉佩", "玉佩"]);
  assert.strictEqual(fold.variantToBase.size, 0);
  assert.deepStrictEqual(fold.groups, []);
});

// —— 名字变体折叠（实测：骨架/剧本同时产出「磨刀人甲（拆解铺/追捕者）」与「磨刀人甲」，
//    注册成两条 → 验收门报"同一角色重复注册"；且「观澜（自称沈观澜）」的 voiceOnly 判错 → 每轮打回直到停拍）
check("合并：带括号补充的写法与干净写法折成一条（别名备注）", () => {
  const merged = mergeCharacterEntries(
    ["磨刀人甲（拆解铺/追捕者）", "磨刀人甲", "安保乙（踩人者）", "安保乙"],
    new Map(),
    [],
    { audioList: [], images: [], cast: new Map(), voiceOnlySet: new Set() },
  );
  assert.strictEqual(merged.length, 2, "两组各一条，不再重复注册");
  const knifer = merged.find((c) => c.name === "磨刀人甲");
  assert.ok(knifer, "正名取没有括号的那个");
  assert.deepStrictEqual(knifer.aliases, ["磨刀人甲（拆解铺/追捕者）"], "括号说明变别名");
});
check("合并：无实体角色的 voiceOnly 按规范名匹配（观澜（自称沈观澜）也要置 true）", () => {
  const merged = mergeCharacterEntries(
    ["观澜（自称沈观澜）", "观澜"],
    new Map(),
    [],
    { audioList: [], images: [], cast: new Map(), voiceOnlySet: new Set(["观澜"]) },
  );
  assert.strictEqual(merged.length, 1);
  assert.strictEqual(merged[0].voiceOnly, true, "验收门看的就是这个字段");
});
check("合并：无实体角色不留服装/体态/形象锚点", () => {
  const merged = mergeCharacterEntries(
    ["观澜"],
    new Map(),
    [{ name: "观澜", appearanceAnchor: "成年男性，懒洋洋带睡意的嗓音", wardrobe: "雨衣", build: "精瘦" }],
    { audioList: [], images: [], cast: new Map(), voiceOnlySet: new Set(["观澜"]) },
  );
  assert.strictEqual(merged[0].wardrobe, "");
  assert.strictEqual(merged[0].build, "");
  assert.ok(merged[0].appearanceAnchor.includes("懒洋洋"), "声音气质保留");
});
check("合并：保留原条目 id，新条目 id 不与已有的撞号", () => {
  const prev = new Map([["宗馨薇", { id: "CH001", name: "宗馨薇" }]]);
  const merged = mergeCharacterEntries(
    ["宗馨薇", "拾荒老人"],
    prev,
    [],
    { audioList: [], images: [], cast: new Map(), voiceOnlySet: new Set() },
  );
  assert.strictEqual(merged.find((c) => c.name === "宗馨薇").id, "CH001", "老条目保留原 id");
  assert.notStrictEqual(merged.find((c) => c.name === "拾荒老人").id, "CH001", "新 id 不撞号");
});
check("无实体存根：程序建条必须显式带 voiceOnly=true", () => {
  const stub = voiceOnlyStub("观澜", new Map([["观澜", { gender: "男", age: "约38", voice: "低沉沙哑男声" }]]));
  assert.strictEqual(stub.voiceOnly, true);
  assert.strictEqual(stub.wardrobe, "");
  assert.ok(stub.appearanceAnchor.includes("仅声音出场"));
});

// —— 总控注册表补丁：类型名宽松归一（实测总控写 {"kind":"character"} 被"未知注册表类型"整条拒掉，
//    而它要修的正是验收门刚报出来的问题）
check("补丁类型别名：character/scene/prop/style/skeleton 都能归一", () => {
  assert.strictEqual(resolveRegistryKind("character"), "characterRegistry");
  assert.strictEqual(resolveRegistryKind("characters"), "characterRegistry");
  assert.strictEqual(resolveRegistryKind("scene"), "sceneRegistry");
  assert.strictEqual(resolveRegistryKind("prop"), "propRegistry");
  assert.strictEqual(resolveRegistryKind("style"), "visualBible");
  assert.strictEqual(resolveRegistryKind("skeleton"), "narrativeSkeleton");
  assert.strictEqual(resolveRegistryKind("Character_Registry"), "characterRegistry");
  assert.strictEqual(resolveRegistryKind("characterRegistry"), "characterRegistry");
  assert.strictEqual(resolveRegistryKind("瞎写的"), "");
});
check("补丁：字符简称不再被拒，且字段白名单按归一后的类型判", () => {
  const { valid, rejected } = normalizeRegistryPatches([
    { kind: "character", entryId: "CH002", field: "appearanceAnchor", value: "成年男性，低沉男声" },
    { kind: "character", entryId: "CH002", field: "voiceOnly", value: true },
    { kind: "character", entryId: "CH002", field: "id", value: "CH999" },
    { kind: "啥也不是", entryId: "CH002", field: "name", value: "x" },
  ]);
  assert.strictEqual(valid.length, 2, "两条合法补丁应通过");
  assert.strictEqual(valid[0].kind, "characterRegistry");
  assert.strictEqual(rejected.length, 2, "受保护字段与未知类型仍要拒");
  assert.ok(rejected.some((r) => r.error.includes("受保护")), "id 不可改");
  assert.ok(rejected.some((r) => String(r.error).includes("可用：")), "未知类型要给出可用清单");
});

// —— 说话人标签归一（实测事故：兜底正则把说话人写成「神秘声音」→ A7 因为"神秘声音"不在名单里停拍）
const speakerJob = {
  cast: [{ name: "观澜", aliases: ["自称沈观澜"], voice: "低沉沙哑男声" }],
  registries: {
    characterRegistry: {
      characters: [
        { name: "宗馨薇" },
        { name: "观澜", voiceOnly: true, aliases: ["观澜（自称沈观澜）"] },
      ],
    },
  },
};
check("说话人归一：「神秘声音」归到全片唯一的无实体角色", () => {
  assert.strictEqual(resolveSpeakerName(speakerJob, "神秘声音"), "观澜");
  assert.strictEqual(resolveSpeakerName(speakerJob, "那声音"), "观澜");
  assert.strictEqual(resolveSpeakerName(speakerJob, "广播女声"), "观澜");
});
check("说话人归一：带括号补充/自称前缀的写法都归到正名", () => {
  assert.strictEqual(resolveSpeakerName(speakerJob, "观澜（自称沈观澜）"), "观澜");
  assert.strictEqual(resolveSpeakerName(speakerJob, "沈观澜"), "观澜");
});
check("说话人归一：已注册的名字原样返回，不瞎猜", () => {
  assert.strictEqual(resolveSpeakerName(speakerJob, "宗馨薇"), "宗馨薇");
  assert.strictEqual(resolveSpeakerName(speakerJob, "磨刀人甲"), "磨刀人甲");
  assert.strictEqual(resolveSpeakerName(speakerJob, ""), "");
});
check("说话人归一：有多个无实体角色时不猜（避免张冠李戴）", () => {
  const two = {
    cast: [],
    registries: {
      characterRegistry: {
        characters: [{ name: "观澜", voiceOnly: true }, { name: "广播女声", voiceOnly: true }],
      },
    },
  };
  assert.strictEqual(resolveSpeakerName(two, "神秘声音"), "神秘声音");
});

check("校验：无实体角色的名字变体不要求 appearanceAnchor（实测连报 3 次把 A2 卡停）", () => {
  const r = validateCharacters(
    { characters: [{ name: "观澜（自称沈观澜）" }] },
    ["观澜"],
    new Set(["观澜"]),
    new Map(),
  );
  assert.strictEqual(r.ok, true, "同一角色的带括号写法不该被当成缺 anchor 的有实体角色");
});
check("校验：模型自己标了 voiceOnly 的条目也不要求 anchor", () => {
  const r = validateCharacters({ characters: [{ name: "神秘声音", voiceOnly: true }] }, ["神秘声音"], new Set(), new Map());
  assert.strictEqual(r.ok, true);
});
check("校验：有实体角色缺 anchor 仍然要报错（不能放宽）", () => {
  const r = validateCharacters({ characters: [{ name: "宗馨薇" }] }, ["宗馨薇"], new Set(), new Map());
  assert.strictEqual(r.ok, false);
  assert.ok(r.error.includes("宗馨薇"));
});

console.log(`\n${pass} 项通过${process.exitCode ? "（有失败）" : ""}`);
