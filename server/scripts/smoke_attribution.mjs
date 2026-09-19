// 失败归因冒烟（全离线，不调真模型；归因/大讨论用**注入的 stub llm**，并明确标注）：
//   ①提示词类失败 → A10（并真的打回 A10 重写提示词、重跑本段）
//   ②参考图缺失类失败 → A9/A3/A2/P0（图片提示词师/道具师/选角指导/参考图归属）
//   ③剧情跳脱类失败 → A5/A13/A1（编剧/导演细化/骨架）
//   ④分段错类失败 → A8（并真的走 segmentStory 重切段）
//   ⑤"能力限制"不得直接放行、必须进内部大讨论出替代方案（且放行发生在讨论之后）
//   ⑥归因降级（模型不可用/返回不合规）必须写 warning 且给保守默认 A10
//   ⑦releaseInternalWithRisk 不许出现在第一步：直接调用会被拦截并转归因
//   ⑧归因结论必须落对话线（kind=质疑、to=[责任人]）
//   ⑨循环有上限：同一责任人同一原因最多打回重跑 3 次，之后才进下一档
// 运行：node scripts/smoke_attribution.mjs
import assert from "node:assert";
import { JobManager } from "../lib/jobs.js";
import { attributeFailure, MAX_ATTRIBUTION_REWORKS } from "../lib/job/failureAttribution.js";

let pass = 0;
let fail = 0;
async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    process.exitCode = 1;
    console.error(`  FAIL ${name}: ${e.message}`);
  }
}

function tempJob(extra = {}) {
  return {
    id: "",
    events: [],
    listeners: new Set(),
    controller: new AbortController(),
    settings: {},
    cancelled: false,
    knownRisks: [],
    segments: [{ scene: "下环西区", title: "第1段", storyText: "原文……", characterPositions: [] }],
    ...extra,
  };
}
function makeManager(extra = {}) {
  const manager = new JobManager();
  manager.schedulePersist = () => {};
  manager.persistJob = async () => {};
  return Object.assign(manager, extra);
}

// —— 注入 stub：把"模型判断"固定下来，验证的是**链路**（归因→打回→重跑→讨论→最后一档），不是模型本身 ——
// 标注清楚：stub 只是把真模型的语义判断替换成固定答复；真模型复跑见 tmp_attr_replay（已删）。
function stubLlm({ attr, discuss }) {
  return async ({ system }) => {
    if (system.includes("失败归因员")) return attr;
    if (system.includes("内部大讨论")) {
      if (!discuss) throw new Error("（stub）本次无大讨论答复");
      return discuss;
    }
    throw new Error("（stub）未预期的模型调用");
  };
}

// ———— ① 提示词类失败 → A10，并真的打回 A10 重写提示词 + 重跑本段 ————
await checkAsync("①提示词类失败归到 A10，并真打回 generateScenePrompt 重写提示词（result.restartSegment=true 要求重跑本段）", async () => {
  const job = tempJob();
  const calls = { prompt: 0 };
  const manager = makeManager({
    async generateScenePrompt() {
      calls.prompt += 1;
      return { finalPrompt: "改稿后的提示词", refs: [] };
    },
  });
  const llm = stubLlm({
    attr: { owner: "A10", kind: "prompt", evidence: "过程校验未通过：尾帧景别是特写，与要求的全景不符", fixRequest: "重设收尾镜头为后退固定机位、拍到膝盖以上与门框参照物" },
  });
  const out = await manager.attributeAndRework(job, {
    title: "第 1 段过程校验", stage: "check", reason: "第 1 段过程校验反复未通过（重试已用尽）", segmentIndex: 0, llm, prompt: "旧提示词",
  });
  assert.strictEqual(out.owner, "A10", `应归到 A10，实际 ${out.owner}`);
  assert.strictEqual(out.reworked, true, "必须真的打回返工");
  assert.strictEqual(out.restartSegment, true, "A10 返工后必须重跑本段");
  assert.strictEqual(calls.prompt, 1, "必须真的调了 generateScenePrompt（重写视频提示词）");
  assert.strictEqual(job.currentPrompt, "改稿后的提示词", "重写结果要落到本段提示词上");
  assert.ok(
    job.events.some((e) => e.type === "agent" && e.message.includes("【失败归因】") && e.message.includes("A10 视频提示词师")),
    "归因结论必须写事件（人看得到）",
  );
});

