// v0.9.7 验证（**全程 mock LLM + 零提交 ComfyUI**）：
//   A. script（剧本化）接线与事实注入：SUB_AGENTS.script 注册、提示词装载、产物落盘路径、
//      scriptFact 真的注入 segment / enrich 的当轮事实。
//   B. 技能接线（**渐进式加载**）：enrich 相关技能（06/07/00/08 + 10/11/13/14）都在【技能索引】里、
//      按需 read_skill 读；按段条件技能（08h/08f）由程序**只按 mode 点名**。
//   C. 真实原文端到端一次（mock 模型）：产出的段提示词有"跑不稳/几乎摔倒/扶墙/金属指头扣墙/顺势勾下"，
//      没有"专门撕/揣起来/往回/回头跑"；并贴 enrich 当轮输入里的原文。
//   D. 两条质检判据真触发（造违规夹具 → qc:segment 判需修正/升级）：①把次要结果升格为主动作；②反向移动。
//   E. 规则收敛后的落位（**通用原则，不含本例特制措辞**）：
//      · 唯一一份实现在 07-acting.md「附：动作与原文事实（v2）」（三条通用原则）；
//      · enrich.txt / script.txt / qc/segment.txt 不再各写一份带例子的同款；
//      · 全 prompts 目录不再出现本例特制词（指缝/专门撕/揣/回头跑/往回跑）作为规则文本。
//   F. 设置 ui.intervenePollSeconds：结构校验接受/拒绝 + 缺键补默认（幂等）。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { V2_ROOT, stateFile, jobDir } from "../lib/paths.js";
import { writeState, readState, readTextState } from "../lib/state.js";
import { callAgent, SUB_AGENTS } from "../lib/tools.js";
import { runEnrich } from "../lib/enrich.js";
import { runQc } from "../lib/qc.js";
import { AGENT_SKILLS, enrichModeSkillNotes, SKILL_FILES, skillIndexNotes } from "../lib/skills.js";
import { readSkillTool } from "../lib/agentTools.js";
import { scriptFact } from "../lib/pipelineFacts.js";
import { validateSettings, upgradeSettings } from "../lib/settings.js";

const STAMP = Date.now().toString(36);
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────── 真实原文（用户报的那一段；唯一事实来源）─────────
const STORY = "酸雨打下来，细得几乎看不见，落在身上不是湿，是一片毛刺。宗馨薇没命地往前跑。两条腿是同一副旧义腿，左腿那条装的时候没校准，回弹不对，踩下去要先想清楚；右腿走急了咔哒响，膝缝漏一线蓝光。她伸出右手扶住旁边湿漉漉的墙，右手那三根金属指头扣住墙面，指缝勾下几片旧广告，上面的人脸被雨水泡成一张张鬼。身后警报器还在叫，隔两条巷子，又近了一条。";

// ───────── mock LLM（anthropic /v1/messages；按 system 路由）─────────
const captures = [];
let enrichReply = () => ({ segment: 1, refImages: [], sections: {}, missing: [], notes: "" });
let segmentReply = () => ({ segments: [{ index: 1, startUnit: 1, endUnit: 5, scene: "西区小巷", mode: "文戏", title: "雨夜逃亡", summary: "宗馨薇在酸雨中奔跑", estSeconds: 15 }] });
function textOf(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) return content.filter((b) => b?.type === "text").map((b) => b.text).join("\n");
  return "";
}
// 质检 mock：按传入的「本段 H3 提示词」内容判——命中 v0.9.7 两条新判据就升级（内容判断在真实模型，这里只复现链路）。
function judgeQc(user) {
  const found = [];
  if (user.includes("专门撕") || user.includes("揣")) found.push("提示词含原文没有的动作/道具操作（停下专门撕下广告并揣起来）");
  if (user.includes("往回跑") || user.includes("回头跑") || user.includes("折返")) found.push("移动方向与原文矛盾（原文“没命地往前跑”，提示词却是往回/回头跑）");
  if (!found.length) return { verdict: "pass", summary: "（mock）未命中新判据", fixes: [], escalations: [] };
  return {
    verdict: "escalated",
    summary: `命中新判据：${found.join("；")}`,
    fixes: [],
    escalations: [{ problem: found.join("；"), needs: "rerun:enrich", reason: "按原文重写本段提示词（引原文句）" }],
  };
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
      if (system.includes("段产物的终检")) content = JSON.stringify(judgeQc(user));
      else if (system.includes("段内细化 agent")) content = JSON.stringify(enrichReply());
      else if (system.includes("分段标注师")) content = "@@段\n起句: 1\n止句: 5\n场景: 西区小巷\n角色: 宗馨薇\n模式: 文戏\n标题: 雨夜逃亡\n摘要: 宗馨薇在酸雨中奔跑\n时长: 15";
      else if (system.includes("分段师")) content = `第 1 段｜句子 1-5｜15 秒｜宗馨薇在酸雨中奔跑`;
      else if (system.includes("剧本整理员（Script Structurer）")) content = JSON.stringify({ scenes: [{ location: "西区小巷", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "△ 宗馨薇在窄巷里往前跑。" }] }] });
      else content = JSON.stringify({ say: "（mock）", calls: [], done: true });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}

