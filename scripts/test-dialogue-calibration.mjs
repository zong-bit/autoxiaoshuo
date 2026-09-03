import { extractDialogueDetails } from "../server/lib/text.js";

const cases = [
  ['比喻/口头禅-叹气引入', '他叹了口气：“你儿子出车祸了，打钱”这八个字，如今成了他嘴边的口头禅。'],
  ['比喻-诈骗话术', '她想起那句“你儿子出车祸了，打钱”般的诈骗话术，只觉得可笑。'],
  ['比喻-比较', '这句话就像“你好”一样普通。'],
  ['短信内容', '手机屏幕上弹出一条消息：“你儿子出车祸了，打钱”。'],
  ['白板文字', '白板上写着“开工大吉”四个大字。'],
  ['招牌文字', '门头的招牌上刻着“福来客栈”四个字。'],
  ['真实台词-带状语说话人', '宗馨薇半睡半醒地嘟囔：“喂……”'],
  ['真实台词-冷冷道', '林晨冷冷道：“你最好想清楚再说。”'],
  ['真实台词-叹气后说话', '他叹了口气：“我真的撑不住了。”'],
  ['冒号脚本格式', '林晨：“现在几点了？”'],
  ['直接引语-后置归属', '“别过来！”林晨尖叫着后退。'],
  ['广播声音', '广播里传来“请乘客有序下车”的声音。'],
  ['正常多句混合', '宗馨薇皱了皱眉，缓缓说道：“你到底想干什么？”林晨笑了笑：“没什么。”'],
];

for (const [label, text] of cases) {
  const result = extractDialogueDetails(text);
  console.log(`[${label}]`);
  console.log(`  原文: ${text}`);
  console.log(`  提取: ${JSON.stringify(result)}`);
  console.log();
}

const check = (label, text, predicate) => {
  const result = extractDialogueDetails(text);
  const ok = predicate(result);
  console.log(`${ok ? "✓" : "✗"} ${label}`);
  if (!ok) console.log(`   实际: ${JSON.stringify(result)}`);
};

check("比喻句（这八个字后缀）被过滤", cases[0][1], (r) => r.length === 0);
check("比喻-诈骗话术被过滤", cases[1][1], (r) => r.length === 0);
check("比喻-比较被过滤", cases[2][1], (r) => r.length === 0);
check("短信内容被过滤", cases[3][1], (r) => r.length === 0);
check("白板文字被过滤", cases[4][1], (r) => r.length === 0);
check("招牌文字被过滤", cases[5][1], (r) => r.length === 0);
check(
  "状语说话人被剥离为名字",
  cases[6][1],
  (r) => r.length === 1 && r[0].text === "喂……" && r[0].speaker === "宗馨薇",
);
check(
  "冷冷道识别说话人",
  cases[7][1],
  (r) => r.length === 1 && r[0].speaker === "林晨",
);
check(
  "叹气后说话-台词保留、代词说话人留空",
  cases[8][1],
  (r) => r.length === 1 && r[0].text === "我真的撑不住了。" && r[0].speaker === "",
);
check(
  "冒号脚本格式识别说话人",
  cases[9][1],
  (r) => r.length === 1 && r[0].speaker === "林晨" && r[0].text === "现在几点了？",
);
check(
  "后置归属识别说话人",
  cases[10][1],
  (r) => r.length === 1 && r[0].text === "别过来！" && r[0].speaker === "林晨",
);
check("广播声音提取且不带无效说话人", cases[11][1], (r) => r.length === 1 && !r[0].speaker);
check(
  "多句混合-两句台词各自归属",
  cases[12][1],
  (r) =>
    r.length === 2 &&
    r[0].text === "你到底想干什么？" &&
    r[0].speaker === "宗馨薇" &&
    r[1].text === "没什么。" &&
    r[1].speaker === "林晨",
);
