// 3D白膜 → H3 端到端验证（用户指定路线）：
//   白膜环绕预演视频(10s×4镜) 作为 <Video 1> 运镜/落位参考
// + 场景参考图 + 2张人物参考图（原始素材，非合成图）
// + 位置文字描述（各镜头坐标）
//   → H3 渲染 10s 四机位定场 → 各镜中点抽帧 → 视觉校验人物落位
// 布局来源：任务 e93bda9b 已人工确认的「位置关系·黑市义体铺」。
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";
import { extractVideoFrame } from "../server/lib/qc.js";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/previz-multiangle";
const VIDEO_BASE = "http://127.0.0.1:8188";
const JOB_ID = "whitemodel-test";

const PREVIEW_REF_HEADER =
  "Camera preview reference instruction: <Video 1> is a 3D grey-block animatic (white-model previz) of this exact segment. Use it ONLY as a camera and shot-progression reference: closely follow its camera positions, angles, movement trajectories, cut timing and composition progression. It is rendered with untextured grey models — do NOT reproduce its monochrome grey look, simplified mannequin figures, box furniture or missing lighting/material detail. Character identity, clothing, scene layout and lighting come from the <Picture N> references and the prompt text below, rendered at full quality.\n\n运镜预演参考指令：<Video 1> 是本段的3D白膜预演视频（灰色未着色模型动画）。仅作为运镜与镜头推进参考：紧密跟随它的机位位置、角度、运动轨迹、切镜时机与构图推进。它是灰色白膜——不要复现灰色单色外观、简化人偶、方块家具或缺失的光影材质细节；人物身份、服装、场景布局与光线质感以 <Picture N> 参考图和下方提示词为准，按全画质渲染。\n\n";

const settings = await loadSettings();
const expected = JSON.parse(await fs.readFile(path.join(OUT_DIR, "expected_coords.json"), "utf8"));
const shots = expected.shots;

const coord = (c) => (c.screen ? `(${c.screen.x}%, ${c.screen.y}%)` : "出画");
const shotLines = shots
  .map((shot) => {
    const zong = shot.characters.find((c) => c.name === "宗馨薇");
    const man = shot.characters.find((c) => c.name === "磨刀人A");
    return `- 镜头${shot.shot}（${shot.startSec}-${shot.endSec}s，${shot.label}）：宗馨薇${coord(zong)}，磨刀人A${coord(man)}。`;
  })
  .join("\n");

const prompt =
  PREVIEW_REF_HEADER +
  [
    "电影感写实定场镜头序列：黑市义体铺内景，4个镜头、每镜2.5秒、硬切，总长10秒；机位、角度、切镜时机严格跟随<Video 1>白膜预演视频。",
    "参考图对应（身份锚定）：第1张图＝场景参考（黑市义体铺内景）——环境布局、家具道具、门窗位置、光源方向与色调必须与该图保持一致：中央金属拆解台、左侧通向内间的门洞（内间透出暗红灯光）、门洞左侧的铺板隔墙、右侧卧榻、左前景旧义体零件堆、内间铁床。第2张图＝宗馨薇；第3张图＝磨刀人A。每个出场人物的外观、服装、发型、身材、性别必须与各自参考图严格一致。",
    "人物数量硬约束：画面中活的出场人物有且仅有2个（宗馨薇、磨刀人A），每个角色只出现一次；严禁出现任何其他活人、路人或额外人物。场景参考图里本来就有的义体/机械躯体/人体模型/假人等静物道具是场景固有内容：保持原样，不要清除、不要新增。",
    "空间布局与人物就位（严格按以下摆放，<Video 1>白膜中两个彩色人偶的落位就是精确落位——红色人偶＝宗馨薇，蓝色人偶＝磨刀人A）：",
    "- 宗馨薇：仰躺在中央拆解台台面上（台面高约0.85米），身体中心在正面镜头画面约(54%, 49%)，头在台面右端（画面约60%处）、脚在台面左端（画面约48%处），沿台面斜向躺卧，面朝上，双臂自然放在身侧，姿势安静。",
    "- 磨刀人A：站在内间深处、门洞左侧的磨刀工作台旁，站姿、背对镜头方向低头磨刀；正面镜头透过左侧门洞看到他的半侧身影：身体右半可见、左臂和左肩被门洞左沿的铺板隔墙挡住，头顶在画面约38%高度、脚部落位画面约(34.5%, 51%)，身影明显小于前景（与前景有明显远近差）；不站门口、不挡门洞、双脚踩在内间地面上。",
    "坐标定义（硬约束）：x＝画面横向位置（最左0%、最右100%），y＝画面纵向位置（最上0%＝画面深处、最下100%＝画面近处）；坐标指人物脚部落地位置（宗馨薇指身体中心）。每个镜头中人物落位必须与下列坐标一致（±10个百分点内）：",
    shotLines,
    "表演要求：定场状态——宗馨薇安静躺在拆解台上，磨刀人A背对镜头低头磨刀，两人无对白、无大幅动作，呼吸与微小动静即可；人物视线不看向镜头。",
    "画面干净：无字幕、无水印、无任何绘制标记或文字标注。",
  ].join("\n");

