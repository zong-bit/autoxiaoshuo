// 角色资产表（跨任务复用的角色库 v2/data/_assets/characters.json）验证（用户 2026-10-11 定）。
//   · 表 CRUD：新建/更新/别名去重/删除；**缺项如实报**（gender/age/height/voice 空着要点名）；
//   · 匹配：按**名字或别名**命中同一条（早期叫法 → 真名）；
//   · 缺口：程序按名字/别名比对 roles.json ↔ 角色资产表，报「表里没有的角色」与「表里缺字段的角色」；
//   · castGapFact：roles.json 未产出→空串（如实不报）；两者都齐且无缺口→空串；
//   · castSheetFact：**优先用角色资产表**（空表才退回旧自由文本）；
//   · 工具 set_character：把用户答的信息写进表，回执如实说「仍缺什么」；无名→如实报错。
// **全程零提交 ComfyUI、不跑真实 LLM**；数据只落临时工作区（见 _fixture.mjs）。
//
// 用法：node test/verify_characters.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { DATA_DIR, jobDir, stateFile } from "../lib/paths.js";
import { readCharacters, upsertCharacter, removeCharacter, matchCharacter, missingFields, gapAgainstRoles } from "../lib/characters.js";
import { castGapFact, castSheetFact } from "../lib/castSheet.js";
import { writeState } from "../lib/state.js";
import { executeCall } from "../lib/tools.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const STAMP = Date.now().toString(36);
const charsFile = () => `${DATA_DIR}/_assets/characters.json`;

async function seed(jobId, { roles = null } = {}) {
  await fs.rm(jobDir(jobId), { recursive: true, force: true });
  await fs.mkdir(jobDir(jobId), { recursive: true });
  await fs.writeFile(stateFile(jobId, "story.txt"), "甲在屋子里说话。", "utf8");
  if (roles) await writeState(jobId, "roles.json", { characters: roles });
}

