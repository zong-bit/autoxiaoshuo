// 动作（Kimodo / MMCP）接入工作台：时长换算 → 生成 → 重定向进白模场景 → 质检。
// 用户 2026-11-13 定：LLM 对时间没有概念，时长必须由程序按「动作类型 + 距离」算出来。
//
// 口径：
//   · 生成走本机 MMCP 服务（kimodoServer 负责启停与让路），产物落 data/<jobId>/motion/*.gltf；
//   · 重定向走 tools/blender/retarget.py（静置基差补偿，避免肘/膝反折），拿到 RESULT_JSON 做质检；
//   · 每一步失败如实返回 error，不产出占位文件。
import fs from "node:fs/promises";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { startKimodo } from "./kimodoServer.js";
import { withBlenderSlot } from "./localGpu.js";
import { resolveBlenderPath } from "./previs/blenderLocal.js";
import { loadSettings } from "./settings.js";
import { jobDir } from "./paths.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const RETARGET_PY = path.resolve(HERE, "../tools/blender/retarget.py");
const KIMODO = "http://127.0.0.1:8000";

// 动作类型 → 时长/速度（米/秒 或 固定秒数），单位：秒或 m/s。
// 依据是实测与常识值；程序算完再传给 Kimodo 的 duration_frames，不让模型猜。
export const MOTION_KINDS = {
  walk_slow: { speed: 1.0, label: "慢走" },
  walk: { speed: 1.3, label: "正常走" },
  run: { speed: 3.2, label: "跑" },
  crawl: { speed: 0.5, label: "爬行" },
  sneak: { speed: 0.8, label: "潜行" },
  fall: { seconds: 1.0, label: "摔倒" },
  roll: { seconds: 1.8, label: "翻滚" },
  standup: { seconds: 1.6, label: "撑起站立" },
  turn: { seconds: 1.2, label: "转身" },
  // 翻身下床/滚下台（用户 2026-11-29）：水平位移很小、有明确落差，时长按动作本身定（3–5 秒）。
  rolloff: { seconds: 4.0, label: "翻身下床" },
};

export function motionSeconds({ kind, meters = 0, minSeconds = 0.5, maxSeconds = 8 } = {}) {
  const spec = MOTION_KINDS[String(kind || "").trim()];
  if (!spec) {
    return { ok: false, error: `未知动作类型：${kind}；可用：${Object.keys(MOTION_KINDS).join(", ")}` };
  }
  let seconds;
  if (spec.seconds) {
    seconds = spec.seconds;
  } else {
    const d = Number(meters);
    if (!Number.isFinite(d) || d <= 0) {
      return { ok: false, error: `动作 ${kind} 需要米数（meters > 0）` };
    }
    seconds = d / spec.speed;
  }
  const clamped = Math.min(maxSeconds, Math.max(minSeconds, seconds));
  const fps = 30;
  const frames = Math.max(2, Math.round(clamped * fps));
  return { ok: true, kind, label: spec.label, seconds: Number(clamped.toFixed(2)), frames, fps, clamped: clamped !== seconds };
}

function runBlender(exe, args, { timeoutMs = 900000, signal = null } = {}) {
  return new Promise((resolve) => {
    const child = spawn(exe, args, { windowsHide: true });
    let out = "";
    let err = "";
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
    }, timeoutMs);
    const onAbort = () => { try { child.kill(); } catch {} };
    if (signal) signal.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (d) => { out += d.toString(); });
    child.stderr.on("data", (d) => { err += d.toString(); });
    child.on("error", (e) => { clearTimeout(timer); resolve({ ok: false, error: String(e?.message || e) }); });
    child.on("exit", (code) => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener("abort", onAbort);
      const line = out.split(/\r?\n/).reverse().find((l) => l.startsWith("RESULT_JSON "));
      if (!line) {
        resolve({ ok: false, code, error: (err || out || "").slice(-800) || `blender 退出码 ${code}，没有 RESULT_JSON` });
        return;
      }
      try {
        resolve({ ok: true, result: JSON.parse(line.slice("RESULT_JSON ".length)) });
      } catch (e) {
        resolve({ ok: false, error: `RESULT_JSON 解析失败：${e.message}` });
      }
    });
  });
}

