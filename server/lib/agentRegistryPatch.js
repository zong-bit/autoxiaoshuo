// 期6 遗留补齐：总控对话直接修改注册表（结构化补丁 + 双写）。
// 设计：总控在对话输出 registryPatches（kind/entryId/field/value），本模块逐条应用：
//   · 双写铁律——writeRegistry 统一走归一化+落盘文件+任务快照同步；
//   · 保护字段——id/humanConfirmed/source/updatedAt 绝不允许总控改（人工确认标志只能人工置位）；
//   · 条目定位——entryId 在注册表的条目数组（characters/props/scenes/transitions/chapters）里按 id 匹配，
//     匹配不到即拒绝该条（防 LLM 幻觉编 id 写脏数据）；
//   · 顶层字段——entryId 为空时改注册表顶层字段（如 visualBible.tone），同样走白名单外保护。
import { isRegistryKind, normalizeRegistry } from "./registries/schema.js";
import { writeRegistry } from "./registries/store.js";

const PROTECTED_FIELDS = new Set(["id", "humanConfirmed", "source", "updatedAt"]);
const ENTRY_ARRAYS = ["characters", "props", "scenes", "transitions", "chapters"];
const MAX_PATCHES = 8; // 单轮对话最多应用的补丁数（防失控刷写）

// 注册表类型别名：总控/模型几乎不会写全 "characterRegistry"，实测它写的是
// {"kind":"character","field":"appearanceAnchor"} —— 结果整条补丁被"未知注册表类型"拒掉，
// 而它想修的正是验收门报出来的那个问题。这里做一次宽松归一（简称/单复数/大小写/去 Registry 后缀）。
const KIND_ALIASES = {
  character: "characterRegistry", characters: "characterRegistry", cast: "characterRegistry", role: "characterRegistry",
  scene: "sceneRegistry", scenes: "sceneRegistry",
  prop: "propRegistry", props: "propRegistry",
  transition: "transitionRegistry", transitions: "transitionRegistry",
  sound: "soundRegistry", sounds: "soundRegistry",
  script: "scriptRegistry", scripts: "scriptRegistry",
  skeleton: "narrativeSkeleton", narrative: "narrativeSkeleton", beats: "narrativeSkeleton",
  style: "visualBible", bible: "visualBible", visualbible: "visualBible",
};

// 把模型写的 kind 归一到规范 kind；认不出来返回空串（调用方按"未知类型"拒绝）
export function resolveRegistryKind(raw) {
  const k = String(raw || "").trim();
  if (!k) return "";
  if (isRegistryKind(k)) return k;
  if (KIND_ALIASES[k]) return KIND_ALIASES[k];
  const bare = k.toLowerCase().replace(/registry$/, "").replace(/[_\s-]/g, "");
  const hit = Object.keys(KIND_ALIASES).find((a) => a.toLowerCase().replace(/[_\s-]/g, "") === bare);
  return hit ? KIND_ALIASES[hit] : "";
}

// 可用的规范 kind 列表（拼进报错信息，方便用户/模型自查）
const KIND_HINT = ["visualBible", "narrativeSkeleton", "characterRegistry", "propRegistry", "sceneRegistry", "transitionRegistry", "soundRegistry", "scriptRegistry"].join("/");

// 各注册表的可改字段白名单（与 schema.js 归一化保留字段一致——白名单外的字段
// 会被归一化静默丢弃，绝不能让它进 applied 清单误导用户）。
const EDITABLE_FIELDS = {
  visualBible: ["genre", "tone", "palette", "lighting", "materials", "eraTexture", "cameraLanguage", "characterStyling", "atmosphereSuffix", "negativeStyle", "locationMoods"],
  narrativeSkeleton: ["location", "mood", "summary", "title"],
  characterRegistry: ["name", "age", "height", "appearanceAnchor", "wardrobe", "build", "voiceAssetId", "voiceDescription", "voiceOnly", "aliases"],
  propRegistry: ["name", "appearanceAnchor", "trajectory", "interactive"],
  sceneRegistry: ["name", "space", "lighting", "palette", "materials", "visualAnchor", "baseImagePrompt"],
  transitionRegistry: ["technique", "reason", "description", "fromScene", "toScene"],
  soundRegistry: [],
  scriptRegistry: [],
};

