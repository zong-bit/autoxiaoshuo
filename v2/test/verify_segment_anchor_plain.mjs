// 验证：① 按段调用的【本段锚】（程序解析段号→确定信息+原文切片，与 segments.json 逐字一致）；
//       ② 参数段号 ↔ 自由文本段号不一致时**如实报错**（结构校验，不判内容）；
//       ③ 试点＝`segment`：模型只写**纯内容** → 程序装配出与老产物**完全一致**的结构；解析失败如实报错。
//
// 为什么这三条（事故 job-d10743 + 用户的核心批评）：
//   · 总控以前"拿着段号在自由文本里说话"，程序不校验"这一段到底指谁" → 段1 的提示词里躺着段5/6 的台词，一路出片。
//   · 用户原话：「json 这些格式才是应该程序去完成的吧？原文是哪一段也应该是程序自带的吧？」
// 全程只打本地 mock LLM：**零提交 ComfyUI**、不触碰用户推理端；数据只落临时工作区（见 _fixture.mjs）。
//
// 用法：node test/verify_segment_anchor_plain.mjs
import "./_fixture.mjs";
import http from "node:http";
import fs from "node:fs/promises";
import assert from "node:assert/strict";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState, readState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";
import { segmentAnchorFacts, segmentMentions, parseSegmentPlain, buildSubAgentMaterials } from "../lib/materials.js";
import { splitSentences } from "../lib/sentences.js";

const HOST = "127.0.0.1";
const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// ───────── 夹具（原文 3 句；两段，区间与 segments.json 逐字可比）─────────
const STORY = "第一句。第二句！第三句？";
const UNITS = splitSentences(STORY); // ["第一句。","第二句！","第三句？"]
const SEGMENTS = {
  segments: [
    { index: 1, segId: "seg-aaaaaa", startUnit: 1, endUnit: 2, scene: "雨夜修表摊", mode: "文戏", title: "守摊", summary: "老周在雨夜守摊", estSeconds: 8 },
    { index: 2, segId: "seg-bbbbbb", startUnit: 3, endUnit: 3, scene: "巷口", mode: "环境", title: "空镜", summary: "巷口空镜", estSeconds: 5 },
  ],
};
const STAMP = Date.now().toString(36);
const ctxOf = (jobId) => ({ jobId, settings: MOCK_SETTINGS, signal: null, round: 1 });

async function seed(jobId, { story = STORY, segments = null } = {}) {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  if (story) await fs.writeFile(stateFile(jobId, "story.txt"), story, "utf8");
  if (segments) await writeState(jobId, "segments.json", segments);
  return jobId;
}

// ───────── 本地 mock LLM（OpenAI 兼容）：按 currentReply 回内容，记录每个请求 ─────────
const requests = [];
let currentReply = () => "（mock）";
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
      requests.push({ url: req.url, body: raw, bodyObj: body });
      const content = String(currentReply(body) ?? "");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, HOST, () => resolve({ server, port: server.address().port })));
}
let MOCK_SETTINGS = null;
function lastUserText() {
  const req = requests[requests.length - 1];
  if (!req) return "";
  const msgs = Array.isArray(req.bodyObj.messages) ? req.bodyObj.messages : [];
  const last = [...msgs].reverse().find((m) => m.role === "user");
  return typeof last?.content === "string" ? last.content : JSON.stringify(last?.content || "");
}
// 两步式（内容步 → 结构步）后，"发给子 agent 的材料"以**内容步**为准：
//   最后一次调用是结构步、它只带"内容 + 格式"，不带本段材料（【本段锚】等）。
//   这里按调用区间找**带指定标记**的那一次 user 文本（找不到＝返回空串，如实）。
function userTextSince(mark, needle = "") {
  for (const req of requests.slice(mark)) {
    const msgs = Array.isArray(req.bodyObj.messages) ? req.bodyObj.messages : [];
    const last = [...msgs].reverse().find((m) => m.role === "user");
    const txt = typeof last?.content === "string" ? last.content : JSON.stringify(last?.content || "");
    if (!needle || txt.includes(needle)) return txt;
  }
  return "";
}

