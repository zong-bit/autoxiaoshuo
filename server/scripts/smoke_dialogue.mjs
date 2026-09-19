// 任务内对话线冒烟测试：消息总线 + 任务内记忆 + 身份对照表 + "找导演单线"规则。
// 运行：node scripts/smoke_dialogue.mjs
//
// 为什么锁这几条：用户定稿（投资人）——"每个节点都是可以互相对话探讨的……身份标签也给他们设定好了，
// 谁发的消息，标注清楚了""至少任务内保持记忆""避免两个同时去找导演"，以及"打回时要保留好上下文，
// 好知道修改哪里"。这几点一旦回归，团队就退回"只会输出程序化内容"。
// 全部用临时任务目录（data/jobs/smoke_dialogue_*），跑完自删，不碰任何真实任务数据。
import fs from "node:fs/promises";
import path from "node:path";
import { JobManager } from "../lib/jobs.js";
import { CONTEXT_COMPRESS_TOKENS, CONTEXT_LIMIT_TOKENS, JOBS_DIR, tokenBudgetToChars } from "../lib/settings.js";
import { identityBlock, identityTableJson, roleIdOfLabel } from "../lib/agentIdentity.js";
import { briefBlock, dialogueDropStats, isPureAck, loadDialogue, openDirectorRequest, shootingSignOff, stripThinking } from "../lib/job/teamDialogue.js";
import { contextBudget, contextStats, planContextBudget } from "../lib/agent.js";

let failed = 0;
function check(name, cond) {
  if (cond) console.log(`  ok  ${name}`);
  else {
    failed += 1;
    console.error(`FAIL  ${name}`);
  }
}

const stamp = Date.now().toString(36);
const created = [];
function tempJob(suffix, extra = {}) {
  const id = `smoke_dialogue_${stamp}_${suffix}`;
  created.push(path.join(JOBS_DIR, id));
  return {
    id,
    events: [],
    listeners: new Set(),
    controller: new AbortController(),
    settings: {},
    segments: [],
    cancelled: false,
    ...extra,
  };
}

// 冒烟里不落 job.json（只验对话线），也不让任何异常写到真实任务上
function makeManager() {
  const manager = new JobManager();
  manager.schedulePersist = () => {};
  manager.persistJob = async () => {};
  return manager;
}
const manager = makeManager();

// ———— ① 消息能落盘并读回（＝任务内记忆：重启后新 job 对象仍读得到）————
const jobA = tempJob("a");
const first = await manager.sayLine(jobA, {
  from: "A8 分段工程师",
  to: ["A5 编剧"],
  kind: "质疑",
  text: "第 3 段的场景名与骨架不一致（写成「拆解铺」），请改成骨架里的「黑市拆解铺」。",
  refs: { stage: "segmentation", segment: 2 },
});
const reread = await loadDialogue(tempJob("a")); // 新对象＝服务重启后续跑
check("①消息落盘在任务内并能读回（新 job 对象仍读得到）", reread.length === 1 && reread[0].text === first.text);
const fileHasLine = (await fs.readFile(path.join(JOBS_DIR, jobA.id, "dialogue.jsonl"), "utf8"))
  .trim()
  .split("\n")
  .map((line) => JSON.parse(line));
check("①落盘位置＝data/jobs/<id>/dialogue.jsonl，且是逐行 JSONL（可增量扫尾）",
  fileHasLine.length === 1 && fileHasLine[0].id === first.id && Array.isArray(fileHasLine[0].to));
check("①发言同时写进运行日志（两套视图同一句话，不打两套口径）",
  jobA.events.some((event) => event.type === "dialogue" && event.message.includes("A8 分段工程师") && event.message.includes("A5 编剧")));

// ———— ② to/from/kind 完整（身份标注清楚：谁发的、发给谁、什么性质）————
check("②from 带角色 id 与岗位（「A6 转场指导」这种写法也解析得回来）", roleIdOfLabel("A6 转场指导") === "A6" && reread[0].from.role === "A8" && reread[0].from.post === "分段工程师");
check("②to 是角色 id 数组、kind 落在约定枚举内", Array.isArray(reread[0].to) && reread[0].to[0] === "A5" && reread[0].kind === "质疑");
check("②refs 指向产物（阶段/段号），供下一个人「知道改哪里」", reread[0].refs.stage === "segmentation" && reread[0].refs.segment === 2);

