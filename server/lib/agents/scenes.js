// A4 场景设计Agent：为每个场景产出结构化场景卡（sceneRegistry）。
// 合并策略：注册表里已 humanConfirmed 的场景原样保留（人工改过的绝不重算）；
// 其余场景（新出现或未确认）交 LLM 设计，设计时保留已有 baseImageId（图已生则不重生成）。
// 失败降级：返回 { ok:false }，ensureChainSceneImages 回退 composeScenePrompt 每段现写，不弄挂任务。
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { normalizeRegistry } from "../registries/schema.js";
import { sameSceneName } from "../job/sceneNames.js";
import { withBrief } from "../job/teamDialogue.js";
import { runAgent } from "./base.js";
import { visualBibleBlock } from "../visualBible.js";
import { renderScriptScene } from "./script.js";

// 分段 LLM 偶尔会吐「场景」「画面」这类占位词当 scene 名：不是真实地点，
// 进了注册表会生成一张莫名其妙的场景图并污染整条场景链（用户 2026-09-10 报障）
const GENERIC_SCENE_RE = /^(场景|画面|此处|这里|某处|未知|无|地点|环境|室内|室外|场地)$/;

// 注入 A4 的小说原文上限。此前 A4 只拿到每段 200 字的剧情摘要、拿不到原文，
// 而它要产出场景卡（空间/锚点/光照/底图提示词）——没有原文就只能照着摘要编。
const STORY_CAP = 8000;

// 从分段收集场景：name → 该场景首次出现的若干段剧情摘要。
// 兜底（2026-09-11 用户报障）：骨架的地点清单也一并纳入——分段把某个地点整个漏掉/并进旧场景时
// （实测「西区下水道」4 拍、「回忆·出租屋」整段消失），只按 segment.scene 收集就永远不会有这个场景：
// 没有场景卡 → 没有场景图 → 也没有对应转场条目，整段剧情落不了地。
function collectSceneBriefs(job) {
  const byName = new Map();
  const ensure = (name) => {
    if (!byName.has(name)) byName.set(name, []);
    return byName.get(name);
  };
  for (const segment of job.segments || []) {
    const name = String(segment?.scene || "").trim();
    if (!name || GENERIC_SCENE_RE.test(name)) continue;
    const briefs = ensure(name);
    if (briefs.length < 3) {
      const text = String(segment.storyText || segment.title || "").slice(0, 200);
      if (text) briefs.push(text);
    }
  }
  // 骨架地点补齐（只补分段里完全没有的地点，避免"雾港小巷深处"这类同义名多生成一个场景）
  const names = [...byName.keys()];
  for (const chapter of job.registries?.narrativeSkeleton?.chapters || []) {
    const loc = String(chapter?.location || "").trim();
    if (!loc || GENERIC_SCENE_RE.test(loc)) continue;
    if (names.some((name) => sameSceneName(name, loc))) continue;
    const briefs = ensure(loc);
    if (!briefs.length && chapter.summary) briefs.push(String(chapter.summary).slice(0, 200));
    names.push(loc);
  }
  return byName;
}

function buildUser(job, sceneNames, rejectFeedback = "", currentByName = new Map()) {
  const byName = collectSceneBriefs(job);
  const lines = [...sceneNames].map((name) => {
    const briefs = (byName.get(name) || []).map((b, i) => `  段${i + 1}：${b}`).join("\n");
    return `场景「${name}」：\n${briefs || "  （无剧情摘要）"}`;
  });
  const bible = job.registries?.visualBible;
  const cast = (job.registries?.characterRegistry?.characters || [])
    .map((c) => c.name)
    .filter(Boolean)
    .join("、");
  // 剧本场次（第二份参考）：编剧已按场次理好动作行/对白行，还写了内外景与日夜——
  // 场景设计据此判断空间性质（室内/室外、昼夜、光线条件）比摘要更可靠。
  const scriptScenes = (job.registries?.scriptRegistry?.scenes || [])
    .slice(0, 24)
    .map((scene) => renderScriptScene(scene, { maxBeats: 16, beatCap: 120 }))
    .filter(Boolean);
  // 返工轮：把**上一版场景卡**原样交给模型当修订基准（用户 2026-09-15 定稿：打回重写必须带上一版上下文，
  // 只改被点出的问题、其余逐字保留）。此前返工只给剧情摘要和打回意见，模型看不到自己上一版写了什么，
  // 只能整段重写（等于抽卡），没问题的场景卡也跟着全变。
  const currentLines = [...sceneNames]
    .map((name) => currentByName.get(name))
    .filter(Boolean)
    .map(
      (s) =>
        `场景「${s.name}」｜空间：${String(s.space || "")}｜视觉锚点：${String(s.visualAnchor || "")}｜光照：${String(s.lighting || "")}｜底图提示词：${String(s.baseImagePrompt || "")}`,
    );
  return [
    `【待设计场景清单】\n${lines.join("\n\n")}`,
    currentLines.length
      ? `【上一版场景卡（本次是返工修订，逐字照抄的基准）】\n${currentLines.join("\n")}\n（修订规则：只改被点出的问题，其余字段与上一版逐字一致）`
      : "",
    bible ? visualBibleBlock(bible) : "（未设定，按剧情自行把握统一基调）",
    cast ? `【出场角色】\n${cast}` : "",
    scriptScenes.length
      ? `【剧本场次（编剧转写，第二份参考：内外景/日夜/这场在演什么；与原文有出入以原文为准，并把出入报进 disputes）】\n${scriptScenes.join("\n\n")}`
      : "",
    // 原文是空间/道具/光照描写的唯一事实源：场景卡必须从这里对，而不是照着摘要编
    `【小说原文节选（场景细节以此为准）】\n${String(job.story || "").slice(0, STORY_CAP)}`,
    rejectFeedback ? `${rejectFeedback}\n（上一轮交接验收打回的问题，本轮必须逐条修正）` : "",
  ].filter(Boolean).join("\n\n");
}

