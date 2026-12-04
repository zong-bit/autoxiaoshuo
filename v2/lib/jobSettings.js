// 任务级设置（**唯一一份事实来源**）：v2/data/<jobId>/jobSettings.json。
// 目前四项：storyStartTime＝**正文起始时间**（由用户指定）；audioRefs＝**音频参考**（人声固定，最多 3 条）；
//           castSheet＝**用户角色表记账**；reuseScenes＝**是否复用已有场景白模**（创建任务时由用户选择，默认复用）。
//
// 铁律（用户 2026-10-05 点名）：
//   · **用户不填就如实标「未指定」**——绝不程序默认成白天/夜晚（那是不许的"默认化/特质化"）。
//   · 此后每段的昼夜/天气以**该段原文描述**为准；原文没依据就如实标「原文未写明」，不自行假定。
//   · 这里只做结构（读写文件、校验类型/长度）；**内容判断交 agent**。
import fs from "node:fs/promises";
import path from "node:path";
import { stateFile } from "./paths.js";
import { readState, writeState } from "./state.js";

export const JOB_SETTINGS_FILE = "jobSettings.json";
export const STORY_START_TIME_MAX = 200;
export const AUDIO_REF_NAME_MAX = 200;
// 参考音频条数上限：H3 的 MiniMaxH3ReferenceToVideo 节点 ref_audios 是 autogrow（prefix=ref_audio_，min 0、**max 3**）
// —— 用户 2026-10-07：「这个参考音频怎么只能挂一个？这个工作流支持3个啊」。
export const AUDIO_MAX = 3;

// 归一化：只留一个字符串（用户填的原话，逐字保留；空＝未指定）。
export function resolveStoryStartTime(jobSettings) {
  return String(jobSettings?.storyStartTime ?? "").trim();
}

// —— 场景白模复用（用户 2026-11-11 定）——
// 默认 true（同图同场景直接复用全局白模，省算力）；
// 只有用户**明确关掉**才返回 false（上次场景建坏了、本任务要从头重建时用）。
export function resolveReuseScenes(jobSettings) {
  return jobSettings?.reuseScenes !== false;
}

export function reuseScenesFactText(jobSettings) {
  if (resolveReuseScenes(jobSettings)) {
    return "【场景白模复用】本任务**允许复用**已有场景白模（同一张场景图 + 同一批备注 → 直接命中全局场景库，不重复建模）。"
      + "同一场景只建一次；**不要给同一场景另起名字/别名**再建一份（那会绕开复用、白烧 token 和 Blender）。";
  }
  return "【场景白模复用】**用户已关闭复用**：本任务每个场景都按当前输入**重新建模一次**（不读全局场景库）。"
    + "重建只做一次：产物齐了就复用本任务内的结果，**不许反复重建、也不许在“复用/置空”之间来回改**；"
    + "场景名仍以场景表里的规范名为准，不许另起名字。";
}

// —— 音频参考（**人声固定**，最多 AUDIO_MAX 条）——
// 每条＝uploads/ 下的**裸文件名**（不含目录、不许路径穿越）；空数组＝未提供。
// 用途：出片时逐条上传到 ComfyUI，各挂一个 LoadAudio 节点 → 960 的 ref_audios.ref_audio_0/1/2。
// 兼容：早期单值字段 `audioRef`（字符串）读取时并入本数组（当时的真实数据，不是默认值）。
export function resolveAudioRefs(jobSettings) {
  const list = Array.isArray(jobSettings?.audioRefs) ? jobSettings.audioRefs : [];
  const legacy = jobSettings?.audioRef;
  const all = [...list, ...(typeof legacy === "string" && legacy.trim() ? [legacy] : [])];
  const out = [];
  for (const raw of all) {
    const name = String(raw ?? "").trim();
    if (!name) continue;
    // 结构护栏：只接受裸文件名（任何分隔符/.. 一律拒），防路径穿越。
    if (name.includes("/") || name.includes("\\") || name.includes("..")) continue;
    if (name.length > AUDIO_REF_NAME_MAX) continue;
    if (out.includes(name)) continue;
    out.push(name);
    if (out.length >= AUDIO_MAX) break;
  }
  return out;
}

// —— 用户角色表**记账**（内容本体在任务目录 castSheet.md；这里只记"有没有/多少字/从哪来"）——
// 为什么要单列这个记录（用户 2026-10-08 报障："我没看到任务里面有任何引用的地方"）：
//   程序必须**如实说清**这份任务的角色表是从哪来的（payload＝客户端直接给 / preset:<id>＝从任务集带出），
//   没带也要写 present:false——**不许静默缺席**。只做结构，不解读内容。
export function resolveCastSheet(jobSettings) {
  const raw = jobSettings?.castSheet;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { present: false, chars: 0, source: "" };
  return {
    present: raw.present === true,
    chars: Number(raw.chars) || 0,
    source: String(raw.source ?? "").trim(),
  };
}

