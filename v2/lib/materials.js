// 子 agent 的**材料装配唯一一份**（2026-10-11 收拢）：
//   SUBAGENT_MATERIALS 是数据驱动的「角色 → 材料清单」表；每个角色该拿到什么只在表里声明，
//   调用方（tools.js / transitions.js）不再按角色散写 if。
//
// 三条口径（别破）：
//   ① **程序只做结构**：读上游产物 → 拼**事实文本**；不解读内容、不替 agent 写词、不判好坏。
//   ② **缺失如实说缺**：没有 story/tables/style 就明确写"尚未产出"，绝不静默缺席（静默无锚时下游只能编）。
//   ③ **按段发起**的调用（带 segment）由程序注入【本段锚】+ 本段原文切片（见 segmentAnchorFacts）——
//      段号/segId/句区间/场景/标题都是程序解析出来的，模型不许自己换算（事故 job-d10743 的根因）。
//
// 另含：
//   · 纯内容契约（模型只写内容块，程序装配成与老 JSON 逐字段一致的结构）：
//     SEGMENT_PLAIN_FORMAT/parseSegmentPlain、SCRIPT_PLAIN_FORMAT/parseScriptPlain、
//     ROLES_PLAIN_FORMAT/parseRolesPlain、SCENES_PLAIN_FORMAT/parseScenesPlain、PROPS_PLAIN_FORMAT/parsePropsPlain。
//   · segmentMentions（自由文本里"第 N 段"的抽取，供参数段号冲突校验）。
//   · unlistedStageCharacters（原文舞台说明点名、却没进 segments.characters 的人——唯一判据）。
import { parseSegIndex, isSegIndex, segLabel, segmentRel } from "./paths.js";
import { readState, readTextState, listUploadedImages } from "./state.js";
import { splitSentences, dialogueBudget, countSpokenChars } from "./sentences.js";
import { segmentSlice, isStructureUnit } from "./unitStructure.js";
import { parseTargetSeconds } from "./duration.js";
import { castSheetFact } from "./castSheet.js";
import { styleGuideFact } from "./styleGuide.js";
import { scriptFact, styleFact } from "./pipelineFacts.js";
import { storyStartTimeFactText, loadJobSettings } from "./jobSettings.js";
import { listUserRefFacts, userRefFactsText } from "./userRefFacts.js";

const norm = (v) => String(v ?? "").trim();

async function readTable(jobId, rel, key) {
  const res = await readState(jobId, rel).catch(() => ({ ok: false }));
  return res.ok && Array.isArray(res.data?.[key]) ? res.data[key] : [];
}
async function readText(jobId, rel) {
  const res = await readTextState(jobId, rel).catch(() => ({ ok: false }));
  return res.ok ? String(res.text || "") : "";
}
async function readSegments(jobId) {
  return readTable(jobId, "segments.json", "segments");
}

// ───────── 纯内容解析的公共底座（结构，不判内容）─────────
const COLONS = [":", "："];
function splitKV(line) {
  const raw = String(line ?? "");
  for (const c of COLONS) {
    const at = raw.indexOf(c);
    if (at >= 0) return { key: raw.slice(0, at).trim(), value: raw.slice(at + 1).trim() };
  }
  return null;
}
// 按块首标记切块（块内保留原始行；块外的开场白一律忽略——模型常先写一句"好的"）。
function splitPlainBlocks(text, marker) {
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  const blocks = [];
  let cur = null;
  for (const line of lines) {
    const t = line.trim();
    if (t === marker || t.startsWith(`${marker} `)) { cur = { lines: [] }; blocks.push(cur); continue; }
    if (t.startsWith("@@")) { cur = null; continue; }
    if (cur) cur.lines.push(line);
  }
  return blocks;
}
function parseKVs(lines) {
  const kv = {};
  for (const line of lines) {
    const p = splitKV(line);
    if (!p || !p.key) continue;
    if (!(p.key in kv)) kv[p.key] = p.value;
  }
  return kv;
}
const splitList = (v) => String(v ?? "").split(/[|｜、,，/／]/).map(norm).filter(Boolean);
const splitPipes = (v) => String(v ?? "").split(/[|｜]/).map(norm).filter(Boolean);
const trimLines = (lines) => {
  const out = [...lines];
  while (out.length && !norm(out[0])) out.shift();
  while (out.length && !norm(out[out.length - 1])) out.pop();
  return out.join("\n");
};
function toIntStrict(value, field, where = "") {
  const s = norm(value);
  if (!/^-?\d+$/.test(s)) throw new Error(`${where ? `${where} 的 ` : ""}${field} 必须是整数（收到「${s}」）`);
  return Number(s);
}

// ───────── 纯内容契约：格式说明（注入给模型）─────────
export const SEGMENT_PLAIN_FORMAT = [
  "【输出格式（纯内容：不要写 JSON、不要写段号；段号由程序按块顺序分配）】",
  "每段一块，块首单独一行 `@@段`，块内每行 `小标题: 值`，小标题逐字用下面这些：",
  "@@段",
  "起句: 1",
  "止句: 6",
  "场景: 巷口悬赏屏",
  "角色: 宗馨薇、观澜",
  "模式: 文戏",
  "标题: 巷口发现悬赏屏",
  "摘要: 女主在巷口发现悬赏屏，凑近看名单",
  "时长: 15",
  "",
  "- 起句/止句/时长：整数，逐字照抄【切好的段】（不许改边界、不许增删段）。",
  "- 角色：本段**在场**角色，多个用「、」分隔；一个都没有写「无」。",
  "- 模式：只能是 文戏 / 武戏 / 环境 之一。",
  "- 场景：逐字用【场景表名称清单】里的正式名。",
  "- 块外不要写任何解释文字。",
].join("\n");

