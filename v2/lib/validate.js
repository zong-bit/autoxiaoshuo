// 结构校验（程序只判结构，唯一一份实现）：
//   只查「字段在不在、类型对不对、编号连不连续、区间覆不覆盖、estSeconds 是否离谱」；
//   **绝不判内容**（谁是角色、这句该不该切、画面像不像 —— 全不在这里）。
// 返回 { ok, issues:[{at, field, error}] }，只作**提示**；是否拦截由调用方（工具层）决定。
import { classifyUnits, lastContentUnit, structureRangeIssues } from "./unitStructure.js";
import { parseSegIndex, isSegIndex } from "./paths.js";

const KEY = { roles: "characters", scenes: "scenes", props: "props", segment: "segments" };
const EST_MIN = 4;
const EST_MAX = 15;
const KINDS = ["prop", "dressing", "worn"];
const ANCHORS = ["recurring", "oneOff"];
// 段模式闭集（**唯一一份**：enrich 按它挂"武戏/纯环境"专项技能，见 lib/skills.js）。
// 校验只做"给了就必须合法"——旧任务/旧夹具没有 mode 不报错（向后兼容）；缺失时条件技能不挂载，
// enrich 会如实写"（分段未标）"进当轮事实，不假装挂载。
export const SEGMENT_MODES = ["文戏", "武戏", "环境"];

const isStr = (v) => typeof v === "string";
const nonEmpty = (v) => typeof v === "string" && v.trim().length > 0;
const isBool = (v) => typeof v === "boolean";
const isInt = (v) => Number.isInteger(v);
const isArr = (v) => Array.isArray(v);

function checkImage(item, at, issues) {
  const image = item?.image;
  if (!image || typeof image !== "object") {
    issues.push({ at, field: "image", error: "缺少 image 对象（这张参考图的说明）" });
    return;
  }
  for (const key of ["id", "kind", "usage", "prompt"]) {
    if (!isStr(image[key])) issues.push({ at, field: `image.${key}`, error: "必须是字符串" });
  }
  if (!nonEmpty(image.usage)) issues.push({ at, field: "image.usage", error: "必须写清这张参考图用来干什么" });
}

function checkName(item, at, issues) {
  if (!nonEmpty(item.name)) issues.push({ at, field: "name", error: "名字不能为空" });
  if (!isArr(item.aliases)) issues.push({ at, field: "aliases", error: "必须是数组" });
}

