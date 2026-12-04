// 本机 Strata（LLM 推理端）生命周期管理（用户 2026-11-12 晚）：
//   与 Kimodo 同一套口径——按需加载、闲时卸载、出片/Blender/Kimodo 之前让出资源。
//   为什么必须卸载：IQ3_XXS 常驻 44 GB 内存 + 11 GB 显存，这不是"占一点"，是把机器吃满。
//
// 口径：
//   · 启动＝`strata serve --profile <run 配置>`（模型随服务加载；装的是引擎 0.1.59，还不认 `--lazy`，
//     "服务先起、模型后加载"要等引擎升级。当前用 `idle_unload_s` 做按需：空闲 5 分钟自动卸模型、进程留着）；
//   · 停止＝按端口找 PID 结束整棵树，失败再退回 `strata launch --stop`；
//   · 空闲判定＝引擎日志文件在增长就认为有人在用，超过 STRATA_IDLE_MIN 自动卸模型（保留进程）；
//   · 只负责本机这份；3080 / 主推理端不在这里管。
import { spawn, execSync, execFile } from "node:child_process";
import net from "node:net";
import os from "node:os";
import { promisify } from "node:util";
import fs from "node:fs";
import fsp from "node:fs/promises";

const execFileP = promisify(execFile);

// 所有路径/端口/共享方式都可配（2026-12-03 开源化）：优先 settings.strata.*，其次环境变量，最后安全默认。
//   **不再写死任何用户机器路径**；旧机器的路径由 settings.js 的升级逻辑探测一次后写进 settings.strata。
import { loadSettings } from "./settings.js";

const cfgStr = (v) => String(v ?? "").trim();
const cfgInt = (v, min, max, fallback) => {
  const n = Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.floor(n)));
};

const CFG = {
  pythonPath: "", launcherPath: "", modelPath: "", dataDir: "",
  // **服务用的 run 配置**：`strata serve --profile` 读的就是这份 JSON（launch 写的同一份）。
  profilePath: "", engineLogPath: "", serviceLogPath: "",
  port: 8081,
  // Strata 的 `launch` **没有 --host**，用 `--access local|lan|cloudflare|tailscale` 决定监听地址。
  access: "local", apiKey: "",
  idleMs: 30 * 60 * 1000, readyTimeoutMs: 420 * 1000,
  arenaNeedGib: 40, ramHeadroomGib: 2,
  comfyUrl: "http://127.0.0.1:8188",
  idleUnloadS: 300, prefill: "auto", vramReserveMib: 1536,
  quietMs: 45 * 1000, queueWaitMs: 10 * 60 * 1000,
  base: "http://127.0.0.1:8081",
};

// 每次进入入口（启动/停止/卸载/tick/状态接口）先刷新一次（loadSettings 有缓存，代价可忽略）。
export async function refreshStrataConfig(settings = null) {
  const s = settings || await loadSettings().catch(() => null);
  const st = s?.strata && typeof s.strata === "object" ? s.strata : {};
  const pick = (key, envName) => cfgStr(st[key]) || cfgStr(process.env[envName]);
  CFG.pythonPath = pick("pythonPath", "STRATA_PYTHON");
  CFG.launcherPath = pick("launcherPath", "STRATA_LAUNCHER");
  CFG.modelPath = pick("modelPath", "STRATA_MODEL");
  CFG.dataDir = pick("dataDir", "STRATA_DATA");
  CFG.profilePath = pick("profilePath", "STRATA_PROFILE");
  CFG.engineLogPath = pick("engineLogPath", "STRATA_LOG");
  CFG.serviceLogPath = pick("serviceLogPath", "STRATA_SERVICE_LOG");
  CFG.port = cfgInt(st.port, 1, 65535, cfgInt(process.env.STRATA_PORT, 1, 65535, 8081));
  CFG.access = cfgStr(st.access) || cfgStr(process.env.STRATA_ACCESS) || "local";
  CFG.apiKey = cfgStr(st.apiKey) || cfgStr(process.env.STRATA_API_KEY);
  CFG.idleMs = cfgInt(st.idleMinutes, 1, 1440, cfgInt(process.env.STRATA_IDLE_MIN, 1, 1440, 30)) * 60 * 1000;
  CFG.readyTimeoutMs = Math.max(60, Number(process.env.STRATA_READY_TIMEOUT_S || 420)) * 1000;
  CFG.arenaNeedGib = Math.max(8, Number(process.env.STRATA_ARENA_NEED_GIB || 40));
  CFG.ramHeadroomGib = Math.max(0.5, Number(process.env.STRATA_RAM_HEADROOM_GIB || 2));
  CFG.comfyUrl = (cfgStr(st.comfyUrl) || cfgStr(process.env.STRATA_COMFY_URL) || "http://127.0.0.1:8188").replace(/\/+$/, "");
  CFG.idleUnloadS = cfgInt(st.idleUnloadSeconds, 0, 86400, cfgInt(process.env.STRATA_IDLE_UNLOAD_S, 0, 86400, 300));
  CFG.prefill = cfgStr(st.prefill) || cfgStr(process.env.STRATA_PREFILL) || "auto";
  CFG.vramReserveMib = cfgInt(st.vramReserveMib, 0, 262144, cfgInt(process.env.STRATA_VRAM_RESERVE_MIB, 0, 262144, 1536));
  CFG.quietMs = Math.max(10, Number(process.env.STRATA_QUIET_S || 45)) * 1000;
  CFG.queueWaitMs = Math.max(1, Number(process.env.STRATA_QUEUE_WAIT_MIN || 10)) * 60 * 1000;
  CFG.base = `http://127.0.0.1:${CFG.port}`;
  return CFG;
}

