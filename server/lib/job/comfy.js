// 期7：从 jobs.js 拆出的纯函数（零 this 依赖，逐字节搬运）。仅由 jobs.js 及彼此引用。
import { ComfyClient } from "../comfy.js";

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function waitForComfyReady(settings, signal, timeoutMs = 180000, baseUrl = null) {
  const client = new ComfyClient(baseUrl || settings.comfyui.baseUrl);
  const deadline = Date.now() + timeoutMs;
  while (!signal?.aborted) {
    const status = await client.status();
    if (status.ok) return true;
    if (Date.now() >= deadline) return false;
    await sleep(3000);
  }
  return false;
}

// 正片段实测：3080ti 上 10 秒段约 60 分钟（dual 两段式），旧估算 47 分钟会误杀；
// 极速约 0.4 分钟/秒。超时后会先取消 ComfyUI 僵尸任务再重试。
// refVideoSeconds：动作迁移注入的参考视频秒数——240 帧（秒×24）参考视频要做全帧
// VAE 编码 + 采样期参考注意力，3080Ti 实测 10 秒段裸生成 ~14 分钟会撞 fast 档超时
// 被误杀（GPU 仍 100% 计算中），按 2 分钟/参考秒加预算。
// 用户可在设置里调 renderTimeoutMinutes（分钟）作为硬顶；未设时按档位估算并保底 60 分钟。
export function estimateSegmentTimeoutMs(settings, durationSeconds, refVideoSeconds = 0) {
  const duration = Math.max(2, Number(durationSeconds) || 10);
  const quality = settings?.generation?.quality === "fast" ? "fast" : "final";
  const refExtra = Math.max(0, Number(refVideoSeconds) || 0) * 2;
  const override = Number(settings?.generation?.renderTimeoutMinutes);
  if (Number.isFinite(override) && override > 0) {
    // 手动预算同样叠加参考视频开销，避免动作迁移段被手动值卡死。
    return Math.round((override + refExtra) * 60 * 1000);
  }
  // fast 档实测：首步模型加载 ~10 分钟 + 采样 ~2 分钟/步 ×10 步，15 秒段要 30-35 分钟；
  // 旧公式 时长×0.8+6（15s→18 分钟）必然误杀，改为 时长×2+25 并保底 60 分钟。
  const minutes = quality === "fast"
    ? Math.max(60, duration * 2 + 25 + refExtra)
    : duration * 7 + 20 + refExtra;
  return Math.round(minutes * 60 * 1000);
}

// 视觉模型单次调用最多携带的图片张数：抽帧校验预留 4 张给上下文/参考图，
// 剩余额度按每秒 1 帧给到本段过程帧（15s 段最多 15 帧）。
export const MAX_VISION_IMAGES = 24;

export const CAMERA_REF_HEADER =
  "Camera reference instruction: <Video 1> is the approved fast-draft render of this exact segment. Use it ONLY as a camera and shot-progression reference: closely follow its camera positions, angles, movement trajectories, shot timing and composition progression. It was rendered at low quality (few sampling steps, low resolution): do NOT reproduce its blur, noise, color shift, compression artifacts or missing details. Character identity, clothing, scene layout and lighting quality come from the <Picture N> references and the prompt text below, rendered at full quality.\n\n运镜参考指令：<Video 1> 是本段已验证通过的极速草稿。仅作为运镜与镜头推进参考：紧密跟随它的机位位置、角度、运动轨迹、切镜时机与构图推进。它是低步数低分辨率草稿，不要复现它的模糊、噪点、色偏、压缩痕迹或缺损细节；人物身份、服装、场景布局与光线质感以 <Picture N> 参考图和下方提示词为准，按全画质渲染。\n\n";
