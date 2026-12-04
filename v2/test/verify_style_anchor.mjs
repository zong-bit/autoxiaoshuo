// 「生成内容必须锚定世界设定/时代技术层级/全片风格」验证（**全程 mock LLM + 零提交 ComfyUI + 隔离临时目录**）。
//
// 用户原话（2026-10-06）：「为什么是中式的垃圾桶呢，而且是未来呀，一点也不赛博朋克呀」；
// 追问：「**不要给我特质化，你是要模型可以理解的通用化，能符合时代背景以及整体风格的。**」
// → 修法：道具/场景/角色的「外观描述 + image.prompt」都写死一条**通用**要求（锚定世界与风格，写清材质/形制工艺代际/使用痕迹三类信息），
//   并把「先起 style」写进总控默认顺序；style 缺失时装配**如实**写明「暂无风格圣经，需从原文自证」；qc:image 增一条**通用**判据。
//
// 本脚本覆盖：
//   ① 端到端 mock（输入＝**自带夹具**里那条道具「蓝色垃圾桶」，形状取自真实任务当时的条目）：请求真带上 ①props.content.txt 的锚定硬要求 ②style.json 事实；
//      产出的 image.prompt 含材质/形制/时代痕迹三类信息、且与 style.json 的 genre/eraTexture/materials 对得上（贴 旧 prompt → 锚定后 prompt 的前后对照）。
//   ② 反例断言：把旧 prompt 喂给 qc:image → 判需修正/升级；结论含「需重抽」且不含具体物件特制措辞；并断言 qc/image.txt 新判据是**通用**的（不含任何具体物件词）。
//   ③ 无 style 场景：装配**如实**写「暂无风格圣经，需从原文自证」（不是静默没有锚）——有 style / 无 style 前后对照。
//   ④ 顺序断言：conductor.txt 写死「先起 style」（style 先于 roles/scenes/props）。
//   ⑤ 零提交：本脚本从不 import comfy，任务里无任何 call_media 事件；只打本地 mock LLM。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import http from "node:http";
import { V2_ROOT, stateFile, jobDir } from "../lib/paths.js";
import { writeState, readState, readTextState } from "../lib/state.js";
import { callAgent } from "../lib/tools.js";
import { buildSubAgentMaterials } from "../lib/materials.js";
import { runQc } from "../lib/qc.js";
import { styleFact } from "../lib/pipelineFacts.js";

const STAMP = Date.now().toString(36);
// 1×1 真 PNG（多模态传图会经 ffmpeg 预处理 → 必须给真图片字节）
const PNG_1PX = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=", "base64");

// ───────── 自带夹具（**不读任何真实任务目录**）─────────
// 为什么改成自带：本脚本原先去读真实任务 job-9d0324 的产物，用户一清理测试任务它就 ENOENT 报红——
// 那是"测试依赖了会被人删掉的数据"的**假红**，不是真回归。夹具按当时那条真实道具（蓝色垃圾桶）的形状**内联**于此。
const FIXTURE_PROP = {
  name: "蓝色垃圾桶",
  kind: "dressing",
  anchor: "scene",
  scene: "雾港街道",
  owner: "",
  interactive: false,
  states: [],
  appearanceAnchor: "街边成排的蓝色垃圾桶，桶身有裂纹与污渍，盖子缺口",
  image: { id: "prop-蓝色垃圾桶", prompt: "一只蓝色的垃圾桶，放在街上，塑料材质", file: "" },
};
const FIXTURE_STYLE = {
  genre: "近未来赛博朋克",
  eraTexture: "旧工业区的近未来：量产金属与合成塑料共存，设备带使用磨损与锈迹，制式落后于中环",
  materials: "铁皮/铸造金属/合成塑料/沥青/旧屏终端；表面大量锈蚀、掉漆、油污与刮痕",
  palette: "霓虹青与钠灯黄，低饱和灰绿底",
  characterStyling: "工装与回收件拼装，义体裸露、二手改装",
};
const FIXTURE_STORY = "雨夜的雾港下环西区，宗馨薇贴着墙往巷子里挪，脚边是一排蓝色垃圾桶，桶盖被雨敲得直响。";

