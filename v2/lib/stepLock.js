// 步骤互斥（用户 2026-10-25）——**唯一实现**：同一件事（同一步骤 / 同一段同一档）**不许并发跑两遍**。
//
// 为什么要（真实事故）：`server.js` 的 RUNNING 只管"总控循环"这一层，真正干活的 `runStep` / 工具函数
//   本身没有锁。于是总控、界面上的单步按钮、临时脚本能同时写同一段产物：实测 18:43 我在脚本里重排镜头时，
//   服务器正在跑 `previs:video` 写提示词，两边都当自己是最新的。
//
// 两道锁：
//   · 进程内 Map —— 挡同一进程的并发（总控 + 单步最常见的撞车）；
//   · `locks/<key>.json` —— 挡**另一个进程**（脚本 / 第二个服务）；记 pid，pid 已不在就接管。
// 锁不是等待：撞上了就**如实拒绝**（返回 acquired:false + 谁在跑），由调用方决定稍后重试——
//   "排队等"会让上层以为还在跑，反而更容易叠出第二份产物。
import fs from "node:fs/promises";
import path from "node:path";
import { stateFile } from "./paths.js";

const HELD = new Map();            // 进程内：key → { at, label }
const LOCK_DIR = "locks";
const STALE_MS = 30 * 60 * 1000;   // 超过 30 分钟的锁文件当残留（进程被硬杀时兜底）

// 锁文件名只留安全字符：**冒号必须换掉**（Windows 把 `a:b` 当"备用数据流"，会去开不存在的 `a` → ENOENT）。
const safeKey = (k) => String(k || "x").replace(/[^\w\u4e00-\u9fa5.-]+/g, "_").slice(0, 100);
const pidAlive = (pid) => {
  const n = Number(pid) || 0;
  if (!n) return false;
  try { process.kill(n, 0); return true; } catch { return false; }
};

// 跑 fn，期间持有 key 这把锁。返回 { acquired:true, result } 或 { acquired:false, error }。
//   fn 抛错也在这里收口成 { ok:false, error }（与 runStep 原来的行为一致），锁一定会释放。
export async function withStepLock(jobId, key, fn, { label = "" } = {}) {
  const id = `${jobId}::${safeKey(key)}`;
  const held = HELD.get(id);
  if (held) {
    return { acquired: false, error: `「${label || key}」正在跑（本进程，起于 ${held.at}）——重复请求已拒绝` };
  }
  // **先同步占位、再 await**（实测 2026-10-25）：占位前只要有一次 await，两个并发调用就会同时通过上面的检查，
  //   于是"互斥"形同虚设（单测里两个并发都拿到了锁）。
  HELD.set(id, { at: new Date().toISOString(), label });
  let abs = "";
  let wroteLock = false;
  try {
    const rel = `${LOCK_DIR}/${safeKey(key)}.json`;
    abs = stateFile(jobId, rel);
    const prevRaw = await fs.readFile(abs, "utf8").catch(() => "");
    if (prevRaw) {
      let doc = null;
      try { doc = JSON.parse(prevRaw); } catch { doc = null; }
      const at = Number(doc?.atMs) || 0;
      const pid = Number(doc?.pid) || 0;
      const fresh = at > 0 && Date.now() - at < STALE_MS;
      if (fresh && pid && pid !== process.pid && pidAlive(pid)) {
        return { acquired: false, error: `「${label || key}」正在被另一个进程（pid ${pid}，起于 ${doc?.at || "?"}）跑——重复请求已拒绝` };
      }
    }
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, `${JSON.stringify({ key: String(key), label: String(label || ""), pid: process.pid, at: new Date().toISOString(), atMs: Date.now() })}\n`, "utf8");
    wroteLock = true;
    const result = await fn();
    return { acquired: true, result };
  } catch (error) {
    return { acquired: true, result: { ok: false, error: String(error?.message || error) } };
  } finally {
    HELD.delete(id);
    if (wroteLock && abs) await fs.rm(abs, { force: true }).catch(() => {});
  }
}

// 只读：现在谁拿着这把锁（给界面/调试用；拿不到返回 null）。
export function lockHolder(jobId, key) {
  return HELD.get(`${jobId}::${safeKey(key)}`) || null;
}