const state = {
  ready: false,
  starting: null,
  // 模型是否已加载：卸载后**进程保留**，状态/显存查询继续可用（用户 2026-11-19：
  //   "哪怕不推理，这个也能看 GPU 状态啊"）。只有显式的 /api/strata stop 才会结束进程。
  modelLoaded: false,
  lastActivityAt: 0,
  lastLogSize: 0,
  lastError: "",
  // **慢速模式**（用户 2026-11-19 实障）：内存不够 40 GiB 专家 arena 时，引擎会退化成
  //   "专家从磁盘读"（日志 `not enough RAM for the expert arena`）——prefill 从 1000–1600 tok/s 掉到 ~300。
  //   这里是如实状态（面板能看到），不是静默降级。
  slowMode: null,
  // 引擎实测的 PCIe host→device 带宽（GB/s）：正常 ~24（Gen4），掉到 ~2.8（Gen1）就是链路降速。
  pcieGbs: null,
};

// ── 启动前把内存腾出来（用户 2026-11-19：本机 prefill 又只有 300 tok/s）──────────────
// 根因不是 run 配置：ComfyUI 常驻 25 GiB，Strata 的专家 arena 要 39.97 GiB（只有 25.7 GiB 可用）
//   → 引擎退回"专家从文件读"的慢速模式。启动前先看可用内存；不够就让**本机 ComfyUI**
//   卸掉模型（它空闲时才卸；生成中不打扰），再重看一次。
// 余量不用给太大：引擎自己的判据就是"可用 ≥ arena 需要"（日志里 39.97 GiB）。
//   给 8 GiB 会让 46 GiB 可用时也去卸 ComfyUI 的模型（实测 free=46 仍被判"不够"），纯属误伤。
const freeGib = () => os.freemem() / (1024 ** 3);

async function comfyIsIdle(base) {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 3000);
    const res = await fetch(`${base}/queue`, { signal: ctrl.signal });
    clearTimeout(timer);
    if (!res.ok) return false;
    const q = await res.json();
    return (q?.queue_running?.length || 0) === 0 && (q?.queue_pending?.length || 0) === 0;
  } catch {
    return false;
  }
}

async function freeComfyModels() {
  if (!(await comfyIsIdle(CFG.comfyUrl))) {
    logLine("strata: comfy busy or unreachable, skip /free", CFG.comfyUrl);
    return false;
  }
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 15000);
    const res = await fetch(`${CFG.comfyUrl}/free`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ unload_models: true, free_memory: true }),
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    logLine("strata: comfy /free", `http ${res.status}（把它的模型卸载，给专家 arena 腾内存）`);
    return res.ok;
  } catch (error) {
    logLine("strata: comfy /free failed", String(error?.message || error));
    return false;
  }
}

