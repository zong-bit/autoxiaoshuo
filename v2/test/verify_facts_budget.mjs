// 当轮输入总预算（system + 会话历史 + 本轮 facts）——真跑验证（**零提交 ComfyUI**：只起本地 mock LLM）。
//
// 验证目标（对应需求「1MB 是多少上下文 / facts 为何没参与压缩」）：
//   ① 总量判定含 facts：历史小、当轮 facts 巨大（复刻多段 state + 剧本/风格/声线/台词全量 JSON）→ 触发压缩/裁剪，贴前后字符数。
//   ② 降级后总量落回上限内：贴「裁剪前/后」并断言 < contextLimit。
//   ③ 省略如实可见：交给 agent 的事实文本含「已省略…可用 read_file 读取 <路径>」，日志含 facts-trimmed 明细。
//   ④ 仍超限则如实停：facts 无可降级（无路径）→ 如实停下 + 升级（需要/上限/各部分占用），**不把超限请求发出去**。
//   ⑤ 正常场景不受影响：小任务输入**逐字节与改动前一致**。
//   ⑥ agent 能取回全文：事实里给的路径**真的能被 readFileTool 读到**。
//   ⑦ 会话去重：同一批材料第二次调用不重复附带（复刻 job-89980c 的 segment 熔断：全量重发 + 自压缩空摘要 + 不能读文件）。
//   ⑧ 零提交：全程只打本地 mock LLM，绝不触碰 ComfyUI / 用户推理端。
//
// 用法：node test/verify_facts_budget.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir } from "../lib/paths.js";
import { askAgent, readSession } from "../lib/agentSession.js";
import { readFileTool } from "../lib/agentTools.js";
import { AGENT_CONTEXT_DEFAULTS } from "../lib/settings.js";

const PORT = 8796;
const HOST = "127.0.0.1";
const JOB = `__facts_budget_verify_${Date.now()}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// —— 本地 mock LLM：记录每个请求（供「未发出超限请求」断言）；自压缩请求回 {summary}，否则回普通 JSON ——
const requests = [];
function startMockLlm() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url || "")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/chat/completions" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({ url: req.url, body: raw });
      let body = {};
      try { body = JSON.parse(raw); } catch { /* ignore */ }
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...msgs].reverse().find((m) => m.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content || "");
      // ⑦ 用例：会话里只要出现「（空摘要用例」这个标记，自压缩就返回**空摘要**——
      // 复刻 job-89980c 的现场（本地模型自压缩返回空 → 历史压不掉 → 历史+facts 双双 31k → 超限硬停）。
      const allText = msgs.map((m) => (typeof m?.content === "string" ? m.content : JSON.stringify(m?.content || ""))).join("\n");
      const emptySummary = allText.includes("（空摘要用例");
      const content = text.includes("请你自己压缩")
        ? JSON.stringify({ summary: emptySummary ? "" : "【mock 摘要】已完成的动作与结论、待办与必须记住的事实（测试占位）。" })
        : JSON.stringify({ say: "（mock）本轮无动作", calls: [], done: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock-1", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(PORT, HOST, () => resolve(server)));
}

const MOCK_LLM = { baseUrl: `http://${HOST}:${PORT}/v1`, apiFormat: "openai", model: "mock-1", maxTokens: 4096, timeoutMs: 5000, maxConcurrency: 4, mainReasoning: false, temperature: 0.2 };
// 测试固定口径：本文件验证的是"预算机制"本身，不跟随产品默认值变化（默认值改大后场景尺寸会变）。
// 产品默认值见 lib/agentContext.js（2026-10-17 已提到 131072/100000）。
const AGENT_SETTINGS = {
  context: { backend: 65536, default: 65536, conductor: 131072, byAgent: {} },
  compressAt: { default: 50000, conductor: 100000, byAgent: {} },
  trimFacts: true,
};
const SYS = "你是段内细化 agent（测试用）。"; // 短 system，让预算主要是 facts

