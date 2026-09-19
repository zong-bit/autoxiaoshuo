// 期6：全链路注册表自洽性校验（validators/）。各 Agent stage 内部已有「单输出格式+必填」
// 校验（runAgent validate，最多3次重试）；本模块做跨注册表一致性终检——所有 stage 完成后
// 跑一次，找出「A 引用了 B 里不存在的条目」这类单表校验发现不了的问题。
// 修复策略（方案 §期6「不过回退重生成」）：可重生成的 error 最多再跑一轮对应 stage
// （各 stage 自身幂等+humanConfirmed 保护，人工确认过的条目绝不被冲掉）；
// 仍不通过的降级为 warning + stage error 红标（兜底铁律：绝不弄挂任务）。
// humanConfirmed=true 的注册表整体跳过重生成（人工已拍板，只提示不擅动）。
import { listAudioAssets } from "../audioStore.js";
import { chatJsonLogic } from "../llm.js";
import { syncRegistriesFromDisk } from "../registries/store.js";
import { setStageState } from "../pipeline/events.js";
import { runCharacterStage, collectCharacterNames } from "./characters.js";
import { collectPropNames } from "./props.js";
import { runScenesStage } from "./scenes.js";

// P8 语义审查走逻辑模型（chatJsonLogic），与程序化校验互补：
// 程序化只查得到"引用断裂"（A 引用了 B 里不存在的条目），LLM 查"引用对了但内容对不对"
// （角色外貌是否符合风格圣经、场景色调是否偏离全片基调、转场手法是否匹配衔接等）。
const P8_LLM_SYSTEM = `你是影视制作流水线的全链路终检员。八类注册表已由各专职 Agent 产出，你的职责是做跨注册表的**语义一致性**与**质量**审查——程序化校验只查得到引用断裂，你要查的是引用对了但内容对不对。

审查维度：
1. 风格圣经 vs 角色/场景/道具：角色外貌锚点、场景色调/材质/光照、道具外观是否符合风格圣经的基调与风格禁忌？有没有角色造型或场景氛围与全片基调冲突？
2. 骨架 vs 角色/场景：骨架里出场的角色是否都在角色注册表有卡？骨架的地点是否都在场景注册表有卡？有没有漏角色/漏场景？
3. 转场合理性：每条转场的手法是否与前后场景衔接匹配？硬切是否给了充分理由？
4. 声音覆盖：**有具名人物身份**的说话人是否都绑定了音色或声线描述？没有具名人物身份的临时声源（神秘声音/那声/桥洞安保/背景喊声这类）不要求声线，别报（环境音/声景也不由声音设计阶段负责，同样别在这里报）。
5. 剧本忠实度：剧本里的说话人、动作是否与角色注册表、原文一致？
6. 角色属性一致性：角色的年龄/身高/声线是否与原文描写矛盾？

输出规则：
- 只输出 JSON，不要解释。
- issues 数组，每条 {stageId, level, message}：
  - stageId 只能取：style/skeleton/characters/props/scenes/transitions/sound/script
  - level：error=会导致下游出错或成片出戏（必须修）；warning=建议优化但不阻断
  - message：一句话说清问题，要具体到哪个角色/场景/转场
- 没有问题返回 {"issues":[]}
- 不要因措辞、排版、文风挑刺；只报真正影响成片的问题。`;