async function ensureRamForArena() {
  const need = CFG.arenaNeedGib + CFG.ramHeadroomGib;
  let free = freeGib();
  if (free >= need) return { ok: true, freeGib: free, needGib: need };
  logLine("strata: RAM short before start", `free=${free.toFixed(1)}GiB need=${need.toFixed(1)}GiB`);
  // **互斥＝先卸模型再拉服务**（用户 2026-11-19）：ComfyUI 正在出图/出视频时**绝不打扰、也绝不硬等**——
  //   视频一单要跑几十分钟，等 180s 只会白等。这里只看一眼：忙就**这次不启动**（调用方稍后重试），
  //   空闲才卸它的模型，再启动。
  if (!(await comfyIsIdle(CFG.comfyUrl))) {
    throw new Error("ComfyUI 正在出图/出视频（互斥：它是当前最重要的活）：这次不启动 Strata，等它跑完再拉");
  }
  if (await freeComfyModels()) {
    for (let i = 0; i < 12; i += 1) {
      await new Promise((r) => setTimeout(r, 2500));
      free = freeGib();
      if (free >= need) break;
    }
  }
  logLine("strata: RAM after free attempt", `free=${free.toFixed(1)}GiB need=${need.toFixed(1)}GiB`);
  if (free < need) {
    // **不许偷偷降级**：内存不够就不启动，让调用方稍后重试；退化成"专家从磁盘读"只会跑 5 倍慢。
    throw new Error(`内存不够专家 arena：需要 ${need.toFixed(0)} GiB，只有 ${free.toFixed(1)} GiB（已让 ComfyUI 卸模型）——这次不启动慢速模式，等内存释放后重试`);
  }
  return { ok: true, freeGib: free, needGib: need };
}

// 引擎日志尾部（只读最后 64 KB）：用于判"这次是不是慢速模式"。
function readEngineLogTail(maxBytes = 65536) {
  try {
    if (!CFG.engineLogPath) return "";
    const st = fs.statSync(CFG.engineLogPath);
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(CFG.engineLogPath, "r");
    const buf = Buffer.alloc(st.size - start);
    fs.readSync(fd, buf, 0, buf.length, start);
    fs.closeSync(fd);
    return buf.toString("utf8");
  } catch {
    return "";
  }
}

// 只看**这一次启动之后**的日志（旧启动里的慢速记录不能算到这次头上）。
function detectSlowMode() {
  const tail = readEngineLogTail();
  const idx = tail.lastIndexOf("engine started:");
  const cur = idx >= 0 ? tail.slice(idx) : tail;
  // **PCIe 链路速率**（用户 2026-11-19 实障）：引擎每次启动都实测 host→device 带宽。
  //   正常 ~24 GB/s（Gen4）；掉到 ~2.8 GB/s（Gen1）时专家流式读取慢 10 倍 → prefill 从 1400 掉到 ~300 tok/s。
  const pc = cur.match(/PCIe probe: ([\d.]+) GB\/s/);
  if (pc) {
    const gbs = Number(pc[1]);
    state.pcieGbs = gbs;
    if (gbs > 0 && gbs < 10) logLine("strata: PCIe link slow", `${gbs} GB/s（正常 ~24 GB/s / Gen4；很可能是显卡链路掉到 Gen1，重启/切一次 GPU 模式可恢复）`);
  }
  if (/not enough RAM for the expert arena/i.test(cur) && /reads the experts from the file/i.test(cur)) {
    const m = cur.match(/it needs ([\d.]+) GiB and ([\d.]+) GiB is available \(([\d.]+) GiB short/i);
    return {
      at: new Date().toISOString(),
      reason: "内存不足：专家从磁盘读（慢速模式，prefill 约 300 tok/s）",
      needGib: m ? Number(m[1]) : CFG.arenaNeedGib,
      freeGib: m ? Number(m[2]) : null,
      shortGib: m ? Number(m[3]) : null,
    };
  }
  return null;
}

function logLine(...args) {
  try {
    if (!CFG.serviceLogPath) return;
    fs.appendFileSync(CFG.serviceLogPath, `[${new Date().toISOString()}] ${args.join(" ")}\n`, "utf8");
  } catch {}
}

async function probe() {
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    const res = await fetch(`${CFG.base}/v1/models`, { signal: ctrl.signal });
    clearTimeout(timer);
    return res.ok;
  } catch {
    return false;
  }
}