function validateScenes(data, requiredNames) {
  const list = Array.isArray(data?.scenes) ? data.scenes : [];
  const got = new Set(list.map((s) => String(s.name || "").trim()));
  const missing = requiredNames.filter((n) => !got.has(n));
  if (missing.length) return { ok: false, error: `缺少场景设计：${missing.join("、")}` };
  const bad = list.find((s) => !String(s.baseImagePrompt || "").trim() || !String(s.visualAnchor || "").trim());
  if (bad) return { ok: false, error: `场景「${bad.name}」缺 visualAnchor 或 baseImagePrompt` };
  return { ok: true };
}

// 合并：按 allNames 顺序，人工确认/已有条目优先保留 baseImageId（图已生则不丢引用）
export function mergeSceneEntries(allNames, existingByName, designed) {
  return allNames.map((name) => {
    const prev = existingByName.get(name);
    const fresh = designed.find((s) => String(s.name || "").trim() === name);
    const base = fresh || prev;
    if (!base) return null;
    return {
      ...base,
      baseImageId: (prev && prev.baseImageId) || base.baseImageId || "",
      humanConfirmed: prev?.humanConfirmed === true || base.humanConfirmed === true,
    };
  }).filter(Boolean);
}

// { job, settings, addEvent, persist, signal, rejectFeedback }
// rejectFeedback：被交接验收打回重做时传缺陷清单（拼进 user，要求逐条修正）
export async function runScenesStage({ job, settings, addEvent = null, persist = null, signal = null, rejectFeedback = "" }) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  const byName = collectSceneBriefs(job);
  const allNames = [...byName.keys()];
  if (!allNames.length) return { ok: true, skipped: true };

  const existing = normalizeRegistry("sceneRegistry", job.registries?.sceneRegistry || {});
  const existingByName = new Map(existing.scenes.map((s) => [s.name, s]));
  // 需要（重）设计的：不存在、或未人工确认且缺完整设计的条目。
  // 注意：migrate.js 推导的旧任务雏形只有 visualAnchor/baseImagePrompt（space 等为空），
  // 必须视为未设计交 A4 重做；否则旧雏形会永久挡住真正的场景设计。
  // 返工轮（rejectFeedback 非空）例外：验收门点出的缺陷常常落在"上一版已写好、但写漏/写偏"的条目上，
  // 而"已有底图提示词+空间"就等于设计完成 → 该条目被排除在 toDesign 之外、模型压根没有机会改它 →
  // 交付物逐字节不变 → 门反复报同一条、最后升级投资人停拍（A2 角色注册实测栽在这里）。
  // 因此返工轮把"人工确认过"以外的条目全部重新交模型修订（人工确认条目不可被程序/模型改动）。
  const rework = String(rejectFeedback || "").trim().length > 0;
  const isDesigned = (s) =>
    s?.humanConfirmed === true || (!rework && String(s?.baseImagePrompt || "").trim() && String(s?.space || "").trim());
  const toDesign = allNames.filter((name) => !isDesigned(existingByName.get(name)));
  const kept = allNames.filter((name) => toDesign.includes(name) === false);

  let designed = [];
  if (toDesign.length) {
    const result = await runAgent({
      name: "scenes",
      user: await withBrief(job, "A4", buildUser(job, toDesign, rejectFeedback, existingByName), { stage: "scenes" }),
      settings,
      registryKind: "sceneRegistry",
      validate: (data) => validateScenes(data, toDesign),
      maxTokens: 8192,
      signal,
      log: (msg) => report("warning", `场景设计重试：${msg}`),
    });
    if (!result.ok) {
      report("warning", `场景设计Agent失败（${result.error}），缺设计的场景将回退逐段现写提示词`);
      return { ok: false, error: result.error, kept: kept.length };
    }
    designed = result.data.scenes;
  }

  // 合并：保留顺序按 allNames，人工确认/已有条目优先保留 baseImageId
  const merged = mergeSceneEntries(allNames, existingByName, designed);

  await writeRegistry(job, "sceneRegistry", { scenes: merged }, { persist });
  report("status", `场景设计完成：${merged.length} 个场景（新设计 ${designed.length}，复用 ${kept.length}）`);
  return { ok: true, designed: designed.length, kept: kept.length, scenes: merged };
}
