// v0.6.2+ 真跑验证（一）：① 正片档"潜空间放大 + 二次采样"完整两步；② 转场设计 + 转场图 + 被 refs.json 引用。
// **默认干跑（零提交）**：只构建计算图并读回节点值 + 读既有真实产物；**不向 ComfyUI 提交任何任务**。
// 用法：
//   node test/verify_v062_media.mjs                         （默认＝干跑：①A/①B 构建读回 + ② 代码路径/桩/真实产物；零提交、零 LLM）
//   node test/verify_v062_media.mjs --llm                   （额外真跑 segment/transitions/enrich，仅打 LLM、不出图）
//   node test/verify_v062_media.mjs --submit                （才真提交 ComfyUI：①C 两档只提交后取消；② 真出转场图）
//   node test/verify_v062_media.mjs --submit --video        （额外真出一段正片，约 15 分钟，最多一次）
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { loadSettings, publicSettings, resolveTier } from "../lib/settings.js";
import { buildVideoWorkflow, describeTierNodeValues, buildImageWorkflow, runVideo, resolveImageSize } from "../lib/media.js";
import { runEnrich } from "../lib/enrich.js";
import { readState } from "../lib/state.js";
import { stateFile, TEMPLATES_DIR, safeName, DATA_DIR, REAL_DATA_DIR } from "../lib/paths.js";

const execFileP = promisify(execFile);
const HERE = path.dirname(fileURLToPath(import.meta.url));
const V2 = path.resolve(HERE, "..");
const args = process.argv.slice(2);
// **默认干跑**：只有显式加 --submit 才真向 ComfyUI 提交（避免误烧 GPU）。
const submit = args.includes("--submit");
const wantVideo = args.includes("--video") && submit;
const skipLlm = args.includes("--skip-llm") || !args.includes("--llm");
const skipTransitions = args.includes("--skip-transitions");

const hr = (t) => console.log(`\n==================== ${t} ====================`);
const loadTemplate = async (f) => JSON.parse(await fs.readFile(path.join(TEMPLATES_DIR, f), "utf8"));

async function copyIfExists(src, dest) {
  try { await fs.mkdir(path.dirname(dest), { recursive: true }); await fs.copyFile(src, dest); return true; } catch { return false; }
}
// 造一个干净任务（v62-final）：从 t5-live 复制必要 state，避免改动 t5-live。
async function prepareJob(jobId) {
  const src = path.join(REAL_DATA_DIR, "t5-live");
  await fs.mkdir(path.join(DATA_DIR, jobId), { recursive: true });
  for (const f of ["story.txt", "roles.json", "scenes.json", "props.json", "segments.json"]) {
    await copyIfExists(path.join(src, f), path.join(DATA_DIR, jobId, f));
  }
  const imgs = await fs.readdir(path.join(src, "images")).catch(() => []);
  for (const f of imgs) await copyIfExists(path.join(src, "images", f), path.join(DATA_DIR, jobId, "images", f));
  for (const n of ["1", "2"]) {
    for (const f of ["prompt.h3.txt", "refs.json"]) {
      await copyIfExists(path.join(src, "segments", n, f), path.join(DATA_DIR, jobId, "segments", n, f));
    }
  }
}

function check(label, cond) { console.log(`${cond ? "  ✅" : "  ❌"} ${label}`); return cond; }

