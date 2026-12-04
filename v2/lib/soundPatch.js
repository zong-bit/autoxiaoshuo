// 声线返工修补（sound:patch）的结构实现（**唯一一份**）——
// 搬自旧仓库 server/prompts/agents/soundPatch.txt：不是重新设计，而是按**缺陷清单**只改被点到的说话人，
// 其余原样保留。程序只做结构：把 patches 合并进 sound.json（说话人 → 声线描述 + 别名），不解读内容。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR } from "./paths.js";
import { readState, writeState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent } from "./log.js";
import { subAgentToolRunner, subAgentToolsDoc, resolveSubAgentToolRounds, agentUsesTools } from "./subAgentTools.js";
import { dialogueFact } from "./pipelineFacts.js";

const SOUND_ID = "sound:patch";
const SOUND_FILE = "sound.json";

export async function runSoundPatch(args = {}, ctx) {
  const startedAt = Date.now();
  const cur = await readState(ctx.jobId, SOUND_FILE);
  if (!cur.ok) {
    const error = `还没有 ${SOUND_FILE}（${cur.error}）：先跑 call_agent(role:"sound") 出初版，再来 sound:patch 修补`;
    await logEvent(ctx.jobId, { type: "sound-patch", ok: false, error });
    return { ok: false, tool: "call_agent", role: SOUND_ID, error, note: "程序不代跑、不造结果" };
  }
  const current = cur.data && typeof cur.data === "object" ? cur.data : { bindings: [], voiceDescriptions: {} };

  const facts = [];
  facts.push(`【现行声线描述表 sound.json（没被缺陷清单点到的，原样保留）】\n${JSON.stringify(current, null, 2)}`);
  facts.push(`【缺陷清单（本轮必须逐条修正；来自上一轮交接验收）】\n${String(args?.scope || args?.defects || args?.task || "").trim() || "（未给出缺陷清单——请如实说明无法修补）"}`);
  const df = await dialogueFact(ctx.jobId, null);
  if (df) facts.push(df);

  // sound:patch 的产物（patches）由程序合并进 sound.json，**不需要工具循环**；是否开工具走同一判据（见 subAgentTools.js）。
  const useTools = agentUsesTools(SOUND_ID);
  const system = [await fs.readFile(path.join(PROMPTS_DIR, "agents", "soundPatch.txt"), "utf8"), useTools ? subAgentToolsDoc() : ""].filter(Boolean).join("\n\n");
  const out = await askAgent(ctx.jobId, SOUND_ID, {
    newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round,
    toolRunner: useTools ? subAgentToolRunner(ctx, SOUND_ID) : null,
    toolRoundsMax: useTools ? resolveSubAgentToolRounds(ctx.settings?.agent) : 0,
  });
  if (!out.ok) {
    const error = `sound:patch 调用失败：${out.error}`;
    await logEvent(ctx.jobId, { type: "sound-patch", ok: false, error, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role: SOUND_ID, error, note: "程序不代跑、不造结果" };
  }
  let parsed;
  try {
    parsed = extractJson(out.data.text);
  } catch (error) {
    const message = `sound:patch 返回无法解析为 JSON：${error.message}`;
    await logEvent(ctx.jobId, { type: "sound-patch", ok: false, error: message });
    return { ok: false, tool: "call_agent", role: SOUND_ID, error: message, note: "程序不代跑、不造结果" };
  }
  const patches = Array.isArray(parsed?.patches) ? parsed.patches.filter((p) => p && typeof p === "object") : null;
  if (!patches) {
    const message = "sound:patch 结果缺少数组字段 patches";
    await logEvent(ctx.jobId, { type: "sound-patch", ok: false, error: message });
    return { ok: false, tool: "call_agent", role: SOUND_ID, error: message, note: "程序不代跑、不造结果" };
  }
  // 合并（只改被点到的说话人；未点到的原样保留——这是 soundPatch 的硬约束）。
  const bindings = Array.isArray(current.bindings) ? current.bindings.map((b) => ({ ...b, aliases: Array.isArray(b?.aliases) ? [...b.aliases] : [] })) : [];
  const voiceDescriptions = { ...(current.voiceDescriptions && typeof current.voiceDescriptions === "object" ? current.voiceDescriptions : {}) };
  const applied = [];
  const issues = [];
  for (const p of patches) {
    const speaker = String(p?.speaker || "").trim();
    const description = String(p?.description || "").trim();
    if (!speaker || !description) { issues.push({ speaker, error: "缺 speaker 或 description，未落地" }); continue; }
    voiceDescriptions[speaker] = description;
    const aliases = Array.isArray(p?.aliases) ? p.aliases.map((a) => String(a).trim()).filter(Boolean) : [];
    const b = bindings.find((x) => String(x?.speaker || "").trim() === speaker);
    if (b) { b.aliases = [...new Set([...(b.aliases || []), ...aliases])]; }
    else bindings.push({ speaker, aliases });
    applied.push({ speaker, description, aliases });
  }
  await writeState(ctx.jobId, SOUND_FILE, { ...current, bindings, voiceDescriptions });
  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, { type: "sound-patch", phase: "done", file: SOUND_FILE, applied, issues, elapsedMs });
  return {
    ok: true, tool: "call_agent", role: SOUND_ID, output: SOUND_FILE,
    appliedCount: applied.length, applied, issues,
    summary: `${SOUND_FILE} 已修补：改 ${applied.length} 个说话人${issues.length ? `；结构提示 ${issues.length} 条` : ""}（未点到的原样保留）`,
    startedAt, elapsedMs,
  };
}
