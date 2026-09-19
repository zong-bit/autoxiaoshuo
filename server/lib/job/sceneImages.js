// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import path from "node:path";
import * as agent from "../agent.js";
import { imageNodeCountFor, runImageWorkflow } from "../imageWorkflows.js";
import { chatJson } from "../llm.js";
import { auditLayoutAgainstScene } from "../positionImage.js";
import { writeRegistry } from "../registries/store.js";
import { verifySceneImage } from "../sceneVerify.js";
import { UPLOADS_DIR } from "../settings.js";
import { addImage, listImages } from "../store.js";
import { matchSceneImage } from "./chains.js";
import { bindingsOf, resolveBoundImage, sceneFallbackNotice } from "./imageBindings.js";
import { refreshSegmentImageRefs } from "./assets.js";
import { sceneKey } from "./sceneNames.js";
import { ensureSceneMap } from "./sceneMap.js";
import { visualBibleBlock } from "../visualBible.js";
import { composeSceneImagePrompt, buildNegativePrompt, isMemoryScene } from "../imagePromptWriter.js";

// 场景图验收反馈累积（去重 + 限长）：原来每轮把 demandExtra 覆盖成"上一轮缺项"，
// 会让"上一轮已经改对"的元素在下一轮丢失——实测「黑市拆解铺」三轮互相打架
// （第 3 版把第 1 版已画出的"并排三具义体"又丢了），永远不收敛。
function accumulateDemand(prev, missing) {
  const parts = [];
  for (const item of [...String(prev || "").split("、"), ...(Array.isArray(missing) ? missing : [])]) {
    const text = String(item || "").trim();
    if (text && !parts.includes(text)) parts.push(text);
  }
  return parts.join("、").slice(0, 300);
}

// 「图库里有上传图没分类」告警的去重：键＝任务 id，值＝上次告过的图 id 签名。
// 为什么必须去重：ensureChainSceneImages 会跑多次（准备阶段与 A5/A7 重叠跑一次、后面再跑一次、
// 失败返工与断点续跑还会跑），每次都刷同一句只会把运行日志刷成噪声，真正的新问题反而看不见。
const unclassifiedWarnedSignatures = new Map();

// 未分类＝kind 缺失或落成 "other"（用户上传时没选类别，入库默认值就是 other）。
// 单列一个判据是为了让"哪些图不参与匹配"与"告警里数的是哪几张"永远是同一批。
function isUnclassifiedUpload(image) {
  if (String(image?.source || "") !== "upload") return false;
  const kind = String(image?.kind || "").trim();
  return !kind || kind === "other";
}

