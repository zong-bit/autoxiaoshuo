// XML 风格工具调用的解析（2026-10-22 实障 job-0d54a2：dialogue agent 连撞 16 轮读不到 story.txt）。
//
// 事故形态：模型输出
//   <tool_call><function=read_state><parameter=path>story.txt</parameter></function></tool_call>
// 旧解析只认 `{…}` JSON 参数体 → args 恒为 `{}` → `read_state(path="")` 去读任务目录 → EISDIR，
// 模型只好反复换工具重试，直到 16 轮上限，`dialogue.json` 从未产出（台词 ASR 因此没有"应说台词"可比）。
//
// 本文件锁：① `<parameter=名>值</parameter>` 能解出参数；② `<parameter name="名">值</parameter>` 也能；
//   ③ 值看起来是 JSON（{…}/[…]）就解析成结构；④ 原有 JSON 参数体不受影响；⑤ 普通文本不误报。
//
// 用法：node test/verify_xml_tool_call.mjs
import assert from "node:assert/strict";
import { parseXmlToolCalls } from "../lib/agentSession.js";

let pass = 0;
let fail = 0;
function check(name, fn) {
  try {
    fn();
    pass += 1;
    console.log(`PASS  ${name}`);
  } catch (error) {
    fail += 1;
    console.log(`FAIL  ${name}  —— ${String(error?.message || error)}`);
  }
}

check("① `<parameter=path>` 形态能解出参数（事故原样）", () => {
  const text = "<tool_call>\n<function=read_state>\n<parameter=path>\nstory.txt\n</parameter>\n</function>\n</tool_call>";
  assert.deepEqual(parseXmlToolCalls(text), [{ tool: "read_state", args: { path: "story.txt" } }]);
});

check("② 多个 `<parameter=…>` 一起解", () => {
  const text = "<tool_call><function=patch_segment_bounds><parameter=index>3</parameter><parameter=startUnit>11</parameter></function></tool_call>";
  assert.deepEqual(parseXmlToolCalls(text)[0].args, { index: "3", startUnit: "11" });
});

check("③ `<parameter name=\"…\">` 属性写法也认", () => {
  const text = "<tool_call><function=read_file><parameter name=\"path\">v2/lib/qc.js</parameter></function></tool_call>";
  assert.deepEqual(parseXmlToolCalls(text)[0].args, { path: "v2/lib/qc.js" });
});

check("④ 值是 JSON 对象/数组 → 解成结构（不留在字符串里）", () => {
  const text = "<tool_call><function=patch_segment_field><parameter=set>{\"mode\":\"文戏\"}</parameter></function></tool_call>";
  assert.deepEqual(parseXmlToolCalls(text)[0].args, { set: { mode: "文戏" } });
});

check("⑤ 原有 JSON 参数体不受影响（含多包一层 args）", () => {
  const a = "<tool_call><function=read_state>{\"path\":\"segments.json\"}</function></tool_call>";
  assert.deepEqual(parseXmlToolCalls(a)[0], { tool: "read_state", args: { path: "segments.json" } });
  const b = "<tool_call><function=read_state>{\"args\":{\"path\":\"roles.json\"}}</function></tool_call>";
  assert.deepEqual(parseXmlToolCalls(b)[0], { tool: "read_state", args: { path: "roles.json" } });
});

check("⑥ 没有 tool_call 标签的普通文本 → 不误报", () => {
  assert.deepEqual(parseXmlToolCalls("我想先读一下 story.txt 再决定。"), []);
});

console.log(`\n=== XML 工具调用解析：${pass}/${pass + fail} 通过 ===`);
process.exit(fail ? 1 : 0);
