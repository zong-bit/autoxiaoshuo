// 取消语义冒烟（全离线）：
//   ① 点一次取消要**真停**渲染机（对正在跑的调 /interrupt、对本任务排队的按 id 清出 /queue），
//      且只碰属于本任务的 prompt（别人的任务一个都不许动）；
//   ② 取消不能被判成任务失败（不写 error、不停拍报警、不登记 knownRisks）。
// ComfyUI 用本机假 HTTP 服务顶替，绝不连真实节点——严禁中断 3080 上别人正在跑的任务。
import assert from "node:assert";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { chainLoopMethods, isJobCancelled } from "../lib/job/chainLoop.js";
import { lifecycleMethods } from "../lib/job/lifecycle.js";
import { chainValidationInitialMethods } from "../lib/job/chainValidationInitial.js";
import { handoffMethods } from "../lib/job/handoff.js";

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}
async function checkAsync(name, fn) {
  try {
    await fn();
    pass += 1;
    console.log(`  ok  ${name}`);
  } catch (e) {
    fail += 1;
    console.error(`  FAIL ${name}: ${e.message}`);
    process.exitCode = 1;
  }
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// —— 假 ComfyUI：只记录请求，返回可控的 /queue 内容 ——
const requests = [];
let queuePayload = { queue_running: [], queue_pending: [] };
let failQueue = false;
const fakeComfy = http.createServer((req, res) => {
  let body = "";
  req.on("data", (chunk) => {
    body += chunk;
  });
  req.on("end", () => {
    requests.push({ method: req.method, url: req.url, body });
    if (req.method === "GET" && req.url === "/queue" && failQueue) {
      res.writeHead(500, { "Content-Type": "text/plain" });
      res.end("boom");
      return;
    }
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(req.method === "GET" && req.url === "/queue" ? JSON.stringify(queuePayload) : "{}");
  });
});
await new Promise((resolve) => fakeComfy.listen(0, "127.0.0.1", resolve));
const FAKE_URL = `http://127.0.0.1:${fakeComfy.address().port}`;

function makeJob(id, extra = {}) {
  return {
    id,
    createdAt: new Date().toISOString(),
    status: "running",
    cancelled: false,
    controller: new AbortController(),
    events: [],
    results: [],
    settings: { comfyui: { baseUrl: FAKE_URL, nodes: [] } },
    ...extra,
  };
}

// 取消链路里只用到 get/addEvent/persistJob（其余方法对本次断言无关）
function makeLifecycleManager(job) {
  const events = [];
  const manager = {
    jobs: new Map([[job.id, job]]),
    get(id) {
      return this.jobs.get(id) || null;
    },
    addEvent(_job, type, message, data = {}) {
      events.push({ type, message, data });
    },
    schedulePersist() {},
    persistJob: async () => {},
  };
  return { manager: Object.assign(manager, lifecycleMethods), events };
}

function postOf(url) {
  return requests.filter((r) => r.method === "POST" && r.url === url);
}
function postsToQueue() {
  return requests.filter((r) => r.method === "POST" && r.url === "/queue");
}

// 场景 1：本任务一个在跑（只能靠工作流里的 MiniMaxH3/<jobId> 认出）+ 一个排队（事件里记过 id），
// 队列里还混着别人的任务 —— 期望：中断 1 次，只删本任务那个 id。
await checkAsync("取消：对本任务在跑的发 /interrupt、对排队的按 id 清队列（不碰别人的）", async () => {
  requests.length = 0;
  failQueue = false;
  const JOB_ID = "cancel01";
  const job = makeJob(JOB_ID);
  job.events.push({
    type: "comfy_started",
    message: "已提交 ComfyUI 任务 pid-pending-mine",
    data: { promptId: "pid-pending-mine", baseUrl: FAKE_URL },
    at: new Date().toISOString(),
  });
  queuePayload = {
    queue_running: [
      [0, "pid-running-mine", { "165": { class_type: "VHS_VideoCombine", inputs: { filename_prefix: `MiniMaxH3/${JOB_ID}/第01段` } } }],
      [0, "pid-other-running", { "1": { class_type: "KSampler", inputs: { seed: 7 } } }],
    ],
    queue_pending: [
      [1, "pid-pending-mine", { "1": { class_type: "KSampler", inputs: { seed: 7 } } }],
      [2, "pid-other-pending", { "1": { class_type: "KSampler", inputs: { seed: 8 } } }],
    ],
  };
  const { manager, events } = makeLifecycleManager(job);
  assert.strictEqual(manager.cancel(JOB_ID), true);
  clearTimeout(job._cancelWatchdog);
  // 通知是异步发出的：等到状态事件出现再断言
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !events.some((e) => e.message.includes("已通知渲染机停止"))) {
    await sleep(20);
  }
  assert.strictEqual(postOf("/interrupt").length, 1, "本任务在跑 → 必须发一次 /interrupt");
  const deletes = postsToQueue();
  assert.strictEqual(deletes.length, 1, "只应有一次清队列请求");
  assert.deepStrictEqual(
    JSON.parse(deletes[0].body),
    { delete: ["pid-pending-mine"] },
    "只删本任务排队的那个 prompt id，绝不能清空整队列",
  );
  const status = events.find((e) => e.message.includes("已通知渲染机停止"));
  assert.ok(status, "必须写一条已通知渲染机停止的事件");
  assert.ok(status.message.includes("中断运行中的任务 1 个"), `事件文案应报中断数：${status.message}`);
  assert.ok(status.message.includes("清掉待办 1 个"), `事件文案应报清理数：${status.message}`);
});