// 增量读：sinceId 只返回其后的新消息（客户端窗口轮询用）
const second = await manager.sayLine(jobA, { from: "A5 编剧", to: ["A8 分段工程师"], kind: "反驳", text: "我核对过剧本原文，第 3 段确实是拆解铺的第二进，不算写错。" });
const delta = await manager.readDialogueLines(jobA, { sinceId: first.id });
check("②?sinceId= 增量读回（只返回该条之后的新消息）", delta.length === 1 && delta[0].id === second.id);

// 注入给某个 Agent：**与它相关的对话全给原文**（不再只给"最近 12 条"）+ 待它回答的问题
const briefForWriter = await briefBlock(jobA, "A5", { stage: "segmentation" });
check("②注入上下文：带身份与对照表、带与它相关的对话、带「当前产物现状」指引",
  briefForWriter.includes("团队与身份｜你＝A5 编剧") &&
    briefForWriter.includes("A8 分段工程师") &&
    briefForWriter.includes("【与你相关的对话") &&
    briefForWriter.includes("【当前产物现状】"));
const briefForStranger = await briefBlock(jobA, "A3", { stage: "props" });
check("②截断策略：与它无关的对话不进注入块（不塞全量）", !briefForStranger.includes("场景名与骨架不一致"));

// 别人质疑了我、我还没回过话 → 注入块必须把这条列为「待你回答/修正的问题」
const jobB = tempJob("b");
await manager.sayLine(jobB, { from: "A6 转场指导", to: ["A4 场景设计师"], kind: "质疑", text: "第 5 段换场的衔接元素没写清（缺落点），请补上。" });
const briefForPending = await briefBlock(jobB, "A4", { stage: "scenes" });
check("②被质疑未回话＝列进「待你回答/修正的问题」（责任方不会漏看）",
  briefForPending.includes("【待你回答/修正的问题】") && briefForPending.includes("A6 转场指导"));

// ———— ③ 找导演的单线规则：同一时刻只有一条待导演请求，序号靠后的接手合并 ————
const jobC = tempJob("c");
const req1 = await manager.requestDirectorLine(jobC, "A5 编剧", "第 2 场台词归属拿不准，请导演定。");
check("③第一条申请＝唯一待回复请求", req1.ok === true && req1.queued === false && (await openDirectorRequest(jobC))?.id === req1.request.id);
const req2 = await manager.requestDirectorLine(jobC, "A3 道具师", "刀具外观跨段不一致，请导演定。");
check("③序号靠前的一方不再新增请求（并入已有那条，避免两个同时去找导演）",
  req2.ok === false && req2.merged === true && (await openDirectorRequest(jobC)).id === req1.request.id);
const req3 = await manager.requestDirectorLine(jobC, "A9 图片提示词师", "参考图该用哪一张，请导演定。");
check("③序号靠后的一方接手合并（A9 ＞ A5：接手后由它统一呈报）",
  req3.ok === true && req3.takenOver === true && req3.mergedWith === req1.request.id);
check("③接手后仍然只有一条待回复请求（排队不变多）", (await openDirectorRequest(jobC)).id === req3.request.id);
const dirLines = await loadDialogue(jobC);
check("③合并过程留痕（被并入方收到一条通知，知道去找导演也没用）",
  dirLines.some((msg) => msg.kind === "通知" && msg.to.includes("A5") && msg.text.includes("同一时刻只允许一条待导演回复的请求")));

// ———— ④ 打回消息必须带上一轮双方的原话（用户点名："好知道修改哪里"）————
const jobD = tempJob("d");
const gate = makeManager();
// 验收员永远判不通过：第 1 轮打回 → 第 2 轮打回（此时必须带上一轮双方原话）→ 会诊（stub）→ 上报（stub）
gate.reviewHandoffSafe = async () => {
  const defect = { item: "第 3 段台词说错了人（应为郑宏）", severity: "blocking", owner: "A8 分段工程师", fix: "把说话人改成郑宏", evidence: "「郑宏：别动」" };
  return { accepted: false, unverified: false, defects: [defect], blocking: [defect], summary: "1 条阻断：台词归属错" };
};
gate.consultHandoff = async () => ({ resolution: "escalate", owner: "", action: "", summary: "会诊也觉得改不动", investorBrief: "" });
gate.stopForInvestor = async () => {};
let redos = 0;
await gate.runHandoffGate({
  job: jobD,
  stageId: "segmentation",
  title: "A8 分段交付",
  deliverable: () => "【分段交付物】第 3 段：磨刀人甲说「别动」——这一版把台词说给了磨刀人甲",
  criteria: "（冒烟用）",
  materials: "（冒烟用）",
  owners: ["A8 分段工程师"],
  maxRounds: 2,
  onRedo: async () => {
    redos += 1;
  },
});
const redoLines = (await loadDialogue(jobD)).filter((msg) => msg.kind === "质疑");
check("④打回＝一条质疑消息，from 是验收方、to 是责任角色（谁被点名清清楚楚）",
  redoLines.length === 2 && redoLines[0].from.role === "REV" && redoLines[0].to[0] === "A8" && redoLines[1].to[0] === "A8");
