// P0 参考图归属判定：用户上传的参考图 ↔ 实体（地点/角色/道具）的绑定表。
//
// 为什么要有这一步（用户 2026-09-18 定稿）：此前"这张图是哪个地方的"完全由程序按图名猜——
// matchSceneImage 归一后完全相等优先、再退回包含匹配并按"名字长度差最小"排序，实测把「下环西区巷子」
// 错配到「下环西区」的正主图，两个地点共用一张图、再被按 id 去重静默吞掉一张（任务 098afd6f 的真实事故）。
// 用户原话：「根因都是因为要用程序判定，而你的程序又判定不准，压根不知道应该用哪张图，纯粹根据名字瞎猜」；
// 正解也是用户给的：「让 LLM 最开始就确定这个图是要用的」——本模块就是那一步：在 A1 骨架之后、
// A2/A0 之前**真的把图给模型看**，让它逐张说出"这张图是谁的"，落成注册表 imageBindings；
// 下游（场景图/角色图/道具图）先查绑定表，名字匹配降级为兜底。
//
// 三条铁律：
// ① 宁缺勿错：绑定不出来就不输出这条（宁可下游走兜底，也不写一条错的绑定）。
// ② 逐字认名：target 必须是清单里逐字存在的名字（地点取自骨架地点清单、角色取自角色表）；
//    核对不上的一律丢掉并写事件，绝不"挑一个最像的"。
// ③ **名字权威统一（本次需求的核心）**：模型若认定某张上传图的图名才是权威名（canonicalName），
//    必须把骨架/场景卡里的同一地点改名对齐——否则下游照样认不出（用户上传图叫「雾港」、
//    骨架写「云层之上」，两条名字并存 → 又退回"名字对不上、再生成一张"的老坑）。
import path from "node:path";
import { runAgent } from "../agents/base.js";
import { skeletonSceneOrder } from "../agents/skeleton.js";
import { describeFacts } from "../imageDescribe.js";
import { normalizeRegistry } from "../registries/schema.js";
import { syncRegistriesFromDisk, writeRegistry } from "../registries/store.js";
import { UPLOADS_DIR } from "../settings.js";
import { sceneKey } from "./sceneNames.js";

// 单次判定最多看几张上传图（与 llm.js 的视觉请求上限一致）：超出的部分不参与判定，必须写事件说明。
export const MAX_BINDING_IMAGES = 20;

// 认名归一：地点用全项目统一的 sceneKey（吃掉「回忆·」「深处」这类装饰，与场景卡/转场表同口径）；
// 角色/道具是"称呼"、没有场景前缀语义，只去空白、忽略大小写。
function targetKey(kind, name) {
  const raw = String(name || "").trim();
  if (!raw) return "";
  return kind === "scene" ? sceneKey(raw) : raw.toLowerCase();
}

// 两边都 ≥2 字才做包含比较（单字名「甲」「乙」互相包含会大面积误判）——与 assets.js 的 nameAppears 同口径。
function nameMatches(a, b) {
  const x = String(a || "").trim().toLowerCase();
  const y = String(b || "").trim().toLowerCase();
  if (!x || !y) return false;
  if (x === y) return true;
  return x.length >= 2 && y.length >= 2 && (x.includes(y) || y.includes(x));
}

// 角色表的全部称呼（含 aliases）：绑定表里 kind=character 的 target 只能取这些名字。
export function castNamesOf(job) {
  const out = [];
  const push = (value) => {
    const name = String(value || "").trim();
    if (name && !out.includes(name)) out.push(name);
  };
  for (const entry of job?.registries?.characterRegistry?.characters || []) {
    push(entry?.name);
    for (const alias of entry?.aliases || []) push(alias);
  }
  for (const entry of job?.cast || []) {
    push(entry?.name);
    for (const alias of entry?.aliases || []) push(alias);
  }
  return out;
}

