// 各 agent 上下文额度 / 压缩阈值 —— 真跑验证（**零提交 ComfyUI**：只起一个本地 mock LLM，绝不碰 ComfyUI）。
//
// 验证目标（对应需求 B）：
//   ①「输入超过**子 agent**压缩起点（50000）但没到**导演**起点（100000）」→ 断言：子 agent 触发自压缩、导演没触发。
//   ② 改设置（把子 agent 压缩起点调低）→ 断言行为跟着变（同一段输入，改前不触发、改后触发）。
//   ③ 口径如实：单位是**字符**近似（1 汉字 ≈ 1 token 的保守估计），不是精确 tokenizer 计数。
//
// 实现说明（为什么这样做才叫"真跑"）：
//   · 真调用 **唯一入口 askAgent**（lib/agentSession.js）——压缩判定、会话落盘、事件留痕全走真实代码路径。
//   · 只把 LLM 传输换成本地 mock（/v1/chat/completions），因为真 LLM 是外网端点、不可控且不该被测试依赖。
//   · agent 配置**从磁盘设置读**（askAgent 的 settings.agent 缺省 → loadAgentSettings()），
//     所以"改设置 → 行为变"是经 saveSettings 落盘后真生效，不是内存里改个变量。
//
// 用法：node test/verify_agent_context.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import { jobDir } from "../lib/paths.js";
import { askAgent, readSession } from "../lib/agentSession.js";
import { loadSettings, saveSettings, resolveAgentLimits, AGENT_CONTEXT_DEFAULTS, CONDUCTOR_AGENT_ID, V2_SETTINGS_FILE } from "../lib/settings.js";

