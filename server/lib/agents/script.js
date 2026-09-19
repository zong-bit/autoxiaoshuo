// A5 编剧Agent：把叙事骨架 + 原文 + 用户角色表 转写成标准格式剧本（scriptRegistry）。
// 定位＝**内容定稿层**：场次/动作/逐字台词（谁说的、口播·心声·画外）由它一次性定死；
// 分段与时长、镜头、画面风格、声音都不归它（写进去只会干扰下游）。
// 它与 A0/A12/A13 并行跑（不读 A2/A4 注册表），下游执行时**原文与剧本两份并列参考**：
// 剧本不是权威、可以被质疑，谁可疑就提出来商量（resolveScriptDisputes：编剧 → 导演）。
// 台词铁律：对白逐字保留——校验时把每条 speech 台词去标点后回原文比对，命中率过低判失败重试。
// 幂等：已有完整剧本且 humanConfirmed → 直接复用；失败降级：返回 { ok:false }，不弄挂任务。
import { chatJson } from "../llm.js";
import { agentConsult } from "../agent.js";
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { normalizeRegistry } from "../registries/schema.js";
import { withBrief } from "../job/teamDialogue.js";
import { loadAgentSystem, runAgent } from "./base.js";

export const SCRIPT_SYSTEM_NAME = "script";
const STORY_CAP = 16000;
const DIALOGUE_HIT_FLOOR = 0.6; // speech 台词逐字命中率下限

// 场次的**时间点词表**（用户 2026-09-13 定稿）。
// 为什么必须收敛成一张固定表：此前提示词只含糊写「日/夜/晨/黄昏等，未知填『日』」——
// 于是模型一律填「日」，白天黑夜糊成一片；下游 A4 场景设计**就是拿这个字段判断光线条件**的
// （"内外景/日夜/光线条件比摘要更可靠"），标错「日」= 夜景被设计成白天光照，底图直接废掉。
// 收敛成固定表后，字段是程序可校验的（validateScript 会拒收表外的值并让模型重填），
// 时间线自洽（顺着剧情只能往前进）交给剧本验收门的 LLM 判，各司其职。
export const TIME_OF_DAY = [
  "清晨",
  "早上",
  "上午",
  "中午",
  "下午",
  "黄昏",
  "傍晚",
  "入夜",
  "夜",
  "深夜",
  "凌晨",
];
const TIME_OF_DAY_SET = new Set(TIME_OF_DAY);

// 场次定位（给"编剧定点重写某一场"用）：优先按**场号**（与 renderScriptNumbered 的编号一致），
// 只有该地点在剧本里**唯一**时才允许按名字兜底。
// 为什么不能只按名字：同一地点可以出现多次（义体铺 → 回忆·出租屋 → 义体铺），
// 原先用 findIndex 取第一个 → 修第二场会把第一场整场覆盖掉，真正有问题的场原封不动，
// 日志还报"已修正"——静默改错场。同名多场又没有场号时**一律不猜**，宁可打回去让编剧补场号。
export function locateScriptScene(scenes, patch) {
  const list = Array.isArray(scenes) ? scenes : [];
  const index = Number(patch?.index);
  if (Number.isFinite(index) && index >= 1 && index <= list.length) return index - 1;
  const name = String(patch?.location || "").trim();
  if (!name) return -1;
  const hits = list
    .map((s, i) => (String(s?.location || "").trim() === name ? i : -1))
    .filter((i) => i >= 0);
  return hits.length === 1 ? hits[0] : -1;
}

