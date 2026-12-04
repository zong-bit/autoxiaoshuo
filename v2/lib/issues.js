// 问题记录（`issues.ndjson`）——测试期总控的**问题台账**（用户 2026-10-22 定）。
//
// 为什么要有：现在问题只散落在 log 和总控的 say 里，换个会话就找不到；报告也只能靠日志反推。
//   这里给总控一个**显式通道**：遇到坑就记一条（kind/what/evidence），每轮把"未解决的"注入给它，
//   免得它重复踩、也免得它忘了自己遇到过什么。
//
// 边界：**只记录**——不拦截流程、不自动改规则；是否采纳、要不要修，由人（+更强的模型）裁决。
import fs from "node:fs/promises";
import path from "node:path";
import { DATA_DIR, stateFile } from "./paths.js";
import { logEvent } from "./log.js";

export const ISSUES_FILE = "issues.ndjson";
// **全局台账**（用户 2026-10-23 定）：问题记录／模型提的改进意见**不能跟着任务一起消失**——
//   任务的 issues.ndjson 随 job 目录删除（DELETE 是直接删、不归档），所以这里再镜像一份到 data/_issues.ndjson。
//   `data/_` 前缀的目录不是任务（listJobs 会跳过），删任务不会动它。
export const GLOBAL_ISSUES_FILE = path.join(DATA_DIR, "_issues.ndjson");