export function propNamesOf(job) {
  const out = [];
  for (const prop of [...(job?.registries?.propRegistry?.props || []), ...(job?.props || [])]) {
    const name = String(prop?.name || "").trim();
    if (name && !out.includes(name)) out.push(name);
  }
  return out;
}

export function bindingsOf(registries) {
  return Array.isArray(registries?.imageBindings?.bindings) ? registries.imageBindings.bindings : [];
}

// ── 绑定查询（下游三处共用这一份，不各写一套匹配规则）─────────────────────────

// 场景名 → 绑定：按归一后的名字**完全相等**认（target 或 canonicalName 任一命中）。
// 为什么只认完全相等：包含匹配正是这次要废掉的"瞎猜"（「下环西区巷子」会命中「下环西区」）。
export function sceneBindingOf(bindings, sceneName) {
  const key = targetKey("scene", sceneName);
  if (!key) return null;
  return (
    (Array.isArray(bindings) ? bindings : []).find(
      (b) =>
        b?.kind === "scene" &&
        (targetKey("scene", b.target) === key || targetKey("scene", b.canonicalName) === key),
    ) || null
  );
}

// 角色名 → 绑定：完全相等优先，允许「小女孩」↔「女孩」这类包含（同一个人被写成两个名字）。
// variant＝本段需要的形象版本：有版本要求先找该版本，找不到（或本段没给版本信息）就退回"无版本"那条。
export function characterBindingOf(bindings, name, variant = "") {
  const key = targetKey("character", name);
  if (!key) return null;
  const hits = (Array.isArray(bindings) ? bindings : []).filter(
    (b) =>
      b?.kind === "character" &&
      (targetKey("character", b.target) === key ||
        targetKey("character", b.canonicalName) === key ||
        nameMatches(b.target, name)),
  );
  if (!hits.length) return null;
  const want = String(variant || "").trim();
  const plain = hits.find((b) => !String(b.variant || "").trim());
  if (!want) return plain || hits[0];
  return hits.find((b) => String(b.variant || "").trim() === want) || plain || hits[0];
}

export function propBindingOf(bindings, name) {
  const key = targetKey("prop", name);
  if (!key) return null;
  return (
    (Array.isArray(bindings) ? bindings : []).find(
      (b) =>
        b?.kind === "prop" &&
        (targetKey("prop", b.target) === key || targetKey("prop", b.canonicalName) === key),
    ) || null
  );
}

// 绑定 → 真实图片对象。图库里找不到返回 null：调用方**必须**把这种情况报出来（不许静默）。
export function imageOfBinding(binding, images) {
  const id = String(binding?.imageId || "").trim();
  if (!id) return null;
  return (Array.isArray(images) ? images : []).find((image) => String(image?.id || "") === id) || null;
}

// 三处下游的统一入口：{ binding, image }。binding 非空但 image 为空＝绑定指向的图不在图库里。
export function resolveBoundImage({ bindings, kind, target, variant = "", images = [] }) {
  const binding =
    kind === "scene"
      ? sceneBindingOf(bindings, target)
      : kind === "character"
        ? characterBindingOf(bindings, target, variant)
        : propBindingOf(bindings, target);
  return { binding, image: imageOfBinding(binding, images) };
}

// 绑定表里没有这个地点、只能靠图名兜底时**必须写的事件**（唯一一份文案实现：sceneImages.js 用它写任务日志，
// 冒烟测试用它锁住"兜底必须留痕、且写清图名/地点名/兜底结果"）。
export function sceneFallbackNotice({ sceneName, matchedLabel = "", via = "图名匹配" }) {
  return (
    `场景「${sceneName}」在参考图绑定表里没有归属，按${via}兜底：` +
    (matchedLabel ? `用了图「${matchedLabel}」` : "没找到可用的图（将按缺图处理）") +
    "——绑定表是「这张图是谁的」的唯一权威，兜底结果仅供本次使用，建议人工核对参考图面板"
  );
}

