// 停拍请示投资人的**集中判定**（全项目唯一来源，调用点不要再各写一套判据）。
//
// 背景（投资人的定稿口径，原话）：「除了少数可忽略处，其他的不符的东西，就要返工，哪怕返工到最初的 A0，
// 甚至导演编剧等等重要角色大讨论，也不能说直接就把问题甩给我。我的精力应该放在给他们出重要角色设计、
// 重要场景图，最重要的是给他们提供剧情。」
// 即：**只有"必须由投资人提供的东西"才允许停拍请示他**；其余一律内部返工（必要时升级到导演+编剧会诊）。
//
// ——— 分类准则（全项目只此一份）———
// "investor" ＝ **程序与团队再返工也拿不到的外部输入**，只有投资人能给，共四类：
//   ① plot       剧情/原文：需要他提供剧情，或"原文与视频表现力冲突、需要他定走向"；
//   ② cast       重要角色设计：定妆、形象变更、角色表；
//   ③ sceneAsset 重要场景图：需要他上传/确认；
//   ④ compute    算力/硬件/服务配置：模型服务不可用、需要他决定换模型/换机器/调预算。
// "internal" ＝ 其余**全部**：内容不符、模型判不过、渲染/校验反复失败、阶段 ok:false、
//   场景图反复不符、超时（先重试）、会诊也改不动的细节差异……
//   特征是"**团队自己能再改**"——返工到底仍不达标时按"带风险放行 + 登记 knownRisks + warning"收尾。
//
// ——— 判定顺序（为什么是这个顺序）———
//   0) 显式 category（会诊模型给出的机器可读分类）优先：那是"这次到底卡在哪"的一手判断，
//      也用以免去对长文案做关键词猜测（文案里出现"原文"两个字不代表真要他定剧情）；
//   1) 先认算力/服务故障：最具体、最不会误判；即便理由写成"生成失败/调用失败"，根因也在投资人这边；
//   2) 再认明确的**内部返工信号**（校验未通过/反复失败/不符/ok:false…）：优先级高于"原文/剧情"这类宽泛词，
//      否则"原文写仰卧却渲染成俯卧"这种内容不符，会被误判成"要投资人定剧情"而白白停拍；
//   3) 剩下命中剧情/角色设计/场景图动宾结构的，才算投资人输入；
//   4) 都不命中 → internal（默认内部消化：宁可内部返工/带风险放行，也不甩给投资人）。

// 四类投资人输入 → 给当事人看的中文说明（stopForInvestor 用它写"为什么只有投资人能定"）
const INVESTOR_CATEGORIES = {
  plot: "剧情/原文（含原文与视频表现力冲突、需要你定走向）",
  cast: "重要角色设计（定妆、形象变更、角色表）",
  sceneAsset: "重要场景图（需要你上传/确认）",
  compute: "算力/硬件/服务配置（模型服务不可用、换模型/换机器/调预算）",
};

// ④ 算力/硬件/服务：这是"外部输入"，团队换不动模型、加不了显存、改不了服务配置
const COMPUTE_RE =
  /模型服务|服务不可用|未配置\s*(LLM|模型|模型服务)|未配置模型|LLM\s*地址|换模型|换机器|算力|显存不足|CUDA|OOM|ECONNREFUSED|连接被拒绝|认证失败|鉴权失败|额度(不足|用尽)|余额不足|预算|API\s?[Kk]ey|密钥/i;
// internal 信号：命中即"团队自己能再改"，优先于下面宽泛的剧情/角色/场景关键词
const INTERNAL_RE =
  /校验未通过|校验未过|未通过|未解决|无法解决|无法裁决|不符|矛盾|反复失败|生成失败|渲染失败|调用失败|失败|输出不可用|ok:\s*false|超时|timeout|异常|停滞|连续\s*\d+\s*次|重试\s*\d+\s*次/i;
// ①②③ 投资人输入：都要求"动宾"关系明确（谁提供/谁确认/谁定），避免"原文"二字裸命中
const PLOT_RE = /(原文|剧情|故事线|剧本|走向|结局|表现力).{0,20}(缺失|没有|未提供|提供|冲突|矛盾|定|取舍|拍板)|(提供|缺|定|改).{0,10}(原文|剧情|走向|结局)/;
const CAST_RE = /定妆|角色设计|角色表|人物形象|形象变更|选角|人设/;
const SCENE_ASSET_RE = /上传|需要你.{0,10}图|(场景图|参考图|定场图).{0,10}(提供|上传|确认|缺)|缺.{0,4}(场景图|定场图)/;

// 显式分类词 → 判定结果（会诊模型的 category 只会是这几个值）
function verdictOfCategory(category) {
  const key = String(category || "").trim();
  if (key === "internal") return "internal";
  return INVESTOR_CATEGORIES[key] ? "investor" : "";
}

// 判定结果 + 命中的类别（类别用于写"为什么只有投资人能定"或在日志里点名）
export function resolveEscalation(job, { reason = "", stage = "", refs = {}, error = "", category = "" } = {}) {
  void job;
  const explicit = verdictOfCategory(category);
  if (explicit === "internal") return { verdict: "internal", category: "internal", source: "category" };
  if (explicit === "investor") {
    const key = String(category).trim();
    return { verdict: "investor", category: key, source: "category" };
  }
  const text = [stage, refs?.stage, reason, error].filter(Boolean).join(" \n ");
  if (COMPUTE_RE.test(text)) return { verdict: "investor", category: "compute", source: "compute" };
  if (INTERNAL_RE.test(text)) return { verdict: "internal", category: "internal", source: "internal" };
  if (PLOT_RE.test(text)) return { verdict: "investor", category: "plot", source: "plot" };
  if (CAST_RE.test(text)) return { verdict: "investor", category: "cast", source: "cast" };
  if (SCENE_ASSET_RE.test(text)) return { verdict: "investor", category: "sceneAsset", source: "sceneAsset" };
  // 默认 internal：拿不准时走内部返工/带风险放行——投资人明确要求"别把问题甩给我"
  return { verdict: "internal", category: "internal", source: "default" };
}

// 签名入口：调用点只需要这一个判断（"investor" 才允许停拍请示，"internal" 必须内部返工/带风险放行）
export function classifyEscalation(job, meta = {}) {
  return resolveEscalation(job, meta).verdict;
}

// 投资人出口的"为什么只有你能定"（用户要能一眼核对：这确实是他该拍的板）
export function investorWhy(category) {
  const label = INVESTOR_CATEGORIES[String(category || "").trim()] || INVESTOR_CATEGORIES.plot;
  return `为什么只有你能定：这属于「${label}」——团队再返工也拿不到这份输入，只能由你提供/拍板。`;
}