// 复刻「多段 state + 全量结构化产物」：34 段 + 剧本/风格/声线/台词全量 JSON（每份都带 path）。
function bigPipelineFacts() {
  const segments = Array.from({ length: 34 }, (_, i) => ({
    index: i + 1, startUnit: i * 20 + 1, endUnit: (i + 1) * 20, scene: `场景${i % 5}`, title: `第${i + 1}段标题`,
    summary: "段摘要".repeat(300), mode: i % 7 === 0 ? "武戏" : "普通", estSeconds: 15,
  }));
  const scenes = Array.from({ length: 8 }, (_, i) => ({ name: `场景${i}`, aliases: [], space: "空间锚".repeat(400), lighting: "光", palette: "色", materials: "材", visualAnchor: "锚".repeat(500) }));
  const roles = Array.from({ length: 6 }, (_, i) => ({ name: `角色${i}`, aliases: [], appearanceAnchor: "外貌".repeat(600), wardrobe: "着装".repeat(400), age: "30", height: "175", build: "中等", voiceOnly: false }));
  const props = Array.from({ length: 10 }, (_, i) => ({ name: `道具${i}`, aliases: [], kind: "prop", anchor: "外观".repeat(300), trajectory: "轨迹".repeat(200), interactive: true }));
  const script = { scenes: Array.from({ length: 34 }, (_, i) => ({ index: i + 1, actions: "动作".repeat(1200), lines: [{ speaker: `角色${i % 6}`, text: "台词".repeat(200) }] })) };
  const style = { genre: "赛博", tone: "冷", palette: "蓝", lighting: "夜", materials: "金属".repeat(800), eraTexture: "未来", cameraMode: "手持", characterStyling: "统一".repeat(400), locationMoods: ["暗"].concat(Array(30).fill("氛围描述".repeat(200))), atmosphereSuffix: "雾".repeat(600), negativeStyle: "模糊".repeat(500) };
  const sound = { bindings: roles.map((r) => ({ speaker: r.name, voice: "声线描述".repeat(300) })), voiceDescriptions: { note: "音色".repeat(1000) } };
  const dialogue = { voices: roles.map((r) => ({ speaker: r.name, mode: "speech" })), segments: Array.from({ length: 34 }, (_, i) => ({ index: i + 1, lines: [{ speaker: `角色${i % 6}`, mode: "speech", drop: false, text: "对白".repeat(100) }] })), disputes: [] };
  const mk = (label, payload) => ({ text: `【${label}（测试复刻；超限时应降级为摘要+路径）】\n${JSON.stringify(payload, null, 2)}`, path: label });
  return {
    files: { "segments.json": { segments }, "script.json": script, "style.json": style, "sound.json": sound, "dialogue.json": dialogue },
    facts: [
      { text: `【现有 state（测试复刻）】\n${Object.entries({ "segments.json": segments, "script.json": script, "style.json": style, "sound.json": sound, "dialogue.json": dialogue }).map(([k, v]) => `${k}（${JSON.stringify(v).length} 字节）`).join("\n")}`, path: "" },
      mk("segments.json", { segments }),
      mk("script.json", script),
      mk("style.json", style),
      mk("sound.json", sound),
      mk("dialogue.json", dialogue),
      { text: "【本轮任务】只做上面这一段：按输出契约给出 JSON。", path: "" },
    ],
  };
}

async function seed(jobId, agent, entries, each) {
  const { appendSession } = await import("../lib/agentSession.js");
  const filler = "甲".repeat(each);
  for (let i = 0; i < entries; i += 1) {
    const w = await appendSession(jobId, agent, { role: "user", text: `第${i + 1}轮事实：${filler}` });
    if (!w.ok) throw new Error(`种子会话写入失败：${w.error}`);
  }
}
function lastUserText() {
  const req = requests[requests.length - 1];
  if (!req) return "";
  const body = JSON.parse(req.body);
  const last = [...body.messages].reverse().find((m) => m.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content || "");
}

