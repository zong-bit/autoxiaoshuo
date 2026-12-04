// 回归验证（**全程 mock LLM + 隔离临时目录**）——台词容量「软 45 / 硬 50」+ 台词归属对账 + shot 透传。
//   ① 45/50 口径：dialogueBudget 软目标/硬标准按时长线性缩放；纯台词字数只数汉字/字母/数字（不含标点）；
//      画外音与画内台词**同口径**（同一份 <d> 抽取口径）。
//   ② 超限"如实报"：dialogueUsedText 文案里有**段号/实装字数/超出量**；qc:segment 材料里也能看到。
//   ③ shot 透传：dialogueFact 把 dialogue.json 每句的 shot 交给 enrich（材料文本里带上 shot 与落镜要求）。
//   ④ 对账三类：reconcileDialogue 能查出"多出 / 漏掉 / 说话人变化不一致"各一条（只报事实、不判合格）。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { jobDir, stateFile, segmentRel, SEG } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import { dialogueBudget, dialogueBudgetText, dialogueUsedText, countSpokenChars, extractH3Dialogue, extractH3Utterances } from "../lib/sentences.js";
import { dialogueFact, reconcileDialogue } from "../lib/pipelineFacts.js";
import { runQc } from "../lib/qc.js";

const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────── mock LLM（anthropic /v1/messages）─────────
const captures = [];
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  return "";
}
function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/messages\/?$/.test(String(req.url || ""))) {
      res.writeHead(404, { "Content-Type": "application/json" });
      return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/messages" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* ignore */ }
      const system = String(body.system || "");
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const user = msgs.map((m) => textOf(m?.content)).join("\n");
      captures.push({ system, user });
      // qc:segment mock：固定判 pass（只复现"材料里注入了什么事实"，内容判断在真模型）。
      const content = system.includes("段产物的质检")
        ? JSON.stringify({ verdict: "pass", summary: "（mock）", fixes: [], escalations: [] })
        : JSON.stringify({ ok: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

async function writeText(jobId, rel, text) {
  const f = stateFile(jobId, rel);
  await fs.mkdir(path.dirname(f), { recursive: true });
  await fs.writeFile(f, text, "utf8");
}
const h3 = (dialogue) => `subject_definitions：x\nsummary：x\nretention_analysis：x\ndetailed_description：\n${dialogue}\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n`;

async function main() {
  const mock = await startMock();
  const settings = {
    llm: { baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false },
    compute: { nodes: [] },
    agent: { toolRounds: 3 },
    generation: { defaultDuration: 15 },
  };
  const ctx = (jobId) => ({ jobId, settings, signal: null, round: 1 });
  try {
    // ═══════════════ ① 45 软 / 50 硬 口径 ═══════════════
    HR("① 45/50 口径：dialogueBudget 软目标/硬标准按时长线性缩放 + 纯台词字数（不含标点）");
    const b15 = dialogueBudget(15);
    check("①-1 15 秒：软目标 30、硬标准 33（软＝2 字/秒，硬＝2.2 字/秒）；hardCap＝硬标准",
      b15.soft === 30 && b15.hard === 33 && b15.hardCap === 33 && b15.rate === 2,
      JSON.stringify(b15));
    check("①-2 按时长线性缩放：10 秒 软30/硬33、20 秒 软60/硬67、4 秒 软12/硬13",
      dialogueBudget(10).soft === 20 && dialogueBudget(10).hard === 22
      && dialogueBudget(20).soft === 40 && dialogueBudget(20).hard === 44
      && dialogueBudget(4).soft === 8 && dialogueBudget(4).hard === 9,
      `10s=${JSON.stringify(dialogueBudget(10))} 20s=${JSON.stringify(dialogueBudget(20))}`);
    check("①-3 dialogueBudgetText 明说软目标/硬标准、且带画外音同口径告示",
      dialogueBudgetText(15).includes("软目标") && dialogueBudgetText(15).includes("硬标准")
      && dialogueBudgetText(15).includes("30") && dialogueBudgetText(15).includes("33")
      && dialogueBudgetText(15).includes("画外音"));
    check("①-4 纯台词字数只数汉字/字母/数字，不含标点/空白",
      countSpokenChars("abc123，。！ 你好") === 8, `count=${countSpokenChars("abc123，。！ 你好")}`);

    const promptMixed = `画外音\n<Subject 2> (S2) says:\n<d>[Chinese]abc，123。</d>\n<Subject 1> (S1) says:\n<d>[Chinese]你好</d>`;
    const mixed = extractH3Dialogue(promptMixed);
    check("①-5 <d> 抽取：两条台词、纯字数 8（去标点），画外音与画内台词同口径",
      mixed.texts.length === 2 && mixed.chars === 8, JSON.stringify(mixed));

    // ═══════════════ ② 超限"如实报"的文案含段号/字数/超出量 ═══════════════
    HR("② 超限如实报：文案里有段号/实装字数/超出量（不判合格）");
    const over = dialogueUsedText(15, 74, 4);
    check("②-1 15 秒、74 字、第 4 段 → 段号/字数/软目标/硬标准/超出量都在",
      over.includes("第 4 段") && over.includes("台词 74 字") && over.includes("软目标 30 字")
      && over.includes("硬标准 33 字") && over.includes("超出硬标准 41 字"), over);
    check("②-2 未超时不写'超出硬标准'负数（如实报'未超硬标准'）",
      dialogueUsedText(15, 20, 1).includes("未超硬标准") && !dialogueUsedText(15, 20, 1).includes("超出硬标准"), dialogueUsedText(15, 20, 1));

    // ═══════════════ ③ shot 透传（dialogueFact → enrich）═══════════════
    HR("③ shot 透传：dialogueFact 把每句的 shot 交给 enrich");
    const jFact = `vrec-fact-${STAMP}`;
    await fs.mkdir(jobDir(jFact), { recursive: true });
    await writeState(jFact, "dialogue.json", {
      voices: ["S1"],
      segments: [{ index: 1, lines: [
        { text: "甲", speaker: "宗馨薇", mode: "speech", drop: false, shot: 2 },
        { text: "乙", speaker: "观澜", mode: "off", drop: false, shot: 3 },
        { text: "招牌", speaker: "", mode: "speech", drop: true, shot: null },
      ] }],
      disputes: [],
    });
    const fact = await dialogueFact(jFact, 1);
    check("③-1 dialogueFact 文本带上 shot 字段值（2、3）",
      fact.text.includes('"shot": 2') && fact.text.includes('"shot": 3'), fact.text.slice(0, 240));
    check("③-2 dialogueFact 文本写清落镜要求（每句 <d> 落到 shot 指定镜；空/null 按语义落镜并写 notes）",
      fact.text.includes("必须落在它 shot 指定的那一镜") && fact.text.includes("本段第几镜") && fact.text.includes("notes"));

    // ═══════════════ ④ 对账三类：多出 / 漏掉 / 说话人变化不一致 ═══════════════
    HR("④ 台词归属对账：多出 / 漏掉 / 说话人变化不一致（只报事实）");
    const clean = reconcileDialogue({
      lines: [{ text: "甲", speaker: "宗馨薇" }, { text: "乙", speaker: "观澜" }],
      promptText: `<Subject 1> (S1) says:\n<d>[Chinese]甲</d>\n<Subject 2> (S2) says:\n<d>[Chinese]乙</d>`,
    });
    check("④-0 一致样本 → 多出 0、漏掉 0、说话人变化不一致 0",
      clean.includes("多出（提示词有、归属表没有）0 句") && clean.includes("漏掉（归属表有、提示词没有）0 句") && clean.includes("说话人变化不一致 0 处"),
      clean);
    const extraCase = reconcileDialogue({
      lines: [{ text: "甲", speaker: "宗馨薇" }],
      promptText: `<Subject 1> (S1) says:\n<d>[Chinese]甲</d>\n<Subject 1> (S1) says:\n<d>[Chinese]丙</d>`,
    });
    check("④-1 多出：提示词有、归属表没有 → 多出 1 句", extraCase.includes("多出（提示词有、归属表没有）1 句"), extraCase);
    const missCase = reconcileDialogue({
      lines: [{ text: "甲", speaker: "宗馨薇" }, { text: "乙", speaker: "观澜" }],
      promptText: `<Subject 1> (S1) says:\n<d>[Chinese]甲</d>`,
    });
    check("④-2 漏掉：归属表有、提示词没有 → 漏掉 1 句", missCase.includes("漏掉（归属表有、提示词没有）1 句"), missCase);
    const spkCase = reconcileDialogue({
      lines: [{ text: "甲", speaker: "宗馨薇" }, { text: "乙", speaker: "观澜" }],
      // 归属表在两句之间换人，提示词却都算 <Subject 1>（没换人）→ 说话人变化不一致
      promptText: `<Subject 1> (S1) says:\n<d>[Chinese]甲</d>\n<Subject 1> (S1) says:\n<d>[Chinese]乙</d>`,
    });
    check("④-3 说话人变化不一致：归属表换人、提示词没换 → 1 处", spkCase.includes("说话人变化不一致 1 处"), spkCase);
    check("④-4 extractH3Utterances 带上 <d> 上一行 says 的 <Subject N>（拿不到＝空串，不编）",
      extractH3Utterances("<Subject 3> (S3) says:\n<d>[Chinese]甲</d>\n裸行\n<d>[Chinese]乙</d>")[0].speaker === "<Subject 3>"
      && extractH3Utterances("<Subject 3> (S3) says:\n<d>[Chinese]甲</d>\n裸行\n<d>[Chinese]乙</d>")[1].speaker === "");

    // ═══════════════ ⑤ 接进质检材料：容量事实 + 对账事实都在 qc:segment 的 user 里 ═══════════════
    HR("⑤ 接线：qc:segment 材料里同时有【台词容量】的如实报与【台词归属对账】");
    const jQc = `vrec-qc-${STAMP}`;
    await fs.mkdir(jobDir(jQc), { recursive: true });
    await writeText(jQc, "story.txt", "宗馨薇说：「甲。」观澜答：「乙。」");
    await writeState(jQc, "segments.json", { segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "巷子", mode: "文戏", title: "t", summary: "s", estSeconds: 15 }] });
    await writeState(jQc, "scenes.json", { scenes: [{ name: "巷子", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x", image: { id: "scene-巷子", file: "images/scene-巷子.png" } }] });
    await writeState(jQc, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], voiceOnly: false, image: { id: "role-宗馨薇", file: "uploads/宗馨薇.png" } }, { name: "观澜", aliases: [], voiceOnly: true, image: { id: "role-观澜", file: "uploads/观澜.png" } }] });
    await writeState(jQc, "props.json", { props: [] });
    await writeState(jQc, "dialogue.json", { voices: ["S1", "S2"], segments: [{ index: 1, lines: [
      { text: "甲", speaker: "宗馨薇", mode: "speech", drop: false, shot: 1 },
      { text: "乙", speaker: "观澜", mode: "speech", drop: false, shot: 2 },
      { text: "丙", speaker: "观澜", mode: "speech", drop: false, shot: 2 },
    ] }], disputes: [] });
    // H3：甲(S1) 匹配、乙被换成同一 Subject(S1) 且 丙 丢失、多出一条 庚 → 多出1/漏掉1/说话人变化不一致1
    await writeText(jQc, segmentRel(1, SEG.prompt), h3(
      `<Subject 1> (S1) says:\n<d>[Chinese]甲</d>\n<Subject 1> (S1) says:\n<d>[Chinese]乙</d>\n<Subject 2> (S2) says:\n<d>[Chinese]庚</d>`,
    ));
    await writeState(jQc, segmentRel(1, SEG.refs), { segment: 1, scene: "巷子", refs: [] });
    const before = captures.length;
    const qcRes = await runQc({ role: "qc:segment", segment: 1 }, ctx(jQc));
    const qcUser = captures.slice(before).filter((c) => c.system.includes("段产物的质检")).map((c) => c.user).join("\n");
    check("⑤-1 qc:segment 材料含【台词容量】的如实报（第 1 段台词、超/未超硬标准）",
      qcUser.includes("【台词容量") && qcUser.includes("第 1 段台词") && (qcUser.includes("超出硬标准") || qcUser.includes("未超硬标准")));
    check("⑤-2 qc:segment 材料含【台词归属对账】且三类计数如实（多出1/漏掉1/说话人变化不一致1）",
      qcUser.includes("【台词归属对账") && qcUser.includes("多出（提示词有、归属表没有）1 句")
      && qcUser.includes("漏掉（归属表有、提示词没有）1 句") && qcUser.includes("说话人变化不一致 1 处"),
      "（缺项见下）");
    check("⑤-3 qc:segment 正常跑完（status 为 pass/fixed/escalated 之一，未崩）",
      qcRes.ok === true && ["pass", "fixed", "escalated"].includes(qcRes.status), `status=${qcRes.status}`);

    console.log(`\n==================== 结果：${failures === 0 ? "全部通过" : failures + " 项失败"} ====================`);
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
