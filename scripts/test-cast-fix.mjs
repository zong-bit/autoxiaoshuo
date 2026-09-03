import assert from "node:assert/strict";
import { checkReferenceImages } from "../server/lib/expansion.js";
import { parseScreenplay } from "../server/lib/screenplay.js";

let passed = 0;
function ok(name, fn) {
  fn();
  passed += 1;
  console.log(`  ✓ ${name}`);
}

console.log("群体/泛称角色名过滤（形象图生成）");

const segGuards = {
  scene: "桥洞",
  characters: ["宗馨薇", "三个安保", "女主"],
  storyText: "宗馨薇贴墙观察，三个安保围着女孩，女主手在发抖。",
  characterPositions: [{ name: "宗馨薇", position: "拐角后贴墙", state: "" }],
  dialogueDetails: [],
  imagePrompts: [],
};

ok("「三个安保」（群体指代）不生成形象图", () => {
  const result = checkReferenceImages(segGuards, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(!names.includes("三个安保"), `不应包含三个安保，实际：${names.join("、")}`);
});

ok("「女主」（泛称）不生成形象图", () => {
  const result = checkReferenceImages(segGuards, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(!names.includes("女主"), `不应包含女主，实际：${names.join("、")}`);
});

ok("「众安保」「安保们」「几名安保」等变体同样过滤", () => {
  const segment = { ...segGuards, characters: ["宗馨薇", "众安保", "安保们", "几名安保", "多名安保"] };
  const result = checkReferenceImages(segment, []);
  const names = result.imagePrompts.map((p) => p.name);
  for (const bad of ["众安保", "安保们", "几名安保", "多名安保"]) {
    assert.ok(!names.includes(bad), `${bad} 不应出现`);
  }
});

ok("具体角色名（安保头子）不受影响", () => {
  const segment = { ...segGuards, characters: ["宗馨薇", "安保头子"] };
  const result = checkReferenceImages(segment, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(names.includes("安保头子"));
});

ok("存量脏条目（三个安保 needsGeneration=true）被清除", () => {
  const segment = {
    ...segGuards,
    imagePrompts: [{ type: "character", name: "三个安保", needsGeneration: true, reason: "脏数据", prompt: "x" }],
  };
  const result = checkReferenceImages(segment, []);
  const names = result.imagePrompts.map((p) => p.name);
  assert.ok(!names.includes("三个安保"));
});

console.log("剧本解析：群体站位行剔除 + 泛称别名归一");

const screenplay = `# 雾港·测试剧本

## 全剧角色简表

| 角色 | 性别 | 年龄 | 外貌要点 |
|---|---|---|---|
| 宗馨薇 | 女 | 21岁 | 娇小，155cm，左半脸烧伤疤痕 |
| 安保头子 | 男 | 约35岁 | 方脸，短寸头，右眉白疤 |
| 观澜 | 男 | 无实体 | 脑内声音，画外音，无视觉形象 |

---

# 场景一：桥洞（0-20秒）

## 片段1（0-10秒）：观察

**站位关系**：

- 宗馨薇：桥洞外拐角，贴墙
- 三个安保：桥洞下，围着女孩
- 女主：同宗馨薇

**台词**：

- 女主（内心，不出声）："想救她？"
- 观澜（画外音V.O.，脑内）："别冲动。"
- 安保头子："星币拿来！"
`;

ok("「三个安保」站位行不进 characters/characterPositions", () => {
  const parsed = parseScreenplay(screenplay, { duration: 10 });
  const seg = parsed.segments[0];
  assert.ok(!seg.characters.includes("三个安保"), `characters 不应含三个安保：${seg.characters.join("、")}`);
  assert.ok(!seg.characterPositions.some((p) => p.name === "三个安保"), "站位不应含三个安保");
});

ok("「女主」台词 speaker 归一到简表主角宗馨薇", () => {
  const parsed = parseScreenplay(screenplay, { duration: 10 });
  const seg = parsed.segments[0];
  const speakers = seg.dialogueDetails.map((d) => d.speaker);
  assert.ok(!speakers.includes("女主"), `speaker 不应含女主：${speakers.join("、")}`);
  assert.ok(speakers.includes("宗馨薇"), "女主台词应归到宗馨薇");
});

ok("「女主」站位名归一到宗馨薇", () => {
  const parsed = parseScreenplay(screenplay, { duration: 10 });
  const seg = parsed.segments[0];
  assert.ok(!seg.characters.includes("女主"));
  assert.ok(seg.characters.includes("宗馨薇"));
});

ok("正常说话人（安保头子）不受别名归一影响", () => {
  const parsed = parseScreenplay(screenplay, { duration: 10 });
  const seg = parsed.segments[0];
  const speakers = seg.dialogueDetails.map((d) => d.speaker);
  assert.ok(speakers.includes("安保头子"));
});

ok("画外音角色（观澜）台词保留 speaker 但不进 characters", () => {
  const parsed = parseScreenplay(screenplay, { duration: 10 });
  const seg = parsed.segments[0];
  const guanlanLines = seg.dialogueDetails.filter((d) => d.speaker === "观澜");
  assert.equal(guanlanLines.length, 1, "观澜台词保留");
  assert.ok(!seg.characters.includes("观澜"), "观澜不进出场人物");
});

ok("观澜 cast 标记 voiceOnly=true，宗馨薇带外貌", () => {
  const parsed = parseScreenplay(screenplay, { duration: 10 });
  const byName = new Map(parsed.cast.map((c) => [c.name, c]));
  assert.equal(byName.get("观澜")?.voiceOnly, true);
  assert.match(byName.get("宗馨薇")?.appearance || "", /155cm/);
});

console.log(`\n全部通过：${passed} 项`);
