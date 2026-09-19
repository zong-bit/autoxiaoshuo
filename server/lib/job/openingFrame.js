// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import path from "node:path";
import { layoutToText, normalizePositionLayout, positionFingerprint } from "../blocking.js";
import { describeOpeningLayout, openingStateLine, verifyPositionImage } from "../positionImage.js";
import { UPLOADS_DIR } from "../settings.js";
import { removeImage } from "../store.js";
import { pickCharacterImage } from "../text.js";
import { oneOffPropsForSegment } from "./assets.js";
import { extractSpatialBrief, positionProductAlreadyVerified } from "./chains.js";
import { beatKindOfSegment } from "../agents/skeleton.js";
import { isHumanSuppliedImage } from "./io.js";

export const openingFrameMethods = {
  async ensureOpeningFrame(job) {
    if (job.cancelled) return;
    await this.syncPositionConfirmFlagsFromLibrary(job);
    // ⓪ 人工上传的位置图最优先（用户 2026-09-15 定稿）：人已经把开场定场图自己合成好、传进图库了，
    // 程序就不再合成第二张——直接用他这张，打上「人工确认」标记，从此不修改、不判合格。
    // 放在所有判定之前（连"本段无人物""一张参考图都没有"之前）：这是人的产物，轮不到程序判断要不要。
    const supplied = this.findHumanSuppliedPositionImage(job, {
      sceneName: job.segments?.[0]?.scene || "",
      allowSingleFallback: true,
    });
    if (supplied) {
      const adopted = this.markHumanPositionAdopted(job, supplied);
      this.bindOpeningPositionImage(job, adopted);
      this.addEvent(
        job,
        "opening_frame",
        `检测到人工上传的位置关系图「${adopted.label}」：直接采用并打上「人工确认」标记，挂进第一段参考图清单（渲染时固定为 <Picture 1> 首帧）——人工上传的图程序不修改、也不判定是否合格；要换图请在参考图面板删除它`,
        { image: adopted },
      );
      return;
    }
    const plan = this.buildOpeningFramePlan(job);
    if (!plan) {
      // 一张参考图都没有＝连首帧都无从合成（缺必要素材）：硬停等人，不让第一段悄悄按场景图自由发挥。
      this.openingFrameUnavailable(job, {
        label: "第 1 段",
        reason: "任务里没有任何可用参考图（场景图与人物参考图都缺），无法合成开场位置关系图",
        advice: "请先在参考图面板补齐第一段的场景图/人物参考图后重跑",
      });
      return;
    }
    let { segment, sceneImage, characterImages, declaredCharacters, unmatchedNames, characterRefs } = plan;
    const sceneName = String(segment.scene || sceneImage?.label || "").trim();
    // 日志前缀统一为【位置图】：白膜/布局两套前缀随 3D 白膜链一起摘掉了（见 lib/blocking.js 顶部说明）
    const tag = "【位置图】";
    // 位置图闸门判据②（用户 2026-09-15 定稿）：本段**有人物出场**才要位置图。
    // 纯风景/纯环境开场没有"人物站位/姿势/朝向/接触关系"可言，硬合成一张只会白烧一次抽帧 + 一次确认门；
    // 首帧直接按场景图生成即可。判据①（本段没有可用的上一段尾帧）由本链路的调用条件承载——见 orchestration.js
    // 里 `startIndex === 0 && !initialStartFramePath`：能接续的段（有上一段尾帧/用户给了起始帧）一律不进这里，
    // 开场站位由上一段尾帧承载（见 chains.js positionImageRequired）。
    if (!declaredCharacters.length) {
      this.addEvent(
        job,
        "opening_frame",
        `${tag}第 1 段跳过位置图：本段无人物出场，纯环境镜头没有人物站位可言——首帧直接按场景图生成`,
      );
      return;
    }
    // 上游结构化判据（与上面"无人物出场"那条**并存**，任一命中即跳过；理由文案能区分是哪一条命中的）：
    // 骨架把本段标成 environment（纯环境/空间展示，没有可辨识人物与事件）→ 不摆位置图，首帧按场景图生成。
    // 为什么不能只靠"段上没写人物"：背景人群／群演／路人常被写进 characters，但他们是场景陈设、
    // 没有站位可言（用户 2026-09-18 定稿），只按人物列表判会给他们白合成一张位置图 + 多挂一次人工确认门。
    // 判据与 chains.js 的 positionGateNeeded 共用同一份实现（beatKindOfSegment），不另写一套场景名→拍对照。
    if (beatKindOfSegment(job, segment) === "environment") {
      this.addEvent(
        job,
        "opening_frame",
        `${tag}第 1 段跳过位置图：本段是纯环境展示（骨架标 environment：无可辨识人物、无事件推进）——首帧按场景图生成`,
      );
      return;
    }
    // 人工上传的位置图（source=upload）在这里一律不捡：链路最前面已经专门采纳过它，
    // 走到这里说明它不是开场那张——程序既不能拿它当"旧位置图"删掉重合成，也不该拿它顶开场。
    // （人工图没有 positionFingerprint，下面的指纹比对必然判"变化了"→ 删图，正是"人工图不允许被修改"要拦的。）
    const findExistingPosition = () =>
      (job.images || []).find((image) => {
        if (image.kind !== "position") return false;
        if (isHumanSuppliedImage(image)) return false;
        if (String(image.label || "").includes("校验未过")) return false;
        const label = String(image.label || "").toLowerCase();
        const scene = sceneName.toLowerCase();
        return (label && scene && label.includes(scene)) || (label && scene && scene.includes(label));
      });
    const legacyExisting = findExistingPosition();
    let manualConfirm = job.settings?.generation?.positionManualConfirm !== false;
    // 旧版（坐标布局时代）的位置图没有就位描述指纹：人工确认过的直接复用，否则挂确认门由人拍板。
    // 不再做"从图反读布局"的刷新——那套刷新只为喂 2D 标注与 3D 白膜，两个消费者都已摘除。
    if (legacyExisting && !legacyExisting.positionFingerprint) {
      if (legacyExisting.humanConfirmed || !manualConfirm) {
        this.bindOpeningPositionImage(job, legacyExisting);
        this.addEvent(
          job,
          "opening_frame",
          `检测到已有位置关系图「${legacyExisting.label}」（旧版无就位描述指纹），直接复用（如需重新合成，请在参考图面板删除该图后重跑）`,
        );
        return;
      }
      this.attachOpeningGateDecision(
        job,
        this.awaitPositionConfirm(job, {
          image: legacyExisting,
          passed: !String(legacyExisting.label || "").includes("校验未过"),
          verify: { issues: String(legacyExisting.label || "").includes("校验未过") ? "该图此前自动校验未通过" : "" },
          sceneName,
          attempts: 1,
          opening: true,
        }),
      );
      return;
    }
    // 素材先齐备，再谈就位描述与合成（用户 2026-09-15 定稿：缺必要素材就去合成必要素材，
    // 「缺少必要素材不他妈应该是去合成必要素材吗？默认降级是怎么回事」）。
    // 出场人物里只要有人还没有能对上的角色参考图，就先按角色简表把他的角色图生成出来、
    // 重算绑定与可用标签，再往下走——LLM 就位描述因此也能拿到新图的标签可用。
    // 只有"补也补不出一张角色图"才在这里停：那说明名字不是具名角色（整句台词/群体称谓被当人名），
    // 是上游人物列表的问题，只有人能改。
    if (declaredCharacters.length) {
      const bindText = `${segment.storyText || ""} ${segment.globalNotes || ""}`;
      const lacking = declaredCharacters.filter(
        (name) => !pickCharacterImage(characterImages, name, bindText),
      );
      if (lacking.length) {
        const refill = await this.refillCharacterRefImages(job, lacking);
        characterImages = refill.characterImages;
        for (const name of lacking) {
          const image = pickCharacterImage(refill.characterImages, name, bindText);
          if (image && !characterRefs.some((item) => item.image.id === image.id)) {
            characterRefs.push({ image, name });
          }
        }
        unmatchedNames = declaredCharacters.filter(
          (name) => !characterRefs.some((item) => item.name === name),
        );
        if (refill.generated.length) {
          this.addEvent(
            job,
            "opening_frame",
            `${tag}开场有 ${refill.generated.length} 位人物缺角色参考图，已自动补生成（${refill.generated.join("、")}）并按新图库重新绑定`,
          );
        }
        if (!characterImages.length) {
          this.openingFrameUnavailable(job, {
            label: "第 1 段",
            reason: `开场人物（${declaredCharacters.join("、")}）的参考图自动补生成后仍然一张都没有${refill.unnameable.length ? `；其中 ${refill.unnameable.join("、")} 不是具名角色，没有形象可画` : ""}`,
            advice: "请核对分段人物列表：整句台词、「三个安保」这类群体称谓被误当人名的情况要先改正；确实缺角色设定就在参考图面板补图后重跑",
          });
          return;
        }
      }
    }
    // 早期复用（在调 LLM 重新描述之前）：人工确认过的位置图直接用；未确认但就位描述与场景底图未变的图先视觉校验，通过即自动采用
    const visionReady = Boolean(job.settings?.llm?.visionEnabled);
    const priorPosition =
      (job.images || [])
        .filter((image) => {
          if (image.kind !== "position") return false;
          // 人工上传的图不参与"旧图"比对（同 findExistingPosition：不许被指纹比对判成变化了然后删掉）
          if (isHumanSuppliedImage(image)) return false;
          const label = String(image.label || "").replace(/（校验未过）$/, "").trim().toLowerCase();
          const scene = `位置关系·${sceneName}`.toLowerCase();
          return label && (label === scene || label.includes(scene) || scene.includes(label));
        })
        .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
    if (priorPosition && priorPosition.humanConfirmed) {
      this.bindOpeningPositionImage(job, priorPosition);
      this.addEvent(
        job,
        "opening_frame",
        `位置关系图「${priorPosition.label}」人工已确认过，直接复用（不再重复确认或重新合成；如需重做请在参考图面板删除该图）`,
      );
      return;
    }
    if (
      priorPosition &&
      priorPosition.positionLayout &&
      sceneImage &&
      priorPosition.positionSceneImageId === sceneImage.id &&
      !String(priorPosition.label || "").includes("校验未过")
    ) {
      const storedNames = (priorPosition.positionLayout.characters || []).map((c) => String(c.name || "").trim());
      const sameCast =
        storedNames.length === declaredCharacters.length &&
        declaredCharacters.every((name) => storedNames.includes(name));
      const storedFp = positionFingerprint(priorPosition.positionLayout, sceneImage.id);
      if (sameCast && storedFp && storedFp === priorPosition.positionFingerprint) {
        let verify = null;
        let unverified = false;
        if (visionReady) {
          try {
            verify = await verifyPositionImage({
              settings: job.settings,
              signal: job.controller?.signal,
              imagePath: path.join(UPLOADS_DIR, priorPosition.filename),
              layoutBrief: layoutToText(priorPosition.positionLayout),
              checks: [],
              sceneImage,
              placedRefs: characterRefs,
              characters: declaredCharacters,
            });
          } catch (error) {
            verify = null;
            unverified = true;
            this.addEvent(
              job,
              "warning",
              `已有位置图视觉校验服务异常（${error.message}），按未经校验复用`,
            );
          }
        }
        if (!visionReady || !verify || verify.ok || unverified) {
          this.bindOpeningPositionImage(job, priorPosition);
          this.addEvent(
            job,
            "opening_frame",
            `已有位置图「${priorPosition.label}」就位描述未变化${visionReady ? (unverified ? "（未经校验）" : "、视觉校验通过") : ""}，直接复用`,
          );
          return;
        }
        this.addEvent(
          job,
          "opening_frame",
          `已有位置图视觉校验未过（${String(verify.issues || "").slice(0, 120)}），删除后重新合成`,
        );
        try {
          await removeImage(priorPosition.id);
          job.images = (job.images || []).filter((image) => image.id !== priorPosition.id);
          this.dropPositionImageRefs(job, priorPosition.id);
        } catch {
          // 删除失败时后续 LLM 路径仍会按最新图处理。
        }
      }
    }
    const positionText = (Array.isArray(segment.characterPositions) ? segment.characterPositions : [])
      .map((item) => {
        const parts = [item.position, item.state].filter(Boolean);
        return parts.length ? `${item.name}：${parts.join("，")}` : "";
      })
      .filter(Boolean)
      .join("；");
    const characterImageLabels = characterImages
      .map((image) => String(image.label || "").trim())
      .filter(Boolean);
    this.addEvent(
      job,
      "opening_frame",
      `${tag}第一段没有起始帧，先由 LLM 整理开场人物就位描述，再合成定场参考图（场景：${sceneImage ? sceneImage.label : "按人物参考图生成"}；人物：${declaredCharacters.length ? declaredCharacters.join("、") : "无"}${unmatchedNames.length ? `；其中 ${unmatchedNames.join("、")} 未直接匹配参考图，由 LLM 绑定（可用标签：${characterImageLabels.join("、")}）` : ""}）`,
    );

    let layoutBrief = "";
    let checks = [];
    let roleBindings = {};
    let positionLayout = null;
    let described = null;
    try {
      described = await describeOpeningLayout({
        settings: job.settings,
        notes: job.notes,
        signal: job.controller?.signal,
        segment,
        sceneName,
        declaredCharacters,
        characterImageLabels,
        positionText,
        sceneImagePath: sceneImage ? path.join(UPLOADS_DIR, sceneImage.filename) : null,
      });
    } catch (error) {
      // 就位描述是位置图的权威布局输入（谁站在哪、朝哪、跟什么接触），拿不到它＝位置图没有"该摆在哪"的依据。
      // 与链首同一口径（chainPosition.js 阶段二）：这是程序/环境侧依赖失败，**不降级**拿残缺输入硬合成一张
      // "看着像那么回事"的位置图，然后当成权威布局喂给第一段（用户 2026-09-15 定稿：不要默认降级）。
      // 注意"视觉链路没启用/调用失败"在 describeOpeningLayout 内部已有兜底（转按原文文本整理，会写在日志里），
      // 能走到这里的是真异常，硬停等人处理。
      this.openingFrameUnavailable(job, {
        label: "第 1 段",
        reason: `开场就位描述失败（LLM 无返回或报错）：${String(error?.message || error).slice(0, 300)}`,
        advice: "确认为 LLM 服务正常后重跑（拿不到就位描述就没有位置图可合成）",
      });
      return;
    }
    layoutBrief = String(described?.layoutBrief || "").trim();
    checks = Array.isArray(described?.checks) ? described.checks.map(String) : [];
    roleBindings =
      described?.roleBindings && typeof described.roleBindings === "object" ? described.roleBindings : {};
    positionLayout = normalizePositionLayout(described?.layout, declaredCharacters);
    this.addEvent(
      job,
      "opening_frame",
      `${tag}开场就位描述${described?.screenSourced ? "由视觉模型从场景底图读出，描述锚定图中实物方位" : "按原文文本整理（视觉链路未启用或调用失败）"}`,
    );
    // 布局↔底图审计（合成前强制）：图中不存在的参照物以图为准剔除，矛盾交总控/人工，绝不静默硬合成。
    // 审计自身失败（视觉模型不可用等）不算"拿不到位置图"——它是辅助核对，失败时按"未经核对"强制人工确认门
    // 让人眼把关，绝不悄悄放行；这跟"就位描述拿不到"是两回事，不从这里停任务。
    try {
      const auditResult = await this.auditLayoutVsScene({
        job,
        sceneName,
        sceneImage,
        described,
        layoutBrief,
        tag,
        eventType: "opening_frame",
        segmentIndex: Number(job.options.startIndex) || 0,
        segmentTitle: job.segments?.[Number(job.options.startIndex) || 0]?.title || "",
      });
      if (auditResult.anchorsRemoved) {
        positionLayout = normalizePositionLayout(described.layout, declaredCharacters);
      }
      if (auditResult.forceConfirm && !manualConfirm) {
        manualConfirm = true;
        this.addEvent(job, "opening_frame", `${tag}就位描述与底图存在矛盾，本位置图已强制开启人工确认把关`);
      }
    } catch (error) {
      manualConfirm = true;
      this.addEvent(
        job,
        "warning",
        `${tag}布局↔底图审计异常（${String(error.message || error).slice(0, 200)}）——按未经核对处理，本位置图强制人工确认把关，不静默放行`,
      );
    }
    const fingerprintedExisting = findExistingPosition();
    if (fingerprintedExisting && positionLayout && sceneImage) {
      const currentFingerprint = positionFingerprint(positionLayout, sceneImage.id);
      if (currentFingerprint && currentFingerprint === fingerprintedExisting.positionFingerprint) {
        if (fingerprintedExisting.humanConfirmed || !manualConfirm) {
          this.bindOpeningPositionImage(job, fingerprintedExisting);
          this.addEvent(
            job,
            "opening_frame",
            `就位描述指纹一致（${currentFingerprint}），人物站位未变化，直接复用已确认的位置关系图「${fingerprintedExisting.label}」`,
          );
          return;
        }
        if (!String(fingerprintedExisting.label || "").includes("校验未过")) {
          // 指纹一致只说明"就位描述没变"，不等于"这一版画面已复验"（口径见 chains.js
          // positionProductAlreadyVerified）：人工刚驳回过的那一版即使指纹一致也必须重新复验，
          // 不能拿旧指纹当"已通过"的凭据——否则弹窗里搬的正是用户刚驳回的那张图。
          const alreadyVerified = positionProductAlreadyVerified({
            humanConfirmed: false,
            redoAt: fingerprintedExisting.positionRedoAt,
            sameFingerprint: true,
          });
          this.attachOpeningGateDecision(
            job,
            this.awaitPositionConfirm(job, {
              image: fingerprintedExisting,
              passed: alreadyVerified,
              verify: alreadyVerified
                ? { issues: "" }
                : { unverified: true, issues: "这一版是人工驳回后重抽的：就位描述没变不代表画面可用，尚未自动复核——请人工核对人数/站位/朝向" },
              sceneName,
              attempts: 1,
              opening: true,
            }),
          );
          return;
        }
        try {
          await removeImage(fingerprintedExisting.id);
          job.images = (job.images || []).filter((image) => image.id !== fingerprintedExisting.id);
          this.dropPositionImageRefs(job, fingerprintedExisting.id);
          this.addEvent(
            job,
            "opening_frame",
            `上一张位置图自动校验未过，已删除并按新就位描述重新合成`,
          );
        } catch (error) {
          this.addEvent(job, "warning", `校验未过的旧位置图删除失败（继续合成新图）：${error.message}`);
        }
      }
      if (currentFingerprint && fingerprintedExisting.positionFingerprint) {
        try {
          await removeImage(fingerprintedExisting.id);
          job.images = (job.images || []).filter((image) => image.id !== fingerprintedExisting.id);
          this.dropPositionImageRefs(job, fingerprintedExisting.id);
          this.addEvent(
            job,
            "opening_frame",
            `人物就位描述已变化（指纹 ${fingerprintedExisting.positionFingerprint} → ${currentFingerprint}），旧位置图已删除，重新合成`,
          );
        } catch (error) {
          this.addEvent(job, "warning", `旧位置图删除失败（继续合成新图）：${error.message}`);
        }
      }
    }
    const boundRefs = [...characterRefs];
    for (const name of unmatchedNames) {
      const label = String(roleBindings[name] || "").trim();
      if (!label) continue;
      const image =
        characterImages.find((item) => String(item.label || "").trim() === label) ||
        characterImages.find(
          (item) =>
            item.label &&
            (item.label.includes(label) || label.includes(item.label)),
        );
      if (image && !boundRefs.some((item) => item.id === image.id)) {
        boundRefs.push({ image, name });
      }
    }
    const placeable = Math.max(0, 5 - (sceneImage ? 1 : 0));
    const required = Math.min(declaredCharacters.length, placeable);
    if (declaredCharacters.length && boundRefs.length < required) {
      // 走到这里说明"补素材"那一步已经跑过（缺图的人生成过了）：仍绑不上就不再重试生成，
      // 而是如实停——要么名字不是具名角色，要么参考图标签与角色名对不上，两条都只有人能改。
      const missing = declaredCharacters.filter((name) => !boundRefs.some((item) => item.name === name));
      this.openingFrameUnavailable(job, {
        label: "第 1 段",
        reason: `开场人物 ${missing.join("、")} 在补齐角色图后仍然对不上任何参考图（可用标签：${characterImageLabels.join("、") || "无"}），缺人的位置图会让第一段漏摆人物`,
        advice: "请核对分段人物列表与参考图标签：把角色名与图标签对齐（或改正误判的人名）后重跑",
      });
      return;
    }
    const placedRefs = boundRefs.slice(0, placeable);
    if (unmatchedNames.length) {
      this.addEvent(
        job,
        "opening_frame",
        `人物-参考图绑定：${boundRefs.map((item) => `${item.name}＝${item.image.label}`).join("；")}`,
      );
    }
    if (!layoutBrief) {
      layoutBrief = positionText || extractSpatialBrief(segment.storyText || segment.summary || "");
    }
    if (layoutBrief) {
      this.addEvent(
        job,
        "opening_frame",
        `${tag}LLM 位置关系描述：${layoutBrief.slice(0, 500)}`,
      );
    }
    // 布局缺人物（LLM 没把某个出场人物写进就位描述）时不把这份残缺布局当权威：位置图仍按
    // 文字描述合成，但不落就位描述指纹——否则残缺布局会被下一次当成"没变化"直接复用。
    if (positionLayout?.missing?.length) {
      this.addEvent(
        job,
        "warning",
        `${tag}就位描述缺少人物 ${positionLayout.missing.join("、")}（开场人物必须全部写到），本版按文字描述合成，不落指纹`,
      );
      positionLayout = null;
    }

    if (!visionReady) {
      this.addEvent(
        job,
        "opening_frame",
        "未开启「视觉辅助生成提示词」，位置图合成后将跳过自动校验（主模型为多模态或已配置视觉模型时，开启该开关即可启用校验）",
      );
    }

    try {
      if (job.cancelled) return;
      // 开场首段的瞬间状态（眼态/表情）：位置图是开场画面的权威，缺这条会画成清醒睁眼的常态脸，
      // 视频首帧跟着错（实测第 1 段应从朦胧中苏醒，结果镜头一切回来就是清醒睁眼念台词）。
      const openingState = openingStateLine(segment);
      // 本段一次性道具（只在本段出现、没有单品图）：位置图按文字把它们画进该在的位置
      // （用户 2026-09-15 定稿：一次性道具该摆哪就画在哪，不为它编造参考图编号）。
      const oneOffProps = oneOffPropsForSegment(job, segment);
      const synthesis = await this.runPositionPipeline(job, {
        settings: job.settings,
        signal: job.controller?.signal,
        sceneName,
        sceneImage,
        placedRefs,
        layoutBrief,
        checks,
        layout: positionLayout,
        visionReady,
        openingState,
        oneOffProps,
        onEvent: (message) => this.addEvent(job, "opening_frame", message),
      });

      const passed = synthesis.passed;
      if (!passed) {
        // 不合格的图**不入库、不挂门、不给人看**（用户 2026-09-15 定稿：「质检都不通过的图片为啥还要给我看呢，
        // 直接重新抽就好了，抽不出来就找导演，找我是不是逻辑有问题」）。
        // 重抽与"找导演"在 positionSynth 里已经做过（连续 N 版不合格 → 咨询总控拍板），
        // 所以走到这里＝重抽和总控都无解，才硬停报清楚——但绝不把那张废图推给人当"待确认项"。
        this.openingFrameUnavailable(job, {
          label: "第 1 段",
          reason: `位置图经 ${synthesis.attempts} 次合成都未通过就位校验（${String(synthesis.verify?.issues || "").slice(0, 200)}）`,
          advice: "重抽与总控拍板都已走过：是素材问题就先补图、是就位描述问题就修正后重跑",
        });
        return;
      }
      const image = await this.storeOpeningImages(job, {
        synthesis,
        positionLayout,
        sceneImage,
        placedRefs,
        sceneName,
        passed,
        openingState,
        oneOffProps,
      });
      if (manualConfirm) {
        this.attachOpeningGateDecision(
          job,
          this.awaitPositionConfirm(job, {
            image,
            passed,
            verify: synthesis.verify,
            sceneName,
            attempts: synthesis.attempts,
            opening: true,
          }),
        );
        return;
      }
      this.bindOpeningPositionImage(job, image);
      const verifiedNote = !visionReady
        ? "完成（未校验）"
        : synthesis.verify?.unverified
          ? "完成（校验服务不可用，未经校验）"
          : "并校验通过";
      this.addEvent(
        job,
        "opening_frame",
        `人物位置关系图「${image.label}」合成${verifiedNote}，已挂进第一段参考图清单（渲染时固定为 <Picture 1> 首帧）`,
        { image },
      );
    } catch (error) {
      // 取消不是"拿不到图"：交给 _runStep 按"已取消"收尾，别报成硬停
      if (job.cancelled || job.controller?.signal?.aborted) throw error;
      this.openingFrameUnavailable(job, {
        label: "第 1 段",
        reason: `位置图合成失败（ComfyUI 报错/超时等）：${String(error?.message || error).slice(0, 200)}`,
        advice: "先确认该渲染节点的 ComfyUI 在线、位置图模板存在，必要时补齐素材后重跑",
      });
    }
  }
};