// 场景 2：队里跑的全是别人的任务 —— 期望：一个请求都不发（/interrupt 是节点级的，误调就打断别人的片子）
await checkAsync("取消：队列里只有别人的任务时，绝不发 /interrupt、也不清队列", async () => {
  requests.length = 0;
  const job = makeJob("cancel02");
  queuePayload = {
    queue_running: [[0, "someone-else-running", { "1": { class_type: "KSampler", inputs: { seed: 1 } } }]],
    queue_pending: [[1, "someone-else-pending", { "1": { class_type: "KSampler", inputs: { seed: 2 } } }]],
  };
  const { manager, events } = makeLifecycleManager(job);
  manager.cancel(job.id);
  clearTimeout(job._cancelWatchdog);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !events.some((e) => e.message.includes("已通知渲染机停止"))) {
    await sleep(20);
  }
  assert.strictEqual(
    requests.filter((r) => r.method !== "GET").length,
    0,
    `不应发出任何写请求（GET /queue 查询是允许的），实际：${JSON.stringify(requests)}`,
  );
  assert.ok(
    events.some((e) => e.message.includes("本任务没有正在运行或排队的渲染任务")),
    "要如实报告「本任务没在渲染机上」",
  );
});

// 场景 3：队列查询失败 —— 期望：只告警，取消本身照常生效（不阻断）
await checkAsync("取消：渲染机不可达时只告警，取消本身仍然生效", async () => {
  requests.length = 0;
  failQueue = true;
  const job = makeJob("cancel03");
  const { manager, events } = makeLifecycleManager(job);
  assert.strictEqual(manager.cancel(job.id), true);
  clearTimeout(job._cancelWatchdog);
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !events.some((e) => e.type === "warning")) {
    await sleep(20);
  }
  assert.strictEqual(job.status, "cancelled", "取消本身必须已生效");
  assert.ok(
    events.some((e) => e.type === "warning" && e.message.includes("取消本身已生效")),
    "渲染机不可达要告警且说明取消已生效",
  );
  failQueue = false;
});

// —— 取消不被判成失败：直接驱动真实的 runChainBody 后台正片分支 ——
function makeChainJob() {
  return {
    id: "cancelchain",
    createdAt: new Date().toISOString(),
    status: "running",
    cancelled: false,
    controller: new AbortController(),
    events: [],
    results: [],
    progress: { current: 0, total: 1 },
    pipeline: { stages: {} },
    segments: [{ title: "第1段", durationSeconds: 3, mode: "文戏", characterPositions: [] }],
    knownRisks: [],
    options: { engine: "comfy", startIndex: 0, fullAuto: false, pipeline: "full", defaultDuration: 3, useLastFrame: false },
    // fastValidate=true + 验证节点与链节点不同 → 正片走后台发射分支（chainLoop 410-420 那条 catch）
    settings: { generation: { fastValidate: true } },
  };
}