const FIELDS = {
  characters: (item, at, issues) => {
    checkName(item, at, issues);
    if (!nonEmpty(item.appearanceAnchor)) issues.push({ at, field: "appearanceAnchor", error: "外貌锚点不能为空" });
    if (!isStr(item.wardrobe)) issues.push({ at, field: "wardrobe", error: "必须是字符串" });
    if (!isStr(item.build)) issues.push({ at, field: "build", error: "必须是字符串" });
    if (!isStr(item.age)) issues.push({ at, field: "age", error: "必须是字符串（没有就空串）" });
    if (!isStr(item.height)) issues.push({ at, field: "height", error: "必须是字符串（没有就空串）" });
    if (!isBool(item.voiceOnly)) issues.push({ at, field: "voiceOnly", error: "必须是布尔值" });
    checkImage(item, at, issues);
  },
  scenes: (item, at, issues) => {
    checkName(item, at, issues);
    for (const field of ["space", "lighting", "palette", "materials", "visualAnchor"]) {
      if (!nonEmpty(item[field])) issues.push({ at, field, error: "不能为空" });
    }
    checkImage(item, at, issues);
  },
  props: (item, at, issues) => {
    checkName(item, at, issues);
    if (!KINDS.includes(item.kind)) issues.push({ at, field: "kind", error: `必须是 ${KINDS.join("/")}` });
    if (!ANCHORS.includes(item.anchor)) issues.push({ at, field: "anchor", error: `必须是 ${ANCHORS.join("/")}` });
    if (!isBool(item.interactive)) issues.push({ at, field: "interactive", error: "必须是布尔值" });
    if (!isArr(item.states)) issues.push({ at, field: "states", error: "必须是数组" });
    if (!isStr(item.scene)) issues.push({ at, field: "scene", error: "必须是字符串（非 dressing 填空串）" });
    if (!isStr(item.owner)) issues.push({ at, field: "owner", error: "必须是字符串（非 worn 填空串）" });
    if (!isStr(item.appearanceAnchor)) issues.push({ at, field: "appearanceAnchor", error: "必须是字符串" });
    if (item.kind === "worn" && !nonEmpty(item.owner)) issues.push({ at, field: "owner", error: "worn（穿戴在角色身上）必须写 owner＝属于哪个角色" });
    if (item.kind === "prop" && !nonEmpty(item.appearanceAnchor)) issues.push({ at, field: "appearanceAnchor", error: "prop 必须写外观锚点" });
    checkImage(item, at, issues);
  },
  segments: (item, at, issues) => {
    // 段号可以是整数，也可以是拆段后的子编号（12-1 / 12.1）——两者都是合法段号。
    if (!isSegIndex(item.index)) issues.push({ at, field: "index", error: "必须是 ≥1 的段号（整数，或拆段的 12-1 形式）" });
    if (!isInt(item.startUnit) || item.startUnit < 1) issues.push({ at, field: "startUnit", error: "必须是 ≥1 的整数（句子编号）" });
    if (!isInt(item.endUnit) || item.endUnit < 1) issues.push({ at, field: "endUnit", error: "必须是 ≥1 的整数（句子编号）" });
    if (isInt(item.startUnit) && isInt(item.endUnit) && item.startUnit > item.endUnit) issues.push({ at, field: "startUnit/endUnit", error: "startUnit 不能大于 endUnit" });
    if (!nonEmpty(item.scene)) issues.push({ at, field: "scene", error: "场景名不能为空", hard: true });
    if (!nonEmpty(item.title)) issues.push({ at, field: "title", error: "标题不能为空" });
    if (!nonEmpty(item.summary)) issues.push({ at, field: "summary", error: "摘要不能为空" });
    if (typeof item.estSeconds !== "number" || !Number.isFinite(item.estSeconds)) issues.push({ at, field: "estSeconds", error: "必须是数字" });
    if (item.mode !== undefined && item.mode !== null && !SEGMENT_MODES.includes(String(item.mode).trim())) {
      issues.push({ at, field: "mode", error: `必须是 ${SEGMENT_MODES.join("/")} 之一（实际「${item.mode}」）` });
    }
  },
};

