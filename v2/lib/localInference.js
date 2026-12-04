// 出片前释放显存/内存（用户 2026-11-12）：**只做互斥不够**——模型还驻留在显存/内存里，
//   必须真的卸载，才能把空间让给出片（否则 ComfyUI 高分辨率阶段一撞就驱动重置）。
//
// 两条释放路径：
//   1. 本机 ComfyUI：POST /free {unload_models:true, free_memory:true}（ComfyUI 原生接口）；
//      在**每次要起 Blender 之前**由 localGpu 的钩子调用（见 setComfyFreeHook 的注册）。
//   2. 本机推理端（Strata）：第 1 段材料就绪后执行它配置的 `unloadCommand`（默认 strata launch --stop），
//      把模型从内存/显存里卸掉，之后所有 LLM 只走主端点。
import fs from "node:fs/promises";
import { execFile } from "node:child_process";
import { stateFile } from "./paths.js";
import { logEvent } from "./log.js";
import { loadSettings, llmNodesCompatView } from "./settings.js";
import { listComputeNodes } from "./nodes.js";
import { clientForNode } from "./comfy.js";
import { isLocalUrl } from "./localGpu.js";
import { unloadStrata } from "./strataServer.js";
import { yieldKimodoToGpu } from "./kimodoServer.js";
import { markLlmFirstPhaseDone } from "./llmPhase.js";

// 本机 ComfyUI 卸载模型（幂等：没加载任何模型时它也会立刻返回）。
export async function freeLocalComfyMemory() {
  const settings = await loadSettings().catch(() => null);
  const nodes = await listComputeNodes(settings, { probe: false }).catch(() => []);
  for (const n of nodes) {
    if (!n || n.enabled === false || !isLocalUrl(n.baseUrl)) continue;
    const base = String(n.baseUrl || "").replace(/\/+$/, "");
    if (!base) continue;
    const client = clientForNode(n, { timeoutMs: 20000 });
    try {
      await client.request(`${base}/free`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ unload_models: true, free_memory: true }),
        expectJson: false,
        timeoutMs: 60000,
      });
    } catch { /* 卸载失败不影响主流程，下一次还会再试 */ }
  }
}

// **拉起本机推理端（Strata）之前先把显存腾出来**（用户 2026-11-14）：
//   本机四件套（Blender / ComfyUI / Kimodo / Strata）共用一块卡。实测 12 GB 卡上如果 ComfyUI 还驻着模型，
//   Strata 加载完只剩几百 MB 余量，引擎会自己退出（"验证窗口缓冲不够"）。
//   · 本机 ComfyUI：**队列空闲才卸模型**（有片在跑就跳过，不能把正在渲的片搞坏）；
//   · 本机 Kimodo：排队等它收尾后退出（动作服务常驻 11 GB）。
// 用户 2026-11-19 追加口径：**互斥的目的就是卸模型**——不能"看到忙就直接拉起 Strata"。
//   给了 waitIdleMs 就先等 ComfyUI 队列排空（最多这么久）再卸；仍然忙就返回 comfyFreed:false，
//   由调用方**不要启动** Strata（而不是让它在没有显存/内存的情况下退化成慢速模式）。
export async function prepareLocalGpuForStrata({ waitIdleMs = 0 } = {}) {
  const deadline = Date.now() + Math.max(0, Number(waitIdleMs) || 0);
  let localIdle = false;
  for (;;) {
    const settings = await loadSettings().catch(() => null);
    const nodes = await listComputeNodes(settings, { probe: true }).catch(() => []);
    localIdle = true;
    for (const n of nodes) {
      if (!n || n.enabled === false || !isLocalUrl(n.baseUrl)) continue;
      const running = Number(n.queueRunning) || 0;
      const pending = Number(n.queuePending) || 0;
      if (running + pending > 0) localIdle = false;
    }
    if (localIdle || Date.now() >= deadline) break;
    await new Promise((r) => setTimeout(r, 5000));
  }
  if (localIdle) await freeLocalComfyMemory().catch(() => {});
  // Kimodo（动作服务）常驻 19 GB commit + 数 GB 显存；本机推理前最多等 60 秒它收尾。
  //   **force:false**：60 秒还没收尾就**不杀**（用户 2026-11-18：互斥不能强行结束当前任务）；
  //   这一轮本机推理就跳过它，改由 Blender/出片那条路径（它们要整块卡，仍会排队等它收尾）。
  const kim = await yieldKimodoToGpu({ maxWaitMs: 60000, force: false }).catch(() => null);
  return { comfyFreed: localIdle, kimodoBusy: kim?.busy === true };
}

