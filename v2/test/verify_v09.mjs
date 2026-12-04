// v0.9.0 验证（**全程 mock LLM + 零提交 ComfyUI**；抽帧用 ffmpeg 合成小视频）：
//   任务1 段结构变更：add/merge/split/delete 各一次 → 编号连续、目录与产物归属正确、不成立者标"需重出"；
//                      失败批次整批不动；同批重放幂等；有成本回给总控。
//   任务2 子 agent 工具：真跑一个子 agent（mock）→ 真的调用 read_file/write_file（贴日志与 diff）；
//                      越界写被拒；写前有备份；轮数超限如实停。
//   任务3 新环节：script/style/sound/dialogue/qc:video 各真跑一次（mock）→ 请求带上了该提示词与技能、
//                 产物落盘路径与结构；mode 缺标的升级文本；三份规范"索引一行 + 按需 read_skill"；技能合并对照。
import { useMockLlm } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { V2_ROOT, jobDir, stateFile, segmentRel, SEG, BACKUPS_DIR, segLabel } from "../lib/paths.js";
import { loadSettings, publicSettings } from "../lib/settings.js";
import { askAgent } from "../lib/agentSession.js";
import { subAgentToolRunner, subAgentToolsDoc } from "../lib/subAgentTools.js";
import { writeState, readState, readTextState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";
import { runEnrich, entryTransitionFact } from "../lib/enrich.js";
import { runQc } from "../lib/qc.js";
import { executeStructureOps, readRestructureLedger, setSegmentDuration } from "../lib/segmentRestructure.js";
import { markTransitionsStale } from "../lib/transitions.js";
import { SKILL_FILES, AGENT_SKILLS, skillIndexNotes, REGULATION_FILES } from "../lib/skills.js";
import { readSkillTool } from "../lib/agentTools.js";

const execFileP = promisify(execFile);
const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────── mock LLM（anthropic /v1/messages；按 system 路由）─────────
const captures = [];
let qcSegmentReply = () => ({ verdict: "pass", summary: "（mock）", fixes: [], escalations: [] });
let toolMode = null; // () => tool_calls 数组 | null（非空则本次回复是工具调用）
const AGENT_REPLIES = {
  script: () => ({ scenes: [{ location: "棚子", timeOfDay: "夜", intExt: "内", beats: [{ kind: "action", text: "△ 老周收摊。" }, { kind: "dialogue", speaker: "年轻女人", text: "借个火。", mode: "speech" }] }] }),
  style: () => ({ genre: "赛博朋克", tone: "青灰主调", palette: "湿沥青青灰/霓虹品红", lighting: "夜景单侧硬光", materials: "湿沥青/磨砂金属", eraTexture: "近未来工业老旧", cameraLanguage: "手持微晃为主", cameraMode: "free", characterStyling: "防水工装", locationMoods: [{ scene: "棚子", mood: "霓虹反光" }], atmosphereSuffix: "电影级颗粒质感，暗部偏青", negativeStyle: "禁止日系小清新" }),
  sound: () => ({ bindings: [{ speaker: "年轻女人", aliases: [] }], voiceDescriptions: { "年轻女人": "成年女性，嗓音沙哑压低，语速慢" } }),
  dialogue: () => ({ voices: [{ speaker: "年轻女人" }], segments: [{ index: 1, lines: [{ text: "借个火。", speaker: "年轻女人", mode: "speech", drop: false }] }], disputes: [] }),
  "qc:video": () => ({ ok: true, confident: true, issues: "", description: "", promptFeedback: "", anchors: [], keepMemory: null }),
};
let qcVideoReply = AGENT_REPLIES["qc:video"];

function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  return "";
}
function startMock() {
  const server = http.createServer((req, res) => {
    if (req.method !== "POST" || !/\/messages\/?$/.test(String(req.url || ""))) {
      res.writeHead(404); return res.end(JSON.stringify({ error: { message: "mock: 只支持 POST /v1/messages" } }));
    }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* */ }
      const system = String(body.system || "");
      const msgs = Array.isArray(body.messages) ? body.messages : [];
      const user = textOf(msgs[msgs.length - 1]?.content) || "";
      captures.push({ system, user, at: new Date().toISOString() });
      let content;
      if (system.includes("段产物的终检")) {
        const tc = toolMode ? toolMode() : null;
        content = JSON.stringify(tc ? { tool_calls: tc } : qcSegmentReply());
      } else if (system.includes("H3 视频过程检查员")) content = JSON.stringify(qcVideoReply());
      else if (system.includes("剧本整理员（Script Structurer）")) content = JSON.stringify(AGENT_REPLIES.script());
      else if (system.includes("美术总监（Art Director）")) content = JSON.stringify(AGENT_REPLIES.style());
      else if (system.includes("声音设计师（声线方向）")) content = JSON.stringify(AGENT_REPLIES.sound());
      else if (system.includes("台词归属校验员")) content = JSON.stringify(AGENT_REPLIES.dialogue());
      else if (system.includes("段内细化 agent")) content = JSON.stringify({ segment: 1, refImages: [], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
      else if (system.includes("子 agent 工具循环测试")) {
        const tc = toolMode ? toolMode() : null;
        content = JSON.stringify(tc ? { tool_calls: tc } : { verdict: "pass", summary: "（mock）工具循环结束", fixes: [], escalations: [] });
      }
      else content = JSON.stringify({ say: "（mock）", calls: [], done: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}
const EMPTY_SECTIONS = () => ({ subject_definitions: "（mock）主体", summary: "（mock）摘要", retention_analysis: "（mock）变化", detailed_description: "（mock）镜头", overall_soundscape: "（mock）环境音", non_diegetic_music: "无背景音乐" });

// ───────── 数据准备 ─────────
async function writeText(jobId, rel, text) { const f = stateFile(jobId, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, text, "utf8"); }
const PROMPT = "subject_definitions：x\nsummary：x\nretention_analysis：x\ndetailed_description：x\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n";
async function seedStructureJob(jobId) {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeText(jobId, "story.txt", "一二三四。五六七八。九十十一。十二十三。");
  await writeState(jobId, "segments.json", { segments: [
    { index: 1, startUnit: 1, endUnit: 4, scene: "A", mode: "文戏", title: "t1", summary: "s1", estSeconds: 12 },
    { index: 2, startUnit: 5, endUnit: 8, scene: "B", mode: "文戏", title: "t2", summary: "s2", estSeconds: 12 },
    { index: 3, startUnit: 9, endUnit: 12, scene: "C", mode: "文戏", title: "t3", summary: "s3", estSeconds: 12 },
    { index: 4, startUnit: 13, endUnit: 16, scene: "D", mode: "文戏", title: "t4", summary: "s4", estSeconds: 12 },
  ] });
  for (const n of [1, 2, 3, 4]) {
    await writeText(jobId, `segments/${n}/prompt.h3.txt`, PROMPT);
    await writeState(jobId, `segments/${n}/refs.json`, { segment: n, refs: [], missing: [], notes: "", issues: [], continuity: null });
  }
  await writeText(jobId, "segments/1/video.final.mp4", "video1"); // 段1 有成片（成本场景）
  await writeText(jobId, "segments/2/video.final.mp4", "video2"); // 段2 有成片
}

const ctxOf = (jobId, settings) => ({ jobId, settings, signal: null, round: 1 });
const marks = () => captures.length;
const capsOf = (sub, since = 0) => captures.slice(since).filter((c) => c.system.includes(sub));

async function main() {
  const base = await loadSettings({ force: true });
  const settings = JSON.parse(JSON.stringify(publicSettings(base)));
  settings.compute = { nodes: [] };
  settings.agent = { ...(settings.agent || {}), toolRounds: 4 };
  const mock = await startMock();
  useMockLlm(settings, `http://127.0.0.1:${mock.port}/v1`, { apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false });
  const created = [];

  try {
    // ═══════════ 任务1：段结构变更 ═══════════
    HR("任务1 段结构变更：ops + 自动重排 + 产物如实处置 + 原子/幂等/成本");
    const j1 = `v09-rs-${STAMP}`; created.push(j1);
    await seedStructureJob(j1);
    const A = [
      { op: "split", at: 1, keepFrom: 0, reason: "整段塞了两件事，拆开", contentSource: "enrich", parts: [
        { endUnit: 2, scene: "A", mode: "文戏", title: "p1", summary: "前半", estSeconds: 8 },
        { endUnit: 4, scene: "A", mode: "文戏", title: "p2", summary: "后半", estSeconds: 8 },
      ] },
      { op: "delete", index: 3, reason: "纯重复空段" },
      { op: "add", after: 4, reason: "补一段过渡", contentSource: "enrich", segment: { startUnit: 17, endUnit: 18, scene: "E", mode: "环境", title: "过渡", summary: "过渡空镜", estSeconds: 8 } },
    ];
    // 2026-11-26 口径：split 保留后续编号（12-1/12-2），其它 op 整表重排 —— 混在一批会被**结构上拒绝**。
    const mixed = await executeStructureOps(j1, { ops: A, confirmCost: true }, ctxOf(j1, settings));
    console.log("  混批返回:", JSON.stringify({ ok: mixed.ok, error: mixed.error }));
    check("任务1 split 与 add/delete 混批 → 结构上拒绝（要分两批）", mixed.ok === false && /不能与/.test(String(mixed.error)));
    const segsUnchanged = (await readState(j1, "segments.json")).data.segments;
    check("任务1 被拒后 state 不动", segsUnchanged.length === 4 && segsUnchanged[0].title === "t1");

    // 第 1 批：只拆段 1（keepFrom:0）→ 子编号 1-1/1-2，后续段号一律不动。
    const rA = await executeStructureOps(j1, { ops: [A[0]], confirmCost: true }, ctxOf(j1, settings));
    console.log("  拆段返回:", JSON.stringify({ ok: rA.ok, count: rA.count, stale: rA.stale, needsRerender: rA.needsRerender, backup: rA.backup }));
    check("任务1 只拆段整批执行成功（1 拆 2，共 5 段）", rA.ok === true && rA.applied === true && rA.count === 5);
    const segsA = (await readState(j1, "segments.json")).data.segments;
    check("任务1 拆段编号＝1-1/1-2/2/3/4（后续段号不动）",
      JSON.stringify(segsA.map((s) => segLabel(s.index))) === JSON.stringify(["1-1", "1-2", "2", "3", "4"]),
      JSON.stringify(segsA.map((s) => segLabel(s.index))));
    check("任务1 区间连续不重叠", JSON.stringify(segsA.map((s) => [s.startUnit, s.endUnit])) === JSON.stringify([[1, 2], [3, 4], [5, 8], [9, 12], [13, 16]]));
    const has = async (rel) => fs.access(stateFile(j1, rel)).then(() => true).catch(() => false);
    check("任务1 沿用段（split keepFrom）目录+成片保留在 segments/1.1", await has("segments/1.1/prompt.h3.txt") && await has("segments/1.1/video.final.mp4"));
    const invalid = await readState(j1, "segments/1.1/_invalid.json");
    check("任务1 沿用但对应不成立 → 如实标失效（_invalid.json）", invalid.ok && invalid.data.invalid === true);
    check("任务1 另一个子段是新段、无产物（需重出）",
      !(await has("segments/1.2/prompt.h3.txt"))
      && Array.isArray(rA.needsRerender) && rA.needsRerender.some((x) => segLabel(x.index) === "1-1") && rA.needsRerender.some((x) => segLabel(x.index) === "1-2"));
    const backupOk = Boolean(rA.backup) && await fs.access(path.join(BACKUPS_DIR, rA.backup, "segments.json")).then(() => true).catch(() => false);
    check("任务1 执行前备份存在（可回滚）", backupOk, rA.backup);

    const replay = await executeStructureOps(j1, { ops: [A[0]], confirmCost: true }, ctxOf(j1, settings));
    check("任务1 同批重放幂等（不重复执行）", replay.ok === true && replay.applied === false && replay.idempotent === true);

    // 第 2 批：delete + add（不带 split，允许同批）→ 整表重排 1..N。
    const rB = await executeStructureOps(j1, { ops: [A[1], A[2]], confirmCost: true }, ctxOf(j1, settings));
    console.log("  删+增返回:", JSON.stringify({ ok: rB.ok, count: rB.count, needsRerender: rB.needsRerender }));
    check("任务1 delete+add 整批执行成功（共 5 段）", rB.ok === true && rB.applied === true && rB.count === 5);
    const segsB = (await readState(j1, "segments.json")).data.segments;
    check("任务1 重排后编号连续 1..5", JSON.stringify(segsB.map((s) => Number(s.index))) === JSON.stringify([1, 2, 3, 4, 5]));
    check("任务1 重排后区间＝[1,2]/[3,4]/[5,8]/[13,16]/[17,18]",
      JSON.stringify(segsB.map((s) => [s.startUnit, s.endUnit])) === JSON.stringify([[1, 2], [3, 4], [5, 8], [13, 16], [17, 18]]),
      JSON.stringify(segsB.map((s) => [s.startUnit, s.endUnit])));
    check("任务1 新段无产物（需重出）", !(await has("segments/2/prompt.h3.txt")) && !(await has("segments/5/prompt.h3.txt")));

    const beforeFail = JSON.stringify((await readState(j1, "segments.json")).data.segments);
    const failed = await executeStructureOps(j1, { ops: [{ op: "delete", index: 99, reason: "x" }] }, ctxOf(j1, settings));
    const afterFail = JSON.stringify((await readState(j1, "segments.json")).data.segments);
    check("任务1 失败批次整批不动（形状非法即拒绝）", failed.ok === false && beforeFail === afterFail);

    // merge（相邻两段；含成片段 → 需成本）。批A 后：段2=3-4、段3=旧段2(5-8，有成片)。
    const mergeOps = [{ op: "merge", from: [2, 3], reason: "本是一件事，被切碎", contentSource: "enrich", segment: { scene: "B", mode: "文戏", title: "合并段", summary: "合并", estSeconds: 15 } }];
    const mc = await executeStructureOps(j1, { ops: mergeOps }, ctxOf(j1, settings));
    check("任务1 merge 涉及已出片 → 回总控裁决", mc.needsConductor === true && mc.applied === false);
    const mApplied = await executeStructureOps(j1, { ops: mergeOps, confirmCost: true }, ctxOf(j1, settings));
    const segsM = (await readState(j1, "segments.json")).data.segments;
    check("任务1 merge 确认后执行、编号仍连续", mApplied.applied === true && JSON.stringify(segsM.map((s) => s.index)) === JSON.stringify(segsM.map((_, i) => i + 1)));
    check("任务1 merge 合并区间正确（3–8）", segsM.some((s) => s.startUnit === 3 && s.endUnit === 8 && s.title === "合并段"));
    // 非相邻的段不许 merge（整批拒绝）
    const badMerge = await executeStructureOps(j1, { ops: [{ op: "merge", from: [1, 4], reason: "隔着别的段", contentSource: "enrich", segment: {} }], confirmCost: true }, ctxOf(j1, settings));
    check("任务1 非相邻段 merge → 整批拒绝（结构判据）", badMerge.ok === false && /必须相邻连续/.test(JSON.stringify(badMerge.issues)));

    // ═══════════ 任务1b：段结构变更 → 转场设计必须失效（2026-10-08）═══════════
    // 现场（job-0b8161）：02:35 出转场表 → 03:42 把段4 split 成两段（旧段5 起全部 +1）→ 转场表没动 →
    // 段5 拿到"本段入场：从巷弄走进市场口"这条过时事实，与它原文范围（只到"贴着墙根往外挪"）矛盾 →
    // qc:video 每轮判"进度越原文"、总控只能回炉 enrich、enrich 拿同一份过时事实再写一遍 → 7 轮死循环。
    HR("任务1b 结构变更后转场设计失效：程序标 stale + enrich 拒绝采用过时事实");
    const jTx = `v09-tx-${STAMP}`; created.push(jTx);
    await seedStructureJob(jTx);
    // split 之前生成的转场表（段1→2、2→3、3→4；场景 A/A/A/B，只有 3→4 是真换场）
    const txTable0 = { count: 3, boundaries: 3, transitions: [
      { index: 1, name: "A→A", fromSegment: 1, toSegment: 2, fromScene: "A", toScene: "A", technique: "直切", description: "d1", directing: "g1", bridgeNeed: "不需要" },
      { index: 2, name: "A→A", fromSegment: 2, toSegment: 3, fromScene: "A", toScene: "A", technique: "直切", description: "d2", directing: "g2", bridgeNeed: "不需要" },
      { index: 3, name: "A→B", fromSegment: 3, toSegment: 4, fromScene: "A", toScene: "B", technique: "光影过渡", description: "d3", directing: "g3", bridgeNeed: "需要", image: { id: "transition-A_B", file: "transitions/A_B.png" } },
    ] };
    await writeState(jTx, "transitions.json", txTable0);
    // 场景改成 A/A/A/B（与转场表一致），随后 split 段1 成两段 → 段号整体后移
    const segsTx = (await readState(jTx, "segments.json")).data.segments.map((s) => ({ ...s, scene: s.index === 4 ? "B" : "A" }));
    await writeState(jTx, "segments.json", { segments: segsTx });
    const beforeTxFact = entryTransitionFact({ txData: txTable0, segmentIndex: 4, seg: { index: 4, scene: "B" }, prevSeg: { index: 3, scene: "A" } });
    check("任务1b 基线：段边界与场景都对得上 → 采用该转场（含转场图可引用）",
      beforeTxFact.usable === true && beforeTxFact.text.includes("本段入场转场设计") && beforeTxFact.text.includes("transitions/A_B.png"));
    const splitOpsTx = [{ op: "split", at: 1, keepFrom: 0, reason: "测试用：拆第一段", contentSource: "enrich", parts: [
      { endUnit: 2, scene: "A", mode: "文戏", title: "p1", summary: "前半", estSeconds: 8 },
      { endUnit: 4, scene: "A", mode: "文戏", title: "p2", summary: "后半", estSeconds: 8 },
    ] }];
    const rsTx = await executeStructureOps(jTx, { ops: splitOpsTx, confirmCost: true }, ctxOf(jTx, settings));
    const txTableAfter = (await readState(jTx, "transitions.json")).data;
    check("任务1b 结构变更成功（1 拆 2 → 共 5 段）", rsTx.ok === true && rsTx.applied === true && rsTx.count === 5, `count=${rsTx.count}`);
    check("任务1b 返回值如实带 transitionsInvalidated", rsTx.transitionsInvalidated === true, String(rsTx.summary).slice(0, 120));
    check("任务1b 返回文案点名『必须重做转场』", /必须重新 call_agent\(role:"transitions"\)/.test(String(rsTx.summary)));
    check("任务1b transitions.json 被标 stale（含 staleAt / staleReason / 签名）",
      txTableAfter.stale === true && Boolean(txTableAfter.staleAt) && /段结构变更/.test(String(txTableAfter.staleReason)) && (txTableAfter.staleBySignatures || []).includes(rsTx.signature),
      JSON.stringify({ stale: txTableAfter.stale, sigs: txTableAfter.staleBySignatures }));
    check("任务1b 只加标记、不改条目内容（原来 3 条设计逐字还在）",
      Array.isArray(txTableAfter.transitions) && txTableAfter.transitions.length === 3 && txTableAfter.transitions[2].description === "d3");
    const ledgerTx = await readRestructureLedger(jTx);
    const lastBatchTx = (ledgerTx.batches || []).slice(-1)[0];
    check("任务1b 台账记下『转场已失效』（供总控 read_restructure 看到）",
      lastBatchTx?.summary?.transitions?.invalidated === true);
    // 段号整体后移后：旧 3→4「A→B」现在落到了新段4（scene A）——**段号恰好对上、场景对不上**，必须拒用
    const staleTxFact = entryTransitionFact({ txData: txTableAfter, segmentIndex: 4, seg: { index: 4, scene: "A" }, prevSeg: { index: 3, scene: "A" } });
    check("任务1b 过时条目被拒用（段号对上、场景对不上 → 不可用、且**不给**转场图）",
      staleTxFact.usable === false && staleTxFact.text.includes("不可用（已失效）") && !staleTxFact.text.includes("transitions/A_B.png") && !staleTxFact.text.includes("转场指导=g3"));
    check("任务1b 拒用时明确写『不要把下一段的场景/事件提前演』＋『需重做转场』＋『不要引用转场图』",
      staleTxFact.text.includes("不要把下一段") && staleTxFact.text.includes("需重做转场") && staleTxFact.text.includes("引用任何转场图"));
    // 复现 job-0b8161 的真实形态：段5(scene 巷弄) 上一段段4(scene 巷弄)，而表里 toSegment=5 那条写的是「4→5 巷弄→市场口」
    const realFormTx = { stale: true, staleReason: "段结构变更（split）", transitions: [
      { index: 4, name: "雾港下环西区巷弄→市场口", fromSegment: 4, toSegment: 5, fromScene: "雾港下环西区巷弄", toScene: "市场口", technique: "光影过渡", description: "d", directing: "g", bridgeNeed: "需要", image: { file: "transitions/巷弄_市场口.png" } },
    ] };
    const realTxFact = entryTransitionFact({ txData: realFormTx, segmentIndex: 5, seg: { index: 5, scene: "雾港下环西区巷弄" }, prevSeg: { index: 4, scene: "雾港下环西区巷弄" } });
    check("任务1b **job-0b8161 形态复现**：段5 不再拿到『本段要走进市场口』这条过时事实",
      realTxFact.usable === false && !/转场指导=g/.test(realTxFact.text) && !realTxFact.text.includes("可作参考图引用"));
    // 仍对得上的边界不受影响（新段3 的入场 2→3「A→A」）：采用、但如实带 stale 提示
    const okTxFact = entryTransitionFact({ txData: txTableAfter, segmentIndex: 3, seg: { index: 3, scene: "A" }, prevSeg: { index: 2, scene: "A" } });
    check("任务1b 仍对得上的边界照旧采用，并如实附『整套已标失效』提示",
      okTxFact.usable === true && okTxFact.text.includes("已被程序标为**失效**"));
    check("任务1b 没有 transitions.json 时**不动结构、如实 no-op**（不算失败）",
      (await markTransitionsStale(`v09-notx-${STAMP}`, { signature: "x" })).marked === false);

    // ═══════════ 任务1c：改段时长通道（2026-10-08）═══════════
    // 现场：段4 预算 45 字（15s×3）实装 74 字 → 三条路（挪段/拆段/改时长）里"改时长"以前没通道，
    // 总控只能发明"画外音不占口型"的豁免。这里补唯一通道：程序只改 estSeconds 与预算口径，不替内容想。
    HR("任务1c 改段时长通道：校验 + 预算重算 + 有成本不越权");
    const jDur = `v09-dur-${STAMP}`; created.push(jDur);
    await seedStructureJob(jDur); // 段1/2 有成片（video.final.mp4），段3/4 无；各 estSeconds=12（预算 36 字）
    const durCtx = ctxOf(jDur, settings);
    const dNoInt = await setSegmentDuration(jDur, { index: 3, seconds: 12.5, reason: "想延长", confirmCost: true }, durCtx);
    check("任务1c 非整数秒 → 拒（H3 单段硬规格要整数）", dNoInt.ok === false && /整数/.test(String(dNoInt.error)), String(dNoInt.error));
    const dTooLong = await setSegmentDuration(jDur, { index: 3, seconds: 20, reason: "想延长", confirmCost: true }, durCtx);
    const dTooShort = await setSegmentDuration(jDur, { index: 3, seconds: 3, reason: "想缩短", confirmCost: true }, durCtx);
    check("任务1c 越界（>15 / <4）→ 拒", dTooLong.ok === false && dTooShort.ok === false && /4~15/.test(String(dTooLong.error)));
    const dNoSeg = await setSegmentDuration(jDur, { index: 9, seconds: 10, reason: "x", confirmCost: true }, durCtx);
    check("任务1c 段号不存在 → 拒（贴出现有段数）", dNoSeg.ok === false && /没有第 9 段/.test(String(dNoSeg.error)), String(dNoSeg.error));
    const dNoReason = await setSegmentDuration(jDur, { index: 3, seconds: 10 }, durCtx);
    check("任务1c 缺 reason → 拒（程序不替你想为什么改）", dNoReason.ok === false && /必须写 reason/.test(String(dNoReason.error)));
    const dCostNoConfirm = await setSegmentDuration(jDur, { index: 1, seconds: 15, reason: "想延长" }, durCtx);
    check("任务1c 已有成片 + 未确认 → 不静默改、如实回 needsConductor（贴 GPU 成本）",
      dCostNoConfirm.ok === true && dCostNoConfirm.applied === false && dCostNoConfirm.needsConductor === true && /GPU 成本/.test(String(dCostNoConfirm.error)));
    const durStill12 = (await readState(jDur, "segments.json")).data.segments.find((s) => s.index === 1).estSeconds;
    check("任务1c 未确认时 segments.json 不动（段1 仍 12 秒）", durStill12 === 12, `estSeconds=${durStill12}`);
    const dFree = await setSegmentDuration(jDur, { index: 3, seconds: 8, reason: "本段原文量少，压到 8 秒更贴节奏" }, durCtx); // 段3 无成片 → 无需 confirmCost
    check("任务1c 无成片的段可直接改（不必 confirmCost）", dFree.ok === true && dFree.applied === true && dFree.from === 12 && dFree.to === 8);
    check("任务1c 预算按新时长重算（12→8 秒：24 → 16 字）", dFree.oldDialogueBudget === 24 && dFree.newDialogueBudget === 16, JSON.stringify({ old: dFree.oldDialogueBudget, next: dFree.newDialogueBudget }));
    const durSeg3 = (await readState(jDur, "segments.json")).data.segments.find((s) => s.index === 3).estSeconds;
    check("任务1c 新时长真的落到 segments.json", durSeg3 === 8, `estSeconds=${durSeg3}`);
    check("任务1c 返回文案点明『画外音同样计入』且给出三条路",
      /画外音同样计入/.test(String(dFree.summary)) && /挪段|拆段/.test(String(dFree.summary)));
    const dSame = await setSegmentDuration(jDur, { index: 3, seconds: 8, reason: "重复发" }, durCtx);
    check("任务1c 与现值相同 → no-op（applied:false，不算失败）", dSame.ok === true && dSame.applied === false);
    const dCostOk = await setSegmentDuration(jDur, { index: 1, seconds: 15, reason: "台词撑不住 12 秒，升到 15 秒（已知会作废成片）", confirmCost: true }, durCtx);
    check("任务1c 确认成本后 → 改成功（段1 12→15 秒，预算 24→30 字）",
      dCostOk.ok === true && dCostOk.applied === true && dCostOk.newDialogueBudget === 30);

    // ═══════════ 任务1d：剧本按场次分批产出 + 程序按 location 合并（2026-10-08）═══════════
    // 现场：剧本被要求"一次输出整章"（1.1万–1.4万字符）→ 实测 5 次全部少写最后一个根 `}`、JSON 解析失败；
    // 唯一成功那次只输出 368 字符（1 场）。故改为"一次只写 1–2 场"，程序按 location 合并（只合并 + 如实报缺）。
    HR("任务1d 剧本按场次分批：程序按 location 合并（不覆盖）+ 按上游场次清单排序 + 如实报缺");
    const jSc = `v09-script-${STAMP}`; created.push(jSc);
    await fs.mkdir(jobDir(jSc), { recursive: true });
    await writeText(jSc, "story.txt", "甲在棚子里。乙在市场。丙在巷口。");
    await writeState(jSc, "scenes.json", { scenes: [{ name: "棚子" }, { name: "市场" }, { name: "巷口" }] });
    const sceneBeat = (loc, who) => ({ scenes: [{ location: loc, timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: `△ ${who}走。` }] }] });
    const locsOf = async (job) => (((await readState(job, "script.json")).data?.scenes || []).map((s) => s.location));
    AGENT_REPLIES.script = () => sceneBeat("市场", "乙");
    const rS1 = await callAgent({ role: "script", task: "只写第 2 场：市场" }, ctxOf(jSc, settings));
    check("任务1d 第 1 批（只写「市场」）→ script.json 只落这一场", rS1.ok === true && JSON.stringify(await locsOf(jSc)) === JSON.stringify(["市场"]), JSON.stringify(await locsOf(jSc)));
    check("任务1d 回执如实报「上游清单还缺哪几场」", JSON.stringify(rS1.merge?.missingScenes) === JSON.stringify(["棚子", "巷口"]), JSON.stringify(rS1.merge?.missingScenes));
    check("任务1d 回执文案点明『是否算够由你判（程序不判合格）』", /由你判/.test(String(rS1.summary)) && /程序不判合格/.test(String(rS1.summary)));
    AGENT_REPLIES.script = () => sceneBeat("棚子", "甲");
    await callAgent({ role: "script", task: "只写第 1 场：棚子" }, ctxOf(jSc, settings));
    check("任务1d 第 2 批**合并不覆盖**（市场仍在）且按上游清单顺序排（棚子 → 市场）",
      JSON.stringify(await locsOf(jSc)) === JSON.stringify(["棚子", "市场"]), JSON.stringify(await locsOf(jSc)));
    AGENT_REPLIES.script = () => ({ scenes: [
      { location: "巷口", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "△ 丙走。" }] },
      { location: "屋顶", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "△ 镜头抬向屋顶。" }] },
    ] });
    const rS3 = await callAgent({ role: "script", task: "只写第 3 场：巷口" }, ctxOf(jSc, settings));
    check("任务1d 第 3 批后清单已齐（棚子/市场/巷口），缺失清空",
      JSON.stringify(await locsOf(jSc)) === JSON.stringify(["棚子", "市场", "巷口", "屋顶"]) && rS3.merge?.missingScenes?.length === 0,
      JSON.stringify({ locs: await locsOf(jSc), missing: rS3.merge?.missingScenes }));
    const mergeEv = (await fs.readFile(stateFile(jSc, "log.ndjson"), "utf8")).split("\n").filter(Boolean)
      .map((l) => { try { return JSON.parse(l); } catch { return null; } })
      .filter((e) => e && e.type === "call_agent" && e.phase === "merge");
    check("任务1d 每次合并都留痕（phase:merge，含本次写入的场次与合计场数）",
      mergeEv.length === 3 && mergeEv[2].total === 4, `事件数=${mergeEv.length}`);
    AGENT_REPLIES.script = () => ({ scenes: [{ location: "棚子", timeOfDay: "夜", intExt: "内", beats: [{ kind: "action", text: "△ 老周收摊。" }, { kind: "dialogue", speaker: "年轻女人", text: "借个火。", mode: "speech" }] }] });

    // ═══════════ 任务2：子 agent 工具 ═══════════
    HR("任务2 子 agent 工具循环：真的读写、越界拒绝、写前备份、轮数上限");
    const j2 = `v09-tool-${STAMP}`; created.push(j2);
    await seedStructureJob(j2);
    await fs.rm(stateFile(j2, "segments/1/video.final.mp4"), { force: true }).catch(() => {});
    await fs.rm(stateFile(j2, "segments/2/video.final.mp4"), { force: true }).catch(() => {});
    // 段质检 2026-10-27 起**不给自己翻文件**（材料已全给，避免把轮数吃光）——工具循环仍对 enrich 等环节生效，
    //   所以这里直接用同一套工具执行器 + askAgent 验证：真读写、越界拒绝、写前备份、轮数上限。
    await writeText(j2, "segments/1/prompt.h3.txt", "old-note");
    const toolCtx = ctxOf(j2, settings);
    const toolSys = "子 agent 工具循环测试\n\n" + subAgentToolsDoc("enrich");
    // 第一次回复：调 read_file + write_file；第二次：最终结论
    let toolStep = 0;
    toolMode = () => {
      toolStep += 1;
      if (toolStep === 1) return [
        { tool: "read_file", args: { path: "segments/1/prompt.h3.txt" } },
        { tool: "write_file", args: { path: "segments/1/prompt.h3.txt", content: "fixed-by-qc" } },
      ];
      return null;
    };
    const m2 = marks();
    const qcTool = await askAgent(j2, "test:tools", {
      newFacts: ["【测试】先读再改 segments/1/prompt.h3.txt。"], system: toolSys, settings, signal: null, round: 1,
      toolRunner: subAgentToolRunner(toolCtx, "enrich"), toolRoundsMax: 4,
    });
    toolMode = null;
    const log2 = (await fs.readFile(path.join(jobDir(j2), "log.ndjson"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l));
    const toolEvents = log2.filter((e) => e.type === "agent-tool");
    const wn = await fs.readFile(stateFile(j2, "segments/1/prompt.h3.txt"), "utf8");
    console.log("  工具事件:", JSON.stringify(toolEvents.map((e) => ({ tool: e.tool, ok: e.ok, by: e.by, backup: e.backup, diff: e.diff })), null, 1));
    check("任务2 子 agent 真的调用了 read_file", qcTool.ok === true && toolEvents.some((e) => e.tool === "read_file" && e.ok));
    check("任务2 子 agent 真的调用了 write_file 且内容落地", toolEvents.some((e) => e.tool === "write_file" && e.ok) && wn.includes("fixed-by-qc"));
    check("任务2 写前有备份（backup 指向 v2/backups/）", toolEvents.some((e) => e.tool === "write_file" && String(e.backup || "").startsWith("backups/")));
    check("任务2 diff 进日志（added/removed 行数）", toolEvents.some((e) => e.tool === "write_file" && e.diff && typeof e.diff.addedLines === "number"));
    check("任务2 留痕标明是子 agent 改的（by=subagent:enrich）", toolEvents.some((e) => String(e.by || "").includes("subagent")));
    check("任务2 本次请求 system 带工具协议", (capsOf("子 agent 工具循环测试", m2)[0]?.system || "").includes("tool_calls"));

    // 越界写被拒
    let step2 = 0;
    toolMode = () => { step2 += 1; return step2 === 1 ? [{ tool: "write_file", args: { path: "../../evil.txt", content: "x" } }] : null; };
    await askAgent(j2, "test:tools", {
      newFacts: ["【测试】越界写尝试。"], system: toolSys, settings, signal: null, round: 2,
      toolRunner: subAgentToolRunner(toolCtx, "enrich"), toolRoundsMax: 4,
    });
    toolMode = null;
    const toolEventsB = (await fs.readFile(path.join(jobDir(j2), "log.ndjson"), "utf8")).split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.type === "agent-tool" && e.tool === "write_file");
    const refused = toolEventsB.some((e) => e.ok === false && /越界|只允许/.test(String(e.error || "")));
    const evilExists = await fs.access(path.join(V2_ROOT, "evil.txt")).then(() => true).catch(() => false);
    check("任务2 越界写（../../）被拒并说明", refused && !evilExists);

    // 轮数上限：永远返回工具调用 → 如实停
    toolMode = () => [{ tool: "list_state", args: {} }];
    const limitRes = await askAgent(j2, "test:tools", {
      newFacts: ["【测试】只调工具、不要收尾。"], system: toolSys, settings, signal: null, round: 3,
      toolRunner: subAgentToolRunner(toolCtx, "enrich"), toolRoundsMax: 4,
    });
    toolMode = null;
    console.log("  轮数超限返回:", JSON.stringify({ ok: limitRes.ok, error: limitRes.error }));
    check("任务2 工具轮数超限 → 如实停（不静默）", limitRes.ok === false && /上限/.test(String(limitRes.error)));

    // ═══════════ 任务3：新环节 ═══════════
    HR("任务3 script/style/sound/dialogue：真跑一次，请求带上提示词+技能，产物落盘");
    const j3 = `v09-pipe-${STAMP}`; created.push(j3);
    await fs.mkdir(jobDir(j3), { recursive: true });
    await writeText(j3, "story.txt", "雨夜里，年轻女人进了老周的棚子。她说：借个火。");
    await writeState(j3, "segments.json", { segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "棚子", title: "t", summary: "s", estSeconds: 15 }] });
    await writeState(j3, "roles.json", { characters: [{ name: "年轻女人", aliases: [], appearanceAnchor: "x", wardrobe: "x", age: "", height: "", build: "x", voiceOnly: false, image: { id: "role-x", kind: "角色参考图", usage: "u", prompt: "p" } }] });
    await writeState(j3, "scenes.json", { scenes: [] }); await writeState(j3, "props.json", { props: [] });
    await writeText(j3, "segments/1/prompt.h3.txt", PROMPT);
    await writeState(j3, "segments/1/refs.json", { segment: 1, refs: [], missing: [], notes: "", issues: [], continuity: null });

    const m3 = marks();
    const scriptRes = await callAgent({ role: "script", task: "定稿剧本" }, ctxOf(j3, settings));
    const styleRes = await callAgent({ role: "style", task: "全片风格圣经" }, ctxOf(j3, settings));
    const soundRes = await callAgent({ role: "sound", task: "声线绑定" }, ctxOf(j3, settings));
    const dialogueRes = await callAgent({ role: "dialogue", task: "台词归属" }, ctxOf(j3, settings));
    const styleIn = await readState(j3, "style.json");
    check("任务3 script → script.json 落盘（scenes 数组）", scriptRes.ok && (await readState(j3, "script.json")).data.scenes.length === 1);
    check("任务3 style → style.json 落盘（对象产物，含 negativeStyle）", styleRes.ok && styleIn.data && typeof styleIn.data.negativeStyle === "string");
    check("任务3 sound → sound.json 落盘（bindings + voiceDescriptions）", soundRes.ok && (await readState(j3, "sound.json")).data.voiceDescriptions["年轻女人"]);
    check("任务3 dialogue → dialogue.json 落盘（segments/lines）", dialogueRes.ok && (await readState(j3, "dialogue.json")).data.segments.length === 1);
    for (const [sub, needle] of [["剧本整理员（Script Structurer）", "剧本整理员"], ["美术总监（Art Director）", "美术总监"], ["声音设计师", "声音设计师"]]) {
      const c = capsOf(sub, m3)[0] || { system: "" };
      check(`任务3 ${needle} 请求 system 带上该提示词 + 【技能索引】（技能正文改为按需 read_skill）`,
        c.system.includes(needle) && c.system.includes("技能索引") && !c.system.includes("【技能：skills/"));
    }
    // 台词归属**已改为程序建表**（2026-11-05：不再让模型重出整表，避免越段/漏句）：
    //   总控调它时直接拿到"按原文重建好的表"的回执，因此这里不该再有 LLM 请求。
    check("任务3 台词归属 已改为程序建表（derived=build_dialogue_table，不再请求模型）",
      dialogueRes.derived === "build_dialogue_table" && capsOf("台词归属校验员", m3).length === 0,
      `derived=${dialogueRes.derived || "(无)"} 请求数=${capsOf("台词归属校验员", m3).length}`);
    check("任务3 style 注入：角色表请求收到风格圣经事实", (await (async () => { const m = marks(); await callAgent({ role: "roles", task: "提取角色" }, ctxOf(j3, settings)); return (capsOf("选角指导", m)[0]?.user || "").includes("style.json"); })()));

    HR("任务3 mode 缺标：qc:segment 输入如实标「（分段未标）」并可就地修正 target:segment");
    const j4 = `v09-mode-${STAMP}`; created.push(j4);
    await seedStructureJob(j4);
    await fs.rm(stateFile(j4, "segments/1/video.final.mp4"), { force: true }).catch(() => {});
    await fs.rm(stateFile(j4, "segments/2/video.final.mp4"), { force: true }).catch(() => {});
    const segNo = (await readState(j4, "segments.json")).data.segments; segNo[0].mode = undefined;
    await writeState(j4, "segments.json", { segments: segNo });
    const m4 = marks();
    qcSegmentReply = () => ({ verdict: "fixed", summary: "本段是武戏却标成文戏", fixes: [{ target: "segment", field: "mode", problem: "武戏段没标武戏", value: "武戏" }], escalations: [] });
    const modeRes = await runQc({ role: "qc:segment", segment: 1 }, ctxOf(j4, settings));
    const modeAfter = (await readState(j4, "segments.json")).data.segments[0].mode;
    check("任务3 qc:segment 输入把缺标 mode 如实写成「分段未标」", (capsOf("段产物的终检", m4)[0]?.user || "").includes("（分段未标）"));
    check("任务3 qc:segment 能就地修正 mode（target:segment → segments.json）", modeRes.applied.some((a) => a.target === "segment") && modeAfter === "武戏");

    HR("任务3 qc:video：抽帧 + 帧级校验（合成小视频；需重出交总控，不自动重出）");
    const j5 = `v09-vid-${STAMP}`; created.push(j5);
    await fs.mkdir(jobDir(j5), { recursive: true });
    await writeText(j5, "story.txt", "她躲进箱子。追击者从巷口追过。");
    await writeState(j5, "segments.json", { segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "巷子", mode: "武戏", title: "躲", summary: "s", estSeconds: 10 }] });
    await writeState(j5, "roles.json", { characters: [] }); await writeState(j5, "scenes.json", { scenes: [] }); await writeState(j5, "props.json", { props: [] });
    await writeText(j5, "segments/1/prompt.h3.txt", PROMPT);
    await writeState(j5, "segments/1/refs.json", { segment: 1, refs: [], missing: [], notes: "", issues: [], continuity: null });
    let ffmpegOk = true;
    try {
      await execFileP("ffmpeg", ["-y", "-f", "lavfi", "-i", "testsrc=duration=3:size=320x240:rate=1", "-pix_fmt", "yuv420p", stateFile(j5, "segments/1/video.final.mp4")], { windowsHide: true });
    } catch (e) { ffmpegOk = false; console.log("  ⚠ ffmpeg 合成小视频失败：", String(e?.message || e)); }
    check("任务3 合成小视频成功（抽帧素材）", ffmpegOk);
    qcVideoReply = () => ({ ok: true, confident: true, issues: "", description: "正常", promptFeedback: "", anchors: [], keepMemory: null });
    const m5 = marks();
    const vidPass = await runQc({ role: "qc:video", segment: 1 }, ctxOf(j5, settings));
    const framesDir = await fs.readdir(stateFile(j5, "segments/1/frames")).catch(() => []);
    console.log("  过程帧:", framesDir.join(","), "| 结论:", JSON.stringify({ status: vidPass.status, videoOk: vidPass.videoOk, frames: vidPass.frames?.length }));
    check("任务3 qc:video 真的抽出了过程帧（ffmpeg）", framesDir.filter((n) => /^f_\d+\.png$/.test(n)).length >= 1);
    check("任务3 qc:video 通过（pass）且请求带该提示词+技能", vidPass.status === "pass" && (capsOf("H3 视频过程检查员", m5)[0]?.system || "").includes("H3 视频过程检查员"));
    qcVideoReply = () => ({ ok: false, confident: true, issues: "第 1 张（约 0 秒）已出现本段原文没有的动作", description: "", promptFeedback: "本段结尾必须停在原文结束时", anchors: [], keepMemory: null });
    const vidFail = await runQc({ role: "qc:video", segment: 1 }, ctxOf(j5, settings));
    const rerender = await readState(j5, "segments/1/rerender.json");
    console.log("  不合格结论:", JSON.stringify({ status: vidFail.status, needsRerender: vidFail.needsRerender, escalations: vidFail.escalations?.[0]?.needs }));
    check("任务3 qc:video 判不合格 → 标「需重出」并升总控（不自动重出）", vidFail.status === "escalated" && vidFail.needsRerender === true && vidFail.escalations?.[0]?.needs === "conductor" && rerender.data?.needed === true);

    HR("任务3 三份规范（usage_instructions / h3_shooting_rules / director_skill）：索引一行 + 按需 read_skill（不再全文进 system）");
    const j6 = `v09-dead-${STAMP}`; created.push(j6);
    await seedStructureJob(j6);
    for (const n of [1, 2, 3, 4]) await fs.rm(stateFile(j6, `segments/${n}/video.final.mp4`), { force: true }).catch(() => {});
    const m6 = marks();
    await runEnrich({ segment: 1 }, ctxOf(j6, settings));
    const enrichSys = capsOf("段内细化 agent", m6)[0]?.system || "";
    const idx9 = skillIndexNotes();
    for (const f of REGULATION_FILES) {
      const hit = (idx9.match(new RegExp(`\\| ${f.replace(/\./g, "\\.")} \\|`, "g")) || []).length;
      check(`任务3 规范 ${f} 在【技能索引】里有且只有一行`, hit === 1, `行数=${hit}`);
    }
    check("任务3 enrich system 含【技能索引】、**不再内联三份规范全文**（无 【硬约束：…】块）", enrichSys.includes("技能索引") && !enrichSys.includes("【硬约束："));
    const rdDir = await readSkillTool({ name: "director_skill.txt" }, ctxOf(j6, settings));
    check("任务3 三份规范可经 read_skill 逐字节读到（以 director_skill 为例）",
      rdDir.ok === true && rdDir.text === (await fs.readFile(path.join(V2_ROOT, "prompts", "director_skill.txt"), "utf8")));

    HR("任务3 精选吸收：10–14 技能文件在册并接线");
    for (const f of ["10-camera-terms.md", "11-script-craft.md", "12-art-design.md", "13-character-consistency.md", "14-prompt-debugging.md"]) {
      const bytes = (await fs.stat(path.join(V2_ROOT, "prompts", "skills", f)).catch(() => ({ size: 0 }))).size;
      check(`任务3 技能 ${f} 存在且非空`, bytes > 0, `${bytes} B`);
      check(`任务3 SKILL_FILES 收录 ${f}`, SKILL_FILES.includes(f));
    }
    check("任务3 新环节接线（style/dialogue 有技能映射）", Array.isArray(AGENT_SKILLS.style) && AGENT_SKILLS.style.length > 0 && Array.isArray(AGENT_SKILLS.dialogue) && AGENT_SKILLS.dialogue.length > 0);
  } finally {
    await new Promise((r) => mock.server.close(r));
    for (const j of created) await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});
  }

  HR(`结论：${failures === 0 ? "全部断言通过" : `有 ${failures} 条未通过`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((e) => { console.error("验证脚本异常：", e); process.exit(1); });