// ───────── segment 的"纯内容"样例 + 它应该被装配成的**老结构**（逐字段）─────────
const PLAIN = [
  "@@段",
  "起句: 1",
  "止句: 2",
  "场景: 雨夜修表摊",
  "模式: 文戏",
  "标题: 守摊",
  "摘要: 老周在雨夜守摊",
  "时长: 8",
  "角色: 老周",
  "@@段",
  "起句: 3",
  "止句: 3",
  "场景: 巷口",
  "模式: 环境",
  "标题: 空镜",
  "摘要: 巷口空镜",
  "时长: 5",
  "角色: 无",
].join("\n");
const EXPECTED = {
  segments: [
    { index: 1, startUnit: 1, endUnit: 2, scene: "雨夜修表摊", characters: ["老周"], mode: "文戏", title: "守摊", summary: "老周在雨夜守摊", estSeconds: 8 },
    { index: 2, startUnit: 3, endUnit: 3, scene: "巷口", characters: [], mode: "环境", title: "空镜", summary: "巷口空镜", estSeconds: 5 },
  ],
};
// 落盘后 estSeconds 按「每段统一 10 秒」（settings.segment.fixedSeconds，默认 10）重算，并附
// durationSource/durationBasis（见 segmentStructure.js）；内容字段仍逐字一致。
const DISK_EXPECTED = {
  segments: EXPECTED.segments.map((s) => ({ ...s, estSeconds: 10 })),
};

