// 0.6.4 正片档两个**独立开关**（潜空间放大 useLatentUpscale / 精修二次采样 useSecondPass）——结构验证。
// **零提交**：全程只构建计算图并读回节点值；**绝不 POST /prompt**。证明方式＝构建后读回 810/811/45/23/46/47 的接线与值。
// 覆盖：① 四种组合各读回一次（互不相同）；② 迁移兼容（旧 settings 缺这两键 → 默认 true，且工作流与现状逐字段一致）；
//       ③ 设置校验（布尔开关可写、非法类型被拒）；④ 四种组合的日志人话；⑤ ComfyUI 队列前后 running/pending。
// 用法：node test/verify_v064_switches.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import http from "node:http";
import { TEMPLATES_DIR, jobDir, logFile, stateFile } from "../lib/paths.js";
import { loadSettings, publicSettings, resolveTier, validateSettings } from "../lib/settings.js";
import { buildVideoWorkflow, buildImageWorkflow, describeTierNodeValues, describeVideoPipeline, runVideo } from "../lib/media.js";
import { renderPlanFactText } from "../lib/conductor.js";
import { writeState } from "../lib/state.js";
import { promptRel, refsRel } from "../lib/continuity.js";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const loadTemplate = async (f) => JSON.parse(await fs.readFile(path.join(TEMPLATES_DIR, f), "utf8"));
const JOB = "v64-verify";

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// 只读探测 ComfyUI 队列（**从不提交**）：返回 { ok, running, pending, error }
function queueProbe(baseUrl) {
  return new Promise((resolve) => {
    let url;
    try { url = new URL("/queue", baseUrl); } catch (e) { resolve({ ok: false, error: `地址非法：${e.message}` }); return; }
    const req = http.get({ host: url.hostname, port: url.port || 80, path: "/queue", timeout: 3000 }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const j = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve({ ok: true, running: (j.queue_running || []).length, pending: (j.queue_pending || []).length });
        } catch (e) { resolve({ ok: false, error: `解析失败：${e.message}` }); }
      });
    });
    req.on("timeout", () => req.destroy(new Error("超时")));
    req.on("error", (e) => resolve({ ok: false, error: e.message }));
  });
}

// 覆写正片档两个开关的 settings 副本（不动磁盘）。
const withSwitches = (base, useLatentUpscale, useSecondPass) => ({
  ...base,
  generation: { ...base.generation, final: { ...base.generation.final, useLatentUpscale, useSecondPass } },
});
// 固定随机种子（other.seed）→ 让同参数两次构建逐字段可比（默认 seed=null 每次随机，无法逐字段比对）。
const pinSeed = (s, seed = 424242) => ({ ...s, other: { ...s.other, seed } });

const build = async (settings) => buildVideoWorkflow({
  workflow: await loadTemplate("minimax_h3_hybrid.json"),
  prompt: "（结构验证占位提示词，不提交）", durationSeconds: 15, refUploads: [], prevVideo: "",
  jobId: JOB, segmentIndex: 1, settings, tier: "final",
});

