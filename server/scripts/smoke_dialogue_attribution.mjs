// 冒烟测试：A12 台词归属的两个纯函数（不调模型）
// 锁死两个实测事故：①「观澜」被模型改写成「神秘声音」②声音标签被写成 [object Object] 回灌下一批
import assert from "node:assert";
import { voiceLabelOf, applyScriptAuthority, dialogueBasisFingerprint, dialogueBasisParts, describeBasisChange } from "../lib/job/dialogueAttribution.js";
import { disputeFingerprint, filterRuledDisputes } from "../lib/agents/script.js";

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

// —— 声音标签：只收真正的字符串 ——
check("声音标签：字符串原样收", () => assert.strictEqual(voiceLabelOf("神秘声音"), "神秘声音"));
check("声音标签：对象取 name", () => assert.strictEqual(voiceLabelOf({ name: "广播女声" }), "广播女声"));
check("声音标签：对象取 label", () => assert.strictEqual(voiceLabelOf({ label: "电话男声" }), "电话男声"));
check("声音标签：严格拒绝 [object Object]（此前会被当成已确立标签回灌下一批 prompt）", () => {
  assert.strictEqual(voiceLabelOf({ foo: 1 }), "");
  assert.strictEqual(voiceLabelOf("[object Object]"), "");
});
check("声音标签：空值/数字等一律丢弃", () => {
  assert.strictEqual(voiceLabelOf(""), "");
  assert.strictEqual(voiceLabelOf(null), "");
  assert.strictEqual(voiceLabelOf(42), "");
});

// —— 剧本定稿优先 ——
const scriptLines = [
  { text: "别动。", speaker: "观澜", mode: "off" },
  { text: "这是哪。", speaker: "宗馨薇", mode: "inner" },
  { text: "跑！", speaker: "观澜", mode: "off" },
];
check("归属以剧本为准：模型把「观澜」改写成「神秘声音」→ 回填成观澜", () => {
  const r = applyScriptAuthority(
    [{ text: "别动。", speaker: "神秘声音", mode: "off", voiceover: true }],
    scriptLines,
  );
  assert.strictEqual(r.lines[0].speaker, "观澜");
  assert.strictEqual(r.restored, 1);
});
check("口型以剧本为准：模型判 speech、剧本定 inner → 回填 inner 且 voiceover 跟着改", () => {
  const r = applyScriptAuthority([{ text: "这是哪。", speaker: "宗馨薇", mode: "speech", voiceover: false }], scriptLines);
  assert.strictEqual(r.lines[0].mode, "inner");
  assert.strictEqual(r.lines[0].voiceover, true);
  assert.strictEqual(r.restored, 1);
});
check("剧本里没有的那句：保留模型判断（剧本漏写时由模型补）", () => {
  const r = applyScriptAuthority([{ text: "他们三个，你一条瘸腿。", speaker: "观澜", mode: "speech" }], scriptLines);
  assert.strictEqual(r.lines[0].speaker, "观澜");
  assert.strictEqual(r.lines[0].mode, "speech");
  assert.strictEqual(r.restored, 0);
});
check("标点差异不影响匹配（剧本「别动。」对模型「别动」）", () => {
  const r = applyScriptAuthority([{ text: "别动", speaker: "神秘声音", mode: "off" }], scriptLines);
  assert.strictEqual(r.lines[0].speaker, "观澜");
});
check("剧本没有该段台词时原样返回，不动模型结果", () => {
  const input = [{ text: "别动。", speaker: "神秘声音", mode: "off" }];
  const r = applyScriptAuthority(input, []);
  assert.strictEqual(r.restored, 0);
  assert.strictEqual(r.lines[0].speaker, "神秘声音");
});
check("剧本 speaker 为空时不乱覆盖", () => {
  const r = applyScriptAuthority([{ text: "别动。", speaker: "观澜", mode: "off" }], [{ text: "别动。", speaker: "", mode: "" }]);
  assert.strictEqual(r.lines[0].speaker, "观澜");
  assert.strictEqual(r.restored, 0);
});
check("多句一起回填时计数正确", () => {
  const r = applyScriptAuthority(
    [
      { text: "别动。", speaker: "神秘声音", mode: "off" },
      { text: "跑！", speaker: "神秘声音", mode: "speech" },
    ],
    scriptLines,
  );
  assert.strictEqual(r.lines.map((l) => l.speaker).join("、"), "观澜、观澜");
  assert.strictEqual(r.lines[1].mode, "off");
  assert.strictEqual(r.restored, 3); // 2 个 speaker + 1 个 mode
});

