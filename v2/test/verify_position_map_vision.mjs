// 位置图「模型说不可用 → 程序真的改图」验证（用户 2026-12-04）：
//   问题：模型判了有问题，程序却不听/改不动，盘上的图还是那张坏图——这种情况反复出现过。
//   口径（用户同日定）：**程序不再推断"参考机位拍反了"并自动翻转**；cam-ref 原样使用，
//   渲完由模型看图判断；判不可用就改用整间俯视机位重渲。视觉校验本身失败 → 不猜、不换图。
//   本用例用**注入的渲染器 + 注入的判定**跑完整 ensurePositionMap 流程（不需要 GPU/LLM），断言：
//     ① 模型判可用 → 保留 cam-ref 原机位，不重渲；
//     ② 模型判不可用 → 真的换整间俯视机位重渲，盘上 PNG 内容变了；
//     ③ 视觉校验失败 → 保留 cam-ref 原样（不自动翻转、不换图），如实记录；
//     ④ 全程 cam-ref 坐标一次都没被程序改过（证明自动翻转已彻底删除）。
import fs from "node:fs/promises";
import path from "node:path";
import { assertIsolated, makeFixtureJob, cleanup } from "./_fixture.mjs";
import { stateFile } from "../lib/paths.js";
import { readState } from "../lib/state.js";
import { ensurePositionMap } from "../lib/positionMap.js";
import { referenceCameraOf } from "../lib/positions.js";

assertIsolated();
const jobId = makeFixtureJob("_verify_posmap_vision");
const scene = "verifyroom";
const REF_POS = [-1.5, 0.3, 1.7];

let pass = 0;
let fail = 0;
const check = (name, cond, detail = "") => {
  if (cond) { pass += 1; console.log(`PASS  ${name}  ${detail}`); }
  else { fail += 1; console.log(`FAIL  ${name}  ${detail}`); }
};
const writeJson = async (rel, data) => {
  const file = stateFile(jobId, rel);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, `${JSON.stringify(data, null, 2)}\n`, "utf8");
};

// 场景夹具：故意放一个"后墙在参考机位背后"的清单（旧逻辑会据此自动翻转），用来证明现在**不再翻**。
//   只放墙、不放地面：避免 clearanceAdjust 把相机当"悬在地面上方"沿视线退 4m。
await writeJson(`scene3d/${scene}/_spec.json`, {
  cameras: [{ id: "cam-ref", pos: REF_POS, lookAt: [-3.4, -3.6, 1.4], lens: 24 }],
  actors: [{ occupant: "甲" }],
});
await writeJson(`scene3d/${scene}/space.json`, {
  boxes: [
    { name: "后墙", center: [1, 5, 2], size: [10, 0.3, 4] },
    { name: "左侧墙", center: [-6, 0, 2], size: [0.3, 12, 4] },
  ],
});
await writeJson(`scene3d/${scene}/inventory.json`, {
  items: [{ name: "后墙", where: "画面正后方", count: 1 }],
});
await writeJson(`scene3d/${scene}/shots-1.json`, {
  estSeconds: 4,
  blocking: { actors: [{ occupant: "甲", keys: [{ t: 0, pos: [-1, -1, 0], heading: 0, action: "Idle_Loop" }] }] },
  shots: [{ cast: ["甲"] }],
});
await writeJson("scenes.json", { scenes: [{ name: scene, image: { file: "" } }] });

const makeRenderer = () => {
  const calls = [];
  const render = async (camDef, camId, hideBoxes, tag) => {
    calls.push({ id: camId, tag, pos: camDef.pos.map((v) => Number(v)) });
    const body = camId === "pos-over" ? "OVERVIEW_FRAME（整间俯视）" : "REF_FRAME（cam-ref 原机位）";
    const file = stateFile(jobId, "segments/1/position-map.png");
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, `${body}|tag=${tag}|cam=${camId}`, "utf8");
    return { bytes: 64, stddev: 40 };
  };
  return { calls, render };
};
const mapText = async () => fs.readFile(stateFile(jobId, "segments/1/position-map.png"), "utf8");
const mapMeta = async () => (await readState(jobId, "segments/1/position-map.json")).data || {};