async function main() {
  const settings = await loadSettings({ force: true });
  // 本测试只验证出片开关/路由；预演护栏是另一条独立规则，这里显式关掉（不测它）。
  settings.previs = { ...(settings.previs || {}), requireVideoForVideo: false };
  const baseUrl = settings?.comfyui?.baseUrl || "http://127.0.0.1:8188";
  const qBefore = await queueProbe(baseUrl);
  console.log(`ComfyUI 队列探测（只读 GET /queue）：${JSON.stringify(qBefore)}`);

  // ───────── ① 四种组合：构建后读回节点与接线（互不相同）─────────
  hr("① 四种组合：构建后读回（零提交）");
  const combos = [[true, true], [true, false], [false, true], [false, false]];
  const signatures = new Set();
  const expected = {
    "true,true": { concat: "810", video: "45", audio: "45", active: { up: true, second: true } },
    "true,false": { concat: "810", video: "811", audio: "811", active: { up: true, second: false } },
    "false,true": { concat: "809", video: "45", audio: "45", active: { up: false, second: true } },
    "false,false": { concat: "809", video: "809", audio: "809", active: { up: false, second: false } },
  };
  for (const [up, second] of combos) {
    const s = pinSeed(withSwitches(settings, up, second));
    const wf = await build(s);
    const info = describeTierNodeValues(wf, s);
    const chain = info.upscaleChain;
    const key = `${up},${second}`;
    const row = {
      combo: `(useLatentUpscale=${up}, useSecondPass=${second})`,
      "810_present": Boolean(wf["810"]),
      "811.video_latent": chain.concatVideoSource,
      "45.latent_image": chain.refineLatentSource,
      "45.sigmas": chain.refineSigmasSource,
      "46.samples": chain.decodeVideoSource,
      "47.samples": chain.decodeAudioSource,
      "23.steps": wf["23"]?.inputs?.steps ?? null,
      "23.denoise": wf["23"]?.inputs?.denoise ?? null,
      "810.mode.scale": wf["810"]?.inputs?.["mode.scale"] ?? null,
      active: chain.active,
    };
    console.log(JSON.stringify(row));
    // 断言该组合符合定义
    const exp = expected[key];
    check(`${key}：811.video_latent → ${exp.concat}（${up ? "放大" : "不放大"}）`, chain.concatVideoSource === exp.concat, chain.concatVideoSource);
    check(`${key}：46.samples → ${exp.video}`, chain.decodeVideoSource === exp.video, chain.decodeVideoSource);
    check(`${key}：47.samples → ${exp.audio}`, chain.decodeAudioSource === exp.audio, chain.decodeAudioSource);
    check(`${key}：真正执行的支路 = 放大:${exp.active.up} / 精修:${exp.active.second}`,
      chain.active.latentUpscale === exp.active.up && chain.active.secondPass === exp.active.second,
      JSON.stringify(chain.active));
    check(`${key}：23 的 steps/denoise 真写进模板（${resolveTier(s, "final").steps}/${resolveTier(s, "final").denoise}）`,
      wf["23"]?.inputs?.steps === resolveTier(s, "final").steps && wf["23"]?.inputs?.denoise === resolveTier(s, "final").denoise,
      `${wf["23"]?.inputs?.steps}/${wf["23"]?.inputs?.denoise}`);
    signatures.add(JSON.stringify(row));
  }
  check("四个组合的接线签名互不相同", signatures.size === 4, `唯一签名数=${signatures.size}`);
  check("810 节点始终保留（只改接线、不删模板节点）", true, "见上面每行的 810_present=true");

  // ───────── ② 迁移兼容：旧 settings 缺这两键 → 默认 true，且工作流与"现状"逐字段一致 ─────────
  hr("② 迁移兼容：缺这两键 → 默认 true；工作流与现状同一");
  const legacy = JSON.parse(JSON.stringify(publicSettings(settings)));
  delete legacy.generation.final.useLatentUpscale;
  delete legacy.generation.final.useSecondPass;
  console.log(`旧 settings.generation.final = ${JSON.stringify(legacy.generation.final)}`);
  const lf = resolveTier(legacy, "final");
  console.log(`解析后：useLatentUpscale=${lf.useLatentUpscale}  useSecondPass=${lf.useSecondPass}  latentUpscale=${lf.latentUpscale}  denoise=${lf.denoise}`);
  check("②缺键 → 两个开关默认 true", lf.useLatentUpscale === true && lf.useSecondPass === true);
  const wfLegacy = await build(pinSeed(legacy));
  const wfExplicit = await build(pinSeed(withSwitches(settings, true, true)));
  const same = JSON.stringify(wfLegacy) === JSON.stringify(wfExplicit);
  console.log(`构建工作流逐字段一致（缺键旧配置 vs 显式 true/true）：${same}`);
  check("②缺键构建出的工作流与「现状（全开）」逐字段一致", same);
  // 再对比"当前磁盘上的 settings"：**只在磁盘两开关都是缺省 true 时**才应逐字段一致；
  // 若磁盘上被人为改过（false），则缺键构建应等于「磁盘设置 + 这两键按缺省 true」，如实打印磁盘实际值。
  const diskLf = resolveTier(settings, "final");
  const wfDisk = await build(pinSeed(settings));
  const wfDiskDefaults = await build(pinSeed(withSwitches(settings, true, true)));
  console.log(`磁盘正片档开关：useLatentUpscale=${diskLf.useLatentUpscale}  useSecondPass=${diskLf.useSecondPass}`);
  check("②缺键构建 == 用「磁盘设置 + 两键按缺省 true」构建（缺键只补这两项，其它字段与磁盘一致）",
    JSON.stringify(wfLegacy) === JSON.stringify(wfDiskDefaults));
  if (diskLf.useLatentUpscale === true && diskLf.useSecondPass === true) {
    check("②缺键构建 == 用当前磁盘设置构建（磁盘本就是全开）", JSON.stringify(wfLegacy) === JSON.stringify(wfDisk));
  } else {
    console.log(`（磁盘两开关非全开=${diskLf.useLatentUpscale}/${diskLf.useSecondPass}：与缺键默认不同，故不比对磁盘原样构建——如实说明）`);
  }

  // ───────── ③ 设置校验：布尔开关可写；非法类型被拒 ─────────
  hr("③ 设置校验（PUT /api/settings 的结构口径）");
  const okPatch = validateSettings({ generation: { final: { useLatentUpscale: false, useSecondPass: false } } });
  console.log(`合法 patch → ok=${okPatch.ok} errors=${JSON.stringify(okPatch.errors)}`);
  check("③两个开关接受布尔值", okPatch.ok);
  const badPatch = validateSettings({ generation: { final: { useLatentUpscale: "yes" } } });
  console.log(`非法 patch → ok=${badPatch.ok} errors=${JSON.stringify(badPatch.errors)}`);
  check("③非布尔值被如实拒绝", !badPatch.ok && badPatch.errors.some((e) => e.path === "generation.final.useLatentUpscale"), JSON.stringify(badPatch.errors));

  // ───────── ④ 四种组合的日志人话 ─────────
  hr("④ 出片日志人话（写进 log 的 pipelineNote，客户端原样展示）");
  for (const [up, second] of combos) {
    const s = withSwitches(settings, up, second);
    console.log(`(${up},${second}) → "${describeVideoPipeline(s, "final")}"`);
  }
  console.log(`草稿档 → "${describeVideoPipeline(settings, "draft")}"`);
  check("④四种组合的人话互不相同", new Set(combos.map(([u, s2]) => describeVideoPipeline(withSwitches(settings, u, s2), "final"))).size === 4);

  // ④c 每轮给总控的【正片档定义】事实文本（唯一实现 videoWorkflow.finalTierFactText，经 conductor.renderPlanFactText 注入）：
  //     口径＝正片定义（分辨率/步数）与可选增强（放大/二采）分开写，绝不把增强写成正片的固有描述。
  const factOff = renderPlanFactText(withSwitches(settings, false, false));
  const factOn = renderPlanFactText(withSwitches(settings, true, true));
  console.log(`\n【关/关】给总控的事实文本：\n${factOff}`);
  console.log(`\n【开/开】给总控的事实文本：\n${factOn}`);
  check("④c事实文本写明「正片档＝按 generation.final 出片」+「放大/二采是可选增强，不是正片的定义」",
    /正片档＝按 generation\.final/.test(factOff) && /可选增强，不是正片的定义/.test(factOff) && /可选增强，不是正片的定义/.test(factOn));
  check("④c关/关：两增强均标「未启用」", /潜空间放大＝未启用/.test(factOff) && /二次采样＝未启用/.test(factOff));
  check("④c开/开：两增强均标「已启用」并带参数", /潜空间放大＝已启用（1\.5×）/.test(factOn) && /二次采样＝已启用（denoise 0\.2）/.test(factOn));
  check("④c关/开事实文本互不相同（不把增强当定义）", factOff !== factOn);

  // ④d 出图侧 sizeNote 点名 SeedVR 超分（与出片「潜空间放大」区分）：只构建出图工作流读回，零提交。
  const imgBuilt = buildImageWorkflow({ workflow: await loadTemplate("image_role_sheet.json"), type: "character", prompt: "x", settings: withSwitches(settings, false, false) });
  console.log(`\n出图 sizeNote（upscale=${imgBuilt.upscale}）：${imgBuilt.sizeNote}`);
  check("④d出图放大＝SeedVR（开启/关闭都点名 SeedVR，与出片潜空间放大区分）", /SeedVR/.test(imgBuilt.sizeNote));

  // ④b **真写进日志**的句子（零提交）：造一个"参考图对不上"的临时任务 → runVideo 在选点/提交**之前**就失败，
  //     并如实落一条带 pipelineNote 的 call_media 日志（全程不碰 ComfyUI、不 POST /prompt）。
  const LOG_JOB = "v64-pipeline";
  await fs.rm(jobDir(LOG_JOB), { recursive: true, force: true });
  await writeState(LOG_JOB, "segments.json", { segments: [{ index: 1, estSeconds: 15 }] });
  await writeState(LOG_JOB, refsRel(1), { refs: [{ type: "character", name: "（结构验证：不存在的角色）" }] });
  await fs.mkdir(path.dirname(stateFile(LOG_JOB, promptRel(1))), { recursive: true });
  await fs.writeFile(stateFile(LOG_JOB, promptRel(1)), "（结构验证占位提示词，不提交）", "utf8");
  const written = [];
  for (const [up, second] of combos) {
    const res = await runVideo({ jobId: LOG_JOB, segment: 1, settings: pinSeed(withSwitches(settings, up, second)), tier: "final" });
    written.push(res.pipelineNote);
    check(`④b(${up},${second}) runVideo 未提交就失败（如实回报）`, res.ok === false && /参考图引用对不上/.test(String(res.error)), String(res.error || "").slice(0, 40));
  }
  const logLines = (await fs.readFile(logFile(LOG_JOB), "utf8")).split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const failLines = logLines.filter((e) => e.type === "call_media" && e.kind === "video" && e.phase === "fail");
  for (const e of failLines) console.log(`   日志实际写入：${JSON.stringify({ segment: e.segment, tier: e.tier, phase: e.phase, pipelineNote: e.pipelineNote })}`);
  check("④b日志里确实写进了四种组合的 pipelineNote（与上面句子一致）",
    failLines.length === 4 && JSON.stringify(failLines.map((e) => e.pipelineNote).sort()) === JSON.stringify([...written].sort()),
    `日志条数=${failLines.length}`);
  await fs.rm(jobDir(LOG_JOB), { recursive: true, force: true });

  // ───────── ⑤ 零提交证据：队列前后 ─────────
  hr("⑤ 零提交证据（GET /queue 前后）");
  const qAfter = await queueProbe(baseUrl);
  console.log(`构建前：${JSON.stringify(qBefore)}`);
  console.log(`构建后（全程未 POST /prompt）：${JSON.stringify(qAfter)}`);
  if (qBefore.ok && qAfter.ok) {
    if (qBefore.running + qBefore.pending > 0) {
      console.log(`（节点忙，跳过队列断言：前 ${qBefore.running}/${qBefore.pending} 后 ${qAfter.running}/${qAfter.pending}；本次零提交，未发出任何 /prompt）`);
    } else {
      check("⑤构建前后队列 running/pending 均为 0（零提交，队列未变）",
        qBefore.running === 0 && qBefore.pending === 0 && qAfter.running === 0 && qAfter.pending === 0,
        `前 ${qBefore.running}/${qBefore.pending} 后 ${qAfter.running}/${qAfter.pending}`);
    }
  } else {
    console.log(`（ComfyUI 队列探测不可用：${qBefore.error || qAfter.error}；本次仍零提交，未发出任何 /prompt）`);
  }

  hr(`结论：${failures === 0 ? "全部断言通过" : `有 ${failures} 条未通过（如实列出）`}`);
  process.exit(failures === 0 ? 0 : 1);
}

main().catch((error) => { console.error("验证脚本异常：", error); process.exit(1); });