// index 连续 + 区间不重叠不漏 + estSeconds 合理范围 + 场景名必须是剧本场次之一
// units（可选）＝原文单元文本：有它才能判"区间有没有吃进结构行（场次分隔/场次头/人物行）"。
// allowedScenes（可选）＝script.json 里逐字照抄原文场次头的地点清单：有它才能判"有没有自建地点"。
function checkSegmentSeries(list, unitsTotal, issues, units = null, allowedScenes = null) {
  const indices = list.map((s) => parseSegIndex(s?.index)).filter((v) => isSegIndex(v));
  if (indices.length !== list.length) return; // 类型问题已逐条报过
  // 拆段编号口径（用户 2026-11-26）：`12-1`/`12-2` 是第 12 段的子段——连续性按**整数部分**判（1..K 不缺号），
  //   同一整数部分下的子段按数值递增。这样 11 → 12-1 → 12-2 → 13 是连续的，不会误报"不连续"。
  const sortedIdx = [...indices].sort((a, b) => a - b);
  const bases = [...new Set(sortedIdx.map((n) => Math.floor(n + 1e-9)))];
  if (bases[0] !== 1) issues.push({ at: "segments", field: "index", error: "index 必须从 1 开始" });
  for (let i = 1; i < bases.length; i += 1) {
    if (bases[i] !== bases[i - 1] + 1) {
      issues.push({ at: "segments", field: "index", error: `index 不连续：第 ${bases[i - 1]} 段之后出现 ${bases[i]}` });
      break;
    }
  }
  for (let i = 1; i < sortedIdx.length; i += 1) {
    if (sortedIdx[i] <= sortedIdx[i - 1]) {
      issues.push({ at: "segments", field: "index", error: `index 重复/乱序：${sortedIdx[i - 1]} 与 ${sortedIdx[i]}（拆段子号必须递增）` });
      break;
    }
  }
  const spans = list.map((s) => ({ start: s?.startUnit, end: s?.endUnit })).filter((s) => isInt(s.start) && isInt(s.end));
  if (spans.length === list.length) {
    const ordered = [...spans].sort((a, b) => a.start - b.start);
    // 段与段之间落下的单元：**只有结构行**（场次分隔/场次头/人物行）才算正常空隙——分段应止于本场最后一句正文，
    //   下一场从它的第一句正文开始，中间那几行结构标记不属于任何一段。落到正文才是真的漏句。
    const kinds = Array.isArray(units) ? classifyUnits(units) : null;
    const gapIsStructureOnly = (from, to) => {
      if (!kinds) return false;
      for (let n = from; n <= to; n += 1) {
        if ((kinds[n - 1] || "body") === "body") return false;
      }
      return true;
    };
    // 第一段允许从第 1 句之后开始（2026-10-18）：原文开头的角色表/设定章节不是剧情，不进画面；
    //   跳过**前导**设定区不算漏句。这里只校验"一旦开始就必须连续、不重叠、末段到 N"。
    for (let i = 1; i < ordered.length; i += 1) {
      const prevEnd = ordered[i - 1].end;
      const curStart = ordered[i].start;
      if (curStart === prevEnd + 1) continue;
      if (curStart > prevEnd + 1 && gapIsStructureOnly(prevEnd + 1, curStart - 1)) continue;
      issues.push({ at: "segments", field: "区间", error: `重叠或漏句：上一段结束于第 ${prevEnd} 句，本段却从第 ${curStart} 句开始` });
    }
    const last = ordered[ordered.length - 1].end;
    // 末尾常跟分隔线/下一集头这类**结构行**（不是剧情）：末段覆盖到"最后一句正文"就算齐，
    // 不能逼着最后一段把结构行也圈进去（那正是 job-0d54a2 的污染来源）。
    const lastContent = Array.isArray(units) ? lastContentUnit(units) : null;
    if (unitsTotal != null && last !== unitsTotal && !(lastContent && last === lastContent)) {
      issues.push({ at: "segments", field: "endUnit", error: `最后一段应覆盖到第 ${unitsTotal} 句（实际 ${last}${lastContent ? `；最后一句正文是第 ${lastContent} 句` : ""}）` });
    }
  }
  // 区间吃进结构行 → 硬提示（结构行是场次标记，不是本段剧情；带着它会把下一场的人物带进本段）。
  if (Array.isArray(units) && units.length) {
    issues.push(...structureRangeIssues(list, units));
  }
  list.forEach((s, i) => {
    const v = s?.estSeconds;
    if (typeof v === "number" && (v < EST_MIN || v > EST_MAX)) {
      issues.push({ at: `segments[${i}]`, field: "estSeconds", error: `超出合理范围 ${EST_MIN}–${EST_MAX} 秒（实际 ${v}）` });
    }
  });
  // 场景名必须逐字取自剧本（script.json 的地点＝用户原文场次头）——不许自建地点。
  //   事故 job-0d54a2：第 2 场原文是「十七号楼门口」，分段的 3~7 段却写成「十七号楼走廊」，
  //   下游场景表/预演/提示词全跟着造了一个不存在的地点，用户怎么改都改不回来。
  const allowed = Array.isArray(allowedScenes) ? [...new Set(allowedScenes.map((x) => String(x ?? "").trim()).filter(Boolean))] : [];
  if (allowed.length) {
    list.forEach((s, i) => {
      const got = String(s?.scene ?? "").trim();
      if (got && !allowed.includes(got)) {
        issues.push({
          at: `segments[${i}]`, field: "scene", hard: true,
          error: `场景「${got}」不在剧本场次清单里（${allowed.join("、")}）——段场景名必须逐字取自剧本（那是用户原文的场次头），不许自建地点或换名`,
        });
      }
    });
  }
}

export function validateStructure(role, parsed, { unitsTotal = null, units = null, allowedScenes = null } = {}) {
  const key = KEY[role];
  if (!key) return { ok: true, issues: [], hardIssues: [], note: `未知子 agent（${role}），无结构校验` };
  const list = parsed?.[key];
  if (!isArr(list)) return { ok: false, issues: [{ at: key, field: key, error: "必须是数组" }], hardIssues: [], count: 0 };
  const issues = [];
  list.forEach((item, index) => {
    const at = `${key}[${index}]`;
    if (!item || typeof item !== "object") {
      issues.push({ at, field: "(item)", error: "必须是对象" });
      return;
    }
    FIELDS[key](item, at, issues);
  });
  if (key === "segments") checkSegmentSeries(list, unitsTotal, issues, units, allowedScenes);
  // 硬判据（hard:true）＝**判需修正或升级**的项（如段缺 scene）：调用方据此升级给总控，不静默放过。
  const hardIssues = issues.filter((i) => i?.hard === true);
  return { ok: issues.length === 0, issues, hardIssues, count: list.length, unitsTotal };
}
