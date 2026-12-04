// v0.9.12 验证：**段身份（segId）+ 台账自检 + 各落盘点护栏**（全程 mock LLM / mock ComfyUI / 隔离临时目录）。
// 对应任务书三条（事故背景见 lib/segmentIdentity.js 与 lib/segmentRestructure.js 头注）：
//   ① 段的稳定身份：旧数据无 segId 兼容；重组后保留段 id 不变、新段新 id；编号变了产物仍指向同段。
//   ③ 台账自洽校验：不自洽（段号集合/去向/含糊表述）→ validateLedger 拒绝 + executeStructureOps 拒绝落盘。
//   ④ 各落盘点护栏：enrich / qc / media 三处的"生成时区间 ≠ 写盘前区间"→ **拒绝落盘 + 如实报**。
import { useMockLlm } from "./_fixture.mjs";
import fs from "node:fs/promises";
import fsSync from "node:fs";
import path from "node:path";
import http from "node:http";
import { jobDir, stateFile, segmentRel, SEG, newSegId, isSegId, segLabel } from "../lib/paths.js";
import { loadSettings, publicSettings } from "../lib/settings.js";
import { writeState, readState, readTextState } from "../lib/state.js";
import {
  ensureSegmentIds, resolveSegmentIdentity, assignSegmentIds,
  guardSegmentWrite, readSegmentSnapshot,
} from "../lib/segmentIdentity.js";
import { executeStructureOps, validateLedger, readRestructureLedger } from "../lib/segmentRestructure.js";
import { runEnrich } from "../lib/enrich.js";
import { runQc } from "../lib/qc.js";
import { runVideo } from "../lib/media.js";

const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────── 数据准备 ─────────
async function writeText(jobId, rel, text) { const f = stateFile(jobId, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, text, "utf8"); }
async function readLogEvents(jobId) {
  const text = await fs.readFile(path.join(jobDir(jobId), "log.ndjson"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
const PROMPT = (marker) => `subject_definitions：${marker}\nsummary：线人${marker}给出线索\nretention_analysis：x\ndetailed_description：她压低声音说：<d>[Chinese] 别回头，跟我走。</d>\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n`;
async function seedSegments(jobId, segs) {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeText(jobId, "story.txt", "一二三四。五六七八。九十十一。十二十三。");
  await writeState(jobId, "segments.json", { segments: segs });
}
const segOf = (list, i) => list.find((s) => Number(s.index) === i);

// ───────── mock LLM（anthropic /v1/messages；按 system 路由；可在请求到达时注入"并发变更"）─────────
function startMockLl() {
  let onRequest = null;
  const server = http.createServer((req, res) => {
    if (req.method !== "POST") { res.writeHead(404); return res.end("{}"); }
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      let body = {};
      try { body = JSON.parse(Buffer.concat(chunks).toString("utf8")); } catch { /* */ }
      const system = String(body.system || "");
      if (onRequest) onRequest(system);
      let content;
      if (system.includes("段产物的终检")) {
        content = JSON.stringify({ verdict: "fixed", summary: "（mock）就地修正 summary", fixes: [{ target: "section", section: "summary", problem: "空", value: "（mock）改后摘要" }], escalations: [] });
      } else if (system.includes("段内细化 agent")) {
        content = JSON.stringify({
          segment: 1, refImages: [], missing: [], notes: "",
          sections: { subject_definitions: "（mock）主体", summary: "（mock）摘要", retention_analysis: "（mock）变化", detailed_description: "（mock）镜头 <d>[Chinese] 别回头，跟我走。</d>", overall_soundscape: "（mock）环境音", non_diegetic_music: "无背景音乐" },
        });
      } else {
        content = JSON.stringify({ ok: true });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, setHook: (fn) => { onRequest = fn; } })));
}

// ───────── mock ComfyUI（零提交真实节点；完成时可注入"并发变更"）─────────
function startMockComfy() {
  const scen = { promptSeq: 0, promptId: "", completeAtCount: 1, onComplete: null };
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    const p = u.pathname;
    const json = (code, b) => { res.writeHead(code, { "Content-Type": "application/json" }); res.end(JSON.stringify(b)); };
    if (p === "/system_stats") return json(200, { system: { os: "mock" }, devices: [] });
    if (p === "/prompt" && req.method === "POST") { scen.promptId = `mock-${++scen.promptSeq}`; scen.queueRequests = 0; return json(200, { prompt_id: scen.promptId }); }
    if ((p === "/queue" || p === "/interrupt") && req.method === "POST") { res.writeHead(200); return res.end("{}"); }
    if (p === "/queue") { scen.queueRequests = (scen.queueRequests || 0) + 1; return json(200, { queue_running: [], queue_pending: [] }); }
    if (p.startsWith("/history/")) {
      const id = decodeURIComponent(p.slice("/history/".length));
      if (id === scen.promptId && scen.queueRequests >= scen.completeAtCount) {
        if (scen.onComplete) scen.onComplete();
        return json(200, { [id]: { status: { completed: true, status_str: "success", messages: [] }, outputs: { "48": { videos: [{ filename: "mock.mp4", subfolder: "", type: "output" }] } } } });
      }
      return json(200, {});
    }
    if (p === "/view") { res.writeHead(200, { "Content-Type": "video/mp4" }); return res.end(Buffer.alloc(64, 7)); }
    if (p === "/upload/image") return json(200, { name: "mock.png", subfolder: "", type: "input" });
    return json(404, { error: `mock: no route ${p}` });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port, scen })));
}