// ———— ② 参考图缺失类 → A9/A3/A2/P0 ————
const assetCases = [
  ["A9 图片提示词师", "A9", "缺参考图清单里的「磨刀人甲」没有对应生图提示词"],
  ["A3 道具师", "A3", "道具「旧冰箱」缺外观锚点，道具图无从生成"],
  ["A2 选角指导", "A2", "角色「宗馨薇」缺外貌锚点，角色参考图对不上"],
  ["P0 参考图归属", "P0", "「雾港」的定场图被挂到了「雾港海湾码头全貌」这个地点上"],
];
for (const [label, id, reason] of assetCases) {
  await checkAsync(`②参考图/素材类失败归到 ${id}（原始写法「${label}」也能解析回 id）`, async () => {
    const job = tempJob();
    const got = await attributeFailure({
      job, stage: "sceneImages", reason,
      llm: stubLlm({ attr: { owner: label, kind: "asset", evidence: reason, fixRequest: "补/改对应素材与锚点" } }),
    });
    assert.strictEqual(got.owner, id, `应归到 ${id}，实际 ${got.owner}`);
    assert.strictEqual(got.kind, "asset");
  });
}

// ———— ③ 剧情跳脱类 → A5/A13/A1 ————
for (const [label, id] of [["A5 编剧", "A5"], ["A13 导演细化", "A13"], ["A1 故事分析师", "A1"]]) {
  await checkAsync(`③剧情跳脱/与原文不符类失败归到 ${id}`, async () => {
    const job = tempJob();
    const got = await attributeFailure({
      job, stage: "check", reason: "本段剧情跳脱：原文写她躲在垃圾堆里屏息，视频里却站起来大喊",
      llm: stubLlm({ attr: { owner: label, kind: "plot", evidence: "原文与本段剧情不符", fixRequest: "按原文改回躲藏状态" } }),
    });
    assert.strictEqual(got.owner, id);
    assert.strictEqual(got.kind, "plot");
  });
}

// ———— ④ 分段错 → A8，并真的走 segmentStory 重切段 ————
await checkAsync("④分段错归到 A8，并真打回 segmentStory 重切段", async () => {
  const job = tempJob();
  const calls = { seg: 0 };
  const manager = makeManager({
    async segmentStory() {
      calls.seg += 1;
      return {};
    },
  });
  const out = await manager.attributeAndRework(job, {
    title: "A8 分段交付", stage: "segmentation", reason: "分段顺序与骨架时间序不一致", segmentIndex: 0,
    llm: stubLlm({ attr: { owner: "A8", kind: "segmentation", evidence: "各段站位行写着未给；顺序错乱", fixRequest: "补齐 characterPositions 并按骨架时间序重排" } }),
  });
  assert.strictEqual(out.owner, "A8");
  assert.strictEqual(out.reworked, true, "A8 的缺陷必须真的重切（不是只发消息）");
  assert.strictEqual(calls.seg, 1, "必须真的调了 segmentStory");
});

