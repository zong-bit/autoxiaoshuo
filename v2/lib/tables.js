// 参考图表口径（**唯一一份**）：ref type → 落在哪个 state 文件、数组字段名。
// enrich（按 name 解析参考图）与 media（按 name 找图出片）共用这一份，避免多处各写一套漂了。
// transition：换场转场图（一个"换场衔接"的静帧参考图），由 transitions 子 agent 设计、call_media 出图，
//   条目落在 transitions.json（按 name＝「A→B」解析），可被某段 refs.json 当作过渡参考图引用。
import { parseSegIndex, isSegIndex } from "./paths.js";

export const TABLES = {
  character: { file: "roles.json", key: "characters" },
  scene: { file: "scenes.json", key: "scenes" },
  prop: { file: "props.json", key: "props" },
  transition: { file: "transitions.json", key: "transitions" },
  // 位置关系图：**场景表的附加图**（同一条目、换一个 `imageKey`），**不是独立表**——
  // 它承载"这个空间里谁在哪、机位在哪一侧"的空间事实（用户 2026-10-09：环境图可省，用位置关系图代替）。
  // 因此它跟着场景一起复用、一起改名，天然不会与场景表漂移。
  layout: { file: "scenes.json", key: "scenes", imageKey: "layout" },
  // 插入画面（回忆/闪回/屏幕/照片）：**用场景表里的另一条场景图**当本段某个镜头的一闪而过，
  //   不占本段主场景位。2026-11-01 实障：第 3 段原文有闪回（轮椅/小屋/书页），
  //   选图口径只有"本段场景（单数）"→ 用户给的「温暖小屋」图永远进不了图单，正文只剩文字。
  //   做成 scenes 表的别名（同 `layout` 的先例），enrich/media/qc/state 的 `TABLES[type]` 读端自动兼容。
  insert: { file: "scenes.json", key: "scenes" },
};

// 参考图 type 闭集（与 TABLES 同源）
export const REF_TYPES = Object.keys(TABLES);

// 「用户提供的文件图」的**唯一判据**（`type:"file"` + `source:"user"` + `uploads/…`）——
// 第 1 段里它就是**用户给的开场锚（本章起始帧 / 上一章尾帧）**。两处读端共用这一份，别再各写一套：
//   · `mediaEdit.openingAnchorState`（出片前置 / 拒合成开场锚）
//   · `enrich`（用户已给开场锚 → 不产出 frame.json）
export function isUserUploadRef(ref) {
  return String(ref?.type || "").trim() === "file"
    && String(ref?.source || "").trim() === "user"
    && /^uploads\//i.test(String(ref?.file || "").trim());
}

// 取"这条目在该 type 下对应的那张图"（**唯一口径**）：普通类型＝`image`；位置关系图＝`layout`。
// 三处读端（enrich.resolveRefs / media.resolveRefImages / state.segmentStatus）都用它，避免各写一套。
export function tableImage(entry, table) {
  if (!entry || !table) return null;
  return entry[table.imageKey || "image"] || null;
}

// `image.file` 只允许**一个**相对路径（下游按它取图）。模型有时把多张图拼成一个字符串
//   （"uploads/a.png | uploads/b.png" 或 "a、b" / 换行），这个路径不存在 → 下游当成"没图/读不到"，
//   一直用旧图（真事故 job-39d6bf：场景图被拼成两个路径，预演/建模都读不到）。
// 结构修法（纯路径处理、不猜用途）：拆开 → 第一个作 `file`，其余挪进 `image.extraFiles`（保留，不丢图）。
const IMAGE_PATH_SPLIT = /\s*[|｜、,，;；\n]+\s*/;
const IMAGE_PATH_LIKE = /^(uploads|images|scenes|transitions)\//i;
export function normalizeImagePaths(entry) {
  const image = entry && typeof entry === "object" ? entry.image : null;
  if (!image || typeof image !== "object") return false;
  const raw = String(image.file ?? "").trim();
  if (!raw) return false;
  const parts = raw.split(IMAGE_PATH_SPLIT).map((s) => s.trim()).filter((s) => IMAGE_PATH_LIKE.test(s));
  if (parts.length <= 1) return false;
  image.file = parts[0];
  const extras = Array.isArray(image.extraFiles) ? image.extraFiles : [];
  const known = new Set(extras.map((x) => String(x?.file ?? "").trim()));
  for (const p of parts.slice(1)) {
    if (known.has(p)) continue;
    extras.push({ file: p, usage: "同一场景的补充参考图（原写入时与主图拼在同一字段）" });
    known.add(p);
  }
  image.extraFiles = extras;
  return true;
}

