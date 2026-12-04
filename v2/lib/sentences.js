// 句子切分（程序只做结构，唯一一份实现）：把原文切成"编号句子"，
// 作为分段 agent 的 startUnit/endUnit 口径。**不解读内容**，只按标点与换行切。
// 出口：splitSentences(text) → string[]（保序、去空白、不去标点）。
import { segLabel } from "./paths.js";

const SENTENCE_END = "。！？!?…";
// 句末标点后紧跟的收尾符号（引号/括号/分号/引号式标点）一并收进本句
const CLOSERS = "」』】》）)›”’\"";

// 带位置版本的切分（**同一条切分规则的唯一实现**）：给"改剧本某一句"用——
//   要能从原文里**按偏移量替换**那一句，同时保证句数不变（分段用的 startUnit/endUnit 才不会漂）。
export function splitSentenceSpans(text) {
  const source = String(text ?? "").replace(/\r\n?/g, "\n");
  const spans = [];
  let buffer = "";
  let bufferStart = -1;
  const flush = () => {
    const trimmed = buffer.trim();
    if (trimmed) {
      const lead = buffer.length - buffer.trimStart().length;
      const start = bufferStart + lead;
      spans.push({ text: trimmed, start, end: start + trimmed.length });
    }
    buffer = "";
    bufferStart = -1;
  };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i];
    if (char === "\n") {
      flush();
      continue;
    }
    if (!buffer) bufferStart = i;
    buffer += char;
    if (char === "…") {
      // 省略号常成对出现：把连续的下一个 … 一起收进本句，避免切成两半
      while (i + 1 < source.length && source[i + 1] === "…") buffer += source[(i += 1)];
    }
    if (SENTENCE_END.includes(char)) {
      while (i + 1 < source.length && CLOSERS.includes(source[i + 1])) buffer += source[(i += 1)];
      flush();
    }
  }
  flush();
  return spans;
}

export function splitSentences(text) {
  return splitSentenceSpans(text).map((s) => s.text);
}

// ───────── 台词容量口径（**唯一一处**；enrich 的事实文本与 qc:segment 的判据都取这里）─────────
// 口径（用户 **2026-10-13 收紧**：「45 字还是太赶，收紧到每秒 2 个字」）：
//   · **软目标＝模型侧**：每秒 **2** 字，随本段时长线性缩放 → 15 秒 **30** 字。是给模型写提示词时贴着的"理想值"。
//   · **硬标准＝程序侧**：每秒 **2.2** 字，同样随本段时长线性缩放 → 15 秒 **33** 字。程序**只按它"算 + 如实报"**
//     （算出来多少字、超了多少），**不判合格**——是否合格交质检模型与人（见 qc/segment.txt 判据 15）。
//   例（按时长缩放）：10 秒 软 20/硬 22；15 秒 软 30/硬 33；20 秒 软 40/硬 44。
//   沿革：v0.9.8 是"每秒 3 字（15s→45）"，后改软 45/硬 50（≈3/3.33 字每秒）——**2026-10-13 用户定太赶，收到 2/2.2**。
//   时长口径＝estSeconds，缺则 generation.defaultDuration，再缺 15（调用处在 qc.js/enrich.js 用同一个
//   resolveDurationSeconds 口径，见 videoWorkflow.js）。
// prompts/agents/enrich.txt 的「台词容量」条**不写死数字**，一律以程序在【台词容量】里给出的为准（保证同口径只写一处）。
//
// **画外音一律计入（用户 2026-10-08 定稿，理由：台词就是台词）**：画外音 / 脑内音 / 旁白与画内台词**同口径**——
//   抽取口径本来就一样（都是 `<d>…</d>` 里的台词行），**"不占口型"不是豁免理由**。
//   事故（job-0b8161）：第 4、5 段观澜（脑内音）实装 74 字 > 15 秒硬标准 50 字，qc:segment 每轮都判得对，
//   而总控连续四次以"脑内音不占口型、按口型预算判超属判据误用"accept，段 5 甚至放到 **205 字**——
//   那条豁免是它自己发明的，提示词里从来没有。所以这里把口径写死在**唯一一份**事实文本里。
export const DIALOGUE_RATE = 2; // 字/秒：**软目标**速率（模型侧，唯一速率口径，2026-10-13 由 3 收到 2）
export const DIALOGUE_HARD_RATE = 2.2; // 字/秒：**硬标准**速率（程序侧）——15 秒＝33 字
export function dialogueBudget(durationSeconds) {
  const d = Number(durationSeconds) > 0 ? Number(durationSeconds) : 0;
  const soft = Math.round(d * DIALOGUE_RATE);
  const hard = Math.round(d * DIALOGUE_HARD_RATE);
  // min/max 是旧字段名，保留兼容（现在分别＝软目标/硬标准）；hardCap＝硬标准（qc.js 拿它判超限）。
  return { duration: d, rate: DIALOGUE_RATE, hardRate: DIALOGUE_HARD_RATE, soft, hard, min: soft, max: hard, hardCap: hard };
}
// 容量事实文案（**唯一一处**；enrich 直接引用它）：只说"软目标/硬标准各是多少、都按时长缩放"。
export function dialogueBudgetText(durationSeconds) {
  const b = dialogueBudget(durationSeconds);
  return `本段 ${b.duration} 秒：模型侧**软目标** ${b.soft} 字、程序侧**硬标准** ${b.hard} 字`
    + `（软目标＝每秒 ${b.rate} 字、硬标准＝约每秒 ${b.hardRate.toFixed(1)} 字，均随本段时长线性缩放）。`
    + `**画外音 / 脑内音 / 旁白与画内台词同口径**：一律计入、一律受这个硬标准约束——"不占口型"**不是**豁免理由（台词就是台词）。`;
}
// "如实报"文案（**唯一一处**；qc:segment 直接引用它）：只陈述事实——第几段、实装多少字、硬标准多少、超出多少。
// **不判合格**（是否合格由质检模型判）。segmentIndex 给了就带段号（便于人核对"哪一段"）。
export function dialogueUsedText(durationSeconds, usedChars, segmentIndex = null) {
  const b = dialogueBudget(durationSeconds);
  const used = Number(usedChars) > 0 ? Number(usedChars) : 0;
  const over = Math.max(0, used - b.hard);
  const head = Number.isFinite(Number(segmentIndex)) && Number(segmentIndex) >= 1 ? `第 ${segLabel(segmentIndex)} 段` : "本段";
  const tail = over > 0 ? `超出硬标准 ${over} 字` : "未超硬标准";
  return `${head}台词 ${used} 字（软目标 ${b.soft} 字、硬标准 ${b.hard} 字，${tail}）。`;
}

