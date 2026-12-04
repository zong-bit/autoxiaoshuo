import fs from "node:fs/promises";
import path from "node:path";
import { readTextState, readState } from "./state.js";
import { jobDir } from "./paths.js";
import { readCharacters, charactersFactText, gapAgainstRoles } from "./characters.js";

const norm = (v) => String(v ?? "").trim();

// 用户角色表（2026-10-08 用户定稿）——**唯一的"原文给不出、只有作者知道"的来源**。
//
// 来龙去脉（为什么要这个东西）：
//   实测事故：观澜（脑内声音、无实体）出片是**女声**。接线与台词归属都验过是对的
//   （`ref_audios.ref_audio_0/1` 分别指向 LoadAudio 9100/9101；`dialogue.json` 里 speaker=观澜 / mode=off），
//   真正的原因是**整条链路上没有它的性别**——原文里它从头到尾只叫「那声音」，角色表 `age=""`，
//   提示词里声线只写了"冷静精确略带疏离"，而 H3 官方规则要求声线靠**文本**写清「性别呈现 + 年龄段」；
//   画面里唯一说话人是宗馨薇（女），模型就按她默认了。
//   用户的裁定：这类「不确定、只有作者知道」的东西**不该每章猜一遍**——
//   **在资产集里由用户写一次「角色表」，跨章复用**（多行文本表格）。
//
// 铁律边界（程序只做结构）：
//   · 程序**只做三件事**：把用户写的角色表**原样**存进任务、**原样**交给 agent、如实说明「有没有」。
//   · **不解析**用户的行内字段、**不改**用户写的字、**不判**内容好坏（谁该是什么声线是内容，交模型）。
export const CAST_FILE = "castSheet.md";

