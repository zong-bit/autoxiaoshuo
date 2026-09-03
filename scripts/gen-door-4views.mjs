// H3 生成门洞四视图（前/左/右/后），喂给 TRELLIS ShapeMultiView
// 每个视图都以门洞为中心锚点，门始终在画面中央
// 用法: node gen-door-4views.mjs <场景底图> <输出目录>
import path from "node:path";
import fs from "node:fs/promises";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";

const [inputPath, outDir] = process.argv.slice(2);
if (!inputPath || !outDir) {
  console.error("用法: node gen-door-4views.mjs <场景底图> <输出目录>");
  process.exit(1);
}
await fs.mkdir(outDir, { recursive: true });

const BASE_URL = "http://127.0.0.1:8188";
const client = new ComfyClient(BASE_URL);

// 上传参考图
const uploaded = await client.uploadImage(
  inputPath,
  `door4v_${Date.now()}${path.extname(inputPath).toLowerCase() || ".png"}`,
);

// 四个视角的提示词
const views = {
  front: {
    name: "01_front",
    prompt: `与参考图完全相同的视角：站在前厅看向门洞正面。
画面中央是门洞门框，透过门洞可以看到内间的入口。
前景是不锈钢拆解台，两侧有铁床，波纹铁皮墙面锈迹斑驳。
门洞是画面的中心主体和视觉锚点，门框形状完整清晰。
破旧工业风，昏黄工业吊灯照明，写实电影质感。无人物、无文字水印。`,
  },
  left: {
    name: "02_left",
    prompt: `从门洞的左侧面看向门洞的视角。
画面中央是门洞的左侧门框剖面，可以看到墙体厚度。
画面左侧是前厅的左半部分：左侧铁床、左侧铁皮墙面。
画面右侧透过门洞可以看到内间的左侧空间：磨刀工作台、工具墙、工业吊灯。
门洞门框是画面的中心主体和视觉锚点，从左侧45度观察。
场景中只有一个门洞。破旧工业风，昏黄工业吊灯照明，写实电影质感。无人物、无文字水印。`,
  },
  right: {
    name: "03_right",
    prompt: `从门洞的右侧面看向门洞的视角。
画面中央是门洞的右侧门框剖面，可以看到墙体厚度。
画面右侧是前厅的右半部分：右侧铁床、价目牌、右侧铁皮墙面。
画面左侧透过门洞可以看到内间的右侧空间。
门洞门框是画面的中心主体和视觉锚点，从右侧45度观察。
场景中只有一个门洞。破旧工业风，昏黄工业吊灯照明，写实电影质感。无人物、无文字水印。`,
  },
  back: {
    name: "04_back",
    prompt: `站在内间一侧，从门洞的背面看向门洞的视角。
画面中央是门洞背面的门框，从内间往外看向前厅方向。
内间内容：磨刀工作台、墙上悬挂的义体手臂和机械部件、昏黄工业吊灯、地面的油桶与工具。
透过门洞可以看到前厅的方向：拆解台的背面、前厅的铁皮墙面。
门洞门框是画面的中心主体和视觉锚点，从背面观察。
场景中只有一个门洞。破旧工业风，昏黄工业吊灯照明，写实电影质感。无人物、无文字水印。`,
  },
};

const results = {};
for (const [key, view] of Object.entries(views)) {
  console.log(`\n[4views] 生成 ${view.name}...`);
  const workflow = await buildWorkflow({
    prompt: view.prompt,
    durationSeconds: 2,
    refs: [{ ...uploaded, label: "场景底图", source: "startFrame" }],
    refVideos: [],
    refAudios: [],
    jobId: null,
    segmentIndex: 0,
    outputBaseName: `door4v_${view.name}_${Date.now()}`,
    quality: "fast",
    aspectRatio: "16:9",
    draftMegapixels: 0.9,
    draftLora: null,
    draftSteps: null,
    saveLatent: false,
  });

  const t0 = Date.now();
  const promptId = await client.submit(workflow);
  const history = await client.waitForHistory(promptId, { timeoutMs: 10 * 60 * 1000 });

  // 取第一帧
  const images = client.findImages(history.outputs);
  if (!images || images.length === 0) {
    // 如果返回的是视频，提取首帧
    const videoFile = client.findVideo(history.outputs);
    if (videoFile) {
      console.log(`  返回视频，提取首帧...`);
      const videoPath = path.join(outDir, `${view.name}_tmp.mp4`);
      await client.downloadFile(videoFile, videoPath);
      // 用ffmpeg提取首帧
      const outPath = path.join(outDir, `${view.name}.png`);
      const { execSync } = await import("node:child_process");
      execSync(`ffmpeg -y -i "${videoPath}" -vframes 1 "${outPath}"`, { stdio: "pipe" });
      await fs.unlink(videoPath);
      results[key] = outPath;
      console.log(`  完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s → ${outPath}`);
    } else {
      throw new Error(`${view.name} 没有返回图像或视频`);
    }
  } else {
    // 直接是图像
    const firstImg = images[0];
    const outPath = path.join(outDir, `${view.name}.png`);
    await client.downloadFile(firstImg, outPath);
    results[key] = outPath;
    console.log(`  完成，耗时 ${Math.round((Date.now() - t0) / 1000)}s → ${outPath}`);
  }

  await client.freeMemory();
}

console.log("\n[4views] 全部完成！");
console.log(Object.values(results).join("\n"));
