// 任务内对话线（消息总线 + 记忆）——让团队"像真人一样保持对话"，而不是只输出程序化内容。
//
// 用户定稿（投资人）：
//  · "每个节点都是可以互相对话探讨的……身份标签也给他们设定好了，谁发的消息，标注清楚了"；
//  · "至少任务内保持记忆"——所以对话**落盘在任务内**，续跑/返工读回来；
//  · "大多数时候单线对话"——要反馈导演就单独反馈，两个人都有事时由**序号靠后的那个**去（见 requestDirector）；
//  · 对话是**叠加**在现有流程上的：它不改变任何判定/成败结论，只把"谁对谁说了什么"记下来并喂回给当事人。
//
// 落盘位置：data/jobs/<id>/dialogue.jsonl（**不是** job.dialogue）。理由：
//  · job.json 是整体重写的快照（每次 addEvent 都会 schedulePersist，见 job/lifecycle.js），
//    对话只会越积越长，塞进 job.json 等于每隔几秒把整份对话重写一遍；
//  · jsonl 只追加，且 ?sinceId= 增量读天然就是"扫尾部几行"，客户端窗口轮询很便宜；
//  · 续跑时读回来即"任务内记忆"（重启后 __teamDialogue 缓存失效，自动从文件重建）。
import fs from "node:fs/promises";
import path from "node:path";
import { CONTEXT_COMPRESS_TOKENS, CONTEXT_LIMIT_TOKENS, JOBS_DIR } from "../settings.js";
import { chatJsonLogic } from "../llm.js";
import { agentById, identityBlock, labelOf, orderOf, roleIdOfLabel } from "../agentIdentity.js";

export const DIALOGUE_KINDS = ["交付", "质疑", "求证", "反驳", "裁决", "求助", "通知"];
// 单条正文上限：打回消息要带缺陷清单 + 双方上一轮原话，600 字不够用
const MAX_TEXT = 2000;
const QUOTE_MAX = 300; // 打回时双方原话各自的上限
const REF_KEYS = ["stage", "segment", "shot", "imageId", "registry", "unit"];

// ———— 注入策略：**原文优先，装不下才压缩**（用户 2026-09-19 纠正）————
// 用户原话：「不对，超出上下文限制才需要去压缩，而不是只保留最近几条，不然前面不就都丢了？
// 应该是原文保留多少条，其他的压缩。而且其实每个 Agent 的上下文相对于其他 agent 来说是独立的，
// 而且每个 agent 又不是全部都实时激活的，膨胀也就只是在本次任务内硬盘存储空间上有一些膨胀。」
// 所以这里**不再有**"最近 12 条 / 单条截 200 字 / 整块 2000 字"这类硬截断：
//   · 与它相关的对话默认**全给原文**（相关＝from=我 / to 含我 / to=全体；"全体"照样注入）；
//   · 单条给全，只有"这一条自己就超过整块预算"的极端情况才截，并注明"本条已截断"；
//   · 整块预算受**全局上下文口径**约束（单一来源：settings.js 的 CONTEXT_LIMIT_TOKENS=64000 /
//     CONTEXT_COMPRESS_TOKENS=55000，见 briefBudget），不再另设一个小帽子——让它在总预算里按需占用；
//   · 全量原文顶到压缩线（55k）时，把**最旧的一段**压成摘要（复用 agent.js 的摘要器与落盘方式），
//     摘要＋较新的原文一起注入，一条都不"丢弃"；压完仍超上限（64k）才允许再截，且必须写事件（不静默）。
// 独立性（用户点名，不要改成"共享全量"）：每个 agent 只按"与它相关"过滤，不共享一份全团队的全量上下文；
// 所以某个 agent 的对话膨胀只影响它自己这一次调用，不会传染给别的 agent——落盘也只是本次任务内的硬盘占用。
const SUMMARY_MAX_DEFAULT = 4000; // 摘要字数上限（与 agent.js 的 agent.summaryMaxChars 同口径）
// 单次压缩调用喂进去的对话量（字）：与 agent.js 的压缩输入上限（COMPRESS_INPUT_LIMIT=6000）同量级。
// 为什么要切片：3 万字的对话整段塞给压缩模型，它自己的窗口先爆了（token 估算偏乐观是已知问题），
// 而"逐条保留"要求又不能用保头保尾把中段省掉——切片逐片折进摘要，一条都不跳。
const COMPRESS_SLICE = 6000;
// 团队对话的压缩口径（在 agent.js 通用摘要提示词之上追加）：用户要的是"每条的主题/谁对谁/结论/未决问题逐条保留"
const SUMMARY_REQUIREMENT =
  "这是**团队对话线**的压缩：逐条保留每条消息的主题、谁对谁说的、得出的结论，以及仍未解决或待回答的问题（逐条列出，不得丢失）；" +
  "谁被点名要改什么、依据哪份产物（阶段/段号/条目 id）也要留下；只写结论与事实，不要写思考过程。";

// ———— 思考与正文分开存，但"思考不进上下文"（对话线纪律之一）————
// 用户定稿（投资人）：「Agent 对话有一个关键问题，就是思考不要进入上下文，直接剥离就行了」，
// 随后澄清：「剥离思考只是不进上下文，不是说不允许展示啊，该给我展示还给我展示啊」。
// 所以消息结构里 **thinking 与 text 分开存**：
//   · thinking：该条消息里的思考/推理原文，**只给界面展示**（客户端默认折叠的「思考」行），绝不注入给任何 agent；
//   · text：剥掉思考后的正文，是**唯一**进入上下文（注入块 / 待办提醒）与**唯一**参与上下文预算计算的部分。
// 为什么剥离要在**落盘前与读盘时都调用**（同一份 splitThinking，天然幂等）：
//   ① 落盘前：模型把 <thinking>/「思考：」混在正文里输出时，落盘即把它归到 thinking 字段——正文不被污染，
//      但思考仍留下可展示（不像过去那样直接丢弃）；
//   ② 读盘时：**历史文件里混在正文里的旧思考**（改动前落盘的数据）也要在读取时归到 thinking 字段，
//      否则它们会随 msg.text 一起被注入给别的 agent，等于"思考被当成结论"反复放大。
const THINK_BLOCK_RE = /<\s*(?:think|thinking|reasoning|analysis)\b[^>]*>[\s\S]*?(?:<\s*\/\s*(?:think|thinking|reasoning|analysis)\s*>|$)/gi;
const THINK_TAG_RE = /<\s*\/?\s*(?:think|thinking|reasoning|analysis)\b[^>]*>/gi;
const THINK_LINE_RE = /^[\s>*\-—·]*(?:思考|推理|思路|分析|thinking|reasoning|thought)\s*[:：]/i;
// "我先想想/让我分析"这类**纯思维过程**的段首标记：它没有结论，剥掉不留损失
const THINK_PROSE_RE = /^[\s>*\-—·]*(?:我先想想|我先想一下|我想想|让我想想|让我先想想|我先理一下|让我理一下|让我先分析|让我分析|我先分析|我需要先想|先分析一下)/;