// **端口探活**（只看"进程还在不在"）：模型卸了之后 /v1/models 可能 503，但那不是"服务死了"——
//   用户 2026-11-19 要的正是"不推理也能看到 GPU 状态"。所以存活判定用 TCP，不用 HTTP 语义。
function portAlive(timeoutMs = 1500) {
  return new Promise((resolve) => {
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { sock.destroy(); } catch {} resolve(ok); };
    const sock = net.connect({ host: "127.0.0.1", port: CFG.port });
    sock.setTimeout(timeoutMs, () => finish(false));
    sock.once("connect", () => finish(true));
    sock.once("error", () => finish(false));
  });
}

function touch() { state.lastActivityAt = Date.now(); }

async function refreshActivity() {
  try {
    if (!CFG.engineLogPath) return;
    const st = await fsp.stat(CFG.engineLogPath);
    if (st.size !== state.lastLogSize) {
      state.lastLogSize = st.size;
      touch();
      // 引擎日志有增长＝有人在用（请求来了/模型被 lazy load 回来了）→ 重新记为"已加载"，
      //   否则卸载一次之后就永远不会再让路（显存一直被占着）。
      state.modelLoaded = true;
    }
  } catch {}
}

function runLauncher(args, { wait = false } = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(CFG.pythonPath, [CFG.launcherPath, ...args], {
        env: { ...process.env, PYTHONUTF8: "1" },
        stdio: "ignore",
        windowsHide: true,
        // **不要 detached**（用户 2026-11-19：总是弹两个 cmd 窗口，里面什么都不显示）：
        //   Node 文档写明「Windows 下 detached 的子进程会**拥有自己的控制台窗口**」，windowsHide 压不住它
        //   → python 启动器把 strata.exe / strata-vision.exe 拉起来时各自弹一个黑窗口。
        //   不 detached 也能活过本进程退出（Windows 不会跟着父进程杀子进程），只是不再各占一个控制台。
        detached: false,
      });
    } catch (error) {
      resolve({ ok: false, error: String(error?.message || error) });
      return;
    }
    if (!wait) {
      child.unref();
      resolve({ ok: true, pid: child.pid });
      return;
    }
    child.on("exit", (code) => resolve({ ok: code === 0, code }));
    child.on("error", (error) => resolve({ ok: false, error: String(error?.message || error) }));
  });
}

// 端口上的监听进程 PID（Windows netstat）：serve 不是本进程拉起的（或句柄丢了）时用它兜底停止。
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

