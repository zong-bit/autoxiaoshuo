// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { ComfyClient } from "../comfy.js";
import { cancelActiveLlmRequests } from "../llm.js";
import { JOBS_DIR, UPLOADS_DIR, loadSettings, resolveOutputDir } from "../settings.js";
import { listImages } from "../store.js";
import { collectCastNames, syncDialogueFields } from "./dialogue.js";
import { validateTailFrame } from "./tailFrame.js";

// ———— 取消时"真停"渲染机（GPU 侧）————
// 背景：cancel() 过去只 abort 了 Node 侧的等待信号，**从没通知过 ComfyUI** ——
// 于是用户点了停止，GPU 上那一脚照跑到底（实测任务 be5b17d8：取消后 8f862763 仍在 3080ti 上跑满 15.08s），
// 表现出来就是"发送的停止没有真正停止"，只能反复点。

// 从 /queue 条目里取 prompt id。标准 ComfyUI 的条目形如
// [序号, prompt_id, 工作流, extra_data, 输出节点]（prompt_id 在第二个元素），
// 别的封装也可能把 prompt_id 放第一个元素、或整条就是对象——几种形态都兜住，
// 认不出来就返回空（宁可少停一个，也绝不误停别人的任务）。
function queueEntryPromptId(item) {
  if (Array.isArray(item)) {
    for (const slot of [item[1], item[0]]) {
      if (typeof slot === "string" && slot) return slot;
      if (slot && typeof slot === "object" && typeof slot.prompt_id === "string") return slot.prompt_id;
    }
    return "";
  }
  return String(item?.prompt_id || "");
}

function queueEntryWorkflow(item) {
  if (Array.isArray(item)) return item[2] || null;
  return item?.prompt || null;
}

// 本任务的 prompt id 白名单：① 结果里已落库的段；② comfy_started 事件（run 期唯一记录
// "在途 prompt 提交到哪台节点"的地方）。事件日志只留最近 500 条，滚掉的由最近提交快照兜底。
function collectJobPromptIds(job) {
  const ids = new Map(); // promptId → 节点地址（null＝未知）
  const put = (id, baseUrl) => {
    const key = String(id || "").trim();
    if (!key) return;
    const url = baseUrl ? String(baseUrl).replace(/\/+$/, "") : null;
    if (!ids.has(key) || url) ids.set(key, url || ids.get(key) || null);
  };
  for (const result of job.results || []) put(result?.comfyPromptId, null);
  for (const event of job.events || []) {
    if (event?.type === "comfy_started") put(event.data?.promptId, event.data?.baseUrl);
  }
  return ids;
}

// data/submitted_<promptId>.json 是 ComfyClient.submit 每次提交时落盘的工作流快照。
// 只按 mtime 挑"本任务开始之后写过的"再读内容：data 目录已积累 800+ 个快照，
// 全量读取会让"点取消"这个交互路径白等好几秒。
async function collectRecentSubmittedPromptIds(job) {
  const dir = path.join(process.cwd(), "data"); // 与 comfy.js 落盘位置保持一致
  const since = Date.parse(job.createdAt || "") || 0;
  let names = [];
  try {
    names = await fs.readdir(dir);
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    if (!name.startsWith("submitted_") || !name.endsWith(".json")) continue;
    const full = path.join(dir, name);
    const stat = await fs.stat(full).catch(() => null);
    if (!stat || stat.mtimeMs < since) continue;
    const body = await fs.readFile(full, "utf8").catch(() => "");
    if (!body.includes(String(job.id))) continue;
    out.push(name.slice("submitted_".length, -".json".length));
  }
  return out;
}

// 只认"工作流里嵌着本任务 id"这两个已知落点：输出目录 MiniMaxH3/<jobId>（workflow.js:188）
// 与参考图上传名 <jobId>_refN.png / <jobId>_posN.png（segmentRender.js、positionSynth.js）。
// 不用裸 job.id 全串匹配：别的任务完全可能引用本任务的素材，那样会误删误中断。
function workflowBelongsToJob(job, workflow) {
  if (!workflow) return false;
  let text = "";
  try {
    text = JSON.stringify(workflow);
  } catch {
    return false;
  }
  const id = String(job.id || "");
  return Boolean(id) && (text.includes(`MiniMaxH3/${id}`) || text.includes(`${id}_`));
}