// ── 判定依据指纹与幂等 ──────────────────────────────────────────────
// 依据＝"模型这次看到的东西"：上传图清单 + 骨架地点清单 + 角色表（含 aliases）。
// 一样就说明重跑不可能得出别的结论 → 直接复用（产物已存在且非返工才复用）；
// 上传了新图、A1 被打回改了地名/人物名 → 指纹变 → 自动重跑，不需要人来记"该重跑了"。
export function imageBindingsFingerprint({ job, sceneNames = null, castNames = null } = {}) {
  const uploadIds = (job?.images || [])
    .filter((image) => String(image?.source || "") === "upload")
    .map((image) => String(image?.id || ""))
    .sort();
  const scenes = sceneNames || skeletonSceneOrder(job?.registries?.narrativeSkeleton);
  const cast = castNames || castNamesOf(job);
  return JSON.stringify([uploadIds, scenes, cast]).slice(0, 400);
}

// ── 模型输出 → 绑定（纯函数，可单测/可喂手写 JSON）────────────────────────

// 把模型输出的每一条核对到清单上：imageId 必须在**本次上传的图清单**里，target 必须逐字命中清单
// （地点/角色；道具只要非空）。对不上的一律丢掉并给出原因。
export function verifyBindings(bindings, { imageIds = [], sceneNames = [], castNames = [] } = {}) {
  const kept = [];
  const dropped = [];
  for (const b of Array.isArray(bindings) ? bindings : []) {
    const id = String(b?.imageId || "").trim();
    if (!imageIds.includes(id)) {
      dropped.push({ ...b, why: `图 ${id || "(空)"} 不在本次上传的图清单里` });
      continue;
    }
    const kind = String(b?.kind || "");
    if (kind === "scene" && !sceneNames.some((name) => targetKey("scene", name) === targetKey("scene", b.target))) {
      dropped.push({ ...b, why: `地点「${b.target}」不在骨架地点清单里（清单：${sceneNames.join("、") || "空"}）` });
      continue;
    }
    if (kind === "character" && !castNames.some((name) => nameMatches(name, b.target))) {
      dropped.push({ ...b, why: `角色「${b.target}」不在角色表里（角色表：${castNames.join("、") || "空"}）` });
      continue;
    }
    kept.push(b);
  }
  return { kept, dropped };
}

// 返工定点修正：模型只回"要改的那几条"（带 imageId），程序按 imageId 覆盖/追加，其余条目逐字保留。
// target 为空或 drop=true ＝**删掉这条绑定**（模型发现原来绑错了）。
// 为什么不做整篇重生成：返工是"改哪一处"的问题，整篇重写会把没问题的绑定一起改坏（与 A1 骨架同口径）。
export function mergeImageBindings(existing, replacements) {
  const list = (Array.isArray(existing) ? existing : []).map((b) => ({ ...b }));
  const merged = [];
  const removed = [];
  for (const raw of Array.isArray(replacements) ? replacements : []) {
    const id = String(raw?.imageId || "").trim();
    if (!id) continue;
    const at = list.findIndex((b) => String(b?.imageId || "").trim() === id);
    if (raw?.drop === true || !String(raw?.target ?? "").trim()) {
      if (at >= 0) {
        list.splice(at, 1);
        removed.push(id);
      }
      continue;
    }
    const next = normalizeRegistry("imageBindings", { bindings: [raw] }).bindings[0];
    if (!next) continue;
    if (at >= 0) {
      // 保留最初那一版的时间：人看得出"这条是老结论、只是刚被修正过"
      next.at = list[at].at || next.at;
      list[at] = next;
    } else {
      list.push(next);
    }
    merged.push(id);
  }
  return { bindings: list, merged, removed };
}

