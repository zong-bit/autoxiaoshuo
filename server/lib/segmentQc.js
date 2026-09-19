// 分段全局质检（A12 台词归属 / A13 导演细化）
//
// 为什么是"全局一次"而不是"逐段各查一次"：跨段连贯的问题**只在两段之间**才看得见
// （上一段尾帧状态 vs 下一段开头站位），逐段看局部永远发现不了。所以把**全部分段**的
// 紧凑摘要一次性交给逻辑审查模型，让它站在全片视角找矛盾。
//
// 为什么是"紧凑摘要"而不是完整细化结果：34 段的完整 shots/performance/position 约 3—5 万字，
// 输入塞得下，但模型要一并返回修正值，输出极易撞截断；摘要每段约 200 字，全片才 7 千字，
// 既能一次看完全片，输出又只有"问题段 + 要改的字段"。
//
// 闭环（用户 2026-09-12 定稿）：审查 → 发现问题**直接给修正值**（不是打回重做）→ 程序化回写
// → 用修正后的结果再跑一轮复核 → 两轮仍不过则**求助总控（导演）拍板**；
// 有可执行方向就照做，只有**导演也判定无法继续**（degrade/none）才停拍，绝不静默放行。
import { chatJsonLogic } from "./llm.js";
import { agentConsult } from "./agent.js";
import { normalizeCharacterPositions, normalizeStateChanges } from "./job/dialogue.js";
import { segmentContinuityKind } from "./job/chains.js";

const MAX_ROUNDS = 2;

// ---------- 通用 ----------

function normalizeIssues(parsed, count) {
  const list = Array.isArray(parsed?.issues) ? parsed.issues : [];
  return list
    .map((item) => ({
      index: Number(item?.index),
      problem: String(item?.problem || "").trim().slice(0, 300),
      ...(item?.fixes && typeof item.fixes === "object" ? { fixes: item.fixes } : {}),
      ...(item?.fix && typeof item.fix === "object" ? { fix: item.fix } : {}),
    }))
    .filter((item) => Number.isFinite(item.index) && item.index >= 1 && item.index <= count && item.problem);
}

// 通用闭环：checkOnce(externalHint) → 有问题就 applyFixes 写回 → 再复核一轮
// → 两轮仍不过则**求助总控（导演）拍板**（见 escalateToDirector）。
// 返回 { ok, rounds, issues, ... }：ok:false 且 directorStopped 才是"该停任务"。
async function runQcRounds({ job, settings, signal, label, report, checkOnce, applyFixes, escalate }) {
  let last = [];
  // 质检自己的**对话历史**：每轮把"它自己报出来的那批问题"记成 assistant 消息。
  // 为什么必须有：此前每轮 checkOnce 都是**从零重扫**——修好一批又"发现"一批，问题数越修越多
  // （实测 2 → 5 → 7，导演最后在信息不全的情况下判"无法继续"把任务停了）。
  // 有了历史，下一轮它只报"仍然没解决的 + 真正新出现的"，不再把已修好的换个说法重新提。
  const qcHistory = [];
  for (let round = 1; round <= MAX_ROUNDS; round += 1) {
    if (signal?.aborted || job.cancelled) return { ok: true, aborted: true, rounds: round - 1, issues: [] };
    try {
      last = await checkOnce("", qcHistory);
    } catch (error) {
      // 质检链路不可用不退化成"假装通过"：明确报警，交给调用方决定（不阻断任务）
      report("warning", `${label} 第 ${round} 轮质检失败（${String(error?.message || error).slice(0, 120)}），本轮跳过`);
      return { ok: true, unavailable: true, rounds: round - 1, issues: [] };
    }
    if (!last.length) {
      report("status", `${label} 第 ${round} 轮质检通过：未发现矛盾`);
      return { ok: true, rounds: round, issues: [] };
    }
    report(
      "warning",
      `${label} 第 ${round} 轮质检发现 ${last.length} 处问题：\n${last.map((it) => `  第${it.index}段：${it.problem}`).join("\n")}`,
    );
    // 记录本轮（user 在前保证 messages 以 user 开头）：下一轮它记得自己报过哪些段
    qcHistory.push({ role: "user", content: `【第 ${round} 轮质检】全片分段摘要同上，以下是本轮你报出的问题。` });
    qcHistory.push({
      role: "assistant",
      content: last.map((it) => `第${it.index}段：${it.problem}`).join("\n") || "（未发现问题）",
    });
    if (round === MAX_ROUNDS) break; // 最后一轮不再自行修正，把残留问题交给导演
    await applyFixes(last);
  }
  return await escalateToDirector({ job, settings, signal, label, report, issues: last, checkOnce, applyFixes, escalate, qcHistory });
}