export const SCRIPT_PLAIN_FORMAT = [
  "【输出格式（纯内容：不要写 JSON、不要花括号、不要字段引号）】",
  "每场一块，块首单独一行 `@@场`；场次字段 `小标题: 值`：地点 / 时间 / 内外。",
  "场次内每行用 `@@行 动作` 或 `@@行 对白` 开头；动作行正文以「△ 」开头，可多行；",
  "对白行写 `说话人:` / `模式:` / `提示:` / `正文:`（正文就是台词逐字，可多行）。",
  "",
  "@@场",
  "地点: 门厅",
  "时间: 夜",
  "内外: 内",
  "@@行 动作",
  "△ 甲推门进来，抖落伞上的雨水。",
  "@@行 对白",
  "说话人: 乙",
  "模式: speech",
  "提示: （起身）",
  "正文: 你终于来了。",
  "",
  "除了内容块，不要输出任何解释文字、Markdown 或代码围栏；不要写 JSON。",
].join("\n");

export const ROLES_PLAIN_FORMAT = [
  "【输出格式（纯内容：不要写 JSON、不要花括号、不要解释文字）】",
  "每个角色一块，块首单独一行 `@@角色`，块内每行 `小标题: 值`：",
  "@@角色",
  "名字: 角色的正式称呼（逐字用内容里的写法）",
  "别名: 同一角色的其它叫法，多个用 | 分隔（没有就留空）",
  "外观: 外貌锚点（能一眼认出来的特征；无实体就写「无实体形象，仅声音出场」）",
  "着装: 服装/配饰/义体/面具等（没有就留空）",
  "年龄: 年龄段（内容没写就留空）",
  "身高: （内容没写就留空）",
  "体型: （内容没写就留空）",
  "仅声音: 是 或 否",
  "参考图-用途: 这张角色参考图用来干什么",
  "参考图-文件: 用户已给图时，把【用户参考图清单】里对应的文件路径逐字照抄；没有就留空",
  "参考图-提示词: 逐字照抄内容里给出的成品提示词；内容里没给就留空（不要自己编）",
  "",
  "块的数量与顺序照内容；不要多出、不要合并。",
].join("\n");

export const SCENES_PLAIN_FORMAT = [
  "【输出格式（纯内容：不要写 JSON、不要花括号、不要解释文字）】",
  "每个场景一块，块首单独一行 `@@场景`，块内每行 `小标题: 值`：",
  "@@场景",
  "名字: 场景名（逐字用内容里的写法；只写地点，不许带时间/天气后缀）",
  "别名: 多个用 | 分隔（没有就留空）",
  "时间倾向: 内容里写到的时段（多个用 | 分隔；没有就留空）",
  "天气: 内容里写到的天气（多个用 | 分隔；没有就留空）",
  "空间: 空间结构（面积/格局/出入口/主要家具道具相对位置；含尺度三件套）",
  "光照: 光从哪来/色温/明暗分布",
  "色彩: 主色/点缀色",
  "材质: 主导材质语言",
  "视觉锚点: 一眼可辨识的独特特征（标志物+空间关系+光线）",
  "底图-用途: 这张场景底图用来干什么",
  "底图-文件: 用户已给图时，把【用户参考图清单】里的文件路径逐字照抄；没有就留空",
  "底图-提示词: 逐字照抄内容里给出的成品提示词；用户已给图、或内容里没给就留空",
  "底图-编辑指令: 只有图生图（同一空间扩展）时才写；否则留空",
  "底图-锚图: 只有图生图时才写锚图路径；否则留空",
  "补充图-用途: 同一场景第二张及以后参考图各自的用途，多个用 | 分隔；没有就留空",
  "补充图-文件: 补充图文件路径，逐字照抄【用户参考图清单】；多个用 | 分隔，与用途一一对应",
  "布局-用途: 位置关系图用来干什么（不需要就留空）",
  "布局-提示词: 位置关系图的生图提示词（俯视布局/写明方位/只画空间不画人；不需要就留空）",
  "",
  "块的数量与顺序照内容；不要多出、不要合并。",
].join("\n");

export const PROPS_PLAIN_FORMAT = [
  "【输出格式（纯内容：不要写 JSON、不要花括号、不要解释文字）】",
  "每件道具一块，块首单独一行 `@@道具`，块内每行 `小标题: 值`：",
  "@@道具",
  "名字: 物品名（原文逐字）",
  "别名: 指同一件东西的其它写法，多个用 | 分隔（没有就留空）",
  "类别: prop 或 dressing 或 worn",
  "出图: recurring 或 oneOff",
  "场景: 只有类别=dressing 才填（场景表里的名字）；其余留空",
  "归属: 只有类别=worn 才填（角色名）；其余留空",
  "外观: 外观锚点 30-80 字（dressing 留空、worn 必填）",
  "流转: 流转轨迹 20-80 字（dressing/worn 留空）",
  "交互: 是 或 否",
  "状态: 同一件东西的不同状态，多个用 | 分隔，每个写成 名称=描述（没有就留空）",
  "参考图-用途: 这张单品图用来干什么（不出图就写「不出图 + 原因」）",
  "参考图-文件: 用户已给图时，把【用户参考图清单】里的文件路径逐字照抄；没有就留空",
  "参考图-提示词: 逐字照抄内容里给出的成品提示词（只有 类别=prop 且 出图=recurring 才可能有）；没有就留空",
  "",
  "块的数量与顺序照内容；不要多出、不要合并。",
].join("\n");

