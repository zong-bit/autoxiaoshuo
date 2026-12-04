// 写权限白名单（**唯一一处实现**，数据驱动）—— 每个写手（总控 / 子 agent）只允许写它自己负责的产物。
//
// 背景（用户 2026-10-06 定；真实事故 job-f95990 实证）：总控手写段产物，把 segments/2/refs.json 覆盖成裸数组；
// 还在 v2/ 根手写 script.json / dialogue.json（那本是 script / dialogue 子 agent 的产物）。
// 所以这里按 agent 声明可写模式；**越权写入一律拒绝**并如实记日志（event:"write-denied"，含请求路径与允许清单）。
//
// 口径：
//   · 路径一律用**任务目录（data/<job>/）相对路径**匹配（如 segments/2/prompt.h3.txt）；'*' 只匹配**同一级**的任意一段。
//   · WRITE_SCOPES ＝ 各写手**自己负责的产物**（唯一白名单）；命中即放行。
//   · PRODUCT_PATTERNS/PRODUCT_DIRS ＝ 所有"登记产物"（用于判定"这是不是产物"）。
//   · **总控（conductor）无自己的产物**：只被允许写"**不属于任何登记产物的路径**"（任务簿记、仓库代码/提示词/设置等）；
//     任何登记产物（段产物、三张表、各 agent 的 json）一律拒绝——要改就 call_agent 交给对应 agent，或走 restructure_segments。
export const WRITE_SCOPES = {
  // 段内细化：它自己的产物就是这两样
  enrich: ["segments/*/prompt.h3.txt", "segments/*/refs.json"],
  // 段产物质检：就地修正的目标＝本段提示词 / 参考图清单 / 段级 mode（segments.json）
  "qc:segment": ["segments/*/prompt.h3.txt", "segments/*/refs.json", "segments.json"],
  // 成片帧级校验：只能就地改本段提示词（判出提示词缺陷时）
  "qc:video": ["segments/*/prompt.h3.txt"],
  // 提取物料质检：就地修正三张表
  "qc:extract": ["roles.json", "scenes.json", "props.json"],
  // 参考图质检：就地修正该条目在表里的**锚点/生图提示词**（改的是"提示词/重抽建议"，不重出图）
  "qc:image": ["roles.json", "scenes.json", "props.json", "transitions.json"],
  // 转场质检：就地修正 transitions.json 里那条换场设计（提示词/指导；缺图只能升级，不重出图）
  "qc:transitions": ["transitions.json"],
  // 总控：没有自己的产物（见上）
  conductor: [],
};

// 登记产物（文件级；'*' 只匹配一级）。总控不许手写这些。
export const PRODUCT_PATTERNS = [
  "roles.json", "scenes.json", "props.json", "segments.json", "story.txt",
  "script.json", "style.json", "sound.json", "dialogue.json", "transitions.json",
  "segments/*/prompt.h3.txt", "segments/*/refs.json", "segments/*/rerun.json", "segments/*/_invalid.json",
  "segments/*/video.final.mp4", "segments/*/video.draft.mp4", "segments/*/video.mp4", "segments/*/tail.png",
];
// 整目录产物（前缀命中即算产物）：图片/转场图/段目录内的任何文件（含 frames/）。
export const PRODUCT_DIRS = ["images/", "transitions/"];

function normalize(rel) {
  return String(rel ?? "").replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "").trim();
}
function matchesPattern(pattern, rel) {
  const p = normalize(pattern).split("/");
  const r = normalize(rel).split("/");
  if (p.length !== r.length) return false;
  return p.every((seg, i) => seg === "*" || seg === r[i]);
}
// 是不是"登记产物"（结构判断，不解读内容）
export function isProduct(rel) {
  const path = normalize(rel);
  if (!path) return false;
  if (PRODUCT_PATTERNS.some((pattern) => matchesPattern(pattern, path))) return true;
  if (PRODUCT_DIRS.some((prefix) => path.startsWith(prefix))) return true;
  return /^segments\/[^/]+\//.test(path); // 段目录下的任何文件都算产物（含 frames/）
}

// 判定一次写入是否放行。agentId：conductor / enrich / qc:*；jobRel：任务目录相对路径。
// 返回 { allow, agent, path, allowed, reason }。
export function decideWrite(agentId, jobRel) {
  const agent = String(agentId || "").trim() || "conductor";
  const path = normalize(jobRel);
  const allow = WRITE_SCOPES[agent];
  if (!allow) {
    return { allow: false, agent, path, allowed: [], reason: `未登记的写手「${agent}」：没有对应的可写产物清单，一律拒绝` };
  }
  if (allow.some((pattern) => matchesPattern(pattern, path))) {
    return { allow: true, agent, path, allowed: allow, reason: "" };
  }
  if (agent === "conductor") {
    if (isProduct(path)) {
      return { allow: false, agent, path, allowed: [], reason: `总控不许手写产物（${path}）：产物各有其负责的 agent/程序——请 call_agent 交给对应 agent，或走 restructure_segments` };
    }
    return { allow: true, agent, path, allowed: [], reason: "总控只允许写非产物文件（任务簿记 / 仓库代码 / 提示词 / 设置）" };
  }
  return { allow: false, agent, path, allowed: allow, reason: `越权写入：${agent} 只允许写 ${allow.length ? allow.join("、") : "（无）"}（请求 ${path || "(空)"}）` };
}