// 把八类注册表压成紧凑摘要给 LLM（控制 token，只留终检需要的关键字段）
function summarizeRegistriesForLlm(job) {
  const r = job?.registries || {};
  const parts = [];

  const vb = r.visualBible || {};
  parts.push(
    `【风格圣经】色调：${vb.tone || "-"}｜光照：${vb.lighting || "-"}｜材质：${vb.materials || "-"}｜氛围后缀：${vb.atmosphereSuffix || "-"}｜风格禁区：${vb.negativeStyle || "-"}`,
  );

  const chapters = r.narrativeSkeleton?.chapters || [];
  if (chapters.length) {
    const lines = chapters.map(
      (c, i) =>
        `${i + 1}.[${c.location || "-"}] 角色:${(c.characters || []).join("、") || "-"} 道具:${(c.props || []).join("、") || "-"} ${String(c.summary || "").slice(0, 60)}`,
    );
    parts.push(`【叙事骨架】\n${lines.join("\n")}`);
  }

  const chars = r.characterRegistry?.characters || [];
  if (chars.length) {
    const lines = chars.map(
      (c) =>
        `${c.name}｜${c.age || "-"}岁｜${c.height || "-"}｜声线:${c.voiceDescription || "-"}｜外貌:${String(c.appearanceAnchor || "").slice(0, 50)}`,
    );
    parts.push(`【角色注册表】\n${lines.join("\n")}`);
  }

  const props = r.propRegistry?.props || [];
  if (props.length) {
    const lines = props.map(
      (p) => `${p.name}｜反复:${p.recurring ? "是" : "否"}｜${String(p.appearanceAnchor || "").slice(0, 50)}`,
    );
    parts.push(`【道具注册表】\n${lines.join("\n")}`);
  }

  const scenes = r.sceneRegistry?.scenes || [];
  if (scenes.length) {
    const lines = scenes.map(
      (s) =>
        `${s.name}｜光照:${s.lighting || "-"}｜空间:${String(s.space || "").slice(0, 40)}｜锚点:${String(s.visualAnchor || "").slice(0, 50)}`,
    );
    parts.push(`【场景注册表】\n${lines.join("\n")}`);
  }

  const trans = r.transitionRegistry?.transitions || [];
  if (trans.length) {
    const lines = trans.map(
      (t) =>
        `第${Number(t.segmentIndex) + 1}段 ${t.fromScene}→${t.toScene} ${t.technique}｜${String(t.reason || t.description || "").slice(0, 50)}`,
    );
    parts.push(`【转场注册表】\n${lines.join("\n")}`);
  }

  // 声音注册表：段级声景方案已取消（环境音改由 H3 视频提示词的 overall_soundscape 负责），
  // 这里只给声线绑定/声线描述 —— 终检第 4 条查的就是"有台词的人有没有声线"。
  const sound = r.soundRegistry || {};
  const soundBindings = Array.isArray(sound.bindings) ? sound.bindings : [];
  const soundDescs = Object.entries(sound.voiceDescriptions && typeof sound.voiceDescriptions === "object" ? sound.voiceDescriptions : {});
  if (soundBindings.length || soundDescs.length) {
    const lines = [
      ...soundBindings.map((b) => `第${Number(b.segmentIndex) + 1}段｜${b.speaker}→音色绑定（通道${b.channel}）`),
      ...soundDescs.map(([name, desc]) => `${name}：${String(desc || "").slice(0, 40)}`),
    ];
    parts.push(`【声音注册表】声线绑定 ${soundBindings.length} 条、声线描述 ${soundDescs.length} 条\n${lines.slice(0, 40).join("\n")}`);
  }

  const scriptScenes = r.scriptRegistry?.scenes || [];
  if (scriptScenes.length) {
    const lines = scriptScenes.map(
      (s, i) =>
        `${i + 1}.[${s.location}] 说话人:${(s.beats || []).filter((b) => b.kind === "dialogue").map((b) => b.speaker).join("、") || "-"}`,
    );
    parts.push(`【剧本】${scriptScenes.length}场\n${lines.join("\n")}`);
  }

  return parts.join("\n\n");
}

// LLM 语义审查：返回 { ok, issues }；失败返回 { ok:false }（不阻断，降级为纯程序化）
async function reviewRegistriesWithLlm({ job, settings, signal }) {
  const summary = summarizeRegistriesForLlm(job);
  if (!summary.trim()) return { ok: true, issues: [] };
  const user = [
    `【全链路终检·语义审查】`,
    `【小说原文节选】\n${String(job.story || "").slice(0, 2000)}`,
    summary,
    `请按审查维度逐项核对八类注册表的语义一致性与质量，只输出 JSON。`,
  ].join("\n\n");
  try {
    const parsed = await chatJsonLogic({ system: P8_LLM_SYSTEM, user, settings, signal });
    if (!parsed || typeof parsed !== "object" || parsed?.demo) return { ok: true, issues: [] };
    const rawIssues = Array.isArray(parsed.issues) ? parsed.issues : [];
    const validStages = new Set(["style", "skeleton", "characters", "props", "scenes", "transitions", "sound", "script"]);
    const issues = rawIssues
      .map((i) => ({
        stageId: validStages.has(String(i?.stageId || "").trim()) ? String(i.stageId).trim() : "characters",
        level: i?.level === "error" ? "error" : "warning",
        message: String(i?.message || "").trim().slice(0, 200),
      }))
      .filter((i) => i.message);
    return { ok: true, issues };
  } catch {
    return { ok: false };
  }
}