const HR = (t) => console.log(`\n==================== ${t} ====================`);
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}

// ───────── mock LLM（anthropic /v1/messages；按 system 路由）─────────
const captures = [];
const textOf = (content) => (typeof content === "string" ? content : Array.isArray(content) ? content.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : "");
// 道具环节已拆两步（内容步 → 结构步，2026-10-10）：mock 要分开回。
//   内容步（system 含「道具师」）只写内容；结构步（system 含「结构整理员」）把它映射成 `@@道具` 内容块（程序按块装配）。
let propsContentReply = () => "蓝色垃圾桶：街边成排的蓝色垃圾桶，桶身有裂纹与污渍，盖子缺口。";
let propsStructReply = () => "@@道具\n名字: 蓝色垃圾桶\n类别: prop\n出图: oneOff\n参考图-提示词: x";
let qcImageReply = () => ({ verdict: "pass", summary: "（mock）", fixes: [], escalations: [] });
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
      captures.push({ system, user });
      let content;
      if (system.includes("参考图的质检")) content = JSON.stringify(qcImageReply());
      else if (system.includes("结构整理员")) content = String(propsStructReply());
      else if (system.includes("道具师")) content = String(propsContentReply());
      else content = JSON.stringify({ ok: true, note: "（mock）" });
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id: "mock", model: "mock", content: [{ type: "text", text: content }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }));
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ server, port: server.address().port })));
}
const mark = () => captures.length;
const capOf = (sub, since = 0) => { const a = captures.slice(since).filter((c) => c.system.includes(sub)); return a.length ? a[a.length - 1] : { system: "", user: "" }; };

// ───────── 「是否锚定世界」的结构化判据（**测试脚手架**：只用来把 旧 prompt 与 锚定后 prompt 分开；不参与生产逻辑）─────────
// 为什么这样判：三类信息＝材质 / 工艺代际 / 使用痕迹；再加一条「时代锚词与 style.json 有交集」。刻意**不用任何具体物件词**。
const MATERIAL = /金属|铁皮|铸铁|铸造|钢|合金|板材|工业级|回收件|磨砂|合成|塑料|沥青|水泥|模块化/;
const PROCESS = /量产|工业级|民用|自制|改装|拼装|焊接|二手|回收|铸造|冲压|模具|一次性|翻新|老化|型号/;
const TRAIL = /锈|锈蚀|锈迹|磨损|掉漆|油污|油渍|污渍|刮|划痕|修补|补丁|风化|剥落|形变|变形|水垢|磨花|磨白/;
// 时代/世界锚词表：**只收世界-时代-材质工艺类词**，不收"塑料/潮湿/破旧"这类无时代信息的中性词。
const ERA_VOCAB = ["近未来", "未来", "工业", "老旧", "义体", "回收", "二手", "分档", "公司机", "平民机", "黑市", "金属", "铁皮", "铸造", "合成", "沥青", "霓虹", "扫描", "旧屏", "终端", "模块化", "锈", "裸露", "工装", "棚改"];
function checkAnchor(prompt, style) {
  const styleText = JSON.stringify(style);
  const eraWords = ERA_VOCAB.filter((w) => styleText.includes(w));
  const eraHit = eraWords.filter((w) => String(prompt).includes(w));
  return { material: MATERIAL.test(prompt), process: PROCESS.test(prompt), trail: TRAIL.test(prompt), eraHit, ok: MATERIAL.test(prompt) && PROCESS.test(prompt) && TRAIL.test(prompt) && eraHit.length >= 1 };
}

