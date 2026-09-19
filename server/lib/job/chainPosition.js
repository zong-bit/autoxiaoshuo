// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import path from "node:path";
import { layoutToText, normalizePositionLayout, positionFingerprint } from "../blocking.js";
import { describeOpeningLayout, verifyPositionImage } from "../positionImage.js";
import { UPLOADS_DIR } from "../settings.js";
import { removeImage } from "../store.js";
import { pickCharacterImage } from "../text.js";
import { hasTransitionRef, matchSceneImage, positionGateNeeded, positionProductAlreadyVerified, sceneVisitNameOf } from "./chains.js";
import { isHumanSuppliedImage } from "./io.js";
import { collectCastNames, resolveSegmentCharacters } from "./dialogue.js";

export const chainPositionMethods = {
  async ensureChainPositionImages(job) {
    if (job.cancelled || job.options.engine === "demo") return;
    await this.syncPositionConfirmFlagsFromLibrary(job);
    const startIndex = Math.max(0, Number(job.options.startIndex) || 0);
    let manualConfirm = job.settings?.generation?.positionManualConfirm !== false;
    const visionReady = Boolean(job.settings?.llm?.visionEnabled);
    job.scenePositionAnchors = { ...(job.scenePositionAnchors || {}) };
    const castNames = collectCastNames(job.segments);
    const heads = [];
    for (let i = 0; i < (job.segments || []).length; i += 1) {
      const segment = job.segments[i];
      const sceneName = String(segment.scene || "").trim();
      if (!sceneName || i === 0 || i < startIndex) continue;
      if (job.options.singleSegment && i !== startIndex) continue;
      const declaredCharacters = resolveSegmentCharacters(segment, castNames);
      // 位置图闸门（用户 2026-09-17 定稿口径）：**只有"与上一段毫无关系的硬启动新场景"才重新摆一次
      // 位置关系图**；其余段（同场景继续、换地点但接着演、段内换过场景的回忆/想象闪回）一律接上一段
      // 尾帧——用户原话「除非新片段跟上一个片段完全没有关系，硬启动新场景，才可能出现不用尾帧的情况，
      // 否则不管是环境切换到过场图，还是新图，事实上都应该延续使用尾帧，否则就是错误的，会导致人物
      // 关系跳变」。硬启动段若已经挂着转场过渡图，首帧由过渡图承载，也不再摆位置图。
      // 判据与理由见 chains.js positionImageRequired / positionGateNeeded / hasTransitionRef。
      // 跳过的段必须写明理由进日志：否则用户看到的是"这一段既没位置图也没说明"，无从判断是漏了还是不需要。
      // job 传进去是为了那条上游结构化判据：骨架标了 environment 的段是纯环境展示，不做位置图
      //（首帧按场景图生成）——不传 job 时该判据不生效，行为与改动前逐字一致。
      const gate = positionGateNeeded(job.segments, i, declaredCharacters, {
        hasTransitionImage: hasTransitionRef(segment, job.images),
        job,
      });
      if (!gate.needed) {
        this.addEvent(job, "chain_position", `第 ${i + 1} 段跳过位置图：${gate.reason}`);
        continue;
      }
      // 位置图按「第几次访问」存（用户 2026-09-13 定稿）：同一地点第二次访问是**另一次定场**，
      // 站位可能完全不同（叙事式回忆回来大家都坐下了）。不能因为场景名相同就复用第一次那张图，
      // 更不能因此跳过合成——否则这一段的开场几何永远不会被推导，直接用上一次的站位。
      const visitName = sceneVisitNameOf(segment);
      if (job.scenePositionAnchors[visitName]) continue;
      heads.push({ segment, sceneName, visitName, declaredCharacters });
    }
    if (!heads.length) return;
    const anchorPositionImage = (visitName, image) => {
      if (!image) return;
      job.scenePositionAnchors[visitName] = image;
      // 位置图生成完成（该门开启时＝人工确认通过）就挂进**该链首段**的参考图清单（用户 2026-09-15 定稿：
      // 位置图生成之后要"添加上"）。接续段走不到这里——闸门 positionGateNeeded 只放行
      // "没有可用上一段尾帧 且 有人物出场"的段，能用尾帧接续的段一律不要位置图（尾帧才是站位的权威）。
      this.attachPositionImageToSegment(
        job,
        (job.segments || []).find((item) => sceneVisitNameOf(item) === visitName),
        image,
      );
      this.addEvent(
        job,
        "chain_position",
        `场景「${visitName}」位置关系图「${image.label}」已就绪，将作为该场景链首段的定场参考`,
        { image },
      );
    };
    // 阶段一（串行，轻量）：早期复用检查——人工确认过的直接复用，不再重复确认/重新合成；
    // 未人工确认但布局与场景底图都没变的图，先视觉校验，通过即自动采用，避免 LLM 坐标抖动导致的反复重合成。
    // 不触发 LLM 布局描述与视频渲染；重跑任务时绝大多数场景在这里就结束。
    const pending = [];
    for (const { segment, sceneName, visitName, declaredCharacters } of heads) {
      if (job.cancelled) break;
      const labelBase = `位置关系·${visitName}`;
      const imageList = job.images || [];
      let characterImages = imageList.filter((image) => image.kind === "character");
      // 场景底图按**场景本名**匹配（"义体铺·第2次"这种访问标识不是场景图标签）
      const sceneImage = matchSceneImage(imageList, sceneName);
      // 人工上传的位置图优先（用户 2026-09-15 定稿）：人自己合成/挑好的定场图，程序不再合成第二张、
      // 也不判定它是否合格，打上「人工确认」标记后直接当该链首的定场参考。
      // 场景名必须对得上才认（链首一个场景一张，名字对不上就可能是给别的场景用的，不能抢；
      // 开场那边才允许"只有一张就用它"）——见 findHumanSuppliedPositionImage 的 allowSingleFallback。
      const humanSupplied = this.findHumanSuppliedPositionImage(job, { sceneName });
      if (humanSupplied) {
        const adopted = this.markHumanPositionAdopted(job, humanSupplied);
        anchorPositionImage(visitName, adopted);
        this.addEvent(
          job,
          "chain_position",
          `场景「${visitName}」检测到人工上传的位置关系图「${adopted.label}」：直接采用并打上「人工确认」标记（程序不修改它、也不判定是否合格）；要换图请在参考图面板删除它`,
          { image: adopted },
        );
        continue;
      }
      // 素材先齐备，再谈就位描述与合成（用户 2026-09-15 定稿：缺必要素材就去合成必要素材）。
      // 该链首出场人物里只要有人没有能对上的角色参考图，就先按角色简表补生成、重扫图库，
      // 再往下走——LLM 就位描述因此也能拿到新图的标签；合成那一步（positionSynth）就不会再遇到缺人。
      // 只有"补也补不出一张角色图"才停：那说明名字不是具名角色，是上游人物列表的问题，只有人能改。
      const bindText = `${segment.storyText || ""} ${segment.globalNotes || ""}`;
      const lacking = declaredCharacters.filter(
        (name) => !pickCharacterImage(characterImages, name, bindText),
      );
      if (lacking.length) {
        const refill = await this.refillCharacterRefImages(job, lacking);
        characterImages = refill.characterImages;
        if (refill.generated.length) {
          this.addEvent(
            job,
            "chain_position",
            `场景「${visitName}」链首有 ${refill.generated.length} 位人物缺角色参考图，已自动补生成（${refill.generated.join("、")}）并按新图库重新绑定`,
          );
        }
        if (!characterImages.length) {
          this.openingFrameUnavailable(job, {
            label: `第 ${(job.segments || []).indexOf(segment) + 1} 段（场景「${visitName}」链首）`,
            reason: `链首人物（${declaredCharacters.join("、")}）的参考图自动补生成后仍然一张都没有${refill.unnameable.length ? `；其中 ${refill.unnameable.join("、")} 不是具名角色，没有形象可画` : ""}`,
            advice: "请核对分段人物列表：整句台词、「三个安保」这类群体称谓被误当人名的情况要先改正；确实缺角色设定就在参考图面板补图后重跑",
          });
          continue;
        }
      }
      const priorPosition =
        (job.images || [])
          .filter(
            (image) =>
              image.kind === "position" &&
              // 人工上传的图不参与"旧位置图"比对：它没有 positionFingerprint，进了指纹分支必被判"变化了"删除，
              // 而人工上传的图不允许被程序修改（同开场链路的 findExistingPosition）
              !isHumanSuppliedImage(image) &&
              String(image.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
          )
          .sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] || null;
      if (priorPosition && priorPosition.humanConfirmed) {
        // 不再做"从图反读布局"的刷新：那套刷新只为喂 2D 标注与 3D 白膜，两个消费者都已摘除
        anchorPositionImage(visitName, priorPosition);
        this.addEvent(
          job,
          "chain_position",
          `场景「${visitName}」位置图「${priorPosition.label}」人工已确认过，直接复用（不再重复确认或重新合成；如需重做请在参考图面板删除该图）`,
        );
        continue;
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
              const boundRefs = declaredCharacters
                .map((name) => {
                  const image = pickCharacterImage(
                    characterImages,
                    name,
                    `${segment.storyText || ""} ${segment.globalNotes || ""}`,
                  );
                  return image ? { image, name } : null;
                })
                .filter(Boolean);
              verify = await verifyPositionImage({
                settings: job.settings,
                signal: job.controller?.signal,
                imagePath: path.join(UPLOADS_DIR, priorPosition.filename),
                layoutBrief: layoutToText(priorPosition.positionLayout),
                checks: [],
                sceneImage,
                placedRefs: boundRefs,
                characters: declaredCharacters,
              });
            } catch (error) {
              verify = null;
              unverified = true;
              this.addEvent(
                job,
                "warning",
                `场景「${visitName}」已有位置图视觉校验服务异常（${error.message}），按未经校验复用`,
              );
            }
          }
          if (!visionReady || !verify || verify.ok || unverified) {
            anchorPositionImage(visitName, priorPosition);
            this.addEvent(
              job,
              "chain_position",
              `场景「${visitName}」已有位置图「${priorPosition.label}」就位描述未变化${visionReady ? (unverified ? "（未经校验）" : "、视觉校验通过") : ""}，直接复用`,
            );
            continue;
          }
          this.addEvent(
            job,
            "chain_position",
            `场景「${visitName}」已有位置图视觉校验未过（${String(verify.issues || "").slice(0, 120)}），删除后重新合成`,
          );
          try {
            await removeImage(priorPosition.id);
            job.images = (job.images || []).filter((image) => image.id !== priorPosition.id);
            this.dropPositionImageRefs(job, priorPosition.id);
          } catch {
            // 删除失败时 LLM 路径仍会按最新图处理。
          }
        }
      }
      pending.push({ segment, sceneName, visitName, labelBase, declaredCharacters, characterImages, sceneImage });
    }
    if (!pending.length || job.cancelled) return;
    this.addEvent(
      job,
      "chain_position",
      `检测到 ${heads.length} 个后续场景链首（${heads.map((head) => head.visitName).join("、")}）：已有人工确认过的位置图直接复用，其余 ${pending.length} 个并行合成（每张都会像开场位置图一样走校验/确认）`,
    );
    // 阶段二（并行）：各场景同时做就位描述（LLM）——串行逐个描述是此前"场景一个一个来"的耗时大头之一
    const describedScenes = await Promise.all(
      pending.map(async (item) => {
        const { segment, sceneName, visitName: visitLabel, declaredCharacters, characterImages, sceneImage } = item;
        const positionText = (Array.isArray(segment.characterPositions) ? segment.characterPositions : [])
          .map((entry) => {
            const parts = [entry.position, entry.state].filter(Boolean);
            return parts.length ? `${entry.name}：${parts.join("，")}` : "";
          })
          .filter(Boolean)
          .join("；");
        try {
          const described = await describeOpeningLayout({
            settings: job.settings,
            notes: job.notes,
            signal: job.controller?.signal,
            segment,
            sceneName,
            declaredCharacters,
            characterImageLabels: characterImages
              .map((image) => String(image.label || "").trim())
              .filter(Boolean),
            positionText,
            sceneImagePath: sceneImage ? path.join(UPLOADS_DIR, sceneImage.filename) : null,
          });
          const positionLayout = normalizePositionLayout(described.layout, declaredCharacters);
          this.addEvent(
            job,
            "chain_position",
            `【位置图】场景「${visitLabel}」就位描述${described.screenSourced ? "由视觉模型从场景底图读出，描述锚定图中实物方位" : "按原文文本整理（视觉链路未启用或调用失败）"}`,
          );
          return { ...item, positionText, described, positionLayout };
        } catch (error) {
          // 就位描述失败＝连"该摆在哪"都拿不到，位置图无从合成：硬停等人（LLM 是程序/环境侧依赖，
          // 它挂了不该由画面质量买单——这一段的开场布局没有任何权威来源）。
          this.openingFrameUnavailable(job, {
            label: `场景「${visitLabel}」链首`,
            reason: `位置就位描述失败（LLM 无返回或报错）：${String(error?.message || error).slice(0, 200)}`,
            advice: "确认为 LLM 服务正常后重跑（该链首缺就位描述就没有位置图可合成）",
          });
          return null;
        }
      }),
    );
    // 阶段三（串行）：就位描述指纹比对已有图——命中的走确认门/直接锚定；未命中的删除旧图进合成队列
    const toSynthesize = [];
    for (const item of describedScenes) {
      if (!item) continue;
      if (job.cancelled) break;
      const { visitName, labelBase, sceneImage, positionLayout } = item;
      // 人工确认过的那张优先选中：下面 253 行那支会无条件删掉「（校验未过）」的旧图，
      // 实测把人工已经拍板确认的位置图当废图删了（用户报"确认过的位置图居然没有了"），
      // 而人一旦确认过，自动校验的结论就不再是权威——要重做由人在参考图面板删或走驳回重做。
      const candidates = (job.images || []).filter(
        (image) =>
          image.kind === "position" &&
          // 同上：人工上传的图不进"旧图"候选，免得被当废图删掉
          !isHumanSuppliedImage(image) &&
          String(image.label || "").replace(/（校验未过）$/, "").trim() === labelBase,
      );
      const existing =
        candidates.find((image) => image.humanConfirmed === true) ||
        candidates.sort((a, b) => String(b.createdAt || "").localeCompare(String(a.createdAt || "")))[0] ||
        null;
      if (existing && existing.humanConfirmed === true) {
        anchorPositionImage(visitName, existing);
        continue;
      }
      if (existing && !String(existing.label || "").includes("校验未过")) {
        const fingerprintMatch =
          positionLayout && sceneImage && existing.positionFingerprint
            ? existing.positionFingerprint === positionFingerprint(positionLayout, sceneImage.id)
            : true;
        if (fingerprintMatch) {
          // 指纹一致只说明"就位描述没变"，不能当成"这一版画面已复验"（口径见 chains.js
          // positionProductAlreadyVerified）：**人工刚驳回过的那一版即使指纹一致也必须重新复验**，
          // 否则门里拿旧指纹当"已通过"、弹窗却停在被驳回的那张图上——用户实测就是这个现象。
          const alreadyVerified = positionProductAlreadyVerified({
            humanConfirmed: false,
            redoAt: existing.positionRedoAt,
            sameFingerprint: true,
          });
          if (!manualConfirm) {
            anchorPositionImage(visitName, existing);
            continue;
          }
          this.attachChainGateDecision(
            job,
            visitName,
            this.awaitPositionConfirm(job, {
              image: existing,
              passed: alreadyVerified,
              verify: alreadyVerified
                ? { issues: "" }
                : { unverified: true, issues: "这一版是人工驳回后重抽的：就位描述没变不代表画面可用，尚未自动复核——请人工核对人数/站位/朝向" },
              sceneName: visitName,
              attempts: 1,
            }),
            anchorPositionImage,
          );
          continue;
        }
        try {
          await removeImage(existing.id);
          job.images = (job.images || []).filter((image) => image.id !== existing.id);
          this.dropPositionImageRefs(job, existing.id);
          this.addEvent(
            job,
            "chain_position",
            `场景「${visitName}」人物就位描述已变化（指纹不一致），旧位置图已删除并重新合成`,
          );
        } catch (error) {
          this.addEvent(job, "warning", `场景「${visitName}」旧位置图删除失败（继续合成新图）：${error.message}`);
        }
      } else if (existing) {
        try {
          await removeImage(existing.id);
          job.images = (job.images || []).filter((image) => image.id !== existing.id);
          this.dropPositionImageRefs(job, existing.id);
        } catch {
          // 删除失败继续合成，新图入库后按创建时间取最新。
        }
      }
      toSynthesize.push(item);
    }
    if (!toSynthesize.length || job.cancelled) return;
    // 阶段四（并行）：H3 位置图合成分布到多台渲染节点同时执行；各场景各自并行、互不阻塞。
    // （原先在合成前置的"白膜确认门"已整体摘除：3D 白膜/运镜系列按 docs/开发调研报告_2026-09-08.md
    //  "建议不迁"，站位现在只由就位描述经 H3 落位，没有可拖拽的 3D 几何需要先确认。）
    const videoWorkers = await this.resolveRenderWorkers(job, toSynthesize.length);
    const parallelNote =
      videoWorkers.length > 1 ? `，分布在 ${videoWorkers.length} 台渲染节点（${videoWorkers.map((worker) => worker.name).join("、")}）并行` : "";
    this.addEvent(
      job,
      "chain_position",
      `【H3抽帧】开始合成 ${toSynthesize.length} 张链首位置图（${toSynthesize.map((item) => item.visitName).join("、")}）${parallelNote}…`,
    );
    const synthesisSettled = await Promise.allSettled(
      toSynthesize.map(async (item, index) => {
        const worker = videoWorkers[index % videoWorkers.length];
        return this.synthesizeChainPositionImage(job, item, {
          videoNodeUrl: worker.baseUrl,
          nodeTag: videoWorkers.length > 1 ? `（${worker.name}）` : "",
          visionReady,
        });
      }),
    );
    // 阶段五（并行挂门）：所有链首位置图的确认门一次性全部挂起，前端并排弹出各自的确认卡，
    // 每条场景链只在自己的链头等自己的门——确认 A 场景不阻塞 B 场景的合成与渲染。
    for (let index = 0; index < synthesisSettled.length; index += 1) {
      if (job.cancelled) break;
      const item = toSynthesize[index];
      const outcome = synthesisSettled[index];
      if (outcome.status === "rejected") {
        // 缺人物属于素材硬缺失，不允许静默降级继续生成——直接停任务
        if (outcome.reason?.code === "missing_characters") {
          this.addEvent(job, "error", String(outcome.reason?.message || outcome.reason));
          throw outcome.reason;
        }
        // 合成失败（ComfyUI 报错/超时）＝程序/环境侧拿不到图：硬停报警等人，
        // 不再"该链首按普通参考图生成"（那等于把环境故障偷换成这一段的画面损失）。
        this.openingFrameUnavailable(job, {
          label: `场景「${item.visitName}」链首`,
          reason: `位置图合成失败（ComfyUI 报错/超时等）：${String(outcome.reason?.message || outcome.reason).slice(0, 200)}`,
          advice: "先确认该渲染节点的 ComfyUI 在线、模板与节点齐全，处理后重跑",
        });
        continue;
      }
      const result = outcome.value;
      if (!result || result.skipped) continue;
      if (!result.passed) {
        // 不合格的图**不入库、不挂门、不给人看**（同开场链路口径，用户 2026-09-15 定稿）：
        // 重抽与"找导演"在 positionSynth 里已经走过，走到这里＝都无解，才硬停报清楚。
        this.openingFrameUnavailable(job, {
          label: `场景「${item.visitName}」链首`,
          reason: `位置图经 ${result.attempts} 次合成都未通过就位校验（${String(result.verify?.issues || "").slice(0, 200)}）`,
          advice: "重抽与总控拍板都已走过：是素材问题就先补图、是就位描述问题就修正后重跑",
        });
        continue;
      }
      if (manualConfirm || result.forceConfirm) {
        this.attachChainGateDecision(
          job,
          item.visitName,
          this.awaitPositionConfirm(job, {
            image: result.image,
            passed: result.passed,
            verify: result.verify,
            sceneName: item.visitName,
            attempts: result.attempts,
          }),
          anchorPositionImage,
        );
        continue;
      }
      anchorPositionImage(item.visitName, result.image);
    }
  }
};
