// 出图/出片的分辨率、画幅、档位与出片时机口径（**唯一一份实现**）。
// v0.8.3 从 settings.js 拆出，只为守住单文件行数（口径、默认值一字未改）；对外仍从 settings.js **re-export**，
// 所有 import 站点（media.js / state.js / videoWorkflow.js / conductor.js / 测试）都不用改。

// —— 分辨率口径（唯一一份）：v2 用「倍率(megapixels)」表达出图/出片尺寸 ——
// 模板里出片分辨率节点是 ResolutionSelector（吃 aspect_ratio + megapixels，multiple=32），
// 出图模板的 EmptyLatentImage 吃显式宽高 → 由「倍率 × 比例锚」换算成像素。
// 换算规则：面积 = MP × 1e6，按比例算出宽高后各自取 **32 的倍数**（与模板节点 multiple 一致）。
// 说明：这是「结构换算」（口径 = 用户给的 MP = 宽×高/1e6）；模板节点内部按自己的规则取整，
// 视频**真实像素**以 ffprobe 实测为准（客户端预览窗会实测并展示），界面估值一律标「≈」。
export const RESOLUTION_MULTIPLE = 32;
export function pixelsForMegapixels(megapixels, ratioW, ratioH, multiple = RESOLUTION_MULTIPLE) {
  const area = Math.max(0.001, Number(megapixels) || 0) * 1e6;
  const rw = Number(ratioW) > 0 ? Number(ratioW) : 16;
  const rh = Number(ratioH) > 0 ? Number(ratioH) : 9;
  const round = (v) => Math.max(multiple, Math.round(v / multiple) * multiple);
  const width = round(Math.sqrt(area * (rw / rh)));
  const height = round(width * (rh / rw));
  return { width, height, megapixels: Number(((width * height) / 1e6).toFixed(2)) };
}

// —— 画幅预设（唯一一份）：值与 ComfyUI 模板节点 ResolutionSelector 的可选值严格对齐 ——
// 取值来自本机 ComfyUI `GET /object_info/ResolutionSelector`（aspect_ratio 是 COMBO，options 如下 8 种）。
// 用户点名的 2.35:1 不在该节点可选项里 → 如实标注 supported:false（选了不会生效），不假装支持。
export const ASPECT_PRESETS = [
  { value: "16:9 (Widescreen)", label: "16:9 横屏宽幅", ratio: "16:9", w: 16, h: 9, supported: true },
  { value: "9:16 (Portrait Widescreen)", label: "9:16 竖屏", ratio: "9:16", w: 9, h: 16, supported: true },
  { value: "4:3 (Standard)", label: "4:3 传统", ratio: "4:3", w: 4, h: 3, supported: true },
  { value: "3:4 (Portrait Standard)", label: "3:4 竖构图", ratio: "3:4", w: 3, h: 4, supported: true },
  { value: "1:1 (Square)", label: "1:1 方形", ratio: "1:1", w: 1, h: 1, supported: true },
  { value: "3:2 (Photo)", label: "3:2 摄影", ratio: "3:2", w: 3, h: 2, supported: true },
  { value: "2:3 (Portrait Photo)", label: "2:3 竖版摄影", ratio: "2:3", w: 2, h: 3, supported: true },
  { value: "21:9 (Ultrawide)", label: "21:9 超宽", ratio: "21:9", w: 21, h: 9, supported: true },
  {
    value: "2.35:1", label: "2.35:1 电影宽银幕", ratio: "2.35:1", w: 2.35, h: 1, supported: false,
    note: "模板 ResolutionSelector 不接受该值（它只认上面 8 种）——选了画幅不会真的生效，本条如实标注。",
  },
];
// 画幅 → 比例（给像素换算用）；认不出的按 16:9。
export function aspectRatioWH(value) {
  const preset = ASPECT_PRESETS.find((p) => p.value === String(value));
  return preset ? { w: preset.w, h: preset.h, ratio: preset.ratio } : { w: 16, h: 9, ratio: "16:9" };
}
// 可写入 generation.aspectRatio 的取值＝模板节点真正接受的 8 种（supported 的那些）。
export const ASPECT_RATIOS = ASPECT_PRESETS.filter((p) => p.supported).map((p) => p.value);