// —— 事实文本（**唯一实现**，给总控）——
// 铁律（用户 2026-10-07 报障：观澜的台词用了别的音色）：**只说"程序会挂音频"是不够的**——
//   音频挂到节点上只是"有这段音频"，模型还需要**提示词里用 `<Audio N>` 把它绑到某个说话者**，
//   否则它不知道第几条是哪个人 → 音色错配。所以这里必须把"要绑"这条**说清**，不能再写"你不用在提示词里写音频参数"。
export function audioRefsFactText(jobSettings) {
  const refs = resolveAudioRefs(jobSettings);
  if (!refs.length) return "【音频参考（人声固定）】用户未提供（出片不挂参考音频；模板里的 LoadAudio 节点会被摘掉，不会拿空音频去跑）。";
  const list = refs.map((f, i) => `第 ${i + 1} 条＝<Audio ${i + 1}>（${f}）`).join("；");
  return `【音频参考（人声固定）】用户提供了 ${refs.length} 条（最多 ${AUDIO_MAX} 条，存在 uploads/ 下）：${list}`
    + `。出片时程序会按**这个顺序**把它们挂到 H3 的 ref_audios（第 1 条→ref_audio_0，依此类推）。`
    + `**要让某条音频绑到某个说话者，必须由 enrich 在 prompt.h3.txt 里用 \`<Audio N>\` 写明**（只写"声线：低沉沙哑"这类文字不算绑上，模型不知道哪条音频是谁）——`
    + `所以这一条**不是"你不用管"**：你（总控）发 enrich 时要把音频清单交给它，并核对它有没有把**对得上的人**绑上。`
    + `**对不上就不绑**：某条音频的用户文件名/标注明显不是本段某个说话者时，不要为了"有音频就绑一条"硬套（那会把别人的音色塞给他）；判断不了就如实写进 notes。`;
}

// —— 参考音频清单（给 **enrich / qc:segment** 的专用事实）——
// 程序只搬运"第 N 条＝哪份文件"这个事实；**哪条对应哪个角色一律由 agent 按内容判断**（不做名字匹配、不替 agent 配对，
// 与 userRefFacts.js 的铁律一致）。enrich 用它写 `<Audio N>` 绑定；qc:segment 用它核对"绑没绑"。
// N 与出片时的接线对应：第 N 条 → ref_audios.ref_audio_{N-1} → 提示词里的 `<Audio N>`。
export function audioRefsBindingFactText(jobSettings) {
  const refs = resolveAudioRefs(jobSettings);
  if (!refs.length) return "【本片参考音频（人声固定）】用户未提供——不要在提示词里写 `<Audio N>`。";
  const list = refs.map((f, i) => `第 ${i + 1} 条＝<Audio ${i + 1}>（用户给的文件名：${f}）`).join("；");
  return `【本片参考音频（人声固定，最多 ${AUDIO_MAX} 条）】用户提供了 ${refs.length} 条，出片时程序按**这个顺序**挂上：${list}。\n`
    + `· **只有当某条音频确实对得上本段某个说话者时，才在本段 prompt.h3.txt 里用 \`<Audio N>\` 绑到他**（H3 官方：\`<Audio N>\` 表示可复用的音频参考）。\n`
    + `· 只写"声线：…"的文字描述**不算绑上**——那只是文字，模型不知道哪条音频对应谁；但**没有对得上的音频时就只写文字声线，一条 \`<Audio N>\` 都不写**。\n`
    + `· **无实体角色（voiceOnly：脑内声音/通讯/广播）同样按"能对上才绑"处理**：能对上才占独立 \`<Subject N>\` + 独立 \`<Audio N>\`。\n`
    + `· 文件名只是用户起的名字——**哪条对应哪个角色由你按内容/素材名判断**（程序不替你配对）；**对不上就别绑**，判断不了就如实写进 notes，不要硬绑。\n`
    + `· 一条音频只绑一个说话者；本段用不到的参考音频不要乱绑。`;
}

// —— 事实文本（**唯一实现**，喂给 enrich / scenes(提取) / qc:segment / 总控开局事实）——
//   · 指定 → 【正文起始时间（用户指定）】夜晚
//   · 未指定 → 【正文起始时间】用户未指定（请勿自行假定昼夜）
export function storyStartTimeFactText(jobSettings) {
  const t = resolveStoryStartTime(jobSettings);
  if (!t) {
    return "【正文起始时间】用户未指定（请勿自行假定昼夜）：不得替用户指定起始时段；此后以各段原文描述为准，原文未写就如实标「原文未写明」。";
  }
  return `【正文起始时间（用户指定）】${t}（用户指定，不是程序默认；此后以各段原文描述为准，原文未写就如实标「原文未写明」）。`;
}

