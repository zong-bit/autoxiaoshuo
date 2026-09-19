// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import { gpuGroupForUrl, withGpuQueue } from "../gpuQueue.js";
import { pickCharacterImage } from "../text.js";
import { bypassModelAttentionBackend } from "../workflow.js";
import { matchSceneImage } from "./chains.js";
import { resolveSegmentCharacters } from "./dialogue.js";

export const cameraHelpersMethods = {
  async runSegment(job, segment, index, promptResult, worker = null, options = {}) {
    const workerBaseUrl = worker?.baseUrl || job.settings.comfyui?.baseUrl;
    const group = gpuGroupForUrl(workerBaseUrl);
    return await withGpuQueue(group, () => this.runSegmentInner(job, segment, index, promptResult, worker, options), {
      label: `视频渲染·${worker?.name || "主节点"}`,
      // 极速验证优先出队：验证跑得快且卡着流水线，不能排在正片后面
      priority: options.pass === "validate" ? "high" : undefined,
      onQueued: ({ ahead }) =>
        this.addEvent(
          job,
          "status",
          `同机 GPU 忙碌（${group === "local" ? "本机" : group}），本段视频已排队（前方 ${ahead} 个任务）`,
        ),
    });
  }
,
  async adaptWorkflowForWorker(job, client, worker, workflow) {
    let available;
    try {
      available = await client.availableNodeTypes();
    } catch {
      return workflow;
    }
    const usedTypes = [...new Set(Object.values(workflow).map((node) => node?.class_type).filter(Boolean))];
    const missing = usedTypes.filter((type) => !available.has(type));
    if (!missing.length) return workflow;
    const workerName = worker?.name || client.baseUrl;
    const warned = (job.nodeTypeWarned ||= new Set());
    const warnKey = `${workerName}`;
    const shouldWarn = !warned.has(warnKey);
    let result = workflow;
    const bypassable = missing.filter((type) => type === "ModelAttentionBackend");
    if (bypassable.length) {
      result = bypassModelAttentionBackend(workflow);
      if (shouldWarn) {
        warned.add(warnKey);
        this.addEvent(
          job,
          "warning",
          `渲染节点「${workerName}」的 ComfyUI 版本较旧，不支持 ${bypassable.join("、")}，已自动绕过该节点改用默认注意力后端（渲染可能稍慢）`,
          { worker: workerName, bypassed: bypassable },
        );
      }
    }
    const fatal = missing.filter((type) => type !== "ModelAttentionBackend");
    if (fatal.length && !warned.has(`${warnKey}|fatal`)) {
      warned.add(`${warnKey}|fatal`);
      this.addEvent(
        job,
        "warning",
        `渲染节点「${workerName}」缺少节点类型：${fatal.join("、")}。本段提交大概率会被 ComfyUI 拒绝，需要更新该节点的 ComfyUI 或安装对应自定义节点`,
        { worker: workerName, missing: fatal },
      );
    }
    return result;
  }
,
  buildOpeningFramePlan(job) {
    const segment = job.segments?.[0];
    if (!segment) return null;
    const imageList = job.images || [];
    const sceneImage = matchSceneImage(imageList, segment.scene);
    const characterImages = imageList.filter((image) => image.kind === "character");
    // 出场人物以角色简表 cast 为准过滤（与链首 resolveSegmentCharacters 同口径）：
    // 剧本直入的 characters 列表可能混入台词误判名（如整句台词），不过滤会导致位置图绑定失败而静默跳过
    const castNames = (job.cast || []).map((c) => String(c.name || "").trim()).filter(Boolean);
    const declaredCharacters = resolveSegmentCharacters(segment, castNames);
    const characterRefs = [];
    for (const name of declaredCharacters) {
      const image = pickCharacterImage(
        characterImages,
        name,
        `${segment.storyText || ""} ${segment.globalNotes || ""}`,
      );
      if (image && !characterRefs.some((item) => item.id === image.id)) {
        characterRefs.push({ image, name });
      }
    }
    const unmatchedNames = declaredCharacters.filter(
      (name) => !characterRefs.some((item) => item.name === name),
    );
    const images = [sceneImage, ...characterRefs.map((item) => item.image)].filter(Boolean);
    if (!images.length) return null;
    return { segment, sceneImage, characterImages, declaredCharacters, unmatchedNames, characterRefs, images };
  }
};
