// 备用端点分流决策（lib/llmRouting.js 的 shouldRouteSecondary / isSameMachine / KEEP_MAIN_AGENTS）的合成用例。
// 只测**纯函数**：不调 LLM、不读真实任务（数据目录由 _fixture 隔离）。
//
// 覆盖（2026-11-16 两端空闲轮询之后的口径）：
//   ① 备用端点未启用 / 第一阶段结束已停用 → 不分流；
//   ② 备用端点自己已有 1 路在飞（单槽）→ 不分流；
//   ③ **两端都空闲（主端点 0 路）→ 主/备交替**：第 1 次主、第 2 次备、第 3 次主、第 4 次备；
//   ④ 主端点已有 1 路在飞 + 备用端空闲 → 仍分给备用端（原规则不变，且不消耗轮询位）；
//   ⑤ conductor / summarize → 永远主，不参与轮询（不消耗轮询位）；
//   ⑥ 备用端自己那台在渲片 → 不分流（原有用例保留，且不消耗轮询位）；
//   ⑦ 跳过分支（备用端忙 / 主端点未到门槛 / 未启用）不推进轮询计数；
//   ⑧ 4080 在渲片、3080 空闲、主端点 1 路在飞 → **应分流**（互斥是同机的）；
//   ⑨ 旧任务没带节点信息 → **不分流也不封死**：不阻止备用端（让它自己的 probe 兜底）；
//   ⑩ 同机判定：本机地址彼此同机（127.0.0.1 / localhost 混写也算）、两台远端按 hostname 区分。
//   ⑪ 本机 GPU 忙不忙（localGpuBusy）：本机出片 / Blender 白模建模任务 / GPU 闸门被占 → 忙；远端渲片不算。
//   ⑫ 额外推理端（本机 Strata）决策（shouldUseExtra）：本机空闲 + 启用 → 可用；GPU 忙 / 未启用 / 那槽被占 → 不可用。
//
// 用法：node test/verify_llm_routing.mjs
import "./_fixture.mjs";
import { shouldRouteSecondary, localGpuBusy, shouldUseExtra, isSameMachine, resetRouteRoundRobin, KEEP_MAIN_AGENTS } from "../lib/llmRouting.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// 两台机器的地址（端口不同也算同一台：LLM 8090 / ComfyUI 8188）。
const GPU_4080 = "http://192.168.1.40:8188";
const LLM_3080 = "http://192.168.1.30:8090";
const COMFY_3080 = "http://192.168.1.30:8188";
// 普通子 agent（不参与任何特化：轮询对所有非 KEEP_MAIN 的 agent 一视同仁）。
const WORKER = "previs:inventory";

hr("① 备用端点未启用 / 已停用");
{
  resetRouteRoundRobin();
  const d = shouldRouteSecondary({ secondaryEnabled: false, secondaryHost: LLM_3080, renderTargets: [], mainActive: 3, minMainActive: 1, secActive: 0, agent: WORKER });
  check("① 未启用 → route=false，原因写「未启用」", d.route === false && /未启用/.test(d.reason), d.reason);
  check("① 未启用不推进轮询计数", d.rr.count === 0, `rrCount=${d.rr.count}`);
}

hr("② 备用端点自己已有 1 路在飞（单槽）");
{
  resetRouteRoundRobin();
  const d = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 3, minMainActive: 1, secActive: 1, agent: WORKER });
  check("② secActive=1 → route=false，原因写「单槽」", d.route === false && /单槽/.test(d.reason), d.reason);
  check("② 单槽跳过不推进轮询计数", d.rr.count === 0, `rrCount=${d.rr.count}`);
}

hr("③ 两端都空闲、主端点 0 路 → 主/备交替（用户 2026-11-16：别让 3080 闲着）");
{
  resetRouteRoundRobin();
  const base = { secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 0, agent: WORKER };
  const seq = [0, 1, 2, 3].map(() => shouldRouteSecondary(base));
  check("③ 连续 4 次 → 主、备、主、备", seq.map((d) => d.route).join(",") === "false,true,false,true",
    `实际=${seq.map((d) => d.route).join(",")}`);
  check("③ 第 1 次说清「两端都空闲 → 留主端点（轮询第 1 次）」",
    /两端都空闲/.test(seq[0].reason) && /留主端点/.test(seq[0].reason) && /轮询第 1 次/.test(seq[0].reason), seq[0].reason);
  check("③ 第 2 次说清「两端都空闲 → 轮询给备用端（第 2 次）」",
    /两端都空闲/.test(seq[1].reason) && /轮询给备用端/.test(seq[1].reason) && /第 2 次/.test(seq[1].reason), seq[1].reason);
  check("③ rr 状态：1 主 / 2 备 / 3 主 / 4 备",
    seq[0].rr.count === 1 && seq[0].rr.flipped === false
    && seq[1].rr.count === 2 && seq[1].rr.flipped === true
    && seq[2].rr.count === 3 && seq[2].rr.flipped === false
    && seq[3].rr.count === 4 && seq[3].rr.flipped === true,
    seq.map((d) => `${d.rr.count}:${d.rr.flipped}`).join(" "));
  // 计数器只增不减：第 5 次是主、第 6 次是备（不回到"第 1 次"）。
  const more = [0, 1].map(() => shouldRouteSecondary(base));
  check("③ 计数只增不减：第 5 次主、第 6 次备",
    more[0].route === false && more[0].rr.count === 5 && more[1].route === true && more[1].rr.count === 6,
    more.map((d) => `${d.rr.count}:${d.route}`).join(" "));
}