// ── 名字权威统一（本次需求的核心）────────────────────────────────────
// 模型认定 canonicalName 才是权威名时（通常就是用户上传图的图名——那是**用户自己给这个地方起的名字**，
// 优先级最高，见 agents/skeleton.js 的 skeletonPlaceNames），把骨架/场景卡/分段里同一地点的旧名改成它。
// 为什么必须在绑定阶段做：绑定表说"这张图是「雾港」的"，而骨架/分段里那个地方叫「云层之上」，
// 下游按名字取场景卡/场景图照样认不到（又退回"名字对不上"）——名字只有一份权威，绑定才有意义。
// 保守处①：只在归一后**确实不同**时才改（同名前后的装饰差异不改）；
// 保守处②：目标名若撞上**另一个**已知地点名 → 不并名（那会把两个地点合成一个），只回报给人工。
export function alignSceneNames(job, bindings) {
  const results = [];
  const known = [
    ...skeletonSceneOrder(job?.registries?.narrativeSkeleton),
    ...(job?.registries?.sceneRegistry?.scenes || []).map((card) => card?.name),
  ]
    .map((name) => String(name || "").trim())
    .filter(Boolean);
  for (const binding of Array.isArray(bindings) ? bindings : []) {
    if (binding?.kind !== "scene") continue;
    const from = String(binding.target || "").trim();
    const to = String(binding.canonicalName || "").trim();
    if (!from || !to || sceneKey(from) === sceneKey(to)) continue;
    const fromKey = sceneKey(from);
    const clash = known.some((name) => sceneKey(name) === sceneKey(to) && sceneKey(name) !== fromKey);
    if (clash) {
      results.push({ from, to, changed: 0, skipped: "目标名与另一个已知地点同名（不并名，交人工核对）" });
      continue;
    }
    let changed = 0;
    for (const chapter of job?.registries?.narrativeSkeleton?.chapters || []) {
      if (sceneKey(chapter?.location) === fromKey) {
        chapter.location = to;
        changed += 1;
      }
    }
    for (const card of job?.registries?.sceneRegistry?.scenes || []) {
      if (sceneKey(card?.name) === fromKey) {
        card.name = to;
        changed += 1;
      }
    }
    // 分段（本阶段正常跑在 A8 之前、还没有 segments；这里是兜底：从别处进来时也要保持一致）
    for (const segment of job?.segments || []) {
      if (sceneKey(segment?.scene) === fromKey) {
        segment.scene = to;
        changed += 1;
      }
      if (sceneKey(segment?.sceneVisitName) === fromKey) {
        segment.sceneVisitName = to;
        changed += 1;
      }
      // 段上的空间字段（段内换场/连续运镜用）也是同一批名字：漏改就会出现"同一个地点两个名字"，
      // 参考图推导把旧名当成**另一个地点**（实测复跑：同一张图被算成两处地点共用而多报一条警告）
      for (const field of ["openingSpace", "closingSpace"]) {
        if (sceneKey(segment?.[field]) === fromKey) {
          segment[field] = to;
          changed += 1;
        }
      }
      if (Array.isArray(segment?.spacesInSegment)) {
        let renamed = false;
        segment.spacesInSegment = segment.spacesInSegment.map((name) => {
          if (sceneKey(name) === fromKey) {
            renamed = true;
            return to;
          }
          return name;
        });
        if (renamed) changed += 1;
      }
    }
    results.push({ from, to, changed });
  }
  return results;
}