function makeChainManager({ onValidate }) {
  const calls = { events: [] };
  const manager = {
    addEvent(job, type, message, data = {}) {
      calls.events.push({ type, message, data });
      job.events.push({ type, message, data, at: new Date().toISOString() });
    },
    schedulePersist() {},
    persistJob: async () => {},
    async generateScenePrompt() {
      return { finalPrompt: "prompt", refs: [], mode: "文戏" };
    },
    async runSegmentWithRetries(job, segment, index, promptResult, worker, options = {}) {
      if (options.pass === "final") {
        // 模拟"用户就是在正片渲染期间点的停止"：abort 信号 + 取消哨兵错误
        job.cancelled = true;
        job.controller.abort();
        throw new Error("生成已取消");
      }
      return {
        segmentIndex: index + 1, engine: "comfy", mode: "文戏", videoPath: "v.mp4", videoUrl: "",
        lastFramePath: "f.png", lastFrameUrl: "", prompt: "p", isValidatePass: true,
      };
    },
    resolveValidationWorker: () => ({ baseUrl: "http://127.0.0.1:2", name: "验证节点" }),
    segmentPublic: (segment, index) => ({ index: index + 1, title: segment.title }),
    resultPublic: (result) => result,
    _markStage() {},
    _streamCtx: () => ({}),
    async validateSegmentRender(ctx) {
      return onValidate(ctx);
    },
    async repairFinalTailFrame() {},
    async updateRelationMemory() {},
    async markReplayCameraEligible() {},
    async drainPendingFinals() {},
  };
  // 真实的停拍/返工出口（escalateOrRework / stopForInvestor / releaseInternalWithRisk）：
  // 断言"没停拍"要看 job.agentStopped / agent_unsolved 事件，而不是看某个 stub 有没有被调
  return { manager: Object.assign(manager, chainLoopMethods, handoffMethods), calls };
}
function escalated(job, calls) {
  // "有没有停拍请示/报警"只看这两个信号（job.cancelled 在取消场景里本来就是 true，不能用它判）
  return Boolean(job.agentStopped) || calls.events.some((e) => e.type === "agent_unsolved");
}

const WORKER = { baseUrl: "http://127.0.0.1:1", name: "主节点", suffix: "" };

await checkAsync("取消：后台正片失败分支不写 error、不报警停拍", async () => {
  const job = makeChainJob();
  const { manager, calls } = makeChainManager({
    onValidate: () => ({
      result: {
        segmentIndex: 1, engine: "comfy", mode: "文戏", videoPath: "v.mp4", videoUrl: "",
        lastFramePath: "f.png", lastFrameUrl: "", prompt: "p", isValidatePass: true,
      },
      activePromptResult: { finalPrompt: "p", refs: [], mode: "文戏" },
      tailValid: true, processValid: true,
      lastProcessCheck: null, lastTailCheck: null, lastAnchorRecords: [],
      backtrackFeedback: "", autoBacktrackBudget: 0, relationAnchorEnabled: false,
    }),
  });
  const shared = { fullAuto: false, advancedPipeline: true, workers: [WORKER], pendingFinals: [] };
  await manager.runChainBody(job, { start: 0, indices: [0] }, WORKER, shared);
  // 后台正片的 catch 是在 runChainBody 返回后才跑完的（它挂在 shared.pendingFinals 上），等它落定
  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && !calls.events.some((e) => e.message.includes("用户已取消"))) {
    await sleep(20);
  }
  assert.strictEqual(
    calls.events.filter((e) => e.type === "error").length,
    0,
    `取消不得产生 error 事件，实际：${JSON.stringify(calls.events.filter((e) => e.type === "error"))}`,
  );
  assert.strictEqual(escalated(job, calls), false, "取消不得触发停拍报警（会响报警音 + 判 failed）");
  assert.deepStrictEqual(job.knownRisks, [], "取消不得被登记成已知风险");
  assert.ok(
    calls.events.some((e) => e.type === "status" && e.message.includes("用户已取消")),
    "取消要有一条明确的 status 说明",
  );
});

await checkAsync("取消：过程校验请求被 abort 导致 processValid=false 时不停拍报警", async () => {
  const job = makeChainJob();
  const { manager, calls } = makeChainManager({
    onValidate: (ctx) => {
      // 模拟 P6 校验进行中用户点了停止：signal abort → 请求异常 → processValid=false
      ctx.job.cancelled = true;
      ctx.job.controller.abort();
      return {
        result: { segmentIndex: 1, engine: "comfy", mode: "文戏", videoPath: "v.mp4", videoUrl: "", lastFramePath: "f.png", lastFrameUrl: "", prompt: "p" },
        activePromptResult: { finalPrompt: "p", refs: [], mode: "文戏" },
        tailValid: true, processValid: false,
        lastProcessCheck: null, lastTailCheck: null, lastAnchorRecords: [],
        backtrackFeedback: "", autoBacktrackBudget: 0, relationAnchorEnabled: false,
      };
    },
  });
  const shared = { fullAuto: false, advancedPipeline: true, workers: [WORKER], pendingFinals: [], finalFailures: [] };
  await manager.runChainBody(job, { start: 0, indices: [0] }, WORKER, shared);
  assert.strictEqual(calls.events.filter((e) => e.type === "error").length, 0, "取消不得写 error");
  assert.strictEqual(escalated(job, calls), false, "取消不得触发停拍报警");
  assert.ok(
    calls.events.some((e) => e.message.includes("过程校验中止") && e.message.includes("用户已取消")),
    "要有「过程校验中止：用户已取消」这类明确说明",
  );
});

