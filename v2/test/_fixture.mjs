// 测试隔离工具（**唯一一份实现**）：临时数据目录 / 夹具任务 / 清理 / 真实 data 零残留自检。
//
// 用法（每个 verify 脚本必须在**最前面**import 本模块，且早于任何 lib/* 业务模块）：
//     import { assertIsolated, makeFixtureJob, cleanup } from "./_fixture.mjs";
//     import { jobDir } from "../lib/paths.js";   // ← 它读到的是本模块设好的 V2_DATA_DIR
//
// 机制：本模块被求值时**立刻**把 V2_DATA_DIR / V2_BACKUPS_DIR 指到一个
// `fs.mkdtempSync(os.tmpdir()/v2-verify-*)` 独立临时目录；因此其后被求值的 lib/paths.js 及其派生
// （DATA_DIR / ASSETS_DIR / jobDir / log.ndjson / BACKUPS_DIR；总控系统工具会把 data/ 子树映射到 DATA_DIR）
// 全部落进临时目录，**真实 v2/data、v2/backups 一个字节都不碰**。进程退出（正常结束 / throw / process.exit）时
// 删掉整个临时目录，并比对"真实 v2/data 目录清单"运行前后是否完全一致（不一致就报错并置非零退出码）。
//
// 若外层已设好 V2_DATA_DIR（批量跑：多个脚本共用同一临时目录、共享夹具），本模块只复用、不删除——
// 清理权归外层（见 test/run_all.mjs）。
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

// 真实 v2 根 + 真实 data 目录（**永不被环境变量覆盖**；只用来做快照/零残留自检与只读取样）。
const REAL_V2_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const REAL_DATA_DIR = path.join(REAL_V2_ROOT, "data");

// 是否由本模块"拥有"临时目录（拥有才负责删除）；外层已设 V2_DATA_DIR（批量跑）时不拥有。
const OWNER = !process.env.V2_DATA_DIR;
let TEMP_ROOT = "";
if (OWNER) {
  TEMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "v2-verify-"));
  process.env.V2_DATA_DIR = path.join(TEMP_ROOT, "data");
  process.env.V2_BACKUPS_DIR = path.join(TEMP_ROOT, "backups");
} else {
  TEMP_ROOT = path.dirname(path.resolve(process.env.V2_DATA_DIR));
}
export const TEMP_DATA_DIR = path.resolve(process.env.V2_DATA_DIR);
export { TEMP_ROOT, REAL_DATA_DIR };

// ───────── 设置文件也要隔离（**同 DATA_DIR/BACKUPS_DIR 的口径**）─────────
// 为什么非要有这条：`saveSettings` 写的是 `v2/settings.json`（真实文件）。测试里只要有一处写设置，
// 就会**改掉用户的真实设置**（模型地址/算力节点/分辨率…）。做法：把真实设置**复制一份**到临时区，
// 让本进程的 loadSettings/saveSettings 全落在副本上；真实文件一个字节不碰。
// 已存在就不覆盖：批量跑时多个脚本共享同一份，保留前一个脚本有意改过的状态。
if (!process.env.V2_SETTINGS_FILE) process.env.V2_SETTINGS_FILE = path.join(TEMP_ROOT, "settings.json");
const REAL_SETTINGS_FILE = path.join(REAL_V2_ROOT, "settings.json");
try {
  if (fs.existsSync(REAL_SETTINGS_FILE) && !fs.existsSync(process.env.V2_SETTINGS_FILE)) {
    fs.copyFileSync(REAL_SETTINGS_FILE, process.env.V2_SETTINGS_FILE);
  }
} catch (error) {
  console.error(`[隔离] 复制设置文件失败（测试将用默认设置）：${String(error?.message || error)}`);
}

// 测试确定性（2026-11-28）：**关掉备用 LLM 端点**。
//   真实 settings 里备用端点常是开着的且 agents:["*"]，mock 测试的请求会偶尔被打到真实端点
//   （100.92.206.93:8090）——测试忽真忽假（时而有 capture、时而没有），还会烧真实算力。
//   只改临时副本，绝不碰真实 v2/settings.json；需要测备用路由的脚本自己显式打开。
try {
  const raw = fs.readFileSync(process.env.V2_SETTINGS_FILE, "utf8");
  const data = JSON.parse(raw);
  if (data?.llm?.secondary) {
    data.llm.secondary.enabled = false;
    if (data.llm.secondary.dynamic) data.llm.secondary.dynamic.enabled = false;
  }
  // 统一推理节点（llm.nodes）**优先级高于旧 baseUrl**（见 settings.llmNodesCompatView）：
  //   测试把 mock 地址写进 llm.baseUrl 时，真实 settings 里的 nodes 还在 → 请求仍打到真实端点，
  //   捕获为空/内容对不上（2026-12-04 实测：verify_skills 等 8 个脚本假失败）。
  //   只清理临时副本：默认清空 nodes/extra，测试统一走 baseUrl(mock)；要测节点的脚本自己显式设置。
  if (data?.llm) {
    delete data.llm.nodes;
    delete data.llm.extra;
  }
  // 夜间全自动测试开关是**真机**上的状态；测试要看到"等人确认"的闸门，不能被它自动通过。
  //   要测自动通过的脚本自己在内存里显式打开（见 verify_gates / verify_v0912 等）。
  if (data?.gates) data.gates.autoApprove = false;
  // **测试绝不推真实 QQ**（2026-12-04 实障）：副本里还带着真实的 notify.enabled/机器人凭据，
  //   测试触发 gate / ask_user 时会把"等你确认""等你回答"真的发到用户手机 → 刷屏。
  //   只关临时副本的发送开关，真实 v2/settings.json 不动；要测通知的脚本自己显式打开。
  if (data?.notify) {
    data.notify.enabled = false;
    data.notify.webhookUrl = "";
  }
  fs.writeFileSync(process.env.V2_SETTINGS_FILE, JSON.stringify(data, null, 2), "utf8");
} catch { /* 没有设置文件/不是 JSON：保持原样（测试会走默认设置） */ }

