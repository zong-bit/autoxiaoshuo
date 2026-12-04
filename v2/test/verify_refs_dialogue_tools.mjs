// 回归验证（**全程 mock LLM + 零提交 ComfyUI + 隔离临时目录**）——修 job-f95990 实测报的四类 bug：
//   ① refs.json 形状不统一（裸数组 vs 对象 → 出片报"无参考图"）：
//      · 读端四条断言：裸数组能读到 N 条 / 对象能读到 N 条 / 真空 [] 才报空 / 形状异常 {foo:1} 如实报"形状异常"（不静默当空）；
//      · 写端唯一实现：enrich/重排都走 writeSegmentRefs（对象形状）；agent 的 write_file 落地前把 refs.json 规范成对象；
//      · 出片读取口径 = readSegmentRefs（与 media.runVideo 同一函数）。
//   ② 台词时长口径没被当判据：dialogueBudget 唯一口径（**软 45 / 硬 50**：15 秒 软45硬50 / 20 秒 软60硬67 / 10 秒 软30硬33）
//      + qc:segment 结构计数判据（用 job-f95990 真实 seg4 台词跑）。
//   ③ 子 agent 撞满工具轮上限：工具集收窄（只读＝script/style/sound/dialogue；sound:patch/roles/segment 无工具）
//      + 轮数默认 16 + 超限如实停 + 收尾硬要求。（渐进式加载：script/style/sound/dialogue 用**只读**工具以支持
//      read_skill；sound 由"无工具"改为"只读工具"，见 verify_skills.mjs 的装配断言与 ARCHITECTURE §22。）
//   ④ 写权限白名单（唯一实现 lib/writeScope.js）：每个 agent 只许写自己的产物；越权拒绝并记 write-denied；总控不许手写段产物。
//   ⑤ 乱码根因（job-f95990 实证）：read_file 把二进制（PNG/MP4）当文本读 → 会话里落 U+FFFD；修法＝二进制一律拒绝、不返回文本。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { V2_ROOT, jobDir, stateFile, segmentRel, SEG } from "../lib/paths.js";
import { writeState, readState, readTextState } from "../lib/state.js";
import { refsListOf, refsShapeIssue, canonicalRefsPayload, normalizeRefsFileText, refsPathSegmentIndex } from "../lib/tables.js";
import { readSegmentRefs, writeSegmentRefs } from "../lib/continuity.js";
import { dialogueBudget, dialogueBudgetText, extractH3Dialogue, countCjk } from "../lib/sentences.js";
import { runQc } from "../lib/qc.js";
import { writeFileTool, readFileTool } from "../lib/agentTools.js";
import { TOOL_CAPABLE_AGENTS, READONLY_TOOL_AGENTS, agentUsesTools, agentCanWrite, subAgentToolsDoc, subAgentToolRunner } from "../lib/subAgentTools.js";
import { AGENT_TOOL_ROUNDS_DEFAULT } from "../lib/agentContext.js";
import { askAgent, readSession } from "../lib/agentSession.js";

const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// job-f95990 真实第 4 段台词原文（自 segments/4/prompt.h3.txt 的 <d>[Chinese]…</d> 逐字抄来；只读参考，不改它）
const SEG4_DIALOGUE = "雾港。地面这圈分两环，你在下环——最底下这圈；下环还分片，你跑的这片叫西区。往上一圈是中环，那边探头挨着探头，人走在路上都在账上，轮不到你。这里的探头只装在值钱的地方——市场口、出入口、货站；巷子里大半是瞎的。探头你只绕，别碰。它连着的是记录：砸瞎一个，这片就上一次异常单，筛查队带赏金员来把这一片查一遍，验芯片码、查铺位。楼里多少黑户、多少欠债的，你自己清楚——真砸了，先按住你的是同楼的人。再往上，天上那座，别抬头看。";