// ───────── 纯内容解析器（模型只写内容 → 程序装配结构）─────────
// segment：@@段 × N（起句/止句/场景/角色/模式/标题/摘要/时长）
// 口径：段号由**块顺序**自带（index 从 1 起），模型不写段号；缺字段/值非法一律如实抛错（不补默认值）。
export function parseSegmentPlain(text) {
  const blocks = splitPlainBlocks(text, "@@段");
  if (!blocks.length) throw new Error("没有找到 @@段 内容块（纯内容契约：每段以单独一行 @@段 开头）");
  const NEED = ["起句", "止句", "场景", "角色", "模式", "标题", "摘要", "时长"];
  const segments = blocks.map((b, i) => {
    const kv = parseKVs(b.lines);
    for (const key of NEED) if (!(key in kv)) throw new Error(`缺少小标题：${key}（第 ${i + 1} 个 @@段 块）`);
    const startUnit = toIntStrict(kv["起句"], "起句", `第 ${i + 1} 个 @@段`);
    const endUnit = toIntStrict(kv["止句"], "止句", `第 ${i + 1} 个 @@段`);
    const estSeconds = toIntStrict(kv["时长"], "时长", `第 ${i + 1} 个 @@段`);
    const characters = (() => {
      const raw = norm(kv["角色"]);
      if (!raw || raw === "无" || raw === "—" || raw === "-") return [];
      return splitList(raw);
    })();
    return {
      index: i + 1,
      startUnit,
      endUnit,
      scene: norm(kv["场景"]),
      characters,
      mode: norm(kv["模式"]),
      title: norm(kv["标题"]),
      summary: norm(kv["摘要"]),
      estSeconds,
    };
  });
  return { segments };
}

// **只做结构补全：把标注步漏掉的「时长」按切段产物补回去**（用户 2026-11-17 实障：连续 9 次分段失败）。
//   切段步已经把这一段多少秒定下来了（`第 1 段｜句子 13-19｜10 秒｜…`），标注步只该逐字照抄；
//   实测弱模型会漏掉 `时长:` 一行 → parseSegmentPlain 判坏 → 整段重切、每 2.5 分钟一次空转。
//   这里按「起句/止句」从切段产物里取回秒数；**取不到就不补**（交给解析器如实报错，绝不猜）。
export function repairSegmentPlainDurations(text, cutText) {
  const raw = String(text || "");
  const map = new Map();
  for (const line of String(cutText || "").split("\n")) {
    const m = line.match(/第\s*\d+\s*段\s*[｜|]\s*句子\s*(\d+)\s*[-–—]\s*(\d+)\s*[｜|]\s*(\d+)\s*秒/);
    if (m) map.set(`${m[1]}-${m[2]}`, Number(m[3]));
  }
  if (!map.size) return { text: raw, repaired: 0 };
  let repaired = 0;
  const parts = raw.split(/(?=^@@段\s*$)/m);
  const out = parts.map((block) => {
    if (!/^@@段\s*$/m.test(block)) return block;
    if (/^\s*时长\s*[:：]/m.test(block)) return block;
    const s = block.match(/^\s*起句\s*[:：]\s*(\d+)/m);
    const e = block.match(/^\s*止句\s*[:：]\s*(\d+)/m);
    if (!s || !e) return block;
    const sec = map.get(`${s[1]}-${e[1]}`);
    if (!Number.isFinite(sec)) return block;
    repaired += 1;
    // 插在「摘要」之后（没有摘要就补在块末），保持块内其它行逐字不动。
    if (/^\s*摘要\s*[:：].*$/m.test(block)) {
      return block.replace(/(^\s*摘要\s*[:：].*$)/m, `$1\n时长: ${sec}`);
    }
    return `${block.replace(/\s*$/, "")}\n时长: ${sec}\n`;
  });
  return { text: out.join(""), repaired };
}