// —— 出片两档默认值 + 超时口径（v0.8.1，唯一一份）——
// 出片两档：草稿档（draft）/ 正片档（final）各自的**倍率(megapixels)**（模板节点直接用 MP）与采样步数。
// 默认值对应模板原值：草稿 0.4MP（≈832×480）、正片 0.59MP（≈1024×576）；步数＝模板 22 号(10步)/23 号(2步)。
// 正片档有**两个独立开关 + 两个参数**（两步各自可单独启停；默认全开＝原有的完整两步）：
//   · useLatentUpscale＝是否做潜空间 3D 放大（节点 810 + 811 合并）；关＝不做放大。
//   · useSecondPass＝是否做精修二次采样（节点 23 调度 + 45 采样）；关＝不做精修。
//   · latentUpscale＝潜空间 3D 放大倍率（写进 810 的 `mode.scale`，模板原值 1.5）；成片像素 ≈ 基础分辨率 × 倍率。
//   · denoise＝二次采样去噪强度（写进 23 的 denoise，模板原值 0.2 —— 精修只轻微重采样，不推翻粗采结果）。
// 两个都关＝不放大、不精修，等同按正片档分辨率粗采直出（日志/面板会如实标注）。
// **排队与生成分开计时**，各自独立上限：
//   · generation.draft.timeoutMinutes ＝ 草稿档**生成**超时（默认 40）：草稿档只跑粗采，几十秒~几分钟。
//   · generation.final.timeoutMinutes ＝ 正片档**生成**超时（默认 240）：用户实测"潜空间放大+2采"要 90 分钟＋，
//     240 留足余量（原写死 60 分钟必然超时——用户 2026-10-05 实测）。
//   · generation.queueTimeoutMinutes    ＝ **排队等待**的独立上限（默认 240）：排在前序/僵尸任务后面白等的保底。
// 说明：这三个值是"墙钟上限"，不是"预计耗时"（本仓库不编造预计剩余时间）。
export const DEFAULT_QUEUE_TIMEOUT_MINUTES = 240;
export const TIER_DEFAULTS = {
  draft: { megapixels: 0.4, width: 832, height: 480, steps: 10, timeoutMinutes: 40 },
  final: { megapixels: 0.59, width: 1024, height: 576, steps: 2, useLatentUpscale: true, useSecondPass: true, latentUpscale: 1.5, denoise: 0.2, timeoutMinutes: 240 },
};

// 出片一档（草稿 / 正片）的**唯一解析口径**：设置 → { width, height, steps[, latentUpscale, denoise] }。
// 缺省回退模板原值。出片档位 → 分辨率/步数的映射只此一份；media.js（写模板节点）与 state.js（界面显示）都从这里取。
// 正片档额外带 latentUpscale（潜空间放大倍率 → 节点 810）、denoise（二次采样去噪 → 节点 23）；草稿档没有这两项。
export function resolveTier(settings, tier) {
  const key = tier === "draft" ? "draft" : "final";
  const t = settings?.generation?.[key] || {};
  const fb = TIER_DEFAULTS[key];
  const aspect = aspectRatioWH(settings?.generation?.aspectRatio);
  // 倍率为**权威口径**：优先用 megapixels；缺则回退旧键 width×height 换算；再无则用默认倍率。
  let megapixels = Number(t.megapixels);
  if (!(Number.isFinite(megapixels) && megapixels > 0)) {
    const w = Number(t.width); const h = Number(t.height);
    if (Number.isFinite(w) && Number.isFinite(h) && w > 0 && h > 0) megapixels = Number(((w * h) / 1e6).toFixed(2));
    else megapixels = fb.megapixels;
  }
  megapixels = Math.min(16, Math.max(0.1, Number(megapixels.toFixed(2))));
  const px = pixelsForMegapixels(megapixels, aspect.w, aspect.h);
  const steps = Math.round(Number(t.steps));
  const out = {
    tier: key,
    megapixels,
    // 宽高＝由倍率 × 画幅换算出的**近似**像素（取 32 的倍数）；仅用于显示/换算，实际像素由模板节点决定。
    width: px.width,
    height: px.height,
    approxPixels: `${px.width}×${px.height}`,
    aspectRatio: aspect.ratio,
    steps: Number.isFinite(steps) && steps >= 1 ? steps : fb.steps,
  };
  if (fb.latentUpscale !== undefined) {
    const up = Number(t.latentUpscale);
    out.latentUpscale = Number.isFinite(up) && up >= 1 ? Number(up.toFixed(3)) : fb.latentUpscale;
  }
  if (fb.denoise !== undefined) {
    const dn = Number(t.denoise);
    out.denoise = Number.isFinite(dn) && dn > 0 && dn <= 1 ? dn : fb.denoise;
  }
  // 两个独立开关（缺键＝默认 true，与不开关前的行为完全一致）。
  if (fb.useLatentUpscale !== undefined) out.useLatentUpscale = t.useLatentUpscale !== false;
  if (fb.useSecondPass !== undefined) out.useSecondPass = t.useSecondPass !== false;
  // 该档**生成**超时（分钟；缺键回默认 40/240）。排队超时另算，见 resolveQueueTimeoutMs。
  if (fb.timeoutMinutes !== undefined) {
    const tmo = Number(t.timeoutMinutes);
    out.timeoutMinutes = Number.isFinite(tmo) && tmo >= 1 ? Math.round(tmo) : fb.timeoutMinutes;
  }
  return out;
}
// **排队等待**超时（毫秒；唯一口径）：generation.queueTimeoutMinutes（默认 240 分钟）。排队 ≠ 生成，各自独立计时。
export function resolveQueueTimeoutMs(settings) {
  const m = Number(settings?.generation?.queueTimeoutMinutes);
  return (Number.isFinite(m) && m >= 1 ? Math.round(m) : DEFAULT_QUEUE_TIMEOUT_MINUTES) * 60000;
}
// 是否启用转场环节（转场设计 + 需要时出转场图）。唯一口径。
export function resolveTransitions(settings) {
  return settings?.generation?.transitions !== false;
}
// 出片计划（唯一口径）：决定逐段出片时"只出正片"还是"先草稿再正片"。
export const RENDER_PLANS = ["final-only", "draft-then-final"];
export function resolveRenderPlan(settings) {
  const plan = String(settings?.generation?.renderPlan || "");
  return RENDER_PLANS.includes(plan) ? plan : "final-only";
}