async function main() {
  await fs.rm(charsFile(), { force: true }); // 从干净的表开始

  // ═══════════════ ① 表 CRUD + 缺项如实报 ═══════════════
  hr("① 表 CRUD：新建/别名去重/更新/缺项如实报/删除");
  const empty = await readCharacters();
  check("① 无文件＝空表（如实 missing:true）", empty.ok === true && empty.characters.length === 0 && empty.missing === true);

  const created = await upsertCharacter({ name: "宗馨薇", aliases: ["女主", "女主", "  "], gender: "女", age: "20s" });
  check("① 新建成功、别名去空去重", created.ok === true && created.character.aliases.length === 1 && created.character.aliases[0] === "女主", JSON.stringify(created.character?.aliases));
  check("① 新建即如实报缺（height/voice）", JSON.stringify(created.missing) === JSON.stringify(["height", "voice"]), JSON.stringify(created.missing));

  const id = created.character.id;
  const updated = await upsertCharacter({ id, height: "约168cm", voice: "女声，二十出头，音色偏低，语速均匀" });
  check("① 更新后不再缺", updated.ok === true && updated.missing.length === 0);

  const renamed = await upsertCharacter({ id, name: "" });
  check("① name 改空 → 拒绝", renamed.ok === false);

  const { characters } = await readCharacters();
  check("① 表里现在 1 条", characters.length === 1);
  check("① 匹配：按主名命中", matchCharacter(characters, "宗馨薇")?.id === id);
  check("① 匹配：按别名命中", matchCharacter(characters, "女主")?.id === id);
  check("① 匹配：表里没有的名字 → null（不模糊、不猜）", matchCharacter(characters, "阿萤") === null);
  check("① 缺项函数：全齐＝空数组", missingFields(characters[0]).length === 0);

  // ═══════════════ ② 缺口（roles.json ↔ 角色资产表） ═══════════════
  hr("② 缺口：报「表里没有的角色」与「表里缺字段的角色」");
  const gap = gapAgainstRoles(characters, [
    { name: "宗馨薇" },              // 表里有、齐
    { name: "女主" },                // 表里有（别名命中）、齐
    { name: "阿萤" },                // 表里没有
    { name: "小女孩" },              // 表里没有（别名也没配）
  ]);
  check("② notInTable＝表里匹配不到的名字", JSON.stringify(gap.notInTable) === JSON.stringify(["阿萤", "小女孩"]), JSON.stringify(gap.notInTable));
  check("② incomplete＝表里缺字段的（此处为空）", gap.incomplete.length === 0);

  await upsertCharacter({ name: "观澜", voiceOnly: true });      // 表里有、但关键字段全缺（无实体→**不要求身高**）
  const c2 = (await readCharacters()).characters;
  const gap2 = gapAgainstRoles(c2, [{ name: "观澜" }]);
  check("② 表里有但缺字段 → 进 incomplete、点名缺哪几项（无实体角色**不算缺身高**）",
    gap2.incomplete.length === 1 && JSON.stringify(gap2.incomplete[0].missing) === JSON.stringify(["gender", "age", "voice"]), JSON.stringify(gap2.incomplete));

  // ═══════════════ ③ castGapFact（事实文本） ═══════════════
  hr("③ castGapFact：roles 未产出→空串；有缺口→如实点名；无缺口→空串");
  const j1 = `char-gap-${STAMP}`;
  await seed(j1, { roles: null });
  check("③ roles.json 未产出 → 空串（没得比，不报）", (await castGapFact(j1)) === "");

  await seed(j1, { roles: [{ name: "宗馨薇" }, { name: "阿萤" }] });
  const fact1 = await castGapFact(j1);
  check("③ 有缺口 → 点名「表里没有的角色」", fact1.includes("角色资产表里没有") && fact1.includes("阿萤") && fact1.includes("不许自补"));
  check("③ 缺口事实含处理口径：问用户 + set_character", fact1.includes("问用户") && fact1.includes("set_character"));

  const j2 = `char-ok-${STAMP}`;
  await seed(j2, { roles: [{ name: "宗馨薇" }] });
  check("③ 表里有且齐 → 空串（不打扰）", (await castGapFact(j2)) === "");

  // ═══════════════ ④ castSheetFact 优先用角色资产表 ═══════════════
  hr("④ castSheetFact：优先渲染角色资产表（不是旧自由文本）");
  const sheetFact = await castSheetFact(j2);
  check("④ 含角色资产表标题与角色名", sheetFact.includes("角色资产表") && sheetFact.includes("宗馨薇"));
  check("④ 不再走旧的「用户角色表」自由文本分支", !sheetFact.includes("用户角色表原文"));

  // ═══════════════ ⑤ 工具 set_character ═══════════════
  hr("⑤ 工具 set_character：写进表 + 回执如实说仍缺什么；无名→如实报错");
  const j3 = `char-tool-${STAMP}`;
  await seed(j3);
  const r1 = await executeCall({ tool: "set_character", args: { name: "阿萤", gender: "女", age: "十三四岁" } }, { jobId: j3, round: 1 });
  check("⑤ 写入成功、回执说仍缺 height/voice", r1.ok === true && r1.note.includes("仍缺") && JSON.stringify(r1.missing) === JSON.stringify(["height", "voice"]), r1.note);
  const after = (await readCharacters()).characters;
  check("⑤ 表里真落了这条（跨任务复用）", after.some((c) => c.name === "阿萤"));
  const r2 = await executeCall({ tool: "set_character", args: {} }, { jobId: j3, round: 1 });
  check("⑤ 没给 name → 如实报错（不静默）", r2.ok === false && Boolean(r2.error));

  // ═══════════════ ⑥ 删除 ═══════════════
  hr("⑥ 删除：直接删、不可恢复；删不存在的如实报");
  const del = await removeCharacter(id);
  check("⑥ 删除成功、计数减 1", del.ok === true && typeof del.count === "number");
  check("⑥ 删不存在的 → 如实报（missing）", (await removeCharacter("char-nope")).ok === false);

  // ═══════════════ ⑦ ask_user（停下问用户） ═══════════════
  hr("⑦ 工具 ask_user：把问题写进对话 + 本轮以 awaitingAnswer 收尾；缺 question → 如实报错");
  const j4 = `char-ask-${STAMP}`;
  await seed(j4);
  const a1 = await executeCall({ tool: "ask_user", args: { question: "阿萤的性别、年龄段、声线是什么？" } }, { jobId: j4, round: 1 });
  check("⑦ 返回 awaitingAnswer=true + question", a1.ok === true && a1.awaitingAnswer === true && a1.question.includes("阿萤"));
  const { readConversation } = await import("../lib/conversation.js");
  const conv = await readConversation(j4);
  check("⑦ 问题真的写进了对话（客户端能看到）", conv.messages.some((m) => m.by === "conductor" && String(m.text).includes("阿萤")));
  const a2 = await executeCall({ tool: "ask_user", args: {} }, { jobId: j4, round: 1 });
  check("⑦ 缺 question → 如实报错（不静默）", a2.ok === false && Boolean(a2.error));

  // ═══════════════ ⑧ 并发写（**正是 job-aeb68a crash 的复现**） ═══════════════
  // 实测事故：总控一轮并发发 6 个 set_character，旧的固定临时名 `characters.json.tmp` 被互相抢 →
  // `rename ENOENT` → 整个任务 crashed；即便不崩，并发「读-改-写」也会互相覆盖丢条目。
  hr("⑧ 并发 set_character：一轮并发写 6 条 → 不 crash、不丢更新、不留 .tmp");
  await fs.rm(charsFile(), { force: true });
  const names8 = ["宗馨薇", "阿萤", "观澜", "高个赏金猎人", "矮个赏金猎人", "孙叔"];
  const outs8 = await Promise.all(names8.map((n) =>
    executeCall({ tool: "set_character", args: { name: n, gender: "男", age: "30岁", height: "175cm", voice: "男声，中低，平稳" } }, { jobId: j3, round: 1 }),
  ));
  check("⑧ 6 个并发调用全部 ok（不再 ENOENT 崩）", outs8.every((o) => o.ok === true), JSON.stringify(outs8.map((o) => o.ok)));
  const list8 = (await readCharacters()).characters;
  check("⑧ 6 条**全部**落盘（读-改-写已串行化，不丢更新）",
    list8.length === names8.length && names8.every((n) => list8.some((c) => c.name === n)),
    `实际 ${list8.length} 条：${list8.map((c) => c.name).join("、")}`);
  const leftover = (await fs.readdir(`${DATA_DIR}/_assets`)).filter((f) => f.includes(".tmp"));
  check("⑧ 没有残留 .tmp 文件", leftover.length === 0, leftover.join(","));

  await fs.rm(charsFile(), { force: true }); // 收尾：不留这张表

  const failed = results.filter((r) => !r.ok).length;
  hr("结果");
  console.log(failed === 0 ? "全部通过" : `${failed} 项未通过`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error("验证脚本异常：", error?.stack || error);
  process.exit(1);
});