// 启动前把 run 配置调成**这台机器能用的样子**（用户 2026-11-14）：
//   · **不能有 `lazy_load` / `--lazy`**：装的是引擎 0.1.59，它不认 `--lazy`（实测 "unknown argument: --lazy"，
//     引擎起不来）；"服务先起、模型后加载"要等引擎升级后才可用；
//   · `idle_unload_s`：空闲一段时间由**引擎自己卸模型**（进程留着），下次请求再加载——这是当前可用的"按需加载"。
// **prefill 块大小必须是 auto**（用户 2026-11-18 实障）：早期日志是 `--prefill auto`（单块最大 32768），
//   大 prompt 能跑 1038–1653 tok/s；后来 profile 被改成 `--prefill 8192`，同样的大 prompt 只有 ~300 tok/s（约 1/5）。
//   这里在启动前把 profile 里**所有** `--prefill` 的值统一改回 auto（settings.strata.prefill / STRATA_PREFILL 可覆盖）。
// **VRAM 余量下限**（用户 2026-11-19 实障：prefill 又只有 300 tok/s）：
//   引擎的快速 prefill 走的是 *layer-major super-chunk*（日志 `strata prefill: layer-major ...`，约 1400 tok/s）；
//   它要求开始前还剩 ≥~800 MiB 显存——现在只剩 675–691 MiB，于是退化成普通分块（约 300 tok/s）。
//   引擎自己的日志也一直在建议 `--vram-reserve-mib 1472/1536/1600`。这里把 profile 里的值抬到不低于设定下限。
async function ensureProfileSane() {
  const cfg = JSON.parse(await fsp.readFile(CFG.profilePath, "utf8"));
  let changed = false;
  // 递归把所有数组里的 `--lazy` 拿掉（它不止在 args 里：user_args / launch_set / args_derived 都可能有），
  //   同时把每一处 `--prefill <值>` 统一改成 PREFILL、`--vram-reserve-mib <值>` 抬到下限。
  const walk = (node) => {
    if (Array.isArray(node)) {
      const kept = node.filter((x) => x !== "--lazy");
      if (kept.length !== node.length) changed = true;
      for (let i = 0; i < kept.length - 1; i += 1) {
        // 只改**数值**那一种；launch_set 里是纯 flag 名（形如 ["--prefill","--vram-reserve-mib"]），不能动。
        if (kept[i] === "--prefill" && /^\d+$/.test(String(kept[i + 1])) && String(kept[i + 1]) !== CFG.prefill) {
          kept[i + 1] = CFG.prefill;
          changed = true;
        }
        if (kept[i] === "--vram-reserve-mib" && /^\d+$/.test(String(kept[i + 1]))
          && Number(kept[i + 1]) < CFG.vramReserveMib) {
          kept[i + 1] = String(CFG.vramReserveMib);
          changed = true;
        }
      }
      for (const item of kept) walk(item);
      return kept;
    }
    if (node && typeof node === "object") {
      for (const key of Object.keys(node)) node[key] = walk(node[key]);
    }
    return node;
  };
  const next = walk(cfg);
  if (next.lazy_load !== undefined) { delete next.lazy_load; changed = true; }
  if (next.idle_unload_s !== CFG.idleUnloadS) { next.idle_unload_s = CFG.idleUnloadS; changed = true; }
  if (changed) await fsp.writeFile(CFG.profilePath, `${JSON.stringify(next, null, 1)}\n`, "utf8");
  return changed;
}

export function strataStatus() {
  return {
    running: state.ready,
    modelLoaded: state.modelLoaded === true,
    access: CFG.access,
    port: CFG.port,
    url: CFG.base,
    model: CFG.modelPath,
    idleMs: state.lastActivityAt ? Date.now() - state.lastActivityAt : 0,
    idleTimeoutMs: CFG.idleMs,
    lastError: state.lastError,
    // 慢速模式（专家从磁盘读）：null＝正常；有值＝这次启动内存不够，prefill 会慢约 5 倍。
    slowMode: state.slowMode,
    // 引擎实测 PCIe 带宽（GB/s）：<10 就是链路降速（Gen1），prefill/解码都会慢一个数量级。
    pcieGbs: state.pcieGbs,
    freeRamGib: Number(freeGib().toFixed(1)),
  };
}

