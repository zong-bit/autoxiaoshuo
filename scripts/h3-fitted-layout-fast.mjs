// H3 空间布局理解测试 · 极速版 v2：
// 改用「干净 2D 俯视平面图」作主空间参考（floorplan_ref.png，替代透视白膜）。
// 模型对平面图的空间理解远强于透视线框；提示词只留 3-4 条硬约束，不做精确坐标要求。
// 极速：低分辨率草稿(0.5MP)、4 步 turbo 单采样、单解码，无视频参考，目标 10s 数分钟内出。
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient } from "../server/lib/comfy.js";
import { buildWorkflow } from "../server/lib/workflow.js";
import { extractVideoFrame } from "../server/lib/qc.js";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/previz-fitted";
const VIDEO_BASE = "http://127.0.0.1:8188";
const JOB_ID = "whitemodel-fitted-fast";

// 干净 2D 俯视平面图（主空间参考，替代白膜透视帧）
const PLAN_REF = path.join(OUT_DIR, "floorplan_ref.png");

const LAYOUT_REF_HEADER =
  "Layout reference: <Picture 4> is a clean top-down FLOOR PLAN of this exact room (not a photo). Treat it as THE spatial truth for the whole scene: an oblique (slanted) long room with four closed walls; the shop entrance door is on the WEST / left side of the plan (a dashed red arc marks its opening); the knife-sharpening station (磨刀台) and 磨刀人A stand just inside that west door; three berths sit side by side in a row along the TOP long wall, west to east: the inner berth (内间床铺) is the westernmost, then two outer berths (外间床铺); the dissection table is in the center with 宗馨薇 lying on it (her head points along the table's long axis toward the deeper / right end); the old cyberware parts pile sits to the RIGHT of the dissection table; the shooting camera is at the BOTTOM-RIGHT, aiming toward the dissection table. Color code on the plan: RED rectangle = dissection table with 宗馨薇 (red arrow = her head direction); BLUE = 磨刀台 + 磨刀人A (blue dot, arrow points toward the knife station = his back faces the camera); ORANGE blocks = parts pile; CYAN slabs = three berths; PURPLE triangle = camera position. Reproduce this spatial arrangement faithfully in 3D, but do NOT draw the plan itself: no floor-plan lines, no labels, no arrows, no text, no color blocks in the final image.\n\n布局参考：<Picture 4> 是本房间的一张干净俯视平面图（不是照片）。把它当作整场布景的空间事实：一间斜向摆放的长条房间，四面外墙闭合；店门在西侧（左墙，平面图上红色虚线圆弧标出开口）；磨刀台和磨刀人A就站在西侧门内侧；沿顶墙（北墙）并排着一行三级床铺，自西向东依次是内间床铺、外间床铺、外间床铺（内间床铺在最西端）；拆解台在房间中央，宗馨薇仰躺其上，头朝台面长轴方向（画面右端＝内间深处）；旧义体零件堆在拆解台右侧；拍摄机位在右下角，朝拆解台方向取景。平面图图例：红色矩形＝拆解台与宗馨薇（红箭头＝她头部朝向）；蓝色＝磨刀台/磨刀人A（蓝圆点，箭头指向磨刀台＝他背对镜头）；橙色方块＝零件堆；青色长条＝顶墙一排三级床铺；紫色三角＝相机位置。忠实还原这一空间布局，但不要画平面图本身：成片里不出现平面线条、标签、箭头、文字或色块。\n\n";

const settings = await loadSettings();
// 分镜：与白膜预演的 4 个实拍机位一致；midSec 直接由起止时间算，不依赖 expected_coords.json
const shots = [
  { shot: 1, name: "front-fitted", startSec: 0, endSec: 2.5, midSec: 1.25, label: "初始视角＝场景斜视机位，从房间右下方望全貌（门在西侧、磨刀台靠门、拆解台居中、床铺贴顶墙）" },
  { shot: 2, name: "right35", startSec: 2.5, endSec: 5, midSec: 3.75, label: "右前侧全景" },
  { shot: 3, name: "right70", startSec: 5, endSec: 7.5, midSec: 6.25, label: "右侧横移全景" },
  { shot: 4, name: "left35high", startSec: 7.5, endSec: 10, midSec: 8.75, label: "左前高位全景" },
];