console.log("== 1. 上传参考（1视频+3图片）==");
const client = new ComfyClient(VIDEO_BASE);
const videoUpload = await client.uploadImage(path.join(OUT_DIR, "whitemodel_orbit.mp4"), "whitemodel_orbit.mp4");
console.log(`  白膜预演视频 → ${videoUpload.filename}`);

const refs = [
  { path: "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png", label: "场景：黑市义体铺内" },
  { path: "W:/data/uploads/9a09703f-2933-46fe-9971-3a467c77a43e.png", label: "人物：宗馨薇" },
  { path: "W:/data/uploads/0335de5b-c8f9-49f0-b874-52ae07111588.png", label: "人物：磨刀人A" },
];
const uploadedRefs = [];
for (const ref of refs) {
  const uploaded = await client.uploadImage(ref.path, `wmref${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase()}`);
  uploadedRefs.push({ ...ref, ...uploaded });
  console.log(`  ${ref.label} → ${uploaded.filename}`);
}

console.log("\n== 2. 提交 H3（10s×4镜，fast 模式）==");
const started = Date.now();
const workflow = await buildWorkflow({
  prompt,
  durationSeconds: 10,
  refs: uploadedRefs,
  refVideos: [{ ...videoUpload, source: "cameraPreview", durationSeconds: 10, label: "3D白膜预演" }],
  refAudios: [],
  jobId: JOB_ID,
  segmentIndex: 0,
  outputBaseName: `wmorbit_${Date.now()}`,
  quality: "fast",
  aspectRatio: settings.generation.aspectRatio,
  draftMegapixels: 0.9,
  draftLora: settings.generation.speedLora,
  draftSteps: settings.generation.speedSteps,
  saveLatent: false,
});
const promptId = await client.submit(workflow);
console.log(`  promptId: ${promptId}`);
const history = await client.waitForHistory(promptId, { timeoutMs: 25 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(OUT_DIR, `h3_wmorbit_${Date.now()}${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`  视频已生成: ${videoPath}（耗时 ${Math.round((Date.now() - started) / 1000)}s）`);

console.log("\n== 3. 各镜头中点抽帧 ==");
const frames = [];
for (const shot of shots) {
  const framePath = path.join(OUT_DIR, `h3_wmorbit_frame_s${shot.shot}_${shot.name}.jpg`);
  try {
    await extractVideoFrame(videoPath, shot.midSec, framePath);
    frames.push({ shot, path: framePath });
    console.log(`  镜头${shot.shot}（${shot.label}）@ ${shot.midSec}s → ${path.basename(framePath)}`);
  } catch (error) {
    console.log(`  镜头${shot.shot} @ ${shot.midSec}s 抽帧失败：${error.message}`);
  }
}

console.log("\n== 4. 视觉校验（每帧）==");
const system = `你是画面细节检查员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}，每题答案必须从给定选项中选一个并可补充一句观察。`;
const results = [];
for (const { shot, path: framePath } of frames) {
  const zong = shot.characters.find((c) => c.name === "宗馨薇");
  const man = shot.characters.find((c) => c.name === "磨刀人A");
  const user = `这是视频第${shot.shot}镜（${shot.label}，时间 ${shot.midSec}s）抽出的帧。预期落位：宗馨薇身体中心应在画面${coord(zong)}（躺在中央拆解台上），磨刀人A脚部应在画面${coord(man)}（站在内间）。逐题回答：
1. 画面中活的出场人物有几个？选项：A恰好2个 B只有1个 C3个或更多 D看不清
2. 宗馨薇在哪里？选项：A仰躺在中央拆解台上 B躺在别的家具上 C躺在地上 D悬空/漂浮 E看不清
3. 磨刀人在哪里？选项：A在内间深处（门洞左侧、较小身影）B站在门口挡住门洞 C在前景房间 D悬空/漂浮 E看不清
4. 磨刀人朝向？选项：A背对镜头（只见背影）B面朝镜头 C侧面 E看不清
5. 磨刀人双脚踩在哪里？选项：A踩在内间地面上很实 B悬空漂浮 C踩在门槛/平台上 D看不清
6. 宗馨薇/磨刀人相对位置是否与预期坐标一致（±10个百分点）？选项：A一致 B偏差不大 C明显偏差 D看不清`;
  try {
    const parsed = await chatJson({ system, user, settings, images: [framePath] });
    console.log(`  镜头${shot.shot} 校验: ${JSON.stringify(parsed.answers || parsed)}`);
    results.push({ shot: shot.shot, label: shot.label, frame: path.basename(framePath), answers: parsed.answers || parsed });
  } catch (error) {
    console.log(`  镜头${shot.shot} 校验失败：${error.message}`);
    results.push({ shot: shot.shot, label: shot.label, frame: path.basename(framePath), error: error.message });
  }
}

await fs.writeFile(
  path.join(OUT_DIR, "h3_wmorbit_verify.json"),
  JSON.stringify({ video: videoPath, expected: shots, results }, null, 2),
  "utf8",
);
console.log("\n===== 产物汇总 =====");
console.log(`[H3视频]  ${videoPath}`);
for (const { shot, path: p } of frames) console.log(`[抽帧]    镜头${shot.shot} ${shot.label}: ${p}`);
console.log(`[校验]    ${path.join(OUT_DIR, "h3_wmorbit_verify.json")}`);