// 两轮自动修正仍不过 → 求助总控（导演）拍板。
// **只有导演也判定无法继续才停任务**（用户 2026-09-12 定稿）：
//   promptFix / adjustLayout + 修正方向 → 按导演指示再改一轮，改完复核
//   relax                              → 放宽标准、带风险放行，继续（遗留问题记入已知风险）
//   degrade / none                     → 导演确认无法解决 → 返回 directorStopped，由调用方停拍
//   总控不可用（未配置 / 求助失败）      → **不停拍**（"没有导演意见"不等于"导演认为无解"），只报警告继续
async function escalateToDirector({ job, settings, signal, label, report, issues, checkOnce, applyFixes, escalate, qcHistory = [] }) {
  if (job.cancelled || signal?.aborted) return { ok: true, aborted: true, rounds: MAX_ROUNDS, issues };
  const detail = issues.map((it) => `第${it.index}段：${it.problem}`).join("\n");
  report("warning", `${label} 两轮自动修正后仍有 ${issues.length} 处问题，已求助总控（导演）拍板`);
  // 把"前几轮各报了什么"一并给导演：它才能判断这是**同一个问题反复出现**（改不动）
  // 还是**每轮都在换新要求**（质检自己在漂），两者该给的建议完全不同。
  const roundsRecord = qcHistory
    .filter((m) => m.role === "assistant")
    .map((m, i) => `第${i + 1}轮：${m.content}`)
    .join("\n");
  const consulted = await agentConsult({
    job,
    settings,
    kind: escalate.kind,
    materials: {
      question:
        `${label}连续两轮自动修正后仍有 ${issues.length} 处问题（如上）。请拍板：` +
        "promptFix＝按你的修正建议再改一轮；relax＝放宽标准、带风险放行；degrade/none＝确认无法解决，停止任务交人工。",
      verifyIssues: `${detail.slice(0, 700)}${roundsRecord ? `\n【各轮质检记录】${roundsRecord.slice(0, 500)}` : ""}`,
      ...escalate.materials,
    },
    onEvent: (m) => report("agent", `【总控】${m}`),
  });
  if (!consulted) {
    report("warning", `${label} 两轮仍不过，且总控不可用（未配置或求助失败）——按现状继续，不停任务`);
    return { ok: true, directorUnavailable: true, rounds: MAX_ROUNDS, issues };
  }
  const action = consulted?.decision?.action;
  const hint = String(consulted?.decision?.detail || "").trim();
  if ((action === "promptFix" || action === "adjustLayout") && hint) {
    report("status", `${label} 导演给出修正方向（${action}）：${hint.slice(0, 200)}`);
    // 导演这一轮**只针对已经报出的那批问题**：提示里写死处理范围，事后也只核对原清单是否解决。
    // 为什么：原先每轮都是开放式重扫，修好一批又"发现"一批，问题数越修越多
    // （实测 2 → 5 → 7，最后导演在信息不全的情况下判"无法继续"把任务停了）。
    // 复核时新报出来的问题只记录、不阻断（记入已知风险，交人工）。
    const known = new Set(issues.map((it) => Number(it.index)));
    try {
      const directed = await checkOnce(
        `（导演指示，最高优先，必须按它修正）${hint}\n本轮只处理上面已经报出的第 ${[...known].join("、")} 段，不要新增其它段的问题。`,
        qcHistory,
      );
      if (directed.length) await applyFixes(directed);
      const recheck = await checkOnce("", qcHistory);
      const remaining = recheck.filter((it) => known.has(Number(it.index)));
      const fresh = recheck.filter((it) => !known.has(Number(it.index)));
      if (fresh.length) {
        report(
          "warning",
          `${label} 复核时另报出 ${fresh.length} 处新问题（${fresh.map((it) => `第${it.index}段`).join("、")}），按"只记录不阻断"处理，已记入已知风险`,
        );
        job.knownRisks = [
          ...(job.knownRisks || []),
          {
            stage: label,
            reason: fresh.map((it) => `第${it.index}段：${it.problem}`).join("\n").slice(0, 500),
            at: new Date().toISOString(),
          },
        ];
      }
      if (!remaining.length) {
        report("status", `${label} 按导演指示修正后，原报问题已全部解决`);
        return { ok: true, rounds: MAX_ROUNDS + 2, issues: [], directed: true, fresh: fresh.length };
      }
      report("warning", `${label} 按导演指示修正后，原报问题仍有 ${remaining.length} 处未解决`);
      // 导演给的是"再改一轮"（promptFix/adjustLayout），**不是**"确认无解"（degrade/none）——
      // 按定稿规则不能因此停拍。实测：质检要求"补一条漏归属的台词"，而修正通道当时改不动这类"新增"，
      // 两轮下来必然残留 → 过去直接停任务（白跑一整轮）。现在改为带风险放行 + 登记已知风险，交人工在注册表面板处理。
      job.knownRisks = [
        ...(job.knownRisks || []),
        {
          stage: label,
          reason: `导演指示修正后仍残留 ${remaining.length} 处：${remaining.map((it) => `第${it.index}段：${it.problem}`).join("；")}`.slice(0, 600),
          at: new Date().toISOString(),
        },
      ];
      report(
        "warning",
        `${label} 导演未判定无解 → 带风险放行，残留问题已记入已知风险：${remaining.map((it) => `第${it.index}段`).join("、")}`,
      );
      return { ok: true, rounds: MAX_ROUNDS + 2, issues: remaining, directed: true, relaxed: true };
    } catch (error) {
      report("warning", `${label} 按导演指示修正时出错（${String(error?.message || error).slice(0, 120)}），转停拍交人工`);
      return { ok: false, directorStopped: true, rounds: MAX_ROUNDS, issues, directed: true };
    }
  }
  if (action === "relax") {
    report("warning", `${label} 导演判定放宽标准：带风险放行（遗留问题已记入已知风险）`);
    job.knownRisks = [
      ...(job.knownRisks || []),
      { stage: label, reason: detail.slice(0, 500), at: new Date().toISOString() },
    ];
    return { ok: true, rounds: MAX_ROUNDS, issues, relaxed: true };
  }
  // degrade / none / 其它 → 导演确认无法解决
  return { ok: false, directorStopped: true, rounds: MAX_ROUNDS, issues };
}