// —— 疑点指纹：锁定"同一批疑点一轮一轮重报"事故 ——
check("疑点指纹：措辞微变（空格/标点）算同一指纹，绕不过去", () => {
  const a = disputeFingerprint({ stage: "A12 台词归属", segmentIndex: 3, problem: "剧本写了该场次原文里找不到的台词（疑似编剧改写/编造）" });
  const b = disputeFingerprint({ stage: "A12 台词归属", segmentIndex: 3, problem: "剧本写了该场次原文里找不到的台词 ( 疑似编剧改写/编造 ) 。" });
  assert.strictEqual(a, b);
});
check("疑点指纹：段号或提出方不同 → 不同指纹", () => {
  const base = { stage: "A12 台词归属", segmentIndex: 3, problem: "同一句话" };
  assert.notStrictEqual(disputeFingerprint(base), disputeFingerprint({ ...base, segmentIndex: 4 }));
  assert.notStrictEqual(disputeFingerprint(base), disputeFingerprint({ ...base, stage: "A13 导演细化" }));
});
check("疑点指纹：problem 去标点后截断到 120 字", () => {
  const fp = disputeFingerprint({ stage: "s", segmentIndex: 1, problem: "甲".repeat(200) });
  assert.strictEqual(fp.split("|")[2].length, 120);
});
check("疑点指纹：缺段号时占位为 ''，不会与段号 0 混淆", () => {
  assert.strictEqual(disputeFingerprint({ stage: "s", problem: "p" }), "s||p");
  assert.notStrictEqual(disputeFingerprint({ stage: "s", segmentIndex: 0, problem: "p" }), "s||p");
});

// —— 已裁定过滤：只过滤 source（剧本无误），script（改过剧本）仍要重报 ——
check("已裁定过滤：编剧判 source 的疑点被跳过，其余保留", () => {
  const d1 = { stage: "A12 台词归属", segmentIndex: 1, problem: "疑点一" };
  const d2 = { stage: "A12 台词归属", segmentIndex: 2, problem: "疑点二" };
  const rulings = { [disputeFingerprint(d1)]: { verdict: "source", at: "t" } };
  const r = filterRuledDisputes([d1, d2], rulings);
  assert.strictEqual(r.skipped, 1);
  assert.deepStrictEqual(r.kept, [d2]);
});
check("已裁定过滤：script（编剧改了剧本）不记'以后不再报'，仍保留让程序按新剧本重判", () => {
  const d = { stage: "A12 台词归属", segmentIndex: 1, problem: "疑点" };
  const rulings = { [disputeFingerprint(d)]: { verdict: "script", at: "t" } };
  const r = filterRuledDisputes([d], rulings);
  assert.strictEqual(r.skipped, 0);
  assert.strictEqual(r.kept.length, 1);
});
check("已裁定过滤：没有裁定记录时原样保留、不误伤", () => {
  const d = { stage: "A12 台词归属", segmentIndex: 1, problem: "疑点" };
  const r = filterRuledDisputes([d], undefined);
  assert.strictEqual(r.skipped, 0);
  assert.strictEqual(r.kept[0], d);
});

