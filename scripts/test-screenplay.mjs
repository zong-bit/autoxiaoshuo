import assert from "node:assert";
import { parseScreenplay } from "../server/lib/screenplay.js";
import { splitSegmentIntoParts } from "../server/lib/expansion.js";
import { extractDialogueDetails } from "../server/lib/text.js";

const SAMPLE = `场景一：黑市义体诊所 夜

△ 宗馨薇躺在拆解台上，左腿外壳透出蓝光，接缝处滋滋作响。

宗馨薇（皱眉）：这是哪儿？

神秘声音（画外音）：别动。先别管我是谁。

宗馨薇：谁在说话？出来！

神秘声音：你右边地上有块帆布，自己盖好。三分钟后有人来查房。

△ 她咬住嘴唇，右手慢慢摸向腰后。

宗馨薇（低声）：……好。

场景二：诊所外巷口 夜

△ 雨水顺着霓虹灯牌往下淌，一个男人靠在墙边抽烟。

林晨（画外音）：人还活着，就是运气差了点。

△ 他掐灭烟头，转身没入黑暗。`;

// 1. 场景切分与命名
{
  const { segments, scenes, warnings } = parseScreenplay(SAMPLE, { duration: 10 });
  assert.deepStrictEqual(scenes, ["黑市义体诊所 夜", "诊所外巷口 夜"], `场景标题解析：${scenes}`);
  assert.ok(segments.length >= 2, "至少两个分段");
  assert.ok(segments[0].newScene === true, "场景一首段标记 newScene");
  const scene2Head = segments.find((s) => s.scene === "诊所外巷口 夜");
  assert.ok(scene2Head?.newScene === true, "场景二首段标记 newScene");
  assert.ok(segments.every((s) => s.scene === "黑市义体诊所 夜" || s.scene === "诊所外巷口 夜"));
}

// 2. 台词说话人直接归属（核心诉求：不再逐段猜人）
{
  const { segments } = parseScreenplay(SAMPLE, { duration: 10 });
  const all = segments.flatMap((s) => s.dialogueDetails || []);
  assert.ok(all.length >= 6, `台词数 ${all.length} 应 ≥ 6`);
  for (const item of all) {
    assert.ok(String(item.speaker || "").trim(), `台词「${item.text}」必须有说话人`);
  }
  const voLine = all.find((item) => item.text.includes("别动"));
  assert.ok(voLine?.mode === "off" && voLine.voiceover === true, "（画外音）标注生效");
  assert.strictEqual(voLine.speaker, "神秘声音");
  const inner = all.find((item) => item.text === "……好。");
  assert.ok(inner, "低声台词保留");
  assert.strictEqual(inner.speaker, "宗馨薇");
  // 每句台词恰好出现一次（无重复）
  const counts = new Map();
  for (const item of all) counts.set(item.text, (counts.get(item.text) || 0) + 1);
  for (const [text, count] of counts) assert.strictEqual(count, 1, `台词「${text}」出现 ${count} 次`);
}

// 3. 剧本段标记保真：dialogueManual + 跳过 LLM 归属
{
  const { segments } = parseScreenplay(SAMPLE, { duration: 10 });
  for (const segment of segments) {
    if ((segment.dialogueDetails || []).length) {
      assert.ok(segment.dialogueManual === true, "剧本台词段标记 dialogueManual");
      assert.ok(segment.dialogueLLMAttributed === true, "剧本台词段视为已归属");
    }
  }
}

// 4. 拆分子段时剧本台词按内容匹配，不丢不重
{
  const { segments } = parseScreenplay(SAMPLE, { duration: 10 });
  const scene1 = segments.filter((s) => s.scene === "黑市义体诊所 夜");
  const totalDialogue = scene1.reduce((sum, s) => sum + (s.dialogueDetails || []).length, 0);
  const parent = {
    ...scene1[0],
    id: "seg_test",
    dialogueDetails: scene1.flatMap((s) => s.dialogueDetails || []),
  };
  const parts = splitSegmentIntoParts(parent, parent.storyText, 2);
  const redistributed = parts.flatMap((p) => p.dialogueDetails || []);
  assert.strictEqual(redistributed.length, totalDialogue, "拆分后台词总数不变");
  const seen = new Set();
  for (const item of redistributed) {
    assert.ok(!seen.has(item.text), `拆分后台词「${item.text}」不重复`);
    seen.add(item.text);
  }
}