// ---------- A13 导演细化：跨段连贯性 ----------

const CONTINUITY_SYSTEM = `你是短片的**连贯性审查员**，只做一件事：检查**相邻分段之间**的开场能不能接上上一段的结尾。
你会一次拿到全片所有分段（按时间顺序）。每段给出：本段开头依据（首镜 + 正文首句）、本段开头站位、本段结尾状态（尾帧预测）、本段结尾站位、状态摘要。

**比对方式（只能这样比，别的比法一律算误报）**：
- 拿「第 N 段的**本段结尾状态**」去比「第 N+1 段的**本段开头依据 / 本段开头站位**」。
- ⚠️ 绝对不要把「第 N+1 段的**尾帧预测**」当成它的开头——那是**该段自己演完之后**的状态，不是开场。
  实测事故：一次 7 条打回全部是这么产生的（例如"#7 结尾平躺，#8 变成头埋进帆布"，那句话其实来自 #8 自己的
  尾帧预测，而 #8 的正文里明明白白写着"她抓起帆布披在肩上…把头埋低"）。

**只有下列情况算矛盾（其余一律不报）**：
1. 同一空间、同一时刻，同一人物的状态互斥，且两段之间没有换场、没有时间跳跃，下一段的正文/首镜也没写任何动作过程。
   例：上一段结尾"平躺在台面"，下一段开头依据是"站立行走"，而下一段正文里没有起身。
2. 相对位置或朝向自相矛盾：上一段结尾"两人面对面"，下一段开头依据却是"只看到对方背影"，且没有转身交代。
3. 人物凭空出现或消失：上一段在场的人下一段不再出现，正文也解释不了（离场/被遮挡/换场）。

**明确不算矛盾（不要报）**：
- 段与段之间是**剪辑切点**：切镜、跳切、省略过程都是正常电影语言。**不要求**上一段把过渡动作演完，
  也**不要求**本段补一段"过渡镜头"。
- 只要下一段的正文或首镜里写了动作过程（起身、坐起、转身、走过去、扑进去、爬出来…），就算已经交代过渡。
- 标了换场或时间跳跃的相邻段，**允许状态任意重置**，一律不报。
- 字段写"（未写）"只表示这段没给这个信息，不要因为"没写"就判为矛盾。
- 不要因文风、措辞、排版差异挑刺。

**宁可少报，也不要编造矛盾。** 确实有矛盾时，给出可直接写回的修正值（只填你确实要改的字段）：
- prevTailFramePrediction：修正后的**上一段**结尾状态（写清方位、朝向、接触部位、姿态、景别）。
- characterPositions：修正后的**本段开头**站位，元素 {"name":"人物","position":"位置","state":"姿态"}。
- nextStateSummary：修正后的**本段**状态摘要（一句话）。
- stateChanges：**本段**状态变化，元素 {"character":"人物","from":"起始状态","to":"结束状态","action":"过渡动作"}。

只输出 JSON，不要任何解释文字：
{
  "issues": [
    { "index": 段号(从1开始，指有问题的**本段**), "problem": "矛盾一句话（说清和哪一段的哪个状态冲突）", "fixes": { "characterPositions": [{"name":"...","position":"...","state":"..."}] } }
  ]
}
没有任何矛盾时输出 {"issues": []}。`;

