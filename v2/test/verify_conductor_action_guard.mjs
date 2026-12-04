// 「总控动作 JSON 的形状闸门」验证（零提交、无网络、纯函数）。
//
// 真实事故 job-2e8e6a（2026-10-09）：模型在 `say` 里写了**未转义的英文双引号** → 整份动作 JSON 非法；
// `extractJson` 的兜底退回"第一个可解析容器"，于是拿到的是**内层碎片**（实测第 2/4 轮拿到 `{tool,args}`、
// 第 6 轮拿到 `[]`）→ 程序 `action.calls` 不存在 → 记成 `calls:[]` → 被当成"这一轮没有动作"，
// **既不报错也无 parse-fail 日志**，空转 6 轮被熔断停下（违反"失败如实回报"）。
//
// 本脚本钉住两件事：
//   ① 形状闸门 `isActionObject` 只认"对象 ＋ 至少含 say/calls/done 之一"（碎片/数组/空对象一律不过）；
//   ② 用**引发事故的真实坏样本**验证：`extractJson` 的返回值**过不了闸门** → 上层必然走 parse-fail（不再伪装成"没动作"）。
import { isActionObject, FORMAT_FIX_FACT } from "../lib/conductor.js";
import { extractJson } from "../lib/extractJson.js";

let failures = 0;
function check(label, cond, detail = "") {
  console.log(`${cond ? "✅" : "❌"} ${label}${detail ? `  —— ${detail}` : ""}`);
  if (!cond) failures += 1;
  return cond;
}
const hr = (t) => console.log(`\n==================== ${t} ====================`);

// 引发事故的坏样本：say 里有未转义的英文双引号（JSON 非法），但内层仍有一个/多个可解析的容器。
const BAD_SAMPLE_1 = `{
  "say": "第 1 轮结果：程序报 grounding 问题——原文只写"高个那个""矮个那个"，location 也不在原文逐字出现。",
  "calls": [
    { "tool": "call_agent", "args": { "role": "roles", "task": "从原文提取全部角色", "scope": "" } },
    { "tool": "call_agent", "args": { "role": "scenes", "task": "从原文提取全部场景", "scope": "" } }
  ],
  "done": false
}`;
const BAD_SAMPLE_2 = `{
  "say": "再说"工单屏"，"窄巷"也要建。",
  "calls": [],
  "done": false
}`;
const GOOD_SAMPLE = `{
  "say": "开工第 1 轮：并行起 script 与 style。",
  "calls": [ { "tool": "call_agent", "args": { "role": "script", "task": "写第 1–2 场", "scope": "" } } ],
  "done": false
}`;

function main() {
  hr("① 形状闸门：只认「对象 ＋ 至少含 say/calls/done 之一」");
  check("①-1 合法动作对象 → 过", isActionObject({ say: "x", calls: [], done: false }) === true);
  check("①-2 只含 calls → 过", isActionObject({ calls: [] }) === true);
  check("①-3 内层调用碎片 {tool,args}（事故里真的被当成结果返回）→ 不过",
    isActionObject({ tool: "call_agent", args: { role: "roles" } }) === false, JSON.stringify({ tool: "call_agent" }));
  check("①-4 数组（事故里第 6 轮真的返回了 []）→ 不过", isActionObject([]) === false);
  check("①-5 空对象 → 不过", isActionObject({}) === false);
  check("①-6 null / 字符串 / 数字 → 不过",
    isActionObject(null) === false && isActionObject("x") === false && isActionObject(1) === false);

  hr("② 真实坏样本：extractJson 的返回值**必须过不了闸门**（于是上层如实 parse-fail，不再伪装成'没动作'）");
  for (const [i, sample] of [BAD_SAMPLE_1, BAD_SAMPLE_2].entries()) {
    let got;
    let threw = false;
    try { got = extractJson(sample); } catch { threw = true; }
    const pass = threw ? false : isActionObject(got);
    check(`②-${i + 1} 坏样本 ${i + 1} → 不是合法动作（${threw ? "extractJson 抛错" : `拿到 ${Array.isArray(got) ? "数组" : typeof got}${got && !Array.isArray(got) ? `：${Object.keys(got).join("、") || "无键"}` : ""}`}）`,
      pass === false, threw ? "" : JSON.stringify(got).slice(0, 120));
  }

  hr("③ 正向对照：合法样本照旧通过闸门（修复没有把正常路径堵死）");
  let good;
  try { good = extractJson(GOOD_SAMPLE); } catch (e) { good = undefined; }
  check("③-1 合法样本 → extractJson 拿到对象且过闸门", isActionObject(good) === true, JSON.stringify(good)?.slice(0, 120));
  check("③-2 calls 完整带出（不是只有 say）", Array.isArray(good?.calls) && good.calls.length === 1 && good.calls[0]?.args?.role === "script");

  hr("④ 格式纠正事实：讲清三件事（只讲格式、禁双引号、calls 要写全）");
  check("④-1 明写禁英文双引号", FORMAT_FIX_FACT.includes("双引号"));
  check("④-2 明写首个字符 { / 末个字符 }", FORMAT_FIX_FACT.includes("第一个字符") && FORMAT_FIX_FACT.includes("最后一个字符"));
  check("④-3 明写 calls 必须写全", FORMAT_FIX_FACT.includes("calls"));

  console.log(`\n=== 「总控动作 JSON 形状闸门」验证：${failures === 0 ? "全部通过" : `${failures} 项失败`} ===`);
  if (failures) process.exitCode = 1;
}

main();
