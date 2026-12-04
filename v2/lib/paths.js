// 目录布局（**唯一一份口径**，与 ARCHITECTURE.md 第 2 节逐条对应）。
// v2 自包含：所有运行数据只进 v2/data/，绝不碰旧仓库的 data/（除了只读 settings.json）。
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";

const LIB_DIR = path.dirname(fileURLToPath(import.meta.url));
export const V2_ROOT = path.resolve(LIB_DIR, "..");
// ───────── 测试隔离（**唯一一处解析**）─────────
// 两个环境变量**只用于把一次测试跑进独立临时目录**（见 test/_fixture.mjs）。**不设时逐字节等于旧口径**：
//   DATA_DIR = v2/data、BACKUPS_DIR = v2/backups —— 生产行为零变化。
//   · V2_DATA_DIR：数据目录（任务根 / _assets / log.ndjson 位置都从它派生）。
//   · V2_BACKUPS_DIR：备份根（write_file / 结构变更留痕）。
// 注：仓库只读目录（lib/ prompts/ templates/）与设置文件不受影响；总控系统工具 agentTools 会把
//     「data/ 子树」自动映射到 DATA_DIR（见 agentTools.js 的 remap，唯一实现），故隔离时它仍能读仓库、只把任务数据写进临时目录。
export const DATA_DIR = process.env.V2_DATA_DIR ? path.resolve(process.env.V2_DATA_DIR) : path.join(V2_ROOT, "data");
// 真实数据目录（**永不被环境变量覆盖**，只读）：仅供测试需要真实用户素材（如 v2/data/_assets）时读取。
export const REAL_DATA_DIR = path.join(V2_ROOT, "data");
export const PROMPTS_DIR = path.join(V2_ROOT, "prompts");
// ComfyUI 计算图模板（**数据**，自旧仓库 server/templates/ 复制而来；不是业务代码）
export const TEMPLATES_DIR = path.join(V2_ROOT, "templates");
// 旧仓库只读配置：**只在 v2 首次运行时被读一次**，用来迁移一份初值（绝不改写它）
export const OLD_SETTINGS_FILE = path.resolve(V2_ROOT, "..", "data", "settings.json");
// v2 自己的设置（**唯一一份、可写**）：迁移初值 + 之后所有读写都以它为准
// 测试隔离（与 V2_DATA_DIR / V2_BACKUPS_DIR 同口径）：设了 V2_SETTINGS_FILE 就用它——
// 见 test/_fixture.mjs（它把真实设置**复制一份**到临时区再改，所以测试写设置**不会碰用户真实设置**）。
export const V2_SETTINGS_FILE = process.env.V2_SETTINGS_FILE
  ? path.resolve(process.env.V2_SETTINGS_FILE)
  : path.join(V2_ROOT, "settings.json");

// 文件名安全化：只留 ASCII/汉字/点/下划线/连字符，限长 60（防路径穿越与超长名）
export function safeName(name, fallback = "item") {
  const safe = String(name ?? "").replace(/[^0-9A-Za-z_.\u4e00-\u9fff-]+/g, "_").slice(0, 60);
  return safe || fallback;
}

// 生成图（call_media 产出的参考图/底图）的**唯一**落盘口径：id=`<type>-<safeName(name)>`、rel=`images/<id>.png`。
// 为什么必须只有这一处（真事故 job-097ea4）：safeName 会把全角括号/空格等改写成 `_`
//   （「分租楼窄巷（岔路口）」→ `分租楼窄巷_岔路口_`）。只要有任何一处拿**原始名**拼路径
//   （闸门卡的产物路径、场景表 image.id），就与真实文件对不上 → 客户端请求 404 → 图"加载不出来 / 改不动"。
export function genImageId(type, name) {
  return `${type}-${safeName(name, type)}`;
}
export function genImageRel(type, name) {
  return `images/${genImageId(type, name)}.png`;
}

// 机位匹配版场景图（唯一口径）：`images/scene-<场景>-cam<机位>.png`（机位 id `cam-A` → `camA`）。
export function genSceneCamRel(scene, camera) {
  const camTag = safeName(String(camera ?? "").replace(/^cam[-_:]?/i, ""), "cam");
  return `images/scene-${safeName(scene, "scene")}-cam${camTag}.png`;
}