// 通知渲染机停：本任务正在跑的 → 中断；本任务在排队的 → 按 id 清出队列（只删本任务的 id）。
// /interrupt 是**节点级**操作（ComfyUI 没给它 prompt 参数，中断的就是那台机器当前在跑的那个），
// 所以必须先确认跑着的确实是本任务才敢调——否则等于把别人正在渲染的片子一起打断。
async function notifyComfyCancel(job) {
  const settings = job.settings || (await loadSettings());
  const knownIds = collectJobPromptIds(job);
  for (const id of await collectRecentSubmittedPromptIds(job)) {
    if (!knownIds.has(id)) knownIds.set(id, null);
  }
  const baseUrls = [
    ...new Set(
      [
        settings.comfyui?.baseUrl,
        ...(settings.comfyui?.nodes || []).map((node) => node?.baseUrl),
        ...knownIds.values(),
      ]
        .map((url) => String(url || "").replace(/\/+$/, ""))
        .filter(Boolean),
    ),
  ];
  if (!baseUrls.length) return { interrupted: 0, deleted: 0, errors: ["未配置 ComfyUI 地址"] };
  let interrupted = 0;
  let deleted = 0;
  const errors = [];
  for (const baseUrl of baseUrls) {
    const client = new ComfyClient(baseUrl);
    let queue = null;
    try {
      queue = await client.requestJson(`${baseUrl}/queue`);
    } catch (error) {
      errors.push(`${baseUrl} 队列查询失败：${error.message}`);
      continue;
    }
    const running = [];
    const pending = [];
    for (const [list, bucket] of [
      [queue?.queue_running, running],
      [queue?.queue_pending, pending],
    ]) {
      for (const item of Array.isArray(list) ? list : []) {
        const promptId = queueEntryPromptId(item);
        if (!promptId) continue;
        if (!knownIds.has(promptId) && !workflowBelongsToJob(job, queueEntryWorkflow(item))) continue;
        bucket.push(promptId);
      }
    }
    if (pending.length) {
      try {
        await client.requestJson(`${baseUrl}/queue`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ delete: pending }),
        });
        deleted += pending.length;
      } catch (error) {
        errors.push(`${baseUrl} 清队列失败：${error.message}`);
      }
    }
    if (running.length) {
      try {
        await client.requestJson(`${baseUrl}/interrupt`, { method: "POST" });
        interrupted += running.length;
      } catch (error) {
        errors.push(`${baseUrl} 中断失败：${error.message}`);
      }
    }
  }
  return { interrupted, deleted, errors };
}

