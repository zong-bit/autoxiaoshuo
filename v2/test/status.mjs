// 只读进度查看：node test/status.mjs <jobId>
// 打印"每段到哪一步了"（纯结构：文件在不在、引用的参考图有没有出图）+ 最近的时间线事件。
// **只读**：不写任何文件、不调 LLM、不调 ComfyUI。
import fs from "node:fs/promises";
import { segmentStatus } from "../lib/state.js";
import { logFile } from "../lib/paths.js";

const jobId = process.argv[2];
if (!jobId) {
  console.error("用法：node test/status.mjs <jobId>");
  process.exit(1);
}

const status = await segmentStatus(jobId);
console.log("=== 每段到哪一步 ===");
console.log(JSON.stringify(status, null, 2));

const lines = (await fs.readFile(logFile(jobId), "utf8").catch(() => "")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
const timeline = lines
  .filter((e) => e.phase === "done" || e.phase === "fail" || e.type === "continuity" || (e.type === "conductor" && (e.phase === "action" || e.phase === "done")))
  .map((e) => {
    if (e.type === "conductor" && e.phase === "action") {
      return { at: e.at, what: `总控第 ${e.turn} 轮决定`, calls: (e.calls || []).map((c) => `${c.tool}(${JSON.stringify(c.args).slice(0, 80)})`) };
    }
    if (e.type === "continuity") return { at: e.at, what: `continuity ${e.phase}${e.segment ? ` 第${e.segment}段` : ""}`, detail: e.notes || e.file || e.prevTailFile || "" };
    if (e.type === "enrich") return { at: e.at, what: `enrich 第${e.segment}段`, ms: e.elapsedMs, refCount: e.refCount, continuity: e.continuity };
    if (e.type === "call_media" && e.kind === "video") return { at: e.at, what: `video 第${e.segment}段`, ok: e.ok !== false, ms: e.elapsedMs, bytes: e.bytes, continuation: e.continuation, error: e.error };
    if (e.type === "call_media" && e.kind === "image") return { at: e.at, what: `image ${e.type}:${e.name}`, ok: e.ok !== false, skipped: e.skipped, ms: e.elapsedMs, bytes: e.bytes, error: e.error };
    if (e.type === "call_agent") return { at: e.at, what: `${e.agent} ${e.phase}`, count: e.count, ms: e.elapsedMs, error: e.error };
    return null;
  })
  .filter(Boolean);
console.log("\n=== 时间线（总控动作 / 各步完成）===");
console.log(JSON.stringify(timeline, null, 2));