// script：@@场 × N（地点/时间/内外）+ @@行 动作 / @@行 对白
// 动作行正文多行直到下一个 @@ 标记；对白行正文同样多行。
export function parseScriptPlain(text) {
  const raw = String(text ?? "").replace(/\r\n?/g, "\n");
  const lines = raw.split("\n");
  if (!lines.some((l) => l.trim() === "@@场")) {
    throw new Error("没有找到 @@场 内容块（纯内容契约：每场以单独一行 @@场 开头；不要写 JSON）");
  }
  const scenes = [];
  let cur = null;
  let beat = null;
  for (const line of lines) {
    const t = line.trim();
    if (t === "@@场") {
      cur = { location: "", timeOfDay: "", intExt: "", beats: [] };
      scenes.push(cur);
      beat = null;
      continue;
    }
    if (t.startsWith("@@行")) {
      if (!cur) continue;
      const isAction = /动作/.test(t);
      const isDialogue = /对白/.test(t);
      if (!isAction && !isDialogue) { beat = null; continue; }
      if (isAction) {
        beat = { kind: "action", _lines: [] };
        const same = t.replace(/^@@行\s*动作\s*/, "");
        if (same) beat._lines.push(same);
      } else {
        beat = { kind: "dialogue", speaker: "", mode: "", parenthetical: "", _lines: [], _fields: true };
        const same = t.replace(/^@@行\s*对白\s*/, "");
        if (same) beat._lines.push(same);
      }
      cur.beats.push(beat);
      continue;
    }
    if (!cur) continue; // @@场 之前的开场白：忽略
    if (!beat) {
      const p = splitKV(line);
      if (!p) continue;
      if (p.key === "地点") cur.location = p.value;
      else if (p.key === "时间") cur.timeOfDay = p.value;
      else if (p.key === "内外") cur.intExt = p.value;
      continue;
    }
    if (beat.kind === "dialogue") {
      const p = splitKV(line);
      if (p && ["说话人", "模式", "提示"].includes(p.key)) {
        if (p.key === "说话人") beat.speaker = p.value;
        else if (p.key === "模式") beat.mode = p.value;
        else beat.parenthetical = p.value;
        continue;
      }
      if (p && p.key === "正文") {
        beat._fields = false;
        if (p.value) beat._lines.push(p.value);
        continue;
      }
      if (beat._fields && !norm(line)) continue;
      beat._fields = false;
      beat._lines.push(line);
    } else {
      beat._lines.push(line);
    }
  }
  for (const [i, sc] of scenes.entries()) {
    if (!sc.location) throw new Error(`第 ${i + 1} 个 @@场 缺少小标题：地点`);
    sc.beats = sc.beats.map((b, j) => {
      if (b.kind === "action") return { kind: "action", text: trimLines(b._lines) };
      if (!b.speaker) throw new Error(`第 ${i + 1} 个 @@场 的第 ${j + 1} 个 @@行 对白 缺少小标题：说话人`);
      return {
        kind: "dialogue",
        speaker: b.speaker,
        mode: b.mode,
        parenthetical: b.parenthetical,
        text: trimLines(b._lines),
      };
    });
  }
  return { scenes };
}

// roles：@@角色 × N → roles.json 的老结构（逐字段一致）
export function parseRolesPlain(text) {
  const blocks = splitPlainBlocks(text, "@@角色");
  if (!blocks.length) throw new Error("没有找到 @@角色 内容块（每块以单独一行 @@角色 开头）");
  const characters = blocks.map((b, i) => {
    const kv = parseKVs(b.lines);
    const name = norm(kv["名字"]);
    if (!name) throw new Error(`第 ${i + 1} 个 @@角色 缺少「名字」`);
    const file = norm(kv["参考图-文件"]);
    return {
      name,
      aliases: splitPipes(kv["别名"]),
      appearanceAnchor: norm(kv["外观"]),
      wardrobe: norm(kv["着装"]),
      age: norm(kv["年龄"]),
      height: norm(kv["身高"]),
      build: norm(kv["体型"]),
      voiceOnly: norm(kv["仅声音"]) === "是",
      image: {
        id: "",
        kind: "角色参考图",
        usage: norm(kv["参考图-用途"]),
        prompt: file ? "" : norm(kv["参考图-提示词"]),
        file,
        source: file ? "user" : "",
      },
    };
  });
  return { characters };
}

// scenes：@@场景 × N → scenes.json 的老结构（image / layout / extraFiles 嵌套）
export function parseScenesPlain(text) {
  const blocks = splitPlainBlocks(text, "@@场景");
  if (!blocks.length) throw new Error("没有找到 @@场景 内容块（每块以单独一行 @@场景 开头）");
  const scenes = blocks.map((b, i) => {
    const kv = parseKVs(b.lines);
    const name = norm(kv["名字"]);
    if (!name) throw new Error(`第 ${i + 1} 个 @@场景 缺少「名字」`);
    const file = norm(kv["底图-文件"]);
    const image = {
      id: file ? `scene-${name}` : "",
      kind: "场景底图",
      usage: norm(kv["底图-用途"]),
      prompt: file ? "" : norm(kv["底图-提示词"]),
      editPrompt: file ? "" : norm(kv["底图-编辑指令"]),
      anchor: file ? "" : norm(kv["底图-锚图"]),
      file,
      source: file ? "user" : "",
    };
    const extraUsages = splitPipes(kv["补充图-用途"]);
    const extraFiles = splitPipes(kv["补充图-文件"]);
    if (extraFiles.length) {
      image.extraFiles = extraFiles.map((f, k) => ({ file: f, usage: extraUsages[k] || "" }));
    }
    const layoutUsage = norm(kv["布局-用途"]);
    const layoutPrompt = norm(kv["布局-提示词"]);
    const item = {
      name,
      aliases: splitPipes(kv["别名"]),
      timeOfDay: norm(kv["时间倾向"]),
      weather: norm(kv["天气"]),
      space: norm(kv["空间"]),
      lighting: norm(kv["光照"]),
      palette: norm(kv["色彩"]),
      materials: norm(kv["材质"]),
      visualAnchor: norm(kv["视觉锚点"]),
      image,
    };
    if (layoutUsage || layoutPrompt) {
      item.layout = { id: `layout-${name}`, kind: "位置关系图", usage: layoutUsage, prompt: layoutPrompt };
    }
    return item;
  });
  return { scenes };
}

