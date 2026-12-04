// 3D 建模队列的**只读**结构（用户 2026-11-18：建模是串行大任务，流程要透明——
//   「正在建谁 / 还排着谁 / 谁缺参考图」必须能一眼看到）。
// 铁律：只判事实（场景表有没有、参考图有没有、`_spec.json`/`-白模.blend` 在不在、有没有在跑的任务），
//   **不猜、不排优先级**——排队顺序就是剧本顺序（与 pickNextSceneToModel 同一口径）。
import fs from "node:fs/promises";
import { readState } from "./state.js";
import { stateFile, safeName } from "./paths.js";

const SERIAL = 1;

// 纯函数（不做 IO）：scenes＝scenes-approval.json 的 rows（`{name, image}`，顺序＝剧本顺序）；
//   segments 只用来**补**场景名（去重、保持先后）；已建完/正在建由调用方判好传进来。
export function modelingQueue({ scenes = [], segments = [], modeledScenes = [], runningScenes = [] } = {}) {
  const toList = (v) => (v instanceof Set ? [...v] : Array.isArray(v) ? v : [])
    .map((x) => String(x || "").trim()).filter(Boolean);
  const runningSet = new Set(toList(runningScenes));
  const modeledSet = new Set(toList(modeledScenes));
  const rows = Array.isArray(scenes) ? scenes : [];
  // 场景 → 有没有参考图（只有 image 非空才算有；与建模的硬口径一致）。
  const hasRef = new Map();
  for (const row of rows) {
    const name = String((typeof row === "string" ? row : row?.name) || "").trim();
    if (!name) continue;
    const image = typeof row === "string" ? "" : String(row?.image || "").trim();
    if (!hasRef.has(name)) hasRef.set(name, image !== "");
    else if (image) hasRef.set(name, true);
  }
  // 场景名顺序：场景表在前（剧本顺序），段表追加（去重、保持先后），最后补上"正在建但不在表里"的事实。
  const names = [];
  const seen = new Set();
  const push = (v) => {
    const scene = String(v || "").trim();
    if (!scene || seen.has(scene)) return;
    seen.add(scene);
    names.push(scene);
  };
  for (const row of rows) push(typeof row === "string" ? row : row?.name);
  for (const s of Array.isArray(segments) ? segments : []) push(s?.scene);
  for (const scene of runningSet) push(scene);

  const running = [];
  const queued = [];
  const missingRefs = [];
  const modeled = [];
  for (const scene of names) {
    // 在建模任务里就是"正在建"（哪怕盘上已有旧产物，也是这一轮在建）。
    if (runningSet.has(scene)) { running.push(scene); continue; }
    if (modeledSet.has(scene)) { modeled.push(scene); continue; }
    const ref = hasRef.get(scene) === true;
    queued.push({ scene, hasRef: ref });
    if (!ref) missingRefs.push(scene);
  }
  return {
    serial: SERIAL,
    running,
    queued,
    missingRefs,
    modeled,
    counts: {
      running: running.length,
      queued: queued.length,
      missingRefs: missingRefs.length,
      modeled: modeled.length,
      total: running.length + queued.length + modeled.length,
    },
  };
}

// 读盘收集（与 pipeline 其余读取**并行**调用，见 readPipelineStatus）：
//   scenes-approval.json（场景表+参考图）、segments.json（补场景名）、
//   scene3d/<safeName>/_spec.json + <key>-白模.blend（已建完）、tasks 里 running 的 previs:model（正在建）。
export async function collectModelingQueue(jobId, { tasks = [] } = {}) {
  const [appr, segRes] = await Promise.all([
    readState(jobId, "scenes-approval.json").catch(() => ({ ok: false })),
    readState(jobId, "segments.json").catch(() => ({ ok: false })),
  ]);
  const scenes = appr.ok && Array.isArray(appr.data?.scenes) ? appr.data.scenes : [];
  const segments = segRes.ok && Array.isArray(segRes.data?.segments) ? segRes.data.segments : [];
  const runningScenes = (Array.isArray(tasks) ? tasks : [])
    .filter((t) => t && String(t.kind || "") === "previs:model" && String(t.status || "running") === "running")
    .map((t) => String(t.meta?.scene || "").trim())
    .filter(Boolean);
  // 候选场景名（与纯函数同一套顺序口径），只为决定"要看哪些目录"。
  const names = [];
  const seen = new Set();
  for (const row of scenes) {
    const name = String((typeof row === "string" ? row : row?.name) || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  for (const s of segments) {
    const name = String(s?.scene || "").trim();
    if (!name || seen.has(name)) continue;
    seen.add(name);
    names.push(name);
  }
  // 每个场景两个 stat 并行：缺任何一个都不算建完（与 modelingQueue 同一判定）。
  const flags = await Promise.all(names.map(async (scene) => {
    const key = safeName(scene, "scene");
    const [specSt, blendSt] = await Promise.all([
      fs.stat(stateFile(jobId, `scene3d/${key}/_spec.json`)).catch(() => null),
      fs.stat(stateFile(jobId, `scene3d/${key}/${key}-白模.blend`)).catch(() => null),
    ]);
    return specSt && blendSt ? scene : "";
  }));
  return modelingQueue({
    scenes,
    segments,
    modeledScenes: flags.filter(Boolean),
    runningScenes,
  });
}
