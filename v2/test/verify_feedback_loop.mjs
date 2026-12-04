// 验证「失败反馈闭环」五条（2026-11-18）：
//   ① 结构步失败后重跑：切段内容签名未变 → 复用内容，只重跑标注步（内容步只调 1 次）；
//   ② 纯内容/JSON 都解析失败 → 同会话补一轮「按格式重出」，反馈里带具体错误 + 上次输出片段；
//   ③ 剧本场次头 expected/got 已知 → 程序按原文逐字回写地点/昼夜/内外（不拒收）；
//   ④ 字段报错带块号（第 N 个 @@段）；
//   ⑤ qc 非法 JSON → 先按「只重出 JSON」重发一次（附 parseError 与输出尾部 200 字）。
//
// 全程只打本地 mock LLM：零提交 ComfyUI、不碰真实 data（见 _fixture.mjs 的隔离）。
// 用法：node test/verify_feedback_loop.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { jobDir, stateFile } from "../lib/paths.js";
import { readState, readTextState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";
import { parseSegmentPlain } from "../lib/materials.js";
import { runQc } from "../lib/qc.js";

const HOST = "127.0.0.1";
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// ───────── 本地 mock LLM（OpenAI 兼容）：记录每个请求，按 responder 回内容 ─────────
const requests = [];
let responder = () => "（mock）";
function systemOf(bodyObj) {
  const msgs = Array.isArray(bodyObj?.messages) ? bodyObj.messages : [];
  const sys = [...msgs].reverse().find((m) => m.role === "system");
  return typeof sys?.content === "string" ? sys.content : JSON.stringify(sys?.content || "");
}
function userOf(bodyObj) {
  const msgs = Array.isArray(bodyObj?.messages) ? bodyObj.messages : [];
  const last = [...msgs].reverse().find((m) => m.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content || "");
}
function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/chat\/completions\/?$/.test(String(req.url || ""))) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/chat/completions" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      const rec = { bodyObj: body, system: systemOf(body), user: userOf(body) };
      requests.push(rec);
      const content = String(responder(rec) ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve({ server, port: server.address().port })));
}
let MOCK_SETTINGS = null;
const ctxOf = (jobId) => ({ jobId, settings: MOCK_SETTINGS, signal: null, round: 1 });

async function seed(jobId, { story = "", segments = null } = {}) {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  if (story) await fs.writeFile(stateFile(jobId, "story.txt"), story, "utf8");
  if (segments) await fs.writeFile(stateFile(jobId, "segments.json"), JSON.stringify(segments, null, 2), "utf8");
  return jobId;
}

// 切段步产物（只需非空；标注步会逐字照抄其中的句子区间/秒数）
const CUT_TEXT = [
  "第 1 段｜句子 1-2｜10 秒｜守摊",
  "第 2 段｜句子 3-3｜10 秒｜空镜",
].join("\n");
const PLAIN = [
  "@@段",
  "起句: 1",
  "止句: 2",
  "场景: 雨夜修表摊",
  "角色: 老周",
  "模式: 文戏",
  "标题: 守摊",
  "摘要: 老周在雨夜守摊",
  "时长: 10",
  "@@段",
  "起句: 3",
  "止句: 3",
  "场景: 巷口",
  "角色: 无",
  "模式: 环境",
  "标题: 空镜",
  "摘要: 巷口空镜",
  "时长: 10",
].join("\n");
const BROKEN_ONE = "BROKEN-PARSE-OUTPUT-①：这是一段既不是 @@段 也不是 JSON 的自由文本。";
const BROKEN_TWO = "BROKEN-PARSE-OUTPUT-②：按格式重出仍然不是合法结构。";