// 把一条消息拆成 { text, thinking }：
//   text     ＝剥掉思考后的正文（唯一进上下文、唯一计入预算的部分）；
//   thinking ＝被剥掉的那部分思考/推理原文（只用于界面展示，永不注入）。
// 与旧的 stripThinking 同一套规则，区别只是把"剥掉的内容"也**收进 thinking 保留**，不再直接丢掉。
export function splitThinking(text) {
  const out = String(text ?? "");
  const picked = [];
  if (!out) return { text: "", thinking: "" };
  // ① 成对的 <thinking>…</thinking>；未闭合的（流式被截断）截到结尾 → 整块归 thinking
  let work = out.replace(THINK_BLOCK_RE, (block) => {
    picked.push(block.replace(THINK_TAG_RE, "").trim());
    return "";
  });
  work = work.replace(THINK_TAG_RE, ""); // ② 残留的单个标签
  const kept = [];
  for (const para of work.split(/\n\s*\n/)) {
    const bodyLines = [];
    // ③ 「思考：/推理：」标记**整行**＝思考过程 → 收进 thinking；同一段里的正文行原样保留
    for (const line of para.split("\n")) {
      if (THINK_LINE_RE.test(line)) picked.push(line.replace(THINK_LINE_RE, "").trim());
      else bodyLines.push(line);
    }
    // ④ 段首那句是"我先想想/让我分析"＝纯过程 → 收进 thinking（后面若有结论则保留）
    if (bodyLines.length && THINK_PROSE_RE.test(bodyLines[0])) picked.push(bodyLines.shift().trim());
    const rest = bodyLines.join("\n").trim();
    if (rest) kept.push(rest);
  }
  return { text: kept.join("\n\n").trim(), thinking: picked.filter(Boolean).join("\n").trim() };
}

// 只取正文。供不关心思考的调用方（历史摘要/对话历史块等）使用，与 splitThinking 同一套规则，保持幂等。
export function stripThinking(text) {
  return splitThinking(text).text;
}

// ———— 禁止确认性废话（对话线纪律之二）————
// 用户定稿：「收到指令或者讨论完毕，就去执行不要再回复了，不需要没有意义的人类式的废话，
// 不然很可能两个 agent 对话起来没完没了」。程序层硬约束：纯确认消息**不落盘**（只靠提示词管不住）。
const ACK_MAX_CHARS = 24; // 只认"很短"的：超过这个长度一定夹带了实质内容，不在此列
const ACK_TOKEN = "(?:收到|好的|好嘞|好|明白|明白了|了解|知道了|知悉|懂了|嗯|是的|对|对的|没问题|ok|okay|多谢|谢谢|感谢反馈|辛苦了|我这就去|这就去|马上|立刻|马上去|去办|办|处理|执行|动手)";
const ACK_RE = new RegExp(`^${ACK_TOKEN}{1,4}$`, "i");
// 出现任何一个"实质信号"就不算纯确认：数字、产物/流程名词、动作词、依据词
const ACK_SUBSTANCE_RE = /[0-9０-９第段场景镜秒图角色道具声音台词剧本骨架风格原文计划方案风险证据问题]|改|修|删|补|换|调|依据|原因/;

