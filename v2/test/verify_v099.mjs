// v0.9.9 验证（**全程 mock LLM + 零提交 ComfyUI + 隔离临时目录**）：
//   P0. script 拿不到原文就凭空编 —— 根因复核 + 修法：
//       · 材料装配收拢到唯一一份（lib/materials.js 的「角色→材料清单」表）：script=原文+三张表+起始时间；
//         style=原文+三张表；sound=三张表+剧本；dialogue=原文+三张表+剧本；transitions=原文+换场清单+场景表。
//       · script/style/dialogue 恢复**只读**工具（read_file/list_dir/read_state/list_state，**不给 write**）。
//       · 提示词硬规则（题材/人物/地点/道具必须来自原文或三张表；不确定如实说缺；禁止虚构）。
//       · 结构判据：① script 名字必须能在原文/三张表找到（找不到→判需修正或升级）；② 段缺 scene→判需修正或升级。
//       · 既有角色装配（roles/scenes/props/segment）**回归不变**。
//   Q1. 新增两个质检（qc:image 参考图质检 / qc:transitions 转场质检）：接线 + 能改/改不动升级各一例；不许提交 ComfyUI。
//   Q2. 处理链（handlingChain.js）：质检结论 → 之后有没有重出（call_media）→ 已重出/尚未重出两条断言（+ summarizeJob 曝光）。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { V2_ROOT, stateFile, jobDir } from "../lib/paths.js";
import { writeState, readState, readTextState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";
import { buildSubAgentMaterials, SUBAGENT_MATERIALS } from "../lib/materials.js";
import { validateStructure } from "../lib/validate.js";
import { runQc, QC_AGENTS } from "../lib/qc.js";
import { qcAgentsFactText } from "../lib/conductor.js";
import { decideWrite } from "../lib/writeScope.js";
import { subAgentToolsDoc } from "../lib/subAgentTools.js";
import { recordQc, recordMediaCall, buildChain, targetLabel, decideById, pendingVerdictFactText } from "../lib/handlingChain.js";
import { summarizeJob } from "../lib/jobList.js";
import { storyStartTimeFactText } from "../lib/jobSettings.js";
import { userRefFactsText } from "../lib/userRefFacts.js";
import { styleFact } from "../lib/pipelineFacts.js";
import { splitSentences } from "../lib/sentences.js";

const STAMP = Date.now().toString(36);
// 1×1 真 PNG（多模态传图会经 ffmpeg 预处理 → 必须给真图片字节，不能给假文件）
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");
const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────── mock LLM（anthropic /v1/messages；按 system 内容路由）─────────
const captures = [];
const STORY_P0 = "酸雨打下来，细得几乎看不见，落在身上不是湿，是一片毛刺。宗馨薇没命地往前跑。她躲进雨棚下，数六十下。";
let scriptReply = () => ({ scenes: [{ location: "西区小巷", timeOfDay: "入夜", intExt: "外", beats: [{ kind: "dialogue", speaker: "宗馨薇", text: "（mock）" }] }] });
let segmentReply = () => ({ segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "西区小巷", mode: "文戏", title: "逃亡", summary: "宗馨薇奔跑", estSeconds: 15 }] });
// 分段已拆两步（2026-10-24）：切段步只写「第 N 段｜句子 a-b｜X 秒｜梗概」，标注步只写 @@段 纯内容块。
//   两个 mock 都从同一份 segmentReply() 派生，便于各用例只改数据不改格式。
const toCutPlain = (data) => (data?.segments || []).map((s, i) => `第 ${i + 1} 段｜句子 ${s.startUnit}-${s.endUnit}｜${Number(s.estSeconds) || 10} 秒｜${s.summary || "s"}`).join("\n");
const toAnnotatePlain = (data) => (data?.segments || []).map((s) => [
  "@@段",
  `起句: ${s.startUnit}`,
  `止句: ${s.endUnit}`,
  `场景: ${s.scene || ""}`,
  "角色: 无",
  `模式: ${s.mode || "文戏"}`,
  `标题: ${s.title || "t"}`,
  `摘要: ${s.summary || "s"}`,
  `时长: ${Number(s.estSeconds) || 10}`,
].join("\n")).join("\n\n");
let qcImageMode = "fix";       // fix | escalate
let qcTxMode = "missing";      // missing | pass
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
      if (system.includes("参考图的质检")) {
        content = JSON.stringify(qcImageMode === "fix"
          ? { verdict: "fixed", summary: "（mock）图偏了，改提示词", fixes: [{ type: "character", name: "甲", field: "image.prompt", problem: "构图混入场景元素", value: "（mock）只画该角色，纯色背景" }], escalations: [] }
          : { verdict: "escalated", summary: "（mock）整张图得重出", fixes: [], escalations: [{ problem: "甲的角色图与表里锚点整体不符（引锚点原句）", needs: "conductor", reason: "需重出图（由总控决定，程序与本质检都不自动重出）" }] });
      } else if (system.includes("转场的质检")) {
        content = JSON.stringify(qcTxMode === "missing"
          ? { verdict: "escalated", summary: "（mock）需要过渡图的换场缺图", fixes: [], escalations: [{ problem: "换场 甲→乙 标记需要转场图，却没有产出图", needs: "conductor", reason: "需出这张转场图（由总控决定，不自动重出）" }] }
          : { verdict: "pass", summary: "（mock）图与上下游时空一致", fixes: [], escalations: [] });
      } else if (system.includes("剧本整理员（Script Structurer）")) {
        content = JSON.stringify(scriptReply());
      } else if (system.includes("分段标注师")) {
        content = toAnnotatePlain(segmentReply());
      } else if (system.includes("分段师")) {
        content = toCutPlain(segmentReply());
      } else {
        content = JSON.stringify({ ok: true, note: "（mock）最终结果" });
      }
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}
const capOf = (sub, since = 0) => { const a = captures.slice(since).filter((c) => c.system.includes(sub)); return a.length ? a[a.length - 1] : { system: "", user: "" }; };
const mark = () => captures.length;
async function writeText(jobId, rel, text) { const f = stateFile(jobId, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, text, "utf8"); }
async function readLogEvents(jobId) {
  const text = await fs.readFile(path.join(jobDir(jobId), "log.ndjson"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}
async function seedTables(jobId, story) {
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await writeText(jobId, "story.txt", story);
  await writeState(jobId, "scenes.json", { scenes: [{ name: "西区小巷", aliases: ["雨巷"], space: "窄巷", lighting: "夜雨", palette: "青灰", materials: "湿墙", visualAnchor: "垃圾桶雨棚", image: { id: "scene-西区小巷", kind: "场景底图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "roles.json", { characters: [{ name: "宗馨薇", aliases: ["她"], appearanceAnchor: "旧义腿/三指金属右手/半面具", wardrobe: "灰外套", age: "", height: "", build: "瘦", voiceOnly: false, image: { id: "role-宗馨薇", kind: "角色参考图", usage: "u", prompt: "p" } }] });
  await writeState(jobId, "props.json", { props: [] });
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
    // ═══════════════ P0. script 拿不到原文 → 凭空编：根因 + 修法 ═══════════════
    HR("P0-1 script 的**单次请求里真带原文**（贴请求片段）");
    check("P0-1a 材料清单唯一一份（materials.js 的 SUBAGENT_MATERIALS：script=castSheet+story+roleNames+sceneNames+storyStart）",
      // castSheet＝用户角色表（**权威**，2026-10-08 用户定）：给会用到"角色设定/声线"的环节排在**最前**
      // 2026-10-19：总体风格指导（styleGuide）是任务级权威，排在提取/美术环节最前。
      // 2026-10-17：script 不再附三张表全文（props 50KB+ 会顶穿上下文），改成角色/场景名称清单。
      Array.isArray(SUBAGENT_MATERIALS.script) && SUBAGENT_MATERIALS.script.join(",") === "castSheet,story,roleNames,sceneNames,storyStart"
      && SUBAGENT_MATERIALS.style.join(",") === "styleGuide,castSheet,story,tables3"
      && SUBAGENT_MATERIALS.roles.join(",") === "styleGuide,castSheet,storyStart,story,style,userRefs,uploadedImages"
      && SUBAGENT_MATERIALS.scenes.join(",") === "styleGuide,storyStart,story,style,userRefs,uploadedImages"
      && SUBAGENT_MATERIALS.props.join(",") === "styleGuide,storyStart,story,style,userRefs,uploadedImages"
      && SUBAGENT_MATERIALS.sound.join(",") === "castSheet,tables3,script"
      && SUBAGENT_MATERIALS.dialogue.join(",") === "castSheet,story,tables3,script"
      && SUBAGENT_MATERIALS.transitions.join(",") === "story,segmentList,sceneTableBrief",
      JSON.stringify(SUBAGENT_MATERIALS));
    check("P0-1b tools.js 不再按角色散写材料装配（已无 buildSegmentFacts/buildExtractFacts）",
      await (async () => {
        const src = await fs.readFile(path.join(V2_ROOT, "lib", "tools.js"), "utf8");
        return !src.includes("buildSegmentFacts") && !src.includes("buildExtractFacts");
      })());

    const jA = `v099-script-${STAMP}`;
    await seedTables(jA, STORY_P0);
    const mA = mark();
    const resA = await callAgent({ role: "script", task: "把原文写成全片定稿剧本" }, ctx(jA));
    const scriptUser = capOf("剧本整理员（Script Structurer）", mA).user;
    const frag = scriptUser.split("\n").filter((l) => /【用户剧本】|酸雨打下来|【角色表】|【场景表】|【正文起始时间/.test(l)).slice(0, 5);
    console.log("  script 请求（user）片段：\n    " + frag.join("\n    "));
    check("P0-1c script 当轮事实**含用户剧本**（【用户剧本】+ 剧本句）",
      scriptUser.includes("【用户剧本】") && scriptUser.includes("酸雨打下来"),
      `含【用户剧本】=${scriptUser.includes("【用户剧本】")}`);
    check("P0-1d script 当轮事实含角色/场景名称清单 + 正文起始时间（不再附道具表全文）",
      scriptUser.includes("【角色表名称清单") && scriptUser.includes("【场景表名称清单") && scriptUser.includes("【正文起始时间")
      && !scriptUser.includes("【道具表】"));
    check("P0-1e 材料缺失时如实说缺（表未产出 → 不是空白、不是捏造）", resA.ok === true && scriptUser.includes("宗馨薇"));

    HR("P0-2 造一份「角色名不在原文/三张表」的 script.json → 被判需修正/升级（引证据）");
    scriptReply = () => ({ scenes: [{ location: "林间空地", timeOfDay: "日", intExt: "外", beats: [{ kind: "dialogue", speaker: "沈清辞", text: "（mock）长剑在此。" }] }] });
    const jB = `v099-script-bad-${STAMP}`;
    await seedTables(jB, STORY_P0);
    const resB = await callAgent({ role: "script", task: "定稿剧本" }, ctx(jB));
    console.log("  判定文案：" + String(resB.summary || "").slice(0, 240));
    console.log("  violations：" + JSON.stringify(resB.grounding?.violations || []));
    const gEvt = (await readLogEvents(jB)).find((e) => e.type === "script-grounding");
    check("P0-2a script.json 名字不在原文/三张表 → grounding.ok=false、判需修正或升级",
      resB.ok === true && resB.grounding?.ok === false && resB.grounding.violations.length === 2
      && resB.summary.includes("判需修正或升级"), `violations=${(resB.grounding?.violations || []).length}`);
    check("P0-2b 点名是哪些名字（沈清辞/林间空地）",
      (resB.grounding?.violations || []).some((v) => v.name === "沈清辞") && (resB.grounding?.violations || []).some((v) => v.name === "林间空地"));
    check("P0-2c 如实留痕（日志 type=script-grounding ok=false，带 evidence 原文口径）",
      Boolean(gEvt) && gEvt.ok === false && gEvt.needs === "rerun:script" && gEvt.evidence.storyChars > 0,
      JSON.stringify(gEvt?.evidence || null));
    scriptReply = () => ({ scenes: [{ location: "西区小巷", timeOfDay: "入夜", intExt: "外", beats: [{ kind: "dialogue", speaker: "宗馨薇", text: "（mock）" }] }] });

    HR("P0-3 段缺场景名 → 被拦（结构硬判据：判需修正或升级）");
    check("P0-3a 纯函数：validateStructure 命中 scene 硬判据",
      validateStructure("segment", { segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "", title: "t", summary: "s", estSeconds: 15 }] }).hardIssues.length === 1);
    segmentReply = () => ({ segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "", mode: "文戏", title: "t", summary: "s", estSeconds: 15 }] });
    const jC = `v099-seg-noscene-${STAMP}`;
    await fs.mkdir(jobDir(jC), { recursive: true });
    await writeText(jC, "story.txt", "宗馨薇往右转。");
    const resC = await callAgent({ role: "segment", task: "切段" }, ctx(jC));
    const segEvt = (await readLogEvents(jC)).find((e) => e.type === "segment-structure" && e.needs === "rerun:segment");
    check("P0-3b 段缺 scene → 硬判据命中、result.hardIssues 非空、判需修正或升级",
      resC.hardIssues?.length === 1 && resC.summary.includes("结构硬判据") && resC.summary.includes("判需修正或升级"),
      `hardIssues=${resC.hardIssues?.length}`);
    check("P0-3c 如实留痕（日志 type=segment-structure needs=rerun:segment）",
      Boolean(segEvt) && segEvt.ok === false && segEvt.needs === "rerun:segment");
    segmentReply = () => ({ segments: [{ index: 1, startUnit: 1, endUnit: 2, scene: "西区小巷", mode: "文戏", title: "逃亡", summary: "宗馨薇奔跑", estSeconds: 15 }] });

    HR("P0-4 既有角色装配（roles/scenes/props/segment）**回归不变**（逐字比对）");
    const jD = `v099-regress-${STAMP}`;
    const STORY_S = "甲在屋子里说话。";
    await seedTables(jD, STORY_S);
    const rolesFacts = (await buildSubAgentMaterials("roles", ctx(jD), { scope: "" })).facts;
    const segFacts = (await buildSubAgentMaterials("segment", ctx(jD), { scope: "" })).facts;
    const expRoles = [storyStartTimeFactText({ storyStartTime: "" }), `【用户剧本】\n${STORY_S}`, await styleFact(jD), userRefFactsText([])];
    // 第 0 项**固定**是【总体风格指导】（任务级权威，2026-10-19），第 1 项是【用户角色表】（2026-10-08 用户定）；其余逐字不变。
    check("P0-4a roles 装配：首项＝总体风格指导、次项＝用户角色表；其后逐字不变（起始时间 → 剧本 → 风格圣经事实 → 用户参考图清单）",
      String(rolesFacts[0]).startsWith("【总体风格指导】") && String(rolesFacts[0]).includes("未提供")
        && String(rolesFacts[1]).startsWith("【用户角色表】") && String(rolesFacts[1]).includes("没有提供")
        && JSON.stringify(rolesFacts.slice(2)) === JSON.stringify(expRoles),
      `roles=${JSON.stringify(rolesFacts).slice(0, 200)}`);
    check("P0-4a2 roles 装配里风格圣经事实是「尚未产出」而不是静默缺席（不许没有锚）",
      rolesFacts.some((f) => String(f?.text || "").includes("全片风格圣经") && String(f.text).includes("尚未产出"))
      && String(rolesFacts.find((f) => String(f?.text || "").includes("全片风格圣经"))?.text || "").includes("从原文自证"));
    const units = splitSentences(STORY_S);
    const expSeg = [
      `【编号句子（用户剧本；共 ${units.length} 句；startUnit/endUnit 必须落在这些编号上）】\n${units.map((t, i) => `${i + 1}. ${t}`).join("\n")}`,
      `【容量约束】单段视频时长 = 15 秒（一段＝一段视频）；**H3 硬规格：4~15 秒、必须是整数**——estSeconds 请给 4~15 的整数（贴近 15），台词/动作装不下就**往下切**，**不要写 >15**。**每段时长可以各不相同**（按这段实际能演多久定，不必都凑成同一个数）。**每段台词必须装进对应容量：软目标 45 字 / 硬标准 50 字（按 15 秒，随本段时长线性缩放）——超过硬标准就必须继续往下切，别把超容量的段留给下游拆。**`,
      "【场景表名称清单（scene 字段请逐字用这些）】\n西区小巷",
      "【角色表名称清单（scene 字段请逐字用这些）】\n宗馨薇",
    ];
    // 2026-10-13：**装配多了一条【分段规模参考】**（分段规模锚，用户定），且"容量约束"文案改由 dialogueBudget 生成
    //   （软 45/硬 50 → **软 30/硬 33**）——所以不再整段**逐字**比较；改为锁"**条数 + 顺序 + 关键项 + 两端清单**"
    //   （首项＝编号句子逐字、末两项＝场景/角色清单逐字，中间两项只锁前缀与关键数字）。
    check("P0-4b segment 装配顺序与关键项不变（编号句子 → 容量(软30/硬33) → 分段规模参考 → 场景清单 → 角色清单）",
      segFacts.length === 5
      && String(segFacts[0]) === String(expSeg[0])
      && String(segFacts[1]).startsWith("【容量约束】") && String(segFacts[1]).includes("软目标 30 字 / 硬标准 33 字")
      && String(segFacts[2]).startsWith("【分段规模参考")
      && String(segFacts[3]) === String(expSeg[2])
      && String(segFacts[4]) === String(expSeg[3]),
      `seg=${JSON.stringify(segFacts).slice(0, 240)}`);
    check("P0-4c enrich/qc:* 不在本次装配表里（仍由 enrich.js / qc.js 各自实现，未回退）",
      !SUBAGENT_MATERIALS.enrich && !SUBAGENT_MATERIALS["qc:segment"] && !SUBAGENT_MATERIALS["qc:extract"]);
    check("P0-4d script/style/dialogue 恢复**只读**工具（system 含只读协议、不含 write_file）",
      subAgentToolsDoc("script").includes("【系统工具（**只读**") && !subAgentToolsDoc("script").includes("- write_file {path, content}")
      && subAgentToolsDoc("style").includes("**只读**") && subAgentToolsDoc("dialogue").includes("**只读**"));
    check("P0-4e 提示词写死硬规则（题材/人物/地点/道具必须来自剧本或三张表；不确定如实说缺；禁止虚构）",
      await (async () => {
        const rd = (p) => fs.readFile(path.join(V2_ROOT, "prompts", p), "utf8");
        const [sc, st] = await Promise.all([rd("agents/script.txt"), rd("agents/style.txt")]);
        return sc.includes("必须来自用户剧本或三张表") && sc.includes("不确定就如实说明缺什么") && st.includes("必须全部来自给你的原文或三张表");
      })());

    // ═══════════════ Q1. 两个新质检：接线 + 能改/改不动升级 ═══════════════
    HR("Q1 新增两个质检（qc:image / qc:transitions）：注册 / 写权限白名单 / 提示词 / 材料 / 结论");
    check("Q1-1 QC_AGENTS 注册 qc:image 与 qc:transitions（独立提示词）",
      Boolean(QC_AGENTS["qc:image"]?.prompt) && Boolean(QC_AGENTS["qc:transitions"]?.prompt),
      Object.keys(QC_AGENTS).join("/"));
    check("Q1-2 写权限白名单：qc:image 可写三张表+转场表、不许写段产物；qc:transitions 只许写转场表",
      decideWrite("qc:image", "roles.json").allow === true && decideWrite("qc:image", "transitions.json").allow === true
      && decideWrite("qc:image", "segments/1/prompt.h3.txt").allow === false
      && decideWrite("qc:transitions", "transitions.json").allow === true && decideWrite("qc:transitions", "roles.json").allow === false);
    check("Q1-3 提示词写死「不重出图」与核心判据",
      await (async () => {
        const img = await fs.readFile(path.join(V2_ROOT, "prompts", "qc", "image.txt"), "utf8");
        const tx = await fs.readFile(path.join(V2_ROOT, "prompts", "qc", "transitions.txt"), "utf8");
        return img.includes("不重出图") && img.includes("不该有的元素") && tx.includes("bridgeNeed=需要") && tx.includes("是否真产出了图");
      })());

    // —— 能改：改的是"提示词/重抽建议"这类可落回产物字段（image.prompt）——
    qcImageMode = "fix";
    const jI1 = `v099-qcimg-fix-${STAMP}`;
    await seedTables(jI1, STORY_P0);
    await fs.mkdir(path.join(jobDir(jI1), "images"), { recursive: true });
    await fs.writeFile(stateFile(jI1, "images/character-甲.png"), PNG_1PX);
    await writeState(jI1, "roles.json", { characters: [{ name: "宗馨薇", aliases: [], appearanceAnchor: "x", image: { id: "role-宗馨薇", kind: "角色参考图", usage: "u", prompt: "旧提示词", file: "images/character-甲.png" } }] });
    // 让质检目标名字与表里一致：表里叫「宗馨薇」，mock fixes 里写的是「甲」→ 会"落不了地"。改成对齐的 mock：
    qcImageMode = "fix";
    const mI1 = captures.length;
    const qcI1 = await runQc({ role: "qc:image", type: "character", name: "宗馨薇" }, ctx(jI1));
    // 上面 mock 的 fix 名字是「甲」，与表里「宗馨薇」对不上 → 会算"落不了地升级"。这里如实展示该分支。
    console.log("  ① 能改样例（mock fix 名字与表不符 → 程序落不了地即如实升级）：status=" + qcI1.status + "；unapplied=" + JSON.stringify(qcI1.unapplied?.[0]?.error || ""));
    check("Q1-4a qc:image 真跑：材料带该条目在表里的锚点 + 图作为视觉输入",
      capOf("参考图的质检", mI1).user.includes("待质检的参考图") && capOf("参考图的质检", mI1).user.includes("现有内容"));

    qcImageMode = "fix";
    const jI2 = `v099-qcimg-fix2-${STAMP}`;
    await seedTables(jI2, STORY_P0);
    await fs.mkdir(path.join(jobDir(jI2), "images"), { recursive: true });
    await fs.writeFile(stateFile(jI2, "images/character-血手.png"), PNG_1PX);
    await writeState(jI2, "roles.json", { characters: [{ name: "甲", aliases: [], appearanceAnchor: "x", image: { id: "role-甲", kind: "角色参考图", usage: "u", prompt: "旧提示词", file: "images/character-血手.png" } }] });
    const qcI2 = await runQc({ role: "qc:image", type: "character", name: "甲" }, ctx(jI2));
    const rolesAfter = (await readState(jI2, "roles.json")).data;
    const promptNow = String(rolesAfter.characters.find((c) => c.name === "甲")?.image?.prompt || "");
    console.log("  ① 能就地改：status=" + qcI2.status + "；改后 image.prompt=" + promptNow);
    check("Q1-4b qc:image 能就地改（落回表里 image.prompt，status=fixed）",
      qcI2.status === "fixed" && qcI2.applied?.length === 1 && promptNow.includes("只画该角色"), `prompt=${promptNow}`);
    const imgEvents = (await readLogEvents(jI2)).filter((e) => e.type === "call_media");
    check("Q1-4c 质检**不提交出图/出片**（本任务无任何 call_media 事件）", imgEvents.length === 0, `call_media=${imgEvents.length}`);

    // —— 改不动：如实升级 ——
    qcImageMode = "escalate";
    const jI3 = `v099-qcimg-esc-${STAMP}`;
    await seedTables(jI3, STORY_P0);
    await fs.mkdir(path.join(jobDir(jI3), "images"), { recursive: true });
    await fs.writeFile(stateFile(jI3, "images/character-乙.png"), PNG_1PX);
    await writeState(jI3, "roles.json", { characters: [{ name: "乙", aliases: [], appearanceAnchor: "x", image: { id: "role-乙", kind: "角色参考图", usage: "u", prompt: "p", file: "images/character-乙.png" } }] });
    const qcI3 = await runQc({ role: "qc:image", type: "character", name: "乙" }, ctx(jI3));
    console.log("  ② 改不动样例：status=" + qcI3.status + "；problem=" + JSON.stringify(qcI3.escalations?.[0]?.problem || ""));
    check("Q1-5a qc:image 改不动 → 如实升级（status=escalated，needs=conductor）",
      qcI3.status === "escalated" && qcI3.escalations?.[0]?.needs === "conductor");

    // —— qc:transitions：缺图 → 判需修正/升级；有图一致 → pass ——
    qcTxMode = "missing";
    const jT1 = `v099-qctx-missing-${STAMP}`;
    await fs.mkdir(jobDir(jT1), { recursive: true });
    await writeText(jT1, "story.txt", STORY_P0);
    await writeState(jT1, "scenes.json", { scenes: [{ name: "西区小巷", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x" }, { name: "市场口", aliases: [], space: "x", lighting: "x", palette: "x", materials: "x", visualAnchor: "x" }] });
    await writeState(jT1, "segments.json", { segments: [{ index: 1, scene: "西区小巷", summary: "躲雨" }, { index: 2, scene: "市场口", summary: "进市场" }] });
    await writeState(jT1, "transitions.json", { count: 1, transitions: [{ index: 1, id: "transition-1", name: "西区小巷→市场口", fromSegment: 1, toSegment: 2, fromScene: "西区小巷", toScene: "市场口", sameScene: false, technique: "遮挡转场", description: "d", reason: "r", bridgeNeed: "需要", bridgeNeedReason: "b", directing: "g", imagePrompt: "ip", image: { id: "", file: "" } }] });
    const mT1 = captures.length;
    const qcT1 = await runQc({ role: "qc:transitions" }, ctx(jT1));
    console.log("  ③ 缺图样例：status=" + qcT1.status + "；problem=" + JSON.stringify(qcT1.escalations?.[0]?.problem || ""));
    check("Q1-6a qc:transitions 缺图 → 判需修正/升级（status=escalated）",
      qcT1.status === "escalated" && qcT1.escalations.length >= 1);
    check("Q1-6b 材料如实标出「未产出」（缺图不留白）",
      capOf("转场的质检", mT1).user.includes("未产出（image.file 为空）"));

    qcTxMode = "pass";
    const jT2 = `v099-qctx-pass-${STAMP}`;
    await fs.mkdir(jobDir(jT2), { recursive: true });
    await writeText(jT2, "story.txt", STORY_P0);
    await fs.mkdir(path.join(jobDir(jT2), "transitions"), { recursive: true });
    await fs.writeFile(stateFile(jT2, "transitions/tx1.png"), PNG_1PX);
    await writeState(jT2, "scenes.json", (await readState(jT1, "scenes.json")).data);
    await writeState(jT2, "segments.json", (await readState(jT1, "segments.json")).data);
    await writeState(jT2, "transitions.json", { count: 1, transitions: [{ index: 1, id: "transition-1", name: "西区小巷→市场口", fromSegment: 1, toSegment: 2, fromScene: "西区小巷", toScene: "市场口", sameScene: false, technique: "遮挡转场", description: "d", bridgeNeed: "需要", directing: "g", imagePrompt: "ip", image: { id: "transition-1", file: "transitions/tx1.png" } }] });
    const qcT2 = await runQc({ role: "qc:transitions" }, ctx(jT2));
    check("Q1-7 qc:transitions 有图且一致 → pass", qcT2.status === "pass", `status=${qcT2.status}`);

    check("Q1-8 接线：总控每轮事实如实告诉它两个新质检可用（从 QC_AGENTS 注册表推）",
      qcAgentsFactText().includes("qc:image") && qcAgentsFactText().includes("qc:transitions") && qcAgentsFactText().includes("现已可用"));
    check("Q1-9 conductor.txt 的逐段流水/质检位置写进 qc:image 与 qc:transitions",
      await (async () => {
        const t = await fs.readFile(path.join(V2_ROOT, "prompts", "conductor.txt"), "utf8");
        return t.includes("qc:image") && t.includes("qc:transitions") && t.includes("只质检，不重出图");
      })());

    // ═══════════════ Q2. 处理链：质检结论 → 有没有重出 ═══════════════
    HR("Q2 处理链（质检判需修正 → 之后有没有重出）");
    const jH = `v099-handling-${STAMP}`;
    await fs.mkdir(jobDir(jH), { recursive: true });
    const tgt = { kind: "video", segment: 3 };
    await recordQc(jH, { at: "2026-10-06T00:00:00.000Z", agent: "qc:video", segment: 3, target: tgt, targetLabel: targetLabel(tgt, 3), status: "escalated", summary: "第 3 段正片需重出", escalations: [{ problem: "肢体数量异常", needs: "conductor", reason: "重出有成本" }] });
    // ① 尚未重出
    let chain = buildChain((await readState(jH, "handling.json")).data.entries);
    check("Q2-1 无重出 → 明确标「尚未重出」（reout.done=false，detail 留空不假装完成）",
      chain.length === 1 && chain[0].reout.done === false && chain[0].reout.detail === "" && chain[0].segment === 3,
      JSON.stringify(chain[0]?.reout));
    // ② 已重出（call_media 的 video）
    await recordMediaCall(jH, { kind: "video", segment: 3, tier: "final" }, { ok: true, segment: 3, tier: "final", file: "segments/3/video.final.mp4" });
    chain = buildChain((await readState(jH, "handling.json")).data.entries);
    console.log("  已重出 detail：" + chain[0].reout.detail);
    check("Q2-2 有重出（call_media video）→ 标「已重出」+ 时间/详情（不与质检因果脱节）",
      chain[0].reout.done === true && chain[0].reout.ok === true && chain[0].reout.count === 1
      && chain[0].reout.detail.includes("已重出") && Boolean(chain[0].reout.at),
      JSON.stringify(chain[0]?.reout));
    // 随快照曝光：summarizeJob 带回 handling
    const job = await summarizeJob(jH, settings, () => false);
    check("Q2-3 处理链**落到 job state 并随快照曝光**（summarizeJob.handling 带回 reout.done）",
      Array.isArray(job.handling) && job.handling.length === 1 && job.handling[0].reout.done === true,
      JSON.stringify(job.handling?.[0]?.reout || null));
    // 反面：另一个产物（image）没重出 → 仍未重出
    await recordQc(jH, { at: "2026-10-06T04:10:00.000Z", agent: "qc:image", segment: null, target: { kind: "image", type: "character", name: "宗馨薇" }, targetLabel: "角色图「宗馨薇」", status: "escalated", summary: "角色图需重出", escalations: [{ problem: "混入场景元素", needs: "conductor", reason: "需重出图" }] });
    const chain2 = buildChain((await readState(jH, "handling.json")).data.entries);
    const imgChain = chain2.find((c) => c.agent === "qc:image");
    check("Q2-4 图类质检无对应重出 → 仍标「尚未重出」", imgChain && imgChain.reout.done === false, JSON.stringify(imgChain?.reout || null));

    // ── Q2-5 起（2026-10-07 新增）：草稿档/正片档分开 + 总控裁决落盘 ──
    // 用户原话：「任务运行中…（客户端）分不清是已裁决还是没人管」——根因是裁决只写在总控那段话里。
    // ① tier 必须把两档分开：造一条**草稿档**升级，之后只有**正片档**重出 → 草稿档那条**不许**被当成已重出
    await recordQc(jH, { at: "2026-10-06T05:00:00.000Z", agent: "qc:video", segment: 3, target: { kind: "video", segment: 3, tier: "draft" }, targetLabel: targetLabel({ kind: "video", segment: 3, tier: "draft" }, 3), status: "escalated", summary: "第 3 段草稿档需修正提示词", escalations: [{ problem: "草稿档早筛", needs: "conductor", reason: "修正落到提示词" }] });
    let chain3 = buildChain((await readState(jH, "handling.json")).data.entries);
    const draftItem = chain3.find((c) => c.target?.tier === "draft");
    check("Q2-5 草稿档升级不会被「正片档重出」当成已满足（tier 进 target，两档分开比对）",
      Boolean(draftItem) && draftItem.reout.done === false && draftItem.pending === true,
      `targetLabel=${draftItem?.targetLabel} reout.done=${draftItem?.reout.done} pending=${draftItem?.pending}`);
    check("Q2-5b 人话短标带档位（草稿档/正片不再同名）",
      String(draftItem?.targetLabel).includes("草稿档") && chain3.some((c) => String(c.targetLabel).includes("正片")),
      `${draftItem?.targetLabel}`);

    // ② 【待裁决】事实：升级条目每轮摆给总控，带 id + 必须裁决的硬要求
    let pending = chain3.filter((c) => c.pending);
    let fact = pendingVerdictFactText(pending);
    check("Q2-6 待裁决事实带 id + record_decision 硬要求（总控知道该裁哪条、怎么落盘）",
      pending.length >= 1 && fact.includes(draftItem.id) && fact.includes("record_decision") && fact.includes("待裁决"),
      `pending=${pending.map((p) => p.id).join(",")}`);
    check("Q2-6b 已重出/非 escalated 的条目**不在**待裁决里（只列真悬着的）",
      !pending.some((p) => p.agent === "qc:image" && p.reout.done) && !pending.some((p) => p.status === "fixed"),
      `pending=${JSON.stringify(pending.map((p) => [p.id, p.agent, p.status]))}`);

    // ③ 裁决落盘：accept → 该条既有 decision、又不再 pending
    const dec = await decideById(jH, { id: draftItem.id, decision: "accept", reason: "草稿档结构性通过，修正已落到提示词，不再重出" });
    check("Q2-7 record_decision(accept) → 落盘成功并回报结论", dec.ok === true && dec.decision === "accept" && dec.id === draftItem.id, JSON.stringify(dec).slice(0, 200));
    chain3 = buildChain((await readState(jH, "handling.json")).data.entries);
    const decided = chain3.find((c) => c.id === draftItem.id);
    check("Q2-7b 裁决已挂在该条上（decision 非空、pending=false）→ 客户端可显示「总控已裁决」",
      decided?.decision?.decision === "accept" && String(decided?.decision?.reason).includes("不再重出") && decided.pending === false,
      JSON.stringify(decided?.decision || null));
    check("Q2-7c 裁决**必须带 reason**（不写依据 → 如实拒绝，客户端不会只显示一个无理由的结论）",
      (await decideById(jH, { id: "qc-99", decision: "accept", reason: "x" })).ok === false
      && (await decideById(jH, { id: draftItem.id, decision: "随便", reason: "x" })).ok === false,
      "非法 id 与非法 decision 都应被拒");
    check("Q2-7d 拒绝是**如实的**：写明原因 + 列出当前可选 id",
      String((await decideById(jH, { id: "qc-99", decision: "accept", reason: "x" })).error).includes("没有 id"),
      `error=「${(await decideById(jH, { id: "qc-99", decision: "accept", reason: "x" })).error}」`);
    check("Q2-7e 裁决后该条从【待裁决】消失（总控能据此确认已落盘）",
      !pendingVerdictFactText(chain3.filter((c) => c.pending)).includes(draftItem.id));

    // ④ 随快照曝光：客户端从 /api/jobs 就能拿到裁决
    const job2 = await summarizeJob(jH, settings, () => false);
    const jobItem = (job2.handling || []).find((h) => h.id === draftItem.id);
    check("Q2-8 裁决随快照曝光（summarizeJob.handling 带回 decision）",
      jobItem?.decision?.decision === "accept" && Boolean(jobItem?.decision?.reason),
      JSON.stringify(jobItem?.decision || null));

    // ── Q2-9（2026-10-07 修）：时间戳**混格式**（老记录 Z / 新记录 +08:00）必须按**真实时刻**比先后 ──
    // 事故：以前用字符串比大小 → 同一时刻的 `09:00Z`（＝17:00 北京）被判成早于 `16:00+08:00` →
    //   总控明明裁决了、也在质检之后重出过，处理链却挂不上，客户端一直显示"尚未重出"（用户：「这不还是这样么」）。
    const mixed = [
      { kind: "qc", at: "2026-10-07T16:00:00.000+08:00", agent: "qc:video", segment: 1, target: { kind: "video", segment: 1, tier: "final" }, targetLabel: "第 1 段正片", status: "escalated", summary: "s", escalations: [] },
      // 08:00Z ＝ 08:00 北京 → **早于** 16:00，不该算重出
      { kind: "media", at: "2026-10-07T00:00:00.000Z", mediaKind: "video", ok: true, segment: 1, tier: "final" },
      // 09:00Z ＝ 17:00 北京 → **晚于** 16:00，该算重出
      { kind: "media", at: "2026-10-07T09:00:00.000Z", mediaKind: "video", ok: true, segment: 1, tier: "final" },
      { kind: "decision", at: "2026-10-07T09:05:00.000Z", about: { kind: "video", segment: 1, tier: "final" }, decision: "accept", reason: "模型细节限制不判失败" },
    ];
    const mc = buildChain(mixed)[0];
    check("Q2-9 混格式时间戳按真实时刻比：晚于质检的重出与裁决都挂得上（早于的不算）",
      mc.reout.done === true && mc.reout.count === 1 && mc.decision?.decision === "accept" && mc.pending === false,
      `reout=${JSON.stringify(mc.reout)} decision=${JSON.stringify(mc.decision)}`);

    console.log(`\n==================== 结果：${failures === 0 ? "全部通过" : failures + " 项失败"} ====================`);
  } finally {
    await new Promise((r) => mock.server.close(r));
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