// 纯函数检查：返回 issues[{stageId, level:"error"|"warning", message}]。
// error=缺条目会直接影响下游（应尝试重生成）；warning=提示人工核对，不自动动。
export function validateRegistries(job, { audioList = [] } = {}) {
  const issues = [];
  const r = job?.registries || {};
  const push = (stageId, level, message) => issues.push({ stageId, level, message });

  const audioIds = new Set(audioList.map((a) => String(a?.id || "")));
  const imageIds = new Set((job.images || []).map((i) => String(i?.id)));
  const chapters = Array.isArray(r.narrativeSkeleton?.chapters) ? r.narrativeSkeleton.chapters : [];

  // A1 骨架：非空且每拍有 location/summary（A8/A5 的边界先验全靠它）
  if (job.story && String(job.story).trim() && job.options?.inputMode !== "screenplay") {
    if (!chapters.length) push("skeleton", "warning", "叙事骨架为空：分段无场景边界先验，按自由切分兜底");
    else {
      const bad = chapters.find((c) => !String(c?.location || "").trim() || !String(c?.summary || "").trim());
      if (bad) push("skeleton", "warning", `节拍「${String(bad.title || bad.id).slice(0, 20)}」缺 location/summary`);
    }
  }

  // A2 角色：骨架∪cast 的角色名全部有卡；锚点非空；voiceAssetId 引用存在
  const charNames = collectCharacterNames(job);
  if (charNames.length) {
    const chars = Array.isArray(r.characterRegistry?.characters) ? r.characterRegistry.characters : [];
    if (chars.length) {
      const gotNames = new Set(chars.map((c) => String(c?.name || "").trim()));
      const missing = charNames.filter((n) => !gotNames.has(n));
      if (missing.length && missing.length > chars.length / 2) {
        push("characters", "error", `角色注册表缺条目：${missing.slice(0, 5).join("、")}${missing.length > 5 ? "…" : ""}`);
      }
    } else {
      push("characters", "error", `任务含 ${charNames.length} 名角色但注册表为空`);
    }
    for (const c of chars) {
      if (!String(c?.appearanceAnchor || "").trim()) push("characters", "warning", `角色「${c.name}」缺外貌锚点`);
      if (String(c?.voiceAssetId || "").trim() && !audioIds.has(String(c.voiceAssetId))) {
        push("characters", "warning", `角色「${c.name}」声线资产已不存在，将回退自动配音`);
      }
    }
  }

  // A3 道具：骨架提到的关键道具有卡（缺锚点只 warning——生图环节可自行描述）
  const propNames = collectPropNames(job);
  if (propNames.length) {
    const props = Array.isArray(r.propRegistry?.props) ? r.propRegistry.props : [];
    if (chapters.some((c) => (c.props || []).length)) {
      const gotNames = new Set(props.map((p) => String(p?.name || "").trim()));
      const missing = propNames.filter((n) => !gotNames.has(n));
      if (missing.length >= 2 && missing.length > props.length / 2) {
        push("props", "warning", `道具注册表覆盖不全：缺 ${missing.slice(0, 5).join("、")}${missing.length > 5 ? "…" : ""}`);
      } else if (!props.length) {
        push("props", "warning", `骨架提到 ${propNames.length} 件关键道具但注册表为空`);
      }
    }
  }

  // A4 场景：任务分段里出现的每个 scene 名都有卡；锚点/基准图提示词非空
  const segmentScenes = [...new Set((job.segments || []).map((s) => String(s?.scene || "").trim()).filter(Boolean))];
  if (segmentScenes.length) {
    const scenes = Array.isArray(r.sceneRegistry?.scenes) ? r.sceneRegistry.scenes : [];
    if (scenes.length) {
      const gotNames = new Set(scenes.map((s) => String(s?.name || "").trim()));
      const missing = segmentScenes.filter((n) => !gotNames.has(n));
      // A4 场景名与分段同源，缺卡=设计缺失（下游回退逐段现写），直接 error 触发重跑
      if (missing.length) {
        push("scenes", "error", `场景注册表缺条目：${missing.slice(0, 5).join("、")}${missing.length > 5 ? "…" : ""}`);
      }
    } else {
      push("scenes", "error", `任务含 ${segmentScenes.length} 个场景但注册表为空`);
    }
    for (const s of scenes) {
      if (!String(s?.visualAnchor || "").trim()) push("scenes", "warning", `场景「${s.name}」缺视觉锚点`);
      if (!String(s?.baseImagePrompt || "").trim()) push("scenes", "warning", `场景「${s.name}」缺基准图提示词`);
      if (String(s?.baseImageId || "").trim() && !imageIds.has(String(s.baseImageId))) {
        push("scenes", "warning", `场景「${s.name}」基准图已不存在，将重新生成`);
      }
    }
  }

  // A6 转场：fromScene/toScene 必须能在场景注册表找到（找不到则图引用必悬空）
  const trans = Array.isArray(r.transitionRegistry?.transitions) ? r.transitionRegistry.transitions : [];
  if (trans.length && Array.isArray(r.sceneRegistry?.scenes)) {
    const sceneNames = new Set(r.sceneRegistry.scenes.map((s) => String(s?.name || "").trim()));
    const dangling = trans.filter(
      (t) => (!sceneNames.has(String(t?.fromScene || "").trim()) && t.fromScene)
        || (!sceneNames.has(String(t?.toScene || "").trim()) && t.toScene),
    );
    if (dangling.length) {
      const names = [...new Set(dangling.flatMap((t) => [t.fromScene, t.toScene]).filter(Boolean))];
      push("transitions", "warning", `${dangling.length} 处转场引用了场景注册表里没有的场景（${names.slice(0, 4).join("、")}）`);
    }
  }
  const hardCutNoReason = trans.filter((t) => t.technique === "硬切" && !String(t?.reason || "").trim());
  if (hardCutNoReason.length) push("transitions", "warning", `${hardCutNoReason.length} 处硬切无理由`);

  // A7 声音：绑定表 voiceAssetId 引用存在（资产被删后重算即可修复）
  const bindings = Array.isArray(r.soundRegistry?.bindings) ? r.soundRegistry.bindings : [];
  if (audioIds.size && bindings.length) {
    const dangling = [...new Set(bindings.filter((b) => String(b?.voiceAssetId || "").trim() && !audioIds.has(String(b.voiceAssetId))).map((b) => b.speaker))];
    if (dangling.length) push("sound", "warning", `声线绑定引用了已删除的音色资产（${dangling.slice(0, 4).join("、")}），重算后回退自动配音`);
    const noChannel = bindings.filter((b) => !Number.isFinite(Number(b?.channel)) || Number(b.channel) < 1);
    if (noChannel.length) push("sound", "warning", `${noChannel.length} 条声线绑定缺参考通道号`);
  }

  // A5 剧本：说话人应在角色注册表/cast 里有据可查（防 LLM 编造人名）
  const script = r.scriptRegistry;
  if (Array.isArray(script?.scenes) && script.scenes.length) {
    // 注意：这里**不能**用 collectCharacterNames —— 它现在包含"剧本里的说话人"，
    // 拿它当已知名单就等于用剧本自己证明自己，未知说话人永远查不出来（冒烟用例当场被这条咬到）。
    // 只用**独立于剧本**的来源：骨架人物 + 用户角色表 + 角色注册表。
    const known = new Set(
      [
        ...(job.registries?.narrativeSkeleton?.chapters || []).flatMap((c) => c?.characters || []),
        ...(job.cast || []).map((c) => String(c?.name || "").trim()),
        ...(Array.isArray(r.characterRegistry?.characters) ? r.characterRegistry.characters.map((c) => String(c.name || "").trim()) : []),
      ].filter(Boolean),
    );
    const speakers = [...new Set(script.scenes.flatMap((s) => (s.beats || []).filter((b) => b.kind === "dialogue").map((b) => String(b.speaker || "").trim()).filter(Boolean)))];
    const unknown = speakers.filter((n) => !known.has(n));
    if (unknown.length && known.size >= speakers.length / 2) {
      push("script", "warning", `剧本说话人未见于角色注册表：${unknown.slice(0, 5).join("、")}${unknown.length > 5 ? "…" : ""}`);
    }
  }

  return issues;
}

