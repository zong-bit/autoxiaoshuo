// 修复版视觉校验：对已生成的极速视频按正确 midSec 抽帧 → chatJson 视觉校验。
// 修复 h3-fitted-layout-fast.mjs 中 shot.midSec 为 undefined 的 bug（原先全抽到 t=0）。
import fs from "node:fs/promises";
import path from "node:path";
import { extractVideoFrame } from "../server/lib/qc.js";
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const OUT_DIR = "W:/data/generated/previz-fitted";
const VIDEO = path.join(OUT_DIR, "h3_fitted_fast_1787845173225.mp4");

const settings = await loadSettings();
const expected = JSON.parse(await fs.readFile(path.join(OUT_DIR, "expected_coords.json"), "utf8"));

const MID = { 1: 1.25, 2: 3.75, 3: 6.25, 4: 8.75 };
const coord = (c) => (c.screen ? `(${c.screen.x}%, ${c.screen.y}%)` : "出画");

console.log("== 抽帧（正确 midSec）==");
const frames = [];
for (const shot of expected.shots) {
  const mid = MID[shot.shot] ?? (shot.startSec + shot.endSec) / 2;
  const framePath = path.join(OUT_DIR, `reverify_frame_s${shot.shot}_${shot.name}.jpg`);
  await extractVideoFrame(VIDEO, mid, framePath);
  frames.push({ shot, mid, path: framePath });
  console.log(`  镜头${shot.shot} @ ${mid}s → ${path.basename(framePath)}`);
}

console.log("\n== 视觉校验 ==");
const system = `你是画面细节与空间布局检查员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}，每题答案从给定选项选一个并可在后面加一句观察。`;
const results = [];
for (const { shot, mid, path: framePath } of frames) {
  const zong = shot.characters.find((c) => c.name === "宗馨薇");
  const man = shot.characters.find((c) => c.name === "磨刀人A");
  const user = `这是视频第${shot.shot}镜（${shot.label}，${mid}s）抽帧。预期：宗馨薇身体中心在${coord(zong)}（仰躺中央拆解台），磨刀人脚部在${coord(man)}（内间）。逐题回答：
1. 活的出场人物有几个？A恰好2个 B只有1个 C3个或更多 D看不清
2. 宗馨薇在哪？A仰躺在中央拆解台上 B躺别的家具 C躺地上 D悬浮 E看不清
3. 磨刀人A在哪？A内间深处(门洞内侧、较小身影) B站门口挡门洞 C前景房间 D悬浮 E看不清
4. 磨刀人A朝向？A斜向/侧对镜头 B背对镜头只见背影 C正对镜头 D看不清
5. 磨刀人A左臂/左肩是否被门洞左沿隔墙遮挡部分？A是 B否 C看不清
6. 磨刀人双脚接地？A踩内间地面很实 B悬浮 C踩门槛/平台 D看不清
7. 中央拆解台长边与门洞的关系？A台长边垂直门洞面（斜向对齐）B台长边与门洞平行 C无独立台或门 D无法判断
8. 左前景旧义体零件堆位置？A门洞右侧贴墙不堵门 B堵在门口正中 C画面里没有/位置不对 D无法判断
9. 整组物件(门/台/床/隔墙)朝向？A沿同一斜向主轴、不与画面轴平行 B横平竖直平行画面轴 C混合乱摆 D无法判断
10. 能否看到真实的房间墙体(后墙/侧墙/分隔墙/门洞过梁)构成完整空间，而非无边开放空间？A是可见完整墙体 B墙不全/半开放 C全是开放空间 D看不清`;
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
  path.join(OUT_DIR, "reverify_layout_verify.json"),
  JSON.stringify(results, null, 2),
  "utf8",
);
console.log("\n已写入 reverify_layout_verify.json");