function continuityDigest(segments) {
  return segments
    .map((s, i) => {
      const render = (list) =>
        (Array.isArray(list) ? list : [])
          .map((p) => `${p?.name || "?"}：${[p?.state, p?.position].filter(Boolean).join(" ")}`)
          .filter(Boolean)
          .join("；");
      // 本段开头的**真实依据**：首镜的动作/表演 + 正文首句。此前摘要里只有"结尾"，质检拿不到开头，
      // 只能把下一段自己的尾帧预测当开头，于是把"整段内本来就会发生的动作"全判成"缺过渡"。
      const firstShot = Array.isArray(s.shots) && s.shots.length ? s.shots[0] : null;
      const opening = [
        firstShot
          ? `首镜${firstShot.camera ? `（${firstShot.camera}）` : ""}：${[firstShot.action, firstShot.performance].filter(Boolean).join("；") || "（未写）"}`
          : "（本段没有分镜）",
        `正文首句：${String(s.storyText || "").trim().slice(0, 60) || "（未写）"}`,
      ].join("\n   ");
      // "允许状态任意重置、不必衔接"**只适用于与上一段毫无关系的硬启动新场景**；
      // 换地点但接着演、段内换场（回忆/想象闪回）都仍然接上一段尾帧，必须衔接——
      // 用户 2026-09-17 定稿：「除硬启动新场景外一律延续尾帧，否则会导致人物关系跳变」。
      // 此前这里看的是 newScene 标志，等于告诉质检"换场段可以随便重置状态"，
      // 把真正的衔接缺陷放过去了。
      const reset = [
        segmentContinuityKind(segments, i) === "hardCut" ? "硬启动新场景" : "",
        s.timeSkip ? "时间跳跃" : "",
      ].filter(Boolean).join("+");
      return [
        `#${i + 1}【场景：${s.scene || "-"}${reset ? `；${reset}——允许状态任意重置，不必衔接` : ""}】`,
        `本段开头依据：\n   ${opening}`,
        `本段开头站位：${render(s.characterPositions) || "（未写）"}`,
        `本段结尾状态（尾帧预测，⚠️这只代表本段**结尾**，不是开头）：${String(s.tailFramePrediction || "").slice(0, 160) || "（未写）"}`,
        `本段结尾站位：${render(s.endingPositions) || "（未写）"}`,
        `状态摘要（传给下一段用）：${String(s.nextStateSummary || "").slice(0, 90) || "（未写）"}`,
      ].join("\n");
    })
    .join("\n\n");
}

