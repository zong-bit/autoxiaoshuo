// H3 空间布局理解测试（新布局）：用「已锁定且用户认可大体布局」的白膜视频/帧作为参考，
// 让 H3 还原同套空间布局，随后抽帧专门核验 H3 是否理解：
//   ① 中央拆解台长边 ⊥ 门（斜向对齐，不再与门平行）
//   ② 左前景旧义体零件堆位于门洞右侧贴墙（不堵门）
//   ③ 门/拆解台/卧榻/隔墙/人偶整组沿同一斜向主轴（不与画面水平/垂直轴平行）
//   ④ 宗馨薇仰躺拆解台、磨刀人内侧被门左隔墙挡半身
// 参考：新白膜视频(无网格)+场景原图+2人物原图 → H3 渲染 10s×4镜 → 各镜中点抽帧 → 校验。
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";
import { extractVideoFrame } from "../server/lib/qc.js";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/previz-fitted";
const VIDEO_BASE = "http://127.0.0.1:8188";
const JOB_ID = "whitemodel-fitted-test";

const PREVIEW_REF_HEADER =
  "Camera preview reference instruction: <Video 1> is a 3D grey-block animatic (white-model previz) of this exact segment. Use it ONLY as a camera, shot-progression AND spatial-layout reference: closely follow its camera positions, angles, movement, cut timing, and how the objects (door, workbench, bed, partition walls) are angled/arranged relative to each other. It is rendered with untextured grey models — do NOT reproduce its monochrome grey look, simplified mannequins, box furniture or missing lighting. Character identity, clothing, full scene layout/material and lighting come from the <Picture N> references and the prompt text, at full quality.\n\n运镜+布局预演参考指令：<Video 1> 是本段的3D白膜预演视频（灰色未着色模型动画）。仅作为运镜、镜头推进与空间布景摆放的参考：紧密跟随它的机位、角度、运动轨迹、切镜时机，以及门、拆解台、床、隔墙这些物件彼此之间如何斜向摆放的夹角关系。它是灰色白膜——不要复现其灰色单色外观、简化人偶、方块家具或缺失的光影材质；人物、服装、完整场景布局与光线质感以 <Picture N> 参考图和下方提示词为准，按全画质渲染。\n\n";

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
    "电影感写实定场镜头序列：黑市义体铺内景，4个镜头、每镜2.5秒、硬切，总长10秒；机位、角度、切镜时机与空间布景严格跟随<Video 1>白膜预演视频。",
    "参考图对应（身份锚定）：第1张图＝场景参考（黑市义体铺内景）——环境布局、家具道具、门窗位置、光源与色调保持一致。第2张图＝宗馨薇；第3张图＝磨刀人A。每个出场人物的外观、服装、发型、身材、性别必须与各自参考图严格一致。",
    "空间布景硬约束（跟随<Video 1>白膜的摆放，这是本片关键）：",
    "- 中央金属拆解台的长边与门洞面相互垂直——拆解台相对门斜向放置（台的长边指向门洞进深方向），二者不是平行并排关系。",
    "- 左前景旧义体零件堆摆在门洞开口的右侧、贴墙堆置，让开门口通行，绝不能堵在门洞正中。",
    "- 门洞、拆解台、磨刀台、铁床、卧榻、隔墙这一整组物件沿同一条斜向主轴排列：在画眼里它们呈斜向摆放，不要与画面水平/垂直轴平行（不要画成正对镜头的横平竖直）。",
    "- 画面里不要出现地面网格线、坐标轴或任何辅助线条。",
    "人物数量硬约束：画面中活的出场人物有且仅有2个（宗馨薇、磨刀人A），每角色只出现一次；严禁其他活人/路人。场景参考图里固有的义体/机械躯体/人体模型等静物道具是场景内容：保持原样，不清除、不新增。",
    "空间布局与人物就位（严格按以下摆放；<Video 1>白膜中红色人偶＝宗馨薇、蓝色人偶＝磨刀人A，二人落位即精确落位）：",
    "- 宗馨薇：仰躺在中央拆解台台面上（台面高约0.85米），沿台面长边方向斜向躺卧，面朝上，双臂自然放身侧，姿势安静。",
    "- 磨刀人A：站在内间深处、门洞左侧的磨刀工作台旁，低头磨刀；正面镜头透过左侧门洞看到他的半侧身影：身体右半可见、左臂与左肩被门洞左沿铺板隔墙遮住，双脚踩在内间地面上，身影小于前景。",
    "坐标定义（硬约束）：x＝画面横向（最左0%、最右100%），y＝画面纵向（最上0%＝深处、最下100%＝近处）；坐标为人物脚部落地位置（宗馨薇为身体中心）。每镜人物落位必须与下列坐标一致（±10个百分点内）：",
    shotLines,
    "表演要求：定场状态——宗馨薇安静躺在拆解台，磨刀人低头磨刀，无对白、无大动作，呼吸与微小动静即可；人物视线不看向镜头。",
    "画面干净：无字幕、无水印、无任何绘制标记或文字标注。",
  ].join("\n");