// props：@@道具 × N → props.json 的老结构（kind/anchor 枚举、states、image）
const PROP_KINDS = ["prop", "dressing", "worn"];
const PROP_ANCHORS = ["recurring", "oneOff"];
export function parsePropsPlain(text) {
  const blocks = splitPlainBlocks(text, "@@道具");
  if (!blocks.length) throw new Error("没有找到 @@道具 内容块（每块以单独一行 @@道具 开头）");
  const props = blocks.map((b, i) => {
    const kv = parseKVs(b.lines);
    const name = norm(kv["名字"]);
    if (!name) throw new Error(`第 ${i + 1} 个 @@道具 缺少「名字」`);
    const kind = norm(kv["类别"]);
    if (!PROP_KINDS.includes(kind)) throw new Error(`第 ${i + 1} 个 @@道具 的类别必须是 ${PROP_KINDS.join("/")} 之一（收到「${kind}」）`);
    const anchor = norm(kv["出图"]);
    if (!PROP_ANCHORS.includes(anchor)) throw new Error(`第 ${i + 1} 个 @@道具 的出图必须是 ${PROP_ANCHORS.join("/")} 之一（收到「${anchor}」）`);
    const file = norm(kv["参考图-文件"]);
    const willGenerate = kind === "prop" && anchor === "recurring" && !file;
    const states = String(kv["状态"] || "")
      .split(/[|｜]/)
      .map((x) => norm(x))
      .filter(Boolean)
      .map((x) => {
        const at = x.indexOf("=");
        return at >= 0 ? { name: norm(x.slice(0, at)), desc: norm(x.slice(at + 1)) } : { name: x, desc: "" };
      });
    return {
      name,
      aliases: splitPipes(kv["别名"]),
      kind,
      anchor,
      scene: norm(kv["场景"]),
      owner: norm(kv["归属"]),
      appearanceAnchor: norm(kv["外观"]),
      trajectory: norm(kv["流转"]),
      interactive: norm(kv["交互"]) === "是",
      states,
      image: {
        id: willGenerate ? `prop-${name}` : "",
        kind: "道具单品图",
        usage: norm(kv["参考图-用途"]),
        prompt: willGenerate || file ? (file ? "" : norm(kv["参考图-提示词"])) : "",
        file,
        source: file ? "user" : "",
      },
    };
  });
  return { props, skipped: [] };
}

// ───────── 段号抽取 / 在场角色自检（结构，唯一实现）─────────
// 只认「第 N 段」——"15 秒""第 3 条"都不算（误吃了会让按段调用被误拒）。
export function segmentMentions(text) {
  const out = [];
  for (const m of String(text ?? "").matchAll(/第\s*(\d+(?:-\d+)*)\s*段/g)) {
    const n = parseSegIndex(m[1]);
    if (isSegIndex(n) && !out.includes(n)) out.push(n);
  }
  return out;
}

// 原文舞台说明里点名、却没进 segments.characters 的人（结构判据，唯一一处）：
//   · 只看**叙述/舞台说明**行（△ 或普通叙述）；对白行与它的续句不算（"台词里提到"不等于在场）；
//   · 场次头/人物行/分隔线等结构行不算；
//   · 已列出的人（含别名）不重复报；characters 为空＝历史"不限制"口径，不判。
export function unlistedStageCharacters(text, listed = [], roles = []) {
  const list = Array.isArray(listed) ? listed.map(norm).filter(Boolean) : [];
  if (!list.length) return [];
  const roleList = Array.isArray(roles) ? roles : [];
  if (!roleList.length) return [];
  // 名字/别名 → 正式名（别名也算在场）
  const aliasToName = new Map();
  for (const r of roleList) {
    const name = norm(r?.name);
    if (!name) continue;
    aliasToName.set(name, name);
    for (const a of (Array.isArray(r?.aliases) ? r.aliases : [])) {
      const al = norm(a);
      if (al) aliasToName.set(al, name);
    }
  }
  const listedNames = new Set(list);
  for (const n of list) {
    for (const [alias, name] of aliasToName) if (name === n) listedNames.add(alias);
  }
  const found = [];
  let prevDialogue = false;
  for (const rawLine of String(text ?? "").split(/\n/)) {
    const line = rawLine.replace(/^\s*\d+\s*[.、)）]\s*/, "").trim();
    if (!line) { prevDialogue = false; continue; }
    if (isStructureUnit(line)) { prevDialogue = false; continue; }
    // 对白行（说话人前缀）与它的续句都跳过
    const speaker = line.match(/^([^：:]{1,12})[：:]/);
    if (speaker) { prevDialogue = true; continue; }
    const isAction = /^[△▲（(]/.test(line);
    if (!isAction && prevDialogue) { continue; } // 对白续句
    prevDialogue = false;
    for (const [alias, name] of aliasToName) {
      if (!line.includes(alias)) continue;
      if (listedNames.has(alias) || listedNames.has(name)) continue;
      if (!found.some((x) => x.name === name)) found.push({ name, at: line });
    }
  }
  // 按原文出现顺序返回（Map 的插入顺序＝roleList 顺序不稳定 → 用位置重排）
  return found
    .map((x) => ({ name: x.name, at: String(text ?? "").indexOf(x.at) }))
    .sort((a, b) => a.at - b.at)
    .map((x) => x.name);
}