export function isPureAck(text) {
  const flat = String(text ?? "").replace(/[\s，,。、．.!！~～?？;；:：'"“”‘’()（）\[\]【】<>《》\-—_*#]/g, "");
  if (!flat) return false; // 完全空的消息走"正文为空即丢弃"那条规则，不在这里算
  if (flat.length > ACK_MAX_CHARS) return false;
  if (ACK_SUBSTANCE_RE.test(flat)) return false;
  return ACK_RE.test(flat);
}

// ———— 防乒乓：同一议题来回上限（对话线纪律之三）————
// 用户定稿同上。规则写死在代码里，不指望提示词自觉：
//   · 议题 key ＝ refs 的 stage ＋ 产物定位（segment/shot/imageId/registry/unit），再加"两个角色"的无序配对；
//   · 该议题上这两个角色之间的质疑/求证/反驳**最多 2 条**（＝来回 2 轮）；
//   · 第 3 条不再落盘，改由**序号靠后的一方**落一条 kind=裁决 定格（它若没有裁决权就用导演 DIR）；
//   · 定格之后再拿同一议题找同一方 → 直接丢弃（真正"停止往返"）。
// 为什么要防：两个下游都能"质疑—反驳—再质疑"，没有上限时它们会互相确认到把模型额度烧完，而议题一步没往前——
// 何况两边读的是同一份产物，多来回一次不会新增事实。
// 例外：程序生成的结构化消息（打回，带缺陷清单＋双方原话）不是"两个 agent 扯皮"，不计入也不受上限约束。
const THREAD_ROUND_LIMIT = 2;
const THREAD_KINDS = ["质疑", "求证", "反驳"];
const FREEZE_PREFIX = "【议题定格】";
const REDO_PREFIX = "【打回】";

function threadTopicOf(refs) {
  const r = normalizeRefs(refs);
  return [r.stage || "", r.segment ?? "", r.shot ?? "", r.imageId ?? "", r.registry ?? "", r.unit ?? ""].join("|");
}

function threadPairOf(fromId, toList) {
  if (!Array.isArray(toList) || !toList.length) return ""; // to=全体＝公开发言，不构成"两方扯皮"
  const members = [...new Set([fromId, ...toList].filter(Boolean))].sort();
  return members.length >= 2 ? members.join(">") : "";
}

function threadPairOfMsg(msg) {
  return threadPairOf(msg.from?.role, msg.to === "全体" ? [] : msg.to);
}

// 定格裁决的落款：议题两方里序号靠后的那个；它若连裁决权都没有（序号 < 导演）就由导演来落（用户口径"或导演 DIR"）
function freezeAdjudicator(pair) {
  const [a, b] = String(pair || "").split(">");
  const later = orderOf(a) >= orderOf(b) ? a : b;
  return orderOf(later) >= orderOf("DIR") ? later : "DIR";
}

// 返回 { action: "pass" | "freeze" | "stop", verdict? }
function threadCapDecision(list, { from, toList, kind, refs, structured }) {
  if (structured || !THREAD_KINDS.includes(kind)) return { action: "pass" };
  const pair = threadPairOf(from, toList);
  if (!pair) return { action: "pass" };
  const topic = threadTopicOf(refs);
  const inThread = (m) =>
    !String(m.text || "").startsWith(REDO_PREFIX) && threadTopicOf(m.refs) === topic && threadPairOfMsg(m) === pair;
  // 定格裁决的落款是第三方（导演/序号靠后者），所以它自己不满足 pair 配对——这里只比"发给的是不是那两方"
  const frozen = list.some(
    (m) =>
      m.kind === "裁决" &&
      String(m.text || "").startsWith(FREEZE_PREFIX) &&
      threadTopicOf(m.refs) === topic &&
      Array.isArray(m.to) &&
      [...new Set(m.to)].sort().join(">") === pair,
  );
  if (frozen) return { action: "stop" };
  const rounds = list.filter((m) => inThread(m) && THREAD_KINDS.includes(m.kind)).length;
  if (rounds < THREAD_ROUND_LIMIT) return { action: "pass" };
  const who = freezeAdjudicator(pair);
  const names = pair.split(">").map(labelOf).join("、");
  return {
    action: "freeze",
    verdict: {
      from: who,
      to: pair.split(">"),
      kind: "裁决",
      text:
        `${FREEZE_PREFIX}${names} 就同一议题（${topic || "本阶段"}，产物定位同上）的质疑/求证来回已达 ${THREAD_ROUND_LIMIT} 轮上限，` +
        `由${who === "DIR" ? labelOf("DIR") : labelOf(who)}按现有产物与证据定格，不再往返询问；` +
        `确需翻案请走「申请导演」单线，不要互相再确认。`,
      refs,
    },
  };
}

function dialogueFile(job) {
  return path.join(JOBS_DIR, String(job?.id || ""), "dialogue.jsonl");
}

// 临时任务（reblock_*：布局重合成的临时对象）不落盘，与 job/lifecycle.js 的 persistJob 同口径
function persistable(job) {
  return Boolean(job?.id) && !String(job.id).startsWith("reblock_");
}

function cacheOf(job) {
  if (!job.__teamDialogue || typeof job.__teamDialogue !== "object") {
    job.__teamDialogue = { loaded: false, list: [] };
  }
  return job.__teamDialogue;
}

function normalizeRefs(refs) {
  const out = {};
  for (const key of REF_KEYS) {
    const value = refs?.[key];
    if (value === undefined || value === null || value === "") continue;
    out[key] = typeof value === "number" || typeof value === "boolean" ? value : String(value).slice(0, 60);
  }
  return out;
}

// 一条消息的唯一合法形状：{ id, at, from:{role,post}, to, kind, text, thinking, refs }
// 非法（拿不到 from、正文与思考都为空）一律丢弃 —— 对话线只应收录"能追到人、有内容"的消息。
// text/thinking 在这里统一分离：**读盘路径**（loadDialogue→normalizeLine，历史文件里混在正文的旧思考
// 因此归到 thinking、不会再被当成正文喂出去）与**落盘路径**（recordLine→appendMsg→normalizeLine）共用。
// 硬纪律：注入侧只读 text，永远不读 thinking（见 briefBlock / pendingForRole）。
function normalizeLine(raw) {
  if (!raw || typeof raw !== "object") return null;
  const fromId = roleIdOfLabel(raw.from?.role ?? raw.from);
  if (!fromId) return null;
  const split = splitThinking(String(raw.text ?? ""));
  const text = split.text.slice(0, MAX_TEXT);
  // 显式传入的 thinking/reasoning（调用方已分开时）也归并进 thinking 字段，绝不混进正文
  const thinking = [split.thinking, String(raw.thinking ?? "").trim(), String(raw.reasoning ?? "").trim()]
    .filter(Boolean)
    .join("\n")
    .slice(0, MAX_TEXT);
  if (!text && !thinking) return null; // 正文与思考都空＝这条没有任何可记的内容
  const toRaw = raw.to;
  const toList = toRaw === "全体" || toRaw === undefined || toRaw === null
    ? []
    : (Array.isArray(toRaw) ? toRaw : [toRaw]).map((item) => roleIdOfLabel(item) || String(item || "").trim()).filter(Boolean);
  return {
    id: String(raw.id || "").trim(),
    at: String(raw.at || "").trim() || new Date().toISOString(),
    from: { role: fromId, post: agentById(fromId)?.post || "" },
    to: toList.length ? [...new Set(toList)] : "全体",
    kind: DIALOGUE_KINDS.includes(raw.kind) ? raw.kind : "通知",
    text,
    thinking,
    refs: normalizeRefs(raw.refs),
  };
}

export function publicLine(msg) {
  return { ...msg, from: { ...msg.from }, refs: { ...msg.refs } };
}

// 读回任务内全部对话（首次读盘后进内存缓存；sayLine 会同步更新缓存，改完立刻可见）
export async function loadDialogue(job, { force = false } = {}) {
  const cache = cacheOf(job);
  if (cache.loaded && !force) return cache.list;
  let text = "";
  if (persistable(job)) {
    try {
      text = await fs.readFile(dialogueFile(job), "utf8");
    } catch {
      text = "";
    }
  }
  const list = [];
  for (const line of String(text).split("\n")) {
    const raw = line.trim();
    if (!raw) continue;
    try {
      const msg = normalizeLine(JSON.parse(raw));
      if (msg) list.push(msg);
    } catch {
      // 坏行跳过：一行损坏不该让整条对话线读不出来
    }
  }
  cache.loaded = true;
  cache.list = list;
  return list;
}

// 追加写串行化：同一任务的多条消息并发写入时，jsonl 里不能出现交叉的半行
const writeQueues = new Map();
function enqueue(jobId, task) {
  const prev = writeQueues.get(jobId) || Promise.resolve();
  const next = prev.then(task, task);
  writeQueues.set(
    jobId,
    next.catch(() => {}),
  );
  return next;
}

// 丢弃计数（"剥离/丢弃"必须能被观察到，不许静默）：按任务挂在 __teamDialogue 上，同时写一条 debug 日志。
function noteDrop(job, reason, detail = "") {
  const cache = cacheOf(job);
  cache.dropped = cache.dropped || { thinking: 0, ack: 0, pingpong: 0 };
  cache.dropped[reason] = (cache.dropped[reason] || 0) + 1;
  cache.droppedTotal = (cache.droppedTotal || 0) + 1;
  console.warn(`[团队对话] 丢弃一条消息（${reason}）：${oneLine(detail, 120)}`);
}

export function dialogueDropStats(job) {
  const cache = cacheOf(job);
  return { total: cache.droppedTotal || 0, thinking: 0, ack: 0, pingpong: 0, ...(cache.dropped || {}) };
}

export function dialogueDropCount(job) {
  return cacheOf(job).droppedTotal || 0;
}

// 规范化后追加落盘（先落 jsonl 再进缓存，读回即所见）
async function appendMsg(job, list, input) {
  const msg = normalizeLine(input);
  if (!msg) return null;
  msg.id = `m${String(list.length + 1).padStart(4, "0")}`;
  await enqueue(String(job?.id || "tmp"), async () => {
    if (!persistable(job)) return;
    const file = dialogueFile(job);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.appendFile(file, `${JSON.stringify(msg)}\n`, "utf8");
  });
  list.push(msg);
  return msg;
}

// 写一条消息（先落 jsonl 再进缓存，读回即所见）。返回规范化后的消息本身；被纪律拦下时返回 null。
// 三道闸的顺序是有讲究的：先把思考与正文分开（决定"这条还有没有可记的内容"，思考**不丢**、只与正文分字段）→
// 再看正文是不是纯确认废话 → 最后才判防乒乓（前两条都不通过的消息根本不该占用议题的来回额度）。
export async function recordLine(job, input) {
  const list = await loadDialogue(job);
  const raw = { ...(input || {}) };
  const rawText = String(raw.text ?? "");
  // ① 落盘前把思考与正文分开（读盘侧的同一剥离在 normalizeLine 里，见 splitThinking 头注释）：
  //    thinking 落盘只为**界面展示**（用户要看团队在想什么），text 才是注入与预算的正文——两者都保留。
  const split = splitThinking(rawText);
  const thinking = [split.thinking, String(raw.thinking ?? "").trim(), String(raw.reasoning ?? "").trim()]
    .filter(Boolean)
    .join("\n");
  // 正文与思考**都**为空＝真的没内容 → 不落盘。注意：只有思考、没有正文的消息**照常落盘**（下面继续走）。
  if (!split.text && !thinking) {
    if (rawText.trim() || raw.thinking || raw.reasoning) noteDrop(job, "thinking", rawText);
    return null;
  }
  const msg = normalizeLine({ ...raw, text: split.text, thinking, reasoning: undefined, id: "", at: new Date().toISOString() });
  if (!msg) return null; // 认不出 who / 正文与思考都空
  // ② 纯确认/零信息量 → 直接丢弃（用户红线：不要人类式废话）。
  //    只拿**正文**判定：纯思考消息正文为空、isPureAck("")＝false，因此不会被这条误杀。
  if (isPureAck(msg.text)) {
    noteDrop(job, "ack", msg.text);
    return null;
  }
  // ③ 防乒乓：同一议题来回超限 → 定格为裁决并停止往返
  const cap = threadCapDecision(list, {
    from: msg.from.role,
    toList: msg.to === "全体" ? [] : msg.to,
    kind: msg.kind,
    refs: msg.refs,
    structured: raw.structured === true,
  });
  if (cap.action === "stop") {
    noteDrop(job, "pingpong", msg.text);
    return null;
  }
  if (cap.action === "freeze") {
    noteDrop(job, "pingpong", msg.text);
    return appendMsg(job, list, { ...cap.verdict, structured: true }); // 定格裁决照落，让来回的结论有个落款
  }
  return appendMsg(job, list, msg);
}

// 只读读取（客户端窗口用）：sinceId＝只取它之后的新消息；limit＝只取最后 N 条
export async function readDialogue(job, { sinceId = "", limit = 0 } = {}) {
  const list = await loadDialogue(job);
  let out = list;
  const key = String(sinceId || "").trim();
  if (key) {
    const idx = list.findIndex((m) => m.id === key);
    out = idx >= 0 ? list.slice(idx + 1) : [];
  }
  const n = Number(limit);
  if (Number.isFinite(n) && n > 0) out = out.slice(-n);
  return out.map(publicLine);
}

// 一条消息的日志形态（对话线与运行日志**同一句话**，避免两套口径打架）。
// 运行日志只落正文（thinking 是给对话窗口折叠展示的）；正文为空而只有思考时注明，便于观察。
export function formatLine(msg) {
  const to = msg.to === "全体" ? "全体" : msg.to.map(labelOf).join("、");
  const body = msg.text || (msg.thinking ? "（仅思考，无正文）" : "");
  return `【团队对话】${labelOf(msg.from.role)} → ${to}（${msg.kind}）：${body}`;
}

// ———— 单线找导演规则（用户点名："避免两个同时去找导演"）————
// 规则用代码写死：**同一时刻只允许一条待导演回复的请求**；
// 已经有别人在等回复时，谁"序号靠后"谁**接手**（把两条并成一条一起呈报），
// 序号靠前的一方不得再单独去找导演——它的问题记成一条通知并入那一条。
// 为什么必须写死：导演（总控）一次只能处理一个议题；两个下游同时追问，
// 它会收到两份互相矛盾的请示，还可能各答一半、两边都以为"导演已经答应我这么干"。
export function openDirectorRequestFromList(list) {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const msg = list[i];
    if (!["质疑", "求助", "求证"].includes(msg.kind)) continue;
    if (!(Array.isArray(msg.to) && msg.to.includes("DIR"))) continue;
    const answered = list.slice(i + 1).some((later) => later.from.role === "DIR");
    return answered ? null : msg;
  }
  return null;
}

export async function openDirectorRequest(job) {
  return openDirectorRequestFromList(await loadDialogue(job));
}

export async function requestDirector(job, fromRole, question, refs = {}) {
  const role = roleIdOfLabel(fromRole) || "REV";
  const open = await openDirectorRequest(job);
  if (!open) {
    const request = await recordLine(job, { from: role, to: ["DIR"], kind: "求助", text: question, refs });
    return { ok: true, queued: false, request };
  }
  const holder = open.from.role;
  if (orderOf(role) > orderOf(holder)) {
    // 序号靠后＝更靠近成片/更晚介入的角色接手（用户规则）。接手后原请求由导演一次性回复。
    await recordLine(job, {
      from: role,
      to: [holder, role],
      kind: "通知",
      text:
        `我（${labelOf(role)}）代号序号靠后，接手你（${labelOf(holder)}）等在导演那里的问题，` +
        `合并成一条一起呈报；在导演回复前你不要再单独去找导演（同一时刻只允许一条待导演回复的请求）。`,
      refs,
    });
    const request = await recordLine(job, {
      from: role,
      to: ["DIR"],
      kind: "求助",
      text: `（并入 ${labelOf(holder)} 的同一议题）${question}`,
      refs,
    });
    return { ok: true, queued: true, takenOver: true, mergedWith: open.id, request };
  }
  await recordLine(job, {
    from: role,
    to: [holder, role],
    kind: "通知",
    text:
      `导演那边已有 ${labelOf(holder)}（代号序号更靠后）在等回复，你的问题已并入那一条；` +
      `在导演回复前不要再单独去找导演（同一时刻只允许一条待导演回复的请求）。`,
    refs,
  });
  return { ok: false, merged: true, request: open };
}

// ———— 打回（交接验收质疑）————
// 用户点名："保留好上下文，好知道修改哪里"——所以打回必须**带上双方上一轮的原话**：
// 被打回方自己的上一版写了什么、验收方上一轮说了什么。只丢一句"不合格"，
// 下一轮它只能按自己的理解重写一遍（实测就是这样越修越偏）。
export async function sayRedo(job, { from = "REV", to = [], defects = [], prevReview = "", prevWorker = "", refs = {} } = {}) {
  const fromId = roleIdOfLabel(from) || "REV";
  const ids = [...new Set((to.length ? to : defects.map((d) => d?.owner)).map((item) => roleIdOfLabel(item)).filter(Boolean))];
  const defectLines = defects
    .map((d, i) => `${i + 1}. ${String(d?.item || "").slice(0, 160)}${d?.evidence ? `（依据：${String(d.evidence).slice(0, 100)}）` : ""}${d?.fix ? ` → 要求：${String(d.fix).slice(0, 140)}` : ""}`)
    .join("\n")
    .slice(0, 800);
  const text = [
    `【打回】这一版交付不合要求，请 ${ids.map(labelOf).join("、") || "责任方"} 按下列问题修正（其余部分逐字保留，不要重写没问题的内容）：`,
    defectLines || "（缺陷清单为空）",
    prevReview ? `【我（${labelOf(fromId)}）上一轮的原话】${String(prevReview).slice(0, QUOTE_MAX)}` : "",
    prevWorker ? `【你（上次交付）的原话】${String(prevWorker).slice(0, QUOTE_MAX)}` : "",
  ]
    .filter(Boolean)
    .join("\n");
  return recordLine(job, { from: fromId, to: ids.length ? ids : "全体", kind: "质疑", text, refs, structured: true });
}

// ———— 开拍前会签（多 Agent 对话只在这几个关键步骤上执行，用户点名的例子就是它）————
// 各角色**各发己见**（to=全体，让所有人看到彼此的顾虑），然后导演落一条**裁决**。
// 己见的两种来源（用户定稿："每个节点都是可以互相对话探讨的……各发己见讨论清楚"）：
//   ① 传了 speak 回调（见 teamDialogueMethods.signOffShootingPlan）＝**该角色自己用模型发言**，
//      带自己的身份职责、刚交付的产物、别人的产物要点与要签的拍摄计划；
//   ② 发言失败（模型调用/解析异常）→ **降级**为原来的结构化意见（不挂任务、不改变会签结论），
//      并把失败角色收进返回值 degraded，由调用方写一条"已降级"的事件（不静默）。
export async function shootingSignOff(job, { title = "开拍前会签", owners = [], defects = [], accepted = false, summary = "", refs = {}, plan = null, speak = null } = {}) {
  const sources = defects.length ? defects.map((d) => d?.owner) : owners;
  const ids = [...new Set(sources.map((item) => roleIdOfLabel(item)).filter(Boolean))];
  const lines = [];
  const degraded = [];
  for (const id of ids) {
    const mine = defects.filter((d) => roleIdOfLabel(d?.owner) === id);
    // 降级/兜底用的结构化意见（改动前的老文案，逐字保留）
    const fallback = mine.length
      ? `我这一环被点出 ${mine.length} 处：${mine.map((d) => String(d?.item || "").slice(0, 80)).join("；").slice(0, 320)}。` +
        `我打算按「${mine.map((d) => String(d?.fix || "").trim()).filter(Boolean).join("；").slice(0, 200) || "逐条修正"}」处理；` +
        `各位如果认为我这边还有别的连带影响，请直接回我。`
      : `我这一环（${labelOf(id)}）按会签材料核对过，没有异议；谁发现与我相关的风险，请直接问我。`;
    let text = fallback;
    let kind = mine.length ? "质疑" : "求证";
    if (typeof speak === "function") {
      let said = null;
      try {
        said = await speak({ roleId: id, mine, accepted, summary, title, plan });
      } catch {
        said = null;
      }
      const saidText = String(said?.text || "").trim();
      if (saidText) {
        text = saidText.slice(0, 1200);
        if (["质疑", "求证", "通知"].includes(said?.kind)) kind = said.kind;
      } else {
        // 发言失败 → 降级为结构化意见（记录在案，由调用方写事件说明）
        degraded.push(id);
      }
    }
    lines.push(await recordLine(job, { from: id, to: "全体", kind, text, refs: { ...refs, stage: refs.stage || "director" } }));
  }
  const verdict = await recordLine(job, {
    from: "DIR",
    to: "全体",
    kind: "裁决",
    text: `【${title}·会签结论】${accepted ? "通过，可以开拍" : "不通过，按上面各环节的质疑逐条改完再会签"}${summary ? `——${summary}` : ""}`,
    refs: { ...refs, stage: refs.stage || "director" },
  });
  return { lines: lines.filter(Boolean), verdict, degraded };
}

// 内部会诊的**裁决**落进对话线（议题/裁决/整改动作/给投资人的话，一句话说清）
export async function recordVerdict(job, { title = "", resolution = "", owner = "", action = "", summary = "", refs = {} } = {}) {
  const text =
    resolution === "fix"
      ? "指定角色整改"
      : resolution === "accept"
        ? "带风险接手"
        : resolution === "escalate"
          ? "团队解决不了，上报投资人拍板"
          : resolution;
  const target = roleIdOfLabel(owner);
  return recordLine(job, {
    from: "DIR",
    to: target ? [target] : "全体",
    kind: "裁决",
    text: [`【内部会诊·${title}】裁决：${text}`, action ? `整改：${action}` : "", summary ? `说明：${summary}` : ""]
      .filter(Boolean)
      .join("；"),
    refs,
  });
}

// ———— 注入上下文 ————
function relevantTo(msg, roleId) {
  if (!roleId) return true;
  if (msg.from.role === roleId) return true;
  if (msg.to === "全体") return true;
  return Array.isArray(msg.to) && msg.to.includes(roleId);
}

// 压平一行（换行折叠成空格）并可选择截断；max ≤ 0 ＝**不截断**（注入正文默认走这条，原文优先）。
function oneLine(text, max = 0) {
  const flat = String(text || "").replace(/\s+/g, " ").trim();
  const n = Number(max) > 0 ? Number(max) : 0;
  return n && flat.length > n ? `${flat.slice(0, n)}…` : flat;
}

function toLabel(msg) {
  return msg.to === "全体" ? "全体" : msg.to.map(labelOf).join("、");
}

// 注入的一行：`- HH:MM 谁 → 谁（性质）：正文`。**一条消息＝一行且不截正文**：
// 正文里的换行压平成空格只为不破坏行格式，内容一字不丢（用户口径：能放原文就放原文）。
function briefRow(msg) {
  return `- ${timeOf(msg.at)} ${labelOf(msg.from.role)} → ${toLabel(msg)}（${msg.kind}）：${oneLine(msg.text)}`;
}

function rowsSize(rows) {
  let n = 0;
  for (const row of rows) n += row.length + 1;
  return n;
}

// 从**最新**往回数：返回"能放进 allowance 的条数"，至少 1 条
//（最新那条必须留——否则模型连"刚刚发生了什么"都不知道，用户口径里它权重最高）。
function tailCount(rows, allowance) {
  let keep = 0;
  let used = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const len = rows[i].length + 1;
    if (keep > 0 && used + len > allowance) break;
    used += len;
    keep += 1;
  }
  return keep;
}