// ───────────── 段参考图清单 refs.json 的**唯一形状口径**（纯函数，无依赖）─────────────
// 历史上磁盘上并存两种形状（真实任务 job-f95990 实证）：
//   ① 裸数组 [...]            —— 总控 agent 用 write_file 手写产物时自造的形状；
//   ② 规范对象 { segment, scene, refs:[...], missing, notes, issues, continuity } —— 程序写端（enrich/重排）产出。
// 读端**一律**走 refsListOf（兼容两种形状）；形状异常（既非数组也无 refs 数组）由 refsShapeIssue 如实报出，
// **不许静默当空**。写端**一律**走 canonicalRefsPayload（唯一一份形状），保证磁盘上只有一种形状。

// 取 refs 数组（兼容两种形状）；认不出＝空数组（调用方须先用 refsShapeIssue 记日志，别静默）。
export function refsListOf(data) {
  if (Array.isArray(data)) return data;
  if (data && typeof data === "object" && Array.isArray(data.refs)) return data.refs;
  return [];
}

// 形状诊断：'' ＝正常（裸数组或规范对象都算"可读"）；其它＝异常描述（供调用方如实记日志）。
export function refsShapeIssue(data) {
  if (Array.isArray(data)) return "";
  if (data && typeof data === "object" && Array.isArray(data.refs)) return "";
  if (data === null || data === undefined) return "refs.json 内容为空（既不是数组也不是对象）";
  if (typeof data === "object") return `refs.json 形状异常：既不是数组，也没有 refs 数组（现有键：${Object.keys(data).join("、") || "无"}）`;
  return `refs.json 形状异常：顶层是 ${typeof data}，既不是数组也不是对象`;
}

// 规范 refs.json 载荷（**写端唯一形状**）：enrich.js / segmentRestructure.js / 子 agent 手写 refs.json 的规范化都走这里。
export function canonicalRefsPayload(segmentIndex, fields = {}) {
  const n = parseSegIndex(segmentIndex);
  return {
    segment: isSegIndex(n) ? n : null,
    scene: String(fields.scene ?? ""),
    refs: Array.isArray(fields.refs) ? fields.refs : [],
    missing: Array.isArray(fields.missing) ? fields.missing : [],
    notes: String(fields.notes ?? ""),
    issues: Array.isArray(fields.issues) ? fields.issues : [],
    continuity: fields.continuity ?? null,
  };
}

// 从一段路径里认出"是不是某段的 refs.json"并取出段号（供 write_file 落地前规范化用）。
// 匹配形如 segments/<n>/refs.json（分隔符 / 或 \ 皆可，前后可带目录）。
export function refsPathSegmentIndex(rel) {
  const m = String(rel || "").replace(/\\/g, "/").match(/(?:^|\/)segments\/(\d+)\/refs\.json$/i);
  return m ? Number(m[1]) : 0;
}

// 把一段"agent 手写的 refs.json 文本"规范化成规范对象形状。
// 返回 { text, changed, reason }：能认出的（裸数组 / 规范对象）→ 规范化；认不出（非 JSON / 无 refs 的对象）→ 原样返回、changed=false 并给出 reason。
export function normalizeRefsFileText(text, segmentIndex) {
  let data;
  try { data = JSON.parse(String(text ?? "")); } catch { return { text, changed: false, reason: "内容不是合法 JSON，未规范化" }; }
  const issue = refsShapeIssue(data);
  if (Array.isArray(data)) {
    return { text: `${JSON.stringify(canonicalRefsPayload(segmentIndex, { refs: data }), null, 2)}\n`, changed: true, reason: "裸数组 → 规范对象（refs 内容逐条保留）" };
  }
  if (!issue) {
    // 已是规范对象：字段按口径补齐（不改 refs 内容），只有真变了才算 changed。
    const norm = canonicalRefsPayload(segmentIndex, data);
    const normText = `${JSON.stringify(norm, null, 2)}\n`;
    return { text: normText, changed: normText.trim() !== String(text ?? "").trim(), reason: "规范对象 → 字段补齐" };
  }
  return { text, changed: false, reason: `无法规范化：${issue}` };
}