async function readAll(jobId) {
  try {
    const text = await fs.readFile(stateFile(jobId, ISSUES_FILE), "utf8");
    return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// 读全局台账（不随任务删除；按时间正序）。任务里没有、但曾经记过的都在这里。
export async function listGlobalIssues() {
  try {
    const text = await fs.readFile(GLOBAL_ISSUES_FILE, "utf8");
    return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch { return []; }
}

// 记一条问题。kind：contract（契约/结构）| agent（模型行为）| infra（算力/接口）| other
// status：open | fixed | wontfix（默认 open；"fixed" 也要留痕，方便报告算复发）
// fingerprint（可选）：同类问题用同一个指纹（**不再跳过，而是累加复发次数**）——
//   用户 2026-11-09：「失败的案例应该要总结原因」→ 台账要能看出"同一个坑踩了几次"，而不是每次只记一条新的。
// scene/segment/phase（可选）：**结构化定位**，段准备时按"这一场这一段"把已知坑喂给对应 agent。
export async function logIssue(jobId, { kind = "other", what = "", evidence = "", status = "open", by = "conductor", fingerprint = "", scene = "", segment = null, phase = "" } = {}) {
  const text = String(what || "").trim();
  if (!text) return { ok: false, error: "what 不能为空（问题是什么）" };
  const fp = String(fingerprint || "").trim();
  let count = 1;
  let firstAt = "";
  if (fp) {
    const prev = await readAll(jobId);
    const same = prev.filter((x) => String(x?.fingerprint || "") === fp);
    if (same.length) {
      const last = same[same.length - 1];
      count = Math.max(1, Number(last.count) || 1) + 1;
      firstAt = String(last.firstAt || last.at || "");
    }
  }
  const now = new Date().toISOString();
  const segNum = segment == null || !Number.isFinite(Number(segment)) ? null : Number(segment);
  const item = {
    id: `iss-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e4).toString(36)}`,
    at: now, kind: String(kind || "other"), what: text.slice(0, 800),
    evidence: String(evidence || "").slice(0, 1200), status: String(status || "open"), by: String(by || "conductor"),
    ...(String(scene || "").trim() ? { scene: String(scene).trim() } : {}),
    ...(segNum != null ? { segment: segNum } : {}),
    ...(String(phase || "").trim() ? { phase: String(phase).trim() } : {}),
    ...(fp ? { fingerprint: fp, count, firstAt: firstAt || now } : { count: 1 }),
  };
  try {
    await fs.appendFile(stateFile(jobId, ISSUES_FILE), `${JSON.stringify(item)}\n`, "utf8");
  } catch (error) {
    return { ok: false, error: `写入 issues.ndjson 失败：${String(error?.message || error)}` };
  }
  // **同一份同时写进全局台账**（带 jobId）：任务被删后，这条记录仍然在——用户 2026-10-23：
  //   「模型的使用建议应该单独全局保存的，不应该随着任务一起删掉」。写失败只记日志，不影响任务（台账是附加物）。
  try {
    await fs.mkdir(path.dirname(GLOBAL_ISSUES_FILE), { recursive: true });
    await fs.appendFile(GLOBAL_ISSUES_FILE, `${JSON.stringify({ ...item, jobId: String(jobId || "") })}\n`, "utf8");
  } catch (error) {
    await logEvent(jobId, { type: "issue", phase: "global-write-failed", ok: false, id: item.id, error: String(error?.message || error) }).catch(() => {});
  }
  await logEvent(jobId, { type: "issue", phase: "logged", id: item.id, kind: item.kind, status: item.status, count: item.count, what: item.what.slice(0, 160) }).catch(() => {});
  return { ok: true, item, repeated: count > 1, count };
}

export async function listIssues(jobId) {
  return readAll(jobId);
}

// **按场景/段取"已知坑"**（用户 2026-11-09）：段准备时把这一场这一段踩过的坑（含复发次数）喂给对应 agent。
//   同一 fingerprint 只留最新一条（count＝复发次数）；没写 scene/segment 的通用问题一并带上。
export async function issuesForTopic(jobId, { scene = "", segment = null, limit = 20 } = {}) {
  const all = await readAll(jobId);
  const open = all.filter((i) => String(i?.status || "open") === "open");
  const sc = String(scene || "").trim();
  const seg = segment == null ? null : Number(segment);
  const hit = open.filter((i) => {
    if (sc && String(i?.scene || "").trim() && String(i.scene).trim() !== sc) return false;
    if (seg != null && i?.segment != null && Number(i.segment) !== seg) return false;
    return true;
  });
  const byKey = new Map();
  for (const i of hit) {
    const key = String(i.fingerprint || i.id || "");
    const prev = byKey.get(key);
    if (!prev) { byKey.set(key, { ...i, count: Math.max(1, Number(i.count) || 1) }); continue; }
    const latest = String(i.at || "") >= String(prev.at || "") ? i : prev;
    byKey.set(key, { ...latest, count: Math.max(1, Number(i.count) || 1, Number(prev.count) || 1) });
  }
  return [...byKey.values()].sort((a, b) => String(b.at || "").localeCompare(String(a.at || ""))).slice(0, limit);
}

// 已知坑 → 喂给 agent 的一段事实（**不是待办**：是"上一版被挡回过的原因"，这次必须避开）。
export function pitfallsFact(items, { title = "本段已知坑" } = {}) {
  const list = (Array.isArray(items) ? items : []).filter((i) => String(i?.what || "").trim());
  if (!list.length) return "";
  return `【${title}（问题台账；同类问题标了复发次数——这次必须避开，不要再犯）】\n`
    + list.slice(0, 8).map((i) => `- [${i.phase || i.kind || "问题"}] ${String(i.what).slice(0, 220)}（复发 ${Math.max(1, Number(i.count) || 1)} 次）`).join("\n");
}

// 每轮注入总控的**短事实**（只列未解决的前 N 条；同一指纹合并成一条并显示复发次数）。
export async function issuesFactText(jobId, limit = 8) {
  const open = await issuesForTopic(jobId, { limit });
  if (!open.length) return "";
  // "共 N 条"按**同类归并后**的条数算（同一 fingerprint 的复发记录不重复计数）。
  const all = await readAll(jobId);
  const uniq = new Set(all.filter((i) => String(i?.status || "open") === "open")
    .map((i) => String(i.fingerprint || i.id || "")));
  return `【未解决问题（你自己记的；共 ${uniq.size} 条，这里列最近 ${open.length} 条）】\n`
    + open.map((i) => `- [${i.kind}] ${String(i.what).slice(0, 160)}${Number(i.count) > 1 ? `（复发 ${i.count} 次）` : ""}${i.evidence ? `（证据：${String(i.evidence).slice(0, 100)}）` : ""}`).join("\n")
    + `\n（这些是**记录**，不是待办清单：要动手就派给对应 agent；解决了用 log_issue 记一条 status:"fixed"。）`;
}