function applyContinuityFixes(segments, issues) {
  let applied = 0;
  for (const it of issues) {
    const idx = Number(it.index) - 1;
    const segment = segments[idx];
    const fx = it.fixes;
    if (!segment || !fx || typeof fx !== "object") continue;
    // 下面这些字段的归属都是「本段」
    if (typeof fx.nextStateSummary === "string" && fx.nextStateSummary.trim()) {
      segment.nextStateSummary = fx.nextStateSummary.trim().slice(0, 400);
      applied += 1;
    }
    if (Array.isArray(fx.characterPositions) && fx.characterPositions.length) {
      segment.characterPositions = normalizeCharacterPositions(fx.characterPositions);
      applied += 1;
    }
    if (Array.isArray(fx.endingPositions) && fx.endingPositions.length) {
      segment.endingPositions = normalizeCharacterPositions(fx.endingPositions);
      applied += 1;
    }
    if (Array.isArray(fx.stateChanges) && fx.stateChanges.length) {
      segment.stateChanges = normalizeStateChanges(fx.stateChanges);
      applied += 1;
    }
    // 「上一段结尾」必须写到上一段身上。此前不管字段含义一律写进 segments[index-1]，
    // 于是"上一段结尾状态"被写进了**本段**的尾帧预测 —— 本段的结尾被改成了别段的结尾，
    // 又跟下一段对不上，问题数越修越多（实测 2 → 5 → 7，最后误判"无法继续"停拍）。
    // 兼容旧字段名 tailFramePrediction（原提示词里它的含义也是"上一段结尾状态"）。
    const prevTail = fx.prevTailFramePrediction ?? fx.tailFramePrediction;
    if (idx > 0 && typeof prevTail === "string" && prevTail.trim()) {
      segments[idx - 1].tailFramePrediction = prevTail.trim().slice(0, 600);
      applied += 1;
    }
  }
  return applied;
}

export async function runContinuityQc({ job, settings, signal, report = () => {} }) {
  const segments = job.segments || [];
  if (segments.length < 2) return { ok: true, rounds: 0, issues: [] };
  return runQcRounds({
    job,
    settings,
    signal,
    label: "连贯性质检",
    report,
    checkOnce: async (extra = "", history = []) => {
      const parsed = await chatJsonLogic({
        system: CONTINUITY_SYSTEM,
        user: `全片分段摘要（按时间序，共 ${segments.length} 段）：\n\n${continuityDigest(segments)}${extra ? `\n\n${extra}` : ""}${history.length ? "\n\n【复核提示】上面是你前几轮报过的问题。本轮是修正后的最新版本：已修好的不要再报（换个说法也不算新问题），只报**仍然存在**的和**真正新出现**的。" : ""}`,
        settings,
        signal,
        history,
      });
      return normalizeIssues(parsed, segments.length);
    },
    applyFixes: async (issues) => applyContinuityFixes(segments, issues),
    escalate: { kind: "segmentContinuity", materials: {} },
  });
}

export { CONTINUITY_SYSTEM, continuityDigest, applyContinuityFixes };

// ---------- A12 台词归属：说话人与口型分类 ----------

