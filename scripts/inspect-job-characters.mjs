import fs from "node:fs";

const j = JSON.parse(fs.readFileSync("W:/data/jobs/6997f968/job.json", "utf8"));
const segs = j.segments || [];
console.log("片段数:", segs.length);
const scenes = {};
for (const s of segs) (scenes[s.sceneName] = scenes[s.sceneName] || []).push(s);
for (const [name, list] of Object.entries(scenes)) {
  console.log(
    `[${name}] 片段${list.length}个 首段人物:`,
    JSON.stringify(list[0].characters),
    "站位:",
    JSON.stringify((list[0].characterPositions || []).map((p) => p.name)),
  );
}
const imgs = j.images || [];
console.log("\n位置图:", imgs.filter((i) => i.kind === "position").map((i) => i.label).join(" | "));
console.log("角色图:", imgs.filter((i) => i.kind === "character").map((i) => i.label).join(" | "));
console.log("场景图:", imgs.filter((i) => i.kind === "scene").map((i) => i.label).join(" | "));
console.log("\n站位标注图:", imgs.filter((i) => i.kind === "blocking").map((i) => i.label).join(" | "));

const posImgs = imgs.filter((i) => i.kind === "position");
for (const img of posImgs) {
  const extra = img.extra || {};
  console.log(
    `\n位置图「${img.label}」 refLabels:`,
    extra.blockingRefLabels || "(无)",
    "\n  布局人物:",
    JSON.stringify((extra.blockingLayout?.characters || []).map((c) => c.name)),
  );
}