// 5. 格式容错：无场景标题、括号英文标注、△/无△动作行
{
  const loose = `宗馨薇：这是哪儿？
（画外音）林晨：别动。
他抬起头，看了看天。`;
  const { segments, warnings } = parseScreenplay(loose, { duration: 10 });
  assert.ok(segments.length >= 1, "无场景标题也能解析");
  assert.ok(warnings.length >= 1, "缺场景标题给出提示");
  const all = segments.flatMap((s) => s.dialogueDetails || []);
  assert.strictEqual(all[0].speaker, "宗馨薇");
  assert.strictEqual(all[1].mode, "off", "行首（画外音）前缀生效");
  assert.strictEqual(all[1].speaker, "林晨");
  const plain = extractDialogueDetails("宗馨薇：这是哪儿？", ["宗馨薇"]);
  assert.ok(plain.length === 1 && plain[0].speaker === "宗馨薇", "正则提取兼容剧本冒号格式");
}

// 6. 空与纯标题容错
{
  const empty = parseScreenplay("", { duration: 10 });
  assert.strictEqual(empty.segments.length, 0);
  assert.ok(empty.warnings.includes("剧本内容为空"));
  const onlyHeader = parseScreenplay("场景一：客厅 夜", { duration: 10 });
  assert.strictEqual(onlyHeader.segments.length, 0, "只有标题没有内容 → 0 段");
}

// ===== 结构化分镜剧本（Markdown 格式：# 场景 / ## 片段 / **站位关系** 等）=====

const STRUCTURED = `# 雾港·全本分镜剧本

## 全剧角色简表

| 角色 | 性别 | 年龄 | 外貌要点 |
|---|---|---|---|
| 宗馨薇 | 女 | 21岁 | 娇小，155cm，小圆脸，左半脸毁容有烧伤疤痕，左腿金属义肢 |
| 观澜 | 男 | 无实体 | 脑内声音，画外音，无视觉形象 |
| 磨刀人A（义体贩） | 男 | 约45岁 | 壮实，178cm，围深褐油污围裙，方脸横疤 |

# 场景一：黑市义体铺（0-60秒）

> **场景风格**：狭长铁皮屋，水泥地面有油污，中央不锈钢拆解台，头顶青白冷光。

## 片段1（0-10秒）：醒来，发现义肢

**场景**：义体铺前厅（新场景）

**镜头分解**：

1. 特写睁眼（0-2秒）：女主眼睛，从模糊到清晰
2. 切腿（2-4秒）：主观镜头，视线向下看到左腿金属外壳
3. 拉远全景（6-10秒）：前厅全貌，女主躺在中央铁台上

**站位关系**：

- 宗馨薇：前厅中央拆解台上，仰面平躺
- 磨刀人A：内间，画面深处偏左，背对前厅
- 红色光带：从墙上扫下（非人物）

**动作表现**：

- 被冷却液气味呛醒，轻轻抽气
- 右手无意识抓住台沿

**台词**：无

**表情**：

- 醒来迷茫，瞳孔收缩

## 片段2（10-20秒）：喊"喂"

**场景**：同前厅

**镜头分解**：

1. 中景（10-14秒）：女主半撑起一点，喊出"喂——"

**站位关系**：

- 宗馨薇：台子上，身体半撑起

**台词**：

- 宗馨薇（出镜，沙哑，气音）："喂——"
- 观澜（画外音V.O.，脑内）："别动。先别管我是谁。"

# 场景二：雾港街巷（60-120秒）

> **场景风格**：狭窄巷子，灰蓝色雨雾，霓虹招牌红紫光晕。

## 片段3（60-70秒）：冲出

**站位关系**：

- 宗馨薇：巷子里，刚爬起
- 磨刀人A：卷帘门处，在身后追

**动作表现**：

- 义肢跑几步就软，摔得狼狈

**台词**：

- 宗馨薇（内心，不出声）："想跑。"

# 全剧总览

| 时间 | 场景 | 内容 |
|---|---|---|
| 0-10s | 义体铺 | 醒来 |`;

// 7. 结构化剧本：场景/片段/时间轴
{
  const { segments, scenes, cast } = parseScreenplay(STRUCTURED, { duration: 10 });
  assert.strictEqual(scenes.length, 2, `场景数 ${scenes.length}`);
  assert.deepStrictEqual(scenes, ["黑市义体铺", "雾港街巷"]);
  assert.strictEqual(segments.length, 3, `分段数 ${segments.length}`);
  assert.strictEqual(segments[0].durationSeconds, 10);
  assert.strictEqual(segments[0].startTime, "00:00", `片段1起始 ${segments[0].startTime}`);
  assert.strictEqual(segments[2].startTime, "01:00", `片段3起始（60秒）${segments[2].startTime}`);
  assert.ok(segments[0].newScene === true && segments[1].newScene === false, "场景内延续段不标新场景");
  assert.ok(segments[2].newScene === true, "场景二首段标新场景");
  assert.ok(segments[0].sceneDurationSeconds === 60, "场景总时长取自标题（0-60秒）");
}