hr("④ 主端点已有 1 路 → 仍分给备用端（原规则不变，不消耗轮询位）");
{
  resetRouteRoundRobin();
  const d = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 1, minMainActive: 1, secActive: 0, agent: WORKER });
  check("④ mainActive=1 → route=true，原因写「分过去」", d.route === true && /分过去/.test(d.reason), d.reason);
  check("④ 非轮询分支不推进计数", d.rr.count === 0 && d.rr.flipped === false, `rrCount=${d.rr.count}`);
  const after = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 0, agent: WORKER });
  check("④ 之后第一次空闲判定仍是「轮询第 1 次」", after.rr.count === 1 && after.route === false, after.reason);
}

hr("⑤ conductor / summarize 永远主（不参与轮询）");
{
  resetRouteRoundRobin();
  check("⑤ KEEP_MAIN_AGENTS 就是 conductor / summarize",
    KEEP_MAIN_AGENTS.includes("conductor") && KEEP_MAIN_AGENTS.includes("summarize") && KEEP_MAIN_AGENTS.length === 2,
    KEEP_MAIN_AGENTS.join(","));
  for (const who of ["conductor", "summarize"]) {
    // 注意：即使主端点 0 路（本会轮询给备用端的那一次），也必须留主端点。
    const d = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 0, agent: who });
    check(`⑤ 「${who}」→ route=false，原因写「永远留主端点」`, d.route === false && /永远留主端点/.test(d.reason), d.reason);
    check(`⑤ 「${who}」不推进轮询计数`, d.rr.count === 0, `rrCount=${d.rr.count}`);
  }
  const after = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 0, agent: WORKER });
  check("⑤ 总控/压缩之后，轮询仍从第 1 次（主）开始", after.rr.count === 1 && after.route === false, after.reason);
}

hr("⑥ 3080 自己那台在渲片 → 不分流（且不消耗轮询位）");
{
  resetRouteRoundRobin();
  const d = shouldRouteSecondary({
    secondaryEnabled: true,
    secondaryHost: LLM_3080,
    // 同一台机器：ComfyUI 8188 与 LLM 8090 端口不同，hostname 相同。
    renderTargets: [{ taskId: "task-3080", segment: 3, tier: "final", nodeId: "gpu3080", nodeName: "3080Ti", baseUrl: COMFY_3080 }],
    mainActive: 2,
    minMainActive: 1,
    secActive: 0,
    agent: WORKER,
  });
  check("⑥ 同机在渲 → route=false", d.route === false, d.reason);
  check("⑥ 原因写明是哪个任务/节点（task-3080 / 3080Ti / 第 3 段）",
    /task-3080/.test(d.reason) && /3080Ti/.test(d.reason) && /第 3 段/.test(d.reason), d.reason);
  // 两端都空闲时也照样让路（主端点 0 路 + 3080 在渲 → 不分流，也不消耗交替位）。
  const idle = shouldRouteSecondary({
    secondaryEnabled: true, secondaryHost: LLM_3080,
    renderTargets: [{ taskId: "task-3080", segment: 3, tier: "final", nodeName: "3080Ti", baseUrl: COMFY_3080 }],
    mainActive: 0, minMainActive: 1, secActive: 0, agent: WORKER,
  });
  check("⑥ 两端空闲但 3080 在渲 → route=false，且不推进计数",
    idle.route === false && idle.rr.count === 0 && /抢它的 GPU/.test(idle.reason), `${idle.rr.count} | ${idle.reason}`);
  // 两单同时在渲，一单在 4080、一单在 3080 → 仍要挡住（3080 自己那台在跑）。
  const mixed = shouldRouteSecondary({
    secondaryEnabled: true,
    secondaryHost: LLM_3080,
    renderTargets: [
      { taskId: "task-4080", segment: 1, tier: "draft", nodeName: "4080", baseUrl: GPU_4080 },
      { taskId: "task-3080", segment: 4, tier: "draft", nodeName: "3080Ti", baseUrl: COMFY_3080 },
    ],
    mainActive: 2, minMainActive: 1, secActive: 0, agent: WORKER,
  });
  check("⑥ 4080 与 3080 各一单在渲 → 仍 route=false（3080 那台要留 GPU）",
    mixed.route === false && /task-3080/.test(mixed.reason), mixed.reason);
  const after = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 0, agent: WORKER });
  check("⑥ 让路之后轮询仍从第 1 次（主）开始", after.rr.count === 1 && after.route === false, after.reason);
}