const PORT = 8798;
const HOST = "127.0.0.1";
const JOB = `__agentctx_verify_${Date.now()}`;

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// —— 本地 mock LLM：OpenAI 兼容，只回一个非空正文 ——
// 若最后一条 user 消息是"请你自己压缩" → 回 {"summary":"..."}（自压缩据此取摘要）；否则回普通 JSON 动作。
function startMockLlm() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/chat\/completions$/.test(req.url || "")) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/chat/completions" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const lastUser = [...msgs].reverse().find((m) => m.role === "user");
      const text = typeof lastUser?.content === "string" ? lastUser.content : JSON.stringify(lastUser?.content || "");
      const isSummary = text.includes("请你自己压缩");
      const content = isSummary
        ? JSON.stringify({ summary: "【mock 摘要】已完成的动作与结论、待办与必须记住的事实（测试占位）。" })
        : JSON.stringify({ say: "（mock）本轮无动作", calls: [], done: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock-1", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(PORT, HOST, () => resolve(server)));
}

const MOCK_LLM = { baseUrl: `http://${HOST}:${PORT}/v1`, apiFormat: "openai", model: "mock-1", maxTokens: 4096, timeoutMs: 5000, maxConcurrency: 4, mainReasoning: false, temperature: 0.2 };

// 直接用真实的 appendSession 落盘种子会话（走生产写路径）。
async function seed(jobId, agent, { entries, each }) {
  const { appendSession } = await import("../lib/agentSession.js");
  const filler = "甲".repeat(each);
  for (let i = 0; i < entries; i += 1) {
    const w = await appendSession(jobId, agent, { role: "user", text: `第${i + 1}轮事实：${filler}` });
    if (!w.ok) throw new Error(`种子会话写入失败：${w.error}`);
  }
}

async function sessionStats(jobId, agent) {
  const read = await readSession(jobId, agent);
  const convo = read.entries.filter((e) => e.role !== "system");
  const chars = convo.reduce((s, e) => s + String(e.text || "").length, 0);
  return { entries: read.entries.length, convo: convo.length, chars, summaries: read.entries.filter((e) => e.role === "summary").length };
}

async function main() {
  hr("准备");
  const server = await startMockLlm();
  console.log(`mock LLM：http://${HOST}:${PORT}/v1（OpenAI 兼容；不触碰 ComfyUI）`);
  const before = await loadSettings();
  const originalAgent = JSON.parse(JSON.stringify(before.agent || {}));
  // 原样快照设置文件：结束时**逐字节回写**（避免 saveSettings 的 _meta.editedKeys 把测试改动记成"用户改过"）。
  const settingsSnapshot = await fs.readFile(V2_SETTINGS_FILE, "utf8");
  // 本文件验证的是「按 agent 角色的额度差异 + 改设置立刻生效」，把口径**固定成测试值**，
  // 不跟随产品默认值变化（2026-10-17 产品默认已提到 131072/100000，会让 60000 字的场景不再触发）。
  const pinned = await saveSettings({ agent: {
    context: { default: 65536, conductor: 131072, byAgent: {} },
    compressAt: { default: 50000, conductor: 100000, byAgent: {} },
  } });
  if (!pinned.ok) throw new Error(`固定测试设置失败：${JSON.stringify(pinned.errors)}`);
  console.log(`设置文件里的原始 agent 配置：${JSON.stringify(originalAgent)}`);
  console.log(`【口径】单位＝字符近似（1 汉字 ≈ 1 token 的保守估计，不是精确 tokenizer 计数）`);
  console.log(`默认：子 agent 上下文 ${AGENT_CONTEXT_DEFAULTS.context.default} / 压缩起点 ${AGENT_CONTEXT_DEFAULTS.compressAt.default}；` +
    `导演 上下文 ${AGENT_CONTEXT_DEFAULTS.context.conductor} / 压缩起点 ${AGENT_CONTEXT_DEFAULTS.compressAt.conductor}`);

  try {
    // ───────── ① 60000 字符：子 agent 触发、导演不触发 ─────────
    hr("① 场景：输入 60000 字（> 子 agent 起点 50000，< 导演起点 100000）");
    await seed(JOB, "roles", { entries: 30, each: 2000 }); // 30×2000 = 60000
    await seed(JOB, CONDUCTOR_AGENT_ID, { entries: 30, each: 2000 });
    const rolesSeed = await sessionStats(JOB, "roles");
    const condSeed = await sessionStats(JOB, CONDUCTOR_AGENT_ID);
    console.log(`子 agent "roles" 种子：${rolesSeed.convo} 条 / ${rolesSeed.chars} 字；导演 种子：${condSeed.convo} 条 / ${condSeed.chars} 字`);

    const sub = await askAgent(JOB, "roles", { system: "你是子 agent（测试）", settings: { llm: MOCK_LLM }, round: 1 });
    console.log(`子 agent 结果：${JSON.stringify(sub.session)}`);
    const dir = await askAgent(JOB, CONDUCTOR_AGENT_ID, { system: "你是导演（测试）", settings: { llm: MOCK_LLM }, round: 1 });
    console.log(`导演结果：${JSON.stringify(dir.session)}`);
    const subStats = await sessionStats(JOB, "roles");
    const dirStats = await sessionStats(JOB, CONDUCTOR_AGENT_ID);
    console.log(`子 agent 会话：${subStats.convo} 条 / ${subStats.chars} 字（summary 条数=${subStats.summaries}）；` +
      `导演会话：${dirStats.convo} 条 / ${dirStats.chars} 字（summary 条数=${dirStats.summaries}）`);

    check("①子 agent 达到压缩起点 → 触发自压缩（compressTriggered）", sub.session?.compressTriggered === true, `compressAtChars=${sub.session?.compressAtChars} charsBefore=${sub.session?.charsBefore}`);
    check("①子 agent 真的写了摘要（summarized=true 且 summary 条数 1）", sub.session?.summarized === true && subStats.summaries === 1, `summarized=${sub.session?.summarized} summaries=${subStats.summaries}`);
    check("①子 agent 角色判定为 default（用子 agent 额度 65536/50000）", sub.session?.contextRole === "default" && sub.session?.contextChars === 65536 && sub.session?.compressAtChars === 50000, `role=${sub.session?.contextRole} ctx=${sub.session?.contextChars} cmp=${sub.session?.compressAtChars}`);
    check("①导演【没有】触发压缩（60000 < 导演起点 100000）", dir.session?.compressTriggered === false && dir.session?.summarized === false, `compressAtChars=${dir.session?.compressAtChars} charsBefore=${dir.session?.charsBefore}`);
    check("①导演角色判定为 conductor（用导演额度 131072/100000）", dir.session?.contextRole === "conductor" && dir.session?.contextChars === 131072 && dir.session?.compressAtChars === 100000, `role=${dir.session?.contextRole} ctx=${dir.session?.contextChars} cmp=${dir.session?.compressAtChars}`);

    // ───────── ② 改设置 → 行为跟着变 ─────────
    hr("② 改设置：把「子 agent 压缩起点」调低，同一段输入（3000 字）改前不触发、改后触发");
    await seed(JOB, "props_low", { entries: 3, each: 1000 }); // 3000 字
    const beforeChange = await sessionStats(JOB, "props_low");
    console.log(`改前种子：${beforeChange.convo} 条 / ${beforeChange.chars} 字`);
    const runA = await askAgent(JOB, "props_low", { system: "子 agent（测试）", settings: { llm: MOCK_LLM }, round: 1 });
    console.log(`改前（compressAt.default=50000）：charsBefore=${runA.session?.charsBefore} compressTriggered=${runA.session?.compressTriggered} summarized=${runA.session?.summarized}`);

    // 真改设置：saveSettings 落盘 v2/settings.json（客户端设置面板走的就是这条），只动子 agent 压缩起点
    const saved = await saveSettings({ agent: { compressAt: { default: 2000 } } });
    if (!saved.ok) throw new Error(`saveSettings 失败：${JSON.stringify(saved.errors)}`);
    const after = await loadSettings({ force: true });
    console.log(`改后设置文件里的 agent：${JSON.stringify(after.agent)}`);

    await seed(JOB, "props_low2", { entries: 3, each: 1000 }); // 同样的 3000 字
    const runB = await askAgent(JOB, "props_low2", { system: "子 agent（测试）", settings: { llm: MOCK_LLM }, round: 1 });
    console.log(`改后（compressAt.default=2000）：charsBefore=${runB.session?.charsBefore} compressTriggered=${runB.session?.compressTriggered} summarized=${runB.session?.summarized}`);

    check("②同一段 3000 字：改前不触发（默认起点 50000）", runA.session?.compressTriggered === false && runA.session?.compressAtChars === 50000, `触发=${runA.session?.compressTriggered} cmp=${runA.session?.compressAtChars}`);
    check("②改设置后：同样 3000 字触发（起点 2000）→ 行为跟着变", runB.session?.compressTriggered === true && runB.session?.compressAtChars === 2000, `触发=${runB.session?.compressTriggered} cmp=${runB.session?.compressAtChars}`);
    check("②设置落盘真生效（读回 agent.compressAt.default=2000）", after.agent?.compressAt?.default === 2000, `default=${after.agent?.compressAt?.default}`);

    // ③ 口径说明（纯函数断言）：resolveAgentLimits 唯一解析处
    hr("③ 口径：resolveAgentLimits（唯一解析处）");
    const rc = resolveAgentLimits(after.agent, CONDUCTOR_AGENT_ID);
    const rs = resolveAgentLimits(after.agent, "roles");
    const ro = resolveAgentLimits({ compressAt: { default: 50000, conductor: 100000, byAgent: { roles: 12345 } } }, "roles");
    console.log(`导演 → ${JSON.stringify(rc)}；子 agent → ${JSON.stringify(rs)}；byAgent 覆盖 → ${JSON.stringify(ro)}`);
    check("③导演用 conductor 额度、子 agent 用 default 额度", rc.role === "conductor" && rs.role === "default", `导演=${rc.role} 子=${rs.role}`);
    check("③byAgent 按 agent id 覆盖优先于角色默认", ro.compressAtChars === 12345, `roles=${ro.compressAtChars}`);

    // 日志证据：把 session-turn 事件贴出来
    hr("日志证据：data/<job>/log.ndjson 里的 session-turn（口径字段）");
    const logText = await fs.readFile(`${jobDir(JOB)}/log.ndjson`, "utf8").catch(() => "");
    for (const line of logText.split("\n")) {
      if (!line.trim()) continue;
      let e; try { e = JSON.parse(line); } catch { continue; }
      if (e.type !== "session-turn") continue;
      console.log(`  agent=${e.agent} role=${e.contextRole} ctx=${e.contextChars} cmp=${e.compressAtChars} triggered=${e.compressTriggered} charsBefore=${e.charsBefore} summarized=${e.summarized} overContext=${e.overContext}`);
    }
  } finally {
    // 逐字节还原设置文件（连 _meta 一起还原，不留"用户改过"的假记录）+ 清理测试 job 目录
    await fs.writeFile(V2_SETTINGS_FILE, settingsSnapshot, "utf8").catch(() => {});
    await fs.rm(jobDir(JOB), { recursive: true, force: true }).catch(() => {});
    await new Promise((r) => server.close(r));
  }

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 各 agent 上下文验证：${pass}/${results.length} 通过 ===`);
  console.log("（全程零提交 ComfyUI：本脚本只起本地 mock LLM，未发出任何 ComfyUI /prompt）");
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