// 去空白与常见中英文标点，用于台词逐字子串比对
function stripForMatch(text) {
  return String(text || "").replace(/[\s，。！？、；：""''「」『』（）()《》〈〉…—\-·,.!?;:"']/g, "");
}

// 把结构化剧本渲染成标准格式正文（场次题头 + △ 动作行 + 对白行）
export function renderScriptText(scenes) {
  const lines = [];
  (scenes || []).forEach((s, i) => {
    const head = [s.intExt, s.location, s.timeOfDay].filter(Boolean).join(" · ");
    lines.push(`第${i + 1}场 ${head || s.location || "未命名场景"}`);
    for (const b of s.beats || []) {
      if (b.kind === "dialogue") {
        const tag = b.mode === "inner" ? "（内心）" : b.mode === "off" ? "（画外音）" : "";
        const paren = b.parenthetical ? `${b.parenthetical}` : "";
        lines.push(`${b.speaker}${tag}${paren}：${b.text}`);
      } else {
        lines.push(b.text.startsWith("△") ? b.text : `△ ${b.text}`);
      }
    }
    lines.push("");
  });
  return lines.join("\n").trim();
}

// 带「场号 + 行号」的验收版正文：验收员必须能**指认到具体第几场第几行**，
// 才可能给出"改第3场第2行的台词"这类定点修补值；
// 没有编号时它只能说"某处台词有问题"，那就只能整篇重做——正是我们要避免的。
export function renderScriptNumbered(scenes) {
  const lines = [];
  (scenes || []).forEach((s, i) => {
    const head = [s.intExt, s.location, s.timeOfDay].filter(Boolean).join(" · ");
    lines.push(`第${i + 1}场 ${head || s.location || "未命名场景"}`);
    (s.beats || []).forEach((b, j) => {
      if (b.kind === "dialogue") {
        const tag = b.mode === "inner" ? "（内心）" : b.mode === "off" ? "（画外音）" : "";
        lines.push(`  ${j + 1}. ${b.speaker}${tag}${b.parenthetical || ""}：${b.text}`);
      } else {
        lines.push(`  ${j + 1}. ${String(b.text || "").startsWith("△") ? b.text : `△ ${b.text}`}`);
      }
    });
    lines.push("");
  });
  return lines.join("\n").trim();
}

// —— 剧本的字段级**定点修补** ——
// 验收员给「第几场 / 第几行 / 哪个字段 / 正确值」，这里只机械落地那一个字段，其余一律不动。
// 为什么必须有：剧本的缺陷绝大多数是"某个词写错了、某条台词归属错了、口型标错了"这类**校对级**问题，
// 此前只能整篇重新生成——既慢，又会把本来没问题的场次顺手改坏（越修越坏）。
// 定位用「场号 + 行号」（与 renderScriptNumbered 的编号一致），不用 id：
// 验收员看到的是剧本正文，让它回显 SP003 这类内部 id 只会增加幻觉。
const PATCHABLE_SCENE_FIELDS = new Set(["location", "timeOfDay", "intExt"]);
// 注意：**不含 mode**。口型三分类（口播/心声/画外）是**内容解释**，不是"字段写错了"——
// 同一句原文，躲藏/屏息/被追杀时"她说"必须判心声，验收员只盯引导词就会判反。
// 这类异议由验收员提出来、交**编剧定稿**（编剧定不了再问导演），不允许验收员用补丁直接覆盖。
const PATCHABLE_BEAT_FIELDS = new Set(["text", "speaker", "parenthetical"]);

// 台词补丁的**新值必须能在原文里找到**。
// 实测事故：验收员凭印象引原文，把「但诈骗电话不要你的命」报成「但诈骗电话要你的命」并给出补丁——
// 照着落地会把**本来正确**的台词改反，下一轮又冒出新的问题 → 永远修不完。
// 原文是台词的唯一事实源：找不到就不落地，让这条缺陷按内容缺陷打回编剧，而不是悄悄改坏剧本。
function dialogueTextInStory(text, story) {
  const hay = stripForMatch(story);
  const needle = stripForMatch(text);
  return Boolean(hay) && Boolean(needle) && hay.includes(needle);
}

// 纯函数部分（可测、无 I/O）：把补丁落到场景数组上。
// { scenes, patches, story } → { scenes: 新数组, results: 与 patches 一一对应同序 }
export function patchScriptScenes(scenes, patches, { story = "" } = {}) {
  const list = Array.isArray(patches) ? patches : [];
  const next = (Array.isArray(scenes) ? scenes : []).map((s) => structuredClone(s));
  const results = [];
  for (const patch of list) {
    const index = Number(patch?.index);
    // beat 省略/为空 = 改场次自身字段；给了数字 = 改该场的第几行
    const beatNo = patch?.beat === undefined || patch?.beat === null || patch?.beat === "" ? null : Number(patch.beat);
    const field = String(patch?.field || "").trim();
    const scene = Number.isFinite(index) ? next[index - 1] : null;
    if (!scene) {
      results.push({ ...patch, ok: false, changed: false, error: "场号越界" });
      continue;
    }
    if (beatNo === null) {
      if (!PATCHABLE_SCENE_FIELDS.has(field)) {
        results.push({ ...patch, ok: false, changed: false, error: `场次只能改 ${[...PATCHABLE_SCENE_FIELDS].join("/")}` });
        continue;
      }
      const value = String(patch?.value ?? "").trim().slice(0, 60);
      if (!value) {
        results.push({ ...patch, ok: false, changed: false, error: "value 为空" });
        continue;
      }
      // 时间点是词表字段：验收员不能塞「白天」这类表外值（下游 A4 拿它定光照）
      if (field === "timeOfDay" && !TIME_OF_DAY_SET.has(value)) {
        results.push({ ...patch, ok: false, changed: false, error: `timeOfDay 必须从这些里选：${TIME_OF_DAY.join("/")}` });
        continue;
      }
      const changed = String(scene[field] || "") !== value;
      if (changed) scene[field] = value;
      results.push({ ...patch, ok: true, changed });
      continue;
    }
    const beat = Number.isFinite(beatNo) ? scene.beats?.[beatNo - 1] : null;
    if (!beat) {
      results.push({ ...patch, ok: false, changed: false, error: "行号越界" });
      continue;
    }
    if (!PATCHABLE_BEAT_FIELDS.has(field)) {
      results.push({
        ...patch,
        ok: false,
        changed: false,
        error:
          field === "mode"
            ? "口型分类（口播/心声/画外）不允许验收员直接改——这是内容解释，请写成给编剧的要求、由编剧定稿"
            : `行只能改 ${[...PATCHABLE_BEAT_FIELDS].join("/")}`,
      });
      continue;
    }
    const value = String(patch?.value ?? "").trim().slice(0, field === "text" ? 800 : 60);
    if (!value) {
      // 清空 text/speaker 会让该行在归一化时被整条丢弃 → 后面所有行号错位，必须拒绝
      results.push({ ...patch, ok: false, changed: false, error: "value 为空（清空会让该行被丢弃、后续行号错位）" });
      continue;
    }
    // 台词逐字取自原文：新值在原文里找不到，说明验收员凭印象引用了原文（实测把"不要"报成"要"），
    // 落地等于把本来正确的台词改坏 → 拒绝，让这条按内容缺陷打回编剧。
    if (field === "text" && beat.kind === "dialogue" && story && !dialogueTextInStory(value, story)) {
      results.push({
        ...patch,
        ok: false,
        changed: false,
        error: "新台词在原文里找不到——台词必须逐字取自原文，该补丁未落地",
      });
      continue;
    }
    const changed = String(beat[field] || "") !== value;
    if (changed) beat[field] = value;
    results.push({ ...patch, ok: true, changed });
  }
  return { scenes: next, results };
}

// 落地到任务：归一化（保证 beat 合法）→ 重新派生 text → 落盘 + 同步任务快照。
// { job, patches, persist } → { results: [{...patch, ok, changed, error?}], applied, rejected }
// results 与入参 patches **一一对应同序**，调用方据此判断"哪条缺陷的补丁全部落地了"。
export async function applyScriptPatches({ job, patches, persist = null }) {
  const { scenes, results } = patchScriptScenes(job.registries?.scriptRegistry?.scenes || [], patches, {
    // 原文是台词逐字的唯一事实源：用来挡"验收员凭印象引用原文"的假补丁
    story: job.story || "",
  });
  const applied = results.filter((r) => r.ok && r.changed);
  const rejected = results.filter((r) => !r.ok);
  if (!applied.length) return { results, applied, rejected };
  const normalized = normalizeRegistry("scriptRegistry", { ...(job.registries?.scriptRegistry || {}), scenes });
  await writeRegistry(job, "scriptRegistry", { ...normalized, text: renderScriptText(normalized.scenes) }, { persist });
  return { results, applied, rejected };
}

// 补丁打完之后，**还剩哪些缺陷必须按老路打回**。
// 判定铁律：一条缺陷只有"它自带的补丁**全部**落地成功"才算修好，可以移出打回清单；
// 没带补丁的（内容级缺陷）、补丁越界/字段不支持的，一律留在清单里继续打回——
// 否则验收员随手编一条落不了地的 patch，就能把自己报的缺陷"消掉"，问题被静默吞掉。
// （抽成纯函数：这正是"补丁会不会变成逃逸通道"的关键判定，必须能直接测。）
export function defectsRemainingAfterPatches(defects, results) {
  let cursor = 0;
  return (Array.isArray(defects) ? defects : []).filter((d) => {
    const mine = (Array.isArray(results) ? results : []).slice(cursor, cursor + (d?.patch || []).length);
    cursor += (d?.patch || []).length;
    if (!mine.length) return true; // 没带补丁 → 照旧打回
    return !mine.every((r) => r.ok); // 补丁没全落地 → 照旧打回
  });
}

// partial＝本轮只返修被打回的场次（不是整篇生成）。
// 这时**跳过台词命中率**这一项：它本来是用来抓"整篇被模型润色改写"的，
// 拿一两个场次的小样本去算命中率纯属噪声（只改一场时 0/1 就判死，白烧重试）。
function validateScript(data, story, { partial = false } = {}) {
  const scenes = Array.isArray(data?.scenes) ? data.scenes : [];
  if (!scenes.length) return { ok: false, error: "scenes 为空" };
  const bad = scenes.find((s) => !String(s?.location || "").trim() || !(Array.isArray(s.beats) && s.beats.length));
  if (bad) return { ok: false, error: `场次「${String(bad.location || "?").slice(0, 20)}」缺 location 或 beats` };
  // 时间点必须落在词表里：这是"字段写对了没有"的程序化校验（内容对不对由验收门判）。
  // 留着含糊值（「日」「白天」「未知」）等于把光线判断甩给下游，而 A4 正是拿它定光照的。
  const badTime = scenes.find((s) => !TIME_OF_DAY_SET.has(String(s?.timeOfDay || "").trim()));
  if (badTime) {
    return {
      ok: false,
      error: `场次「${String(badTime.location || "?").slice(0, 20)}」的 timeOfDay 是「${String(badTime.timeOfDay || "空").slice(0, 10)}」，必须从这些里选一个：${TIME_OF_DAY.join("/")}`,
    };
  }
  if (partial) return { ok: true };
  // 台词逐字命中率：只统计 speech 且能在原文找到锚点的；命中率过低=大概率改写了台词
  const haystack = stripForMatch(story);
  const speech = [];
  for (const s of scenes) for (const b of s.beats || []) {
    if (b.kind === "dialogue" && b.mode !== "off") speech.push(b);
  }
  if (speech.length && haystack) {
    const hit = speech.filter((b) => haystack.includes(stripForMatch(b.text))).length;
    if (hit / speech.length < DIALOGUE_HIT_FLOOR) {
      return { ok: false, error: `台词逐字命中率仅 ${hit}/${speech.length}，疑似改写原文台词，请逐字保留` };
    }
  }
  return { ok: true };
}

function buildUser(job, rejectFeedback = "") {
  const skel = normalizeRegistry("narrativeSkeleton", job.registries?.narrativeSkeleton || {});
  // 角色/场景清单**只从 骨架 ∪ 用户角色表原文 取**，不读 A2/A4 的注册表：
  // 剧本是"先被确定"的内容定稿层，不该为了两个名字清单去等美术组跑完
  // （原先读 characterRegistry/sceneRegistry → 剧本被排到 A2、A4 之后，成了最后一个环节）。
  // 角色表原文（job.castText）本身就是权威称呼来源，交给模型自己读（不在这里做正则解析）。
  const castText = String(job.castText || "").trim();
  const skelNames = (skel.chapters || []).flatMap((c) => c.characters || []);
  const names = [...new Set(skelNames.map((n) => String(n || "").trim()).filter(Boolean))];
  const locations = [
    ...new Set((skel.chapters || []).map((c) => String(c?.location || "").trim()).filter(Boolean)),
  ];
  const skelLines = (skel.chapters || []).map((c, i) =>
    `${i + 1}. [${c.location}]（${c.mood || "-"}）出场：${(c.characters || []).join("、") || "-"}；${c.summary}`,
  );
  // 定点返工时把**带场号的现行剧本**摆给编剧：它才指认得出来"第几场"该改哪一场（index 以此为准）
  const currentScript = rejectFeedback ? renderScriptNumbered(job.registries?.scriptRegistry?.scenes || []) : "";
  return [
    rejectFeedback && currentScript ? `【现行剧本（带场号，下面 index 以此为准）】\n${currentScript}` : "",
    `【叙事骨架（按序节拍）】\n${skelLines.join("\n") || "（无骨架）"}`,
    names.length ? `【出场角色（来自骨架）】\n${names.join("、")}` : "",
    locations.length ? `【场景清单（location 逐字用这些名字）】\n${locations.join("、")}` : "",
    castText ? `【用户角色表（说话人称呼以此为准）】\n${castText.slice(0, 1200)}` : "",
    `【原文（台词逐字以此为准）】\n${String(job.story || "").slice(0, STORY_CAP)}`,
    // 被交接验收打回时：**只输出要改的场次**，程序按场号合并回现行剧本。
    // 此前是"整篇重新输出"，模型一漂，本来没问题的场次就被改坏了（越修越坏）。
    rejectFeedback
      ? [
          rejectFeedback,
          "【本轮只做定点返工——严格按下面的要求输出】",
          "1. **只输出需要修改的场次**，没被点到的场次一个字都不要输出（程序会保留原样，你重发反而有改坏的风险）。",
          '2. 每场必须带 "index"＝第几场（从 1 开始，见上面的《现行剧本》编号），并给出该场**修正后的完整内容**。',
          "3. 只改验收提到的那些点，不得顺手改动别的台词、动作或情节。",
          '4. 输出形如：{"scenes":[{"index":3,"location":"客厅","timeOfDay":"夜","intExt":"内","beats":[...]}]}',
        ].join("\n")
      : "",
  ].filter(Boolean).join("\n\n");
}

// 把"只带场号的修正场次"合并回现行剧本：逐场按 index 覆盖，**其余场次原样保留**。
// 为什么必须有：此前的返工是"整篇重新生成再整篇覆盖"——提示词里那句"其余场次原样保留"
// 只是一句请求，模型随便漂一下，本来没问题的场次就被改坏了（越修越坏）。
// 这里改成程序保证：没被点到的场次**逐字节不动**。
// 返回 { scenes, merged, unmatched }：merged＝真正被替换的场号；unmatched＝定位不到的场号。
export function mergeScriptScenes(current, patches) {
  const list = (Array.isArray(current) ? current : []).map((s) => ({ ...s }));
  const merged = [];
  const unmatched = [];
  for (const patch of Array.isArray(patches) ? patches : []) {
    const index = Number(patch?.index);
    // 只认"带场号"的修正；没有场号的一律不猜（调用方会退化成整篇替换）
    if (!Number.isFinite(index) || index < 1) {
      unmatched.push(null);
      continue;
    }
    const at = index - 1;
    const next = at < list.length ? normalizeRegistry("scriptRegistry", { scenes: [patch] }).scenes[0] : null;
    if (!next) {
      unmatched.push(index);
      continue;
    }
    // 保留原 id：归一化会按"数组内第 0 项"重新发 id（SP001），直接采用会和第一场撞号，
    // 而 id 是这一场的稳定身份（下游/前端都按 id 认人），返工只该换内容、不该换身份。
    list[at] = { ...next, id: list[at].id || next.id };
    merged.push(index);
  }
  return { scenes: list, merged, unmatched };
}

// { job, settings, addEvent, persist, signal, options, rejectFeedback, history }
// rejectFeedback＝交接验收打回时带来的缺陷清单（自由文本），本轮必须逐条修正
// history＝之前几轮的对话（打回重做时由调用方累积传入），让编剧记得自己上轮改了什么
export async function runScriptStage({
  job,
  settings,
  addEvent = null,
  persist = null,
  signal = null,
  options = null,
  rejectFeedback = "",
  history = [],
}) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  // 剧本直入：用户已给标准剧本，不再格式化覆盖
  if (options?.isScreenplay) return { ok: true, skipped: true, reason: "剧本直入" };
  const skel = normalizeRegistry("narrativeSkeleton", job.registries?.narrativeSkeleton || {});
  if (!(skel.chapters || []).length) return { ok: true, skipped: true, reason: "无骨架" };

  const existing = normalizeRegistry("scriptRegistry", job.registries?.scriptRegistry || {});
  if (existing.humanConfirmed === true && (existing.scenes || []).length) {
    report("status", `剧本复用：${existing.scenes.length} 场（人工确认）`);
    return { ok: true, reused: true, scenes: existing.scenes.length };
  }

  const story = String(job.story || "");
  const result = await runAgent({
    name: "script",
    user: await withBrief(job, "A5", buildUser(job, rejectFeedback), { stage: "script" }),
    settings,
    registryKind: "scriptRegistry",
    validate: (data) => validateScript(data, story, { partial: Boolean(rejectFeedback) }),
    maxTokens: 8192,
    signal,
    history,
    log: (msg) => report("warning", `剧本格式化重试：${msg}`),
  });
  if (!result.ok) {
    report("warning", `剧本格式化失败（${result.error}）——本阶段冻结任务等排查，不降级继续`);
    return { ok: false, error: result.error };
  }
  // —— 定点返工：只把被打回的场次合并回现行剧本，其余场次**逐字节保留** ——
  // 此前是"整篇重新生成 + 整篇覆盖"，提示词里那句"其余场次原样保留"只是一句请求，
  // 模型一漂就把本来没问题的场次改坏了（越修越坏）。现在改成程序保证。
  let scenes = result.data.scenes;
  let fixNote = "";
  if (rejectFeedback) {
    // 场号不是注册表字段，归一化时会被丢掉 → 必须从**原始输出**里取
    const rawPatches = Array.isArray(result.raw?.scenes) ? result.raw.scenes : [];
    const withIndex = rawPatches.filter((s) => Number.isFinite(Number(s?.index)) && Number(s.index) >= 1);
    if (!withIndex.length) {
      report("warning", "定点返工没返回场号——本轮按整篇重写处理（其余场次可能被一并改动）");
    } else {
      const merged = mergeScriptScenes(existing.scenes, rawPatches);
      if (!merged.merged.length) {
        report("warning", `定点返工返回的场号都定位不到（${merged.unmatched.map((n) => n ?? "缺场号").join("、")}）——本轮按整篇重写处理`);
      } else {
        scenes = merged.scenes;
        fixNote = `（定点返工：只替换第 ${merged.merged.join("、")} 场，其余 ${scenes.length - merged.merged.length} 场原样保留）`;
        if (merged.unmatched.length) {
          const missed = merged.unmatched.map((n) => n ?? "缺场号").join("、");
          report("warning", `定点返工有场次没落地（${missed}），这些场次保持原样、未被改动`);
        }
      }
    }
  }
  const text = renderScriptText(scenes);
  await writeRegistry(job, "scriptRegistry", { scenes, text }, { persist });
  report("status", `标准剧本完成：${scenes.length} 场${fixNote}，可在工作台「剧本」注册表审阅`);
  // turn＝本轮编剧自己交出来的内容（只含它这次返回的场次，定点返工时很小）。
  // 调用方把它当作 assistant 消息记进下一轮历史，编剧才记得自己上轮改了什么。
  return { ok: true, reused: false, scenes: scenes.length, turn: renderScriptNumbered(result.data.scenes) };
}

// —— 给下游 Agent 的「第二份参考」：剧本 ——
// 用户定稿（2026-09-12）：**原文和剧本是两份并列的参考，剧本不是权威**。
// 下游执行时两份都摆上，谁可疑就提出来商量（见 resolveScriptDisputes），
// 编剧也定不了再上升导演——靠不同角色从不同角度看，才更容易发现 bug。

// 分段 ↔ 剧本场次 配对：同一地点在剧本里可能出现多场（闪回后又回到原地点），
// 按"第几次**访问**"配对——连续同名段算同一次访问（与 skeletonSceneVisits 同口径），
// 不是按分段个数累加，否则一个场次横跨 10 段就会去找第 10 个剧本场次、永远配不上。
// scenes＝job.registries.scriptRegistry.scenes（传数组而不是 job，方便各调用点复用）
export function scriptSceneForSegment(scenes, segments, index) {
  const list = Array.isArray(scenes) ? scenes : [];
  const target = String(segments?.[index]?.scene || "").trim();
  if (!list.length || !target) return null;
  let nth = 0;
  for (let i = 0; i <= index; i += 1) {
    const name = String(segments[i]?.scene || "").trim();
    const prevName = i > 0 ? String(segments[i - 1]?.scene || "").trim() : "";
    if (name && name !== prevName && name === target) nth += 1;
  }
  const hits = list.filter((s) => String(s.location || "").trim() === target);
  return hits[nth - 1] || null;
}

// 把剧本场次渲染成紧凑参考块（下游 Agent 的 user 里用）
export function renderScriptScene(scene, { maxBeats = 40, beatCap = 160 } = {}) {
  if (!scene) return "";
  const head = [scene.intExt, scene.location, scene.timeOfDay].filter(Boolean).join(" · ");
  const lines = (Array.isArray(scene.beats) ? scene.beats : []).slice(0, maxBeats).map((b) => {
    if (b?.kind === "dialogue") {
      const tag = b.mode === "inner" ? "（内心）" : b.mode === "off" ? "（画外）" : "";
      return `${b.speaker || "?"}${tag}：${String(b.text || "").slice(0, beatCap)}`;
    }
    return String(b?.text || "").slice(0, beatCap);
  });
  return `${head}\n${lines.join("\n")}`;
}

// 按"本批场景区间"取剧本：分段阶段还没有分段，拿不到分段序号，所以按区间顺序 + 地点访问次序配对
// （同地点第几次出现 → 剧本里该地点的第几次访问）。返回给 A8 的主参考块。
// **必须先把剧本按"连续同地点"折叠成一次访问**：剧本的场次粒度与骨架/定界不一致
// （实测剧本 12 场、定界 9 场次——剧本把义体铺拆成 3 场、桥洞拆成 2 场），
// 不折叠的话"义体铺[17-83]"只会拿到剧本义体铺的第 1 场，后两场的内容整块丢掉，
// A8 就会以为那些节拍没内容可切。
// ranges＝[{scene,startUnit,endUnit}]（场记已核定的本批区间，按时间序）
export function scriptBlockForRanges(scenes, ranges) {
  const list = Array.isArray(scenes) ? scenes : [];
  if (!list.length || !Array.isArray(ranges) || !ranges.length) return "";
  const visits = [];
  for (const scene of list) {
    const name = String(scene?.location || "").trim();
    const last = visits[visits.length - 1];
    if (last && last.name === name) last.scenes.push(scene);
    else visits.push({ name, scenes: [scene] });
  }
  const counts = new Map();
  const parts = [];
  for (const range of ranges) {
    const name = String(range?.scene || "").trim();
    if (!name) continue;
    const nth = (counts.get(name) || 0) + 1;
    counts.set(name, nth);
    const hit = visits.filter((v) => v.name === name)[nth - 1];
    if (!hit) continue;
    const body = hit.scenes.map((scene) => renderScriptScene(scene)).filter(Boolean).join("\n");
    parts.push(`〔第 ${range.startUnit}-${range.endUnit} 句 → ${name}〕\n${body}`);
  }
  return parts.join("\n\n");
}

// 下游对剧本的疑点 → **先找编剧商议**（用编剧自己的 system，从编剧角度重核）
// → 编剧也定不了（undecided）→ 求助总控（导演）拍板。
// 疑点形如 { stage, problem, sourceText?, scriptText?, segmentIndex? }
// 多轮保持（用户 2026-09-12）：一轮问不出结论就带着分歧再问一轮（剧本↔下游持续对话），
// 只有编剧连续 MAX_WRITER_ROUNDS 轮都给 undecided 才上升导演。
const MAX_WRITER_ROUNDS = 2;

// 疑点"已裁定指纹"用的归一化：去掉空白与标点、截断到 120 字。
// 为什么归一化：同一处分歧模型每轮的措辞会有轻微出入（换个标点、多一个空格、断句不同），
// 直接拿原文字符串当键，会让同一个疑点被当成新疑点、永远绕不过去。
const DISPUTE_PUNCT = /[\s，。！？、；：""''「」『』（）()《》〈〉…—\-·,.!?;:"'\[\]]/g;
const normalizeDisputeProblem = (problem) =>
  String(problem || "").replace(DISPUTE_PUNCT, "").slice(0, 120);

// 疑点指纹：同一处分歧在不同轮次必须算出同一个键，用作 job.disputeRulings 的索引。
// 用 stage + 段号 + 归一化后的 problem —— 段号定位"在哪一段"，problem 描述"分歧是什么"。
export function disputeFingerprint(dispute) {
  if (!dispute) return "";
  return `${String(dispute.stage || "")}|${dispute.segmentIndex ?? ""}|${normalizeDisputeProblem(dispute.problem)}`;
}

// 过滤掉"编剧已裁定为 source（剧本无误）"的疑点：这些分歧编剧已拍板"原文/下游判断有误"，
// 再由 A12 重报只会一轮一轮打转（实测每轮都重报二三十处、编剧几乎每条都回"剧本已正确录入"）。
// **只过滤 source**：script（编剧改了剧本）不能记"以后不再报"——剧本改了，原文比对结果可能就不同了，
// 必须让程序拿新剧本重新判断。
export function filterRuledDisputes(disputes, rulings) {
  const list = Array.isArray(disputes) ? disputes : [];
  const map = rulings && typeof rulings === "object" ? rulings : {};
  const kept = [];
  let skipped = 0;
  for (const dispute of list) {
    const fingerprint = disputeFingerprint(dispute);
    if (fingerprint && map[fingerprint]?.verdict === "source") {
      skipped += 1;
      continue;
    }
    kept.push(dispute);
  }
  return { kept, skipped };
}

export async function resolveScriptDisputes({ job, settings, signal = null, disputes = [], report = () => {}, persist = null }) {
  const list = (disputes || []).filter((d) => d && String(d.problem || "").trim());
  if (!list.length) return { total: 0, scriptFixed: 0, sourceKept: 0, undecided: 0, director: null, rounds: 0 };
  const system = `${await loadAgentSystem(SCRIPT_SYSTEM_NAME)}

【本轮特别任务：剧本质疑复核】
下游环节在执行你的剧本时提出了疑点（可能是你写错了，也可能是原文本身有问题，或者下游看错了）。
请你**以编剧身份重新核对原文与剧本**，逐条裁决：
- verdict="script"：确认是剧本写错了 → 在 fix 里给出修正后的场次
- verdict="source"：剧本没错，是原文/下游判断有误 → 在 reason 里说清依据（引用原文原句）
- verdict="undecided"：你确实定不了 → 交导演拍板，在 reason 里写清双方证据
fix.scenes 的写法（**必须遵守，否则修正会被丢弃**）：
- 每场必须带 \`index\`＝**第几场**（从 1 开始，见下面给你的《现行剧本》编号），并带上该场修正后的完整内容（location/timeOfDay/intExt/beats）。
- 只给要改的场次，其余场次不要给。
- 原因：同一地点在剧本里可能出现多次（闪回后又回到同一地点），只按地点名无法定位到具体是哪一场；
  没有 index 的场次在"同名地点出现多次"时会被程序拒绝落地。
只输出 JSON：{"rulings":[{"index":疑点序号(从1开始),"verdict":"script|source|undecided","reason":"一句话依据","fix":{"scenes":[{"index":3,"location":"客厅","timeOfDay":"夜","intExt":"内","beats":[...]}]}}]}`;
  const result = { total: list.length, scriptFixed: 0, sourceKept: 0, undecided: 0, director: null, rounds: 0 };
  // 多轮：每轮把**还没定论**的疑点交给编剧复裁；已裁决的（改剧本 / 编剧坚持原文）不再重复问。
  // **真多轮**：把前几轮的原话（疑点 + 编剧自己的裁决）作为 messages 历史带过去——
  // 此前只是每轮重新拼一份清单＋一句"上一轮你判了定不了"，模型看不到自己上轮的原话，
  // 于是每轮都是"重新开庭"，同一处疑点来回横跳。历史只带文本、不带图片。
  const history = [];
  let pending = list;
  for (let round = 1; round <= MAX_WRITER_ROUNDS && pending.length; round += 1) {
    report(
      "status",
      `剧本疑点第 ${round}/${MAX_WRITER_ROUNDS} 轮商议：${pending.length} 处（${pending.map((d) => d.problem.slice(0, 24)).join(" / ")}）`,
    );
    const user = [
      `【现行剧本（带场号，fix 里的 index 以此为准）】\n${renderScriptNumbered(job.registries?.scriptRegistry?.scenes || []) || "（空）"}`,
      `【疑点清单（共 ${pending.length} 条）】`,
      pending
        .map((d, i) =>
          [
            `${i + 1}. 提出方：${d.stage || "下游环节"}${d.segmentIndex ? `（第${d.segmentIndex}段）` : ""}`,
            `   疑点：${String(d.problem).slice(0, 300)}`,
            d.scriptText ? `   剧本原文：${String(d.scriptText).slice(0, 300)}` : "",
            d.sourceText ? `   小说原文：${String(d.sourceText).slice(0, 300)}` : "",
          ]
            .filter(Boolean)
            .join("\n"),
        )
        .join("\n"),
      round > 1
        ? "上一轮你对其中若干条判了『定不了』。这一轮请再仔细核一遍原文与剧本：能定就定（script 或 source），确实无法裁定的才继续写 undecided。"
        : "",
    ]
      .filter(Boolean)
      .join("\n");
    let rulings = [];
    try {
      const parsed = await chatJson({ system, user, settings, signal, history });
      rulings = Array.isArray(parsed?.rulings) ? parsed.rulings : [];
      // 本轮原话记进历史：下一轮编剧能看到自己上一轮到底怎么裁的，不再"重新开庭"
      history.push({ role: "user", content: user });
      history.push({ role: "assistant", content: JSON.stringify({ rulings }) });
    } catch (error) {
      report("warning", `剧本商议第 ${round} 轮失败（${String(error?.message || error).slice(0, 120)}），本轮转为交导演`);
      break;
    }
    result.rounds = round;
    const stillPending = [];
    for (const item of pending) {
      const at = pending.indexOf(item) + 1;
      const ruling = rulings.find((r) => Number(r?.index) === at);
      const verdict = String(ruling?.verdict || "").trim();
      if (verdict === "script") {
        const scenes = ruling?.fix?.scenes;
        if (Array.isArray(scenes) && scenes.length) {
          const current = (job.registries?.scriptRegistry?.scenes || []).slice();
          let wrote = 0;
          for (const patch of scenes) {
            const idx = locateScriptScene(current, patch);
            if (idx < 0) {
              // 定位不到就**不要猜**：宁可这一场不打勾，也不能把别人的场覆盖掉
              report(
                "warning",
                `编剧给的修正场次定位不到（${String(patch?.location || "未命名").slice(0, 20)}${patch?.index ? ` 第${patch.index}场` : "缺 index"}）——同名地点出现多次时必须带 index，该场未落地`,
              );
              continue;
            }
            const next = normalizeRegistry("scriptRegistry", { scenes: [patch] }).scenes[0];
            if (!next) {
              report("warning", `编剧给的修正场次不合法（第${idx + 1}场），已跳过`);
              continue;
            }
            current[idx] = next;
            wrote += 1;
          }
          if (wrote) {
            await writeRegistry(
              job,
              "scriptRegistry",
              { ...(job.registries?.scriptRegistry || {}), scenes: current, text: renderScriptText(current) },
              { persist },
            );
            result.scriptFixed += 1;
            report("status", `编剧确认剧本有误并已修正（第 ${scenes.map((s) => s?.index).filter(Boolean).join("、")} 场）：${item.problem.slice(0, 60)}——${String(ruling.reason || "").slice(0, 80)}`);
          } else {
            report("warning", `编剧判『剧本有误』但修正未落地（定位不到或不合法）：${item.problem.slice(0, 60)}`);
            stillPending.push(item);
          }
        } else {
          report("warning", `编剧判『剧本有误』但没给修正值：${item.problem.slice(0, 60)}`);
          stillPending.push(item);
        }
      } else if (verdict === "source") {
        result.sourceKept += 1;
        // 记下"编剧已裁定剧本无误"的指纹：A12 下一轮收集疑点时会过滤掉它，避免同一分歧每次重跑都重报。
        // 只记 source；script（改剧本）不记，改完剧本后要比对新剧本重新判断。
        if (!job.disputeRulings || typeof job.disputeRulings !== "object") job.disputeRulings = {};
        job.disputeRulings[disputeFingerprint(item)] = { verdict: "source", at: new Date().toISOString() };
        report("status", `编剧复核后坚持剧本无误：${item.problem.slice(0, 60)}——${String(ruling.reason || "").slice(0, 100)}`);
      } else {
        stillPending.push(item);
      }
    }
    pending = stillPending;
  }
  // 裁决结果要立刻落盘（调用方实现 persist，与 writeRegistry 同口径）：
  // disputeRulings 是"下次不再重报"的依据，只留在内存里的话任务重启就丢了，又会开始打转。
  if (result.sourceKept && typeof persist === "function") persist(job);
  result.undecided = pending.length;
  if (pending.length) {
    result.director = await escalateScriptDisputes({ job, settings, signal, disputes: pending, report });
  }
  return result;
}

// 编剧也定不了 → 求助总控（导演）拍板（复用既定求助链：总控不可用则不停拍、只报警）
async function escalateScriptDisputes({ job, settings, signal, disputes, report }) {
  const consulted = await agentConsult({
    job,
    settings,
    kind: "scriptDispute",
    materials: {
      question:
        `编剧与下游环节对剧本/原文存在 ${disputes.length} 处分歧，编剧无法裁定（如上下）。请拍板：` +
        "promptFix＝给出修正方向（改剧本还是改原文口径）；relax＝以现有剧本为准带风险继续；degrade/none＝确认无法解决，停止任务交人工。",
      verifyIssues: disputes.map((d, i) => `${i + 1}. ${d.problem}`).join("\n").slice(0, 900),
    },
    onEvent: (m) => report("agent", `【总控】${m}`),
  }).catch(() => null);
  if (!consulted) {
    report("warning", `剧本分歧 ${disputes.length} 处编剧无法裁定，且总控不可用——按现有剧本继续，分歧记入已知风险`);
    job.knownRisks = [
      ...(job.knownRisks || []),
      { stage: "剧本商议", reason: disputes.map((d) => d.problem).join("\n").slice(0, 500), at: new Date().toISOString() },
    ];
    return null;
  }
  const action = consulted?.decision?.action;
  const detail = String(consulted?.decision?.detail || "").trim();
  report("status", `导演对剧本分歧拍板：${action}${detail ? `——${detail.slice(0, 160)}` : ""}`);
  if (action === "degrade" || action === "none") {
    job.knownRisks = [
      ...(job.knownRisks || []),
      { stage: "剧本商议", reason: disputes.map((d) => d.problem).join("\n").slice(0, 500), at: new Date().toISOString() },
    ];
  }
  return consulted?.decision || null;
}

// 冒烟测试可见的内部纯函数（不参与运行时逻辑）
export const __testables = { validateScript, stripForMatch };