async function writeText(jobId, rel, text) { const f = stateFile(jobId, rel); await fs.mkdir(path.dirname(f), { recursive: true }); await fs.writeFile(f, text, "utf8"); }
async function readLogEvents(jobId) {
  const text = await fs.readFile(path.join(jobDir(jobId), "log.ndjson"), "utf8").catch(() => "");
  return text.split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
}

async function main() {
  HR("准备：自带夹具（道具条目 / 风格圣经 / 原文）——**不读任何真实任务目录**");
  const realProps = { props: [FIXTURE_PROP], skipped: [] };
  const realStyle = FIXTURE_STYLE;
  const realStory = FIXTURE_STORY;
  const realTrash = FIXTURE_PROP;
  const realTrashPng = PNG_1PX;
  console.log(`夹具道具条目：name=${realTrash?.name}｜kind=${realTrash?.kind}｜anchor=${realTrash?.anchor}`);
  console.log(`夹具旧 image.prompt：${realTrash?.image?.prompt}`);
  console.log(`夹具 style.json：genre=${realStyle.genre}｜eraTexture=${String(realStyle.eraTexture).slice(0, 46)}…`);
  console.log(`夹具 materials：${realStyle.materials}`);
  check("准备：夹具齐备（道具条目 + style.json + 原文 + 道具图字节）",
    Boolean(realTrash) && Boolean(realStyle.genre) && realStory.trim().length > 0 && realTrashPng.length > 0);

  const mock = await startMock();
  const settings = {
    llm: { baseUrl: `http://127.0.0.1:${mock.port}/v1`, apiFormat: "anthropic", model: "mock", apiKey: "sk-mock", timeoutMs: 30000, maxConcurrency: 2, mainReasoning: false },
    compute: { nodes: [] },
    agent: { toolRounds: 4 },
    generation: { defaultDuration: 15 },
  };
  const ctx = (jobId) => ({ jobId, settings, signal: null, round: 1 });
  const madeJobs = [];
  try {
    // ① 端到端 mock：夹具道具条目 → 请求带锚定硬要求 + style 事实；产出 prompt 锚定世界
    HR("① 端到端 mock（输入＝夹具道具条目「蓝色垃圾桶」）");
    // 锚定后的 image.prompt（mock 模拟"遵守了新硬要求"的模型输出）——刻意不含任何"该世界之外"的现代居家形制
    const anchoredPrompt = "白底单品设定图：三只并排的工业级回收件垃圾容器，桶身由磨砂金属与铸铁拼装焊接（旧厂棚改一带的量产民用型号，非现代居家造型），表面锈蚀、掉漆、边缘有焊接修补与油污，侧面固定一块锈蚀铁皮雨棚，桶身编号被磨，整体与全片近未来底层工业老旧质感一致；桶身无任何可读文字与标识。";

    // 1a 旧模型行为：直接把自己按现代日常常识补的形制写出来（＝真实 job 里那条 prompt）
    propsContentReply = () => "蓝色垃圾桶：街边成排的蓝色垃圾桶，桶身有裂纹与污渍，盖子缺口。";
    propsStructReply = () => [
      "@@道具",
      "名字: 蓝色垃圾桶",
      "别名: 三个蓝色垃圾桶",
      "类别: dressing",
      "出图: oneOff",
      "场景: 雾港街道",
      "外观: 街边成排的蓝色垃圾桶，桶身有裂纹与污渍，盖子缺口",
      "交互: 否",
      "参考图-用途: 不出图 + 原因",
      "参考图-提示词: 一只蓝色的垃圾桶，放在街上，塑料材质",
    ].join("\n");
    const jLegacy = `sanchor-legacy-${STAMP}`; madeJobs.push(jLegacy);
    await writeText(jLegacy, "story.txt", realStory);
    await writeState(jLegacy, "style.json", realStyle);
    const mL = mark();
    const resL = await callAgent({ role: "props", task: "从原文提取关键物品" }, ctx(jLegacy));
    const reqL = capOf("道具师", mL);
    check("①-1 props 请求 system 真带上「必须锚定世界/时代/风格」硬要求（props.content.txt 写死）",
      reqL.system.includes("必须锚定「世界设定＋时代技术层级＋全片风格」") && reqL.system.includes("三类可执行信息") && reqL.system.includes("禁止默认"),
      `system ${reqL.system.length} 字`);
    check("①-2 props 请求 facts 真带上 style.json 风格圣经（不是静默没有锚）",
      reqL.user.includes("全片风格圣经") && reqL.user.includes(realStyle.genre) && reqL.user.includes("eraTexture") && reqL.user.includes("materials"),
      `含 风格圣经/genre(=${realStyle.genre})/eraTexture/materials=${reqL.user.includes("全片风格圣经")}/${reqL.user.includes(realStyle.genre)}/${reqL.user.includes("eraTexture")}/${reqL.user.includes("materials")}`);
    const legacyOut = (await readState(jLegacy, "props.json")).data.props.find((p) => p.name === "蓝色垃圾桶");
    const legacyChk = checkAnchor(legacyOut.image.prompt, realStyle);
    console.log(`旧 prompt 判定：材质=${legacyChk.material} 形制代际=${legacyChk.process} 使用痕迹=${legacyChk.trail} 时代锚命中=${JSON.stringify(legacyChk.eraHit)}`);
    check("①-3 缺锚的旧 prompt → 判「未锚定」（形制代际/时代锚缺）", legacyChk.ok === false);

    // 1b 遵守新硬要求后的产出
    propsContentReply = () => "蓝色垃圾桶：三只并排的工业级回收件垃圾容器，磨砂金属与铸铁拼装、锈蚀掉漆、焊接修补，桶身编号被磨，侧面固定一块锈蚀铁皮雨棚；宗馨薇钻入其内躲藏。";
    propsStructReply = () => [
      "@@道具",
      "名字: 蓝色垃圾桶",
      "别名: 三个蓝色垃圾桶",
      "类别: prop",
      "出图: recurring",
      "外观: 三只并排的工业级回收件垃圾容器，磨砂金属与铸铁拼装、锈蚀掉漆、焊接修补，桶身编号被磨，侧面固定一块锈蚀铁皮雨棚",
      "流转: 宗馨薇按指示钻入垃圾桶后躲藏→数六十下后贴墙离开",
      "交互: 是",
      "参考图-用途: 跨段复现，出白底单品图固定外观",
      "参考图-提示词: " + anchoredPrompt,
    ].join("\n");
    const jAnchor = `sanchor-anchored-${STAMP}`; madeJobs.push(jAnchor);
    await writeText(jAnchor, "story.txt", realStory);
    await writeState(jAnchor, "style.json", realStyle);
    const resA = await callAgent({ role: "props", task: "从原文提取关键物品" }, ctx(jAnchor));
    const anchoredOut = (await readState(jAnchor, "props.json")).data.props.find((p) => p.name === "蓝色垃圾桶");
    const anchoredChk = checkAnchor(anchoredOut.image.prompt, realStyle);
    console.log(`\n【前后对照】`);
    console.log(`  旧（缺锚）：${legacyOut.image.prompt}`);
    console.log(`    → 材质✓=… 形制代际=${legacyChk.process} 痕迹=${legacyChk.trail} 时代锚=${JSON.stringify(legacyChk.eraHit)} ⇒ 未锚定`);
    console.log(`  新（遵守硬要求）：${anchoredOut.image.prompt}`);
    console.log(`    → 材质=${anchoredChk.material} 形制代际=${anchoredChk.process} 痕迹=${anchoredChk.trail} 时代锚=${JSON.stringify(anchoredChk.eraHit)} ⇒ 已锚定`);
    check("①-4 锚定后的 image.prompt 含 材质/形制工艺代际/使用痕迹 三类信息", anchoredChk.material && anchoredChk.process && anchoredChk.trail);
    check("①-5 锚定后的 image.prompt 与 style.json 的 genre/eraTexture/materials 有交集（时代锚命中 ≥1）", anchoredChk.eraHit.length >= 1, `命中=${JSON.stringify(anchoredChk.eraHit)}`);
    check("①-6 端到端产物落盘且 props 调用 ok", resL.ok === true && resA.ok === true && Boolean(anchoredOut?.image?.prompt));

    // ② 反例：旧 prompt 喂给 qc:image → 判需修正/升级（结论通用、不含具体物件特制措辞）
    HR("② 反例断言：缺时代/材质依据的 prompt → qc:image 判需修正或升级");
    const jQc = `sanchor-qc-${STAMP}`; madeJobs.push(jQc);
    await writeText(jQc, "story.txt", realStory);
    await writeState(jQc, "style.json", realStyle);
    await fs.mkdir(path.join(jobDir(jQc), "images"), { recursive: true });
    await fs.writeFile(stateFile(jQc, "images/prop-蓝色垃圾桶.png"), realTrashPng);
    await writeState(jQc, "props.json", { props: [{ ...realTrash, image: { ...realTrash.image, file: "images/prop-蓝色垃圾桶.png" } }], skipped: [] });
    // mock 按"通用判据"给结论：说清哪里不属于本世界 + 需重抽，**不点名任何具体物件**
    const qcGeneral = { verdict: "escalated", summary: "这张图与全片世界/时代不符，需重抽", fixes: [], escalations: [{ problem: "画面的时代感与材质、工艺代际不属于本片世界（与风格圣经的 eraTexture/materials 相悖）：形制按本世界之外的日常常识补成，需重抽", needs: "conductor", reason: "需重出图（由总控决定，程序与本质检都不自动重出）" }] };
    qcImageReply = () => qcGeneral;
    const mQ = mark();
    const qcRes = await runQc({ role: "qc:image", type: "prop", name: "蓝色垃圾桶" }, ctx(jQc));
    const qcCap = capOf("参考图的质检", mQ);
    const conclusion = `${qcRes.qcSummary || ""} ${(qcRes.escalations || []).map((e) => e.problem).join(" ")}`;
    console.log(`qc:image 结论（中文）：${qcRes.qcSummary}`);
    console.log(`  problem：${qcRes.escalations?.[0]?.problem}`);
    check("②-1 qc:image 判需修正或升级（status=escalated）", qcRes.status === "escalated" && qcRes.escalations.length >= 1);
    check("②-2 结论写明「需重抽」", conclusion.includes("需重抽"));
    check("②-3 结论里不含具体物件特制措辞（通用口径）", !/垃圾桶|垃圾箱|塑料桶|铁皮箱/.test(conclusion), `结论=${conclusion.slice(0, 80)}…`);
    check("②-4 qc:image 的 system 真带上新通用判据（世界/时代/风格不符 → 判需修正或升级）",
      qcCap.system.includes("世界设定 / 时代技术层级 / 全片风格") && qcCap.system.includes("需重抽") && qcCap.system.includes("通用判据，对任意条目生效"));
    const qcPromptSrc = await fs.readFile(path.join(V2_ROOT, "prompts", "qc", "image.txt"), "utf8");
    check("②-5 qc/image.txt 的判据是通用的（不含任何具体物件词 / 无「某类东西必须是某材质」特例）",
      !/垃圾桶|垃圾箱|塑料桶|铁皮箱|帆船|灯笼/.test(qcPromptSrc) && qcPromptSrc.includes("罗列具体物件") && qcPromptSrc.includes("某类东西必须是某种材质"));
    check("②-6 qc:image 不重出图（本任务零 call_media 事件）",
      (await readLogEvents(jQc)).filter((e) => e.type === "call_media").length === 0);

    // ③ 无 style 场景：装配如实写「暂无风格圣经，需从原文自证」
    HR("③ 无 style.json 的场景：装配如实说「暂无风格圣经，需从原文自证」（不许静默没有锚）");
    const jNoStyle = `sanchor-nostyle-${STAMP}`; madeJobs.push(jNoStyle);
    await writeText(jNoStyle, "story.txt", realStory);
    const noStyleFacts = (await buildSubAgentMaterials("props", ctx(jNoStyle), { scope: "" })).facts;
    const noStyleText = noStyleFacts.map((f) => String(f?.text || "")).join("\n");
    const withStyleFacts = (await buildSubAgentMaterials("props", ctx(jAnchor), { scope: "" })).facts;
    const withStyleText = withStyleFacts.map((f) => String(f?.text || "")).join("\n");
    console.log(`无 style：style 事实＝${JSON.stringify(noStyleText.split("\n").find((l) => l.includes("全片风格圣经")) || "(无)").slice(0, 150)}`);
    console.log(`有 style：style 事实含 genre=${withStyleText.includes("赛博朋克")}`);
    check("③-1 无 style.json → 装配**如实**写明「尚未产出 / 没有可引用的风格锚点 / 从原文自证」",
      noStyleText.includes("全片风格圣经") && noStyleText.includes("尚未产出") && noStyleText.includes("从原文自证"));
    check("③-2 无 style.json → 不是静默缺席（styleFact 返回非空事实）",
      Boolean(await styleFact(jNoStyle)) && typeof (await styleFact(jNoStyle)).text === "string");
    check("③-3 有 style.json → 装配带上风格圣经（前后对照：有/无两态都可见）",
      withStyleText.includes("全片风格圣经 style.json") && withStyleText.includes("赛博朋克"));
    check("③-4 同一处实现：缺失与存在都由 styleFact（pipelineFacts.js）给出，未另开第二份",
      noStyleText.includes("不得套用现代日常常识形制") && withStyleText.includes("逐项对齐 genre/eraTexture/materials/palette/characterStyling"));

    // ④ 顺序断言：conductor.txt 写死「先起 style」
    HR("④ 顺序断言：总控默认顺序「先起 style」");
    const conductorSrc = await fs.readFile(path.join(V2_ROOT, "prompts", "conductor.txt"), "utf8");
    const orderLine = conductorSrc.split("\n").filter((l) => l.includes("先起 `style`") || l.includes("视觉圣经(style) → 提取")).map((l) => l.trim());
    console.log(`conductor.txt 顺序原文：\n  ${orderLine.join("\n  ")}`);
    check("④-1 流水说明里 style 先于 roles/scenes/props", conductorSrc.includes("视觉圣经(style) → 提取(roles/scenes/props)"));
    check("④-2 「默认顺序：先起 style」写死，且说明三者必须在 style 之后发", conductorSrc.includes("默认顺序：先起 `style`") && conductorSrc.includes("必须在 `style` 产出之后再发"));
    check("④-3 写明 style 缺失时程序会如实告知「暂无风格圣经，需从原文自证」", conductorSrc.includes("暂无风格圣经，需从原文自证"));

    // ⑤ 零提交
    HR("⑤ 零提交证据");
    let mediaEvents = 0;
    for (const j of madeJobs) mediaEvents += (await readLogEvents(j)).filter((e) => e.type === "call_media").length;
    console.log(`本脚本 ${madeJobs.length} 个夹具任务的 call_media 事件合计＝${mediaEvents}（从不 import comfy；CALL_MEDIA 未发生）`);
    check("⑤ 全程零提交出图/出片（无任何 call_media 事件）", mediaEvents === 0);

    console.log(`\n=== 「锚定世界/时代/风格」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  } finally {
    for (const j of madeJobs) await fs.rm(jobDir(j), { recursive: true, force: true }).catch(() => {});
    await new Promise((r) => mock.server.close(r));
  }
  process.exitCode = failures === 0 ? 0 : 1;
}

main().catch((e) => { console.error("验证脚本异常：", e); process.exitCode = 1; });
