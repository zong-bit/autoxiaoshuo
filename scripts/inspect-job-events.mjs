import fs from "node:fs";

const j = JSON.parse(fs.readFileSync("W:/data/jobs/6997f968/job.json", "utf8"));
const events = j.events || [];
console.log("事件总数:", events.length);
const keywords = ["位置关系", "链首", "角色参考", "宁缺毋滥", "布局", "站位", "人物"];
const relevant = events.filter((e) => keywords.some((k) => String(e.message || "").includes(k)));
for (const e of relevant.slice(-80)) {
  console.log(`[${e.type}] ${String(e.message).slice(0, 200)}`);
}
console.log("\n=== 片段字段名采样 ===");
const seg = (j.segments || [])[0];
console.log("segment keys:", Object.keys(seg).join(", "));
console.log("sceneName:", seg.sceneName, "| scene:", seg.scene);
