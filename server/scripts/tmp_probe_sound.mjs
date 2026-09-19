// 临时探针（用完即删）：在**不调 LLM** 的路径上端到端跑一次 A7，验证
// ① 说话人别名归一（祂→观澜）② 绑定表刷新 ③ 兜底不报错 ④ 返回值不带 ok:false/degraded。
import { runSoundDesignStage } from "../lib/agents/sound.js";

const events = [];
const job = {
  id: "smoke_tmp_sound",
  cast: [{ name: "观澜", gender: "男", voice: "成年男性，嗓音低哑发闷", aliases: ["祂"] }],
  segments: [{ dialogueDetails: [{ speaker: "祂", text: "别动。" }] }],
  registries: {},
};
const result = await runSoundDesignStage({
  job,
  settings: {},
  addEvent: (j, type, message) => events.push([type, message]),
});
console.log(JSON.stringify({
  ok: result.ok,
  degraded: result.degraded,
  voiceDescriptions: result.voiceDescriptions,
  bindings: result.bindings.length,
  speakerNow: job.segments[0].dialogueDetails[0].speaker,
  knownRisks: job.knownRisks || [],
  events,
}, null, 1));