// 把 rows[from..] 从最新往回装进 left 字：装不下的更旧条目丢掉；只有"最新那一条自己就超预算"
// 这种极端情况才截它，并**在文末注明**（用户点名：单条给全，只有单条自身超预算才截，且必须注明）。
function assembleRows(rows, { from, left }) {
  const out = [];
  let used = 0;
  let truncated = false;
  let shownFrom = rows.length;
  for (let i = rows.length - 1; i >= from; i -= 1) {
    const row = rows[i];
    const len = row.length + 1;
    if (used + len <= left) {
      out.unshift(row);
      used += len;
      shownFrom = i;
      continue;
    }
    if (!out.length) {
      out.unshift(`${row.slice(0, Math.max(0, left - 12)).trimEnd()}…（本条已截断）`);
      used = left;
      truncated = true;
      shownFrom = i;
    }
    break; // 再往前的更旧条目一律装不下
  }
  return { rows: out, used, truncated, shownFrom };
}

// ———— 对话块摘要：压什么、存在哪、怎么判失效 ————
// 压什么：只在"全量原文顶到压缩线（55k 口径）"时动手，压的是**最旧的一段**——
//   用户口径「原文保留多少条，其他的压缩」「前面不能丢」：能放原文就全给原文，装不下才把更旧那段压成摘要。
// 存在哪：job.agentState.dialogueSummaries[roleId] ——**与总控既有摘要（agentState.summary）同一落盘方式**：
//   agentState 在 lifecycle.js 的 PERSIST_FIELDS 里，随 job.json 快照落盘（data/jobs/<id>/job.json），
//   服务重启后 loadPersisted 读回 agentState 即复用；**不进** dialogue.jsonl（那里只增不裁，是原文档案）。
//   按角色分开放：每个 agent 的上下文相对其他 agent 是独立的，摘要也只覆盖"与它相关"的那一段，
//   绝不能共用一份（否则 A 的摘要会把 B 看不到的对话喂给 B，独立性当场破掉）。
// 怎么判失效：摘要记下"压到哪一条"——upToCount＝当时相关列表的长度、upToId＝列表最后一条的 id。
//   下次唤起时按**当前**相关列表核对 message[upToCount-1].id === upToId：对得上＝这段前缀没变，
//   直接用现成摘要（不重压，用户点名"不要每次唤起都重压一遍"）；对不上（对话线被改写/重建/换了任务）＝作废重压。
function readSummary(job, roleId) {
  const entry = job?.agentState?.dialogueSummaries?.[roleId];
  if (!entry || typeof entry !== "object") return null;
  // 注入前再剥一次思考：历史版本落的摘要可能带着思考，splitThinking 幂等，重复剥没有副作用。
  const text = stripThinking(String(entry.text || "")).trim();
  if (!text) return null;
  return { text, upToCount: Number(entry.upToCount) || 0, upToId: String(entry.upToId || "") };
}

