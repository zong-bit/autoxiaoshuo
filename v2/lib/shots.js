// 段内镜头／运镜设计（design_shots）的**结构实现**：按段跑「多方案 → 互评 → 导演定稿」三段式。
//
// 术语（**务必用对，别混**）：这里的"分镜"＝**段内镜头设计**（段内运镜）；
//   **不是**「镜头参考图」（字段 `storyboard`，落 `segments/<n>/storyboard-<k>.png`）——两者不是一回事。
//
// 产物（任务目录相对路径，**逐字口径**）：
//   · segments/<n>/shots/cand-<k>.md         第 k 号候选的段内镜头方案（纯文本，k 从 1 起）
//   · segments/<n>/shots/cand-<k>.review.md  对第 k 号候选的互评（纯文本）
//   · segments/<n>/shots.md                  导演定稿的段内镜头方案（纯文本）
//   · segments/<n>/shots.decision.json       本环节台账（段号/候选数/定稿路径/候选与互评文件）
//
// 铁律：程序只做**结构**（顺序调用、材料搬运、落盘、台账、如实报错）——
//   ① 候选／互评／定稿的**内容一律归 agent**：程序**不解析**、**不改写**、**不判好坏**，逐字落盘；
//   ② 任一步失败（调用失败／子 agent 未产出）**一律如实返回失败**，不静默、不编内容；
//      已写出的候选文件**保留**（可回溯）。
//
// 与 enrich 的关系：本环节定了稿的 `shots.md` 会被 **enrich 当事实消费**（装配处见 enrich.buildEnrichFacts）：
//   有该文件 → enrich 把 `[Shot N]` 的镜数/机位/景别/运镜/切点**照它**编译 H3 六段（不另拆镜）；
//   没有 → enrich 按现有规则自己拆镜（本环节**不是必经**，缺了不报错）。
//
// 与"镜头参考图"（storyboard）的关系：本环节**只定段内镜头与运镜**，
//   镜头参考图仍由 enrich 产出 `storyboard.json`、由总控 `call_media` 逐张合成——两条路互不替代。
import fs from "node:fs/promises";
import path from "node:path";
import { PROMPTS_DIR, segmentRel, stateFile, parseSegIndex, isSegIndex } from "./paths.js";
import { writeState } from "./state.js";
import { askAgent } from "./agentSession.js";
import { logEvent, nowIso } from "./log.js";
import { agentSkillNotes } from "./skills.js";
import { buildEnrichFacts } from "./enrich.js";

// 三个环节的 agent id（**唯一口径**）：候选 / 互评 / 导演各一个独立会话。
const CAND_ID = "shots:cand";
const REVIEW_ID = "shots:review";
const DIRECTOR_ID = "shots:director";
const CAND_PROMPT = path.join(PROMPTS_DIR, "agents", "shots.cand.txt");
const REVIEW_PROMPT = path.join(PROMPTS_DIR, "agents", "shots.review.txt");
const DIRECTOR_PROMPT = path.join(PROMPTS_DIR, "agents", "shots.director.txt");

const clamp = (n, lo, hi) => Math.max(lo, Math.min(hi, n));

// 产物相对路径（唯一口径；逐字照规定的文件名）。
const candRel = (n, k) => segmentRel(n, `shots/cand-${k}.md`);
const reviewRel = (n, k) => segmentRel(n, `shots/cand-${k}.review.md`);
const shotsRel = (n) => segmentRel(n, "shots.md");
const decisionRel = (n) => segmentRel(n, "shots.decision.json");

// agent 的 system：提示词正文 + 该环节内联的技能正文（这三个环节**没有工具循环** → 技能内联，见 skills.js）。
function buildSystem(promptText, agentId) {
  return [promptText, agentSkillNotes(agentId)].filter(Boolean).join("\n\n");
}

// 落一份纯文本产物（程序只搬运，不改内容）。
async function writeText(jobId, rel, text) {
  const file = stateFile(jobId, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, String(text ?? ""), "utf8");
}