// ───────── 本段锚（按段调用的**唯一解析入口**）─────────
// 返回：
//   ok / error
//   seg（segments.json 的原始条目）/ segId
//   anchor（【本段锚】事实文本）/ slicedText（本段原文切片，编号与 startUnit/endUnit 同口径）
//   facts（= [anchor, 【本段原文（程序切片）】…]）/ units / unitTexts
export async function segmentAnchorFacts(jobId, segment) {
  const n = parseSegIndex(segment);
  if (!isSegIndex(n)) return { ok: false, error: `段号必须存在（如 12 / 12-1；收到「${segment}」）` };
  const segs = await readSegments(jobId);
  const seg = segs.find((s) => Number(s.index) === n);
  if (!seg) {
    const have = segs.map((s) => parseSegIndex(s.index)).filter((v) => isSegIndex(v)).sort((a, b) => a - b);
    return {
      ok: false,
      error: `segments.json 里没有第 ${segLabel(n)} 段（现有：${have.length ? have.map((x) => segLabel(x)).join("、") : "段表为空"}）——先确认段号，别自己换算`,
    };
  }
  const story = await readText(jobId, "story.txt");
  const units = story ? splitSentences(story) : [];
  const start = Number(seg.startUnit) || 1;
  const end = Number(seg.endUnit) || start;
  const slice = segmentSlice(units, start, end);
  const segId = norm(seg.segId);
  const characters = Array.isArray(seg.characters) ? seg.characters.map(norm).filter(Boolean) : [];
  // **标题/摘要只是索引，不是动作依据**（用户 2026-11-29：走到哪、做什么，剧本原文里都有，不用猜）。
  //   段边界在结构变更里改过且没给新摘要的（seg.metaStale，由 makeSeg 标记）→ 旧标题/摘要直接判不可信；
  //   其余情况照常展示，但材料里明确写清"以【本段原文】为准"。
  const metaStale = seg.metaStale === true;
  const titleText = metaStale ? "（段边界改过；旧标题不可信）" : (norm(seg.title) || "（无）");
  const summaryText = metaStale
    ? "（段边界改过；旧摘要不可信——剧情一律以【本段原文】为准）"
    : (norm(seg.summary) || "（无）");
  const anchor = [
    "【本段锚（程序按段号解析；段号/segId/原文句区间/场景/标题以这里为准，不许自己换算）】",
    `第 ${segLabel(n)} 段；segId=${segId || "（无）"}；原文第 ${start}–${end} 句；场景=${norm(seg.scene) || "（未标）"}；标题=${titleText}；`
      + `段模式=${norm(seg.mode) || "（分段未标）"}；目标时长=${Number(seg.estSeconds) || "（未标）"} 秒；`
      + `本段出场角色=${characters.length ? characters.join("、") : "（分段未标）"}；摘要=${summaryText}`,
    "【依据口径】标题/摘要只是**索引**；**本段演什么、在哪、谁在、走到哪，一律按下面【本段原文】的编号句子**——"
      + "摘要与原文冲突时以原文为准，不得把摘要里没有的动作/位置演出来。",
    ...(metaStale
      ? ["【注意】本段句区间在结构变更里改过：上面的标题/摘要是旧区间的（不可信），不得沿用旧标题/摘要里的动作或位置。"]
      : []),
  ].join("\n");
  const facts = [anchor];
  facts.push(slice.text
    ? `【本段原文（程序切片；编号＝分段的 startUnit/endUnit 口径）】\n${slice.text}`
    : "【本段原文（程序切片）】这一段没有可用的正文句（原文缺失或区间落在结构行上）——如实说缺，不要凭空编。");
  if (slice.dropped.length) {
    facts.push(`【已剔除的结构行（**不是本段剧情，不算在场、不进参考图**）】\n`
      + slice.dropped.map((d) => `第 ${d.n} 句（${d.kind === "cast" ? "下一场的人物行" : d.kind === "sceneHeader" ? "下一场的场次头" : d.kind === "separator" ? "场次分隔线" : "剧本头部信息"}）：${String(d.text).slice(0, 60)}`).join("\n"));
  }
  return { ok: true, seg, segId, anchor, slicedText: slice.text, facts, units, unitTexts: units };
}

