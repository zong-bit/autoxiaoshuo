// 用工作台视觉模型判定 H3 各帧：镜头退到哪了、门洞是否成为画面边框
import { chatJson } from "../server/lib/llm.js";
import { loadSettings } from "../server/lib/settings.js";

const SYSTEM = `你是视频运镜分析员。第1张图是场景的原始定场图（前厅视角，画面深处偏左是通往内间的门洞）。后续图片按顺序是同一条视频在不同时刻的帧——镜头从定场机位向门洞方向后退、穿门退入内间，视线始终朝向前厅。
逐帧判断（frames 数组，与输入图片顺序一一对应，跳过第1张原图）：
- stage: "front"＝还在前厅（未过门，无门框前景） / "doorway"＝门洞门框已成为画面四周的暗色前景边框，透过门洞看到前厅 / "inner"＝已完全在内间，画面主要是内间本体 / "other"＝其他
- doorwayFrame: 画面四周是否有暗色门框边框（true/false）
- frontRoomVisible: 是否透过门洞/开口看到前厅的拆解台或价目牌（true/false）
- desc: 一句话描述画面内容
只输出 JSON：{"frames":[{"t":"2.5s","stage":"...","doorwayFrame":false,"frontRoomVisible":false,"desc":"..."}]}`;

const files = process.argv.slice(2);
const settings = await loadSettings();
const images = [files[0], ...files.slice(1)];
const user = `原始定场图 + 5 个时刻的帧（2.5s/3.5s/4.5s/5.2s/5.8s），逐帧输出判定。`;
const result = await chatJson({ system: SYSTEM, user, settings, images, maxTokens: 1500 });
const frames = result?.frames || result?.parsed?.frames || [];
console.log(JSON.stringify(frames, null, 1));
const doorway = frames.find((f) => f.stage === "doorway" || (f.doorwayFrame && f.frontRoomVisible));
if (doorway) {
  console.log(`\n最佳 back 帧: ${doorway.t} (${doorway.desc})`);
} else {
  console.log("\n没有 doorway 构图帧，需调整提示词重跑");
}
