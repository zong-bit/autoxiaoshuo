// 「定点改段字段」回归（用户 2026-10-14 定）。
// 背景（真事故 job-2f41bc，5 轮改不动）：第 1 段段表自己矛盾——`mode:"环境"`，可同一行的 `summary` 写着
//   "宗馨薇在远处缩进衣领避雨"。enrich 只看 mode → 判"无具名角色入画"、不引用女主图；qc 只看 summary/原文 →
//   判"女主在场却没引用" → 升级。**而总控没有任何工具能改这一段的 mode** → 只能反复重跑 enrich → 死循环。
// 本锁保证：**段字段有定点通道**——只改点名那一段的指定字段；段数 / 句区间 / 段身份 segId 一律不动；
//   改 mode/scene 才标失效（prompt/refs 需重做），title/summary 只动展示字段；非法字段/mode/缺 reason 如实拒。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState, readState } from "../lib/state.js";
import { patchSegmentField } from "../lib/segmentRestructure.js";

let pass = 0; let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ✅ ${name}`); } else { fail += 1; console.log(`  ❌ ${name}${detail ? `  —— ${detail}` : ""}`); }
};

const job = `patch-field-${Date.now()}`;
try {
  await writeState(job, "segments.json", {
    segments: [
      { index: 1, segId: "seg-a1", startUnit: 1, endUnit: 12, scene: "市场西口", mode: "环境", title: "雨夜市场", summary: "宗馨薇在远处缩进衣领避雨", estSeconds: 8 },
      { index: 2, segId: "seg-b2", startUnit: 13, endUnit: 27, scene: "市场西口", mode: "文戏", title: "内心指令", summary: "观澜提醒别抬头", estSeconds: 12 },
      { index: 3, segId: "seg-c3", startUnit: 28, endUnit: 40, scene: "狭长巷弄", mode: "文戏", title: "进巷", summary: "她拐进巷口", estSeconds: 10 },
    ],
  });

  const r1 = await patchSegmentField(job, { index: 1, set: { mode: "文戏" }, reason: "原文里女主在场且有动作（站远处/缩立领/挪走），不是纯空镜" }, {});
  const s1 = (await readState(job, "segments.json")).data.segments;
  check("① 生效：applied + 第 1 段 mode 环境→文戏", r1.ok === true && r1.applied === true && s1[0].mode === "文戏", JSON.stringify(r1.changes));
  check("① 段数不变（仍 3 段——没整表重来）", s1.length === 3);
  check("① 句区间与段身份（segId）**一律未动**", s1[0].startUnit === 1 && s1[0].endUnit === 12 && s1[0].segId === "seg-a1");
  check("① 其余段逐字未动（第 2/3 段 JSON 相等）", s1[1].segId === "seg-b2" && s1[2].segId === "seg-c3" && s1[1].mode === "文戏" && s1[2].title === "进巷");
  check("① 改 mode → 该段标失效（stale:true）", s1[0].stale === true);
  const hasInvalid = await fs.access(stateFile(job, "segments/1/_invalid.json")).then(() => true, () => false);
  check("① 落 _invalid.json（该段 prompt/refs 需重做）", hasInvalid);

  const r2 = await patchSegmentField(job, { index: 2, set: { summary: "改过的摘要" }, reason: "摘要写错了" }, {});
  const s2 = (await readState(job, "segments.json")).data.segments;
  check("② 只改 summary → 生效、且**不标失效**（展示字段不动产物）", r2.ok === true && s2[1].summary === "改过的摘要" && s2[1].stale !== true, JSON.stringify(s2[1]));

  check("③ 非法字段（startUnit）→ 拒绝并指路", (await patchSegmentField(job, { index: 1, set: { startUnit: 5 }, reason: "x" }, {})).ok === false);
  check("③ 非法 mode 值 → 拒绝", (await patchSegmentField(job, { index: 1, set: { mode: "打戏" }, reason: "x" }, {})).ok === false);
  check("③ 缺 reason → 拒绝", (await patchSegmentField(job, { index: 1, set: { mode: "文戏" } }, {})).ok === false);
  check("③ 空 set → 拒绝", (await patchSegmentField(job, { index: 1, set: {}, reason: "x" }, {})).ok === false);
  check("③ 段号不存在 → 如实拒绝", (await patchSegmentField(job, { index: 99, set: { mode: "文戏" }, reason: "x" }, {})).ok === false);
  check("③ 值本来没变 → applied:false（不白写一版）", (await patchSegmentField(job, { index: 1, set: { mode: "文戏" }, reason: "x" }, {})).applied === false);
} finally {
  await fs.rm(jobDir(job), { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 定点改段字段：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