// —— 依据指纹：锁定"每次重启都把归属推倒重判 → 台词归属来回横跳"事故 ——
// 实测第16段「观澜是无实体角色、应判 off」一夜被质检报三次：每次重启都重判、重判又犯同一个错。
const basisJob = () => ({
  segments: [
    { scene: "拆解铺", storyText: "宗馨薇躺在拆解台上。" },
    { scene: "桥洞", storyText: "她在桥洞里蹲下。" },
  ],
  castText: "宗馨薇｜女｜声线：清冷",
  cast: [{ name: "宗馨薇" }],
  registries: {
    scriptRegistry: {
      scenes: [{ location: "拆解铺", beats: [{ kind: "dialogue", speaker: "观澜", mode: "off", text: "别动。" }] }],
    },
  },
});
check("依据指纹：同一份依据两次算出来一致（否则每次启动都会重判）", () => {
  assert.strictEqual(dialogueBasisFingerprint(basisJob()), dialogueBasisFingerprint(basisJob()));
});
check("依据指纹：分段原文改了 → 指纹变（要重判）", () => {
  const j = basisJob();
  j.segments[0].storyText = "宗馨薇被人按在拆解台上。";
  assert.notStrictEqual(dialogueBasisFingerprint(j), dialogueBasisFingerprint(basisJob()));
});
check("依据指纹：剧本改了 → 指纹变（归属依据变了必须重判）", () => {
  const j = basisJob();
  j.registries.scriptRegistry.scenes[0].beats[0].speaker = "神秘声音";
  assert.notStrictEqual(dialogueBasisFingerprint(j), dialogueBasisFingerprint(basisJob()));
});
check("依据指纹：角色表改了 → 指纹变", () => {
  const j = basisJob();
  j.castText = "宗馨薇｜女｜声线：沙哑";
  assert.notStrictEqual(dialogueBasisFingerprint(j), dialogueBasisFingerprint(basisJob()));
});
check("依据指纹：人工校准过（dialogueManual）的段不进指纹，改它不触发全片重判", () => {
  const base = basisJob();
  base.segments[1].dialogueManual = true;
  const j = basisJob();
  j.segments[1].dialogueManual = true;
  j.segments[1].storyText = "人工改过的原文。";
  assert.strictEqual(dialogueBasisFingerprint(j), dialogueBasisFingerprint(base));
});
check("依据指纹：段序变了也算依据变（防止重排后误复用）", () => {
  const j = basisJob();
  j.segments = [j.segments[1], j.segments[0]];
  assert.notStrictEqual(dialogueBasisFingerprint(j), dialogueBasisFingerprint(basisJob()));
});

// —— 「这次为什么又重判了」必须能从日志一眼看出来（用户实测：「一开始又他妈台词确认」）——
// 总指纹只回答"变了没有"，分项指纹才回答"哪一项变了"（分段原文 / 编剧剧本 / 角色表）。
check("分项指纹：三项各自独立——改剧本只有 script 变，分段与角色表都不动", () => {
  const base = dialogueBasisParts(basisJob());
  const j = basisJob();
  j.registries.scriptRegistry.scenes[0].beats[0].speaker = "神秘声音";
  const changed = dialogueBasisParts(j);
  assert.notStrictEqual(base.script, changed.script);
  assert.strictEqual(base.segs, changed.segs);
  assert.strictEqual(base.cast, changed.cast);
});
check("分项指纹：改角色表只有 cast 变（分段原文与剧本不动）", () => {
  const base = dialogueBasisParts(basisJob());
  const j = basisJob();
  j.castText = "宗馨薇｜女｜声线：沙哑";
  const changed = dialogueBasisParts(j);
  assert.notStrictEqual(base.cast, changed.cast);
  assert.strictEqual(base.segs, changed.segs);
  assert.strictEqual(base.script, changed.script);
});
check("重判说明：点名是哪一项变了", () => {
  const base = dialogueBasisParts(basisJob());
  const j = basisJob();
  j.castText = "宗馨薇｜女｜声线：沙哑";
  assert.strictEqual(describeBasisChange(base, dialogueBasisParts(j)), "依据变了：角色表");
});
check("重判说明：没有上一轮记录时说清是首次判定（不硬猜）", () => {
  assert.ok(describeBasisChange(undefined, dialogueBasisParts(basisJob())).includes("首次判定"));
  assert.ok(describeBasisChange({}, dialogueBasisParts(basisJob())).includes("分段原文"));
});
check("重判说明：分项都没变（旧算法遗留）时如实说明，不假装是某一项变了", () => {
  const parts = dialogueBasisParts(basisJob());
  assert.ok(describeBasisChange(parts, parts).includes("总指纹不一致"));
});

console.log(`\n${pass} 项通过${process.exitCode ? "（有失败）" : ""}`);