// 这份摘要能顶掉相关列表的前几条（0＝不可用/需重压）
function summaryCoverage(entry, mine) {
  if (!entry || entry.upToCount <= 0 || entry.upToCount > mine.length) return 0;
  return mine[entry.upToCount - 1]?.id === entry.upToId ? entry.upToCount : 0;
}

// 写摘要：只在这里创建 agentState（读取不创建）——总控没启用的任务不该被凭空造出一个 state，
// 而真压出摘要的任务（对话已经很长）本来就需要它落盘复用。
async function writeSummary(job, roleId, { text, upToCount, upToId }) {
  if (!persistable(job)) return; // 临时任务（reblock_*）不落盘，也不留 state
  if (!job.agentState || typeof job.agentState !== "object") {
    // state 的形状（summary/dialogue/budget…）以 agent.js 的 initAgentState 为单一来源：这里手搓一个 {}
    // 会让它认作"已初始化"却缺字段（agentChat 会直接崩），所以用它的构造函数建。
    const { initAgentState } = await agentLib();
    initAgentState(job, job.settings || {});
  }
  const state = job.agentState;
  if (!state.dialogueSummaries || typeof state.dialogueSummaries !== "object") state.dialogueSummaries = {};
  state.dialogueSummaries[roleId] = { text, upToCount, upToId, at: new Date().toISOString() };
}

