// P6 验证（2026-10-20）：3D 预演规格的结构校验 + 路径级原子编辑。
//   · applyJsonOps：add/replace/remove，**整批全成全败**，禁原型键；
//   · validateShotsManifest：机位名 / 帧数 / 走位关键帧缺 pos 在落盘前就拦住；
//   · patchPrevisSpace：按路径改 space.json，改完整体校验；非法改动**不落盘**。
// 全程零 LLM、零 Blender、零 ComfyUI。
//
// 用法：node test/verify_previs_schema.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import { jobDir, stateFile } from "../lib/paths.js";
import { readState, writeState } from "../lib/state.js";
import { applyJsonOps } from "../lib/jsonOps.js";
import { patchPrevisSpace } from "../lib/previsSpace.js";
import { validateShotsManifest } from "../lib/previsShots.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const JOB = `previs-schema-${Date.now().toString(36)}`;
const SCENE = "测试院子";

async function main() {
  await fs.rm(jobDir(JOB), { recursive: true, force: true });
  await fs.mkdir(jobDir(JOB), { recursive: true });

  hr("① applyJsonOps：路径编辑与整批回滚");
  const doc = { boxes: [{ name: "地面", center: [0, 0, 0], size: [10, 10, 0.1] }, { name: "墙", center: [3, 0, 1.5], size: [0.2, 6, 3] }], note: "" };
  const moved = applyJsonOps(doc, [{ path: ["boxes", 1, "center"], op: "replace", value: [2, 0, 1.5] }]);
  check("① replace 指定字段", moved.ok && moved.doc.boxes[1].center[0] === 2, JSON.stringify(moved.errors));
  check("① 原对象不被改动", doc.boxes[1].center[0] === 3);
  const appended = applyJsonOps(doc, [{ path: ["boxes", "-"], op: "add", value: { name: "新盒", center: [0, 0, 1], size: [1, 1, 1] } }]);
  check("① 数组末尾追加（path 用 \"-\"）", appended.ok && appended.doc.boxes.length === 3);
  const removed = applyJsonOps(doc, [{ path: ["boxes", 1], op: "remove" }]);
  check("① remove 数组项", removed.ok && removed.doc.boxes.length === 1);
  const badBatch = applyJsonOps(doc, [
    { path: ["boxes", 0, "center"], op: "replace", value: [1, 0, 0] },
    { path: ["boxes", 9, "center"], op: "replace", value: [0, 0, 0] },
  ]);
  check("① 一条非法 → 整批不生效", badBatch.ok === false && badBatch.doc === undefined, JSON.stringify(badBatch.errors));
  const proto = applyJsonOps(doc, [{ path: ["__proto__", "polluted"], op: "add", value: 1 }]);
  check("① 拒绝原型键", proto.ok === false && String(proto.errors.join()).includes("非法键"));

  hr("② validateShotsManifest：落盘前拦住坏镜头表");
  const good = {
    name: "seg1-10s", width: 608, height: 352, fps: 24, picked: 1,
    shots: [{ camera: "cam-A", frames: 120, move: "push" }, { camera: "cam-B", frames: 120, move: "none" }],
    blocking: { fps: 24, durationSeconds: 10, actors: [{ occupant: "阿萤", keys: [{ t: 0, pos: [0, 0, 0] }, { t: 5, pos: [1, 0, 0] }] }] },
  };
  const g = validateShotsManifest(good, { cameraIds: ["cam-A", "cam-B"], requireShots: true });
  check("② 正常镜头表通过", g.ok, JSON.stringify(g.errors));
  const badCam = validateShotsManifest({ ...good, shots: [{ camera: "cam-Z", frames: 120 }] }, { cameraIds: ["cam-A"] });
  check("② 机位不存在 → 拒绝并列出可用机位", !badCam.ok && badCam.errors.some((e) => e.includes("不在本场景机位表里") && e.includes("cam-A")), JSON.stringify(badCam.errors));
  const zeroFrames = validateShotsManifest({ ...good, shots: [{ camera: "cam-A", frames: 0 }] }, { cameraIds: ["cam-A"] });
  check("② frames=0 → 拒绝", !zeroFrames.ok && zeroFrames.errors.some((e) => e.includes("frames 必须是正整数")), JSON.stringify(zeroFrames.errors));
  const badBlocking = validateShotsManifest({ ...good, blocking: { actors: [{ occupant: "阿萤", keys: [{ t: 1, pos: [0, 0] }] }] } }, { cameraIds: ["cam-A", "cam-B"] });
  check("② 走位关键帧 pos 不是三元组 → 拒绝", !badBlocking.ok && badBlocking.errors.some((e) => e.includes("pos 必须是 3 个数字")), JSON.stringify(badBlocking.errors));
  const emptyShots = validateShotsManifest({ ...good, shots: [] }, { cameraIds: ["cam-A"], requireShots: true });
  check("② 要渲染却没有镜头 → 拒绝", !emptyShots.ok && emptyShots.errors.some((e) => e.includes("至少要有一镜")), JSON.stringify(emptyShots.errors));

  hr("③ patchPrevisSpace：只改点名字段，改完整体校验");
  await writeState(JOB, `scene3d/${SCENE}/space.json`, {
    scene: SCENE, at: new Date().toISOString(),
    boxes: [
      { name: "地面", center: [0, 0, 0], size: [10, 10, 0.1] },
      { name: "墙", center: [3, 0, 1.5], size: [0.2, 6, 3] },
    ],
    note: "初始",
  });
  await writeState(JOB, "positions.json", {
    scenes: [{
      scene: SCENE,
      cameras: [{ id: "cam-A", pos: [0, -4, 1.6], lookAt: [0, 3, 1.2] }],
      slots: [{ id: "slot-1", pos: [0, 0, 0], heading: 0 }],
    }],
  });
  // render:false —— 本验证承诺"零 LLM、零 Blender"：只验路径编辑与结构校验，不触发重渲。
  const patch = await patchPrevisSpace({ scene: SCENE, render: false, operations: [{ path: ["boxes", 1, "center"], op: "replace", value: [2, 0, 1.5] }] }, { jobId: JOB });
  check("③ 合法路径修改成功", patch.ok === true, JSON.stringify(patch));
  const after = await readState(JOB, `scene3d/${SCENE}/space.json`);
  check("③ 文件里确实改了（墙 → x=2）", after.ok && after.data.boxes[1].center[0] === 2, JSON.stringify(after.data?.boxes?.[1]));
  check("③ 其它字段原样保留", after.data?.note === "初始" && after.data?.boxes?.length === 2);

  const bad = await patchPrevisSpace({ scene: SCENE, render: false, operations: [{ path: ["boxes", 1, "size"], op: "replace", value: [1, 2] }] }, { jobId: JOB });
  check("③ 改完结构不合法 → 拒绝", bad.ok === false && String(bad.error).includes("结构校验未过"), JSON.stringify(bad.error));
  const afterBad = await readState(JOB, `scene3d/${SCENE}/space.json`);
  check("③ 非法改动**没有落盘**（墙 size 仍是 3 元）", Array.isArray(afterBad.data?.boxes?.[1]?.size) && afterBad.data.boxes[1].size.length === 3, JSON.stringify(afterBad.data?.boxes?.[1]?.size));

  const mixed = await patchPrevisSpace({
    scene: SCENE,
    render: false,
    operations: [
      { path: ["boxes", 0, "center"], op: "replace", value: [1, 0, 0] },
      { path: ["boxes", 99, "center"], op: "replace", value: [0, 0, 0] },
    ],
  }, { jobId: JOB });
  check("③ 一条非法 → 整批不生效", mixed.ok === false && String(mixed.error).includes("整批回滚"), JSON.stringify(mixed.error));
  const afterMixed = await readState(JOB, `scene3d/${SCENE}/space.json`);
  check("③ 整批回滚后地面位置没变", afterMixed.data?.boxes?.[0]?.center?.[0] === 0);

  await fs.rm(jobDir(JOB), { recursive: true, force: true }).catch(() => {});
  const pass = results.filter((r) => r.ok).length;
  console.log(`\n==================== 结果 ====================`);
  console.log(`=== 预演 schema / 路径编辑验证：${pass}/${results.length} 通过 ===`);
  process.exit(results.some((r) => !r.ok) ? 1 : 0);
}

main().catch(async (error) => {
  console.error("验证脚本异常：", error);
  await fs.rm(jobDir(JOB), { recursive: true, force: true }).catch(() => {});
  process.exit(1);
});