// 已经处理过的任务（进程内去重；重启后重新判断一次也无害）。
const STOPPED = new Set();

// 第 1 段材料就绪 → 卸载/停止本机推理端（每次任务只做一次）。
export async function stopLocalInferenceIfMaterialsReady(jobId) {
  const ready = await fs.access(stateFile(jobId, "segments/1/prompt.h3.txt")).then(() => true).catch(() => false);
  if (!ready) return false;
  // 材料就绪＝第一阶段结束（用户 2026-11-14）：**先关闸门**（不再往 +2 派新请求），再去卸载；
  //   闸门即使没有卸载目标也要关——它管的是"以后还派不派"，不是"这次卸不卸"。
  markLlmFirstPhaseDone("第 1 段材料已就绪", { jobId });
  if (STOPPED.has(jobId)) return false;
  const s = await loadSettings().catch(() => null);
  // 统一口径（2026-12-03）：llm.nodes 先翻译成旧形状（主字段 + extra），卸载目标仍按 extra 找。
  const llmView = llmNodesCompatView(s?.llm || {});
  const extras = Array.isArray(llmView.extra) ? llmView.extra : [];
  const targets = extras.filter((e) => e && e.enabled === true && Array.isArray(e.unloadCommand) && e.unloadCommand.length);
  if (!targets.length) return false;
  // **优先只卸载模型、保留进程**（用户 2026-11-14）：本机 Strata 自带 `POST /unload`，
  //   卸载后进程还活着；只有它不可用（老版本/没开 API）时才退回执行配置里的 unloadCommand（默认 `strata launch --stop`）。
  const isStrata = targets.some((e) => /strata/i.test([String(e.baseUrl || ""), ...(e.unloadCommand || []).map(String)].join(" ")));
  if (isStrata) {
    const r = await unloadStrata().catch(() => ({ ok: false }));
    if (r.ok) {
      STOPPED.add(jobId);
      await logEvent(jobId, {
        type: "llm", phase: "local-inference-unloaded",
        note: "第 1 段材料已就绪：已卸载本机推理端的模型（**保留进程**），把显存和内存让给出片",
      }).catch(() => {});
      return true;
    }
  }
  STOPPED.add(jobId);
  // **Strata 永远不走"杀进程"兜底**（用户 2026-11-20）：设置里的 unloadCommand 是 `strata.cmd launch --stop`，
  //   那是停服务、不是卸模型；一旦 `/unload` 失败就退化成杀进程，既没有服务日志、也把"随时能按需加载"的服务弄没。
  //   让路只允许卸模型（进程保留）；真要停服务，只能走显式 stopStrata（它会留 `strata: stopping` 日志）。
  if (isStrata) {
    await logEvent(jobId, {
      type: "llm", phase: "local-inference-unload-failed",
      note: "本机 Strata 的 /unload 没成功：**保留进程**，不执行 unloadCommand（避免把服务杀掉）",
    }).catch(() => {});
    return false;
  }
  for (const e of targets) {
    const argv = e.unloadCommand.map(String);
    await new Promise((resolve) => {
      execFile(argv[0], argv.slice(1), { timeout: 180000, windowsHide: true }, () => resolve());
    }).catch(() => {});
    await logEvent(jobId, {
      type: "llm", phase: "local-inference-stopped", name: String(e.name || ""), endpoint: String(e.baseUrl || ""),
      note: "第 1 段材料已就绪：已卸载/停止本机推理端，把显存和内存让给出片",
    }).catch(() => {});
  }
  return true;
}
