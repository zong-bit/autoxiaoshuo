// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import path from "node:path";
import { buildSegmentUser, segmentSystem } from "../agents/segment.js";
import {
  buildMemoryResumeUser,
  buildSceneBoundaryUser,
  buildSceneChunks,
  findMemorySandwiches,
  isUsableSceneRanges,
  memoryResumeSystem,
  normalizeSceneBoundariesDetailed,
  sceneBoundarySystem,
  toResumeUnit,
  trimMemoryRange,
} from "../agents/sceneBoundary.js";
import { runSkeletonStage, continuousGroups, skeletonSceneOrder, skeletonSceneHints, skeletonSceneVisits } from "../agents/skeleton.js";
import { runImageBindingsStage } from "./imageBindings.js";
import { scanImagesForDescribe } from "../imageDescribe.js";
import { runScriptStage, scriptBlockForRanges } from "../agents/script.js";
import { demoSegmentStoryWithDelay } from "../demo.js";
import { normalizeImagePrompts } from "../imagePrompts.js";
import { chatJson } from "../llm.js";
import { extractGlobalNotes } from "../notes.js";
import { ensureStageState, setStageState } from "../pipeline/events.js";
import { basicSegmentationSystem, basicSegmentationUser } from "../prompts.js";
import { withBrief } from "./teamDialogue.js";
import { detectScreenplay, parseScreenplay } from "../screenplay.js";
import { UPLOADS_DIR } from "../settings.js";
import { chunkUnits, extractUnits, splitUnits } from "../text.js";
import { collectCastNames, dialogueFieldsFor, normalizeCharacterPositions, normalizeStateChanges } from "./dialogue.js";
import { alignSegmentScenes } from "./sceneNames.js";
import { clamp, MIN_PLACE_SECONDS, mergeCapacitySegments, mergeContinuousSegments, mergeTinySegments, normalizeShots } from "./segmentation.js";

// 把一个空档 [start,end] 按「场记定界」的场景区间切开：每个区间给一块补缺，带上该区间的场景名。
// 没有区间信息（定界失败）时退化成一块、scene 留空（由 makeFillSegment 退回邻居名）。
// 为什么必须切开：整块抄邻居的场景名，会把"这一段本该是下水道"的内容标成桥洞，
// 质检于是报"某地点没有独立落点/顺序错乱"，而返工只按场景名定位批次 → 永远修不好（实测事故）。
export function splitFillByRanges({ start, end, sceneRanges }) {
  const from = Math.max(1, Number(start) || 1);
  const to = Math.max(from, Number(end) || from);
  const hits = (Array.isArray(sceneRanges) ? sceneRanges : [])
    .map((r) => ({ scene: String(r?.scene || "").trim(), s: Number(r?.startUnit), e: Number(r?.endUnit) }))
    .filter((r) => Number.isFinite(r.s) && Number.isFinite(r.e) && r.e >= from && r.s <= to)
    .sort((a, b) => a.s - b.s);
  if (!hits.length) return [{ start: from, end: to, scene: "" }];
  const pieces = [];
  let cursor = from;
  for (const r of hits) {
    const s = Math.max(cursor, r.s);
    const e = Math.min(to, r.e);
    if (e < s) continue;
    pieces.push({ start: s, end: e, scene: r.scene });
    cursor = e + 1;
    if (cursor > to) break;
  }
  if (cursor <= to) pieces.push({ start: cursor, end: to, scene: "" });
  return pieces;
}

// 本批覆盖自检：模型输出里哪些句子没有被任何片段覆盖。
// 用于"当场带缺口清单重问一次"，而不是默认交给后面的覆盖修复去补缺（补缺出来的段没有摘要/分镜，
// 质检只会继续报"节拍未落点"，返工也定位不到）。
export function uncoveredSpans(segments, total) {
  const n = Math.max(1, Number(total) || 1);
  const clampUnit = (v) => Math.max(1, Math.min(n, Number(v) || 1));
  const spans = (Array.isArray(segments) ? segments : [])
    .map((s) => [clampUnit(s?.startUnit), clampUnit(s?.endUnit ?? s?.startUnit)])
    .filter(([a, b]) => b >= a)
    .sort((x, y) => x[0] - y[0]);
  const gaps = [];
  let cursor = 1;
  for (const [a, b] of spans) {
    if (a > cursor) gaps.push({ start: cursor, end: a - 1 });
    cursor = Math.max(cursor, b + 1);
  }
  if (cursor <= n) gaps.push({ start: cursor, end: n });
  return gaps;
}

// 落地验收门给的**定点修正值**（段号 + 字段 + 正确值）：只改那一个字段，别的一律不动。
// 为什么要有这一步：像"第3段场景名漏了一个字"这种问题，本质是**一次校对**就能改掉的，
// 不该触发"整批 140 句重新切一遍"（既慢、又会把本来没问题的段落改坏 → 越修越坏）。
// 判断权在验收员（模型给正确值），这里只做机械落地，字段白名单限制在不会破坏结构的几个。
const PATCHABLE_FIELDS = new Set(["scene", "newScene", "title", "summary"]);
export function applySegmentPatches(segments, patches) {
  let applied = 0;
  for (const patch of Array.isArray(patches) ? patches : []) {
    const index = Number(patch?.index);
    const field = String(patch?.field || "").trim();
    const segment = Number.isFinite(index) ? segments?.[index - 1] : null;
    if (!segment || !PATCHABLE_FIELDS.has(field)) continue;
    const value =
      field === "newScene"
        ? patch.value === true || String(patch.value).trim() === "true"
        : String(patch.value ?? "").trim().slice(0, 300);
    if (!value && field !== "newScene") continue;
    if (String(segment[field]) === String(value)) continue;
    segment[field] = value;
    applied += 1;
  }
  return applied;
}

// 按「场次定界」的句号区间**直接纠正 scene / newScene 字段**——纯确定性映射，不调模型、不重切。
// 为什么必须有这一步：定界已经把"第 X-Y 句属于哪个场次"写死了，段的 startUnit 落在哪个区间，
// scene 就该逐字等于那个区间的场景名。此前只靠 alignSegmentScenes 做"模糊同名对齐"，它对
// **单字漏写/张冠李戴**完全无能为力（实测：模型把「回忆·出租屋」写成「忆·出租屋」，就少一个"回"字，
// 被当成"自造名"打回，然后整批 140 句重新切一遍——而正确答案一直躺在区间表里）。
// 返回 { fixed }：被纠正的段数。
export function alignSegmentsToRanges(segments, sceneRanges) {
  const ranges = (Array.isArray(sceneRanges) ? sceneRanges : [])
    .map((r) => ({ scene: String(r?.scene || "").trim(), s: Number(r?.startUnit), e: Number(r?.endUnit) }))
    .filter((r) => r.scene && Number.isFinite(r.s) && Number.isFinite(r.e))
    .sort((a, b) => a.s - b.s);
  if (!ranges.length) return { fixed: 0 };
  let fixed = 0;
  let prevScene = "";
  for (const segment of Array.isArray(segments) ? segments : []) {
    const start = Number(segment?.startUnit);
    if (!Number.isFinite(start)) continue;
    const hit = ranges.find((r) => start >= r.s && start <= r.e);
    if (!hit) continue;
    if (String(segment.scene || "").trim() !== hit.scene) {
      segment.scene = hit.scene;
      fixed += 1;
    }
    // newScene 与 scene 是同一件事：换场＝本段场景名与上一段不同（首段必须为 true）
    segment.newScene = !prevScene || prevScene !== hit.scene;
    prevScene = hit.scene;
  }
  return { fixed };
}