// 任务落盘字段白名单（persistJob 用）。
const PERSIST_FIELDS = [
  "id", "createdAt", "updatedAt", "status", "story", "notes", "images",
  "settings", "options", "segments", "currentSegmentIndex", "currentPrompt",
  "currentPromptConstraintsLength",
  "currentRefs", "results", "initialStartFramePath", "initialStartFrameUrl", "positionAnchorImage",
  "scenePositionAnchors",
  "lastFramePath", "lastFrameFileUrl", "lastVideoPath", "lastVideoFileUrl",
  "progress", "error", "cancelled", "voiceRefComfyNames", "comfyProgress",
  "agentState", "agentStopped",
  // 资产方案：props=第三期道具清单；assetPromptOverrides=尚未有图资产的用户自定义提示词暂存
  "props", "assetPromptOverrides",
  // 多Agent流水线：registries=七类注册表快照；pipeline=各阶段状态（DAG 断点恢复用）
  "registries", "pipeline",
  // 用户手填的角色表（原文 + 模型读出的结构化 cast）：不落盘的话，任务中途重启后
  // A7 那份"最权威的声线来源"就没了，身高/年龄也会一起丢
  "cast", "castText",
  // 用户显式指定的风格总纲（如"赛博朋克，全员义体化"）：A0 的最高优先级依据，
  // 同样必须落盘，否则重启后重跑 A0 会丢掉用户的显式要求、退回模型自行推断
  "styleGuide",
  // 带风险放行时登记的已知风险（验收门判定停滞/会诊 accept/质检带风险通过都会写它）。
  // 不落盘的后果：客户端看不到、重启就丢 —— 而我们刚刚才把"阻断才拦、其余带备注放行"
  // 作为解决"永远跑不完"的主要手段，放行记录丢了等于风险无人知晓。
  "knownRisks",
  // 已裁定的剧本疑点指纹（编剧裁定 source＝剧本无误的那些）。不落盘的后果：任务重启就丢，
  // A12 下一轮又会把同一批分歧重报给编剧，编剧一轮轮回"剧本已正确录入"，永远打转。
  "disputeRulings",
  // 各验收门上一轮报过的阻断缺陷（按阶段存档）。不落盘的后果：任务一重启，门的记忆归零，
  // 验收员"重新开庭"把同一个缺陷换个说法再报一遍（实测第16段同一缺陷一夜被报三次）。
  "gateDefectMemory",
  // 台词归属的定稿指纹（依据＝分段原文+剧本+角色表）。有了它，"依据没变就不重判"才能跨重启生效，
  // 否则每次恢复都会把已经过质检的归属整体推倒重掷骰子。
  "dialogueBasis",
      // 缺图条目的段分留档（A9 程序推导）：A9 的验收门要拿它核对"出场段"，重启后续跑若丢了这个
      // 就会退回读段上旧数据 → 又出现"标注的段与真正出场的段不符"的假缺陷
      "imagePromptCoverage",
      // 场景世界位置布局（P1 由模型推断、程序画图）：这是"场景之间到底连不连得上"的权威依据，
      // 也要喂给 A6 转场设计；重启后若丢了就得重新烧一次推断（而且位置会变，图与文本对不上）
      "sceneMapWorld",
      // 地点层房间几何（场景卡 → 尺寸/层高/门洞/家具，米制）：3D 预演搭建与角色走位都要用；
      // 重启后若丢了就得重新烧一次推断，而且尺寸会变、与已看到的 3D 对不上
      "sceneLayouts",
  // 各验收门"已通过验收"的产物指纹（按阶段存档）。跨重启生效：产物逐字节没变就直接跳过复验，
  // 不再反复在同一件事上烧算力（用户实测的痛点："每次恢复任务都要重新跑校验"）。
  "stageVerified",
];

export const lifecycleMethods = {
  schedulePersist(job, delayMs = 3000) {
    if (job.persistTimer) return;
    job.persistTimer = setTimeout(() => {
      job.persistTimer = null;
      this.persistJob(job).catch(() => {});
    }, delayMs);
    if (job.persistTimer.unref) job.persistTimer.unref();
  }
,
  async persistJob(job) {
    if (!job?.id) return;
    // 布局重合成的临时任务不落盘：否则 jobs 目录堆积 reblock_* 垃圾记录、前端任务列表混入假任务
    if (String(job.id).startsWith("reblock_")) return;
    const snapshot = {};
    for (const key of PERSIST_FIELDS) {
      if (job[key] !== undefined) snapshot[key] = job[key];
    }
    snapshot.updatedAt = new Date().toISOString();
    snapshot.events = (job.events || []).slice(-300);
    const jobDir = path.join(JOBS_DIR, job.id);
    await fs.mkdir(jobDir, { recursive: true });
    await fs.writeFile(
      path.join(jobDir, "job.json"),
      JSON.stringify(snapshot),
      "utf8",
    );
  }
,
  async loadPersisted() {
    let entries = [];
    let restored = 0;
    try {
      entries = await fs.readdir(JOBS_DIR, { withFileTypes: true });
    } catch {
      return 0;
    }
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      let snapshot = null;
      try {
        snapshot = JSON.parse(
          await fs.readFile(path.join(JOBS_DIR, entry.name, "job.json"), "utf8"),
        );
      } catch {
        continue;
      }
      if (!snapshot?.id) continue;
      const job = {
        ...snapshot,
        controller: new AbortController(),
        listeners: new Set(),
        events: Array.isArray(snapshot.events) ? snapshot.events : [],
        persistTimer: null,
      };
      if (job.status === "running" || job.status === "queued") {
        job.status = "interrupted";
        job.events.push({
          type: "warning",
          message: "服务重启，任务已中断；已完成的段落与进度已恢复，可从断点继续生成",
          data: {},
          at: new Date().toISOString(),
        });
      }
      if (Array.isArray(job.segments)) {
        // 历史脏数据兜底：稀疏数组序列化留下的 null 元素会让客户端 applyJob 读到 null 直接崩
        // （NoSuchMethodError '[]' called on null）。正常流程已不会再产生（见 enrichSegments 补洞）。
        const valid = job.segments.filter((s) => s && typeof s === "object");
        if (valid.length !== job.segments.length) {
          job.segments = valid.length ? valid : null;
        }
      }
      if (Array.isArray(job.segments)) {
        const castNames = collectCastNames(job.segments);
        job.segments = job.segments.map((segment) => {
          if (segment?.dialogueManual === true) return segment;
          const details = Array.isArray(segment?.dialogueDetails) ? segment.dialogueDetails : [];
          const hasUnattributed = details.some((item) => item?.text && !item?.speaker);
          return hasUnattributed ? syncDialogueFields(segment, castNames) : segment;
        });
      }
      this.jobs.set(job.id, job);
      restored += 1;
    }
    return restored;
  }
