// 期7：从 scenePrompt.js 原位拆出的子步骤（mixin 到原型，this 调用点零改动）。
// buildPromptResult：H3 提示词正文生成（动作迁移 / demo / LLM+校验重试三分支），逐字节搬运。
// assembleSceneRefs：参考图 refs 组装（预算 pushRef、场景/角色/道具/转场注入），逐字节搬运。
import path from "node:path";
import * as agent from "../agent.js";
import { demoScenePrompt } from "../demo.js";
import { chatJson, withLlmStream } from "../llm.js";
import { promptUser } from "../prompts.js";
// 期8方案二：A10 视频提示词师——H3 提示词 system 迁入 agents/videoPrompts.js（静态核心+按段模式尾部）
import { videoPromptSystem } from "../agents/videoPrompts.js";
import { STAGE_STATUS, setStageState } from "../pipeline/events.js";
import { UPLOADS_DIR } from "../settings.js";
import { pickCharacterImage } from "../text.js";
import { foreignCharacterName } from "./dialogue.js";
import { withBrief } from "./teamDialogue.js";
// 名字包含关系认名（「小女孩」↔「女孩」）与缺图清单共用一份实现，避免两端口径打架；
// 角色名额分配 / 首帧落位同样是"编号这件事"的唯一实现（见 assets.js 的同名函数注释）
import { chooseCharacterRefs, nameAppears, oneOffPropsForSegment, startFrameRefFirst } from "./assets.js";
import { isSceneDressing } from "./io.js";
import { withDescribeFacts } from "../imageDescribe.js";
import { checkPromptLogic, findMissingDialogue, findPoseContradictions, findStaticAppearanceIssues, meetsPromptMinimum, sanitizeStaticAppearance } from "./promptChecks.js";
import { checkTailDifferentiation } from "./tailFrame.js";