// 从白模场景的 space.json 反推可行走路径（用户 2026-11-13：建模数据要反向喂给 Kimodo 设轨迹）。
// 坐标口径与 space.json 一致：X=左右、Y=纵深、Z=高；地面 z=0。返回可走边界与路径点。
export async function sceneWalkPath(sceneJsonPath, { fromY = 0.6, toY = 3.0, x = 0, margin = 0.25 } = {}) {
  if (!sceneJsonPath) return { ok: false, error: "缺少 sceneJsonPath" };
  let data;
  try {
    data = JSON.parse(await fs.readFile(sceneJsonPath, "utf8"));
  } catch (error) {
    return { ok: false, error: `读 space.json 失败：${error.message}` };
  }
  const boxes = Array.isArray(data?.boxes) ? data.boxes : [];
  if (!boxes.length) return { ok: false, error: "space.json 里没有 boxes" };

  // 墙体 rotZ=90/270 时，size[0] 是沿 Y 的长边；不能直接拿 size[0]/2 当厚度（实测左墙 size[0]=15）。
  const half = (b, axis) => {
    const size = b.size || [0, 0, 0];
    const rz = Math.abs(Number(b.rotZ) || 0) % 180;
    const swap = rz === 90;
    const idx = axis === "x" ? (swap ? 1 : 0) : (swap ? 0 : 1);
    return Math.abs(Number(size[idx]) || 0) / 2;
  };

  // 左右墙：取 x=±size/2 的内侧面；没有墙就用地面宽度的一半
  let left = -Infinity;
  let right = Infinity;
  for (const b of boxes) {
    const name = String(b?.name || "");
    const center = Array.isArray(b?.center) ? b.center : null;
    const size = Array.isArray(b?.size) ? b.size : null;
    if (!center || !size) continue;
    if (name.includes("左墙")) left = Math.max(left, center[0] + half(b, "x"));
    if (name.includes("右墙")) right = Math.min(right, center[0] - half(b, "x"));
  }
  const floor = boxes.find((b) => String(b?.name || "").includes("地面"));
  if (!Number.isFinite(left) && floor?.size) left = floor.center[0] - half(floor, "x");
  if (!Number.isFinite(right) && floor?.size) right = floor.center[0] + half(floor, "x");
  if (!Number.isFinite(left) || !Number.isFinite(right) || right - left < 0.6) {
    return { ok: false, error: `算不出可走宽度（left=${left}, right=${right}）` };
  }
  // 纵深边界同样来自地面（走廊长度 15 m），把起止点夹在里头，避免路径戳穿前/后墙。
  let yLo = -Infinity;
  let yHi = Infinity;
  if (floor?.size) {
    yLo = floor.center[1] - half(floor, "y");
    yHi = floor.center[1] + half(floor, "y");
  }
  const xLo = left + margin;
  const xHi = right - margin;
  const targetX = Math.min(xHi, Math.max(xLo, Number(x) || 0));
  const clampY = (v) => {
    const n = Number(v);
    if (!Number.isFinite(n)) return 0;
    if (!Number.isFinite(yLo)) return n;
    return Math.min(yHi - margin, Math.max(yLo + margin, n));
  };
  const y0 = clampY(fromY);
  const y1 = clampY(toY);
  const points = [
    [targetX, y0],
    [targetX, y1],
  ];
  return {
    ok: true,
    bounds: { xLo: Number(xLo.toFixed(3)), xHi: Number(xHi.toFixed(3)), yLo: Number(yLo.toFixed(3)), yHi: Number(yHi.toFixed(3)) },
    points,
    meters: Number(Math.abs(y1 - y0).toFixed(3)),
    z: 0,
  };
}