// ───────── mock LLM（anthropic /v1/messages；按 system 内容路由）─────────
let mode = "final"; // "final" | "tool-forever" | "tool-then-final"
let verbose = false;
let llmCalls = 0;
const captures = [];
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  return "";
}
// 质检 mock：只看程序注入的【台词容量】结构计数行，超上限就如实升级（内容判断在真模型，这里只复现链路）。
function judgeQc(user) {
  if (user.includes("超出硬标准")) {
    return { verdict: "escalated", summary: "（mock）台词超过硬上限", fixes: [], escalations: [{ problem: "台词超过时长硬上限", needs: "rerun:enrich", reason: "按语义拆到相邻镜头" }] };
  }
  return { verdict: "pass", summary: "（mock）在预算内", fixes: [], escalations: [] };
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
      llmCalls += 1;
      const system = String(body.system || "");
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const user = textOf(msgs[msgs.length - 1]?.content) || "";
      const whole = msgs.map((m) => textOf(m?.content)).join("\n");
      captures.push({ system, user, whole, at: new Date().toISOString() });
      let content;
      if (system.includes("段产物的终检")) {
        content = JSON.stringify(judgeQc(user));
      } else if (mode === "broken-tool-call") {
        // 复现 job-c20777 的真实形状：模型把"无参数"写法并进工具名 → **非法 JSON** 的 tool_calls 信封
        // （看着要调工具，却取不到可解析的 tool_calls 数组）。纠正提示进会话后，它按契约收尾。
        content = whole.includes("【你上一轮输出的不是可用的工具调用】")
          ? JSON.stringify({ ok: true, note: "（mock）纠正后收尾" })
          : "{\"tool_calls\":[{\"tool\":\"list_state\":{}}]}";
      } else if (mode === "broken-forever") {
        content = "{\"tool_calls\":[{\"tool\":\"list_state\":{}}]}";
      } else if (mode === "tool-forever") {
        content = JSON.stringify({ tool_calls: [{ tool: "read_file", args: { path: "segments/1/prompt.h3.txt" } }] });
      } else if (mode === "tool-then-final") {
        content = whole.includes("【工具结果")
          ? JSON.stringify({ ok: true, note: "（mock）收尾" })
          : JSON.stringify({ tool_calls: [{ tool: "read_file", args: { path: "segments/1/prompt.h3.txt" } }] });
      } else if (system.includes("剧本整理员（Script Structurer）")) {
        content = JSON.stringify({ scenes: [{ location: "西区小巷", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "△ 宗馨薇往前跑。" }] }] });
      } else {
        content = JSON.stringify({ ok: true, note: "（mock）最终结果" });
      }
      if (verbose) console.log(`  [mock] llmCalls#${llmCalls} mode=${mode} -> ${content.slice(0, 60)}`);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

