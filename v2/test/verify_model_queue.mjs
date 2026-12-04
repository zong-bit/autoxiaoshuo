// 白模排队（2026-11-18 口径）：pickNextSceneToModel 纯函数的分支覆盖。
// 口径：**场景表优先**（scenes-approval.json 的 scenes，剧本顺序）；场景表不足时并入段里出现的场景名；
//   能不能建只看三件事——有参考图 / 没建完 / 不在建（**不要求有段、有镜头、有走位**）；
//   建模**串行**（用户 2026-11-18 定：一次只建一个场景）。
//
// 覆盖：
//   ① 两个场景都有参考图、都没建 → 第一次只挑第 1 个；第 1 个标成 running 后第二次不再挑（串行）；
//   ② 场景表里有参考图、但**没有任何段** → 仍能被挑中（segment 给 0）；
//   ③ 没参考图的场景跳过（缺图 / 没有 image 字段 / 不在场景表）；
//   ④ 已建完（_spec.json + -白模.blend 都在，由 modeledScenes 给出）跳过；
//   ⑤ 空输入/无候选 → null，不抛异常。
//
// 用法：node test/verify_model_queue.mjs
import "./_fixture.mjs";
import { makeFixtureJob } from "./_fixture.mjs";
import { pickNextSceneToModel } from "../lib/cycle.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const brief = (v) => JSON.stringify(v);

// 夹具任务（_fixture 已把数据目录指到临时区；这里只验证"现场无段也能选场景"这条真实用法）。
const fixtureJob = makeFixtureJob("_verify_model_queue");

// 场景表（数组顺序＝剧本顺序），两场都有参考图。
const SCENES = ["院子", "巷子"];
const ROWS = [
  { name: "院子", image: "uploads/院子.png" },
  { name: "巷子", image: "uploads/巷子.png" },
];

hr(`① 串行：第一次只挑第 1 个；第 1 个在跑时不再挑（job=${fixtureJob}）`);
{
  const first = pickNextSceneToModel({ scenes: SCENES, approvalRows: ROWS });
  check("① 两个都可建 → 挑剧本顺序第一个（院子）", first?.scene === "院子", brief(first));
  check("① 场景表场景没有段 → segment 给 0（返回结构不变）", first?.segment === 0, brief(first));
  const second = pickNextSceneToModel({ scenes: SCENES, approvalRows: ROWS, runningScenes: ["院子"] });
  check("① 已有 1 个在跑 → 不再挑第二个（串行）", second === null, brief(second));
  // 把并发上限（仅测试注入）放到 2 才会挑下一个：证明挡住第二个的正是"串行"这条口径。
  const two = pickNextSceneToModel({ scenes: SCENES, approvalRows: ROWS, runningScenes: ["院子"], parallel: 2 });
  check("① parallel=2 时才挑巷子（差别只在串行）", two?.scene === "巷子", brief(two));
}

hr("② 只有参考图、没有任何段 → 照样能建");
{
  const got = pickNextSceneToModel({
    scenes: ["码头"], segments: [], approvalRows: [{ name: "码头", image: "uploads/码头.png" }],
  });
  check("② 段表为空也能挑中，segment=0", got?.scene === "码头" && got?.segment === 0, brief(got));
  const tableFirst = pickNextSceneToModel({
    scenes: ["码头"], segments: [{ index: 3, scene: "巷子" }],
    approvalRows: [{ name: "码头", image: "a.png" }, { name: "巷子", image: "b.png" }],
  });
  check("② 场景表排在段表之前（选码头，不被段号提前）", tableFirst?.scene === "码头", brief(tableFirst));
  const merged = pickNextSceneToModel({
    scenes: ["院子"], segments: [{ index: 5, scene: "巷子" }, { index: 7, scene: "巷子" }],
    approvalRows: ROWS, modeledScenes: ["院子"],
  });
  check("② 场景表不足时并入段里的场景名（巷子，segment=5）", merged?.scene === "巷子" && merged?.segment === 5, brief(merged));
}

hr("③ 没参考图的跳过");
{
  const got = pickNextSceneToModel({
    scenes: ["桥洞", "阁楼", "码头"],
    approvalRows: [{ name: "桥洞", image: "" }, { name: "阁楼" }, { name: "码头", image: "uploads/码头.png" }],
  });
  check("③ image 为空 / 没有 image 字段 → 跳过，选码头", got?.scene === "码头", brief(got));
  const none = pickNextSceneToModel({ scenes: ["桥洞"], approvalRows: [{ name: "桥洞", image: "" }] });
  check("③ 全都没图 → null", none === null, brief(none));
  const notInTable = pickNextSceneToModel({ scenes: ["不存在的场景"], approvalRows: ROWS });
  check("③ 场景表里没有这条（=没有参考图）→ null", notInTable === null, brief(notInTable));
}

hr("④ 已建完（_spec + 白模都在）跳过");
{
  const got = pickNextSceneToModel({ scenes: SCENES, approvalRows: ROWS, modeledScenes: ["院子"] });
  check("④ 已建完的院子跳过 → 巷子", got?.scene === "巷子", brief(got));
  const allDone = pickNextSceneToModel({ scenes: SCENES, approvalRows: ROWS, modeledScenes: ["院子", "巷子"] });
  check("④ 都建完 → null", allDone === null, brief(allDone));
}

hr("⑤ 空输入 / 无候选");
{
  check("⑤ 全空 → null，不抛异常", pickNextSceneToModel({}) === null);
  check("⑤ 场景表为空 → null", pickNextSceneToModel({ scenes: [], approvalRows: ROWS }) === null);
  check("⑤ 段号非整数被忽略（且场景表为空）→ null", pickNextSceneToModel({
    segments: [{ index: "x", scene: "巷子" }], approvalRows: ROWS,
  }) === null);
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n==================== 结果 ====================`);
console.log(`=== 白模排队 / 场景选择验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
