// 「定点补边界」回归（用户 2026-10-13 定）。
// 背景（真事故 job-a1b92b）：分段漏句（漏第 38/50/178 句）→ 总控让 segment "整表交回" → 段数 **49 → 86**（2.6 倍漂移）。
// 本锁保证：**分段结构问题有"定点"这条路**——只改某一段的句区间，段数/其余段/段身份一律不动；越界与缺 reason 如实拒绝。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState, readState } from "../lib/state.js";
import { patchSegmentBounds } from "../lib/segmentRestructure.js";

let pass = 0; let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ✅ ${name}`); } else { fail += 1; console.log(`  ❌ ${name}${detail ? `  —— ${detail}` : ""}`); }
};

const job = `patch-bounds-${Date.now()}`;
try {
  // 夹具：3 段，第 2 段从第 12 句起 → **漏了第 11 句**（正是事故形态）
  await writeState(job, "segments.json", {
    segments: [
      { index: 1, segId: "seg-aaa", startUnit: 1, endUnit: 10, scene: "A", estSeconds: 15 },
      { index: 2, segId: "seg-bbb", startUnit: 12, endUnit: 20, scene: "A", estSeconds: 15 },
      { index: 3, segId: "seg-ccc", startUnit: 21, endUnit: 30, scene: "B", estSeconds: 15 },
    ],
  });

  const r1 = await patchSegmentBounds(job, { index: 1, endUnit: 11, reason: "第 11 句是本段动作的收尾" }, {});
  const s1 = (await readState(job, "segments.json")).data.segments;
  check("① 定点生效：第 1 段 1–10 → 1–11", r1.ok === true && r1.applied === true && Number(s1[0].endUnit) === 11, JSON.stringify(r1));
  check("① 段数不变（仍 3 段——**没整表重来**）", s1.length === 3);
  check("① 其余段与段身份（segId）未动", Number(s1[1].startUnit) === 12 && s1[2].segId === "seg-ccc" && s1[0].segId === "seg-aaa");
  const hasInvalid = await fs.access(stateFile(job, "segments/1/_invalid.json")).then(() => true, () => false);
  check("① 该段产物如实标失效（stale:true + _invalid.json）", s1[0].stale === true && hasInvalid);

  check("② 不写 reason → 拒绝（程序不替你想）", (await patchSegmentBounds(job, { index: 2, endUnit: 19 }, {})).ok === false);
  const r3 = await patchSegmentBounds(job, { index: 2, startUnit: 10, reason: "试着重叠" }, {});
  check("③ 与上一段重叠 → 拒绝，并指出该改 index=1", r3.ok === false && String(r3.error).includes("index=1"), JSON.stringify(r3.error));
  check("④ 非法区间（endUnit<startUnit）→ 拒绝", (await patchSegmentBounds(job, { index: 3, startUnit: 25, endUnit: 22, reason: "x" }, {})).ok === false);
  check("⑤ 区间本来就没变 → applied:false（不白改）", (await patchSegmentBounds(job, { index: 3, startUnit: 21, endUnit: 30, reason: "x" }, {})).applied === false);
  check("⑥ 段号不存在 → 如实拒绝", (await patchSegmentBounds(job, { index: 99, endUnit: 1, reason: "x" }, {})).ok === false);
} finally {
  await fs.rm(jobDir(job), { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 定点补边界：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
