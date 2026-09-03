import assert from "node:assert";
import fs from "node:fs/promises";
import path from "node:path";
import { normalizeBlockingLayout, renderAnnotatedBase, tempAnnotatedPath, ensureTempDir } from "../server/lib/blocking.js";
import { addImage, listImages, removeImage } from "../server/lib/store.js";
import { DATA_DIR, UPLOADS_DIR, IMAGES_PATH } from "../server/lib/settings.js";
import sharp from "sharp";

const jobsSource = await fs.readFile(new URL("../server/lib/jobs.js", import.meta.url), "utf8");

const forbiddenMeta = [
  "subject_definitions must state the full layout",
  "subject_definitions 必须把布局写全",
  "summary must not describe",
  "summary 禁止",
  "restate in subject_definitions",
  "在 subject_definitions 里复述",
];
for (const phrase of forbiddenMeta) {
  assert.ok(!jobsSource.includes(phrase), `压缩后不应残留元指令：${phrase}`);
}

const keptSemantics = [
  "knees up or full-body",
  "膝盖以上或全身入画",
  "environment anchor",
  "环境参照物",
  "no character ever looks at the camera",
  "看向镜头",
  "ONE fixed spatial layout",
  "一套固定布局",
  "mouth CLOSED",
  "闭口",
];
for (const phrase of keptSemantics) {
  assert.ok(jobsSource.includes(phrase), `压缩后必须保留可执行语义：${phrase}`);
}

assert.ok(jobsSource.includes("constraintsLength"), "必须返回 constraintsLength 供前端分区");
assert.ok(jobsSource.includes("currentPromptConstraintsLength"), "job 必须携带约束长度");
assert.ok(jobsSource.includes('kind: "blocking"'), "jobs.js 必须入库标注底图");

const imagesBackup = await fs.readFile(IMAGES_PATH, "utf8").catch(() => null);
const layout = normalizeBlockingLayout(
  {
    characters: [
      { name: "女一", x: 30, y: 55, rotation: 90, pose: "坐" },
      { name: "男一", x: 68, y: 60, rotation: 270 },
    ],
    anchors: [{ name: "沙发", x: 50, y: 70 }],
  },
  ["女一", "男一"],
);

let annotatedImage = null;
let positionImage = null;
try {
  const tmpDir = await ensureTempDir(path.join(DATA_DIR, "tmp"));
  const scenePath = tempAnnotatedPath(tmpDir, "test-slim-scene");
  const annotatedPath = tempAnnotatedPath(tmpDir, "test-slim-annotated");
  await sharp({ create: { width: 800, height: 450, channels: 3, background: { r: 30, g: 50, b: 70 } } })
    .png()
    .toFile(scenePath);
  await renderAnnotatedBase({ scenePath, layout, outputPath: annotatedPath });

  annotatedImage = await addImage({
    filePath: annotatedPath,
    originalName: "blocking_test.png",
    label: "站位标注·测试",
    kind: "blocking",
  });
  positionImage = await addImage({
    filePath: annotatedPath,
    originalName: "position_test.png",
    label: "位置关系·测试",
    kind: "position",
    extra: { blockingLayout: layout, blockingAnnotatedImageId: annotatedImage.id },
  });

  let images = await listImages();
  assert.ok(images.find((item) => item.id === annotatedImage.id), "标注底图应入库");
  const storedPosition = images.find((item) => item.id === positionImage.id);
  assert.equal(storedPosition.blockingAnnotatedImageId, annotatedImage.id, "位置图应关联标注底图");

  await removeImage(positionImage.id);
  images = await listImages();
  assert.ok(!images.find((item) => item.id === positionImage.id), "位置图应被删除");
  assert.ok(!images.find((item) => item.id === annotatedImage.id), "删除位置图应级联删除标注底图");

  await fs.rm(scenePath, { force: true });
  await fs.rm(annotatedPath, { force: true });
} finally {
  if (positionImage) await removeImage(positionImage.id).catch(() => {});
  if (annotatedImage) await removeImage(annotatedImage.id).catch(() => {});
  if (imagesBackup !== null) await fs.writeFile(IMAGES_PATH, imagesBackup, "utf8");
}

console.log("约束压缩 + 标注底图入库 回归测试全部通过");
