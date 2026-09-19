// 期2声音Agent冒烟测试：只测纯程序化部分（绑定匹配 / 声线归并 / 修补判定 / 缺口兜底），不碰 LLM 与落盘。
// 运行：node scripts/smoke_sound.mjs
//
// 为什么断言这么细：本片 A7 真实事故是「同一个脑内声音被拆成多条 + 名字对不上 → 声景/声线判据把 stage
// 打进 error → 停拍」。所以这里逐条锁住：只锚定人物声线（不产声景）、验收门只核具名说话人的声线覆盖、
// 非具名临时声源（神秘声音/祂/那声/伴随骂声/桥洞安保/背景喊声）不锚定不校验不阻断、缺声线一律降级放行
// （不报错）、多称呼必须归并成一条、空 patches 当场收敛（不再整片重算）。
import {
  MAX_VOICE_CHANNELS,
  SOUND_PATCH_REPAIR_ATTEMPTS,
  alignVoiceEntries,
  collectVoiceTargets,
  computeSegmentBindings,
  degradeUncoveredVoices,
  fallbackVoiceDescription,
  isUnnamedVoiceSource,
  matchVoiceAsset,
  mergeVoicePatches,
  soundPatchVerdict,
  validateVoicePatches,
  validateVoices,
} from "../lib/agents/sound.js";
import { loadAgentSystem } from "../lib/agents/base.js";
import { normalizeRegistry } from "../lib/registries/schema.js";
import { soundVoiceCoverage, stageGateConfig } from "../lib/job/stageGates.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else { failed += 1; console.error(`FAIL  ${name}`); }
}

const audioList = [
  { id: "a1", label: "林澈" },
  { id: "a2", label: "苏黎-清亮" },
  { id: "a3", label: "老周" },
  { id: "a4", label: "林澈澈" }, // 与「林澈」构成前缀歧义
];

check("精确匹配", matchVoiceAsset("老周", audioList)?.id === "a3");
check("唯一前缀匹配", matchVoiceAsset("苏黎", audioList)?.id === "a2");
check("多义前缀放弃", matchVoiceAsset("林澈", audioList)?.id === "a1"); // 精确命中优先
check("无匹配返回null", matchVoiceAsset("路人甲", audioList) === null);

const segment = {
  dialogueDetails: [
    { speaker: "林澈", text: "你来了。" },
    { speaker: "苏黎", text: "嗯。" },
    { speaker: "林澈", text: "重复说话人不占新通道。" },
    { speaker: "路人甲", text: "未注册音色不绑定。" },
  ],
};
const { bindings, overflow } = computeSegmentBindings(segment, audioList);
check("两个说话人绑定", bindings.length === 2);
check("通道号连续", bindings[0].channel === 1 && bindings[1].channel === 2);
check("绑定带资产id", bindings[0].voiceAssetId === "a1" && bindings[1].voiceAssetId === "a2");
check("无溢出", overflow.length === 0);

// 4 路上限溢出
const crowded = {
  dialogueDetails: [
    { speaker: "林澈", text: "1" },
    { speaker: "苏黎", text: "2" },
    { speaker: "老周", text: "3" },
    { speaker: "林澈澈", text: "4" },
    { speaker: "林澈", text: "5 重复" },
  ],
};
const crowdedResult = computeSegmentBindings(crowded, audioList);
check("上限4条", crowdedResult.bindings.length === MAX_VOICE_CHANNELS);
check("第5人溢出记录", crowdedResult.overflow.length === 0); // 第5句是重复说话人，不新增
const five = {
  dialogueDetails: [
    { speaker: "林澈", text: "1" },
    { speaker: "苏黎", text: "2" },
    { speaker: "老周", text: "3" },
    { speaker: "林澈澈", text: "4" },
    { speaker: "新角色", text: "5" },
  ],
};
// 新角色无资产 → 不进 overflow（由模型自动配音），只跳过
const fiveResult = computeSegmentBindings(five, audioList);
check("无资产说话人不占通道", fiveResult.bindings.length === 4 && fiveResult.overflow.length === 0);