// 解析 LLM 输出的 registryPatches：非法 kind / 缺 field / 受保护字段 → 丢弃并记录原因
export function normalizeRegistryPatches(raw) {
  const valid = [];
  const rejected = [];
  for (const item of Array.isArray(raw) ? raw : []) {
    const rawKind = String(item?.kind || "").trim();
    const field = String(item?.field || "").trim();
    const entryId = String(item?.entryId || "").trim() || null;
    // 宽松归一：总控写 "character" 也要认（否则它修不了验收门刚报出来的问题）
    const kind = resolveRegistryKind(rawKind);
    if (!kind) {
      rejected.push({ kind: rawKind, field, error: `未知注册表类型（可用：${KIND_HINT}）` });
      continue;
    }
    if (!field || PROTECTED_FIELDS.has(field)) {
      rejected.push({ kind, entryId, field, error: "字段缺失或受保护（id/humanConfirmed 等不可改）" });
      continue;
    }
    if (!(EDITABLE_FIELDS[kind] || []).includes(field)) {
      rejected.push({ kind, entryId, field, error: `该注册表不支持修改字段 ${field}` });
      continue;
    }
    if (item?.value === undefined || item.value === null || String(item.value).trim() === "") {
      rejected.push({ kind, entryId, field, error: "value 为空" });
      continue;
    }
    if (valid.length >= MAX_PATCHES) {
      rejected.push({ kind, entryId, field, error: "超过单轮补丁上限" });
      continue;
    }
    valid.push({
      kind,
      entryId,
      field,
      value: typeof item.value === "string" ? item.value.trim() : item.value,
      // scene：只对 locationMoods 这类"数组按地点定位"的字段有意义（补/改某一条地点基调）
      scene: String(item?.scene || "").trim(),
    });
  }
  return { valid, rejected };
}

// 应用单条补丁：返回 { ok, error? }。不直接改 job.registries——改副本后整体 writeRegistry（双写）。
function applyOnePatch(registry, patch) {
  const next = structuredClone(registry);
  if (!patch.entryId) {
    if (PROTECTED_FIELDS.has(patch.field)) return { ok: false, error: "受保护字段" };
    // locationMoods 是**数组、按地点名定位**，跟"顶层字段＝整体替换"不同口径：给了 scene 就 upsert 那一条
    // （有则改 mood、无则追加），没给 scene 才整体替换。
    // 为什么必须有这条（实测 2026-09-18，任务 c54f65aa）：验收员要求"中环要有自己一套基调"，而 A0 的
    // tone/materials 是**全片通用**字段、地点差异只能落进 locationMoods —— 该字段此前既不在白名单、
    // 也没有 upsert 通道，于是这条缺陷**永远修不掉**：A0 改了三轮都"未修复"，最后判定停滞、任务被取消
    // （用户："又他妈停了，简直离谱"）。
    if (patch.field === "locationMoods") {
      const scene = String(patch.scene || "").trim();
      if (!scene) {
        next.locationMoods = Array.isArray(patch.value) ? patch.value : [];
        return { ok: true, next };
      }
      const list = Array.isArray(next.locationMoods) ? next.locationMoods : [];
      const mood = typeof patch.value === "string" ? patch.value : String(patch.value?.mood || "");
      const hit = list.find((m) => String(m?.scene || "").trim() === scene);
      if (hit) hit.mood = mood;
      else list.push({ scene, mood });
      next.locationMoods = list;
      return { ok: true, next };
    }
    next[patch.field] = patch.value;
    return { ok: true, next };
  }
  for (const key of ENTRY_ARRAYS) {
    const list = Array.isArray(next[key]) ? next[key] : null;
    if (!list) continue;
    const entry = list.find((e) => e && String(e.id || "") === patch.entryId);
    if (!entry) continue;
    if (PROTECTED_FIELDS.has(patch.field)) return { ok: false, error: "受保护字段" };
    entry[patch.field] = patch.value;
    return { ok: true, next };
  }
  return { ok: false, error: `注册表里不存在条目 ${patch.entryId}` };
}

// 逐条应用（同 kind 的多条补丁合并为一次写入，减少落盘次数）。
// { job, patches, persist } → { applied: [...], rejected: [...] }
export async function applyRegistryPatches({ job, patches, persist = null }) {
  const { valid, rejected } = normalizeRegistryPatches(patches);
  const applied = [];
  // 按 kind 分组：每组从归一化后的当前值出发顺序打补丁，最后整体写一次
  const byKind = new Map();
  for (const patch of valid) {
    if (!byKind.has(patch.kind)) byKind.set(patch.kind, []);
    byKind.get(patch.kind).push(patch);
  }
  for (const [kind, list] of byKind) {
    let current = normalizeRegistry(kind, job.registries?.[kind] || {});
    for (const patch of list) {
      const result = applyOnePatch(current, patch);
      if (!result.ok) {
        rejected.push({ ...patch, error: result.error });
        continue;
      }
      current = result.next;
      applied.push({ kind, entryId: patch.entryId, field: patch.field });
    }
    await writeRegistry(job, kind, current, { persist });
  }
  return { applied, rejected };
}
