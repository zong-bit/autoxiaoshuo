// 「音频参考（人声固定）」验证（**零提交、隔离临时目录**）——用户 2026-10-07 两次定稿：
//   ·「音频参考没有给入口」→ 入口落在**任务集**（资产集里 kind=audio 的素材）；
//   ·「这个参考音频怎么只能挂一个？这个工作流支持3个啊」→ **最多 3 条**。
//
// 现状/口径：
//   · 入口＝**任务集**（`_presets/<id>/meta.json` 的 `audioAssetIds`，最多 3 条，指向资产集 kind=audio 的素材）——
//     在「新建任务」的任务集栏下选/改，随任务集保存；任务集编辑器里也能「改音频参考」。
//   · 资产集（`_assets/`）**收音频**：.wav/.mp3/.flac/.m4a/.aac/.ogg/.opus（kind 自动＝audio，无宽高）。
//   · 新建任务时：逐条**复制进任务 uploads/** → 写 `jobSettings.audioRefs`（→ 出片时 media.runVideo 逐条上传到
//     算力节点 input，buildVideoWorkflow 挂到 H3 的 `ref_audios.ref_audio_0/1/2`）。
//   · 上限 3 的来源：ComfyUI `/object_info/MiniMaxH3ReferenceToVideo` 的 `ref_audios`（autogrow，prefix=ref_audio_，max=3）。
//
// 覆盖：
//   ① 任务设置：audioRefs 可写可读；**只接受 uploads/ 下的裸文件名**、最多 3 条、类型不对如实拒绝；旧单值字段兼容读入。
//   ② 出片接线（构建计算图读回节点，**零提交**）：N 条 → N 个 LoadAudio(9100+i) + ref_audios.ref_audio_i；
//      不给 → 一条都不挂（连模板自带的占位 LoadAudio(18) 也摘掉）。
//   ③ 事实文本：有/无两种口径都如实（不静默）。
//   ④ 复跑（rerunJob）照带音频参考：副本真落盘才带，文件不在盘上就如实不带。
//   ⑤ 资产集收音频（kind=audio）→ 任务集存 audioAssetIds（可清空、缺失如实标、超上限截到 3）
//      → 新建任务逐条复制进 uploads/ + 落 audioRefs。
import { makeFixtureJob } from "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { TEMPLATES_DIR, jobDir } from "../lib/paths.js";
import { loadJobSettings, saveJobSettings, resolveAudioRefs, audioRefsFactText, audioRefsBindingFactText, validateJobSettings, AUDIO_MAX } from "../lib/jobSettings.js";
import { buildVideoWorkflow } from "../lib/videoWorkflow.js";
import { rerunJob } from "../lib/job.js";
import { addAssets, copyAssetIntoJobUploads } from "../lib/assets.js";
import { createPreset, patchPreset, getPreset } from "../lib/presets.js";
import { loadSettings } from "../lib/settings.js";

const JOB = makeFixtureJob("_verify_audio_ref");
let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const loadTemplate = async (f) => JSON.parse(await fs.readFile(path.join(TEMPLATES_DIR, f), "utf8"));