// 8. 角色表解析：括号别名归一 + 画外音角色无形象
{
  const { cast, segments } = parseScreenplay(STRUCTURED, { duration: 10 });
  const names = cast.map((c) => c.name);
  assert.ok(names.includes("磨刀人A"), `括号别名归一：${names.join(",")}`);
  assert.ok(!names.includes("磨刀人A（义体贩）"), "全名不应重复入表");
  const guanlan = cast.find((c) => c.name === "观澜");
  assert.ok(guanlan?.voiceOnly === true, "观澜识别为无实体画外音角色");
  // 观澜不进 characters、不发生成图提示
  const seg2 = segments[1];
  assert.ok(!seg2.characters.includes("观澜"), "画外音角色不进出场人物");
  const charPrompts = segments.flatMap((s) => s.imagePrompts).filter((p) => p.type === "character");
  assert.ok(!charPrompts.some((p) => p.name === "观澜"), "画外音角色不生成设定图");
  assert.ok(charPrompts.some((p) => p.name === "宗馨薇" && p.prompt.includes("155cm")), "角色图提示词包含外貌表细节");
  assert.ok(charPrompts.some((p) => p.name === "磨刀人A"), "站位人物按归一名字发生成提示");
}

// 9. 站位关系 → characterPositions（非人物行剔除，姿态识别）
{
  const { segments } = parseScreenplay(STRUCTURED, { duration: 10 });
  const seg1 = segments[0];
  const pos = seg1.characterPositions;
  assert.strictEqual(pos.length, 2, `站位人数 ${pos.length}（红色光带应剔除）`);
  const zong = pos.find((p) => p.name === "宗馨薇");
  assert.ok(zong, "宗馨薇站位存在");
  assert.ok(zong.position.includes("拆解台"), `站位文本保留：${zong.position}`);
  assert.strictEqual(zong.state, "仰卧平躺", "仰面平躺姿态识别");
  const mo = pos.find((p) => p.name === "磨刀人A");
  assert.ok(mo?.position.includes("内间"), "磨刀人A按归一名字匹配站位");
}

// 10. 台词：剧本说话人直接归属 + 画外音/心声 + 表演标注保留
{
  const { segments } = parseScreenplay(STRUCTURED, { duration: 10 });
  const seg2 = segments[1];
  assert.strictEqual(seg2.dialogueDetails.length, 2);
  const [out, vo] = seg2.dialogueDetails;
  assert.strictEqual(out.speaker, "宗馨薇");
  assert.strictEqual(out.text, "喂——", `引号剥离：${out.text}`);
  assert.ok(out.note.includes("沙哑"), `表演标注保留：${out.note}`);
  assert.strictEqual(vo.speaker, "观澜");
  assert.strictEqual(vo.mode, "off", "（画外音V.O.）标注生效");
  const seg3 = segments[2];
  const inner = seg3.dialogueDetails[0];
  assert.strictEqual(inner.mode, "inner", "（内心，不出声）识别为心声");
  assert.ok(seg3.dialogueManual === true, "剧本台词段人工保真标记");
}

// 11. 元数据不被误认为台词；总览表忽略；镜头行解析
{
  const { segments } = parseScreenplay(STRUCTURED, { duration: 10 });
  for (const segment of segments) {
    for (const item of segment.dialogueDetails) {
      assert.ok(!/^\*|场景|镜头|站位/.test(item.speaker), `「${item.speaker}」是元数据误判`);
    }
  }
  assert.strictEqual(segments.length, 3, "全剧总览表格不计入分段");
  const seg1 = segments[0];
  assert.ok(seg1.screenplayShots.length === 3, `镜头分解解析 ${seg1.screenplayShots.length} 个`);
  assert.strictEqual(seg1.screenplayShots[0].camera, "特写睁眼");
  assert.ok(seg1.screenplayShots[0].cameraDesc.includes("模糊到清晰"));
  assert.ok(seg1.storyText.includes("【镜头分解】"), "storyText 包含镜头分解（供丰富 LLM 使用）");
  assert.ok(seg1.storyText.includes("狭长铁皮屋"), "场景风格注入首段 storyText");
  const scenePrompts = segments.filter((s) => s.imagePrompts.some((p) => p.type === "scene"));
  assert.strictEqual(scenePrompts.length, 2, "每个场景一个场景图提示");
  const blackMarket = segments[0].imagePrompts.find((p) => p.type === "scene");
  assert.ok(blackMarket.prompt.includes("狭长铁皮屋"), "场景图提示词包含风格描述");
}

console.log("剧本直入回归测试全部通过（场景切分/说话人归属/画外音/保真标记/拆分去重/格式容错/结构化分镜剧本）");