// ———— ⑤ 能力限制：不得直接放行，必须进大讨论出替代方案 ————
await checkAsync("⑤capability 不得直接放行：不进返工、必须进内部大讨论，且放行只出现在讨论之后", async () => {
  const job = tempJob();
  const seq = [];
  const manager = makeManager({
    async generateScenePrompt() {
      seq.push("rework");
      return { finalPrompt: "p", refs: [] };
    },
    async segmentStory() {
      seq.push("rework");
      return {};
    },
  });
  const llm = async ({ system }) => {
    if (system.includes("失败归因员")) {
      seq.push("attr");
      return { owner: "A4", kind: "capability", evidence: "场景「云层之上」连续 3 版都画成赛博朋克街道——提示词已写清「无固定结构、仅云雾体积感」，属图片模型能力限制", fixRequest: "换表现方式" };
    }
    if (system.includes("内部大讨论")) {
      seq.push("discuss");
      return {
        resolution: "fix", owner: "A10", needsOriginal: false,
        plan: "把「穿云过渡空间」改成可拍的具体画面：用上一场尾帧拉近穿过云隙、以一段 2 秒纯云雾空镜代替，不再要求模型画出无结构空间",
        why: "抽象的无结构空间超出当前图片模型能力，换表现方式即可",
      };
    }
    throw new Error("（stub）未预期的模型调用");
  };
  const out = await manager.attributeAndRework(job, {
    title: "场景「云层之上」图", stage: "sceneImages", reason: "场景「云层之上」成图连续 3 次与场景卡不符", segmentIndex: 0, llm,
  });
  // 关键顺序：归因 → **大讨论** → 才允许按替代方案返工；不允许"按提示词/素材直接返工一遍再说"
  assert.strictEqual(seq[0], "attr", `先归因，实际 ${seq.join("→")}`);
  assert.strictEqual(seq[1], "discuss", `capability 必须紧接着进大讨论，实际 ${seq.join("→")}`);
  assert.strictEqual(seq.indexOf("rework") === -1 || seq.indexOf("rework") > seq.indexOf("discuss"), true, `返工只能出现在讨论之后：${seq.join("→")}`);
  assert.ok(job.events.some((e) => e.type === "warning" && e.message.includes("能力限制") && e.message.includes("不做")), "必须写明：能力限制、不做「没问题」放行");
  const capIdx = job.events.findIndex((e) => e.message.includes("能力限制"));
  const releaseIdx = job.events.findIndex((e) => e.message.includes("内部返工到底·带风险放行"));
  assert.ok(capIdx >= 0 && (releaseIdx < 0 || capIdx < releaseIdx), "放行只可能出现在能力限制判定/大讨论之后（若本轮讨论已解决就根本不该放行）");
  assert.ok(out.reworked === true || out.released === true, "讨论给出替代方案：要么按方案重做，要么最后一档收口，不许静默");
  assert.ok(job.knownRisks.length <= 1, "最后一档最多登记一条风险");
});

// ———— ⑥ 归因降级：模型不可用 / 返回不合规 → warning + 保守默认 A10 ————
await checkAsync("⑥归因降级（未配置模型）必须写 warning 且给保守默认 A10", async () => {
  const job = tempJob();
  const got = await attributeFailure({ job, stage: "check", reason: "第 2 段渲染反复失败" });
  assert.strictEqual(got.degraded, true);
  assert.strictEqual(got.owner, "A10", "保守默认＝提示词问题（A10）");
  assert.strictEqual(got.kind, "prompt");
  assert.ok(got.fixRequest.length > 0, "降级也必须给出可执行的返工要求");
});
await checkAsync("⑥归因降级（模型返回的 owner 不在允许集合内）也必须 warning + 保守默认", async () => {
  const job = tempJob();
  const warns = [];
  const got = await attributeFailure({
    job, stage: "check", reason: "第 2 段渲染反复失败", llm: async () => ({ owner: "B7 神秘部门", kind: "prompt", evidence: "x", fixRequest: "y" }),
    onWarn: (t) => warns.push(t),
  });
  assert.strictEqual(got.owner, "A10");
  assert.strictEqual(warns.length, 1);
  assert.ok(warns[0].includes("归因降级"), `warning 要写明归因降级：${warns[0]}`);
});