// 台词纯字数（**结构计数**，不判内容；"台词字数"口径的**唯一一处实现**）：
// 只数"实际说出口的字"——**汉字 / 拉丁字母 / 数字**都算 1 个字；**不含标点、空白、说话人名、动作说明**。
// 用户 2026-10-09 定：`<d>…</d>` 里数出来的纯台词（汉字/字母/数字）才是"有效台词"。
const SPOKEN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff0-9A-Za-z]/gu;
export function countSpokenChars(text) {
  const m = String(text ?? "").match(SPOKEN_RE);
  return m ? m.length : 0;
}

// 汉字计数（保留的**底层原语**：只数汉字；台词容量口径用 countSpokenChars，它把字母/数字也算进来）。
const CJK_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/gu;
export function countCjk(text) {
  const m = String(text ?? "").match(CJK_RE);
  return m ? m.length : 0;
}

// 从 H3 提示词抽出**台词逐句**（**唯一一处 `<d>` 扫描**）：每条 = { speaker, text }。
// speaker＝该 `<d>` 紧邻上一行（画外音/对白格式里的 `… says:` 行）里的 `<Subject N>` / `<Picture N>` 标记；
//   拿不到＝空串（如实留空，不编）。text 同 extractH3Dialogue 口径（去 [Chinese] 标记、trim）。
export function extractH3Utterances(promptText) {
  const src = String(promptText ?? "");
  const out = [];
  const re = /<d>([\s\S]*?)<\/d>/gi;
  let m;
  while ((m = re.exec(src)) !== null) {
    const text = m[1].replace(/^\s*\[Chinese\]\s*/i, "").trim();
    out.push({ speaker: speakerBefore(src, m.index), text });
  }
  return out;
}

// `<d>` 之前紧邻一行的说话人标记（只认 `… says:` 行，避免误配到别处的 <Subject N>）。
function speakerBefore(src, index) {
  const lines = src.slice(0, index).split("\n");
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const line = lines[i].trim();
    if (!line) continue;
    if (!/says/i.test(line)) return ""; // 紧邻上一行不是说话声明 → 拿不到说话人（如实留空）
    const m = line.match(/<(?:Subject|Picture)\s+\d+>/i);
    return m ? m[0].replace(/\s+/g, " ") : "";
  }
  return "";
}

// 从 H3 提示词抽出台词文本序列 + 纯字数（**唯一口径**）：复用 extractH3Utterances 的同一次 `<d>` 扫描。
export function extractH3Dialogue(promptText) {
  const texts = extractH3Utterances(promptText).map((u) => u.text).filter(Boolean);
  const chars = texts.reduce((sum, t) => sum + countSpokenChars(t), 0);
  return { texts, chars };
}