check("④第 2 轮打回带上**验收方上一轮的原话**", redoLines[1].text.includes("上一轮的原话") && redoLines[1].text.includes("台词归属错"));
check("④第 2 轮打回带上**责任方上一次交付的原话**", redoLines[1].text.includes("上次交付）的原话") && redoLines[1].text.includes("说给了磨刀人甲"));
// maxRounds=2：第 1 轮打回会真的触发一次返工，第 2 轮打回后按原逻辑转内部会诊（会诊已 stub）
check("④打回确实驱动了返工（对话仍是叠加的，不改判定链路）", redos === 1);
check("④会诊裁决落进对话线（kind=裁决，from=导演）",
  (await loadDialogue(jobD)).some((msg) => msg.kind === "裁决" && msg.from.role === "DIR" && msg.text.includes("内部会诊")));

// ———— 身份对照表：单一来源，覆盖用户点名的全部角色 ————
const identities = identityTableJson();
const ids = identities.map((row) => row.id);
check("身份表覆盖用户点名角色（A0-A10/P0/场记/导演/总导演/投资人）",
  ["A0", "A1", "A2", "A3", "A4", "A5", "A6", "A7", "A8", "A9", "A10", "SUP", "P0", "DIR", "GDIR", "INV"].every((id) => ids.includes(id)));
check("身份表每人都有职责与权限（权限里写明「只有总导演可改原文」）",
  identities.every((row) => row.duty && row.can) && identities.find((row) => row.id === "GDIR").can.includes("可改原文"));
check("身份块能按角色取（注入用），且含「谁能审谁」",
  identityBlock("A8").includes("A8 分段工程师") && identityBlock("A8").includes("能审你的人："));

// ———— ⑤ 开拍前会签：各角色**自己用模型发言**（失败降级，但不挂任务、不改会签判定）————
const jobE = tempJob("e");
const spoke = [];
const signOff = await shootingSignOff(jobE, {
  title: "开拍前会签（导演）",
  owners: ["A4 场景设计师", "A6 转场指导"],
  // 有缺陷清单时只有被点到的责任角色发言（与改动前一致）；这里两位都被点到
  defects: [
    { owner: "A6 转场指导", item: "第 5 段换场没写衔接元素", fix: "补写前一场的什么接进后一场的什么" },
    { owner: "A4 场景设计师", item: "场景卡缺中央工作台", fix: "补进基准图提示词" },
  ],
  accepted: false,
  summary: "1 条阻断",
  plan: { criteria: "（冒烟用）判据", deliverable: "【场景注册表】…", materials: "【骨架场次顺序】…" },
  speak: async ({ roleId, mine, plan }) => {
    spoke.push({ roleId, mines: mine.length, hasPlan: Boolean(plan?.criteria) });
    if (roleId === "A6") throw new Error("模型调用失败");
    return { kind: "质疑", text: `我是 ${roleId}，我这一环的风险是：转场图还没落地，请 A6 先确认。` };
  },
});
const linesE = await loadDialogue(jobE);
check("⑤拍前会签：各角色自己发言（模型内容与 kind 被采用、to=全体）",
  linesE.some((m) => m.from.role === "A4" && m.to === "全体" && m.kind === "质疑" && m.text.includes("请 A6 先确认")));
check("⑤发言失败的角色降级为结构化意见（不挂任务），并收进 degraded 交由调用方写事件",
  signOff.degraded.join(",") === "A6" &&
    linesE.some((m) => m.from.role === "A6" && m.text.includes("我这一环被点出 1 处")));
check("⑤发言入参带上了「拍摄计划要点」，导演裁决仍在（会签结构不变）",
  spoke.length === 2 && spoke.every((s) => s.hasPlan && s.mines === 1) &&
    linesE.some((m) => m.from.role === "DIR" && m.kind === "裁决" && m.text.includes("会签结论")));