// ───────── 材料单元（表里每个名字对应一个 async 单元）─────────
// 返回 { facts: [...], images: [...] }；缺材料时**如实说缺**，不推、不造。
const storyUnit = async (jobId) => {
  const text = norm(await readText(jobId, "story.txt"));
  if (!text) return { facts: ["【用户剧本】state 里没有 story.txt（用户剧本）——如实说缺，不要凭空编剧情。"] };
  return { facts: [`【用户剧本】\n${text}`] };
};
const nameListFact = (label, names, missingNote) => {
  if (!names.length) return `【${label}】${missingNote}`;
  return `【${label}（scene 字段请逐字用这些）】\n${names.join("、")}`;
};
const roleNamesUnit = async (jobId) => {
  const roles = await readTable(jobId, "roles.json", "characters");
  const names = roles.map((r) => norm(r?.name)).filter(Boolean);
  return { facts: [nameListFact("角色表名称清单", names, "角色表还没产出（roles.json 缺失或为空）——按原文写，并如实说明缺表。")] };
};
const sceneNamesUnit = async (jobId) => {
  const scenes = await readTable(jobId, "scenes.json", "scenes");
  const names = scenes.map((s) => norm(s?.name)).filter(Boolean);
  return { facts: [nameListFact("场景表名称清单", names, "场景表还没产出（scenes.json 缺失或为空）——按原文地点写清楚的地名。")] };
};
const storyStartUnit = async (jobId) => {
  const jobSet = await loadJobSettings(jobId).catch(() => ({ settings: { storyStartTime: "" } }));
  return { facts: [storyStartTimeFactText(jobSet.settings)] };
};
const tables3Unit = async (jobId) => {
  const [scenes, roles, props] = await Promise.all([
    readTable(jobId, "scenes.json", "scenes"),
    readTable(jobId, "roles.json", "characters"),
    readTable(jobId, "props.json", "props"),
  ]);
  return {
    facts: [
      "【场景表 / 角色表 / 道具表（程序原样附上；名字一律逐字取自这里）】\n"
        + `【场景表】\n${JSON.stringify(scenes, null, 2)}\n`
        + `【角色表】\n${JSON.stringify(roles, null, 2)}\n`
        + `【道具表】\n${JSON.stringify(props, null, 2)}`,
    ],
  };
};
const styleGuideUnit = async (jobId) => ({ facts: [await styleGuideFact(jobId)] });
const styleUnit = async (jobId) => ({ facts: [await styleFact(jobId)] });
const userRefsUnit = async (jobId) => {
  const { refs } = await listUserRefFacts(jobId).catch(() => ({ refs: [] }));
  return { facts: [userRefFactsText(refs)] };
};
const uploadedImagesUnit = async (jobId) => {
  const images = await listUploadedImages(jobId, 4).catch(() => []);
  if (!images.length) return { facts: [], images: [] };
  return {
    images,
    facts: [`【用户上传的原图（随本轮一起发给你看，共 ${images.length} 张）】\n${images.map((p) => `uploads/${String(p).split(/[\\/]/).pop()}`).join("\n")}`],
  };
};
const scriptUnit = async (jobId) => {
  const fact = await scriptFact(jobId);
  if (fact) return { facts: [fact] };
  return { facts: ["【全片定稿剧本 script.json】尚未产出——先跑 script，别拿零散原文猜剧情。"] };
};
const segmentListUnit = async (jobId) => {
  const segs = await readSegments(jobId);
  if (!segs.length) return { facts: ["【段列表】segments.json 还没产出。"] };
  return {
    facts: [`【段列表（程序按段表原样列出）】\n${segs.map((s) => `第 ${segLabel(s.index)} 段｜场景=${norm(s.scene)}｜模式=${norm(s.mode) || "（未标）"}｜标题=${norm(s.title)}｜摘要=${norm(s.summary)}｜原文第 ${s.startUnit}–${s.endUnit} 句｜${Number(s.estSeconds) || "?"} 秒`).join("\n")}`],
  };
};
const sceneTableBriefUnit = async (jobId) => {
  const scenes = await readTable(jobId, "scenes.json", "scenes");
  const brief = scenes.map((s) => ({
    name: norm(s.name), aliases: Array.isArray(s.aliases) ? s.aliases : [],
    space: norm(s.space), lighting: norm(s.lighting), visualAnchor: norm(s.visualAnchor),
  }));
  return { facts: [`【场景表（摘要：名字/别名/空间/光照/视觉锚点）】\n${JSON.stringify(brief, null, 2)}`] };
};

const UNITS = {
  castSheet: async (jobId, options) => ({ facts: [await castSheetFact(jobId, options.segmentCharacters)] }),
  story: storyUnit,
  roleNames: roleNamesUnit,
  sceneNames: sceneNamesUnit,
  storyStart: storyStartUnit,
  tables3: tables3Unit,
  styleGuide: styleGuideUnit,
  style: styleUnit,
  userRefs: userRefsUnit,
  uploadedImages: uploadedImagesUnit,
  script: scriptUnit,
  segmentList: segmentListUnit,
  sceneTableBrief: sceneTableBriefUnit,
};

// 「角色 → 材料清单」表（**唯一一份声明**；顺序就是交给 agent 的事实顺序）。
// 为什么是数组而不是一堆函数：每个角色要什么一目了然，加/减材料只改这一处。
export const SUBAGENT_MATERIALS = {
  // 剧本整理：原文 + 三张表的名称清单（不附全文，props 50KB+ 会顶穿上下文）+ 正文起始时间。
  script: ["castSheet", "story", "roleNames", "sceneNames", "storyStart"],
  // 视觉圣经：风格指导（用户权威）→ 角色表 → 原文 → 三张表全文。
  style: ["styleGuide", "castSheet", "story", "tables3"],
  roles: ["styleGuide", "castSheet", "storyStart", "story", "style", "userRefs", "uploadedImages"],
  scenes: ["styleGuide", "storyStart", "story", "style", "userRefs", "uploadedImages"],
  props: ["styleGuide", "storyStart", "story", "style", "userRefs", "uploadedImages"],
  // 声线：角色表（性别呈现/年龄段只能从这来）+ 三张表 + 剧本。
  sound: ["castSheet", "tables3", "script"],
  // 台词归属：角色表 + 原文 + 三张表 + 剧本（剧本为权威）。
  dialogue: ["castSheet", "story", "tables3", "script"],
  // 转场：原文 + 段列表 + 场景表摘要（换场清单由程序按 options.boundaries 另附）。
  transitions: ["story", "segmentList", "sceneTableBrief"],
};

// ───────── 分段（segment 角色）的专用装配 ─────────
// 事实顺序（被 verify_v099 锁住）：编号句子 → 容量约束 → 分段规模参考 → 场景清单 → 角色清单。
function capacityFact(durationSeconds, targetSeconds) {
  const dur = Number(durationSeconds) > 0 ? Math.round(Number(durationSeconds)) : 15;
  const b = dialogueBudget(dur);
  return `【容量约束】单段视频时长 = ${dur} 秒（一段＝一段视频）；**H3 硬规格：4~15 秒、必须是整数**——`
    + `estSeconds 请给 4~${Math.min(dur, 15)} 的整数（贴近 ${dur}），台词/动作装不下就**往下切**，**不要写 >15**。`
    + `**每段时长可以各不相同**（按这段实际能演多久定，不必都凑成同一个数）。`
    + `**每段台词必须装进对应容量：软目标 ${b.soft} 字 / 硬标准 ${b.hard} 字（按 ${dur} 秒，随本段时长线性缩放）——`
    + `超过硬标准就必须继续往下切，别把超容量的段留给下游拆。**`
    + (targetSeconds > 0 ? `全片目标时长 ${targetSeconds} 秒（原文自己写的，估算结果要落在它的 ±20% 内）。` : "");
}

