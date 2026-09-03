import assert from "node:assert";
import { JobManager } from "../server/lib/jobs.js";

function makeJob() {
  return {
    id: "llm-attr-test",
    status: "running",
    segments: [
      {
        index: 1,
        characters: ["宗馨薇"],
        storyText: "宗馨薇撑着台沿坐起来。「别动。」一个低沉的声音说。她僵住。",
        dialogueDetails: [
          { text: "别动。", speaker: "一个", voiceover: false },
        ],
        dialogueLines: ["别动。"],
      },
      {
        index: 2,
        characters: [],
        storyText: "落款「沈观澜」。她想起那封信。",
        dialogueDetails: [{ text: "沈观澜", speaker: "", voiceover: false }],
        dialogueLines: ["沈观澜"],
      },
      {
        index: 3,
        characters: ["宗馨薇", "画外音男性", "声音来源（画外音）"],
        storyText: "「你儿子出车祸了，打钱。」电话里的声音很急。",
        dialogueDetails: [{ text: "你儿子出车祸了，打钱", speaker: "", voiceover: false }],
        dialogueLines: ["你儿子出车祸了，打钱"],
      },
      {
        index: 4,
        characters: [],
        storyText: "「现在，先别管我是谁。」那声音又说。",
        dialogueDetails: [
          { text: "现在，先别管我是谁。", speaker: "那声音", voiceover: false },
        ],
        dialogueLines: ["现在，先别管我是谁。"],
      },
      {
        index: 5,
        characters: ["宗馨薇"],
        storyText: "「别改我。」宗馨薇人工校准过。",
        dialogueDetails: [{ text: "别改我。", speaker: "宗馨薇", voiceover: false }],
        dialogueLines: ["别改我。"],
        dialogueManual: true,
      },
      {
        index: 6,
        characters: ["宗馨薇"],
        storyText: "宗馨薇压低声音问：「你是谁？」（LLM 误标画外音的场景）",
        dialogueDetails: [{ text: "你是谁？", speaker: "宗馨薇", voiceover: false }],
        dialogueLines: ["你是谁？"],
      },
      {
        index: 7,
        characters: ["宗馨薇"],
        storyText: "宗馨薇心里想：「新型诈骗？」",
        dialogueDetails: [{ text: "新型诈骗？", speaker: "宗馨薇", voiceover: false }],
        dialogueLines: ["新型诈骗？"],
      },
    ],
    events: [],
    listeners: [],
    progress: {},
    settings: { generation: { dialogueLLMAttribution: true } },
  };
}

const fakeLlm = async ({ system, user }) => {
  assert.ok(user.includes("宗馨薇"), "提示词应包含人物名单");
  assert.ok(
    !/全片人物名单：[^\n]*画外音男性/.test(user),
    "人物名单行不应混入声音标签（画外音男性）",
  );
  assert.ok(system.includes("mode 三分类"), "系统提示应要求 mode 三分类");
  assert.ok(system.includes("inner"), "系统提示应说明心声分类");
  assert.ok(system.includes("没有实体"), "系统提示应说明无实体存在给声音标签");
  const responses = {
    1: {
      voices: ["低沉的男声"],
      segments: [
        {
          index: 1,
          lines: [{ text: "别动。", speaker: "低沉的男声", mode: "off", drop: false }],
        },
        { index: 2, lines: [{ text: "沈观澜", speaker: "", voiceover: false, drop: true }] },
        {
          index: 3,
          lines: [
            { text: "你儿子出车祸了，打钱", speaker: "诈骗电话男声", mode: "off", drop: false },
          ],
        },
        {
          index: 4,
          lines: [
            { text: "现在，先别管我是谁。", speaker: "低沉的男声", mode: "off", drop: false },
          ],
        },
        {
          index: 5,
          lines: [{ text: "你是谁？", speaker: "宗馨薇", mode: "off", drop: false }],
        },
        {
          index: 6,
          lines: [{ text: "新型诈骗？", speaker: "宗馨薇", mode: "inner", drop: false }],
        },
      ],
    },
  };
  return responses[1];
};

const manager = new JobManager();
manager.schedulePersist = () => {};
manager.persistJob = async () => {};

const job = makeJob();
await manager.attributeDialogues(job, { llm: fakeLlm });

const [s1, s2, s3, s4, s5, s6, s7] = job.segments;

assert.equal(s1.dialogueDetails[0].speaker, "低沉的男声", "脏说话人应被 LLM 修正为声音标签");
assert.equal(s1.dialogueDetails[0].voiceover, true, "画外声音应标记画外音");
assert.ok(s1.dialogueLines[0].startsWith("（画外音）"), "画外音台词行应加前缀");
assert.equal(s1.dialogueLLMAttributed, true);