// ———— ⑥ 思考与正文分开存：思考**落盘/可展示**，但**绝不进上下文**（落盘 + 注入两条路径）————
// 用户定稿：「Agent 对话有一个关键问题，就是思考不要进入上下文，直接剥离就行了」，
// 随后投资人澄清：「剥离思考只是不进上下文，不是说不允许展示啊，该给我展示还给我展示啊」。
// 所以：thinking 字段保留思考（给界面折叠展示），text 只有正文（唯一进上下文、唯一计入预算）。
const jobF = tempJob("f");
const refsF = { stage: "prompts", segment: 5 };
const withThinking = await manager.sayLine(jobF, {
  from: "A9 图片提示词师",
  to: ["A2 选角指导"],
  kind: "质疑",
  text:
    "<thinking>先看看 A2 给的外貌锚点，他大概不认这个。</thinking>\n" +
    "思考：这到底算不算我这一环的锅\n" +
    "第 6 段角色外貌锚点与 A2 的选角表不一致，请按选角表把 appearanceAnchor 改成「深灰风衣、左眉疤」。",
  refs: refsF,
});
// 新增①：落盘后 thinking 保留了思考、text 只有正文
check(
  "⑥落盘后 thinking 保留思考原文、text 只含正文（思考不被丢弃，只是与正文分字段）",
  Boolean(withThinking) &&
    withThinking.thinking.includes("先看看 A2 给的外貌锚点") &&
    withThinking.thinking.includes("算不算我这一环的锅") &&
    !withThinking.text.includes("先看看") &&
    !withThinking.text.includes("算不算我这一环的锅") &&
    withThinking.text.includes("请按选角表把 appearanceAnchor 改成"),
);
const fileF = await fs.readFile(path.join(JOBS_DIR, jobF.id, "dialogue.jsonl"), "utf8");
const lineF = JSON.parse(fileF.trim().split("\n")[0]);
check(
  "⑥落盘文件里同时存了 text 与 thinking（历史读回/界面展示都拿得到）",
  lineF.text.includes("请按选角表") &&
    !lineF.text.includes("先看看") &&
    lineF.thinking.includes("先看看 A2 给的外貌锚点") &&
    lineF.thinking.includes("算不算我这一环的锅"),
);

// 新增②：注入块里不含 thinking（同一份数据，注入侧只取 text）
const briefThink = await briefBlock(jobF, "A2", { stage: "prompts" });
const rowsThink = briefThink.split("\n").filter((line) => /^- \d{2}:\d{2} /.test(line));
check(
  "⑥注入块里不含 thinking 内容（硬纪律：注入只取 text，思考永不进上下文）",
  rowsThink.length === 1 &&
    rowsThink.every((line) => !line.includes("先看看") && !line.includes("算不算我这一环的锅")) &&
    rowsThink[0].includes("请按选角表把 appearanceAnchor 改成"),
);

// 新增③：text 为空但有 thinking 的消息**仍落盘**（text:""），且注入时被跳过
const onlyThinking = await manager.sayLine(jobF, {
  from: "A9 图片提示词师",
  to: ["A2 选角指导"],
  kind: "质疑",
  text: "<thinking>我先想想他会不会反驳我</thinking>\n思考：还没有结论",
  refs: refsF,
});
const fLines = await loadDialogue(jobF);
const pureThinkMsg = fLines.find((m) => m.id === onlyThinking?.id);
check(
  "⑥text 为空但有 thinking 的消息仍落盘（text=\"\"、thinking 有内容），不被丢弃、也不计丢弃数",
  Boolean(onlyThinking) &&
    pureThinkMsg?.text === "" &&
    pureThinkMsg.thinking.includes("还没有结论") &&
    fLines.length === 2 &&
    dialogueDropStats(jobF).thinking === 0,
);
const briefPure = await briefBlock(jobF, "A2", { stage: "prompts", budget: 2000 });
check(
  "⑥空正文的纯思考消息在注入时被跳过（不占注入行、更不注入思考）",
  (briefPure.match(/^- \d{2}:\d{2} /gm) || []).length === 1 && !briefPure.includes("还没有结论"),
);