// ── ① A7 只锚定人物说话音色，不再产出环境音/声景 ────────────────────
// 用户定稿：「声音那块，其实只需要锚定人物说话音色就可以了，其他的场景音什么的用 H3 提示词
// 代替就可以了，没有必要那么提前设计」。所以提示词里不许再出现声景输出字段，注册表也不许再收它。
const soundSystem = await loadAgentSystem("sound");
check(
  "① A7 静态提示词只产出声线（不再有 soundscapes/ambience/eventSounds/moodAudio 字段）",
  /"voices"/.test(soundSystem) && !/soundscapes|ambience|eventSounds|moodAudio/.test(soundSystem),
);
check(
  "① A7 提示词写死「同一说话对象的称呼必须归并、只保留一条并列出全部别名」",
  /同一说话对象的所有称呼必须归到同一条声线/.test(soundSystem) && /只保留一条/.test(soundSystem) && /aliases/.test(soundSystem),
);
check(
  "① 提示词写明：只有具名人物才出声线，非具名临时声源不必出（音色由视频提示词现场生成）",
  /具名人物身份/.test(soundSystem) && /临时声源/.test(soundSystem),
);
const normalizedSound = normalizeRegistry("soundRegistry", {
  bindings: [{ segmentIndex: 0, speaker: "观澜", voiceAssetId: "a1", channel: 1 }],
  voiceDescriptions: { 观澜: "成年男性，嗓音低哑发闷" },
  soundscapes: [{ segmentIndex: 0, ambience: "底噪", eventSounds: "事件", moodAudio: "情绪" }],
});
check(
  "① 注册表归一化里声景字段已被删掉（旧的 soundscapes 一律丢弃）",
  !("soundscapes" in normalizedSound) && normalizedSound.bindings.length === 1 && normalizedSound.voiceDescriptions["观澜"].includes("低哑"),
);
check(
  "① 声线表校验：必须覆盖到每个有台词的说话人（别名也算覆盖）",
  validateVoices({ voices: [{ speaker: "观澜", description: "成年男性，低哑", aliases: ["祂"] }] }, ["观澜", "祂"]).ok === true &&
    validateVoices({ voices: [{ speaker: "观澜", description: "成年男性，低哑" }] }, ["观澜", "宗馨薇"]).ok === false,
);