async function main() {
  const mock = await startMock();
  MOCK_SETTINGS = {
    llm: { baseUrl: `http://${HOST}:${mock.port}/v1`, apiFormat: "openai", model: "mock", apiKey: "sk-mock", timeoutMs: 8000 },
    generation: { defaultDuration: 15 },
    agent: { toolRounds: 2 },
  };
  console.log(`mock LLM：http://${HOST}:${mock.port}/v1（OpenAI 兼容；全程不触碰 ComfyUI / 用户推理端）`);

  try {
    // ═══════════════ ① 本段锚：与 segments.json 逐字一致 ═══════════════
    hr("① 【本段锚】＝程序解析段号 → 确定的段信息 + 本段原文切片（与 segments.json 逐字一致）");
    const jobA = await seed(`anchor-${STAMP}`, { segments: SEGMENTS });
    const seg2 = SEGMENTS.segments[1];

    const anchor = await segmentAnchorFacts(jobA, 2);
    check("① 段锚解析成功", anchor.ok === true, anchor.error || "");
    console.log(`  锚原文：${anchor.anchor}`);
    check("① 段号 + segId 逐字一致", anchor.anchor.includes(`第 ${seg2.index} 段`) && anchor.anchor.includes(`segId=${seg2.segId}`), `segId=${anchor.segId}`);
    check("① 原文句区间逐字一致（与 segments.json 的 startUnit/endUnit 一致）", anchor.anchor.includes(`原文第 ${seg2.startUnit}–${seg2.endUnit} 句`));
    check("① 场景/标题逐字一致", anchor.anchor.includes(`场景=${seg2.scene}`) && anchor.anchor.includes(`标题=${seg2.title}`));

    const expectedSlice = UNITS.slice(seg2.startUnit - 1, seg2.endUnit).map((t, i) => `${seg2.startUnit + i}. ${t}`).join("\n");
    check("① 本段原文＝程序按区间切片的那几句（逐字）", anchor.slicedText.includes(expectedSlice) && anchor.slicedText.includes("3. 第三句？"), JSON.stringify(expectedSlice));
    check("① 切片只含本段、不含别段句子（第 1、2 句不出现）", !anchor.slicedText.includes(UNITS[0]) && !anchor.slicedText.includes(UNITS[1]));

    // 材料装配侧：**按段发起的调用**把锚放最先；不带 segment 的调用行为不变（不注入）
    const builtSeg = await buildSubAgentMaterials("props", ctxOf(jobA), { segment: 2 });
    check("① 按段调用的材料把【本段锚】放最先（子 agent 不必自己去认）", builtSeg.facts[0] === anchor.anchor, String(builtSeg.facts[0]).slice(0, 40));
    const builtNoSeg = await buildSubAgentMaterials("props", ctxOf(jobA), {});
    check("① 不带 segment 的调用**不注入**锚（既有行为不变）", !builtNoSeg.facts.some((f) => String(f).includes("本段锚")));

    // 自由文本段号抽取（供 ② 的校验）：只认"第 N 段"，不误吃"15 秒/第 3 条"
    check("① 段号抽取只认「第 N 段」", JSON.stringify(segmentMentions("细化第 2 段（15 秒）") ) === "[2]" && segmentMentions("第 3 条规则").length === 0, JSON.stringify(segmentMentions("细化第 2 段（15 秒）")));

    // ═══════════════ ② 参数段号 ↔ 自由文本段号 不一致 → 如实报错 ═══════════════
    hr("② 参数段号与自由文本里写的段号不一致 → 如实拒绝（结构校验，在发起 LLM 之前拦下）");
    const jobB = await seed(`mismatch-${STAMP}`, { segments: SEGMENTS });
    const before = requests.length;
    const res = await callAgent({ role: "enrich", task: "把第 5 段细化成 H3 分镜提示词", segment: 1 }, ctxOf(jobB));
    console.log(`  返回：ok=${res.ok} error=${res.error}`);
    check("② 不一致 → ok:false（不执行）", res.ok === false);
    check("② 错误文案点明「参数 segment=1 vs 文本第 5 段」", /不一致/.test(String(res.error)) && String(res.error).includes("segment=1") && String(res.error).includes("第 5 段"));
    check("② 如实拒绝时**没有发起任何 LLM 调用**", requests.length === before, `requests +${requests.length - before}`);

    const resMissing = await callAgent({ role: "enrich", task: "细化本段", segment: 99 }, ctxOf(jobB));
    console.log(`  段号不存在的返回：ok=${resMissing.ok} error=${resMissing.error}`);
    check("② 段号在 segments.json 里不存在 → 如实失败", resMissing.ok === false && /没有第 99 段/.test(String(resMissing.error)));

    // 正向对照：文本没提别的段号 → 不被拒，且锚真的进了 LLM 输入
    const jobC = await seed(`ok-${STAMP}`, { segments: SEGMENTS });
    currentReply = () => JSON.stringify({ props: [{ name: "工牌", aliases: [], kind: "prop", anchor: "刮花名字", interactive: false, states: [], scene: "", owner: "", appearanceAnchor: "刮花名字", image: { id: "", kind: "", usage: "u", prompt: "p" } }] });
    const markOK = requests.length;
    const resOK = await callAgent({ role: "props", task: "从原文提取道具（本段）", segment: 1 }, ctxOf(jobC));
    check("② 正向对照：文本没提别的段号 → 放行、ok:true", resOK.ok === true, String(resOK.error || ""));
    // 两步式下"发给子 agent 的材料"以**内容步**为准（最后一次是结构步、只带内容+格式）
    const propsUserText = userTextSince(markOK, "【本段锚");
    check("② 正向对照：发给子 agent 的材料里带【本段锚】（程序解析，不是总控复述）", propsUserText.includes("【本段锚") && propsUserText.includes("segId=seg-aaaaaa"));

    // ═══════════════ ③ 试点：纯内容 → 与老结构完全一致；解析失败如实报 ═══════════════
    hr("③ 试点 segment：模型只写**纯内容** → 程序装配出与老产物逐字段一致的结构");
    // ③-a 纯单元：解析器
    assert.deepEqual(parseSegmentPlain(PLAIN), EXPECTED);
    console.log("  parseSegmentPlain(纯内容) === 老结构（逐字段一致）✔");
    // ③-b 集成：真跑 segment 角色（mock 只回纯内容）→ 落盘 segments.json
    const jobD = await seed(`plain-${STAMP}`, {}); // 无预置 segments.json
    currentReply = () => PLAIN;
    const markSeg = requests.length;
    const segRes = await callAgent({ role: "segment", task: "把原文切成短视频段" }, ctxOf(jobD));
    console.log(`  segment 返回：ok=${segRes.ok} parsedFrom=${segRes.parsedFrom} count=${segRes.count} summary=${segRes.summary}`);
    check("③ segment 真跑成功、解析来源＝plain（不是 JSON）", segRes.ok === true && segRes.parsedFrom === "plain", `from=${segRes.parsedFrom}`);
    const segUserText = userTextSince(markSeg, "纯内容");
    check("③ 发出的材料里带【输出格式】纯内容契约（@@段 分隔标记）", segUserText.includes("@@段") && segUserText.includes("纯内容"));
    const disk = (await readState(jobD, "segments.json")).data;
    const strip = (s) => { const { segId, durationSource, durationBasis, ...rest } = s; return rest; };
    check("③ 落盘结构（去 segId/时长来源字段）＝老结构，逐字段一致", JSON.stringify(disk.segments.map(strip)) === JSON.stringify(DISK_EXPECTED.segments), JSON.stringify(disk.segments.map(strip)));
    check("③ 段号由程序按块顺序自带（index＝1,2）", disk.segments[0].index === 1 && disk.segments[1].index === 2);
    check("③ 每段带段身份 segId（程序分配、模型没写）", disk.segments.every((s) => /^seg-[0-9a-f]{6,}$/.test(String(s.segId || ""))), JSON.stringify(disk.segments.map((s) => s.segId)));
    check("③ 字段名与老产物一致（index/startUnit/endUnit/scene/mode/title/summary/estSeconds）",
      ["index", "startUnit", "endUnit", "scene", "mode", "title", "summary", "estSeconds"].every((k) => k in disk.segments[0]));

    // ③-c 解析失败：既没有 @@段 块、也不是 JSON → 如实报错、不写产物
    hr("③ 解析失败（既无内容块、也非 JSON）→ 如实报错、不落盘（不造占位）");
    const jobE = await seed(`bad-${STAMP}`, {});
    currentReply = () => "这是一段自由文本，既没有 @@段 块，也不是 JSON。";
    const badRes = await callAgent({ role: "segment", task: "切段" }, ctxOf(jobE));
    console.log(`  返回：ok=${badRes.ok} error=${badRes.error}`);
    check("③ 纯内容与 JSON 都取不到结构 → ok:false 且如实报", badRes.ok === false && /无法解析/.test(String(badRes.error)));
    check("③ 失败时**没有落盘** segments.json（不造占位、不静默丢字段）", (await readState(jobE, "segments.json")).ok === false);

    // ③-d 缺块/值非法 → 如实报（不补默认值）
    assert.throws(() => parseSegmentPlain("@@段\n起句: 1\n止句: 2\n场景: x\n模式: 文戏\n标题: y\n摘要: z\n角色: 无"), /缺少小标题：时长/);
    assert.throws(() => parseSegmentPlain("@@段\n起句: 一\n止句: 2\n场景: x\n模式: 文戏\n标题: y\n摘要: z\n时长: 8\n角色: 无"), /必须是整数/);
    check("③ 缺小标题 / 非整数值 → 解析器如实抛错（不补默认值）", true);
  } finally {
    await new Promise((r) => mock.server.close(r));
    for (const p of [`anchor-${STAMP}`, `mismatch-${STAMP}`, `ok-${STAMP}`, `plain-${STAMP}`, `bad-${STAMP}`]) {
      await fs.rm(jobDir(p), { recursive: true, force: true }).catch(() => {});
    }
  }

  hr("结果");
  const pass = results.filter((r) => r.ok).length;
  console.log(`=== 段锚 + 纯内容试点验证：${pass}/${results.length} 通过 ===`);
  console.log("（全程零提交 ComfyUI：本脚本只起本地 mock LLM）");
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