export async function startStrata() {
  await refreshStrataConfig();
  if (state.starting) return state.starting;
  if (state.ready) { touch(); return strataStatus(); }
  state.starting = (async () => {
    try {
      state.lastError = "";
      if (await probe()) {
        state.ready = true;
        state.modelLoaded = true;
        touch();
        state.slowMode = detectSlowMode();
        if (state.slowMode) logLine("strata: SLOW MODE", JSON.stringify(state.slowMode));
        logLine("strata: already listening, adopt", CFG.base);
        return strataStatus();
      }
      // 开源版：路径全部来自 settings.strata（或环境变量）。没配就**如实说清**，不 spawn 一个空路径。
      if (!CFG.pythonPath || !CFG.launcherPath) {
        throw new Error("本机推理端未配置：请在「设置 → 本机推理端」填写 Python 与 Strata 启动脚本路径（或环境变量 STRATA_PYTHON / STRATA_LAUNCHER）");
      }
      const hasProfile = CFG.profilePath && await fsp.access(CFG.profilePath).then(() => true).catch(() => false);
      if (hasProfile) {
        logLine("strata: serving", CFG.profilePath, `port=${CFG.port}`);
        await ensureProfileSane().catch((error) => logLine("strata: profile fix failed", String(error?.message || error)));
        state.slowMode = null;
        // **启动前腾内存**：不够 40 GiB arena 就会退化到"专家从磁盘读"（prefill 5 倍慢）。
        await ensureRamForArena().catch((error) => logLine("strata: ram check failed", String(error?.message || error)));
        await runLauncher(["serve", "--profile", CFG.profilePath]);
      } else {
        // 没有 run 配置（新机器/被删）→ 退回 launch（会加载模型），至少服务能用。
        if (!CFG.modelPath || !CFG.dataDir) {
          throw new Error("本机推理端没有可用的 run 配置（profile），且未填写模型/数据目录（settings.strata.modelPath / dataDir）");
        }
        logLine("strata: launching (no profile)", CFG.modelPath, `access=${CFG.access}`);
        const launchArgs = ["launch", "--model-path", CFG.modelPath, "--data-dir", CFG.dataDir, "--port", String(CFG.port), "--access", CFG.access];
        if (CFG.apiKey) launchArgs.push("--api-key", CFG.apiKey); else launchArgs.push("--no-api-key");
        await runLauncher(launchArgs);
      }
      const deadline = Date.now() + CFG.readyTimeoutMs;
      while (Date.now() < deadline) {
        if (await probe()) {
          state.ready = true;
          state.modelLoaded = true;
          touch();
          state.slowMode = detectSlowMode();
          if (state.slowMode) logLine("strata: SLOW MODE", JSON.stringify(state.slowMode));
          logLine("strata: ready");
          return strataStatus();
        }
        await new Promise((r) => setTimeout(r, 5000));
      }
      throw new Error(`等待就绪超时（${Math.round(CFG.readyTimeoutMs / 1000)}s，看 ${CFG.engineLogPath || "引擎日志"}）`);
    } catch (error) {
      state.lastError = String(error?.message || error);
      logLine("strata: start failed", state.lastError);
      throw error;
    } finally {
      state.starting = null;
    }
  })();
  return state.starting;
}

export async function stopStrata() {
  await refreshStrataConfig();
  if (!(await portAlive())) {
    state.ready = false;
    state.modelLoaded = false;
    return { ok: true, stopped: false };
  }
  logLine("strata: stopping");
  // serve 是我们自己拉的独立进程：按端口找 PID、连子进程树一起结束；找不到再退回 launch --stop。
  const pid = pidOnPort(CFG.port);
  if (pid) {
    logLine("strata: stopping by port", `pid=${pid}`);
    try {
      await execFileP("taskkill", ["/PID", String(pid), "/T", "/F"], { windowsHide: true, timeout: 20000 });
    } catch (error) {
      logLine("strata: taskkill failed", String(error?.message || error));
    }
  } else {
    await runLauncher(["launch", "--stop"], { wait: true }).catch(() => {});
  }
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    if (!(await probe())) {
      state.ready = false;
      logLine("strata: stopped");
      return { ok: true, stopped: true };
    }
    await new Promise((r) => setTimeout(r, 2000));
  }
  state.ready = false;
  state.modelLoaded = false;
  state.lastError = "stop timeout（端口仍在响应）";
  logLine("strata: stop timeout");
  return { ok: false, stopped: false, error: state.lastError };
}