async function main() {
  const base = await loadSettings({ force: true });
  // 本测试验证成片前结构护栏；预演护栏是另一条独立规则，这里显式关掉（不测它）。
  base.previs = { ...(base.previs || {}), requireVideoForVideo: false };
  const settings = JSON.parse(JSON.stringify(publicSettings(base)));
  const llm = await startMockLl();
  useMockLlm(settings, `http://127.0.0.1:${llm.port}/v1`, { apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false });
  const comfy = await startMockComfy();
  settings.compute = { nodes: [{ id: "mock", name: "mock节点", baseUrl: `http://127.0.0.1:${comfy.port}`, roles: ["draft", "final", "image"], enabled: true, maxConcurrency: 1 }] };
  const ctx = (jobId) => ({ jobId, settings, signal: null, round: 1 });
  const created = [];

  try {
    // ═══════════ ① 稳定身份：旧数据兼容 + 补写 + 分配规则 ═══════════
    HR("① 段的稳定身份：旧数据（无 segId）兼容 + 就地补写（如实记录） + 分配规则");
    const jId = `v0912-id-${STAMP}`; created.push(jId);
    await seedSegments(jId, [{ index: 1, startUnit: 1, endUnit: 4, scene: "A", estSeconds: 12 }, { index: 2, startUnit: 5, endUnit: 8, scene: "B", estSeconds: 12 }]);
    const legacy = await resolveSegmentIdentity(jId, 1);
    check("① 旧数据无 segId：按编号当身份用（legacy=true）、不崩",
      legacy.ok === true && legacy.legacy === true && legacy.segId === "1", JSON.stringify({ segId: legacy.segId, legacy: legacy.legacy }));
    check("① 旧数据守卫：无 segId 时按区间比对仍生效（不因缺身份就崩）",
      (await guardSegmentWrite({ jobId: jId, index: 1, expected: { startUnit: 1, endUnit: 4 }, logType: "test" })).ok === true);
    const ens = await ensureSegmentIds(jId, { at: "test" });
    const afterList = (await readState(jId, "segments.json")).data.segments;
    check("① ensureSegmentIds 就地为旧段补写稳定 id 并落盘（两段都有 seg- 前缀）",
      ens.ok === true && ens.changed === true && ens.assigned.length === 2
      && afterList.every((s) => isSegId(s.segId)), JSON.stringify(afterList.map((s) => s.segId)));
    const backfillEvt = (await readLogEvents(jId)).find((e) => e.type === "segment-identity" && e.phase === "backfill");
    check("① 补写**如实记录**（日志 type=segment-identity/phase=backfill，带 assigned）",
      Boolean(backfillEvt) && Array.isArray(backfillEvt.assigned) && backfillEvt.assigned.length === 2, JSON.stringify(backfillEvt?.assigned || null));
    check("① 补写不改编号与区间", JSON.stringify(afterList.map((s) => [s.index, s.startUnit, s.endUnit])) === JSON.stringify([[1, 1, 4], [2, 5, 8]]));
    const again = await ensureSegmentIds(jId);
    check("① 已有 segId 时幂等（不重复分配、不再落盘）", again.changed === false && again.assigned.length === 0);
    // 分配规则：区间相同 → 沿用旧 id；区间变了 → 新 id；显式带 id → 沿用
    const prev = [{ index: 1, segId: newSegId(), startUnit: 1, endUnit: 4 }, { index: 2, segId: newSegId(), startUnit: 5, endUnit: 8 }];
    const assigned = assignSegmentIds(prev, [{ index: 1, startUnit: 1, endUnit: 4 }, { index: 2, startUnit: 9, endUnit: 12 }, { index: 3, segId: "seg-keepme", startUnit: 20, endUnit: 22 }]);
    check("① 分配规则：区间相同沿用旧 id；区间变了发新 id；自带 id 沿用",
      assigned[0].segId === prev[0].segId && isSegId(assigned[1].segId) && assigned[1].segId !== prev[1].segId && assigned[2].segId === "seg-keepme");

    // ═══════════ ② 重组：保留段 segId 不变、编号变了产物仍指向同段 ═══════════
    HR("② 重组后 segId 不变：编号位移、保留段产物仍指向同段（成片/提示词目录跟着段走）");
    const jRs = `v0912-rs-${STAMP}`; created.push(jRs);
    const ids = [newSegId(), newSegId(), newSegId(), newSegId()];
    await seedSegments(jRs, [
      { index: 1, segId: ids[0], startUnit: 1, endUnit: 4, scene: "A", mode: "文戏", title: "t1", summary: "s1", estSeconds: 12 },
      { index: 2, segId: ids[1], startUnit: 5, endUnit: 8, scene: "B", mode: "文戏", title: "t2", summary: "s2", estSeconds: 12 },
      { index: 3, segId: ids[2], startUnit: 9, endUnit: 12, scene: "C", mode: "文戏", title: "t3", summary: "s3", estSeconds: 12 },
      { index: 4, segId: ids[3], startUnit: 13, endUnit: 16, scene: "D", mode: "文戏", title: "t4", summary: "s4", estSeconds: 12 },
    ]);
    for (const [n, marker] of [[1, "S1"], [2, "S2"], [3, "S3"], [4, "S4"]]) {
      await writeText(jRs, `segments/${n}/prompt.h3.txt`, PROMPT(marker));
      await writeText(jRs, `segments/${n}/video.final.mp4`, `video-of-${marker}`);
      await writeState(jRs, `segments/${n}/refs.json`, { segment: n, refs: [], missing: [], notes: "", issues: [], continuity: null });
    }
    // 把段1 拆成两段（无 keepFrom）→ 子段编号 1-1/1-2，后续段号一律不动（2026-11-26 口径）。
    const rs = await executeStructureOps(jRs, { ops: [{ op: "split", at: 1, reason: "整段塞了两件事，拆开", contentSource: "enrich", parts: [{ endUnit: 2, scene: "A", mode: "文戏", title: "p1", summary: "前半", estSeconds: 8 }, { endUnit: 4, scene: "A", mode: "文戏", title: "p2", summary: "后半", estSeconds: 8 }] }], confirmCost: true }, ctx(jRs));
    const segsRs = (await readState(jRs, "segments.json")).data.segments;
    console.log("  重组后 fromTo:", JSON.stringify(rs.fromTo), "| 段2 身份:", JSON.stringify({ segId: segOf(segsRs, 2)?.segId, range: [segOf(segsRs, 2)?.startUnit, segOf(segsRs, 2)?.endUnit] }));
    check("② 重组成功、编号＝1-1/1-2/2/3/4（后续段号不动）",
      rs.ok === true && rs.applied === true && JSON.stringify(segsRs.map((s) => segLabel(s.index))) === JSON.stringify(["1-1", "1-2", "2", "3", "4"]),
      JSON.stringify(segsRs.map((s) => segLabel(s.index))));
    check("② 旧段2（5–8）仍是段2：**segId 原样不变**", segOf(segsRs, 2).segId === ids[1] && segOf(segsRs, 2).startUnit === 5 && segOf(segsRs, 2).endUnit === 8);
    check("② 旧段3/4 仍是段3/4：segId 仍各自不变", segOf(segsRs, 3).segId === ids[2] && segOf(segsRs, 4).segId === ids[3]);
    check("② 拆分出的子段 1-1/1-2 拿到**新** id（不与旧段1 的 id 相同）",
      segOf(segsRs, 1.1).segId !== ids[0] && segOf(segsRs, 1.2).segId !== ids[0] && isSegId(segOf(segsRs, 1.1).segId) && isSegId(segOf(segsRs, 1.2).segId));
    const movedPrompt = await readTextState(jRs, segmentRel(2, SEG.prompt));
    check("② 后续段号没变：段2 目录里仍是**旧段2 的提示词**（跟着 segId 走）",
      movedPrompt.ok && movedPrompt.text.includes("S2"));
    check("② 段2 的成片也在（旧段2 的成片）", (await readTextState(jRs, segmentRel(2, SEG.video))).text === "video-of-S2");
    const ledRs = await readRestructureLedger(jRs);
    check("② 台账写下来了且自检通过（最后一批 summary.stale 指向 _stale/1）",
      (ledRs.batches || []).length >= 1 && (ledRs.batches.slice(-1)[0].summary.stale || []).some((s) => s.oldIndex === 1 && String(s.to).includes("_stale/1")));

    // ═══════════ ④ 台账自洽校验：不自洽就拒绝 ═══════════
    HR("④ 台账自洽校验（validateLedger）：段号集合/去向/含糊表述任一不自洽 → 拒绝");
    const before = [1, 2, 3, 4]; const after = [1, 2, 3];
    const good = validateLedger({ summary: { fromTo: ["1→1", "3→2", "4→3"], newSegments: [{ index: 1 }], stale: [{ oldIndex: 2, to: "segments/_stale/2" }], needsRerender: [{ index: 1, reason: "拆分（旧段 2 的第 1/2 份）：原段产物对应关系不再成立" }], ops: [] }, beforeIndexes: before, afterIndexes: after, existingDirs: before });
    check("④ 自洽台账 → ok:true", good.ok === true, JSON.stringify(good.issues));
    const badFrom = validateLedger({ summary: { fromTo: ["9→1"], newSegments: [], stale: [], needsRerender: [], ops: [] }, beforeIndexes: before, afterIndexes: after, existingDirs: before });
    check("④ fromTo 的旧段号不在变更前集合 → 拒绝（写明哪项对不上）", badFrom.ok === false && badFrom.issues.some((i) => i.at === "fromTo"), JSON.stringify(badFrom.issues));
    const badNew = validateLedger({ summary: { fromTo: [], newSegments: [{ index: 9 }], stale: [], needsRerender: [], ops: [] }, beforeIndexes: before, afterIndexes: after, existingDirs: [] });
    check("④ newSegments 段号不在变更后集合 → 拒绝", badNew.ok === false && badNew.issues.some((i) => i.at === "newSegments"), JSON.stringify(badNew.issues));
    const badStale = validateLedger({ summary: { fromTo: ["1→1"], newSegments: [], stale: [{ oldIndex: 7, to: "segments/_stale/7" }], needsRerender: [], ops: [] }, beforeIndexes: before, afterIndexes: after, existingDirs: before });
    check("④ stale.oldIndex 不在变更前集合 → 拒绝", badStale.ok === false && badStale.issues.some((i) => i.at === "stale"), JSON.stringify(badStale.issues));
    const badCover = validateLedger({ summary: { fromTo: ["1→1", "3→2", "4→3"], newSegments: [], stale: [], needsRerender: [], ops: [] }, beforeIndexes: before, afterIndexes: after, existingDirs: before });
    check("④ 有产物目录的旧段2 既没保留也没标失效 → 拒绝（凭空消失）", badCover.ok === false && badCover.issues.some((i) => i.at === "coverage"), JSON.stringify(badCover.issues));
    const badVague = validateLedger({ summary: { fromTo: ["1→1"], newSegments: [], stale: [], needsRerender: [{ index: 1, reason: "拆分（旧段 5 → 新段 1/2）" }], ops: [] }, beforeIndexes: before, afterIndexes: after, existingDirs: [] });
    check("④ reason 用了含糊的「新段 N」→ 拒绝（应写「第 i/k 份」）", badVague.ok === false && badVague.issues.some((i) => i.at === "needsRerender"), JSON.stringify(badVague.issues));
    const badNoTo = validateLedger({ summary: { fromTo: [], newSegments: [], stale: [{ oldIndex: 2 }], needsRerender: [], ops: [] }, beforeIndexes: before, afterIndexes: after, existingDirs: [] });
    check("④ stale 缺去向 to → 拒绝", badNoTo.ok === false && badNoTo.issues.some((i) => i.error.includes("去向")), JSON.stringify(badNoTo.issues));
    // 真实重组路径的台账也过了自检（上面 ② 已确认）；再看一遍 **split 的 reason 不含"新段 N"**。
    const splitReason = (await readRestructureLedger(jRs)).batches.slice(-1)[0].summary.needsRerender.map((r) => r.reason).join(" | ");
    check("④ 程序生成的拆分 reason 写「第 i/k 份」、不含「新段 N」", /第 1\/2 份|第 2\/2 份/.test(splitReason) && !/新段\s*\d+/.test(splitReason), splitReason);
    // ④ 集成：旧段**没有产物目录**（还没 enrich）也能重组，台账把它如实记进 removed（不许无声消失）。
    const jRm = `v0912-rm-${STAMP}`; created.push(jRm);
    await seedSegments(jRm, [
      { index: 1, segId: newSegId(), startUnit: 1, endUnit: 4, scene: "A", mode: "文戏", estSeconds: 12 },
      { index: 2, segId: newSegId(), startUnit: 5, endUnit: 8, scene: "B", mode: "文戏", estSeconds: 12 },
      { index: 3, segId: newSegId(), startUnit: 9, endUnit: 12, scene: "C", mode: "文戏", estSeconds: 12 },
    ]);
    for (const n of [1, 3]) await writeText(jRm, `segments/${n}/prompt.h3.txt`, PROMPT(`R${n}`)); // 段2 故意不建目录
    const rmRes = await executeStructureOps(jRm, { ops: [{ op: "delete", index: 2, reason: "纯重复空段" }] }, ctx(jRm));
    const rmSum = (await readRestructureLedger(jRm)).batches.slice(-1)[0].summary;
    check("④ 集成：删掉「没目录」的旧段2 → 台账自检通过、执行成功（removed 如实记它）",
      rmRes.ok === true && (rmSum.removed || []).some((r) => r.oldIndex === 2),
      JSON.stringify({ fromTo: rmSum.fromTo, stale: rmSum.stale, removed: rmSum.removed }));

    // ═══════════ ⑤ 各落盘点护栏：生成时区间 ≠ 写盘前区间 → 拒绝落盘 ═══════════
    HR("⑤ 落盘护栏（enrich / qc / media）：段区间在「生成中」被改 → **拒绝落盘 + 如实报（from/to 都记）**");
    // ⑤-A enrich：mock 在 enrich 请求到达时**改掉段区间**（模拟并发重组）→ 护栏拒绝写 prompt.h3.txt。
    const jEg = `v0912-eg-${STAMP}`; created.push(jEg);
    await seedSegments(jEg, [{ index: 1, startUnit: 1, endUnit: 4, scene: "A", mode: "文戏", segId: newSegId(), estSeconds: 12 }]);
    await writeState(jEg, "roles.json", { characters: [] }); await writeState(jEg, "scenes.json", { scenes: [] }); await writeState(jEg, "props.json", { props: [] });
    llm.setHook((system) => {
      if (!system.includes("段内细化 agent")) return;
      const cur = JSON.parse(fsSync.readFileSync(stateFile(jEg, "segments.json"), "utf8"));
      cur.segments[0].startUnit = 5; cur.segments[0].endUnit = 8; // 生成期间该段区间被改（＝别段/新段）
      fsSync.writeFileSync(stateFile(jEg, "segments.json"), JSON.stringify(cur));
    });
    const egRes = await runEnrich({ segment: 1 }, ctx(jEg));
    llm.setHook(null);
    const egPrompt = await readTextAsyncSafe(jEg, segmentRel(1, SEG.prompt));
    console.log("  enrich 护栏返回:", JSON.stringify({ ok: egRes.ok, error: String(egRes.error || "").slice(0, 120) }));
    check("⑤ enrich：区间变了 → 拒绝落盘（ok:false + 落盘护栏）", egRes.ok === false && /落盘护栏/.test(String(egRes.error)));
    check("⑤ enrich：产物**确实没写**（prompt.h3.txt 不存在）", egPrompt === null);
    const egGuardEvt = (await readLogEvents(jEg)).find((e) => e.type === "enrich" && e.phase === "guard");
    check("⑤ enrich：如实记日志（from/to 区间都记 + 真实时间戳没被冲掉）",
      Boolean(egGuardEvt) && egGuardEvt.from?.startUnit === 1 && egGuardEvt.from?.endUnit === 4 && egGuardEvt.to?.startUnit === 5 && egGuardEvt.to?.endUnit === 8
      && /^\d{4}-\d{2}-\d{2}T/.test(String(egGuardEvt.at || "")), JSON.stringify(egGuardEvt));

    // ⑤-B qc：mock 在质检请求到达时改掉段区间 → 就地修正被护栏拒绝（不写回 prompt.h3.txt）。
    const jQg = `v0912-qg-${STAMP}`; created.push(jQg);
    await seedSegments(jQg, [{ index: 1, startUnit: 1, endUnit: 4, scene: "A", mode: "文戏", segId: newSegId(), estSeconds: 12 }]);
    await writeState(jQg, "roles.json", { characters: [] }); await writeState(jQg, "scenes.json", { scenes: [] }); await writeState(jQg, "props.json", { props: [] });
    await writeText(jQg, segmentRel(1, SEG.prompt), PROMPT("QG"));
    await writeState(jQg, segmentRel(1, SEG.refs), { segment: 1, scene: "A", refs: [], missing: [], notes: "", issues: [], continuity: null });
    llm.setHook((system) => {
      if (!system.includes("段产物的终检")) return;
      const cur = JSON.parse(fsSync.readFileSync(stateFile(jQg, "segments.json"), "utf8"));
      cur.segments[0].startUnit = 5; cur.segments[0].endUnit = 8;
      fsSync.writeFileSync(stateFile(jQg, "segments.json"), JSON.stringify(cur));
    });
    const qgRes = await runQc({ role: "qc:segment", segment: 1 }, ctx(jQg));
    llm.setHook(null);
    const qgPrompt = await readTextAsyncSafe(jQg, segmentRel(1, SEG.prompt));
    console.log("  qc 护栏返回:", JSON.stringify({ status: qgRes.status, unapplied: qgRes.unapplied?.map((u) => ({ target: u.target, guarded: u.guarded, error: String(u.error || "").slice(0, 60) })) }));
    check("⑤ qc：就地修正被护栏拒绝（unapplied 带 guarded + 落盘护栏文案）",
      qgRes.ok === true && (qgRes.unapplied || []).some((u) => u.guarded === true && /落盘护栏/.test(String(u.error))));
    check("⑤ qc：修正**确实没写回**（prompt 里仍是原 summary，无「改后摘要」）", qgPrompt !== null && qgPrompt.includes("线人QG给出线索") && !qgPrompt.includes("改后摘要"));
    const qgGuardEvt = (await readLogEvents(jQg)).find((e) => e.type === "qc" && e.phase === "guard");
    check("⑤ qc：如实记日志（type=qc/phase=guard，from/to 都记）", Boolean(qgGuardEvt) && qgGuardEvt.from?.startUnit === 1 && qgGuardEvt.to?.startUnit === 5, JSON.stringify(qgGuardEvt));

    // ⑤-C media：mock ComfyUI 在"完成"时改掉段区间 → 写该段成片前护栏拒绝（不落 video.final.mp4）。
    const jMg = `v0912-mg-${STAMP}`; created.push(jMg);
    await seedSegments(jMg, [{ index: 1, startUnit: 1, endUnit: 4, scene: "A", mode: "文戏", segId: newSegId(), estSeconds: 15 }]);
    await writeText(jMg, segmentRel(1, SEG.prompt), PROMPT("MG"));
    await writeState(jMg, segmentRel(1, SEG.refs), { segment: 1, scene: "A", refs: [], missing: [], notes: "", issues: [], continuity: null });
    await writeState(jMg, "roles.json", { characters: [] }); await writeState(jMg, "scenes.json", { scenes: [] }); await writeState(jMg, "props.json", { props: [] });
    comfy.scen.onComplete = () => {
      const cur = JSON.parse(fsSync.readFileSync(stateFile(jMg, "segments.json"), "utf8"));
      cur.segments[0].startUnit = 5; cur.segments[0].endUnit = 8;
      fsSync.writeFileSync(stateFile(jMg, "segments.json"), JSON.stringify(cur));
    };
    const mgRes = await runVideo({ jobId: jMg, segment: 1, settings, tier: "final" });
    comfy.scen.onComplete = null;
    const mgVideo = await fs.access(stateFile(jMg, segmentRel(1, SEG.video))).then(() => true).catch(() => false);
    console.log("  media 护栏返回:", JSON.stringify({ ok: mgRes.ok, error: String(mgRes.error || "").slice(0, 120) }));
    check("⑤ media：区间变了 → 写成片前拒绝（ok:false + 落盘护栏）", mgRes.ok === false && /落盘护栏/.test(String(mgRes.error)));
    check("⑤ media：成片**确实没落盘**（video.final.mp4 不存在）", mgVideo === false);
    const mgGuardEvt = (await readLogEvents(jMg)).find((e) => e.type === "call_media" && e.phase === "guard");
    check("⑤ media：如实记日志（from/to 都记）", Boolean(mgGuardEvt) && mgGuardEvt.from?.startUnit === 1 && mgGuardEvt.to?.startUnit === 5, JSON.stringify(mgGuardEvt));

    console.log(`\n==================== 结果：${failures === 0 ? "全部通过" : failures + " 项失败"} ====================`);
  } finally {
    await new Promise((r) => llm.server.close(r));
    await new Promise((r) => comfy.server.close(r));
    for (const j of created) await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});
  }
  process.exit(failures === 0 ? 0 : 1);
}

async function readTextAsyncSafe(jobId, rel) {
  try { return await fs.readFile(stateFile(jobId, rel), "utf8"); } catch { return null; }
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
