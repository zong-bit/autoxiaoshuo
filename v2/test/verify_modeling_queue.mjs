// 3D 建模队列（2026-11-18 口径）：modelingQueue 纯函数 + collectModelingQueue 读盘。
// 口径：只判事实——场景表顺序＝剧本顺序；有参考图 / 已建完（_spec.json + 白模.blend）/ 正在建（running 任务）；
//   未建完且不在建 → queued；其中没参考图的另记 missingRefs（永远建不了，要人补图）。
//
// 覆盖：
//   ① 有图未建 → queued，hasRef=true；
//   ② 无图 → 同时在 queued 与 missingRefs；
//   ③ 已建完 → modeled（不进 queued）；
//   ④ 正在建 → running，且从 queued 移除；
//   ⑤ 顺序保持剧本顺序（场景表在前，段表补名去重、保持先后）；
//   ⑥ collectModelingQueue：按盘上产物判"已建完"，按 running 任务判"正在建"。
//
// 用法：node test/verify_modeling_queue.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { makeFixtureJob } from "./_fixture.mjs";
import { modelingQueue, collectModelingQueue } from "../lib/modelingQueue.js";
import { jobDir } from "../lib/paths.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const brief = (v) => JSON.stringify(v);

const SCENES = [
  { name: "院子", image: "uploads/院子.png" },
  { name: "巷子", image: "" },
  { name: "码头", image: "uploads/码头.png" },
];

hr("① 有图未建 → queued + hasRef=true");
{
  const q = modelingQueue({ scenes: [{ name: "院子", image: "uploads/院子.png" }] });
  const yard = q.queued.find((x) => x.scene === "院子");
  check("① 院子在排队，hasRef=true", yard?.hasRef === true, brief(yard));
  check("① 缺参考图为空、已建完为空", q.missingRefs.length === 0 && q.modeled.length === 0, brief(q.counts));
}

hr("② 无图 → missingRefs");
{
  const q = modelingQueue({ scenes: SCENES });
  check("② 巷子进 missingRefs", q.missingRefs.includes("巷子"), brief(q.missingRefs));
  check("② 巷子仍在 queued（hasRef=false）", q.queued.some((x) => x.scene === "巷子" && x.hasRef === false), brief(q.queued));
  check("② counts.missingRefs=1", q.counts.missingRefs === 1, brief(q.counts));
}

hr("③ 已建完 → modeled");
{
  const q = modelingQueue({ scenes: SCENES, modeledScenes: ["巷子"] });
  check("③ 巷子进 modeled", q.modeled.includes("巷子"), brief(q.modeled));
  check("③ 已建完的巷子不在 queued / missingRefs", !q.queued.some((x) => x.scene === "巷子") && !q.missingRefs.includes("巷子"), brief(q));
}

hr("④ 正在建 → running，且从 queued 移除");
{
  const q = modelingQueue({ scenes: SCENES, runningScenes: ["院子"] });
  check("④ 院子在 running", q.running.includes("院子"), brief(q.running));
  check("④ 院子不在 queued", !q.queued.some((x) => x.scene === "院子"), brief(q.queued));
  check("④ serial=1（串行）", q.serial === 1 && q.counts.running === 1, brief(q.counts));
}

hr("⑤ 顺序＝剧本顺序（场景表在前，段表补名去重）");
{
  const q = modelingQueue({
    scenes: SCENES,
    segments: [{ index: 2, scene: "巷子" }, { index: 3, scene: "天桥" }, { index: 4, scene: "院子" }],
    modeledScenes: ["码头"],
  });
  const order = q.queued.map((x) => x.scene).join(",");
  check("⑤ queued 顺序：院子→巷子→天桥", order === "院子,巷子,天桥", brief(order));
  check("⑤ 段表补进来的天桥无图 → missingRefs", q.missingRefs.join(",") === "巷子,天桥", brief(q.missingRefs));
  check("⑤ counts.total=4（排队 3 + 已建完 1）", q.counts.total === 4, brief(q.counts));
}

hr("⑥ collectModelingQueue：盘上产物 + running 任务");
{
  const jobId = makeFixtureJob("_verify_modeling_queue");
  await fs.mkdir(path.join(jobDir(jobId), "scene3d", "院子"), { recursive: true });
  await fs.writeFile(path.join(jobDir(jobId), "scene3d", "院子", "_spec.json"), "{}\n", "utf8");
  await fs.writeFile(path.join(jobDir(jobId), "scene3d", "院子", "院子-白模.blend"), "x\n", "utf8");
  await fs.writeFile(path.join(jobDir(jobId), "scenes-approval.json"), JSON.stringify({
    scenes: [{ name: "院子", image: "uploads/院子.png" }, { name: "巷子", image: "uploads/巷子.png" }, { name: "码头", image: "" }],
  }), "utf8");
  await fs.writeFile(path.join(jobDir(jobId), "segments.json"), JSON.stringify({ segments: [{ index: 1, scene: "院子" }] }), "utf8");
  const q = await collectModelingQueue(jobId, {
    tasks: [{ kind: "previs:model", status: "running", meta: { scene: "巷子" } }, { kind: "cycle:render", status: "running", meta: {} }],
  });
  check("⑥ 院子（_spec+blend 都在）→ modeled", q.modeled.join(",") === "院子", brief(q.modeled));
  check("⑥ 巷子（running 任务）→ running", q.running.join(",") === "巷子", brief(q.running));
  check("⑥ 码头（无图）→ missingRefs", q.missingRefs.join(",") === "码头", brief(q.missingRefs));
  check("⑥ 只认 previs:model 任务（出片任务不算）", q.counts.running === 1, brief(q.counts));
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n==================== 结果 ====================`);
console.log(`=== 3D 建模队列验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