// ———— ⑦ 放行不许出现在第一步 ————
await checkAsync("⑦releaseInternalWithRisk 直接调用 → 被拦截并转归因（不登记 knownRisks，先归因）", async () => {
  const job = tempJob();
  const manager = makeManager();
  await manager.releaseInternalWithRisk(job, { title: "第 3 段渲染", stage: "render", reason: "第 3 段渲染反复失败" });
  assert.ok(
    job.events.some((e) => e.type === "warning" && e.message.includes("失败归因·拦截放行")),
    "必须留下「拦截放行」的痕",
  );
  assert.ok(job.failureAttributions?.length >= 1, "必须已经走过归因");
  const releaseIdx = job.events.findIndex((e) => e.message.includes("内部返工到底·带风险放行"));
  const attrIdx = job.events.findIndex((e) => e.message.includes("【失败归因】"));
  assert.ok(attrIdx >= 0 && (releaseIdx < 0 || attrIdx < releaseIdx), "归因必须在放行之前");
});

// ———— ⑧ 归因结论落对话线（kind=质疑、to=[责任人]）————
await checkAsync("⑧归因必须落对话线：kind=质疑、to 指向责任人", async () => {
  const job = tempJob();
  const manager = makeManager({
    async generateScenePrompt() {
      return { finalPrompt: "p2", refs: [] };
    },
  });
  await manager.attributeAndRework(job, {
    title: "第 1 段尾帧校验", stage: "check", reason: "第 1 段尾帧逻辑校验反复未通过", segmentIndex: 0,
    llm: stubLlm({ attr: { owner: "A10", kind: "prompt", evidence: "尾帧为特写，与全景要求不符", fixRequest: "重设收尾机位" } }),
  });
  const line = (job.__teamDialogue?.list || []).find((m) => m.kind === "质疑");
  assert.ok(line, "必须有一条质疑消息");
  assert.strictEqual(line.from.role, "REV");
  assert.deepStrictEqual(line.to, ["A10"], "to 必须指向责任人 A10");
  assert.ok(line.text.includes("失败归因") && line.text.includes("要求："), "正文要带依据与可执行要求");
});

// ———— ⑨ 循环上限：同一责任人同一原因最多打回重跑 MAX_ATTRIBUTION_REWORKS 次 ————
await checkAsync(`⑨返工有上限：同一责任人同一原因最多打回 ${MAX_ATTRIBUTION_REWORKS} 次，之后进下一档（不无限重跑）`, async () => {
  const job = tempJob();
  const calls = { prompt: 0 };
  const manager = makeManager({
    async generateScenePrompt() {
      calls.prompt += 1;
      return { finalPrompt: `p${calls.prompt}`, refs: [] };
    },
  });
  const llm = stubLlm({ attr: { owner: "A10", kind: "prompt", evidence: "同一问题反复出现", fixRequest: "重写提示词" } });
  const meta = { title: "第 1 段过程校验", stage: "check", reason: "第 1 段过程校验反复未通过（重试已用尽）", segmentIndex: 0, llm };
  const outs = [];
  for (let i = 0; i < 5; i += 1) outs.push(await manager.attributeAndRework(job, meta));
  assert.strictEqual(calls.prompt, MAX_ATTRIBUTION_REWORKS, `重跑次数必须等于上限 ${MAX_ATTRIBUTION_REWORKS}，实际 ${calls.prompt}`);
  assert.strictEqual(outs.filter((o) => o.reworked).length, MAX_ATTRIBUTION_REWORKS);
  assert.ok(outs.some((o) => o.released === true || o.duplicate === true), "上限之后必须收口（最后一档放行或幂等去重），不能一直重跑");
  assert.ok(job.knownRisks.length <= 1, "收口只登记一条风险（不刷屏）");
  assert.ok(
    job.events.some((e) => e.type === "warning" && e.message.includes("返工到上限")),
    "到上限要留痕说明",
  );
});

console.log(`\n${fail ? "FAILED" : "ALL PASSED"} — ${pass} passed, ${fail} failed`);