// 旧卡片宽容（通则「程序必须认得自己写的产物」）：历史数据里存过**原始名**拼的路径
//   （如 `images/scene-分租楼窄巷（岔路口）.png`），盘上真实文件却是 safeName 版（`…_岔路口_.png`）。
// 把相对路径**逐段** safeName（保留 `/`），供读取端在精确路径不存在时兜底再试一次。
export function safeNameRelPath(rel) {
  return String(rel ?? "").split("/").map((seg) => (seg ? safeName(seg, seg) : seg)).join("/");
}

export function jobDir(jobId) {
  return path.join(DATA_DIR, safeName(jobId, "job"));
}
export function sessionsDir(jobId) {
  return path.join(jobDir(jobId), "sessions");
}
export function sessionFile(jobId, agent) {
  return path.join(sessionsDir(jobId), `${safeName(agent, "agent")}.jsonl`);
}
export function logFile(jobId) {
  return path.join(jobDir(jobId), "log.ndjson");
}
// 产物相对路径 → 绝对路径（state 里的 path 一律相对 job 根，便于人读）
export function stateFile(jobId, rel) {
  return path.join(jobDir(jobId), String(rel));
}
// ───────── 段的**稳定身份**（segId，2026-10-09 定）─────────
// 为什么非要它：段此前**只有编号**（index），产物以 segments/<编号>/ 为路径——任何 split/merge/add/delete
//   都让后面所有段的编号位移，"这份产物是谁的"就断了。真实事故 job-d10743：段1 的 prompt.h3.txt 里
//   躺着段5/6 的台词（13 行 <d>、去标点 340 字），段1 正片就是拿它出的；而段1 的编号从没变过
//   （四次重组的 fromTo 都是 1→1）→ 光靠编号，内容归属**无从核对**。
// 口径：每段在建段时生成一个 `seg-xxxxxxxx` 的 id，此后**永不改变**；编号（index）只用于显示/排序，
//   重组时只改 index、不改 id；新段拿新 id、被保留的段沿用它自己的 id。
// **目录布局仍以编号为名**（`segments/<编号>/`）——为兼容既有任务数据、客户端与全项目大量调用
//   （segmentRel/segmentDir 签名不变）；段的"身份"由 segments.json 里的 segId 承载、由 _sig.json 佐证。
export function newSegId() {
  return `seg-${crypto.randomBytes(4).toString("hex")}`;
}
export function isSegId(v) {
  return /^seg-[0-9a-f]{6,}$/i.test(String(v || ""));
}

// ───────── 段号（index）的**唯一解析/格式化口径**（用户 2026-11-26）─────────
// 为什么（用户定）：台词超预算拆段时**不许把后面的段号整体后移**——第 12 段拆两段 → `12-1` / `12-2`，
//   第 13 段仍是 13。否则 13..N 全部位移，所有下游产物、闸门、镜头表都要重做（实测 33→34 全场失效）。
// 内部编码：`12-1` ＝ 12.1、`12-2` ＝ 12.2（数字，排序/比较天然正确）；再拆 `12-1` → `12-1-1` ＝ 12.11。
//   · 必须用**字符串拼接**生成，不能用 +0.1 之类的浮点加法（会得到 12.200000000000001）。
//   · 子段序号限 1~9（拆成 10 份没有实际意义，且 12.10 会与 12.1 撞号）。
export function parseSegIndex(v) {
  if (typeof v === "number") return Number.isFinite(v) && v >= 1 ? v : NaN;
  const text = String(v ?? "").trim();
  if (!text) return NaN;
  if (/^\d+(?:\.\d+)?$/.test(text)) {
    const n = Number(text);
    return Number.isFinite(n) && n >= 1 ? n : NaN;
  }
  const m = /^(\d+)-((?:\d-)*\d)$/.exec(text);
  if (!m) return NaN;
  // 子号只允许 1~9（`12-1`）；`12-10` 会与 `12.1` 撞号，直接判非法。
  const groups = m[2].split("-");
  if (groups.some((g) => g.length !== 1)) return NaN;
  const n = Number(`${m[1]}.${groups.join("")}`);
  return Number.isFinite(n) && n >= 1 ? n : NaN;
}
export function isSegIndex(v) {
  return Number.isFinite(parseSegIndex(v));
}
// 数字段号 → 展示编号（12 → "12"；12.1 → "12-1"；12.11 → "12-1-1"）
export function segLabel(v) {
  const n = parseSegIndex(v);
  if (!Number.isFinite(n)) return String(v ?? "");
  const [base, digits = ""] = String(n).split(".");
  return digits ? `${base}-${digits.split("").join("-")}` : base;
}
// 拆段时给子段算号：childSegIndex(12, 1) = 12.1；childSegIndex(12.1, 2) = 12.12
export function childSegIndex(parent, ordinal) {
  const n = parseSegIndex(parent);
  const k = Math.floor(Number(ordinal));
  if (!Number.isFinite(n) || !(k >= 1 && k <= 9)) return NaN;
  const [base, digits = ""] = String(n).split(".");
  return Number(`${base}.${digits}${k}`);
}
// 目录名：始终用内部数字形态（12.1）——全项目大量 `segments/${n}/...` 字面拼接必须与它一致。
export function segPathName(v) {
  const n = parseSegIndex(v);
  return Number.isFinite(n) ? String(n) : String(v ?? "");
}