// 结构校验（只判类型/长度/条数，不判内容）：只接受 storyStartTime / audioRefs / castSheet / reuseScenes 四个键。
export function validateJobSettings(patch) {
  const errors = [];
  if (!patch || typeof patch !== "object" || Array.isArray(patch)) {
    return { ok: false, errors: [{ path: "(根)", message: "必须是 JSON 对象" }] };
  }
  for (const key of Object.keys(patch)) {
    if (key !== "storyStartTime" && key !== "audioRefs" && key !== "castSheet" && key !== "reuseScenes") errors.push({ path: key, message: `不认识的设置项：${key}` });
  }
  if (patch.reuseScenes !== undefined && typeof patch.reuseScenes !== "boolean") {
    errors.push({ path: "reuseScenes", message: `必须是布尔（实际 ${typeof patch.reuseScenes}）` });
  }
  if (patch.storyStartTime !== undefined) {
    if (typeof patch.storyStartTime !== "string") errors.push({ path: "storyStartTime", message: `必须是字符串（实际 ${typeof patch.storyStartTime}）` });
    else if (patch.storyStartTime.length > STORY_START_TIME_MAX) errors.push({ path: "storyStartTime", message: `最长 ${STORY_START_TIME_MAX} 字（实际 ${patch.storyStartTime.length}）` });
  }
  if (patch.audioRefs !== undefined) {
    if (!Array.isArray(patch.audioRefs)) errors.push({ path: "audioRefs", message: `必须是字符串数组（实际 ${typeof patch.audioRefs}）` });
    else if (patch.audioRefs.length > AUDIO_MAX) errors.push({ path: "audioRefs", message: `最多 ${AUDIO_MAX} 条（实际 ${patch.audioRefs.length} 条）` });
    else {
      patch.audioRefs.forEach((raw, i) => {
        if (typeof raw !== "string") { errors.push({ path: `audioRefs[${i}]`, message: `必须是字符串（实际 ${typeof raw}）` }); return; }
        if (raw.length > AUDIO_REF_NAME_MAX) { errors.push({ path: `audioRefs[${i}]`, message: `最长 ${AUDIO_REF_NAME_MAX} 字（实际 ${raw.length}）` }); return; }
        if (raw.includes("/") || raw.includes("\\") || raw.includes("..")) {
          errors.push({ path: `audioRefs[${i}]`, message: "只接受 uploads/ 下的**裸文件名**（不含目录、不许 .. 路径穿越）" });
        }
      });
    }
  }
  if (patch.castSheet !== undefined) {
    // castSheet＝**记账**（不是内容本体）：{present, chars, source}。只判结构，不解读。
    const v = patch.castSheet;
    if (!v || typeof v !== "object" || Array.isArray(v)) errors.push({ path: "castSheet", message: "必须是对象 {present, chars, source}" });
    else {
      if (typeof v.present !== "boolean") errors.push({ path: "castSheet.present", message: `必须是布尔（实际 ${typeof v.present}）` });
      if (v.chars !== undefined && typeof v.chars !== "number") errors.push({ path: "castSheet.chars", message: `必须是数字（实际 ${typeof v.chars}）` });
      if (v.source !== undefined && typeof v.source !== "string") errors.push({ path: "castSheet.source", message: `必须是字符串（实际 ${typeof v.source}）` });
    }
  }
  return { ok: errors.length === 0, errors };
}

// 读任务级设置。文件不存在＝如实「未指定」（不假装有）。
export async function loadJobSettings(jobId) {
  const res = await readState(jobId, JOB_SETTINGS_FILE);
  if (!res.ok) {
    return { ok: true, exists: false, settings: { storyStartTime: "", audioRefs: [], castSheet: resolveCastSheet(null), reuseScenes: true }, raw: {}, note: "该任务还没有 jobSettings.json（起始时间＝未指定；音频参考＝未提供；角色表＝未提供；场景复用＝默认允许）" };
  }
  const raw = res.data && typeof res.data === "object" && !Array.isArray(res.data) ? res.data : {};
  return { ok: true, exists: true, settings: { storyStartTime: resolveStoryStartTime(raw), audioRefs: resolveAudioRefs(raw), castSheet: resolveCastSheet(raw), reuseScenes: resolveReuseScenes(raw) }, raw };
}

// 写任务级设置（部分更新；唯一一份）：校验 → 合并 → 原子写（writeState 自带 mkdir + rename）。
export async function saveJobSettings(jobId, patch) {
  const check = validateJobSettings(patch);
  if (!check.ok) return { ok: false, errors: check.errors };
  const current = await loadJobSettings(jobId);
  const raw = { ...(current.raw || {}) };
  if (patch.storyStartTime !== undefined) raw.storyStartTime = String(patch.storyStartTime);
  if (patch.audioRefs !== undefined) {
    raw.audioRefs = [...patch.audioRefs];
    delete raw.audioRef; // 旧单值字段并入 audioRefs 后不再保留（避免同一事实两个来源）
  }
  if (patch.castSheet !== undefined) raw.castSheet = resolveCastSheet(patch);
  if (patch.reuseScenes !== undefined) raw.reuseScenes = patch.reuseScenes === true;
  const next = { ...raw, storyStartTime: resolveStoryStartTime(raw), audioRefs: resolveAudioRefs(raw), castSheet: resolveCastSheet(raw), reuseScenes: resolveReuseScenes(raw) };
  const file = stateFile(jobId, JOB_SETTINGS_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await writeState(jobId, JOB_SETTINGS_FILE, next);
  return { ok: true, settings: { storyStartTime: next.storyStartTime, audioRefs: next.audioRefs, castSheet: next.castSheet, reuseScenes: next.reuseScenes }, raw: next };
}
