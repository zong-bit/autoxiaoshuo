import assert from "node:assert";
import { extractDialogueDetails } from "../server/lib/text.js";

const CAST = ["王五", "李四", "老猎户", "母亲", "林晚秋", "李青"];

const noCastCases = [
  ["李青微微一笑：“姑娘这话说的。”", "李青"],
  ["张三说：“你到底去不去？”", "张三"],
  ["“你到底去不去？”张三皱眉道。", "张三"],
  ["王五：明天见。", "王五"],
  ["林晚秋低声道：“别出声。”", "林晚秋"],
  ["陈默拍了拍他的肩膀：“行了。”", "陈默"],
  ["赵局长点点头：“好。”", "赵局长"],
  ["苏瑶转过身：“你跟踪我？”", "苏瑶"],
  ["母亲在厨房里喊：“吃饭了！”", "母亲"],
  ["少年咧嘴一笑：“多谢款待。”", "少年"],
  ["周一鸣：“不可能，我一直在公司。”", "周一鸣"],
  ["“救命啊！”少女的尖叫声划破夜空。", "少女"],
];
for (const [text, expected] of noCastCases) {
  const details = extractDialogueDetails(text);
  assert.ok(details.length >= 1, `应识别台词：${text}`);
  assert.equal(details[0].speaker, expected, `无名单说话人应剥离动作尾巴：${text}`);
}

const emptySpeakerCases = [
  "她轻声问：“疼吗？”",
  "“疼。”她咬着牙答。",
  "他叹了口气：“算了。”",
  "她望着窗外，半晌才开口：“我想走了。”",
  "他压低声音：“跟我来。”",
  "电话那头传来一个沙哑的声音：“把钱准备好。”",
];
for (const text of emptySpeakerCases) {
  const details = extractDialogueDetails(text);
  assert.ok(details.length >= 1, `应识别台词：${text}`);
  assert.ok(
    details.every((item) => !/[，。！？]/.test(item.speaker || "")),
    `代词/电话场景不得产生脏说话人：${text} => ${details[0].speaker}`,
  );
}

const castCases = [
  ["王五对李四说：“你走吧。”", "王五"],
  ["王五朝李四摆摆手：“你走吧。”", "王五"],
  ["“李四，你走吧。”王五叹了口气。", "王五"],
  ["王五看着李四，李四问：“还有事？”", "李四"],
  ["“前面就是黑石寨。”老猎户抽着旱烟，慢悠悠地说。", "老猎户"],
  ["“前面就是黑石寨。”老猎户慢悠悠地说。", "老猎户"],
  ["李青微微一笑：“姑娘这话说的。”", "李青"],
  ["母亲在厨房里喊：“吃饭了！”", "母亲"],
  ["林晚秋低声道：“别出声。”", "林晚秋"],
];
for (const [text, expected] of castCases) {
  const details = extractDialogueDetails(text, CAST);
  assert.ok(details.length >= 1, `应识别台词：${text}`);
  assert.equal(details[0].speaker, expected, `名单场景说话人归属：${text}`);
}

const multi = extractDialogueDetails(
  "宗馨薇皱了皱眉，缓缓说道：“你到底想干什么？”林晨笑了笑：“没什么。”",
  ["宗馨薇", "林晨"],
);
assert.equal(multi.length, 2, "多句台词应全部识别");
assert.equal(multi[0].speaker, "宗馨薇");
assert.equal(multi[1].speaker, "林晨");

const shout = extractDialogueDetails("“别过来！”林晨尖叫着后退。", ["林晨"]);
assert.equal(shout[0]?.speaker, "林晨", "后置归属-动词着后续动作");

console.log("台词归属回归测试全部通过（无名单 12 + 空说话人 6 + 名单 9 + 混合场景）");
