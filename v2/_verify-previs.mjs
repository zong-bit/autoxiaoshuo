// 一次性验证：按段重排预演并逐镜量"纯色/白屏"占比，最多重试 N 次（用完删）。
import fs from "node:fs/promises";
import { runStep } from "./lib/stepRunner.js";
import { measureFlatVideo } from "./lib/previsClips.js";
import { stateFile, safeName } from "./lib/paths.js";

const jobId = "job-49e157";
const scene = "停尸场拆解间";
const key = safeName(scene, "scene");
const seg = Number(process.argv[2] || 1);
const maxTries = Number(process.argv[3] || 3);

for (let attempt = 1; attempt <= maxTries; attempt += 1) {
  const t0 = Date.now();
  console.log(`\n===== 第 ${seg} 段 第 ${attempt} 次 =====`);
  const r = await runStep(jobId, "previs:shots", { scene, segment: seg, toolArgs: { autoPick: true, render: true, scoped: true } });
  console.log(`结果：${r.ok ? "通过" : "被挡"}（${Math.round((Date.now() - t0) / 1000)}s）`);
  if (!r.ok) { console.log("原因：", r.result?.error || r.error); continue; }
  const dir = stateFile(jobId, `scene3d/${key}/video/_clips`);
  const names = (await fs.readdir(dir).catch(() => [])).filter((n) => n.startsWith(`seg${seg}-shot`) && n.endsWith(".mp4")).sort();
  if (!names.length) { console.log("（没有逐镜视频）"); break; }
  let worst = 0;
  for (const n of names) {
    const q = await measureFlatVideo(`${dir}/${n}`);
    const pct = Math.round(q.flatRatio * 100);
    worst = Math.max(worst, pct);
    console.log(`  ${n}｜纯色 ${pct}%`);
  }
  console.log(`  最差一镜纯色 ${worst}%`);
  break;
}
