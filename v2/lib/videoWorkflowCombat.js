// 武戏专用 H3 工作流（`templates/minimax_h3_combat.json`，用户 2026-10-22 提供）。
//
// 为什么单独一份：它和终极模板（minimax_h3_ultimate.json）**节点号完全一致**，只在 model 链上多挂了四段 LoRA：
//   · 342 H3_Combat_V2          （打斗专用，0.65）
//   · 344 Motion_Repair_V2      （动作修复，0.35）
//   · 345 H3_Fight_Flow_V1      （打斗动作流，0.35）
//   · 343 motion_speed_slider_mmh3_v1.1（动作速度滑杆，强度由 366 GoohaiUniversalSlider 给）
// 所以**不需要新的构建器**：仍走 `buildUltimateVideoWorkflow`（只写注入点，其余节点原样保留）。
// 这份模块只负责「认出它是武戏模板 + 说清这次用了哪些 LoRA」，供选模板与日志使用。
//
// 选法（用户 2026-10-22）：「打斗和动作幅度比较大的用这个；一般走路和对话不用，用另外一个」。
//   判据＝分段的 `mode`（闭集 文戏/武戏/环境，唯一口径见 lib/validate.js）；
//   mode=武戏 → 本模板；其余 → 原有规则（草稿 hybrid / 正片 ultimate）。
import { resolveTier } from "./settings.js";

export const COMBAT_TEMPLATE = "minimax_h3_combat.json";

// 武戏模板独有的四个 LoRA 节点（认模板看结构，不只看文件名——测试里换文件名也能认出来）。
const COMBAT_LORA_IDS = ["342", "343", "344", "345"];

export function isCombatTemplate(workflow) {
  return Boolean(
    workflow?.["265"]?.class_type === "MiniMaxH3ReferenceToVideo"
    && workflow?.["397"]?.class_type === "SelfLiftH3Sampler"
    && COMBAT_LORA_IDS.every((id) => workflow?.[id]?.inputs?.lora_name),
  );
}

// 如实列出这次实际挂的武戏 LoRA（名字 + 强度；滑杆那段的强度是节点引用，如实写"由滑杆节点控制"）。
export function combatLoRAs(workflow) {
  return COMBAT_LORA_IDS.map((id) => {
    const inputs = workflow?.[id]?.inputs || {};
    const strength = inputs.strength_model;
    return {
      node: id,
      name: String(inputs.lora_name || ""),
      strength: Array.isArray(strength) ? `节点 ${strength[0]}（滑杆 ${workflow?.[strength[0]]?.inputs?.值 ?? "?"}）` : Number(strength),
    };
  }).filter((x) => x.name);
}

// 这次到底怎么出的片（人话；与终极模板同一采样链，差别只在 LoRA）。
export function describeCombatPipeline(settings, tier = "final") {
  const name = tier === "draft" ? "draft" : "final";
  const t = resolveTier(settings, name);
  const label = name === "draft" ? "草稿档" : "正片档";
  return `${label}：${t.approxPixels || `${t.megapixels}MP`}、${t.steps} 步；**武戏工作流**（H3_Combat_V2 0.65＋H3_Fight_Flow_V1 0.35＋Motion_Repair_V2 0.35＋动作速度滑杆）单次采样直出，不接上一段成片`;
}
