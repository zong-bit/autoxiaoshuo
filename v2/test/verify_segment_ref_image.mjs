// 「段参考图清单必须认**直接文件引用**」验证（零提交、隔离临时目录）。
//
// 用户报障（2026-10-07）：「第一段应该是写的有起始帧，但是实际上并没有生成，这应该是个 bug 吧」。
// 真相（实测 job-0e26c2）：开场锚 `segments/1/frame.png` **真的出了**——盘上 3,669,712 字节、ffprobe
// 出 1920×1024；media.js 出完会往该段 refs.json **追加** `{type:"file", file:"segments/1/frame.png", name:"初始帧"}`
// （出片时也按这条路径当参考图注入，出片是用上了的）。
// 但 segmentStatus 组装「本段参考图清单」时**只走三张表**（`TABLES[ref.type]`）→ `type:"file"` 没有对应表 →
// `file` 永远空、`ready` 永远 false → 界面显示「初始帧没出图」、`refsReady` 永远 false、
// 段状态卡在「已细化·待出图」（jobList 的 stage 也跟着停在 refined）。
// 修法（**唯一一处**，state.js）：没有表、但 ref 自带 `file` 的，就按那条路径如实确认文件在不在。
//
// 断言：
//   ① `type:"file"` 直路径条目 → 清单里 file 就是那条路径、ready 如实；
//   ② 挂三张表的条目照旧走表（不退化）；
//   ③ 三条都就绪 → refsReady=true、step 含「参考图就绪」、jobList stage=images（「已出图·待出片」）；
//   ④ frame.png 不在盘上 → 该条 ready=false、refsReady=false（如实，不假装）；
//   ⑤ refs.json 里没有直接文件引用时，不会凭空多出条目。
import { makeFixtureJob } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { jobDir, stateFile } from "../lib/paths.js";
import { segmentStatus, writeState } from "../lib/state.js";
import { summarizeJob } from "../lib/jobList.js";
import { checkOpeningFrameConflict } from "../lib/media.js";

const JOB = makeFixtureJob("_verify_seg_ref");
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const img = (st, name) => (st.segments[0].images || []).find((i) => i.name === name) || null;

// 造一个"第 1 段"：两张挂表的图（真文件）+ 一张开场锚（直接文件引用，真文件）+ 提示词。
async function buildFixture({ withFrameFile = true, withFileRef = true } = {}) {
  await writeState(JOB, "roles.json", { characters: [{ name: "宗馨薇", image: { id: "role-zong", file: "uploads/宗馨薇.png" } }] });
  await writeState(JOB, "scenes.json", { scenes: [{ name: "雾港街道", image: { id: "scene-street", file: "uploads/雾港街道.png" } }] });
  await writeState(JOB, "segments.json", { segments: [{ index: 1, scene: "雾港街道", estSeconds: 12 }] });
  await fs.mkdir(path.join(jobDir(JOB), "uploads"), { recursive: true });
  await fs.writeFile(stateFile(JOB, "uploads/宗馨薇.png"), "role-bytes");
  await fs.writeFile(stateFile(JOB, "uploads/雾港街道.png"), "scene-bytes");
  await fs.mkdir(path.join(jobDir(JOB), "segments/1"), { recursive: true });
  await fs.writeFile(stateFile(JOB, "segments/1/prompt.h3.txt"), "提示词");
  const frameAbs = stateFile(JOB, "segments/1/frame.png");
  if (withFrameFile) await fs.writeFile(frameAbs, "frame-bytes");
  else await fs.rm(frameAbs, { force: true });
  await writeState(JOB, "segments/1/refs.json", {
    segment: 1,
    refs: [
      { name: "宗馨薇", type: "character" },
      { name: "雾港街道", type: "scene" },
      ...(withFileRef ? [{ type: "file", file: "segments/1/frame.png", name: "初始帧", usage: "本段开场构图与起始动作（合成图，作为参考图之一）" }] : []),
    ],
    missing: [],
  });
}