function scaleFact(units, durationSeconds, targetSeconds) {
  const dur = Number(durationSeconds) > 0 ? Math.round(Number(durationSeconds)) : 15;
  const chars = (Array.isArray(units) ? units : []).reduce((n, t) => n + countSpokenChars(t), 0);
  const estSeconds = Math.round(chars / 6);
  const basis = targetSeconds > 0 ? targetSeconds : estSeconds;
  const estSegments = basis > 0 ? Math.max(1, Math.round(basis / dur)) : 0;
  return `【分段规模参考（程序按原文结构估；只是锚，不是硬指标）】原文约 ${chars} 字，按每秒 6 字估约 ${estSeconds} 秒`
    + `${targetSeconds > 0 ? `；原文写了目标时长 ${targetSeconds} 秒（以它为准）` : ""}`
    + `；按每段 ${dur} 秒 ≈ ${estSegments || "?"} 段。切段时按"这一段真的能演多久"定，不要为了凑段数硬拆或硬合。`;
}

async function buildSegmentMaterials(jobId, ctx) {
  const story = norm(await readText(jobId, "story.txt"));
  if (!story) {
    return {
      facts: ["【编号句子】state 里没有 story.txt（用户剧本）——如实说缺，不要凭空编剧情。"],
      images: [], unitsTotal: 0, unitTexts: [],
    };
  }
  const units = splitSentences(story);
  const duration = Number(ctx?.settings?.generation?.defaultDuration) || 15;
  const targetSeconds = parseTargetSeconds(story);
  const facts = [
    `【编号句子（用户剧本；共 ${units.length} 句；startUnit/endUnit 必须落在这些编号上）】\n${units.map((t, i) => `${i + 1}. ${t}`).join("\n")}`,
    capacityFact(duration, targetSeconds),
    scaleFact(units, duration, targetSeconds),
  ];
  const [sceneNames, roleNames] = await Promise.all([sceneNamesUnit(jobId), roleNamesUnit(jobId)]);
  facts.push(...sceneNames.facts, ...roleNames.facts);
  return { facts, images: [], unitsTotal: units.length, unitTexts: units };
}

// 换场清单（transitions 专用；由程序按 boundaries 结构原样列出，模型只按 index 回答）。
function boundariesFact(boundaries) {
  const list = Array.isArray(boundaries) ? boundaries : [];
  if (!list.length) return "";
  return "【换场清单（含图产出状态）】\n" + list.map((b) => `第 ${b.index} 处：从场景「${b.fromScene || "（未标）"}」（第 ${segLabel(b.fromSegment)} 段）`
    + `→ 到场景「${b.toScene || "（未标）"}」（第 ${segLabel(b.toSegment)} 段）；同一大场景内延续：${b.sameScene ? "是" : "否"}；连续空间：${b.continuous ? "是" : "否"}`
    + `\n  · 上一段摘要：${b.fromSummary || "（无）"}`
    + `\n  · 下一段摘要：${b.toSummary || "（无）"}`).join("\n");
}

// ───────── 对外唯一入口 ─────────
// 返回 { facts, images, unitsTotal, unitTexts }：
//   · facts 里可以混字符串与 {text,path}（style/script 事实带路径，供预算降级）；
//   · images 是随本轮请求发的原图绝对路径（多模态）；
//   · unitsTotal/unitTexts 只在 role=segment 时有值（结构校验要用）。
export async function buildSubAgentMaterials(role, ctx, { scope = "", segment = null, boundaries = null } = {}) {
  const jobId = ctx?.jobId;
  if (!jobId) return { facts: [], images: [], unitsTotal: null, unitTexts: null };
  if (String(role) === "segment") return buildSegmentMaterials(jobId, ctx);

  const unitNames = SUBAGENT_MATERIALS[String(role)] || [];
  const facts = [];
  const images = [];
  // 按段发起的调用：**本段锚放最先**（子 agent 不必自己去认段号）。
  let anchor = null;
  const segNo = parseSegIndex(segment);
  if (isSegIndex(segNo)) {
    anchor = await segmentAnchorFacts(jobId, segNo);
    if (anchor.ok) facts.push(...anchor.facts);
  }
  const options = {
    scope: String(scope || ""),
    segmentCharacters: anchor?.ok && Array.isArray(anchor.seg?.characters)
      ? anchor.seg.characters.map(norm).filter(Boolean)
      : null,
  };
  for (const name of unitNames) {
    const unit = UNITS[name];
    if (!unit) continue;
    const out = await unit(jobId, options).catch(() => ({ facts: [] }));
    if (Array.isArray(out?.facts)) facts.push(...out.facts.filter((f) => f != null && f !== ""));
    if (Array.isArray(out?.images)) images.push(...out.images);
  }
  if (String(role) === "transitions") {
    const extra = boundariesFact(boundaries);
    if (extra) facts.push(extra);
  }
  return { facts, images, unitsTotal: null, unitTexts: null };
}