export const sceneImagesMethods = {
  // 场景图验收：拿场景卡锚点（+该场景首段原文）用视觉模型核对生成图。
  // 返回 { ok, missing[], issues }；返回 null ＝"无法判定"（未配视觉模型/服务不可用），
  // 此时只报警告不阻塞——但在日志里明确写清"未做视觉验收"，不让用户误以为验过了。
  async acceptSceneImage({ job, sceneName, imagePath, head = null }) {
    const card =
      (job.registries?.sceneRegistry?.scenes || []).find(
        (s) => String(s.name || "").trim() === String(sceneName || "").trim(),
      ) || null;
    const anchor = String(card?.visualAnchor || "").trim();
    const baseImagePrompt = String(card?.baseImagePrompt || "").trim();
    if (!anchor && !baseImagePrompt) return null;
    if (job.settings?.llm?.visionEnabled !== true) {
      this.addEvent(
        job,
        "warning",
        `场景「${sceneName}」成图未做视觉验收（未启用视觉模型）：无法核对图与场景卡是否一致`,
      );
      return null;
    }
    const verdict = await verifySceneImage({
      settings: job.settings,
      signal: job.controller?.signal,
      imagePath,
      sceneName,
      anchor,
      prompt: baseImagePrompt,
      brief: String(head?.storyText || "").slice(0, 600),
      // 题材一致性 + 合规也要验：实测"总类是赛博朋克、成图却是 19 世纪码头＋木帆船"因为
      // 锚点元素都在而被判通过 —— 那是"已判定通过的也有问题"的根因。
      // 回忆/闪回场景不套用当下题材（否则质检会反过来要求"必须是赛博朋克"，把回忆场判不过）。
      genre: isMemoryScene(sceneName) ? "" : String(job.registries?.visualBible?.genre || "").trim(),
      negativeStyle: isMemoryScene(sceneName) ? "" : String(job.registries?.visualBible?.negativeStyle || "").trim(),
    });
    if (!verdict) {
      this.addEvent(
        job,
        "warning",
        `场景「${sceneName}」图视觉验收不可用（视觉模型调用失败）——本图未经核对直接采用`,
      );
      return null;
    }
    if (verdict.ok) {
      this.addEvent(job, "status", `场景「${sceneName}」图视觉验收通过（锚点元素与画面一致）`);
    }
    return verdict;
  }
,
  async composeScenePrompt(job, segment, sceneName) {
    // 期3：场景注册表优先——A4 场景设计Agent已产出 baseImagePrompt 的场景直接采用
    // （同场景跨段共用同一提示词=画面不漂移），并追加风格圣经的氛围后缀；缺失才回退现写。
    const sceneEntry = (job.registries?.sceneRegistry?.scenes || []).find(
      (s) => String(s.name || "").trim() === String(sceneName || "").trim(),
    );
    if (sceneEntry?.baseImagePrompt) {
      const suffix = String(job.registries?.visualBible?.atmosphereSuffix || "").trim();
      return suffix
        ? `${sceneEntry.baseImagePrompt}；${suffix}`
        : sceneEntry.baseImagePrompt;
    }
    try {
      const result = await chatJson({
        system:
          "你是影视场景美术指导。根据剧情原文为一个场景写图像生成提示词：60—120字中文，按镜头从远到近描述空间结构、主要家具/道具及其位置关系、光源与色调氛围、材质细节。**人群是环境的一部分，但按剧情来、不是必须有**：剧情里这个场景本来有的人（路人、群众、店内客人、街边摊贩这类）要写进去，写成中远景、自然分布、不摆拍、不给面部特写、不遮挡空间结构；剧情里本来没人的场景不要硬加人群。",
        user: [
          `场景名：${sceneName}`,
          // 回退现写这条路径此前**完全没注入风格**（只有注册表那条路径追加了氛围后缀），
          // 导致缺 baseImagePrompt 的场景与全片风格脱节；这里补上完整风格圣经（含本场景氛围基调）
          visualBibleBlock(job.registries?.visualBible, { scene: sceneName }),
          `全局说明：${String(agent.effectiveNotes(job, segment?.globalNotes || "", { segmentIndex: job?.currentSegmentIndex ?? null }) || "").slice(0, 500)}`,
          `剧情原文：`,
          String(segment?.storyText || "").slice(0, 1500),
          "",
          '只输出 JSON：{"prompt":"提示词"}',
        ].filter(Boolean).join("\n"),
        settings: job.settings,
        signal: job.controller?.signal,
      });
      const composed = String(result?.prompt || "").trim();
      if (!composed) throw new Error("模型返回空提示词");
      return composed;
    } catch (error) {
      // 静默退回通用句会让该场景所有段落都用同一句废话当底图（画面严重漂移且用户无感知）。
      // 改为抛错，交由上层 generateScene 的退避重试处理；重试耗尽则停任务报警。
      throw new Error(`场景「${sceneName}」提示词生成失败：${error?.message || error}`);
    }
  }
,
  // 场景图落定后的收口（"新生成"与"复用用户上传图"两条路径共用）：①回写 baseImageId
  // ②**重推一次段上的参考图清单**。
  // 为什么必须在场景图之后重推：清单的收口点是 A13 的 refreshSegmentImageRefs，而场景图补全
  // （本函数）排在 A13 **之后**才跑——实测任务 8f7a474e：A13 在 15:08 收口、场景图 15:41 才开始生成，
  // 于是 4 段的 imageIds 全是空的（客户端显示"没有参考图"），直到渲染那一刻才靠另一条兜底路径
  // 把场景图补进 refs，两边口径对不上。重推是幂等的（纯程序、不调 LLM、不新造 id）。
  async settleSceneImageRefs(job, imageIdByScene) {
    if (imageIdByScene && imageIdByScene.size && job.registries?.sceneRegistry?.scenes?.length) {
      let touched = false;
      for (const scene of job.registries.sceneRegistry.scenes) {
        const imageId = imageIdByScene.get(String(scene.name || "").trim());
        if (imageId && scene.baseImageId !== imageId) {
          scene.baseImageId = imageId;
          touched = true;
        }
      }
      if (touched) {
        await writeRegistry(job, "sceneRegistry", job.registries.sceneRegistry, {
          persist: (j) => this.schedulePersist(j),
        }).catch(() => {});
      }
    }
    const changed = refreshSegmentImageRefs({
      segments: job.segments || [],
      registries: job.registries || {},
      props: job.registries?.propRegistry?.props || [],
      images: job.images || [],
      // 场景图刚补全，正是"某个地点没挂上/两处共用一张"最容易出现的一刻：写进任务日志，不许静默
      onNotice: (message) => this.addEvent(job, "warning", message),
    });
    if (changed.length) {
      this.addEvent(job, "status", `参考图清单已按场景图重推：第 ${changed.join("、")} 段`);
      this.schedulePersist(job);
    }
  }
,
  async ensureChainSceneImages(job) {
    if (job.cancelled || job.options.engine === "demo") return;
    // 场景地图（顺序图/世界位置/生成）**默认不再生成**（用户 2026-09-18 定稿："那个地图就别生成了，
    // 鸡毛用没有"）：它只是给人核对的参考图，一次白烧三次生图，而且会被当成"图库里的图"混进匹配候选。
    // 要恢复就在设置里把 sceneMapEnabled 打开（默认关闭）。
    if (job.settings?.sceneMapEnabled === true) {
      await ensureSceneMap(job, {
        addEvent: (target, type, message, payload) => this.addEvent(target, type, message, payload),
      }).catch((error) => {
        this.addEvent(job, "warning", `场景地图生成失败（不影响后续）：${String(error?.message || error).slice(0, 200)}`);
      });
    }
    // **老图复用：先把全局图库里、本任务还没有的图并进 job.images**（用户 2026-09-18："问题最大就是老图
    // 不能复用"）。为什么必须做这一步：老图（用户早先上传的、上一任务生成的）只存在**全局图库**
    // （data/images.json + data/uploads/），而下游认图一律只看 job.images —— 于是"库里有图、程序看不见"，
    // 判成缺图又画一张。并入之后，下面所有既有逻辑（名字匹配、上传图采纳、已确认图优先）自动都能看见它们。
    // 幂等：按 id 去重；失败只告警（老图复用失效不该阻断本任务的生图）。
    // libraryImages 留在外面：下面按绑定表取图时，绑定指向的图可能只在全局图库里、还没并进 job.images。
    let libraryImages = [];
    try {
      const library = await listImages();
      libraryImages = Array.isArray(library) ? library : [];
      const known = new Set((job.images || []).map((image) => String(image?.id || "")));
      const adopted = libraryImages.filter((image) => image?.id && !known.has(String(image.id)));
      if (adopted.length) {
        job.images = [...(job.images || []), ...adopted];
        this.addEvent(
          job,
          "status",
          `已纳入图库里已有的 ${adopted.length} 张参考图（老图复用，不再重复生成）：${adopted.map((image) => String(image.label || image.id).slice(0, 20)).join("、")}`,
        );
      }
    } catch (error) {
      this.addEvent(job, "warning", `读取全局图库失败（老图复用可能不生效）：${String(error?.message || error).slice(0, 160)}`);
    }
    // 未分类的上传图：**不参与任何名字匹配**（matchSceneImage 只认 kind==="scene"；下面
    // adoptUploadedSceneImage 也把未分类排除），但绝不能静默——用户"我上传了图，程序却说没有"
    // 的根因就是这张图没落对类别，而他一直不知道。所以这里统一报一条 warning 让他去补类别。
    // 同一批图只告一次（签名＝图 id 排序串），图库补了类别或换了图才会重新告。
    try {
      const unclassified = (job.images || []).filter(isUnclassifiedUpload);
      const jobId = String(job.id || "");
      if (unclassified.length) {
        const signature = unclassified.map((image) => String(image?.id || "")).sort().join(",");
        if (unclassifiedWarnedSignatures.get(jobId) !== signature) {
          unclassifiedWarnedSignatures.set(jobId, signature);
          this.addEvent(
            job,
            "warning",
            `图库里有 ${unclassified.length} 张上传图未分类（${unclassified
              .map((image) => `「${String(image.label || image.id).slice(0, 20)}」`)
              .join("、")}）：未分类的图程序不参与场景/角色/道具匹配，请到图片库补上类别`,
          );
        }
      } else {
        unclassifiedWarnedSignatures.delete(jobId);
      }
    } catch {
      // 告警本身失败不该阻断生图：类别问题已经由"未分类不参与匹配"兜住了
    }
    // 注意：房间几何（sceneLayouts，3D 预演用）**不在流水线里调用** —— 3D 预演还没做完，
    // 用户明确要求不要接入生产（2026-09-17）。要数据时用 scripts 里的工具按需生成。
    const sceneImages = () => (job.images || []).filter((image) => image.kind === "scene");
    // **人工确认过的图优先**（用户 2026-09-18 定稿）：人对某张图背书之后，它就是这个名字的权威图，
    // 名字完全相等时先给已确认的那张，别被图库里另一张同名图抢走（再按常规名字匹配兜底）。
    const confirmedSceneImage = (sceneName) => {
      const key = sceneKey(sceneName);
      if (!key) return null;
      return (
        (job.images || []).find(
          (image) =>
            image?.confirmed === true &&
            String(image.kind || "") !== "sceneMap" &&
            sceneKey(image.label) === key,
        ) || null
      );
    };
    const findSceneImage = (sceneName) => confirmedSceneImage(sceneName) || matchSceneImage(job.images || [], sceneName);
    // 场景名归一后定位场景卡（复用的上传图必须回写它的 baseImageId）
    const sceneCardOf = (sceneName) =>
      (job.registries?.sceneRegistry?.scenes || []).find(
        (s) => sceneKey(s.name) === sceneKey(sceneName),
      ) || null;
    // 复用用户上传的同名图 —— 本函数唯一会"跳过生成"的分支。
    // 用户 2026-09-17 报障：「我上传了天空城的图了，居然他妈没用，又生成一张」：上传图入库时
    // kind 落的是 "other"，而 matchSceneImage 只认 kind === "scene"，于是"用户已经给了这个场景的图"
    // 被判成"缺少场景图"，白画一张、且画出来的和用户给的对不上。
    // 根因已于 2026-09-19 从两头堵住：上传时必须选类别（POST /api/images 校验，客户端不给默认值），
    // 老库里已有的未分类图由下面 uploads 过滤掉、并在 ensureChainSceneImages 开头统一 warning 提醒补类别。
    // 两条硬约束：①认名只认**归一后完全相等**（不做包含匹配——认错一张上传图比多画一张糟得多）；
    // ②该场景卡必须存在且 baseImageId 为空（baseImageId 是下游认这张图的唯一入口，卡不存在就没
    // 地方落 id，复用了也等于白复用，这种情况仍旧按缺图走生成）。
    const adoptedByScene = new Map();
    const adoptUploadedSceneImage = (sceneName) => {
      const key = sceneKey(sceneName);
      if (!key) return false;
      const card = sceneCardOf(sceneName);
      if (!card || String(card.baseImageId || "").trim()) return false;
      // 认名两档：先完全相等，再退回包含匹配取名字最接近的一张（与上面 sceneCardOf 同口径）。
      // 为什么要放宽（实测 2026-09-18，任务 68839aa2）：地点名常被加上方位/高度修饰
      // （「雨巷筒子楼」「下环西区屋顶区」），只认完全相等就认不出用户上传的那张图，于是又生成一张。
      // **未分类（kind 缺失/other）的上传图不参与名字匹配**（用户 2026-09-19 定稿）：没有类别就无从判断
      // 它到底是不是这个地点，认错一张（把别处的图当成本场景定场图）比多画一张糟得多；这类图由
      // ensureChainSceneImages 开头那条 warning 统一报出来，用户到图片库补上「场景」类别后即正常参与匹配。
      const uploads = (job.images || []).filter(
        (image) =>
          String(image?.source || "") === "upload" &&
          String(image?.kind || "") !== "sceneMap" &&
          !isUnclassifiedUpload(image),
      );
      const exact = uploads.find((image) => sceneKey(image?.label) === key);
      const candidates = exact
        ? []
        : uploads.filter((image) => {
            const label = sceneKey(image?.label);
            return label && (key.includes(label) || label.includes(key));
          });
      const hit = exact || candidates[0] || null;
      if (!hit) return false;
      adoptedByScene.set(sceneName, hit.id);
      this.addEvent(
        job,
        "status",
        `场景「${sceneName}」复用图片库中已上传的同名图「${hit.label}」作定场基准图，不重复生成`,
      );
      return true;
    };
    // **"这个场景的定场图有着落了吗"——三档判据，任一命中就不生成**：
    //  ①卡上 baseImageId 指着一张**真实存在**的图（上传图或已生成的都算）。这一档之前缺失，后果最严重：
    //    已经认领成功的上传图会被反判成"缺图"、再画一张盖掉它——实测任务 678aaa25：20:59 已认领
    //    「天空城」上传图，21:12 的补图路径又判"缺少场景图（天空城）"，21:14 生成一张新的并写回卡上，
    //    用户上传的那张从此没人用（用户："天空城还是没用我给的图啊"）。
    //  ②按名字能从图库匹配到场景图（findSceneImage）——**命中时必须把 id 回写卡上**，否则场景注册表
    //    永远空着，而"开拍前会签"是按注册表判"场景缺对应图"的，会一轮轮打回（同一任务里
    //    「下环西区巷子」「下环西区」被连打回两轮直到停滞、只能带风险放行）。两处口径必须统一：
    //    **能匹配到图 = 注册表也要能看到这张图**。
    //  ③用户上传的同名图（adoptUploadedSceneImage，唯一"跳过生成"的分支）。
    const resolvedByScene = new Map();
    const imageById = new Map((job.images || []).map((im) => [String(im?.id || ""), im]));
    // **绑定表优先**（用户 2026-09-18 定稿）：P0 阶段已经让模型真的看过图、逐张说清"这张图是谁的"
    // （注册表 imageBindings，见 job/imageBindings.js），这里先查它——命中就用它，并把 id 回写场景卡
    // （卡上的 baseImageId 是下游认这张图的唯一入口）。
    // 为什么必须排在既有三档（卡上 baseImageId → 名字匹配 → 上传图同名认领）之前：这两条都可能指错
    // ——实测 098afd6f：「下环西区巷子」的卡指到了「下环西区」那张屋顶全貌图，两个地点共用一张，
    // 段内第二个地点的环境参考还被按 id 去重静默吞掉。用户铁律：**兜底结果与绑定结果冲突时以绑定表为准**。
    // 命中时按用户要求把这张图**纳入本任务图库**（按 id 去重）并写一条 status 事件说明用了哪一张。
    const sceneBindingImage = (sceneName) => {
      const { binding, image } = resolveBoundImage({
        bindings: bindingsOf(job.registries),
        kind: "scene",
        target: sceneName,
        images: [...(job.images || []), ...libraryImages],
      });
      if (!binding) return null;
      if (!image) {
        this.addEvent(
          job,
          "warning",
          `场景「${sceneName}」在参考图归属绑定表里指向图片 ${binding.imageId}，但图库里没有这张图——本场景只能退回名字兜底，请核对绑定表（参考图面板）`,
        );
        return null;
      }
      if (!(job.images || []).some((im) => String(im?.id || "") === String(image.id))) {
        job.images = [...(job.images || []), image];
      }
      imageById.set(String(image.id), image);
      this.addEvent(
        job,
        "status",
        `场景「${sceneName}」按参考图归属绑定表取图：「${image.label || image.id}」（P0 阶段已判定这张图是它该用的那张，不再按图名猜）`,
      );
      return image;
    };
    const resolveSceneImage = (sceneName) => {
      // ① 绑定表（唯一权威）
      const bound = sceneBindingImage(sceneName);
      if (bound) {
        const card = sceneCardOf(sceneName);
        if (card && String(card.baseImageId || "") !== String(bound.id)) {
          card.baseImageId = bound.id;
          resolvedByScene.set(sceneName, bound.id);
        }
        return true;
      }
      const card = sceneCardOf(sceneName);
      const baseId = String(card?.baseImageId || "").trim();
      if (baseId && imageById.has(baseId)) return true;
      const matched = findSceneImage(sceneName);
      if (matched) {
        // 绑定表里没有这个地点、只能按图名兜底 → **必须写事件**（不许静默：写明地点名、用了哪张图、怎么兜的）
        this.addEvent(
          job,
          "warning",
          sceneFallbackNotice({ sceneName, matchedLabel: matched.label, via: "图名匹配（人工已确认图优先）" }),
        );
        if (card && !baseId) {
          card.baseImageId = matched.id;
          resolvedByScene.set(sceneName, matched.id);
        }
        return true;
      }
      if (adoptUploadedSceneImage(sceneName)) {
        const adoptedId = adoptedByScene.get(sceneName);
        const label = (job.images || []).find((im) => String(im?.id || "") === String(adoptedId))?.label || "";
        this.addEvent(job, "warning", sceneFallbackNotice({ sceneName, matchedLabel: label, via: "上传图同名认领" }));
        return true;
      }
      return false;
    };
    const missing = [];
    const headByScene = new Map();
    for (const segment of job.segments || []) {
      const sceneName = String(segment.scene || "").trim();
      if (!sceneName || headByScene.has(sceneName)) continue;
      headByScene.set(sceneName, segment);
      if (resolveSceneImage(sceneName)) continue;
      missing.push(sceneName);
    }
    // 场景注册表里没有分段使用的场景（骨架地点被分段漏掉、A4 已补齐场景卡）也要出图：
    // 没有定场底图，这段剧情（如"西区下水道"）永远落不了地，转场也没有可对接的图。
    for (const scene of job.registries?.sceneRegistry?.scenes || []) {
      const sceneName = String(scene.name || "").trim();
      if (!sceneName || headByScene.has(sceneName)) continue;
      if (resolveSceneImage(sceneName)) continue;
      headByScene.set(sceneName, null);
      missing.push(sceneName);
    }
    if (!missing.length) {
      // 一张都不用画，但可能刚认下/回写了图：回写 baseImageId + 重推参考图清单。
      const touched = new Map([...adoptedByScene, ...resolvedByScene]);
      if (touched.size) await this.settleSceneImageRefs(job, touched);
      return;
    }
    const nodeCount = Math.max(1, imageNodeCountFor(job.settings, "scene"));
    this.addEvent(
      job,
      "asset_generating",
      `检测到 ${missing.length} 个场景缺少场景图（${missing.join("、")}），开始补全（${nodeCount > 1 ? `${nodeCount} 台图片机并行` : "单机串行"}，各场景链的定场参考）…`,
      { scenes: missing, parallel: nodeCount },
    );
    const pendingScenes = [...missing];
    const generatedByScene = new Map();
    const generateScene = async (sceneName) => {
      const maxAttempts = 3;
      // 验收反馈累积：上一轮图缺哪些元素，下一轮提示词里补上硬要求
      let demandExtra = "";
      for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
        if (job.cancelled) return;
        try {
          const base = await this.composeScenePrompt(job, headByScene.get(sceneName), sceneName);
          // 提示词由我们自己拼（Krea2 句式 + 风格总类锚点 + 硬约束），不让外部 LLM 改写；
          // 负面词把合规红线和风格禁区一起带上（原来负面节点是零化＝没有负面）。
          const bible = job.registries?.visualBible || {};
          const prompt = composeSceneImagePrompt({ basePrompt: base, bible, sceneName, demandExtra });
          const result = await runImageWorkflow({
            type: "scene",
            prompt,
            negative: buildNegativePrompt(bible, { sceneName }),
            settings: job.settings,
            label: sceneName,
          });
          // 场景图验收（入库前）：看图对账场景卡锚点，缺关键元素就回炉重画——
          // 生图成功不等于画对，此前这一步是裸的（用户报"黑市铺子缺中央工作台"）。
          const verdict = await this.acceptSceneImage({
            job,
            sceneName,
            imagePath: result.path,
            head: headByScene.get(sceneName),
          });
          if (verdict && verdict.ok === false) {
            const missingBits = verdict.missing.length ? verdict.missing.join("、") : verdict.issues || "画面与场景卡不符";
            demandExtra = accumulateDemand(demandExtra, verdict.missing);
            if (attempt < maxAttempts) {
              this.addEvent(
                job,
                "warning",
                `场景「${sceneName}」成图与场景卡不符（第 ${attempt}/${maxAttempts} 次）：${missingBits}——按缺失元素重画`,
              );
              await new Promise((r) => setTimeout(r, 2000));
              continue;
            }
            // 三轮重画仍不符。项目铁律是「质检两轮自动修正仍不过，必须先求助总控拍板，仅当总控
            // 明确返回 degrade/none 才停拍；总控不可用时不停拍，只告警继续」。场景图这一关此前
            // 漏了求助、直接停拍——实测 2026-09-13「黑市拆解铺」的编号灯/冷却液痕两处细节把整条
            // 34 段流水线拖停。这里补上总控求助，与位置图/极速验证的质检闭环对齐。
            const consultSegIdx = this.findSegmentIndexByScene(job, sceneName);
            const consulted =
              agent.isAgentConfigured(job.settings) && job.settings.agent?.consultOnFallback !== false
                ? await agent.agentConsult({
                    job,
                    settings: job.settings,
                    kind: "sceneImage",
                    materials: {
                      sceneName,
                      segmentIndex: consultSegIdx,
                      segmentTitle: (consultSegIdx != null ? job.segments?.[consultSegIdx]?.title : "") || "",
                      verifyIssues: missingBits,
                      framePath: result.path,
                      attempts: maxAttempts,
                      question: `场景「${sceneName}」成图连续 ${maxAttempts} 版都没画全场景卡要求（缺项如上，附图即最后一版成图）。请拍板：relax＝接受本版作定场底图（细节不完美但可用）；promptFix＝给出可执行的补画方向；degrade/none＝停止任务交人工。`,
                    },
                    onEvent: (m) => this.addEvent(job, "agent", `场景图验收｜【总控】${m}`),
                  })
                : null;
            const action = consulted?.decision?.action;
            if (action === "degrade" || action === "none") {
              // 总控判"交人工"：走集中判定——**场景图反复不符是团队自己能再改的范畴** → 带风险放行：
              // 采用本版作定场底图，登记 knownRisks + warning（下面那条 warning 会接着说清）；
              // 只有"需要投资人上传/确认场景图"或算力/服务故障才会被判成 investor 去停拍。
              await this.escalateOrRework(job, {
                title: `场景「${sceneName}」图`,
                stage: "sceneImages",
                reason: `场景「${sceneName}」图连续 ${maxAttempts} 次与场景卡不符（缺：${missingBits}）`,
                items: [`场景「${sceneName}」：${missingBits}`],
              });
            }
            // 总控放行（relax/promptFix）或总控不可用：采用本版作定场底图。这里不是"静默入库"
            // ——缺项与放行依据都已明确记进日志，下游（位置图/首帧）仍能基于它往下走。
            this.addEvent(
              job,
              "warning",
              consulted
                ? `场景「${sceneName}」图未过验收，按总控「${action || "relax"}」放行采用本版（缺：${missingBits}）`
                : `场景「${sceneName}」图未过验收，总控不可用——按「不停拍、只告警」处理，采用本版（缺：${missingBits}）`,
            );
          }
          const image = await addImage({
            filePath: result.path,
            originalName: `scene_${Date.now()}.png`,
            label: sceneName,
            kind: "scene",
            source: "generated",
          });
          job.images = [...(job.images || []), image];
          generatedByScene.set(sceneName, image.id);
          this.addEvent(job, "asset_generated", `场景「${sceneName}」图已生成并加入参考图${attempt > 1 ? `（第 ${attempt} 次尝试）` : ""}`, { image });
          return;
        } catch (error) {
          if (attempt < maxAttempts) {
            this.addEvent(job, "warning", `场景「${sceneName}」图生成失败（第 ${attempt}/${maxAttempts} 次），退避重试：${error.message.slice(0, 200)}`);
            await new Promise((r) => setTimeout(r, attempt * 5000));
            continue;
          }
          // 场景图重试耗尽：走集中判定——**生成失败属团队自己能再改的范畴** → 带风险放行（本场景缺图，
          // 登记 knownRisks + warning 后继续处理其余场景）；只有算力/服务故障（ComfyUI 不可用等）才停拍。
          // 不再"缺图就整条流水线停住报警"，也绝不静默跳过。
          await this.escalateOrRework(job, {
            title: `场景「${sceneName}」图`,
            stage: "sceneImages",
            reason: `场景「${sceneName}」图生成失败（已重试 ${maxAttempts} 次）：${error.message.slice(0, 200)}`,
            items: [`场景「${sceneName}」缺定场底图`],
          });
        }
      }
    };
    const workers = Array.from({ length: Math.min(nodeCount, missing.length) }, async () => {
      while (!job.cancelled && pendingScenes.length) {
        await generateScene(pendingScenes.shift());
      }
    });
    await Promise.all(workers);
    // 期3：把新生成的场景基准图 id 回写 sceneRegistry（图文合一，供下游/流水线面板引用）。
    // 单点写（并发 worker 结束后），避免多 worker 同时写注册表文件互相覆盖。
    // 复用的上传图（adoptedByScene）与本次生成的图一起收口——两条路都要回写 baseImageId，
    // 也都要重推参考图清单（否则"复用了但没生效"）。
    await this.settleSceneImageRefs(job, new Map([...adoptedByScene, ...generatedByScene]));
  }