// **只卸载模型、保留进程**（用户 2026-11-14：ComfyUI / Strata 能留进程就留）：
//   Strata 自带 `POST /unload?wait=1`（等当前请求做完，最多 300s），卸载后**进程还活着**，
//   下次请求按它自己的 lazy_load 重新加载。比 `launch --stop` 少了"进程重启"这一截。
//   注：模型本身仍要重新加载（72GB 分片，1–3 分钟），这是卸载模型的固有代价；
//   但至少不用再等进程冷启动 + 端口就绪。
export async function unloadStrata({ waitSec = 300 } = {}) {
  await refreshStrataConfig();
  if (!(await portAlive())) {
    state.ready = false;
    state.modelLoaded = false;
    return { ok: true, unloaded: false, reason: "not-running" };
  }
  // 已经卸过（或引擎自己按 idle_unload_s 卸了）：不用再打 /unload，进程继续活着。
  if (state.modelLoaded === false) {
    touch();
    return { ok: true, unloaded: false, reason: "already-unloaded" };
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), Math.max(30, waitSec + 30) * 1000);
  try {
    // 必须带 JSON 头：实测不带时引擎回 **415 Unsupported Media Type**（日志 05:51:27 unload failed http 415），
    //   结果"只卸模型保留进程"一直没成功过，只能退回整进程停止。
    const res = await fetch(`${CFG.base}/unload?wait=1`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: "{}",
      signal: ctrl.signal,
    });
    clearTimeout(timer);
    if (!res.ok) {
      // 404/409＝引擎里本来就没有加载中的模型（或已按 idle_unload_s 卸过）——**进程保留**，算"已让路"。
      if (res.status === 404 || res.status === 409) {
        state.ready = true;
        state.modelLoaded = false;
        touch();
        logLine("strata: no model loaded (process kept)", `http ${res.status}`);
        return { ok: true, unloaded: false, reason: "already-unloaded", httpStatus: res.status };
      }
      logLine("strata: unload failed", `http ${res.status}`);
      return { ok: false, unloaded: false, error: `http ${res.status}` };
    }
    state.ready = true;   // 进程还在，只是模型被卸了
    state.modelLoaded = false;
    touch();
    logLine("strata: model unloaded (process kept)");
    return { ok: true, unloaded: true };
  } catch (error) {
    clearTimeout(timer);
    const msg = String(error?.message || error);
    logLine("strata: unload error", msg);
    return { ok: false, unloaded: false, error: msg };
  }
}

// 出片 / Blender / Kimodo 要资源时调用：**先排队等它把当前请求做完**，再卸载模型（保留进程）。
export async function yieldStrataToGpu() {
  await refreshStrataConfig();
  // **正在加载中**：先等它加载完再走下面的探测/卸载（用户 2026-11-14 自动拉起后的竞态）——
  //   否则 probe 探不到就返回，模型随后照样加载、占满 44 GB，和 Blender/ComfyUI 直接撞车。
  if (state.starting) await state.starting.catch(() => {});
  if (!(await portAlive())) return { ok: true, stopped: false, waitedMs: 0 };
  const startedAt = Date.now();
  const deadline = startedAt + CFG.queueWaitMs;
  while (Date.now() < deadline) {
    await refreshActivity();
    const idle = state.lastActivityAt ? Date.now() - state.lastActivityAt : Number.MAX_SAFE_INTEGER;
    if (idle > CFG.quietMs) break;
    logLine("strata: busy, queueing before yield", `idle=${Math.round(idle / 1000)}s`);
    await new Promise((r) => setTimeout(r, 3000));
  }
  const waitedMs = Date.now() - startedAt;
  const out = await unloadStrata();
  if (out.ok) return { ...out, waitedMs };
  // **卸载失败也不再杀进程**（用户 2026-11-19）：进程留着，状态/显存查询还能用；
  //   "让路"失败的代价是显存没腾干净，但比"连状态都看不到"好。只如实记一条，等下一轮再试。
  logLine("strata: unload unavailable, keeping process", String(out.error || ""));
  return { ...out, kept: true, waitedMs, error: out.error || "unload failed (process kept)" };
}

export async function strataTick() {
  await refreshStrataConfig();
  // **先探活**（用户 2026-11-19）：不探就发现不了"进程被外部杀掉/引擎自己退出"——
  //   以前 state.ready 一直停在 true，面板显示在跑、实际 8081 早就没了。
  //   用 TCP 只用"端口在不在"判存活：模型卸了不影响进程，也就不该显示成"服务没了"。
  if (!(await portAlive())) {
    if (state.ready) {
      state.ready = false;
      state.modelLoaded = false;
      logLine("strata: process gone (engine exited or was killed externally)");
    }
    return;
  }
  if (!state.ready) { state.ready = true; touch(); return; }
  await refreshActivity();
  if (!state.lastActivityAt) { touch(); return; }
  if (Date.now() - state.lastActivityAt > CFG.idleMs) {
    // 空闲超时：**只卸载模型、保留进程**（用户 2026-11-14）；**卸载失败也不结束进程**
    //   （用户 2026-11-19：Strata 即使不推理也要能看 GPU 状态）。
    if (state.modelLoaded === false) return;
    logLine("strata: idle timeout, unloading model");
    const r = await unloadStrata().catch(() => ({ ok: false }));
    if (!r.ok) logLine("strata: idle unload failed (process kept)", String(r.error || ""));
  }
}
