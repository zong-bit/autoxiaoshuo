// 旧任务注册表兜底推导：注册表体系上线前创建的任务没有 registries，
// 从现有字段推导雏形，保证新链路（读注册表做决策）对旧任务不报错、行为可解释。
// 推导规则只读不改：不猜测原文，仅把已有结构化字段搬进契约形状。
import { writeRegistriesBulk } from "./store.js";
import { REGISTRY_KINDS } from "./schema.js";

function collectSceneNames(job) {
  const names = [];
  const seen = new Set();
  for (const segment of job.segments || []) {
    const value = String(segment?.scene || "").trim();
    if (value && !seen.has(value)) {
      seen.add(value);
      names.push(value);
    }
    for (const item of segment?.imagePrompts || []) {
      if (item?.type !== "scene") continue;
      const name = String(item?.name || "").trim();
      if (name && !seen.has(name)) {
        seen.add(name);
        names.push(name);
      }
    }
  }
  return names;
}

function deriveCharacterRegistry(job) {
  const cast = Array.isArray(job.cast) ? job.cast : [];
  if (!cast.length) return null;
  const images = job.images || [];
  return {
    characters: cast.map((c, i) => {
      const name = String(c?.name || "").trim();
      if (!name) return null;
      // 无实体角色（只闻其声）：不绑参考图
      const voiceOnly = c?.voiceOnly === true;
      const refImages = voiceOnly
        ? []
        : images
            .filter((img) => img.kind === "character" && String(img.label || "").trim() === name)
            .map((img) => img.id);
      return {
        id: `CH${String(i + 1).padStart(3, "0")}`,
        name,
        appearanceAnchor: String(c?.appearance || "").slice(0, 400),
        wardrobe: "",
        build: [c?.gender, c?.age].filter(Boolean).join(" / "),
        voiceAssetId: "",
        voiceDescription: String(c?.voice || "").slice(0, 120),
        voiceOnly,
        referenceImageIds: refImages,
        source: "migrated",
        humanConfirmed: false,
      };
    }).filter(Boolean),
  };
}

function derivePropRegistry(job) {
  const props = Array.isArray(job.props) ? job.props : [];
  if (!props.length) return null;
  const images = job.images || [];
  return {
    props: props.map((p, i) => {
      const name = String(p?.name || "").trim();
      if (!name) return null;
      const refImages = images
        .filter((img) => img.kind === "prop" && String(img.label || "").trim() === name)
        .map((img) => img.id);
      return {
        id: `PR${String(i + 1).padStart(3, "0")}`,
        name,
        appearanceAnchor: String(p?.description || "").slice(0, 400),
        trajectory: p?.recurring ? "反复出现，需锚定图保持一致性" : "",
        referenceImageIds: refImages,
        recurring: p?.recurring === true,
        humanConfirmed: false,
      };
    }).filter(Boolean),
  };
}

function deriveSceneRegistry(job) {
  const names = collectSceneNames(job);
  if (!names.length) return null;
  const images = job.images || [];
  return {
    scenes: names.map((name, i) => {
      const baseImage = images.find(
        (img) => img.kind === "scene" && String(img.label || "").trim() === name,
      );
      // 视觉锚点取该场景首次出现的生图提示词（旧任务里最接近「场景长什么样」的权威描述）
      let anchor = "";
      for (const segment of job.segments || []) {
        for (const item of segment?.imagePrompts || []) {
          if (item?.type === "scene" && String(item?.name || "").trim() === name && item?.prompt) {
            anchor = String(item.prompt).slice(0, 500);
            break;
          }
        }
        if (anchor) break;
      }
      return {
        id: `SC${String(i + 1).padStart(3, "0")}`,
        name,
        space: "",
        lighting: "",
        palette: "",
        materials: "",
        visualAnchor: anchor,
        baseImagePrompt: anchor,
        baseImageId: baseImage ? baseImage.id : "",
        humanConfirmed: false,
      };
    }),
  };
}

// 幂等：只补缺失的注册表，已有的不覆盖（人工确认过的数据绝不能被推导冲掉）。
// 返回补写的 kind 列表。
export async function ensureRegistriesForJob(job, { persist = null } = {}) {
  if (!job?.id) return [];
  const derived = {
    characterRegistry: deriveCharacterRegistry(job),
    propRegistry: derivePropRegistry(job),
    sceneRegistry: deriveSceneRegistry(job),
  };
  const existing = job.registries && typeof job.registries === "object" ? job.registries : {};
  const toWrite = {};
  for (const kind of REGISTRY_KINDS) {
    const has = existing[kind] && Object.keys(existing[kind]).length;
    if (has || !derived[kind]) continue;
    toWrite[kind] = derived[kind];
  }
  if (!Object.keys(toWrite).length) return [];
  await writeRegistriesBulk(job, toWrite, { persist });
  return Object.keys(toWrite);
}