const shotLines = shots
  .map((shot) => `- 镜头${shot.shot}（${shot.startSec}-${shot.endSec}s，${shot.label}）。`)
  .join("\n");

const prompt =
  LAYOUT_REF_HEADER +
  [
    "电影感写实定场镜头序列：黑市义体铺内景，4个镜头、每镜2.5秒、硬切，总长10秒；空间布景严格遵循<Picture 4>平面图。",
    "参考图对应（身份锚定）：第1张图＝场景参考（黑市义体铺内景）——环境布局、家具道具、门窗位置、光源与色调保持一致。第2张图＝宗馨薇；第3张图＝磨刀人A；第4张图＝俯视平面图（只用来还原空间摆放，不复现平面图外观）。每个出场人物的外观、服装、发型、身材、性别必须与各自参考图严格一致。",
    "空间硬约束（全部来自<Picture 4>平面图）：",
    "1. 一间斜向长条铁皮屋，四面外墙闭合（后墙、左右墙、带门开口的西侧墙），四角衔接完整；店门在西侧（左墙），磨刀台和磨刀人A就站在西侧门内侧；整组物件沿同一条斜向主轴摆放，不与画面横纵轴平行。",
    "2. 中央金属拆解台在房间中央，长边斜向（与门所在墙面斜向对齐）；宗馨薇仰躺在拆解台台面上，身体长轴沿台面长轴，头朝台面右端（画面深处/右下）、脚朝左、面朝上。",
    "3. 磨刀人A站在进门处的磨刀工作台旁，低头磨刀；他背对镜头、面向磨刀台方向，因此镜头里看到的是他的后背（纯背影），脸不转向镜头；他双脚踩地面、身影比前景小。",
    "4. 旧义体零件堆按平面图放在拆解台右侧的贴墙位置，不影响门口通行；沿顶墙并排三级床铺隔间（自西向东：内间床铺、外间床铺、外间床铺），上面除宗馨薇外不得躺任何人。",
    "人物数量硬约束：画面里活的出场人物有且仅有2个（宗馨薇、磨刀人A），每角色只出现一次；床/卧榻/其它台面上除宗馨薇外不得出现任何躺卧、坐立或站立的人物。场景参考图里固有的义体/机械躯体/人体模型等静物道具是场景内容：保持原样、不清除、不新增，但不要给它们加动作或表情。",
    "材质硬约束（彻底消除白膜残留，必须放在最前面执行）：成片是上色、有纹理、写实材质的实拍画面，不是白膜预览也不是未渲染的模型视图。严禁出现任何白色/灰色未上色的人偶、素模方块、纯白墙板、单色塑料感家具、线框占位物、扁平色块；所有可见表面都必须有真实材质与光影——锈蚀金属（铁皮墙/拆解台/铁床）、旧木料（磨刀台）、水泥地面（油污与冷却液反光）、布料床褥、皮肤与头发、衣物纹理；人物必须完整上色成具体的人（脸、五官、衣着），绝不能是白膜人偶。<Picture 4>里的示意色块只是空间位置提示，与成片材质完全无关，绝不把平面图的色块/圆点/箭头/标签当作成片内容复制进去。
    "场景氛围按场景参考图与原文：墙面有发黄价目牌、头顶青白冷光、水泥地面有油污与冷却液反光、空气酸臭混合铁锈味；内间光线更暗。",
    "表演要求：定场状态——宗馨薇安静躺在拆解台，磨刀人低头磨刀，无对白、无大动作，呼吸与微小动静即可；人物视线不看向镜头。",
    "画面干净：无字幕、无水印、无地面网格线、无平面图线条/标签/箭头/文字标注。",
    "分镜（每镜硬切，镜头视角按场景参考图的大致机位推进）：",
    shotLines,
  ].join("\n");