hr("⑦ 跳过分支不推进轮询计数（备用端忙 / 主端点未到门槛）");
{
  // 备用端忙：即使主端点 0 路，也不分、不消耗交替位。
  resetRouteRoundRobin();
  const busy = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 1, agent: WORKER });
  check("⑦ 备用端忙 + 主端点空 → route=false 且计数不动", busy.route === false && busy.rr.count === 0, `${busy.rr.count} | ${busy.reason}`);
  const next = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 0, agent: WORKER });
  check("⑦ 紧接着的第一次空闲判定是「第 1 次（主）」", next.rr.count === 1 && next.route === false, next.reason);
  // 连续两次备用端忙之后，轮询位仍只走了 1 次。
  shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 1, agent: WORKER });
  const second = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 0, minMainActive: 1, secActive: 0, agent: WORKER });
  check("⑦ 备用端忙的跳过不消耗交替位（下一次是「第 2 次（备）」）",
    second.rr.count === 2 && second.route === true, second.reason);
  // 主端点有活但没到门槛（0 < main < minMain）→ 走原规则「留在主端点」，不参与轮询。
  const below = shouldRouteSecondary({ secondaryEnabled: true, secondaryHost: LLM_3080, renderTargets: [], mainActive: 2, minMainActive: 3, secActive: 0, agent: WORKER });
  check("⑦ mainActive=2 < minMainActive=3 → route=false，原因写「留在主端点」，计数不动",
    below.route === false && /留在主端点/.test(below.reason) && below.rr.count === 2, `${below.rr.count} | ${below.reason}`);
}

hr("⑧ 4080 在渲片、3080 空闲 → 应分流");
{
  resetRouteRoundRobin();
  const d = shouldRouteSecondary({
    secondaryEnabled: true,
    secondaryHost: LLM_3080,
    renderTargets: [{ taskId: "task-4080", segment: 2, tier: "draft", nodeId: "gpu4080", nodeName: "4080", baseUrl: GPU_4080 }],
    mainActive: 1,
    minMainActive: 1,
    secActive: 0,
    agent: WORKER,
  });
  check("⑧ 渲染在另一台机器上 → route=true（互斥是同机的）", d.route === true && /分过去/.test(d.reason), d.reason);
}

hr("⑨ 旧任务没带节点信息 → 不分流也不封死");
{
  resetRouteRoundRobin();
  const d = shouldRouteSecondary({
    secondaryEnabled: true,
    secondaryHost: LLM_3080,
    // 旧任务只有段号/档位，没有 nodeId/baseUrl。
    renderTargets: [{ taskId: "task-old", segment: 2, tier: "draft", nodeId: "", nodeName: "", baseUrl: "" }],
    mainActive: 2,
    minMainActive: 1,
    secActive: 0,
    agent: WORKER,
  });
  check("⑨ 没带节点信息 → route=true（不封死，交给 3080 自己的 probe 拒）", d.route === true, d.reason);
  check("⑨ 原因里写明「没带节点信息，按不同机处理」", /没带节点信息/.test(d.reason) && /按不同机处理/.test(d.reason), d.reason);
  const both = shouldRouteSecondary({
    secondaryEnabled: true,
    secondaryHost: LLM_3080,
    renderTargets: [
      { taskId: "task-old", segment: 1, tier: "draft", baseUrl: "" },
      { taskId: "task-4080", segment: 2, tier: "draft", nodeName: "4080", baseUrl: GPU_4080 },
    ],
    mainActive: 1, minMainActive: 1, secActive: 0, agent: WORKER,
  });
  check("⑨ 旧任务 + 4080 在渲 → route=true，原因仍标注 1 个任务没带节点信息",
    both.route === true && /另有 1 个渲染任务没带节点信息/.test(both.reason), both.reason);
}