// 写入本任务的角色表（**原样落盘**，不加工）。用在建任务/改设置时。
export async function writeCastSheet(jobId, text) {
  const file = path.join(jobDir(jobId), CAST_FILE);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${String(text ?? "").trim()}\n`, "utf8");
  return { ok: true, file: CAST_FILE, chars: String(text ?? "").trim().length };
}

// 读本任务的角色表（角色表素材在**建任务时**复制成这个文件；没有就如实说没有）。
export async function readCastSheet(jobId) {
  if (!jobId) return { ok: false, present: false, text: "" };
  const res = await readTextState(jobId, CAST_FILE);
  const text = res?.ok ? String(res.text || "").trim() : "";
  return { ok: Boolean(res?.ok), present: text.length > 0, text };
}

// 给 agent 的事实文本（**原样**塞用户写的内容，不做任何加工/裁剪）。
export function castSheetFactText(sheet) {
  const text = String(sheet?.text || "").trim();
  if (!text) {
    return "【用户角色表】**没有提供**（这一层是可选的跨章复用输入，程序不替作者编）。"
      + "凡「原文给不出、只有作者知道」的信息（性别呈现、年龄段、声线音色），"
      + "只写原文或已给材料能支撑的部分，**不要凭空编造**；判断不了就如实写进 notes。";
  }
  return "【用户角色表（**权威**：作者手写、跨章复用）】\n"
    + "这是作者给定的角色设定，**优先级高于你和原文的推断**：名字、性别呈现、年龄段、声线（音色/语速/句尾习惯）、"
    + "是否仅声音（无实体形象）、外观锚点——**逐字采用**，不改写、不替作者润色。\n"
    + "· 与原文冲突时：**以本表为准**，并把冲突**如实**写进 notes（原文怎么说、本表怎么写），不许静默改掉用户写的字。\n"
    + "· 本表没写、但原文里出现了的角色：照常按原文提取，并**如实列出「角色表未覆盖的角色」**（不要跳过，也不要编造设定）。\n"
    + "────── 用户角色表原文 ──────\n"
    + text;
}

// materials.js 用：角色这一「材料单元」。
// 2026-10-11 用户定：**优先用「角色资产表」**（跨任务复用的结构化角色库 v2/data/_assets/characters.json）；
//   资产表为空时，兼容退回旧的"任务内自由文本角色表"（castSheet.md）。
// 2026-10-19：支持 names（本段出场角色，由分段 agent 判断并写进 segments.json）——
//   **只注入本段这几个角色的条目**。根因：整张资产表全量注入，细化会把所有角色都写成 <Subject N>、全塞参考图
//   （事故 job-ed4254：第 1 段从 4 张图变成 9 张）。程序只按名字取条目，不猜谁出场。
export async function castSheetFact(jobId, names = null) {
  const wanted = Array.isArray(names) ? names.map(norm).filter(Boolean) : [];
  const { characters } = await readCharacters();
  if (characters.length) {
    if (!wanted.length) return charactersFactText(characters);
    const scoped = characters.filter((c) => {
      const keys = [c.name, ...(Array.isArray(c.aliases) ? c.aliases : [])].map(norm).filter(Boolean);
      return wanted.some((n) => keys.includes(n));
    });
    if (scoped.length) return charactersFactText(scoped);
    return `【角色资产表】本段出场角色（${wanted.join("、")}）在资产表里没有条目。`
      + "只按本段原文与角色表处理，**不要引用其他角色**；缺的设定如实写进 notes。";
  }
  const sheet = await readCastSheet(jobId);
  return castSheetFactText(sheet);
}

// 「角色资产表缺口」事实（程序按名字/别名比对 roles.json ↔ 角色资产表；**只报事实、不判内容**）。
//   产出条件：roles.json 已产出（还没提取角色就没得比 → 返回空串，如实不报）。
//   报两类：① 剧本里有、资产表里**没有**的角色；② 资产表里有、但**缺关键字段**的角色。
//   ⚠ 这只是**事实**：处理方式（停下问用户、用户答后用 set_character 记进表）写在 prompt 里，程序不代问、不自补。
export async function castGapFact(jobId) {
  const rolesRes = await readState(jobId, "roles.json");
  const roles = rolesRes.ok && Array.isArray(rolesRes.data?.characters) ? rolesRes.data.characters : [];
  if (!roles.length) return "";
  const { characters } = await readCharacters();
  // **用户的裁定要跨轮活下来**（用户 2026-12-01 实障：老耿一晚被问三次）：
  //   `cast-decisions.json` 记"只是台词里提到的名字"，与 roles.json 的 mentionOnly 一起生效。
  const decisions = await readState(jobId, "cast-decisions.json").catch(() => ({ ok: false }));
  const mentionOnly = new Set(
    (decisions.ok && Array.isArray(decisions.data?.mentionOnly) ? decisions.data.mentionOnly : [])
      .map(norm).filter(Boolean),
  );
  const gap = gapAgainstRoles(characters, roles, mentionOnly);
  if (!gap.notInTable.length && !gap.incomplete.length && !gap.ignored.length) return "";
  const parts = [];
  if (gap.ignored.length) {
    parts.push(`⓪ **已定：只是台词里提到的名字**：${gap.ignored.join("、")}`
      + "（用户已明确「不是角色、不出场、不配音、不准备参考图」→ **禁止再问**，也不要为它建卡/建模/补声线）");
  }
  if (gap.notInTable.length) {
    parts.push(`① **角色资产表里没有**的角色：${gap.notInTable.join("、")}（剧本里有、按名字/别名都匹配不到 → 必须问用户：性别呈现/年龄段/身高/声线，**不许自补、不许拿别的名字顶替**）`);
  }
  if (gap.incomplete.length) {
    parts.push(`② **角色资产表里缺字段**的角色：${gap.incomplete.map((x) => `${x.name}（缺 ${x.missing.join("/")}）`).join("；")}（缺的必须问用户，**不许自补**）`);
  }
  const head = "【角色资产表缺口（程序按名字/别名比对 roles.json ↔ 角色资产表；**只报事实**）】\n" + parts.join("\n");
  // 只剩"已定"这一条时，不需要任何提问，只当提醒。
  if (!gap.notInTable.length && !gap.incomplete.length) return head;
  return head
    + "\n· **问之前先查**：用 `get_characters`（`{}` 全表 / `{name}` 单条）核对——缺口常是**叫法不一致**"
    + "（例：剧本叫「老孙」，表里叫「孙叔」但别名没写）。确认是同一人 → 用 `set_character` 补 `aliases`，**不要问用户**。"
    + "\n· 确认表里没有 / 确实缺字段后：**停下来问用户**（走对话/闸门那两条路之一），拿到答案后用 `set_character` 记进角色资产表（跨任务复用，之后不再问）。"
    + "\n· 用户若说「不是角色／只是一句台词里的人名／不出场」：用 `write_state` 写 `cast-decisions.json`（`{\"mentionOnly\":[\"名字\"]}`，只追加），"
    + "程序会把它从缺口里去掉，之后**绝不再问**；不要再为它问性别/年龄/身高/声线。";
}