,
  async createJob(input = {}) {
    const settings = await loadSettings();
    // 前端传入的图片可能是过期副本（缺 humanConfirmed/布局指纹等运行期元数据）——
    // 与图片库按 id 合并、库记录优先，保证新任务从权威状态出发：
    // 已人工确认的位置图才能被复用判定命中，而不是被当成未确认图删除重做。
    const libraryImages = await listImages();
    const libraryById = new Map(libraryImages.map((image) => [image.id, image]));
    const images = (input.images || libraryImages).map(
      (image) => libraryById.get(image.id) || image,
    );
    const startingFrame =
      Number(input.startIndex || 0) === 0
        ? images.find((image) => image.kind === "startFrame") ||
          images.find((image) => image.kind === "lastFrame")
        : null;
    const job = {
      id: crypto.randomUUID().slice(0, 8),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "queued",
      story: input.story || "",
      notes: input.notes || "",
      images,
      settings,
      options: {
        engine: input.engine || (settings.app.demoMode ? "demo" : "comfy"),
        defaultDuration: Number(input.defaultDuration ?? settings.generation.defaultDuration),
        startIndex: Number(input.startIndex ?? 0),
        maxRefImages: Number(input.maxRefImages ?? settings.generation.maxRefImages ?? 9),
        pipeline: String(input.pipeline || settings.generation?.pipeline || "minimal"),
        // 动作迁移必然需要跨段接续（尾帧→首帧 + lastVideo 运动上下文 + 潜空间接续）
        useRefVideo: input.pipeline === "actionMigrate"
          ? true
          : Boolean(input.useRefVideo ?? settings.generation?.useRefVideo ?? false),
        useLastFrame: input.pipeline === "actionMigrate"
          ? true
          : Boolean(input.useLastFrame ?? settings.generation.useLastFrame),
        singleSegment: Boolean(input.singleSegment),
        fullAuto: Boolean(input.fullAuto),
      },
      segments: Array.isArray(input.segments) ? input.segments : null,
      // 角色表：小说模式下用户手填的角色清单原文；结构化 cast 由 A2 阶段开头的
      // 「演员统筹」用模型读取后写入（不用正则解析）
      cast: Array.isArray(input.cast) ? input.cast : [],
      castText: typeof input.castText === "string" ? input.castText : "",
      // 风格总纲：用户显式指定的全片视觉/世界观指导，注入 A0 时优先级最高
      styleGuide: typeof input.styleGuide === "string" ? input.styleGuide : "",
      currentSegmentIndex: null,
      currentPrompt: null,
      currentRefs: [],
      results: [],
      initialStartFramePath: startingFrame ? path.join(UPLOADS_DIR, startingFrame.filename) : null,
      initialStartFrameUrl: startingFrame ? startingFrame.url : null,
      lastFramePath: typeof input.lastFramePath === "string" ? input.lastFramePath : null,
      lastFrameFileUrl: typeof input.lastFrameFileUrl === "string" ? input.lastFrameFileUrl : null,
      lastVideoPath: typeof input.lastVideoPath === "string" ? input.lastVideoPath : null,
      lastVideoFileUrl: typeof input.lastVideoFileUrl === "string" ? input.lastVideoFileUrl : null,
      progress: { current: 0, total: 0 },
      error: null,
      cancelled: false,
      // 总控 Agent 状态：惰性——默认 null，首次激活（对话/求助）时才初始化，零 token 消耗
      agentState: null,
      controller: new AbortController(),
      listeners: new Set(),
      events: [
        {
          type: "status",
          message: "任务已创建",
          data: {},
          at: new Date().toISOString(),
        },
      ],
    };
    if (job.segments && job.notes) {
      const castNames = collectCastNames(job.segments);
      job.segments = job.segments.map((segment) =>
        syncDialogueFields({ ...segment, globalNotes: segment.globalNotes || job.notes }, castNames),
      );
    } else if (job.segments) {
      const castNames = collectCastNames(job.segments);
      job.segments = job.segments.map((segment) => syncDialogueFields(segment, castNames));
    }
    this.jobs.set(job.id, job);
    return job;
  }
