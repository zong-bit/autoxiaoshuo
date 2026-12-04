// 出片分组 / 动作分段 的合成用例（纯函数，不跑 LLM / Blender）。
//
// 覆盖（用户 2026-11-29）：
//   · 整段装得进 H3 单条上限（4–15s）→ **只分一组**（预演/正片同一条时间轴，不再有拼接缝）；
//   · 超过 15 秒才按顺序分组，每组仍落在 4–15 秒；
//   · 坐/躺 → 蹲/站 且落差 ≥0.3m → 生成 rolloff 动作段（下床/下台），不再当成"姿势库插值"；
//   · 相邻同向同速位移合成一段（白模只播一次）。
//
// 用法：node test/verify_shot_grouping.mjs
import { groupShots } from "../lib/shotPrompts.js";
import { planSegmentMotion, planPoseChanges, mergeMotionSpans } from "../lib/motionStage.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const shots = (arr) => arr.map((f, i) => ({ index: i + 1, frames: f }));

// ═══════════════ ① 10 秒段 → 一组（H3 一条出完）═══════════════
{
  const g = groupShots(shots([73, 39, 73, 56]), 24);   // 241 帧 ≈ 10.04s
  check("① 10 秒段只分 1 组", g.length === 1, JSON.stringify(g.map((x) => x.frames)));
  check("① 组内保留全部镜头", g[0].shots.length === 4 && g[0].frames === 241, JSON.stringify(g[0]?.shots.map((s) => s.frames)));
}
// 14 秒段（远/中/近/特写）→ 仍是一组
{
  const g = groupShots(shots([90, 90, 90, 66]), 24);   // 336 帧 = 14s
  check("① 14 秒段仍是一组", g.length === 1 && g[0].frames === 336, JSON.stringify(g.map((x) => x.frames)));
}
// ═══════════════ ② 超过单条上限 → 分组，且每组 4–15 秒 ═══════════════
{
  const g = groupShots(shots([124, 90, 73, 124, 56]), 24);  // 467 帧 ≈ 19.5s
  check("② 19.5 秒段被拆成多组", g.length > 1, JSON.stringify(g.map((x) => x.frames)));
  check("② 每组都在 4–15 秒", g.every((x) => x.frames >= 96 && x.frames <= 360), JSON.stringify(g.map((x) => (x.frames / 24).toFixed(1))));
  check("② 镜头顺序与帧数守恒", g.flatMap((x) => x.shots.map((s) => s.frames)).join(",") === "124,90,73,124,56");
}

// ═══════════════ ③ 下床/下台 → rolloff 动作段 ═══════════════
{
  const blocking = {
    actors: [{
      occupant: "宗馨薇",
      keys: [
        { t: 0, pos: [0, -2.35, 0.8], action: "Sit_Legs_Straight" },
        { t: 4, pos: [0.45, -2.35, 0], action: "Crouch_Idle_Loop" },
      ],
    }],
  };
  const spans = planSegmentMotion(blocking, { fps: 24 });
  check("③ 生成 rolloff 动作段", spans.length === 1 && spans[0].kind === "rolloff", JSON.stringify(spans.map((s) => s.kind)));
  check("③ 时长取走位表窗口（4s）", Math.abs(spans[0].seconds - 4) < 1e-6, JSON.stringify(spans[0]?.seconds));
  const poses = planPoseChanges(blocking);
  check("③ 不再重复记为「姿势库插值」", poses.length === 0, JSON.stringify(poses));
}
// 同高度换姿势（坐→蹲）→ 不是下床，不生成 rolloff
{
  const blocking = {
    actors: [{
      occupant: "甲",
      keys: [
        { t: 0, pos: [0, 0, 0], action: "Sit_Legs_Straight" },
        { t: 2, pos: [0, 0, 0], action: "Crouch_Idle_Loop" },
      ],
    }],
  };
  const spans = planSegmentMotion(blocking, { fps: 24 });
  check("③ 同高度换姿势不生成 rolloff", spans.length === 0, JSON.stringify(spans));
  check("③ 同高度换姿势仍记 pose-only", planPoseChanges(blocking).length === 1);
}

// ═══════════════ ④ 相邻同向位移合并成一段 ═══════════════
{
  const spans = mergeMotionSpans([
    { actor: "甲", kind: "walk", action: "walk_loop", from: [0, 0, 0], to: [0, 2, 0], t0: 0, t1: 2, meters: 2, motionMeters: 2, seconds: 2, frames: 48, speedMps: 1, nominalSpeed: 1.3, speedDrift: 0.77, why: "a" },
    { actor: "甲", kind: "walk", action: "walk_loop", from: [0, 2, 0], to: [0, 4, 0], t0: 2, t1: 4, meters: 2, motionMeters: 2, seconds: 2, frames: 48, speedMps: 1, nominalSpeed: 1.3, speedDrift: 0.77, why: "b" },
  ]);
  check("④ 两段同向位移合并为 1 段", spans.length === 1, JSON.stringify(spans.map((s) => [s.t0, s.t1])));
  check("④ 路径/时长/帧数相加", spans[0].to[1] === 4 && spans[0].seconds === 4 && spans[0].frames === 96, JSON.stringify(spans[0]));
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n=== 出片分组/动作分段用例：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