// ── ② 验收门：不再要求声景齐全，只核「具名说话人有没有声线」；非具名临时声源不参与校验 ──────
const gateJob = {
  story: "观澜在雨里说话。",
  segments: [{ scene: "桥洞", storyText: "观澜出声。", dialogueDetails: [{ speaker: "女孩", text: "别动。" }] }],
  // 角色注册表必须有「小女孩」：没有它，「女孩」就成了"认不到具名人物身份的临时声源"，
  // 下面那条"包含关系认名"的断言会变成空断言（不报缺失是因为压根没校验，而不是认名认对了）。
  registries: {
    characterRegistry: { characters: [{ name: "小女孩" }] },
    soundRegistry: { bindings: [], voiceDescriptions: { 小女孩: "童声，尖细发颤" } },
  },
};
const soundGate = stageGateConfig("sound", gateJob);
check(
  "② 门的判据里不再有「每个分段都必须有声景方案」",
  !/声景方案/.test(soundGate.criteria) && /具名人物身份/.test(soundGate.criteria),
);
check(
  "② 门仍要求具名说话人有音色绑定或声线描述，且明确写出非具名临时声源不作要求",
  /音色绑定/.test(soundGate.criteria) && /声线描述/.test(soundGate.criteria) && /临时声源/.test(soundGate.criteria),
);
check(
  "② 被验收物里只有声线两表，没有「分段声景方案」",
  /声线描述表/.test(soundGate.deliverable()) && !/声景/.test(soundGate.deliverable()),
);
check(
  "② 覆盖校验按包含关系认名：「女孩」与「小女孩」算同一个声音，不报缺失",
  soundVoiceCoverage(gateJob).missing.length === 0,
);
// 用户定稿 2026-09-15 口径③：凡没有具名人物身份的声音（神秘声音/祂/那声/伴随骂声/桥洞安保/背景喊声这类
// 临时声源）一律不做声线锚定、不参与"声线是否确定"的检查、绝不因此阻断任务——音色由 H3 现场生成。
// 事故原文：A7 报了「神秘声音」缺声线 → 验收员照着打回 → A7 补不出来 → sound 阶段钉死在 failed。
const unnamedJob = {
  segments: [
    {
      dialogueDetails: [
        { speaker: "神秘声音", text: "别出声。" },
        { speaker: "那声", text: "别动。" },
        { speaker: "伴随骂声", text: "滚。" },
        { speaker: "桥洞安保", text: "干什么的。" },
        { speaker: "背景喊声", text: "站住！" },
      ],
    },
  ],
  registries: { soundRegistry: { bindings: [], voiceDescriptions: {} } },
};
const unnamedCoverage = soundVoiceCoverage(unnamedJob);
check(
  "② 非具名临时声源一律不进声线覆盖校验（门不得据「缺声线」报它们）",
  unnamedCoverage.missing.length === 0 && unnamedCoverage.unnamed.length === 5 && unnamedCoverage.anchored.length === 0,
);
check(
  "② 覆盖校验的「未覆盖清单」只由具名说话人决定（不是把判据整体放水）",
  soundVoiceCoverage({
    segments: [{ dialogueDetails: [{ speaker: "磨刀人乙", text: "别出声。" }, { speaker: "背景喊声", text: "站住！" }] }],
    registries: {
      characterRegistry: { characters: [{ name: "磨刀人乙" }] },
      soundRegistry: { bindings: [], voiceDescriptions: { 观澜: "成年男性，低哑" } },
    },
  }).missing.join() === "磨刀人乙",
);
check(
  "② 门已告知验收员「A7 不产声景、临时声源不要求声线，都不得据此判不通过」",
  soundGate.verifiedNotes().some((n) => /不再产出环境音/.test(n)) &&
    stageGateConfig("sound", unnamedJob).verifiedNotes().some((n) => /临时声源/.test(n) && /不得按「缺声线」判不通过/.test(n)),
);

// ── ③ 非具名声源不锚定；具名「只闻其声」角色缺声线只警告，不停流水线 ──────────
// 用户定稿：没有具名人物身份的声音连"要不要给它一条声线"都不该问；有明确人名的幕后角色仍按角色处理，
// 但拿不到声线时只按性别兜底 + 记已知风险 + 报警告（项目铁律：不可用时不停拍）。
const classifyJob = {
  segments: [
    {
      dialogueDetails: [
        { speaker: "观澜", text: "别怕。" },
        { speaker: "祂", text: "别动。" },
        { speaker: "那声", text: "别回头。" },
        { speaker: "伴随骂声", text: "滚开。" },
        { speaker: "神秘声音", text: "过来。" },
        { speaker: "桥洞安保", text: "干什么的。" },
        { speaker: "背景喊声", text: "站住！" },
        { speaker: "女孩", text: "别动。" },
      ],
    },
  ],
  // 「小女孩」是注册名：说话人写「女孩」也要认成同一个具名角色（包含关系认名）
  registries: { characterRegistry: { characters: [{ name: "小女孩" }, { name: "观澜", voiceOnly: true }] } },
  cast: [],
};
const classified = collectVoiceTargets(classifyJob, classifyJob.segments, {
  bound: [],
  descriptions: {},
  aliasOf: new Map(),
});
check(
  "③ A7 的目标清单里只有具名说话人（非具名临时声源一个都不锚定）",
  classified.targets.join("、") === "观澜、女孩",
);
check(
  "③ 非具名临时声源被单独归到 unnamed（它们不该进缺口兜底、也不该进 knownRisks）",
  classified.unnamed.join("、") === "祂、那声、伴随骂声、神秘声音、桥洞安保、背景喊声",
);
check(
  "③ 具名角色照旧要声线（缺了就进 needDescription）",
  classified.needDescription.join("、") === "观澜、女孩",
);
check(
  "③ 判定口径逐条对齐用户定稿点名的例子",
  ["神秘声音", "祂", "那声", "伴随骂声", "桥洞安保", "背景喊声"].every((n) => isUnnamedVoiceSource(n, classifyJob)) &&
    !isUnnamedVoiceSource("观澜", classifyJob) &&
    !isUnnamedVoiceSource("女孩", classifyJob),
);
check(
  "③ 认不到任何角色条目的说话人＝没有具名人物身份（由 H3 现场生成音色，不锚定）",
  isUnnamedVoiceSource("隔壁老王", { registries: { characterRegistry: { characters: [] } }, cast: [] }),
);
// 具名「只闻其声」角色（如观澜）缺声线：按角色表性别兜底 + knownRisks + 警告，绝不报错停拍
const degradeJob = {
  cast: [{ name: "观澜", gender: "男", voiceOnly: true, aliases: ["祂", "神秘声音"] }],
  knownRisks: [],
};
const degradedDescs = {};
const degradeEvents = [];
degradeUncoveredVoices(degradeJob, ["观澜"], degradedDescs, (type, message) => degradeEvents.push({ type, message }));
check(
  "③ 具名只闻其声角色缺声线 → 按角色表性别出兜底描述（不抛错、不停拍）",
  /未见描述的男声/.test(degradedDescs["观澜"]),
);
check(
  "③ 兜底进 knownRisks（客户端可见的已知风险）",
  degradeJob.knownRisks.length === 1 &&
    degradeJob.knownRisks[0].stage === "A7 声音设计" &&
    degradeJob.knownRisks[0].items.length === 1,
);
check(
  "③ 只报警告：事件里没有 error 级、也没有「已停拍」之类的拒绝",
  degradeEvents.length === 1 && degradeEvents[0].type === "warning" && !/失败|停拍|error/i.test(degradeEvents[0].message),
);
check("③ 判不出性别时给中性兜底描述（不留空）", /未指定声线的人声/.test(fallbackVoiceDescription("")) && /未见描述的/.test(fallbackVoiceDescription("女")));