async function main() {
  hr("① 开场锚是「直接文件引用」（type:\"file\"）——必须被认出来");
  await buildFixture();
  const st = await segmentStatus(JOB, {});
  const frame = img(st, "初始帧");
  check("①-1 清单里有「初始帧」这一条（不是被丢掉）", Boolean(frame), JSON.stringify(st.segments[0].images));
  check("①-2 它的 file **就是 refs.json 里写的路径**（以前这里是空字符串 → 界面看着像「没出图」）",
    frame?.file === "segments/1/frame.png", `file=${JSON.stringify(frame?.file)}`);
  check("①-3 文件真在盘上 → ready=true（如实，不是一律 false）", frame?.ready === true, `ready=${frame?.ready}`);

  hr("② 挂三张表的条目照旧走表（不退化）");
  check("②-1 character 走 roles.json 的 image.file 且 ready=true",
    img(st, "宗馨薇")?.file === "uploads/宗馨薇.png" && img(st, "宗馨薇")?.ready === true,
    JSON.stringify(img(st, "宗馨薇")));
  check("②-2 scene 走 scenes.json 的 image.file 且 ready=true",
    img(st, "雾港街道")?.file === "uploads/雾港街道.png" && img(st, "雾港街道")?.ready === true,
    JSON.stringify(img(st, "雾港街道")));

  hr("③ 三条都就绪 → refsReady / 段状态 / 任务 stage 全都对得上");
  const sum = await summarizeJob(JOB, {}, () => false);
  check("③-1 refsReady=true（以前被那条永远 false 拖成 false）", st.segments[0].has.refsReady === true, `refsReady=${st.segments[0].has.refsReady}`);
  check("③-2 step 含「参考图就绪」", String(st.segments[0].step).includes("参考图就绪"), `step=${st.segments[0].step}`);
  check("③-3 jobList 的 stage=images（「已出图·待出片」）——以前停在 refined",
    sum.segments[0].stage === "images" && sum.segments[0].stageLabel === "已出图·待出片",
    `stage=${sum.segments[0].stage} label=${sum.segments[0].stageLabel}`);

  hr("④ 开场锚文件不在盘上 → 如实标未就绪（不假装）");
  await buildFixture({ withFrameFile: false });
  const st2 = await segmentStatus(JOB, {});
  const sum2 = await summarizeJob(JOB, {}, () => false);
  check("④-1 该条 file 仍是那条路径、但 ready=false",
    img(st2, "初始帧")?.file === "segments/1/frame.png" && img(st2, "初始帧")?.ready === false,
    JSON.stringify(img(st2, "初始帧")));
  check("④-2 refsReady=false、stage 回到 refined（如实反映「图还没就绪」）",
    st2.segments[0].has.refsReady === false && sum2.segments[0].stage === "refined",
    `refsReady=${st2.segments[0].has.refsReady} stage=${sum2.segments[0].stage}`);

  hr("⑤ refs.json 里没有直接文件引用 → 不凭空多条");
  await buildFixture({ withFileRef: false });
  const st3 = await segmentStatus(JOB, {});
  check("⑤-1 清单只有 2 条（表里的那两条），没有多出来的空条目",
    (st3.segments[0].images || []).length === 2 && !img(st3, "初始帧"),
    JSON.stringify(st3.segments[0].images.map((i) => [i.type, i.name])));

  hr("⑥ 开场锚不许和用户给的起始帧重复（checkOpeningFrameConflict）");
  // 场景：第 1 段 refs.json 已引用**用户提供的文件图**（本章起始帧）→ 再合成 frame:1 必须被拦下（要理由才放行）。
  await buildFixture({ withFileRef: true });
  await writeState(JOB, "segments/1/refs.json", {
    refs: [
      { name: "电子悬赏屏前", type: "scene" },
      { name: "本章起始帧", type: "file", file: "uploads/本章起始帧.png", source: "user" },
      { type: "file", file: "segments/1/frame.png", name: "初始帧" },
    ],
  });
  const blocked = await checkOpeningFrameConflict(JOB, 1, {});
  check("⑥-1 有用户文件引用 → 不拦，但如实列出那张图",
    blocked.ok === true && (blocked.files || []).includes("uploads/本章起始帧.png"),
    JSON.stringify(blocked).slice(0, 200));
  const allowed = await checkOpeningFrameConflict(JOB, 1, { reason: "用户那张是上一章尾帧，构图不衔接本段开场" });
  // 2026-10-14 放宽（用户明确）：程序**不再拦**合成（"该不该合成"由导演/模型决定）——只**如实提示**。
  // 所以这里断言"**不拦 + 有提示**"（旧版是"拒"）。
  check("⑥-2 不再拦（ok:true），但如实给出提示（合成与否由导演决定）",
    allowed.ok === true && /提示/.test(String(allowed.warn || "")));
  const other = await checkOpeningFrameConflict(JOB, 2, {});
  check("⑥-3 只看第 1 段（段 2 不受该闸门约束）", other.ok === true);

  console.log(`\n=== 「段参考图清单认直接文件引用」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exitCode = 1;
});
