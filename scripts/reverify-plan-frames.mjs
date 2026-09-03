// 临时校验：对刚生成的 H3 平面图版视频抽帧做视觉复验。
// 仅在本进程内覆盖 LLM 模型名（用户设置文件不动），模型名可随时用 --model 覆盖。
import path from "node:path";
import fs from "node:fs/promises";
import { loadSettings } from "../server/lib/settings.js";
import { chatJson } from "../server/lib/llm.js";

const OUT_DIR = "W:/data/generated/previz-fitted";
const MODEL = process.argv.includes("--model")
  ? process.argv[process.argv.indexOf("--model") + 1]
  : "Qwen3.8-27B-Uncensored-MLX-8bit";

const settings = await loadSettings();
settings.llm = { ...settings.llm, model: MODEL, logicModel: MODEL };

const expected = JSON.parse(await fs.readFile(path.join(OUT_DIR, "expected_coords.json"), "utf8"));
const shots = expected.shots.filter((s) => s.shot <= 4);

const system = `你是画面细节与空间布局检查员。看图回答问题，只输出 JSON：{"answers": ["答1", "答2", ...]}，每题答案从给定选项选一个并可在后面加一句观察。`;

const results = [];
for (const shot of shots) {
  const framePath = path.join(OUT_DIR, `h3_fitted_fast_frame_s${shot.shot}_${shot.name}.jpg`);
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
    console.log(`镜头${shot.shot} 校验: ${JSON.stringify(parsed.answers || parsed)}`);
    results.push({ shot: shot.shot, label: shot.label, frame: path.basename(framePath), answers: parsed.answers || parsed });
  } catch (error) {
    console.log(`镜头${shot.shot} 校验失败：${error.message}`);
    results.push({ shot: shot.shot, label: shot.label, frame: path.basename(framePath), error: error.message });
  }
}

await fs.writeFile(path.join(OUT_DIR, "reverify_plan_layout_verify.json"), JSON.stringify({ results }, null, 2), "utf8");
console.log(`\n已写入 ${path.join(OUT_DIR, "reverify_plan_layout_verify.json")}`);