export const scenePromptGenerateMethods = {
  // 生成 result（mode/promptBody/imageOrder/voiceRefs）。ctx 字段见 scenePrompt.js 调用点。
  async buildPromptResult(ctx) {
    const {
      job, segment, previous, next, continuityMode, externalFeedback,
      useStart, useContinuation, useRef, hasRefVideo, freeCamera,
      imageList, imagesById, castNames, segmentCharacters, audioList,
      visionImages,
    } = ctx;
    let result;
    const isActionMigratePrompt =
      job.options.pipeline === "actionMigrate" || job.options.actionMigrate === true;
    if (isActionMigratePrompt && job.options.engine !== "demo") {
      // 动作迁移模式：不走 LLM，直接按 MiniMax H3 官方 R2V（参考生视频）六段式提示词规范构造。
      // 参考 https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/docs/VIDEO_PROMPT_WRITING_GUIDE_ref_en.md
      // {PIC_LIST} 占位符在 refs 组装完成后替换为实际的 <Picture N> 枚举。
      const orderedImages = [
        ...imageList.filter((image) => image.kind === "scene"),
        ...imageList.filter((image) => image.kind === "character"),
      ];
      result = {
        mode: "动作迁移",
        promptBody: `subject_definitions:
<Subject 1> is the performer in the target video, whose appearance, outfit and identity come from {PIC_LIST}, and whose actions, performance, body motion and blocking come from the performer in <Video 1>.
<Video 1> is the original reference clip for this segment; it defines the action choreography, camera movement, cutting rhythm, timing and composition of the target video.
<Audio 1> is the synchronized audio track of <Video 1> and is reused in the target video.

summary:
[reference generation + audio reuse] The target video re-performs <Video 1> with the character appearance from the picture references: the same actions at the same timestamps, the same camera work and cuts, and the original audio track kept in sync.

retention_analysis:
<Subject 1> (appears throughout): attribute_transfer - the appearance of the picture references is transferred onto the performer's body in <Video 1>, replacing the original performer's identity while keeping the full action.
<Video 1> (action, camera and pacing structure): fully_preserved - the target video reproduces every action, camera move and cut of <Video 1> at the same timestamps; nothing is added, removed or reordered.
<Audio 1>: fully_copy - <Audio 1> is reused as the target video's complete final audio track.

detailed_description:
[Shot 1] The target video plays through the full content of <Video 1> in lockstep: the same action beats, the same gestures, the same camera moves and the same cut points at the same times, with the performer's appearance replaced by <Subject 1>. Every movement, step and expression timing matches <Video 1> exactly.

overall_soundscape:
The complete original audio of <Audio 1> — dialogue, ambient sound and effects — plays in sync with the visuals.

non_diegetic_music:
The background music of <Audio 1> is kept exactly as in the original reference.`,
        imageOrder: orderedImages.map((image) => ({
          id: image.id,
          usage: `${image.label || "参考图"}提供角色/场景外观，动作与运镜以 <Video 1> 为准`,
        })),
        voiceRefs: [],
      };
    } else if (job.options.engine === "demo") {
      result = demoScenePrompt({
        segment,
        imageList,
        continuityMode: useStart ? "start" : useContinuation ? "continuation" : null,
        useRef,
      });
    } else {
      // 期8方案二：A10 视频提示词师阶段状态——渲染循环逐段调用，首次进入标 running，
      // 每段完成累加 segmentsDone。
      // 注意：不能只在"阶段已声明"时才标状态——高清直出（hqFrom）等路径不会走 runPrepStages 的
      // ensureStageState，videoPrompts 缺失时就会"流在推、卡片却显示待运行"。_markStage 会自动补声明。
      const stageBefore = job.pipeline?.stages?.videoPrompts;
      if (stageBefore?.status !== STAGE_STATUS.running) {
        this._markStage(job, "videoPrompts", STAGE_STATUS.running, {
          startedAt: stageBefore?.startedAt || new Date().toISOString(),
          title: "A10 视频提示词师",
        });
      }
      const markPromptDone = () => {
        if (!job.pipeline?.stages?.videoPrompts) return;
        const done = (Number(job.pipeline.stages.videoPrompts.segmentsDone) || 0) + 1;
        setStageState(job, "videoPrompts", { segmentsDone: done });
      };
      // A10 逐段提示词生成的实时输出：本段内所有 LLM 调用（正文生成/逻辑自检/尾帧差异化）
      // 的「正文/思考」增量都推给前端——DAG 点开 A10 节点就能看到模型正在写什么、想什么。
      const promptStreamCtx = this._streamCtx(job, "videoPrompts", "A10 视频提示词师");
      const withPromptStream = (task) => withLlmStream(promptStreamCtx, task);
      const makeResultOnce = async (feedback) => {
        const system = await videoPromptSystem({ continuityMode, freeCamera, hasRefVideo, hasAudioAssets: audioList.length > 0 });
        // 风格圣经/场景锚定放 user（缓存铁律：system 静态，动态素材在 user 尾部）
        const bible = job.registries?.visualBible || null;
        const sceneName = String(segment.scene || "").trim();
        const sceneAnchor = (job.registries?.sceneRegistry?.scenes || [])
          .find((s) => String(s.name || "").trim() === sceneName)?.visualAnchor || "";
        // 声线描述（角色注册表 + A7 声线描述表合并，A7 优先）：逐段注入，保证全片声音一致
        const voiceDescriptions = {
          ...Object.fromEntries(
            (job.registries?.characterRegistry?.characters || [])
              .map((c) => [String(c?.name || "").trim(), String(c?.voiceDescription || "").trim()])
              .filter(([name, desc]) => name && desc),
          ),
          ...(job.registries?.soundRegistry?.voiceDescriptions || {}),
        };
        // 角色身份设定（身高/年龄/体型）：A10 的规则 11 要求把身高写进 subject_definitions，
        // 但此前 payload 里**根本没有身高字段** —— 规则提了、料没给，模型只能不写。
        // 实测（2026-09-15）：视频提示词里"身高"出现 0 次，于是 160cm 的主角画得比卷帘门还高。
        // 这里按本段出场角色从角色注册表（权威）取身高年龄体型，没有的用 cast 兜底。
        const identityNames = [
          ...(Array.isArray(segment.characters) ? segment.characters : []),
          ...(Array.isArray(segment.dialogueDetails) ? segment.dialogueDetails.map((d) => d?.speaker) : []),
        ]
          .map((name) => String(name || "").trim())
          .filter(Boolean);
        const identityLines = [];
        const identitySeen = new Set();
        for (const name of identityNames) {
          if (identitySeen.has(name)) continue;
          const entry =
            (job.registries?.characterRegistry?.characters || []).find(
              (c) => String(c?.name || "").trim() === name || nameAppears(name, [String(c?.name || "").trim()]),
            ) || (job.cast || []).find((c) => String(c?.name || "").trim() === name);
          if (!entry || entry.voiceOnly) continue;
          identitySeen.add(name);
          const details = [
            entry.height && !/^无/.test(String(entry.height)) ? `身高 ${entry.height}` : "",
            entry.age && !/^无/.test(String(entry.age)) ? `年龄 ${entry.age}` : "",
            entry.build || "",
          ].filter(Boolean);
          identityLines.push(`- ${name}：${details.length ? details.join("，") : "（注册表没有身高/年龄数据，不要编造）"}`);
        }
        const characterIdentityText = identityLines.length ? identityLines.join("\n") : "";
        // 场景空间尺度：从场景卡取 space（面积/格局/出入口，含层高与门窗家具尺度）——
        // 没有尺度参照，模型就没人知道门有多高，"人比门高"这类比例错误无从避免。
        const sceneCard = (job.registries?.sceneRegistry?.scenes || []).find(
          (s) => String(s.name || "").trim() === sceneName,
        );
        const sceneSpaceText = [String(sceneCard?.space || "").trim(), sceneAnchor].filter(Boolean).join("\n");
        // 本段一次性道具（只在本段出现、没有单品图）：A10 必须用自然语言把外形写清让视频模型现场生成，
        // 且提示词里禁止为它们写 <Picture N>（根本没有图，编号只能是编造的）。
        // 外观锚点来自 A3 道具卡（注册表 appearanceAnchor）；没有锚点就留空让模型按原文描述，绝不编造。
        const oneOffPropsText = oneOffPropsForSegment(job, segment)
          .map(
            (item) =>
              `- ${item.name}：${item.appearance || "（道具卡无外观锚点，按本段原文描述，不得编造）"}${item.state ? `；本段状态：${item.state}（同一件道具的另一个状态：颜色/材质/尺寸与基准一致，只演状态差异）` : ""}${item.placement ? `；本段出现的位置/状态：${item.placement}` : ""}`,
          )
          .join("\n");
        const baseUser = promptUser({
          segment,
          imageList,
          audioList,
          characterIdentityText,
          sceneSpaceText,
          oneOffPropsText,
          continuityMode,
          previousSummary: previous?.nextStateSummary || previous?.summary || "",
          nextSummary: next?.nextStateSummary || next?.summary || "",
          freeCamera,
          styleBible: bible,
          sceneAnchor,
          voiceDescriptions,
          globalNotesOverride: agent.effectiveNotes(job, segment.globalNotes || job.notes, {
            segmentIndex: job?.currentSegmentIndex ?? null,
          }),
          refVideoText: hasRefVideo
            ? "本段视频无缝接续上一段：系统已把上一段结尾的真实画面和声音作为运动上下文锁定，本段开头的人物站位、朝向、接触关系和动作趋势会自动延续上一段结尾，不需要也不会引用 <Video 1>。提示词正文禁止出现“上一段”“上一段尾帧”“<Video 1>”等跨段措辞；本段只需专注描写从上一段结尾状态出发的新动作发展，身份、服装、场景一律以 <Picture N> 为准。本段结尾不能与开头帧完全相同或近乎静止地重复（画面必须有可感知的发展：人物动作、表演或镜头运动任一即可）；主角保持静止、仅靠环绕/推近/摇移等运镜推进并收尾的镜头是允许的。"
            : "",
        });
        const segIdx = Array.isArray(job.segments) ? job.segments.indexOf(segment) : -1;
        const user = [
          baseUser,
          externalFeedback,
          feedback,
          // A10 直连 chatJson（没走 runAgent）：身份与对照表 + 与本段相关的最近对话（含打回原话）。
          // 带 refs.segment 让"与本段相关的对话"优先浮上来，不要塞全量叙述。
          await withBrief(job, "A10", "", {
            stage: "videoPrompts",
            refs: { segment: segIdx >= 0 ? segIdx : undefined },
          }),
        ]
          .filter(Boolean)
          .join("\n\n");
        return withPromptStream(() =>
          chatJson({
            system,
            user,
            settings: job.settings,
            images: visionImages,
            signal: job.controller?.signal,
          }),
        );
      };
      // 模型偶尔会返回空正文（输出被截断/只吐了 reasoning），直接抛错会让整段任务失败；
      // 这里对「没有提示词正文」自动重试最多 3 次，仍为空才报错。
      const makeResult = async (feedback) => {
        let out = await makeResultOnce(feedback);
        for (let attempt = 1; attempt <= 3 && !String(out?.promptBody || "").trim(); attempt += 1) {
          if (typeof job.addEvent === "function") {
            this.addEvent(
              job,
              "warning",
              `「${segment.title || "片段"}」模型没有返回提示词正文，正在重试（第 ${attempt} 次）…`,
            );
          }
          out = await makeResultOnce(
            "上一次你的输出缺少提示词正文（promptBody 为空）。请重新完整输出 H3 提示词，必须包含 detailed_description 等正文内容。",
          );
        }
        return out;
      };
      const allowClothingChange =
        /脱下|脱掉|褪去|换下|解开\s*(外套|衣服|上衣|夹克|裙子|裤子)|服装状态变化/.test(
          segment.storyText || "",
        ) ||
        /服装状态变化/.test(segment.globalNotes || "");
      // 打回重写**必须带原始上下文**（用户 2026-09-15 定稿）：把上一版完整输出连同问题一起回传，
      // 并明确"只改被点出的问题、其余逐字保留"。此前只给一句问题描述就让它"重新输出完整提示词"，
      // 等于每轮从零抽卡——没问题的镜头结构、台词、走位都跟着一起变（用户原话：
      // 「不合格的那版提示词如果不带，那不是每次都要抽卡了？他起码要知道怎么改吧，没有问题的地方保留啊」）。
      const reviseFeedback = (issues, prev) =>
        [
          prev ? `上一版你的完整输出（JSON，被本次质检打回）：\n${JSON.stringify(prev)}` : "",
          `质检意见：${issues}`,
          "修改要求：**只改被点出的问题**，其余内容（镜头结构、时间码、台词原文、人物走位、机位、运镜、光线、声音、mode、imageOrder、voiceRefs）与上一版逐字保持一致，不要重写没问题的部分；仍按规定格式输出**完整**的 H3 提示词 JSON。",
        ]
          .filter(Boolean)
          .join("\n\n");
      result = await makeResult("");
      const runAdvancedPromptChecks = job.options.pipeline !== "minimal";
      if (runAdvancedPromptChecks) {
      let appearanceIssues = findStaticAppearanceIssues(result.promptBody, allowClothingChange);
      for (let attempt = 1; attempt <= 3 && appearanceIssues.length; attempt += 1) {
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词包含静态外观描述（${appearanceIssues.join("、")}），正在重新生成（第 ${attempt} 次）…`,
          );
        }
        result = await makeResult(
          reviseFeedback(
            `H3 提示词出现了静态外观描述：${appearanceIssues.join("、")}。已有参考图的角色在六个字段中禁止逐项列出服装、发型、裸露或身材，只能写“保持 <Picture N> 中的服装与造型/裸露状态”。`,
            result,
          ),
        );
        appearanceIssues = findStaticAppearanceIssues(result.promptBody, allowClothingChange);
      }
      if (appearanceIssues.length) {
        result = {
          ...result,
          promptBody: sanitizeStaticAppearance(result.promptBody),
        };
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词仍包含静态外观描述（${appearanceIssues.join("、")}），已自动清理 subject_definitions/retention_analysis`,
          );
        }
      }
      let poseIssues = findPoseContradictions(result.promptBody, segment);
      for (let attempt = 1; attempt <= 2 && poseIssues.length; attempt += 1) {
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词存在姿势语义矛盾（${poseIssues.join("；")}），正在重新生成（第 ${attempt} 次）…`,
          );
        }
        result = await makeResult(
          reviseFeedback(
            `提示词存在姿势语义矛盾：${poseIssues.join("；")}。请保持原文/起始帧的逆骑乘位和人物相对朝向，不要因切换机位改变姿势；若姿势确实改变，必须写清翻身/换位动作。`,
            result,
          ),
        );
        poseIssues = findPoseContradictions(result.promptBody, segment);
      }
      if (poseIssues.length) {
        throw new Error(`H3 提示词仍存在姿势语义矛盾：${poseIssues.join("；")}`);
      }
      let missingDialogue = findMissingDialogue(result.promptBody, segment);
      for (let attempt = 1; attempt <= 2 && missingDialogue.length; attempt += 1) {
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词缺少台词（${missingDialogue.join(" / ")}），正在重新生成（第 ${attempt} 次）…`,
          );
        }
        result = await makeResult(
          reviseFeedback(
            `本段有以下台词必须逐字写入 detailed_description 的 <d>[语言] 原文</d> 中，不允许省略、改写或换成语气词：${missingDialogue.join("；")}。`,
            result,
          ),
        );
        missingDialogue = findMissingDialogue(result.promptBody, segment);
      }
      if (missingDialogue.length) {
        const dialogueFallback = missingDialogue
          .map((line) => `<d>[中文] ${line}</d>`)
          .join("\n");
        result = {
          ...result,
          promptBody: `${result.promptBody}\n\n补充台词（必须出现在视频中）：\n${dialogueFallback}`,
        };
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `H3 提示词仍缺少台词（${missingDialogue.join("；")}），已自动补入 <d> 台词`,
          );
        }
      }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        if (meetsPromptMinimum(String(result.promptBody || ""))) break;
        if (typeof job.addEvent === "function") {
          this.addEvent(job, "warning", `H3 提示词不足 500 字，正在重新生成详细版（第 ${attempt} 次）…`);
        }
        result = await makeResult(
          reviseFeedback(
            "上一版 H3 提示词太短。去掉空白后必须不少于 500 字（中文）、英文不少于 300 词：完整描写导演意图、场景、人物站位、动作、机位、运镜、光线和声音，不要用短句概括。",
            result,
          ),
        );
      }
      if (!meetsPromptMinimum(String(result.promptBody || ""))) {
        throw new Error("H3 提示词连续多次不足 500 字，请检查模型输出或调大最大输出 Token");
      }
      try {
        const checked = await withPromptStream(() =>
          checkPromptLogic({
            job,
            segment,
            promptBody: String(result.promptBody || "").trim(),
            settings: job.settings,
            visionImages,
            continuityMode,
            previousStateSummary: previous?.nextStateSummary || previous?.summary || "",
            freeCamera,
            signal: job.controller?.signal,
          }),
        );
        if (!checked.ok && checked.issues) {
          if (typeof job.addEvent === "function") {
            this.addEvent(job, "warning", `逻辑自检发现问题，正在重新生成：${checked.issues}`);
          }
          result = await makeResult(
            `逻辑自检发现以下问题：${checked.issues}。请根据人物站位和起始帧状态修正人物朝向、位置和接触关系，重新输出完整 H3 提示词。`,
          );
          if (!meetsPromptMinimum(String(result.promptBody || ""))) {
            throw new Error("逻辑修正后的 H3 提示词仍不足 500 字");
          }
        }
      } catch {
        // Keep the original prompt if the logic check itself fails.
      }
      }
      if (previous?.tailFramePrediction) {
        try {
          const tailDiff = await withPromptStream(() =>
            checkTailDifferentiation({
              previousTail: previous.tailFramePrediction,
              promptBody: String(result.promptBody || ""),
              settings: job.settings,
              signal: job.controller?.signal,
            }),
          );
          if (!tailDiff.ok && tailDiff.issues) {
            if (typeof job.addEvent === "function") {
              this.addEvent(
                job,
                "warning",
                `片段「${segment.title}」结尾与上一段尾帧过于相似，正在重新生成：${tailDiff.issues}`,
              );
            }
            result = await makeResult(
              `当前 detailed_description 的结尾与上一段尾帧过于相似：${tailDiff.issues}。请改变结尾机位、景别、人物姿态、视线关系或构图，确保结尾画面与上一段尾帧明显不同，再输出完整 H3 提示词。`,
            );
            if (!meetsPromptMinimum(String(result.promptBody || ""))) {
              throw new Error("尾帧差异化重试后的 H3 提示词仍不足 500 字");
            }
          }
        } catch {
          // Keep the prompt if the differentiation check itself fails.
        }
      }
      for (let attempt = 1; attempt <= 2; attempt += 1) {
        const orderIds = (Array.isArray(result.imageOrder) ? result.imageOrder : [])
          .map((item) => String(item?.id || item?.imageId || ""))
          .filter(Boolean);
        const uniqueOrderIds = [...new Set(orderIds)];
        const bodyText = String(result.promptBody || "");
        const pictureNums = [...bodyText.matchAll(/<Picture\s+(\d+)>/gi)].map((m) => Number(m[1]));
        const maxPicture = pictureNums.length ? Math.max(...pictureNums) : 0;
        const expectedPictures = (useRef ? 1 : 0) + uniqueOrderIds.length;
        const knownIds = new Set(imageList.map((image) => String(image.id)));
        const invalidIds = uniqueOrderIds.filter((id) => !knownIds.has(id));
        const foreignPicks = [...new Set(
          uniqueOrderIds
            .map((id) => foreignCharacterName(imagesById.get(id), castNames, segmentCharacters))
            .filter(Boolean),
        )];
        // 图片记忆：每段最多引用 1 张全景锚点（上一段选出的记忆图）
        const anchorPicks = uniqueOrderIds.filter(
          (id) => imagesById.get(id)?.kind === "relationAnchor",
        );
        if (
          maxPicture <= expectedPictures &&
          !invalidIds.length &&
          !foreignPicks.length &&
          anchorPicks.length <= 1
        ) break;
        const issues = [];
        if (anchorPicks.length > 1) {
          issues.push(
            `imageOrder 同时引用了 ${anchorPicks.length} 张全景人物关系记忆图（图片记忆锚点），每段最多只能引用 1 张，只能保留最新的一张`,
          );
        }
        if (maxPicture > expectedPictures) {
          issues.push(
            `正文引用了 <Picture ${maxPicture}>，但你的 imageOrder 只有 ${uniqueOrderIds.length} 张普通参考图${useRef ? "（起始帧固定为 <Picture 1>，不计入 imageOrder）" : ""}，最多只能编号到 <Picture ${expectedPictures}>`,
          );
        }
        if (invalidIds.length) {
          issues.push(`imageOrder 中的 id 不在可用参考图列表里：${invalidIds.join("、")}`);
        }
        if (foreignPicks.length) {
          issues.push(
            `imageOrder 选用了未出场人物的参考图（${foreignPicks.join("、")} 的图片）。本段出场人物：${segmentCharacters.join("、") || "（未识别）"}，角色参考图只能来自出场人物`,
          );
        }
        if (typeof job.addEvent === "function") {
          this.addEvent(
            job,
            "warning",
            `「${segment.title || "片段"}」H3 提示词参考图校验未通过，正在重新生成（第 ${attempt} 次）：${issues.join("；")}`,
          );
        }
        result = await makeResult(
          `你上一次的输出存在参考图问题：${issues.join("；")}。请修正后重新输出完整 H3 提示词：imageOrder 必须逐一列出正文中实际引用的每张普通参考图（起始帧不计入），或删掉正文中多余的 <Picture N> 引用，保证编号连续且不超出 imageOrder 数量加${useRef ? "起始帧" : ""}${useRef ? "（1 张）" : ""}的总数；imageOrder 的 id 必须来自输入的可用参考图列表${segmentCharacters.length ? `；本段出场人物是 ${segmentCharacters.join("、")}，禁止选用其他人物（如 ${foreignPicks.join("、")}）的角色参考图，正文中也不得出现未出场人物` : ""}。`,
        );
      }
      markPromptDone();
    }
    return result;
  },
  // 组装 refs 数组与转场/声音注册表对齐所需的派生值。
  async assembleSceneRefs(ctx) {
    const {
      job, segment, useRef, useStart, useContinuation,
      lastFramePath, lastFrameFileUrl,
      positionAnchor, sceneAnchor, sceneAnchorSceneName, relationAnchorImages,
      imageList, imagesById, patchedSelectedIds, usageMap, audioList,
    } = ctx;
    // 图片记忆图按张数占参考图预算：保证组合记忆（全景+单人）不被角色/场景图挤掉
    const maxImages = Math.max(
      1,
      Number(job.options.maxRefImages || 9) - (useRef ? 1 : 0) + relationAnchorImages.length,
    );
    const refs = [];
    if (useStart) {
      refs.push({
        source: "startFrame",
        path: job.initialStartFramePath,
        id: "start_frame",
        label: "第一段起始帧",
        usage: "作为第一段 0.00 秒的首帧完全参考，画面从这里开始向前发展；不是本段结尾帧",
        url: job.initialStartFrameUrl || null,
      });
    } else if (useContinuation) {
      refs.push({
        source: "lastFrame",
        path: lastFramePath,
        id: "last_frame",
        label: "本段起始帧",
        usage: "作为本段起始帧参考：人物位置、朝向和动作趋势从它连续延续，不是本段结尾帧；本段结尾不能与它完全相同或近乎静止地重复，运镜推进的收尾允许",
        url: lastFrameFileUrl || null,
      });
    }
    const audioById = new Map(audioList.map((asset) => [asset.id, asset]));
    const pushedIds = new Set(refs.map((ref) => ref.id));
    const pushRef = (image, usage) => {
      if (!image || pushedIds.has(image.id) || refs.length >= maxImages) return;
      if (image.kind === "startFrame" || image.kind === "lastFrame") return;
      pushedIds.add(image.id);
      refs.push({
        source: "upload",
        path: path.join(UPLOADS_DIR, image.filename),
        id: image.id,
        label: image.label,
        // 参考图的用途说明里拼上这张图的**画面事实**（P-1 图片说明扫描产出，见 imageDescribe.js）：
        // 用途文案要说清"这张图是什么样"，下游（角色重锚定的具名绑定、客户端逐图展示）才对齐得上穿着与道具。
        usage: withDescribeFacts(image, usage || `${image.label || "参考图"}作为视觉参考`),
        url: image.url,
      });
    };
    if (positionAnchor) {
      pushRef(
        positionAnchor,
        `人物位置关系参考：${positionAnchor.label || "位置关系图"}交代开场人物站位、朝向与空间布局，人物身份与外观以角色参考图为准`,
      );
    }
    if (sceneAnchor) {
      pushRef(
        sceneAnchor,
        `人物位置关系参考：${sceneAnchor.label || "位置关系图"}交代本段所在场景「${sceneAnchorSceneName}」的人物站位、朝向与空间布局，人物身份与外观以角色参考图为准`,
      );
    }
    // 图片记忆：逐张注入记忆库（全景关系图 + 单人物位置图），记录各张记忆的语义角色
    let relationAnchorRefIndexes = [];
    for (const anchorImage of relationAnchorImages) {
      pushRef(
        anchorImage,
        anchorImage.memoryKind === "person"
          ? `单人物位置记忆（上一段图片记忆）：本段「${anchorImage.subjects?.join("、") || "该角色"}」的最新位置（站在哪、面向哪）以此图为准并保持，人物身份与外观以角色参考图为准`
          : `全景人物关系记忆（上一段图片记忆）：本段人物站位、朝向、相对方位以此图为准并全程保持，人物身份与外观以角色参考图为准`,
      );
      if (refs.length && refs[refs.length - 1].id === anchorImage.id) {
        relationAnchorRefIndexes.push(refs.length - 1);
      }
    }
    const sceneImages = imageList.filter((image) => image.kind === "scene");
    const sceneText = String(segment.scene || "").toLowerCase();
    const requiredScene =
      sceneImages.find((image) => {
        const label = String(image.label || "").toLowerCase();
        return (
          (label && sceneText.includes(label)) ||
          (label && label.includes(sceneText)) ||
          (sceneText.includes("客厅") && label.includes("客厅"))
        );
      }) || sceneImages[0];
    // 段清单里已推导好的场景图（本段经过的每个地点各一张，见 assets.js 的 resolveSegmentImageRefs）
    // **先占名额**：环境段里场景图就是画面主体，必须排在角色/道具之前，而且编号要按段清单的
    // 地点顺序（起幅地点第一张）。此前这些图随 patchedSelectedIds 排在最后，预算一变紧就被
    // pushRef 静默裁掉（用户 2026-09-18 报障：跨 4 个地点的环境段，「下环西区全景（屋顶/旧厂区）
    // 上空」那张没挂上，画面里没有它的环境参考）。
    // 单地点段不受影响：起幅那张与下面的 requiredScene 是同一张，靠同 id 去重。
    const plannedSceneIds = (Array.isArray(segment.imageIds) ? segment.imageIds : [])
      .map((id) => String(id ?? "").trim())
      .filter((id) => imagesById.get(id)?.kind === "scene");
    for (const id of plannedSceneIds) pushRef(imagesById.get(id), usageMap[id]);
    // 清单里没有本段场景图时（清单还没重推的老数据）才靠这里按名字兜底补一张
    pushRef(requiredScene, `场景参考：${segment.scene || requiredScene?.label || "当前场景"}`);
    // 段序号（0 起）：注册表类注入（转场/声线绑定/声音方案）统一按它对齐
    const segIdxForSound = (job.segments || []).findIndex((s) => s && s.id === segment.id);
    // 期4：A6 转场设计——换场段注入「两张图」：to 场景图即本段场景参考（上方 requiredScene），
    // from 场景图在此额外注入，供 H3 演「从上一场画面衔接到本场」的转场手法。
    const transitionEntry = segIdxForSound >= 0
      ? (job.registries?.transitionRegistry?.transitions || []).find(
          (t) => Number(t.segmentIndex) === segIdxForSound,
        )
      : null;
    let transitionFromInjected = false;
    if (transitionEntry?.fromImageId) {
      const fromImage = imageList.find((img) => img.id === transitionEntry.fromImageId);
      if (fromImage) {
        pushRef(fromImage, `转场来源场景（上一场「${transitionEntry.fromScene}」）：本段开头按转场设计从该画面衔接进入本场景「${transitionEntry.toScene}」，人物不携带上一场景的空间特征`);
        transitionFromInjected = refs.some((r) => r.id === fromImage.id);
      }
    }
    const characterImages = imageList.filter((image) => image.kind === "character");
    // 本段挂哪些角色参考图：分段的 characters **常常漏列配角**（A8 把一场戏概括成"三个安保"，
    // 而 A13 却在尾帧预描写里写明"磨刀人甲在身后右侧背景直身站立"）→ 漏挂的后果是这个角色
    // 完全由模型自由发挥、长相与角色设定图毫无关系（实测第 2 段：画面里有磨刀人甲，
    // 却只挂了宗馨薇的参考图）。所以再扫一遍本段的正文/镜头/结尾描述，
    // 把角色注册表里被点名的人一并挂上参考图。
    const segTextForChars = [
      segment.storyText,
      segment.summary,
      segment.tailFramePrediction,
      (segment.shots || []).map((shot) => `${shot.description || ""} ${shot.action || ""} ${shot.prompt || ""}`).join(" "),
      (segment.dialogueLines || []).join(" "),
    ]
      .filter(Boolean)
      .join(" ");
    const charNames = (Array.isArray(segment.characters) ? segment.characters : [])
      .map((name) => String(name || "").trim())
      .filter(Boolean);
    for (const entry of job.registries?.characterRegistry?.characters || []) {
      const name = String(entry?.name || "").trim();
      if (!name || entry.voiceOnly) continue;
      if (!segTextForChars.includes(name)) continue;
      if (nameAppears(name, charNames)) continue;
      charNames.push(name);
    }
    // 角色图按「有台词 ＞ 画面主体 ＞ 其他」发名额（用户 2026-09-15 定稿）：预算不够时先丢最不重要的，
    // 并把丢掉的角色报出来——说话的人挂不上就是"长相不像＋口型对不上"，只在名单里有名字的人被挤掉
    // 还能由首帧/位置图承载站位。预算上限（maxRefImages）与裁剪位置不变，只是把顺序排成优先级。
    const { kept: keptCharNames, dropped: droppedCharNames } = chooseCharacterRefs({
      names: charNames,
      segment,
      // 还剩几张名额：refs 里已经有首帧/位置图/场景图/转场来源图，maxImages 是总预算
      slots: Math.max(0, maxImages - refs.length),
      hasImage: (name) =>
        Boolean(pickCharacterImage(characterImages, name, `${segment.storyText || ""} ${segment.globalNotes || ""}`)),
    });
    for (const name of keptCharNames) {
      const character = pickCharacterImage(
        characterImages,
        name,
        `${segment.storyText || ""} ${segment.globalNotes || ""}`,
      );
      if (character) {
        pushRef(character, `角色参考：${name}`);
      }
    }
    if (droppedCharNames.length) {
      this.addEvent(
        job,
        "warning",
        `「${segment.title || "片段"}」参考图名额不足，本段有 ${droppedCharNames.length} 个角色的参考图没挂上：${droppedCharNames.join("、")}（已按「有台词 ＞ 画面主体 ＞ 其他」把最重要的排前面，预算上限不变）——他们若物理在场，由首帧/位置图承载站位`,
      );
    }
    // 第三期 3.2：本段文本（画面+台词）命中的道具图注入参考。
    // 名额优先级：角色 > 场景 > 道具（pushRef 受 maxImages 预算限制，道具最后注入自然让位）。
    {
      const propImages = imageList.filter((image) => image.kind === "prop");
      if (propImages.length) {
        const segText = `${segment.storyText || ""} ${segment.summary || ""} ${(segment.dialogueLines || []).join(" ")}`;
        for (const image of propImages) {
          const propName = String(image.label || "").trim();
          if (!propName || !segText.includes(propName)) continue;
          // 场景固定陈设（价目牌/废铁架…）的单品图一律不注入：它是白底物件，贴进真实画面就是"白底价目牌
          // 浮在场景里"（用户 2026-09-15 实测）；陈设由场景图承载，已有图（历史数据）也不该再当参考
          if (isSceneDressing(propName)) continue;
          pushRef(image, `道具参考：${propName}（本段出现的道具，形状、颜色、材质以此图为准，全程保持一致）`);
        }
      }
    }
    for (const id of patchedSelectedIds) {
      pushRef(imagesById.get(id), usageMap[id]);
    }
    // 名额真不够时，**不许静默裁剪**：段清单里没挤进 refs 的参考图逐条报出来（场景图已在上面优先占位，
    // 被挤掉的通常是道具图/过渡图；角色图另有专门的名额 warning，见 chooseCharacterRefs 那段）。
    // 为什么非要报：用户是从成片里发现"环境没体现"才知道参考图被吞掉的，日志里当时一片干净。
    const plannedIds = (Array.isArray(segment.imageIds) ? segment.imageIds : [])
      .map((id) => String(id ?? "").trim())
      .filter(Boolean);
    const droppedPlanIds = plannedIds.filter((id) => !refs.some((ref) => ref.id === id));
    if (droppedPlanIds.length) {
      this.addEvent(
        job,
        "warning",
        `「${segment.title || "片段"}」参考图名额不足（本段上限 ${maxImages} 张），清单里有 ${droppedPlanIds.length} 张没挂上：`
        + `${droppedPlanIds.map((id) => usageMap[id] || imagesById.get(id)?.label || id).join("、")}`
        + `——场景图已优先占名额，被挤掉的是排在后面的这几张；可在设置里调高参考图预算（generation.maxRefImages）`,
      );
    }
    if (!refs.length) {
      const fallbackImages = imageList.filter(
        (image) => image.kind !== "startFrame" && image.kind !== "lastFrame",
      );
      if (!fallbackImages.length) {
        if (job.options.engine === "demo") {
          refs.push({
            source: "placeholder",
            path: null,
            id: "no_reference",
            label: "无参考图",
            usage: "根据文字描述建立全新画面",
            url: null,
          });
        } else {
          throw new Error("至少需要一张参考图，请先上传图片节点");
        }
      } else {
        for (const image of fallbackImages) {
          pushRef(image, `${image.label || "参考图"}作为视觉参考`);
        }
      }
    }
    // 编号定稿（用户 2026-09-15）：0.00 秒首帧固定占 <Picture 1>，其余参考图保持「场景 → 角色 →
    // 道具 → 过渡图」的相对顺序。首帧有三种来源：起始帧（job.initialStartFramePath）/ 上一段尾帧 /
    // 本段合成的首帧位置图（开场段 job.positionAnchorImage、场景链首 job.scenePositionAnchors[visit]）——
    // 前两种在上面 push 时本来就是第 1 个，第三种由 pushRef 推入；这里统一收口，让"首帧永远第 1 张"
    // 不依赖上面几段 push 代码的先后。首帧是"到最后生成视频那一刻才存在"的东西，段上的基础清单里
    // 没有它（见 assets.js 的编号说明），所以只能在渲染这一刻补上第 1 位。
    const startFrameRef =
      refs.find((ref) => ref.source === "startFrame" || ref.source === "lastFrame")
      || refs.find((ref) => String(ref.usage || "").startsWith("人物位置关系参考"))
      // 位置图在 P4 生成后已挂进段清单（见 openingFrameHelpers 的 attachPositionImageToSegment），
      // 它的用途文案与上面那条不同，所以这里再按**图片类型**认一次：只要是 kind=position 的参考图，
      // 就是本段 0.00 秒首帧，必须收口到第 1 位（用户定稿：<Picture 1> 恒为首帧）。
      || refs.find((ref) => imagesById.get(ref.id)?.kind === "position");
    let orderedRefs = refs;
    if (startFrameRef) {
      orderedRefs = startFrameRefFirst(refs, startFrameRef.id);
      if (orderedRefs !== refs) {
        // 首帧真的挪过位：按 id 重算图片记忆的下标，否则 relationAnchorHeader 会指到别的图（编号错位）
        relationAnchorRefIndexes = relationAnchorImages
          .map((anchor) => orderedRefs.findIndex((ref) => ref.id === anchor.id))
          .filter((index) => index >= 0);
      }
    }
    return { refs: orderedRefs, relationAnchorRefIndexes, transitionEntry, transitionFromInjected, segIdxForSound, audioById };
  },
};