async function main() {
  // ───────── ① 任务设置：audioRefs 的读写与结构护栏 ─────────
  hr("① 任务设置 jobSettings.audioRefs（唯一入口，落 uploads/ 下的裸文件名；最多 3 条）");
  const empty = await loadJobSettings(JOB);
  check("①-1 没设置过 → 如实空数组（不假装有）",
    Array.isArray(empty.settings.audioRefs) && empty.settings.audioRefs.length === 0,
    JSON.stringify(empty.settings));

  const three = ["宗馨薇.mp3", "观澜.mp3", "路人.wav"];
  const saved = await saveJobSettings(JOB, { audioRefs: three });
  check("①-2 写入 3 条 audioRefs → 成功且读回一致（顺序保持＝挂 ref_audio_0/1/2 的顺序）",
    saved.ok === true && JSON.stringify(saved.settings.audioRefs) === JSON.stringify(three), JSON.stringify(saved.settings));
  const reread = await loadJobSettings(JOB);
  check("①-3 重新读回 → 值还在（且与正文起始时间互不干扰）",
    JSON.stringify(reread.settings.audioRefs) === JSON.stringify(three) && typeof reread.settings.storyStartTime === "string",
    JSON.stringify(reread.settings));

  const bad1 = validateJobSettings({ audioRefs: ["../secrets.wav"] });
  const bad2 = validateJobSettings({ audioRefs: ["sub/人声.wav"] });
  const bad3 = validateJobSettings({ audioRefs: "人声.wav" });
  const bad4 = validateJobSettings({ audioRefs: ["a.wav", "b.wav", "c.wav", "d.wav"] });
  check("①-4 路径穿越/子目录/非数组/超 3 条 → 一律如实拒绝（结构护栏，不静默改写）",
    bad1.ok === false && bad2.ok === false && bad3.ok === false && bad4.ok === false,
    `${JSON.stringify(bad1.errors?.[0]?.message)} / ${JSON.stringify(bad4.errors?.[0]?.message)}`);
  check(`①-5 上限＝${AUDIO_MAX}（与 H3 的 ref_audios max 一致）`, AUDIO_MAX === 3, `AUDIO_MAX=${AUDIO_MAX}`);
  check("①-6 未知键仍被拒（不是放开整个设置）",
    validateJobSettings({ whatever: "x" }).ok === false && validateJobSettings({ storyStartTime: "雨夜", audioRefs: ["a.wav"] }).ok === true);

  const cleared = await saveJobSettings(JOB, { audioRefs: [] });
  check("①-7 清空 audioRefs → 回到「未提供」（可撤销）", cleared.ok === true && resolveAudioRefs(cleared.raw).length === 0);
  // 旧单值字段（当时真实数据）读取时并入数组——如实兼容，不丢用户已设的东西。
  check("①-8 旧单值字段 audioRef（字符串）读取时并入 audioRefs（兼容真实旧数据）",
    JSON.stringify(resolveAudioRefs({ audioRef: "旧人声.wav" })) === JSON.stringify(["旧人声.wav"]),
    JSON.stringify(resolveAudioRefs({ audioRef: "旧人声.wav" })));
  await saveJobSettings(JOB, { audioRefs: three });

  // ───────── ② 出片接线：按实际条数动态挂 9100+i（零提交） ─────────
  hr("② 出片接线（构建计算图读回节点，**零提交**）");
  const settings = await loadSettings({ force: true });
  const tplA = await loadTemplate("minimax_h3_hybrid.json");
  const wfNo = buildVideoWorkflow({ workflow: tplA, prompt: "x", durationSeconds: 15, refUploads: [], audioUploads: [], prevVideo: "", jobId: JOB, segmentIndex: 1, settings, tier: "final" });
  const noKeys = Object.keys(wfNo["960"]?.inputs || {}).filter((k) => k.startsWith("ref_audios."));
  check("②-1 没给音频参考 → 一条都不挂（960 无 ref_audios.*，模板自带占位 LoadAudio(18) 也摘掉）",
    noKeys.length === 0 && !wfNo["18"] && !wfNo["9100"],
    `ref_audios=${JSON.stringify(noKeys)} 18=${Boolean(wfNo["18"])}`);

  const tplB = await loadTemplate("minimax_h3_hybrid.json");
  const uploads3 = [
    { filename: "v2audio_job_1.mp3", label: "宗馨薇.mp3" },
    { filename: "v2audio_job_2.mp3", label: "观澜.mp3" },
    { filename: "v2audio_job_3.wav", label: "路人.wav" },
  ];
  const wf3 = buildVideoWorkflow({ workflow: tplB, prompt: "x", durationSeconds: 15, refUploads: [], audioUploads: uploads3, prevVideo: "", jobId: JOB, segmentIndex: 1, settings, tier: "final" });
  const nodes3 = ["9100", "9101", "9102"].map((id) => wf3[id]);
  check("②-2 给 3 条 → 建 3 个 LoadAudio(9100/9101/9102)，audio 各自＝上传后的文件名",
    nodes3.every((n) => n?.class_type === "LoadAudio") && nodes3.map((n) => n.inputs.audio).join(",") === "v2audio_job_1.mp3,v2audio_job_2.mp3,v2audio_job_3.wav",
    JSON.stringify(nodes3.map((n) => n?.inputs?.audio)));
  check("②-3 960 的 ref_audio_0/1/2 分别指向这 3 个节点（人声固定接线）",
    ["0", "1", "2"].every((i) => JSON.stringify(wf3["960"]?.inputs?.[`ref_audios.ref_audio_${i}`]) === JSON.stringify([`910${i}`, 0])),
    JSON.stringify([0, 1, 2].map((i) => wf3["960"]?.inputs?.[`ref_audios.ref_audio_${i}`])));
  check("②-3b 没有越界的 ref_audio_3（严格按上限 3）",
    wf3["960"]?.inputs?.["ref_audios.ref_audio_3"] === undefined);

  const tplC = await loadTemplate("minimax_h3_hybrid.json");
  const wf1 = buildVideoWorkflow({ workflow: tplC, prompt: "x", durationSeconds: 15, refUploads: [], audioUploads: [{ filename: "only.mp3" }], prevVideo: "", jobId: JOB, segmentIndex: 1, settings, tier: "final" });
  check("②-4 只给 1 条 → 只有 ref_audio_0（1/2 不挂，也不留空占位）",
    wf1["9100"]?.inputs?.audio === "only.mp3" && wf1["960"]?.inputs?.["ref_audios.ref_audio_0"]?.[0] === "9100"
      && wf1["960"]?.inputs?.["ref_audios.ref_audio_1"] === undefined && wf1["960"]?.inputs?.["ref_audios.ref_audio_2"] === undefined);

  const tplDisk = await loadTemplate("minimax_h3_hybrid.json");
  check("②-5 模板文件**没有被改动**（构建只改内存里的图；磁盘上占位节点 18 还在、audio 仍为空）",
    tplDisk["18"]?.inputs?.audio === "" && JSON.stringify(tplDisk["960"]?.inputs?.["ref_audios.ref_audio_0"]) === JSON.stringify(["18", 0]),
    `18.audio=${JSON.stringify(tplDisk["18"]?.inputs?.audio)}`);

  // ───────── ③ 事实文本：有/无两种口径都如实 + **必须要求绑 <Audio N>** ─────────
  //（用户 2026-10-07 报障：观澜的台词串了别人的音色——根因就是"只说程序会挂音频、没说要在提示词里绑定"）
  hr("③ 事实文本（喂给总控/enrich/质检，如实且**要求绑定**）");
  const factNone = audioRefsFactText({ audioRefs: [] });
  check("③-1 未提供 → 如实说「用户未提供、不挂参考音频」",
    factNone.includes("用户未提供") && factNone.includes("LoadAudio"));
  const fact2 = audioRefsFactText({ audioRefs: ["宗馨薇.mp3", "观澜.mp3"] });
  check("③-2 已提供（给总控）→ 逐条标出「第 N 条＝<Audio N>（文件名）」+ 顺序会挂到 ref_audios",
    fact2.includes("2 条") && fact2.includes("第 1 条＝<Audio 1>（宗馨薇.mp3）") && fact2.includes("第 2 条＝<Audio 2>（观澜.mp3）")
      && fact2.includes("ref_audio_0"),
    fact2.slice(0, 150));
  check("③-2b **不许**再写「你不用在提示词里写音频参数」那套（那句错引导正是串音色的根因）",
    !fact2.includes("你不用在提示词里写音频参数") && fact2.includes("<Audio N>"),
    fact2.includes("你不用在提示词里写音频参数") ? "仍含错话" : "已去掉，且要求绑定");

  const bindFact = audioRefsBindingFactText({ audioRefs: ["宗馨薇.mp3", "观澜.mp3"] });
  check("③-3 已提供（给 enrich/质检）→ 说明「第 N 条＝<Audio N>」+ **能对上说话者才绑、对不上就不绑**",
    bindFact.includes("第 1 条＝<Audio 1>") && bindFact.includes("对得上") && bindFact.includes("不算绑上")
      && bindFact.includes("voiceOnly") && bindFact.includes("都不写"),
    bindFact.slice(0, 150));
  check("③-3b 给 enrich/质检的清单仍**不替 agent 配对**（哪条对应哪个角色由 agent 判）",
    bindFact.includes("程序不替你配对"), bindFact.slice(0, 60));
  check("③-4 未提供 → 明确「不要在提示词里写 <Audio N>」", audioRefsBindingFactText({ audioRefs: [] }).includes("不要在提示词里写 `<Audio N>`"));

  // ───────── ④ 复跑（rerunJob）照带音频参考：副本真落盘才带，否则如实不带 ─────────
  hr("④ 复跑（用同一套再跑一次）照带音频参考");
  const src = makeFixtureJob("_verify_audio_rerun_src");
  await fs.mkdir(path.join(jobDir(src), "uploads"), { recursive: true });
  await fs.writeFile(path.join(jobDir(src), "story.txt"), "第一段正文。\n", "utf8");
  await fs.writeFile(path.join(jobDir(src), "uploads", "人声A.wav"), "RIFFfakeA", "utf8");
  await fs.writeFile(path.join(jobDir(src), "uploads", "人声B.wav"), "RIFFfakeB", "utf8");
  await saveJobSettings(src, { audioRefs: ["人声A.wav", "人声B.wav", "不在盘上的.wav"] });
  const dst = makeFixtureJob("_verify_audio_rerun_dst");
  const carried = await rerunJob(dst, src, {});
  const dstSet = await loadJobSettings(dst);
  const copiesOk = (await Promise.all(["人声A.wav", "人声B.wav"].map((f) => fs.stat(path.join(jobDir(dst), "uploads", f)).then((s) => s.isFile()).catch(() => false)))).every(Boolean);
  check("④-1 源任务 2 条在盘上、1 条不在 → 复跑照带**在盘上的那 2 条**（缺的如实不带）",
    JSON.stringify(carried.audioRefs) === JSON.stringify(["人声A.wav", "人声B.wav"])
      && JSON.stringify(dstSet.settings.audioRefs) === JSON.stringify(["人声A.wav", "人声B.wav"]) && copiesOk,
    `ret=${JSON.stringify(carried.audioRefs)} 设置=${JSON.stringify(dstSet.settings.audioRefs)} 副本=${copiesOk}`);

  const srcMissing = makeFixtureJob("_verify_audio_rerun_miss");
  await fs.writeFile(path.join(jobDir(srcMissing), "story.txt"), "正文。\n", "utf8");
  await saveJobSettings(srcMissing, { audioRefs: ["不在盘上的.wav"] });
  const dst2 = makeFixtureJob("_verify_audio_rerun_miss_dst");
  const carried2 = await rerunJob(dst2, srcMissing, {});
  const dst2Set = await loadJobSettings(dst2);
  check("④-2 源任务音频全不在盘上 → 如实**不带**（不指向不存在的文件）",
    carried2.audioRefs.length === 0 && dst2Set.settings.audioRefs.length === 0,
    `ret=${JSON.stringify(carried2.audioRefs)}`);

  // ───────── ⑤ 资产集收音频 + 任务集存 audioAssetIds + 新建任务逐条复制/落设置 ─────────
  hr("⑤ 资产集「音频」类型 → 任务集 audioAssetIds（最多 3 条）→ 新建任务落 jobSettings.audioRefs");
  const up = await addAssets({
    files: [
      { filename: "宗馨薇.mp3", body: Buffer.from("ID3fakeA") },
      { filename: "观澜.mp3", body: Buffer.from("ID3fakeB") },
      { filename: "路人.wav", body: Buffer.from("RIFFfakeC") },
      // 角色表（.md/.txt）已改挂**任务集**、不再进素材库（2026-10-08 撤掉 cast 素材路）：
      // 这里用 .md 当"非图片非音频"的夹具，验的是**如实跳过**（素材库只收图片与音频）。
      { filename: "角色表.md", body: Buffer.from("观澜｜男声｜青年") },
    ],
    meta: {},
  });
  const audios = up.added.filter((a) => a.kind === "audio");
  check("⑤-1 资产集收音频 → kind 自动＝audio（且无宽高）；图片/音频之外如实跳过（含 .md 角色表）",
    up.count === 3 && audios.length === 3 && audios.every((a) => a.width === 0 && a.height === 0)
      && up.skipped.length === 1 && String(up.skipped[0].reason).includes("不是图片、也不是音频（素材库只收图片"),
    `入库=${up.count} kind=${audios.map((a) => a.kind).join(",")} skipped=${JSON.stringify(up.skipped.map((s) => s.reason))}`);

  const audioIds = audios.map((a) => a.id);
  const madePreset = await createPreset({ name: "_verify_audio_preset", story: "第一段。", assetIds: [], storyStartTime: "夜晚", audioAssetIds: audioIds });
  const pId = madePreset.preset.id;
  const pDetail = await getPreset(pId);
  check("⑤-2 任务集存 3 条 audioAssetIds → 读回带解析后的音频素材（名/是否在库）",
    JSON.stringify(madePreset.preset.audioAssetIds) === JSON.stringify(audioIds)
      && pDetail.preset.audioAssets.length === 3
      && pDetail.preset.audioAssets.every((a) => a.exists)
      && pDetail.preset.audioAssets[0].name === "宗馨薇"
      && pDetail.preset.missingAudioAssetCount === 0,
    `ids=${pDetail.preset.audioAssetIds.length} 名=${pDetail.preset.audioAssets.map((a) => a.name).join(",")}`);

  const overPreset = await createPreset({ name: "_verify_audio_over", story: "第一段。", assetIds: [], audioAssetIds: [audioIds[0], audioIds[1], audioIds[2], "asset-第四个id"] });
  check("⑤-3 任务集给 4 条 → 如实截到 3 条（结构护栏，不报错也不超上限）",
    overPreset.preset.audioAssetIds.length === 3 && !overPreset.preset.audioAssetIds.includes("asset-第四个id"),
    `实际=${JSON.stringify(overPreset.preset.audioAssetIds)}`);
  const dupPreset = await createPreset({ name: "_verify_audio_dup", story: "第一段。", assetIds: [], audioAssetIds: [audioIds[0], audioIds[0], audioIds[1]] });
  check("⑤-3b 任务集给重复 id → 保序去重",
    JSON.stringify(dupPreset.preset.audioAssetIds) === JSON.stringify([audioIds[0], audioIds[1]]),
    JSON.stringify(dupPreset.preset.audioAssetIds));

  const clearedPreset = await patchPreset(pId, { audioAssetIds: [] });
  check("⑤-4 任务集可清空音频参考（audioAssetIds 置空）",
    clearedPreset.preset.audioAssetIds.length === 0,
    `audioAssetIds=${JSON.stringify(clearedPreset.preset.audioAssetIds)}`);
  const danglingPreset = await patchPreset(pId, { audioAssetIds: ["asset-不存在的id", audioIds[0]] });
  check("⑤-5 任务集指向已删/不存在的音频 → 如实标 missingAudioAssetCount（不静默忽略）",
    danglingPreset.preset.missingAudioAssetCount === 1 && danglingPreset.preset.audioAssets.some((a) => !a.exists),
    `missing=${danglingPreset.preset.missingAudioAssetCount}`);
  await patchPreset(pId, { audioAssetIds: audioIds });

  // 新建任务的落盘动作（与 server.js handleCreateJob 里同一批调用）：逐条复制 → 写 jobSettings.audioRefs。
  const newJob = makeFixtureJob("_verify_audio_newjob");
  const copiedNames = [];
  for (const id of audioIds) {
    const copied = await copyAssetIntoJobUploads(newJob, id);
    if (copied.ok) copiedNames.push(copied.name);
  }
  await saveJobSettings(newJob, { audioRefs: copiedNames });
  const newSet = await loadJobSettings(newJob);
  const filesOk = (await Promise.all(copiedNames.map((f) => fs.stat(path.join(jobDir(newJob), "uploads", f)).then((s) => s.isFile()).catch(() => false)))).every(Boolean);
  const libRefsExists = await fs.stat(path.join(jobDir(newJob), "uploads", "_library-refs.json")).then(() => true).catch(() => false);
  check("⑤-6 新建任务：3 条音频都复制进 uploads/ → jobSettings.audioRefs 按同一顺序指向它们（出片即挂 ref_audio_0/1/2）",
    copiedNames.length === 3 && filesOk && JSON.stringify(newSet.settings.audioRefs) === JSON.stringify(copiedNames),
    `names=${JSON.stringify(copiedNames)} 文件在=${filesOk} audioRefs=${JSON.stringify(newSet.settings.audioRefs)}`);
  check("⑤-7 **不写** _library-refs.json（音频不是「参考图」，避免被报成假缺失）",
    libRefsExists === false, `_library-refs.json 存在=${libRefsExists}`);

  // ───────── ⑥ 接线与硬规则：绑定这条链路真的接上了（不是只有函数、没人用） ─────────
  hr("⑥ 接线（enrich / 质检拿得到）+ 提示词硬规则（防回退）");
  const readLib = async (f) => fs.readFile(new URL(`../lib/${f}`, import.meta.url), "utf8");
  const readPrompt = async (f) => fs.readFile(new URL(`../prompts/${f}`, import.meta.url), "utf8");
  const enrichSrc = await readLib("enrich.js");
  const qcSrc = await readLib("qc.js");
  const enrichPrompt = await readPrompt("agents/enrich.txt");
  const qcSegmentPrompt = await readPrompt("qc/segment.txt");
  check("⑥-1 enrich（写 prompt.h3.txt 的那一环）装配了音频绑定事实",
    enrichSrc.includes("audioRefsBindingFactText"));
  check("⑥-2 qc:segment（段产物质检）也拿得到 → 能核对绑没绑",
    qcSrc.includes("audioRefsBindingFactText"));
  check("⑥-3 enrich.txt 写死规则：**能对上说话者才绑、对不上就不绑**（只写文字声线＝没绑上）",
    enrichPrompt.includes("<Audio N>") && enrichPrompt.includes("能对上") && enrichPrompt.includes("对不上") && enrichPrompt.includes("没绑上"));
  check("⑥-4 qc/segment.txt 写死判据：**对不上本段说话者 → 不绑、不算缺陷**；**绑错人 → 判需修正（删掉）**",
    qcSegmentPrompt.includes("对不上本段") && qcSegmentPrompt.includes("不绑")
      && qcSegmentPrompt.includes("绑错人") && qcSegmentPrompt.includes("判需修正"));
  // 2026-10-08 事故：观澜（voiceOnly）的声线句只写"冷静精确略带疏离"，**无性别/年龄段** → 出片是女声
  //   （接线与归属都验过是对的：ref_audio_0/1 分别指向 9100/9101、dialogue.json speaker=观澜/mode=off）。
  check("⑥-7 enrich.txt 写死：无实体角色的声线句必须含『性别呈现 + 年龄段』（来源：原文→素材名→如实标注）",
    enrichPrompt.includes("无实体角色必须把") && enrichPrompt.includes("性别呈现 + 年龄段") && enrichPrompt.includes("素材名"));
  check("⑥-8 qc/segment.txt 写死判据：voiceOnly 角色声线缺性别/年龄段 → 判需修正",
    qcSegmentPrompt.includes("声线句必须写清") && qcSegmentPrompt.includes("判需修正"));
  check("⑥-5 上传音频的文件名**带上素材名**（出串音色时能排查）",
    (await readLib("media.js")).includes("_${stem}${audioExt}"));

  console.log(`\n=== 「音频参考」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main().catch((error) => {
  console.error("验证脚本异常：", error);
  process.exitCode = 1;
});
