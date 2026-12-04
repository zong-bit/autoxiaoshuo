// 本机 Kimodo（MMCP 动作服务）生命周期管理（用户 2026-11-12）：
//   「ComfyUI 的精髓就是按需加载、用完卸载」——这里照做，且比它更彻底：
//   **进程级回收**——不用时直接退进程，CUDA context 一起消失，显存 100% 还给 ComfyUI / Blender。
//
// 口径：
//   · 只在需要时才起（前端点「启动动作服务」，或本模块的 ensureKimodo）；
//   · 空闲超过 KIMODO_IDLE_MIN（默认 15 分钟）自动退出；
//   · 出片 / Blender 渲染要 GPU 时，先调 yieldKimodoToGpu() 把它请走（localGpu / comfy 已接好钩子）；
//   · 启动参数固定为 4bit 文本编码器 + 本地镜像基座，和手工验证过的那套完全一致。
import { spawn, execSync } from "node:child_process";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

const EXE = process.env.KIMODO_EXE || "F:\\t2m\\venv\\Scripts\\motionmcp-kimodo.exe";
const PORT = Number(process.env.KIMODO_PORT || 8000);
const BASE = `http://127.0.0.1:${PORT}`;
const IDLE_MS = Math.max(1, Number(process.env.KIMODO_IDLE_MIN || 15)) * 60 * 1000;
const READY_TIMEOUT_MS = 300 * 1000;
const LOG_FILE = process.env.KIMODO_LOG || "F:\\t2m\\kimodo-service.log";
// 子进程自己的 stdout（进度条）单独落一个文件：**不能和 LOG_FILE 混用**——
// 否则我们自己写的 "busy, queueing" 会把文件撑大，refreshActivity 永远判定"刚活动过"，排队死等。
const PROC_LOG = process.env.KIMODO_PROC_LOG || "F:\\t2m\\kimodo-process.log";

const state = {
  child: null,
  pid: 0,
  starting: null,
  ready: false,
  lastActivityAt: 0,
  lastLogSize: 0,
  logMtime: 0,
  lastError: "",
};

function logLine(...args) {
  const line = `[${new Date().toISOString()}] ${args.join(" ")}`;
  try { fs.appendFileSync(LOG_FILE, `${line}\n`, "utf8"); } catch {}
}

// 端口 → 监听进程 PID（Windows netstat）。用于"不是本进程拉起"时的兜底停止。
function pidOnPort(port) {
  try {
    const out = execSync("netstat -ano -p tcp", { encoding: "utf8", windowsHide: true });
    for (const line of out.split(/\r?\n/)) {
      if (!line.includes("LISTENING")) continue;
      const cols = line.trim().split(/\s+/);
      if (cols.length < 5) continue;
      if (!(cols[1] || "").endsWith(`:${port}`)) continue;
      const pid = Number(cols[4]);
      if (Number.isFinite(pid) && pid > 0) return pid;
    }
  } catch {}
  return 0;
}

function baseEnv() {
  return {
    ...process.env,
    HF_HOME: process.env.HF_HOME || "F:\\t2m\\hf",
    TEXT_ENCODERS_DIR: process.env.TEXT_ENCODERS_DIR || "F:/t2m/encoders",
    KIMODO_QUANTIZE: process.env.KIMODO_QUANTIZE || "4bit",
    KIMODO_BASE_ALIAS: process.env.KIMODO_BASE_ALIAS || "meta-llama/Meta-Llama-3-8B-Instruct",
    KIMODO_SKIP_ALLOC_WARMUP: "1",
    PYTHONUNBUFFERED: "1",
  };
}

