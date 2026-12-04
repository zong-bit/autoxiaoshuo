// 每段「材料是否就绪」清单（2026-11-18 口径）：materialStatus 纯函数 + collectMaterialStatus 读盘。
// 口径：进准备链＝有 acting.md + shotlist.json；可写提示词＝有白模 + 镜头表；可出片＝有提示词 + 草稿或正片。
//   只判文件在不在，不读内容；顺序＝段号升序；missing 用中文词。
//
// 覆盖：
//   ① 有 acting + shotlist → readyForPrepare=true；
//   ② 缺一个（shotlist）→ readyForPrepare=false，missing 正确；
//   ③ 白模缺失不影响 readyForPrepare（只影响 readyForPrompt）；
//   ④ collectMaterialStatus 读盘按段号排序；
//   ⑤ counts 正确（total / readyForPrepare / readyForPrompt / readyForDraft）。
//
// 用法：node test/verify_material_status.mjs
import "./_fixture.mjs";
import fs from "node:fs/promises";
import path from "node:path";
import { makeFixtureJob } from "./_fixture.mjs";
import { materialStatus, collectMaterialStatus } from "../lib/materialStatus.js";
import { jobDir, stateFile, segmentRel } from "../lib/paths.js";

const results = [];
function check(name, ok, detail = "") {
  results.push({ name, ok: Boolean(ok) });
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}  ${detail}`);
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);
const brief = (v) => JSON.stringify(v);

hr("① 有 acting + shotlist → readyForPrepare");
{
  const out = materialStatus({
    segments: [{ index: 1, scene: "院子", title: "开场" }],
    files: { 1: { acting: true, shotlist: true } },
  });
  check("① readyForPrepare=true", out.rows[0]?.readyForPrepare === true, brief(out.rows[0]));
  check("① scene/title 原样带出", out.rows[0]?.scene === "院子" && out.rows[0]?.title === "开场", brief(out.rows[0]));
}

hr("② 缺镜头表 → readyForPrepare=false，missing 正确");
{
  const out = materialStatus({
    segments: [{ index: 2, scene: "巷子" }],
    files: { 2: { acting: true, shotlist: false, prompt: true, refs: true, model: false, draft: false, final: false } },
  });
  const row = out.rows[0];
  check("② readyForPrepare=false", row?.readyForPrepare === false, brief(row));
  check("② missing 含「镜头表」且不含「表演」", row?.missing.includes("镜头表") && !row.missing.includes("表演"), brief(row?.missing));
  check("② missing 全量＝镜头表/白模/草稿/正片",
    row?.missing.join(",") === "镜头表,白模,草稿,正片", brief(row?.missing));
}

hr("③ 白模缺失不影响 readyForPrepare");
{
  const out = materialStatus({
    segments: [{ index: 3, scene: "码头" }],
    files: { 3: { acting: true, shotlist: true, model: false, prompt: false } },
  });
  const row = out.rows[0];
  check("③ readyForPrepare 仍为 true", row?.readyForPrepare === true, brief(row?.readyForPrepare));
  check("③ readyForPrompt=false（没白模）", row?.readyForPrompt === false, brief(row?.readyForPrompt));
  check("③ missing 里有「白模」", row?.missing.includes("白模") === true, brief(row?.missing));
}

hr("⑤ counts 正确");
{
  const out = materialStatus({
    segments: [
      { index: 1, scene: "院子" },
      { index: 2, scene: "巷子" },
      { index: 3, scene: "码头" },
    ],
    files: {
      1: { acting: true, shotlist: true, model: true, prompt: true, draft: true },
      2: { acting: true, shotlist: false },
      3: { acting: false, shotlist: false },
    },
  });
  const c = out.counts;
  check("⑤ total=3", c.total === 3, brief(c));
  check("⑤ readyForPrepare=1", c.readyForPrepare === 1, brief(c));
  check("⑤ readyForPrompt=1", c.readyForPrompt === 1, brief(c));
  check("⑤ readyForDraft=1（段1 有提示词+草稿）", c.readyForDraft === 1, brief(c));
}

hr("④ collectMaterialStatus 读盘：按段号排序 + 按盘上产物判就绪");
{
  const jobId = makeFixtureJob("_verify_material_status");
  // 故意乱序写入段表：读盘结果必须按段号升序。
  await fs.writeFile(path.join(jobDir(jobId), "segments.json"), JSON.stringify({
    segments: [
      { index: 3, scene: "码头", title: "晚归" },
      { index: 1, scene: "院子", title: "开场" },
      { index: 2, scene: "巷子", title: "追逐" },
    ],
  }), "utf8");
  const write = async (n, file, body = "x\n") => {
    const abs = stateFile(jobId, segmentRel(n, file));
    await fs.mkdir(path.dirname(abs), { recursive: true });
    await fs.writeFile(abs, body, "utf8");
  };
  await write(1, "acting.md");
  await write(1, "shotlist.json", "{}\n");
  await write(2, "acting.md");
  await write(3, "acting.md");
  await write(3, "shotlist.json", "{}\n");
  await write(3, "prompt.h3.txt", "x\n");
  await write(3, "video.draft.mp4", "x\n");

  const out = await collectMaterialStatus(jobId);
  check("④ 顺序＝段号升序 1,2,3", out.rows.map((r) => r.index).join(",") === "1,2,3", brief(out.rows.map((r) => r.index)));
  check("④ 段1 有 acting+shotlist → readyForPrepare", out.rows[0]?.readyForPrepare === true, brief(out.rows[0]));
  check("④ 段2 只有 acting → 缺镜头表", out.rows[1]?.readyForPrepare === false && out.rows[1]?.missing.includes("镜头表"), brief(out.rows[1]));
  check("④ 段3 有草稿、无正片/白模", out.rows[2]?.hasDraft === true && out.rows[2]?.hasFinal === false && out.rows[2]?.hasModel === false, brief(out.rows[2]));
  check("④ counts：进准备链 2 / 可出片 1 / 总 3",
    out.counts.readyForPrepare === 2 && out.counts.readyForDraft === 1 && out.counts.total === 3, brief(out.counts));
}

const pass = results.filter((r) => r.ok).length;
console.log(`\n==================== 结果 ====================`);
console.log(`=== 材料就绪清单验证：${pass}/${results.length} 通过 ===`);
process.exit(results.some((r) => !r.ok) ? 1 : 0);