,
  async createHqJob(sourceId) {
    const id = String(sourceId || "").trim();
    if (!id) throw new Error("缺少源任务 ID");
    const sourceDir = path.join(JOBS_DIR, id);
    let source = this.jobs.get(id) || null;
    if (!source) {
      try {
        source = JSON.parse(await fs.readFile(path.join(sourceDir, "job.json"), "utf8"));
      } catch {
        throw new Error(`找不到源任务 ${id} 的数据`);
      }
    }
    if (source.options?.engine === "demo") throw new Error("演示任务不支持高清直出");
    if (!Array.isArray(source.segments) || !source.segments.length) {
      throw new Error("源任务没有分段数据，无法高清直出");
    }
    let available = 0;
    for (let i = 0; i < source.segments.length; i += 1) {
      try {
        await fs.access(path.join(sourceDir, `replay_seg_${String(i + 1).padStart(2, "0")}.json`));
        available += 1;
      } catch {
        // 该段无复用数据。
      }
    }
    if (!available) {
      throw new Error("源任务没有可复用的渲染数据：需要先用当前版本工作流生成一次（旧任务缺少 replay 文件）");
    }
    const settings = await loadSettings();
    const clonedSettings = structuredClone(source.settings || settings);
    clonedSettings.generation = {
      ...(clonedSettings.generation || {}),
      quality: "final",
      validateProcess: false,
      validateTailFrame: false,
    };
    const job = {
      id: crypto.randomUUID().slice(0, 8),
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      status: "queued",
      story: source.story || "",
      notes: source.notes || "",
      images: Array.isArray(source.images) ? source.images : [],
      settings: clonedSettings,
      options: {
        engine: source.options?.engine || "comfy",
        defaultDuration: Number(source.options?.defaultDuration ?? 10),
        useLastFrame: false,
        startIndex: 0,
        maxRefImages: Number(source.options?.maxRefImages ?? 9),
        pipeline: "minimal",
        useRefVideo: false,
        singleSegment: false,
        fullAuto: false,
        hqFrom: id,
      },
      segments: source.segments.map((segment) => ({ ...segment })),
      currentSegmentIndex: null,
      currentPrompt: null,
      currentRefs: [],
      results: [],
      initialStartFramePath: source.initialStartFramePath || null,
      initialStartFrameUrl: source.initialStartFrameUrl || null,
      lastFramePath: null,
      lastFrameFileUrl: null,
      lastVideoPath: null,
      lastVideoFileUrl: null,
      progress: { current: 0, total: available },
      error: null,
      cancelled: false,
      controller: new AbortController(),
      listeners: new Set(),
      events: [
        {
          type: "status",
          message: `高清直出任务已创建：复用任务 ${id} 已验证的 ${available} 段提示词与参考图`,
          data: { hqFrom: id },
          at: new Date().toISOString(),
        },
      ],
    };
    this.jobs.set(job.id, job);
    return job;
  }
,
  get(id) {
    return this.jobs.get(id) || null;
  }
,
  list() {
    return [...this.jobs.values()]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .map((job) => this.publicJob(job));
  }
