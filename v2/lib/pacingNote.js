// 节奏观察（用户 2026-11-02）：程序对剧本**只提醒**，不判定、不阻断、不改写。
//
// 为什么只提醒：模型的判断力靠测试验证，程序的价值是把它**看不见的结构事实**摊到眼前
//   （这场戏有多少个变化点、铺在多少秒上、平均几秒一次），而不是替它下"不合格、重写"的命令。
//   措辞一律是"观察到…，你可以看看要不要…"——一旦写成命令句，模型很容易被点一下就机械照改，
//   把原本有意的慢镜头/留白也一并改掉。
//
// 统计口径（只数结构行，不读语义）：
//   · 场次头：`1-1 场景名 夜/外`
//   · 动作行：以 `△` 开头
//   · 台词行：`人物：台词` / `OS（人物）：…` / `VO：…`
//   · 转场行：整行是 `[硬切]` 这类方括号标记
//   变化点 ≈ 动作行 + 台词行 + 转场行（每一行都假定观众看到/听到一个新信息）。
const SCENE_HEAD = /^\s*(\d+)\s*[-–—]\s*(\d+)\s+\S/;
const ACTION_LINE = /^\s*△/;
const TRANSITION_LINE = /^\s*\[[^\]]+\]\s*$/;
const DIALOGUE_LINE = /^\s*([^：:\n]{1,20})\s*[：:]\s*\S/;
// 剧本里的固定结构行/元信息行，不算"信息变化"。
const META_PREFIX = /^\s*(作品名|目标时长|画幅|风格|剧情梗概|人物|本集结束点|创作说明)\s*[：:]/;

export function checkPacing(text, targetSeconds) {
  const raw = String(text || "");
  const target = Number(targetSeconds) > 0 ? Math.round(Number(targetSeconds)) : 0;
  const lines = raw.split(/\r?\n/);
  // 只统计正文：从第一个场次头开始，到「## 创作说明」为止（梗概/说明不属于可拍内容）。
  let start = lines.findIndex((l) => SCENE_HEAD.test(l));
  if (start < 0) start = 0;
  let end = lines.findIndex((l, i) => i > start && /^\s*##\s*创作说明/.test(l));
  if (end < 0) end = lines.length;

  const scenes = [];
  let actionLines = 0;
  let dialogueLines = 0;
  let transitions = 0;
  let current = null;
  for (let i = start; i < end; i += 1) {
    const line = lines[i];
    if (SCENE_HEAD.test(line)) {
      current = { head: line.trim(), beats: 0 };
      scenes.push(current);
      continue;
    }
    if (!line.trim()) continue;
    let isBeat = false;
    if (ACTION_LINE.test(line)) { actionLines += 1; isBeat = true; }
    else if (TRANSITION_LINE.test(line)) { transitions += 1; isBeat = true; }
    else if (!META_PREFIX.test(line) && DIALOGUE_LINE.test(line)) { dialogueLines += 1; isBeat = true; }
    if (isBeat && current) current.beats += 1;
  }
  const beats = actionLines + dialogueLines + transitions;
  const secondsPerBeat = target && beats ? Number((target / beats).toFixed(1)) : null;
  const hasEnd = /本集结束点\s*[：:]/.test(raw);

  // 观察句（不是判定）：每条都留"如果你是有意的，可以保留"的余地。
  const notes = [];
  if (!scenes.length) {
    notes.push("没识别到场次头（形如「1-1 场景名 夜/外」）——下游按场切分时可能拿不到边界，你看看是不是格式需要补一行。");
  }
  if (!hasEnd) {
    notes.push("没看到「本集结束点」这一行——它只是给下游一个收束位置，如果你是有意省略的可以不管。");
  }
  if (secondsPerBeat != null) {
    if (secondsPerBeat > 4) {
      notes.push(`约 ${beats} 个变化点铺在 ${target} 秒上，平均 ${secondsPerBeat} 秒一次；短视频常见 2–3 秒一次，你看看这几段慢是不是刻意的留白，还是可以提前一点。`);
    } else if (secondsPerBeat < 1.2) {
      notes.push(`平均 ${secondsPerBeat} 秒一次变化，密度偏高，你看看台词/动作是不是还来得及被看清。`);
    }
  }
  if (scenes.length >= 3 && beats > 0) {
    const longest = scenes.reduce((a, b) => (b.beats > a.beats ? b : a), scenes[0]);
    const share = longest.beats / beats;
    if (share > 0.6) {
      notes.push(`最长的一场（${longest.head}）占了本集约 ${Math.round(share * 100)}% 的变化点，你看看其余场次是不是太轻了。`);
    }
  }

  return {
    targetSeconds: target || null,
    scenes: scenes.length,
    actionLines,
    dialogueLines,
    transitions,
    beats,
    secondsPerBeat,
    notes,
  };
}