// ── 给模型的 user（素材全在 user，system 是静态文件）────────────────────
// images 的顺序＝下面清单的顺序（chatJson 按数组顺序把图追加在文本之后），
// 所以提示词里必须写清"第 N 张＝下表第 N 条"，模型才能把图和名字对上。
export function buildImageBindingsUser({
  story = "",
  images = [],
  sceneNames = [],
  castNames = [],
  propNames = [],
  currentBindings = [],
  rejectFeedback = "",
}) {
  const imageBlock = images.length
    ? `【用户上传的参考图（按顺序附在下面，第 N 张＝本表第 N 条）】\n${images
        .map(
          (image, index) =>
            `${index + 1}. 「${String(image?.label || "未命名").trim()}」（id=${String(image?.id || "")}${
              image?.kind && image.kind !== "other" ? `，入库类型=${image.kind}` : ""
            }）${describeFacts(image) ? `\n   └ 程序预先看图写的内容说明（**辅助材料**，帮你判断这张图里有什么、是好认的东西）：${describeFacts(image)}` : ""}`,
        )
        .join("\n")}`
    : "【用户上传的参考图】（无）";
  // 说明只是辅助：它可能写错（看图也会有误判），所以归属结论必须来自你**这次真的看到的画面**——
  // 不写这句，模型会偷懒把"说明里提到的名字"直接当结论，错了就顺着错（用户口径：仍必须真的看图）。
  const describeNote = images.some((image) => describeFacts(image))
    ? "【关于上面的内容说明】那是系统预先看图写的**辅助材料**，可能有误。归属结论必须来自你**这次真的看到的画面**；"
      + "说明与画面冲突时以画面为准，并在 reason 里写清你在图里看到什么。"
    : "";
  const sceneBlock = `【本片地点清单（骨架定的，target 只能逐字取用这里的名字）】\n${
    sceneNames.length ? sceneNames.map((name) => `- ${name}`).join("\n") : "（无）"
  }`;
  const castBlock = `【角色表（target 只能逐字取用这里的名字，含别名）】\n${
    castNames.length ? castNames.map((name) => `- ${name}`).join("\n") : "（无）"
  }`;
  const propBlock = propNames.length
    ? `【道具清单（可选，target 取这里的名字）】\n${propNames.map((name) => `- ${name}`).join("\n")}`
    : "";
  const storyBlock = `【小说剧情原文（节选，用于判断这张图出现在哪儿、是谁的）】\n${String(story || "").slice(0, 6000)}`;
  if (!rejectFeedback) return [imageBlock, describeNote, sceneBlock, castBlock, propBlock, storyBlock].filter(Boolean).join("\n\n");
  const currentBlock = currentBindings.length
    ? `【现行绑定表（上一轮的结论，下面 imageId 以此为准）】\n${currentBindings
        .map(
          (b) =>
            `- imageId=${b.imageId}｜kind=${b.kind}｜target=${b.target}｜variant=${b.variant || "（无）"}｜理由=${b.reason || "（无）"}`,
        )
        .join("\n")}`
    : "【现行绑定表】（空）";
  return [
    currentBlock,
    imageBlock,
    describeNote,
    sceneBlock,
    castBlock,
    propBlock,
    storyBlock,
    rejectFeedback,
    "【本轮只做定点返工——严格按下面的要求输出】",
    "1. **只输出需要修正的条目**：每一条都必须带 imageId（见上面的现行绑定表）；没被点到的条目一个字都不要输出（程序会保留原样）。",
    "2. 修正后的条目要给全字段（imageId/kind/target/canonicalName/variant/confidence/reason）。",
    "3. 要**删掉**一条错误绑定：给出该条 imageId 并把 target 写成空串（或写 \"drop\": true）。",
    "4. 只改缺陷清单点到的问题，不得顺手改动别的条目。",
    '5. 输出形如：{"bindings":[{"imageId":"…","kind":"scene","target":"天空城","canonicalName":"","variant":"","confidence":0.9,"reason":"…"}]}',
  ]
    .filter(Boolean)
    .join("\n\n");
}

