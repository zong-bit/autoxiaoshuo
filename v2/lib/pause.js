// 「暂停」（人机协作·停下来讨论）——**唯一一份**实现，落盘 `pause.json`。
//
// 与 /cancel 的区别（用户 2026-10-12 定，2026-10-26 再明确）：
//   · 暂停（pause）：**停在边界等你说**——可讨论、可继续；**不中断**任何在跑的图/片。
//   · 取消（cancel）：**立刻停**——对 LLM / ComfyUI / 子 agent / Blender 子进程同时发停止信号（见 lib/jobCancel.js），
//     并落 `by:"cancel"` 到 pause.json（后台准备链的步骤边界与看护都据此不再起新活）。
//
// 两个入口、一个状态：
//   · 用户点「暂停」→ `POST /api/jobs/<id>/pause` → setPause(by:"user")；
//   · **总控自己**也能停（它的动作 JSON 里 `pause:true`）→ setPause(by:"conductor")。
// 恢复都走 `POST /api/jobs/<id>/resume` → clearPause + 接着跑。
//
// 口径：程序只做结构（落盘/读/清）；**"要不要停"是判断，归用户与总控**。
import { readState, writeState } from "./state.js";

export const PAUSE_FILE = "pause.json";

export async function readPause(jobId) {
  const res = await readState(jobId, PAUSE_FILE);
  const d = res.ok && res.data && typeof res.data === "object" && !Array.isArray(res.data) ? res.data : {};
  return {
    paused: d.paused === true, by: String(d.by || ""), at: String(d.at || ""),
    note: String(d.note || ""),
    // 为什么停：`tasks`＝总控在等后台任务（任务完成时程序会自动叫醒，见 server 的 onTaskDone）。
    waitingOn: String(d.waitingOn || ""),
  };
}

export async function isPaused(jobId) {
  return (await readPause(jobId)).paused;
}

export async function setPause(jobId, { by = "user", note = "", waitingOn = "" } = {}) {
  await writeState(jobId, PAUSE_FILE, {
    paused: true, by: String(by || "user"), note: String(note || ""), waitingOn: String(waitingOn || ""),
    at: new Date().toISOString(),
  });
  return { ok: true };
}

export async function clearPause(jobId) {
  await writeState(jobId, PAUSE_FILE, { paused: false, by: "", note: "", waitingOn: "", at: new Date().toISOString() });
  return { ok: true };
}

// 暂停/取消的**统一判定**（后台链路用）：/cancel 现在也落 `by:"cancel"` 到 pause.json，
//   所以"要不要停"只有一个来源——准备队列、准备链的每一步边界都读它。
//   by: user（人点暂停）/ cancel（人点取消）/ conductor（总控自行暂停）。
export async function stopRequested(jobId) {
  const p = await readPause(jobId).catch(() => ({ paused: false }));
  if (!p.paused) return { stop: false, by: "" };
  // 总控**自己**暂停（通常是在等后台任务/等人）不代表要停后台准备：那条链继续跑才是用户要的流水线。
  if (p.by === "conductor") return { stop: false, by: p.by };
  const who = p.by === "cancel" ? "用户取消" : "用户暂停";
  return { stop: true, by: p.by, reason: `${who}：在步骤边界停下，不再起新步骤` };
}

// 暂停态下给总控的**事实文本**（每轮注入）：它只回答用户、不推进任务。
export function pauseFactText(state) {
  const p = state || {};
  const who = p.by === "conductor" ? "你自己上一轮按了暂停" : "用户按了暂停";
  return `【暂停态（${who}）】当前是暂停：**这一轮只回答用户（讨论），不要推进任务**。`
    + "不要发起任何推进类调用（出图 / 出片 / 起子 agent / 写产物）；本轮即使发出这类调用，程序也会**丢弃**。"
    + "回答完保持暂停——等用户点「继续」才会接着推进任务。";
}
