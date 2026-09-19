// A0 风格锚定Agent：从小说原文推导全片视觉风格圣经（visualBible）。
// 定位：**全片总视觉设计**——下游角色造型、道具材质、场景底图、转场、位置图、视频提示词
// 全部从它派生（A2 只是在你手填的角色表基础上补充完善，风格基调同样由这里定），
// 所以它排在 A2/A3/A4 之前跑。
// 幂等：注册表已存在且字段齐全 → 直接复用（人工确认过的绝不重算）。
// 失败**不降级**：返回 { ok:false } 由 _runAgentStage 冻结任务并报警——没有总视觉设计就跑完整片，
// 成片必然是全片风格漂移的废片。
import { writeRegistry, syncRegistriesFromDisk } from "../registries/store.js";
import { withBrief } from "../job/teamDialogue.js";
import { runAgent } from "./base.js";
import { collectCharacterNames } from "./characters.js";
import { skeletonSceneOrder } from "./skeleton.js";

const REQUIRED_FIELDS = ["genre", "tone", "lighting", "cameraLanguage", "atmosphereSuffix"];

function bibleComplete(data) {
  return REQUIRED_FIELDS.every((f) => String(data?.[f] || "").trim());
}

// { job, settings, addEvent, persist, signal, rejectFeedback }
// rejectFeedback：被交接验收打回重做时传缺陷清单（拼进 user，要求逐条修正）
export async function runStyleStage({ job, settings, addEvent = null, persist = null, signal = null, rejectFeedback = "" }) {
  await syncRegistriesFromDisk(job);
  const report = (type, message) => { if (typeof addEvent === "function") addEvent(job, type, message); };
  const existing = job.registries?.visualBible;
  // 人工确认过的绝不重算（哪怕字段不全）——否则人工改过的风格会被模型重新生成覆盖。
  // **打回返工时不能复用**（rejectFeedback 非空）：复用会把这一轮返工整个短路掉——看起来在改，其实一次
  // 模型都没调。实测任务 6da43d27：验收连打三轮"materials 仍写细缆索、氛围后缀仍含雨雾"，A0 一次都没
  // 真的重跑（注册表里那份从头到尾没变），最后判停滞、任务被取消（用户："还他妈卡A0"）。
  // 这与 A1 骨架那条"打回返工时不能复用"是同一个坑（见 agents/skeleton.js 的同名注释）。
  if (existing?.humanConfirmed === true) {
    return { ok: true, reused: true, data: existing };
  }
  if (!rejectFeedback && bibleComplete(existing)) {
    return { ok: true, reused: true, data: existing };
  }
  // 角色名来源：骨架∪角色表∪分段（collectCharacterNames），**不读 A2 的注册表**——
  // A0 现在跑在 A2 之前（A2/A3 的外观锚点要按风格圣经走），此时注册表还是空的，
  // 读注册表会恒为空、风格圣经里就少了"出场角色"这一项。
  const cast = collectCharacterNames(job).join("、");
  // 全片地点清单：基调必须覆盖全片，所以要把地点给模型，让它逐地点给氛围基调（locationMoods）
  const sceneOrder = skeletonSceneOrder(job.registries?.narrativeSkeleton);
  const userBase = [
    `【小说剧情原文】\n${String(job.story || "").slice(0, 6000)}`,
    // 用户显式指定的风格总纲：优先级高于"从原文自行推断题材"，模型必须按它定调；
    // 没提到的部分才由原文推断补全。放在原文之后、其它素材之前，保证它最显眼。
    job.styleGuide
      ? `【风格总纲（用户显式指定，最高优先级，必须严格遵守）】\n${String(job.styleGuide).slice(0, 1200)}`
      : "",
    job.notes ? `【用户全局创作说明】\n${String(job.notes).slice(0, 800)}` : "",
    cast ? `【出场角色】\n${cast}` : "",
    sceneOrder.length ? `【全片地点清单（按时间序，locationMoods 必须逐一覆盖）】\n${sceneOrder.join(" → ")}` : "",
    // 返工时把**现行版本**原样摆出来：验收给的缺陷常常是"改某一个字段"（如把 materials 里的"细缆索"
    // 改成与原文一致的"粗缆索"）。只给缺陷、不给现版，模型会整份重写、又写回它自己的习惯用词——
    // 实测任务 6da43d27 连打三轮都是同一句话没改，就是这么来的。
    rejectFeedback && existing
      ? `【现行风格圣经（上一版，本轮**只按缺陷逐条修正它**，不要重写成另一套）】\n${JSON.stringify(existing).slice(0, 1600)}`
      : "",
    // 被交接验收打回重做时：把缺陷清单原样交给 A0，要求逐条修正
    rejectFeedback ? `${rejectFeedback}\n（上一轮交接验收打回的问题，本轮必须逐条修正）` : "",
  ].filter(Boolean).join("\n\n");
  // 团队与身份 + 与 A0 相关的最近对话（打回原话等）——所有 Agent 共用同一个 helper
  const user = await withBrief(job, "A0", userBase, { stage: "style" });
  const result = await runAgent({
    name: "style",
    user,
    settings,
    registryKind: "visualBible",
    validate: (data) => (bibleComplete(data) ? { ok: true } : { ok: false, error: "风格圣经字段不全（tone/lighting/cameraLanguage/atmosphereSuffix 缺一不可）" }),
    maxTokens: 2048,
    signal,
    log: (msg) => report("warning", `风格锚定重试：${msg}`),
  });
  if (!result.ok) {
    report("warning", `风格锚定失败（${result.error}）——全片总视觉设计缺失，本阶段冻结任务等排查，不降级继续`);
    return { ok: false, error: result.error };
  }
  await writeRegistry(job, "visualBible", result.data, { persist });
  report("status", `风格锚定完成：色调「${result.data.tone.slice(0, 30)}」，氛围后缀已入注册表`);
  return { ok: true, reused: false, data: result.data };
}