,
  async deleteJob(id, { deleteExports = true } = {}) {
    const key = String(id || "").trim();
    if (!key || !/^[a-zA-Z0-9_-]+$/.test(key)) throw new Error("无效的任务 ID");
    const live = this.jobs.get(key) || null;
    if (live && ["running", "queued", "segmenting", "generating"].includes(live.status)) {
      throw new Error("任务正在运行，请先取消再删除");
    }
    const jobDir = path.join(JOBS_DIR, key);
    let snapshot = live;
    if (!snapshot) {
      try {
        snapshot = JSON.parse(await fs.readFile(path.join(jobDir, "job.json"), "utf8"));
      } catch {
        snapshot = null;
      }
    }
    const dirExists = await fs
      .stat(jobDir)
      .then(() => true)
      .catch(() => false);
    if (!snapshot && !dirExists) throw new Error("任务不存在或已删除");
    if (live) this.jobs.delete(key);
    const removed = [];
    if (dirExists) {
      await fs.rm(jobDir, { recursive: true, force: true });
      removed.push(jobDir);
    }
    if (deleteExports) {
      try {
        const settings = snapshot?.settings || (await loadSettings());
        const exportDir = path.join(resolveOutputDir(settings), key);
        await fs.rm(exportDir, { recursive: true, force: true });
        removed.push(exportDir);
      } catch {
        // 导出目录可能不存在。
      }
    }
    return { removed, hadResults: Boolean(snapshot?.results?.length) };
  }
,
  // 恢复已取消/中断的任务：清掉旧 AbortController（cancel() abort 过的 signal 是死的，
  // LLM/ComfyUI 请求会立刻被拒），从断点续跑。segments/skeleton 等已落盘的进度由
  // runNow/各阶段的幂等检查复用，不会重头来。运行中任务调用是空操作（返回 true）。
  resume(id) {
    const job = this.get(id);
    if (!job || !["cancelled", "interrupted", "failed"].includes(job.status)) return false;
    job.cancelled = false;
    // 清掉上次的失败冻结标记：否则续跑成功收尾时仍按 agentStopped 判成 failed
    job.agentStopped = null;
    job.controller = new AbortController();
    // 旧门/控制器已被 cancel() resolve/abort，清掉避免幽灵引用；awaiting* 保留让前端状态一致
    job.positionGates = [];
    for (const controller of job.reblockControllers || []) {
      try {
        controller.abort();
      } catch {}
    }
    job.reblockControllers = [];
    this.addEvent(job, "status", `任务恢复，从断点继续（已完成进度复用）`);
    this.run(job).catch(() => {});
    return true;
  }
,
  cancel(id) {
    const job = this.get(id);
    if (!job) return false;
    job.cancelled = true;
    job.controller.abort();
    for (const gate of job.positionGates || []) {
      gate.resolve({ action: "cancelled" });
    }
    job.positionGates = [];
    job.awaitingPositionConfirms = [];
    job.positionGatePromises = {};
    // 布局重合成（reblock）跑在后台、不挂在任务控制器上——取消任务时必须一并中止，
    // 否则任务已 cancelled，合成还在白烧 GPU 且弹窗永远等不到新图。
    for (const controller of job.reblockControllers || []) {
      try {
        controller.abort();
      } catch {
        // 重复 abort 无害。
      }
    }
    job.reblockControllers = [];
    cancelActiveLlmRequests();
    this.addEvent(job, "status", "正在取消任务并通知模型端停止生成…");
    if (job.status === "running" || job.status === "queued") {
      job.status = "cancelled";
      this.addEvent(job, "status", "任务已取消");
    }
    if (!job._cancelWatchdog) {
      job._cancelWatchdog = setTimeout(() => {
        if (job.status === "running" || job.status === "queued") {
          job.status = "cancelled";
          cancelActiveLlmRequests();
          this.addEvent(job, "status", "任务已强制取消");
        }
      }, 3000);
    }
    // 通知渲染机真停（GPU 侧）：Node 侧 abort 只是"我们不再等结果了"，渲染机上那一脚照跑到底。
    // 异步发出、不 await（cancel 是同步 API，路由要立刻回包）；失败只告警，绝不阻断取消本身。
    notifyComfyCancel(job)
      .then((result) => {
        const parts = [];
        if (result.interrupted) parts.push(`中断运行中的任务 ${result.interrupted} 个`);
        if (result.deleted) parts.push(`清掉待办 ${result.deleted} 个`);
        this.addEvent(
          job,
          "status",
          parts.length
            ? `已通知渲染机停止（${parts.join(" + ")}）`
            : "已通知渲染机停止：本任务没有正在运行或排队的渲染任务",
        );
        if (result.errors?.length) {
          this.addEvent(
            job,
            "warning",
            `通知渲染机停止时出错（取消本身已生效）：${result.errors.join("；")}`,
          );
        }
      })
      .catch((error) => {
        this.addEvent(job, "warning", `通知渲染机停止失败（取消本身已生效）：${error.message}`);
      });
    return true;
  }