assert.equal(s2.dialogueDetails.length, 0, "落款签名应被剔除");
assert.equal(s2.dialogueLines.length, 0);

assert.equal(s3.dialogueDetails[0].speaker, "诈骗电话男声", "电话诈骗应标注声音标签");
assert.equal(s3.dialogueDetails[0].voiceover, true, "电话台词不在画面内应为画外音");

assert.equal(
  s4.dialogueDetails[0].speaker,
  "低沉的男声",
  "跨段同一声音应延续同一标签",
);

assert.equal(s5.dialogueManual, true, "人工校准段保持标记");
assert.equal(s5.dialogueDetails[0].speaker, "宗馨薇", "人工校准段不得被 LLM 改写");
assert.notEqual(s5.dialogueLLMAttributed, true, "人工校准段不打 LLM 归属标记");

assert.equal(s6.dialogueDetails[0].speaker, "宗馨薇");
assert.equal(
  s6.dialogueDetails[0].voiceover,
  false,
  "画面内角色即使被 LLM 误标画外音，守卫应强制 false",
);
assert.equal(s6.dialogueDetails[0].mode, "speech", "画面内角色被误标 off 应强制 speech");
assert.ok(
  !s6.dialogueLines[0].includes("画外音"),
  "画面内角色台词行不得带画外音前缀",
);

assert.equal(s7.dialogueDetails[0].mode, "inner", "心理活动应分类为心声");
assert.equal(s7.dialogueDetails[0].voiceover, true, "心声无口型，voiceover 派生为 true");
assert.ok(
  s7.dialogueLines[0].startsWith("（心声）"),
  "心声台词行应使用（心声）前缀而非画外音",
);

const failJob = makeJob();
const failingLlm = async () => {
  throw new Error("LLM 不可用");
};
await manager.attributeDialogues(failJob, { llm: failingLlm });
assert.equal(
  failJob.segments[0].dialogueDetails[0].speaker,
  "一个",
  "LLM 失败时保留正则识别结果",
);
assert.ok(
  failJob.events.some((event) => event.type === "warning" && event.message.includes("失败")),
  "LLM 失败应记录警告事件",
);
assert.ok(
  job.events.some((event) => event.type === "dialogue_attribution" && event.message.includes("完成")),
  "应记录整体校验完成事件",
);

const noDialogueJob = { id: "x", segments: [{ index: 1, dialogueDetails: [] }], events: [], listeners: [], progress: {} };
await manager.attributeDialogues(noDialogueJob, { llm: async () => { throw new Error("不应调用"); } });
assert.ok(true, "无台词任务直接跳过不调 LLM");

const cancelledJob = makeJob();
cancelledJob.status = "cancelled";
cancelledJob.cancelled = true;
for (const segment of cancelledJob.segments) {
  if (segment.dialogueManual !== true) segment.dialogueLLMAttributed = true;
}
manager.jobs.set("llm-attr-test", cancelledJob);
const reattr = await manager.reattributeDialogues("llm-attr-test", { llm: fakeLlm });
assert.ok(
  cancelledJob.segments.some((s) => s.dialogueLLMAttributed === true),
  "cancelled 任务的手动重校验不得被 job.cancelled 守卫拦成空转",
);
assert.ok(reattr.attributed >= 1, "重校验应返回归属段数");

const runningJob = makeJob();
runningJob.status = "running";
manager.jobs.set("llm-attr-test", runningJob);
await assert.rejects(
  () => manager.reattributeDialogues("llm-attr-test"),
  /运行中/,
  "运行中任务应拒绝重校验",
);

const standalone = await manager.attributeStandaloneSegments(makeJob().segments, undefined, {
  llm: fakeLlm,
});
assert.ok(
  standalone.segments.some((s) => s.dialogueLLMAttributed === true),
  "无任务独立校验应直接产出归属结果",
);
assert.match(standalone.summary, /完成/, "独立校验应返回摘要");
const emptyStandalone = await manager.attributeStandaloneSegments(
  [{ index: 1, dialogueDetails: [] }],
  undefined,
  { llm: async () => { throw new Error("不应调用"); } },
);
assert.match(emptyStandalone.summary, /没有需要校验/, "无台词输入应直接跳过不调 LLM");

console.log("台词归属 LLM 整体校验回归测试全部通过（修正/剔除/画外音/标签延续/人工校准保护/失败回退）");