// —— 阶段入口：终检 + 最多一轮重生成（可修复项）——
// { job, settings, addEvent, persist, signal } → 返回终检 issues（可能为空）
export async function runValidationStage({ job, settings, addEvent = null, persist = null, signal }) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  const audioList = await listAudioAssets().catch(() => []);

  // 1) 程序化校验：查引用断裂、字段缺失（结构层）
  let issues = validateRegistries(job, { audioList });

  // 2) LLM 语义审查：查"引用对了但内容对不对"（语义层），走逻辑模型
  //    与程序化校验互补；失败不阻断，降级为纯程序化结果
  const llmReview = await reviewRegistriesWithLlm({ job, settings, signal });
  if (llmReview.ok && llmReview.issues.length) {
    const seen = new Set(issues.map((i) => `${i.stageId}|${i.message}`));
    let added = 0;
    for (const i of llmReview.issues) {
      const key = `${i.stageId}|${i.message}`;
      if (!seen.has(key)) {
        seen.add(key);
        issues.push(i);
        added += 1;
      }
    }
    if (added) report("status", `全链路校验：LLM 语义审查发现 ${added} 条问题（逻辑模型）`);
  } else if (!llmReview.ok) {
    report("warning", "全链路校验：LLM 语义审查不可用，仅以程序化校验结果为准");
  }

  if (!issues.length) return [];

  // humanConfirmed=true 的注册表整体跳过重生成（人工已拍板，只提示不擅动）
  const tryRegen = async (stageId, registryKind, title, code, fn) => {
    if (!issues.some((i) => i.stageId === stageId && i.level === "error")) return;
    if (job.registries?.[registryKind]?.humanConfirmed === true) {
      report("warning", `全链路校验：${title}不自洽，但已人工确认不重跑（见流水线面板）`);
      return;
    }
    report("warning", `全链路校验：${title}不自洽（${firstError(issues, stageId)}），重跑 ${code} 修复`);
    try {
      await fn();
    } catch (error) {
      report("warning", `${title}重跑异常（${error.message}），沿用现有注册表`);
    }
  };

  await tryRegen("characters", "characterRegistry", "角色注册表", "A2", () =>
    runCharacterStage({ job, settings, addEvent: (j2, type, message) => report(type === "status" ? "pipeline" : type, `A2｜${message}`), persist, signal }),
  );
  await tryRegen("scenes", "sceneRegistry", "场景注册表", "A4", () =>
    runScenesStage({ job, settings, addEvent: (j2, type, message) => report(type === "status" ? "pipeline" : type, `A4｜${message}`), persist, signal }),
  );

  // 终检：重生成后重新校验。
  // 程序化重跑只覆盖 characters/scenes（这两类被 tryRegen 重生成过）；
  // 其余 stage 的 LLM 语义问题来自首遍审查、未被动过，直接沿用（避免再烧一次 LLM）。
  const rechecked = validateRegistries(job, { audioList });
  const regenStages = new Set(["characters", "scenes"]);
  issues = [
    ...rechecked.filter((i) => regenStages.has(i.stageId)),
    ...issues.filter((i) => !regenStages.has(i.stageId)),
  ];
  const errorsAll = issues.filter((i) => i.level === "error");
  for (const stageId of [...new Set(errorsAll.map((i) => i.stageId))]) {
    setStageState(job, stageId, { error: firstError(errorsAll, stageId) });
  }

  if (errorsAll.length) {
    report("warning", `全链路校验未完全通过（${issues.slice(0, 3).map((i) => i.message).join("；")}），已在流水线面板红标，渲染按现有注册表继续`);
  } else if (issues.length) {
    report("status", `全链路校验通过，${issues.length} 条提示：${firstError(issues, issues[0].stageId) || issues.map((i) => i.message).slice(0, 2).join("；")}`);
  } else {
    report("status", "全链路校验通过：八类注册表自洽");
  }
  return issues;

  function firstError(list, stageId) {
    const hit = list.find((i) => i.stageId === stageId);
    return hit?.message || "";
  }
}

// A3/A7（props/sound）当前只有 warning 级问题，不触发重生成；后续如需可在此加 tryRegen。