async function probe() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 5000);
    const res = await fetch(`${BASE}/capabilities`, { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

function touch() { state.lastActivityAt = Date.now(); }

// 服务把请求进度打到 stdout，日志文件在长 = 有人在用；据此刷新"活跃时间"。
async function refreshActivity() {
  try {
    const st = await fsp.stat(PROC_LOG);
    if (st.size !== state.lastLogSize) {
      state.lastLogSize = st.size;
      state.logMtime = st.mtimeMs;
      touch();
    }
  } catch {}
}

export function kimodoStatus() {
  const idleMs = state.lastActivityAt ? Date.now() - state.lastActivityAt : 0;
  return {
    running: Boolean(state.child) && state.ready,
    pid: state.pid,
    port: PORT,
    url: BASE,
    idleMs,
    idleTimeoutMs: IDLE_MS,
    lastError: state.lastError,
  };
}

// **另外两项（Strata 推理 / ComfyUI 出片）也要给 Kimodo 让路**（用户 2026-11-18）：
//   三件本机 GPU 活必须互斥：起 Kimodo 之前先把 Strata 的模型卸掉、ComfyUI 队列空闲时把它模型也卸掉。
//   以前只做了"Blender/ComfyUI 起之前停 Kimodo"，反向没做 → Kimodo 一加载就又撞满。
async function freeOthersForKimodo() {
  try {
    const { freeStrataForGpu, isLocalUrl } = await import("./localGpu.js");
    await freeStrataForGpu();
    const [{ listComputeNodes }, { loadSettings }, { freeLocalComfyMemory }] = await Promise.all([
      import("./nodes.js"), import("./settings.js"), import("./localInference.js"),
    ]);
    const settings = await loadSettings().catch(() => null);
    const nodes = await listComputeNodes(settings, { probe: true }).catch(() => []);
    // 有片在跑就别卸（不能把正在渲的活搞坏）；只卸空闲时的常驻模型。
    const busy = nodes.some((n) => n && n.enabled !== false && isLocalUrl(n.baseUrl)
      && (Number(n.queueRunning) || 0) + (Number(n.queuePending) || 0) > 0);
    if (!busy) await freeLocalComfyMemory().catch(() => {});
  } catch { /* 清理失败不阻断：Kimodo 自己也会在显存不足时报错，如实留在日志里 */ }
}

export async function startKimodo() {
  if (state.starting) return state.starting;
  if (state.child && state.ready) { touch(); return kimodoStatus(); }
  state.starting = (async () => {
    try {
      state.lastError = "";
      if (await probe()) {
        // 端口上已经有别的实例在跑（可能是手工起的）：只登记，不重复拉起。
        state.ready = true;
        touch();
        logLine("kimodo: already listening, adopt", BASE);
        return kimodoStatus();
      }
      // 起 Kimodo 之前把另外两项请走（用户 2026-11-18：三件本机 GPU 活都要互相让路）。
      await freeOthersForKimodo();
      logLine("kimodo: starting", EXE, `port=${PORT}`);
      await fsp.mkdir(path.dirname(LOG_FILE), { recursive: true }).catch(() => {});
      const out = fs.openSync(PROC_LOG, "a");
      // 直接起 venv 里的 python（-m），而不是 exe 壳：壳会再拉一层子进程，
      // 我们监控日志判断"是否在忙"就失真（实测：跑生成时日志不增长）。
      const PY = process.env.KIMODO_PYTHON || "F:\\t2m\\venv\\Scripts\\python.exe";
      const child = spawn(PY, ["-m", "motionmcp_kimodo", "--port", String(PORT), "--device", "cuda:0", "--text-encoder-mode", "local"], {
        env: baseEnv(),
        stdio: ["ignore", out, out],
        windowsHide: true,
      });
      state.child = child;
      state.pid = child.pid || 0;
      state.ready = false;
      touch();
      child.on("exit", (code, signal) => {
        logLine("kimodo: exited", `code=${code}`, `signal=${signal}`);
        state.child = null;
        state.pid = 0;
        state.ready = false;
      });
      const deadline = Date.now() + READY_TIMEOUT_MS;
      while (Date.now() < deadline) {
        if (!state.child) throw new Error("进程已退出（看 kimodo-service.log）");
        if (await probe()) {
          state.ready = true;
          touch();
          logLine("kimodo: ready");
          return kimodoStatus();
        }
        await new Promise((r) => setTimeout(r, 3000));
      }
      throw new Error(`等待就绪超时（${READY_TIMEOUT_MS / 1000}s）`);
    } catch (error) {
      state.lastError = String(error?.message || error);
      logLine("kimodo: start failed", state.lastError);
      await stopKimodo().catch(() => {});
      throw error;
    } finally {
      state.starting = null;
    }
  })();
  return state.starting;
}

export async function stopKimodo() {
  const child = state.child;
  state.ready = false;
  if (!child) {
    // 兜底：不是本进程拉起的（或子进程句柄丢了），按端口找 PID 强杀，避免"停不掉还占着 11 GB"。
    if (!(await probe())) {
      // 探测失败＝它可能已经卡死（实测 /capabilities 时通时不通）：按命令行再找一次，找到就停，
      //   否则 19 GB commit 会一直挂着，把本机推理逼进换页（用户 2026-11-18）。
      const pids = pidsByCommandLine("motionmcp");
      if (!pids.length) return { ok: true, stopped: false };
      logLine("kimodo: probe failed, stopping by command line", `pids=${pids.join(",")}`);
      for (const pid of pids) {
        try { spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }); } catch {}
      }
      await new Promise((r) => setTimeout(r, 4000));
      return { ok: true, stopped: true, pids };
    }
    const pid = pidOnPort(PORT);
    if (!pid) return { ok: false, stopped: false, error: `端口 ${PORT} 被占用但找不到 PID` };
    logLine("kimodo: stopping by port", `pid=${pid}`);
    try { spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }); } catch {}
    await new Promise((r) => setTimeout(r, 4000));
    return { ok: true, stopped: true };
  }
  const pid = child.pid;
  logLine("kimodo: stopping", `pid=${pid}`);
  try {
    child.kill();
  } catch {}
  // Windows 上子进程偶尔不响应 SIGTERM，兜底强杀整棵树。
  await new Promise((resolve) => {
    let done = false;
    const finish = () => { if (!done) { done = true; resolve(); } };
    child.once("exit", finish);
    setTimeout(() => {
      try { spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }); } catch {}
      setTimeout(finish, 3000);
    }, 8000);
  });
  state.child = null;
  state.pid = 0;
  return { ok: true, stopped: true };
}

