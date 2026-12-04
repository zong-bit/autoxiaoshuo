// 准备任务的**运行时上下文**（用户 2026-11-20：调度要按资源分层，不能把"等 GPU"算成"占着 LLM"）。
//
// 为什么需要：准备链里的 worker 是一个整体（cyclePrepare），它中间会等本机 GPU（Blender / 本机 Comfy）、
//   等同场景的单飞锁。以前这些等待**照样占着 LLM 槽位** → 视频一出片（几十分钟），所有准备 worker 都堵在
//   GPU 闸门上、LLM 槽位全满 → 推理端整段闲置。
//
// 做法：用 AsyncLocalStorage 把"这一段现在是不是在等硬件"标出来；调度器只按"正在思考的 worker"计并发，
//   等硬件的 worker 让出槽位，别的段可以继续做纯文本步骤（表演/对白归属/镜头设计）。
//   **只做记账，不改任何生成参数**。
import { AsyncLocalStorage } from "node:async_hooks";

const ALS = new AsyncLocalStorage();

// 在准备任务的上下文里跑 fn；ctx = { jobId, segment, onChange(waitingOn) }
export function runPrepTask(ctx, fn) {
  return ALS.run({ ...ctx, waitingOn: "" }, fn);
}

export function prepTask() {
  return ALS.getStore() || null;
}

// 进入/离开"等某个资源"。资源名只是给人看的：blender / comfy / scene-lock / media。
export function markResourceWait(resource) {
  const t = ALS.getStore();
  if (!t) return;
  if (t.waitingOn === resource) return;
  t.waitingOn = String(resource || "");
  try { t.onChange?.(t.waitingOn); } catch { /* 记账失败不影响干活 */ }
}

export function clearResourceWait() {
  const t = ALS.getStore();
  if (!t) return;
  if (!t.waitingOn) return;
  t.waitingOn = "";
  try { t.onChange?.(""); } catch { /* 同上 */ }
}

// 当前这一段是不是在等硬件（给调度器/面板读）。
export function currentWait() {
  const t = ALS.getStore();
  return t ? String(t.waitingOn || "") : "";
}
