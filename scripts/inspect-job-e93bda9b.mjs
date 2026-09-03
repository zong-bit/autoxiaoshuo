import fs from "node:fs/promises";
const j = JSON.parse(await fs.readFile("W:/data/jobs/e93bda9b/job.json", "utf8"));
console.log("keys:", Object.keys(j).join(", "));
console.log("screenplay title:", j.screenplay?.title || j.title || "");
for (const img of j.images || []) {
  console.log(`image ${img.id} | ${img.label} | kind=${img.kind || "?"} | file=${img.filename || "-"}`);
}
const confirmed = (j.images || []).find((i) => i.id === "b3c4165e-8cde-4994-a86d-6c225d571327");
console.log("confirmed image file:", confirmed?.filename, "| sceneImageId:", confirmed?.blockingSceneImageId, "| refLabels:", JSON.stringify(confirmed?.blockingRefLabels), "| annotated:", confirmed?.blockingAnnotatedImageId);