hr("⑩ 同机判定（复用 localGpu 的 isLocalHost/isLocalUrl 口径）");
{
  check("⑩ 同一台远端：8188 与 8090 端口不同 → 同机",
    isSameMachine(COMFY_3080, LLM_3080) === true);
  check("⑩ 两台远端（4080 vs 3080）→ 不同机",
    isSameMachine(GPU_4080, LLM_3080) === false);
  check("⑩ 本机地址彼此同机（127.0.0.1 ↔ localhost）",
    isSameMachine("http://127.0.0.1:8188", "http://localhost:8090") === true);
  check("⑩ 只给 host（不带 scheme）也能比：192.168.1.30 ↔ http://192.168.1.30:8090",
    isSameMachine("192.168.1.30", LLM_3080) === true);
  const local = shouldRouteSecondary({
    secondaryEnabled: true,
    secondaryHost: "http://127.0.0.1:8090",
    renderTargets: [{ taskId: "task-local", segment: 1, tier: "draft", nodeName: "本机", baseUrl: "http://127.0.0.1:8188" }],
    mainActive: 2, minMainActive: 1, secActive: 0, agent: WORKER,
  });
  check("⑩ 本机在渲 + 本机推理端 → route=false", local.route === false && /task-local/.test(local.reason), local.reason);
}

hr("⑪ 本机 GPU 忙不忙（localGpuBusy：出片 / Blender 建模 / GPU 闸门）");
{
  // 三类来源都没有 → 空闲。
  check("⑪ 无任务、无 holder → false",
    localGpuBusy({ renderTargets: [], modelTasks: [], holder: "" }) === false);
  // ① 本机出片在跑（127.0.0.1 与局域网本机地址都算本机）。
  check("⑪ 本机渲染任务在跑 → true",
    localGpuBusy({ renderTargets: [{ taskId: "task-local", baseUrl: "http://127.0.0.1:8188" }], modelTasks: [], holder: "" }) === true);
  check("⑪ 远端节点在渲（4080）→ false",
    localGpuBusy({ renderTargets: [{ taskId: "task-4080", baseUrl: GPU_4080 }], modelTasks: [], holder: "" }) === false);
  check("⑪ 渲染任务没带节点信息（baseUrl 空）→ 不算本机忙",
    localGpuBusy({ renderTargets: [{ taskId: "task-old", baseUrl: "" }], modelTasks: [], holder: "" }) === false);
  // ② Blender 白模建模任务在跑。
  check("⑪ previs:model（Blender 建模）任务在跑 → true",
    localGpuBusy({ renderTargets: [], modelTasks: [{ id: "task-model", kind: "previs:model", status: "running" }], holder: "" }) === true);
  // ③ 本机 GPU 闸门被占着。
  check("⑪ holder=blender → true", localGpuBusy({ renderTargets: [], modelTasks: [], holder: "blender" }) === true);
  check("⑪ holder=comfy → true", localGpuBusy({ renderTargets: [], modelTasks: [], holder: "comfy" }) === true);
  // 组合：远端出片 + 无本机活 → 仍空闲（远端渲染不影响本机推理）。
  check("⑪ 远端出片 + 建模任务为空 + 无 holder → false",
    localGpuBusy({ renderTargets: [{ baseUrl: GPU_4080 }], modelTasks: [], holder: "" }) === false);
}

hr("⑫ 额外推理端（本机 Strata）决策（shouldUseExtra）");
{
  check("⑫ 额外端启用 + 本机空闲 + 槽位空 → 可用",
    shouldUseExtra({ extraEnabled: true, localBusy: false, active: 0, maxConcurrency: 1 }) === true);
  check("⑫ 本机 GPU 忙 → 不可用",
    shouldUseExtra({ extraEnabled: true, localBusy: true, active: 0, maxConcurrency: 1 }) === false);
  check("⑫ 额外端未启用 → 不可用",
    shouldUseExtra({ extraEnabled: false, localBusy: false, active: 0, maxConcurrency: 1 }) === false);
  check("⑫ 额外端已有一路在飞（单槽）→ 不可用",
    shouldUseExtra({ extraEnabled: true, localBusy: false, active: 1, maxConcurrency: 1 }) === false);
  check("⑫ 多槽（maxConcurrency=2）且已有 1 路 → 仍可用",
    shouldUseExtra({ extraEnabled: true, localBusy: false, active: 1, maxConcurrency: 2 }) === true);
  check("⑫ 默认参数（全空）→ 不可用",
    shouldUseExtra() === false);
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n==================== 结果 ====================`);
console.log(`=== 备用端分流决策验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
