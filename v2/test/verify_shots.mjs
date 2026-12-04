// 段内镜头／运镜设计（design_shots）验证（**全程零提交 ComfyUI、不跑真实 LLM**）。
//
// 口径（锁的是本环节的**结构意图**，不看内容好坏）：
//   ① 段号非法（如 {segment:0}）→ ok:false 且 error 非空，**不写任何产物**（不代跑）；
//   ② 正常跑 → ok:true；segments/1/shots/cand-1..3.md、cand-1..3.review.md、shots.md、shots.decision.json 都在盘上；
//      shots.md 内容**逐字等于** mock 导演返回的文本（证明程序不改内容）；
//   ③ shots.decision.json 形状含 segment/candidates/chosenBy/file/at（及候选/互评文件清单）；
//   ④ enrich 消费：有 shots.md 时 buildEnrichFacts 材料含 【本段镜头方案 且内含该文件文本；删掉后材料不含该块且不报错；
//   ⑤ 候选阶段 LLM 返回 HTTP 500（askAgent 失败）→ runShotsDesign 返回 ok:false 且 error 非空（不静默、不造内容）。
// 数据只落临时工作区（见 _fixture.mjs），真实 v2/data 零残留。
//
// 用法：node test/verify_shots.mjs
import { useMockLlm } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { jobDir, stateFile } from "../lib/paths.js";
import { loadSettings, publicSettings } from "../lib/settings.js";
import { writeState } from "../lib/state.js";
import { runShotsDesign } from "../lib/shots.js";
import { buildEnrichFacts } from "../lib/enrich.js";

const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────────────────────── mock LLM（anthropic /v1/messages；按 system 内容路由）─────────────────────────
let failCand = false;
const CAND_TEXT = "第 1 镜：固定机位，巷口内一堵墙前，中景，35mm，缓慢右移；切点：她缩身动作落地。\n第 2 镜：近景，24mm，（mock 候选）尾帧全身入画、含垃圾桶参照物。";
const REVIEW_TEXT = "一、逐份点评：候选 1 镜头数装得进 15 秒、切点有依据；候选 2 …… 二、我的取舍：采纳候选 1 的第 2 镜、把运镜放慢。";
const DIRECTOR_TEXT = "选用依据：综合候选 1 与候选 2，取候选 1 的机位、候选 2 的运镜。\n第 1 镜：固定机位，巷口内墙前，中景，35mm，缓慢右移；切点：动作结果落地。\n第 2 镜：近景，24mm，尾帧全身入画、含垃圾桶参照物。";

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
      let content = "（mock）";
      if (system.includes("段内运镜设计师")) {
        if (failCand) {
          res.writeHead(500, { "Content-Type": "application/json" });
          return res.end(JSON.stringify({ error: { message: "mock 候选阶段失败（HTTP 500）" } }));
        }
        content = CAND_TEXT;
      } else if (system.includes("互评")) content = REVIEW_TEXT;
      else if (system.includes("导演")) content = DIRECTOR_TEXT;
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

