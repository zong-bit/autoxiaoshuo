import assert from "node:assert";
import { JobManager } from "../server/lib/jobs.js";
import { splitSegmentIntoParts } from "../server/lib/expansion.js";

function makeJob(segments) {
  return {
    segments: JSON.parse(JSON.stringify(segments)),
    settings: { generation: { dialogueLLMAttribution: true } },
    events: [],
    listeners: new Set(),
    progress: {},
    cancelled: false,
    updatedAt: new Date().toISOString(),
  };
}

const SEG_STORY_WITH_DIALOGUE =
  "宗馨薇皱眉。「别动。」一个声音突然说。宗馨薇浑身一激灵。「现在，先别管我是谁。你右边地上有块帆布。」那声音又响起。";

// 1. 无引号对白的分段：幻觉台词必须被整体清空（原文没有「沈观澜」这句台词）
{
  const job = makeJob([
    {
      id: "seg_2",
      title: "场景一_10—20秒",
      storyText: "左腿。深灰色的金属外壳，接缝处透着一圈微弱的蓝光。宗馨薇开始发抖。",
      characters: ["宗馨薇"],
      dialogueDetails: [{ text: "沈观澜", speaker: "", mode: "speech", voiceover: false }],
      dialogueLLMAttributed: true,
    },
  ]);
  let llmCalled = false;
  const manager = Object.create(JobManager.prototype);
  await manager.attributeDialogues(job, {
    ignoreCancelled: true,
    llm: async () => {
      llmCalled = true;
      return { segments: [] };
    },
  });
  assert.strictEqual(job.segments[0].dialogueDetails.length, 0, "无对白分段的幻觉台词应被清空");
  assert.strictEqual(job.segments[0].dialogueLines.length, 0);
  assert.ok(job.segments[0].dialogueLLMAttributed === true, "清空后标记已归属防止反复重试");
  assert.ok(!llmCalled, "无对白分段不应进 LLM 批次");
}

// 2. 叙述碎片（「一个声音。」）预过滤剔除，不进 LLM
{
  const job = makeJob([
    {
      id: "seg_6",
      title: "场景一_40—50秒",
      storyText: SEG_STORY_WITH_DIALOGUE,
      characters: ["宗馨薇"],
      dialogueDetails: [
        { text: "别动。", speaker: "宗馨薇", mode: "speech", voiceover: false },
        { text: "一个声音。", speaker: "", mode: "speech", voiceover: false },
        { text: "现在，先别管我是谁。你右边地上有块帆布。", speaker: "", mode: "speech", voiceover: false },
      ],
      dialogueLLMAttributed: false,
    },
  ]);
  const manager = Object.create(JobManager.prototype);
  let llmPayload = null;
  await manager.attributeDialogues(job, {
    ignoreCancelled: true,
    llm: async ({ user }) => {
      llmPayload = user;
      return {
        voices: ["神秘声音"],
        segments: [
          {
            index: 1,
            lines: [
              { text: "别动。", speaker: "神秘声音", mode: "off", drop: false },
              { text: "现在，先别管我是谁。你右边地上有块帆布。", speaker: "神秘声音", mode: "off", drop: false },
            ],
          },
        ],
      };
    },
  });
  assert.ok(!llmPayload.includes("一个声音。"), "叙述碎片不得送入 LLM");
  const kept = job.segments[0].dialogueDetails;
  assert.strictEqual(kept.length, 2, "LLM 确认的台词保留");
  assert.strictEqual(kept[0].speaker, "神秘声音");
  assert.strictEqual(kept[0].mode, "off", "声音标签自动归为画外音");
}