const capOf = (sub, since = 0) => { const a = captures.slice(since).filter((c) => c.system.includes(sub)); return a.length ? a[a.length - 1] : { system: "", user: "" }; };
const mark = () => captures.length;
const body = (text) => `subject_definitions：x\nsummary：x\nretention_analysis：x\ndetailed_description：${text}\noverall_soundscape：x\nnon_diegetic_music：无背景音乐\n`;

// ───────── 数据准备 ─────────
async function writeText(jobId, rel, text) { const f = stateFile(jobId, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, text, "utf8"); }
async function seedJob(jobId, { promptText }) {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeText(jobId, "story.txt", STORY);
  await writeState(jobId, "segments.json", { segments: [{ index: 1, startUnit: 1, endUnit: 5, scene: "西区小巷", mode: "文戏", title: "雨夜逃亡", summary: "宗馨薇在酸雨中奔跑", estSeconds: 15 }] });
  await writeState(jobId, "scenes.json", { scenes: [{ name: "西区小巷", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x", image: { id: "scene-西区小巷", kind: "场景底图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", wardrobe: "x", age: "", height: "", build: "x", voiceOnly: false, image: { id: "role-宗馨薇", kind: "角色参考图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "props.json", { props: [] });
  await writeState(jobId, "script.json", { scenes: [{ location: "西区小巷", timeOfDay: "夜", intExt: "外", beats: [{ kind: "action", text: "△ 宗馨薇在窄巷里往前跑。" }, { kind: "action", text: "△ 她右手扶住湿墙，三根金属指头勾下几片旧广告。" }] }] });
  await writeText(jobId, "segments/1/prompt.h3.txt", promptText);
  await writeState(jobId, "segments/1/refs.json", { segment: 1, scene: "西区小巷", refs: [{ name: "宗馨薇", type: "character", usage: "u" }], missing: [], notes: "", issues: [], continuity: null });
}

async function main() {
  const mock = await startMock();
  const settings = {
    llm: { baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false },
    compute: { nodes: [] },
    agent: { toolRounds: 4 },
    generation: { defaultDuration: 15 },
  };
  const ctx = (jobId) => ({ jobId, settings, signal: null, round: 1 });
  try {
    // ═══════════════ A. script 接线与事实注入 ═══════════════
    HR("A. script（剧本化）接线：SUB_AGENTS 注册 / 提示词装载 / 产物落盘 / 事实注入 segment+enrich");
    check("A1 SUB_AGENTS.script 注册（prompt=agents/script.txt，output=script.json，key=scenes）",
      SUB_AGENTS.script?.prompt === "agents/script.txt" && SUB_AGENTS.script?.output === "script.json" && SUB_AGENTS.script?.key === "scenes",
      JSON.stringify(SUB_AGENTS.script));
    check("A2 AGENT_SKILLS.script 不再绑创作技能（纯结构映射；2026-10-11 用户定）",
      Array.isArray(AGENT_SKILLS.script) && AGENT_SKILLS.script.length === 0,
      (AGENT_SKILLS.script || []).join("+"));

    const jA = `v097-script-${STAMP}`;
    await seedJob(jA, { promptText: body("x") });
    const mA = mark();
    const res = await callAgent({ role: "script", task: "定稿剧本" }, ctx(jA));
    const scriptOnDisk = (await readState(jA, "script.json")).data;
    check("A3 script 子 agent 真跑一次 → 产物 script.json 落盘（scenes 数组）", res.ok === true && Array.isArray(scriptOnDisk?.scenes) && scriptOnDisk.scenes.length === 1);
    check("A4 script 请求 system 装载的是 agents/script.txt（正文 + 【技能索引】（改为按需读，不再内联技能正文））",
      capOf("剧本整理员（Script Structurer）", mA).system.includes("剧本整理员（Script Structurer）")
      && capOf("剧本整理员（Script Structurer）", mA).system.includes("技能索引") && !capOf("剧本整理员（Script Structurer）", mA).system.includes("【技能：skills/"),
      "system 片段：" + capOf("剧本整理员（Script Structurer）", mA).system.slice(0, 40).replace(/\n/g, " "));

    const sf = await scriptFact(jA);
    check("A5 scriptFact 读 script.json，事实文本含落盘路径 script.json", Boolean(sf) && sf.path === "script.json" && sf.text.includes("全片定稿剧本 script.json"));

    // 注入 segment
    const mSeg = mark();
    segmentReply = () => ({ segments: [{ index: 1, startUnit: 1, endUnit: 5, scene: "西区小巷", mode: "文戏", title: "雨夜逃亡", summary: "s", estSeconds: 15 }] });
    await callAgent({ role: "segment", task: "切段" }, ctx(jA));
    check("A6 segment 当轮事实真的注入编号句子与场景/角色清单（剧本已改为原文直供，不再附 script.json 全文）",
      capOf("分段师", mSeg).user.includes("【编号句子") && capOf("分段师", mSeg).user.includes("【场景表名称清单") && capOf("分段师", mSeg).user.includes("【角色表名称清单"),
      capOf("分段师", mSeg).user.includes("【编号句子") ? "命中" : "未命中");

    // 注入 enrich
    enrichReply = () => ({ segment: 1, refImages: [{ name: "宗馨薇", type: "character", usage: "主角" }, { name: "西区小巷", type: "scene", usage: "环境基准" }], sections: {
      subject_definitions: "宗馨薇作为主角身份与服装参考（角色，<Picture 1>）",
      summary: "雨夜里，宗馨薇在窄巷中往前跑，义腿回弹不对、重心不稳，几乎摔倒时伸手扶墙，右手金属指顺势勾下旧广告。",
      retention_analysis: "宗馨薇开始往前跑；变成几乎摔倒、扶墙稳住；保持原样——服装与造型。",
      detailed_description: "本段共 2 个镜头。[Shot 1] 相机在宗馨薇侧后方中景，跟拍她往前跑。宗馨薇跑不稳，左腿落地前先顿一下，右腿义腿咔哒响、膝缝漏一线蓝光，重心偏移、步幅一条腿短一条腿长，身体前倾，几乎摔倒。[Shot 2] 相机在墙面一侧近景，宗馨薇伸手扶墙，右手三根金属指头扣住墙面，指缝顺势勾下几片旧广告，广告纸随身体前冲带落。尾帧：宗馨薇膝盖以上入画，背景可见巷道墙面。",
      overall_soundscape: "酸雨细密；义腿咔哒声；呼吸急促。",
      non_diegetic_music: "无背景音乐",
    }, missing: [], notes: "" });
    const mEn = mark();
    await runEnrich({ segment: 1 }, ctx(jA));
    check("A7 script 事实真的注入 enrich 当轮事实（user 含「全片定稿剧本 script.json」）",
      capOf("段内细化 agent", mEn).user.includes("【全片定稿剧本 script.json"));
    check("A8 enrich 当轮事实含本段真实原文（引原文句）", capOf("段内细化 agent", mEn).user.includes("宗馨薇没命地往前跑"), "user 含原文句");

    // ═══════════════ B. 技能接线 ═══════════════
    HR("B. 技能接线（渐进式加载）：enrich 相关技能（06/07/00/08+10/11/13/14）进索引、按需读；按段条件技能（08h/08f）按 mode 点名");
    const ENRICH_RELATED = ["06-consistency-lock.md", "07-acting.md", "00-lens-language.md", "08-shot-design.md", "10-camera-terms.md", "11-script-craft.md", "13-character-consistency.md", "14-prompt-debugging.md"];
    const idx = skillIndexNotes();
    const indexed = ENRICH_RELATED.every((f) => idx.includes(`| ${f} |`));
    check("B1 enrich 相关技能（06/07/00/08+10/11/13/14）都在【技能索引】里（不再内联进 system，改为按需 read_skill）", indexed, ENRICH_RELATED.join("+"));
    const enSys = capOf("段内细化 agent", mEn).system;
    check("B2 enrich 本次 system 带【技能索引】+【硬条款】、**不含技能正文**", enSys.includes("技能索引") && enSys.includes("【硬条款") && !enSys.includes("【技能：skills/"));
    const read07 = await readSkillTool({ name: "07-acting.md" }, ctx(jA));
    check("B3 07 的「附：动作与原文事实（v2）」不在 system 里，但**可经 read_skill 逐字节读到**（动作只来自原文/主次不得颠倒/方向与原文一致）",
      !enSys.includes("附：动作与原文事实（v2）") && read07.ok === true
      && read07.text.includes("附：动作与原文事实（v2）") && read07.text.includes("动作只来自原文") && read07.text.includes("主次不得颠倒") && read07.text.includes("方向与原文一致"));
    check("B4 按段条件技能：武戏→点名 08h、环境→点名 08f、文戏→不点名（走 facts 不进 system）",
      enrichModeSkillNotes("武戏").includes("read_skill(\"08h-combat.md\")") && enrichModeSkillNotes("环境").includes("read_skill(\"08f-still-motion.md\")") && enrichModeSkillNotes("文戏") === "");

    // ═══════════════ C. 真实原文端到端（mock 模型）═══════════════
    HR("C. 真实原文端到端一次（mock 模型）：产出段提示词不许加戏、方向一致");
    const h3 = (await readTextState(jA, "segments/1/prompt.h3.txt")).text || "";
    console.log("  产出 prompt.h3.txt（summary + detailed_description 片段）：\n    "
      + (h3.split("\n").find((l) => l.startsWith("summary")) || "").slice(0, 80) + "\n    "
      + (h3.split("\n").find((l) => l.startsWith("detailed_description")) || "").slice(0, 220));
    const MUST = ["跑不稳", "几乎摔倒", "扶墙", "金属指头", "扣住墙面", "顺势勾下"];
    const BAN = ["专门", "揣", "往回", "回头"];
    for (const k of MUST) check(`C1 产出提示词含「${k}」`, h3.includes(k));
    for (const k of BAN) check(`C2 产出提示词不含「${k}」`, !h3.includes(k));

    // ═══════════════ D. 两条质检判据真触发 ═══════════════
    HR("D. 两条质检判据真触发：①添加原文没有的动作（造违规夹具） ②方向被写成反向 → qc:segment 判需修正/升级");
    const qcPrompt = await fs.readFile(path.join(V2_ROOT, "prompts", "qc", "segment.txt"), "utf8");
    check("D0 qc/segment 提示词写死两条**通用**判据（不得添加原文没有的内容 + 移动方向与原文一致）", qcPrompt.includes("不得添加原文没有的内容") && qcPrompt.includes("移动方向与原文一致"));

    const jD1 = `v097-qc-act-${STAMP}`;
    await seedJob(jD1, { promptText: body("宗馨薇跑到小广告前停下脚步，专门撕下广告揣进兜里，然后接着跑。") });
    const mD1 = mark();
    const qc1 = await runQc({ role: "qc:segment", segment: 1 }, ctx(jD1));
    console.log("  ① 加戏样例 → status=" + qc1.status + "；problem=" + JSON.stringify(qc1.escalations?.[0]?.problem || ""));
    check("D1a 含「停下专门撕下广告并揣起来」→ 判需修正/升级（escalated）", qc1.status === "escalated");
    check("D1b 质检材料里同时有违规句与原文「没命地往前跑」（可核判据）",
      capOf("段产物的终检", mD1).user.includes("专门撕下广告揣进兜里") && capOf("段产物的终检", mD1).user.includes("宗馨薇没命地往前跑"));

    const jD2 = `v097-qc-dir-${STAMP}`;
    await seedJob(jD2, { promptText: body("宗馨薇往回跑，回头跑回巷口。") });
    const mD2 = mark();
    const qc2 = await runQc({ role: "qc:segment", segment: 1 }, ctx(jD2));
    console.log("  ② 方向错样例 → status=" + qc2.status + "；problem=" + JSON.stringify(qc2.escalations?.[0]?.problem || ""));
    check("D2a 含「往回跑/回头跑」而原文是「往前跑」→ 判需修正/升级（escalated）", qc2.status === "escalated");
    check("D2b 升级理由指向方向矛盾", String(qc2.escalations?.[0]?.problem || "").includes("方向"));

    // ═══════════════ E. 规则收敛后的落位（通用原则，唯一一份，无特制例） ═══════════════
    HR("E. 规则收敛：通用原则只写一份（07），enrich/script/qc 不再各写一份带例子的同款，全目录无特制词");
    const read = (rel) => fs.readFile(path.join(V2_ROOT, rel), "utf8");
    const enrichP = await read("prompts/agents/enrich.txt");
    const scriptP = await read("prompts/agents/script.txt");
    const acting = await read("prompts/skills/07-acting.md");
    check("E1 07-acting.md：唯一一份通用原则（动作只来自原文 / 主次不得颠倒 / 方向与原文一致）",
      acting.includes("附：动作与原文事实（v2）") && acting.includes("动作只来自原文") && acting.includes("主次不得颠倒") && acting.includes("方向与原文一致"));
    const actingApp = acting.slice(acting.indexOf("附：动作与原文事实（v2）"));
    check("E2 07-acting.md 通用段不含本例特制措辞（指缝/专门撕/揣/广告/回头跑/往回跑/折返）",
      ["指缝", "专门撕", "揣", "广告", "回头跑", "往回跑", "折返"].every((w) => !actingApp.includes(w)));
    check("E3 enrich.txt 不再重复该规则（无「不许加戏」「主次不得颠倒」「移动方向必须与原文一致」）",
      !enrichP.includes("不许加戏") && !enrichP.includes("主次不得颠倒") && !enrichP.includes("移动方向必须与原文一致"));
    check("E4 script.txt 通用条仍在（只做映射、不新增/不改事实）、例式条已删",
      scriptP.includes("不新增") && scriptP.includes("不改剧情事实与人物关系") && !scriptP.includes("不许加戏") && !scriptP.includes("指缝勾下"));
    check("E5 qc/segment.txt 两条判据已去例词（无「指缝/专门撕/揣/回头跑/往回跑/折返」）",
      qcPrompt.includes("不得添加原文没有的内容") && qcPrompt.includes("移动方向与原文一致") && ["指缝", "专门撕", "揣", "回头跑", "往回跑", "折返"].every((w) => !qcPrompt.includes(w)));
    const PROMPT_FILES = ["agents/enrich.txt", "agents/script.txt", "agents/segment.cut.txt", "agents/segment.annotate.txt", "agents/transitions.txt", "skills/07-acting.md", "skills/05-script-polish.md", "skills/06-consistency-lock.md", "qc/segment.txt", "qc/video.txt", "h3_shooting_rules.txt", "director_skill.txt", "usage_instructions.txt"];
    const BANNED = ["指缝", "专门撕", "揣", "回头跑", "往回跑"];
    const hits = [];
    for (const rel of PROMPT_FILES) {
      const txt = await read(`prompts/${rel}`);
      for (const w of BANNED) if (txt.includes(w)) hits.push(`${rel}:${w}`);
    }
    console.log("  本例特制词命中：" + (hits.length ? hits.join(", ") : "（无）"));
    check("E6 全 prompts 目录不再出现本例特制词作为规则文本", hits.length === 0);
    check("E7 SKILL_FILES 仍收录 07-acting.md", SKILL_FILES.includes("07-acting.md"));

    // ═══════════════ F. 设置 ui.intervenePollSeconds ═══════════════
    HR("F. 设置 ui.intervenePollSeconds：结构校验（接受/拒绝）+ 缺键补默认（幂等）");
    check("F1 接受 {ui:{intervenePollSeconds:4}}", validateSettings({ ui: { intervenePollSeconds: 4 } }).ok === true, JSON.stringify(validateSettings({ ui: { intervenePollSeconds: 4 } }).errors));
    check("F2 拒绝 0（<1）", validateSettings({ ui: { intervenePollSeconds: 0 } }).ok === false);
    check("F3 拒绝 601（>600）", validateSettings({ ui: { intervenePollSeconds: 601 } }).ok === false);
    check("F4 拒绝非整数", validateSettings({ ui: { intervenePollSeconds: 4.5 } }).ok === false);
    const up1 = upgradeSettings({});
    check("F5 缺键补默认 4（upgradeSettings 幂等）", up1.data.ui?.intervenePollSeconds === 4 && up1.added.includes("ui"));
    const up2 = upgradeSettings({ ui: { intervenePollSeconds: 9 } });
    check("F6 已有值不覆盖（保留 9）", up2.data.ui.intervenePollSeconds === 9 && !up2.added.includes("ui.intervenePollSeconds"));

    console.log(`\n==================== 结果：${failures === 0 ? "全部通过" : failures + " 项失败"} ====================`);
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