const DIALOGUE_SYSTEM = `你是短片的**台词归属审查员**，只做一件事：复核每个分段的台词归属是否正确。你会一次拿到全片含台词分段的摘要（按时间顺序），逐段核对。

判定要点（只报真正的错误，不要因措辞、标点差异挑刺）：
1. 说话人必须是**人物名单里的人**。只有当名单里确实没有对应角色时，才允许用一个固定的描述性声音标签。
   注意（实测事故）：原文写「那声音说」时，若人物名单里已经有对应的"无实体（仅声音出场）"角色（例如全片只有一个
   只闻其声的角色），说话人**必须写成那个角色的名字**，不要另造「神秘声音」这类标签——那会把同一个声音拆成两个名字。
   出现代词或脏短语（他/她/我/你/一个/那声音/某人/对方）当 speaker 一律算错误；占位符（如「（未定）」）也算错误。
2. 说话人不能张冠李戴：台词必须来自原文中该角色的引号对白；原文里明确是谁说的，不能安到别人头上。
3. 口型三分类必须正确，这决定视频里人物嘴动不动：
   - speech＝画面内角色开口说出（要口型）；
   - inner＝心声/心理活动（人不开口，嘴唇全程不动）；
   - off＝画外/无实体（电话另一端、广播、隔壁、未露面者、回忆闪回、信件朗读、旁白）。
   若该段在场人物里列有此人，则只允许 speech 或 inner，禁止 off。
   **例外（优先于上一条）**：人物名单里标了「无实体（仅声音出场）」的角色（脑内的声音、电话/广播里的声音）
   一律判 off —— 它们本来就没有身体、不可能开口对口型；即使它被列进了在场人物，也不受上一条约束，
   不要为了满足上一条把它改成 speech/inner（实测这条规则冲突导致质检两轮自相矛盾、白烧两轮模型调用）。
   分组表述：说话人为无实体角色 → off；有实体角色且在画面内 → speech；有实体角色但纯内心活动 → inner。
4. 台词必须是原文里真实存在的话：凭空编造、改写、增删字一律算错误。
5. 原文引号里不是人说的话（落款签名、招牌、书名、编号、价目牌）不应作为台词保留。

对每处错误，给出**可直接写回的修正值**（只列你要改的台词）：
fixes.lines：数组，元素 {"text":"该台词的原文（逐字照抄，用于定位）", "speaker":"修正后的说话人", "mode":"speech|inner|off"}。
只想改说话人就只填 speaker，只想改分类就只填 mode。

只输出 JSON，不要任何解释文字：
{
  "issues": [
    { "index": 段号(从1开始), "problem": "错误一句话", "fixes": { "lines": [ { "text": "...", "speaker": "...", "mode": "speech" } ] } }
  ]
}
没有任何错误时输出 {"issues": []}。**宁可少报也不要编造错误**：摘要里没给出的台词不要凭空判错。`;

const MODE_VALUES = new Set(["speech", "inner", "off"]);

function dialogueDigest(segments) {
  return segments
    .map((s, i) => {
      const lines = Array.isArray(s.dialogueDetails) ? s.dialogueDetails : [];
      if (!lines.length) return "";
      const rendered = lines
        .map((line) => {
          const mode = MODE_VALUES.has(String(line?.mode)) ? String(line.mode) : line?.voiceover === true ? "off" : "speech";
          return `  ·「${String(line?.text || "").slice(0, 60)}」→ 说话人：${String(line?.speaker || "（未定）")}｜分类：${mode}`;
        })
        .join("\n");
      return [
        `#${i + 1}【场景：${s.scene || "-"}】在场人物：${(s.characters || []).join("、") || "（未写）"}`,
        `本段原文：${String(s.storyText || "").slice(0, 600)}`,
        `已归属台词：\n${rendered}`,
      ].join("\n");
    })
    .filter(Boolean)
    .join("\n\n");
}