// 段时长/时间轴/场景总时长一律按设置里的「每段视频时长」程序化归一（就地改 segments）：
//   · durationSeconds ＝ 设置值（模型不许自己定）
//   · startTime/endTime ＝ 按真实时长累计（成片时间轴），不是模型自己排的那套秒数
//   · title ＝ 去掉模型写进去的秒数范围（「义体铺_0—8s」这种会让人以为段时长是 8 秒）
//   · sceneDurationSeconds ＝ 同一场次（连续的同一 scene）段数 × 段时长（这是 A13 用的"整个场景总时长"）
// 为什么要归一：A8 的提示词示例曾让模型写 title/startTime/durationSeconds，模型就自己排了一套
// 时间轴（实测 8/12/18 秒的假段长），而真实时长是设置值 —— 两套数字并存，用户以为"时长乱切了"。
export function normalizeSegmentTimeline(segments, duration) {
  const list = Array.isArray(segments) ? segments : [];
  const unitDuration = Math.max(1, Number(duration) || 10);
  const clock = (sec) =>
    `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;
  list.forEach((segment, i) => {
    segment.durationSeconds = unitDuration;
    segment.startTime = clock(i * unitDuration);
    segment.endTime = clock((i + 1) * unitDuration);
    const cleaned = String(segment.title || "")
      .replace(/[_\s]*\d+\s*[—\-~～至]\s*\d+\s*(?:s|秒)?/gi, " ")
      .replace(/\s+/g, " ")
      .trim();
    segment.title = cleaned || `片段 ${i + 1}`;
  });
  for (let i = 0; i < list.length; ) {
    let j = i;
    while (j + 1 < list.length && list[j + 1].scene === list[i].scene) j += 1;
    const total = (j - i + 1) * unitDuration;
    for (let k = i; k <= j; k += 1) list[k].sceneDurationSeconds = total;
    i = j + 1;
  }
  return list;
}

export const segmentationMethodsMethods = {
  // 回忆段边界自检：定界只回答"每段从第几句起"，模型最容易在这里推过头——把人物回到当下之后的
  // 心理活动/环境观察（打量四周、看价目牌、确认不是做梦）一起圈进回忆里。实测「回忆·出租屋」
  // 被划成第 15-39 句（原文只有 15-16 句是回忆，17 句起已回到拆解台），于是第 2-4 段全被套上
  // 回忆场景名，还凭空长出一条"出租屋 → 拆解铺"的换场（用户报障：第 6 段冒出从出租屋转回来）。
  //
  // 为什么这么修：定界是**硬边界**，A8 只能照抄它切的区间，所以必须在定界这一层治。
  // 触发判据用结构（同一地点前后两次访问中间夹着回忆段）而不是长度阈值——阈值会误伤"整章闪回"
  // 这类正当的长回忆；而夹心结构下"回忆只是插一段"，问一句"从第几句起回到当下"就能定准。
  // 只允许把回忆段收窄（见 trimMemoryRange），越界/调用失败的答案一律拒绝、沿用现有定界：
  // 定界不准只是画面与转场偏，乱改会把整条时间线搅乱，两害相权取其轻。
  async _trimMemoryRanges(job, ranges, units, visits) {
    if (!Array.isArray(ranges) || !Array.isArray(units) || !units.length) return ranges;
    const sandwiches = findMemorySandwiches(visits);
    if (!sandwiches.length) return ranges;
    let next = ranges;
    for (const idx of sandwiches) {
      const range = next[idx];
      const start = Number(range?.startUnit);
      const end = Number(range?.endUnit);
      if (!Number.isFinite(start) || !Number.isFinite(end) || end - start < 1) continue;
      let resume = NaN;
      let rawAnswer = "（无）";
      try {
        const parsed = await chatJson({
          system: await memoryResumeSystem(),
          user: buildMemoryResumeUser({ units, range }),
          settings: job.settings,
          signal: job.controller?.signal,
        });
        rawAnswer = JSON.stringify(parsed).slice(0, 120);
        resume = toResumeUnit(parsed);
      } catch (error) {
        this.addEvent(
          job,
          "warning",
          `回忆段边界自检调用失败（${String(error?.message || error).slice(0, 100)}），沿用现有定界`,
        );
        continue;
      }
      // 整段都是回忆（回答"结束句+1"）＝现有边界没问题，不动
      if (Math.round(resume) === end + 1) continue;
      const trimmed = trimMemoryRange(next, idx, resume);
      if (!trimmed) {
        // 越界/解析不出：不采纳，但把原始作答写进日志 —— 否则事后无法判断是提示词问题还是模型问题
        this.addEvent(
          job,
          "warning",
          `回忆段边界自检：${
            Number.isFinite(resume) ? `模型给出第 ${resume} 句` : "模型没给出可用数字"
          }（应落在 ${start + 1}-${end} 之间），不采纳，沿用现有定界。原始作答：${rawAnswer}`,
        );
        continue;
      }
      next = trimmed;
      this.addEvent(
        job,
        "segmenting",
        `回忆段边界自检：${range.scene} 由第 ${start}-${end} 句收窄为第 ${start}-${Math.round(resume) - 1} 句（第 ${Math.round(resume)} 句起叙述已回到当下场景）`,
      );
    }
    return next;
  }
,
  // skipEnrich＝真：只做分段（A1 骨架 + A8 薄分段 + 覆盖修复 + 场景对齐），不跑导演细化。
  // 交接验收打回 A8 重切时用——细化很贵，等分段验收通过了再统一细化，别白烧一遍。
  // rework：交接验收打回时传入 { feedback, defects, previousSegments }。
  //   以前打回是"拿同样的输入盲目重切一遍"（缺陷清单被丢弃），很容易切出同样的错。
  //   现在把缺陷清单拼进 user，并尽量只重切被点名的批次，其余复用上一轮结果。
  async segmentStory(job, { skipEnrich = false, rework = null } = {}) {
    const extracted = extractGlobalNotes(job.story);
    // 旧版 extractGlobalNotes 的 bug 会把整篇小说塞进 notes（原文喂给 A8 两遍）。
    // 若现存 notes 与正文高度重合（正文里能原样找到），视为污染：清掉重抽。
    if (job.notes && extracted.cleanStory && extracted.cleanStory.includes(String(job.notes).slice(0, 80))) {
      job.notes = "";
    }
    job.notes = job.notes || extracted.notes;
    job.story = extracted.cleanStory;
    const units = splitUnits(job.story);
    if (!units.length) throw new Error("故事内容为空，无法分段");
    if (job.options.engine === "demo") {
      return demoSegmentStoryWithDelay(job.story, job.options.defaultDuration).map((segment) => ({
        ...segment,
        globalNotes: job.notes,
      }));
    }

    const isScreenplay = job.options.inputMode === "screenplay" || detectScreenplay(job.story);
    // 动作迁移模式：没有分段/骨架，A5 与 A8 都不该跑（与 orchestrationPrep 同口径）
    const isActionMigrate = job.options.pipeline === "actionMigrate" || job.options.actionMigrate === true;
    if (isScreenplay) {
      if (job.options.inputMode !== "screenplay") {
        this.addEvent?.(
          job,
          "screenplay",
          "检测到分镜剧本格式（片段/镜头/画面小节），已自动按「剧本直入」解析：尊重输入片段边界，台词按剧本直接归属",
        );
      }
      const parsed = parseScreenplay(job.story, { duration: job.options.defaultDuration });
      if (!parsed.segments.length) throw new Error("剧本解析失败：没有可用的场景内容");
      for (const segment of parsed.segments) segment.globalNotes = job.notes;
      job.cast = (parsed.cast || []).map((character) => ({
        name: character.name,
        gender: character.gender || "",
        age: character.age || "",
        appearance: character.appearance || "",
        voiceOnly: Boolean(character.voiceOnly),
      }));
      const visualCast = (parsed.cast || []).filter((character) => !character.voiceOnly);
      if (parsed.warnings.length) {
        this.addEvent?.(job, "screenplay", `剧本导入提示：${parsed.warnings.join("；")}`);
      }
      this.addEvent?.(
        job,
        "screenplay",
        `剧本解析完成：${parsed.scenes.length} 个场景 → ${parsed.segments.length} 个分段（台词 ${parsed.segments.reduce((sum, s) => sum + (s.dialogueDetails?.length || 0), 0)} 句已按剧本说话人直接归属；角色 ${visualCast.length} 名${(parsed.cast || []).some((c) => c.voiceOnly) ? "，画外音角色不计形象" : ""}）`,
      );
      // 剧本分段没有小说单元区间，跳过 repairSegmentCoverage（它会按小说原文重切并覆写台词）
      const enriched = await this.enrichSegments({
        segments: parsed.segments,
        story: job.story,
        globalNotes: job.notes,
        images: job.images,
        sceneSpaces: job.registries?.sceneRegistry?.scenes || [],
        // 全片场景清单：A13 段级场景边界四字段只能逐字取用清单里的地点名（用户 2026-09-17 定稿）
        sceneNames: (job.registries?.sceneRegistry?.scenes || []).map((card) => card?.name),
        // 参考图清单的程序推导要读注册表（场景基准图/角色参考图/道具参考图）与旧口径道具表
        registries: job.registries,
        props: job.props,
        // 参考图真实预算：A13 用它做多角色超额预警（只报不裁；真裁剪仍在渲染期）
        maxRefImages: job.options?.maxRefImages,
        settings: job.settings,
        duration: job.options.defaultDuration,
        onProgress: (index, total) => {
          if (job.progress) job.progress.detail = `导演细化 ${Math.min(index + 1, total)}/${total} 段`;
          this.addEvent(job, "enriching", `导演细化 ${Math.min(index + 1, total)}/${total} 段`);
        },
        onNotice: (message) => this.addEvent(job, "warning", message),
      });
      // 回写剧本权威字段：enrich 的 LLM 输出不得覆盖用户剧本里的站位/生图提示/台词/时间轴
      return enriched.map((segment, order) => {
        const source = parsed.segments[order];
        if (!source) return segment;
        const voiceOnlyHere = (name) => {
          const clean = String(name || "").trim();
          if (!clean) return false;
          if ((source.characterPositions || []).some((p) => String(p?.name || "").trim() === clean)) return false;
          const lines = (source.dialogueDetails || []).filter(
            (line) => line && String(line.speaker || "").trim() === clean,
          );
          return lines.length > 0 && lines.every((line) => line.voiceover === true || line.mode === "off");
        };
        const mergedPrompts = [...(segment.imagePrompts || [])].filter(
          (prompt) => !(prompt.type === "character" && voiceOnlyHere(prompt.name)),
        );
        for (const item of source.imagePrompts || []) {
          const existing = mergedPrompts.findIndex(
            (prompt) => prompt.type === item.type && prompt.name === item.name,
          );
          if (existing >= 0) mergedPrompts[existing] = item;
          else mergedPrompts.push(item);
        }
        const shotsUsable =
          Array.isArray(segment.shots) &&
          segment.shots.some((shot) => String(shot.cameraDesc || "").trim() || String(shot.action || "").trim() || String(shot.dialogue || "").trim());
        return {
          ...segment,
          scene: source.scene,
          newScene: source.newScene,
          sceneStyle: source.sceneStyle,
          durationSeconds: source.durationSeconds,
          startTime: source.startTime,
          endTime: source.endTime,
          characterPositions: source.characterPositions.length
            ? source.characterPositions
            : segment.characterPositions,
          characters: [...new Set([...(source.characters || []), ...(segment.characters || [])])],
          imagePrompts: mergedPrompts,
          shots: shotsUsable ? segment.shots : source.screenplayShots || segment.shots,
          dialogueDetails: source.dialogueDetails.length ? source.dialogueDetails : segment.dialogueDetails,
          dialogueLines: source.dialogueDetails.length ? source.dialogueLines : segment.dialogueLines,
          dialogueManual: source.dialogueManual,
        };
      });
    }

    const duration = job.options.defaultDuration;
    const imageList = job.images;
    const directorMode = /场景|机位|镜头|分镜/.test(job.story);
    const visionImages = imageList
      .slice(0, 4)
      .map((image) => path.join(UPLOADS_DIR, image.filename));

    // 期5 A1 叙事骨架：分段前先跑（幂等复用/失败降级），产出场景边界先验供 A8 薄分段消费
    ensureStageState(job, ["skeleton", "script", "imageBindings", "imageDescribe"]);
    await this._runGatedAgentStage(job, "skeleton", "A1 叙事骨架", (rejectFeedback, history) =>
      runSkeletonStage({
        job,
        settings: job.settings,
        addEvent: (j, type, message) => this.addEvent(j, type, message),
        persist: (j) => this.schedulePersist(j),
        signal: job.controller?.signal,
        options: { isScreenplay },
        rejectFeedback,
        // 真多轮返工：把前几轮（验收提了什么、A1 上轮交了什么）一并带回来
        history,
      }),
    );
    // P-1 图片说明扫描（用户 2026-09-19 定稿）：把本任务要用到的参考图**逐张**喂给视觉模型，
    // 为每张图写一份结构化内容说明（角色：穿着/发型/义体位置/携带道具/状态/视角；场景：空间/光线/色调/
    // 材质/尺度；道具：外观/材质/状态），落库到图片记录本身（describe 字段）。
    // 挂在**哪一步**：A1 骨架之后、P0 参考图归属之前——即"P0 之前能达到的最早位置"。
    //   · 为什么必须早于 P0：说明是"图里有什么"的**事实**。P0 的活是判"这张图是谁的"，A10 写提示词时要
    //     "角色穿什么、带什么道具"——两处都以它为准（注入点见 imageBindings.js 的 buildImageBindingsUser
    //     与 prompts.js 的 imageDescription）。排在 P0 之后，等于先让归属判定与提示词按图名瞎猜一轮，再补事实。
    //   · 为什么不能再早（放到 A1 之前）：A1 是本任务第一阶段、也是整条链路的结构依据，扫描产物对 A1 毫无用处；
    //     插在它前面只会让"素材准备"先占住模型车道，把结构阶段无谓往后推。
    //   · 为什么不能再晚：晚于 P0 就失去"给归属判定当辅助材料"的意义。
    // 与"上传后立即后台扫"是**两条互补的触发路径**（那条属于图片入库时刻，见 index.js 的 POST /api/images）；
    // 这里覆盖的是任务真正要用到的图（含老图复用并进来的、此前生成但还没说明的）。
    // 失败不阻断：本阶段内部把失败逐张记成 warning 并始终返回 ok:true（可重试），绝不因扫描失败停任务。
    await this._runAgentStage(job, "imageDescribe", "P-1 图片说明扫描", async () => {
      if (job.options?.engine === "demo" || job.settings?.app?.demoMode) {
        return { ok: true, skipped: true, reason: "演示模式不扫图" };
      }
      const report = await scanImagesForDescribe({
        images: job.images || [],
        settings: job.settings,
        addEvent: (type, message) => this.addEvent(job, type, message),
      });
      this.schedulePersist?.(job);
      // 无论扫成什么样都返回 ok:true：说明扫描是"补事实"的辅助环节，失败只告警，不阻断整条流水线
      return {
        ok: true,
        designed: report.described,
        total: report.total,
        described: report.described,
        skipped: report.skipped,
        failed: report.failed,
        failures: report.failures,
      };
    });
    // P0 参考图归属判定：**紧跟在 A1 之后、A2/A0 与 A8 之前**跑。
    // 干什么：真的把用户上传的图喂给模型，让它逐张说出"这张图是谁的"（地点/角色/道具），落成注册表 imageBindings；
    // 下游（P1 场景图、角色参考图、道具参考图）一律**先查这张表**，原来那套"拿名字猜图"降级为兜底
    // （用户 2026-09-18 定稿：「让 LLM 最开始就确定这个图是要用的」，见 job/imageBindings.js 顶部的事故记录）。
    // 为什么必须排在这里：绑定阶段还要负责**名字权威统一**（把骨架地名改成用户上传图的名字），
    // 排在 A8 之前改，分段/场景卡/场景图才会都用改后的名字；排在后面改就得再补一遍全链路的改名。
    // 该阶段自带幂等（上传图/骨架地点/角色表都没变就复用），不用在这里做判断。
    await this._runGatedAgentStage(job, "imageBindings", "P0 参考图归属判定", (rejectFeedback, history) =>
      runImageBindingsStage({
        job,
        settings: job.settings,
        addEvent: (j, type, message) => this.addEvent(j, type, message),
        persist: (j) => this.schedulePersist(j),
        signal: job.controller?.signal,
        rejectFeedback,
        history,
      }),
    );
    // 期9 A5 剧本（内容定稿层）：**必须排在 A8 之前**——A8 要"主要参考剧本"切段。
    // 顺序＝骨架（结构）→（剧本 ‖ 场记定界）→ 分段。
    // 为什么与定界并行：定界只读骨架+原文、**不读剧本**，而两者都是 A8 的前置；
    // 串起来等于让剧本这 1 次调用白占关键路径（并发上限 2，正好一人一个额度）。
    // 只跑一次：本轮已有剧本就跳过（打回重切会再次走到这里，不能重复生成、更不能换一版剧本）。
    const hasScript =
      Array.isArray(job.registries?.scriptRegistry?.scenes) && job.registries.scriptRegistry.scenes.length > 0;
    let scriptError = null;
    const scriptTask =
      !isScreenplay && !isActionMigrate && job.options.engine !== "demo" && !hasScript
        ? this._runGatedAgentStage(job, "script", "A5 编剧", (rejectFeedback, history) =>
            runScriptStage({
              job,
              settings: job.settings,
              addEvent: (j, type, message) => this.addEvent(j, type, message),
              persist: (j) => this.schedulePersist(j),
              signal: job.controller?.signal,
              options: { isScreenplay },
              rejectFeedback,
              // 真多轮返工：把前几轮（验收提了什么、编剧上轮交了什么）一并带给编剧
              history,
            }),
          ).then(
            (result) => result,
            // 先接住异常，避免"还没 await 就 reject"变成 unhandled rejection；真正的抛错留到收口处
            (error) => {
              scriptError = error;
              return { ok: false, error: String(error?.message || error) };
            },
          )
        : Promise.resolve({ ok: true, reused: true });
    // 期5 A8 分段拆薄：骨架可用→走 A8（system=静态 segment.txt，场景边界=骨架清单硬约束）；
    // 无骨架（A1 失败/剧本直入）→回退旧 basicSegmentation 自由切分，行为与期5前完全一致。
    const skeleton = job.registries?.narrativeSkeleton;
    const sceneOrder = skeletonSceneOrder(skeleton);
    const sceneHints = skeletonSceneHints(skeleton);
    // 「连续运镜组」（骨架拍 flow 派生，见 agents/skeleton.js）：注入 A8 的 user 当切段依据，
    // 并在分段落盘前做程序兜底合并（mergeContinuousSegments）。
    const continuousRunGroups = continuousGroups(skeleton).groups;
    // 定界用「访问段」而不是地点名清单：sceneOrder 按名字去重，同一地点（如义体铺）
    // 在闪回之后再次出现时会被塌成一项，场记无法表达第二段，只能把它的整段错划给
    // 中间那个回忆场景（实测 17-83 句全被标成「回忆·出租屋」），A8 又拿错边界当硬约束。
    const sceneVisits = skeletonSceneVisits(skeleton);
    // 本轮 A8 对剧本的疑点重新收集（上一轮/上次运行的残留不能带进来）
    job.scriptDisputes = [];
    const useThinSegment = sceneVisits.length > 0;
    if (useThinSegment) {
      this.addEvent(job, "segmenting", `分段走 A8 薄分段（场次：${sceneVisits.map((v) => v.scene).join("→")}）`);
    }

    // 「场记定界」前置步（拆分 A8 过重的任务）：先让模型只回答"N 个地点各从第几句开始"
    // （输出量小、决策简单），程序化归一为连续无缝的场景区间；分段批按整场景组，
    // 每批 user 直接注入"本批场景区间"，A8 只在场景内部切、不再猜边界。
    // 此前一步到位：34 段+边界+归属一次出，交接验收连续打回（时间序错乱/地点合并/整拍丢失）。
    let sceneRanges = null;
    if (useThinSegment) {
      const cached = job.registries?.sceneBoundaries;
      const cacheValid =
        Array.isArray(cached) &&
        cached.length === sceneVisits.length &&
        cached.every((r, i) => String(r?.scene || "").trim() === sceneVisits[i].scene && Number.isFinite(Number(r?.startUnit))) &&
        // 复用前同样做退化检测：历史缓存里可能存在"多数场景各 1 句"的错误边界，必须作废重核
        isUsableSceneRanges(cached);
      if (cacheValid) {
        // 缓存复用时也做一次回忆段自检：历史缓存里可能就存着"回忆段划宽"的边界
        // （把它留给下一次重核，等于这条 bug 永远修不到）。
        const checked = await this._trimMemoryRanges(job, cached, units, sceneVisits);
        sceneRanges = checked;
        if (checked !== cached) {
          job.registries = { ...(job.registries || {}), sceneBoundaries: checked };
          this.schedulePersist(job);
        }
        this.addEvent(job, "segmenting", `场记定界复用：${sceneVisits.length} 个场次边界已核定`);
      } else {
        ensureStageState(job, ["sceneBoundary"]);
        // 注意：**不要**用 _runAgentStage 包这一步。它会 withLlmStream 切到 sceneBoundary 上下文，
        // 旧客户端 DAG 里没有该节点 → 定界期间的流式输出被前端丢弃，A8 卡片看着像"没有内容了"。
        // 这里手动记阶段状态，让 LLM 流式增量继承外层 A8（segment）上下文，新老客户端都能看到。
        const setStage = (patch) => setStageState(job, "sceneBoundary", patch);
        setStage({ status: "running", startedAt: new Date().toISOString() });
        this.addEvent(job, "pipeline", "sceneBoundary → running", { stage: "sceneBoundary", status: "running", title: "场记 A11" });
        // 定界失败不停拍：吞掉异常回退旧版"按字数切批+A8 自行判定边界"
        let ranges = null;
        let failReason = "";
        const boundaryUser = buildSceneBoundaryUser({ units, visits: sceneVisits });
        const boundaryHistory = [];
        try {
          // 形状不对（条数差一个/返回单个对象/编号连号）就带着原因重问一次：
          // 回退"按字数切批"等于把场景边界交给 A8 自己猜，后面场景卡/场景图/转场全线跟着错，
          // 代价远大于多花一轮调用。
          for (let attempt = 1; attempt <= 2 && !ranges; attempt += 1) {
            const attemptUser =
              attempt === 1
                ? boundaryUser
                : `${boundaryUser}\n\n【上一轮的问题】${failReason}。请严格按上面的要求，重新给出长度正好为 ${sceneVisits.length} 的 JSON 数字数组。`;
            const parsed = await chatJson({
              system: await sceneBoundarySystem(),
              user: attemptUser,
              settings: job.settings,
              signal: job.controller?.signal,
              // 重问时带上它自己上一轮的答案：只给一句"格式不对"，模型往往原样再错一遍
              history: boundaryHistory,
            });
            const detailed = normalizeSceneBoundariesDetailed(parsed, sceneVisits, units.length);
            ranges = detailed.ranges;
            failReason = detailed.reason;
            if (!ranges) {
              boundaryHistory.push({ role: "user", content: attemptUser });
              boundaryHistory.push({ role: "assistant", content: JSON.stringify(parsed) });
            }
            if (!ranges && attempt < 2) {
              this.addEvent(job, "warning", `场记定界第 ${attempt} 轮不可用（${failReason}），带原因重问一次`);
            }
          }
          // 定界出来立刻做回忆段自检：定界区间是 A8 的硬边界，这里划宽了会一路错到场景卡/转场
          ranges = await this._trimMemoryRanges(job, ranges, units, sceneVisits);
          job.registries = { ...(job.registries || {}), sceneBoundaries: ranges };
          this.schedulePersist(job);
          setStage({ status: "done", finishedAt: new Date().toISOString() });
          this.addEvent(job, "pipeline", "sceneBoundary → done", { stage: "sceneBoundary", status: "done", title: "场记 A11" });
        } catch (error) {
          setStage({ status: "skipped", finishedAt: new Date().toISOString(), reason: "定界失败，回退按字数切批" });
          this.addEvent(job, "pipeline", "sceneBoundary → skipped", { stage: "sceneBoundary", status: "skipped", title: "场记 A11" });
          this.addEvent(job, "warning", `场记定界调用失败（${String(error?.message || error).slice(0, 120)}），回退按字数切批`);
          failReason = "调用失败";
        }
        // 条数必须对齐「访问段」而不是去重后的地点清单：同名地点可能多次出现（义体铺两段），
        // 拿 sceneOrder 比对会把 7 段正确结果判成不合格，定界又白跑一轮（实测事故）。
        if (Array.isArray(ranges) && ranges.length === sceneVisits.length) {
          sceneRanges = ranges;
        }
      }
      if (sceneRanges) {
        this.addEvent(
          job,
          "segmenting",
          `场记定界完成：${sceneRanges.map((r) => `${r.scene}[${r.startUnit}-${r.endUnit}]`).join(" ")}`,
        );
      } else {
        this.addEvent(job, "warning", `场记定界未产出可用结果（${failReason || "原因未知"}），本轮回退按字数切批、由 A8 自行判定场景边界`);
      }
    }
    // —— 收口：A8 既要场次边界（定界）也要剧本，两者并行跑到这里汇合 ——
    await scriptTask;
    if (scriptError) throw scriptError;
    // 剧本（A8 的**主参考**）：A5 已定稿
    const scriptScenes = job.registries?.scriptRegistry?.scenes || [];
    // —— 打回重切：把缺陷定位到具体场景/批次 ——
    // 缺陷清单是自由文本，用骨架地点名做锚：缺陷里出现了哪个地点名，
    // 就只重切包含该地点的批次；一个地点名都没提到则整段重切（但仍带反馈）。
    const reworkText = rework
      ? [
          rework.feedback || "",
          ...(rework.defects || []).map((d) => `${d?.item || ""} ${d?.evidence || ""} ${d?.fix || ""}`),
        ].join("\n")
      : "";
    const reworkScenes = new Set(rework ? sceneOrder.filter((s) => reworkText.includes(s)) : []);
    const previousSegments = Array.isArray(rework?.previousSegments) ? rework.previousSegments : [];
    // 只有"缺陷点到了场景 + 走定界路径（有全局句号锚）+ 有上一轮分段"才能局部重切
    const canLocalize = Boolean(rework) && reworkScenes.size > 0 && Boolean(sceneRanges) && previousSegments.length > 0;
    const chunkNeedsRework = (chunk) => {
      if (!canLocalize) return true;
      return (chunk.ranges || []).some((r) => reworkScenes.has(r.scene));
    };
    if (rework) {
      this.addEvent?.(
        job,
        "warning",
        canLocalize
          ? `分段打回重切：缺陷涉及 ${[...reworkScenes].join("、")}，只重切相关批次（其余复用上一轮结果）`
          : "分段打回重切：未能从缺陷定位到具体场景，整段重切（已带上缺陷清单）",
      );
    }

    // 组批：定界成功→整场景不跨批；失败→旧版按 2500 字切（带 4 句重叠衔接）
    const chunks = sceneRanges
      ? buildSceneChunks(units, sceneRanges, 2500).map((c) => ({
          units: c.units,
          base: c.base,
          ranges: c.ranges.map((r) => ({
            scene: r.scene,
            startUnit: r.startUnit - (c.base - 1),
            endUnit: r.endUnit - (c.base - 1),
          })),
        }))
      : chunkUnits(units, 2500, 4).map((list) => ({
          units: list,
          base: 0, // 0＝旧路径：批起点由 globalOffset 维护（含 4 句重叠语义）
          ranges: null,
        }));
    const allSegments = [];
    let globalOffset = 0;
    let previousSummary = "";

    for (let chunkIndex = 0; chunkIndex < chunks.length; chunkIndex += 1) {
      if (job.cancelled) break;
      const chunk = chunks[chunkIndex];
      const chunkList = chunk.units;
      // 定界路径每批自带全局起点（chunk.base）；旧路径沿用 globalOffset（含 4 句重叠语义）
      const offset = chunk.base ? chunk.base - 1 : globalOffset;
      const chunkBase = offset + 1;
      const segmentsBeforeBatch = allSegments.length;
      if (job.progress) {
        job.progress.detail = `分段批 ${chunkIndex + 1}/${chunks.length}（第 ${chunkBase}-${offset + chunkList.length} 句，${chunkList.length} 句）…`;
      }
      this.addEvent?.(
        job,
        "segmenting_progress",
        `分段批 ${chunkIndex + 1}/${chunks.length} 开始（本批第 ${chunkBase}-${offset + chunkList.length} 句${chunk.ranges ? `，场景：${chunk.ranges.map((r) => r.scene).join("→")}` : ""}；此前累计 ${segmentsBeforeBatch} 段）…`,
      );
      // 局部重切：本批没被点名 → 直接复用上一轮的分段（省一次 LLM 调用，
      // 也避免把本来没毛病的地方改坏）。仅定界路径可用（需要全局句号锚定位）。
      if (rework && !chunkNeedsRework(chunk)) {
        const spanStart = chunk.base;
        const spanEnd = chunk.base + chunkList.length - 1;
        const reused = previousSegments.filter(
          (s) => Number(s.startUnit) >= spanStart && Number(s.endUnit) <= spanEnd,
        );
        if (reused.length) {
          for (const s of reused) {
            allSegments.push({ ...s, id: `seg_${allSegments.length + 1}` });
          }
          previousSummary = allSegments.at(-1)?.summary || "";
          this.addEvent?.(
            job,
            "segmenting_progress",
            `分段批 ${chunkIndex + 1}/${chunks.length} 复用上一轮结果（${reused.length} 段，本批未被缺陷点名）`,
          );
          continue;
        }
        // 复用不到（上一轮这批本来就没切出东西）→ 老老实实重切
      }
      // 打回重切：本批上一版切出来的段（给模型当"记忆"用——它才知道自己上版错在哪一处）
      const previousBatch = rework
        ? previousSegments.filter(
            (s) => Number(s.startUnit) >= chunkBase && Number(s.endUnit) <= offset + chunkList.length,
          )
        : [];
      let system;
      let user;
      if (useThinSegment) {
        // A8 薄分段：静态 system（segment.txt）+ 骨架场景清单硬约束注入 user
        system = await segmentSystem();
        user = buildSegmentUser({
          units: chunkList,
          duration,
          sceneOrder,
          sceneHints,
          // 连续运镜组：同一组的地点属于同一次不间断运镜，A8 不得在组内切段（见 segment.js）
          continuousGroups: continuousRunGroups,
          sceneRanges: chunk.ranges || [],
          // 本批剧本（主参考）：按场次区间取剧本场次，A8 以它的动作行/对白行为主要依据切段
          scriptBlock: scriptBlockForRanges(scriptScenes, chunk.ranges || []),
          previousScene: allSegments.at(-1)?.scene || "",
          chunkIndex: chunkIndex + 1,
          chunkTotal: chunks.length,
          previousSummary,
          globalNotes: job.notes,
          // 打回重切：把验收提出的问题原样交给模型，要求逐条修正
          feedback: rework?.feedback || "",
          // 以及本批上一版切出来的段——只有看到自己上版怎么切的，才改得准、不重掷
          previousBatchSegments: previousBatch,
        });
      } else {
        system = await basicSegmentationSystem(duration);
        user = basicSegmentationUser({
          units: chunkList,
          duration,
          imageList,
          chunkIndex: chunkIndex + 1,
          chunkTotal: chunks.length,
          previousSummary,
          directorMode,
          globalNotes: job.notes,
        });
      }
      // A8 走的是直连 chatJson（没走 runAgent），注入点就在这里：
      // 团队与身份 + 与 A8 相关的最近对话（含打回原话）＋待它修正的问题——所有 Agent 共用同一 helper。
      user = await withBrief(job, "A8", user, { stage: "segmentation" });
      const parsed = await chatJson({
        system,
        user,
        settings: job.settings,
        images: visionImages,
        signal: job.controller?.signal,
      });
      if (job.cancelled) break;
      // A8 对剧本的疑点（按 user 里的要求用 disputes 数组报出来）→ 收集起来交编剧商议。
      // 注意：切段本身已经按"异常时以原文为准"处理过了，所以这里只修剧本记录，不需要重切。
      if (Array.isArray(parsed.disputes) && parsed.disputes.length) {
        job.scriptDisputes = [
          ...(job.scriptDisputes || []),
          ...parsed.disputes
            .map((d) => ({
              stage: "A8 分段",
              problem: String(d?.problem || "").trim().slice(0, 300),
              scriptText: String(d?.scriptText || "").slice(0, 200),
              sourceText: String(d?.sourceText || "").slice(0, 200),
            }))
            .filter((d) => d.problem),
        ];
      }
      let segments = Array.isArray(parsed.segments) ? parsed.segments : [];
      if (!segments.length) {
        segments = [
          {
            title: `片段 ${allSegments.length + 1}`,
            startUnit: 1,
            endUnit: chunkList.length,
            summary: chunkList.join("").slice(0, 60),
            mode: "文戏",
            durationSeconds: duration,
          },
        ];
      }
      // 覆盖自检：模型偶尔在中间/尾部漏切（实测第 257-318 句整段"下水道"没切出来，后面补缺把场景名
      // 抄成邻居 → 质检报"下水道没有独立落点/顺序错乱"，返工多少轮都改不动）。
      // 当场发现缺口就带"漏掉的句子区间"重问一次——比留给覆盖修复去补缺靠谱得多。
      const uncovered = uncoveredSpans(segments, chunkList.length);
      if (uncovered.length) {
        const gapText = uncovered.map((g) => `第 ${g.start}-${g.end} 句`).join("、");
        this.addEvent?.(
          job,
          "warning",
          `分段批 ${chunkIndex + 1}/${chunks.length} 覆盖有缺口（${gapText}），带缺口清单重问一次`,
        );
        try {
          const retry = await chatJson({
            system,
            user: `${user}\n\n【上一轮的问题】下面这些句子上一轮没有被切进任何片段：${gapText}。请把整批重新切一遍，必须完整覆盖本批最后一句，不要漏。`,
            settings: job.settings,
            images: visionImages,
            signal: job.controller?.signal,
          });
          const retrySegments = Array.isArray(retry?.segments) ? retry.segments : [];
          if (retrySegments.length && uncoveredSpans(retrySegments, chunkList.length).length < uncovered.length) {
            segments = retrySegments;
            this.addEvent?.(
              job,
              "segmenting_progress",
              `分段批 ${chunkIndex + 1}/${chunks.length} 重问后缺口收敛`,
            );
          }
        } catch (error) {
          this.addEvent?.(
            job,
            "warning",
            `分段批 ${chunkIndex + 1}/${chunks.length} 重问失败（${String(error?.message || error).slice(0, 100)}），按原输出继续`,
          );
        }
      }
      for (const raw of segments) {
        const startUnit = clamp(Number(raw.startUnit || 1) + offset, chunkBase, units.length);
        const endUnit = clamp(Number(raw.endUnit || startUnit) + offset, startUnit, units.length);
        const storyText = extractUnits(units, startUnit, endUnit);
        const primaryCamera = String(
          raw.primaryCamera || raw.camera || raw.shots?.[0]?.camera || "主视角",
        );
        const startTime = String(raw.startTime || "00:00");
        const endTime = String(raw.endTime || "");
        // 先建成对象、再推导参考图：道具与角色的判据要读段上的 storyText/shots/dialogueLines
        // （见 assets.js 的 segmentSearchText），在字面量里现推拿不到这些字段。
        const built = {
          id: `seg_${allSegments.length + 1}`,
          title: raw.title || `片段 ${allSegments.length + 1}`,
          summary: raw.summary || storyText.slice(0, 60),
          mode: ["文戏", "武戏", "九宫格"].includes(raw.mode) ? raw.mode : "文戏",
          // 时长以用户设置为准：LLM 只负责切内容边界，不允许它自行输出时长（否则会覆盖设置里的 defaultDuration）
          durationSeconds: duration,
          scene: String(raw.scene || ""),
          newScene:
            allSegments.length === 0 ||
            raw.newScene === true ||
            Boolean(raw.timeSkip),
          sceneDurationSeconds: Number(raw.sceneDurationSeconds) || null,
          primaryCamera,
          camera: primaryCamera,
          cameraDesc: String(raw.cameraDesc || raw.shots?.[0]?.cameraDesc || ""),
          contentType: ["台词", "动作", "台词+动作", "混合"].includes(raw.contentType)
            ? raw.contentType
            : "动作",
          tailFramePrediction: String(raw.tailFramePrediction || ""),
          startTime,
          endTime,
          shots: normalizeShots(raw.shots, primaryCamera, startTime, endTime, duration),
          characterPositions: normalizeCharacterPositions(raw.characterPositions),
          endingPositions: normalizeCharacterPositions(raw.endingPositions),
          stateChanges: normalizeStateChanges(raw.stateChanges),
          nextStateSummary: String(raw.nextStateSummary || ""),
          timeSkip: raw.timeSkip && typeof raw.timeSkip === "object"
            ? {
                kind: String(raw.timeSkip.kind || "fast-forward"),
                durationText: String(raw.timeSkip.durationText || ""),
                note: String(raw.timeSkip.note || ""),
              }
            : null,
          startUnit,
          endUnit,
          characters: Array.isArray(raw.characters) ? raw.characters : [],
          imagePrompts: normalizeImagePrompts(raw.imagePrompts, { storyText }, raw.mode),
          needsLastFrame: raw.needsLastFrame !== false,
          globalNotes: job.notes,
          storyText,
          ...dialogueFieldsFor(storyText, collectCastNames(allSegments)),
        };
        // A8 **不挂参考图**（用户 2026-09-15 定稿原话：「A8 他的任务是分段，不是他妈的带图，他只需要
        // 做好他自己的事情就可以了，其他部分后面的补全」）：清单留空，由 A13 细化与渲染期补全。
        // 为什么必须留空：A8 跑在 A2/A3/A4（注册表）与 P3/P4（过渡图/首帧位置图）之前，这一刻
        // 注册表基本还没建、位置图/首帧根本还不存在——在这里推导出来的只是一份残缺又会过期的清单，
        // 写进段里反而成了脏数据（还会污染客户端展示）。A13 会按齐备的注册表重推一遍
        // （见 assets.js 的 resolveSegmentImageRefs），渲染期再按首帧/过渡图落定编号。
        built.imageIds = [];
        built.imageUsage = {};
        allSegments.push(built);
      }
      previousSummary = allSegments.at(-1)?.summary || "";
      if (!chunk.base) globalOffset += chunkList.length - (chunkIndex > 0 ? 4 : 0); // 旧路径：4 句重叠衔接
      this.addEvent?.(
        job,
        "segmenting_progress",
        `分段批 ${chunkIndex + 1}/${chunks.length} 完成：本批识别 ${allSegments.length - segmentsBeforeBatch} 段（累计 ${allSegments.length} 段）`,
      );
    }
    // —— 时间轴/标题归一（用户 2026-09-13 报障：卡上出现 8/12/18 秒的段）——
    // 段时长只有一个来源：设置里的「每段视频时长」。但 A8 的模型会在 title/startTime/endTime/
    // sceneDurationSeconds 里自己排一套时间轴（实测标题「义体铺_0—8s」「_8—20s」「_20—38s」→
    // 看上去像 8/12/18 秒的段），与真实时长并存只会让人以为"时长乱切了"。
    // 提示词已要求它别写，这里再做程序兜底：统一按真实时长重排，并清掉标题里的秒数范围。
    normalizeSegmentTimeline(allSegments, duration);
    if (job.options.engine !== "demo") {
      const repaired = this.repairSegmentCoverage(allSegments, job.story, sceneRanges || []);
      // 过碎片段合并：相邻同场景且内容远低于容量的片段并成一个，减少总段数（剧本模式保留用户结构，不合并）
      const { segments: mergedSegments, merged, messages } = mergeTinySegments(repaired, job.story);
      if (merged) {
        this.addEvent?.(
          job,
          "segmenting_progress",
          `过碎片段合并 ${merged} 组（相邻同场景且内容远低于容量），段数 ${repaired.length} → ${mergedSegments.length}`,
        );
        for (const message of messages) this.addEvent?.(job, "segmenting_progress", message);
      }
      // 连续运镜组**程序兜底合并**（排在过碎片段合并之后：先合碎段、再合连续组）。
      // 骨架标了 flow=continuous 的拍属于同一次不间断的镜头运动，A8 即使仍按骨架地点边界切开，
      // 这里也合回一段——提示词只是劝导，这一步才是硬保证（实测 8a68fab3 被切成 4 段×15 秒）。
      const continuous = mergeContinuousSegments(mergedSegments, skeleton);
      if (continuous.merged) {
        this.addEvent?.(
          job,
          "segmenting_progress",
          `连续运镜段合并 ${continuous.merged} 次（骨架标 flow=continuous 的地点属于同一次不间断运镜），段数 ${mergedSegments.length} → ${continuous.segments.length}`,
        );
        for (const message of continuous.messages) this.addEvent?.(job, "segmenting_progress", message);
      }
      // **容量兜底合并**（用户 2026-09-18 定稿的第二道硬保证，排在连续运镜合并之后）：
      // 上一轮只有"一段最多 4 个场景（**含起幅在内**的总场景数）"的上限（管"多了"），没有管"少了/该合没合"，于是 A8 按
      // "一个地点一段"切。这里不看任何语义字段，只按容量把"纯环境展示 + 地点链上紧邻推进 + 无时间跳跃"
      // 的碎段合回一段——提示词只是劝导，这一步才是硬保证（实测 87b4f7aa 被切成 5 段 75 秒）。
      const capacity = mergeCapacitySegments(continuous.segments, skeleton, { unitDuration: duration });
      if (capacity.merged) {
        this.addEvent?.(
          job,
          "segmenting_progress",
          `容量兜底合并 ${capacity.merged} 次（相邻的纯环境展示碎段按"每处地点至少 ${MIN_PLACE_SECONDS} 秒"的容量上限合并），段数 ${continuous.segments.length} → ${capacity.segments.length}`,
        );
        for (const message of capacity.messages) this.addEvent?.(job, "segmenting_progress", message);
      }
      const settled = capacity.segments;
      // 场景名对齐骨架（强制成场）：分段必须逐字使用骨架地点名，同名漂移（雾港小巷深处→雾港小巷）
      // 在这里纠正；对不上清单的自造名原样保留并列出来，交分段验收门按内容判定归属
      // 先按场次区间**直接改字段**（确定性，含 newScene）：名字写错/漏字/张冠李戴在这里就修好了，
      // 不必等验收门报"自造名"再打回重切整批。没有区间（定界失败）时这一步是空操作。
      const rangeFixed = alignSegmentsToRanges(settled, sceneRanges);
      if (rangeFixed.fixed) {
        this.addEvent?.(
          job,
          "segmenting_progress",
          `场景名按场次区间纠正 ${rangeFixed.fixed} 段（句号落在哪个区间就用哪个场景名，逐字核对骨架）`,
        );
      }
      const aligned = alignSegmentScenes(settled, sceneOrder);
      if (aligned.renamed) {
        this.addEvent?.(job, "segmenting_progress", `场景名对齐骨架：${aligned.renamed} 段的场景名纠正为骨架原词`);
      }
      if (aligned.unknown.length) {
        this.addEvent?.(
          job,
          "warning",
          `分段出现骨架清单外的场景名：${aligned.unknown.join("、")}——分段验收门将核对内容归属`,
        );
      }
      // skipEnrich＝真（分段被打回重切时）：先只交分段，等交接验收通过再统一细化，省一遍算力
      if (skipEnrich) return settled;
      return this.enrichSegments({
        segments: settled,
        story: job.story,
        globalNotes: job.notes,
        images: job.images,
        sceneSpaces: job.registries?.sceneRegistry?.scenes || [],
        // 全片场景清单：A13 段级场景边界四字段只能逐字取用清单里的地点名（用户 2026-09-17 定稿）
        sceneNames: (job.registries?.sceneRegistry?.scenes || []).map((card) => card?.name),
        // 参考图清单的程序推导要读注册表（场景基准图/角色参考图/道具参考图）与旧口径道具表
        registries: job.registries,
        props: job.props,
        // 参考图真实预算：A13 用它做多角色超额预警（只报不裁；真裁剪仍在渲染期）
        maxRefImages: job.options?.maxRefImages,
        settings: job.settings,
        duration: job.options.defaultDuration,
        signal: job.controller?.signal,
        onProgress: (index, total) => {
          if (job.progress) job.progress.detail = `导演细化 ${Math.min(index + 1, total)}/${total} 段`;
          this.addEvent(job, "enriching", `导演细化 ${Math.min(index + 1, total)}/${total} 段`);
        },
        onNotice: (message) => this.addEvent(job, "warning", message),
      });
    }
    return allSegments;
  }
,
  repairSegmentCoverage(segments, story, sceneRanges = []) {
    const units = splitUnits(story);
    if (!units.length) return segments;
    const castNames = collectCastNames(segments);
    const sorted = [...segments].sort(
      (a, b) => Number(a.startUnit || 1) - Number(b.startUnit || 1),
    );
    const fixed = [];
    let expectedStart = 1;
    let fillIndex = 0;
    for (const segment of sorted) {
      let start = Math.max(1, Number(segment.startUnit) || expectedStart);
      if (start < expectedStart) {
        // 与上一段重叠（分块重叠区的剧情被重复识别成段）：截断到 expectedStart，避免同一段原文被切进两段
        start = expectedStart;
      }
      if (start > units.length) continue; // 完全被上一段覆盖，直接丢弃
      if (start > expectedStart) {
        const gapSize = start - expectedStart;
        if (gapSize <= 4 && fixed.length) {
          const previous = fixed.pop();
          const previousStory = extractUnits(units, previous.startUnit, start - 1);
          fixed.push({
            ...previous,
            endUnit: start - 1,
            storyText: previousStory,
            ...dialogueFieldsFor(previousStory, castNames),
            fitCheck: null,
            needsReenrich: true,
          });
        } else {
          // 大空档：交给补缺。**按场次区间切开**，每个区间一个补缺段，场景名从区间取——
          // 此前直接把"下一段"（或最后一段）的 scene 抄过来，等于把整段下水道标成桥洞，
          // 质检看到"某地点没有独立落点/顺序错乱"，返工多少轮都改不动（实测事故）。
          for (const piece of splitFillByRanges({ start: expectedStart, end: start - 1, sceneRanges })) {
            fixed.push(
              this.makeFillSegment({
                start: piece.start,
                end: piece.end,
                scene: piece.scene,
                previousScene: fixed.at(-1)?.scene || "",
                units,
                segment,
                fillIndex: fillIndex += 1,
                castNames,
              }),
            );
          }
        }
      }
      const end = Math.min(units.length, Number(segment.endUnit) || start);
      if (end < start) continue; // 与上一段完全重叠，丢弃
      const trimmed = start !== Math.max(1, Number(segment.startUnit) || start);
      const storyText = extractUnits(units, start, end);
      fixed.push({
        ...segment,
        startUnit: start,
        endUnit: end,
        storyText,
        ...dialogueFieldsFor(storyText, castNames),
        fitCheck: null,
        needsReenrich: trimmed ? true : segment.needsReenrich,
      });
      expectedStart = end + 1;
    }
    if (expectedStart <= units.length) {
      // 尾部空档：同样按场次区间切（此前一律抄最后一段的 scene，整段场景名被改坏）
      for (const piece of splitFillByRanges({ start: expectedStart, end: units.length, sceneRanges })) {
        fixed.push(
          this.makeFillSegment({
            start: piece.start,
            end: piece.end,
            scene: piece.scene,
            previousScene: fixed.at(-1)?.scene || "",
            units,
            segment: sorted[sorted.length - 1],
            fillIndex: fillIndex += 1,
            castNames,
          }),
        );
      }
    }
    return fixed.sort(
      (a, b) => Number(a.startUnit || 1) - Number(b.startUnit || 1),
    );
  }
,
  makeFillSegment({ start, end, units, segment, scene, previousScene = "", fillIndex, castNames }) {
    const storyText = extractUnits(units, start, end);
    // 场景名：优先用场次区间给的那个（正确来源）；没有区间时退回邻居的场景名并标"补缺"，
    // 但 newScene 必须按"与上一段是否同场景"来判——此前写死 false，/把换场也吞成了延续。
    const resolvedScene = String(scene || "").trim() || segment?.scene || "补缺";
    return {
      id: `seg_fill_${fillIndex}`,
      parentId: segment?.id,
      title: `补缺 ${start}—${end}`,
      scene: resolvedScene,
      newScene: !previousScene || resolvedScene !== previousScene,
      sceneDurationSeconds: segment?.sceneDurationSeconds || null,
      startTime: segment?.startTime || "",
      endTime: segment?.endTime || "",
      durationSeconds: segment?.durationSeconds || 10,
      mode: segment?.mode || "文戏",
      contentType: "动作",
      startUnit: start,
      endUnit: end,
      summary: "",
      characters: [],
      storyText,
      ...dialogueFieldsFor(storyText, castNames),
      shots: [],
      characterPositions: [],
      endingPositions: [],
      stateChanges: [],
      nextStateSummary: "",
      tailFramePrediction: "",
      timeSkip: null,
      imageIds: [],
      imageUsage: {},
      imagePrompts: [],
      needsLastFrame: true,
      globalNotes: segment?.globalNotes || "",
      fitCheck: null,
    };
  }
};