// **把测试的 LLM 指向 mock（唯一正确写法）**：
//   只改 settings.llm.baseUrl 是不够的——`loadSettings` 的 upgradeSettings 会把「缺 llm.nodes」当成旧配置，
//   从 llm.baseUrl/secondary/extra **重新迁移出一份 nodes**，而 nodes 的优先级高于 baseUrl（见 llmNodesCompatView）。
//   实测后果（2026-12-04）：verify_v081/v083/v09/skills/v084/v0912/shots 的 mock 全没生效，请求真的打到
//   100.115.82.53:8000，捕获为空、断言假失败，还烧真实推理。
//   这里统一：改 baseUrl 的同时**删掉 nodes/extra、关掉 secondary**，让 mock 成为唯一路由。
export function useMockLlm(settings, baseUrl, fields = {}) {
  const s = settings || {};
  s.llm = { ...(s.llm || {}), ...fields, baseUrl };
  delete s.llm.nodes;
  delete s.llm.extra;
  if (s.llm.secondary) s.llm.secondary = null;
  return s;
}

// ───────── 真实 v2/data 快照（导入时抓一次，清理时再抓一次比对）─────────
function listDirNames(dir) {
  try {
    return fs.readdirSync(dir, { withFileTypes: true }).map((e) => e.name).sort();
  } catch (error) {
    if (error?.code === "ENOENT") return [];
    throw error;
  }
}
const realBefore = listDirNames(REAL_DATA_DIR);
let cleaned = false;
let residueOk = true;

console.log(`[隔离] 临时工作区：${TEMP_ROOT}（本模块拥有=${OWNER}）`);
console.log(`[隔离] 数据目录 → ${TEMP_DATA_DIR}`);
console.log(`[隔离] 真实 v2/data 快照（${realBefore.length} 项）：${JSON.stringify(realBefore)}`);

// 断言：本进程的数据目录确实落在临时工作区里（即"根本没写进真实 data 目录"）。
export function assertIsolated() {
  const dataDir = process.env.V2_DATA_DIR ? path.resolve(process.env.V2_DATA_DIR) : "";
  const inside = dataDir === TEMP_DATA_DIR || dataDir.startsWith(TEMP_ROOT + path.sep);
  if (!inside) throw new Error(`测试未隔离：DATA_DIR=${dataDir} 不在临时工作区 ${TEMP_ROOT} 内`);
  return dataDir;
}

// 造一个夹具任务目录（固定前缀 + 随机后缀），返回 jobId。统一入口，所有脚本共用这一份。
export function makeFixtureJob(prefix = "_verify") {
  const dataDir = assertIsolated();
  const jobId = `${String(prefix).replace(/[^0-9A-Za-z_.\u4e00-\u9fff-]+/g, "_")}-${Date.now().toString(36)}${Math.floor(Math.random() * 1e6).toString(36)}`;
  fs.mkdirSync(path.join(dataDir, jobId), { recursive: true });
  return jobId;
}

// 清理（唯一实现）：删掉临时目录 → 断言真实 v2/data 目录清单与运行前**完全一致**。
export function cleanup() {
  if (cleaned) return residueOk;
  cleaned = true;
  if (OWNER) {
    try { fs.rmSync(TEMP_ROOT, { recursive: true, force: true }); } catch (error) {
      console.error(`[清理] 临时工作区删除失败：${String(error?.message || error)}`);
    }
    const gone = !fs.existsSync(TEMP_ROOT);
    console.log(`[清理] 临时工作区已删除：${TEMP_ROOT}（existsSync=${!gone}）`);
    if (!gone) { residueOk = false; process.exitCode = process.exitCode || 1; }
  } else {
    console.log(`[清理] 复用外层临时工作区（不删）：${TEMP_ROOT}`);
  }
  // 零残留自检：真实 v2/data 目录清单必须逐项不变（不为零就报错、不许忽略）。
  const realAfter = listDirNames(REAL_DATA_DIR);
  const same = JSON.stringify(realAfter) === JSON.stringify(realBefore);
  const added = realAfter.filter((n) => !realBefore.includes(n));
  if (same) {
    console.log(`[隔离] ✔ 真实 v2/data 前后完全一致（${realAfter.length} 项）：${JSON.stringify(realAfter)}`);
  } else {
    residueOk = false;
    process.exitCode = 1;
    console.error(`[隔离] ✘ 真实 v2/data 被改动！新增：${JSON.stringify(added)}（前 ${realBefore.length} 项 / 后 ${realAfter.length} 项）`);
  }
  return residueOk;
}

// 无论正常结束、抛错还是 process.exit：都保证清理一次（try/finally 的等价物，且覆盖 process.exit 路径）。
process.on("exit", () => { cleanup(); });
process.on("uncaughtException", (error) => {
  console.error("[隔离] 未捕获异常：", error);
  cleanup();
  process.exit(1);
});
process.on("unhandledRejection", (error) => {
  console.error("[隔离] 未处理的 Promise 拒绝：", error);
  cleanup();
  process.exit(1);
});