,
  publicJob(job) {
    return {
      id: job.id,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      status: job.status,
      error: job.error,
      progress: job.progress,
      options: job.options,
      story: job.story,
      notes: job.notes,
      images: job.images,
      segments: job.segments,
      currentSegmentIndex: job.currentSegmentIndex,
      currentPrompt: job.currentPrompt,
      currentPromptConstraintsLength: job.currentPromptConstraintsLength || 0,
      currentRefs: job.currentRefs,
      results: job.results,
      awaitingPositionConfirms: job.awaitingPositionConfirms || [],
      awaitingPositionConfirm: (job.awaitingPositionConfirms || [])[0] || null,
      // 转场过渡图确认门（客户端浮层与位置图门共用一个列表展示）
      awaitingTransitionConfirms: job.awaitingTransitionConfirms || [],
      agentStopped: job.agentStopped || null,
      // 已知风险清单：带风险放行的地方都写它，客户端要能看到"哪些地方是带备注放过的"
      knownRisks: job.knownRisks || [],
      // 编剧已裁定"剧本无误"的疑点指纹：客户端可看到哪些分歧已被编剧拍板、不再重报
      disputeRulings: job.disputeRulings || {},
      props: job.props || [],
      // 本次任务的 LLM token 用量（云端模型按 token 计费，便于核对花费）
      llmUsage: job.llmUsage || null,
      registries: job.registries || null,
      pipeline: job.pipeline || null,
      // 3D 预演要用的两份数据（**纯旁路读取**：流水线不会写它们，也不依赖它们；
      // 房间几何由 scripts/gen-scene-layouts.mjs 按需生成，用户明确要求暂不接入生产）
      sceneMapWorld: job.sceneMapWorld || null,
      sceneLayouts: job.sceneLayouts || null,
      events: job.events.slice(-200),
    };
  }
,
  segmentPublic(segment, index) {
    return {
      index: index + 1,
      id: segment.id,
      title: segment.title,
      summary: segment.summary,
      mode: segment.mode,
      durationSeconds: segment.durationSeconds,
      scene: segment.scene || null,
      sceneDurationSeconds: segment.sceneDurationSeconds || null,
      primaryCamera: segment.primaryCamera || segment.camera || null,
      camera: segment.camera || null,
      cameraDesc: segment.cameraDesc || null,
      contentType: segment.contentType || "动作",
      tailFramePrediction: segment.tailFramePrediction || null,
      startTime: segment.startTime || null,
      endTime: segment.endTime || null,
      shots: segment.shots || [],
      characterPositions: segment.characterPositions || [],
      endingPositions: segment.endingPositions || [],
      stateChanges: segment.stateChanges || [],
      nextStateSummary: segment.nextStateSummary || null,
      timeSkip: segment.timeSkip || null,
      startUnit: segment.startUnit,
      endUnit: segment.endUnit,
      globalNotes: segment.globalNotes || null,
      characters: segment.characters || [],
      dialogueLines: segment.dialogueLines || [],
      imageIds: segment.imageIds || [],
      // 每张参考图的用途说明（id → 用途）：客户端要在分段卡片里逐张列出"这张图用来干嘛"，
      // 只给 imageIds 的话客户端只能拿到 id 数组、无从解释引用它的理由。
      // 顺序仍以 imageIds 为准（即 <Picture N> 的编号顺序），这里只是补用途字典。
      imageUsage: segment.imageUsage || {},
      imagePrompts: segment.imagePrompts || [],
      needsLastFrame: segment.needsLastFrame,
    };
  }
,
  resultPublic(result) {
    return {
      segmentIndex: result.segmentIndex,
      engine: result.engine,
      mode: result.mode,
      outputBaseName: result.outputBaseName,
      videoUrl: result.videoUrl,
      previewImageUrl: result.previewImageUrl,
      lastFrameUrl: result.lastFrameUrl,
      lastFramePath: result.lastFramePath,
      tailFrameRepaired: result.tailFrameRepaired,
      outputVideoPath: result.outputVideoPath,
      outputLastFramePath: result.outputLastFramePath,
      startFrameUsed: result.startFrameUsed,
      prompt: result.prompt,
    };
  }
};