// 3. LLM 编造的台词（原文不存在）必须被拦截
{
  const job = makeJob([
    {
      id: "seg_9",
      title: "诈骗电话",
      storyText: "「你儿子出车祸了，打钱。」电话里传来急促的声音。「新型诈骗？」宗馨薇冷笑。",
      characters: ["宗馨薇"],
      dialogueDetails: [
        { text: "你儿子出车祸了，打钱", speaker: "", mode: "speech", voiceover: false },
      ],
      dialogueLLMAttributed: false,
    },
  ]);
  const manager = Object.create(JobManager.prototype);
  await manager.attributeDialogues(job, {
    ignoreCancelled: true,
    llm: async () => ({
      voices: ["诈骗电话男声"],
      segments: [
        {
          index: 1,
          lines: [
            { text: "你儿子出车祸了，打钱", speaker: "诈骗电话男声", mode: "off", drop: false },
            { text: "马上汇款到这个账户否则撕票", speaker: "诈骗电话男声", mode: "off", drop: false },
          ],
        },
      ],
    }),
  });
  const texts = job.segments[0].dialogueDetails.map((item) => item.text);
  assert.ok(texts.includes("你儿子出车祸了，打钱"), "原文存在的台词保留");
  assert.ok(!texts.includes("马上汇款到这个账户否则撕票"), "LLM 编造的台词必须被拦截");
}

// 4. 拆分子段台词按各自 partText 提取，禁止三份重复
{
  const parent = {
    id: "seg_6",
    title: "场景一_40—50秒",
    scene: "黑市义体诊所",
    durationSeconds: 10,
    startUnit: 1,
    endUnit: 6,
    characters: ["宗馨薇"],
    dialogueDetails: [
      { text: "别动。", speaker: "神秘声音", mode: "off", voiceover: true },
      { text: "谁？", speaker: "宗馨薇", mode: "speech", voiceover: false },
      { text: "现在，先别管我是谁。", speaker: "神秘声音", mode: "off", voiceover: true },
    ],
    dialogueLLMAttributed: true,
    dialogueManual: false,
  };
  const story =
    "宗馨薇低头。「别动。」一个声音突然说。她浑身一激灵。「谁？」她脱口而出。「现在，先别管我是谁。」那声音懒洋洋地响起。她咬住嘴唇。";
  const parts = splitSegmentIntoParts(parent, story, 3);
  assert.ok(parts.length === 3, `应拆成 3 份，实际 ${parts.length}`);
  const allTexts = parts.flatMap((part) => (part.dialogueDetails || []).map((item) => item.text));
  const counts = new Map();
  for (const text of allTexts) counts.set(text, (counts.get(text) || 0) + 1);
  for (const [text, count] of counts) {
    assert.strictEqual(count, 1, `台词「${text}」在子段中出现 ${count} 次，禁止重复`);
  }
  for (const part of parts) {
    for (const item of part.dialogueDetails || []) {
      const norm = (s) => s.replace(/[\s“”「」，。！？；：、]/g, "");
      assert.ok(
        norm(part.storyText).includes(norm(item.text)),
        `子段台词「${item.text}」必须来自该子段自己的原文`,
      );
    }
    assert.ok(part.dialogueLLMAttributed === false, "子段必须重跑 LLM 归属");
  }
}

// 5. 人工校准段拆分：台词按顺序分配到子段，每句恰好一次，且保留人工标记
{
  const parent = {
    id: "seg_9",
    title: "对峙",
    scene: "巷口",
    durationSeconds: 10,
    startUnit: 1,
    endUnit: 6,
    characters: ["宗馨薇", "林晨"],
    dialogueManual: true,
    dialogueDetails: [
      { text: "站住。", speaker: "林晨", mode: "speech", voiceover: false },
      { text: "你才站住。", speaker: "宗馨薇", mode: "speech", voiceover: false },
      { text: "跑什么？", speaker: "林晨", mode: "speech", voiceover: false },
      { text: "关你什么事。", speaker: "宗馨薇", mode: "speech", voiceover: false },
    ],
  };
  const story = "林晨追上来。宗馨薇回头。两人在巷口对峙。林晨逼近一步。宗馨薇后退半步。气氛僵住。";
  const parts = splitSegmentIntoParts(parent, story, 2);
  const all = parts.flatMap((p) => p.dialogueDetails.map((i) => i.text));
  assert.strictEqual(all.length, 4, "人工台词一句不丢");
  assert.strictEqual(new Set(all).size, 4, "人工台词一句不重复");
  const manualParts = parts.filter((p) => p.dialogueManual === true);
  assert.strictEqual(manualParts.length, 2, "分到台词的子段保留人工校准标记");
}

console.log("台词防护回归测试全部通过（幻觉清空/碎片过滤/编造拦截/子段去重/人工分配）");
