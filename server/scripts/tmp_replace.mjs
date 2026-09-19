// 临时：把 openingFrame.js 的两段独立逻辑替换为对 helper 方法的调用（按 1-based 行区间）。
import fs from "node:fs";
const f = "e:/autoxiaoshuo/server/lib/job/openingFrame.js";
const lines = fs.readFileSync(f, "utf8").split("\n");

// 校验边界（1-based → 0-based）
function get(start, end) { return lines.slice(start - 1, end).join("\n"); }
const storeBlock = get(480, 518);
const annotBlock = get(397, 450);
if (!storeBlock.includes("let blockingAnnotatedImageId = null;")) throw new Error("入库块起点不符");
if (!storeBlock.includes("job.images = [...(job.images || []), image];")) throw new Error("入库块终点不符");
if (!annotBlock.includes("let annotatedPath = null;")) throw new Error("标注块起点不符");
if (!annotBlock.includes("overlayPath = null;")) throw new Error("标注块内容不符");

// 先替换靠后段（入库块 480-518）
const storeNew = [
  "      const image = await this.storeOpeningImages(job, {",
  "        synthesis,",
  "        annotatedPath,",
  "        blockingLayout,",
  "        fingerprint,",
  "        sceneImage,",
  "        placedRefs,",
  "        sceneName,",
  "        passed,",
  "      });",
];
lines.splice(480 - 1, 518 - 480 + 1, ...storeNew);

// 再替换靠前段（标注块 397-450）
const annotNew = [
  "    const annotated = await this.renderOpeningAnnotatedBase(job, { sceneImage, blockingLayout, wmTag });",
  "    const { annotatedPath, overlayPath, fingerprint } = annotated;",
  "    blockingLayout = annotated.blockingLayout;",
];
lines.splice(397 - 1, 450 - 397 + 1, ...annotNew);

fs.writeFileSync(f, lines.join("\n"), "utf8");
console.log("openingFrame.js 新行数:", lines.length);
