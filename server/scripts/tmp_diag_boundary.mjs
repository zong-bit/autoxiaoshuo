// 临时诊断：用**任务自己的 settings** 跑一次场记定界，打印原始输出，定位"未产出可用结果"。
import fs from "node:fs";
import { chatJson } from "../lib/llm.js";
import {
  buildSceneBoundaryUser,
  normalizeSceneBoundaries,
  sceneBoundarySystem,
} from "../lib/agents/sceneBoundary.js";
import { skeletonSceneVisits } from "../lib/agents/skeleton.js";
import { splitUnits } from "../lib/text.js";

const job = JSON.parse(fs.readFileSync("e:/autoxiaoshuo/data/jobs/21bd5399/job.json", "utf8"));
const units = splitUnits(job.story);
const visits = skeletonSceneVisits(job.registries.narrativeSkeleton);
const user = buildSceneBoundaryUser({ units, visits });
console.log("场次清单:", visits.map((v) => v.scene).join(" / "));
console.log("thinkingBudgetTokens:", job.settings?.llm?.thinkingBudgetTokens);
let raw = "";
const t0 = Date.now();
try {
  const parsed = await chatJson({
    system: await sceneBoundarySystem(),
    user,
    settings: job.settings,
    signal: null,
    onStream: (d) => {
      raw += String(d?.content || "");
    },
  });
  console.log("=== 正文原文（长度 " + raw.length + "）===");
  console.log(raw);
  console.log("=== typeof ===", Array.isArray(parsed) ? "array len=" + parsed.length : typeof parsed);
  console.log("=== parsed ===", JSON.stringify(parsed));
  console.log("=== normalize ===", JSON.stringify(normalizeSceneBoundaries(parsed, visits, units.length)));
} catch (e) {
  console.log("!!! 抛错:", String(e && e.message).slice(0, 500));
  console.log("=== 已收到的正文（长度 " + raw.length + "）===");
  console.log(raw);
}
console.log("耗时(秒):", ((Date.now() - t0) / 1000).toFixed(1));
