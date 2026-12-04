// 「script.json 里的名字是否来自原文/三张表」的**结构比对**（唯一一份实现）。
//
// 为什么需要它（P0 兜底）：剧本子 agent 曾凭空编出原文没有的题材/人物/地点（真实任务 job-50f94b：
// 第一版写成「林间空地/古装武侠/沈清辞/长剑/丹药」，而原文是雾港赛博雨夜——见 ARCHITECTURE 第 20 节）。
// 提示词硬规则是第一道闸；这里加**可核**的第二道：剧本里的说话人/地点，**必须能在原文里出现，
// 或**在**三张表的名字/别名里逐字找到。找不到 → 如实判「需修正或升级」（引原文为凭）。
//
// 铁律：**只做结构比对**（名字是不是子串 / 是不是表里名字），**不判内容、不用任何题材词表**。
import { readState, readTextState } from "./state.js";

const TABLES = [
  { file: "roles.json", key: "characters" },
  { file: "scenes.json", key: "scenes" },
  { file: "props.json", key: "props" },
];

// 收集"已知名字"：三张表的 name + aliases（逐字，去空）。
export async function knownNames(jobId) {
  const names = new Set();
  for (const table of TABLES) {
    const res = await readState(jobId, table.file);
    const list = res.ok && Array.isArray(res.data?.[table.key]) ? res.data[table.key] : [];
    for (const item of list) {
      const name = String(item?.name ?? "").trim();
      if (name) names.add(name);
      for (const alias of Array.isArray(item?.aliases) ? item.aliases : []) {
        const a = String(alias ?? "").trim();
        if (a) names.add(a);
      }
    }
  }
  return names;
}

// 从 script.json（{scenes:[{location, beats:[{kind:"dialogue", speaker}...]}]}）提取**待核名字**（只做结构抽取）。
export function scriptNames(scriptData) {
  const scenes = Array.isArray(scriptData?.scenes) ? scriptData.scenes : [];
  const speakers = new Set();
  const locations = new Set();
  for (const scene of scenes) {
    const loc = String(scene?.location ?? "").trim();
    if (loc) locations.add(loc);
    for (const beat of Array.isArray(scene?.beats) ? scene.beats : []) {
      if (String(beat?.kind || "").trim() !== "dialogue") continue;
      const sp = String(beat?.speaker ?? "").trim();
      if (sp) speakers.add(sp);
    }
  }
  return { speakers: [...speakers], locations: [...locations] };
}

// 唯一入口：返回 { ok, violations:[{kind,name,reason}], checked, evidence }。
// 判据（纯结构）：某名字 ∈ 原文子串，或 ∈ 三张表名字/别名；两者都不满足 → violation。
export async function checkScriptGrounding(jobId, scriptData) {
  const story = await readTextState(jobId, "story.txt");
  const storyText = story.ok ? story.text : "";
  const names = await knownNames(jobId);
  const { speakers, locations } = scriptNames(scriptData);
  const violations = [];
  const check = (kind, list) => {
    for (const name of list) {
      const inStory = storyText.includes(name);
      const inTables = names.has(name);
      if (!inStory && !inTables) {
        violations.push({ kind, name, reason: "既不在原文中出现、也不在三张表的名字/别名里" });
      }
    }
  };
  check("speaker", speakers);
  check("location", locations);
  return {
    ok: violations.length === 0,
    checked: { speakers: speakers.length, locations: locations.length, tableNames: names.size, storyChars: storyText.length },
    violations,
    // 引原文为凭：原文缺失也如实标出（不是"通过"，而是"无法比对"）
    evidence: {
      storyFile: "story.txt",
      storyAvailable: Boolean(storyText.trim()),
      storyChars: storyText.length,
      storyHead: storyText.trim().slice(0, 60),
      tableNameCount: names.size,
    },
  };
}

// ───────── 场次头保真（**结构比对**，2026-10-22 事故 job-0d54a2）─────────
// 事故：用户原文的场次头是 `1-2 十七号楼门口 <晨> <内>`，而 script.json（结构映射 agent）把第 2 场写成
//   「十七号楼走廊」、把第 1 场的「夜」写成「清晨」——地点被自建、时间被改。
//   旧的名字核对只看"这个名字在原文里出现过没有"：正文里有"看向走廊"，于是「十七号楼走廊」验过了。
// 口径：原文里**有场次头**（`N-M 地点 <时> <内外>`）时，剧本的每一场必须与对应场次头**逐字一致**
//   （地点逐字、昼夜/内外取自头部）——这是抄写，不是创作；不一致＝结构错误，拒绝落盘。
//   原文没有场次头（纯小说）→ 不做此项（返回 { applicable:false }）。
const SCENE_HEADER_LINE = /^(\d+)\s*[-–—]\s*(\d+)\s+(.+?)\s*<([^>]+)>\s*<([^>]+)>\s*$/u;