// 历史文件里**已存**的带思考旧数据：读盘时把混在正文里的思考归到 thinking（展示保留、上下文救回）
await fs.appendFile(
  path.join(JOBS_DIR, jobF.id, "dialogue.jsonl"),
  `${JSON.stringify({
    id: "legacy1",
    at: new Date().toISOString(),
    from: { role: "A2", post: "选角指导" },
    to: ["A9"],
    kind: "反驳",
    text: "<thinking>他肯定要说我不看原文</thinking>\n第 6 段锚点我核过原文，就是深灰风衣，不改。",
    refs: refsF,
  })}\n`,
  "utf8",
);
const legacyJob = tempJob("f"); // 新 job 对象＝重启后续跑，从文件重建记忆
const legacyList = await loadDialogue(legacyJob);
const legacyMsg = legacyList.find((m) => m.id === "legacy1");
const legacyText = legacyList.map((m) => m.text).join("\n");
check(
  "⑥历史 dialogue.jsonl 里混在正文的思考在**读盘**时归到 thinking 字段（正文与展示两不丢）",
  !legacyText.includes("肯定要说我不看原文") &&
    legacyText.includes("我核过原文") &&
    Boolean(legacyMsg) &&
    legacyMsg.thinking.includes("肯定要说我不看原文"),
);
const briefF = await briefBlock(legacyJob, "A9", { stage: "prompts" });
// 只查"对话行"：身份块里的对话纪律本身要提到 <thinking>（那是给模型看的规则），不能算思考内容
const rowLinesF = briefF.split("\n").filter((line) => /^- \d{2}:\d{2} /.test(line));
check(
  "⑥注入块里没有思考内容（历史旧数据在读盘时归到 thinking，注入只取 text）",
  rowLinesF.length === 2 &&
    rowLinesF.every((line) => !line.includes("<thinking>") && !line.includes("思考：") && !line.includes("肯定要说我不看原文")) &&
    rowLinesF.some((line) => line.includes("请按选角表把 appearanceAnchor 改成")) &&
    rowLinesF.some((line) => line.includes("我核过原文")),
);
check("⑥stripThinking 直测：标记段/思维过程段落剥掉、结论与证据逐字保留", (() => {
  const out = stripThinking("我先想想该怎么回他。\n\n推理：他在挑我的锚点\n\n结论：第 3 段台词归错人了，请 A8 改成郑宏（依据：原文第 47 行）。");
  return !out.includes("我先想想") && !out.includes("推理：") && out.includes("结论：第 3 段台词归错人了");
})());

// 新增④：思考不计入上下文预算（预算只算 text，正文本身按"原文优先"给全）
const jobT = tempJob("t");
const bigThinking = await manager.sayLine(jobT, {
  from: "A9 图片提示词师",
  to: ["A2 选角指导"],
  kind: "质疑",
  text: `<thinking>${"冗长推理内容".repeat(400)}</thinking>\n短正文甲。`,
  refs: refsF,
});
await manager.sayLine(jobT, { from: "A2 选角指导", to: ["A9 图片提示词师"], kind: "反驳", text: "短正文乙。", refs: refsF });
// 预算 120 字、两条短正文合计约 76 字：两条都放得下（若超长 thinking 被计入预算，第二行必被挤掉）
const briefBudget = await briefBlock(jobT, "A9", { stage: "prompts", budget: 120 });
const rowsBudget = briefBudget.split("\n").filter((line) => /^- \d{2}:\d{2} /.test(line));
check(
  "⑥思考不计入上下文预算（预算只算 text：超长 thinking 不挤掉另一条正文）",
  Boolean(bigThinking) &&
    bigThinking.thinking.length > 1000 &&
    rowsBudget.length === 2 &&
    rowsBudget.some((line) => line.includes("短正文甲")) &&
    rowsBudget.some((line) => line.includes("短正文乙")),
);

// ———— ⑦ 禁止确认性废话（程序层硬约束：纯确认消息不落盘 + warning）————
// 用户定稿：「收到指令或者讨论完毕，就去执行不要再回复了……不然很可能两个 agent 对话起来没完没了」。
const jobG = tempJob("g");
const ackMsg = await manager.sayLine(jobG, { from: "A6 转场指导", to: ["A4 场景设计师"], kind: "通知", text: "收到，我这就去办。" });
check("⑦纯确认消息被丢弃、不落盘（收到/好的/明白 这类零信息量回话）", ackMsg === null && (await loadDialogue(jobG)).length === 0);
check(
  "⑦丢弃写了 warning（可丢弃但不许静默，便于观察）",
  jobG.events.some((e) => e.type === "warning" && e.message.includes("纯确认废话")),
);
check(
  "⑦判据不误伤有实质内容的消息（带产物定位/动作的照常落盘）",
  isPureAck("好的，明白") && isPureAck("收到，我这就去办") && !isPureAck("好的，我把第 3 段的台词归属改成郑宏") && !isPureAck("明白，锚点不一致这条我认"),
);