,
  // 位置图复用/删除前，把图片库中权威的 humanConfirmed 标志同步进 job.images 快照：
  // 任务失败重启后 job 快照可能是旧的（确认只写了库、job JSON 未及时落盘），
  // 不同步会让人工已确认的位置图被当成"未确认"，在指纹比对/视觉校验路径里删除重做。
  async syncPositionConfirmFlagsFromLibrary(job) {
    try {
      const images = await listImages();
      const byId = new Map(images.map((image) => [image.id, image]));
      job.images = (job.images || []).map((image) => {
        if (image.kind !== "position" || image.humanConfirmed) return image;
        const stored = byId.get(image.id);
        return stored?.humanConfirmed ? { ...image, humanConfirmed: true } : image;
      });
    } catch {
      // 同步失败保留快照，不阻断流程。
    }
  }
,
  // 求助/审计时按场景名推导链首段号（调用点没显式传 segmentIndex 时的兜底，
  // 保证总控看到的永远是「段 N/总段数」而不是「段 ?/N」）。
  // 也认「访问标识」（「义体铺·第2次」）——位置图链路的场景名是带访问号的，
  // 不认的话同一场景第二次访问求助时会退化成「段 ?/N」。
  findSegmentIndexByScene(job, sceneName) {
    const name = String(sceneName || "").trim();
    if (!name) return null;
    const idx = (job.segments || []).findIndex(
      (s) => String(s.scene || "").trim() === name || String(s.sceneVisitName || "").trim() === name,
    );
    return idx >= 0 ? idx : null;
  }