async function main() {
  const mock = await startMock();
  MOCK_SETTINGS = {
    llm: { baseUrl: `http://${HOST}:${mock.port}/v1`, apiFormat: "openai", model: "mock", apiKey: "sk-mock", timeoutMs: 8000 },
    generation: { defaultDuration: 15 },
    agent: { toolRounds: 1 },
    segment: { maxNewPerCall: 1 },
  };
  console.log(`mock LLM：http://${HOST}:${mock.port}/v1（OpenAI 兼容；零提交 ComfyUI / 零真实 data）`);

  try {
    // ═══════════════ ① 复用切段内容、只重跑标注步 ═══════════════
    hr("① 结构步失败后重跑：切段内容签名未变 → 复用内容（切段步只调 1 次）");
    const jobA = await seed(`reuse-${Date.now().toString(36)}`, { story: "第一句。第二句！第三句？" });
    let cutCalls = 0;
    let annotateCalls = 0;
    const annotateQueue = [BROKEN_ONE, BROKEN_TWO, PLAIN];
    responder = ({ system }) => {
      if (system.includes("你是「分段师」")) { cutCalls += 1; return CUT_TEXT; }
      if (system.includes("你是「分段标注师」")) { annotateCalls += 1; return annotateQueue.shift() ?? "（mock：没有更多标注回复）"; }
      return "（mock：意外角色）";
    };
    const first = await callAgent({ role: "segment", task: "把原文切成短视频段" }, ctxOf(jobA));
    console.log(`  第一次（结构步解析失败）：ok=${first.ok} cutCalls=${cutCalls} annotateCalls=${annotateCalls}`);
    check("① 第一次如实失败（解析失败不落盘）", first.ok === false, String(first.error || ""));
    check("① 第一次失败时切段步只调 1 次", cutCalls === 1, `cutCalls=${cutCalls}`);

    const markSecond = requests.length;
    const second = await callAgent({ role: "segment", task: "把原文切成短视频段" }, ctxOf(jobA));
    const secondAnnotate = requests.slice(markSecond).find((r) => r.system.includes("你是「分段标注师」"));
    console.log(`  第二次（复用内容）：ok=${second.ok} cutCalls=${cutCalls} annotateCalls=${annotateCalls}`);
    check("① 第二次成功", second.ok === true, String(second.error || ""));
    check("① 切段步全程只调 1 次（复用了 content/segment.cut.md）", cutCalls === 1, `cutCalls=${cutCalls}`);
    check("① 第二次只重跑标注步（没有重跑切段步）", annotateCalls === 3, `annotateCalls=${annotateCalls}`);
    check("① 上次的具体错误作为事实附给了标注步", Boolean(secondAnnotate) && secondAnnotate.user.includes("上次标注步失败的具体错误")
      && secondAnnotate.user.includes("无法解析"), String(secondAnnotate?.user || "").slice(0, 120));
    const content = await readTextState(jobA, "content/segment.cut.md");
    check("① 切段内容已落盘（复用来源就是它）", content.ok && String(content.text).includes("句子 1-2"));

    // ═══════════════ ② 解析失败 → 同会话按格式重出一次（带错误 + 输出片段） ═══════════════
    hr("② 纯内容/JSON 双解析失败 → 同会话「按格式重出」一次，反馈含具体错误 + 输出片段");
    const jobB = await seed(`retry-${Date.now().toString(36)}`, { story: "第一句。第二句！第三句？" });
    let cutB = 0;
    let annB = 0;
    const queueB = [BROKEN_ONE, PLAIN];
    responder = ({ system }) => {
      if (system.includes("你是「分段师」")) { cutB += 1; return CUT_TEXT; }
      if (system.includes("你是「分段标注师」")) { annB += 1; return queueB.shift() ?? "（mock：没有更多标注回复）"; }
      return "（mock：意外角色）";
    };
    const markB = requests.length;
    const retryRes = await callAgent({ role: "segment", task: "把原文切成短视频段（重出验证）" }, ctxOf(jobB));
    const retryReq = requests.slice(markB).filter((r) => r.system.includes("你是「分段标注师」")).at(-1);
    console.log(`  ok=${retryRes.ok} cut=${cutB} annotate=${annB}`);
    check("② 第一次解析失败后重发一次 → 成功", retryRes.ok === true, String(retryRes.error || ""));
    check("② 结构步恰好调 2 次（原发 + 1 次重出）", annB === 2, `annotateCalls=${annB}`);
    check("② 重出反馈含具体解析错误", Boolean(retryReq) && retryReq.user.includes("上次输出无法解析"), String(retryReq?.user || "").slice(0, 120));
    check("② 重出反馈含上次输出前 200 字片段", Boolean(retryReq) && retryReq.user.includes("BROKEN-PARSE-OUTPUT-①"));
    check("② 重出反馈明确要求按格式重出（最多 1 次）", Boolean(retryReq) && retryReq.user.includes("按格式重出"));

    // ═══════════════ ③ 场次头 expected/got 已知 → 程序确定性回写 ═══════════════
    hr("③ 剧本场次头不一致（expected/got 已知）→ 按原文逐字回写地点/昼夜/内外");
    const STORY_H = [
      "1-1 楼道 <夜> <内>",
      "他走进楼道。",
      "1-2 巷口 <晨> <外>",
      "他走出巷口。",
    ].join("\n");
    const SCRIPT_BAD = [
      "@@场",
      "地点: 楼道",
      "时间: 清晨",
      "内外: 外",
      "@@行 动作",
      "△ 他走进楼道。",
      "@@场",
      "地点: 巷口",
      "时间: 晨",
      "内外: 外",
      "@@行 动作",
      "△ 他走出巷口。",
    ].join("\n");
    const jobC = await seed(`header-${Date.now().toString(36)}`, { story: STORY_H });
    responder = () => SCRIPT_BAD;
    const scriptRes = await callAgent({ role: "script", task: "把原文写成剧本（本批两场）" }, ctxOf(jobC));
    const scriptDisk = await readState(jobC, "script.json");
    const scenesOut = scriptDisk.ok ? scriptDisk.data?.scenes || [] : [];
    console.log(`  ok=${scriptRes.ok} scenes=${JSON.stringify(scenesOut.map((s) => ({ loc: s.location, t: s.timeOfDay, e: s.intExt })))}`);
    check("③ 场次头可抄写 → 不拒收、成功落盘", scriptRes.ok === true, String(scriptRes.error || ""));
    check("③ 第 1 场昼夜按原文回写为「夜」", scenesOut[0]?.timeOfDay === "夜", JSON.stringify(scenesOut[0]?.timeOfDay));
    check("③ 第 1 场内外按原文回写为「内」", scenesOut[0]?.intExt === "内", JSON.stringify(scenesOut[0]?.intExt));
    check("③ 地点仍是原文场次头的地名（没有创作）", scenesOut[0]?.location === "楼道" && scenesOut[1]?.location === "巷口");

    // ═══════════════ ④ 字段报错带块号 ═══════════════
    hr("④ toIntStrict 的错误带「第 N 个 @@段」块号");
    const badInt = [
      "@@段", "起句: 1", "止句: 2", "场景: 甲", "角色: 无", "模式: 文戏", "标题: 一", "摘要: 一", "时长: 10",
      "@@段", "起句: 一", "止句: 4", "场景: 乙", "角色: 无", "模式: 文戏", "标题: 二", "摘要: 二", "时长: 10",
    ].join("\n");
    assert.throws(() => parseSegmentPlain(badInt), /第 2 个 @@段 的 起句 必须是整数/);
    check("④ 错误里出现块号（第 2 个 @@段）与字段名（起句）", true);

    // ═══════════════ ⑤ qc 非法 JSON → 先重发一次（附 parseError + 输出尾部） ═══════════════
    hr("⑤ qc 非法 JSON → 先按「只重出 JSON」重发一次，仍失败才升级");
    const jobD = await seed(`qc-${Date.now().toString(36)}`, { story: "第一句。第二句！" });
    const qcQueue = ["这不是 JSON：QC-BAD-MARKER-9527", JSON.stringify({ verdict: "pass", summary: "结构没问题", fixes: [], escalations: [] })];
    let qcCalls = 0;
    responder = () => { qcCalls += 1; return qcQueue.shift() ?? "（mock：没有更多质检回复）"; };
    const markQc = requests.length;
    const qcRes = await runQc({ role: "qc:extract", task: "核对三张表" }, ctxOf(jobD));
    const qcReqs = requests.slice(markQc);
    const qcRetry = qcReqs[1];
    console.log(`  ok=${qcRes.ok} status=${qcRes.status} qcCalls=${qcCalls}`);
    check("⑤ 非法 JSON 后重发一次 → 质检成功", qcRes.ok === true && qcRes.status === "pass", String(qcRes.error || qcRes.status));
    check("⑤ 质检模型恰好调 2 次（原发 + 1 次重出）", qcCalls === 2, `qcCalls=${qcCalls}`);
    check("⑤ 重出反馈带 parseError", Boolean(qcRetry) && qcRetry.user.includes("上次解析错误"), String(qcRetry?.user || "").slice(0, 120));
    check("⑤ 重出反馈带输出尾部 200 字（含标记）", Boolean(qcRetry) && qcRetry.user.includes("上一条输出尾部 200 字")
      && qcRetry.user.includes("QC-BAD-MARKER-9527"));
  } finally {
    await new Promise((r) => mock.server.close(r));
  }

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 失败反馈闭环验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
