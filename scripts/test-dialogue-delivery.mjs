import assert from "node:assert";
import { extractDialogueDelivery } from "../server/lib/text.js";
import { dialogueDeliveryIssue } from "../server/lib/jobs.js";

const seg2Text = `## 片段2（10-20秒）：女主喊"喂"，磨刀声停
**镜头设计**：
1. 中景（10-14秒）：女主半躺在台子上，面朝内间方向，鼓起勇气喊出很轻的"喂——"
**台词**：
- 宗馨薇（出镜，沙哑，气音，很轻）："喂——"
**声音/环境音**：
- 女主沙哑的"喂——"`;

const delivery = extractDialogueDelivery(seg2Text);
assert.ok(delivery.size > 0, "应提取到演绎标注");
const entry = [...delivery.entries()].find(([quote]) => quote.includes("喂"));
assert.ok(entry, "应包含喂这句台词");
const terms = entry[1].join("；");
assert.ok(terms.includes("气音"), `应含气音标注，实际：${terms}`);
assert.ok(terms.includes("轻声"), `应含轻声标注，实际：${terms}`);
assert.ok(terms.includes("沙哑"), `应含沙哑标注，实际：${terms}`);

const segment = { storyText: seg2Text, dialogueLines: ["喂——"], durationSeconds: 10 };
const badShots = [
  {
    dialogue: "喂——",
    description: "深吸一口气，嘴巴张大幅度，眼神直视画面右侧黑暗处，喊出台词",
  },
];
const issue = dialogueDeliveryIssue(segment, badShots);
assert.ok(issue, "喊叫式镜头描述应被检出");
assert.ok(issue.includes("喂"), "issue 应指明台词");
assert.ok(issue.includes("沙哑") || issue.includes("气音") || issue.includes("轻声"), "issue 应引用原文标注");

const goodShots = [
  {
    dialogue: "喂——",
    description: "喉咙紧绷，嘴唇小幅度开合，用沙哑的气音轻轻吐出台词",
  },
];
const noIssue = dialogueDeliveryIssue(segment, goodShots);
assert.equal(noIssue, null, "按原文音色的镜头描述不应误报");

const shoutText = `男主愤怒地大吼："滚出去！"`;
const shoutDelivery = extractDialogueDelivery(shoutText);
const shoutSegment = { storyText: shoutText, dialogueLines: ["滚出去！"], durationSeconds: 10 };
const shoutShots = [{ dialogue: "滚出去！", description: "他放声吼出台词" }];
assert.equal(dialogueDeliveryIssue(shoutSegment, shoutShots), null, "原文就是喊叫的台词不应触发软音色校验");

console.log("台词演绎链路回归测试全部通过");
