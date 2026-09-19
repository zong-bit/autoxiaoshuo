// 一次性数据修正（2026-09-17）：位置图口径改成"只有与上一段毫无关系的硬启动新场景才重新摆位置图"之后，
// 把按旧口径建出来的**链首位置图**清掉（它们现在是白烧的产物，还会占着段参考图名额、
// 用途文案也写着"渲染期固定为 <Picture 1> 首帧"——而新口径下这些段的首帧是上一段尾帧）。
// 保留：开场帧那条链路的位置图（第一段 0.00 秒首帧，job.positionAnchorImage，不在清理范围内）。
// 清完后 P4 会按新判据重新评估：真被判成硬启动的段会重新摆一张（位置图该有的场合不会缺）。
import fs from "node:fs/promises";
import path from "node:path";
import { IMAGES_PATH, JOBS_DIR } from "../lib/settings.js";

const JOB_ID = "33c142e0";
const jobPath = path.join(JOBS_DIR, JOB_ID, "job.json");
const job = JSON.parse(await fs.readFile(jobPath, "utf8"));

// 开场位置图（job.positionAnchorImage / 第一段）：保留
const keepId = String(job.positionAnchorImage?.id || "").trim();
const doomed = (job.images || []).filter(
  (image) =>
    String(image?.kind || "") === "position" &&
    String(image?.id || "").trim() !== keepId &&
    !/（校验未过）/.test(String(image?.label || "")),
);
const doomedIds = new Set(doomed.map((image) => String(image.id)));
if (!doomedIds.size) {
  console.log("没有需要清理的链首位置图");
  process.exit(0);
}

job.images = (job.images || []).filter((image) => !doomedIds.has(String(image.id)));
let refs = 0;
for (const segment of job.segments || []) {
  const before = (segment.imageIds || []).length;
  segment.imageIds = (segment.imageIds || []).filter((id) => !doomedIds.has(String(id)));
  for (const id of doomedIds) {
    if (segment.imageUsage?.[id]) delete segment.imageUsage[id];
  }
  refs += before - segment.imageIds.length;
}
// 场景位置图锚点（渲染期按「第几次访问」取）同步清掉：否则渲染期仍会把已删的图当锚点注入
let anchors = 0;
for (const [visitName, image] of Object.entries(job.scenePositionAnchors || {})) {
  if (doomedIds.has(String(image?.id || ""))) {
    delete job.scenePositionAnchors[visitName];
    anchors += 1;
  }
}
const gallery = JSON.parse(await fs.readFile(IMAGES_PATH, "utf8"));
const keptGallery = gallery.filter((image) => !doomedIds.has(String(image.id)));
await fs.writeFile(IMAGES_PATH, JSON.stringify(keptGallery, null, 2), "utf8");
await fs.writeFile(jobPath, JSON.stringify(job), "utf8");
console.log(
  `清理链首位置图 ${doomed.length} 张：${doomed.map((image) => image.label).join("、")}` +
    `（段上引用 ${refs} 处、场景锚点 ${anchors} 个；图库 ${gallery.length} → ${keptGallery.length} 张）`,
);