// ── 阶段本体 ────────────────────────────────────────────────────────
// { job, settings, addEvent, persist, signal, rejectFeedback, history, agent }
// agent：LLM 调用入口（默认 runAgent）——抽成参数是为了能让测试**注入一份手写的假 JSON**，
// 不真的调模型（跑真实数据复跑时用的就是这个口子）。
export async function runImageBindingsStage({
  job,
  settings,
  addEvent = null,
  persist = null,
  signal = null,
  rejectFeedback = "",
  history = [],
  agent = runAgent,
}) {
  if (!job?.id) return { ok: true, skipped: true, reason: "无任务" };
  await syncRegistriesFromDisk(job);
  const report = (type, message) => {
    if (typeof addEvent === "function") addEvent(job, type, message);
  };
  const uploads = (job.images || []).filter((image) => String(image?.source || "") === "upload");
  if (!uploads.length) {
    report("status", "参考图归属判定：本任务没有用户上传的参考图，跳过（下游按场景卡/图名兜底）");
    return { ok: true, skipped: true, reason: "无用户上传参考图" };
  }
  const candidates = uploads.slice(0, MAX_BINDING_IMAGES);
  if (uploads.length > candidates.length) {
    report("warning", `参考图归属判定：上传图共 ${uploads.length} 张，单次最多判定 ${MAX_BINDING_IMAGES} 张，其余 ${uploads.length - candidates.length} 张本轮不参与判定（仍可由人工在面板里指定）`);
  }
  const sceneNames = skeletonSceneOrder(job.registries?.narrativeSkeleton);
  const castNames = castNamesOf(job);
  const propNames = propNamesOf(job);
  const existing = normalizeRegistry("imageBindings", job.registries?.imageBindings || {});
  const fingerprint = imageBindingsFingerprint({ job, sceneNames, castNames });
  // 幂等：产物已存在、依据没变、且不是返工 → 复用（重跑不可能得出别的结论，白烧一次视觉调用）
  if (!rejectFeedback && existing.humanConfirmed === true && existing.bindings.length) {
    // 人工在注册表面板改/确认过的绑定是**权威结论**，重跑不许冲掉（与全项目的 humanConfirmed 铁律一致）
    report("status", `参考图归属复用：绑定表已被人工确认（${existing.bindings.length} 条），按人工结论执行，不再调模型`);
    return { ok: true, reused: true, bindings: existing.bindings.length };
  }
  if (!rejectFeedback && existing.bindings.length && String(existing.basisFingerprint || "") === fingerprint) {
    report("status", `参考图归属复用：${existing.bindings.length} 条绑定（上传图/骨架地点/角色表均无变化，不再调模型）`);
    return { ok: true, reused: true, bindings: existing.bindings.length };
  }
  if (settings?.llm?.visionEnabled !== true) {
    report("warning", "参考图归属判定：未启用视觉模型，模型只能按图名与原文推断归属（建议在设置里启用视觉模型，让它真的看图）");
  }
  const user = buildImageBindingsUser({
    story: job.story,
    images: candidates,
    sceneNames,
    castNames,
    propNames,
    // 返工：把**现行绑定表**一起摆给模型，要求只按缺陷逐条修正（见 buildImageBindingsUser 的返工分支）
    currentBindings: rejectFeedback ? existing.bindings : [],
    rejectFeedback,
  });
  const result = await agent({
    name: "imageBindings",
    user,
    settings,
    images: candidates.map((image) => path.join(UPLOADS_DIR, String(image.filename || ""))),
    registryKind: "imageBindings",
    maxTokens: 4096,
    signal,
    history,
    log: (message) => report("warning", `参考图归属：${message}`),
  });
  if (!result?.ok) {
    report(
      "warning",
      `参考图归属判定失败（${String(result?.error || "未知原因").slice(0, 200)}）——本次没有可得用的绑定，下游按场景卡/图名兜底`,
    );
    return { ok: false, error: result?.error || "参考图归属判定失败" };
  }
  const labelOf = (id) =>
    String((candidates.find((image) => String(image.id) === String(id)) || {}).label || id || "(空)");
  // 返工走定点合并（只回要改的那几条）；首轮/依据变了走全量输出
  let produced = Array.isArray(result.data?.bindings) ? result.data.bindings : [];
  let fixNote = "";
  if (rejectFeedback) {
    const rawList = Array.isArray(result.raw?.bindings) ? result.raw.bindings : [];
    const merged = mergeImageBindings(existing.bindings, rawList);
    produced = merged.bindings;
    fixNote = `（定点返工：改/新增 ${merged.merged.length} 条、删除 ${merged.removed.length} 条，其余原样保留）`;
    if (!merged.merged.length && !merged.removed.length) {
      report("warning", "参考图归属返工：模型没给出任何带 imageId 的修正条目——按现行绑定表原样保留，请人工核对");
    }
  }
  const verified = verifyBindings(produced, {
    imageIds: candidates.map((image) => String(image.id)),
    sceneNames,
    castNames,
  });
  if (verified.dropped.length) {
    const detail = verified.dropped
      .slice(0, 6)
      .map((b) => `图「${labelOf(b.imageId)}」→「${b.target || "(空)"}」：${b.why}`)
      .join("；");
    report("warning", `参考图归属判定：${verified.dropped.length} 条绑定与清单对不上、已丢弃（宁缺勿错）——${detail}`);
  }
  // 名字权威统一：先把骨架/场景卡的名字对齐，再写绑定表（指纹也要在改名之后算，否则下次永远对不上而反复重跑）
  const aligned = alignSceneNames(job, verified.kept);
  const skeletonRenamed = aligned.filter((item) => item.changed > 0);
  if (skeletonRenamed.length) {
    await writeRegistry(job, "narrativeSkeleton", job.registries.narrativeSkeleton, { persist });
    if ((job.registries?.sceneRegistry?.scenes || []).some((card) => card?.name)) {
      await writeRegistry(job, "sceneRegistry", job.registries.sceneRegistry, { persist }).catch(() => {});
    }
    const renamedText = skeletonRenamed.map((item) => `「${item.from}」→「${item.to}」`).join("、");
    report("status", `名字权威统一：按上传图的图名把 ${skeletonRenamed.length} 个地点改名对齐——${renamedText}（改的是骨架/场景卡，下游分段与场景图从此都按这个名字找图）`);
  }
  for (const item of aligned.filter((entry) => entry.skipped)) {
    report("warning", `名字权威统一跳过：「${item.from}」→「${item.to}」${item.skipped}`);
  }
  const atById = new Map(existing.bindings.map((b) => [String(b.imageId), String(b.at || "")]));
  const now = new Date().toISOString();
  const stored = verified.kept.map((b) => ({
    ...b,
    at: b.at || atById.get(String(b.imageId)) || now,
  }));
  await writeRegistry(
    job,
    "imageBindings",
    {
      bindings: stored,
      basisFingerprint: imageBindingsFingerprint({ job, sceneNames: skeletonSceneOrder(job.registries?.narrativeSkeleton), castNames }),
    },
    { persist },
  );
  // 汇总只报"有几条"：地点/角色/道具各多少（一目了然，也便于人核对面板里的条数）
  const kindLabel = { scene: "地点", character: "角色", prop: "道具" };
  const tally = Object.keys(kindLabel)
    .map((kind) => `${kindLabel[kind]} ${stored.filter((b) => b.kind === kind).length}`)
    .filter((row) => !row.endsWith(" 0"));
  report("status", `参考图归属判定完成：${stored.length} 条绑定${tally.length ? `（${tally.join("、")}）` : ""}${fixNote}——下游场景图/角色图/道具图一律先查这张表`);
  if (!stored.length) {
    report("warning", "本次没有产出任何绑定（宁缺勿错）：下游对没有绑定的地点/角色只能按场景卡或图名兜底，每一次兜底都会在任务日志里逐条写明");
  }
  return { ok: true, bindings: stored.length, aligned: skeletonRenamed, dropped: verified.dropped.length, turn: JSON.stringify(stored) };
}