// 生成一段动作 → 落盘 glTF。返回帧数/耗时/路径。
export async function generateMotion({ jobId = "", outDir = "", name = "motion", prompt, seconds, meters, kind, steps = 25, fps = 30, pathPoints = null, seed = null } = {}) {
  let frames;
  let secs;
  // 路径点（来自建模数据）直接决定距离：meters 没给就按折线长度算，时长仍由动作速度换算。
  const pathLen = Array.isArray(pathPoints) && pathPoints.length >= 2
    ? pathPoints.slice(1).reduce((sum, p, i) => {
      const a = pathPoints[i];
      return sum + Math.hypot(Number(p[0]) - Number(a[0]), Number(p[1]) - Number(a[1]));
    }, 0)
    : 0;
  if (kind && (meters == null || !Number.isFinite(Number(meters)) || Number(meters) <= 0) && pathLen > 0) meters = Number(pathLen.toFixed(3));
  if (seconds != null) {
    secs = Number(seconds);
    frames = Math.max(2, Math.round(secs * fps));
  } else if (kind) {
    const calc = motionSeconds({ kind, meters });
    if (!calc.ok) return calc;
    secs = calc.seconds;
    frames = calc.frames;
  } else {
    return { ok: false, error: "需要 seconds，或 kind(+meters) 之一" };
  }
  if (!prompt || !String(prompt).trim()) return { ok: false, error: "prompt 不能为空" };

  const started = await startKimodo().catch((e) => ({ ok: false, error: String(e?.message || e) }));
  if (started && started.ok === false) return { ok: false, error: `动作服务启动失败：${started.error}` };

  const dir = outDir || (jobId ? path.join(jobDir(jobId), "motion") : "");
  if (!dir) return { ok: false, error: "缺少 outDir（或 jobId）" };
  await fs.mkdir(dir, { recursive: true });

  const capsRes = await fetch(`${KIMODO}/capabilities`).catch((e) => ({ ok: false, error: String(e) }));
  if (!capsRes || capsRes.ok === false) return { ok: false, error: `取 capabilities 失败：${capsRes?.error || "no response"}` };
  const caps = await capsRes.json();
  const model = caps.models[0];

  const constraints = [];
  if (Array.isArray(pathPoints) && pathPoints.length >= 2) {
    const n = pathPoints.length;
    constraints.push({
      type: "root_path",
      frames: pathPoints.map((_, i) => Math.round(((frames - 1) * i) / (n - 1))),
      positions_xz: pathPoints.map(([x, y]) => [Number(x), Number(y)]),
    });
  }

  const body = {
    protocol_version: caps.protocol_version,
    model: model.id,
    skeleton: model.canonical_skeleton,
    segments: [{ type: "text", prompt: String(prompt), duration_frames: frames, language: "en" }],
    constraints,
    options: { diffusion_steps: Math.max(1, Math.min(500, Number(steps) || 25)) },
  };
  if (seed != null && Number.isFinite(Number(seed))) body.options.seed = Number(seed);
  const t0 = Date.now();
  const res = await fetch(`${KIMODO}/generate`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  }).catch((e) => ({ ok: false, error: String(e) }));
  if (!res.ok) {
    const detail = res.status ? await res.text().catch(() => "") : res.error;
    return { ok: false, error: `生成失败：${detail || res.status}` };
  }
  const raw = await res.text();
  const file = path.join(dir, `${name}.gltf`);
  await fs.writeFile(file, raw, "utf8");
  return {
    ok: true,
    file,
    frames,
    seconds: Number((frames / fps).toFixed(2)),
    steps: body.options.diffusion_steps,
    elapsedMs: Date.now() - t0,
    bytes: Buffer.byteLength(raw),
    pathPoints: constraints.length ? pathPoints : null,
  };
}

