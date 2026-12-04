// 通知自检（2026-11-08）：配好 settings.notify 之后跑一次，确认手机上真的能收到。
//   node tools/notify-test.mjs
// 它只发一条「测试通知」，不碰任何任务产物；发失败会把对端返回的原始错误打出来。
import { notifyTest } from "../lib/notify.js";
import { loadSettings } from "../lib/settings.js";

const s = await loadSettings({ force: true });
const cfg = s.notify || {};
console.log("[通知] 配置：", JSON.stringify({
  enabled: cfg.enabled,
  provider: cfg.provider,
  targetType: cfg.targetType,
  targetOpenid: cfg.targetOpenid ? `${String(cfg.targetOpenid).slice(0, 6)}…` : "(空)",
  appId: cfg.appId ? `${String(cfg.appId).slice(0, 4)}…` : "(空)",
  clientSecret: cfg.clientSecret ? "已填" : "(空)",
  webhookUrl: cfg.webhookUrl || "(空)",
}));
const out = await notifyTest("这是一条测试通知：总控桥接已通。");
console.log("[通知] 结果：", JSON.stringify(out));
if (!out.ok) process.exitCode = 1;
