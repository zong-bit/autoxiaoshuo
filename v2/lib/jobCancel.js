// 任务级「停止信号」（用户 2026-10-26 定）：**取消任务＝立刻停**——LLM / ComfyUI / Agent / Blender 全停。
//
// 为什么要有这一层：以前取消只 abort 总控那一轮，而真正干活的是后台步骤（runStep → askAgent / 出片 / Blender），
//   它们各自没有信号 → 日志写着"已取消"、底下还在发请求/渲视频。
//
// 口径（程序只做结构）：
//   · 一个任务一个 AbortController（懒创建）；在途工作**默认**拿它的 signal
//     （askAgent 默认值、stepRunner 的 ctx、media 的出图/出片都接这一个）；
//   · 子进程（Blender / node 预演 / ffmpeg）登记在 cleanups 里，取消时**杀进程树**（Windows 用 taskkill /T /F）；
//   · ComfyUI 的远端任务由 comfy.waitForHistory 在 signal.abort 时自己 cancel(promptId)；
//   · 「继续」时 reset：换一个新 controller，后续工作才能重新拿到未中断的信号。
import { execFile } from "node:child_process";

const SCOPES = new Map(); // jobId → { controller, cleanups:Set<fn>, at }

function scopeOf(jobId) {
  const id = String(jobId || "");
  let s = SCOPES.get(id);
  if (!s) {
    s = { controller: new AbortController(), cleanups: new Set(), at: Date.now() };
    SCOPES.set(id, s);
  }
  return s;
}

export function jobSignal(jobId) {
  return scopeOf(jobId).controller.signal;
}

export function isJobCanceled(jobId) {
  return scopeOf(jobId).controller.signal.aborted;
}

// 登记"取消时要杀的/要通知的"；返回注销函数（子进程正常退出时要注销，避免越积越多）。
export function onJobCancel(jobId, fn) {
  const s = scopeOf(jobId);
  if (typeof fn !== "function") return () => {};
  if (s.controller.signal.aborted) {
    Promise.resolve().then(fn).catch(() => {});
    return () => {};
  }
  s.cleanups.add(fn);
  return () => s.cleanups.delete(fn);
}

// 「继续」/新一轮开始：换新的 controller（旧的 abort 状态不再影响后续工作）。
export function resetJobCancel(jobId) {
  const id = String(jobId || "");
  SCOPES.set(id, { controller: new AbortController(), cleanups: new Set(), at: Date.now() });
}

// **立刻停**：abort 信号（在途 LLM 请求被中断、ComfyUI 的 waitForHistory 会去 cancel 远端 promptId），
// 再把登记过的清理项（杀 Blender/ffmpeg 进程树）跑一遍。返回实际执行了几项，便于如实回报。
export async function cancelJobScope(jobId, reason = "用户取消") {
  const s = scopeOf(jobId);
  if (!s.controller.signal.aborted) {
    const error = new Error(reason);
    error.name = "AbortError";
    s.controller.abort(error);
  }
  const fns = [...s.cleanups];
  s.cleanups.clear();
  await Promise.all(fns.map((fn) => Promise.resolve().then(fn).catch(() => {})));
  return { ok: true, aborted: true, cleanups: fns.length };
}

export function killProcessTree(child) {
  const pid = child?.pid;
  if (!pid) return;
  try {
    if (process.platform === "win32") {
      execFile("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }, () => { /* 已退出就算了 */ });
    } else {
      child.kill("SIGKILL");
    }
  } catch { /* 进程可能已经退出 */ }
}

// execFile 的**可取消版本**：取消时杀子进程树，并让调用方立刻收到 AbortError。
//   opts 与 execFile 一致（timeout / maxBuffer / cwd …）。
export function runChild(jobId, cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    if (isJobCanceled(jobId)) {
      return reject(Object.assign(new Error("已取消"), { name: "AbortError" }));
    }
    // **绝不弹控制台窗口**（用户 2026-11-19：跑准备/出片时总弹两个 cmd 窗口，还不显示内容）：
    //   本机服务没有前台控制台，Windows 会给每个控制台子进程（node 工具 / ffmpeg / Blender）新开一个黑窗口；
    //   windowsHide 让它隐藏（输出照旧由这里捕获，不影响日志）。
    const child = execFile(cmd, args, { windowsHide: true, ...opts }, (error, out, err) => {
      off();
      if (!error) return resolve({ out, err });
      // 因为取消被杀 → 统一报 AbortError（上层据此区分"被取消"和"真失败"）。
      if (isJobCanceled(jobId)) {
        return reject(Object.assign(new Error("已取消"), { name: "AbortError", out, err }));
      }
      reject(Object.assign(error, { out, err }));
    });
    const off = onJobCancel(jobId, () => killProcessTree(child));
  });
}