// 重定向进白模场景 → 产出 .blend + metrics json（可选 PNG 抽帧）。
// jobId 必须传：withBlenderSlot 要按任务取消/占 GPU 记账（2026-11-24 实障：形参漏了 jobId，
//   函数体却引用它 → 每一次重定向都 "jobId is not defined"，整片动作库 0 个成功）。
export async function retargetMotion({
  jobId = "", sceneBlend, gltfs = [], rig = "Rig", mesh = "Mannequin",
  outDir, start = "0,0.6,0", facing = null, heading = null, moveK = null, scale = 1.98 / 1.70,
  blendFrames = 5, renderFrames = "", targetXY = null, signal = null,
  actor = "", inPlace = false, outAction = "", actionBlend = "", fps = 30, objectYaw = 0,
} = {}) {
  if (!sceneBlend) return { ok: false, error: "缺少 sceneBlend" };
  const list = (Array.isArray(gltfs) ? gltfs : [gltfs]).filter(Boolean);
  if (!list.length) return { ok: false, error: "缺少 gltfs" };
  if (!outDir) return { ok: false, error: "缺少 outDir" };

  const settings = await loadSettings().catch(() => ({}));
  const found = await resolveBlenderPath(settings);
  if (!found?.ok) return { ok: false, error: found?.error || "找不到 Blender（settings.previs.blenderPath / BLENDER_PATH）" };

  await fs.mkdir(outDir, { recursive: true });
  const outBlend = path.join(outDir, "motion.blend");
  const outJson = path.join(outDir, "motion.json");
  // 位移按建模数据 1:1 落地：源动作的距离已经是按 space.json 算好的，scale 只用来补偿身高差，
  // 所以 moveK 默认取 1/scale，保证 travel ≈ 两点距离（否则落点会系统性地短一截）。
  let k = moveK == null ? 1 / scale : Number(moveK);
  const startXY = String(start).split(",").map(Number);
  const hasTarget = Array.isArray(targetXY) && targetXY.length === 2;
  const wantDist = hasTarget ? Math.hypot(Number(targetXY[0]) - startXY[0], Number(targetXY[1]) - startXY[1]) : 0;
  // 角色/原地模式只出动作库（几十 KB），不落整场 60 MB 的 .blend。
  const saveBlend = !(inPlace && actionBlend);

  // 生成的距离和 Kimodo 实际走的距离有 2~3% 的偏差（root_path 只约束首末采样点）。
  // 不猜系数：跑一遍量 travel，按比例修正 moveK 再跑一遍，最多 3 次。
  let out = { ok: false, error: "未执行" };
  let landing = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    const args = ["-b", "-P", RETARGET_PY, "--",
      "--scene", sceneBlend,
      ...list.flatMap((f) => ["--gltf", f]),
      "--rig", rig, "--mesh", mesh,
      "--out-blend", saveBlend ? outBlend : "", "--out-json", outJson,
      "--start", String(start), "--move-k", String(k), "--scale", String(scale),
      "--blend-frames", String(blendFrames),
    ];
    if (facing != null) args.push("--facing", String(facing));
    if (heading != null) args.push("--heading", String(heading));
    if (actor) args.push("--actor", String(actor));
    if (inPlace) args.push("--in-place");
    if (outAction) args.push("--out-action", String(outAction));
    if (actionBlend) args.push("--action-blend", String(actionBlend));
    if (fps) args.push("--fps", String(fps));
    if (objectYaw) args.push("--object-yaw", String(objectYaw));
    if (renderFrames) {
      args.push("--render-dir", path.join(outDir, "frames"), "--render-frames", String(renderFrames));
    }

    out = await withBlenderSlot(() => runBlender(found.path, args, { signal }), { jobId });
    if (!out.ok) return { ok: false, error: out.error };
    const result = out.result;
    landing = null;
    if (hasTarget && Array.isArray(result.end_xy)) {
      const err = Math.hypot(Number(result.end_xy[0]) - Number(targetXY[0]), Number(result.end_xy[1]) - Number(targetXY[1]));
      landing = { target: targetXY, end: result.end_xy, errorM: Number(err.toFixed(3)) };
    }
    const travel = Number(result.travel_m) || 0;
    if (!hasTarget || travel <= 0.05 || Math.abs(wantDist - travel) <= 0.03) break;
    k = k * (wantDist / travel);
  }
  return { ok: true, ...out.result, landing, outBlend: saveBlend ? outBlend : "", outJson };
}

// 质检：脚不穿地、不越界、膝盖不反折。阈值按实测定（-0.02 m / ±1.6 走廊 / 0 反折）。
export function qcMotion(result = {}) {
  const problems = [];
  if (Number(result.foot_min_z) < -0.02) problems.push(`脚穿地 ${result.foot_min_z} m`);
  if (Number(result.mesh_min_z) < -0.02) problems.push(`网格穿地 ${result.mesh_min_z} m`);
  if (Number(result.x_violation)) problems.push(`角色越出走廊（x 范围 ${JSON.stringify(result.x_range)}）`);
  if (Number(result.knee_negative) > 0) problems.push(`膝盖反折 ${result.knee_negative} 帧`);
  if (result.landing && Number(result.landing.errorM) > 0.35) {
    problems.push(`落点偏差 ${result.landing.errorM} m（目标 ${JSON.stringify(result.landing.target)}，实际 ${JSON.stringify(result.landing.end)}）`);
  }
  if (!Number(result.frames)) problems.push("没有帧");
  return { ok: problems.length === 0, problems };
}