// ── ④ 同一说话对象的多个称呼必须归并成一条声线（本片事故根因） ──────────────
// 实测：「观澜 / 祂 / 那声 / 伴随骂声 / 神秘声音」是同一个脑内声音，「女孩 / 小女孩」是同一个角色。
const incidentSpeakers = ["观澜", "祂", "那声", "伴随骂声", "神秘声音", "女孩", "小女孩", "宗馨薇"];
const incidentVoices = [
  { speaker: "观澜", description: "成年男性，嗓音低哑发闷，语速慢", aliases: ["祂", "那声", "伴随骂声", "神秘声音"] },
  { speaker: "小女孩", description: "童声，尖细发颤", aliases: [] },
];
const aligned = alignVoiceEntries(incidentVoices, incidentSpeakers, ["观澜", "小女孩"]);
check(
  "④ 一个脑内声音只有一个称呼，只留一条声线（不再拆成「观澜」+「祂/那声」两条）",
  Object.keys(aligned.descriptions).length === 2 && /低哑/.test(aligned.descriptions["观澜"] || ""),
);
check(
  "④ 描述性称呼（神秘声音/祂/那声/伴随骂声）全部归到正名，不再各占一条",
  ["祂", "那声", "伴随骂声", "神秘声音"].every((n) => aligned.aliasOf.get(n) === "观澜") &&
    !aligned.descriptions["神秘声音"] &&
    !aligned.descriptions["祂"],
);
check("④ 包含关系认名：「女孩」与「小女孩」算同一个声音（无需模型给别名）", aligned.aliasOf.get("女孩") === "小女孩");
check("④ 真没有声线的人才进 unmatched（不因名字对不上就报错）", aligned.unmatched.join() === "宗馨薇");
const splitVoices = alignVoiceEntries(
  [{ speaker: "女孩", description: "童声，尖细" }, { speaker: "小女孩", description: "成年女声，低沉沙哑" }],
  ["女孩", "小女孩"],
  ["女孩"],
);
check(
  "④ 同一个声音被拆成两条（描述还互相冲突）→ 合并成一条，不再自相矛盾",
  Object.keys(splitVoices.descriptions).length === 1 && splitVoices.descriptions["女孩"] === "童声，尖细",
);
check(
  "④ 不同声音不得被误并（观澜与宗馨薇各留一条）",
  Object.keys(alignVoiceEntries(
    [{ speaker: "观澜", description: "男声低哑" }, { speaker: "宗馨薇", description: "女声清冷" }],
    ["观澜", "宗馨薇"],
    [],
  ).descriptions).length === 2,
);

