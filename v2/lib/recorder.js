// **记录员 / 复核员**（用户 2026-11-05 定）：
//   「应该有一个负责记录这些的 agent，他不实际处理工作台具体流程的问题，他只是负责记录，
//     而且要有一个触发节点和模式，不可能每一步都记录。」
//
// 分工（沿用铁律）：
//   · **模型**：把"发生了什么 / 这个程序结论靠不靠得住"写成结构化记录（语义判断）；
//   · **程序**：只做搬运、校验形状、**去重**、写台账——不改产物、不拦流程。
//
// 两种模式（见 prompts/agents/ops.recorder.txt）：
//   record —— 事件束 → 0–3 条记录（kind/severity/what/evidence/suggestion）；
//   verify —— 程序结论 + 依据 → { agree, problems[] }（不同意就记一条 ambiguity，交总控看）。
//
// 记录一律写进**全局台账**（`data/_issues.ndjson`，不随任务删除）：
//   走 `logIssue`，它本来就会双写；这里再补 `fingerprint` 用于去重（同一条问题全片只写一次）。
import fs from "node:fs/promises";
import path from "node:path";
import crypto from "node:crypto";
import { PROMPTS_DIR, stateFile } from "./paths.js";
import { readState, writeState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { extractJson } from "./extractJson.js";
import { logEvent } from "./log.js";
import { logIssue, listGlobalIssues } from "./issues.js";

export const RECORDER_AGENT = "ops:recorder";
const RECORDER_PROMPT = path.join(PROMPTS_DIR, "agents", "ops.recorder.txt");

const fp = (s) => crypto.createHash("sha1").update(String(s)).digest("hex").slice(0, 12);
const trim = (v, n) => String(v || "").slice(0, n);

// 全局台账里已有的 fingerprint（去重：同一个问题不重复写）。
async function knownFingerprints() {
  const all = await listGlobalIssues().catch(() => []);
  return new Set(all.map((x) => String(x?.fingerprint || "")).filter(Boolean));
}

// **一次性闸门**：同一个 job 里同一件事（key+sig）只复核/记录一次，避免每个 cycle 都烧一次调用。
async function once(jobId, key, sig, run) {
  const rel = `_recorder/${key}-${fp(sig)}.json`;
  const prev = await readState(jobId, rel).catch(() => ({ ok: false }));
  if (prev.ok) return { ok: true, skipped: true };
  const out = await run();
  await writeState(jobId, rel, { at: new Date().toISOString(), key, sig: fp(sig), result: out?.summary || "" }).catch(() => {});
  return out;
}

async function callRecorder(jobId, { mode, facts, ctx = {} }) {
  const system = await fs.readFile(RECORDER_PROMPT, "utf8");
  const out = await askAgent(jobId, RECORDER_AGENT, {
    newFacts: [`【模式】${mode}`, ...facts].filter(Boolean),
    system,
    settings: ctx.settings,
    signal: ctx.signal,
    round: ctx.round,
    sessionKey: `${RECORDER_AGENT}:${mode}`,
  });
  if (!out.ok) return { ok: false, error: out.error || "记录员调用失败" };
  try {
    return { ok: true, data: extractJson(out.data?.text) };
  } catch (error) {
    return { ok: false, error: `记录员输出不是合法 JSON：${error.message}` };
  }
}

// 形状校验：只保留长得出的字段；kind/severity 不在枚举里就归到 other/low。
const KINDS = new Set(["contract", "agent", "infra", "ambiguity", "other"]);
const SEVS = new Set(["high", "medium", "low"]);

function normalizeRecord(raw) {
  if (!raw || typeof raw !== "object") return null;
  const what = trim(raw.what, 200).trim();
  if (!what) return null;
  const kind = KINDS.has(String(raw.kind || "")) ? String(raw.kind) : "other";
  const severity = SEVS.has(String(raw.severity || "")) ? String(raw.severity) : "low";
  return {
    kind, severity, what,
    evidence: trim(raw.evidence, 400).trim(),
    suggestion: trim(raw.suggestion, 300).trim(),
  };
}

// **模式 record**：把一段事件束交给模型，落成 0–N 条记录（去重后写全局台账）。
export async function recordEvents(jobId, { trigger = "event", bundle = "", scene = "", segment = null, ctx = {}, onceKey = "" } = {}) {
  const run = async () => {
    const out = await callRecorder(jobId, {
      mode: "record",
      facts: [
        `【触发节点】${trigger}`,
        scene ? `【场景】${scene}` : "",
        segment != null ? `【段】第 ${segment} 段` : "",
        `【事件束】\n${String(bundle || "").slice(0, 4000)}`,
        "只输出 JSON 数组（0–3 条）。",
      ],
      ctx,
    });
    if (!out.ok) {
      await logEvent(jobId, { type: "recorder", phase: "record-fail", trigger, ok: false, error: out.error }).catch(() => {});
      return { ok: false, error: out.error, written: 0 };
    }
    const arr = Array.isArray(out.data) ? out.data : (Array.isArray(out.data?.records) ? out.data.records : []);
    const known = await knownFingerprints();
    let written = 0;
    for (const raw of arr.slice(0, 3)) {
      const rec = normalizeRecord(raw);
      if (!rec) continue;
      const fingerprint = fp(`${jobId}|${trigger}|${rec.kind}|${rec.what}`);
      if (known.has(fingerprint)) continue;
      known.add(fingerprint);
      await logIssue(jobId, {
        kind: rec.kind,
        what: `[${trigger}] ${rec.what}`,
        evidence: [rec.evidence, rec.suggestion ? `建议：${rec.suggestion}` : ""].filter(Boolean).join("｜"),
        by: "ops:recorder",
      }).catch(() => {});
      written += 1;
    }
    await logEvent(jobId, { type: "recorder", phase: "recorded", trigger, ok: true, written, proposed: arr.length }).catch(() => {});
    return { ok: true, written, proposed: arr.length };
  };
  if (onceKey) return once(jobId, `rec-${onceKey}`, bundle, run).catch(() => ({ ok: false, written: 0 }));
  return run().catch((error) => ({ ok: false, error: String(error?.message || error), written: 0 }));
}

// **模式 verify**：让模型复核一个**程序算出来的结论**。同意 → 什么都不写；不同意 → 记一条 ambiguity。
//   返回 { agree, problems }，供调用方决定要不要交总控（本函数**不改任何产物**）。
export async function verifyProgramResult(jobId, { what = "", conclusion = "", evidence = "", scene = "", segment = null, ctx = {}, onceKey = "" } = {}) {
  const run = async () => {
    const out = await callRecorder(jobId, {
      mode: "verify",
      facts: [
        `【复核对象】${what}`,
        scene ? `【场景】${scene}` : "",
        segment != null ? `【段】第 ${segment} 段` : "",
        `【程序的结论】\n${String(conclusion || "").slice(0, 4000)}`,
        `【依据】\n${String(evidence || "").slice(0, 5000)}`,
        "只输出 JSON 对象 { agree, problems[] }。",
      ],
      ctx,
    });
    if (!out.ok) {
      await logEvent(jobId, { type: "recorder", phase: "verify-fail", what, ok: false, error: out.error }).catch(() => {});
      return { ok: false, error: out.error, agree: null, problems: [] };
    }
    const data = out.data && typeof out.data === "object" ? out.data : {};
    const agree = data.agree === true;
    const problems = (Array.isArray(data.problems) ? data.problems : [])
      .map((p) => ({ where: trim(p?.where, 120).trim(), what: trim(p?.what, 240).trim() }))
      .filter((p) => p.what);
    if (!agree) {
      const fingerprint = fp(`${jobId}|verify|${what}|${problems.map((p) => p.where + p.what).join("|")}`);
      const known = await knownFingerprints();
      if (!known.has(fingerprint)) {
        await logIssue(jobId, {
          kind: "ambiguity",
          what: `[复核] ${what}：模型不认同程序的结论`,
          evidence: problems.slice(0, 5).map((p) => `${p.where}：${p.what}`).join("；"),
          by: "ops:recorder",
        }).catch(() => {});
      }
    }
    await logEvent(jobId, {
      type: "recorder", phase: "verified", what, scene, segment, agree, problems: problems.length,
    }).catch(() => {});
    return { ok: true, agree, problems };
  };
  if (onceKey) return once(jobId, `ver-${onceKey}`, `${conclusion}|${evidence}`, run).catch(() => ({ ok: false, agree: null, problems: [] }));
  return run().catch((error) => ({ ok: false, error: String(error?.message || error), agree: null, problems: [] }));
}

// **测试环节的功能记录**（用户 2026-11-05：「测试环节应该单独增加一个模型确认或者功能记录」）：
//   只在一个"功能点跑完"时调用一次——例如某场景 3D 预演整场视频出完。记录：这次这个功能产出了什么、
//   哪些指标（段数/时长/缺段/告警数）、模型确认它是否可看。写入全局台账，不随任务删除。
export async function recordTest(jobId, { feature = "", scene = "", facts = "", ctx = {}, onceKey = "" } = {}) {
  const bundle = [
    `【功能点】${feature}`,
    scene ? `【场景】${scene}` : "",
    `【本次产物与指标】（程序统计，事实）\n${String(facts || "").slice(0, 3000)}`,
    "请判断：这个功能点这次是否跑通、有哪些需要记录的问题。只输出 JSON 数组（0–3 条）。",
  ].join("\n");
  return recordEvents(jobId, {
    trigger: `test:${feature || "feature"}`,
    bundle, scene, ctx,
    onceKey: onceKey || `test-${feature}-${scene}`,
  });
}