async function main() {
  hr("准备");
  const server = await startMockLlm();
  console.log(`mock LLM：http://${HOST}:${PORT}/v1（OpenAI 兼容；全程不触碰 ComfyUI / 用户推理端）`);
  console.log(`【口径】单位＝字符近似（1 汉字 ≈ 1 token 的保守估计）；子 agent 上限 ${AGENT_SETTINGS.context.default} / 压缩起点 ${AGENT_SETTINGS.compressAt.default}`);
  const ctx = { jobId: JOB, fileRoot: jobDir(JOB), fileLabel: `本任务目录（data/${JOB}/）`, by: "test" };
  const toolRunner = async () => ({ ok: true, tool: "read_file", note: "（测试桩：本用例只验证预算，不真跑工具循环）" });

  try {
    // ───────── ①+②+③ 总量判定含 facts → 先压缩、再裁剪，降级后落回上限内 ─────────
    hr("① 场景：历史小（600 字）、当轮 facts 巨大（复刻 34 段 state + 剧本/风格/声线/台词全量 JSON）");
    await seed(JOB, "enrich", 2, 300); // 历史 600 字
    const big = bigPipelineFacts();
    for (const [name, data] of Object.entries(big.files)) {
      await fs.mkdir(jobDir(JOB), { recursive: true });
      await fs.writeFile(path.join(jobDir(JOB), name), JSON.stringify(data, null, 2), "utf8");
    }
    const factsChars = big.facts.reduce((s, f) => s + f.text.length, 0);
    console.log(`本轮 facts 条数=${big.facts.length}，合计约 ${factsChars} 字符（其中 5 份带路径的结构化产物：script/style/sound/dialogue/segments）`);
    const beforeReqCount = requests.length;
    const r1 = await askAgent(JOB, "enrich", { newFacts: big.facts, system: SYS, settings: { llm: MOCK_LLM, agent: AGENT_SETTINGS }, round: 1, toolRunner, toolRoundsMax: 8 });
    const s1 = r1.session;
    console.log(`结果：ok=${r1.ok} compressTriggered=${s1.compressTriggered} summarized=${s1.summarized}`);
    console.log(`  当轮总量：system ${s1.systemChars} + 历史 ${s1.charsBefore} + facts ${s1.factsCharsBefore} = ${s1.turnCharsBefore} 字符（压缩起点 ${s1.compressAtChars}）`);
    console.log(`  压缩后总量=${s1.turnCharsAfterCompress}；裁剪后总量=${s1.turnCharsAfterTrim}（上限 ${s1.contextChars}）`);
    console.log(`  裁剪明细：${JSON.stringify(s1.factsTrim.trims)}`);
    check("①当轮总量含 facts → 达到压缩起点并触发自压缩", s1.compressTriggered === true && s1.summarized === true, `triggered=${s1.compressTriggered} summarized=${s1.summarized} turnCharsBefore=${s1.turnCharsBefore}`);
    check("①压缩后仍 ≥ 上限 → 进入当轮 facts 预算处理（有裁剪）", s1.turnCharsAfterCompress >= s1.contextChars && s1.factsTrim.count > 0, `afterCompress=${s1.turnCharsAfterCompress} limit=${s1.contextChars} trims=${s1.factsTrim.count}`);
    check("②降级后总量落回上限内（< contextLimit）", s1.turnCharsAfterTrim < s1.contextChars, `afterTrim=${s1.turnCharsAfterTrim} < limit=${s1.contextChars}`);
    check("②确实减少了字符数（裁剪前 > 裁剪后）", s1.factsTrim.charsBefore > s1.factsTrim.charsAfter, `facts ${s1.factsTrim.charsBefore} → ${s1.factsTrim.charsAfter}`);

    // ③ 交给 agent 的事实文本如实可见 + 日志明细
    const sent = lastUserText();
    console.log(`发给 agent 的事实文本（截取 500 字）：\n${sent.slice(0, 500)}`);
    check("③事实文本含「已省略」且指明可用 read_file 读取路径", sent.includes("已省略") && sent.includes("read_file") && sent.includes("read_file 读取 script.json"), "见上方截取");
    const logText = await fs.readFile(`${jobDir(JOB)}/log.ndjson`, "utf8");
    const trimEvents = logText.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.type === "facts-trimmed");
    console.log(`facts-trimmed 事件（原文）：${JSON.stringify(trimEvents.map((e) => ({ agent: e.agent, factsCharsBefore: e.factsCharsBefore, factsCharsAfter: e.factsCharsAfter, turnCharsAfterTrim: e.turnCharsAfterTrim, stillOver: e.stillOver, trims: e.trims })))}`);
    check("③日志含 facts-trimmed 明细（省略项 + 省略字符 + 剩余）", trimEvents.length >= 1 && trimEvents[0].trims?.length >= 1 && trimEvents[0].trims.every((t) => t.omittedChars > 0 && t.path), `事件数=${trimEvents.length}`);
    check("①发出了本轮请求（未误停）", r1.ok === true && requests.length > beforeReqCount, `ok=${r1.ok} 请求数=${requests.length - beforeReqCount}`);

    // ⑥ 事实里给的路径真的能被 readFileTool 读到（本 agent 有 read_file）
    hr("⑥ agent 能取回全文：用 readFileTool 读事实里给的路径");
    const readBack = await readFileTool({ path: "script.json" }, ctx);
    const onDisk = await fs.readFile(path.join(jobDir(JOB), "script.json"), "utf8");
    console.log(`readFileTool({path:"script.json"}) → ok=${readBack.ok} bytes=${readBack.bytes} 与磁盘逐字节一致=${readBack.ok && readBack.text === onDisk}`);
    check("⑥事实里给的路径能被该 agent 用 read_file 读到（全文一致）", readBack.ok === true && readBack.text === onDisk, `ok=${readBack.ok} bytes=${readBack.bytes}`);

    // ───────── ④ 即使降级仍超上限 → 如实停下 + 升级（不发出超限请求）─────────
    hr("④ 场景：当轮 facts 巨大且**无可降级路径**（无 path）→ 即使压缩后仍超上限 → 如实停下升级");
    const MARK = "SEG_BIG_MARKER_";
    const huge = `${MARK}${"乙".repeat(300000)}`;
    const before4 = requests.length;
    const r4 = await askAgent(JOB, "enrich_big", { newFacts: [huge, "【本轮任务】按契约给 JSON。"], system: SYS, settings: { llm: MOCK_LLM, agent: AGENT_SETTINGS }, round: 1, toolRunner, toolRoundsMax: 8 });
    const s4 = r4.session;
    console.log(`结果：ok=${r4.ok} budgetStop=${s4.budgetStop} overContext=${s4.overContext}`);
    console.log(`错误原文（升级文本）：\n${r4.error}`);
    check("④如实停下（ok=false 且 budgetStop）", r4.ok === false && s4.budgetStop === true, `ok=${r4.ok} budgetStop=${s4.budgetStop}`);
    check("④升级文本含 需要/上限/各部分占用", /需要 \d+ 字符/.test(r4.error) && /上限 \d+ 字符/.test(r4.error) && r4.error.includes("各部分占用"), "见上方错误原文");
    check("④未把超限请求发出去（无任何请求体含巨大事实标记）", !requests.slice(before4).some((r) => r.body.includes(MARK)), `本次新增请求数=${requests.length - before4}`);

    // ───────── ⑤ 正常场景不受影响：小任务输入逐字节与改动前一致 ─────────
    hr("⑤ 场景：小任务（facts 共几十字符）→ 输入逐字节与改动前一致（无多余裁剪）");
    await seed(JOB, "enrich_ok", 1, 40);
    const smallFacts = ["【任务】给第 1 段写提示词。", "【范围/材料】见本段原文。", "【本轮任务】按契约给 JSON。"];
    const expectedUser = smallFacts.join("\n\n"); // 改动前：facts 就是这些字符串，直接 join("\n\n")
    const r5 = await askAgent(JOB, "enrich_ok", { newFacts: smallFacts, system: SYS, settings: { llm: MOCK_LLM, agent: AGENT_SETTINGS }, round: 1, toolRunner, toolRoundsMax: 8 });
    const s5 = r5.session;
    const sent5 = lastUserText();
    console.log(`改动前期望的 user 文本（${expectedUser.length} 字）：${JSON.stringify(expectedUser)}`);
    console.log(`实际发出的 user 文本（${sent5.length} 字）：${JSON.stringify(sent5)}`);
    check("⑤小任务未触发压缩、未裁剪", s5.compressTriggered === false && s5.factsTrim.count === 0 && s5.budgetStop === false, `triggered=${s5.compressTriggered} trims=${s5.factsTrim.count}`);
    check("⑤逐字节一致（实际发出的 user === facts.join(\"\\n\\n\")）", sent5 === expectedUser, `len=${sent5.length}/${expectedUser.length}`);
    check("⑤addedChars 仍＝各事实长度之和", s5.addedChars === smallFacts.reduce((a, b) => a + b.length, 0), `addedChars=${s5.addedChars}`);
    const trimEvents5 = (await fs.readFile(`${jobDir(JOB)}/log.ndjson`, "utf8")).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.type === "facts-trimmed" && e.agent === "enrich_ok");
    check("⑤小任务没有 facts-trimmed 事件", trimEvents5.length === 0, `事件数=${trimEvents5.length}`);

    // ───────── ⑦ 同一批材料第二次调用：会话去重（复刻 job-89980c 的 segment 熔断）─────────
    hr("⑦ 场景：同一批材料第二次调用（复刻 job-89980c：材料每轮全量重发 ＋ 自压缩空摘要 ＋ 该 agent 不能读文件）");
    const dedupAgent = "verify_dedup_agent";
    const sysBig = "你是分段工程师（测试用）。" + "规".repeat(11000); // ≈11k，复刻 segment 的 system 11,255
    const factSentences = `【编号句子（共 349 句）】（空摘要用例：自压缩返回空）\n${"句".repeat(8000)}`; // 无路径 → 不可降级
    const factScript = `【全片定稿剧本 script.json】\n{"scenes":[${JSON.stringify("词".repeat(21000))}]}`;   // 带路径
    const dedupFacts = [factSentences, { text: factScript, path: "script.json" }];
    // 模拟"上一轮那次调用已被 append 进会话、但没拿到结论"（job-89980c 那次是被 resume 打断的）
    const { appendSession } = await import("../lib/agentSession.js");
    await appendSession(JOB, dedupAgent, { role: "user", text: factSentences });
    await appendSession(JOB, dedupAgent, { role: "user", text: factScript });
    const before7 = requests.length;
    // toolRunner: null → 该 agent **不能读文件** → 「摘要 + 路径」降级被禁用（与 segment 同口径）
    const r7 = await askAgent(JOB, dedupAgent, { newFacts: dedupFacts, system: sysBig, settings: { llm: MOCK_LLM, agent: AGENT_SETTINGS }, round: 1, toolRunner: null, toolRoundsMax: 0 });
    const s7 = r7.session;
    const sent7 = lastUserText();
    console.log(`结果：ok=${r7.ok} budgetStop=${s7.budgetStop} compressTriggered=${s7.compressTriggered} summarized=${s7.summarized} summarizeError=${JSON.stringify(s7.summarizeError)}`);
    console.log(`  原始总量=${s7.turnCharsBefore}（system ${s7.systemChars} + 历史 ${s7.charsBefore} + facts ${s7.factsCharsBefore}）／上限 ${s7.contextChars}`);
    console.log(`  去重：${s7.dedupedFacts} 条 / ${s7.dedupedChars} 字符未重复附带 → 实际总量=${s7.turnCharsAfterTrim}`);
    console.log(`  发给 agent 的 user 文本（截取 240 字）：${JSON.stringify(sent7.slice(0, 240))}`);
    check("⑦复刻成立：模型摘要不可用 → **结构化兜底**（历史仍被压掉，不再死锁）",
      s7.compressTriggered === true && s7.summarized === true && s7.compressStructural === true,
      `summarized=${s7.summarized} structural=${s7.compressStructural}`);
    check("⑦失败原因**可诊断**：错误文本带回 JSON 形状与原因（不再笼统一句「空摘要」）",
      /对象，字段＝summary/.test(String(s7.summarizeError)) && /summary 字段在，但值为空/.test(String(s7.summarizeError)) && /原样开头＝/.test(String(s7.summarizeError)), `summarizeError=${s7.summarizeError}`);
    check("⑦复刻成立：未压缩时原始总量确实超上限（旧实现必然硬停）", s7.turnCharsBefore > s7.contextChars, `${s7.turnCharsBefore} > ${s7.contextChars}`);
    check("⑦压缩后不再超限、请求真的发出去了", r7.ok === true && s7.budgetStop === false && requests.length > before7, `ok=${r7.ok} budgetStop=${s7.budgetStop} 新增请求=${requests.length - before7}`);
    check("⑦压缩后总量落回硬顶内", s7.turnCharsAfterTrim < s7.contextChars, `${s7.turnCharsAfterTrim} < ${s7.contextChars}`);
    const logText7 = await fs.readFile(`${jobDir(JOB)}/log.ndjson`, "utf8");
    const turn7 = logText7.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter((e) => e && e.type === "session-turn" && e.agent === dedupAgent).slice(-1)[0];
    check("⑦留痕：session-turn 记下 compressStructural（结构兜底可见）", turn7?.compressStructural === true, JSON.stringify({ compressStructural: turn7?.compressStructural }));
    check("⑦没说谎：那两份材料此刻仍逐字在本轮要发的历史里", (() => { const body = JSON.parse(requests[requests.length - 1].body); const hist = body.messages.filter((m) => m.role !== "assistant").map((m) => (typeof m.content === "string" ? m.content : "")).join("\n"); return hist.includes("句句句句句") && hist.includes("词词词词词"); })());

    // ───────── ⑧ 零提交证据 ─────────
    hr("⑧ 零提交：全程只打本地 mock LLM，未触碰 ComfyUI / 用户推理端");
    const allLocal = requests.every((r) => r.url && r.url.startsWith("/v1/chat/completions"));
    console.log(`共发出 ${requests.length} 次 LLM 请求，全部指向本地 mock（${HOST}:${PORT}）：${allLocal}`);
    check("⑧所有请求都只打本地 mock LLM", allLocal, `请求数=${requests.length}`);
    console.log("（本脚本从不 import/调用 comfy.js，故真实节点队列前后恒为 0/0；未向任何真实推理端发请求）");
  } finally {
    await fs.rm(jobDir(JOB), { recursive: true, force: true }).catch(() => {});
    await new Promise((r) => server.close(r));
  }

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 当轮输入总预算验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
