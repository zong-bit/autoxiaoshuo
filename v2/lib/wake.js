// 唤醒总控的通用钩子（用户 2026-11-06 报障）。
//
// 为什么需要：后台任务结束有 `onTaskDone` 叫醒总控；但**准备链**（分段→表演→细化→质检→预演）
//   不是"后台任务"，它跑完一段不会触发任何唤醒。实测 job-679c76：总控在等第 1 段正片渲染时自行暂停，
//   10:10/10:11 第 2、3 段准备完、确认卡自动通过、空闲节点也有——但没人叫醒它，草稿就一直没派出去。
//
// 口径：这里只**发一个事件**；要不要真的续跑由 server.js 注册的处理器判断（用户按的暂停不动、
//   等任务的暂停才清掉、正在跑就记 wake）。
const HOOKS = [];

export function onWakeRequest(fn) {
  if (typeof fn === "function") HOOKS.push(fn);
}

export async function requestWake(jobId, reason = "") {
  for (const fn of HOOKS) {
    try { await fn(String(jobId || ""), String(reason || "")); } catch { /* 唤醒失败不影响调用方 */ }
  }
}
