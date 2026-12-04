// 剧本化独立流程验证（2026-10-20）：阶段门禁、落盘、修改意见、删除、与任务列表隔离。
// **不调用 LLM**（runner 注入假实现）、不出图/出片。
//
// 用法：node test/verify_script_flow.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir } from "../lib/paths.js";
import {
  createScriptProject, getScriptProject, listScriptProjects, runScriptStage,
  confirmScriptStage, reviseScriptStage, deleteScriptProject, nextAction,
} from "../lib/scriptProject.js";
import { listJobs } from "../lib/jobList.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

const SOURCE = `第一章 楼道\n阿萤提着水桶上楼，黎叔在门口抽烟。黎叔说：新来的？阿萤没答。\n\n第二章 修车摊\n老周的手抖，修不了阿萤的义腿。阿萤自己拧紧了螺丝。`;
// 骨架这一步**定集数**（2026-10-26）：必须写 `本片集数：N`，且分集表恰好 N 行（集号 1..N）。
const runner = async ({ stage, episode, facts }) => ({
  ok: true,
  data: {
    text: stage === "skeleton"
      ? `# 故事骨架\n\n## 分集大纲\n\n本片集数：2\n\n| 集号 | 标题 | 时长 |\n| --- | --- | --- |\n| 1 | 楼道相遇 | 60s |\n| 2 | 修车摊 | 60s |\n`
      : `# ${stage}${episode ? `-${episode}` : ""} 产物\n\n${facts.length} 条材料`,
  },
});

async function main() {
  hr("① 建项目");
  const created = await createScriptProject({ title: "测试剧本", source: SOURCE, episodes: 2, seconds: 60, style: "写实" });
  check("① 创建成功", created.ok && /^scr-/.test(created.project.id), JSON.stringify(created.error || ""));
  const id = created.project.id;
  check("① 初始下一步＝章节事件", nextAction(created.project).stage === "events");
  const tooLong = await createScriptProject({ source: "字".repeat(100001), episodes: 1, seconds: 60 });
  check("① 原文超上限 → 如实拒绝", tooLong.ok === false && String(tooLong.error).includes("超过单次上限"));

  hr("② 阶段门禁：没确认不能进下一步");
  const earlySkeleton = await runScriptStage(id, { stage: "skeleton", runner });
  check("② 事件未确认 → 骨架拒绝", earlySkeleton.ok === false && String(earlySkeleton.error).includes("还没确认"), JSON.stringify(earlySkeleton.error));
  const earlyEp = await runScriptStage(id, { stage: "episodes", episode: 1, runner });
  check("② 策略未确认 → 逐集拒绝", earlyEp.ok === false && String(earlyEp.error).includes("改编策略"), JSON.stringify(earlyEp.error));

  hr("③ 跑事件 → 确认 → 骨架 → 确认 → 策略 → 确认");
  const ev = await runScriptStage(id, { stage: "events", runner });
  check("③ 事件跑成功并落盘", ev.ok && ev.file === "events.md", JSON.stringify(ev.error || ""));
  const confirmEarly = await confirmScriptStage(id, { stage: "events" });
  check("③ ready 才能确认（跑完即 ready）", confirmEarly.ok === true, JSON.stringify(confirmEarly.error || ""));
  const sk = await runScriptStage(id, { stage: "skeleton", runner });
  check("③ 骨架跑成功", sk.ok, JSON.stringify(sk.error || ""));
  await confirmScriptStage(id, { stage: "skeleton" });
  const st = await runScriptStage(id, { stage: "strategy", runner });
  check("③ 策略跑成功", st.ok, JSON.stringify(st.error || ""));
  await confirmScriptStage(id, { stage: "strategy" });

  hr("④ 逐集：必须按顺序，前一集确认后才能写下一集");
  const ep1 = await runScriptStage(id, { stage: "episodes", episode: 1, runner });
  check("④ 第 1 集跑成功", ep1.ok && ep1.file === "episodes/ep001.md", JSON.stringify(ep1.error || ""));
  const ep2Early = await runScriptStage(id, { stage: "episodes", episode: 2, runner });
  check("④ 第 1 集未确认 → 第 2 集拒绝", ep2Early.ok === false && String(ep2Early.error).includes("按顺序"), JSON.stringify(ep2Early.error));
  await confirmScriptStage(id, { stage: "episodes", episode: 1 });
  const ep2 = await runScriptStage(id, { stage: "episodes", episode: 2, runner });
  check("④ 第 2 集跑成功", ep2.ok, JSON.stringify(ep2.error || ""));

  hr("⑤ 要求修改：记下意见，下次 run 带上");
  const rev = await reviseScriptStage(id, { stage: "episodes", episode: 2, note: "结尾要落到阿萤的手上" });
  check("⑤ 修改意见已记录", rev.ok && rev.project.stages.episodes.items[1].note.includes("阿萤的手"));
  let seenNote = "";
  const rerun = await runScriptStage(id, {
    stage: "episodes", episode: 2,
    runner: async ({ facts }) => { seenNote = facts.join("\n"); return { ok: true, data: { text: "改后的第 2 集" } }; },
  });
  check("⑤ 重跑时把修改意见带给模型", rerun.ok && seenNote.includes("结尾要落到阿萤的手上"), seenNote.includes("用户修改意见") ? "含意见" : "缺意见");
  const reviseEmpty = await reviseScriptStage(id, { stage: "episodes", episode: 2, note: "" });
  check("⑤ 不写改什么 → 拒绝", reviseEmpty.ok === false);

  hr("⑥ 详情 / 列表 / 与任务列表隔离");
  const detail = await getScriptProject(id);
  check("⑥ 详情含四个阶段正文", detail.ok && detail.outputs.events.includes("events") && detail.outputs.episodes.length === 2, JSON.stringify({ episodes: detail.outputs.episodes?.length }));
  const list = await listScriptProjects();
  check("⑥ 列表里能看到该项目", list.ok && list.items.some((i) => i.id === id), `count=${list.items?.length}`);
  const jobs = await listJobs({}, () => false);
  check("⑥ 任务列表**不**包含 scr- 项目", jobs.ok && jobs.jobs.every((j) => !String(j.id).startsWith("scr-")), `jobs=${jobs.jobs?.length}`);

  hr("⑦ 删除（直接删）");
  const del = await deleteScriptProject(id);
  check("⑦ 删除成功", del.ok === true);
  const gone = await getScriptProject(id);
  check("⑦ 删除后读不到", gone.ok === false && gone.notFound === true);
  const missing = await fs.stat(jobDir(id)).then(() => true).catch(() => false);
  check("⑦ 目录已移除", missing === false);

  const pass = results.filter((r) => r.ok).length;
  console.log(`\n==================== 结果 ====================`);
  console.log(`=== 剧本化流程验证：${pass}/${results.length} 通过 ===`);
  if (results.some((r) => !r.ok)) process.exit(1);
}

main().catch(async (error) => {
  console.error("验证脚本异常：", error);
  process.exit(1);
});
