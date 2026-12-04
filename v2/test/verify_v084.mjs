// v0.8.4 验证：**正文起始时间入口 + 用户图必须被引用 + 命名漂移 + 续跑 + 介入**（全程零提交真实 ComfyUI）。
//
// 覆盖（对应任务书九项里的 ①②③④⑤⑥⑧）：
//   ① 入口：新建时指定"夜晚" → 该事实**真的进了** scenes/enrich/qc:segment 的输入与总控开局事实；
//      不指定 → 输入里是「用户未指定（请勿自行假定昼夜）」，且**没有出现任何默认昼夜**（正反各一，贴片段）。
//   ② 时间随正文变：起始=夜晚 + 某段原文写"天亮了" → 断言 enrich 输入同时含"起始时间"事实与"天亮了"原文，
//      且 enrich 提示词含"以本段原文描述为准"规则；原文无时间依据 → 规则要求如实标"原文未写明"（贴处理结果）。
//   ③ 用户图必须被引用：用户给了场景图 + 该场景出场 → 段 refs.json 含该场景且 file 指向用户图；
//      该场景出场但没引用 → qc:segment 如实升级（贴文案）；夜景依据来自用户图（不是程序默认）。
//   ④ 命名漂移：段表「西区巷子」vs 场景表「酸雨下的巷子」→ 由 enrich 按内容对齐（用表里的名字）；
//      程序不硬配（agent 不引用时 refs 不会自动补）；真新场景 → 如实写进 missing。
//   ⑤ 续跑：服务端 POST /resume 从当前状态接着跑（turn-1 事实含已有产物）；重复调用 → 409；不存在 → 404。
//   ⑥ 介入：指令落盘 + 下一轮总控输入真的带上（贴片段）；GET 汇总含 directives；不存在 → 404。
//   ⑧ 零提交证据：只读探测真实节点 /queue 前后一致（本脚本从不 POST /prompt）。
//
// mock LLM：本地起一个 anthropic /v1/messages，按 system 关键字路由返回合法 JSON；**全程只打 mock**。
import { useMockLlm } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { V2_ROOT, DATA_DIR, V2_SETTINGS_FILE, jobDir, stateFile, REAL_DATA_DIR } from "../lib/paths.js";
import { loadSettings, publicSettings } from "../lib/settings.js";
import { writeState, readState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";
import { runEnrich } from "../lib/enrich.js";
import { runQc } from "../lib/qc.js";
import { runConductor } from "../lib/conductor.js";
import { saveJobSettings } from "../lib/jobSettings.js";
import { listUserRefFacts, userRefFactsText } from "../lib/userRefFacts.js";

const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────────────────────── mock LLM（anthropic /v1/messages；按 system 路由）─────────────────────────
const captures = []; // { system, user, at }
let enrichReply = () => ({ segment: 1, refImages: [], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
let qcReply = () => ({ verdict: "pass", summary: "（mock）", fixes: [], escalations: [] });
let conductorReply = () => ({ say: "（mock）", calls: [], done: true });
let replyDelayMs = 0;
const EMPTY_SECTIONS = () => ({
  subject_definitions: "（mock）主体", summary: "（mock）摘要", retention_analysis: "（mock）变化",
  detailed_description: "（mock）镜头", overall_soundscape: "（mock）环境音", non_diegetic_music: "无背景音乐",
});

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
      // **取最后一条 user**（请求 = 历史 + 本轮新增事实；最后一条才是本轮事实）。
      const user = textOf(msgs[msgs.length - 1]?.content) || "";
      captures.push({ system, user, at: new Date().toISOString() });
      let content;
      if (system.includes("段产物的终检")) content = JSON.stringify(qcReply());
      else if (system.includes("参考图选图师")) content = JSON.stringify({ refImages: (enrichReply().refImages || []) });
      else if (system.includes("段内细化 agent")) content = JSON.stringify(enrichReply());
      else if (system.includes("场景设计师")) content = JSON.stringify({ scenes: [{ name: "（mock）场景", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x", image: { id: "scene-x", kind: "场景底图", usage: "u", prompt: "p" } }] });
      else if (system.includes("选角指导")) content = JSON.stringify({ characters: [], skipped: [] });
      else if (system.includes("道具师")) content = JSON.stringify({ props: [], skipped: [] });
      else if (system.includes("分段工程师")) content = JSON.stringify({ segments: [{ index: 1, startUnit: 1, endUnit: 1, scene: "x", title: "t", summary: "s", estSeconds: 15 }] });
      else if (system.includes("总控 agent")) content = JSON.stringify(conductorReply());
      else content = JSON.stringify({ say: "（mock）", calls: [], done: true });
      const send = () => {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
      };
      if (replyDelayMs > 0) setTimeout(send, replyDelayMs); else send();
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

// ───────────────────────── 数据准备 ─────────────────────────
async function writeText(jobId, rel, text) {
  const file = stateFile(jobId, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, text, "utf8");
}
async function seedJob(jobId, { story, startTime, scene, segScene, sceneImage, sceneLighting }) {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeText(jobId, "story.txt", story);
  if (startTime !== undefined) await saveJobSettings(jobId, { storyStartTime: startTime });
  await writeState(jobId, "segments.json", { segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: segScene ?? scene, title: "t", summary: "s", estSeconds: 15 }] });
  await writeState(jobId, "scenes.json", { scenes: [{ name: scene, aliases: [], space: "x", lighting: sceneLighting || "x", palette: "x", materials: "x", visualAnchor: "x", image: sceneImage }] });
  await writeState(jobId, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", wardrobe: "x", age: "", height: "", build: "x", voiceOnly: false, image: { id: "role-宗馨薇", kind: "角色参考图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "props.json", { props: [] });
  // qc:segment 需要的本段产物
  await writeText(jobId, "segments/1/prompt.h3.txt", "subject_definitions：x\nsummary：x\nretention_analysis：x\ndetailed_description：x\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n");
  await writeState(jobId, "segments/1/refs.json", { segment: 1, scene: segScene ?? scene, refs: [{ name: "宗馨薇", type: "character", usage: "u" }], missing: [], notes: "", issues: [], continuity: null });
}
async function rmJob(jobId) { await fs.rm(jobDir(jobId), { recursive: true, force: true }).catch(() => {}); }

// 找一张**真实**图片（避免用假 PNG：多模态传图会走 ffmpeg 压缩，假图会失败）。
async function firstRealImage() {
  const cands = [path.join(REAL_DATA_DIR, "job-93a68a", "uploads"), path.join(REAL_DATA_DIR, "_assets")];
  for (const dir of cands) {
    try {
      const names = await fs.readdir(dir, { withFileTypes: true });
      for (const e of names) {
        if (e.isFile() && /\.png$/i.test(e.name)) return path.join(dir, e.name);
        if (e.isDirectory()) {
          const sub = await fs.readdir(path.join(dir, e.name));
          const p = sub.find((n) => /\.png$/i.test(n));
          if (p) return path.join(dir, e.name, p);
        }
      }
    } catch { /* next */ }
  }
  return null;
}

function mockSettings(base, port, { stallTurns = 2 } = {}) {
  const s = JSON.parse(JSON.stringify(publicSettings(base)));
  s.compute = { nodes: [] };
  s.agent = { ...(s.agent || {}), conductor: { stallTurns, maxTurns: 0 } };
  useMockLlm(s, `http://127.0.0.1:${port}/v1`, { apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false });
  return s;
}
const ctxOf = (jobId, settings) => ({ jobId, settings, signal: null, round: 1 });

// 只读探测真实节点 /queue（**从不提交**）
function queueProbe(baseUrl) {
  return new Promise((resolve) => {
    let url; try { url = new URL("/queue", baseUrl); } catch (e) { resolve({ ok: false, error: e.message }); return; }
    const req = http.get({ host: url.hostname, port: url.port || 80, path: "/queue", timeout: 3000 }, (res) => {
      const c = []; res.on("data", (x) => c.push(x));
      res.on("end", () => { try { const j = JSON.parse(Buffer.concat(c).toString("utf8")); resolve({ ok: true, running: (j.queue_running || []).length, pending: (j.queue_pending || []).length }); } catch (e) { resolve({ ok: false, error: e.message }); } });
    });
    req.on("timeout", () => req.destroy(new Error("超时")));
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
  });
}

function usersOf(systemSubstr) { return captures.filter((c) => c.system.includes(systemSubstr)).map((c) => c.user); }

// 按"本轮从哪个 capture 下标开始"取（避免把别的任务/别的阶段的请求算进来）。
function mark() { return captures.length; }
function textsOf(systemSubstr, since = 0) {
  return captures.slice(since).filter((c) => c.system.includes(systemSubstr)).map((c) => c.user);
}
function anyText(systemSubstr, since, needle) { return textsOf(systemSubstr, since).some((t) => t.includes(needle)); }
function factLine(systemSubstr, since) {
  const texts = textsOf(systemSubstr, since);
  const t = texts[texts.length - 1] || "";
  return (t.split("\n").find((l) => l.includes("正文起始时间")) || "(未找到)").trim();
}

// HTTP helper（给服务端测试）
function httpReq(port, p, { method = "GET", body = null } = {}) {
  return new Promise((resolve, reject) => {
    const data = body === null ? null : Buffer.from(JSON.stringify(body), "utf8");
    const headers = data ? { "Content-Type": "application/json", "Content-Length": data.length } : {};
    const r = http.request({ host: "127.0.0.1", port, path: p, method, headers }, (res) => {
      const c = []; res.on("data", (x) => c.push(x));
      res.on("end", () => { const t = Buffer.concat(c).toString("utf8"); let j = null; try { j = JSON.parse(t); } catch { /* */ } resolve({ status: res.statusCode, json: j, text: t }); });
    });
    r.on("error", reject);
    if (data) r.write(data);
    r.end();
  });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const base = await loadSettings({ force: true });
  const realNodes = (base.compute?.nodes || []).map((n) => n.baseUrl);
  const settingsSnapshot = await fs.readFile(V2_SETTINGS_FILE, "utf8");
  const mock = await startMock();
  const settings = mockSettings(base, mock.port);
  const created = [];

  HR("⑧ 零提交证据：只读探测真实节点 /queue（前）");
  const beforeQ = {};
  for (const u of realNodes) { beforeQ[u] = await queueProbe(u); console.log(`  ${u} → ${JSON.stringify(beforeQ[u])}`); }

  try {
    // ═══════════════ ① 入口：指定"夜晚"真的进了各 agent 输入 ═══════════════
    HR("① 入口：新建时指定「夜晚」→ 事实进入 scenes/enrich/qc:segment 输入与总控开局事实");
    const night = `v084-night-${STAMP}`; created.push(night);
    await seedJob(night, { story: "第一句。第二句。", startTime: "夜晚", scene: "雨夜修表摊", sceneImage: { id: "scene-雨夜修表摊", kind: "场景底图", usage: "u", prompt: "p" } });
    const m1 = mark();
    enrichReply = () => ({ segment: 1, refImages: [{ name: "雨夜修表摊", type: "scene", usage: "环境基准" }], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
    await callAgent({ role: "scenes", task: "提取场景" }, ctxOf(night, settings));
    await runEnrich({ segment: 1 }, ctxOf(night, settings));
    await runQc({ role: "qc:segment", segment: 1 }, ctxOf(night, settings));
    conductorReply = () => ({ say: "done", calls: [], done: true });
    await runConductor(night, { story: "第一句。第二句。", settings, maxTurns: null });

    const SUB = { scenes: "场景设计师", enrich: "段内细化 agent", qc: "段产物的终检", conductor: "总控 agent" };
    for (const [name, sub] of Object.entries(SUB)) {
      console.log(`  ${name} 输入片段: ${factLine(sub, m1)}`);
      check(`① ${name} 输入含【正文起始时间（用户指定）】夜晚`, anyText(sub, m1, "【正文起始时间（用户指定）】夜晚"), factLine(sub, m1));
    }

    // ① 反例：不指定 → 「用户未指定」，且**无任何具体昼夜值**
    HR("① 反例：不指定 → 输入为「用户未指定（请勿自行假定昼夜）」，且没有任何默认昼夜");
    const unspec = `v084-unspec-${STAMP}`; created.push(unspec);
    await seedJob(unspec, { story: "甲走进房间。乙抬起头。", scene: "房间", sceneImage: { id: "scene-房间", kind: "场景底图", usage: "u", prompt: "p" }, sceneLighting: "室内照明来自窗外" });
    const m2 = mark();
    await callAgent({ role: "scenes", task: "提取场景" }, ctxOf(unspec, settings));
    await runEnrich({ segment: 1 }, ctxOf(unspec, settings));
    await runQc({ role: "qc:segment", segment: 1 }, ctxOf(unspec, settings));
    await runConductor(unspec, { story: "甲走进房间。乙抬起头。", settings, maxTurns: null });
    for (const [name, sub] of Object.entries(SUB)) {
      const texts = textsOf(sub, m2).join("\n");
      const hasUnspec = texts.includes("用户未指定（请勿自行假定昼夜）");
      const residual = texts.replace(/用户未指定（请勿自行假定昼夜）/g, "").match(/白天|夜晚|清晨|傍晚|深夜|入夜|天亮|正午|黄昏/g) || [];
      check(`① ${name} 输入为「用户未指定（请勿自行假定昼夜）」`, hasUnspec, factLine(sub, m2));
      check(`① ${name} 输入无任何默认昼夜值`, residual.length === 0, residual.length ? `残留=${residual.join(",")}` : "无");
    }

    // ═══════════════ ② 时间随正文变（依据原文；无依据如实标"原文未写明"）═══════════════
    HR("② 时间随正文变：起始=夜晚 + 本段原文「天亮了」→ 输入同时含两者；无依据 → 标「原文未写明」");
    const dawn = `v084-dawn-${STAMP}`; created.push(dawn);
    await seedJob(dawn, { story: "夜色未散。天亮了，街上的人渐渐多起来。", startTime: "夜晚", scene: "早市", sceneImage: { id: "scene-早市", kind: "场景底图", usage: "u", prompt: "p" } });
    enrichReply = () => ({ segment: 1, refImages: [{ name: "早市", type: "scene", usage: "环境基准" }], sections: EMPTY_SECTIONS(), missing: [], notes: "本段原文写「天亮了」→ 后半段按白天处理（依据原文，不推算时间轴）" });
    await runEnrich({ segment: 1 }, ctxOf(dawn, settings));
    const dawnIn = usersOf("段内细化 agent").slice(-1)[0] || "";
    const dawnRefs = await readState(dawn, "segments/1/refs.json");
    console.log(`  输入含起始时间事实: ${dawnIn.includes("【正文起始时间（用户指定）】夜晚")}`);
    console.log(`  输入含本段原文「天亮了」: ${dawnIn.includes("天亮了")}`);
    console.log(`  enrich 处理结果(notes): ${dawnRefs.data?.notes || ""}`);
    check("② 输入同时含「起始时间（用户指定）夜晚」与原文「天亮了」", dawnIn.includes("【正文起始时间（用户指定）】夜晚") && dawnIn.includes("天亮了"));
    const enrichPrompt = await fs.readFile(path.join(V2_ROOT, "prompts/agents/enrich.txt"), "utf8");
    check("② enrich 提示词写明「以本段原文描述为准」（不是程序推算时间轴）", enrichPrompt.includes("以本段原文描述为准") && enrichPrompt.includes("不要做任何\"程序推算时间轴\"的事"));
    check("② 处理结果按原文写上「天亮了→白天」（依据原文）", String(dawnRefs.data?.notes || "").includes("天亮了") && String(dawnRefs.data?.notes || "").includes("白天"));

    const noTime = `v084-notime-${STAMP}`; created.push(noTime);
    await seedJob(noTime, { story: "甲推开门。乙站起来。", scene: "房间", sceneImage: { id: "scene-房间", kind: "场景底图", usage: "u", prompt: "p" } });
    enrichReply = () => ({ segment: 1, refImages: [{ name: "房间", type: "scene", usage: "环境基准" }], sections: EMPTY_SECTIONS(), missing: [], notes: "本段时间（昼夜/天气）原文未写明" });
    await runEnrich({ segment: 1 }, ctxOf(noTime, settings));
    const noTimeRefs = await readState(noTime, "segments/1/refs.json");
    console.log(`  无依据时 enrich 处理结果(notes): ${noTimeRefs.data?.notes || ""}`);
    check("② 原文无时间依据 → 如实标「原文未写明」", String(noTimeRefs.data?.notes || "").includes("原文未写明"));

    // ═══════════════ ③ 用户图必须被引用（含夜景依据来自用户图）═══════════════
    HR("③ 用户给了场景图 + 该场景出场 → refs.json 必须引用它（file 指向用户图）");
    const realImg = await firstRealImage();
    check("③ 找到一张真实图片做用户场景图", Boolean(realImg), realImg || "没找到");
    const setupUserScene = async (jobId) => {
      await fs.mkdir(path.join(jobDir(jobId), "uploads"), { recursive: true });
      await fs.copyFile(realImg, path.join(jobDir(jobId), "uploads", "夜景巷子.png"));
      await writeState(jobId, "uploads/_library-refs.json", { refs: [{ assetId: "asset-x", name: "夜景巷子", kind: "scene", kindLabel: "场景", file: "uploads/夜景巷子.png" }], missing: [] });
    };
    const userJob = `v084-user-${STAMP}`; created.push(userJob);
    await seedJob(userJob, {
      story: "她在巷子里跑。", startTime: "夜晚",
      scene: "夜景巷子", segScene: "夜景巷子",
      sceneImage: { id: "scene-夜景巷子", kind: "场景底图", usage: "作为本段环境基准", prompt: "", file: "uploads/夜景巷子.png", source: "user" },
      sceneLighting: "夜景：湿地面反射霓虹，高反差的暗部",
    });
    await setupUserScene(userJob);
    enrichReply = () => ({ segment: 1, refImages: [{ name: "宗馨薇", type: "character", usage: "主角" }, { name: "夜景巷子", type: "scene", usage: "本段环境基准（用户提供的夜景图）" }], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
    await runEnrich({ segment: 1 }, ctxOf(userJob, settings));
    const userRefs = await readState(userJob, "segments/1/refs.json");
    const sceneRef = (userRefs.data?.refs || []).find((r) => r.type === "scene");
    console.log("  段 refs.json 的 scene 条目:", JSON.stringify(sceneRef));
    check("③ refs.json 含该场景且 file 指向用户图", Boolean(sceneRef) && sceneRef.file === "uploads/夜景巷子.png" && sceneRef.source === "user", JSON.stringify(sceneRef));
    check("③ 夜景依据来自用户图（table.image.file=用户图，非程序默认）", sceneRef?.file === "uploads/夜景巷子.png" && String(sceneRef?.file).startsWith("uploads/"));

    // ③ 反例：该场景出场但没引用 → qc:segment 如实升级
    const missJob = `v084-missqc-${STAMP}`; created.push(missJob);
    await seedJob(missJob, {
      story: "她在巷子里跑。", startTime: "夜晚", scene: "夜景巷子", segScene: "夜景巷子",
      sceneImage: { id: "scene-夜景巷子", kind: "场景底图", usage: "u", prompt: "", file: "uploads/夜景巷子.png", source: "user" },
    });
    await setupUserScene(missJob);
    enrichReply = () => ({ segment: 1, refImages: [{ name: "宗馨薇", type: "character", usage: "主角（漏引用用户给的场景图）" }], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
    await runEnrich({ segment: 1 }, ctxOf(missJob, settings));
    qcReply = () => ({ verdict: "escalated", summary: "（mock）本段场景出场却未引用用户给的场景图", fixes: [], escalations: [{ problem: "用户给了「夜景巷子」场景图，本段该场景出场却没引用", needs: "rerun:enrich", reason: "必须引用用户提供的场景图" }] });
    const m3 = mark();
    const qcRes = await runQc({ role: "qc:segment", segment: 1 }, ctxOf(missJob, settings));
    const qcHasRefs = anyText("段产物的终检", m3, "用户参考图清单") && anyText("段产物的终检", m3, "夜景巷子");
    const qcPrompt = await fs.readFile(path.join(V2_ROOT, "prompts/qc/segment.txt"), "utf8");
    const ln = await fs.readFile(path.join(jobDir(missJob), "log.ndjson"), "utf8");
    console.log(`  qc:segment 输入含用户参考图清单+夜景巷子: ${qcHasRefs}`);
    console.log(`  qc 结论: status=${qcRes.status} escalations=${qcRes.escalations.length}`);
    check("③ qc:segment 输入含【用户参考图清单】+ 用户场景名（据此核对有没有被引用）", qcHasRefs);
    check("③ qc:segment 提示词含「用户给了图却没引用 → 判需修正/升级」判据", qcPrompt.includes("却没引用") && qcPrompt.includes("判需修正"));
    check("③ 未引用用户图 → qc:segment 如实升级（qc-escalation 事件落盘）", qcRes.status === "escalated" && ln.split("\n").some((l) => l.includes('"qc-escalation"')));
    qcReply = () => ({ verdict: "pass", summary: "（mock）", fixes: [], escalations: [] });

    // ═══════════════ ③b 未归类的用户图（上一章尾帧）必须被点名处置（2026-10-08）═══════════════
    // 现场：用户上传了「第二章起始帧.png」（直接上传 → 没有 _library-refs.json 记录 → kind="other"）。
    // 旧口径下：清单只按"名字/类别/文件"列一行，没有「未归类」这个概念；resolveRefs 又只认四张表 →
    // 这张图**没有任何能落地的引用形状**，于是整片没人引用、也没人说明（静默忽略）。
    HR("③b 未归类用户图（上一章尾帧）：单列成块 + enrich 可直接引用（type:\"file\"）+ 真的落进 refs.json");
    const tailJob = `v084-tail-${STAMP}`; created.push(tailJob);
    await seedJob(tailJob, {
      story: "她走出巷口，进了市场。", startTime: "夜晚", scene: "市场口", segScene: "市场口",
      sceneImage: { id: "scene-市场口", kind: "场景底图", usage: "u", prompt: "p" }, sceneLighting: "夜市灯笼暖光",
    });
    // 用户**直接上传**（不走资产集 → 没有 _library-refs.json 记录）→ kind="other"
    await fs.mkdir(path.join(jobDir(tailJob), "uploads"), { recursive: true });
    await fs.copyFile(realImg, path.join(jobDir(tailJob), "uploads", "第二章起始帧.png"));
    const tailList = await listUserRefFacts(tailJob);
    const tailText = userRefFactsText(tailList.refs);
    console.log("  用户参考图事实（未归类块）:", tailText.split("\n").slice(-3).join(" / "));
    check("③b 未归类的用户图单列成块（含文件名）", tailText.includes("未归类的用户图") && tailText.includes("第二章起始帧.png"));
    check("③b 块里把「每一张都要有明确处置」说死（用户特意给的图不许静默忽略）",
      tailText.includes("每一张都要有明确处置") && tailText.includes("静默忽略"));
    check("③b 段 1 开场锚规则写进事实（上一章尾帧 → 必须优先用它当开场锚）", tailText.includes("段 1 必须优先用它当开场锚"));
    const classifiedText = userRefFactsText([{ name: "夜景巷子", kind: "scene", kindLabel: "场景", file: "uploads/夜景巷子.png" }]);
    check("③b 已归类的用户图不产生「未归类」块（不误报）", !classifiedText.includes("未归类的用户图"));
    // enrich 按 `type:"file"` 引用上一章尾帧 → refs.json 真的落这条、file 指向用户上传图
    enrichReply = () => ({ segment: 1, refImages: [
      { name: "宗馨薇", type: "character", usage: "主角" },
      { name: "上一章尾帧", type: "file", file: "uploads/第二章起始帧.png", usage: "本段开场锚（用户提供的起始帧）" },
    ], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
    const mTail = mark();
    await runEnrich({ segment: 1 }, ctxOf(tailJob, settings));
    const enrichTailIn = usersOf("段内细化 agent").slice(-1)[0] || "";
    check("③b enrich 输入含「未归类的用户图」块 + 文件名（照实交代下去）",
      enrichTailIn.includes("未归类的用户图") && enrichTailIn.includes("第二章起始帧.png"));
    const tailRefs = await readState(tailJob, "segments/1/refs.json");
    const fileRef = (tailRefs.data?.refs || []).find((r) => r.type === "file");
    console.log("  段1 refs.json 的直接文件引用:", JSON.stringify(fileRef));
    check("③b 上一章尾帧真的落进 refs.json（type:file、file 指向用户上传图、source=user）",
      fileRef?.file === "uploads/第二章起始帧.png" && fileRef?.source === "user", JSON.stringify(fileRef));
    check("③b 该条不算结构问题（issues 里没有 type/file 报错）",
      !(tailRefs.data?.issues || []).some((i) => i.field === "type" || i.field === "file"));

    // ═══════════════ ④ 命名漂移（按内容对齐 / 如实升级；无程序硬配）═══════════════
    HR("④ 命名漂移：段表「西区巷子」vs 场景表「酸雨下的巷子」→ enrich 按内容对齐");
    const drift = `v084-drift-${STAMP}`; created.push(drift);
    await seedJob(drift, { story: "她躲进垃圾桶。", scene: "酸雨下的巷子", segScene: "西区巷子", sceneImage: { id: "scene-酸雨下的巷子", kind: "场景底图", usage: "u", prompt: "p" } });
    enrichReply = () => ({ segment: 1, refImages: [{ name: "酸雨下的巷子", type: "scene", usage: "本段环境基准（段表写作「西区巷子」，按内容对齐到本场景）" }], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
    await runEnrich({ segment: 1 }, ctxOf(drift, settings));
    const driftIn = usersOf("段内细化 agent").slice(-1)[0] || "";
    const driftRefs = await readState(drift, "segments/1/refs.json");
    const driftSceneRef = (driftRefs.data?.refs || []).find((r) => r.type === "scene");
    console.log(`  enrich 输入含段表场景名「西区巷子」: ${driftIn.includes("西区巷子")}`);
    console.log(`  enrich 输入含场景表全部名字「酸雨下的巷子」: ${driftIn.includes("酸雨下的巷子")}`);
    console.log(`  对齐结果 refs scene.name: ${driftSceneRef?.name}`);
    check("④ enrich 输入同时给出「段表场景名」与「完整场景表」（供其按内容判断）", driftIn.includes("分段给的场景名＝「西区巷子」") && driftIn.includes("酸雨下的巷子"));
    check("④ 对齐到场景表的名字（用表里的名字引用）", driftSceneRef?.name === "酸雨下的巷子");

    // 无程序硬配：agent 不引用时 refs 不会自动补上表里的场景
    const drift2 = `v084-drift2-${STAMP}`; created.push(drift2);
    await seedJob(drift2, { story: "她躲进垃圾桶。", scene: "酸雨下的巷子", segScene: "西区巷子", sceneImage: { id: "scene-酸雨下的巷子", kind: "场景底图", usage: "u", prompt: "p" } });
    enrichReply = () => ({ segment: 1, refImages: [], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
    await runEnrich({ segment: 1 }, ctxOf(drift2, settings));
    const drift2Refs = await readState(drift2, "segments/1/refs.json");
    console.log(`  agent 未引用时 refs 条数: ${(drift2Refs.data?.refs || []).length}`);
    check("④ 无程序硬配：agent 不引用时 refs 不会自动补表里的场景", (drift2Refs.data?.refs || []).length === 0);

    // 真新场景 → 如实写进 missing
    const drift3 = `v084-drift3-${STAMP}`; created.push(drift3);
    await seedJob(drift3, { story: "她走进从没写过的密室。", scene: "酸雨下的巷子", segScene: "地下密室", sceneImage: { id: "scene-酸雨下的巷子", kind: "场景底图", usage: "u", prompt: "p" } });
    enrichReply = () => ({ segment: 1, refImages: [{ name: "宗馨薇", type: "character", usage: "主角" }], sections: EMPTY_SECTIONS(), missing: [{ kind: "scene", name: "地下密室", reason: "场景表里确实没有这处新场景" }], notes: "" });
    await runEnrich({ segment: 1 }, ctxOf(drift3, settings));
    const drift3Refs = await readState(drift3, "segments/1/refs.json");
    console.log(`  真新场景 → missing: ${JSON.stringify(drift3Refs.data?.missing)}`);
    check("④ 真新场景 → 如实写进 missing（不硬凑表里名字）", (drift3Refs.data?.missing || []).some((m) => m.kind === "scene" && m.name === "地下密室"));

    // ═══════════════ ⑤⑥ 服务端：续跑 + 介入 ═══════════════
    HR("⑤⑥ 服务端：续跑（从当前状态接着跑）+ 人工介入（指令进下一轮输入）");
    await fs.writeFile(V2_SETTINGS_FILE, `${JSON.stringify(settings, null, 2)}\n`, "utf8");
    const PORT = 8793;
    const child = spawn(process.execPath, ["lib/server.js"], { cwd: V2_ROOT, env: { ...process.env, PORT: String(PORT) }, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.on("data", () => {}); child.stderr.on("data", (d) => process.stderr.write(`[server:err] ${d}`));
    let up = false;
    for (let i = 0; i < 60; i += 1) { try { const r = await httpReq(PORT, "/api/jobs"); if (r.status === 200) { up = true; break; } } catch { /* retry */ } await sleep(200); }
    check("⑤ 服务端启动（PORT 8793）", up);
    if (up) {
      // 建任务（起始时间=夜晚）→ mock **不宣布完成、也不做事** → 无进展熔断停下（stallTurns=2）
      //   注意：若 mock 每轮都 done:true，会走「提前收工被拒」的另一条分支（不测熔断），这里必须 done:false。
      conductorReply = () => ({ say: "（mock）本轮无动作", calls: [], done: false });
      const res = await httpReq(PORT, "/api/jobs", { method: "POST", body: { name: "v084 e2e", story: "第一句。第二句。第三句。", storyStartTime: "夜晚" } });
      const jobId = res.json?.jobId || ""; created.push(jobId);
      check("⑤ 建任务返回 storyStartTime=夜晚", res.status === 200 && res.json?.storyStartTime === "夜晚", `status=${res.status} jobId=${jobId}`);
      let job = null;
      for (let i = 0; i < 60; i += 1) { const g = await httpReq(PORT, `/api/jobs/${jobId}`); job = g.json?.job; if (job && !job.running) break; await sleep(200); }
      check("⑤ 无进展熔断后停下（stopReason 如实）", Boolean(job) && job.running === false && String(job.stopReason?.label || "").length > 0, `label=${job?.stopReason?.label} reason=${String(job?.stopReason?.reason || "").slice(0, 60)}`);

      // 模拟"已完成 1~3 段的产物"（从第 4 段接着跑）
      await writeState(jobId, "segments.json", { segments: Array.from({ length: 4 }, (_, i) => ({ index: i + 1, estSeconds: 15 })) });
      for (const n of [1, 2, 3]) { await fs.mkdir(path.join(jobDir(jobId), "segments", String(n)), { recursive: true }); await fs.writeFile(path.join(jobDir(jobId), "segments", String(n), "video.final.mp4"), Buffer.from("x")); }
      // 介入：**当场受理**（用户 2026-10-10 新口径）——发指令时若没在跑 → 自动续跑；指令进总控本轮输入。
      replyDelayMs = 600; // 让"在跑"持续一段，好测"再 resume → 409"
      conductorReply = () => ({ say: "（mock）本轮无动作", calls: [], done: false });
      const before = captures.length;
      const dres = await httpReq(PORT, `/api/jobs/${jobId}/directives`, { method: "POST", body: { text: "把第 4 段改成夜里；场景必须用我给的场景图" } });
      check("⑥ 介入指令落盘（POST directives 200）", dres.status === 200 && dres.json?.ok === true, `status=${dres.status}`);
      check("⑥ 发指令即**当场受理**（原本没在跑 → 自动续跑 resumed=true）", dres.json?.resumed === true, JSON.stringify({ resumed: dres.json?.resumed, running: dres.json?.running }));
      const gdir = await httpReq(PORT, `/api/jobs/${jobId}/directives`);
      check("⑥ 指令只读视图如实（count/pendingCount）", gdir.json?.count === 1 && gdir.json?.pendingCount === 1, JSON.stringify(gdir.json));
      const r2 = await httpReq(PORT, `/api/jobs/${jobId}/resume`, { method: "POST" });
      check("⑤ 已当场续跑 → 再 resume 409 如实拒绝（不启第二个总控）", r2.status === 409, `status=${r2.status} error=${String(r2.json?.error || "").slice(0, 50)}`);
      let dirCheck = null;
      for (let i = 0; i < 40; i += 1) { const g = await httpReq(PORT, `/api/jobs/${jobId}`); dirCheck = g.json?.job; if (dirCheck && dirCheck.directives?.items?.some((d) => d.consumedAt)) break; await sleep(300); }
      const resumeTurn1 = captures[before]?.user || "";
      const resumeCaps = captures.slice(before);
      console.log(`  续跑第 1 轮输入含「segments/3/video.final.mp4」: ${resumeCaps.some((c) => c.user.includes("segments/3/video.final.mp4"))}`);
      console.log(`  续跑第 1 轮输入含介入指令原文: ${resumeCaps.some((c) => c.user.includes("把第 4 段改成夜里"))}`);
      check("⑤ 续跑从当前状态接着跑（turn-1 事实含已完成段：正片已出 3 段 / 第 3 段 正片✔）",
        resumeCaps.some((c) => c.user.includes("正片已出 3 段") || c.user.includes("segments/3/video.final.mp4")));
      check("⑥ 介入指令真的进了下一轮总控输入（turn-1 含指令原文）", resumeCaps.some((c) => c.user.includes("把第 4 段改成夜里")) && resumeCaps.some((c) => c.user.includes("场景必须用我给的场景图")));
      const ln2 = await fs.readFile(path.join(jobDir(jobId), "log.ndjson"), "utf8");
      check("⑥ 日志如实记 conductor:directives（带入 N 条）", ln2.split("\n").some((l) => l.includes('"conductor"') && l.includes('"directives"')));
      check("⑥ 指令已被标记消费（consumedAt 非空）", Boolean(dirCheck) && dirCheck.directives.items.some((d) => d.consumedAt));
      replyDelayMs = 0;

      // 404 反例
      const r404a = await httpReq(PORT, "/api/jobs/no-such-job/resume", { method: "POST" });
      const r404b = await httpReq(PORT, "/api/jobs/no-such-job/directives", { method: "POST", body: { text: "x" } });
      check("⑤ 不存在的任务续跑 → 404", r404a.status === 404, `status=${r404a.status}`);
      check("⑥ 不存在的任务下达指令 → 404", r404b.status === 404, `status=${r404b.status}`);

      // ═══════════════ ⑦ 待确认卡接口：**HTTP 路由必须真的能打到** ═══════════════
      // 实测事故 job-4dee7f：`POST /api/jobs/<id>/gates/<gateId>/decide` 的路由条件被写成"5 段"（实际是 6 段）
      // → 永远匹配不上 → 客户端点「通过/让模型改/驳回」拿 **405**，点什么都没用、卡一直挂 pending、闹钟一直响。
      // 这里从 **HTTP 层**锁死：列表 200 / 决定 200 且真落盘 / 假 gateId 400（而不是 405）。
      conductorReply = () => ({ say: "（mock）done", calls: [], done: true }); // 通过后会续跑 → 让它立刻 done，别卡住
      const beforeList = await httpReq(PORT, `/api/jobs/${jobId}/gates`);
      check("⑦ 闸门列表 GET 200（gates 是数组）", beforeList.status === 200 && Array.isArray(beforeList.json?.gates), `status=${beforeList.status}`);
      await writeState(jobId, "gates.json", {
        gates: [{ gateId: "gate-video-seg-1", step: "video", scope: "seg-1", status: "pending", artifacts: [], explain: "第 1 段已出片，请确认", askedAt: new Date().toISOString(), decidedAt: "", note: "", by: "" }],
      });
      const listed = await httpReq(PORT, `/api/jobs/${jobId}/gates`);
      check("⑦ 待确认卡如实列出（pendingCount=1）", listed.json?.pendingCount === 1, JSON.stringify(listed.json?.pendingCount));
      const decBad = await httpReq(PORT, `/api/jobs/${jobId}/gates/gate-nope/decide`, { method: "POST", body: { decision: "approve" } });
      check("⑦ 不存在的卡 → 400 如实拒绝（**不是 405**＝路由真打到了）", decBad.status === 400, `status=${decBad.status}`);
      const dec = await httpReq(PORT, `/api/jobs/${jobId}/gates/gate-video-seg-1/decide`, { method: "POST", body: { decision: "approve" } });
      check("⑦ **决定接口真的能打到**（POST .../gates/<id>/decide → 200）", dec.status === 200 && dec.json?.ok === true, `status=${dec.status} body=${JSON.stringify(dec.json || {}).slice(0, 90)}`);
      const afterList = await httpReq(PORT, `/api/jobs/${jobId}/gates`);
      check("⑦ 决定已落盘（status=approved、pendingCount=0）", afterList.json?.pendingCount === 0, JSON.stringify(afterList.json?.gates));
      const ln3 = await fs.readFile(path.join(jobDir(jobId), "log.ndjson"), "utf8");
      check("⑦ 日志如实记 job:gate-decide", ln3.split("\n").some((l) => l.includes('"gate-decide"')));
      conductorReply = () => ({ say: "（mock）done", calls: [], done: false });
    }
    try { child.kill(); } catch { /* */ }

    // ═══════════════ ⑧ 零提交证据（后）═══════════════
    HR("⑧ 零提交证据：只读探测真实节点 /queue（后）");
    const afterQ = {};
    for (const u of realNodes) { afterQ[u] = await queueProbe(u); console.log(`  ${u} → ${JSON.stringify(afterQ[u])}`); }
    check("⑧ 真实节点队列前后一致（全程零提交）", realNodes.every((u) => JSON.stringify(beforeQ[u]) === JSON.stringify(afterQ[u])), JSON.stringify({ before: beforeQ, after: afterQ }));
  } finally {
    await fs.writeFile(V2_SETTINGS_FILE, settingsSnapshot, "utf8").catch(() => {});
    for (const j of created) await rmJob(j);
    await new Promise((r) => mock.server.close(r));
  }

  HR(`结论：${failures === 0 ? "全部断言通过" : `有 ${failures} 条未通过`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