// 压缩输入：一段消息 → 纯文本（与注入行同格式，但不带时间戳：摘要里"谁对谁/什么性质"才是要紧的）
function chunkText(messages) {
  return messages.map((m) => `${labelOf(m.from.role)} → ${toLabel(m)}（${m.kind}）：${oneLine(m.text)}`).join("\n");
}

// 把一段消息按 COMPRESS_SLICE 切片：保证每次压缩调用的输入不至于撑爆压缩模型自己的窗口
function sliceMessages(messages, limit = COMPRESS_SLICE) {
  const out = [];
  let cur = [];
  let size = 0;
  for (const m of messages) {
    const len = String(m.text || "").length + 40;
    if (cur.length && size + len > limit) {
      out.push(cur);
      cur = [];
      size = 0;
    }
    cur.push(m);
    size += len;
  }
  if (cur.length) out.push(cur);
  return out;
}

// agent.js 已经静态 import 本模块（recordLine/stripThinking），反过来静态 import 就成了循环依赖；
// 这里动态取一次它的 module（Node 有模块缓存，只解析一次）：
//   · contextBudget＝64k/55k 口径的**唯一**换算处（含 64k 封顶与配置下调），再算一遍就是两套数字；
//   · initAgentState / summarizeDialogueChunk＝state 形状与摘要器的单一来源。
let agentModule = null;
async function agentLib() {
  if (!agentModule) agentModule = await import("../agent.js");
  return agentModule;
}

// 对话块的预算：**全局上下文口径**（settings.js 的 64k 上限 / 55k 压缩线），减去本次调用自带的素材。
// 为什么要减：对话块与"本轮产物/素材"共用同一个总预算（口径同 agent.js 的 planContextBudget：
// 先扣压不动的那部分，剩下的才是对话块的额度）。budget 显式传入时以它为准（测试与小额度场景用）。
async function briefBudget(job, { budget, reservedChars, settings }) {
  const cfg = settings || job?.settings || {};
  const { compressAtChars, limitChars } = (await agentLib()).contextBudget(cfg);
  const reserved = Math.max(0, Number(reservedChars) || 0);
  const explicit = Number(budget) > 0 ? Number(budget) : 0;
  return {
    compressChars: explicit || Math.max(0, compressAtChars - reserved),
    capChars: explicit || Math.max(0, limitChars - reserved),
    summaryMax: Math.max(0, Number(cfg?.agent?.summaryMaxChars ?? SUMMARY_MAX_DEFAULT)),
  };
}

// briefBlock 的调用点遍布各 Agent，手里没有 JobManager 实例，所以按 addEvent 的事件形状直接补一条
// （外加 console.warn）。用户红线：压缩/截断可以，但**不许静默**。同一个角色同一类只记一次，避免每次唤起刷屏。
function noteBriefEvent(job, roleId, reason, type, message) {
  const cache = cacheOf(job);
  cache.briefNoted = cache.briefNoted || {};
  console.warn(`[团队对话] ${message}`);
  if (cache.briefNoted[`${roleId}:${reason}`]) return;
  cache.briefNoted[`${roleId}:${reason}`] = true;
  if (!Array.isArray(job?.events)) return;
  const event = { type, message: `【团队对话·上下文】${message}`, data: {}, at: new Date().toISOString() };
  job.events.push(event);
  if (job.events.length > 500) job.events.splice(0, job.events.length - 500);
  job.updatedAt = event.at;
}

// 折一段摘要：默认走 agent.js 的 summarizeDialogueChunk（与总控滚动摘要同一份提示词与剥思考口径）；
// 测试可注入 summarize（形状同 shootingSignOff 的 speak：可注入、失败即降级，不影响任务主流程）。
async function foldChunk({ job, roleId, summarize, old, slice, maxChars }) {
  const text = chunkText(slice);
  if (typeof summarize === "function") {
    const out = await summarize({ job, roleId, old, text, messages: slice, maxChars, requirement: SUMMARY_REQUIREMENT });
    const summary = stripThinking(String(out?.summary ?? out ?? "")).trim();
    return summary ? { ok: true, summary } : { ok: false, reason: "摘要器返回空" };
  }
  const { summarizeDialogueChunk } = await agentLib();
  // 没配可用模型就别硬压：压缩要走一次真实模型调用（见 llm.js 的 chatJson），配置缺失时直接
  // 返回"压不动"，由调用方退化成"保留最新原文＋写事件"——而不是发一个必然失败的请求去撞超时。
  const llm = job?.settings?.llm || {};
  if (!String(llm.baseUrl || "").trim() || !String(llm.model || "").trim()) return { ok: false, reason: "未配置可用模型（llm.baseUrl/model）" };
  // 模型用 job.settings（任务自己这次调用用的模型）：压缩是某个团队 Agent 唤起时触发的，
  // 不能想当然去用总控的云端配置（总控可能压根没启用）——overlay 显式传入。
  return summarizeDialogueChunk({ job, old, text, maxChars, requirement: SUMMARY_REQUIREMENT, overlay: job.settings || {} });
}