async function writeText(jobId, rel, text) { const f = stateFile(jobId, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, text, "utf8"); }
async function readRaw(jobId, rel) { return fs.readFile(stateFile(jobId, rel), "utf8"); }
async function readLogEvents(jobId) {
  const text = await fs.readFile(path.join(jobDir(jobId), "log.ndjson"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
function freshJob(prefix) { return `${prefix}-${STAMP}`; }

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
    // ═══════════════ ① refs.json 形状：读端四条断言 + 写端唯一实现 ═══════════════
    HR("① refs.json 形状：读端兼容两种形状 + 形状异常如实报（不静默当空）");
    const jRefs = freshJob("vrefs-shape");
    await fs.mkdir(jobDir(jRefs), { recursive: true });
    const twoRefs = [{ type: "character", name: "宗馨薇", usage: "u" }, { type: "scene", name: "酸雨巷子", usage: "u" }];

    // ①-1 裸数组（真实 job-f95990 seg1 形状；这里直接写盘模拟 agent 手写产物）
    await writeText(jRefs, segmentRel(1, SEG.refs), JSON.stringify(twoRefs));
    const rBare = await readSegmentRefs(jRefs, 1, { at: "test" });
    check("①-1 裸数组 → 能读到 2 条", rBare.refs.length === 2 && rBare.shape === "", `refs=${rBare.refs.length} shape=「${rBare.shape}」`);

    // ①-2 规范对象（程序写端形状）
    await writeState(jRefs, segmentRel(2, SEG.refs), canonicalRefsPayload(2, { scene: "酸雨巷子", refs: twoRefs }));
    const rObj = await readSegmentRefs(jRefs, 2, { at: "test" });
    check("①-2 对象 {refs:[…]} → 能读到 2 条", rObj.refs.length === 2 && rObj.shape === "", `refs=${rObj.refs.length} shape=「${rObj.shape}」`);

    // ①-3 真为空 []
    await writeState(jRefs, segmentRel(3, SEG.refs), canonicalRefsPayload(3, { refs: [] }));
    const rEmpty = await readSegmentRefs(jRefs, 3, { at: "test" });
    check("①-3 真为空 [] → 读到 0 条且无形状异常（才报'为空'）", rEmpty.refs.length === 0 && rEmpty.shape === "", `refs=${rEmpty.refs.length} shape=「${rEmpty.shape}」`);

    // ①-4 形状异常 {foo:1}
    await writeText(jRefs, segmentRel(4, SEG.refs), JSON.stringify({ foo: 1 }));
    const rBad = await readSegmentRefs(jRefs, 4, { at: "test" });
    const log4 = await readLogEvents(jRefs);
    const shapeEvt = log4.find((e) => e.type === "refs-shape-mismatch" && e.segment === 4);
    check("①-4 {foo:1} → refs 取不到（0 条）**且如实报形状异常**", rBad.refs.length === 0 && rBad.shape.includes("形状异常"), `shape=「${rBad.shape}」`);
    check("①-4b 形状异常真进了日志（refs-shape-mismatch）", Boolean(shapeEvt) && shapeEvt.shape.includes("形状异常"), JSON.stringify(shapeEvt || null));
    check("①-4c 纯函数口径：refsListOf/refsShapeIssue 覆盖四种形状",
      refsListOf(twoRefs).length === 2 && refsListOf({ refs: twoRefs }).length === 2 && refsListOf([]).length === 0 && refsListOf({ foo: 1 }).length === 0
      && refsShapeIssue(twoRefs) === "" && refsShapeIssue({ refs: [] }) === "" && refsShapeIssue({ foo: 1 }).includes("形状异常"));

    // ①-5 写端唯一实现：writeSegmentRefs 一律写对象形状
    const rel = await writeSegmentRefs(jRefs, 5, { scene: "酸雨巷子", refs: twoRefs, notes: "n" });
    const onDisk5 = JSON.parse(await readRaw(jRefs, segmentRel(5, SEG.refs)));
    check("①-5 writeSegmentRefs 落盘的永远是对象形状（含 segment/scene/refs/missing/notes/issues/continuity）",
      !Array.isArray(onDisk5) && onDisk5.segment === 5 && onDisk5.scene === "酸雨巷子" && Array.isArray(onDisk5.refs) && onDisk5.refs.length === 2 && "missing" in onDisk5 && "continuity" in onDisk5,
      JSON.stringify({ seg: onDisk5.segment, scene: onDisk5.scene, refs: onDisk5.refs.length }));

    // ①-6 子 agent 手写裸数组 → write_file 落地前规范化成对象（堵根因）；refs 内容逐条保留
    // （写手改用 enrich：refs.json 是它负责的产物，符合 ④ 的写权限白名单；总控已不许手写段产物，见 ④）
    const w = await writeFileTool({ path: `data/${jRefs}/segments/6/refs.json`, content: JSON.stringify(twoRefs) }, { jobId: jRefs, round: 1, by: "subagent:enrich", agentScope: "enrich" });
    const onDisk6 = JSON.parse(await readRaw(jRefs, segmentRel(6, SEG.refs)));
    const normEvt = (await readLogEvents(jRefs)).find((e) => e.type === "refs-shape-normalized" && e.segment === 6);
    check("①-6 子 agent 手写裸数组 → write_file 落地前规范成对象（refs 两条逐条保留）",
      w.ok && !Array.isArray(onDisk6) && onDisk6.segment === 6 && onDisk6.refs.length === 2 && onDisk6.refs[0].name === "宗馨薇",
      JSON.stringify(onDisk6.refs));
    check("①-6b 规范化如实留痕（refs-shape-normalized）", Boolean(normEvt), JSON.stringify(normEvt || null));
    check("①-6c refsPathSegmentIndex 认段号（/ 与 \\ 皆可）",
      refsPathSegmentIndex("data/job-x/segments/7/refs.json") === 7 && refsPathSegmentIndex("segments\\8\\refs.json") === 8 && refsPathSegmentIndex("segments/9/prompt.h3.txt") === 0);

    // ①-7 出片读取口径 = readSegmentRefs（media.runVideo 同一函数），源码实证
    const mediaSrc = await fs.readFile(path.join(V2_ROOT, "lib", "media.js"), "utf8");
    check("①-7 media.runVideo 的 refs 读取走 readSegmentRefs（含形状异常分支，不再只认 data.refs）",
      mediaSrc.includes("readSegmentRefs(jobId, n") && mediaSrc.includes("refsRes.shape") && !mediaSrc.includes("refsRes.data?.refs"));
    const enrichSrc = await fs.readFile(path.join(V2_ROOT, "lib", "enrich.js"), "utf8");
    const restructSrc = await fs.readFile(path.join(V2_ROOT, "lib", "segmentRestructure.js"), "utf8");
    check("①-8 写端唯一实现：enrich 与 segmentRestructure 都走 writeSegmentRefs（不再各自 writeState refs）",
      enrichSrc.includes("writeSegmentRefs(ctx.jobId") && restructSrc.includes("writeSegmentRefs(jobId") && !enrichSrc.includes("writeState(ctx.jobId, relRefs"));

    // ═══════════════ ② 台词容量：唯一口径 + qc:segment 结构计数判据 ═══════════════
    HR("② 台词口径（每秒 2 字，2026-10-13 收紧）：dialogueBudget 唯一口径 + qc:segment 结构计数判据（用 job-f95990 真实 seg4 台词）");
    const b15 = dialogueBudget(15);
    check("②-1 口径唯一在 sentences.dialogueBudget（软 30 / 硬 33：15 秒 软30硬33、20 秒 软40硬44、10 秒 软20硬22）",
      b15.rate === 2 && b15.soft === 30 && b15.hard === 33 && b15.min === 30 && b15.max === 33 && b15.hardCap === 33
      && dialogueBudget(20).soft === 40 && dialogueBudget(20).hard === 44 && dialogueBudget(10).soft === 20 && dialogueBudget(10).hard === 22,
      `15s=${JSON.stringify(b15)} 20s=${dialogueBudget(20).hard} 10s=${dialogueBudget(10).hard}`);
    check("②-1b 唯一一处实现：sentences.js 里不再有 2.4/3.4 字/秒的旧口径常量",
      await (async () => {
        const src = await fs.readFile(path.join(V2_ROOT, "lib", "sentences.js"), "utf8");
        return !src.includes("2.4") && !src.includes("3.4") && src.includes("DIALOGUE_RATE = 2");
      })());

    const under = `<d>[Chinese]${"低语短句只有四十五字以内用于回归断言此段完全可以过".slice(0, 30)}</d>`;
    const promptUnder = `subject_definitions：x\nsummary：x\nretention_analysis：x\ndetailed_description：\n画外音\n<Subject 2> (S1) says:\n${under}\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n`;
    check("②-2 30 字以内 → 判定通过（在预算内，不触发'需修正'）",
      extractH3Dialogue(promptUnder).chars <= b15.hardCap, `汉字数=${extractH3Dialogue(promptUnder).chars} 预算=${b15.hardCap}`);

    // 真实 seg4 台词（177 汉字）→ 超上限
    const promptOver = `subject_definitions：x\nsummary：x\nretention_analysis：x\ndetailed_description：\n画外音\n<Subject 2> (S1) says:\n<d>[Chinese]${SEG4_DIALOGUE}</d>\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n`;
    const used = extractH3Dialogue(promptOver);
    check("②-3 job-f95990 seg4 真实台词 → 结构计数 177 字、超硬标准 50 字（判'需修正/升级'）",
      used.chars === 177 && used.chars > b15.hardCap, `汉字数=${used.chars} 预算=${b15.hardCap} 超出=${used.chars - b15.hardCap}`);

    // 用 qc:segment 真跑一遍：材料里注入结构计数，mock 据此升级
    async function seedQcJob(jobId, promptText) {
      await fs.mkdir(jobDir(jobId), { recursive: true });
      await writeText(jobId, "story.txt", "宗馨薇没命地往前跑。");
      await writeState(jobId, "segments.json", { segments: [{ index: 1, startUnit: 1, endUnit: 1, scene: "雾港下环西区市场", mode: "文戏", title: "初临", summary: "s", estSeconds: 15 }] });
      await writeState(jobId, "scenes.json", { scenes: [{ name: "雾港下环西区市场", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x", image: { id: "scene-x", file: "images/scene-雾港下环西区市场.png" } }] });
      await writeState(jobId, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], voiceOnly: false, image: { id: "role-宗馨薇", file: "uploads/宗馨薇.png" } }] });
      await writeState(jobId, "props.json", { props: [] });
      await writeText(jobId, "segments/1/prompt.h3.txt", promptText);
      await writeState(jobId, segmentRel(1, SEG.refs), canonicalRefsPayload(1, { scene: "雾港下环西区市场", refs: [{ name: "宗馨薇", type: "character", usage: "u" }] }));
    }
    const mUnder = captures.length;
    const jUnder = freshJob("vdialogue-under");
    await seedQcJob(jUnder, promptUnder);
    const qcUnder = await runQc({ role: "qc:segment", segment: 1 }, ctx(jUnder));
    const underUser = captures.slice(mUnder).filter((c) => c.system.includes("段产物的终检")).map((c) => c.user).join("\n");
    check("②-4 30 字以内走 qc:segment：材料给的是'在硬标准内'且未判需修正（status=pass）",
      qcUnder.status === "pass" && underUser.includes("在硬标准内") && underUser.includes("第 1 段台词") && !underUser.includes("超出硬标准"),
      `status=${qcUnder.status}；材料含'超出硬标准'=${underUser.includes("超出硬标准")}`);
    check("②-4b qc 日志带结构计数 dialogue（chars/overBudget）",
      qcUnder.ok === true && (await readLogEvents(jUnder)).some((e) => e.type === "qc" && e.phase === "done" && e.dialogue && e.dialogue.overBudget === false));

    const mOver = captures.length;
    const jOver = freshJob("vdialogue-over");
    await seedQcJob(jOver, promptOver);
    const qcOver = await runQc({ role: "qc:segment", segment: 1 }, ctx(jOver));
    const overUser = captures.slice(mOver).filter((c) => c.system.includes("段产物的终检")).map((c) => c.user).join("\n");
    check("②-5 真实 seg4 台词走 qc:segment：材料注入'第 1 段台词 177 字、超出硬标准 127 字、判需修正/升级'",
      overUser.includes("第 1 段台词 177 字") && overUser.includes("超出硬标准 144 字") && overUser.includes("判需修正"),
      `材料含'第 1 段台词 177 字'=${overUser.includes("第 1 段台词 177 字")}`);
    check("②-5b 质检据此判'需修正/升级'（status ≠ pass）", qcOver.status !== "pass" && qcOver.status === "escalated", `status=${qcOver.status}`);
    check("②-6 口径与提示词一致（enrich.txt / qc/segment.txt / segment.txt 都是软 30/硬 33，不再写死 2.4/3.4/51）",
      await (async () => {
        const rd = (rel) => fs.readFile(path.join(V2_ROOT, "prompts", rel), "utf8");
        const [en, qc, us, sg] = await Promise.all([rd("agents/enrich.txt"), rd("qc/segment.txt"), rd("usage_instructions.txt"), rd("agents/segment.cut.txt")]);
        const noStale = [en, qc, us, sg].every((t) => !t.includes("3.4 字/秒") && !t.includes("2.4 字/秒") && !t.includes("51 字"));
        return noStale && en.includes("以程序在【台词容量】里给出的数字为准") && en.includes("每秒 2 字") && en.includes("软 30 / 硬 33")
          && qc.includes("台词容量（程序已给出结构计数") && qc.includes("软目标") && qc.includes("硬标准")
          && us.includes("每秒 2 字") && sg.includes("软目标 30 字 / 硬标准 33 字");
      })());

    // ═══════════════ ③ 子 agent 工具轮上限：收窄 + 超限如实停 + 收尾硬要求 ═══════════════
    HR("③ 工具轮上限：工具集收窄到最小必要 + 默认 16 + 超限如实停（不静默空转）");
    check("③-1 工具集：读写＝enrich+qc:*；只读＝script/style/sound/dialogue；sound:patch/roles/segment 无工具",
      [...TOOL_CAPABLE_AGENTS].sort().join(",") === ["enrich", "qc:extract", "qc:segment", "qc:video", "qc:image", "qc:transitions"].sort().join(",")
      && [...READONLY_TOOL_AGENTS].sort().join(",") === ["dialogue", "script", "sound", "style"].sort().join(",")
      && !agentUsesTools("sound:patch") && !agentUsesTools("roles") && !agentUsesTools("segment")
      && agentUsesTools("enrich") && agentUsesTools("qc:segment") && agentUsesTools("script") && agentUsesTools("style") && agentUsesTools("dialogue") && agentUsesTools("sound")
      && agentCanWrite("script") === false && agentCanWrite("sound") === false && agentCanWrite("enrich") === true && agentCanWrite("qc:transitions") === true,
      `${[...TOOL_CAPABLE_AGENTS].join(",")} | 只读=${[...READONLY_TOOL_AGENTS].join(",")}`);
    check("③-2 工具轮数默认从 8 提到 16", AGENT_TOOL_ROUNDS_DEFAULT === 16, `默认=${AGENT_TOOL_ROUNDS_DEFAULT}`);
    check("③-3 工具协议写死'收尾硬要求'（用完工具必须只回最终 JSON、不得再调工具）",
      subAgentToolsDoc().includes("【怎么结束（硬要求）】") && subAgentToolsDoc().includes("不得") && subAgentToolsDoc().includes("再带 tool_calls"));
    check("③-3b 工具协议含只读 read_skill（渐进式加载的唯一入口）", subAgentToolsDoc("script").includes("read_skill"));

    // ③-4 mock 模型**连续调工具** → 到上限如实停（ok:false，写明上限，不静默空转）
    const jSpin = freshJob("vspin");
    await fs.mkdir(jobDir(jSpin), { recursive: true });
    await writeText(jSpin, "segments/1/prompt.h3.txt", "x");
    mode = "tool-forever";
    const spinCalled0 = llmCalls;
    const spin = await askAgent(jSpin, "enrich", {
      newFacts: ["【本轮任务】给最终 JSON。"], system: "段内细化 agent（test）", settings,
      round: 1, toolRunner: async () => ({ ok: true }), toolRoundsMax: 3,
    });
    check("③-4 连续调工具到上限 → **如实停**（ok:false、写明达到上限、toolLimitReached=true）",
      spin.ok === false && String(spin.error).includes("工具调用轮数达到上限 3 轮") && spin.session.toolLimitReached === true,
      `ok=${spin.ok} error=「${spin.error}」`);
    check("③-4b 不静默空转：工具循环确实有界（本轮 LLM 调用次数 = 上限 3，不是无限重试）", llmCalls - spinCalled0 === 3, `本轮调用=${llmCalls - spinCalled0}`);
    check("③-4c 超限事件如实进日志（session-turn.toolLimitReached）",
      (await readLogEvents(jSpin)).some((e) => e.type === "session-turn" && e.toolLimitReached === true));

    // ③-5 mock 模型调一次工具后收尾 → 最终结果照常拿到（有界循环里能落盘）
    const jDone = freshJob("vdone");
    await fs.mkdir(jobDir(jDone), { recursive: true });
    await writeText(jDone, "segments/1/prompt.h3.txt", "x");
    mode = "tool-then-final";
    const done = await askAgent(jDone, "enrich", {
      newFacts: ["【本轮任务】给最终 JSON。"], system: "段内细化 agent（test）", settings,
      round: 1, toolRunner: async () => ({ ok: true, text: "x" }), toolRoundsMax: 3,
    });
    check("③-5 调一次工具后收尾 → ok:true（拿到了最终结果，未撞上限）",
      done.ok === true && done.session.toolLimitReached === false && done.session.toolRounds === 1,
      `ok=${done.ok} toolRounds=${done.session.toolRounds} limit=${done.session.toolLimitReached}`);

    // ③-5b **不可用的工具调用**（非法 JSON 的 tool_calls 信封）**不许当成最终结果**。
    // 根因（job-c20777）：enrich 输出 {"tool_calls":[{"tool":"list_state":{}}]}——把"无参数"写法并进工具名 →
    //   非法 JSON → extractJson 抛错 → 旧代码静默当"最终结果" → 上层判"没有产出 H3 六段正文" →
    //   总控反复重发/查会话 → 空转，最后被一条 13.7 万字符事实撑爆上下文停下。
    const jBroken = freshJob("vbroken");
    await fs.mkdir(jobDir(jBroken), { recursive: true });
    mode = "broken-tool-call";
    const broken = await askAgent(jBroken, "enrich", {
      newFacts: ["【本轮任务】给最终 JSON。"], system: "段内细化 agent（test）", settings,
      round: 1, toolRunner: async () => ({ ok: true }), toolRoundsMax: 4,
    });
    const brokenText = String(broken.data?.text || "");
    check("③-5b 非法 tool_calls 信封不当成最终结果：当场纠正 → 下一轮拿到真正的最终 JSON",
      broken.ok === true && brokenText.includes("纠正后收尾") && !brokenText.includes("tool_calls"),
      `ok=${broken.ok} text=「${brokenText.slice(0, 80) || broken.error}」`);
    const brokenSession = await readSession(jBroken, "enrich");
    check("③-5b2 纠正提示**真的进了会话**（留痕，不是静默吞掉）",
      JSON.stringify(brokenSession.entries).includes("你上一轮输出的不是可用的工具调用"),
      `会话条数=${brokenSession.entries.length}`);
    check("③-5b3 这一轮如实进 toolCalls 日志（标注为「不可用的工具调用」）",
      (broken.session.toolCalls || []).some((c) => String(c.tool).includes("不可用的工具调用")),
      `toolCalls=${JSON.stringify((broken.session.toolCalls || []).map((c) => c.tool))}`);

    // ③-5c 一直输出不可用的工具调用 → 到上限**如实停**（依然不许静默当最终结果）
    const jBroken2 = freshJob("vbroken2");
    await fs.mkdir(jobDir(jBroken2), { recursive: true });
    mode = "broken-forever";
    const broken2 = await askAgent(jBroken2, "enrich", {
      newFacts: ["【本轮任务】给最终 JSON。"], system: "段内细化 agent（test）", settings,
      round: 1, toolRunner: async () => ({ ok: true }), toolRoundsMax: 3,
    });
    check("③-5c 反复输出不可用工具调用 → ok:false（写明撞上限 + 原因，不静默当结果）",
      broken2.ok === false && String(broken2.error).includes("工具调用轮数达到上限 3 轮") && String(broken2.error).includes("不可用的工具调用"),
      `ok=${broken2.ok} error=「${broken2.error}」`);
    check("③-5d 工具协议把「无参数写法」写死（少一次踩坑）",
      subAgentToolsDoc("enrich").includes("\"args\":{}") && subAgentToolsDoc("enrich").includes("非法 JSON"));
    mode = "final";

    // ③-6 收窄后：script 子 agent 走**程序落盘**、请求里带的是**只读**工具协议（不给 write_file）
    mode = "final";
    const jScript = freshJob("vscript");
    await fs.mkdir(jobDir(jScript), { recursive: true });
    await writeText(jScript, "story.txt", "宗馨薇没命地往前跑。");
    const { callAgent } = await import("../lib/tools.js");
    const mScript = captures.length;
    const resScript = await callAgent({ role: "script", task: "定稿剧本" }, ctx(jScript));
    const scriptSys = captures.slice(mScript).map((c) => c.system).join("\n");
    const scriptDisk = (await readState(jScript, "script.json")).data;
    check("③-6 script：请求 system 带**只读**工具协议（不含 write_file 那行）、产物由程序落盘",
      resScript.ok === true && Array.isArray(scriptDisk?.scenes)
      && scriptSys.includes("【系统工具（**只读**") && !scriptSys.includes("- write_file {path, content}"),
      `system含只读工具协议=${scriptSys.includes("【系统工具（**只读**")}；含 write_file 说明=${scriptSys.includes("- write_file {path, content}")}；script.json.scenes=${scriptDisk?.scenes?.length}`);
    // ③-6b 只读 agent 调 write_file → 被拒（无写权限；写权限仍按白名单，见 ④）
    const scriptWrite = await subAgentToolRunner({ jobId: jScript, round: 1 }, "script")({ tool: "write_file", args: { path: `data/${jScript}/script.json`, content: "{}" } });
    check("③-6b 只读 agent（script）调 write_file → 被拒（denied，产物由程序落盘）",
      scriptWrite.ok === false && scriptWrite.denied === true, JSON.stringify({ ok: scriptWrite.ok, error: scriptWrite.error }));

    // ═══════════════ ④ 写权限白名单（唯一实现 lib/writeScope.js） ═══════════════
    HR("④ 写权限白名单：合法产物可写 / 越权拒绝＋write-denied / 总控不许手写段产物");
    const jScope = freshJob("vscope");
    await fs.mkdir(jobDir(jScope), { recursive: true });
    // ④-1 合法：enrich 写它自己负责的 prompt.h3.txt
    const okWrite = await writeFileTool(
      { path: `data/${jScope}/segments/1/prompt.h3.txt`, content: "subject_definitions：x\n" },
      { jobId: jScope, round: 1, by: "subagent:enrich", agentScope: "enrich" });
    check("④-1 合法产物 → 可写（enrich 写 segments/1/prompt.h3.txt）",
      okWrite.ok === true && okWrite.created === true, JSON.stringify({ ok: okWrite.ok, path: okWrite.path }));
    // ④-2 越权：enrich 写 roles.json（不是它的产物）
    const badWrite = await writeFileTool(
      { path: `data/${jScope}/roles.json`, content: "[]" },
      { jobId: jScope, round: 1, by: "subagent:enrich", agentScope: "enrich" });
    check("④-2 越权路径 → 拒绝（enrich 不许写 roles.json）",
      badWrite.ok === false && badWrite.denied === true, JSON.stringify({ ok: badWrite.ok, error: badWrite.error }));
    const deniedEvt = (await readLogEvents(jScope)).find((e) => e.event === "write-denied" && e.agent === "enrich");
    check("④-2b 越权写入如实记日志（write-denied：含请求路径 path 与允许清单 allowed）",
      Boolean(deniedEvt) && deniedEvt.path === "roles.json" && Array.isArray(deniedEvt.allowed) && deniedEvt.allowed.length > 0,
      JSON.stringify(deniedEvt || null));
    check("④-2c 越权未落盘（roles.json 不存在）",
      !(await fs.access(stateFile(jScope, "roles.json")).then(() => true).catch(() => false)));
    // ④-3 总控写段产物 → 拒绝（真实事故：总控手写 refs.json 覆盖成裸数组）
    const condWrite = await writeFileTool(
      { path: `data/${jScope}/segments/1/refs.json`, content: JSON.stringify(twoRefs) },
      { jobId: jScope, round: 1, by: "conductor" });
    check("④-3 总控写段产物 → 拒绝（不许手写 segments/1/refs.json）",
      condWrite.ok === false && condWrite.denied === true, JSON.stringify({ ok: condWrite.ok, error: condWrite.error }));
    // ④-4 总控写非产物（任务簿记）仍允许（保持无进展熔断所需的产物写入可用）
    const bookkeeping = await writeFileTool(
      { path: `data/${jScope}/progress/turn-1.txt`, content: "第 1 轮\n" },
      { jobId: jScope, round: 1, by: "conductor" });
    check("④-4 总控写非产物（任务簿记 progress/*）→ 允许", bookkeeping.ok === true,
      JSON.stringify({ ok: bookkeeping.ok, error: bookkeeping.error }));
    check("④-5 白名单唯一一处实现（lib/writeScope.js 的 WRITE_SCOPES/decideWrite；agentTools 只调它）",
      await (async () => {
        const src = await fs.readFile(path.join(V2_ROOT, "lib", "writeScope.js"), "utf8");
        const tools = await fs.readFile(path.join(V2_ROOT, "lib", "agentTools.js"), "utf8");
        return src.includes("export const WRITE_SCOPES") && src.includes("export function decideWrite")
          && tools.includes('from "./writeScope.js"') && tools.includes('event: "write-denied"');
      })());

    // ═══════════════ ⑤ 乱码根因：read_file 不再把二进制当文本读 ═══════════════
    HR("⑤ 乱码根因：read_file 拒绝二进制（PNG/MP4），不把二进制当 UTF-8 文本回传");
    const jBin = freshJob("vbin");
    await fs.mkdir(jobDir(jBin), { recursive: true });
    // 造一份"像 PNG 的二进制"：前 8 字节是 PNG magic，含 NUL 字节（文本文件里不应有 NUL）
    const pngBytes = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.from([0x00, 0x00, 0x00, 0x0d]), Buffer.from("IHDR")]);
    const tailAbs = stateFile(jBin, segmentRel(1, SEG.tail));
    await fs.mkdir(path.dirname(tailAbs), { recursive: true });
    await fs.writeFile(tailAbs, pngBytes);
    const rBin = await readFileTool({ path: `data/${jBin}/segments/1/tail.png` }, { jobId: jBin, round: 1, by: "subagent:qc:video", agentScope: "qc:video" });
    check("⑤-1 读 PNG → 拒绝且不返回 text（binary:true，错误如实说明是二进制）",
      rBin.ok === false && rBin.binary === true && rBin.text === undefined && /二进制/.test(String(rBin.error)),
      JSON.stringify({ ok: rBin.ok, binary: rBin.binary, error: rBin.error }));
    const binEvt = (await readLogEvents(jBin)).find((e) => e.type === "agent-tool" && e.tool === "read_file" && e.binary === true);
    check("⑤-2 二进制读被拒如实进日志（agent-tool read_file binary:true）", Boolean(binEvt), JSON.stringify(binEvt || null));
    await writeText(jBin, segmentRel(1, SEG.prompt), "subject_definitions：x\n");
    const rText = await readFileTool({ path: `data/${jBin}/segments/1/prompt.h3.txt` }, { jobId: jBin, round: 1, by: "subagent:enrich", agentScope: "enrich" });
    check("⑤-3 文本文件照常可读（不受二进制拦截影响）", rText.ok === true && String(rText.text).includes("subject_definitions"), JSON.stringify({ ok: rText.ok }));
    check("⑤-4 无扩展名但内容是二进制（含 NUL）也拦（内容嗅探，非只看扩展名）",
      await (async () => {
        await fs.writeFile(stateFile(jBin, "blob.bin"), Buffer.from([0x41, 0x00, 0x42]));
        const r = await readFileTool({ path: `data/${jBin}/blob.bin` }, { jobId: jBin, round: 1, by: "subagent:enrich", agentScope: "enrich" });
        return r.ok === false && r.binary === true;
      })());

    console.log(`\n==================== 结果：${failures === 0 ? "全部通过" : failures + " 项失败"} ====================`);
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