export function parseStorySceneHeaders(storyText) {
  const out = [];
  for (const raw of String(storyText ?? "").replace(/\r\n?/g, "\n").split("\n")) {
    const line = raw.trim();
    const m = line.match(SCENE_HEADER_LINE);
    if (!m) continue;
    out.push({ no: `${m[1]}-${m[2]}`, location: String(m[3]).trim(), timeOfDay: String(m[4]).trim(), intExt: String(m[5]).trim(), line });
  }
  return out;
}

// 返回 { applicable, ok, violations:[{index, field, expected, got}] }。
// 两种口径（都不判内容，只抄写核对）：
//   · 场次数量一致 → **逐场按顺序**比对（地点逐字、昼夜/内外取自头部）；
//   · 数量不一致（script 是**按场次分批**产出、按场次名合并的）→ 不比数量：每一场必须能对上**原文某一条**场次头，
//     且同一条头不能被两场重复用。地点自建 / 时间改写的照样会被抓出来。
export function checkSceneHeaders(storyText, scriptData) {
  const headers = parseStorySceneHeaders(storyText);
  const scenes = Array.isArray(scriptData?.scenes) ? scriptData.scenes : [];
  if (!headers.length || !scenes.length) return { applicable: false, ok: true, violations: [], headers: headers.length, scenes: scenes.length };
  const violations = [];
  const same = (a, b) => String(a ?? "").trim() === String(b ?? "").trim();
  const timeOk = (v, h) => { const t = String(v ?? "").trim(); return !t || t.includes(h.timeOfDay) || h.timeOfDay.includes(t); };
  const extOk = (v, h) => { const e = String(v ?? "").trim(); return !e || e.includes(h.intExt) || h.intExt.includes(e); };
  if (headers.length === scenes.length) {
    scenes.forEach((scene, i) => {
      const h = headers[i];
      if (!same(scene?.location, h.location)) {
        violations.push({ index: i + 1, field: "location", expected: h.location, got: String(scene?.location ?? "") });
      }
      if (!timeOk(scene?.timeOfDay, h)) {
        violations.push({ index: i + 1, field: "timeOfDay", expected: h.timeOfDay, got: String(scene?.timeOfDay ?? "") });
      }
      if (!extOk(scene?.intExt, h)) {
        violations.push({ index: i + 1, field: "intExt", expected: h.intExt, got: String(scene?.intExt ?? "") });
      }
    });
    return { applicable: true, ok: violations.length === 0, violations, headers: headers.length, scenes: scenes.length, mode: "ordered" };
  }
  const used = new Set();
  scenes.forEach((scene, i) => {
    const loc = String(scene?.location ?? "").trim();
    // 同一地点可能有多条场次头（例：1-1 门口/夜/外、1-2 门口/晨/内）——先找"地点+昼夜+内外"全对上的那条，
    //   找不到再退回"地点相同"的那条并把昼夜/内外差异如实报出来（不能因为地点重名就误判）。
    const cands = headers.map((h, k) => k).filter((k) => !used.has(k) && same(loc, headers[k].location));
    const full = cands.find((k) => timeOk(scene?.timeOfDay, headers[k]) && extOk(scene?.intExt, headers[k]));
    const hit = full !== undefined ? full : cands[0];
    if (hit === undefined) {
      violations.push({
        index: i + 1, field: "location", got: loc,
        expected: headers.map((h) => h.location).join(" / "),
      });
      return;
    }
    used.add(hit);
    const h = headers[hit];
    if (!timeOk(scene?.timeOfDay, h)) violations.push({ index: i + 1, field: "timeOfDay", expected: h.timeOfDay, got: String(scene?.timeOfDay ?? "") });
    if (!extOk(scene?.intExt, h)) violations.push({ index: i + 1, field: "intExt", expected: h.intExt, got: String(scene?.intExt ?? "") });
  });
  return { applicable: true, ok: violations.length === 0, violations, headers: headers.length, scenes: scenes.length, mode: "batched" };
}