,
  // 布局↔底图审计：布局 LLM 会照抄原文里图中不存在的物体（如"卷帘门"幻觉），下游校验
  // 又只对照布局自己的清单查合成图，矛盾会被静默放行硬合成。这里在画标注/合成前用视觉
  // 模型独立核对布局与场景底图：图中没有的参照物一律以图为准剔除；剔除不了的矛盾
  // （人物定位依赖不存在的物体）必须上报——求助总控拍板，拿不准一律强制人工确认，绝不静默放行。
  // 返回 { forceConfirm, anchorsRemoved }：forceConfirm＝本位置图需强制人工确认；anchorsRemoved＝锚点被清洗，调用方需重算布局。
  async auditLayoutVsScene({ job, sceneName, sceneImage, described, layoutBrief, tag, eventType, segmentIndex = null, segmentTitle = "" }) {
    if (!sceneImage || !described?.layout) return { forceConfirm: false, anchorsRemoved: false };
    const rawAnchors = Array.isArray(described.layout.anchors) ? described.layout.anchors : [];
    const rawChars = Array.isArray(described.layout.characters) ? described.layout.characters : [];
    if (!rawAnchors.length && !rawChars.length) return { forceConfirm: false, anchorsRemoved: false };
    const audit = await auditLayoutAgainstScene({
      settings: job.settings,
      signal: job.controller?.signal,
      sceneImagePath: path.join(UPLOADS_DIR, sceneImage.filename),
      layout: described.layout,
      layoutBrief,
      // 判断标准按底图来源分流：用户提供的图→以图为准删布局；AI 生成的图→不作事实源
      sceneSource: sceneImage.source || "upload",
    });
    if (audit?.skipped) {
      this.addEvent(
        job,
        eventType,
        `${tag}场景底图为AI生成，布局↔底图审计跳过——布局以原文为准，画面贴合布局合成`,
      );
      return { forceConfirm: false, anchorsRemoved: false };
    }
    if (!audit) {
      this.addEvent(
        job,
        "warning",
        `${tag}布局↔底图审计不可用（视觉模型未启用或调用失败）——无法核对布局与底图是否一致，本位置图强制人工确认把关，不静默放行`,
      );
      return { forceConfirm: true, anchorsRemoved: false };
    }
    const removed = Array.isArray(audit.removeAnchors) ? audit.removeAnchors : [];
    if (removed.length) {
      const names = removed.map((r) => String(r?.name || "").trim()).filter(Boolean);
      const before = (described.layout.anchors || []).length;
      described.layout.anchors = (described.layout.anchors || []).filter((a) => {
        const n = String(a?.name || "").trim();
        return !n || !names.some((r) => n === r || n.includes(r) || r.includes(n));
      });
      this.addEvent(
        job,
        eventType,
        `${tag}布局审计：以场景底图为准剔除 ${before - (described.layout.anchors || []).length} 个图中不存在的参照物（${removed
          .map((r) => `${r.name}：${r.reason || "图中不存在"}`)
          .join("；")}）`,
      );
    }
    const unresolved = (audit.unresolved || []).filter(Boolean);
    if (audit.ok && !unresolved.length) {
      this.addEvent(
        job,
        eventType,
        `${tag}布局↔底图审计通过（参照物与画面实物一致${removed.length ? "，已剔除幻觉项" : ""}）`,
      );
      return { forceConfirm: false, anchorsRemoved: removed.length > 0 };
    }
    const issues = [
      ...(removed.length ? [`${removed.length} 个参照物与底图不符，已按图剔除`] : []),
      ...unresolved,
    ];
    this.addEvent(
      job,
      "warning",
      `${tag}布局与场景底图存在矛盾：${issues.join("；")}——以底图为准，无法自动裁决的部分交总控/人工把关，绝不静默硬合成`,
    );
    if (agent.isAgentConfigured(job.settings) && job.settings.agent?.consultOnFallback !== false) {
      const fallbackIdx = segmentIndex == null ? this.findSegmentIndexByScene(job, sceneName) : null;
      const effectiveIdx = segmentIndex != null ? segmentIndex : fallbackIdx;
      const consulted = await agent.agentConsult({
        job,
        settings: job.settings,
        kind: "layoutConflict",
        materials: {
          // 段号/镜头号必须带上：否则求助标题显示「段 ?/31」，总控指令无法精确落到具体段。
          segmentIndex: effectiveIdx,
          segmentTitle: segmentTitle || (effectiveIdx != null ? String(job.segments?.[effectiveIdx]?.title || "") : ""),
          sceneName,
          layoutBrief: String(layoutBrief || "").slice(0, 600),
          verifyIssues: issues.join("；"),
          framePath: path.join(UPLOADS_DIR, sceneImage.filename),
          question: `位置图布局与场景底图矛盾（如上，附图即场景底图）。relax＝接受已按图清洗的布局继续（仍强制人工确认）；adjustLayout＝给出改布局方向；degrade/none＝停止任务交人工。`,
        },
        onEvent: (m) => this.addEvent(job, "agent", m),
      });
      const action = consulted?.decision?.action;
      if (action === "degrade" || action === "none") {
        // 布局与底图矛盾、总控也裁不了：走集中判定——这是"团队自己能再改/只能接受"的内部问题 →
        // 带风险放行（登记 knownRisks + warning），并**保留强制人工确认门**（下面照旧 forceConfirm:true），
        // 绝不静默硬合成；不再停拍把问题甩给投资人。
        await this.escalateOrRework(job, {
          title: `${tag}布局↔底图`,
          stage: "position",
          reason: `布局与底图矛盾无法裁决：${issues.join("；").slice(0, 200)}`,
          items: issues.slice(0, 10),
        });
      }
    }
    return { forceConfirm: true, anchorsRemoved: removed.length > 0 };
  }
};
