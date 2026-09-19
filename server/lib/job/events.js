// 期7：从 jobs.js 拆出的 JobManager 方法（mixin 到原型，this 调用点零改动）。
import { llmStreamStore } from "../llm.js";

// 程序化阶段（本体不产出 LLM 正文，卡片只能靠执行日志填内容）：P1 场景图补全 / P2 缺失资产出图 /
// P3 转场落地·过渡图 / P4 开场帧·位置图。它们的日志按**当前阶段上下文**归位（见 addEvent）：
// 这四步都在 _runStep 的流式上下文里跑，上下文里带着 stage，天然知道自己属于哪张卡片。
// 不能按事件类型硬编码——P3 与 P4 发的是同一个 opening_frame 类型，按类型必然归错卡片。
const PROGRAMMATIC_STAGES = new Set(["sceneImages", "assets", "transition", "position"]);

// P5 视频渲染 / P6 画面校验 / P7 正片渲染·尾帧修复不走 _runStep（直接在链循环里发事件），
// 上下文里没有 stage，只能按事件类型归属。高频的 comfy_progress 刻意不列：
// 采样每步都发，会把卡片那点显示窗口冲成清一色的进度数字。
const STAGE_OF_EVENT = {
  segment_started: "render",
  segment_completed: "render",
  comfy_started: "render",
  chain_started: "render",
  process_checking: "check",
  process_validation: "check",
  tail_checking: "check",
  tail_validation: "check",
  // P6 重试期间的行（"校验未通过，正在按问题重写提示词…"）：此前这几个类型不在表里，
  // 只有底部日志能看到，P6 卡片一直停在最上面那行"正在校验…"，看起来像卡住（用户 2026-09-18 报障）。
  check_retry: "check",
  process_retry: "check",
  tail_retry: "check",
  tail_prediction_revised: "check",
  qc_passed: "check",
  qc_failed: "check",
  segment_rendered: "finalize",
  tail_repairing: "finalize",
  tail_repaired: "finalize",
};

export const eventsMethods = {
  addEvent(job, type, message, data = {}) {
    // /api/segment 等入口用临时任务对象（无 events/listeners），只跑解析不落日志
    if (!Array.isArray(job.events) || !job.listeners) return;
    const event = { type, message, data, at: new Date().toISOString() };
    job.events.push(event);
    job.updatedAt = event.at;
    if (job.events.length > 500) job.events.splice(0, job.events.length - 500);
    const payload = JSON.stringify({ type: "event", event });
    for (const listener of job.listeners) {
      try {
        listener.write(`event: message\ndata: ${payload}\n\n`);
      } catch {
        job.listeners.delete(listener);
      }
    }
    // 程序化阶段的卡片没有 LLM 正文可显示，把执行日志推进同一通道，卡片才有实时内容
    //（用户 2026-09-15：「P5P6P7 这些不显示任何输出内容啊」「他妈没说 P8 是吧」）。
    // 有 LLM 正文的阶段（A 系列、P8 终检）不推：它们的卡片本来就有内容，混日志反而把正文挤掉。
    const ctxStage = llmStreamStore?.getStore?.()?.stage;
    const stageForLine =
      ctxStage && PROGRAMMATIC_STAGES.has(ctxStage) ? ctxStage : STAGE_OF_EVENT[type];
    if (stageForLine) this.pushStageLine(job, stageForLine, message);
    if (type !== "comfy_progress") this.schedulePersist(job);
  }
,
  // 把一行执行日志推进 agent_stream（客户端按 stage 累积，显示在该阶段卡片里）
  pushStageLine(job, stageId, line) {
    const text = String(line || "").trim();
    if (!text || !job.listeners) return;
    this.emitEphemeral(job, "agent_stream", {
      stage: stageId,
      title: "",
      content: `${text}\n`,
      reasoning: "",
    });
  }
,
  // 瞬态事件：只推给在线订阅者（SSE），不进 events 日志、不落盘。
  // 用于总控对话流式 token 等高频增量，避免污染运行日志。
  emitEphemeral(job, type, data = {}) {
    if (!job.listeners) return;
    const payload = JSON.stringify({ type: "event", event: { type, message: "", data, ephemeral: true, at: new Date().toISOString() } });
    for (const listener of job.listeners) {
      try {
        listener.write(`event: message\ndata: ${payload}\n\n`);
      } catch {
        job.listeners.delete(listener);
      }
    }
  }
,
  // 停拍请示/内部返工的**兼容入口**：此前这里的 15 个调用点会直接停拍（把问题甩给投资人），
  // 现已全部改走 escalateOrRework（见 escalation.js 的集中判定）。保留本方法只为老调用点/插件不炸：
  // 它内部同样过集中判定——investor 才停拍，internal 一律内部返工 + 带风险放行（不停拍、不静默）。
  async agentStopForUnsolved(job, reason, meta = {}) {
    return this.escalateOrRework(job, { ...meta, reason: String(reason || "总控判定无法解决") });
  }
,
  subscribe(id, response) {
    const job = this.get(id);
    if (!job) return false;
    response.writeHead(200, {
      "Content-Type": "text/event-stream; charset=utf-8",
      "Cache-Control": "no-cache",
      Connection: "keep-alive",
    });
    response.write(
      `event: snapshot\ndata: ${JSON.stringify({ type: "snapshot", job: this.publicJob(job) })}\n\n`,
    );
    job.listeners.add(response);
    const heartbeat = setInterval(() => {
      response.write(`: heartbeat\n\n`);
    }, 15000);
    response.on("close", () => {
      clearInterval(heartbeat);
      job.listeners.delete(response);
    });
    return true;
  }
,
  async run(job) {
    const previous = this.chain;
    let release;
    this.chain = new Promise((resolve) => {
      release = resolve;
    });
    await previous;
    try {
      return await this.runNow(job);
    } finally {
      release();
    }
  }
};