await checkAsync("回归：未取消时 processValid=false → 不停拍，改为带风险放行（knownRisks + warning 留痕）", async () => {
  const job = makeChainJob();
  const { manager, calls } = makeChainManager({
    onValidate: () => ({
      result: { segmentIndex: 1, engine: "comfy", mode: "文戏", videoPath: "v.mp4", videoUrl: "", lastFramePath: "f.png", lastFrameUrl: "", prompt: "p" },
      activePromptResult: { finalPrompt: "p", refs: [], mode: "文戏" },
      tailValid: true, processValid: false,
      lastProcessCheck: null, lastTailCheck: null, lastAnchorRecords: [],
      backtrackFeedback: "", autoBacktrackBudget: 0, relationAnchorEnabled: false,
    }),
  });
  const shared = { fullAuto: false, advancedPipeline: true, workers: [WORKER], pendingFinals: [] };
  let threw = false;
  try {
    await manager.runChainBody(job, { start: 0, indices: [0] }, WORKER, shared);
  } catch {
    threw = true;
  }
  // 用户定稿：过程校验反复未过属"团队自己能再改"，不许停拍把问题甩给投资人；但必须留痕、不许静默
  assert.strictEqual(threw, false, "放行后不应再抛错（抛错＝任务失败冻结）");
  assert.strictEqual(escalated(job, calls), false, "internal 不得停拍报警");
  assert.strictEqual(job.knownRisks.length, 1, "必须登记 knownRisks");
  assert.ok(
    calls.events.some((e) => e.type === "warning" && e.message.includes("内部返工到底") && e.message.includes("过程校验")),
    `必须写一条带原因的 warning，实际：${JSON.stringify(calls.events.filter((e) => e.type === "warning"))}`,
  );
});

// —— 取消判定谓词 ——
check("取消判定：取消哨兵文本/已取消标志/abort 都算取消，真实渲染错误不算", () => {
  assert.strictEqual(isJobCancelled({ cancelled: false }, new Error("生成已取消")), true);
  assert.strictEqual(isJobCancelled({ cancelled: true }, new Error("随便什么失败")), true);
  const aborted = new AbortController();
  aborted.abort();
  assert.strictEqual(isJobCancelled({ cancelled: false, controller: { signal: aborted.signal } }, new Error("x")), true);
  assert.strictEqual(
    isJobCancelled({ cancelled: false, controller: { signal: new AbortController().signal } }, new Error("ComfyUI 执行失败：节点 KSampler OOM")),
    false,
  );
});

// —— 过程校验请求异常必须判未通过（chainValidationInitial 的 processValid 缺陷）——
await checkAsync("过程校验请求异常 → processValid=false 且保留 warning（不静默放行）", async () => {
  const failures = [];
  const manager = Object.assign({}, chainValidationInitialMethods, { addEvent() {} });
  const out = await manager.runInitialSegmentChecks({
    job: {
      options: { engine: "comfy", defaultDuration: 3 },
      settings: { generation: { validateProcess: true, validateTailFrame: false } },
      controller: new AbortController(),
      images: [],
    },
    state: {},
    segment: { durationSeconds: 3 },
    next: null,
    previous: null,
    i: 0,
    promptResult: { finalPrompt: "p" },
    isHardStart: false,
    // 故意指向不存在的视频：抽帧必然失败 → 走"校验请求异常"分支
    result: { videoPath: path.join(os.tmpdir(), "smoke_cancel_no_such_video.mp4"), lastFramePath: null },
    noteValidationFailure: (n, stage, message) => failures.push({ n, stage, message }),
    noteValidationSuccess: () => {},
  });
  assert.strictEqual(out.processValid, false, "校验请求异常必须判未通过，不能默认放行");
  assert.strictEqual(failures.length, 1, "原先那条 warning 必须保留（不静默）");
});

fakeComfy.close();
console.log(`\n${fail ? "FAILED" : "ALL PASSED"} — ${pass} passed, ${fail} failed`);
