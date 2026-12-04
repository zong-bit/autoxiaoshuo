// 拍法技能「渐进式加载」验证（**全程零提交 ComfyUI**，只用本地 mock LLM）。
//
// 口径（本脚本锁的是**新意图**，不是旧的非渐进行为）：
//   ① 索引与真实文件一致：遍历 prompts/skills/ → 每个文件在索引里有且只有一行；索引每行指向的文件存在；
//      三份顶层规范（usage_instructions / h3_shooting_rules / director_skill）也在索引里。
//   ② read_skill（渐进式加载的**唯一入口**）：合法读取与磁盘**逐字节一致**；不存在 → 如实报错并列出可用名；
//      越界路径 → 拒绝 + 记日志（read-denied）；**没有该工具的 agent 调它 → 被拒**。
//   ③ 装配：开工具的环节 system = 【技能索引】+【硬条款】（**不含技能正文**）；不开工具的环节（roles/scenes/props/
//      segment/transitions）仍内联技能正文；给改造前后 enrich system 的**字节数对比**。
//   ④ 按段条件技能：程序**只按 mode 点名**该读哪个（武戏→08h、环境→08f、文戏→不点名）。
//   ⑤ 端到端（真原文段，mock 模型）：enrich **自己调 read_skill** 后才产出 prompt.h3.txt。
//   ⑥ 三条内容口径（无实体说话人 / 复杂场景拆段 / 走位）仍在提示词里（不因本次改造丢失）。
//   ②a-2 剧本改写技能（2026-10-08 用户定）：director_skill.txt 绑到 script 环节 + 提示词点死"开工前先 read_skill"；
//      「原文里没有引号的文字不是台词」同时写进 enrich 与 qc:segment。
import { useMockLlm } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { V2_ROOT, stateFile, jobDir, logFile } from "../lib/paths.js";
import { loadSettings, publicSettings } from "../lib/settings.js";
import { writeState, readTextState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";
import { runEnrich } from "../lib/enrich.js";
import { runQc } from "../lib/qc.js";
import { readSession } from "../lib/agentSession.js";
import { SKILL_FILES, SKILLS_DIR, REGULATION_FILES, AGENT_SKILLS, skillIndexNotes, agentSkillDirectives } from "../lib/skills.js";
import { readSkillTool, resolveSkillPath } from "../lib/agentTools.js";
import { subAgentToolRunner, agentUsesTools } from "../lib/subAgentTools.js";

const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────────────────────── mock LLM（anthropic /v1/messages；按 system 路由）─────────────────────────
const captures = [];
const EMPTY_SECTIONS = () => ({
  subject_definitions: "（mock）主体", summary: "（mock）摘要", retention_analysis: "（mock）变化",
  detailed_description: "（mock）镜头", overall_soundscape: "（mock）环境音", non_diegetic_music: "无背景音乐",
});
let enrichReply = () => ({ segment: 1, refImages: [], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
let segmentReply = () => ({ segments: [] });
let qcReply = () => ({ verdict: "pass", summary: "（mock）", fixes: [], escalations: [] });
let transitionsReply = () => ({ transitions: [] });
// 端到端用：为 true 时 enrich 先回一个 read_skill 工具调用，拿到【工具结果】后再给最终 JSON。
let enrichUseReadSkill = false;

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
      const user = textOf(msgs[msgs.length - 1]?.content) || "";
      captures.push({ system, user, at: new Date().toISOString() });
      let content;
      if (system.includes("段产物的终检")) content = JSON.stringify(qcReply());
      else if (system.includes("段内细化 agent")) {
        const gotToolResult = user.includes("【工具结果");
        content = JSON.stringify(enrichUseReadSkill && !gotToolResult
          ? { tool_calls: [{ tool: "read_skill", args: { name: "08h-combat.md" } }] }
          : enrichReply());
      } else if (system.includes("转场设计 agent")) content = JSON.stringify(transitionsReply());
      else if (system.includes("分段工程师")) content = JSON.stringify(segmentReply());
      else if (system.includes("选角指导")) content = JSON.stringify({ characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", wardrobe: "x", age: "", height: "", build: "x", voiceOnly: false, image: { id: "role-宗馨薇", kind: "角色参考图", usage: "u", prompt: "p" } }], skipped: [] });
      else if (system.includes("场景设计师")) content = JSON.stringify({ scenes: [{ name: "雨夜巷子", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x", image: { id: "scene-雨夜巷子", kind: "场景底图", usage: "u", prompt: "p" } }] });
      else if (system.includes("道具师")) content = JSON.stringify({ props: [], skipped: [] });
      else content = JSON.stringify({ say: "（mock）", calls: [], done: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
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
const REF_OK = { id: "role-宗馨薇", kind: "角色参考图", usage: "u", prompt: "p" };
async function seedJob(jobId, { story, segments }) {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeText(jobId, "story.txt", story);
  await writeState(jobId, "segments.json", { segments });
  await writeState(jobId, "scenes.json", { scenes: [{ name: "雨夜巷子", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x", image: { id: "scene-雨夜巷子", kind: "场景底图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", wardrobe: "x", age: "", height: "", build: "x", voiceOnly: false, image: REF_OK }] });
  await writeState(jobId, "props.json", { props: [] });
  await writeText(jobId, "segments/1/prompt.h3.txt", "subject_definitions：x\nsummary：x\nretention_analysis：x\ndetailed_description：她躲在垃圾桶旁边，面壁。\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n");
  await writeState(jobId, "segments/1/refs.json", { segment: 1, scene: "雨夜巷子", refs: [{ name: "宗馨薇", type: "character", usage: "u" }], missing: [], notes: "", issues: [], continuity: null });
}

// ───────────────────────── 捕获工具 ─────────────────────────
const mark = () => captures.length;
const capturesOf = (sub, since = 0) => captures.slice(since).filter((c) => c.system.includes(sub));
const lastSystem = (sub, since = 0) => { const a = capturesOf(sub, since); return a.length ? a[a.length - 1].system : ""; };
const lastUser = (sub, since = 0) => { const a = capturesOf(sub, since); return a.length ? a[a.length - 1].user : ""; };

// 直接读 log.ndjson（测试侧小工具；与其它 verify 脚本同口径）。
async function readLogEvents(jobId) {
  let text = "";
  try { text = await fs.readFile(logFile(jobId), "utf8"); } catch { return []; }
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

// 旧装配的**忠实重建**（仅用于"改造前后字节数对比"；不参与生产逻辑）：
// 旧 enrich system = enrich.txt + 静态技能正文(8 份) + 三份规范正文 + 工具协议，逐段 `\n\n` 拼接。
const OLD_ENRICH_STATIC = ["06-consistency-lock.md", "07-acting.md", "00-lens-language.md", "08-shot-design.md", "10-camera-terms.md", "11-script-craft.md", "13-character-consistency.md", "14-prompt-debugging.md"];
const OLD_HARD_FILES = ["usage_instructions.txt", "director_skill.txt", "h3_shooting_rules.txt"];
async function oldEnrichSystem(toolsDoc) {
  const skillBlocks = [];
  for (const name of OLD_ENRICH_STATIC) {
    const body = String(await fs.readFile(path.join(SKILLS_DIR, name), "utf8").catch(() => "")).trim();
    if (body) skillBlocks.push(`【技能：skills/${name}】\n${body}`);
  }
  const hardBlocks = [];
  for (const name of OLD_HARD_FILES) {
    const body = String(await fs.readFile(path.join(V2_ROOT, "prompts", name), "utf8").catch(() => "")).trim();
    if (body) hardBlocks.push(`【硬约束：${name}】\n${body}`);
  }
  const enrichPrompt = await fs.readFile(path.join(V2_ROOT, "prompts", "agents", "enrich.txt"), "utf8");
  return [enrichPrompt, skillBlocks.join("\n\n"), hardBlocks.join("\n\n"), toolsDoc].filter(Boolean).join("\n\n");
}

async function main() {
  const base = await loadSettings({ force: true });
  const mock = await startMock();
  const settings = JSON.parse(JSON.stringify(publicSettings(base)));
  settings.compute = { nodes: [] };
  useMockLlm(settings, `http://127.0.0.1:${mock.port}/v1`, { apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false });
  const ctx = (jobId) => ({ jobId, settings, signal: null, round: 1 });

  // ═══════════════ ① 索引与真实文件一致性 ═══════════════
  HR("① 索引一致性：skills/ 下每个技能在索引里有且只有一行；索引每行指向的文件存在；三份规范也在索引里");
  const indexText = skillIndexNotes();
  check("① 索引（prompts/skills/index.md）非空", indexText.length > 0, `${indexText.length} 字`);
  const rows = indexText.split("\n")
    .map((line) => (line.match(/^\|\s*([^\s|]+\.(?:md|txt))\s*\|/) || [])[1])
    .filter(Boolean);
  const rowCount = new Map();
  for (const r of rows) rowCount.set(r, (rowCount.get(r) || 0) + 1);
  const dirSk = (await fs.readdir(SKILLS_DIR)).filter((n) => n.endsWith(".md") && n !== "index.md").sort();
  for (const f of dirSk) {
    check(`① skills/${f} 在索引里有且只有一行`, rowCount.get(f) === 1, `行数=${rowCount.get(f) || 0}`);
  }
  for (const f of REGULATION_FILES) check(`① 规范 ${f} 在索引里有且只有一行`, rowCount.get(f) === 1, `行数=${rowCount.get(f) || 0}`);
  // 反向：索引里每行指向的文件必须真实存在（skills/ 或 prompts/ 根）
  const missing = [];
  for (const r of new Set(rows)) {
    const p = REGULATION_FILES.includes(r) ? path.join(V2_ROOT, "prompts", r) : path.join(SKILLS_DIR, r);
    const st = await fs.stat(p).catch(() => null);
    if (!st || !st.isFile()) missing.push(r);
  }
  check("① 索引里每一行都指向一个真实存在的文件", missing.length === 0, missing.join(",") || "全部存在");
  check("① 索引覆盖目录里全部技能（不含索引自身）", dirSk.every((f) => rowCount.get(f) === 1));

  // 技能文件存在且非空（在册清单；动态扫描）
  for (const f of SKILL_FILES) {
    const p = path.join(SKILLS_DIR, f);
    let bytes = 0; try { bytes = (await fs.stat(p)).size; } catch { /* */ }
    check(`① skills/${f} 存在且非空`, bytes > 0, `${bytes} B`);
  }

  // ═══════════════ ② 装配：索引常驻 + 按需读 ═══════════════
  HR("② 装配：开工具的环节 system＝【索引+硬条款】（不含技能正文）；不开工具的环节仍内联；条件技能只按 mode 点名");
  const job = `skills-wire-${STAMP}`;
  const WIRE_SEGS = [
    { index: 1, startUnit: 1, endUnit: 3, scene: "雨夜巷子", mode: "文戏", title: "躲进垃圾桶", summary: "宗馨薇躲进垃圾桶", estSeconds: 15 },
    { index: 2, startUnit: 4, endUnit: 5, scene: "雨夜巷子", mode: "文戏", title: "追击者追过", summary: "追击者从巷口追过去", estSeconds: 10 },
  ];
  await seedJob(job, {
    story: "宗馨薇跑进巷子。脑内的声音说：「往左。」她躲进垃圾桶里。追击者从巷口追过去。",
    segments: WIRE_SEGS,
  });
  segmentReply = () => ({ segments: WIRE_SEGS });
  let m = mark();
  await callAgent({ role: "roles", task: "提取角色" }, ctx(job));
  await callAgent({ role: "scenes", task: "提取场景" }, ctx(job));
  await callAgent({ role: "props", task: "提取道具" }, ctx(job));
  await callAgent({ role: "segment", task: "切段" }, ctx(job));
  transitionsReply = () => ({ transitions: [{ index: 1, technique: "硬切", description: "d", reason: "r", bridgeNeed: "不需要", bridgeNeedReason: "b", directing: "g", imagePrompt: "" }] });
  await callAgent({ role: "transitions", task: "转场设计" }, ctx(job));
  enrichReply = () => ({ segment: 1, refImages: [{ name: "雨夜巷子", type: "scene", usage: "环境基准" }], sections: EMPTY_SECTIONS(), missing: [], notes: "" });
  await runEnrich({ segment: 1 }, ctx(job));

  // ②a 不开工具的环节：技能正文仍内联（它们没有 read_skill 入口）
  const INLINE = [
    ["选角指导", "roles", "06-consistency-lock.md"],
    ["场景设计师", "scenes", "05-script-polish.md"],
    ["道具师", "props", "06-consistency-lock.md"],
    // 分段已拆两步（2026-10-24）：切段步（分段师）内联 04-scene-budget；标注步只做字段映射、不绑技能。
    ["只决定怎么切", "segment", "04-scene-budget.md"],
    ["转场设计 agent", "transitions", "09-continuity.md"],
  ];
  for (const [sub, name, file] of INLINE) {
    const sys = lastSystem(sub, m);
    check(`②a ${name}（无 read_skill 入口）system 仍内联技能正文 skills/${file}`, sys.includes(`【技能：skills/${file}】`), `${sys.length} 字`);
    check(`②a ${name} 有工具循环=${agentUsesTools(name)}（应为 false）`, agentUsesTools(name) === false);
  }

  // ②a-2 剧本这一步＝**结构映射**（2026-10-11 用户定：用户直接给剧本，script 不再改写）
  HR("②a-2 剧本结构映射：script 不再绑创作技能；提示词点死『只做映射、不改写』");
  const scriptPromptText = await fs.readFile(path.join(V2_ROOT, "prompts", "agents", "script.txt"), "utf8");
  check("②a-2 AGENT_SKILLS.script 不再绑创作技能（director_skill/05/11 已摘）",
    (AGENT_SKILLS.script || []).length === 0, JSON.stringify(AGENT_SKILLS.script));
  check("②a-2 script 提示词写明『只做结构映射、不做创作』",
    scriptPromptText.includes("只做结构映射") && scriptPromptText.includes("不做创作"));
  check("②a-2 script 提示词写明不改写：台词逐字保留",
    scriptPromptText.includes("逐字保留") && scriptPromptText.includes("不改写"));
  check("②a-2 script 提示词点死口型模式直接读剧本标记（OS/画外音）",
    scriptPromptText.includes("【角色名 OS】") && scriptPromptText.includes("画外音"));
  const enrichPromptText = await fs.readFile(path.join(V2_ROOT, "prompts", "agents", "enrich.txt"), "utf8");
  const qcSegPromptText = await fs.readFile(path.join(V2_ROOT, "prompts", "qc", "segment.txt"), "utf8");
  check("②a-2 enrich 提示词含『剧本里没有对白标记的文字不是台词』（默数/心理不许写成 <d>）",
    enrichPromptText.includes("剧本里没有对白标记的文字不是台词"));
  check("②a-2 qc:segment 提示词含同一条判据（命中即判需修正）",
    qcSegPromptText.includes("剧本里没有说话人标记/引号的文字"));

  // ②a-3 技能点名（2026-10-09 用户报障：登记 ≠ 实际加载——sound 登记了技能却一次没读）：
  //   程序按 AGENT_SKILLS 在**当轮事实**里点名"开工先读"；只有开了 read_skill 且有登记的环节出文本。
  HR("②a-3 技能点名：agentSkillDirectives 只对开工具且有登记的环节出文本；callAgent / runQc 真的注入了");
  check("②a-3 script（无登记技能，纯结构映射）不出点名文本",
    !agentSkillDirectives("script").includes("read_skill("), agentSkillDirectives("script").slice(0, 80));
  check("②a-3 sound 点名含 14-prompt-debugging.md", agentSkillDirectives("sound").includes("14-prompt-debugging.md"));
  check("②a-3 qc:segment 点名含 14/10", agentSkillDirectives("qc:segment").includes("14-prompt-debugging.md") && agentSkillDirectives("qc:segment").includes("10-camera-terms.md"));
  // 2026-10-11 审计：enrich 过去在 AGENT_SKILLS 里**无登记**（＝15-image-edit / 07-acting 从未被点名加载），
  //   现在补上登记、并由 enrich.js 自己把点名注入当轮事实（enrich 走 runEnrich、不经 callAgent）。
  // 2026-10-12：表演（07）从 enrich **拆出**到 `enrich:acting`（每轮只读一个技能、只做一方面）。
  check("②a-3 enrich 点名含 15-image-edit.md、且**不再**含 07-acting.md（表演已拆出）",
    agentSkillDirectives("enrich").includes("15-image-edit.md") && !agentSkillDirectives("enrich").includes("07-acting.md"),
    agentSkillDirectives("enrich").slice(0, 120));
  check("②a-3 表演细化 `enrich:acting` 绑了 07-acting.md（内联进 system）",
    (AGENT_SKILLS["enrich:acting"] || []).includes("07-acting.md"), JSON.stringify(AGENT_SKILLS["enrich:acting"] || null));
  // 端到端：runEnrich 真的把 enrich 点名注入当轮事实（不只在函数层能拼出文本）
  check("②a-3 runEnrich 当轮事实真注入 enrich 点名（含 15-image-edit.md）",
    lastUser("段内细化 agent", m).includes("15-image-edit.md") && lastUser("段内细化 agent", m).includes("【技能点名"));
  check("②a-3 roles（内联类，正文已在 system）不出文本", agentSkillDirectives("roles") === "");
  check("②a-3 conductor（无登记）不出文本", agentSkillDirectives("conductor") === "");
  check("②a-3 空名不出文本", agentSkillDirectives("") === "");
  // callAgent 路径：script 被真实调用时，当轮事实里带【技能点名】（mock 无 script 分支会解析失败——不影响捕获 user）
  const mSd = mark();
  await callAgent({ role: "script", task: "写第 1 场" }, ctx(job));
  check("②a-3 callAgent(script)（无登记技能，纯结构映射）当轮事实**不含**【技能点名】", !lastUser("编剧", mSd).includes("【技能点名"));
  // runQc 路径：qc:segment 被真实调用时同样注入
  const jobSd = `skills-directive-${STAMP}`;
  await seedJob(jobSd, { story: "她躲进垃圾桶里。", segments: [{ index: 1, startUnit: 1, endUnit: 1, scene: "雨夜巷子", mode: "文戏", title: "t", summary: "s", estSeconds: 15 }] });
  const mQd = mark();
  await runQc({ role: "qc:segment", segment: 1 }, ctx(jobSd));
  // 段质检 2026-10-27 起**不给自己翻文件**（材料已全给），所以当轮事实里**不该**再点名技能（没有 read_skill 入口）。
  check("②a-3 runQc(qc:segment) 不开工具 → 当轮事实不含【技能点名】", !lastUser("段产物的终检", mQd).includes("【技能点名"));

  // ②b 开工具的环节（enrich）：system 含索引 + 硬条款，**不含任何技能正文**
  const enrichSys = lastSystem("段内细化 agent", m);
  check("②b enrich system 含【技能索引】（提示何时读哪份）", enrichSys.includes("技能索引") && enrichSys.includes("什么时候该读它"), `${enrichSys.length} 字`);
  check("②b enrich system 含【硬条款】（每次都在的铁律）", enrichSys.includes("【硬条款") && enrichSys.includes("台词铁律") && enrichSys.includes("事实铁律"));
  check("②b enrich system **不含技能正文**（无 【技能：skills/…】 块）", !enrichSys.includes("【技能：skills/"));
  check("②b enrich system 不含技能正文特征句（08h:相邻两个节点不得同类型 / 07附:动作与原文事实）",
    !enrichSys.includes("相邻两个节点不得同类型") && !enrichSys.includes("附：动作与原文事实（v2）"));
  check("②b enrich 有 read_skill 入口（runEnrich 注入了工具循环）", agentUsesTools("enrich") === true);

  // ②c 反例：文戏段不点名 08h/08f
  check("②c enrich（文戏段）当轮 facts 不点名 08h/08f", !lastUser("段内细化 agent", m).includes("08h-combat.md") && !lastUser("段内细化 agent", m).includes("08f-still-motion.md"));

  // ②d 条件技能：程序只按 mode 点名
  HR("②d 条件技能：程序**只按 seg.mode 点名**该读哪个（内容判断仍归 agent）");
  const jobW = `skills-combat-${STAMP}`;
  await seedJob(jobW, { story: "甲与乙交手。", segments: [{ index: 1, startUnit: 1, endUnit: 1, scene: "雨夜巷子", mode: "武戏", title: "交手", summary: "两人交手", estSeconds: 15 }] });
  const mW = mark();
  await runEnrich({ segment: 1 }, ctx(jobW));
  const wUser = lastUser("段内细化 agent", mW);
  const iW = wUser.indexOf("read_skill(\"08h-combat.md\")");
  console.log(`  武戏段 enrich facts 片段：${iW >= 0 ? wUser.slice(Math.max(0, iW - 40), iW + 60).replace(/\n+/g, " ") : "(未找到)"}`);
  check("②d 武戏段 → facts 点名 read_skill(\"08h-combat.md\")", wUser.includes("read_skill(\"08h-combat.md\")") && wUser.includes("武戏"));
  check("②d 武戏段 → facts 不点名 08f", !wUser.includes("08f-still-motion.md"));

  const jobE = `skills-env-${STAMP}`;
  await seedJob(jobE, { story: "雨落在空巷里。", segments: [{ index: 1, startUnit: 1, endUnit: 1, scene: "雨夜巷子", mode: "环境", title: "空巷", summary: "雨夜空巷", estSeconds: 15 }] });
  const mE = mark();
  await runEnrich({ segment: 1 }, ctx(jobE));
  const eUser = lastUser("段内细化 agent", mE);
  check("②d 纯环境段 → facts 点名 read_skill(\"08f-still-motion.md\")", eUser.includes("read_skill(\"08f-still-motion.md\")") && eUser.includes("环境"));
  check("②d 纯环境段 → facts 不点名 08h", !eUser.includes("08h-combat.md"));
  check("②d 文戏段 → 两个都不点名（已在前面的 ②c 断言）", true);

  // ═══════════════ ③ read_skill：逐字节 / 报错列名 / 越界拒绝 / 无入口被拒 ═══════════════
  HR("③ read_skill（渐进式加载的唯一入口）：合法逐字节一致 / 不存在如实报错+列名 / 越界拒绝+日志 / 无入口被拒");
  const skillFile = path.join(SKILLS_DIR, "07-acting.md");
  const diskText = await fs.readFile(skillFile, "utf8");
  const diskBytes = Buffer.byteLength(diskText);
  const okRead = await readSkillTool({ name: "07-acting.md" }, ctx(job));
  check("③ 合法读取：ok + 返回正文与磁盘**逐字节一致**", okRead.ok === true && okRead.text === diskText && okRead.bytes === diskBytes, `bytes=${okRead.bytes}/${diskBytes}`);
  const okReg = await readSkillTool({ name: "usage_instructions.txt" }, ctx(job));
  check("③ 合法读取规范（usage_instructions.txt）与磁盘一致", okReg.ok === true && okReg.text === (await fs.readFile(path.join(V2_ROOT, "prompts", "usage_instructions.txt"), "utf8")));
  const okPrefix = await readSkillTool({ name: "skills/08h-combat.md" }, ctx(job));
  check("③ 宽容写法（带 skills/ 前缀）也能读", okPrefix.ok === true && okPrefix.name === "08h-combat.md");

  const notFound = await readSkillTool({ name: "99-nonexistent.md" }, ctx(job));
  check("③ 不存在：如实报错 + 列出可用技能名（不编）",
    notFound.ok === false && String(notFound.error).includes("99-nonexistent.md") && Array.isArray(notFound.available)
    && notFound.available.includes("08h-combat.md") && notFound.available.includes("usage_instructions.txt"),
    `available=${(notFound.available || []).length} 项`);

  const escape = await readSkillTool({ name: "../package.json" }, ctx(job));
  const escape2 = await readSkillTool({ name: "prompts/skills/../../package.json" }, ctx(job));
  check("③ 越界路径：拒绝（denied=true，两个写法都拒）", escape.ok === false && escape.denied === true && escape2.ok === false && escape2.denied === true);
  const deniedLog = (await readLogEvents(job)).filter((e) => e.type === "agent-tool" && e.event === "read-denied" && e.tool === "read_skill");
  check("③ 越界被拒**如实记日志**（event=read-denied、口径同 write-denied）", deniedLog.length >= 2, `read-denied 事件=${deniedLog.length}`);
  check("③ 越界错误里写清了白名单范围", String(escape.error).includes("prompts/skills/"));

  const noEntry = await subAgentToolRunner({ jobId: job, round: 1 }, "segment")({ tool: "read_skill", args: { name: "08h-combat.md" } });
  check("③ 没有该工具的 agent（segment）调 read_skill → 被拒", noEntry.ok === false && noEntry.denied === true && String(noEntry.error).includes("segment"));
  check("③ 被拒也记日志（segment 的 read-denied）",
    (await readLogEvents(job)).some((e) => e.event === "read-denied" && e.tool === "read_skill" && String(e.by || "").includes("segment")));
  check("③ resolveSkillPath 白名单判据直测", resolveSkillPath("08h-combat.md").ok === true && resolveSkillPath("直接读仓库：../../lib/skills.js").ok === false);

  // ═══════════════ ④ 端到端 mock：enrich 自己调 read_skill 后产出 prompt.h3.txt + 字节数前后对比 ═══════════════
  HR("④ 端到端（真实原文段，mock）：enrich **自己调 read_skill** → 产出 prompt.h3.txt；顺带 system 字节数前后对比");
  const jobE2E = `skills-e2e-${STAMP}`;
  await seedJob(jobE2E, {
    story: "宗馨薇跑进巷子。甲与乙交手，甲先出拳，乙侧身挡住。",
    segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "雨夜巷子", mode: "武戏", title: "交手", summary: "两人交手", estSeconds: 15 }],
  });
  enrichUseReadSkill = true;
  enrichReply = () => ({ segment: 1, refImages: [{ name: "雨夜巷子", type: "scene", usage: "环境基准" }], sections: {
    subject_definitions: "（端到端 mock）主体", summary: "雨夜巷子里两人交手", retention_analysis: "开始交手",
    detailed_description: "本段共 1 个镜头。[Shot 1] 相机在侧面中景……", overall_soundscape: "雨声与人声", non_diegetic_music: "无背景音乐",
  }, missing: [], notes: "已按 08h 核对动作链" });
  const mE2E = mark();
  const e2e = await runEnrich({ segment: 1 }, ctx(jobE2E));
  enrichUseReadSkill = false;
  const h3 = (await readTextState(jobE2E, "segments/1/prompt.h3.txt")).text || "";
  console.log(`  产物片段：${h3.split("\n").find((l) => l.startsWith("detailed_description")) || h3.slice(0, 80)}`);
  check("④ enrich 端到端 ok 且产出 prompt.h3.txt（六段）", e2e.ok === true && h3.includes("detailed_description") && h3.includes("non_diegetic_music"));
  const sess = await readSession(jobE2E, "enrich");
  const asstCall = sess.entries.find((e) => e.role === "assistant" && e.text.includes("read_skill"));
  check("④ enrich **自己发了 read_skill 工具调用**（assistant 里可见）", Boolean(asstCall) && asstCall.text.includes("08h-combat.md"));
  const toolMsg = sess.entries.filter((e) => e.role === "user" && e.text.includes("【工具结果")).pop();
  let toolRes = null;
  if (toolMsg) { try { toolRes = JSON.parse(toolMsg.text.slice(toolMsg.text.indexOf("[")))[0]; } catch { toolRes = null; } }
  const combatDisk = await fs.readFile(path.join(SKILLS_DIR, "08h-combat.md"), "utf8");
  check("④ 工具结果里 read_skill 返回的正文与磁盘**逐字节一致**",
    Boolean(toolRes) && toolRes.tool === "read_skill" && toolRes.ok === true && toolRes.result?.text === combatDisk,
    toolRes ? `bytes=${toolRes.result?.bytes}` : "未拿到工具结果");
  const e2eFirstUser = capturesOf("段内细化 agent", mE2E)[0]?.user || "";
  check("④ enrich 当轮确实点名了 08h（facts）", e2eFirstUser.includes("read_skill(\"08h-combat.md\")"));

  // ④b 改造前后 enrich system 对比（同一套 mock/夹具；同时给"字符数"与"UTF-8 字节数"）
  const toolsDoc = (await import("../lib/subAgentTools.js")).subAgentToolsDoc("enrich");
  const before = await oldEnrichSystem(toolsDoc);
  const after = enrichSys; // ② 里那次 enrich 的**真实 system**（同一套 mock/夹具）
  const bB = Buffer.byteLength(before, "utf8");
  const aB = Buffer.byteLength(after, "utf8");
  console.log(`  改造前 enrich system = ${before.length} 字 / ${bB} 字节（enrich.txt + 8 份静态技能正文 + 3 份规范正文 + 工具协议）`);
  console.log(`  改造后 enrich system = ${after.length} 字 / ${aB} 字节（enrich.txt + 索引 + 硬条款 + 工具协议）`);
  console.log(`  降幅：字符 ${(((before.length - after.length) / before.length) * 100).toFixed(1)}% ；字节 ${(((bB - aB) / bB) * 100).toFixed(1)}%`);
  check("④ 改造后 enrich system 显著变小（字符 < 改造前的 50%）", after.length < before.length * 0.5, `${before.length} → ${after.length} 字`);
  check("④ 改造后 enrich system 显著变小（UTF-8 字节 < 改造前的 50%）", aB < bB * 0.5, `${bB} → ${aB} 字节`);
  check("④ 改造后 enrich system 不含技能正文（再次断言）", !after.includes("【技能：skills/"));

  // ═══════════════ ⑤ 三条内容口径仍在提示词里（不因改造丢失） ═══════════════
  HR("⑤ 内容口径仍在提示词里：无实体说话人＋画外音三行 / 复杂场景拆段 / 走位");
  const usage = await fs.readFile(path.join(V2_ROOT, "prompts", "usage_instructions.txt"), "utf8");
  const enrichPrompt = await fs.readFile(path.join(V2_ROOT, "prompts", "agents", "enrich.txt"), "utf8");
  check("⑤ usage_instructions 写明「没有实体但会说话的角色是独立角色」", usage.includes("没有实体但会说话的角色，是独立角色") || usage.includes("这类**没有实体但会说话的角色，是独立角色**"));
  check("⑤ usage_instructions 写明无实体说话者用独立 Subject/声线 + 画外音三行", usage.includes("独立的 `<Subject N>` 与独立声线") && usage.includes("画外音三行格式"));
  check("⑤ usage_instructions 写明「单人场景禁止画外音」不适用于存在无实体对话者", usage.includes("只要本段原文存在无实体对话者") && usage.includes("更不许把它整段丢掉"));
  check("⑤ enrich 提示词写明「无实体角色＝独立角色」+ 画外音三行 + 不许丢台词", enrichPrompt.includes("无实体角色＝独立角色") && enrichPrompt.includes("<Subject N> (SN) says:") && enrichPrompt.includes("更不许因为\"无实体/独白\"把台词整段丢掉"));
  const jobV = `skills-voice-${STAMP}`;
  await seedJob(jobV, { story: "宗馨薇独自走着。脑内的声音说：「往左。」她转向左边。", segments: [{ index: 1, startUnit: 1, endUnit: 3, scene: "雨夜巷子", mode: "文戏", title: "脑内声音", summary: "宗馨薇与脑内声音对话", estSeconds: 15 }] });
  enrichReply = () => ({
    segment: 1,
    refImages: [{ name: "宗馨薇", type: "character", usage: "主角身份" }, { name: "雨夜巷子", type: "scene", usage: "环境基准" }],
    sections: {
      subject_definitions: "宗馨薇作为主角身份与服装参考（角色，<Picture 1>）；脑内声音作为无实体说话者（voiceOnly，不占画面，<Subject 2>）。",
      summary: "雨夜巷子里，宗馨薇在脑内声音指引下转向。",
      retention_analysis: "宗馨薇开始沿巷子行走；脑内声音开始说话。",
      detailed_description: "画外音\n<Subject 2> (S2) says:\n<d>[Chinese]往左。</d> 宗馨薇（S1）头转向左侧并迈步。",
      overall_soundscape: "雨声持续；一声人声自画外传来。",
      non_diegetic_music: "无背景音乐",
    },
    missing: [], notes: "脑内声音为 voiceOnly 独立角色，台词以画外音呈现，未丢弃。",
  });
  await runEnrich({ segment: 1 }, ctx(jobV));
  const h3v = (await readTextState(jobV, "segments/1/prompt.h3.txt")).text || "";
  check("⑤ 人声段 enrich 输入含角色表 voiceOnly 字段（无实体者可被判出）", lastUser("段内细化 agent").includes("voiceOnly") || enrichPrompt.includes("voiceOnly"));
  check("⑤ 产出提示词以画外音三行格式呈现无实体者台词", h3v.includes("画外音") && h3v.includes("says:") && h3v.includes("<d>[Chinese]"));
  check("⑤ 产出提示词含两个说话者（含无实体者各自声线编号）", h3v.includes("S2") && h3v.includes("S1"));
  check("⑤ 无实体者台词未被丢（原文「往左」在提示词里）", h3v.includes("往左"));

  // 分段已拆成「切段 + 标注」两步（segment.cut.txt / segment.annotate.txt），旧 segment.txt 已删。
  const segCut = await fs.readFile(path.join(V2_ROOT, "prompts", "agents", "segment.cut.txt"), "utf8");
  const segAnn = await fs.readFile(path.join(V2_ROOT, "prompts", "agents", "segment.annotate.txt"), "utf8");
  check("⑤ segment 提示词含「复杂场景可以、也应该拆成多段（单一目的原则）」", segCut.includes("复杂场景可以、也应该拆成多段"));
  check("⑤ segment 提示词含「每段只干一件事」的单一目的约束", segCut.includes("每段只干一件事"));
  check("⑤ segment 提示词含 mode 三值闭集", segAnn.includes("`文戏`") && segAnn.includes("`武戏`") && segAnn.includes("`环境`"));
  check("⑤ enrich 提示词含「藏身必须在容器/遮挡物之内或之后」", enrichPrompt.includes("藏身必须在容器/遮挡物之内或之后"));
  check("⑤ enrich 提示词含「朝向必须朝外、朝向威胁来源」", enrichPrompt.includes("朝向必须朝外、朝向威胁来源"));
  const qcPrompt = await fs.readFile(path.join(V2_ROOT, "prompts", "qc", "segment.txt"), "utf8");
  check("⑤ qc/segment 提示词含走位与无实体说话人判据", qcPrompt.includes("藏身要在遮挡物之内/之后") && qcPrompt.includes("背对威胁") && qcPrompt.includes("无实体说话人") && qcPrompt.includes("画外音三行"));

  // qc 就地修正（走位）真跑一次
  const jobQ1 = `skills-qc-fix-${STAMP}`;
  await seedJob(jobQ1, { story: "她躲进垃圾桶里。", segments: [{ index: 1, startUnit: 1, endUnit: 1, scene: "雨夜巷子", mode: "文戏", title: "t", summary: "s", estSeconds: 15 }] });
  qcReply = () => ({
    verdict: "fixed", summary: "第 9 条：藏身位置与朝向不合理，已就地修正。",
    fixes: [{ target: "section", section: "detailed_description", problem: "原句「她躲在垃圾桶旁边，面壁」把身体露在遮挡物之外、且对着墙——见提示词原句。", value: "她钻进垃圾桶内，头部朝外、视线落在巷口方向，右肩与一只手露在桶口外。" }],
    escalations: [],
  });
  const qc1 = await runQc({ role: "qc:segment", segment: 1 }, ctx(jobQ1));
  const fixedH3 = (await readTextState(jobQ1, "segments/1/prompt.h3.txt")).text || "";
  console.log(`  qc 结论：status=${qc1.status} 修正=${qc1.applied?.length || 0} 条`);
  check("⑤ qc:segment 判出并就地修正（fixed，改后含「钻进垃圾桶内」「朝外」）", qc1.status === "fixed" && fixedH3.includes("钻进垃圾桶内") && fixedH3.includes("朝外"));

  console.log(`\n==================== 结果：${failures === 0 ? "全部通过" : failures + " 项失败"} ====================`);
  await mock.server.close();
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
