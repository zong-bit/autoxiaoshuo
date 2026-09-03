// 接管 a962eefe 的等待：轮询 history → 下载视频 → 各镜中点抽帧 → 视觉校验
// （原脚本 waitForHistory 25分钟超时，任务仍在服务端跑）
import fs from "node:fs/promises";
import path from "node:path";
import { ComfyClient } from "../server/lib/comfy.js";
import { extractVideoFrame } from "../server/lib/qc.js";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/previz-multiangle";
const VIDEO_BASE = "http://127.0.0.1:8188";
const PROMPT_ID = "a962eefe-40f7-4905-9394-72942b2306f3";

const expected = JSON.parse(await fs.readFile(path.join(OUT_DIR, "expected_coords.json"), "utf8"));
const shots = expected.shots;
const coord = (c) => (c.screen ? `(${c.screen.x}%, ${c.screen.y}%)` : "出画");

const client = new ComfyClient(VIDEO_BASE);
console.log(`等待任务 ${PROMPT_ID} 完成...`);
const history = await client.waitForHistory(PROMPT_ID, { timeoutMs: 90 * 60 * 1000 });
const videoFile = client.findVideo(history.outputs);
if (!videoFile) throw new Error("H3 没有返回视频文件");
const videoPath = path.join(OUT_DIR, `h3_wmorbit_${Date.now()}${path.extname(videoFile.filename).toLowerCase() || ".mp4"}`);
await client.downloadFile(videoFile, videoPath);
await client.freeMemory();
console.log(`视频已生成: ${videoPath}`);

console.log("\n== 各镜头中点抽帧 ==");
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

console.log("\n== 视觉校验（每帧）==");
const settings = await loadSettings();
const system = `你是画面细节检查员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}，每题答案必须从给定选项中选一个并可补充一句观察。`;
const results = [];
for (const { shot, path: framePath } of frames) {
  const zong = shot.characters.find((c) => c.name === "宗馨薇");
  const man = shot.characters.find((c) => c.name === "磨刀人A");
  const user = `这是视频第${shot.shot}镜（${shot.label}，时间 ${shot.midSec}s）抽出的帧。预期落位：宗馨薇身体中心应在画面${coord(zong)}（躺在中央拆解台上），磨刀人A脚部应在画面${coord(man)}（站在内间）。逐题回答：
1. 画面中活的出场人物有几个？选项：A恰好2个 B只有1个 C3个或更多 D看不清
2. 宗馨薇在哪里？选项：A仰躺在中央拆解台上 B躺在别的家具上 C躺在地上 D悬空/漂浮 E看不清
3. 磨刀人在哪里？选项：A在内间深处（门洞左侧、较小身影）B站在门口挡住门洞 C在前景房间 D悬空/漂浮 E看不清
4. 磨刀人朝向？选项：A背对镜头（只见背影）B面朝镜头 C侧面 D看不清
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