function timeOf(at) {
  const d = new Date(at);
  if (Number.isNaN(d.getTime())) return "--:--";
  const pad = (n) => String(n).padStart(2, "0");
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// 待它回答/修正的问题：①别人质疑了我、我还没回过话的 ②我在等导演回复的。
// 注入纪律：只用 msg.text（正文）拼字，msg.thinking 一律**不进上下文**；空正文的纯思考消息在这里自然被跳过。
function pendingForRole(list, roleId) {
  const out = [];
  if (!roleId) return out;
  for (let i = 0; i < list.length; i += 1) {
    const msg = list[i];
    if (!["质疑", "求证", "求助"].includes(msg.kind)) continue;
    const toMe = msg.to !== "全体" && Array.isArray(msg.to) && msg.to.includes(roleId);
    if (!toMe) continue;
    const answered = list.slice(i + 1).some((later) => later.from.role === roleId);
    if (!answered && msg.text) out.push(`- ${labelOf(msg.from.role)} 找你（${msg.kind}）：${oneLine(msg.text, 140)}`);
  }
  const open = openDirectorRequestFromList(list);
  if (open && open.from.role === roleId && open.text) out.push(`- 你在等导演回复（导演还没答）：${oneLine(open.text, 120)}`);
  return out.slice(-4);
}

// 注入块：①身份与对照表 ②与它相关的对话（**原文优先**：默认全给原文，顶到 55k 压缩线才把最旧一段压成摘要）
// ③待它回答/修正的问题 ④当前产物现状的指引（产物本体由各 Agent 自己的 user 素材区承载）。
// 关键取舍（用户 2026-09-19 纠正）：宁可长、也不丢——早先的"最近 12 条 / 单条 200 字 / 整块 2000 字 +
// 超了从最旧的一端丢"是把更早的对话**直接丢**（不是压缩），与"前面不能丢"正好相反，已废弃。
//   · 相关＝from=我 / to 含我 / to=全体（与别的 agent 无关的对话不进来：每个 agent 的上下文相互独立）；
//   · 预算＝全局 64k/55k 口径减去本次自带素材（reservedChars，由 withBrief 传入），不再有 2000 字小帽子；
//   · 顶到压缩线 → 最旧的一段折进摘要（落盘复用），摘要＋较新的原文一起注入；
//   · 压完仍放不下（比如素材本身就把预算吃光）→ 才允许截，且必须写事件说明（不许静默）。
export async function briefBlock(
  job,
  roleId,
  {
    // refs/stage：调用方仍在按阶段传，本轮**不再**用它挑条目（原文全给，不挑不选），保留入参只为调用点零改动。
    refs = {},
    stage = "",
    budget = 0, // 对话块的字数预算；0＝按全局口径算（压缩线 − reservedChars）
    reservedChars = 0, // 本次调用自己已经占掉的额度（user 素材），从总预算里先扣
    summarize = null, // 摘要器（仅测试注入用；默认真实模型调用，见 foldChunk）
    settings = null, // 覆盖用的设置（默认取 job.settings）
  } = {},
) {
  const id = roleIdOfLabel(roleId);
  const head = identityBlock(id || roleId);
  const list = await loadDialogue(job);
  // 注入硬纪律：这里只取有正文（text）的消息——msg.thinking 永不进上下文；
  // 只有思考、没有正文的消息（text 为空）仅供界面展示，连候选都不进。
  const mine = list.filter((m) => relevantTo(m, id) && m.text);
  const parts = [];
  const cfg = await briefBudget(job, { budget, reservedChars, settings });

  if (mine.length) {
    const rows = mine.map(briefRow);
    const total = mine.length;
    const entry = readSummary(job, id);
    const covered = summaryCoverage(entry, mine);
    let summary = covered ? entry.text : "";
    let from = covered; // 摘要覆盖了前 from 条（0＝没有可用的摘要）
    let compressed = 0; // 本次新压进摘要的条数
    let blocked = ""; // 压缩不可用的原因（压不动要退化成"保留最新原文"，但不能静默）

    // ① 能放原文就放原文：全量原文没到压缩线 → 一条不压、一条不丢（已有摘要也先搁着，不必动用）
    if (rowsSize(rows) > cfg.compressChars) {
      // ② 装不下 → 把**最旧的一段**压成摘要，较新的仍给原文。
      // 留给原文的额度＝块预算 − 摘要占用（摘要大小事先不知道，用上限预留，宁可少留几条原文）。
      const reserve = summary ? summary.length + 1 : cfg.summaryMax + 1;
      const cut = Math.max(0, rows.length - tailCount(rows, Math.max(0, cfg.compressChars - reserve)));
      // 已经有摘要且它盖得够远（这次不用再压）→ 直接复用，不再调模型（用户点名：不要每次唤起都重压一遍）
      if (from < cut) {
        let acc = summary;
        let reason = "";
        for (const slice of sliceMessages(mine.slice(from, cut))) {
          const out = await foldChunk({ job, roleId: id, summarize, old: acc, slice, maxChars: cfg.summaryMax });
          if (!out.ok) {
            reason = out.reason || "压缩失败";
            break;
          }
          acc = out.summary;
        }
        if (!reason) {
          compressed = cut - from;
          summary = acc;
          from = cut;
          await writeSummary(job, id, { text: summary, upToCount: cut, upToId: mine[cut - 1].id });
          noteBriefEvent(
            job,
            id,
            "compressed",
            "info",
            `${labelOf(id)} 的相关对话共 ${total} 条，已把最旧的 ${compressed} 条压成摘要（原文保留较新的 ${total - cut} 条；摘要随 job.json 落盘，下次唤起直接复用）`,
          );
        } else {
          // 压不动就**不假装**有摘要：退回"已有摘要（若有）＋保留最新原文"，并把丢掉的条数写进块与事件
          blocked = reason;
          summary = covered ? entry.text : "";
          from = covered;
        }
      }
    }

    // ③ 组装：摘要（若有）＋较新的原文；原文额度＝块预算 − 摘要实际长度（摘要比上限短时，多留原文）
    const summaryChars = summary ? summary.length + 1 : 0;
    const keep = tailCount(rows, Math.max(0, cfg.compressChars - summaryChars));
    const start = Math.max(from, rows.length - keep);
    const box = assembleRows(rows, { from: start, left: Math.max(0, cfg.capChars - summaryChars) });
    // 既不在摘要里、也没注入的条数＝[from, 最旧被注入那条) （正常为 0：压缩与注入是首尾相接的）
    const lost = Math.max(0, box.shownFrom - from);

    const header = [
      `【与你相关的对话（任务内记忆｜相关 ${total} 条：原文 ${box.rows.length} 条`,
      from ? ` ＋ 更早 ${from} 条已压缩为摘要` : "",
      lost ? ` ＋ ${lost} 条未注入` : "",
      `｜「全体」＝所有人都看得到）】`,
    ].join("");
    parts.push(`${header}${summary ? `\n【更早对话摘要（原文已压缩：主题/谁对谁/结论/未决问题逐条保留）】\n${summary}` : ""}\n${box.rows.join("\n")}`);
    if (lost > 0) parts.push(`（更早的 ${lost} 条相关消息本次未注入${blocked ? `：压缩不可用（${blocked}）` : "：已达上下文上限"}）`);

    // ④ 不静默：丢了就必须写事件（用户红线）。两种情况分开报——压不动 VS 到上限只能截。
    if (lost > 0 && blocked) {
      noteBriefEvent(
        job,
        id,
        "nocompress",
        "warning",
        `${labelOf(id)} 的相关对话共 ${total} 条，压缩不可用（${blocked}），更早的 ${lost} 条本次未注入（原文仍在 dialogue.jsonl，不丢档）`,
      );
    }
    if (box.truncated || cfg.compressChars <= 0) {
      noteBriefEvent(
        job,
        id,
        "overlimit",
        "warning",
        `上下文已超上限（上限 ${cfg.capChars + Math.max(0, Number(reservedChars) || 0)} 字口径＝${CONTEXT_LIMIT_TOKENS} token，` +
          `压缩线 ${CONTEXT_COMPRESS_TOKENS} token）：${labelOf(id)} 的相关对话共 ${total} 条（压进摘要 ${from} 条、注入原文 ${box.rows.length} 条、未注入 ${lost} 条），` +
          `${cfg.compressChars <= 0 ? "本次自带素材已把对话块预算吃光" : "最新一条自身超预算已截断并在文末注明"}，只能截不能再压`,
      );
    }
  }

  const pending = pendingForRole(list, id);
  if (pending.length) parts.push(`【待你回答/修正的问题】\n${pending.join("\n")}`);

  parts.push("【当前产物现状】见本轮 user 上文的素材区——那是本轮唯一权威版本，不要凭上一轮记忆改。");
  return [head, ...parts].join("\n\n");
}

// 把"团队与身份 + 相关对话 + 待办"拼到某个 Agent 的 user 上（所有 Agent 共用这一个 helper，
// 各 Agent 不各写一份，避免口径漂移）。base 传空串时只返回注入块。
// reservedChars 传的是 base 的字数：对话块与本轮素材共用同一份总预算（64k 口径），素材占掉多少，
// 对话块的可用量就少多少——不这么做，一个把素材塞满 30k 字的 Agent 会把对话块顶出总预算。
export async function withBrief(job, roleId, base = "", opts = {}) {
  const text = String(base || "");
  const block = await briefBlock(job, roleId, { ...opts, reservedChars: (Number(opts.reservedChars) || 0) + text.length }).catch(() => "");
  if (!block) return text;
  return text ? `${text}\n\n${block}` : block;
}

// ———— JobManager mixin：说话的同时照旧写运行日志（同一句话，两套视图不漏）————
export const teamDialogueMethods = {
  // 丢弃计数变了就补一条 warning：用户点名要"便于观察"，所以可丢弃但不许静默
  _warnDialogueDrops(job, before, what = "") {
    const after = dialogueDropCount(job);
    if (after <= before) return;
    const s = dialogueDropStats(job);
    this.addEvent(
      job,
      "warning",
      `【团队对话】${what}丢弃 ${after - before} 条无实质内容的消息（累计：正文与思考皆空 ${s.thinking}／纯确认废话 ${s.ack}／同一议题超来回上限 ${s.pingpong}）`,
    );
  },
  async sayLine(job, input) {
    const before = dialogueDropCount(job);
    const msg = await recordLine(job, input);
    this._warnDialogueDrops(job, before);
    if (!msg) return null;
    this.addEvent(job, "dialogue", formatLine(msg));
    this.emitEphemeral(job, "dialogue_line", publicLine(msg));
    return msg;
  },
  async sayRedoLine(job, opts) {
    const before = dialogueDropCount(job);
    const msg = await sayRedo(job, opts);
    this._warnDialogueDrops(job, before);
    if (!msg) return null;
    this.addEvent(job, "dialogue", formatLine(msg));
    this.emitEphemeral(job, "dialogue_line", publicLine(msg));
    return msg;
  },
  async requestDirectorLine(job, fromRole, question, refs = {}) {
    const before = dialogueDropCount(job);
    const result = await requestDirector(job, fromRole, question, refs);
    this._warnDialogueDrops(job, before);
    for (const msg of [result?.request].filter(Boolean)) {
      this.addEvent(job, "dialogue", formatLine(msg));
      this.emitEphemeral(job, "dialogue_line", publicLine(msg));
    }
    return result;
  },
  async signOffShootingPlan(job, opts) {
    // 拍前会签＝**唯一**一处"各角色真的自己发言"（用户点名："各发己见讨论清楚"）。
    // 每个责任角色一次模型调用：带它自己的身份职责（withBrief 注入）、刚交付的产物摘要（会签交付物里
    // 有它那一环）、其他角色产物要点与要签的拍摄计划要点，让它写出自己的意见/质疑/求证。
    // 成本可控：只在这一点做，不扩散到其他环节；发言失败**不挂任务**——降级成结构化意见 + 写事件说明。
    // 没配 LLM（未配置地址/模型）时不发模型调用：直接沿用结构化意见（与改动前一致，也不刷警告）。
    const llmReady = Boolean(job.settings?.llm?.baseUrl && job.settings?.llm?.model);
    const dropCountBefore = dialogueDropCount(job);
    const speak = !llmReady ? null : async ({ roleId, mine, accepted, summary, title, plan }) => {
      const base = [
        `【会议】${title}：导演主持的开拍前会签，请你就**自己负责的那一环**发表意见。`,
        plan?.criteria ? `【要签的拍摄计划·判据要点】\n${String(plan.criteria).slice(0, 1200)}` : "",
        plan?.deliverable
          ? `【各环节产物现状（含你自己刚交付的那一份）】\n${String(plan.deliverable).slice(0, 1500)}`
          : "",
        plan?.materials ? `【原始依据与其他角色的交付要点】\n${String(plan.materials).slice(0, 1400)}` : "",
        mine.length
          ? `【本次会签点到你的问题】\n${mine
              .map((d, i) => `${i + 1}. ${String(d?.item || "").slice(0, 160)}${d?.fix ? `（要求：${String(d.fix).slice(0, 120)}）` : ""}`)
              .join("\n")}`
          : "【本次会签没有点到你的问题】",
        accepted ? "【导演初判】按现有产物可以通过。" : "【导演初判】现有产物还不通过，需要返工。",
        summary ? `【导演初判摘要】${summary}` : "",
        "请写出你自己的意见/质疑/求证：说清你这一环的依据、你担心什么、要谁配合；不要复述判据，不要替别人表态。" +
          '只输出 JSON：{"kind":"质疑|求证|通知","text":"（第一人称，1~3 句）"}',
      ]
        .filter(Boolean)
        .join("\n\n");
      const system = `你是这部短片的团队成员之一，正在参加**导演主持的开拍前会签**（多 Agent 讨论）。
规则：
1. 只就自己负责的那一环发言（你是谁、负责什么、能审谁见下方身份块）；不替别人表态，不说空话。
2. kind：质疑＝你认为有问题/有风险；求证＝你要向某个角色确认一件事；通知＝告知相关人一个事实。
3. text 用第一人称、1~3 句，点名要找谁（如「请 A6 补…」）。
只输出 JSON：{"kind":"质疑|求证|通知","text":"..."}`;
      const user = await withBrief(job, roleId, base, { refs: { stage: "director" }, stage: "director" });
      return chatJsonLogic({ system, user, settings: job.settings, signal: job.controller?.signal });
    };
    const result = await shootingSignOff(job, { ...opts, speak });
    this._warnDialogueDrops(job, dropCountBefore, "拍前会签：");
    for (const msg of [...(result?.lines || []), result?.verdict].filter(Boolean)) {
      this.addEvent(job, "dialogue", formatLine(msg));
      this.emitEphemeral(job, "dialogue_line", publicLine(msg));
    }
    // 发言失败的角色：明确写一条事件（用户红线：可降级，但不许静默）——会签判定本身不受影响
    for (const roleId of result?.degraded || []) {
      this.addEvent(
        job,
        "warning",
        `【拍前会签】${labelOf(roleId)}发言失败（模型调用/解析异常），已降级为结构化意见——会签结论不受影响`,
      );
    }
    return result;
  },
  async recordConsultVerdict(job, opts) {
    const before = dialogueDropCount(job);
    const msg = await recordVerdict(job, opts);
    this._warnDialogueDrops(job, before);
    if (!msg) return null;
    this.addEvent(job, "dialogue", formatLine(msg));
    this.emitEphemeral(job, "dialogue_line", publicLine(msg));
    return msg;
  },
  async readDialogueLines(job, opts) {
    return readDialogue(job, opts);
  },
};
