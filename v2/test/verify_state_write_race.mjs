// 「同一份 state 的并发写」回归（用户 2026-10-13 定，真事故 job-e6d0c1）。
//
// 事故：13:03:31.87x **同一毫秒**里 `patch_segment_bounds` 与一个 `updateState(qc:segment)` 各写一次
//   `segments.json`——两者临时名都是 `…tmp-<pid>-<Date.now()>`，**撞同名临时文件**：先 rename 的把它搬走，
//   后 rename 的拿到 `ENOENT: no such file or directory, rename '…tmp-…' -> '…segments.json'` → 整任务 crashed。
// 两条修法各锁一项：
//   ① state.writeState 的临时名**逐次唯一**（加进程内自增序号）→ 同名碰撞不可能（本测试断言：并发写全部成功、无残留 tmp）。
//   ② 执行器（patch_segment_bounds / set_segment_duration / restructure_segments）**整段上锁**（state.withStateLock，
//      与 updateState 互斥）→ 不再"各拿旧快照写回、后写覆盖先写"（本测试断言：并发 updateState 的自增**一个不丢**）。
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir } from "../lib/paths.js";
import { writeState, readState, updateState } from "../lib/state.js";
import { patchSegmentBounds } from "../lib/segmentRestructure.js";

let pass = 0; let fail = 0;
const check = (name, ok, detail = "") => {
  if (ok) { pass += 1; console.log(`  ✅ ${name}`); } else { fail += 1; console.log(`  ❌ ${name}${detail ? `  —— ${detail}` : ""}`); }
};

const job = `state-race-${Date.now()}`;
try {
  await fs.mkdir(jobDir(job), { recursive: true });

  // ① 并发裸写同一份文件：全部成功（唯一临时名 → 不撞名、不 ENOENT），且盘上读得回、无残留 tmp。
  const N = 60;
  const writes = await Promise.allSettled(
    Array.from({ length: N }, (_, i) => writeState(job, "segments.json", { segments: [], writer: i })),
  );
  const rejected = writes.filter((w) => w.status === "rejected");
  check(`① ${N} 个并发 writeState 全部成功（无 ENOENT）`, rejected.length === 0, rejected[0]?.reason?.message || "");
  check("① 盘上仍可正常读回 JSON", (await readState(job, "segments.json")).ok === true);
  const leftovers = (await fs.readdir(jobDir(job))).filter((n) => n.includes(".tmp-"));
  check("① 无残留临时文件（每个 tmp 都被 rename 走）", leftovers.length === 0, leftovers.join(","));

  // ② 并发「updateState 自增」+「patch_segment_bounds」：上锁后两者互斥 → 自增一个不丢、定点改动也落盘。
  await writeState(job, "segments.json", {
    marker: 0,
    segments: [
      { index: 1, segId: "seg-1", startUnit: 1, endUnit: 10, scene: "A", estSeconds: 15 },
      { index: 2, segId: "seg-2", startUnit: 12, endUnit: 20, scene: "A", estSeconds: 15 },
      { index: 3, segId: "seg-3", startUnit: 21, endUnit: 30, scene: "B", estSeconds: 15 },
    ],
  });
  const M = 25;
  const bump = Array.from({ length: M }, () => updateState(job, "segments.json", (data) => ({ ...data, marker: Number(data?.marker || 0) + 1 })));
  const patch = patchSegmentBounds(job, { index: 1, endUnit: 11, reason: "第 11 句是本段收尾（并发回归）" }, {});
  const all = await Promise.allSettled([...bump, patch]);
  const bad = all.filter((r) => r.status === "rejected");
  const after = (await readState(job, "segments.json")).data;
  check("② 并发（自增 + 定点）无异常", bad.length === 0, bad[0]?.reason?.message || "");
  check(`② 自增一个不丢（marker=${M}）——没有"旧快照覆盖新改动"`, Number(after.marker) === M, `实际 marker=${after.marker}`);
  check("② 定点补边界同时落盘（第 1 段 1–11）", Number(after.segments[0].endUnit) === 11);
  check("② 段数与其余段未受影响", after.segments.length === 3 && Number(after.segments[1].startUnit) === 12);

  // ③ 定点工具不再直接暴露"裸写"：patchSegmentBounds 与 updateState 同一把锁（键＝绝对文件路径）。
  const leftover2 = (await fs.readdir(jobDir(job))).filter((n) => n.includes(".tmp-"));
  check("③ 全程无残留临时文件", leftover2.length === 0, leftover2.join(","));
} finally {
  await fs.rm(jobDir(job), { recursive: true, force: true }).catch(() => {});
}

console.log(`\n=== 并发写同一份 state：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