// ───────────────────────── 数据准备（最小夹具：分段 + 原文 + 三张表）─────────────────────────
async function writeText(jobId, rel, text) {
  const file = stateFile(jobId, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}
async function seedJob(jobId) {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeText(jobId, "story.txt", "宗馨薇跑进巷子。她躲进垃圾桶里。追击者从巷口追过去。");
  await writeState(jobId, "segments.json", { segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "雨夜巷子", mode: "文戏", title: "躲进垃圾桶", summary: "宗馨薇躲进垃圾桶", estSeconds: 15 }] });
  await writeState(jobId, "scenes.json", { scenes: [{ name: "雨夜巷子", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x", image: { id: "scene-雨夜巷子", kind: "场景底图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", wardrobe: "x", age: "", height: "", build: "x", voiceOnly: false, image: { id: "role-宗馨薇", kind: "角色参考图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "props.json", { props: [] });
}
const exists = (jobId, rel) => fs.access(stateFile(jobId, rel)).then(() => true).catch(() => false);

async function main() {
  const base = await loadSettings({ force: true });
  const mock = await startMock();
  const settings = JSON.parse(JSON.stringify(publicSettings(base)));
  settings.compute = { nodes: [] };
  useMockLlm(settings, `http://127.0.0.1:${mock.port}/v1`, { apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false });
  const ctx = (jobId) => ({ jobId, settings, signal: null, round: 1 });

  // ═══════════════ ① 段号非法 → 如实失败、不写产物 ═══════════════
  HR("① 段号非法：ok:false + error 非空 + 不写任何产物（不代跑）");
  const jA = `shots-bad-${STAMP}`;
  await seedJob(jA);
  const bad = await runShotsDesign({ segment: 0 }, ctx(jA));
  check("① 段号非法 → ok:false 且 error 非空", bad.ok === false && Boolean(bad.error) && bad.tool === "design_shots", bad.error || "(无 error)");
  const wroteAny = await Promise.all([
    exists(jA, "segments/1/shots.md"),
    exists(jA, "segments/1/shots/cand-1.md"),
    exists(jA, "segments/1/shots/cand-1.review.md"),
    exists(jA, "segments/1/shots.decision.json"),
  ]);
  check("① 段号非法 → 不写任何产物", wroteAny.every((x) => x === false));

  // ═══════════════ ② 正常跑：候选/互评/定稿/台账全落盘；定稿逐字等于 mock 导演 ═══════════════
  HR("② 正常跑（segment:1，candidates 缺省 3）：产物齐全 + 定稿逐字不改");
  const jB = `shots-ok-${STAMP}`;
  await seedJob(jB);
  const ok = await runShotsDesign({ segment: 1 }, ctx(jB));
  check("② ok:true、segment=1、candidates=3、chosenFile 正确", ok.ok === true && ok.segment === 1 && ok.candidates === 3 && ok.chosenFile === "segments/1/shots.md", ok.error || JSON.stringify({ segment: ok.segment, candidates: ok.candidates }));
  for (let k = 1; k <= 3; k += 1) {
    check(`② segments/1/shots/cand-${k}.md 在盘上`, await exists(jB, `segments/1/shots/cand-${k}.md`));
    check(`② segments/1/shots/cand-${k}.review.md 在盘上`, await exists(jB, `segments/1/shots/cand-${k}.review.md`));
  }
  check("② segments/1/shots.md 在盘上", await exists(jB, "segments/1/shots.md"));
  check("② segments/1/shots.decision.json 在盘上", await exists(jB, "segments/1/shots.decision.json"));
  const shotsOnDisk = await fs.readFile(stateFile(jB, "segments/1/shots.md"), "utf8");
  check("② shots.md 内容**逐字等于** mock 导演返回文本（程序不改内容）", shotsOnDisk === DIRECTOR_TEXT, `disk=${shotsOnDisk.length}字 / mock=${DIRECTOR_TEXT.length}字`);
  const candOnDisk = await fs.readFile(stateFile(jB, "segments/1/shots/cand-1.md"), "utf8");
  const reviewOnDisk = await fs.readFile(stateFile(jB, "segments/1/shots/cand-1.review.md"), "utf8");
  check("② cand-1.md 逐字等于 mock 候选文本", candOnDisk === CAND_TEXT);
  check("② cand-1.review.md 逐字等于 mock 互评文本", reviewOnDisk === REVIEW_TEXT);

  // ═══════════════ ③ shots.decision.json 形状 ═══════════════
  HR("③ shots.decision.json 形状：segment/candidates/chosenBy/file/at（及候选/互评文件清单）");
  const decision = JSON.parse(await fs.readFile(stateFile(jB, "segments/1/shots.decision.json"), "utf8"));
  check("③ segment=1", decision.segment === 1);
  check("③ candidates=3", decision.candidates === 3);
  check("③ chosenBy=\"shots:director\"", decision.chosenBy === "shots:director");
  check("③ file=\"segments/1/shots.md\"", decision.file === "segments/1/shots.md");
  check("③ at 非空字符串", typeof decision.at === "string" && decision.at.length > 0, decision.at);
  check("③ candidatesFiles/reviewFiles 各 3 条", Array.isArray(decision.candidatesFiles) && decision.candidatesFiles.length === 3 && Array.isArray(decision.reviewFiles) && decision.reviewFiles.length === 3);

  // ═══════════════ ④ enrich 消费定稿镜头方案 ═══════════════
  HR("④ enrich 消费：有 shots.md → 材料含【本段镜头方案】且内含其文本；删掉后 → 材料不含该块且不报错");
  const built = await buildEnrichFacts(jB, 1, settings);
  const joined = built.ok ? built.facts.join("\n") : "";
  check("④ 有 shots.md → 材料含【本段镜头方案", built.ok === true && joined.includes("【本段镜头方案"));
  check("④ 材料内含 shots.md 的文本", joined.includes("选用依据：综合候选 1 与候选 2"));
  await fs.rm(stateFile(jB, "segments/1/shots.md"), { force: true });
  const built2 = await buildEnrichFacts(jB, 1, settings);
  const joined2 = built2.ok ? built2.facts.join("\n") : "";
  check("④ 删掉 shots.md → 材料**不含**该块且不报错", built2.ok === true && !joined2.includes("【本段镜头方案"));

  // ═══════════════ ⑤ 候选阶段 LLM 失败 → 如实失败（不静默、不造内容）═══════════════
  HR("⑤ 候选阶段 HTTP 500 → runShotsDesign 如实返回 ok:false");
  const jC = `shots-fail-${STAMP}`;
  await seedJob(jC);
  failCand = true;
  const failed = await runShotsDesign({ segment: 1 }, ctx(jC));
  failCand = false;
  check("⑤ 候选失败 → ok:false 且 error 非空", failed.ok === false && Boolean(failed.error), failed.error || "(无 error)");
  check("⑤ 失败时未写定稿与台账（不静默、不造内容）", !(await exists(jC, "segments/1/shots.md")) && !(await exists(jC, "segments/1/shots.decision.json")));

  console.log(`\n==================== 结果：${failures === 0 ? "全部通过" : failures + " 项失败"} ====================`);
  await mock.server.close();
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
