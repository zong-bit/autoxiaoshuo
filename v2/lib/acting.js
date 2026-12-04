// 表演细化（enrich:acting）——**唯一一份实现**：只做"这一段每镜的人物表演 / 情绪外化 / 视线落点"，
// 落 `segments/<n>/acting.md`（纯内容），由 enrich 照它写 `detailed_description` 里"本镜演什么"。
//
// 为什么单独拆出来（用户 2026-10-12 定）：**每轮只读一个技能、只做一方面**——本步只读 `07-acting.md`；
//   运镜已是独立的 `design_shots`（不在这里）；enrich（段内细化）只剩"六段装配 + 图"，不再背表演。
// 铁律：程序只做结构（拼事实、落盘、如实报错）；**内容判断归 agent**（它自己按 07 写表演）。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, stateFile, segmentRel, parseSegIndex, isSegIndex } from "./paths.js";
import { askAgent } from "./agentSession.js";
import { readState, readTextState } from "./state.js";
import { logEvent } from "./log.js";
import { agentSkillNotes } from "./skills.js";
import { segmentAnchorFacts } from "./materials.js";
import { previousEndStateFacts } from "./continuity.js";
import { assertSegmentWritable } from "./segmentLock.js";
import { dialogueFact } from "./pipelineFacts.js";

const ACTING_ID = "enrich:acting";
const ACTING_PROMPT = path.join(PROMPTS_DIR, "agents", "acting.txt");

export async function runActing(args = {}, ctx) {
  const startedAt = Date.now();
  const segmentIndex = parseSegIndex(args.segment ?? args.index);
  if (!isSegIndex(segmentIndex)) {
    const error = `表演细化需要 segment（段号，如 12 或 12-1）；实际 ${args.segment ?? args.index}`;
    await logEvent(ctx.jobId, { type: "acting", ok: false, error });
    return { ok: false, tool: "call_agent", role: ACTING_ID, error, note: "程序不代跑、不造结果" };
  }

  // 本段锚 + 本段剧本切片（唯一口径在 materials.segmentAnchorFacts，与 enrich 同切片方式）。
  const anchor = await segmentAnchorFacts(ctx.jobId, segmentIndex);
  if (!anchor.ok) {
    await logEvent(ctx.jobId, { type: "acting", ok: false, segment: segmentIndex, error: anchor.error });
    return { ok: false, tool: "call_agent", role: ACTING_ID, segment: segmentIndex, error: anchor.error, note: "程序不代跑、不造结果" };
  }
  const facts = [...anchor.facts];

  // 上一段末镜**已经演完**的动作（用户 2026-10-23）：本段不许重演——否则相邻两段会演同一件事（实测 job-c9aafe
  //   第 1 段末镜睁眼、第 2 段又演一遍睁眼，两段成片看着严重重复）。
  facts.push(...(await previousEndStateFacts(ctx.jobId, segmentIndex)));

  // 角色表（本段出场者的可见特征/造型，供它写"谁在演"；样貌以参考图为准）
  const rolesRes = await readState(ctx.jobId, "roles.json");
  const roles = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
  facts.push(`【角色表（本段出场者）】\n${JSON.stringify(roles.map((r) => ({ name: r.name, aliases: r.aliases, gender: r.gender, age: r.age, build: r.build, appearanceAnchor: r.appearanceAnchor, wardrobe: r.wardrobe, voiceOnly: r.voiceOnly })), null, 2)}`);

  // 台词归属（谁说哪句、在第几镜）——表演要贴在台词节拍上，但**不改台词**。
  const dl = await dialogueFact(ctx.jobId, segmentIndex);
  if (dl) facts.push(dl);

  // 本段镜头方案（若已定稿）：表演按它的镜数/镜头分（但不管机位运镜）。
  const shotsRes = await readTextState(ctx.jobId, segmentRel(segmentIndex, "shots.md"));
  if (shotsRes.ok && String(shotsRes.text || "").trim()) {
    facts.push(`【本段镜头方案（已定稿；**照它的镜数**分镜写表演，但**不要**改机位/运镜、也不要在表演里写机位运镜）】\n${shotsRes.text}`);
  } else {
    facts.push("【本段镜头方案】尚未定稿：按原文的动作与停顿分镜写表演即可。");
  }

  const system = [await fs.readFile(ACTING_PROMPT, "utf8"), agentSkillNotes(ACTING_ID)].filter(Boolean).join("\n\n");
  const out = await askAgent(ctx.jobId, ACTING_ID, { newFacts: facts, system, settings: ctx.settings, signal: ctx.signal, round: ctx.round, images: [] });
  if (!out.ok) {
    await logEvent(ctx.jobId, { type: "acting", ok: false, segment: segmentIndex, error: out.error, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "call_agent", role: ACTING_ID, segment: segmentIndex, error: `表演细化调用失败：${out.error}`, note: "程序不代跑、不造结果" };
  }
  const text = String(out.data.text || "").trim();
  if (!text) {
    await logEvent(ctx.jobId, { type: "acting", ok: false, segment: segmentIndex, error: "表演细化产出为空" });
    return { ok: false, tool: "call_agent", role: ACTING_ID, segment: segmentIndex, error: "表演细化产出为空", note: "程序不代跑、不造结果" };
  }
  const rel = segmentRel(segmentIndex, "acting.md");
  // 【段确认锁】本段已由人通过准备/成片确认卡 → 表演方案不许被重写（要改先点「要求改」）。
  {
    const lock = await assertSegmentWritable(ctx.jobId, segmentIndex, { what: "本段表演方案" });
    if (!lock.ok) {
      await logEvent(ctx.jobId, { type: "acting", phase: "segment-locked", segment: segmentIndex, gate: lock.state?.gate?.gateId || "", error: lock.error });
      return { ok: false, tool: "call_agent", role: ACTING_ID, segment: segmentIndex, error: lock.error, note: "段已人确认：程序拒绝落盘（要改请先点『要求改』）" };
    }
  }
  const abs = stateFile(ctx.jobId, rel);
  await fs.mkdir(path.dirname(abs), { recursive: true });
  await fs.writeFile(abs, `${text}\n`, "utf8");
  await logEvent(ctx.jobId, { type: "acting", phase: "done", segment: segmentIndex, file: rel, chars: text.length, elapsedMs: Date.now() - startedAt });
  return {
    ok: true, tool: "call_agent", role: ACTING_ID, segment: segmentIndex, file: rel, chars: text.length,
    summary: `已产出《第 ${segmentIndex} 段表演》（逐镜的人物动作/情绪外化/视线落点，落 ${rel}）`,
    note: "表演方案已落盘；接下来 enrich 会照它写 detailed_description。",
  };
}