// 台词文本的归一化比对（去空白与标点）：用于"这句话能不能在本段原文里逐字找到"
const LINE_PUNCT = /[\s，。、；：？！「」『』“”‘’"'（）()《》〈〉—…·,.;:?!'"()<>-]/g;
const normLineText = (v) => String(v || "").replace(LINE_PUNCT, "");
// 不能当说话人的东西：代词、占位符、描述性代称（漏归属的新增台词必须给合法说话人，否则不落）
const BAD_SPEAKER_RE = /^(他|她|它|我|你|咱|大家|某人|对方|那声音|一个声音|[（(]|未定|待定)/;

export function applyDialogueFixes(segments, issues) {
  let applied = 0;
  let added = 0;
  for (const it of issues) {
    const segment = segments[Number(it.index) - 1];
    const lines = it.fixes?.lines;
    if (!segment || !Array.isArray(lines)) continue;
    const details = Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails : [];
    const normStory = normLineText(segment.storyText);
    for (const fix of lines) {
      const target = String(fix?.text || "").trim();
      if (!target) continue;
      const hit = details.find((d) => String(d?.text || "").trim() === target);
      if (hit) {
        if (typeof fix.speaker === "string" && fix.speaker.trim()) {
          hit.speaker = fix.speaker.trim().slice(0, 40);
          applied += 1;
        }
        const mode = String(fix.mode || "").trim();
        if (MODE_VALUES.has(mode)) {
          hit.mode = mode;
          hit.voiceover = mode !== "speech";
          applied += 1;
        }
        continue;
      }
      // 漏归属：质检要求补一条数据里**没有**的台词（实测「那声音说」这类原文对白会被正则漏掉，
      // 而老的修正通道只会改已有条目的 speaker/mode，改不动 → 两轮修不动 → 停拍死循环）。
      // 安全前提：①这句必须能在**本段原文**里逐字找到（找不到＝编造，不落）
      //          ②必须给出合法的 speaker 与 mode（分类/归属不明就不猜，交人工）
      const mode = String(fix.mode || "").trim();
      const speaker = String(fix.speaker || "").trim();
      if (!MODE_VALUES.has(mode) || !speaker || BAD_SPEAKER_RE.test(speaker)) continue;
      if (!normStory || !normStory.includes(normLineText(target))) continue;
      details.push({ text: target, speaker: speaker.slice(0, 40), mode, voiceover: mode !== "speech" });
      added += 1;
      applied += 1;
    }
    if (added) {
      // 有新增 → 按台词在原文里出现的先后重排，保证台词顺序与原文一致
      // （找不到位置的条目保持原有相对次序，不会被挤到最前）
      const order = new Map(details.map((d, i) => [d, i]));
      details.sort((a, b) => {
        const pa = normStory ? normStory.indexOf(normLineText(a.text)) : -1;
        const pb = normStory ? normStory.indexOf(normLineText(b.text)) : -1;
        if (pa === -1 || pb === -1) return (order.get(a) ?? 0) - (order.get(b) ?? 0);
        return pa - pb;
      });
    }
    segment.dialogueLines = details.map(
      (item) => (item.voiceover ? `（画外音）${item.text}` : item.text),
    );
  }
  return applied;
}

export async function runDialogueQc({ job, settings, signal, report = () => {} }) {
  const segments = job.segments || [];
  if (!segments.some((s) => Array.isArray(s.dialogueDetails) && s.dialogueDetails.length)) {
    return { ok: true, rounds: 0, issues: [] };
  }
  return runQcRounds({
    job,
    settings,
    signal,
    label: "台词归属质检",
    report,
    checkOnce: async (extra = "", history = []) => {
      const parsed = await chatJsonLogic({
        system: DIALOGUE_SYSTEM,
        user: `全片含台词分段摘要（按时间序，共 ${segments.length} 段，只列出有台词的分段）：\n\n${dialogueDigest(segments)}${extra ? `\n\n${extra}` : ""}${history.length ? "\n\n【复核提示】上面是你前几轮报过的问题。本轮是修正后的最新版本：已修好的不要再报（换个说法也不算新问题），只报**仍然存在**的和**真正新出现**的。" : ""}`,
        settings,
        signal,
        history,
      });
      return normalizeIssues(parsed, segments.length);
    },
    applyFixes: async (issues) => applyDialogueFixes(segments, issues),
    escalate: { kind: "segmentDialogue", materials: {} },
  });
}