console.log("== 1. 上传参考（1视频+3图片）==");
const client = new ComfyClient(VIDEO_BASE);
const videoUpload = await client.uploadImage(path.join(OUT_DIR, "whitemodel_orbit.mp4"), "whitemodel_fitted_orbit.mp4");
console.log(`  白膜预演视频 → ${videoUpload.filename}`);

const refs = [
  { path: "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png", label: "场景：黑市义体铺内" },
  { path: "W:/data/uploads/9a09703f-2933-46fe-9971-3a467c77a43e.png", label: "人物：宗馨薇" },
  { path: "W:/data/uploads/0335de5b-c8f9-49f0-b874-52ae07111588.png", label: "人物：磨刀人A" },
];
const uploadedRefs = [];
for (const ref of refs) {
  const uploaded = await client.uploadImage(ref.path, `wmfref${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase()}`);
  uploadedRefs.push({ ...ref, ...uploaded });
  console.log(`  ${ref.label} → ${uploaded.filename}`);
}

console.log("\n== 2. 提交 H3（10s×4镜，fast 模式）==");
const started = Date.now();
const workflow = await buildWorkflow({
  prompt,
  durationSeconds: 10,
  refs: uploadedRefs,
  refVideos: [{ ...videoUpload, source: "cameraPreview", durationSeconds: 10, label: "3D白膜布局预演" }],
  refAudios: [],
  jobId: JOB_ID,
  segmentIndex: 0,
  outputBaseName: `h3_fitted_${Date.now()}`,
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
const videoPath = path.join(OUT_DIR, `h3_fitted_${Date.now()}${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`  视频已生成: ${videoPath}（耗时 ${Math.round((Date.now() - started) / 1000)}s）`);

console.log("\n== 3. 各镜头中点抽帧 ==");
const frames = [];
for (const shot of shots) {
  const framePath = path.join(OUT_DIR, `h3_fitted_frame_s${shot.shot}_${shot.name}.jpg`);
  try {
    await extractVideoFrame(videoPath, shot.midSec, framePath);
    frames.push({ shot, path: framePath });
    console.log(`  镜头${shot.shot} @ ${shot.midSec}s → ${path.basename(framePath)}`);
  } catch (error) {
    console.log(`  镜头${shot.shot} @ ${shot.midSec}s 抽帧失败：${error.message}`);
  }
}

console.log("\n== 4. 视觉校验（每帧：人物+空间布局）==");
const system = `你是画面细节与空间布局检查员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}，每题答案从给定选项选一个并可在后面加一句观察。`;
const results = [];
for (const { shot, path: framePath } of frames) {
  const zong = shot.characters.find((c) => c.name === "宗馨薇");
  const man = shot.characters.find((c) => c.name === "磨刀人A");
  const user = `这是视频第${shot.shot}镜（${shot.label}，${shot.midSec}s）抽帧。预期：宗馨薇身体中心在${coord(zong)}（仰躺中央拆解台），磨刀人脚部在${coord(man)}（内间）。逐题回答：
1. 活的出场人物有几个？A恰好2个 B只有1个 C3个或更多 D看不清
2. 宗馨薇在哪？A仰躺在中央拆解台上 B躺别的家具 C躺地上 D悬浮 E看不清
3. 磨刀人A在哪？A内间深处(门洞内侧、较小身影) B站门口挡门洞 C前景房间 D悬浮 E看不清
4. 磨刀人A朝向？A斜向/侧对镜头 B背对镜头只见背影 C正对镜头 D看不清
5. 磨刀人A左脚/身体是否被门洞左沿隔墙遮挡部分？A是（左臂左肩被挡）B否 C看不清
6. 磨刀人双脚接地？A踩内间地面很实 B悬浮 C踩门槛/平台 D看不清
7. 中央拆解台长边与门洞的关系？A台长边垂直门洞面（斜向对齐）B台长边与门洞平行 C无独立台或门 D无法判断
8. 左前景旧义体零件堆位置？A门洞右侧贴墙不堵门 B堵在门口正中 C画面里没有/位置不对 D无法判断
9. 整组物件(门/台/床/隔墙)朝向？A沿同一斜向主轴、不与画面轴平行 B横平竖直平行画面轴 C混合乱摆 D无法判断
10. 宗馨薇/磨刀人相对坐标与预期一致(±10个百分点)？A一致 B偏差不大 C明显偏差 D看不清`;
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
  path.join(OUT_DIR, "h3_fitted_layout_verify.json"),
  JSON.stringify({ video: videoPath, expected: shots, results }, null, 2),
  "utf8",
);
console.log("\n===== 产物汇总 =====");
console.log(`[H3视频]  ${videoPath}`);
for (const { shot, path: p } of frames) console.log(`[抽帧]    镜头${shot.shot} ${shot.label}: ${p}`);
console.log(`[校验]    ${path.join(OUT_DIR, "h3_fitted_layout_verify.json")}`);