// ———— ⑧ 防乒乓：同一议题来回上限 2 轮，第 3 轮定格为裁决并停止往返 ————
const jobH = tempJob("h");
const refsH = { stage: "segmentation", segment: 2 };
const m1 = await manager.sayLine(jobH, {
  from: "A8 分段工程师",
  to: ["A5 编剧"],
  kind: "质疑",
  text: "第 3 段的台词归属错了（把 B 的台词给了 A），请按剧本原文改回来。",
  refs: refsH,
});
const m2 = await manager.sayLine(jobH, {
  from: "A5 编剧",
  to: ["A8 分段工程师"],
  kind: "反驳",
  text: "我核过剧本原文，第 3 段那句本来就是 A 说的，这一版不动。",
  refs: refsH,
});
const afterTwo = (await loadDialogue(jobH)).length; // 第 3 轮之前先记数（第 3 轮会落定格裁决）
const m3 = await manager.sayLine(jobH, {
  from: "A8 分段工程师",
  to: ["A5 编剧"],
  kind: "质疑",
  text: "那你把原文第 47 行的证据贴出来，否则我仍认为归属是错的。",
  refs: refsH,
});
const hLines = await loadDialogue(jobH);
check("⑧同一议题来回 2 轮内照常落盘（防乒乓不误伤正常讨论）", Boolean(m1) && Boolean(m2) && afterTwo === 2);
check(
  "⑧第 3 轮被定格：落的是 kind=裁决，原质疑不再落盘",
  hLines.length === 3 && hLines[2].kind === "裁决" && hLines[2].text.includes("【议题定格】") && !hLines.some((m) => m.text.includes("第 47 行的证据")),
);
check(
  "⑧定格裁决由序号靠后的一方落；两方都没有裁决权时落到导演 DIR，且发给争议双方",
  hLines[2].from.role === "DIR" && hLines[2].to.includes("A5") && hLines[2].to.includes("A8"),
);
const m4 = await manager.sayLine(jobH, { from: "A5 编剧", to: ["A8 分段工程师"], kind: "质疑", text: "那我再问一次：第 3 段到底是谁说的？", refs: refsH });
check("⑧定格后同议题再吵被直接丢弃（真正「停止往返」）", m4 === null && (await loadDialogue(jobH)).length === 3);
check("⑧来回超限写了 warning（pingpong 计数＝定格 1 次 + 丢弃 1 次）", dialogueDropStats(jobH).pingpong === 2);

// ———— ⑨ 上下文 64k 上限 / 55k 触发压缩（单一来源 + 先截对话再压历史）————
const bud = contextBudget({});
check(
  "⑨64k/55k 是单一来源（settings.js 常量）且换算口径生效",
  CONTEXT_LIMIT_TOKENS === 64000 &&
    CONTEXT_COMPRESS_TOKENS === 55000 &&
    bud.limitChars === tokenBudgetToChars(CONTEXT_LIMIT_TOKENS) &&
    bud.compressAtChars === tokenBudgetToChars(CONTEXT_COMPRESS_TOKENS) &&
    bud.limitTokens === 64000 &&
    bud.compressAtTokens === 55000,
);
// 64k 是硬上限：老配置里存的历史值（实测 data/settings.json 是 100000 字＝150k token）会被封顶，只能往下调
check(
  "⑨老配置里的历史上限被 64k 口径封顶（100000 字＝150k token 不能再生效）",
  contextBudget({ agent: { maxContextChars: 100000 } }).limitChars === tokenBudgetToChars(CONTEXT_LIMIT_TOKENS) &&
    contextBudget({ agent: { maxContextChars: 100000 } }).limitTokens === 64000 &&
    contextBudget({ agent: { maxContextChars: 20000 } }).limitChars === 20000,
);
// 阈值确实生效：40k 字（≈60k token）已过 55k 压缩线、未过 64k 上限 → 该压
const midJob = { id: "smoke_budget_mid", events: [], registries: {}, agentState: { dialogue: [], consultations: [], summary: "摘要".repeat(20000) } };
const mid = contextStats(midJob, {});
check(
  "⑨55k 先触发（40k 字≈60k token：overBudget=true 但 overLimit=false）",
  mid.totalChars >= mid.compressAtChars && mid.totalChars < mid.maxContextChars && mid.overBudget === true && mid.overLimit === false,
);
const smallJob = { id: "smoke_budget_small", events: [], registries: {}, agentState: { dialogue: [], consultations: [], summary: "摘要".repeat(500) } };
const small = contextStats(smallJob, {});
check("⑨未到 55k 不触发压缩", small.overBudget === false && small.overLimit === false);
// 顺序：①先按预算截对话块（额度＝压缩线 − 压不动部分），②截完仍到线才压历史
const planMid = planContextBudget({ job: midJob, settings: {}, dialogueChars: 8000 });
const planSmall = planContextBudget({ job: smallJob, settings: {}, dialogueChars: 5000 });
check(
  "⑨先截对话：对话块额度＝压缩线 − 压不动部分，超了只截对话（不先付压缩的代价）",
  planMid.dialogueCapChars === 0 && planMid.dialogueTrimmed === true && planMid.compressNow === true && planMid.overLimit === false,
);
check(
  "⑨再压历史：额度够用时对话块原样保留、compressNow=false（不白花一次压缩调用）",
  planSmall.dialogueCapChars === planSmall.compressAtChars - planSmall.reservedChars &&
    planSmall.cappedDialogueChars === 5000 &&
    planSmall.dialogueTrimmed === false &&
    planSmall.compressNow === false,
);
// 对话注入块也要能按预算截（**原文优先**：预算够就全给；只到上限才截，且截了必须注明"本条已截断"）
const rowsOf = (block) => (block.match(/^- \d{2}:\d{2} /gm) || []).length;
const briefWide = await briefBlock(legacyJob, "A9", { stage: "prompts" });
const briefNarrow = await briefBlock(legacyJob, "A9", { stage: "prompts", budget: 40 });
check("⑨对话注入块按预算截断（窄预算下只留最新的那一条，并注明「本条已截断」）",
  rowsOf(briefWide) === 2 && rowsOf(briefNarrow) === 1 && briefNarrow.includes("（本条已截断）") && briefNarrow.includes("未注入"));
