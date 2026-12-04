// 用户参考图**事实**（**只读、唯一一份**）：把该任务 uploads/ 里用户提供的参考图如实列成事实，
// 交给总控与 roles/scenes/props/enrich，让 agent 知道"用户已经给了这些图（名字/类别/文件）"。
//
// 铁律（**程序只搬运事实、只判结构**）：**不登记文件、不替 agent 配对、不做名字匹配、不做裁决、不跳过生成**——
//   "哪张图对应哪个人物/场景、这一段该用哪张"一律由 agent 按内容判断（见各 agent 提示词）。
//   这里的名字/类别来自 `uploads/_library-refs.json`（用户建任务时从资产集选中的既有记录，是资产的元数据），
//   **不是**本程序新造、也不是本程序匹配出来的。清单每次现读磁盘（无中间文件、无登记）。
//   2026-10-08 补：`kind="other"`（未归类）的用户图**单列成块**并写明"每一张都要有明确处置"——
//   因为用户点名的"上一章尾帧"就是未归类图，曾被整片静默忽略（程序不知道用途 ≠ 可以不管）。
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir } from "./paths.js";
import { readJobLibraryRefs } from "./assets.js";
import { readState } from "./state.js";

const IMAGE_EXT = /\.(png|jpe?g|webp|gif|bmp)$/i;

// 从磁盘**如实**列出用户提供的参考图（uploads/ 实际图片 + _library-refs.json 的名字/类别）。
// 返回 { refs:[{name,kind,kindLabel,file,assetId}], missing:[{name,assetId,file,reason}] }。
export async function listUserRefFacts(jobId) {
  const uploadsDir = path.join(jobDir(jobId), "uploads");
  let names = [];
  try { names = await fs.readdir(uploadsDir); } catch { names = []; }
  const images = names.filter((n) => IMAGE_EXT.test(n)).sort();
  const lib = await readJobLibraryRefs(jobId);
  const byFile = new Map(lib.refs.map((r) => [String(r.file || "").split("/").pop(), r]));
  const refs = images.map((filename) => {
    const r = byFile.get(filename);
    return {
      name: r?.name ? String(r.name) : filename,
      kind: r?.kind ? String(r.kind) : "other",
      kindLabel: r?.kindLabel ? String(r.kindLabel) : "",
      note: r?.note ? String(r.note) : "",
      file: `uploads/${filename}`,
      assetId: String(r?.assetId || ""),
    };
  });
  // 库记录里有、但副本文件不在 uploads/ 里的：如实标 missing（不假装有）。
  const copyMissing = lib.refs
    .filter((r) => !images.includes(String(r.file || "").split("/").pop()))
    .map((r) => ({ name: String(r.name || ""), kind: String(r.kind || "other"), file: String(r.file || ""), reason: "引用的素材副本不在 uploads/ 里" }));
  return { refs, missing: [...(lib.missing || []).map((id) => ({ assetId: String(id), reason: "资产集里找不到该素材 id" })), ...copyMissing] };
}

// 用户**人物图**里还没有任何角色认领的（结构判定：roles.json 的 image.file 没指向它）——
//   用户 2026-10-23：「有些角色没有具体命名…老是认不出来，让我提供，这个要提供一个确定性的方向」。
//   程序只做结构：列出"给了图但没人认领"的，交给总控**一次性问清**（不许沉默、不许按长相猜）。
export async function unclaimedUserCharFact(jobId) {
  const { refs } = await listUserRefFacts(jobId).catch(() => ({ refs: [] }));
  const chars = (refs || []).filter((r) => String(r.kind) === "character");
  if (!chars.length) return "";
  const res = await readState(jobId, "roles.json").catch(() => ({ ok: false }));
  const roles = res.ok && Array.isArray(res.data?.characters) ? res.data.characters : [];
  if (!roles.length) return "";   // 角色表还没产出，先别催
  const used = new Set(roles.map((c) => String(c?.image?.file || "").trim()).filter(Boolean));
  const unclaimed = chars.filter((r) => !used.has(r.file));
  if (!unclaimed.length) return "";
  return "【用户人物图里**还没有角色认领**的（程序按 roles.json 的 image.file 比对）】\n"
    + unclaimed.map((r) => `- ${r.name}（文件=${r.file}）`).join("\n")
    + "\n这些图是用户**特意给**的。要么在 roles 表里认领（把**图名**写进该角色的 `aliases`——这就是"
    + "「这张图是谁」的显式声明，下游按别名自动对齐），要么用 `ask_user` **一次问清**「这张图是谁 / 本片用不用」。"
    + "**不许沉默、不许按长相猜**（猜对了是偶然，猜错了要用户重新补图）。";
}

// 事实文本（给总控 digest / 子 agent scope）：如实列出用户已提供的参考图（名字/类别/文件）。
export function userRefFactsText(list) {
  const refs = Array.isArray(list) ? list : [];
  if (!refs.length) return "【用户参考图清单】用户没有提供任何参考图（uploads/ 为空）。";
  const head = "【用户参考图清单（用户新建任务时给的原图；source=user，不是 agent 生成的）】\n"
    + refs.map((r) => `- ${r.name}（类别=${r.kindLabel || r.kind || "未知"}）文件=${r.file}${r.note ? `；用户备注=${r.note}` : ""}`).join("\n");
  // 未归类的用户图（kind=other）＝**不是**角色/场景/道具/转场四类里的任何一类（程序不知道它们算什么用途）。
  // 用户点名的"上一章尾帧"就落在这里——2026-10-08 事故：这张图没人引用、也没人说明，被静默忽略整片。
  // 所以**如实单列成一个必须逐张处置的块**（程序仍不替 agent 判断用途，只把"必须给结论"这件事说死）。
  const unclassified = refs.filter((r) => !r.kind || String(r.kind) === "other");
  if (!unclassified.length) return head;
  return `${head}\n\n【未归类的用户图（程序不知道它们算什么：不属于角色/场景/道具/转场）】\n`
    + unclassified.map((r) => `- ${r.name}　文件=${r.file}`).join("\n") + "\n"
    + "以上是用户**特意给**的图，只是没归类：**每一张都要有明确处置**——按内容判断它的用途并**用上**"
    + "（列进本段 `refImages` 引用／据此写进提示词），或在 `notes` 里写明「本段为何不用它」"
    + "（例：「这是上一章尾帧，本段不是开场」）；**不许静默忽略**"
    + "（实测事故：用户给的「第二章起始帧」整片没被任何一段引用、也没人说明原因）。"
    + "第 1 段尤其要核：若其中一张就是本章起始帧 / 上一章尾帧，**段 1 必须优先用它当开场锚**（不要另行合成一张 `frame` 覆盖它）。";
}