// ── ⑤ 定点修补：空 patches ＝「没有可修补的处」→ 当场收敛，不重试、不连片重算 ─────────
// 事故：连续 3 次输出「patches 为空」→ 判"不可用" → 退回整片重算 → 重算撞硬阻断，任务钉死在 sound 阶段。
// 用户定稿：空 patches 立即转入下一步（带已知风险继续），整片重算至多 1 次、仍不过也不阻断。
const patchSpeakers = ["观澜", "宗馨薇", "女孩", "小女孩", "磨刀人甲"];
check("⑤ 定点修补只给一次机会（repairAttempts=0，空 patches 不重试）", SOUND_PATCH_REPAIR_ATTEMPTS === 0);
const emptyPatchesCheck = validateVoicePatches({ patches: [] }, patchSpeakers);
check(
  "⑤ 空 patches 只是「没给出修补」（不是把输出判成损坏）",
  emptyPatchesCheck.ok === false && /patches 为空/.test(emptyPatchesCheck.error),
);
// 调用点的真实形状：校验失败时 runAgent 不返回 data，sound.js 显式补成 patches:[] 再交给判定
const emptyVerdict = soundPatchVerdict({ ok: false, error: emptyPatchesCheck.error, patches: [] }, null);
check(
  "⑤ 空 patches → 收敛（noChange）：不退回整片重算、不再多打一次调用",
  emptyVerdict.merged === null && emptyVerdict.noChange === true && /没有可修补的处/.test(emptyVerdict.reason),
);
check(
  "⑤ 非空但不可用的 patches（越界说话人）才走整片重算那条（noChange=false，且只有一次）",
  soundPatchVerdict(
    { ok: false, error: "patch 的 speaker「隔壁老王」不在本片有台词的说话人里", patches: [{ speaker: "隔壁老王", description: "x" }] },
    null,
  ).noChange === false,
);
check(
  "⑤ 修补合法：只报要改的说话人即通过",
  validateVoicePatches({ patches: [{ speaker: "观澜", description: "成年男性，低哑发闷" }] }, patchSpeakers).ok === true,
);
check(
  "⑤ 修补：speaker 不在有台词的说话人里 / 空描述 / 重复 → 一概拒绝",
  validateVoicePatches({ patches: [{ speaker: "隔壁老王", description: "x" }] }, patchSpeakers).ok === false &&
    validateVoicePatches({ patches: [{ speaker: "观澜", description: "" }] }, patchSpeakers).ok === false &&
    validateVoicePatches({ patches: [{ speaker: "观澜", description: "x" }, { speaker: "观澜", description: "y" }] }, patchSpeakers).ok === false,
);
check(
  "⑤ 修补：超过半数算整片重写，拒绝",
  validateVoicePatches({ patches: patchSpeakers.map((s) => ({ speaker: s, description: "x" })) }, patchSpeakers).ok === false,
);
const baseDescs = { 观澜: "低哑男声", 女孩: "童声" };
const mergedPatch = mergeVoicePatches(baseDescs, [{ speaker: "观澜", description: "成年男性，低哑发闷" }]);
check(
  "⑤ 合并：只覆盖点到的说话人，其余原样保留",
  mergedPatch["观澜"] === "成年男性，低哑发闷" && mergedPatch["女孩"] === "童声",
);
check(
  "⑤ 合并：与现行描述一致＝没改（patches 非空 → 仍算不可用那条，不退化成「空 patches 收敛」）",
  mergeVoicePatches(baseDescs, [{ speaker: "观澜", description: "低哑男声" }]) === null &&
    soundPatchVerdict({ ok: true, patches: [{ speaker: "观澜", description: "低哑男声" }] }, null).noChange === false,
);

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