// ④ 前置：参考机位读出来必须与规格**逐字节一致**（没有任何镜像/位移）。
{
  const cam = await referenceCameraOf(jobId, scene);
  check("④ referenceCameraOf 原样返回 cam-ref（不自动翻转）",
    cam && JSON.stringify(cam.pos) === JSON.stringify(REF_POS), JSON.stringify(cam?.pos));
  check("④ 返回里没有 corrected/originalPos 之类的翻转痕迹",
    cam && cam.corrected === undefined && cam.originalPos === undefined);
}

// ① 模型判可用 → 保留原机位，不重渲
{
  const { calls, render } = makeRenderer();
  const res = await ensurePositionMap(jobId, 1, {
    scene, force: true, settings: {},
    renderOverride: render,
    judgeOverride: async () => ({ ok: true, usable: true, reason: "人形清晰、方向与参考图一致" }),
  });
  const text = await mapText();
  check("① 流程成功且保留 cam-ref", res.ok === true && res.camera === "cam-ref", `${res.ok}/${res.camera}`);
  check("① 只渲了一次（判可用不重渲）", calls.length === 1, `calls=${calls.length}`);
  check("① 渲的就是规格里的原机位", JSON.stringify(calls[0]?.pos) === JSON.stringify(REF_POS), JSON.stringify(calls[0]?.pos));
  check("① 盘上是参考机位那帧", text.includes("REF_FRAME"), text.slice(0, 40));
}

// ② 模型判不可用 → 真的换整间俯视机位重渲，盘上图被替换
{
  const { calls, render } = makeRenderer();
  const res = await ensurePositionMap(jobId, 1, {
    scene, force: true, settings: {},
    renderOverride: render,
    judgeOverride: async () => ({ ok: true, usable: false, reason: "视点被墙挡住，看不到人" }),
  });
  const text = await mapText();
  const meta = await mapMeta();
  check("② 判不可用后真的重渲了（渲染两次）", calls.length === 2, `calls=${calls.length}`);
  check("② 依次尝试 参考机位→整间俯视", calls.map((c) => c.id).join(",") === "cam-ref,pos-over",
    calls.map((c) => c.id).join(","));
  check("② 最终 cameraId＝俯视机位", res.camera === "pos-over", res.camera);
  check("② 盘上的图换成了俯视渲染", text.includes("OVERVIEW_FRAME"), text.slice(0, 40));
  check("② meta 写明改用俯视机位", String(meta?.visionNote || "").includes("俯视"), String(meta?.visionNote || "").slice(0, 60));
  check("② 全程没有出现过 -orig 机位（自动翻转已删除）", !calls.some((c) => String(c.id).includes("-orig")),
    calls.map((c) => c.id).join(","));
}

// ③ 视觉校验本身失败 → 保留 cam-ref 原样，不猜不换图
{
  const { calls, render } = makeRenderer();
  const res = await ensurePositionMap(jobId, 1, {
    scene, force: true, settings: {},
    renderOverride: render,
    judgeOverride: async () => ({ ok: false, error: "端点不可用（模拟）" }),
  });
  const text = await mapText();
  const meta = await mapMeta();
  check("③ 校验失败就保留 cam-ref（不换图）", res.camera === "cam-ref" && calls.length === 1,
    `${res.camera}/calls=${calls.length}`);
  check("③ 盘上仍是参考机位那帧", text.includes("REF_FRAME"), text.slice(0, 40));
  check("③ meta 如实记「视觉校验未执行」", String(meta?.visionNote || "").includes("视觉校验未执行"),
    String(meta?.visionNote || "").slice(0, 60));
}

cleanup();
console.log(`\n=== 位置图视觉校验改图验证：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
