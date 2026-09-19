// 注册表落盘与双写。
// 双写铁律：注册表任何写操作，文件（data/jobs/<id>/registries/<kind>.json）与任务快照
// （job.registries）两处同步——只写一处会在任务重启/恢复时丢状态（吸取 humanConfirmed 教训）。
import fs from "node:fs/promises";
import path from "node:path";
import { JOBS_DIR } from "../settings.js";
import { isRegistryKind, normalizeRegistry, touchRegistry, REGISTRY_KINDS } from "./schema.js";

function registryPath(jobId, kind) {
  if (!/^[a-zA-Z0-9_-]+$/.test(String(jobId || ""))) throw new Error("无效的任务 ID");
  if (!isRegistryKind(kind)) throw new Error(`未知注册表类型：${kind}`);
  return path.join(JOBS_DIR, String(jobId), "registries", `${kind}.json`);
}

// 读单个注册表（文件为准）。不存在返回 null。
export async function readRegistry(jobId, kind) {
  try {
    const raw = await fs.readFile(registryPath(jobId, kind), "utf8");
    return normalizeRegistry(kind, JSON.parse(raw));
  } catch {
    return null;
  }
}

// 读全部注册表（一次返回七类，缺的省略）
export async function readAllRegistries(jobId) {
  const out = {};
  for (const kind of REGISTRY_KINDS) {
    const data = await readRegistry(jobId, kind);
    if (data) out[kind] = data;
  }
  return out;
}

// 写注册表：归一化+盖时间戳 → 落盘文件 → 同步任务快照 → 调度持久化。
// job 可为 null（离线迁移场景，只写文件）；persist 为 jobs.js 传入的 schedulePersist。
export async function writeRegistry(job, kind, data, { persist = null } = {}) {
  const normalized = touchRegistry(kind, data);
  const jobId = job?.id;
  if (!jobId) throw new Error("写注册表需要任务 ID");
  await fs.mkdir(path.dirname(registryPath(jobId, kind)), { recursive: true });
  await fs.writeFile(registryPath(jobId, kind), JSON.stringify(normalized, null, 2), "utf8");
  if (job) {
    if (!job.registries || typeof job.registries !== "object") job.registries = {};
    job.registries[kind] = normalized;
    if (typeof persist === "function") persist(job);
  }
  return normalized;
}

// 恢复/加载入口用：把文件里的注册表同步回任务快照（文件比快照新时以文件为准）。
// 任何读 job.registries 做决策的路径（流水线、渲染组装）入口先调一次，保证两处一致。
export async function syncRegistriesFromDisk(job) {
  if (!job?.id) return;
  const onDisk = await readAllRegistries(job.id);
  if (!Object.keys(onDisk).length) return;
  job.registries = { ...(job.registries || {}), ...onDisk };
}

// 旧任务兜底推导专用：批量写（每个 kind 各写一次文件+快照）
export async function writeRegistriesBulk(job, map, { persist = null } = {}) {
  const written = {};
  for (const [kind, data] of Object.entries(map)) {
    written[kind] = await writeRegistry(job, kind, data, { persist: null });
  }
  if (job && typeof persist === "function") persist(job);
  return written;
}