console.log("== 1. 上传参考（4张图，无视频）==");
const client = new ComfyClient(VIDEO_BASE);
const refs = [
  { path: "W:/data/uploads/852012e6-20f0-42b1-9d83-d4847a6acbe3.png", label: "场景：黑市义体铺内" },
  { path: "W:/data/uploads/9a09703f-2933-46fe-9971-3a467c77a43e.png", label: "人物：宗馨薇" },
  { path: "W:/data/uploads/0335de5b-c8f9-49f0-b874-52ae07111588.png", label: "人物：磨刀人A" },
  { path: PLAN_REF, label: "俯视平面图（主空间参考）" },
];
const uploadedRefs = [];
for (const ref of refs) {
  const uploaded = await client.uploadImage(ref.path, `wmffast${uploadedRefs.length + 1}${path.extname(ref.path).toLowerCase()}`);
  uploadedRefs.push({ ...ref, ...uploaded });
  console.log(`  ${ref.label} → ${uploaded.filename}`);
}

console.log("\n== 2. 提交 H3 · 极速单采直出（4步 turbo，0.5MP，无视频参考，无 final）==");
const started = Date.now();
const workflow = await buildWorkflow({
  prompt,
  durationSeconds: 10,
  refs: uploadedRefs,
  refVideos: [],
  refAudios: [],
  jobId: JOB_ID,
  segmentIndex: 0,
  outputBaseName: `h3_fitted_fast_${Date.now()}`,
  quality: "fast",
  aspectRatio: settings.generation.aspectRatio,
  draftMegapixels: 0.5,
  draftLora: settings.generation.speedLora,
  draftSteps: settings.generation.speedSteps,
  saveLatent: false,
});
const promptId = await client.submit(workflow);
console.log(`  promptId: ${promptId}`);
const history = await client.waitForHistory(promptId, { timeoutMs: 15 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(OUT_DIR, `h3_fitted_fast_${Date.now()}${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`  视频已生成: ${videoPath}（耗时 ${Math.round((Date.now() - started) / 1000)}s）`);

console.log("\n== 3. 各镜头中点抽帧 ==");
const frames = [];
for (const shot of shots) {
  const framePath = path.join(OUT_DIR, `h3_fitted_fast_frame_s${shot.shot}_${shot.name}.jpg`);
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
  const user = `这是视频第${shot.shot}镜（${shot.label}，${shot.midSec}s）抽帧。逐题回答：
1. 活的出场人物有几个？A恰好2个 B只有1个 C3个或更多 D看不清
2. 宗馨薇在哪？A仰躺在中央拆解台上 B躺别的家具 C躺地上 D悬浮 E看不清
3. 磨刀人A在哪？A内间门洞左侧(隔断后、较小身影) B站门口挡门洞 C前厅 D悬浮 E看不清
4. 磨刀人A朝向？A背对镜头只见背影 B正对镜头 C斜向/侧对镜头 D看不清
5. 磨刀人A是否被门洞左沿隔墙部分遮挡？A是 B否 C看不清
6. 磨刀人双脚接地？A踩内间地面很实 B悬浮 C踩门槛/平台 D看不清
7. 中央拆解台长边与门洞的关系？A台长边垂直门洞面（斜向对齐）B台长边与门洞平行 C无独立台或门 D无法判断
8. 旧义体零件堆位置？A门洞旁贴墙不堵门 B堵在门口正中 C画面里没有/位置不对 D无法判断
9. 整组物件(门/台/床/隔墙)朝向？A沿同一斜向主轴、不与画面轴平行 B横平竖直平行画面轴 C混合乱摆 D无法判断
10. 是否可见四面闭合墙+隔断（还原平面图结构）？A是完整围合 B墙不全/半开放 C看不清`;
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
  path.join(OUT_DIR, "h3_fitted_fast_layout_verify.json"),
  JSON.stringify({ video: videoPath, expected: shots, results }, null, 2),
  "utf8",
);
console.log("\n===== 产物汇总 =====");
console.log(`[H3极速视频]  ${videoPath}`);
for (const { shot, path: p } of frames) console.log(`[抽帧]    镜头${shot.shot} ${shot.label}: ${p}`);
console.log(`[校验]    ${path.join(OUT_DIR, "h3_fitted_fast_layout_verify.json")}`);
