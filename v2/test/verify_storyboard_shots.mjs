// 「分镜图＝逐镜多张（一镜一张、同视角复用）」验证（零提交 ComfyUI；隔离临时目录）。
//
// 用户 2026-10-09 定：**每一镜肯定是单张图**（一段 15 秒 4 镜＝4 张；同视角复用时**不重复出图**）；
// 环境图可省、用位置关系图代替；每张分镜另配角色图。程序侧要认的形状：
//   `segments/<n>/storyboard.json` = `{"storyboards":[{prompt, refs, shots}]}`
//   `call_media` key = `storyboard:<段号>[:<第几张>]` → 落 `segments/<n>/storyboard-<k>.png`
//
// 断言：
//   ① `buildAnchorPlans`：数组 → 逐镜多张；frame 与 storyboards 同给 → **优先分镜图**、frame 列进 dropped；
//      旧单张形状仍落回单张；只有 frame → frame 有值；prompt 为空的那项被丢掉（不造假张）。
//   ② `resolveEditTarget`：取第 k 张、落盘名 `storyboard-<k>.png`、`shots` 如实带出；越界**如实失败**（不造假）。
//   ③ 旧单张文件 → 落盘名仍是 `storyboard.png`（兼容不破坏）。
import { makeFixtureJob } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir, stateFile } from "../lib/paths.js";
import { writeState } from "../lib/state.js";
import { buildAnchorPlans } from "../lib/enrich.js";
import { resolveEditTarget } from "../lib/media.js";

const JOB = makeFixtureJob("_verify_sb_shots");
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

async function main() {
  hr("① buildAnchorPlans：开场锚产物形状（纯函数）");
  const a = buildAnchorPlans({
    storyboards: [
      { prompt: "A", refs: [{ type: "scene", name: "雾港街道" }], shots: [1, 3] },
      { prompt: "B", refs: [{ type: "character", name: "宗馨薇" }], shots: [2] },
    ],
  });
  check("①-1 数组 → 逐镜多张（2 张），frame 为空",
    a.storyboard?.storyboards?.length === 2 && a.frame === null, JSON.stringify(a));
  check("①-2 每张的 shots 如实带出（第 1 张 shots=[1,3]）",
    JSON.stringify(a.storyboard.storyboards[0].shots) === "[1,3]", JSON.stringify(a.storyboard.storyboards[0].shots));
  check("①-3 没有冲突 → dropped 为空", a.dropped.length === 0, JSON.stringify(a.dropped));

  const b = buildAnchorPlans({ frame: { prompt: "F", refs: [] }, storyboards: [{ prompt: "A", refs: [], shots: [1] }] });
  check("①-4 frame 与 storyboards 同给 → 优先分镜图、frame 进 dropped",
    Boolean(b.storyboard) && b.frame === null && b.dropped.includes("frame"), JSON.stringify(b.dropped));

  const c = buildAnchorPlans({ storyboard: { prompt: "旧单张", refs: [] } });
  check("①-5 旧单张形状仍兼容（落回单张，不是数组）",
    c.storyboard?.prompt === "旧单张" && !Array.isArray(c.storyboard.storyboards), JSON.stringify(c.storyboard));

  const d = buildAnchorPlans({ frame: { prompt: "F", refs: [] } });
  check("①-6 只有 frame → frame 有值、storyboard 为空", d.frame?.prompt === "F" && d.storyboard === null);

  const e = buildAnchorPlans({ storyboards: [{ prompt: "" }, { prompt: "B", shots: [] }] });
  check("①-7 prompt 为空的那项被丢掉（不造假张）",
    e.storyboard?.storyboards?.length === 1 && e.storyboard.storyboards[0].prompt === "B", JSON.stringify(e.storyboard));

  hr("② resolveEditTarget：逐镜多张的取张与落盘路径");
  await fs.mkdir(path.join(jobDir(JOB), "uploads"), { recursive: true });
  await fs.mkdir(path.join(jobDir(JOB), "segments/1"), { recursive: true });
  await fs.writeFile(stateFile(JOB, "uploads/scene.png"), "scene-bytes");
  const refs = [{ type: "file", file: "uploads/scene.png", name: "场景" }];
  await writeState(JOB, "segments/1/storyboard.json", {
    segment: 1,
    storyboards: [
      { prompt: "A", refs, shots: [1, 3] },
      { prompt: "B", refs, shots: [2] },
    ],
  });
  const r1 = await resolveEditTarget(JOB, "storyboard:1");
  const r2 = await resolveEditTarget(JOB, "storyboard:1:2");
  const r3 = await resolveEditTarget(JOB, "storyboard:1:3");
  check("②-1 第 1 张：prompt=A（不写第几张＝第 1 张）", r1.ok && r1.prompt === "A", r1.ok ? r1.prompt : r1.error);
  check("②-2 第 1 张落盘名 segments/1/storyboard-1.png",
    r1.outRel === "segments/1/storyboard-1.png", r1.outRel);
  check("②-3 第 2 张：prompt=B、shots=[2]、落盘 segments/1/storyboard-2.png",
    r2.ok && r2.prompt === "B" && JSON.stringify(r2.shots) === "[2]" && r2.outRel === "segments/1/storyboard-2.png",
    JSON.stringify({ prompt: r2.prompt, shots: r2.shots, outRel: r2.outRel }));
  check("②-4 越界（第 3 张，共 2 张）→ 如实失败、不造假",
    r3.ok === false && String(r3.error).includes("第 3 张"), r3.error);

  hr("③ 旧单张形状：落盘名不变（兼容）");
  await writeState(JOB, "segments/1/storyboard.json", { segment: 1, prompt: "旧单张", refs });
  const r4 = await resolveEditTarget(JOB, "storyboard:1");
  check("③-1 旧单张 → segments/1/storyboard.png、prompt 原样",
    r4.ok && r4.prompt === "旧单张" && r4.outRel === "segments/1/storyboard.png", r4.outRel);

  console.log(`\n=== 「分镜图逐镜多张」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exitCode = 1;
});