async function main() {
  const settings = await loadSettings({ force: true });
  const jobId = "v62-final";
  await prepareJob(jobId);
  let failures = 0;

  // ───────────────── ①A 结构：两档的支路开关 ─────────────────
  hr("①A 两档支路结构（从构建好的计算图如实回读）");
  const draftWf = buildVideoWorkflow({ workflow: await loadTemplate("minimax_h3_hybrid.json"), prompt: "x", durationSeconds: 15, refUploads: [], prevVideo: "", jobId, segmentIndex: 1, settings, tier: "draft" });
  const finalWf = buildVideoWorkflow({ workflow: await loadTemplate("minimax_h3_hybrid.json"), prompt: "x", durationSeconds: 15, refUploads: [], prevVideo: "", jobId, segmentIndex: 1, settings, tier: "final" });
  const draftInfo = describeTierNodeValues(draftWf, settings);
  const finalInfo = describeTierNodeValues(finalWf, settings);
  console.log("草稿档 tierInfo =", JSON.stringify(draftInfo));
  console.log("正片档 tierInfo =", JSON.stringify(finalInfo));
  const finalCfg = resolveTier(settings, "final");
  // 放大/精修是**按档位开关**（generation.final.useLatentUpscale / useSecondPass 见 v0.7.0）；
  // 用户关掉了放大时 811 的合并源应为 809（不放大）——断言按开关取期望，仍逐字段校验接线，不放松。
  const upscaleSrc = finalCfg.useLatentUpscale ? "810" : "809";
  failures += !check("正片档保留潜空间放大节点 810（不再删）", Boolean(finalWf["810"]));
  failures += !check(`正片档 810.mode.scale == ${finalCfg.latentUpscale}（来自 generation.final.latentUpscale）`, finalWf["810"]?.inputs?.["mode.scale"] === finalCfg.latentUpscale);
  failures += !check(`正片档 811.video_latent 吃 ${upscaleSrc}（放大开→810 放大后潜空间；放大关→809 原潜空间）`, String(finalWf["811"]?.inputs?.video_latent?.[0]) === upscaleSrc, String(finalWf["811"]?.inputs?.video_latent?.[0]));
  failures += !check("正片档 精修采样 45.latent_image 吃 811（二次采样在放大潜空间上进行）", String(finalWf["45"]?.inputs?.latent_image?.[0]) === "811");
  failures += !check("正片档 45.sigmas 吃 23（二次采样步数/denoise 生效）", String(finalWf["45"]?.inputs?.sigmas?.[0]) === "23");
  failures += !check(`正片档 23.denoise == ${resolveTier(settings, "final").denoise}`, finalWf["23"]?.inputs?.denoise === resolveTier(settings, "final").denoise);
  failures += !check(`正片档 23.steps == ${resolveTier(settings, "final").steps}`, finalWf["23"]?.inputs?.steps === resolveTier(settings, "final").steps);
  failures += !check("正片档 条件节点 960 吃 27（基础分辨率＝generation.final.*）", String(finalWf["960"]?.inputs?.width?.[0]) === "27");
  failures += !check("正片档解码 46（精修解码，非草稿解码）", String(finalWf["164"]?.inputs?.images?.[0]) === "46");
  failures += !check("草稿档不含 810/811（按档位关闭精修+放大支路）", !draftWf["810"] && !draftWf["811"]);
  failures += !check("草稿档不含 45/23（只跑粗采）", !draftWf["45"] && !draftWf["23"]);
  failures += !check("草稿档 960 吃 26、解码 38", String(draftWf["960"]?.inputs?.width?.[0]) === "26" && String(draftWf["164"]?.inputs?.images?.[0]) === "38");
  failures += !check(`草稿档 22.steps == ${resolveTier(settings, "draft").steps}`, draftWf["22"]?.inputs?.steps === resolveTier(settings, "draft").steps);

  // ───────────────── ①B 两个新项「可设」：改设置 → 写进模板 ─────────────────
  hr("①B 可设：改 generation.final.latentUpscale / denoise → 真写进 810 / 23");
  // ①B 改 latentUpscale/denoise → 真写进 810 / 23。注：写入生效需**该档开关为开**（用户磁盘当前关着），
  //     故合成设置里同时把 useLatentUpscale/useSecondPass 打开，专测"值真写进节点"。
  const synth = { ...publicSettings(settings), generation: { ...settings.generation, final: { ...settings.generation.final, useLatentUpscale: true, useSecondPass: true, latentUpscale: 2.0, denoise: 0.35 } } };
  const synthWf = buildVideoWorkflow({ workflow: await loadTemplate("minimax_h3_hybrid.json"), prompt: "x", durationSeconds: 15, refUploads: [], prevVideo: "", jobId, segmentIndex: 1, settings: synth, tier: "final" });
  console.log("改后：810.mode.scale =", synthWf["810"]?.inputs?.["mode.scale"], "，23.denoise =", synthWf["23"]?.inputs?.denoise);
  failures += !check("latentUpscale=2.0 真写进 810.mode.scale", synthWf["810"]?.inputs?.["mode.scale"] === 2);
  failures += !check("denoise=0.35 真写进 23.denoise", synthWf["23"]?.inputs?.denoise === 0.35);

  // ───────────────── ①B2 成片像素换算（结构推算，零提交）─────────────────
  hr("①B2 成片像素：基础分辨率 × 放大倍率 → 最终像素（结构推算，本次零提交未实测）");
  const f = resolveTier(settings, "final");
  const mpPx = f; // 供阅读：final 档基础分辨率（宽×高）
  console.log(`基础分辨率（generation.final.*，写进条件节点 960 的 width/height → 来自 ResolutionSelector 27）= ${mpPx.width}×${mpPx.height}`);
  console.log(`潜空间放大倍率（generation.final.latentUpscale，写进节点 810 的 mode.scale）= ${f.latentUpscale}`);
  console.log(`换算：960 的宽高决定**基础潜空间**尺寸 → 37 粗采 → 37[1] 分离 809 → 810 潜空间 3D 放大 ×${f.latentUpscale} → 811 合并 → 45 精修 → 46 解码；72/48 无任何缩放节点`);
  const expected = `${Math.round(f.width * f.latentUpscale)}×${Math.round(f.height * f.latentUpscale)}`;
  console.log(`⇒ 预期成片像素 ≈ 基础 × 倍率 = ${f.width}×${f.height} × ${f.latentUpscale} ≈ ${expected}（**结构推算**；本次零提交，未 ffprobe 实测，实际以出片后 ffprobe 为准）`);
  console.log(`   说明：VAE 潜空间边长 = 像素/8，放大在潜空间做（×${f.latentUpscale}）后再解码 ×8，故输出像素随倍率一起放大；若放大不生效会退化成基础分辨率——本层已在 ①A 断言 810 保留且 811/45 接线正确。`);

  // ───────────────── ①C 真提交（**默认不跑**，仅 --submit）─────────────────
  hr("①C 真提交两档到 ComfyUI（只提交拿 promptId，随后严格取消）" + (submit ? "" : " —— 本次零提交（默认干跑；加 --submit 才跑）"));
  if (submit) {
    for (const tier of ["draft", "final"]) {
      const res = await runVideo({ jobId, segment: 1, settings, tier, submitOnly: true });
      console.log(`tier=${tier} →`, JSON.stringify({ ok: res.ok, promptId: res.promptId, nodeName: res.nodeName, tierInfo: res.tierInfo, error: res.error || "" }));
      failures += !check(`${tier} 档真提交成功（拿到 promptId）`, res.ok && Boolean(res.promptId));
      if (tier === "final" && res.tierInfo) {
        failures += !check("真提交时正片档 810 倍率写进模板", res.tierInfo.final?.upscale?.scale === resolveTier(settings, "final").latentUpscale);
        failures += !check("真提交时正片档 23.denoise 写进模板", res.tierInfo.final?.scheduler?.denoise === resolveTier(settings, "final").denoise);
      }
    }
  } else {
    console.log("（零提交：跳过两档真提交；①A/①B 已从构建出的工作流读回同样的节点值）");
  }

  // ───────────────── ①D 真出正片 + ffprobe（默认跳过，--video 才跑）─────────────────
  hr("①D 真出正片档成片（最多一次，约 15 分钟）" + (wantVideo ? "" : " —— 本次未跑（要加 --submit --video 才跑）"));
  let realFinal = null;
  if (wantVideo) {
    const res = await runVideo({ jobId, segment: 1, settings, tier: "final" });
    console.log("runVideo(final) →", JSON.stringify({ ok: res.ok, file: res.file, bytes: res.bytes, elapsedMs: res.elapsedMs, tierInfo: res.tierInfo, error: res.error || "" }));
    if (res.ok) {
      const abs = stateFile(jobId, res.file);
      const { stdout } = await execFileP("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height,nb_frames,r_frame_rate", "-show_entries", "format=duration", "-of", "json", abs], { windowsHide: true });
      const info = JSON.parse(stdout);
      const st = info.streams?.[0] || {}; const dur = Number(info.format?.duration || 0);
      realFinal = { file: res.file, bytes: res.bytes, width: st.width, height: st.height, nbFrames: st.nb_frames, fps: st.r_frame_rate, duration: dur, base: resolveTier(settings, "final"), upscale: resolveTier(settings, "final").latentUpscale };
      console.log("ffprobe 实测 =", JSON.stringify(realFinal));
      const basePx = `${realFinal.base.width}×${realFinal.base.height}`;
      console.log(`基础分辨率（generation.final.*）= ${basePx} → ×放大倍率 ${realFinal.upscale} → 预期 ≈ ${Math.round(realFinal.base.width * realFinal.upscale)}×${Math.round(realFinal.base.height * realFinal.upscale)}；ffprobe 实际 = ${st.width}×${st.height}`);
      failures += !check("成片宽/高 > 基础分辨率（放大真体现在输出像素上）", st.width > realFinal.base.width || st.height > realFinal.base.height);
      failures += !check("成片时长 > 0", dur > 0);
    } else failures += 1;
  }

  // ───────────────── ② 转场设计 + 转场图 + 被 refs.json 引用 ─────────────────
  hr("② 转场：代码路径 + 构建读回（零提交） + 真实产物/引用记录");
  const txJob = "v62-tx";
  // ②-α 代码路径（只读）：转场图复用场景模板；runImage(type=transition) 落 transitions/<甲→乙>.png 并回写该条 image；
  // enrich 解析段 refs 时按 transitions.json 该条的 image.file / image.id 引用（type=transition）。
  console.log("代码路径：media.js IMAGE_TEMPLATES.transition（模板 image_scene.json，提示词节点 115、出图节点 353、尺寸节点 95/96）");
  console.log("          → runImage 落盘 transitions/<name>.png 并回写 transitions.json.image；enrich 按 type=transition 引用。");

  const txState = await readState(txJob, "transitions.json");
  const entries = txState.ok && Array.isArray(txState.data?.transitions) ? txState.data.transitions : [];
  // 桩（仅当没有真实产物时用于构建读回）：一条 bridgeNeed=需要 且有 imagePrompt 的换场设计。
  const STUB = {
    index: 1, id: "transition-1", name: "修表摊棚子→市场口", fromSegment: 1, toSegment: 2,
    fromScene: "修表摊棚子", toScene: "市场口", sameScene: false, technique: "动作承接",
    description: "（桩）上一段结尾女人从棚子后门钻出、贴墙走进窄巷；下一段从巷口铁栅外接上，翻过铁栅落到河堤，再进市场口。",
    reason: "（桩）两场之间有一段可拍的中间过程（窄巷—铁栅—河堤），需要一张过渡空间图把两侧接上。",
    bridgeNeed: "需要", bridgeNeedReason: "（桩）中间过程有具体空间可交代，需要一张桥接画面。",
    directing: "（桩）上一段结尾镜头收到她钻进窄巷的背影；切点落在她手撑铁栅的一瞬；下一段开头从河堤碎砖上的落地起。",
    imagePrompt: "雨夜，一条堆满废纸箱与锈铁皮的窄巷；巷子尽头是一道半塌的铁栅缺口，栅外是湿滑的石阶与河堤碎砖；棚子后门的暖黄灯光从画面左手边照进巷子，巷子深处是市场口旧灯箱的冷白微光；地面有积水反光，空无一人。",
    image: { id: "", file: "" },
  };
  const realEntry = entries.find((t) => String(t.image?.file || "").trim())
    || entries.find((t) => t.bridgeNeed === "需要" && String(t.imagePrompt || "").trim());
  const sample = realEntry || STUB;
  console.log(`本次构建读回用的转场条目（来源：${realEntry ? "transitions.json（真实）" : "桩 STUB（无真实产物）"}）=`, JSON.stringify({ name: sample.name, bridgeNeed: sample.bridgeNeed, technique: sample.technique }));

  // ②-β 构建读回（零提交）：buildImageWorkflow(type=transition) → 读回真写进节点的值
  const txBuilt = buildImageWorkflow({ workflow: await loadTemplate("image_scene.json"), type: "transition", prompt: sample.imagePrompt, settings });
  const txWf = txBuilt.workflow;
  const txSize = resolveImageSize(settings, "transition");
  const txRel = path.posix.join("transitions", `${safeName(sample.name, "transition")}.png`);
  console.log("构建读回：模板 =", txBuilt.spec.file, "｜提示词节点 115.prompt =", JSON.stringify(`${String(txWf["115"].inputs.prompt).slice(0, 24)}…`));
  console.log("          输出节点 =", txBuilt.outputNode, "｜尺寸 95/96 =", `${txWf["95"].inputs.value}×${txWf["96"].inputs.value}`, "｜seed 节点 121 =", txWf["121"]?.inputs?.seed, "｜目标落盘 =", txRel);
  failures += !check("转场图代码路径＝场景模板 115/353（能构建出转场图工作流）", txBuilt.spec.file === "image_scene.json" && txBuilt.spec.promptNode === "115" && txBuilt.outputNode === "353");
  failures += !check("imagePrompt 真写进节点 115", String(txWf["115"].inputs.prompt) === String(sample.imagePrompt));
  failures += !check("转场图尺寸（按场景尺寸）真写进 95/96", txWf["95"].inputs.value === txSize.width && txWf["96"].inputs.value === txSize.height);
  failures += !check("转场图目标路径 = transitions/<甲→乙>.png", txRel.startsWith("transitions/") && txRel.endsWith(".png"));

  // ②-γ 真实产物 + 被 refs 引用（历史真出图记录；文件真实存在，本次不重出）
  if (realEntry) {
    const abs = stateFile(txJob, realEntry.image.file);
    const exists = await fs.access(abs).then(() => true).catch(() => false);
    const st = exists ? await fs.stat(abs) : null;
    console.log(`真实转场图文件：data/${txJob}/${realEntry.image.file}（存在=${exists}，${st?.size || 0} 字节）｜transitions.json 回写 image.id=${realEntry.image?.id || ""}`);
    failures += !check("真实转场图文件存在（历史真出图产物）", exists);
    const refs = await readState(txJob, "segments/2/refs.json");
    const list = refs.ok && Array.isArray(refs.data?.refs) ? refs.data.refs : [];
    const txRef = list.find((r) => r.type === "transition");
    console.log("第 2 段 refs.json 里的转场引用 =", JSON.stringify(txRef || null));
    failures += !check("第 2 段 refs.json 引用了该转场图（type=transition 且 file 一致）", Boolean(txRef) && txRef.file === realEntry.image.file);
  } else {
    console.log("（无真实转场图产物：本段只完成 ②-α/②-β 的代码路径与构建读回；引用链本次未复现——如实报告）");
  }

  // ②-δ（可选，--llm）：只重跑 enrich(2)（非破坏性：不改 transitions.json），验证它仍会把转场图写进段 refs（打 LLM，不出图）。
  if (!skipLlm && !skipTransitions && realEntry) {
    const enrich = await runEnrich({ segment: 2 }, { jobId: txJob, settings, round: 0 });
    console.log("runEnrich(2)（--llm）→", JSON.stringify({ ok: enrich.ok, refCount: enrich.refCount, missing: enrich.missing, error: enrich.error || "" }));
    const refs2 = await readState(txJob, "segments/2/refs.json");
    const txRef2 = (refs2.ok ? refs2.data.refs : []).find((r) => r.type === "transition");
    failures += !check("重跑 enrich 后段 refs 仍引用转场图", Boolean(txRef2));
  } else if (!skipLlm && !skipTransitions) {
    console.log("（--llm：无真实转场图条目，跳过 enrich 复现）");
  } else {
    console.log("（默认干跑：不重跑 enrich；加 --llm 才打 LLM 复现）");
  }

  hr(`结论：${failures === 0 ? "全部断言通过" : `有 ${failures} 条未通过（如实列出）`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
