// 连贯性质检（A13 跨段连贯）纯逻辑冒烟：不碰 LLM/落盘。
// 运行：node scripts/smoke_segment_qc.mjs
//
// 覆盖两个实测事故：
//   1) 摘要里只有"结尾"、没有"开头"，质检只能把下一段自己的尾帧预测当成它的开头，
//      于是把"整段内本来就会发生的动作"判成"缺过渡"（一次 7 条打回全属此类）。
//   2) 修正在字段归属上写反了：提示词说 prevTailFramePrediction 是"上一段的结尾状态"，
//      代码却一律写进 segments[index-1]（本段），把别段的结尾塞进本段 → 越修越乱（2→5→7）。
import {
  applyContinuityFixes,
  applyDialogueFixes,
  continuityDigest,
} from "../lib/segmentQc.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failed += 1;
    console.error(`FAIL  ${name}`);
  }
}

// —— continuityDigest：必须给出"本段开头"的真实依据 ——
const segments = [
  {
    scene: "义体铺",
    newScene: true,
    storyText: "她在铁台醒来，低头看见那条金属腿。",
    shots: [{ camera: "D机", cameraDesc: "高机位俯拍", action: "在铁台醒来", performance: "双目失焦盯顶灯" }],
    characterPositions: [{ name: "宗馨薇", position: "焊接台中央", state: "平躺" }],
    tailFramePrediction: "女一仍平躺在焊接台中央，头朝镜头方向，双目失焦盯顶灯",
    endingPositions: [],
    nextStateSummary: "女一平躺于台面",
  },
  {
    scene: "义体铺",
    storyText: "她抓起帆布披在肩上，盖住半张脸。光带扫过来时，她把头埋低。",
    shots: [{ camera: "E机", action: "抓起帆布披肩并把头埋低", performance: "肩头弓起、心跳急促" }],
    characterPositions: [{ name: "宗馨薇", position: "检测台上", state: "躺姿、头埋低" }],
    tailFramePrediction: "头部埋低埋进帆布与臂弯，帆布盖住半张脸",
    endingPositions: [],
    nextStateSummary: "女一以帆布遮面",
  },
  {
    scene: "雾港",
    // 硬启动新场景（与上一段毫无关系）：只有这一类才允许"状态任意重置、不必衔接"
    //（用户 2026-09-17 定稿：除硬启动外一律延续上一段尾帧，否则人物关系会跳变）
    openingSpace: "雾港",
    closingSpace: "雾港",
    spacesInSegment: ["雾港"],
    prevSceneVisible: false,
    continueFrom: "hardCut",
    timeSkip: null,
    storyText: "她钻出卷帘门，雾雨迎面扑来。",
    shots: [{ camera: "5机", action: "钻出卷帘门起跑", performance: "牙关紧咬前盯" }],
    characterPositions: [],
    tailFramePrediction: "她背对镜头向雾港深处奔跑",
    endingPositions: [],
    nextStateSummary: "女一在雾港奔跑",
  },
];

const digest = continuityDigest(segments);
check("摘要含本段开头依据（首镜动作）", digest.includes("抓起帆布披肩并把头埋低"));
check("摘要含本段开头依据（正文首句）", digest.includes("正文首句：她抓起帆布披在肩上"));
check("摘要把尾帧预测明确标注为『本段结尾、不是开头』", digest.includes("这只代表本段**结尾**，不是开头"));
check("硬启动新场景才标注「允许状态任意重置」（它是唯一不必衔接上一段的一类）",
  digest.includes("硬启动新场景——允许状态任意重置"));
check("换地点但人物接着演的段**不**给「允许重置」（它必须衔接上一段尾帧）", (() => {
  const segs = [
    { scene: "甲", openingSpace: "甲", closingSpace: "甲", spacesInSegment: ["甲"] },
    { scene: "乙", openingSpace: "乙", closingSpace: "乙", spacesInSegment: ["乙"], prevSceneVisible: true, continueFrom: "previous" },
  ];
  return !continuityDigest(segs).includes("允许状态任意重置");
})());
check("无分镜时给出占位而不是崩", continuityDigest([{ scene: "x", shots: [] }]).includes("（本段没有分镜）"));
check("空数组不崩", continuityDigest([]) === "");