// 每段目录 / 整片参考图目录（T3/T4 产物落点）
export function segmentsDir(jobId) {
  return path.join(jobDir(jobId), "segments");
}
// 段目录：以「段号」为目录名（对外签名与调用方式**不变**）。传入段号或 segId 都可（都只是拼路径）；
// 段的**身份**（该目录属于哪一段）由 segments.json 的 segId 决定，见 lib/segmentIdentity.js。
export function segmentDir(jobId, n) {
  return path.join(segmentsDir(jobId), segPathName(n));
}
export function imagesDir(jobId) {
  return path.join(jobDir(jobId), "images");
}
// 转场图目录（换场衔接的静帧参考图，见 transitions.js）；备份根目录（总控 write_file 的留痕，见 agentTools.js）。
export function transitionsDir(jobId) {
  return path.join(jobDir(jobId), "transitions");
}
export const BACKUPS_DIR = process.env.V2_BACKUPS_DIR ? path.resolve(process.env.V2_BACKUPS_DIR) : path.join(V2_ROOT, "backups");
// 客户端安装包输出目录（**只读**）：v2/client/installer_output（由 build-installer.ps1 + installer.iss 打出）。
// 在线升级（lib/update.js）只扫这个目录里的 .exe，绝不写、绝不把安装包二进制塞进 JSON。
export const INSTALLER_DIR = path.join(V2_ROOT, "client", "installer_output");
// 资产集＝**全局素材库**（跨任务、独立存在，唯一一份实现见 lib/assets.js）：
// 每张素材一个目录 v2/data/_assets/<assetId>/（原图 + meta.json）。
// **与任务目录（v2/data/<jobId>/）平级、互不隶属**；任务只是"引用"素材（复制进该任务 uploads/）。
export const ASSETS_DIR = path.join(DATA_DIR, "_assets");
// 任务集（预设）＝把「原文 ＋ 参考图 id（＋起始时间）」存成可复用的一套（唯一一份实现见 lib/presets.js）：
// 每个任务集一个目录 v2/data/_presets/<presetId>/（meta.json + story.txt）。**独立于任务、与资产集同级**；
// 任务集只**记 assetIds**（引用不拷贝），新建任务时才由既有「从资产集选图」流程把图复制进该任务 uploads/。
export const PRESETS_DIR = path.join(DATA_DIR, "_presets");
// 旧仓库（**只读**）：旧图库索引 + 上传目录，仅用于一次性只读导入素材库初值，绝不改写。
export const OLD_DATA_DIR = path.resolve(V2_ROOT, "..", "data");

// 每段产物的**相对路径**（唯一口径：state 里一律存相对 job 根，便于人读、便于搬迁）。
// 产物文件名：prompt.h3.txt（H3 分镜提示词）/ refs.json（参考图清单）/ video.final.mp4（正片档成片）/
// video.draft.mp4（草稿档预览）/ video.mp4（老任务的成片，只作读取回退兼容）/ tail.png（程序从成片抽出的真实尾帧）。
export function segmentRel(n, file) {
  return path.posix.join("segments", segPathName(n), String(file));
}
export const SEG = {
  prompt: "prompt.h3.txt",
  // 首尾帧说明（另一条「首尾帧 FLF」路径用）：由预演出片提示词的组装环节单独写出，
  // **不属于 prompt.h3.txt**，程序只做结构拆分与落盘（用户 2026-10-19 定）。
  keyframes: "keyframes.md",
  refs: "refs.json",
  video: "video.final.mp4",       // 成片＝正片档（下游接续、客户端默认播的都是它）
  videoDraft: "video.draft.mp4",  // 草稿档预览
  legacyVideo: "video.mp4",       // 老任务成片（只读回退）
  tail: "tail.png",
};
// 出片档位 → 该档产物文件名（**唯一映射**，只此一份）。
export function tierVideoFile(tier) {
  return String(tier) === "draft" ? SEG.videoDraft : SEG.video;
}
