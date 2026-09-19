// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import path from "node:path";
import { AUDIO_UPLOADS_DIR, listAudioAssets } from "../audioStore.js";
import { isFreeCameraMode } from "../notes.js";
import { UPLOADS_DIR } from "../settings.js";
import { dialogueModeOf, extractDialogueDelivery, extractDialogueDetails, extractDialogueLines, pickCharacterImage } from "../text.js";
import { normalizeImageIds } from "../imagePrompts.js";
import { DESCRIBE_FACT_MARK } from "../imageDescribe.js";
import { sceneVisitNameOf } from "./chains.js";
import { collectCastNames, foreignCharacterName, resolveSegmentCharacters, stripVoiceoverMark } from "./dialogue.js";
import { sanitizeReverseCowgirlTerms } from "./promptChecks.js";

export const scenePromptMethods = {
  async generateScenePrompt(job, segment, previous, next, continuityMode = null, externalFeedback = "", chainState = null) {
    const lastFramePath = chainState ? chainState.lastFramePath : job.lastFramePath;
    const lastFrameFileUrl = chainState ? chainState.lastFrameFileUrl : job.lastFrameFileUrl;
    const lastVideoPath = chainState ? chainState.lastVideoPath : job.lastVideoPath;
    const lastVideoFileUrl = chainState ? chainState.lastVideoFileUrl : job.lastVideoFileUrl;
    const lastSegmentIndex = chainState ? Number(chainState.lastSegmentIndex) || null : null;
    const useStart = continuityMode === "start" && Boolean(job.initialStartFramePath);
    const useContinuation = continuityMode === "continuation" && Boolean(lastFramePath);
    const useRef = useStart || useContinuation;
    const hasRefVideo = useContinuation && Boolean(lastVideoPath) && job.options.useRefVideo !== false;
    if (!segment.globalNotes && job.notes) {
      segment.globalNotes = job.notes;
    }
    // A10 的 freeCamera 唯一来源：除了任务说明 / 段落说明，还要看全片镜头语言
    // （visualBible.cameraLanguage）。漏掉它时，通篇声明"垂直拉升运镜为主轴"的任务会在这判成
    // 固定机位，videoPrompts 第 17 条退化成"按固定机位规则执行"→ 纯环境段出静止画面（实测 8f7a474e）。
    const freeCamera = isFreeCameraMode(
      segment.globalNotes || job.notes,
      job.registries?.visualBible?.cameraLanguage || "",
    );
    const imageList = job.images || [];
    const imagesById = new Map(imageList.map((image) => [image.id, image]));
    const castNames = collectCastNames(job.segments);
    const segmentCharacters = resolveSegmentCharacters(segment, castNames);
    if (segmentCharacters.length && !(Array.isArray(segment.characters) && segment.characters.length)) {
      segment.characters = segmentCharacters;
      this.addEvent(
        job,
        "warning",
        `「${segment.title || "片段"}」出场人物缺失，已按原文自动识别为：${segmentCharacters.join("、")}`,
      );
    }
    const audioList = await listAudioAssets().catch(() => []);
    const isJobOpeningSegment =
      Number(job.options.startIndex || 0) === 0 &&
      Boolean(job.segments?.[0]) &&
      job.segments[0].id === segment.id;
    const positionAnchor =
      isJobOpeningSegment && !useStart && job.positionAnchorImage
        ? imagesById.get(job.positionAnchorImage.id) || job.positionAnchorImage
        : null;
    // 位置图锚点按「第几次访问」取：同一地点第二次访问是另一次站位（叙事式回忆回来大家都坐下了），
    // 拿第一次那张图当参考会把上一次的状态当成这一次的开场。第 1 次访问的标识就是场景本名，行为不变。
    const sceneAnchorSceneName = sceneVisitNameOf(segment);
    const sceneAnchor =
      !useStart && !useContinuation && !isJobOpeningSegment && sceneAnchorSceneName
        ? imagesById.get(job.scenePositionAnchors?.[sceneAnchorSceneName]?.id) || null
        : null;
    // 图片记忆（兜底启用）：仅当本段起始帧（上一段尾帧）看不全全员位置关系时才启用，
    // 避免挤占 H3 参考名额（H3 最佳参考 6 张，9 张都用不过来）。
    // 启用时优先带全景关系图（1 张）；无全景图时才补单人物位置图（≤2 张）。
    const memoryAnchors =
      useContinuation && Array.isArray(chainState?.relationAnchors) && chainState.relationAnchors.length
        ? chainState.relationAnchors
        : [];
    const memoryFallbackEnabled =
      useContinuation && memoryAnchors.length && chainState?.tailAnchorUsable !== true;
    const relationAnchorImages = memoryFallbackEnabled
      ? (() => {
          const panorama = memoryAnchors.find((anchor) => anchor.memoryKind !== "person");
          if (panorama) return [panorama];
          return memoryAnchors.filter((anchor) => anchor.memoryKind === "person").slice(0, 2);
        })()
      : [];
    const visionImages = [];
    if (useStart && job.initialStartFramePath) {
      visionImages.push(job.initialStartFramePath);
    }
    if (positionAnchor) {
      visionImages.push(path.join(UPLOADS_DIR, positionAnchor.filename));
    }
    if (sceneAnchor) {
      visionImages.push(path.join(UPLOADS_DIR, sceneAnchor.filename));
    }
    for (const anchorImage of relationAnchorImages) {
      visionImages.push(path.join(UPLOADS_DIR, anchorImage.filename));
    }
    const isActionMigratePrompt =
      job.options.pipeline === "actionMigrate" || job.options.actionMigrate === true;
    const result = await this.buildPromptResult({
      job, segment, previous, next, continuityMode, externalFeedback,
      useStart, useContinuation, useRef, hasRefVideo, freeCamera,
      imageList, imagesById, castNames, segmentCharacters, audioList,
      visionImages,
    });

    const mode = result.mode || segment.mode || "文戏";
    let promptBody = String(result.promptBody || "").trim();
    if (!promptBody) throw new Error("模型没有返回提示词正文");
    promptBody = promptBody.replace(/\[Shot 1\]\s+At\s+00:00\.\d{3},?\s*/i, "[Shot 1] ");

    const rawOrder = Array.isArray(result.imageOrder)
      ? result.imageOrder
      : (Array.isArray(segment.imageIds) ? segment.imageIds : []).map((id) => ({ id }));
    // 参考图的「使用」收口：<Picture N> 的编号顺序就是 selectedIds 的顺序（下面 logicalIds →
    // finalIndexById 把模型写进正文的编号重排到 refs 的实际顺序上），所以重复 id 与库里没有的 id
    // 必须在这里清掉——重复项会白占一个编号（实测任务 13b10f2c 第 21 段：31 个里 8 个是重复的），
    // 编造的 id 在 refs 里根本不存在、会让它之后的编号整体错位（同一任务 10 段踩过，共 12 个假 id）。
    // 放在这里同时兜住存量脏数据：不改写任务数据也能保证渲染时的编号干净。
    const selectedIds = normalizeImageIds(
      rawOrder.map((item) => item.id || item.imageId),
      imageList,
    );
    const usageMap = {};
    for (const item of rawOrder) {
      if (item.id) usageMap[String(item.id)] = item.usage || "";
    }
    for (const [id, usage] of Object.entries(segment.imageUsage || {})) {
      if (!usageMap[id]) usageMap[id] = usage;
    }

    const characterImagesForPick = imageList.filter((image) => image.kind === "character");
    const coveredCharacter = (name, idList) =>
      idList.some((otherId) => {
        const other = imagesById.get(otherId);
        return other && other.kind === "character" && String(other.label || "").includes(name);
      });
    const patchedSelectedIds = [];
    const foreignReplacements = [];
    for (const id of selectedIds) {
      const image = imagesById.get(id);
      const foreignName = foreignCharacterName(image, castNames, segmentCharacters);
      if (!foreignName) {
        patchedSelectedIds.push(id);
        continue;
      }
      const missingName =
        segmentCharacters.find((name) => !coveredCharacter(name, patchedSelectedIds)) ||
        segmentCharacters[0] ||
        null;
      const replacement = missingName
        ? pickCharacterImage(
            characterImagesForPick,
            missingName,
            `${segment.storyText || ""} ${segment.globalNotes || ""}`,
          )
        : null;
      if (!replacement) {
        patchedSelectedIds.push(id);
        this.addEvent(
          job,
          "warning",
          `「${segment.title || "片段"}」imageOrder 选用了未出场人物「${foreignName}」的参考图，且出场人物没有可用参考图，暂保留该图`,
        );
        continue;
      }
      patchedSelectedIds.push(replacement.id);
      if (!usageMap[replacement.id]) {
        usageMap[replacement.id] = `角色参考：${missingName}`;
      }
      foreignReplacements.push({
        fromLabel: String(image.label || ""),
        toLabel: String(replacement.label || ""),
        foreignName,
        targetName: missingName,
      });
    }
    if (foreignReplacements.length) {
      for (const item of foreignReplacements) {
        if (item.fromLabel && item.toLabel && item.fromLabel !== item.toLabel) {
          promptBody = promptBody.split(item.fromLabel).join(item.toLabel);
        }
      }
      this.addEvent(
        job,
        "warning",
        `「${segment.title || "片段"}」检测到未出场人物参考图（${[...new Set(foreignReplacements.map((item) => item.foreignName))].join("、")}），已自动替换为出场人物「${[...new Set(foreignReplacements.map((item) => item.targetName))].join("、")}」的参考图并同步修正提示词`,
      );
    }

    const { refs, relationAnchorRefIndexes, transitionEntry, transitionFromInjected, segIdxForSound, audioById } =
      await this.assembleSceneRefs({
        job, segment, useRef, useStart, useContinuation,
        lastFramePath, lastFrameFileUrl,
        positionAnchor, sceneAnchor, sceneAnchorSceneName, relationAnchorImages,
        imageList, imagesById, patchedSelectedIds, usageMap, audioList,
      });

    const rawVoiceRefs = Array.isArray(result.voiceRefs) ? result.voiceRefs : [];
    const voiceAudios = [];
    const seenAudioIds = new Set();
    // 期2：注册表声线绑定优先——A7 声音设计Agent产出的 soundRegistry.bindings 是权威来源，
    // 按通道号顺序强制注入；提示词 LLM 的 voiceRefs 自选只作补充，D5 兜底保留（旧任务/注册表缺失）。
    const registryBindings = segIdxForSound >= 0
      ? (job.registries?.soundRegistry?.bindings || [])
          .filter((b) => Number(b.segmentIndex) === segIdxForSound && b.voiceAssetId)
          .sort((a, b) => (Number(a.channel) || 0) - (Number(b.channel) || 0))
      : [];
    for (const b of registryBindings) {
      const asset = audioById.get(String(b.voiceAssetId));
      if (!asset || seenAudioIds.has(asset.id) || voiceAudios.length >= 4) continue;
      seenAudioIds.add(asset.id);
      voiceAudios.push({
        id: asset.id,
        label: asset.label,
        speaker: b.speaker || asset.label,
        path: path.join(AUDIO_UPLOADS_DIR, asset.filename),
        ext: path.extname(asset.filename).toLowerCase() || ".wav",
        usage: `${asset.label}台词配音的人声参考（声音设计Agent绑定）`,
      });
    }
    for (const item of rawVoiceRefs) {
      const id = String(item?.id || "").trim();
      const asset = audioById.get(id);
      if (!asset || seenAudioIds.has(id) || voiceAudios.length >= 4) continue;
      seenAudioIds.add(id);
      voiceAudios.push({
        id: asset.id,
        label: asset.label,
        path: path.join(AUDIO_UPLOADS_DIR, asset.filename),
        ext: path.extname(asset.filename).toLowerCase() || ".wav",
        usage: item.usage || `${asset.label}台词配音的人声参考`,
      });
    }
    // D5 热修：声线绑定程序化兜底——本段有台词（含画外音）且已注册音色的角色，
    // 必须全部注入人声参考，不依赖提示词 LLM 的 voiceRefs 自选（漏选＝模型自由发挥配音，
    // 症状：两个已注册不同音色的角色出来是两个相似男声）。label 精确匹配，
    // 其次唯一前缀匹配（如资产名「林澈-低沉」匹配说话人「林澈」），模糊到多义则放弃。
    const voiceSpeakers = new Set(
      (Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails : [])
        .filter((item) => item?.text && item?.speaker)
        .map((item) => String(item.speaker).trim()),
    );
    const voiceOverflow = [];
    for (const speaker of voiceSpeakers) {
      if (!speaker) continue;
      // 注册表/提示词 LLM 已为该说话人绑定音色 → 不重复处理
      if (voiceAudios.some((a) => String(a.speaker || a.label).trim() === speaker)) continue;
      let asset = audioList.find((item) => String(item.label || "").trim() === speaker);
      if (!asset) {
        const prefixHits = audioList.filter((item) => String(item.label || "").trim().startsWith(speaker));
        if (prefixHits.length === 1) asset = prefixHits[0];
      }
      if (!asset) continue;
      if (seenAudioIds.has(asset.id)) continue;
      if (voiceAudios.length >= 4) {
        voiceOverflow.push(speaker);
        continue;
      }
      seenAudioIds.add(asset.id);
      voiceAudios.push({
        id: asset.id,
        label: asset.label,
        speaker,
        path: path.join(AUDIO_UPLOADS_DIR, asset.filename),
        ext: path.extname(asset.filename).toLowerCase() || ".wav",
        usage: `${asset.label}台词配音的人声参考（系统强制绑定）`,
      });
      this.addEvent(job, "status", `声线绑定：「${speaker}」已按注册音色强制注入人声参考（注册表${registryBindings.some((b) => b.speaker === speaker) ? "已绑定" : "缺失，兜底补上"}）`);
    }
    if (voiceOverflow.length) {
      this.addEvent(job, "warning", `本段有台词角色超过 4 个音色上限，未绑定注册音色：${voiceOverflow.join("、")}（这些角色将由模型自动配音）`);
    }
    // 声线通道声明：告诉 H3 每路人声参考对应哪个角色，禁止给该角色换声线。
    // 通道号与渲染注入顺序一致（buildWorkflow 按 refAudios 顺序填 ref_audio_0..2）。
    const voiceBindingConstraint = !isActionMigratePrompt && voiceAudios.length
      ? `Voice binding hard constraint: ${voiceAudios.slice(0, 3).map((a, i) => `the voice of「${String(a.speaker || a.label).trim()}」is human-voice reference channel ${i + 1}`).join("; ")}. Every line spoken by these characters MUST use exactly that bound voice timbre (same pitch, texture and accent throughout the segment); do not invent or swap voice qualities for bound characters, and do not reuse one bound voice for a different character. Unbound speakers get natural voices consistent with their age/gender.\n\n声线绑定硬约束：${voiceAudios.slice(0, 3).map((a, i) => `「${String(a.speaker || a.label).trim()}」的音色＝第${i + 1}路人声参考`).join("；")}。这些角色的所有台词必须使用该绑定音色（音高、质感、口音全程一致），禁止为已绑定角色另编声线或与他人互换；未绑定说话人按年龄性别配自然声线。\n\n`
      : "";
    // 环境音/声景不再由 A7 注入：用户定稿「声音那块只需要锚定人物说话音色就可以了，其他的场景音
    // 用 H3 提示词代替就可以了」。H3 提示词自带 overall_soundscape 字段（A10 逐段书写），
    // 这里只负责声线绑定，越权塞一份"声景方案"反而会和 A10 写的声音层次打架。
    // 期4：A6 转场设计——换场段注入转场硬约束（手法+衔接设计）。两张图已在 refs 中
    // （来源场景图 usage 标「转场来源场景」、本段场景参考标「场景参考」），此处只给剪辑指令。
    const transitionConstraint = !isActionMigratePrompt && transitionEntry && transitionEntry.description
      ? `Transition design (this segment opens a NEW scene「${transitionEntry.toScene}」from the previous scene「${transitionEntry.fromScene}」): technique =「${transitionEntry.technique}」; choreography =「${transitionEntry.description}」.${transitionFromInjected ? " The image labeled 转场来源场景 shows where we cut FROM; the image labeled 场景参考 shows the new space we cut INTO." : ""} Open this segment executing exactly that transition — do not hard-jump with no connective element, and do not carry the previous scene's furniture/lighting into the new space.\n\n转场硬约束（本段从上一场「${transitionEntry.fromScene}」进入新场景「${transitionEntry.toScene}」）：手法=「${transitionEntry.technique}」；衔接设计=「${transitionEntry.description}」。${transitionFromInjected ? "标注「转场来源场景」的图是切出的起点画面，标注「场景参考」的图是切入的新空间。" : ""}本段开头严格按该转场手法执行，禁止无衔接元素硬跳，禁止把上一场景的家具/光线带进新场景。\n\n`
      : "";

    // 动作迁移：把 R2V 提示词里的 {PIC_LIST} 占位符替换为实际 <Picture N> 枚举
    // （尾帧/起始帧占用 Picture 1，其余参考图从 2 开始，与 refs 数组顺序一致）
    if (isActionMigratePrompt) {
      const picStart = useRef ? 2 : 1;
      const picTags = refs
        .slice(useRef ? 1 : 0)
        .map((_, i) => `<Picture ${picStart + i}>`);
      const picList = picTags.length ? picTags.join(", ") : "the picture references";
      promptBody = promptBody.replace(/\{PIC_LIST\}/g, picList);
    }
    promptBody = promptBody.replace(/@图片\s*(\d+)/g, (match, index) => {
      const offset = useRef ? 1 : 0;
      return `<Picture ${Number(index) + offset}>`;
    });
    const logicalIds = [];
    if (useRef && refs[0]?.id) logicalIds.push(refs[0].id);
    for (const id of patchedSelectedIds) {
      if (id && !logicalIds.includes(id)) logicalIds.push(id);
    }
    for (const ref of refs) {
      if (ref.id && !logicalIds.includes(ref.id)) logicalIds.push(ref.id);
    }
    const finalIndexById = new Map(refs.map((ref, index) => [ref.id, index]));
    promptBody = promptBody.replace(/<Picture\s+(\d+)>/gi, (match, number) => {
      const logicalId = logicalIds[Number(number) - 1];
      if (!logicalId) return match;
      const finalIndex = finalIndexById.get(logicalId);
      if (finalIndex == null) return match;
      return `<Picture ${finalIndex + 1}>`;
    });
    promptBody = sanitizeReverseCowgirlTerms(promptBody, segment);
    const continuityHeader =
      useStart || useContinuation
        ? "For the target video, at 0.00 seconds into the target video, <Picture 1> (from [Shot 1]) is fully referenced.\n\n首帧参考：<Picture 1> 是本段 0.00 秒首帧，人物位置、朝向、接触关系与场景环境从它完全延续后向前发展；它不是结尾帧，结尾不得与它完全相同或近乎静止重复——人物动作、表演或运镜任一有发展即可（主角静止、仅运镜收尾允许）。\n\n"
        : "";
    // 有接续（尾帧 + 运动上下文/潜空间）时，提示词**不许描述开场姿态**：开场状态由条件输入
    // 直接续上，文字再描述一遍只会和画面参考打架、把模型带偏（此前甚至写过"已由系统锁定运动
    // 上下文自动延续"，等于告诉模型起始状态不用管）。这里只明确两点：延续 + 禁止另起姿势。
    // 不接续的段（换场/新场景起点）走的是另一条路：位置图 → 首帧 → 参考首帧跑。
    const videoContinuity =
      useContinuation && lastVideoPath && job.options.useRefVideo !== false
        ? "Video continuity: this segment continues the previous one seamlessly — the opening pose is already carried by the previous segment's ending frame and the motion context. Do NOT describe or re-invent the opening pose in the text; just develop the action from it. Do not mention <Video 1> or the previous segment in the text. The ending must not repeat the opening near-statically; camera-only development (orbit/push-in/pan around a static subject) is a valid ending. Identity, clothing and scene follow <Picture N>.\n\n本段无缝接续上一段：开场姿态由上一段尾帧与运动上下文直接续上，**提示词里不要描述、也不要重新发明开场姿态**，顺着它往下演即可；禁止出现“上一段”“<Video 1>”等跨段措辞。结尾不得与开头帧近乎静止重复；主角静止、以环绕/推近/摇移运镜收尾允许。人物身份、服装、场景以 <Picture N> 为准。\n\n"
        : "";
    // 位置关系图是**开场姿态的权威**：机位/景别可以自由取景，但人物的姿势、朝向、四肢摆放与
    // 接触关系必须照它来。此前这里写的是"它不是强制首帧——开场机位可自由取景"，模型把"自由"
    // 理解成连姿势也能重画：实测第 1 段位置关系图是平躺仰卧（原文"脊椎贴着台面"），
    // 视频 0 秒首帧却演成趴卧/侧伏、右臂搭在桌沿 —— 姿势被重新发明了。
    const positionHeader = positionAnchor
      ? "Position reference: <Picture 1> is THE authoritative spatial layout of this segment — who is where, in what pose, facing which direction, and the key furniture anchors around them. Read that layout from <Picture 1> and keep it fixed in every shot; do not re-invent placement. Character identity, clothing and appearance follow the character reference images. The opening camera may frame freely (shot size / angle), but the characters' POSE (supine / prone / on their side / sitting / standing), facing, limb placement and contact with furniture MUST match <Picture 1> exactly — never re-pose them.\n\n位置关系参考：<Picture 1> 是本段唯一权威空间布局：谁在哪、什么姿势、朝向哪里、周围参照物。每个镜头都遵守该布局，不得重新发明站位；人物身份与服装以角色参考图为准。开场机位与景别可自由取景，但**人物的姿势（仰卧／趴卧／侧躺／坐／站）、朝向、四肢摆放与接触关系必须与它完全一致，禁止改成别的姿势**（例如图上平躺仰卧、画面里却变成趴卧或侧躺）。图中空间关系必须全程保持。\n\n"
      : "";
    const relationAnchorHeader =
      relationAnchorRefIndexes.length
        ? `图片记忆（上一段传下的记忆图，组合起来才是本段的完整人物站位记忆）：\n${relationAnchorRefIndexes
            .map((refIndex, slot) => {
              const anchor = relationAnchorImages[slot];
              return `- <Picture ${
                refIndex + 1
              }>（${anchor?.memoryKind === "person" ? `单人物位置：${anchor.subjects?.join("、") || "该角色"}` : "全景关系"}）：${
                anchor?.memoryKind === "person"
                  ? `记录「${anchor.subjects?.join("、") || "该角色"}」上一段的最新位置——他站在哪、面向哪、与场景参照物的相对关系以此图为准；本段他持续在场时位置保持稳定，位置变化必须通过可见的移动/入场动作完成。`
                  : `记录本场景权威的全员站位（谁在哪、面向哪、相对方位），本段必须全程保持稳定；缺席后重新出场的人物经可见入场动作或蒙太奇过渡进入画面，禁止凭空瞬移进站位；若本段剧情根本性改变站位，变化必须通过可见过渡动作完成。`
              }`
            })
            .join("\n")}\n\n`
        : "";
    const gazeConstraint =
      "Gaze hard constraint: no character ever looks at the camera or into the lens. Every character's eyes lock onto a concrete in-scene target — the interaction partner's face, the ongoing action, the object being touched, or an off-screen sound source; when several characters share the frame they look at each other, listeners look at speakers. Characters never perform for the viewer.\n\n视线硬约束：禁止任何人物看向镜头或直视观众；每人的视线必须落在具体目标——互动对象的脸、正在发生的动作、被触碰的物体、事件方向或画外声源方向；多人同框时互相对看，倾听者看向说话者。人物永不对观众表演。\n\n";
    const allDialogueSources = [
      ...(Array.isArray(segment.dialogueLines) ? segment.dialogueLines : []),
      ...(Array.isArray(segment.shots) ? segment.shots.map((shot) => shot.dialogue) : []),
      ...extractDialogueLines(segment.storyText || ""),
    ].filter(Boolean);
    const detailList = Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails : [];
    const offLines = [
      ...new Set([
        ...allDialogueSources.filter((line) => String(line).startsWith("（画外音）")).map((line) => stripVoiceoverMark(line)),
        ...detailList.filter((item) => dialogueModeOf(item) === "off").map((item) => item.text),
      ]),
    ];
    const innerLines = [
      ...new Set([
        ...allDialogueSources.filter((line) => String(line).startsWith("（心声）")).map((line) => stripVoiceoverMark(line)),
        ...detailList.filter((item) => dialogueModeOf(item) === "inner").map((item) => item.text),
      ]),
    ];
    const uniqueVoiceoverLines = offLines;
    const voiceoverConstraint = uniqueVoiceoverLines.length
      ? `Voiceover hard constraint: ${uniqueVoiceoverLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} are voiceover lines — spoken off-screen, the speaker never appears in frame. Every visible character keeps the mouth CLOSED for the whole segment (no lip movement, no mouthing); they only REACT to the voice — expression changes, breath shifts, freezing, eyes turning toward the sound source. The lines still go into the <d> tag, but never attach any speaking action to an in-frame character.\n\n画外音硬约束：${uniqueVoiceoverLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} 是画外音——说话者不出画、无实体。画面中所有人物全程闭口、无任何口型动作，只表现“听到声音”的反应：表情变化、呼吸改变、僵住、视线转向声源方向。台词本体照常写进 <d> 标签，严禁把开口/张嘴/说话等动作安在画内人物身上。\n\n`
      : "";
    const innerConstraint = innerLines.length
      ? `Inner monologue hard constraint: ${innerLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} are INNER THOUGHTS (心声), not spoken aloud. The thinking character IS in frame but keeps the mouth fully closed and lips still for these lines — no mouthing, no whispering posture. Convey the psychology through eyes, micro-expressions, breath, gaze drift or small gestures only. The lines go into the <d> tag as inner voice; never write any mouth movement for them.\n\n心声硬约束：${innerLines.map((line) => `「${line.slice(0, 60)}」`).join("、")} 是人物内心活动（心声），不是说出口的话。思考者在画面内但全程闭口、嘴唇不动——不得出现口型、张嘴、耳语姿态。心理活动只通过眼神、微表情、呼吸、视线游移或小动作传达。台词本体作为内心声音写进 <d> 标签，严禁为其描写任何嘴部动作。\n\n`
      : "";
    const deliveryMap = extractDialogueDelivery(segment.storyText || "");
    const softDeliveryEntries = [];
    for (const [quote, terms] of deliveryMap) {
      if (uniqueVoiceoverLines.some((line) => line.includes(quote))) continue;
      if (innerLines.some((line) => line.includes(quote))) continue;
      const isSoft = terms.some((term) => !/放开音量/.test(term));
      if (isSoft) softDeliveryEntries.push({ quote, terms });
    }
    const deliveryConstraint = softDeliveryEntries.length
      ? `Dialogue delivery hard constraint: the delivery of specific lines below overrides any conflicting action description — the character's voice volume, vocal texture and mouth movement must follow the delivery annotation, NOT a generic "shout/yell" interpretation. Detailed_description must describe the matching physical delivery (small mouth opening for soft lines, tense throat, breathy voice); never write 张大幅度/放声/大声/吼 for these lines.\n\n台词演绎硬约束：以下台词的演绎方式优先级高于正文里任何冲突的动作描写——音量、嗓音质感、口型幅度必须按标注执行，禁止按“喊/吼”字面理解。detailed_description 必须写出匹配的身体演绎（轻台词=小口型开合、喉咙紧绷、气声），禁止给这些台词写张大幅度/放声/大声/吼。\n${softDeliveryEntries.map((item) => `「${item.quote.slice(0, 40)}」→ ${item.terms.join("；")}`).join("\n")}\n\n`
      : "";
    if (softDeliveryEntries.length) {
      const quotesForCleanup = softDeliveryEntries.map((item) => item.quote.slice(0, 12)).filter(Boolean);
      promptBody = promptBody.replace(
        /(喊出|喊道|吼出|嘶喊|叫出|喊)[^。\n]{0,10}(<d>[^<]{0,80}<\/d>)/g,
        (match, verb, tag) => {
          const quoted = quotesForCleanup.some((quote) => tag.includes(quote));
          return quoted ? `低声吐出${tag}` : match;
        },
      );
      const shoutPhrases = [
        [/嘴巴张大幅度/g, "嘴唇小幅度张开"],
        [/张大幅度/g, "小幅度"],
        [/放声/g, "低声"],
        [/嘶吼/g, "气声"],
        [/吼出/g, "吐出"],
      ];
      for (const [re, replacement] of shoutPhrases) {
        promptBody = promptBody.replace(re, (match, offset) => {
          const window = promptBody.slice(Math.max(0, offset - 60), offset + match.length);
          const nearSoftQuote = quotesForCleanup.some((quote) => window.includes(quote));
          return nearSoftQuote ? replacement : match;
        });
      }
    }
    // 角色重锚定：治尾帧链式续写的角色漂移。起始帧（<Picture 1>＝上一段尾帧）里的人物
    // 长相可能已逐段衰减，本约束强制「位置/姿态从起始帧继承，人物身份一律以角色参考图替换重画，
    // 不管是否漂移都按替换执行」。reanchor_whitemodel 变体额外把起始帧降级为纯结构/姿态骨架，
    // 丢弃其色彩纹理。仅在开启且本段有起始帧（refs[0] 为首帧，角色图编号≥2，不与 <Picture 1> 冲突）时生效。
    const reanchorMode = String(job.settings?.generation?.characterReanchor || "off");
    const characterReanchorConstraint = (() => {
      if (isActionMigratePrompt || reanchorMode === "off") return "";
      if (!useStart && !useContinuation) return "";
      const charRefs = [];
      refs.forEach((ref, index) => {
        const usage = String(ref.usage || "");
        if (usage.startsWith("角色参考")) {
          // 用途文案后面可能拼着画面事实（见 imageDescribe 的 withDescribeFacts）：按标记截断再认名，
          // 否则"角色名"会变成一整段说明，重锚定绑定文案就写错了人。
          const name = usage.replace(/^角色参考[：:]/, "").split(DESCRIBE_FACT_MARK)[0].trim();
          if (name) charRefs.push({ pic: index + 1, name });
        }
      });
      if (!charRefs.length) return "";
      const binding = charRefs.map((c) => `「${c.name}」＝<Picture ${c.pic}>`).join("、");
      const bindingZh = charRefs.map((c) => `「${c.name}」看 <Picture ${c.pic}>`).join("、");
      const whiteClause = reanchorMode === "reanchor_whitemodel"
        ? " Additionally treat <Picture 1> as a pure structural/pose scaffold: discard ALL its color, skin tone, hair, clothing, texture and lighting, and re-render every surface from the character and scene references.\n\n变体·结构骨架：进一步把 <Picture 1> 当作纯结构/姿态骨架——彻底丢弃它的色彩、肤色、发色、服装、纹理与光照，所有表面按角色图与场景图重新渲染。"
        : "";
      return `Character identity re-anchoring (HARD): ${binding}. <Picture 1> is the previous segment's ending frame; the faces, hair, skin tone and clothing of the people in it may have drifted. NEVER copy a person's identity or appearance from <Picture 1>. For every character on screen, redraw the face and identity strictly from that character's own reference picture above, REPLACING whatever appears in <Picture 1> — do this regardless of whether the drift is visible, always treat it as a replacement. Take from <Picture 1> ONLY who-stands-where, body orientation, pose and motion trend; take identity ONLY from the character reference. Keep each named character locked to its own reference; never merge or swap facial features, hair or outfits between characters.${whiteClause}\n\n角色身份重锚定（硬约束）：${bindingZh}。<Picture 1> 是上一段的尾帧，其中人物的脸、发色、肤色、服装可能已经漂移。绝不从 <Picture 1> 复制任何人物的身份或长相——画面里每个角色的长相一律以上方对应的角色参考图为准重新绘制，把 <Picture 1> 里的样子替换掉；不管它是否真的漂移，都按替换执行。从 <Picture 1> 只继承「谁站在哪、身体朝向、姿态与动作趋势」，身份只认角色参考图。每个具名角色锁定在自己的参考图上，绝不在角色之间混合或互换五官、发型、服装。${reanchorMode === "reanchor_whitemodel" ? "\n\n变体·结构骨架：进一步把 <Picture 1> 当作纯结构/姿态骨架——彻底丢弃它的色彩、肤色、发色、服装、纹理与光照，所有表面按角色图与场景图重新渲染。" : ""}\n\n`;
    })();
    const tailFrameConstraint =
      "Final frame hard constraint (judged by framing, not shot-scale labels): the last shot must show the main character(s) from the knees up or full-body in frame, AND at least one environment anchor (door, wall, furniture, prop, another character) recognizable at the edge or background. A face- or head-and-shoulders-dominant framing is forbidden as the ending; a push-in toward the face may only happen mid-segment and must pull back or cut away before the end. The final frame is the spatial anchor for the next segment's seamless continuation.\n\n尾帧构图硬约束（按构图判定，不看景别标签）：最后一个镜头必须同时满足——①主要人物膝盖以上或全身入画；②画面边缘或背景可辨识至少一个环境参照物（门/墙/家具/道具/另一人物）。面部或头肩占满画面的收尾构图违规；推向面部的运镜只能放段中，且结束前必须拉回或切出。尾帧是下一段无缝续接的空间锚点。\n\n";
    const spatialConstraint =
      "Spatial layout hard constraint: this segment has exactly ONE fixed spatial layout, established at 0.00 seconds. Character positions, body orientations and facings stay fixed throughout the segment; they change ONLY through visible transition actions shown in the shots. Direction words (left/right/deep/rear) must stay consistent across all shots — the same room direction never flips sides; on-screen left/right derives from the camera position.\n\n空间布局硬约束：本段只有一套固定布局，0.00 秒建立。人物位置、身体朝向与面向全程保持不变，只有写出可见过渡动作时才能改变。所有镜头的方位词（左/右/深处/后方）必须与固定布局一致——同一房间方向绝不在镜头间左右互换；画面左右由机位位置推导。\n\n";
    const dialogueDetailsForSpeaker = Array.isArray(segment.dialogueDetails) && segment.dialogueDetails.length
      ? segment.dialogueDetails
      : extractDialogueDetails(segment.storyText || "", collectCastNames(job.segments));
    const speakerEntries = dialogueDetailsForSpeaker
      .filter((item) => item && item.text && item.speaker && !item.voiceover)
      .slice(0, 10);
    const speakerConstraint = speakerEntries.length
      ? `Dialogue attribution constraint: ${speakerEntries.map((item) => `「${item.text.slice(0, 40)}」 is spoken by ${item.speaker}`).join("; ")}. Only the attributed speaker has lip movement for that line; every other character in frame keeps the mouth closed and reacts by listening/turning/expression. Never swap the attribution when writing the <d> tag.\n\n台词归属约束：${speakerEntries.map((item) => `「${item.text.slice(0, 40)}」由${item.speaker}说出`).join("；")}。每句台词只有归属的说话人有开口/口型动作，其余画内人物闭口并做出倾听/转头/表情反应；写 <d> 标签时归属不得弄错。\n\n`
      : "";
    // 动作迁移模式：只保留首帧锚定约束（尾帧→首帧衔接），去掉所有文戏向约束——
    // 动作、运镜、节奏全部由 <Video 1> 参考视频决定，文戏约束反而会与参考视频打架
    const anatomyConstraint =
      "Anatomy hard constraint: every visible person has exactly two arms and two legs, each limb clearly attached to one body and belonging to one person. In multi-person contact scenes (carrying, lifting, grappling, lying on a table), the total number of arms/legs on screen must equal 2 × the number of people; never render an extra third leg or an unattached floating limb. When one person stands between or behind two others, their legs must stay visually separate from everyone else's.\n\n解剖硬约束：画面中每个人物恰好两臂两腿，每条肢体明确连在一个人身上。多人接触（搀扶、抱起、缠斗、台面上躺人）时，画面中手臂/腿的总数必须等于人数×2，绝不出现第三条腿或无主的悬浮肢体；一人站在两人之间或身后时，其腿必须与其他人的腿在画面上可区分，不得与他人的腿粘连成三条。\n\n";
    const constraintPrefix = isActionMigratePrompt
      ? continuityHeader
      : `${continuityHeader}${positionHeader}${relationAnchorHeader}${videoContinuity}${transitionConstraint}${voiceBindingConstraint}${voiceoverConstraint}${innerConstraint}${deliveryConstraint}${speakerConstraint}${gazeConstraint}${characterReanchorConstraint}${tailFrameConstraint}${spatialConstraint}${anatomyConstraint}`;
    const finalPrompt = `${constraintPrefix}${promptBody}`.trim();
    // 保险丝：提示词若引用了超出参考图数量的 <Picture N>，立即大声失败而不是静默错位
    const pictureTags = finalPrompt.match(/<Picture\s+(\d+)>/gi) || [];
    for (const tag of pictureTags) {
      const n = Number(tag.replace(/\D/g, ""));
      if (!n || n > refs.length) {
        throw new Error(
          `提示词引用了 <Picture ${n}>，但本段只有 ${refs.length} 张参考图（含起始帧/尾帧），编号映射可能错位`,
        );
      }
    }
    return {
      finalPrompt,
      promptBody,
      constraintsLength: constraintPrefix.length,
      mode,
      refs,
      voiceAudios,
      contextLatentClipIndex: hasRefVideo ? lastSegmentIndex : null,
      refVideos:
        useContinuation && lastVideoPath && job.options.useRefVideo !== false
          ? [
              {
                source: "lastVideo",
                path: lastVideoPath,
                id: "last_video",
                label: "上一段视频",
                usage: "运动上下文接续：系统把上一段结尾画面和声音锁定为本段开头的运动状态，实现无缝接续",
                url: lastVideoFileUrl || null,
                durationSeconds: Number(segment.durationSeconds || job.options.defaultDuration || 10),
              },
            ]
          : [],
      startFrameRequired: useStart,
      continuityFrameUsed: useRef,
    };
  }
};