check("⑨到上限只能截时写 warning 事件（可截断，但不许静默）",
  legacyJob.events.some((e) => e.type === "warning" && e.message.includes("上下文已超上限")));

// ———— ⑩ 注入策略＝**原文优先，装不下才压缩**（用户 2026-09-19 纠正）————
// 用户原话：「不对，超出上下文限制才需要去压缩，而不是只保留最近几条，不然前面不就都丢了？
// 应该是原文保留多少条，其他的压缩。」这一节锁六条：①20 条相关对话全给原文（不再只给 12 条）
// ②单条 800 字完整注入（不再截 200）③顶到压缩线时最旧的压成摘要、较新的仍是原文（摘要口径含"仍未解决/待回答"）
// ④摘要不含思考 ⑤压缩结果落盘复用（第二次唤起不重压，重启后仍复用）⑥相关但无关我的对话不进来（各 agent 独立）。
const jobK = tempJob("k");
for (let i = 0; i < 20; i += 1) {
  // refs 逐条不同：老口径按 refs 挑"最近 12 条"，新口径不挑不选——相关就给全
  await manager.sayLine(jobK, {
    from: "A8 分段工程师",
    to: ["A5 编剧"],
    kind: "通知",
    text: `第 ${i + 1} 条：第 ${i + 1} 段的场景名与骨架不一致（写成「拆解铺」），请改成骨架里的「黑市拆解铺」。标记K[${i + 1}]。`,
    refs: { stage: "segmentation", segment: i },
  });
}
await manager.sayLine(jobK, { from: "A6 转场指导", to: "全体", kind: "通知", text: "全体通知：第 9 段的转场元素统一按骨架顺序对齐。标记Q。" });
await manager.sayLine(jobK, { from: "A3 道具师", to: ["A4 场景设计师"], kind: "通知", text: "刀具外观与场景卡对不上。标记X。" });
const briefK = await briefBlock(jobK, "A8", { stage: "segmentation" });
check(
  "⑩20 条相关对话**全给原文**（取消「最近 12 条」硬截断；to=全体 照常注入）",
  rowsOf(briefK) === 21 && briefK.includes("标记K[1]") && briefK.includes("标记K[12]") && briefK.includes("标记K[20]") && briefK.includes("标记Q"),
);
check(
  "⑩相关＝from=我 / to 含我 / to=全体：与我无关的对话不进注入块（各 agent 上下文相互独立）",
  !briefK.includes("标记X"),
);

const jobL = tempJob("l");
const longBody = `开头标记L${"长".repeat(790)}结尾标记L`; // ≈ 800 字
await manager.sayLine(jobL, { from: "A8 分段工程师", to: ["A9 图片提示词师"], kind: "通知", text: longBody, refs: { stage: "segmentation" } });
const briefL = await briefBlock(jobL, "A9", { stage: "segmentation" });
check("⑩单条 800 字的消息**完整注入**（取消「单条截 200 字」）", longBody.length >= 800 && briefL.includes(longBody));