// 把一批候选文本拼成一段**事实**（逐份给出，附各自的落盘路径）。
function candidatesFact(n, texts) {
  return `【全部候选（逐份给出）】\n${texts.map((t, i) => `—— 候选 ${i + 1}（${candRel(n, i + 1)}）——\n${t}`).join("\n\n")}`;
}
// 把一批互评拼成一段事实（逐份给出）。
function reviewsFact(n, texts) {
  return `【全部互评（逐份给出）】\n${texts.map((t, i) => `—— 第 ${i + 1} 号候选的互评（${reviewRel(n, i + 1)}）——\n${t}`).join("\n\n")}`;
}

// 工具 design_shots 的**唯一实现**（由 tools.js 的 executeCall 分派）。
export async function runShotsDesign(args = {}, ctx) {
  const startedAt = Date.now();
  const segment = parseSegIndex(args.segment ?? args.index);
  if (!isSegIndex(segment)) {
    const error = `段内镜头设计需要 segment（段号，如 12 / 12-1）；实际 ${args.segment ?? args.index}`;
    await logEvent(ctx.jobId, { type: "shots", ok: false, error });
    return { ok: false, tool: "design_shots", error, note: "程序不代跑、不造结果" };
  }
  const candidates = clamp(Number(args.candidates) || Number(ctx.settings?.shots?.candidates) || 3, 2, 5);

  // 材料＝**本段的全套材料**（唯一装配处：enrich.buildEnrichFacts）——本环节直接复用它，不另拼一套。
  const mat = await buildEnrichFacts(ctx.jobId, segment, ctx.settings);
  if (!mat.ok) {
    await logEvent(ctx.jobId, { type: "shots", ok: false, segment, error: mat.error });
    return { ok: false, tool: "design_shots", segment, error: mat.error, note: "程序不代跑、不造结果" };
  }
  const baseFacts = mat.facts;

  // 三份提示词读一次（读不到＝结构依赖缺失，如实报错、不静默当空）。
  let candPrompt;
  let reviewPrompt;
  let directorPrompt;
  try {
    candPrompt = await fs.readFile(CAND_PROMPT, "utf8");
    reviewPrompt = await fs.readFile(REVIEW_PROMPT, "utf8");
    directorPrompt = await fs.readFile(DIRECTOR_PROMPT, "utf8");
  } catch (error) {
    const message = `镜头设计提示词读取失败：${String(error?.message || error)}`;
    await logEvent(ctx.jobId, { type: "shots", ok: false, segment, error: message });
    return { ok: false, tool: "design_shots", segment, error: message, note: "程序不代跑、不造结果" };
  }

  // (1) 候选：k=1..candidates **顺序执行**（别用 Promise.all——同一 agent 会话累积，顺序更稳）。
  const candTexts = [];
  for (let k = 1; k <= candidates; k += 1) {
    const facts = [...baseFacts,
      `【本轮任务】你是第 ${k} 号候选（段内运镜设计师）。只给**本段镜头方案的纯文本**（逐镜写全：机位/景别/焦段/运镜/切点/演什么/尾帧；不写 H3 六段、不写参考图清单、不写台词原文）。`];
    const out = await askAgent(ctx.jobId, CAND_ID, {
      newFacts: facts, system: buildSystem(candPrompt, CAND_ID),
      settings: ctx.settings, signal: ctx.signal, round: ctx.round,
    });
    if (!out.ok) {
      const error = `第 ${k} 号候选镜头方案生成失败：${out.error}`;
      await logEvent(ctx.jobId, { type: "shots", ok: false, phase: "candidates", segment, candidate: k, error, elapsedMs: Date.now() - startedAt });
      return { ok: false, tool: "design_shots", segment, candidates, error, note: "子 agent 未产出结果；已写出的候选文件保留，程序不代跑、不造结果" };
    }
    const text = String(out.data?.text ?? "");
    await writeText(ctx.jobId, candRel(segment, k), text);
    candTexts.push(text);
  }

  // (2) 互评：k=1..candidates 逐个（每个评审都**看到全部候选**）。
  const reviewTexts = [];
  for (let k = 1; k <= candidates; k += 1) {
    const facts = [...baseFacts, candidatesFact(segment, candTexts),
      `【本轮任务】你是第 ${k} 号候选的评审：对**全部候选**写一份互评（逐份说"哪一点更好、为什么"；并说清"若你定会采纳谁的哪些、怎么改"，具体到镜/机位/运镜/切点）。**不要重写整份方案**。只输出纯文本互评。`];
    const out = await askAgent(ctx.jobId, REVIEW_ID, {
      newFacts: facts, system: buildSystem(reviewPrompt, REVIEW_ID),
      settings: ctx.settings, signal: ctx.signal, round: ctx.round,
    });
    if (!out.ok) {
      const error = `第 ${k} 号候选的互评生成失败：${out.error}`;
      await logEvent(ctx.jobId, { type: "shots", ok: false, phase: "reviews", segment, candidate: k, error, elapsedMs: Date.now() - startedAt });
      return { ok: false, tool: "design_shots", segment, candidates, error, note: "子 agent 未产出结果；已写出的候选文件保留，程序不代跑、不造结果" };
    }
    const text = String(out.data?.text ?? "");
    await writeText(ctx.jobId, reviewRel(segment, k), text);
    reviewTexts.push(text);
  }

  // (3) 导演定稿：看完全部候选与互评 → 定一版（可综合多份）。**程序不解析、不改内容**，逐字落盘。
  const directorFacts = [...baseFacts, candidatesFact(segment, candTexts), reviewsFact(segment, reviewTexts),
    "【本轮任务】你是导演：看完全部候选与逐份点评，定一版**最终镜头方案**（可综合多份）。第一行写 `选用依据：…`，随后逐镜写全（机位/景别/焦段/运镜/切点/演什么/尾帧）。只输出方案正文（纯文本）。"];
  const dOut = await askAgent(ctx.jobId, DIRECTOR_ID, {
    newFacts: directorFacts, system: buildSystem(directorPrompt, DIRECTOR_ID),
    settings: ctx.settings, signal: ctx.signal, round: ctx.round,
  });
  if (!dOut.ok) {
    const error = `导演定稿生成失败：${dOut.error}`;
    await logEvent(ctx.jobId, { type: "shots", ok: false, phase: "director", segment, error, elapsedMs: Date.now() - startedAt });
    return { ok: false, tool: "design_shots", segment, candidates, error, note: "子 agent 未产出结果；已写出的候选/互评文件保留，程序不代跑、不造结果" };
  }
  const finalText = String(dOut.data?.text ?? "");
  await writeText(ctx.jobId, shotsRel(segment), finalText);

  // 台账（结构记录；不含任何内容判断）。
  const candidatesFiles = Array.from({ length: candidates }, (_, i) => candRel(segment, i + 1));
  const reviewFiles = Array.from({ length: candidates }, (_, i) => reviewRel(segment, i + 1));
  const decision = {
    segment,
    candidates,
    rounds: ["review"],
    chosenBy: DIRECTOR_ID,
    file: shotsRel(segment),
    at: nowIso(),
    candidatesFiles,
    reviewFiles,
  };
  await writeState(ctx.jobId, decisionRel(segment), decision);

  const files = [...candidatesFiles, ...reviewFiles, shotsRel(segment), decisionRel(segment)];
  const elapsedMs = Date.now() - startedAt;
  await logEvent(ctx.jobId, { type: "shots", phase: "done", round: ctx.round || 0, segment, candidates, files, elapsedMs });

  const summary = `第 ${segment} 段段内镜头设计已定稿：候选 ${candidates} 份、互评 ${candidates} 份，定稿 ${shotsRel(segment)}`;
  return { ok: true, tool: "design_shots", segment, candidates, chosenFile: shotsRel(segment), summary, files, startedAt, elapsedMs };
}
