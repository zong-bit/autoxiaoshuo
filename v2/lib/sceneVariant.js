// 场景状态变体（**唯一一份**）：同一个地点只建一条场景、只保留一张底图；
// 时间/天气/光线变化时，**用底图做图生图编辑**（只改这些状态），**不重画一张新场景**。
//
// 为什么（用户 2026-10-18 定）：
//   · 同一个地点在雨夜/清晨/凌晨出现，不应该被拆成多个场景（会重复建模、重复出图、参考图错位）；
//   · 用户明确：「把图用 Qwen 就只修改天气时间等等，这是我能接受的，但是直接重新生成一张图我肯定是接受不了的」。
// 口径：
//   · 底图＝scenes.json 该条 `image.file`（用户给的图/已出的场景图）；**编辑指令由总控给**，程序不代写；
//   · 产物落 `images/scene-variant-<场景>-<时间>-<天气>.png`，登记在 `image.variants[]`；
//   · **默认不覆盖主图**；只有显式 `asMain:true` 才把主图切到变体（原图保留在 `image.baseFile`）。
import fs from "node:fs/promises";
import { readState, updateState } from "./state.js";
import { safeName, stateFile } from "./paths.js";
import { runEdit } from "./mediaEdit.js";
import { logEvent } from "./log.js";

export async function runSceneVariantTool(args = {}, ctx = {}) {
  const jobId = ctx.jobId;
  const scene = String(args.scene || "").trim();
  const timeOfDay = String(args.timeOfDay || "").trim();
  const weather = String(args.weather || "").trim();
  const prompt = String(args.prompt || "").trim();
  if (!scene) return { ok: false, tool: "run_scene_variant", error: "需要 scene（场景名，逐字）" };
  if (!timeOfDay && !weather) return { ok: false, tool: "run_scene_variant", error: "至少给 timeOfDay（时段）或 weather（天气）之一，用来标识这个状态" };
  if (!prompt) return { ok: false, tool: "run_scene_variant", error: "需要 prompt（只改时间/天气/光线的编辑指令，由你写；程序不代写）" };

  const res = await readState(jobId, "scenes.json");
  if (!res.ok) return { ok: false, tool: "run_scene_variant", error: `读不到 scenes.json：${res.error}` };
  const list = Array.isArray(res.data?.scenes) ? res.data.scenes : [];
  const entry = list.find((x) => String(x?.name || "").trim() === scene);
  if (!entry) return { ok: false, tool: "run_scene_variant", error: `scenes.json 里没有名为「${scene}」的场景` };
  const baseRel = String(entry?.image?.file || "").trim();
  if (!baseRel) return { ok: false, tool: "run_scene_variant", error: `场景「${scene}」还没有底图（image.file 为空）——先把底图出了，再做状态变体` };
  const ok = await fs.access(stateFile(jobId, baseRel)).then(() => true).catch(() => false);
  if (!ok) return { ok: false, tool: "run_scene_variant", error: `场景「${scene}」的底图文件不在：${baseRel}` };

  const tag = [timeOfDay || "time", weather || "weather"].map((x) => safeName(x, "x")).join("-");
  const outRel = `images/scene-variant-${safeName(scene, "scene")}-${tag}.png`;
  const out = await runEdit({
    jobId, outRel, prompt,
    refs: [{ rel: baseRel, label: `${scene}（底图）` }],
    settings: ctx.settings, signal: ctx.signal,
  });
  if (!out.ok) return { ...out, ok: false, tool: "run_scene_variant", scene, error: out.error || "状态变体编辑失败" };

  const item = {
    timeOfDay, weather, file: outRel, prompt,
    at: new Date().toISOString(),
    source: "edit",
  };
  await updateState(jobId, "scenes.json", (data) => {
    const items = Array.isArray(data?.scenes) ? data.scenes : [];
    const hit = items.find((x) => String(x?.name || "").trim() === scene);
    if (!hit) return data;
    hit.image = hit.image || {};
    const prev = Array.isArray(hit.image.variants) ? hit.image.variants : [];
    hit.image.variants = [
      ...prev.filter((v) => !(String(v?.timeOfDay || "") === timeOfDay && String(v?.weather || "") === weather)),
      item,
    ];
    if (args.asMain === true) {
      if (!hit.image.baseFile) hit.image.baseFile = baseRel;
      hit.image.file = outRel;
      hit.image.source = "variant";
    }
    return data;
  });

  await logEvent(jobId, {
    type: "scene-variant", ok: true, scene, timeOfDay, weather, base: baseRel, file: outRel,
    asMain: args.asMain === true, prompt, round: ctx?.round || 0,
  });
  return {
    ok: true, tool: "run_scene_variant", scene, timeOfDay, weather,
    baseFile: baseRel, file: outRel, asMain: args.asMain === true,
    summary: `已用「${scene}」的底图**只改${[timeOfDay ? `时段=${timeOfDay}` : "", weather ? `天气=${weather}` : ""].filter(Boolean).join("、")}**，生成状态变体（${outRel}）——没有重画场景${args.asMain === true ? "，并已切为主图（原图保留在 baseFile）" : "，主图未动"}`,
  };
}