// 20 条 × 2000 字 ≈ 4 万字 > 55k 压缩线（≈36.6k 字）→ 最旧的一段必须被压成摘要
const jobM = tempJob("m");
for (let i = 1; i <= 20; i += 1) {
  await manager.sayLine(jobM, {
    from: "A8 分段工程师",
    to: ["A5 编剧"],
    kind: "通知",
    text: `第${i}条长消息标记M[${i}]：${"内容".repeat(1000)}`,
    refs: { stage: "segmentation", segment: i },
  });
}
let stubCalls = 0;
const stubArgs = [];
// 摘要里故意混进思考（<thinking>＋「思考：」）：验证注入前按 splitThinking 剥掉
const stubSummary =
  "<thinking>我在想怎么压这段</thinking>\n思考：压缩思路是先留结论\n" +
  "【压缩摘要】A8→A5：第 1~4 段的场景名与骨架不一致，已逐条要求改成「黑市拆解铺」。仍未解决：第 4 段改动未见回话确认。";
const summarizeStub = async (args) => {
  stubCalls += 1;
  stubArgs.push(args);
  return { summary: stubSummary };
};
const briefM = await briefBlock(jobM, "A8", { stage: "segmentation", summarize: summarizeStub });
// 4 条 ×2000 字 ≈ 8k 字，超过单次压缩调用的切片上限（6000 字）→ 会分片折摘要，合计仍是那 4 条
const stubMessages = stubArgs.reduce((n, a) => n + a.messages.length, 0);
check(
  "⑩顶到压缩线：最旧的一段压成摘要 + 较新的仍是原文（一条不丢）",
  stubArgs.length >= 1 &&
    stubMessages === 4 &&
    briefM.includes("【压缩摘要】") &&
    briefM.includes("已压缩为摘要") &&
    !briefM.includes("标记M[1]") &&
    !briefM.includes("标记M[4]") &&
    briefM.includes("标记M[5]") &&
    briefM.includes("标记M[20]") &&
    rowsOf(briefM) === 16,
);
check(
  "⑩摘要口径逐条保留「仍未解决/待回答的问题」（压缩提示词里明确要求，摘要也确实带上了）",
  /仍未解决/.test(stubArgs[0].requirement) && /待回答/.test(stubArgs[0].requirement) && briefM.includes("仍未解决"),
);
check("⑩摘要里不含思考（落进注入块前按 splitThinking 剥掉）", !briefM.includes("我在想怎么压这段") && !briefM.includes("压缩思路是先留结论"));
check(
  "⑩压缩写了 info 事件（压了几条、保留几条、摘要落盘复用，都写在运行日志里）",
  jobM.events.some((e) => e.type === "info" && e.message.includes("已把最旧的 4 条压成摘要")),
);

const callsBefore = stubCalls;
const briefM2 = await briefBlock(jobM, "A8", { stage: "segmentation", summarize: summarizeStub });
check("⑩压缩结果落盘复用：同一任务第二次唤起不再重复压缩", stubCalls === callsBefore && rowsOf(briefM2) === 16 && briefM2.includes("【压缩摘要】"));

// 落盘位置＝agentState（随 job.json 快照，与总控既有摘要同一套落盘方式）；重启（新 job 对象）后照样复用
const persister = new JobManager();
persister.schedulePersist = () => {};
await persister.persistJob(jobM);
const persistedM = JSON.parse(await fs.readFile(path.join(JOBS_DIR, jobM.id, "job.json"), "utf8"));
const restartedM = tempJob("m", { agentState: persistedM.agentState });
const briefM3 = await briefBlock(restartedM, "A8", { stage: "segmentation", summarize: summarizeStub });
check(
  "⑩摘要落盘在 agentState.dialogueSummaries（随 job.json），重启后仍复用、不重压",
  persistedM.agentState?.dialogueSummaries?.A8?.upToCount === 4 &&
    persistedM.agentState.dialogueSummaries.A8.text.includes("仍未解决") &&
    stubCalls === callsBefore &&
    rowsOf(briefM3) === 16,
);

// 清理：删掉本次冒烟建的临时任务目录（不碰任何真实任务）
for (const dir of created) await fs.rm(dir, { recursive: true, force: true });

if (failed) {
  console.error(`\n${failed} 项断言失败`);
  process.exit(1);
}
console.log("\n全部通过");