// 出片 / Blender 要 GPU 时调用：**先排队等它把手上这一单做完**，再退出。
// 用户 2026-11-13 定：互斥不是"一来就杀掉正在跑的活"，而是排队等待；
//   一次动作生成通常 10–100 秒，等它收尾比半路掐断更省时间（也避免用户以为服务崩了）。
const QUIET_MS = Math.max(5, Number(process.env.KIMODO_QUIET_S || 45)) * 1000;
const QUEUE_WAIT_MS = Math.max(1, Number(process.env.KIMODO_QUEUE_WAIT_MIN || 10)) * 60 * 1000;

// **按命令行找孤儿实例**（用户 2026-11-18 实障）：Kimodo 可能是别处手动拉起的（state.child 为空），
//   而它卡住时 /capabilities 探测会超时 → probe()=false → 以前直接当"没在跑"，19 GB 就这么一直占着。
//   **必须排除 powershell/cmd 自己**（用户 2026-11-29 实障）：过滤串里就带着 motionmcp，旧写法会匹配到
//   自己这条 PowerShell → 每 4 秒杀一次自己、日志刷出 1.1 万条 "stopping by command line"。
//   另外 60 秒内最多扫一次：端口本来就空的时候，不值得每次都拉一个 PowerShell。
let lastScanAt = 0;
function pidsByCommandLine(marker) {
  const m = String(marker || "").trim().replace(/[^\w-]/g, "");
  if (!m) return [];
  if (Date.now() - lastScanAt < 60000) return [];
  lastScanAt = Date.now();
  try {
    const ps = `powershell -NoProfile -Command "Get-CimInstance Win32_Process | Where-Object { $_.ProcessId -ne $PID -and $_.Name -notmatch '^(powershell|cmd)\\.exe$' -and $_.Name -notmatch '^node\\.exe$' -and $_.CommandLine -like '*${m}*' } | ForEach-Object { $_.ProcessId }"`;
    const out = execSync(ps, { encoding: "utf8", windowsHide: true, timeout: 20000 });
    return [...new Set(out.split(/\s+/).map(Number).filter((n) => Number.isFinite(n) && n > 0))];
  } catch { return []; }
}

export async function yieldKimodoToGpu({ maxWaitMs = QUEUE_WAIT_MS, force = true } = {}) {
  if (!(await probe())) {
    // 探测失败再按命令行兜一次：找到就整棵树停掉（它可能只是卡死，而不是没在跑）。
    const pids = pidsByCommandLine("motionmcp");
    if (!pids.length) return { ok: true, stopped: false, waitedMs: 0 };
    logLine("kimodo: probe failed, stopping by command line", `pids=${pids.join(",")}`);
    for (const pid of pids) {
      try { spawn("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true }); } catch {}
    }
    await new Promise((r) => setTimeout(r, 4000));
    return { ok: true, stopped: true, pids, waitedMs: 0 };
  }
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(1000, Number(maxWaitMs) || QUEUE_WAIT_MS);
  let idleReached = false;
  while (Date.now() < deadline) {
    await refreshActivity();
    const idle = state.lastActivityAt ? Date.now() - state.lastActivityAt : Number.MAX_SAFE_INTEGER;
    if (idle > QUIET_MS) { idleReached = true; break; }
    logLine("kimodo: busy, queueing before yield", `idle=${Math.round(idle / 1000)}s`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  const waitedMs = Date.now() - startedAt;
  // **force=false ＝ 不强杀正在干活的 Kimodo**（用户 2026-11-18：互斥不能强行结束当前任务）：
  //   等到超时它还在忙 → 如实返回 busy，让调用方决定（LLM 这一轮就不抢这张卡）。
  if (!idleReached && force !== true) return { ok: true, stopped: false, busy: true, waitedMs };
  const out = await stopKimodo();
  return { ...out, waitedMs };
}

// 空闲回收 + 活跃检测；由 server.js 的定时器驱动。
export async function kimodoTick() {
  if (!state.child) return;
  await refreshActivity();
  if (!state.ready) return;
  if (!state.lastActivityAt) { touch(); return; }
  if (Date.now() - state.lastActivityAt > IDLE_MS) {
    logLine("kimodo: idle timeout, stopping");
    await stopKimodo().catch(() => {});
  }
}

export function kimodoExe() { return EXE; }