// —— applyContinuityFixes：字段归属必须与提示词一致 ——
const target = [
  { tailFramePrediction: "上一段原结尾", characterPositions: [{ name: "A", position: "旧", state: "旧" }] },
  { tailFramePrediction: "本段原结尾", characterPositions: [], stateChanges: [] },
];
const applied = applyContinuityFixes(target, [
  {
    index: 2,
    problem: "示例",
    fixes: {
      prevTailFramePrediction: "上一段修正后的结尾",
      characterPositions: [{ name: "A", position: "台面上", state: "躺姿" }],
      nextStateSummary: "本段修正后的摘要",
    },
  },
]);
check("修正数 > 0", applied > 0);
check("prevTailFramePrediction 写到**上一段**", target[0].tailFramePrediction === "上一段修正后的结尾");
check("本段结尾不被上一段的修正覆盖", target[1].tailFramePrediction === "本段原结尾");
check("characterPositions 写到**本段**", target[1].characterPositions[0]?.position === "台面上");
check("nextStateSummary 写到**本段**", target[1].nextStateSummary === "本段修正后的摘要");
// 第 1 段没有"上一段"：不许越界写
const first = [{ tailFramePrediction: "原样" }];
applyContinuityFixes(first, [{ index: 1, problem: "x", fixes: { prevTailFramePrediction: "不应写入" } }]);
check("第1段的 prevTail 修正被安全忽略（不越界）", first[0].tailFramePrediction === "原样");
check("旧字段名 tailFramePrediction 仍按『上一段』语义处理", (() => {
  const list = [{ tailFramePrediction: "旧A" }, { tailFramePrediction: "旧B" }];
  applyContinuityFixes(list, [{ index: 2, problem: "x", fixes: { tailFramePrediction: "新A" } }]);
  return list[0].tailFramePrediction === "新A" && list[1].tailFramePrediction === "旧B";
})());
check("无 fixes 时不崩且不计数", applyContinuityFixes(target, [{ index: 1, problem: "x" }]) === 0);

// —— 台词归属修正：新增"补漏归属的台词"能力
// 实测事故：质检报"原文『一个声音。』是观澜的对白，漏列为台词"，而老的修正通道只会改已有条目的
// speaker/mode → 两轮都改不动 → 停拍死循环（白跑一整轮）。
const dlgSeg = [{
  storyText: "她张了张嘴，只发出一点气音。「先数数。」那声音说。「三。」她抖着嗓子重复。",
  dialogueDetails: [],
}];
check("漏归属：能在原文里逐字找到的台词可以补进来", (() => {
  const applied = applyDialogueFixes(dlgSeg, [{
    index: 1,
    problem: "漏归属",
    fixes: { lines: [{ text: "先数数。", speaker: "观澜", mode: "off" }] },
  }]);
  const d = dlgSeg[0].dialogueDetails;
  return applied === 1 && d.length === 1 && d[0].speaker === "观澜" && d[0].mode === "off" && d[0].voiceover === true;
})());
check("漏归属：新增的台词会按原文出现顺序重排", (() => {
  const segs = [{
    storyText: "「先数数。」那声音说。「三。」她重复。",
    dialogueDetails: [{ text: "三。", speaker: "宗馨薇", mode: "speech", voiceover: false }],
  }];
  applyDialogueFixes(segs, [{
    index: 1,
    problem: "漏归属",
    fixes: { lines: [{ text: "先数数。", speaker: "观澜", mode: "off" }] },
  }]);
  return segs[0].dialogueDetails.map((d) => d.text).join("|") === "先数数。|三。";
})());
check("漏归属：原文里找不到的台词（编造）不落地", (() => {
  const segs = [{ storyText: "她张了张嘴。", dialogueDetails: [] }];
  const applied = applyDialogueFixes(segs, [{
    index: 1,
    problem: "漏归属",
    fixes: { lines: [{ text: "我要杀了你。", speaker: "观澜", mode: "off" }] },
  }]);
  return applied === 0 && segs[0].dialogueDetails.length === 0;
})());
check("漏归属：说话人是代词/占位符时不落地（不猜归属）", (() => {
  const segs = [{ storyText: "「先数数。」那声音说。", dialogueDetails: [] }];
  const applied = applyDialogueFixes(segs, [{
    index: 1,
    problem: "漏归属",
    fixes: { lines: [{ text: "先数数。", speaker: "那声音", mode: "off" }] },
  }]);
  return applied === 0;
})());
check("漏归属：没给 mode 时不落地（分类不明不猜）", (() => {
  const segs = [{ storyText: "「先数数。」那声音说。", dialogueDetails: [] }];
  return applyDialogueFixes(segs, [{
    index: 1,
    problem: "漏归属",
    fixes: { lines: [{ text: "先数数。", speaker: "观澜" }] },
  }]) === 0;
})());
check("回归：已有条目仍能改 speaker/mode，并同步 dialogueLines", (() => {
  const segs = [{
    storyText: "「点火。」那声音说。",
    dialogueDetails: [{ text: "点火。", speaker: "神秘声音", mode: "speech", voiceover: false }],
  }];
  const applied = applyDialogueFixes(segs, [{
    index: 1,
    problem: "改归属与分类",
    fixes: { lines: [{ text: "点火。", speaker: "观澜", mode: "off" }] },
  }]);
  const d = segs[0].dialogueDetails[0];
  return applied === 2 && d.speaker === "观澜" && d.mode === "off" && d.voiceover === true
    && segs[0].dialogueLines[0] === "（画外音）点火。";
})());

console.log(failed ? `\n${failed} 项失败` : "\n全部通过");
process.exit(failed ? 1 : 0);
